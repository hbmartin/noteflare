-- A posted table follows its page. wanted_revision moves whenever the message may be out of date;
-- shown_revision is the one Slack last received.
ALTER TABLE slack_posts ADD COLUMN wanted_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE slack_posts ADD COLUMN shown_revision INTEGER NOT NULL DEFAULT 0;
ALTER TABLE slack_posts ADD COLUMN refreshed_at INTEGER;
ALTER TABLE slack_posts ADD COLUMN stop_requested_at INTEGER;
CREATE INDEX slack_posts_live_tables ON slack_posts(page_id)
  WHERE kind = 'table' AND state IN ('pending', 'sending', 'sent');

-- The first change since the last refresh queues the next one. Later changes join it.
CREATE TRIGGER slack_post_outdated AFTER UPDATE OF wanted_revision ON slack_posts
WHEN NEW.state = 'sent' AND OLD.wanted_revision = OLD.shown_revision AND NEW.wanted_revision > NEW.shown_revision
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
