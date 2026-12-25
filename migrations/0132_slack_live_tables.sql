-- A posted table follows its page. wanted_revision moves whenever the message may be out of date;
-- shown_revision is the one Slack last received. Once stop_requested_at is set the message must be cleared.
-- The table is rebuilt because deleting a page or its author may no longer delete these rows with it: the message in
-- Slack would stay readable, with nothing left that knows how to clear it.
CREATE TABLE slack_posts_next (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL REFERENCES slack_installations(id) ON DELETE CASCADE,
  installation_generation INTEGER NOT NULL,
  page_id TEXT NOT NULL,
  created_by TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_ts TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'blocked', 'retired')),
  attempted_at INTEGER,
  claim_token TEXT,
  claimed_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  wanted_revision INTEGER NOT NULL DEFAULT 0,
  shown_revision INTEGER NOT NULL DEFAULT 0,
  refreshed_at INTEGER,
  stop_requested_at INTEGER
);
INSERT INTO slack_posts_next (id, kind, workspace_id, installation_id, installation_generation, page_id, created_by,
    channel_id, message_ts, payload_json, state, attempted_at, claim_token, claimed_at, last_error, created_at, updated_at)
  SELECT id, kind, workspace_id, installation_id, installation_generation, page_id, created_by, channel_id, message_ts,
    payload_json, state, attempted_at, claim_token, claimed_at, last_error, created_at, updated_at FROM slack_posts;
DROP TABLE slack_posts;
ALTER TABLE slack_posts_next RENAME TO slack_posts;
CREATE INDEX slack_posts_page ON slack_posts(page_id, kind, state);
CREATE UNIQUE INDEX slack_posts_message ON slack_posts(installation_id, channel_id, message_ts)
  WHERE message_ts IS NOT NULL;
CREATE INDEX slack_posts_live_tables ON slack_posts(page_id)
  WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent');

-- The first change since the last refresh queues the next one. Later changes join it.
CREATE TRIGGER slack_post_outdated AFTER UPDATE OF wanted_revision ON slack_posts
WHEN NEW.state = 'sent' AND OLD.wanted_revision = OLD.shown_revision AND NEW.wanted_revision > NEW.shown_revision
  -- Deleting a whole workspace also deletes its pages and members, which leaves nothing to send.
  AND EXISTS (SELECT 1 FROM workspaces WHERE id = NEW.workspace_id)
BEGIN
  INSERT OR IGNORE INTO outbox (id, workspace_id, topic, payload_json, available_at, created_at)
  VALUES ('outbox:slack-post:' || NEW.id || ':' || NEW.wanted_revision, NEW.workspace_id, 'slack_post',
    json_object('postId', NEW.id, 'installationId', NEW.installation_id, 'generation', NEW.installation_generation),
    CAST(unixepoch('subsec') * 1000 AS INTEGER), CAST(unixepoch('subsec') * 1000 AS INTEGER));
END;

CREATE TRIGGER slack_table_changed AFTER UPDATE OF revision ON table_state WHEN NEW.revision <> OLD.revision
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE page_id = NEW.page_id AND kind = 'table' AND state IN ('pending', 'sending', 'sent');
END;

CREATE TRIGGER slack_table_page_changed AFTER UPDATE OF title, archived_at, space_id ON pages
WHEN NEW.kind = 'table' AND (NEW.title <> OLD.title OR NEW.archived_at IS NOT OLD.archived_at OR NEW.space_id <> OLD.space_id)
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE page_id = NEW.id AND kind = 'table' AND state IN ('pending', 'sending', 'sent');
END;

-- A live message outlasts its page until Slack has cleared it. Nothing else about a deleted page is kept.
CREATE TRIGGER slack_post_page_deleted AFTER DELETE ON pages
BEGIN
  DELETE FROM slack_posts WHERE page_id = OLD.id AND (kind = 'share' OR state IN ('blocked', 'retired'));
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1,
      stop_requested_at = coalesce(stop_requested_at, CAST(unixepoch('subsec') * 1000 AS INTEGER))
    WHERE page_id = OLD.id;
END;

CREATE TRIGGER slack_post_finished AFTER UPDATE OF state ON slack_posts
WHEN NEW.state IN ('blocked', 'retired') AND NOT EXISTS (SELECT 1 FROM pages WHERE id = NEW.page_id)
BEGIN
  DELETE FROM slack_posts WHERE id = NEW.id;
END;

-- The remaining triggers let a refresh notice that the channel or the person who posted lost access.
CREATE TRIGGER slack_table_channel_unmapped AFTER DELETE ON slack_channel_subscriptions
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent')
      AND installation_id = OLD.installation_id AND channel_id = OLD.channel_id;
END;

CREATE TRIGGER slack_table_channel_changed
AFTER UPDATE OF space_id, page_id, channel_id, validation_state ON slack_channel_subscriptions
WHEN NEW.space_id IS NOT OLD.space_id OR NEW.page_id IS NOT OLD.page_id OR NEW.channel_id IS NOT OLD.channel_id
  OR NEW.validation_state IS NOT OLD.validation_state
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent')
      AND installation_id = OLD.installation_id AND channel_id = OLD.channel_id;
END;

CREATE TRIGGER slack_table_member_removed AFTER DELETE ON workspace_members
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent')
      AND workspace_id = OLD.workspace_id AND created_by = OLD.user_id;
END;

-- An owner sees every space, so a new role can end access to a private one.
CREATE TRIGGER slack_table_member_role_changed AFTER UPDATE OF role ON workspace_members WHEN NEW.role <> OLD.role
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent')
      AND workspace_id = NEW.workspace_id AND created_by = NEW.user_id;
END;

CREATE TRIGGER slack_table_space_member_removed AFTER DELETE ON space_members
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent') AND created_by = OLD.user_id
      AND page_id IN (SELECT id FROM pages WHERE space_id = OLD.space_id);
END;

CREATE TRIGGER slack_table_space_changed AFTER UPDATE OF visibility ON spaces WHEN NEW.visibility <> OLD.visibility
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent')
      AND page_id IN (SELECT id FROM pages WHERE space_id = NEW.id);
END;
