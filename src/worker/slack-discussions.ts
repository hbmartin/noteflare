import type { Env } from "./env";
import { pageStateSql } from "./page-visibility";

/** The mapping that lets this channel hold discussions about page `p`. A muted channel starts none. */
const DISCUSSION_MAPPING_SQL = `subscription.installation_id = ? AND subscription.channel_id = ?
  AND subscription.space_id = p.space_id AND (subscription.page_id IS NULL OR subscription.page_id = p.id)
  AND subscription.mirror_enabled = 1 AND subscription.discussions_enabled = 1
  AND subscription.validation_state = 'valid' AND subscription.muted_at IS NULL
  AND (subscription.snoozed_until IS NULL OR subscription.snoozed_until <= ?)`;

/** The page a Slack message is about: the only one it links to, in a channel that allows discussions. */
export async function discussedPage(env: Env, installationId: string, channelId: string, messageTs: string) {
  const { results } = await env.DB.prepare(
    `SELECT p.id, EXISTS (SELECT 1 FROM slack_channel_subscriptions subscription WHERE ${DISCUSSION_MAPPING_SQL}) allowed
       FROM pages p WHERE p.id IN (
         SELECT page_id FROM slack_share_references
          WHERE installation_id = ? AND channel_id = ? AND message_ts = ? AND state <> 'retired'
         UNION SELECT page_id FROM slack_posts
          WHERE installation_id = ? AND channel_id = ? AND message_ts = ? AND state = 'sent')
        AND ${pageStateSql({ templates: "exclude" })} LIMIT 2`,
  )
    .bind(
      installationId,
      channelId,
      Date.now(),
      installationId,
      channelId,
      messageTs,
      installationId,
      channelId,
      messageTs,
    )
    .all<{ id: string; allowed: number }>();
  const [page] = results;
  return results.length === 1 && page!.allowed ? page!.id : null;
}

/** Links a new comment thread to the Slack thread it started in, if the channel still allows it. */
export function discussionLinkStatement(
  env: Env,
  input: {
    linkId: string;
    installationId: string;
    channelId: string;
    rootTs: string;
    pageId: string;
    threadId: string;
    createdAt: number;
  },
) {
  return env.DB.prepare(
    `INSERT INTO slack_thread_links (id, installation_id, installation_generation, subscription_id, workspace_id, page_id,
        thread_id, channel_id, root_message_ts, state, slack_root, created_at, updated_at)
      SELECT ?, i.id, i.generation, subscription.id, i.workspace_id, p.id, ?, subscription.channel_id, ?, 'active', 1, ?, ?
        FROM pages p JOIN slack_installations i ON i.workspace_id = p.workspace_id AND i.disconnected_at IS NULL
        JOIN slack_channel_subscriptions subscription ON subscription.installation_id = i.id
       WHERE p.id = ? AND ${DISCUSSION_MAPPING_SQL}
       ORDER BY subscription.page_id IS NULL, subscription.id LIMIT 1`,
  ).bind(
    input.linkId,
    input.threadId,
    input.rootTs,
    input.createdAt,
    input.createdAt,
    input.pageId,
    input.installationId,
    input.channelId,
    input.createdAt,
  );
}
