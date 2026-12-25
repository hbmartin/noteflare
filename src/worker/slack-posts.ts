import type { Env } from "./env";
import { HttpError } from "./http";
import { logger } from "./observability";
import { pageForMember } from "./page-access";
import { slackApi, SlackApiError, type SlackInstallation, type SlackInteractionPayload } from "./slack";
import { pageCardBlocks, safeSlackText, shareModal, shareStatusModal, sharedByBlocks } from "./slack-blocks";
import { slackAccessAuthorization } from "./slack-identity";
import { slackPageCard, slackPageUrl } from "./slack-page-card";
import type { PostKind, PostResult } from "./slack-post-delivery";
import { identityFor, requireChannelMember, validateChannel, verifiedMember, type Identity } from "./slack-threads";
import { currentInstallation, memberForCurrent } from "./slack-workspace";

const SHARE_CALLBACK = "noteflare_share_post";
const CHANNEL_ID = /^[CG][A-Z0-9]+$/;
const POST_ID = /^[0-9a-f-]{36}$/;
const NOTE_MAX = 1000;

type SharePayload = { note: string; identity: Identity; channelName: string; viewId: string | null };
const INVITE = (channel: string) => `Add NoteFlare to #${channel} first. Type /invite @NoteFlare in that channel.`;
const PRIVATE_SPACE =
  "This page is in a private space that is not mapped to that channel. A workspace owner can map it in NoteFlare Slack settings.";

/** The connected, current member behind a Slack interaction, or null. */
export async function interactionMember(env: Env, payload: SlackInteractionPayload) {
  if (typeof payload.team?.id !== "string" || typeof payload.user?.id !== "string") return null;
  const installation = await currentInstallation(env, payload.team.id);
  const identity = installation ? await identityFor(env, installation, payload.user.id) : null;
  const member = installation && identity ? await memberForCurrent(env, installation, identity.userId) : null;
  return installation && identity && member ? { installation, identity, member } : null;
}

/** Private-space pages may only appear in channels an owner mapped to that space or page. */
async function requireShareableChannel(
  env: Env,
  installation: SlackInstallation,
  page: Awaited<ReturnType<typeof pageForMember>>,
  channelId: string,
) {
  if (page.visibility !== "private") return;
  const mapped = await env.DB.prepare(
    `SELECT 1 FROM slack_channel_subscriptions WHERE installation_id = ? AND channel_id = ? AND space_id = ?
        AND (page_id IS NULL OR page_id = ?)`,
  )
    .bind(installation.id, channelId, page.space_id, page.id)
    .first();
  if (!mapped) throw new HttpError(403, "slack_channel_unmapped", PRIVATE_SPACE);
}

/** Explains the common reasons a channel cannot receive a post while the form is still open. */
async function shareChannelName(env: Env, installation: SlackInstallation, channelId: string, deadlineAt: number) {
  let channel;
  try {
    ({ channel } = await slackApi(
      env,
      installation,
      "conversations.info",
      { channel: channelId },
      { timeoutMs: Math.max(1, deadlineAt - Date.now() - 400) },
    ));
  } catch (error) {
    // Slack hides private channels from apps that are not members of them.
    if (error instanceof SlackApiError && error.code === "channel_not_found")
      throw new HttpError(422, "slack_channel_invalid", INVITE("that channel"));
    throw error;
  }
  if (channel.is_archived) throw new HttpError(422, "slack_channel_invalid", "That channel is archived.");
  if (channel.is_ext_shared || channel.is_shared || channel.is_org_shared || channel.pending_shared?.length)
    throw new HttpError(
      422,
      "slack_channel_invalid",
      "That channel is shared with another organization. Choose an internal channel.",
    );
  if (!channel.is_member) throw new HttpError(422, "slack_channel_invalid", INVITE(channel.name));
  return channel.name;
}

async function openShareModal(env: Env, payload: SlackInteractionPayload, pageId: unknown, deadlineAt: number) {
  if (typeof payload.trigger_id !== "string" || typeof pageId !== "string") return;
  const actor = await interactionMember(env, payload);
  if (!actor) return;
  const { installation, identity, member } = actor;
  let view;
  try {
    const page = await pageForMember(env, member, pageId);
    view = shareModal({ id: `${crypto.randomUUID()}:${page.id}`, title: page.title, noteMax: NOTE_MAX });
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    view = shareStatusModal("This page is no longer available to you.");
  }
  await slackApi(
    env,
    installation,
    "views.push",
    { trigger_id: payload.trigger_id, view },
    {
      timeoutMs: Math.max(1, deadlineAt - Date.now() - 150),
      beforeDispatch: slackAccessAuthorization(env, installation, identity),
    },
  );
}

function submittedShare(payload: SlackInteractionPayload) {
  const metadata = payload.view?.private_metadata;
  const [postId = "", pageId = ""] = typeof metadata === "string" ? metadata.split(/:(.*)/s) : [];
  const values = payload.view?.state?.values as Record<string, Record<string, Record<string, unknown>>> | undefined;
  const channelId = values?.channel?.value?.selected_conversation;
  const note = values?.note?.value?.value;
  if (!POST_ID.test(postId) || !pageId)
    throw new HttpError(422, "slack_form_expired", "Close this form and choose Share again.");
  if (typeof channelId !== "string" || !CHANNEL_ID.test(channelId))
    throw new HttpError(422, "slack_channel_invalid", "Choose a channel.");
  return { postId, pageId, channelId, note: typeof note === "string" ? note.trim().slice(0, NOTE_MAX) : "" };
}

async function queueShare(env: Env, payload: SlackInteractionPayload, deadlineAt: number) {
  const share = submittedShare(payload);
  const actor = await interactionMember(env, payload);
  if (!actor)
    throw new HttpError(403, "slack_identity_required", "Connect your Slack account in NoteFlare Settings first.");
  const { installation, identity, member } = actor;
  const page = await pageForMember(env, member, share.pageId);
  await requireShareableChannel(env, installation, page, share.channelId);
  const channelName = await shareChannelName(env, installation, share.channelId, deadlineAt);
  const now = Date.now();
  const stored: SharePayload = {
    note: share.note,
    identity,
    channelName,
    viewId: typeof payload.view?.id === "string" ? payload.view.id : null,
  };
  // Slack can send one submission twice. The form's own ID makes the second a no-op.
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO slack_posts (id, kind, workspace_id, installation_id, installation_generation, page_id,
          created_by, channel_id, payload_json, created_at, updated_at)
        VALUES (?, 'share', ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      share.postId,
      installation.workspace_id,
      installation.id,
      installation.generation,
      page.id,
      member.user.id,
      share.channelId,
      JSON.stringify(stored),
      now,
      now,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO outbox (id, workspace_id, topic, payload_json, available_at, created_at)
        VALUES (?, ?, 'slack_post', ?, ?, ?)`,
    ).bind(
      `outbox:slack-post:${share.postId}`,
      installation.workspace_id,
      JSON.stringify({ postId: share.postId, installationId: installation.id, generation: installation.generation }),
      now,
      now,
    ),
  ]);
  return shareStatusModal(`Posting to #${channelName}…`);
}

export async function acceptSlackPostInteraction(env: Env, payload: SlackInteractionPayload, deadlineAt: number) {
  if (payload.type === "block_actions" && payload.actions?.[0]?.action_id === "noteflare_share_open") {
    try {
      await openShareModal(env, payload, payload.actions[0].value, deadlineAt);
    } catch (error) {
      // The search form stays open, so the member can press Share again.
      logger.warn("slack.share.open_failed", "slack", "The Slack share form did not open.", {}, error);
    }
    return { handled: true, response: {} };
  }
  if (payload.type === "view_submission" && payload.view?.callback_id === SHARE_CALLBACK) {
    try {
      const view = await queueShare(env, payload, deadlineAt);
      return { handled: true, response: { response_action: "update", view } };
    } catch (error) {
      if (!(error instanceof HttpError))
        logger.warn("slack.share.submit_failed", "slack", "A Slack share could not be queued.", {}, error);
      const message =
        error instanceof HttpError && error.code === "page_not_found"
          ? "This page is no longer available to you."
          : error instanceof HttpError
            ? error.message
            : "Slack did not answer in time. Try again; repeated submissions are safe.";
      return { handled: true, response: { response_action: "errors", errors: { channel: message } } };
    }
  }
  return { handled: false };
}

function shareFailure(error: unknown, channelName: string) {
  if (error instanceof SlackApiError && ["not_in_channel", "channel_not_found"].includes(error.code))
    return INVITE(channelName);
  if (error instanceof HttpError && error.code === "slack_channel_unmapped") return PRIVATE_SPACE;
  if (error instanceof HttpError && error.code === "page_not_found") return "This page is no longer available to you.";
  if (error instanceof HttpError && error.code === "slack_identity_required")
    return "Reconnect your Slack account in NoteFlare Settings, then share the page again.";
  if (error instanceof HttpError)
    return `You and NoteFlare must both be members of #${channelName}, and it must be an active internal channel.`;
  return `Slack did not accept this post for #${channelName}. Try again, or choose another channel.`;
}

function shareReport(result: PostResult, channelName: string) {
  if (result === "sent") return `Shared to #${channelName}.`;
  if (result === "expired") return `Slack was unavailable, so nothing was posted to #${channelName}. Try again.`;
  if (result === "unconfirmed") return `Check #${channelName}: Slack did not confirm this post.`;
  return shareFailure(result.rejected, channelName);
}

export const sharePosts: PostKind = {
  async compose(env, installation, post) {
    const input = JSON.parse(post.payload_json) as SharePayload;
    // The grant that submitted the form must still be the current one.
    const { identity, member } = await verifiedMember(env, installation, input.identity.slackUserId, input.identity);
    await requireShareableChannel(env, installation, await pageForMember(env, member, post.page_id), post.channel_id);
    await validateChannel(env, installation, post.channel_id);
    await requireChannelMember(env, installation, post.channel_id, identity.slackUserId);
    const card = await slackPageCard(env, post.workspace_id, post.page_id);
    if (!card) throw new HttpError(404, "page_not_found", "Page not found.");
    const authorize = slackAccessAuthorization(env, installation, identity, undefined, true);
    return {
      text: safeSlackText(`${member.user.name} shared a NoteFlare page: ${card.title}`, 500),
      blocks: [
        ...sharedByBlocks({ slackUserId: identity.slackUserId, note: input.note }),
        ...pageCardBlocks(card, { url: slackPageUrl(env, post.page_id) }),
      ],
      async authorize() {
        await authorize();
        const page = await pageForMember(env, member, post.page_id, false, "live");
        await requireShareableChannel(env, installation, page, post.channel_id);
      },
    };
  },
  async report(env, installation, post, result) {
    const input = JSON.parse(post.payload_json) as SharePayload;
    if (!input.viewId) return;
    // The member may have closed the form, which is not a delivery problem.
    await slackApi(
      env,
      installation,
      "views.update",
      { view_id: input.viewId, view: shareStatusModal(shareReport(result, input.channelName)) },
      { beforeDispatch: slackAccessAuthorization(env, installation, input.identity) },
    ).catch(() => undefined);
  },
};
