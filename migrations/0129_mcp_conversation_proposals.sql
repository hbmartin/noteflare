ALTER TABLE mcp_sidebar_saves ADD COLUMN channel TEXT NOT NULL DEFAULT 'sidebar'
  CHECK (channel IN ('sidebar', 'conversation'));

CREATE INDEX idx_page_contributors_user_recent ON page_contributors(user_id, last_edit_at DESC, page_id);
