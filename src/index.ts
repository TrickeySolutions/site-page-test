import { Tenant } from './durable-objects/tenant';
import { FFmpegContainer } from './durable-objects/ffmpeg-container';
import { TestWorkflow } from './workflows/test-workflow';
import type { TestConfig } from './types/test';

// Export Durable Objects and Workflows
export { Tenant, FFmpegContainer, TestWorkflow };

export default {
	async fetch(request: Request, env: any, ctx: any): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		// Serve frontend assets
		if (path.startsWith('/frontend/') || path === '/' || path === '/dashboard' || path.startsWith('/test/')) {
			return serveFrontend(path, request, env);
		}

		// API routes
		if (path.startsWith('/api/tenant/')) {
			return handleTenantAPI(path, request, env, ctx);
		}

		return new Response('Not Found', { status: 404 });
	},
} as any;

async function handleTenantAPI(
	path: string,
	request: Request,
	env: any,
	ctx: any,
): Promise<Response> {
	const url = new URL(request.url);
	
	// Extract tenant ID from path: /api/tenant/:tenant_id/...
	const tenantMatch = path.match(/^\/api\/tenant\/([^/]+)/);
	if (!tenantMatch) {
		return new Response('Invalid tenant ID', { status: 400 });
	}

	const tenantId = tenantMatch[1];
	const tenantIdObj = env.TENANT.idFromName(tenantId);
	const tenant = env.TENANT.get(tenantIdObj);

	// Route to tenant DO
	if (path.endsWith('/tests') && request.method === 'POST') {
		// Use tee() directly on the body stream - this is what the error message recommends
		// This splits the stream into two independent streams without cloning the request
		if (!request.body) {
			return new Response('Request body is required', { status: 400 });
		}
		
		let stream1: ReadableStream, stream2: ReadableStream;
		try {
			[stream1, stream2] = request.body.tee();
		} catch (error) {
			console.error('[POST /tests] ERROR teeing body:', error);
			return new Response('Failed to tee request body: ' + (error instanceof Error ? error.message : String(error)), { status: 400 });
		}
		
		// Drain stream1 to prevent memory leak (we don't need it, but must consume it)
		// Do this asynchronously so it doesn't block
		ctx.waitUntil((async () => {
			try {
				const reader = stream1.getReader();
				while (true) {
					const { done } = await reader.read();
					if (done) break;
				}
				reader.releaseLock();
			} catch (err) {
				console.error('[POST /tests] Error draining stream1:', err);
			}
		})());
		
		// Create a new Request with stream2 (independent, unconsumed stream)
		const doRequest = new Request(`http://tenant/tests`, {
			method: 'POST',
			headers: new Headers(request.headers),
			body: stream2, // This is an independent stream that hasn't been read
		});
		
		const createResponse = await tenant.fetch(doRequest);

		if (!createResponse.ok) {
			return createResponse;
		}

		// Get the test record from the Tenant's response (includes url and config)
		// Clone the response before reading to avoid any potential body consumption issues
		const clonedResponse = createResponse.clone();
		const testRecord = await clonedResponse.json() as { 
			test_id: string; 
			url: string; 
			config?: TestConfig;
			r2_path: string; // Include r2_path to ensure consistent file paths
		};

		// Use Cloudflare Workflows API for durable, long-running task execution
		// This survives beyond the request context and won't timeout
		try {
			console.log('[POST /tests] Creating workflow for test:', testRecord.test_id, 'url:', testRecord.url, 'r2_path:', testRecord.r2_path);
			
			// Create a workflow instance using the WORKFLOWS binding
			// The workflow will run durably and survive request timeouts
			const workflowHandle = await env.WORKFLOWS.create({
				id: testRecord.test_id, // Use test ID as workflow ID for easy lookup
				params: {
					tenantId,
					testId: testRecord.test_id,
					url: testRecord.url,
					config: testRecord.config,
					r2Path: testRecord.r2_path, // Pass r2_path to ensure HAR is stored correctly
				},
			});
			
			console.log('[POST /tests] Workflow created with ID:', workflowHandle.id);
		} catch (error) {
			console.error('[POST /tests] Failed to create workflow:', error);
			console.error('[POST /tests] Error message:', error instanceof Error ? error.message : String(error));
			
			// Update test status to failed since workflow couldn't start
			try {
				await tenant.fetch(`http://tenant/tests/${testRecord.test_id}`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						status: 'failed',
						error: 'Failed to start workflow: ' + (error instanceof Error ? error.message : String(error)),
					}),
				});
			} catch (updateError) {
				console.error('[POST /tests] Failed to update test status:', updateError);
			}
		}

		// Return the original response (not the clone)
		return createResponse;
	}

	if (path.endsWith('/tests') && request.method === 'GET') {
		// List tests
		return tenant.fetch(
			`http://tenant/tests?${url.searchParams.toString()}`,
			{ method: 'GET' },
		);
	}

	const testMatch = path.match(/\/tests\/([^/]+)$/);
	if (testMatch && request.method === 'GET') {
		const testId = testMatch[1];
		return tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
	}

	const harMatch = path.match(/\/tests\/([^/]+)\/har$/);
	if (harMatch && request.method === 'GET') {
		const testId = harMatch[1];
		
		// Get test record to find R2 path
		const testResponse = await tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
		if (!testResponse.ok) {
			return testResponse;
		}

		const test = await testResponse.json() as { r2_path: string };
		const harKey = `${test.r2_path}/network.har`;

		// Fetch HAR from R2
		const harObject = await env.TEST_ARTIFACTS.get(harKey);
		if (!harObject) {
			return new Response('HAR file not found', { status: 404 });
		}

		return new Response(harObject.body, {
			headers: {
				'Content-Type': 'application/json',
			},
		});
	}

	// Screenshot endpoint
	const screenshotMatch = path.match(/\/tests\/([^/]+)\/screenshot$/);
	if (screenshotMatch && request.method === 'GET') {
		const testId = screenshotMatch[1];
		
		// Get test record to find R2 path
		const testResponse = await tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
		if (!testResponse.ok) {
			return testResponse;
		}

		const test = await testResponse.json() as { r2_path: string };
		const screenshotKey = `${test.r2_path}/screenshot.png`;

		// Fetch screenshot from R2
		const screenshotObject = await env.TEST_ARTIFACTS.get(screenshotKey);
		if (!screenshotObject) {
			return new Response('Screenshot not found', { status: 404 });
		}

		return new Response(screenshotObject.body, {
			headers: {
				'Content-Type': 'image/png',
				'Cache-Control': 'public, max-age=31536000',
			},
		});
	}

	const statusMatch = path.match(/\/tests\/([^/]+)\/status$/);
	if (statusMatch && request.method === 'GET') {
		const testId = statusMatch[1];
		return tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
	}

	// Forward other requests to tenant DO
	return tenant.fetch(request);
}

async function serveFrontend(
	path: string,
	request: Request,
	env: any,
): Promise<Response> {
	// Map paths to frontend files
	let filePath = path;
	
	if (path === '/') {
		filePath = '/frontend/index.html';
	} else if (path === '/dashboard') {
		filePath = '/frontend/dashboard.html';
	} else if (path.startsWith('/test/')) {
		filePath = '/frontend/test-detail.html';
	} else if (!path.startsWith('/frontend/')) {
		filePath = `/frontend${path}`;
	}

	// Try to serve from R2 or return HTML that loads assets
	// For MVP, we'll serve static HTML files
	if (filePath.endsWith('.html')) {
		return new Response(getFrontendHTML(filePath), {
			headers: { 'Content-Type': 'text/html' },
		});
	}

	if (filePath.endsWith('.css')) {
		return new Response(getFrontendCSS(), {
			headers: { 'Content-Type': 'text/css' },
		});
	}

	if (filePath.endsWith('.js')) {
		return new Response(getFrontendJS(), {
			headers: { 'Content-Type': 'application/javascript' },
		});
	}

	return new Response('Not Found', { status: 404 });
}

function getFrontendHTML(path: string): string {
	if (path.includes('dashboard')) {
		return getDashboardHTML();
	}
	if (path.includes('test-detail')) {
		return getTestDetailHTML();
	}
	return getIndexHTML();
}

function getIndexHTML(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Site Page Test</title>
	<link rel="stylesheet" href="/frontend/assets/styles.css">
</head>
<body>
	<div class="container">
		<header>
			<h1>Site Page Test</h1>
			<p>Cloudflare-native web performance testing</p>
		</header>
		<nav>
			<a href="/dashboard">Dashboard</a>
		</nav>
		<main>
			<p>Welcome to Site Page Test. Navigate to the <a href="/dashboard">Dashboard</a> to start testing.</p>
		</main>
	</div>
</body>
</html>`;
}

function getDashboardHTML(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Dashboard - Site Page Test</title>
	<link rel="stylesheet" href="/frontend/assets/styles.css">
</head>
<body>
	<div class="container">
		<header>
			<h1>Test Dashboard</h1>
		</header>
		<nav>
			<a href="/">Home</a>
		</nav>
		<main>
			<section class="create-test">
				<h2>Create New Test</h2>
				<form id="test-form">
					<div class="form-group">
						<label for="tenant-id">Tenant ID:</label>
						<input type="text" id="tenant-id" value="tenant-1" required>
					</div>
					<div class="form-group">
						<label for="test-url">URL:</label>
						<input type="url" id="test-url" placeholder="https://example.com" required>
					</div>
					<div class="form-group">
						<label for="viewport">Viewport:</label>
						<select id="viewport">
							<option value="desktop">Desktop (1920x1080)</option>
							<option value="mobile">Mobile (375x667)</option>
						</select>
					</div>
					<div class="form-group">
						<label for="network">Network:</label>
						<select id="network">
							<option value="cable">Cable</option>
							<option value="4g">4G</option>
							<option value="fast3g">Fast 3G</option>
							<option value="slow3g">Slow 3G</option>
						</select>
					</div>
					<button type="submit">Start Test</button>
				</form>
			</section>
			<section class="test-list">
				<h2>Recent Tests</h2>
				<div id="tests-container">
					<p>Loading tests...</p>
				</div>
			</section>
		</main>
	</div>
	<script src="/frontend/assets/app.js"></script>
</body>
</html>`;
}

function getTestDetailHTML(): string {
	return `<!DOCTYPE html>
<html lang="en">
<head>
	<meta charset="UTF-8">
	<meta name="viewport" content="width=device-width, initial-scale=1.0">
	<title>Test Details - Site Page Test</title>
	<link rel="stylesheet" href="/frontend/assets/styles.css">
</head>
<body>
	<div class="container">
		<header>
			<h1>Test Details</h1>
		</header>
		<nav>
			<a href="/dashboard">← Back to Dashboard</a>
		</nav>
		<main>
			<div id="test-info"></div>
			<div id="metrics"></div>
			<div id="waterfall-container">
				<h2>Waterfall Chart</h2>
				<div id="waterfall"></div>
			</div>
		</main>
	</div>
	<script src="https://cdn.jsdelivr.net/npm/perf-cascade@2.15.0/dist/perf-cascade.min.js"></script>
	<script src="/frontend/assets/app.js"></script>
</body>
</html>`;
}

function getFrontendCSS(): string {
	return `
* {
	margin: 0;
	padding: 0;
	box-sizing: border-box;
}

body {
	font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Oxygen, Ubuntu, Cantarell, sans-serif;
	line-height: 1.6;
	color: #333;
	background: #f5f5f5;
}

.container {
	max-width: 1200px;
	margin: 0 auto;
	padding: 20px;
}

header {
	background: white;
	padding: 20px;
	border-radius: 8px;
	margin-bottom: 20px;
	box-shadow: 0 2px 4px rgba(0,0,0,0.1);
}

header h1 {
	margin-bottom: 5px;
}

nav {
	margin-bottom: 20px;
}

nav a {
	color: #0066cc;
	text-decoration: none;
	margin-right: 15px;
}

nav a:hover {
	text-decoration: underline;
}

main {
	background: white;
	padding: 20px;
	border-radius: 8px;
	box-shadow: 0 2px 4px rgba(0,0,0,0.1);
}

section {
	margin-bottom: 30px;
}

.form-group {
	margin-bottom: 15px;
}

.form-group label {
	display: block;
	margin-bottom: 5px;
	font-weight: 500;
}

.form-group input,
.form-group select {
	width: 100%;
	padding: 8px;
	border: 1px solid #ddd;
	border-radius: 4px;
	font-size: 14px;
}

button {
	background: #0066cc;
	color: white;
	padding: 10px 20px;
	border: none;
	border-radius: 4px;
	cursor: pointer;
	font-size: 16px;
}

button:hover {
	background: #0052a3;
}

button:disabled {
	background: #ccc;
	cursor: not-allowed;
}

table {
	width: 100%;
	border-collapse: collapse;
	margin-top: 15px;
}

table th,
table td {
	padding: 12px;
	text-align: left;
	border-bottom: 1px solid #ddd;
}

table th {
	background: #f5f5f5;
	font-weight: 600;
}

.status {
	padding: 4px 8px;
	border-radius: 4px;
	font-size: 12px;
	font-weight: 500;
}

.status.pending {
	background: #fff3cd;
	color: #856404;
}

.status.processing {
	background: #d1ecf1;
	color: #0c5460;
}

.status.complete {
	background: #d4edda;
	color: #155724;
}

.status.failed {
	background: #f8d7da;
	color: #721c24;
}

.metrics-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(200px, 1fr));
	gap: 15px;
	margin: 20px 0;
}

.metric-card {
	background: #f8f9fa;
	padding: 15px;
	border-radius: 8px;
}

.metric-card h3 {
	font-size: 14px;
	color: #666;
	margin-bottom: 5px;
}

.metric-card .value {
	font-size: 24px;
	font-weight: 600;
	color: #333;
}

#waterfall {
	margin: 20px 0;
}

.loading {
	text-align: center;
	padding: 40px;
	color: #666;
}

.error {
	background: #f8d7da;
	color: #721c24;
	padding: 15px;
	border-radius: 4px;
	margin: 15px 0;
}

/* Results header with score and screenshot */
.results-header {
	display: flex;
	gap: 30px;
	margin-bottom: 30px;
	padding: 20px;
	background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
	border-radius: 12px;
	color: white;
}

.score-circle {
	width: 120px;
	height: 120px;
	border-radius: 50%;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	background: white;
	box-shadow: 0 4px 6px rgba(0,0,0,0.2);
}

.score-circle.score-good { border: 4px solid #0cce6b; }
.score-circle.score-average { border: 4px solid #ffa400; }
.score-circle.score-poor { border: 4px solid #ff4e42; }
.score-circle.score-na { border: 4px solid #ccc; }

.score-value {
	font-size: 36px;
	font-weight: 700;
	color: #333;
}

.score-label {
	font-size: 12px;
	color: #666;
	text-transform: uppercase;
}

.screenshot-container {
	flex: 1;
	max-width: 400px;
}

.screenshot-container img {
	width: 100%;
	border-radius: 8px;
	box-shadow: 0 4px 6px rgba(0,0,0,0.2);
}

/* Core Web Vitals grid */
.vitals-grid {
	display: grid;
	grid-template-columns: repeat(auto-fit, minmax(250px, 1fr));
	gap: 20px;
	margin: 20px 0 30px;
}

.vital-card {
	background: white;
	border: 2px solid #e0e0e0;
	border-radius: 12px;
	padding: 20px;
	transition: transform 0.2s, box-shadow 0.2s;
}

.vital-card:hover {
	transform: translateY(-2px);
	box-shadow: 0 4px 12px rgba(0,0,0,0.15);
}

.vital-card.vital-good { border-color: #0cce6b; background: #f0fff4; }
.vital-card.vital-average { border-color: #ffa400; background: #fffbeb; }
.vital-card.vital-poor { border-color: #ff4e42; background: #fff5f5; }

.vital-name {
	font-size: 14px;
	color: #666;
	margin-bottom: 8px;
}

.vital-value {
	font-size: 32px;
	font-weight: 700;
	color: #333;
	margin-bottom: 8px;
}

.vital-threshold {
	font-size: 12px;
	color: #999;
}

/* Timing breakdown chart */
.timing-chart {
	margin: 20px 0 30px;
	padding: 20px;
	background: #f8f9fa;
	border-radius: 8px;
}

.timing-bar {
	height: 30px;
	background: #e0e0e0;
	border-radius: 15px;
	overflow: hidden;
	display: flex;
	margin-bottom: 15px;
}

.timing-segment {
	height: 100%;
	transition: width 0.3s;
}

.timing-segment.dns { background: #8884d8; }
.timing-segment.connect { background: #82ca9d; }
.timing-segment.ssl { background: #ffc658; }
.timing-segment.ttfb { background: #ff7300; }
.timing-segment.content { background: #00c49f; }

.timing-legend {
	display: flex;
	flex-wrap: wrap;
	gap: 15px;
}

.legend-item {
	display: flex;
	align-items: center;
	font-size: 13px;
	color: #666;
}

.legend-color {
	width: 12px;
	height: 12px;
	border-radius: 3px;
	margin-right: 6px;
}

.legend-color.dns { background: #8884d8; }
.legend-color.connect { background: #82ca9d; }
.legend-color.ssl { background: #ffc658; }
.legend-color.ttfb { background: #ff7300; }
.legend-color.content { background: #00c49f; }

/* Resource breakdown table */
.resource-breakdown {
	margin: 20px 0;
}

.resource-breakdown table {
	border-radius: 8px;
	overflow: hidden;
}

.resource-breakdown tbody tr:hover {
	background: #f8f9fa;
}

/* Section headings */
main h2 {
	font-size: 18px;
	color: #333;
	margin: 30px 0 15px;
	padding-bottom: 10px;
	border-bottom: 2px solid #e0e0e0;
}

main h2:first-child {
	margin-top: 0;
}
`;
}

function getFrontendJS(): string {
	return `
// Dashboard functionality
if (document.getElementById('test-form')) {
	const form = document.getElementById('test-form');
	const testsContainer = document.getElementById('tests-container');
	let tenantId = 'tenant-1';

	form.addEventListener('submit', async (e) => {
		e.preventDefault();
		const url = document.getElementById('test-url').value;
		tenantId = document.getElementById('tenant-id').value;
		const viewport = document.getElementById('viewport').value;
		const network = document.getElementById('network').value;

		const button = form.querySelector('button');
		button.disabled = true;
		button.textContent = 'Starting...';

		try {
			const response = await fetch(\`/api/tenant/\${tenantId}/tests\`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({
					url,
					config: { viewport, network },
				}),
			});

			if (response.ok) {
				form.reset();
				loadTests();
			} else {
				alert('Failed to create test');
			}
		} catch (error) {
			alert('Error: ' + error.message);
		} finally {
			button.disabled = false;
			button.textContent = 'Start Test';
		}
	});

	async function loadTests() {
		try {
			const response = await fetch(\`/api/tenant/\${tenantId}/tests\`);
			const data = await response.json();
			
			if (data.tests && data.tests.length > 0) {
				testsContainer.innerHTML = \`
					<table>
						<thead>
							<tr>
								<th>Test ID</th>
								<th>URL</th>
								<th>Status</th>
								<th>Created</th>
								<th>Actions</th>
							</tr>
						</thead>
						<tbody>
							\${data.tests.map(test => \`
								<tr>
									<td>\${test.test_id.substring(0, 8)}...</td>
									<td>\${test.url}</td>
									<td><span class="status \${test.status}">\${test.status}</span></td>
									<td>\${new Date(test.created_at).toLocaleString()}</td>
									<td><a href="/test/\${test.test_id}?tenant=\${tenantId}">View</a></td>
								</tr>
							\`).join('')}
						</tbody>
					</table>
				\`;
			} else {
				testsContainer.innerHTML = '<p>No tests yet. Create one above!</p>';
			}
		} catch (error) {
			testsContainer.innerHTML = \`<div class="error">Error loading tests: \${error.message}</div>\`;
		}
	}

	// Load tests on page load
	loadTests();
	
	// Poll for updates every 5 seconds
	setInterval(loadTests, 5000);
}

// Test detail page functionality
if (document.getElementById('test-info')) {
	const urlParams = new URLSearchParams(window.location.search);
	const testId = window.location.pathname.split('/test/')[1]?.split('?')[0];
	const tenantId = urlParams.get('tenant') || 'tenant-1';

	async function loadTestDetails() {
		try {
			const response = await fetch(\`/api/tenant/\${tenantId}/tests/\${testId}\`);
			if (!response.ok) {
				throw new Error('Test not found');
			}

			const test = await response.json();
			document.getElementById('test-info').innerHTML = \`
				<h2>Test Information</h2>
				<p><strong>URL:</strong> \${test.url}</p>
				<p><strong>Status:</strong> <span class="status \${test.status}">\${test.status}</span></p>
				<p><strong>Created:</strong> \${new Date(test.created_at).toLocaleString()}</p>
			\`;

			if (test.metrics_summary) {
				const metrics = test.metrics_summary;
				const formatTime = (ms) => ms ? (ms / 1000).toFixed(2) + 's' : 'N/A';
				const formatBytes = (bytes) => {
					if (!bytes) return 'N/A';
					if (bytes < 1024) return bytes + ' B';
					if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
					return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
				};
				const getScoreClass = (score) => {
					if (!score) return 'score-na';
					if (score >= 90) return 'score-good';
					if (score >= 50) return 'score-average';
					return 'score-poor';
				};
				const getVitalClass = (name, value) => {
					if (value === undefined || value === null) return '';
					const thresholds = {
						lcp: [2500, 4000],
						fcp: [1800, 3000],
						cls: [0.1, 0.25],
						ttfb: [800, 1800],
					};
					const t = thresholds[name];
					if (!t) return '';
					if (value <= t[0]) return 'vital-good';
					if (value <= t[1]) return 'vital-average';
					return 'vital-poor';
				};

				document.getElementById('metrics').innerHTML = \`
					<div class="results-header">
						<div class="score-circle \${getScoreClass(metrics.scores?.performance)}">
							<div class="score-value">\${metrics.scores?.performance || 'N/A'}</div>
							<div class="score-label">Performance</div>
						</div>
						<div class="screenshot-container">
							<img src="/api/tenant/\${tenantId}/tests/\${testId}/screenshot" alt="Page Screenshot" onerror="this.style.display='none'">
						</div>
					</div>

					<h2>Core Web Vitals</h2>
					<div class="vitals-grid">
						<div class="vital-card \${getVitalClass('lcp', metrics.lcp)}">
							<div class="vital-name">Largest Contentful Paint (LCP)</div>
							<div class="vital-value">\${formatTime(metrics.lcp)}</div>
							<div class="vital-threshold">Good: &lt; 2.5s</div>
						</div>
						<div class="vital-card \${getVitalClass('fcp', metrics.fcp)}">
							<div class="vital-name">First Contentful Paint (FCP)</div>
							<div class="vital-value">\${formatTime(metrics.fcp)}</div>
							<div class="vital-threshold">Good: &lt; 1.8s</div>
						</div>
						<div class="vital-card \${getVitalClass('cls', metrics.cls)}">
							<div class="vital-name">Cumulative Layout Shift (CLS)</div>
							<div class="vital-value">\${metrics.cls !== undefined ? metrics.cls.toFixed(3) : 'N/A'}</div>
							<div class="vital-threshold">Good: &lt; 0.1</div>
						</div>
						<div class="vital-card \${getVitalClass('ttfb', metrics.ttfb)}">
							<div class="vital-name">Time to First Byte (TTFB)</div>
							<div class="vital-value">\${formatTime(metrics.ttfb)}</div>
							<div class="vital-threshold">Good: &lt; 800ms</div>
						</div>
					</div>

					<h2>Timing Breakdown</h2>
					<div class="timing-chart">
						<div class="timing-bar">
							<div class="timing-segment dns" style="width: \${Math.min(100, (metrics.dnsTime || 0) / 50)}%"></div>
							<div class="timing-segment connect" style="width: \${Math.min(100, (metrics.connectTime || 0) / 50)}%"></div>
							<div class="timing-segment ssl" style="width: \${Math.min(100, (metrics.sslTime || 0) / 50)}%"></div>
							<div class="timing-segment ttfb" style="width: \${Math.min(100, (metrics.ttfb || 0) / 50)}%"></div>
							<div class="timing-segment content" style="width: \${Math.min(100, ((metrics.loadEvent || 0) - (metrics.ttfb || 0)) / 50)}%"></div>
						</div>
						<div class="timing-legend">
							<span class="legend-item"><span class="legend-color dns"></span>DNS: \${(metrics.dnsTime || 0).toFixed(0)}ms</span>
							<span class="legend-item"><span class="legend-color connect"></span>Connect: \${(metrics.connectTime || 0).toFixed(0)}ms</span>
							<span class="legend-item"><span class="legend-color ssl"></span>SSL: \${(metrics.sslTime || 0).toFixed(0)}ms</span>
							<span class="legend-item"><span class="legend-color ttfb"></span>TTFB: \${(metrics.ttfb || 0).toFixed(0)}ms</span>
							<span class="legend-item"><span class="legend-color content"></span>Content: \${((metrics.loadEvent || 0) - (metrics.ttfb || 0)).toFixed(0)}ms</span>
						</div>
					</div>

					<div class="metrics-grid">
						<div class="metric-card">
							<h3>Speed Index</h3>
							<div class="value">\${formatTime(metrics.speedIndex)}</div>
						</div>
						<div class="metric-card">
							<h3>DOM Interactive</h3>
							<div class="value">\${formatTime(metrics.domInteractive)}</div>
						</div>
						<div class="metric-card">
							<h3>DOM Content Loaded</h3>
							<div class="value">\${formatTime(metrics.domContentLoaded)}</div>
						</div>
						<div class="metric-card">
							<h3>Load Event</h3>
							<div class="value">\${formatTime(metrics.loadEvent)}</div>
						</div>
					</div>

					<h2>Network Summary</h2>
					<div class="metrics-grid">
						<div class="metric-card">
							<h3>Total Requests</h3>
							<div class="value">\${metrics.totalRequests || 0}</div>
						</div>
						<div class="metric-card">
							<h3>Total Size</h3>
							<div class="value">\${formatBytes(metrics.totalBytes)}</div>
						</div>
						<div class="metric-card">
							<h3>Third-Party Requests</h3>
							<div class="value">\${metrics.thirdPartyRequests || 0}</div>
						</div>
						<div class="metric-card">
							<h3>Third-Party Size</h3>
							<div class="value">\${formatBytes(metrics.thirdPartyBytes)}</div>
						</div>
						<div class="metric-card">
							<h3>Render-Blocking Resources</h3>
							<div class="value">\${metrics.renderBlockingResources || 0}</div>
						</div>
						<div class="metric-card">
							<h3>Cache Hit Ratio</h3>
							<div class="value">\${metrics.cacheHitRatio ? (metrics.cacheHitRatio * 100).toFixed(0) + '%' : 'N/A'}</div>
						</div>
					</div>

					<h2>Resource Breakdown</h2>
					<div class="resource-breakdown">
						<table>
							<thead>
								<tr>
									<th>Type</th>
									<th>Count</th>
									<th>Size</th>
								</tr>
							</thead>
							<tbody>
								<tr>
									<td>JavaScript</td>
									<td>\${metrics.resources?.js?.count || 0}</td>
									<td>\${formatBytes(metrics.resources?.js?.bytes)}</td>
								</tr>
								<tr>
									<td>CSS</td>
									<td>\${metrics.resources?.css?.count || 0}</td>
									<td>\${formatBytes(metrics.resources?.css?.bytes)}</td>
								</tr>
								<tr>
									<td>Images</td>
									<td>\${metrics.resources?.images?.count || 0}</td>
									<td>\${formatBytes(metrics.resources?.images?.bytes)}</td>
								</tr>
								<tr>
									<td>Fonts</td>
									<td>\${metrics.resources?.fonts?.count || 0}</td>
									<td>\${formatBytes(metrics.resources?.fonts?.bytes)}</td>
								</tr>
								<tr>
									<td>HTML</td>
									<td>\${metrics.resources?.html?.count || 0}</td>
									<td>\${formatBytes(metrics.resources?.html?.bytes)}</td>
								</tr>
								<tr>
									<td>Other</td>
									<td>\${metrics.resources?.other?.count || 0}</td>
									<td>\${formatBytes(metrics.resources?.other?.bytes)}</td>
								</tr>
							</tbody>
						</table>
					</div>
				\`;
			}

			// Load HAR and render waterfall
			if (test.status === 'complete') {
				loadWaterfall();
			}
		} catch (error) {
			document.getElementById('test-info').innerHTML = \`
				<div class="error">Error loading test: \${error.message}</div>
			\`;
		}
	}

	async function loadWaterfall() {
		try {
			const response = await fetch(\`/api/tenant/\${tenantId}/tests/\${testId}/har\`);
			if (!response.ok) {
				throw new Error('HAR file not found');
			}

			const har = await response.json();
			
			// Use perf-cascade to render waterfall
			if (window.PerfCascade) {
				const waterfall = new window.PerfCascade({
					parentElem: document.getElementById('waterfall'),
					harLog: har.log,
				});
			} else {
				document.getElementById('waterfall').innerHTML = '<p>Waterfall rendering library not loaded</p>';
			}
		} catch (error) {
			document.getElementById('waterfall').innerHTML = \`
				<div class="error">Error loading waterfall: \${error.message}</div>
			\`;
		}
	}

	loadTestDetails();
	
	// Poll for updates if test is still processing
	const checkInterval = setInterval(async () => {
		const response = await fetch(\`/api/tenant/\${tenantId}/tests/\${testId}\`);
		const test = await response.json();
		if (test.status === 'complete' || test.status === 'failed') {
			clearInterval(checkInterval);
			loadTestDetails();
		}
	}, 2000);
}
`;
}
