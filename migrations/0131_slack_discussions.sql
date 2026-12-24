-- An owner decides per mirrored channel whether replies under a page link start comment threads.
ALTER TABLE slack_channel_subscriptions ADD COLUMN discussions_enabled INTEGER NOT NULL DEFAULT 0
  CHECK (discussions_enabled IN (0, 1));
-- 1 when the thread hangs off a message that NoteFlare must not edit, usually one a member wrote.
ALTER TABLE slack_thread_links ADD COLUMN slack_root INTEGER NOT NULL DEFAULT 0 CHECK (slack_root IN (0, 1));
