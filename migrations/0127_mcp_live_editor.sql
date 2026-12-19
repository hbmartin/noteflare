CREATE TABLE mcp_live_sessions (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  content_epoch INTEGER NOT NULL,
  challenge TEXT NOT NULL,
  session_id TEXT REFERENCES session(id) ON DELETE CASCADE,
  cookie_hash TEXT,
  expires_at INTEGER NOT NULL,
  UNIQUE(grant_id, challenge)
);
CREATE INDEX idx_mcp_live_sessions_expiry ON mcp_live_sessions(expires_at);
CREATE INDEX idx_mcp_live_sessions_page ON mcp_live_sessions(page_id);
CREATE INDEX idx_mcp_live_sessions_session ON mcp_live_sessions(session_id);
