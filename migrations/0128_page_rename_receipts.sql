-- Only the digest and the committed revision survive. A lookup always reads the
-- current page under live membership. attempt_id gates search work in the batch.
CREATE TABLE page_rename_receipts (
  workspace_id TEXT NOT NULL,
  actor_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  operation_id TEXT NOT NULL,
  page_id TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  committed_revision INTEGER NOT NULL,
  attempt_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, actor_id, operation_id),
  FOREIGN KEY (workspace_id, page_id) REFERENCES pages(workspace_id, id) ON DELETE CASCADE
);
CREATE INDEX idx_page_rename_receipts_page ON page_rename_receipts(workspace_id, page_id);
CREATE INDEX idx_page_rename_receipts_expiry ON page_rename_receipts(expires_at);

INSERT INTO observability_task_runs(task_name, last_started_at, last_succeeded_at)
VALUES ('page_rename_receipts', unixepoch() * 1000, unixepoch() * 1000);
