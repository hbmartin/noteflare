import type { Env } from "./env";
import { pageStateSql } from "./page-visibility";
import { slackApi, type SlackInstallation } from "./slack";

/** A mapping of this channel that lets it hold discussions. A muted channel starts none. */
const DISCUSSION_CHANNEL_SQL = `subscription.installation_id = ? AND subscription.channel_id = ?
  AND subscription.mirror_enabled = 1 AND subscription.discussions_enabled = 1
  AND subscription.validation_state = 'valid' AND subscription.muted_at IS NULL
  AND (subscription.snoozed_until IS NULL OR subscription.snoozed_until <= ?)`;
/** The same, for discussions about page `p`. A mirrored mapping of the page itself decides instead of its space's. */
const DISCUSSION_MAPPING_SQL = `${DISCUSSION_CHANNEL_SQL}
  AND subscription.space_id = p.space_id AND (subscription.page_id = p.id OR (subscription.page_id IS NULL
    AND NOT EXISTS (SELECT 1 FROM slack_channel_subscriptions own WHERE own.installation_id = subscription.installation_id
      AND own.channel_id = subscription.channel_id AND own.page_id = p.id AND own.mirror_enabled = 1)))`;

/** Whether a reply to this message might start a discussion. Which page it is about is settled when it is saved. */
export async function mayStartDiscussion(env: Env, installationId: string, channelId: string, messageTs: string) {
  const message = [installationId, channelId, messageTs];
  const found = await env.DB.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM slack_channel_subscriptions subscription WHERE ${DISCUSSION_CHANNEL_SQL})
      AND (EXISTS (SELECT 1 FROM slack_linked_messages WHERE installation_id = ? AND channel_id = ? AND message_ts = ?)
        OR EXISTS (SELECT 1 FROM slack_posts
          WHERE installation_id = ? AND channel_id = ? AND message_ts = ? AND state = 'sent'))`,
  )
    .bind(installationId, channelId, Date.now(), ...message, ...message)
    .first();
  return found !== null;
}

/** What each NoteFlare link in a message points at. A public share counts as the page it shares. */
async function linkedTargets(env: Env, workspaceId: string, text: string) {
  const { origin } = new URL(env.BETTER_AUTH_URL);
  const targets = new Set<string>();
  // Slack writes every link as <address> or <address|label>.
  for (const [, address] of text.matchAll(/<(https?:\/\/[^|>\s]+)(?:\|[^>]*)?>/g)) {
    const url = URL.parse(address!.replaceAll("&amp;", "&"));
    if (url?.origin !== origin) continue;
    const pageId = url.searchParams.get("page");
    const [, shareKey, sharedPageId] = /^\/share\/([^/]+)(?:\/pages\/([^/]+))?/.exec(url.pathname) ?? [];
    if (sharedPageId) targets.add(sharedPageId);
    else if (shareKey) {
      const share = await env.DB.prepare(`SELECT root_page_id FROM share_links WHERE url_key = ? AND workspace_id = ?`)
        .bind(shareKey, workspaceId)
        .first<string>("root_page_id");
      targets.add(share ?? url.pathname);
    } else if (pageId) targets.add(pageId);
    if (targets.size > 1) break;
  }
  return targets;
}

/**
 * The page a Slack message is about: the only one it links to, in a channel that allows discussions. A member's message
 * is read from Slack each time, because they may have edited it, and links to other pages count even where NoteFlare
 * shows no preview for them.
 */
export async function discussedPage(env: Env, installation: SlackInstallation, channelId: string, messageTs: string) {
  let pageId = await env.DB.prepare(
    `SELECT page_id FROM slack_posts WHERE installation_id = ? AND channel_id = ? AND message_ts = ? AND state = 'sent'`,
  )
    .bind(installation.id, channelId, messageTs)
    .first<string>("page_id");
  if (!pageId) {
    const { messages } = await slackApi(env, installation, "conversations.history", {
      channel: channelId,
      oldest: messageTs,
      latest: messageTs,
      inclusive: true,
      limit: 1,
      include_all_metadata: false,
    });
    const root = messages.find((message) => message.ts === messageTs);
    const targets = await linkedTargets(env, installation.workspace_id, root?.text ?? "");
    if (targets.size !== 1) return null;
    [pageId = null] = targets;
  }
  return await env.DB.prepare(
    `SELECT p.id FROM pages p WHERE p.id = ? AND p.workspace_id = ? AND ${pageStateSql({ templates: "exclude" })}
      AND EXISTS (SELECT 1 FROM slack_channel_subscriptions subscription WHERE ${DISCUSSION_MAPPING_SQL})`,
  )
    .bind(pageId, installation.workspace_id, installation.id, channelId, Date.now())
    .first<string>("id");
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
       ORDER BY subscription.id LIMIT 1`,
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
