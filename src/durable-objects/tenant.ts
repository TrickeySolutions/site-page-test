import type { TestRecord, TestConfig, MetricsSummary, TenantSettings } from '../types/test';

export class Tenant {
	state: DurableObjectState;
	env: Env;

	constructor(state: DurableObjectState, env: Env) {
		this.state = state;
		this.env = env;
	}

	async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const path = url.pathname;

		if (path.endsWith('/settings') && request.method === 'GET') {
			return this.getSettings();
		}

		if (path.endsWith('/settings') && request.method === 'PUT') {
			const settings = await request.json() as TenantSettings;
			return this.updateSettings(settings);
		}

		if (path.endsWith('/tests') && request.method === 'POST') {
			// DEBUG: Log state before reading
			console.log('[Tenant POST /tests] Entry - bodyUsed:', request.bodyUsed, 'body:', request.body ? 'exists' : 'null');
			
			if (request.bodyUsed) {
				console.error('[Tenant POST /tests] ERROR: Body already consumed!');
				return new Response('Body already consumed', { status: 500 });
			}
			
			if (!request.body) {
				console.error('[Tenant POST /tests] ERROR: Body is null!');
				return new Response('Body is null', { status: 400 });
			}
			
			// Read body directly - the request should be fresh from the main worker
			let body: { url: string; config?: TestConfig };
			try {
				body = await request.json() as { url: string; config?: TestConfig };
				console.log('[Tenant POST /tests] Successfully parsed body, url:', body.url);
			} catch (error) {
				console.error('[Tenant POST /tests] ERROR parsing JSON:', error);
				return new Response('Invalid JSON: ' + (error instanceof Error ? error.message : String(error)), { status: 400 });
			}
			
			return this.createTest(body.url, body.config);
		}

		if (path.endsWith('/tests') && request.method === 'GET') {
			const limit = parseInt(url.searchParams.get('limit') || '50');
			const offset = parseInt(url.searchParams.get('offset') || '0');
			return this.listTests(limit, offset);
		}

		const testMatch = path.match(/\/tests\/([^/]+)$/);
		if (testMatch && request.method === 'GET') {
			const testId = testMatch[1];
			return this.getTest(testId);
		}

		const updateMatch = path.match(/\/tests\/([^/]+)$/);
		if (updateMatch && request.method === 'PUT') {
			const testId = updateMatch[1];
			const data = await request.json() as Partial<TestRecord>;
			return this.updateTest(testId, data);
		}

		return new Response('Not Found', { status: 404 });
	}

	async initializeDB(): Promise<void> {
		// Initialize SQLite schema
		await this.state.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS settings (
				key TEXT PRIMARY KEY,
				value TEXT
			)
		`);

		await this.state.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS test_results (
				test_id TEXT PRIMARY KEY,
				url TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				metrics_summary TEXT,
				r2_path TEXT NOT NULL,
				config TEXT,
				error TEXT
			)
		`);

		// Create indexes
		await this.state.storage.sql.exec(`
			CREATE INDEX IF NOT EXISTS idx_test_results_status 
			ON test_results(status)
		`);

		await this.state.storage.sql.exec(`
			CREATE INDEX IF NOT EXISTS idx_test_results_created_at 
			ON test_results(created_at DESC)
		`);
	}

	async getSettings(): Promise<Response> {
		await this.initializeDB();
		const cursor = this.state.storage.sql.exec(`
			SELECT value FROM settings WHERE key = 'tenant_settings'
		`);
		const rows = cursor.toArray();

		if (rows.length === 0) {
			return Response.json({} as TenantSettings);
		}

		const settings = JSON.parse(rows[0].value as string) as TenantSettings;
		return Response.json(settings);
	}

	async updateSettings(settings: TenantSettings): Promise<Response> {
		await this.initializeDB();
		await this.state.storage.sql.exec(`
			INSERT OR REPLACE INTO settings (key, value)
			VALUES ('tenant_settings', ?)
		`, JSON.stringify(settings));

		return Response.json({ success: true });
	}

	async createTest(url: string, config?: TestConfig): Promise<Response> {
		await this.initializeDB();

		const testId = crypto.randomUUID();
		const now = Date.now();
		const tenantId = this.state.id.toString();
		const r2Path = `${tenantId}/${testId}`;

		const testRecord: TestRecord = {
			test_id: testId,
			tenant_id: tenantId,
			url,
			status: 'pending',
			created_at: now,
			updated_at: now,
			r2_path: r2Path,
			config: config || {
				url,
				viewport: 'desktop',
				network: 'cable',
				runs: 1,
			},
		};

		await this.state.storage.sql.exec(`
			INSERT INTO test_results (
				test_id, url, status, created_at, updated_at, 
				metrics_summary, r2_path, config, error
			) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
		`,
			testRecord.test_id,
			testRecord.url,
			testRecord.status,
			testRecord.created_at,
			testRecord.updated_at,
			testRecord.metrics_summary ? JSON.stringify(testRecord.metrics_summary) : null,
			testRecord.r2_path,
			JSON.stringify(testRecord.config),
			testRecord.error || null,
		);

		return Response.json(testRecord);
	}

	async getTest(testId: string): Promise<Response> {
		await this.initializeDB();
		const cursor = this.state.storage.sql.exec(`
			SELECT * FROM test_results WHERE test_id = ?
		`, testId);
		const rows = cursor.toArray();

		if (rows.length === 0) {
			return new Response('Test not found', { status: 404 });
		}

		const row = rows[0];
		const testRecord: TestRecord = {
			test_id: row.test_id as string,
			tenant_id: row.tenant_id as string || this.state.id.toString(),
			url: row.url as string,
			status: row.status as TestRecord['status'],
			created_at: row.created_at as number,
			updated_at: row.updated_at as number,
			r2_path: row.r2_path as string,
			metrics_summary: row.metrics_summary ? JSON.parse(row.metrics_summary as string) : undefined,
			config: row.config ? JSON.parse(row.config as string) : undefined,
			error: row.error as string | undefined,
		};

		return Response.json(testRecord);
	}

	async updateTest(testId: string, data: Partial<TestRecord>): Promise<Response> {
		await this.initializeDB();

		const updates: string[] = [];
		const values: unknown[] = [];

		if (data.status !== undefined) {
			updates.push('status = ?');
			values.push(data.status);
		}

		if (data.metrics_summary !== undefined) {
			updates.push('metrics_summary = ?');
			values.push(JSON.stringify(data.metrics_summary));
		}

		if (data.error !== undefined) {
			updates.push('error = ?');
			values.push(data.error);
		}

		updates.push('updated_at = ?');
		values.push(Date.now());

		values.push(testId);

		await this.state.storage.sql.exec(`
			UPDATE test_results 
			SET ${updates.join(', ')}
			WHERE test_id = ?
		`, ...values);

		return this.getTest(testId);
	}

	async listTests(limit: number, offset: number): Promise<Response> {
		await this.initializeDB();
		// Ensure limit and offset are valid integers
		const limitInt = Math.max(1, Math.min(100, parseInt(String(limit)) || 50));
		const offsetInt = Math.max(0, parseInt(String(offset)) || 0);
		const cursor = this.state.storage.sql.exec(`
			SELECT * FROM test_results 
			ORDER BY created_at DESC 
			LIMIT ? OFFSET ?
		`, limitInt, offsetInt);
		const rows = cursor.toArray();

		const tests: TestRecord[] = rows.map((row) => ({
			test_id: row.test_id as string,
			tenant_id: row.tenant_id as string || this.state.id.toString(),
			url: row.url as string,
			status: row.status as TestRecord['status'],
			created_at: row.created_at as number,
			updated_at: row.updated_at as number,
			r2_path: row.r2_path as string,
			metrics_summary: row.metrics_summary ? JSON.parse(row.metrics_summary as string) : undefined,
			config: row.config ? JSON.parse(row.config as string) : undefined,
			error: row.error as string | undefined,
		}));

		return Response.json({ tests, total: tests.length });
	}
}

