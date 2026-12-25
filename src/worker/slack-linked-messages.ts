import type { Env } from "./env";

const CHANNEL_ID = /^[CG][A-Z0-9]+$/;
const TIMESTAMP = /^\d{1,16}\.\d{1,6}$/;
const LINKED_MESSAGE_MS = 90 * 24 * 60 * 60_000;

/** Notes that a message in a mapped channel has a NoteFlare link, whoever posted it. */
export async function rememberLinkedMessage(env: Env, installationId: string, channelId: string, messageTs: string) {
  if (!CHANNEL_ID.test(channelId) || !TIMESTAMP.test(messageTs)) return;
  await env.DB.prepare(
    `INSERT OR IGNORE INTO slack_linked_messages (installation_id, channel_id, message_ts, created_at)
      SELECT ?, ?, ?, ? WHERE EXISTS
        (SELECT 1 FROM slack_channel_subscriptions WHERE installation_id = ? AND channel_id = ?)`,
  )
    .bind(installationId, channelId, messageTs, Date.now(), installationId, channelId)
    .run();
}

export const pruneLinkedMessagesStatement = (env: Env, now: number) =>
  env.DB.prepare(`DELETE FROM slack_linked_messages WHERE created_at < ?`).bind(now - LINKED_MESSAGE_MS);
