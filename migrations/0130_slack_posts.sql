-- Channel messages the bot authored on a member's behalf. Slack never sends
-- link_shared for them, so slack_share_references cannot track them.
CREATE TABLE slack_posts (
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  installation_id TEXT NOT NULL REFERENCES slack_installations(id) ON DELETE CASCADE,
  installation_generation INTEGER NOT NULL,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  channel_id TEXT NOT NULL,
  message_ts TEXT,
  payload_json TEXT NOT NULL DEFAULT '{}',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'sending', 'sent', 'blocked', 'retired')),
  attempted_at INTEGER,
  claim_token TEXT,
  claimed_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX slack_posts_page ON slack_posts(page_id, kind, state);
CREATE UNIQUE INDEX slack_posts_message ON slack_posts(installation_id, channel_id, message_ts)
  WHERE message_ts IS NOT NULL;

-- One row per Slack member who posted a NoteFlare link without a connected account.
CREATE TABLE slack_connect_prompts (
  installation_id TEXT NOT NULL REFERENCES slack_installations(id) ON DELETE CASCADE,
  slack_user_id TEXT NOT NULL,
  prompted_at INTEGER NOT NULL,
  -- Set right before sending. From then on Slack may be showing the invitation.
  attempted_at INTEGER,
  PRIMARY KEY (installation_id, slack_user_id)
) WITHOUT ROWID;

-- The latest rejected personal message for a connected member.
CREATE TABLE slack_dm_failures (
  installation_id TEXT NOT NULL REFERENCES slack_installations(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  error TEXT NOT NULL,
  failed_at INTEGER NOT NULL,
  PRIMARY KEY (installation_id, user_id)
) WITHOUT ROWID;

-- When a member last asked for a test message. Slack limits messages per installation.
CREATE TABLE slack_test_messages (
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES user(id) ON DELETE CASCADE,
  requested_at INTEGER NOT NULL,
  PRIMARY KEY (workspace_id, user_id)
) WITHOUT ROWID;
