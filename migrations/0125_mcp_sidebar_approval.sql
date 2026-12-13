CREATE TABLE oauth_reconnect_hints (
  token_hash TEXT PRIMARY KEY,
  resource TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX idx_oauth_reconnect_expiry ON oauth_reconnect_hints(expires_at);

CREATE TABLE mcp_sidebar_saves (
  id TEXT PRIMARY KEY,
  grant_id TEXT NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  tool_name TEXT NOT NULL CHECK (tool_name IN ('create_page', 'update_page')),
  input_hash TEXT NOT NULL,
  page_id TEXT,
  content_epoch INTEGER,
  draft_sealed TEXT,
  state TEXT NOT NULL DEFAULT 'pending'
    CHECK (state IN ('pending', 'approved', 'declined', 'failed', 'saved')),
  error_code TEXT,
  expires_at INTEGER NOT NULL,
  UNIQUE (grant_id, operation_id)
);
CREATE INDEX idx_mcp_sidebar_saves_expiry ON mcp_sidebar_saves(expires_at);
