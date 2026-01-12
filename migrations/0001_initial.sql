-- D1 Database schema for global test indexing

CREATE TABLE IF NOT EXISTS tests (
	test_id TEXT PRIMARY KEY,
	tenant_id TEXT NOT NULL,
	url TEXT NOT NULL,
	status TEXT NOT NULL,
	created_at INTEGER NOT NULL,
	metrics_summary TEXT
);

-- Create indexes separately (SQLite syntax)
CREATE INDEX IF NOT EXISTS idx_tenant_id ON tests(tenant_id);
CREATE INDEX IF NOT EXISTS idx_status ON tests(status);
CREATE INDEX IF NOT EXISTS idx_created_at ON tests(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_url ON tests(url);
