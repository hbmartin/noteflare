import { DeliveryInProgressError } from "./delivery-claim";
import type { Env } from "./env";
import { HttpError } from "./http";
import { logger } from "./observability";
import {
  definiteSlackRejection,
  slackApi,
  SlackApiError,
  slackInstallationError,
  SlackRateLimitError,
  slackTokenPreparationFailure,
  type SlackInstallation,
} from "./slack";
import { recordDeliveryError } from "./slack-delivery";
import { verifyHistoryPage } from "./slack-history";
import { sharePosts } from "./slack-posts";
import { tablePosts } from "./slack-tables";
import { triagePosts } from "./slack-triage";

const POST_EVENT_TYPE = "noteflare_post";
const CLAIM_MS = 60_000;
// Most posts are live requests. Sending one long after the member moved on would surprise the channel.
const FIRST_SEND_EXPIRY_MS = 10 * 60_000;
const RECONCILE_EXPIRY_MS = 24 * 60 * 60_000;
// A table can change constantly. Other posts change only when someone acts on them, so they redraw at once.
const TABLE_REFRESH_INTERVAL_MS = 60_000;
const CLEAR_RETRY_MS = 60 * 60_000;
/** Slack's ways of saying that NoteFlare cannot edit a message, or no longer reaches its channel. */
const GONE = new Set([
  "message_not_found",
  "cant_update_message",
  "edit_window_closed",
  "channel_not_found",
  "is_archived",
  "not_in_channel",
]);
const EDIT_METHODS = new Set<string>(["chat.update", "conversations.info"]);

export type SlackPost = {
  id: string;
  kind: "share" | "table" | "triage";
  workspace_id: string;
  installation_id: string;
  installation_generation: number;
  page_id: string;
  /** The form response shown by a triage post. */
  row_id: string | null;
  created_by: string;
  channel_id: string;
  message_ts: string | null;
  payload_json: string;
  state: "pending" | "sending" | "sent" | "blocked" | "retired";
  attempted_at: number | null;
  created_at: number;
  wanted_revision: number;
  shown_revision: number;
  refreshed_at: number | null;
  /** Once set, the message must be cleared, however long that takes. */
  stop_requested_at: number | null;
  last_error: string | null;
};
export type PostContent = { text: string; blocks: unknown[] };
export type PostMessage = PostContent & {
  /** Repeats the access checks right before Slack receives the message. */
  authorize(): Promise<void>;
};
export type PostResult = "sent" | "expired" | "unconfirmed" | { rejected: unknown };
export type PostKind = {
  /** Checks access and draws the message. An HttpError means it may not, or cannot, be shown. */
  compose(env: Env, installation: SlackInstallation, post: SlackPost): Promise<PostMessage>;
  /** Tells the member in Slack how their post went. */
  report?(env: Env, installation: SlackInstallation, post: SlackPost, result: PostResult): Promise<void>;
  /** Replaces a live post once nobody may see it there anymore. */
  withdrawn?: PostContent;
  /** How long an unsent post stays worth sending. */
  expiresAfterMs?: number;
};
export type PostOutcome = "done" | { retryAfter: number };

const KINDS: Record<SlackPost["kind"], () => PostKind> = {
  share: () => sharePosts,
  table: () => tablePosts,
  triage: () => triagePosts,
};

/** Posts that still need Slack: unsent ones, and live ones that are out of date. */
export const UNFINISHED_SLACK_POST_SQL =
  "(state IN ('pending', 'sending') OR (state = 'sent' AND wanted_revision > shown_revision))";

/**
 * After too many failures an unsent post is blocked, and a live one waits for its next change. A message that must be
 * cleared starts over instead, because people can still read it.
 */
export async function giveUpOnSlackPost(env: Env, postId: string) {
  const now = Date.now();
  const clearing = "(state = 'sent' AND stop_requested_at IS NOT NULL)";
  await env.DB.batch([
    env.DB.prepare(
      `UPDATE slack_posts SET state = CASE WHEN state = 'sent' THEN 'sent' ELSE 'blocked' END,
          last_error = 'redrive_exhausted', shown_revision = wanted_revision, updated_at = ?,
          payload_json = CASE WHEN kind = 'share' THEN '{}' ELSE payload_json END
        WHERE id = ? AND ${UNFINISHED_SLACK_POST_SQL} AND NOT ${clearing}`,
    ).bind(now, postId),
    env.DB.prepare(
      `INSERT OR IGNORE INTO outbox (id, workspace_id, topic, payload_json, available_at, created_at)
        SELECT 'outbox:slack-post:' || id || ':clear:' || ?, workspace_id, 'slack_post',
            json_object('postId', id, 'installationId', installation_id, 'generation', installation_generation), ?, ?
          FROM slack_posts WHERE id = ? AND ${UNFINISHED_SLACK_POST_SQL} AND ${clearing}`,
    ).bind(now, now + CLEAR_RETRY_MS, now + CLEAR_RETRY_MS, postId),
  ]);
}

const refreshWait = (post: Pick<SlackPost, "kind" | "refreshed_at" | "stop_requested_at">, now: number) =>
  post.kind === "table" && post.stop_requested_at === null && post.refreshed_at !== null
    ? Math.max(0, post.refreshed_at + TABLE_REFRESH_INTERVAL_MS - now)
    : 0;
const deniedAccess = (error: unknown) => error instanceof HttpError && [403, 404].includes(error.status);

async function claimPost(env: Env, postId: string, token: string, now: number): Promise<SlackPost | PostOutcome> {
  const post = await env.DB.prepare(
    `UPDATE slack_posts SET claim_token = ?, claimed_at = ?, updated_at = ?
      WHERE id = ? AND (claimed_at IS NULL OR claimed_at <= ?) AND ${UNFINISHED_SLACK_POST_SQL}
        AND (state <> 'sent' OR kind <> 'table' OR refreshed_at IS NULL OR refreshed_at <= ? OR stop_requested_at IS NOT NULL)
      RETURNING *`,
  )
    .bind(token, now, now, postId, now - CLAIM_MS, now - TABLE_REFRESH_INTERVAL_MS)
    .first<SlackPost>();
  if (post) return post;
  const live = await env.DB.prepare(
    `SELECT kind, claimed_at, refreshed_at, stop_requested_at FROM slack_posts
      WHERE id = ? AND ${UNFINISHED_SLACK_POST_SQL}`,
  )
    .bind(postId)
    .first<Pick<SlackPost, "kind" | "refreshed_at" | "stop_requested_at"> & { claimed_at: number | null }>();
  if (!live) return "done";
  const wait = live.claimed_at !== null ? CLAIM_MS : refreshWait(live, now);
  return { retryAfter: Math.max(1, Math.ceil(wait / 1000)) };
}

/**
 * Sends one bot-authored post, or brings a live one up to date. An uncertain send is reconciled from channel
 * history, never repeated blindly.
 */
export async function deliverSlackPost(env: Env, postId: string): Promise<PostOutcome> {
  const token = crypto.randomUUID();
  const now = Date.now();
  const claimed = await claimPost(env, postId, token, now);
  if (claimed === "done" || !("id" in claimed)) return claimed;
  const post = claimed;
  const kind = KINDS[post.kind]();
  /** Ends this attempt. A change that arrived meanwhile keeps the post due. */
  const settle = async (
    state: "sent" | "blocked" | "retired",
    settled: { messageTs?: string; error?: string; shown?: number } = {},
  ): Promise<PostOutcome> => {
    const saved = await env.DB.prepare(
      `UPDATE slack_posts SET state = ?, message_ts = COALESCE(?, message_ts), last_error = ?, shown_revision = ?,
          payload_json = CASE WHEN kind = 'share' THEN '{}' ELSE payload_json END, refreshed_at = ?,
          claim_token = NULL, claimed_at = NULL, updated_at = ?
        WHERE id = ? AND claim_token = ? RETURNING kind, state, wanted_revision, shown_revision, refreshed_at, stop_requested_at`,
    )
      .bind(
        state,
        settled.messageTs ?? null,
        settled.error ?? null,
        settled.shown ?? post.wanted_revision,
        Date.now(),
        Date.now(),
        post.id,
        token,
      )
      .first<SlackPost>();
    if (saved?.state !== "sent" || saved.wanted_revision <= saved.shown_revision) return "done";
    return { retryAfter: Math.max(1, Math.ceil(refreshWait(saved, Date.now()) / 1000)) };
  };
  const release = async (state: SlackPost["state"]) => {
    await env.DB.prepare(
      `UPDATE slack_posts SET state = ?, attempted_at = CASE WHEN ? = 'pending' THEN NULL ELSE attempted_at END,
          claim_token = NULL, claimed_at = NULL, updated_at = ? WHERE id = ? AND claim_token = ?`,
    )
      .bind(state, state, Date.now(), post.id, token)
      .run();
  };
  const installation = await env.DB.prepare(
    `SELECT * FROM slack_installations WHERE id = ? AND generation = ? AND disconnected_at IS NULL`,
  )
    .bind(post.installation_id, post.installation_generation)
    .first<SlackInstallation>();
  if (!installation) return await settle("retired", { error: "installation_changed" });
  const delivery = { env, installation, post, kind, token, now, settle, release };
  return post.state === "sent" ? await refreshPost(delivery) : await sendPost(delivery);
}

type Delivery = {
  env: Env;
  installation: SlackInstallation;
  post: SlackPost;
  kind: PostKind;
  token: string;
  now: number;
  settle: (
    state: "sent" | "blocked" | "retired",
    settled?: { messageTs?: string; error?: string; shown?: number },
  ) => Promise<PostOutcome>;
  release: (state: SlackPost["state"]) => Promise<void>;
};

async function sendPost({
  env,
  installation,
  post,
  kind,
  token,
  now,
  settle,
  release,
}: Delivery): Promise<PostOutcome> {
  const succeed = async (messageTs: string, shown: number): Promise<PostOutcome> => {
    const outcome = await settle("sent", { messageTs, shown });
    await kind.report?.(env, installation, post, "sent");
    return outcome;
  };
  const fail = async (error: string, result: PostResult): Promise<PostOutcome> => {
    const outcome = await settle("blocked", { error });
    await kind.report?.(env, installation, post, result);
    return outcome;
  };
  // An earlier attempt may already be in the channel until its history has been searched.
  let uncertain = post.state === "sending";
  const waiting = () => (uncertain ? "sending" : "pending");
  const later = async (retryAfter: number, state: "pending" | "sending"): Promise<PostOutcome> => {
    // Slack history can stay unreadable, for example after the app loses access. The search has to end.
    if (state === "sending" && now - post.created_at >= RECONCILE_EXPIRY_MS)
      return await fail("send_unconfirmed", "unconfirmed");
    await release(state);
    return { retryAfter };
  };
  try {
    if (uncertain) {
      const history = await verifyHistoryPage(
        env,
        installation,
        post.channel_id,
        post.id,
        post.attempted_at ?? post.created_at,
        undefined,
        { eventType: POST_EVENT_TYPE },
      );
      // What that attempt showed is unknown, so a table that changed since is still due.
      if (history.status === "confirmed") return await succeed(history.ts, post.shown_revision);
      if (history.status === "incomplete") return await later(60, "sending");
      if (history.status === "ambiguous" || history.reason)
        return await fail(history.reason ?? "ambiguous", "unconfirmed");
      // A complete search found no post, so sending it is not a repeat.
      const reset = await env.DB.prepare(
        `UPDATE slack_posts SET state = 'pending', attempted_at = NULL WHERE id = ? AND claim_token = ?`,
      )
        .bind(post.id, token)
        .run();
      if (!reset.meta.changes) return { retryAfter: CLAIM_MS / 1000 };
      uncertain = false;
    }
    if (post.stop_requested_at !== null) return await settle("retired");
    if (now - post.created_at > (kind.expiresAfterMs ?? FIRST_SEND_EXPIRY_MS)) return await fail("expired", "expired");
    const message = await kind.compose(env, installation, post);
    const sent = await slackApi(
      env,
      installation,
      "chat.postMessage",
      {
        channel: post.channel_id,
        text: message.text,
        parse: "none",
        blocks: message.blocks,
        metadata: { event_type: POST_EVENT_TYPE, event_payload: { delivery_id: post.id } },
        unfurl_links: false,
        unfurl_media: false,
      },
      {
        beforeDispatch: async () => {
          // Token preparation can take seconds, so check access again.
          await message.authorize();
          const started = await env.DB.prepare(
            `UPDATE slack_posts SET state = 'sending', attempted_at = ?
              WHERE id = ? AND claim_token = ? AND state = 'pending' AND stop_requested_at IS NULL`,
          )
            .bind(Date.now(), post.id, token)
            .run();
          if (!started.meta.changes) throw new DeliveryInProgressError();
          uncertain = true;
        },
      },
    );
    return await succeed(sent.ts, post.wanted_revision);
  } catch (error) {
    if (error instanceof DeliveryInProgressError) return { retryAfter: error.retryAfter };
    if (error instanceof SlackApiError) await recordDeliveryError(env, installation, error);
    // Slack answers a rate-limited post without creating it. A rate-limited search leaves the post unconfirmed.
    if (error instanceof SlackRateLimitError)
      return await later(error.retryAfter, error.method === "chat.postMessage" ? "pending" : waiting());
    if (slackTokenPreparationFailure(error)) return await later(60, waiting());
    if (error instanceof HttpError && error.status < 500) return await fail(error.code, { rejected: error });
    if (definiteSlackRejection(error))
      return await fail(
        error.code,
        error.method === "chat.postMessage" || !uncertain ? { rejected: error } : "unconfirmed",
      );
    logger.warn("slack.post.uncertain", "slack", "A Slack post was not confirmed.", { postId: post.id }, error);
    return await later(60, waiting());
  }
}

/** Replaces a live message with what it should say now. Editing it twice changes nothing, so uncertainty is harmless. */
async function refreshPost({ env, installation, post, kind, token, settle, release }: Delivery): Promise<PostOutcome> {
  const { withdrawn } = kind;
  if (!withdrawn) return await settle("sent");
  let clearing = post.stop_requested_at !== null;
  const edit = async (content: PostContent, authorize?: () => Promise<void>) => {
    await slackApi(
      env,
      installation,
      "chat.update",
      { channel: post.channel_id, ts: post.message_ts!, text: content.text, blocks: content.blocks },
      authorize ? { beforeDispatch: authorize } : {},
    );
  };
  const clear = async (reason: string | null) => {
    await edit(withdrawn);
    return await settle("retired", reason ? { error: reason } : {});
  };
  try {
    if (clearing) return await clear(post.last_error);
    try {
      const message = await kind.compose(env, installation, post);
      await edit(message, () => message.authorize());
    } catch (error) {
      if (!deniedAccess(error)) throw error;
      const { code } = error as HttpError;
      // Saved first, so that a failed edit is repeated even if nothing about the page ever changes again.
      clearing = true;
      await env.DB.prepare(
        `UPDATE slack_posts SET stop_requested_at = coalesce(stop_requested_at, ?), last_error = ?
          WHERE id = ? AND claim_token = ?`,
      )
        .bind(Date.now(), code, post.id, token)
        .run();
      return await clear(code);
    }
    return await settle("sent");
  } catch (error) {
    if (error instanceof SlackApiError) await recordDeliveryError(env, installation, error);
    if (error instanceof SlackApiError && EDIT_METHODS.has(error.method) && GONE.has(error.code))
      return await settle("retired", { error: error.code });
    // The view needs repair, or Slack refused this content. The next change tries again. A lost Slack connection is
    // different: the queue waits for an owner to reauthorize.
    const refused = definiteSlackRejection(error) && !slackInstallationError(error);
    if (!clearing && (refused || (error instanceof HttpError && error.status === 422)))
      return await settle("sent", { error: error.code });
    await release("sent");
    if (error instanceof SlackRateLimitError) return { retryAfter: error.retryAfter };
    if (slackTokenPreparationFailure(error)) return { retryAfter: 60 };
    // The queue backs off and eventually gives up, unlike a retry requested here.
    throw error;
  }
}
