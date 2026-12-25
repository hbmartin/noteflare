import type { SlackTablePost, SlackTables } from "../shared/types";
import type { Env, MemberContext } from "./env";
import { HttpError } from "./http";
import { logger } from "./observability";
import { pageForMember, requirePageEditor, type PageRow } from "./page-access";
import { consumeFixedWindow } from "./rate-limit";
import { slackApi, type SlackInstallation } from "./slack";
import { slackAccessAuthorization } from "./slack-identity";
import { slackPageUrl } from "./slack-page-card";
import type { PostKind } from "./slack-post-delivery";
import { SLACK_TABLE_ROWS, tableBlocks } from "./slack-table-blocks";
import { identityFor, requireChannelMember, validateChannel, verifiedMember, type Identity } from "./slack-threads";
import { memberForCurrent } from "./slack-workspace";
import { queryTable } from "./table-service";

const POST_ID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const LIVE_LIMIT = 10;
const FAILURE_VISIBLE_MS = 24 * 60 * 60_000;
const PRIVATE_CHANNEL = "a private channel";
const LIVE_SQL = "state IN ('pending', 'sending', 'sent')";
// Matches a mapping of this channel that covers the page.
const COVERS_PAGE_SQL = "installation_id = ? AND space_id = ? AND (page_id IS NULL OR page_id = ?)";

type TablePayload = { viewId: string; channelName: string; identity: Identity };

const denied = () => new HttpError(403, "slack_channel_unmapped", "This table is not mapped to that Slack channel.");

async function sharedView(env: Env, member: MemberContext, pageId: string, viewId: string, limit: number) {
  const table = await queryTable(env, member, pageId, new URLSearchParams({ viewId, limit: String(limit) }).toString());
  if (table.view?.id !== viewId || table.view.ownerId !== null)
    throw new HttpError(404, "view_not_found", "Choose a saved view that everyone with access to the table can see.");
  return table;
}

/** A broken view shows every row, including those its filter was meant to leave out. */
function requireWorkingView(table: { invalidView: boolean }) {
  if (table.invalidView)
    throw new HttpError(422, "table_view_invalid", "This view uses a removed or changed property. Repair it first.");
}

/** A live table keeps publishing, so an owner must have mapped the channel to its space or page. */
async function requireMappedChannel(
  env: Env,
  installationId: string,
  page: Pick<PageRow, "id" | "space_id">,
  channelId: string,
  confirmed: boolean,
) {
  const mapped = await env.DB.prepare(
    `SELECT 1 FROM slack_channel_subscriptions WHERE ${COVERS_PAGE_SQL} AND channel_id = ?
        AND validation_state ${confirmed ? "= 'valid'" : "<> 'invalid'"}`,
  )
    .bind(installationId, page.space_id, page.id, channelId)
    .first();
  if (!mapped) throw denied();
}

export const tablePosts: PostKind = {
  withdrawn: {
    text: "This NoteFlare table is no longer shared here.",
    blocks: [
      {
        type: "context",
        elements: [{ type: "mrkdwn", verbatim: true, text: "This NoteFlare table is no longer shared here." }],
      },
    ],
  },
  async compose(env, installation, post) {
    const input = JSON.parse(post.payload_json) as TablePayload;
    const first = post.state !== "sent";
    // Posting needs the member's Slack account. Keeping the post current needs only their access to the table.
    const member = first
      ? (await verifiedMember(env, installation, input.identity.slackUserId, input.identity)).member
      : await memberForCurrent(env, installation, post.created_by);
    if (!member) throw denied();
    const page = await pageForMember(env, member, post.page_id);
    await requireMappedChannel(env, installation.id, page, post.channel_id, first);
    if (first) requirePageEditor(page);
    // NoteFlare's own reasons to clear the message come first, so that a Slack outage cannot hide them.
    const table = await sharedView(env, member, page.id, input.viewId, SLACK_TABLE_ROWS);
    // Saved validation can be out of date. A channel that is now shared outside the company must not get new rows.
    await validateChannel(env, installation, post.channel_id);
    // This only pauses the message, so it must not hide a reason to clear it.
    requireWorkingView(table);
    if (first) await requireChannelMember(env, installation, post.channel_id, input.identity.slackUserId);
    const authorize = first ? slackAccessAuthorization(env, installation, input.identity, undefined, true) : undefined;
    return {
      ...tableBlocks(table, { title: page.title, url: slackPageUrl(env, page.id), updatedAt: Date.now() }),
      async authorize() {
        await authorize?.();
        // The view may have been made personal or deleted since it was read.
        requireWorkingView(await sharedView(env, member, page.id, input.viewId, 1));
        const current = await pageForMember(env, member, page.id, false, "live");
        if (first) requirePageEditor(current);
        await requireMappedChannel(env, installation.id, current, post.channel_id, first);
      },
    };
  },
};

function failureReason(error: string) {
  switch (error) {
    case "slack_channel_invalid":
    case "slack_thread_unavailable":
    case "not_in_channel":
    case "channel_not_found":
      return "You and NoteFlare must both be members of the channel. Type /invite @NoteFlare there, then try again.";
    case "slack_channel_unmapped":
      return "A workspace owner has to map this channel to the table's space in Slack settings.";
    case "slack_identity_required":
      return "Reconnect your Slack account in Settings, then try again.";
    case "view_not_found":
      return "This view was deleted or made personal.";
    case "table_view_invalid":
      return "This view uses a removed or changed property. Repair the view to continue.";
    case "send_unconfirmed":
    case "ambiguous":
      return "Slack did not confirm this post. Check the channel before trying again.";
    case "expired":
    case "redrive_exhausted":
      return "Slack was unavailable. Try again.";
    default:
      return `Slack did not accept this table (${error}).`;
  }
}

async function connection(env: Env, member: MemberContext) {
  const installation = await env.DB.prepare(
    `SELECT * FROM slack_installations WHERE workspace_id = ? AND disconnected_at IS NULL`,
  )
    .bind(member.workspace.id)
    .first<SlackInstallation>();
  const slackUserId = installation
    ? await env.DB.prepare(
        `SELECT slack_user_id FROM slack_authorized_user_links WHERE installation_id = ? AND user_id = ?`,
      )
        .bind(installation.id, member.user.id)
        .first<string>("slack_user_id")
    : null;
  const identity = installation && slackUserId ? await identityFor(env, installation, slackUserId) : null;
  return { installation, identity: identity?.userId === member.user.id ? identity : null };
}

/**
 * Private channel names are shown to workspace owners, who map them, and to the channel's own members. One list of the
 * member's channels answers that for every mapped channel at once.
 */
async function joinedPrivateChannels(
  env: Env,
  member: MemberContext,
  installation: SlackInstallation,
  identity: Identity,
) {
  const rate = await consumeFixedWindow(env, `slack-table-channels:${member.user.id}`, { window: 60, max: 40 });
  if (!rate.allowed) throw new HttpError(429, "slack_table_rate_limit", "Wait a minute, then try again.");
  const joined = new Set<string>();
  try {
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const result = await slackApi(env, installation, "users.conversations", {
        user: identity.slackUserId,
        types: "private_channel",
        exclude_archived: true,
        limit: 200,
        ...(cursor ? { cursor } : {}),
      });
      for (const channel of result.channels) joined.add(channel.id);
      cursor = result.response_metadata?.next_cursor;
      if (!cursor) break;
    }
  } catch (error) {
    logger.warn("slack.table.channels_failed", "slack", "Could not list a member's Slack channels.", {}, error);
  }
  return joined;
}

/** The channels this member may post the table to, and where it is already posted. */
export async function slackTables(env: Env, member: MemberContext, pageId: string): Promise<SlackTables> {
  const page = await pageForMember(env, member, pageId);
  const { installation, identity } = await connection(env, member);
  if (!installation) return { status: "unavailable", channels: [], posts: [] };
  const [mapped, posts] = await env.DB.batch([
    env.DB.prepare(
      `SELECT channel_id, MAX(channel_name) channel_name, MAX(channel_type) channel_type
          FROM slack_channel_subscriptions WHERE ${COVERS_PAGE_SQL} AND validation_state = 'valid'
          GROUP BY channel_id ORDER BY lower(channel_name), channel_id LIMIT 50`,
    ).bind(installation.id, page.space_id, page.id),
    env.DB.prepare(
      `SELECT id, created_by, channel_id, payload_json, state, last_error, stop_requested_at FROM slack_posts
          WHERE page_id = ? AND kind = 'table' AND installation_id = ? AND installation_generation = ?
            AND (${LIVE_SQL} OR (state = 'blocked' AND created_by = ? AND updated_at > ?))
          ORDER BY created_at, id LIMIT 50`,
    ).bind(page.id, installation.id, installation.generation, member.user.id, Date.now() - FAILURE_VISIBLE_MS),
  ]);
  const candidates = mapped!.results as Array<{
    channel_id: string;
    channel_name: string;
    channel_type: string | null;
  }>;
  // Readers cannot post, so there is no need to ask Slack which channels they are in.
  const editor = page.effective_role !== "viewer";
  const hidden = (channel: { channel_type: string | null }) =>
    channel.channel_type !== "public_channel" && member.role !== "owner";
  const joined =
    editor && identity && candidates.some(hidden)
      ? await joinedPrivateChannels(env, member, installation, identity)
      : new Set<string>();
  const channels = candidates.filter((channel) => !hidden(channel) || joined.has(channel.channel_id));
  const known = new Set(channels.map((channel) => channel.channel_id));
  return {
    status: identity ? "ready" : "disconnected",
    channels: editor ? channels.map((channel) => ({ id: channel.channel_id, name: channel.channel_name })) : [],
    posts: (
      posts!.results as Array<{
        id: string;
        created_by: string;
        channel_id: string;
        payload_json: string;
        state: "pending" | "sending" | "sent" | "blocked";
        last_error: string | null;
        stop_requested_at: number | null;
      }>
    ).map((post): SlackTablePost => {
      const input = JSON.parse(post.payload_json) as TablePayload;
      const mine = post.created_by === member.user.id;
      return {
        id: post.id,
        viewId: input.viewId,
        channelName: mine || known.has(post.channel_id) ? `#${input.channelName}` : PRIVATE_CHANNEL,
        state:
          post.state === "blocked"
            ? "failed"
            : post.stop_requested_at !== null
              ? "stopping"
              : post.state === "sent"
                ? "live"
                : "posting",
        problem: post.last_error ? failureReason(post.last_error) : null,
        canStop: mine || member.role === "owner",
      };
    }),
  };
}

export async function postSlackTable(
  env: Env,
  member: MemberContext,
  pageId: string,
  input: { id: unknown; viewId: unknown; channelId: unknown },
) {
  const { id, viewId, channelId } = input;
  if (typeof id !== "string" || !POST_ID.test(id) || typeof viewId !== "string" || typeof channelId !== "string")
    throw new HttpError(422, "invalid_slack_table", "Choose a saved view and a channel.");
  const page = await pageForMember(env, member, pageId);
  requirePageEditor(page);
  if (page.kind !== "table") throw new HttpError(422, "table_required", "Choose a table.");
  const { installation, identity } = await connection(env, member);
  if (!installation || !identity)
    throw new HttpError(403, "slack_identity_required", "Connect your Slack account in Settings first.");
  await requireMappedChannel(env, installation.id, page, channelId, true);
  requireWorkingView(await sharedView(env, member, page.id, viewId, 1));
  const channel = await env.DB.prepare(
    `SELECT channel_name, channel_type FROM slack_channel_subscriptions WHERE ${COVERS_PAGE_SQL} AND channel_id = ?`,
  )
    .bind(installation.id, page.space_id, page.id, channelId)
    .first<{ channel_name: string; channel_type: string | null }>();
  if (!channel) throw denied();
  if (channel.channel_type !== "public_channel" && member.role !== "owner")
    try {
      await requireChannelMember(env, installation, channelId, identity.slackUserId);
    } catch (error) {
      if (!(error instanceof HttpError))
        logger.warn("slack.table.channel_check_failed", "slack", "Could not check a Slack channel.", {}, error);
      // Someone outside a private channel gets the same answer as for one that is not mapped.
      throw denied();
    }
  const now = Date.now();
  const payload: TablePayload = { viewId, channelName: channel.channel_name, identity };
  // A repeated request carries the same ID, which makes it a no-op.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO slack_posts (id, kind, workspace_id, installation_id, installation_generation, page_id,
          created_by, channel_id, payload_json, created_at, updated_at)
        SELECT ?, 'table', ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE (SELECT COUNT(*) FROM slack_posts WHERE page_id = ? AND kind = 'table' AND ${LIVE_SQL}) < ?
          AND NOT EXISTS (SELECT 1 FROM slack_posts WHERE page_id = ? AND kind = 'table' AND ${LIVE_SQL}
            AND channel_id = ? AND json_extract(payload_json, '$.viewId') = ?)`,
    ).bind(
      id,
      installation.workspace_id,
      installation.id,
      installation.generation,
      page.id,
      member.user.id,
      channelId,
      JSON.stringify(payload),
      now,
      now,
      page.id,
      LIVE_LIMIT,
      page.id,
      channelId,
      viewId,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO outbox (id, workspace_id, topic, payload_json, available_at, created_at)
        SELECT 'outbox:slack-post:' || id, workspace_id, 'slack_post', ?, ?, ? FROM slack_posts WHERE id = ? AND created_at = ?`,
    ).bind(
      JSON.stringify({ postId: id, installationId: installation.id, generation: installation.generation }),
      now,
      now,
      id,
      now,
    ),
  ]);
  const saved = await env.DB.prepare(`SELECT created_by, page_id FROM slack_posts WHERE id = ?`)
    .bind(id)
    .first<{ created_by: string; page_id: string }>();
  if (saved?.created_by !== member.user.id || saved.page_id !== page.id)
    throw new HttpError(
      409,
      "slack_table_exists",
      `This view is already posted there, or the table is already posted ${LIVE_LIMIT} times.`,
    );
}

/** Asks for the message to be cleared. The poster and workspace owners may do this, even without edit access. */
export async function stopSlackTable(env: Env, member: MemberContext, pageId: string, postId: string) {
  await pageForMember(env, member, pageId);
  const now = Date.now();
  const stopped = await env.DB.prepare(
    `UPDATE slack_posts SET stop_requested_at = COALESCE(stop_requested_at, ?), last_error = NULL, updated_at = ?,
        state = CASE WHEN state = 'blocked' THEN 'retired' ELSE state END,
        wanted_revision = wanted_revision + (stop_requested_at IS NULL AND ${LIVE_SQL})
      WHERE id = ? AND page_id = ? AND workspace_id = ? AND kind = 'table' AND (created_by = ? OR ?)
        AND state <> 'retired' RETURNING id`,
  )
    .bind(now, now, postId, pageId, member.workspace.id, member.user.id, member.role === "owner" ? 1 : 0)
    .first();
  if (!stopped) throw new HttpError(404, "slack_table_not_found", "This Slack post is already gone.");
}
