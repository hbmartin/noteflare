-- Where a form's responses are posted: {channelId, personColumnId, statusColumnId, visibleColumnIds}.
ALTER TABLE public_forms ADD COLUMN slack_json TEXT CHECK (slack_json IS NULL OR json_valid(slack_json));

-- The response a triage post shows.
ALTER TABLE slack_posts ADD COLUMN row_id TEXT;
-- When the newest status choice was clicked, so a click that arrives late cannot replace it.
ALTER TABLE slack_posts ADD COLUMN status_clicked_at REAL;
CREATE INDEX slack_posts_responses ON slack_posts(row_id) WHERE row_id IS NOT NULL;
CREATE INDEX slack_posts_outdated ON slack_posts(page_id) WHERE wanted_revision > shown_revision;

-- A response and its post are saved together, so neither can exist without the other.
CREATE TRIGGER slack_response_queued AFTER INSERT ON slack_posts WHEN NEW.kind = 'triage'
BEGIN
  INSERT OR IGNORE INTO outbox (id, workspace_id, topic, payload_json, available_at, created_at)
  VALUES ('outbox:slack-post:' || NEW.id || ':' || NEW.wanted_revision, NEW.workspace_id, 'slack_post',
    json_object('postId', NEW.id, 'installationId', NEW.installation_id, 'generation', NEW.installation_generation),
    NEW.created_at, NEW.created_at);
END;

-- Only the changed response's own post is redrawn, however many the table has.
CREATE TRIGGER slack_response_changed AFTER UPDATE OF row_revision ON table_rows
WHEN NEW.row_revision <> OLD.row_revision
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE row_id = NEW.id AND state IN ('pending', 'sending', 'sent');
END;

-- A channel that is found to be shared with another organization must not keep answers until a response changes.
CREATE TRIGGER slack_response_channel_shared AFTER UPDATE OF validation_error ON slack_channel_subscriptions
WHEN NEW.validation_error = 'shared_channel' AND OLD.validation_error IS NOT 'shared_channel'
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE kind = 'triage' AND state IN ('pending', 'sending', 'sent')
      AND installation_id = NEW.installation_id AND channel_id = NEW.channel_id;
END;

CREATE TRIGGER slack_response_deleted AFTER DELETE ON table_rows
BEGIN
  UPDATE slack_posts SET wanted_revision = wanted_revision + 1
    WHERE row_id = OLD.id AND state IN ('pending', 'sending', 'sent');
END;
