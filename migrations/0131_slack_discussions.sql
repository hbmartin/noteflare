-- An owner decides per mirrored channel whether replies under a page link start comment threads.
ALTER TABLE slack_channel_subscriptions ADD COLUMN discussions_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (discussions_enabled IN (0, 1));
-- 1 when the thread hangs off a message that NoteFlare must not edit, usually one a member wrote.
ALTER TABLE slack_thread_links ADD COLUMN slack_root INTEGER NOT NULL DEFAULT 0 CHECK (slack_root IN (0, 1));

-- Messages in mapped channels that contain a NoteFlare link, whoever posted them. A reply under any other message is
-- ignored without being saved. The links themselves are read from Slack, because a message can be edited.
CREATE TABLE slack_linked_messages (
  installation_id TEXT NOT NULL REFERENCES slack_installations(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  message_ts TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (installation_id, channel_id, message_ts)
) WITHOUT ROWID;
CREATE INDEX slack_linked_messages_age ON slack_linked_messages(created_at);
