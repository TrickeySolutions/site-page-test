import { Tenant } from './durable-objects/tenant';
import { FFmpegContainer } from './durable-objects/ffmpeg-container';
import { TestWorkflow } from './workflows/test-workflow';
import type { TestConfig } from './types/test';
import { TraceContext, Logger, MetricsRecorder, createObservability } from './observability';

// Export Durable Objects and Workflows
export { Tenant, FFmpegContainer, TestWorkflow };

export default {
	async fetch(request: Request, env: any, ctx: any): Promise<Response> {
		const startTime = Date.now();
		const url = new URL(request.url);
		const path = url.pathname;
		
		// Create trace context from incoming request
		const traceContext = TraceContext.fromRequest(request);
		const { logger, metrics } = createObservability(env);
		const log = logger.child({ traceContext });

		// API routes - handled by Worker
		if (path.startsWith('/api/')) {
			// WebSocket upgrades must be returned directly without wrapping
			const isWebSocketUpgrade = request.headers.get('Upgrade') === 'websocket';
			
			const response = await handleTenantAPI(path, request, env, ctx, traceContext);
			
			// Don't wrap WebSocket responses - they have special handling
			if (isWebSocketUpgrade) {
				return response;
			}
			
			// Record API metrics for non-WebSocket requests
			const duration = Date.now() - startTime;
			const tenantMatch = path.match(/^\/api\/tenant\/([^/]+)/);
			metrics.recordApiRequest(request.method, path, response.status, duration, tenantMatch?.[1]);
			
			// Add trace headers to response
			const headers = new Headers(response.headers);
			headers.set('x-trace-id', traceContext.traceId);
			headers.set('x-duration-ms', String(duration));
			
			return new Response(response.body, {
				status: response.status,
				statusText: response.statusText,
				headers,
			});
		}

		// Handle /test/[id] routes - serve the static test page
		if (path.startsWith('/test/') && path !== '/test/') {
			// Rewrite to /test/index.html but keep the original URL for client-side routing
			const testPageRequest = new Request(new URL('/test/', request.url).toString(), request);
			return env.ASSETS.fetch(testPageRequest);
		}

		// All other requests are served by static assets (Astro build in /public)
		// Wrangler's assets config handles this automatically
		return env.ASSETS.fetch(request);
	},
} as any;

async function handleTenantAPI(
	path: string,
	request: Request,
	env: any,
	ctx: any,
	traceContext?: TraceContext,
): Promise<Response> {
	const url = new URL(request.url);
	const { logger, metrics } = createObservability(env);
	
	// Extract tenant ID from path: /api/tenant/:tenant_id/...
	const tenantMatch = path.match(/^\/api\/tenant\/([^/]+)/);
	if (!tenantMatch) {
		return new Response('Invalid tenant ID', { status: 400 });
	}

	const tenantId = tenantMatch[1];
	const log = logger.child({ tenantId, traceContext });
	const tenantIdObj = env.TENANT.idFromName(tenantId);
	const tenant = env.TENANT.get(tenantIdObj);

	// WebSocket upgrade for real-time updates
	if (path.endsWith('/ws') && request.headers.get('Upgrade') === 'websocket') {
		// Forward WebSocket upgrade request to Tenant DO
		return tenant.fetch('http://tenant/ws', {
			headers: request.headers,
		});
	}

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

		// Log test creation event
		log.info('test.created', 'Test created', {
			testId: testRecord.test_id,
			url: testRecord.url,
			r2Path: testRecord.r2_path,
		});
		metrics.recordTestEvent('created', tenantId, testRecord.test_id, testRecord.url);

		// Use Cloudflare Workflows API for durable, long-running task execution
		// This survives beyond the request context and won't timeout
		try {
			log.info('workflow.step.started', 'Creating workflow', { testId: testRecord.test_id });
			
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
			
			log.info('workflow.step.completed', 'Workflow created', { 
				testId: testRecord.test_id, 
				workflowId: workflowHandle.id 
			});
		} catch (error) {
			const errorMessage = error instanceof Error ? error.message : String(error);
			log.error('workflow.step.failed', 'Failed to create workflow', {
				testId: testRecord.test_id,
				error: errorMessage,
			});
			metrics.recordTestEvent('failed', tenantId, testRecord.test_id, testRecord.url, { error: errorMessage });
			
			// Update test status to failed since workflow couldn't start
			try {
				await tenant.fetch(`http://tenant/tests/${testRecord.test_id}`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						status: 'failed',
						error: 'Failed to start workflow: ' + errorMessage,
					}),
				});
			} catch (updateError) {
				log.error('test.failed', 'Failed to update test status', {
					testId: testRecord.test_id,
					error: updateError instanceof Error ? updateError.message : String(updateError),
				});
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

	// Console logs endpoint
	const consoleMatch = path.match(/\/tests\/([^/]+)\/console$/);
	if (consoleMatch && request.method === 'GET') {
		const testId = consoleMatch[1];
		
		const testResponse = await tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
		if (!testResponse.ok) return testResponse;

		const test = await testResponse.json() as { r2_path: string };
		const consoleKey = `${test.r2_path}/console.json`;

		const consoleObject = await env.TEST_ARTIFACTS.get(consoleKey);
		if (!consoleObject) {
			// Return empty array if no console logs were captured
			return new Response('[]', {
				headers: { 'Content-Type': 'application/json' },
			});
		}

		return new Response(consoleObject.body, {
			headers: { 'Content-Type': 'application/json' },
		});
	}

	// Vitals details endpoint
	const vitalsMatch = path.match(/\/tests\/([^/]+)\/vitals-details$/);
	if (vitalsMatch && request.method === 'GET') {
		const testId = vitalsMatch[1];
		
		const testResponse = await tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
		if (!testResponse.ok) return testResponse;

		const test = await testResponse.json() as { r2_path: string };
		const vitalsKey = `${test.r2_path}/vitals-details.json`;

		const vitalsObject = await env.TEST_ARTIFACTS.get(vitalsKey);
		if (!vitalsObject) {
			return new Response('{}', {
				headers: { 'Content-Type': 'application/json' },
			});
		}

		return new Response(vitalsObject.body, {
			headers: { 'Content-Type': 'application/json' },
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

	// Video metadata endpoint
	const videoMetadataMatch = path.match(/\/tests\/([^/]+)\/video-metadata$/);
	if (videoMetadataMatch && request.method === 'GET') {
		const testId = videoMetadataMatch[1];
		
		const testResponse = await tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
		if (!testResponse.ok) return testResponse;
		
		const test = await testResponse.json() as { r2_path: string };
		const metadataKey = `${test.r2_path}/video-metadata.json`;
		const metadataObject = await env.TEST_ARTIFACTS.get(metadataKey);
		
		if (!metadataObject) {
			return new Response(JSON.stringify({ error: 'Video metadata not found' }), {
				status: 404,
				headers: { 'Content-Type': 'application/json' }
			});
		}
		
		return new Response(metadataObject.body, {
			headers: { 'Content-Type': 'application/json' }
		});
	}

	// Frames endpoint - get individual frame or list frames
	const frameMatch = path.match(/\/tests\/([^/]+)\/frames(?:\/(\d+))?$/);
	if (frameMatch && request.method === 'GET') {
		const testId = frameMatch[1];
		const frameNum = frameMatch[2];
		
		const testResponse = await tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
		if (!testResponse.ok) return testResponse;
		
		const test = await testResponse.json() as { r2_path: string };
		
		if (frameNum !== undefined) {
			// Get specific frame - try both JPEG (new) and PNG (legacy)
			const frameIndex = parseInt(frameNum, 10);
			const paddedNum5 = String(frameIndex).padStart(5, '0');
			const paddedNum4 = String(frameIndex).padStart(4, '0');
			
			// Try JPEG first (new format with 5-digit padding)
			let frameKey = `${test.r2_path}/frames/frame_${paddedNum5}.jpg`;
			let frameObject = await env.TEST_ARTIFACTS.get(frameKey);
			let contentType = 'image/jpeg';
			
			// Fall back to PNG (legacy format with 4-digit padding)
			if (!frameObject) {
				frameKey = `${test.r2_path}/frames/frame_${paddedNum4}.png`;
				frameObject = await env.TEST_ARTIFACTS.get(frameKey);
				contentType = 'image/png';
			}
			
			if (!frameObject) {
				return new Response(JSON.stringify({ error: 'Frame not found' }), { 
					status: 404,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			
			// Log frame details for debugging
			console.log(`[Frames] Serving frame ${frameIndex}: ${frameKey}, size: ${frameObject.size}, type: ${contentType}`);
			
			return new Response(frameObject.body, {
				headers: {
					'Content-Type': contentType,
					'Cache-Control': 'public, max-age=31536000',
				},
			});
		} else {
			// List all frames
			const framesPrefix = `${test.r2_path}/frames/`;
			const framesList = await env.TEST_ARTIFACTS.list({ prefix: framesPrefix, limit: 1000 });
			
			console.log(`[Frames] Found ${framesList.objects?.length || 0} frames in ${framesPrefix}`);
			
			// Sort by key to ensure correct order
			const sortedObjects = (framesList.objects || []).sort((a: any, b: any) => 
				a.key.localeCompare(b.key)
			);
			
			const frames = sortedObjects.map((obj: any, i: number) => ({
				index: i,
				key: obj.key,
				url: `/api/tenant/${tenantId}/tests/${testId}/frames/${i}`,
			}));
			
			return new Response(JSON.stringify({ frames, count: frames.length }), {
				headers: { 'Content-Type': 'application/json' }
			});
		}
	}

	// Video endpoint - GET to retrieve/check, POST to generate
	const videoMatch = path.match(/\/tests\/([^/]+)\/video$/);
	if (videoMatch) {
		const testId = videoMatch[1];
		
		const testResponse = await tenant.fetch(`http://tenant/tests/${testId}`, { method: 'GET' });
		if (!testResponse.ok) return testResponse;

		const test = await testResponse.json() as { r2_path: string; url: string };
		
		if (request.method === 'GET') {
			// Check Accept header to determine if we should return video or metadata
			const acceptHeader = request.headers.get('Accept') || '';
			const wantsVideo = acceptHeader.includes('video/') || acceptHeader === '*/*';
			
			// Check if actual MP4 video exists
			const videoKey = `${test.r2_path}/video.mp4`;
			const videoObject = await env.TEST_ARTIFACTS.get(videoKey);
			
			if (videoObject && wantsVideo) {
				// Serve the actual video file
				return new Response(videoObject.body, {
					headers: {
						'Content-Type': 'video/mp4',
						'Cache-Control': 'public, max-age=31536000',
						'Accept-Ranges': 'bytes',
					}
				});
			}
			
			// Check for metadata (either real video or fallback filmstrip)
			const metadataKey = `${test.r2_path}/video-metadata.json`;
			const metadataObject = await env.TEST_ARTIFACTS.get(metadataKey);
			
			if (!metadataObject) {
				// Check if frames exist
				const framesPrefix = `${test.r2_path}/frames/`;
				const framesList = await env.TEST_ARTIFACTS.list({ prefix: framesPrefix, limit: 10 });
				const hasFrames = (framesList.objects?.length || 0) > 0;
				
				return new Response(JSON.stringify({ 
					error: 'Video not ready. Click generate to create one.',
					hasFrames,
					hasVideo: false,
				}), { 
					status: 404,
					headers: { 'Content-Type': 'application/json' }
				});
			}
			
			const metadata = await metadataObject.json() as any;
			return new Response(JSON.stringify({
				ready: true,
				hasVideo: metadata.hasVideo || !!videoObject,
				videoSize: metadata.videoSize,
				fallbackMode: metadata.fallbackMode || false,
				frameCount: metadata.frameCount,
				totalDuration: metadata.totalDuration,
				actualFps: metadata.actualFps,
				resolution: metadata.resolution,
				framesUrl: `/api/tenant/${tenantId}/tests/${testId}/frames`,
				videoUrl: metadata.hasVideo ? `/api/tenant/${tenantId}/tests/${testId}/video` : null,
			}), {
				headers: { 'Content-Type': 'application/json' }
			});
		}
		
		if (request.method === 'POST') {
			// Check if frames exist
			const framesPrefix = `${test.r2_path}/frames/`;
			const framesList = await env.TEST_ARTIFACTS.list({ prefix: framesPrefix });
			
			if (!framesList.objects || framesList.objects.length === 0) {
				return new Response(JSON.stringify({ 
					error: 'No frames available. Run a new test to capture frames.' 
				}), { 
					status: 400,
					headers: { 'Content-Type': 'application/json' }
				});
			}

			// Trigger video processing via FFmpeg container DO
			try {
				const containerId = env.FFMPEG_CONTAINER.idFromName('ffmpeg-processor');
				const container = env.FFMPEG_CONTAINER.get(containerId);
				
				const containerResponse = await container.fetch('http://container/process-video', {
					method: 'POST',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify({
						tenantId,
						testId,
						r2Path: test.r2_path,
					}),
				});

				if (!containerResponse.ok) {
					const errorText = await containerResponse.text();
					throw new Error(errorText);
				}

				const result = await containerResponse.json() as any;
				return new Response(JSON.stringify({
					success: true,
					frameCount: result.frameCount,
					message: result.message,
				}), {
					headers: { 'Content-Type': 'application/json' }
				});
			} catch (error) {
				console.error('[Video] Error:', error);
				return new Response(JSON.stringify({ 
					error: 'Failed: ' + (error instanceof Error ? error.message : String(error))
				}), { 
					status: 500,
					headers: { 'Content-Type': 'application/json' }
				});
			}
		}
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

/* Results header with score and screenshot - WebPageTest style */
.results-header {
	display: grid;
	grid-template-columns: 160px 1fr 300px;
	gap: 30px;
	margin-bottom: 30px;
	padding: 25px;
	background: linear-gradient(135deg, #1a1a2e 0%, #16213e 100%);
	border-radius: 12px;
	color: white;
	align-items: center;
}

.score-section {
	display: flex;
	flex-direction: column;
	align-items: center;
	gap: 10px;
}

.score-circle {
	width: 130px;
	height: 130px;
	border-radius: 50%;
	display: flex;
	flex-direction: column;
	align-items: center;
	justify-content: center;
	background: white;
	box-shadow: 0 4px 15px rgba(0,0,0,0.3);
	position: relative;
}

.score-circle::before {
	content: '';
	position: absolute;
	width: 140px;
	height: 140px;
	border-radius: 50%;
	border: 3px solid rgba(255,255,255,0.2);
}

.score-circle.score-good { border: 6px solid #0cce6b; }
.score-circle.score-average { border: 6px solid #ffa400; }
.score-circle.score-poor { border: 6px solid #ff4e42; }
.score-circle.score-na { border: 6px solid #888; }

.score-value {
	font-size: 42px;
	font-weight: 800;
	color: #333;
	line-height: 1;
}

.score-label {
	font-size: 11px;
	color: #666;
	text-transform: uppercase;
	letter-spacing: 1px;
	font-weight: 600;
}

.key-metrics {
	display: grid;
	grid-template-columns: repeat(2, 1fr);
	gap: 15px;
}

.key-metric {
	background: rgba(255,255,255,0.1);
	padding: 15px;
	border-radius: 8px;
	backdrop-filter: blur(5px);
}

.key-metric-label {
	font-size: 11px;
	color: rgba(255,255,255,0.7);
	text-transform: uppercase;
	margin-bottom: 5px;
}

.key-metric-value {
	font-size: 24px;
	font-weight: 700;
	color: white;
}

.key-metric-value.good { color: #0cce6b; }
.key-metric-value.average { color: #ffa400; }
.key-metric-value.poor { color: #ff4e42; }

.screenshot-section {
	display: flex;
	flex-direction: column;
	gap: 10px;
}

.screenshot-container {
	position: relative;
	border-radius: 8px;
	overflow: hidden;
	box-shadow: 0 4px 15px rgba(0,0,0,0.3);
	background: #000;
}

.screenshot-container img {
	width: 100%;
	display: block;
	border-radius: 8px;
}

.video-btn {
	background: linear-gradient(135deg, #667eea 0%, #764ba2 100%);
	color: white;
	border: none;
	padding: 10px 20px;
	border-radius: 6px;
	cursor: pointer;
	font-weight: 600;
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 8px;
	transition: transform 0.2s, box-shadow 0.2s;
}

.video-btn:hover {
	transform: translateY(-2px);
	box-shadow: 0 4px 12px rgba(102, 126, 234, 0.4);
}

.video-btn:disabled {
	opacity: 0.6;
	cursor: not-allowed;
	transform: none;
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

/* Custom Waterfall Chart */
.waterfall-container {
	margin: 20px 0;
	overflow-x: auto;
}

.waterfall-chart {
	min-width: 800px;
	font-size: 12px;
}

.waterfall-header {
	display: grid;
	grid-template-columns: 250px 1fr 80px;
	background: #f5f5f5;
	padding: 8px 10px;
	font-weight: 600;
	border-bottom: 2px solid #ddd;
	gap: 10px;
}

.waterfall-timeline {
	display: flex;
	justify-content: space-between;
	font-size: 10px;
	color: #666;
}

.waterfall-row {
	display: grid;
	grid-template-columns: 250px 1fr 80px;
	padding: 6px 10px;
	border-bottom: 1px solid #eee;
	align-items: center;
	gap: 10px;
}

.waterfall-row:hover {
	background: #f8f9fa;
}

.waterfall-url {
	white-space: nowrap;
	overflow: hidden;
	text-overflow: ellipsis;
	color: #333;
}

.waterfall-bar-container {
	height: 16px;
	position: relative;
	background: #f0f0f0;
	border-radius: 2px;
}

.waterfall-bar {
	position: absolute;
	height: 100%;
	border-radius: 2px;
	min-width: 2px;
}

.waterfall-bar.blocked { background: #ccc; }
.waterfall-bar.dns { background: #8884d8; }
.waterfall-bar.connect { background: #82ca9d; }
.waterfall-bar.ssl { background: #ffc658; }
.waterfall-bar.send { background: #ff7300; }
.waterfall-bar.wait { background: #00c49f; }
.waterfall-bar.receive { background: #0088fe; }

.waterfall-bar.type-html { background: #e74c3c; }
.waterfall-bar.type-js { background: #f39c12; }
.waterfall-bar.type-css { background: #9b59b6; }
.waterfall-bar.type-img { background: #3498db; }
.waterfall-bar.type-font { background: #1abc9c; }
.waterfall-bar.type-other { background: #95a5a6; }

.waterfall-size {
	text-align: right;
	color: #666;
}

.waterfall-legend {
	display: flex;
	flex-wrap: wrap;
	gap: 15px;
	margin-top: 15px;
	padding: 10px;
	background: #f8f9fa;
	border-radius: 6px;
}

.waterfall-legend-item {
	display: flex;
	align-items: center;
	font-size: 11px;
	color: #666;
}

.waterfall-legend-color {
	width: 14px;
	height: 14px;
	border-radius: 3px;
	margin-right: 5px;
}

/* Milestone markers */
.waterfall-milestones {
	position: relative;
	height: 20px;
	margin-top: 10px;
}

.milestone-line {
	position: absolute;
	top: 0;
	bottom: 0;
	width: 2px;
	opacity: 0.7;
}

.milestone-line.fcp { background: #0cce6b; }
.milestone-line.lcp { background: #ff4e42; }
.milestone-line.dcl { background: #ffa400; }
.milestone-line.load { background: #8884d8; }

.milestone-label {
	position: absolute;
	top: -15px;
	font-size: 9px;
	white-space: nowrap;
	transform: translateX(-50%);
}

/* Video modal */
.video-modal {
	position: fixed;
	top: 0;
	left: 0;
	right: 0;
	bottom: 0;
	background: rgba(0,0,0,0.8);
	display: flex;
	align-items: center;
	justify-content: center;
	z-index: 1000;
}

.video-modal-content {
	background: white;
	border-radius: 12px;
	padding: 20px;
	max-width: 90%;
	max-height: 90%;
	position: relative;
	overflow-y: auto;
	overflow-x: hidden;
}

.video-modal-close {
	position: absolute;
	top: 10px;
	right: 10px;
	background: #333;
	color: white;
	border: none;
	border-radius: 50%;
	width: 30px;
	height: 30px;
	cursor: pointer;
	font-size: 18px;
}

.video-modal video {
	max-width: 100%;
	max-height: 70vh;
	border-radius: 8px;
}

.video-status {
	text-align: center;
	padding: 20px;
	color: #666;
}

@media (max-width: 900px) {
	.results-header {
		grid-template-columns: 1fr;
		text-align: center;
	}
	
	.score-section {
		order: 1;
	}
	
	.key-metrics {
		order: 2;
	}
	
	.screenshot-section {
		order: 3;
	}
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

				const getMetricClass = (name, value) => {
					const thresholds = { lcp: [2500, 4000], fcp: [1800, 3000], ttfb: [800, 1800] };
					const t = thresholds[name];
					if (!t || !value) return '';
					if (value <= t[0]) return 'good';
					if (value <= t[1]) return 'average';
					return 'poor';
				};

				document.getElementById('metrics').innerHTML = \`
					<div class="results-header">
						<div class="score-section">
							<div class="score-circle \${getScoreClass(metrics.scores?.performance)}">
								<div class="score-value">\${metrics.scores?.performance || '—'}</div>
								<div class="score-label">Performance</div>
							</div>
						</div>
						
						<div class="key-metrics">
							<div class="key-metric">
								<div class="key-metric-label">LCP</div>
								<div class="key-metric-value \${getMetricClass('lcp', metrics.lcp)}">\${formatTime(metrics.lcp)}</div>
							</div>
							<div class="key-metric">
								<div class="key-metric-label">FCP</div>
								<div class="key-metric-value \${getMetricClass('fcp', metrics.fcp)}">\${formatTime(metrics.fcp)}</div>
							</div>
							<div class="key-metric">
								<div class="key-metric-label">CLS</div>
								<div class="key-metric-value">\${metrics.cls !== undefined && metrics.cls !== null ? metrics.cls.toFixed(3) : '0.000'}</div>
							</div>
							<div class="key-metric">
								<div class="key-metric-label">TTFB</div>
								<div class="key-metric-value \${getMetricClass('ttfb', metrics.ttfb)}">\${formatTime(metrics.ttfb)}</div>
							</div>
						</div>
						
						<div class="screenshot-section">
							<div class="screenshot-container">
								<img src="/api/tenant/\${tenantId}/tests/\${testId}/screenshot" alt="Page Screenshot" onerror="this.parentElement.innerHTML='<div style=\\'padding:40px;text-align:center;color:#666\\'>No screenshot</div>'">
							</div>
							<button class="video-btn" onclick="generateVideo()" id="video-btn">
								<span>▶</span> Generate Video
							</button>
						</div>
					</div>

					<h2>Core Web Vitals</h2>
					<div class="vitals-grid">
						<div class="vital-card \${getVitalClass('lcp', metrics.lcp)}">
							<div class="vital-name">Largest Contentful Paint (LCP)</div>
							<div class="vital-value">\${formatTime(metrics.lcp)}</div>
							<div class="vital-threshold">Good: &lt; 2.5s | Needs Improvement: &lt; 4s</div>
						</div>
						<div class="vital-card \${getVitalClass('fcp', metrics.fcp)}">
							<div class="vital-name">First Contentful Paint (FCP)</div>
							<div class="vital-value">\${formatTime(metrics.fcp)}</div>
							<div class="vital-threshold">Good: &lt; 1.8s | Needs Improvement: &lt; 3s</div>
						</div>
						<div class="vital-card \${getVitalClass('cls', metrics.cls)}">
							<div class="vital-name">Cumulative Layout Shift (CLS)</div>
							<div class="vital-value">\${metrics.cls !== undefined && metrics.cls !== null ? metrics.cls.toFixed(3) : '0.000'}</div>
							<div class="vital-threshold">Good: &lt; 0.1 | Needs Improvement: &lt; 0.25</div>
						</div>
						<div class="vital-card \${getVitalClass('ttfb', metrics.ttfb)}">
							<div class="vital-name">Time to First Byte (TTFB)</div>
							<div class="vital-value">\${formatTime(metrics.ttfb)}</div>
							<div class="vital-threshold">Good: &lt; 800ms | Needs Improvement: &lt; 1.8s</div>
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
		const waterfallEl = document.getElementById('waterfall');
		try {
			const response = await fetch(\`/api/tenant/\${tenantId}/tests/\${testId}/har\`);
			if (!response.ok) {
				throw new Error('HAR file not found');
			}

			const har = await response.json();
			const entries = har.log?.entries || [];
			
			if (entries.length === 0) {
				waterfallEl.innerHTML = '<p style="padding:20px;color:#666">No network requests recorded</p>';
				return;
			}

			// Calculate timing range
			const startTime = new Date(entries[0]?.startedDateTime || 0).getTime();
			let maxTime = 0;
			entries.forEach(e => {
				const entryStart = new Date(e.startedDateTime).getTime() - startTime;
				const entryEnd = entryStart + e.time;
				if (entryEnd > maxTime) maxTime = entryEnd;
			});
			maxTime = Math.max(maxTime, 1000); // At least 1 second

			const formatSize = (bytes) => {
				if (!bytes) return '—';
				if (bytes < 1024) return bytes + ' B';
				if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
				return (bytes / (1024 * 1024)).toFixed(2) + ' MB';
			};

			const getResourceType = (entry) => {
				const mime = entry.response?.content?.mimeType || '';
				const url = entry.request?.url || '';
				if (mime.includes('html') || url.match(/\\.html?(\\?|$)/)) return 'html';
				if (mime.includes('javascript') || url.match(/\\.(js|mjs)(\\?|$)/)) return 'js';
				if (mime.includes('css') || url.match(/\\.css(\\?|$)/)) return 'css';
				if (mime.includes('image') || url.match(/\\.(png|jpg|jpeg|gif|webp|svg|ico)(\\?|$)/)) return 'img';
				if (mime.includes('font') || url.match(/\\.(woff2?|ttf|otf|eot)(\\?|$)/)) return 'font';
				return 'other';
			};

			const getUrlDisplay = (url) => {
				try {
					const u = new URL(url);
					return u.pathname.split('/').pop() || u.pathname || url;
				} catch {
					return url.substring(0, 50);
				}
			};

			// Generate timeline markers
			const timeMarkers = [];
			for (let t = 0; t <= maxTime; t += Math.ceil(maxTime / 5 / 100) * 100) {
				timeMarkers.push(t);
			}
			timeMarkers.push(maxTime);

			let html = \`
				<div class="waterfall-container">
					<div class="waterfall-chart">
						<div class="waterfall-header">
							<div>Resource</div>
							<div class="waterfall-timeline">
								\${timeMarkers.map(t => '<span>' + (t/1000).toFixed(1) + 's</span>').join('')}
							</div>
							<div style="text-align:right">Size</div>
						</div>
			\`;

			entries.slice(0, 50).forEach((entry, i) => {
				const entryStart = new Date(entry.startedDateTime).getTime() - startTime;
				const duration = entry.time || 0;
				const leftPct = (entryStart / maxTime) * 100;
				const widthPct = Math.max(0.5, (duration / maxTime) * 100);
				const type = getResourceType(entry);
				const size = entry.response?.content?.size || entry.response?.bodySize || 0;
				const url = getUrlDisplay(entry.request?.url || '');

				html += \`
					<div class="waterfall-row" title="\${entry.request?.url}\\nTime: \${duration.toFixed(0)}ms\\nSize: \${formatSize(size)}">
						<div class="waterfall-url">\${url}</div>
						<div class="waterfall-bar-container">
							<div class="waterfall-bar type-\${type}" style="left: \${leftPct}%; width: \${widthPct}%"></div>
						</div>
						<div class="waterfall-size">\${formatSize(size)}</div>
					</div>
				\`;
			});

			if (entries.length > 50) {
				html += '<div style="padding:10px;color:#666;font-style:italic">... and ' + (entries.length - 50) + ' more requests</div>';
			}

			html += \`
					</div>
					<div class="waterfall-legend">
						<div class="waterfall-legend-item"><div class="waterfall-legend-color" style="background:#e74c3c"></div>HTML</div>
						<div class="waterfall-legend-item"><div class="waterfall-legend-color" style="background:#f39c12"></div>JavaScript</div>
						<div class="waterfall-legend-item"><div class="waterfall-legend-color" style="background:#9b59b6"></div>CSS</div>
						<div class="waterfall-legend-item"><div class="waterfall-legend-color" style="background:#3498db"></div>Images</div>
						<div class="waterfall-legend-item"><div class="waterfall-legend-color" style="background:#1abc9c"></div>Fonts</div>
						<div class="waterfall-legend-item"><div class="waterfall-legend-color" style="background:#95a5a6"></div>Other</div>
					</div>
				</div>
			\`;

			waterfallEl.innerHTML = html;
		} catch (error) {
			waterfallEl.innerHTML = \`
				<div class="error">Error loading waterfall: \${error.message}</div>
			\`;
		}
	}

	// Track video state
	let videoReady = false;
	let hasRealVideo = false;

	// Video generation and playback
	window.generateVideo = async function() {
		const btn = document.getElementById('video-btn');
		
		// If video is already ready, play it instead of regenerating
		if (videoReady) {
			if (hasRealVideo) {
				showVideoPlayer();
			} else {
				showFilmstripPlayer();
			}
			return;
		}
		
		btn.disabled = true;
		btn.innerHTML = '<span>⏳</span> Generating video...';
		console.log('[Video] Starting video generation...');

		try {
			const response = await fetch(\`/api/tenant/\${tenantId}/tests/\${testId}/video\`, {
				method: 'POST'
			});

			const result = await response.json();
			console.log('[Video] Response:', result);
			
			if (!response.ok) {
				throw new Error(result.error || 'Failed to generate video');
			}

			if (result.fallbackMode) {
				// Container not available - use filmstrip
				console.log('[Video] Fallback mode - filmstrip');
				videoReady = true;
				hasRealVideo = false;
				btn.innerHTML = '<span>🎬</span> Watch Filmstrip';
				btn.disabled = false;
			} else if (result.videoSize) {
				// Real video generated
				console.log('[Video] Video ready:', result.videoSize, 'bytes');
				videoReady = true;
				hasRealVideo = true;
				const sizeMB = (result.videoSize / 1024 / 1024).toFixed(1);
				btn.innerHTML = \`<span>🎬</span> Watch Video (\${sizeMB}MB)\`;
				btn.disabled = false;
			} else {
				// Unexpected response, check status
				console.log('[Video] Unexpected response, checking status...');
				setTimeout(checkVideoStatus, 1000);
			}
		} catch (error) {
			console.error('[Video] Error:', error);
			alert('Error: ' + error.message);
			btn.disabled = false;
			btn.innerHTML = '<span>▶</span> Generate Video';
		}
	};

	async function checkVideoStatus() {
		try {
			console.log('[Video] Checking video status...');
			const response = await fetch(\`/api/tenant/\${tenantId}/tests/\${testId}/video\`);
			const data = await response.json();
			console.log('[Video] Status response:', data);
			
			const btn = document.getElementById('video-btn');
			
			if (response.ok && data.ready) {
				if (data.hasVideo && !data.fallbackMode) {
					// Real MP4 video available
					console.log('[Video] Real video available');
					videoReady = true;
					hasRealVideo = true;
					const sizeMB = data.videoSize ? (data.videoSize / 1024 / 1024).toFixed(1) : '?';
					btn.innerHTML = \`<span>🎬</span> Watch Video (\${sizeMB}MB)\`;
					btn.disabled = false;
				} else if (data.frameCount > 0) {
					// Filmstrip fallback mode
					console.log('[Video] Filmstrip available:', data.frameCount, 'frames');
					videoReady = true;
					hasRealVideo = false;
					btn.innerHTML = \`<span>🎬</span> Watch Filmstrip (\${data.frameCount} frames)\`;
					btn.disabled = false;
				}
			} else if (data.hasFrames) {
				// Has frames but no video yet
				console.log('[Video] Frames exist, no video yet');
				btn.innerHTML = '<span>▶</span> Generate Video';
				btn.disabled = false;
			}
		} catch (e) { 
			console.error('[Video] Status check error:', e); 
		}
	}

	// Show real MP4 video player
	function showVideoPlayer() {
		const modal = document.createElement('div');
		modal.className = 'video-modal';
		modal.innerHTML = \`
			<div class="video-modal-content" style="max-width: 1000px;">
				<button class="video-modal-close" onclick="this.parentElement.parentElement.remove()">×</button>
				<h3 style="margin: 0 0 15px; color: #333;">Page Load Video</h3>
				<video controls autoplay style="width: 100%; border-radius: 8px; background: #000;">
					<source src="/api/tenant/\${tenantId}/tests/\${testId}/video" type="video/mp4">
					Your browser does not support video playback.
				</video>
				<div style="margin-top: 10px; font-size: 13px; color: #666;">
					<a href="/api/tenant/\${tenantId}/tests/\${testId}/video" download="page-load-video.mp4" 
					   style="color: #667eea; text-decoration: none;">⬇️ Download MP4</a>
				</div>
			</div>
		\`;
		modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
		document.body.appendChild(modal);
	}

	async function showFilmstripPlayer() {
		// Create modal with loading state
		const modal = document.createElement('div');
		modal.className = 'video-modal';
		modal.innerHTML = \`
			<div class="video-modal-content" style="max-width: 1000px; min-width: 700px;">
				<button class="video-modal-close" onclick="this.parentElement.parentElement.remove()">×</button>
				<h3 style="margin: 0 0 15px; color: #333;">Page Load Video <span id="filmstrip-stats" style="font-weight: normal; font-size: 14px; color: #666;"></span></h3>
				<div class="filmstrip-player">
					<div id="filmstrip-loading" style="text-align: center; padding: 60px; color: #666;">
						<div style="font-size: 32px; margin-bottom: 15px;">🎬</div>
						Loading video frames...
					</div>
					<img id="filmstrip-frame" style="width: 100%; max-height: 60vh; object-fit: contain; border-radius: 8px; background: #000; display: none;" alt="Frame">
					<div id="filmstrip-controls" style="margin-top: 15px; display: none; flex-direction: column; gap: 12px;">
						<div style="display: flex; align-items: center; gap: 15px;">
							<button id="filmstrip-play" style="padding: 10px 24px; border-radius: 6px; border: none; background: #667eea; color: white; cursor: pointer; font-weight: 600; font-size: 14px;">▶ Play</button>
							<input type="range" id="filmstrip-slider" min="0" max="100" value="0" style="flex: 1; cursor: pointer; height: 6px;">
							<span id="filmstrip-time" style="color: #333; min-width: 120px; font-family: monospace; font-size: 14px;">0ms / 0ms</span>
						</div>
						<div style="display: flex; align-items: center; gap: 15px; font-size: 13px; color: #666;">
							<span>Speed:</span>
							<button class="speed-btn" data-speed="0.25" style="padding: 4px 10px; border: 1px solid #ddd; background: white; border-radius: 4px; cursor: pointer;">0.25x</button>
							<button class="speed-btn" data-speed="0.5" style="padding: 4px 10px; border: 1px solid #ddd; background: white; border-radius: 4px; cursor: pointer;">0.5x</button>
							<button class="speed-btn active" data-speed="1" style="padding: 4px 10px; border: 1px solid #667eea; background: #667eea; color: white; border-radius: 4px; cursor: pointer;">1x</button>
							<button class="speed-btn" data-speed="2" style="padding: 4px 10px; border: 1px solid #ddd; background: white; border-radius: 4px; cursor: pointer;">2x</button>
							<button class="speed-btn" data-speed="4" style="padding: 4px 10px; border: 1px solid #ddd; background: white; border-radius: 4px; cursor: pointer;">4x</button>
							<span style="margin-left: auto;" id="filmstrip-fps"></span>
						</div>
					</div>
					<div id="filmstrip-strip" style="display: none; gap: 4px; margin-top: 15px; overflow-x: auto; padding: 10px 0; background: #f5f5f5; border-radius: 8px;">
					</div>
					<div id="filmstrip-error" style="display: none; color: #ff4e42; padding: 20px; text-align: center;"></div>
				</div>
			</div>
		\`;
		modal.onclick = (e) => { if (e.target === modal) modal.remove(); };
		document.body.appendChild(modal);

		const loadingEl = document.getElementById('filmstrip-loading');
		const frameImg = document.getElementById('filmstrip-frame');
		const controlsEl = document.getElementById('filmstrip-controls');
		const stripEl = document.getElementById('filmstrip-strip');
		const errorEl = document.getElementById('filmstrip-error');
		const statsEl = document.getElementById('filmstrip-stats');
		const fpsEl = document.getElementById('filmstrip-fps');

		try {
			// Load frames list and metadata in parallel
			const [framesResponse, metadataResponse] = await Promise.all([
				fetch(\`/api/tenant/\${tenantId}/tests/\${testId}/frames\`),
				fetch(\`/api/tenant/\${tenantId}/tests/\${testId}/video-metadata\`).catch(() => null)
			]);
			
			const framesData = await framesResponse.json();
			let metadata = null;
			if (metadataResponse && metadataResponse.ok) {
				metadata = await metadataResponse.json();
			}
			
			console.log('Frames:', framesData.count, 'Metadata:', metadata);
			
			if (!framesData.frames || framesData.frames.length === 0) {
				loadingEl.style.display = 'none';
				errorEl.style.display = 'block';
				errorEl.textContent = 'No frames captured. Run a new test to capture page load video.';
				return;
			}

			const frames = framesData.frames;
			const timestamps = metadata?.timestamps || frames.map((_, i) => i * (1000 / 30)); // Default 30fps if no metadata
			const totalDuration = metadata?.totalDuration || timestamps[timestamps.length - 1] || (frames.length * 33);
			const actualFps = metadata?.actualFps || (frames.length / (totalDuration / 1000));
			
			let currentFrame = 0;
			let isPlaying = false;
			let playInterval;
			let playbackSpeed = 1;

			// Update stats
			statsEl.textContent = \`(\${frames.length} frames, \${(totalDuration / 1000).toFixed(2)}s)\`;
			fpsEl.textContent = \`Captured at \${actualFps.toFixed(1)} fps\`;

			// Hide loading, show player
			loadingEl.style.display = 'none';
			frameImg.style.display = 'block';
			controlsEl.style.display = 'flex';
			stripEl.style.display = 'flex';

			const slider = document.getElementById('filmstrip-slider');
			const playBtn = document.getElementById('filmstrip-play');
			const timeDisplay = document.getElementById('filmstrip-time');

			slider.max = frames.length - 1;

			// Set up image error handling
			frameImg.onerror = () => {
				console.error('Frame failed to load:', frameImg.src);
				frameImg.alt = 'Failed to load frame';
				frameImg.style.background = '#ff4e42';
			};
			frameImg.onload = () => {
				console.log('Frame loaded successfully');
				frameImg.style.background = '#000';
			};

			// Load first frame
			console.log('Loading first frame:', frames[0].url);
			frameImg.src = frames[0].url;

			// Preload more frames in background
			const preloadedFrames = [];
			let preloadIndex = 1;
			const preloadNext = () => {
				if (preloadIndex < Math.min(frames.length, 100)) {
					const img = new Image();
					img.src = frames[preloadIndex].url;
					preloadedFrames[preloadIndex] = img;
					preloadIndex++;
					setTimeout(preloadNext, 50);
				}
			};
			setTimeout(preloadNext, 100);

			// Create thumbnail strip (show every Nth frame for large videos)
			const thumbInterval = Math.max(1, Math.floor(frames.length / 30));
			for (let i = 0; i < frames.length; i += thumbInterval) {
				const thumb = document.createElement('img');
				thumb.src = frames[i].url;
				thumb.style.cssText = 'height: 50px; width: auto; cursor: pointer; border-radius: 3px; border: 2px solid transparent; opacity: 0.7; transition: all 0.15s; background: #000;';
				thumb.dataset.frame = i;
				thumb.onclick = () => {
					currentFrame = i;
					updateFrame();
					stopPlayback();
				};
				thumb.onmouseover = () => { thumb.style.opacity = '1'; thumb.style.transform = 'scale(1.1)'; };
				thumb.onmouseout = () => { thumb.style.opacity = '0.7'; thumb.style.transform = 'scale(1)'; };
				stripEl.appendChild(thumb);
			}

			function updateFrame() {
				frameImg.src = frames[currentFrame].url;
				slider.value = currentFrame;
				const currentTime = timestamps[currentFrame] || (currentFrame * (totalDuration / frames.length));
				timeDisplay.textContent = \`\${currentTime.toFixed(0)}ms / \${totalDuration.toFixed(0)}ms\`;
				
				// Update thumbnail highlights
				const thumbs = stripEl.querySelectorAll('img');
				thumbs.forEach((t) => {
					const thumbFrame = parseInt(t.dataset.frame);
					const isActive = Math.abs(thumbFrame - currentFrame) < thumbInterval;
					t.style.borderColor = isActive ? '#667eea' : 'transparent';
				});
			}

			function startPlayback() {
				isPlaying = true;
				playBtn.textContent = '⏸ Pause';
				
				// Calculate interval based on actual timestamps
				const avgInterval = totalDuration / frames.length;
				const playbackInterval = Math.max(16, avgInterval / playbackSpeed); // Min 60fps playback
				
				playInterval = setInterval(() => {
					currentFrame++;
					if (currentFrame >= frames.length) {
						currentFrame = 0;
					}
					updateFrame();
				}, playbackInterval);
			}

			function stopPlayback() {
				isPlaying = false;
				playBtn.textContent = '▶ Play';
				clearInterval(playInterval);
			}

			playBtn.onclick = () => {
				if (isPlaying) {
					stopPlayback();
				} else {
					startPlayback();
				}
			};

			slider.oninput = () => {
				currentFrame = parseInt(slider.value);
				updateFrame();
				stopPlayback();
			};

			// Speed buttons
			document.querySelectorAll('.speed-btn').forEach(btn => {
				btn.onclick = () => {
					playbackSpeed = parseFloat(btn.dataset.speed);
					document.querySelectorAll('.speed-btn').forEach(b => {
						b.style.background = 'white';
						b.style.color = '#333';
						b.style.borderColor = '#ddd';
					});
					btn.style.background = '#667eea';
					btn.style.color = 'white';
					btn.style.borderColor = '#667eea';
					
					if (isPlaying) {
						stopPlayback();
						startPlayback();
					}
				};
			});

			// Keyboard controls
			modal.onkeydown = (e) => {
				if (e.key === ' ' || e.key === 'k') {
					e.preventDefault();
					playBtn.click();
				} else if (e.key === 'ArrowLeft') {
					currentFrame = Math.max(0, currentFrame - 1);
					updateFrame();
					stopPlayback();
				} else if (e.key === 'ArrowRight') {
					currentFrame = Math.min(frames.length - 1, currentFrame + 1);
					updateFrame();
					stopPlayback();
				}
			};
			modal.setAttribute('tabindex', '0');
			modal.focus();

			updateFrame();

		} catch (error) {
			loadingEl.style.display = 'none';
			errorEl.style.display = 'block';
			errorEl.textContent = 'Error loading video: ' + error.message;
			console.error('Filmstrip error:', error);
		}
	}

	// Check if video/filmstrip already exists
	checkVideoStatus();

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
