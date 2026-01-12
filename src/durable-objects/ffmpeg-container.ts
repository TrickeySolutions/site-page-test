export class FFmpegContainer {
	state: DurableObjectState;
	env: Env;

	constructor(state: DurableObjectState, env: Env) {
		this.state = state;
		this.env = env;
	}

	async initializeDB(): Promise<void> {
		// Initialize SQLite schema for container state tracking
		await this.state.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS container_jobs (
				job_id TEXT PRIMARY KEY,
				r2_path TEXT NOT NULL,
				status TEXT NOT NULL,
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				error TEXT
			)
		`);
	}

	async fetch(request: Request): Promise<Response> {
		// Initialize SQLite database (required for containers)
		await this.initializeDB();

		// The container is accessed via the Durable Object binding
		// This acts as a proxy to the container
		// The actual container logic is in container/index.js
		return new Response('FFmpeg Container Durable Object', { status: 200 });
	}
}

