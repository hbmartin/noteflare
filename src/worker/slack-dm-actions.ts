import { addCommentReply, setThreadResolved, validatedCommentBody, type CommentPage } from "./comments";
import type { Env, MemberContext } from "./env";
import { HttpError } from "./http";
import {
  latestSnooze,
  notificationCopy,
  notificationForDelivery,
  snoozeStatement,
  type DeliveryRow,
} from "./notifications";
import { logger } from "./observability";
import { pageForMember } from "./page-access";
import { memberPageVisibleSql, spaceEditableSql } from "./page-visibility";
import {
  definiteSlackRejection,
  slackApi,
  SlackApiError,
  slackTokenPreparationFailure,
  type SlackInstallation,
  type SlackInteractionPayload,
} from "./slack";
import { REPLY_MODAL_CALLBACK, replyModal, replyStatusModal, SNOOZE_OPTIONS } from "./slack-blocks";
import { recordDeliveryError } from "./slack-delivery";
import { openSlackReceiptSql, slackActionGuard, slackActorGrantSql, SLACK_ACTION_EXPIRY_MS } from "./slack-identity";
import { personalSlackMessage } from "./slack-personal-message";
import { interactionMember } from "./slack-posts";
import { nextMorning } from "./slack-schedule";
import { plainCommentBody } from "./slack-thread-text";
import { identityFor, verifiedMember, type Identity } from "./slack-threads";
import { currentInstallation } from "./slack-workspace";
import { listTasks, mutateTask } from "./tasks";
import { broadcastWorkspaceEvent } from "./workspace-events";

const ACTIONS = {
  noteflare_dm_reply: "reply",
  noteflare_dm_resolve: "resolve",
  noteflare_dm_done: "done",
  noteflare_dm_snooze: "snooze",
} as const;
// "refresh" changes nothing. It redraws a message whose buttons no longer match what the member can do.
type DmAction = (typeof ACTIONS)[keyof typeof ACTIONS] | "refresh";
type SnoozeChoice = (typeof SNOOZE_OPTIONS)[number][0];
type Target = { notificationId: string; channelId: string; messageTs: string };
type Receipt = { identity: Identity | null; text?: string; choice?: SnoozeChoice; clickedAt?: number };
type Job = Target & {
  receiptId: string;
  installationId: string;
  generation: number;
  slackUserId: string;
  action: DmAction;
};
type Outcome = "accepted" | "denied" | "forbidden" | "expired" | "conflict" | "failed";

const REPLY_MAX = 3000;
const TASK_ATTEMPTS = 3;
const SLACK_TS = /^\d{1,20}\.\d{1,9}$/;
const GONE = "This notification is no longer available to you.";
const FINISHED = "This is already finished, so there is nothing to snooze.";
const RECONNECT = "Connect your Slack account in NoteFlare Settings to use these buttons.";

const FAILURE_TEXT: Record<Exclude<Outcome, "accepted" | "denied">, string> = {
  forbidden: "You no longer have permission to do that, so nothing changed.",
  expired: "Slack took too long to deliver that, so nothing changed. Try again.",
  conflict: "Someone else is editing this, so nothing changed. Try again in a moment.",
  failed: "That did not work, so nothing changed. Open it in NoteFlare instead.",
};

function snoozeChoice(value: unknown): SnoozeChoice | undefined {
  return SNOOZE_OPTIONS.find(([choice]) => choice === value)?.[0];
}

/** When Slack says the button was pressed. Slack may deliver the press later, or out of order. */
function clickTime(actionTs: unknown) {
  const now = Date.now();
  return typeof actionTs === "string" && SLACK_TS.test(actionTs) ? Math.min(now, Number(actionTs) * 1000) : now;
}

/** Counting from the click keeps the time the same when a queued action is delivered again. */
function wakeTime(clickedAt: number, choice: SnoozeChoice, row: DeliveryRow) {
  return choice === "hour" ? clickedAt + 60 * 60_000 : nextMorning(clickedAt, choice, row.preference_timezone ?? "UTC");
}

function messageTarget(payload: SlackInteractionPayload): Target | null {
  const notificationId = payload.actions?.[0]?.block_id;
  const channelId = payload.channel?.id;
  const messageTs = payload.message?.ts;
  return typeof notificationId === "string" &&
    typeof channelId === "string" &&
    /^D[A-Z0-9]+$/.test(channelId) &&
    typeof messageTs === "string" &&
    SLACK_TS.test(messageTs)
    ? { notificationId, channelId, messageTs }
    : null;
}

async function queueAction(
  env: Env,
  input: Target & {
    installation: SlackInstallation;
    slackUserId: string;
    action: DmAction;
    /** Slack repeats a delivery with the same key, which makes the second one a no-op. */
    interactionKey: string;
    receipt: Receipt;
  },
) {
  const { installation, notificationId, channelId, messageTs, slackUserId, action } = input;
  const now = Date.now();
  const interactionId = `${installation.id}:${slackUserId}:${input.interactionKey}`;
  const job: Omit<Job, "receiptId"> = {
    installationId: installation.id,
    generation: installation.generation,
    slackUserId,
    notificationId,
    channelId,
    messageTs,
    action,
  };
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO slack_interaction_receipts (id, installation_id, interaction_id, callback_id, payload_json,
          received_at, response_delivery_state) VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    ).bind(
      crypto.randomUUID(),
      installation.id,
      interactionId,
      `noteflare_dm_${action}`,
      JSON.stringify(input.receipt),
      now,
    ),
    env.DB.prepare(
      `INSERT OR IGNORE INTO outbox (id, workspace_id, topic, payload_json, available_at, created_at)
        SELECT 'outbox:slack-dm:' || id, ?, 'slack_dm_action', json_set(?, '$.receiptId', id), ?, ?
          FROM slack_interaction_receipts WHERE interaction_id = ? AND processed_at IS NULL`,
    ).bind(installation.workspace_id, JSON.stringify(job), now, now, interactionId),
  ]);
}

/** Opens the reply box, or explains why it cannot open. Returns false when the message itself is out of date. */
async function openReply(env: Env, payload: SlackInteractionPayload, target: Target, deadlineAt: number) {
  const actor = await interactionMember(env, payload);
  if (!actor || typeof payload.trigger_id !== "string") return false;
  const { installation, identity, member } = actor;
  const closed = { trigger_id: payload.trigger_id, view: replyStatusModal(GONE) };
  const recipient = slackActorGrantSql({
    installationId: installation.id,
    generation: installation.generation,
    identity,
  });
  let opened = false;
  await slackApi(env, installation, "views.open", closed, {
    signal: AbortSignal.timeout(Math.max(1, deadlineAt - Date.now() - 150)),
    // The form quotes the comment, so access is read with the comment just before Slack receives it.
    beforeDispatch: async () => {
      const row = await notificationForDelivery(env, target.notificationId);
      const owned = row?.user_id === member.user.id && row.workspace_id === installation.workspace_id;
      const message = row && owned ? await personalSlackMessage(env, row, notificationCopy(row), { recipient }) : null;
      opened = Boolean(message?.threadId);
      if (!row || !message?.threadId) return closed;
      const view = replyModal({
        metadata: JSON.stringify(target),
        context: notificationCopy(row),
        excerpt: message.commentText,
        maxLength: REPLY_MAX,
      });
      return { ...closed, view };
    },
  });
  return opened;
}

function replyTarget(metadata: unknown): Target | null {
  try {
    const value = JSON.parse(String(metadata)) as Partial<Target> | null;
    return typeof value?.notificationId === "string" &&
      typeof value.channelId === "string" &&
      typeof value.messageTs === "string"
      ? { notificationId: value.notificationId, channelId: value.channelId, messageTs: value.messageTs }
      : null;
  } catch {
    return null;
  }
}

/** Checks the reply while the box is still open, so a member can correct it without losing the text. */
async function submitReply(env: Env, payload: SlackInteractionPayload) {
  const target = replyTarget(payload.view?.private_metadata);
  const values = payload.view?.state?.values as Record<string, Record<string, { value?: unknown }>> | undefined;
  const text = values?.reply?.value?.value;
  if (!target || typeof payload.view?.id !== "string")
    throw new HttpError(422, "slack_form_expired", "Close this form and choose Reply again.");
  if (typeof text !== "string" || !text.trim())
    throw new HttpError(422, "empty_comment", "Write a reply before sending it.");
  validatedCommentBody(plainCommentBody(text));
  const actor = await interactionMember(env, payload);
  if (!actor) throw new HttpError(403, "slack_identity_required", RECONNECT);
  const { installation, identity, member } = actor;
  const row = await notificationForDelivery(env, target.notificationId);
  if (!row?.thread_id || row.user_id !== member.user.id) throw new HttpError(404, "notification_unavailable", GONE);
  await queueAction(env, {
    ...target,
    installation,
    slackUserId: identity.slackUserId,
    action: "reply",
    interactionKey: `${payload.view.id}:reply`,
    receipt: { identity, text },
  });
}

/** The form was refused because access changed, so the message behind it may still show text it should not. */
async function refreshAfterRefusal(env: Env, payload: SlackInteractionPayload) {
  const target = replyTarget(payload.view?.private_metadata);
  const slackUserId = payload.user?.id;
  if (!target || typeof slackUserId !== "string" || typeof payload.team?.id !== "string") return;
  const installation = await currentInstallation(env, payload.team.id);
  if (!installation) return;
  await queueAction(env, {
    ...target,
    installation,
    slackUserId,
    action: "refresh",
    interactionKey: `${String(payload.view?.id)}:refresh`,
    receipt: { identity: await identityFor(env, installation, slackUserId) },
  });
}

export async function acceptSlackDmInteraction(env: Env, payload: SlackInteractionPayload, deadlineAt: number) {
  if (payload.type === "view_submission" && payload.view?.callback_id === REPLY_MODAL_CALLBACK) {
    try {
      await submitReply(env, payload);
      return { handled: true, response: {} };
    } catch (error) {
      if (!(error instanceof HttpError))
        logger.warn("slack.dm.reply_failed", "slack", "A Slack reply could not be queued.", {}, error);
      else if (["slack_identity_required", "notification_unavailable"].includes(error.code))
        await refreshAfterRefusal(env, payload).catch((refreshError: unknown) =>
          logger.warn("slack.dm.refresh_failed", "slack", "A Slack message refresh was not queued.", {}, refreshError),
        );
      const message =
        error instanceof HttpError ? error.message : "Your reply was not sent. Try again; you will not post it twice.";
      return { handled: true, response: { response_action: "errors", errors: { reply: message } } };
    }
  }
  const button = payload.actions?.[0];
  const actionId = String(button?.action_id);
  if (payload.type !== "block_actions" || !Object.hasOwn(ACTIONS, actionId)) return { handled: false };
  const target = messageTarget(payload);
  const slackUserId = payload.user?.id;
  if (!target || typeof slackUserId !== "string" || typeof payload.team?.id !== "string")
    return { handled: true, response: {} };
  let action: DmAction = ACTIONS[actionId as keyof typeof ACTIONS];
  if (action === "reply") {
    try {
      if (await openReply(env, payload, target, deadlineAt)) return { handled: true, response: {} };
    } catch (error) {
      // The message keeps its button, so the member can press Reply again.
      logger.warn("slack.dm.open_failed", "slack", "The Slack reply form did not open.", {}, error);
      return { handled: true, response: {} };
    }
    action = "refresh";
  }
  const choice = snoozeChoice(button?.selected_option?.value);
  const installation = await currentInstallation(env, payload.team.id);
  if (!installation || (action === "snooze" && !choice)) return { handled: true, response: {} };
  await queueAction(env, {
    ...target,
    installation,
    slackUserId,
    action,
    interactionKey: `${target.channelId}:${target.messageTs}:${String(button?.action_ts)}:${actionId}`,
    receipt: {
      identity: await identityFor(env, installation, slackUserId),
      ...(choice ? { choice, clickedAt: clickTime(button?.action_ts) } : {}),
    },
  });
  return { handled: true, response: {} };
}

/** The recipient still sees the page. Used inside the transaction that commits the action. */
function recipientGrantSql(row: DeliveryRow) {
  return {
    sql: `EXISTS(SELECT 1 FROM notifications n JOIN pages p ON p.id = n.page_id AND p.workspace_id = n.workspace_id
      JOIN spaces s ON s.id = p.space_id
      JOIN workspace_members wm ON wm.workspace_id = n.workspace_id AND wm.user_id = n.user_id
      LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = n.user_id
      WHERE n.id = ? AND n.user_id = ? AND ${memberPageVisibleSql({ role: "wm.role", templates: "exclude" })})`,
    binds: [row.id, row.user_id] as unknown[],
  };
}

/** The recipient may still resolve this thread, as an editor or as the person who started it. */
function resolverGrantSql(row: DeliveryRow) {
  return {
    sql: `EXISTS(SELECT 1 FROM comment_threads thread JOIN pages p ON p.id = thread.page_id JOIN spaces s ON s.id = p.space_id
      JOIN workspace_members wm ON wm.workspace_id = thread.workspace_id AND wm.user_id = ?
      LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = wm.user_id
      WHERE thread.id = ? AND (thread.created_by = wm.user_id OR ${spaceEditableSql("wm.role")}))`,
    binds: [row.user_id, row.thread_id] as unknown[],
  };
}

/** The task list this press already changed, if an earlier delivery stopped before it could say so. */
function changedTaskList(env: Env, workspaceId: string, userId: string, receiptId: string) {
  return env.DB.prepare(
    `SELECT task.page_id FROM task_mutation_receipts receipt JOIN table_rows task ON task.id = receipt.row_id
      WHERE receipt.workspace_id = ? AND receipt.actor_id = ? AND receipt.operation_id = ?`,
  )
    .bind(workspaceId, userId, receiptId)
    .first<string>("page_id");
}

async function completeTask(
  env: Env,
  member: MemberContext,
  row: DeliveryRow,
  operationId: string,
  grants: Array<{ sql: string; binds: unknown[] }>,
) {
  const location = await env.DB.prepare(
    `SELECT task.id, task.page_id FROM table_row_pages detail JOIN table_rows task ON task.id = detail.row_id
        JOIN pages list ON list.id = task.page_id AND list.is_task_list = 1 WHERE detail.page_id = ?`,
  )
    .bind(row.page_id)
    .first<{ id: string; page_id: string }>();
  if (!location) throw new HttpError(404, "task_not_found", GONE);
  const authorization = {
    sql: grants.map(({ sql }) => sql).join(" AND "),
    binds: grants.flatMap(({ binds }) => binds),
  };
  for (let attempt = 1; ; attempt += 1) {
    const { tasks } = await listTasks(env, member, { listId: location.page_id, rowId: location.id });
    const task = tasks[0];
    if (!task) throw new HttpError(404, "task_not_found", GONE);
    if (task.status === "done") return { listId: location.page_id, changed: false };
    try {
      await mutateTask(
        env,
        member,
        location.page_id,
        location.id,
        { operationId, expectedRevision: task.revision, status: "done" },
        authorization,
      );
      return { listId: location.page_id, changed: true };
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 409) || attempt === TASK_ATTEMPTS) throw error;
    }
  }
}

async function applyAction(
  env: Env,
  job: Job,
  installation: SlackInstallation,
  receipt: { input: Receipt; receivedAt: number },
) {
  const { input, receivedAt } = receipt;
  const accept = env.DB.prepare(
    `UPDATE slack_interaction_receipts SET processed_at = ?, outcome = 'accepted', payload_json = NULL WHERE id = ?`,
  ).bind(Date.now(), job.receiptId);
  const live = (event: Parameters<typeof broadcastWorkspaceEvent>[2]) =>
    broadcastWorkspaceEvent(env, installation.workspace_id, event);
  if (job.action === "done" && input.identity) {
    // The task was saved before this press could be recorded. Later checks must not call that a failure.
    const listId = await changedTaskList(env, installation.workspace_id, input.identity.userId, job.receiptId);
    if (listId) {
      await accept.run();
      await live({ type: "task-list-invalidated", pageId: listId });
      return;
    }
  }
  // A press made before the app was reinstalled does not carry over to the new connection.
  if (job.generation !== installation.generation || receivedAt <= Date.now() - SLACK_ACTION_EXPIRY_MS)
    throw new HttpError(403, "slack_action_expired", FAILURE_TEXT.expired);
  // The Slack connection that pressed the button must still be the current one.
  const { identity, member } = await verifiedMember(env, installation, job.slackUserId, input.identity);
  const row = await notificationForDelivery(env, job.notificationId);
  if (!row || row.user_id !== member.user.id || row.workspace_id !== installation.workspace_id)
    throw new HttpError(404, "notification_unavailable", GONE);
  const page = await pageForMember(env, member, row.page_id);
  const commentPage: CommentPage = { ...page, space_id: page.space_id! };
  const actor = slackActorGrantSql({ installationId: installation.id, generation: installation.generation, identity });
  const grants = [actor, recipientGrantSql(row), ...(job.action === "resolve" ? [resolverGrantSql(row)] : [])];
  const guard = slackActionGuard(env, job.receiptId, grants);
  if (job.action === "reply" && row.thread_id && input.text) {
    await addCommentReply(env, member, commentPage, row.thread_id, plainCommentBody(input.text), undefined, undefined, {
      commentId: job.receiptId,
      receipt: accept,
      guard,
    });
    await live({ type: "comments-invalidated", pageId: page.id });
  } else if (job.action === "resolve" && row.thread_id) {
    await setThreadResolved(env, member, commentPage, row.thread_id, true, { receiptId: job.receiptId, guard });
    await live({ type: "comments-invalidated", pageId: page.id });
  } else if (job.action === "done") {
    const { listId, changed } = await completeTask(env, member, row, job.receiptId, [
      openSlackReceiptSql(job.receiptId),
      ...grants,
    ]);
    // A change was committed under these same conditions, so losing access since then does not undo it.
    await (changed ? accept.run() : env.DB.batch([guard, accept]));
    await live({ type: "task-list-invalidated", pageId: listId });
  } else if (job.action === "snooze" && input.choice) {
    const snoozedAt = input.clickedAt ?? receivedAt;
    const wakeAt = wakeTime(snoozedAt, input.choice, row);
    await env.DB.batch([
      guard,
      snoozeStatement(env, row.workspace_id, job.receiptId, { notificationId: row.id, wakeAt, snoozedAt }),
      // A message can be snoozed after it was read. It is unread again, so reading it later cancels the reminder.
      env.DB.prepare(
        `UPDATE notifications SET read_at = NULL, archived_at = NULL
          WHERE id = ? AND max(coalesce(read_at, 0), coalesce(archived_at, 0)) BETWEEN 1 AND ?`,
      ).bind(row.id, snoozedAt),
      accept,
    ]);
    await live({ type: "notifications-invalidated" });
  } else await env.DB.batch([guard, accept]);
}

function failureOutcome(error: unknown): Outcome | null {
  // The transaction refused to commit because access, the connection, or the time limit changed.
  if (String(error).includes("CHECK constraint failed: authorized = 1")) return "denied";
  if (error instanceof SlackApiError)
    return ["user_not_found", "users_not_found", "user_not_visible"].includes(error.code) ? "denied" : null;
  if (!(error instanceof HttpError) || error.status >= 500 || error.status === 429) return null;
  if (error.code === "slack_action_expired") return "expired";
  if (error.status === 404 || error.code === "slack_identity_required" || error.code === "table_forbidden")
    return "denied";
  if (error.status === 403) return "forbidden";
  return error.status === 409 ? "conflict" : "failed";
}

/** Runs the action once and records how it ended. A repeated delivery returns the recorded outcome. */
async function settleAction(env: Env, job: Job, installation: SlackInstallation | null): Promise<Outcome | null> {
  const recorded = () =>
    env.DB.prepare(
      `SELECT payload_json, received_at, processed_at, outcome FROM slack_interaction_receipts WHERE id = ?`,
    )
      .bind(job.receiptId)
      .first<{ payload_json: string | null; received_at: number; processed_at: number | null; outcome: Outcome }>();
  const receipt = await recorded();
  if (!receipt) return null;
  if (receipt.processed_at !== null || !receipt.payload_json) return receipt.outcome;
  try {
    if (!installation) throw new HttpError(403, "slack_action_expired", FAILURE_TEXT.expired);
    const input = JSON.parse(receipt.payload_json) as Receipt;
    await applyAction(env, job, installation, { input, receivedAt: receipt.received_at });
    return "accepted";
  } catch (error) {
    // Another consumer may have committed the same click first.
    const current = await recorded();
    if (current && current.processed_at !== null) return current.outcome;
    const outcome = failureOutcome(error);
    if (!outcome) throw error;
    const saved = await env.DB.prepare(
      `UPDATE slack_interaction_receipts SET processed_at = ?, outcome = ?, payload_json = NULL
        WHERE id = ? AND processed_at IS NULL`,
    )
      .bind(Date.now(), outcome, job.receiptId)
      .run();
    // When another consumer finished in the meantime, its result is the one to show.
    return saved.meta.changes ? outcome : ((await recorded())?.outcome ?? outcome);
  }
}

async function acceptedStatus(env: Env, job: Job) {
  if (job.action === "reply") return "You replied in NoteFlare.";
  if (job.action === "resolve") return "This thread is resolved.";
  if (job.action === "done") return "This task is done.";
  if (job.action === "refresh") return undefined;
  const wakeAt = (await latestSnooze(env, job.notificationId))?.wakeAt;
  if (!wakeAt) return "Snoozed.";
  // Slack shows this in the reader's own time zone.
  const fallback = `${new Date(wakeAt).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  return `Snoozed until <!date^${Math.floor(wakeAt / 1000)}^{date_short_pretty} at {time}|${fallback}>.`;
}

/** Redraws the message from the member's current access. Without access, the original text is removed. */
async function redraw(env: Env, job: Job, installation: SlackInstallation, outcome: Outcome) {
  const target = { channel: job.channelId, ts: job.messageTs };
  const notice = (text: string) => ({
    ...target,
    text,
    blocks: [{ type: "section", text: { type: "plain_text", text } }],
  });
  await slackApi(env, installation, "chat.update", notice(GONE), {
    // Read just before the update, so text that the member can no longer see is not sent.
    beforeDispatch: async () => {
      const identity = await identityFor(env, installation, job.slackUserId);
      if (!identity) return notice(RECONNECT);
      const row = await notificationForDelivery(env, job.notificationId);
      if (!row || row.user_id !== identity.userId || row.workspace_id !== installation.workspace_id)
        return notice(GONE);
      const status =
        outcome === "accepted" ? await acceptedStatus(env, job) : outcome === "denied" ? "" : FAILURE_TEXT[outcome];
      const read = (text: string | undefined) =>
        personalSlackMessage(env, row, notificationCopy(row), {
          ...(text ? { status: text } : {}),
          replied: outcome === "accepted" && job.action === "reply",
          recipient: slackActorGrantSql({
            installationId: installation.id,
            generation: installation.generation,
            identity,
          }),
        });
      let message = await read(status);
      // The thread or task was finished first, so the reminder will not be sent.
      if (message?.settled && outcome === "accepted" && job.action === "snooze") message = await read(FINISHED);
      return message ? { ...target, text: message.text, blocks: message.blocks } : notice(GONE);
    },
  });
}

function parseJob(payload: Record<string, unknown>): Job | null {
  const job = payload as Partial<Job>;
  const strings = [
    job.receiptId,
    job.installationId,
    job.slackUserId,
    job.notificationId,
    job.channelId,
    job.messageTs,
    job.action,
  ];
  return strings.every((value) => typeof value === "string") && typeof job.generation === "number"
    ? (job as Job)
    : null;
}

/** Applies one button press from a personal Slack message, then redraws that message to show the result. */
export async function deliverSlackDmAction(env: Env, payload: Record<string, unknown>) {
  const job = parseJob(payload);
  if (!job) return;
  const installation = await env.DB.prepare(
    `SELECT * FROM slack_installations WHERE id = ? AND disconnected_at IS NULL`,
  )
    .bind(job.installationId)
    .first<SlackInstallation>();
  const redrawn = (state: "sent" | "blocked") =>
    env.DB.prepare(`UPDATE slack_interaction_receipts SET response_delivery_state = ? WHERE id = ?`)
      .bind(state, job.receiptId)
      .run();
  const outcome = await settleAction(env, job, installation);
  if (!outcome) return;
  if (!installation) {
    // Slack was disconnected, so there is no message left to update.
    await redrawn("blocked");
    return;
  }
  if (outcome === "accepted" && ["reply", "resolve", "done"].includes(job.action)) {
    const read = await env.DB.prepare(`UPDATE notifications SET read_at = ? WHERE id = ? AND read_at IS NULL`)
      .bind(Date.now(), job.notificationId)
      .run();
    if (read.meta.changes)
      await broadcastWorkspaceEvent(env, installation.workspace_id, { type: "notifications-invalidated" });
  }
  try {
    await redraw(env, job, installation, outcome);
    await redrawn("sent");
  } catch (error) {
    await recordDeliveryError(env, installation, error);
    // The action is already saved. Only a message that Slack may still accept is worth another try.
    if (!definiteSlackRejection(error) || slackTokenPreparationFailure(error)) throw error;
    await redrawn("blocked");
    logger.warn("slack.dm.redraw_failed", "slack", "A personal Slack message was not updated.", {}, error);
  }
}
