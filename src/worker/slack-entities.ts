import { canonicalJson, sha256Hex } from "../shared/import-integrity";
import { TASK_STATUS_LABELS, type Task, type TaskFields } from "../shared/tasks";
import type { Comment, CommentThread } from "../shared/types";
import { ID_PATTERN } from "../shared/validation";
import {
  addCommentReply,
  commentMentionUserIds,
  commentOperation,
  createCommentThread,
  listCommentThreads,
  migrateLegacyComments,
  operationCommentId,
  softDeleteComment,
  updateComment,
  type CommentPage,
} from "./comments";
import type { Env, MemberContext } from "./env";
import { HttpError } from "./http";
import { logger } from "./observability";
import { pageForMember } from "./page-access";
import { memberPageVisibleSql, spaceVisibleSql } from "./page-visibility";
import {
  slackApi,
  SlackApiError,
  slackInstallationError,
  SlackRateLimitError,
  slackTokenPreparationFailure,
  type SlackApiContracts,
  type SlackEntityComment,
  type SlackEventPayload,
  type SlackInstallation,
  type SlackInteractionPayload,
} from "./slack";
import { recordDeliveryError } from "./slack-delivery";
import { parseAssigneeValue, parseStatusValue, slackEntity, slackUserField } from "./slack-entity-metadata";
import { slackAccessGuard, slackActorGrantSql } from "./slack-identity";
import { slackPageUrl, slackPageWithAccess } from "./slack-page-card";
import { mergeConflictedTask } from "./slack-product";
import { richTextComment, richTextMentions, slackPlainRichText, slackRichText } from "./slack-rich-text";
import { asCommentPage, verifiedMember, type Identity } from "./slack-threads";
import { currentInstallation } from "./slack-workspace";
import { listTasks, mutateTask, taskAssignees } from "./tasks";
import { broadcastWorkspaceEvent } from "./workspace-events";

type Actor = { installation: SlackInstallation; identity: Identity; member: MemberContext };
type EntityMethod = "entity.presentDetails" | "entity.presentComments" | "entity.acknowledgeCommentAction";
type WithoutTrigger<Input> = Input extends { trigger_id: string } ? Omit<Input, "trigger_id"> : never;
type Details = WithoutTrigger<SlackApiContracts["entity.presentDetails"]["input"]>;
export type SlackEntityInteraction = {
  handled: boolean;
  response?: unknown;
  /** Work that answers through Slack's API. It runs once Slack has its acknowledgment. */
  after?: (env: Env) => Promise<void>;
};
type Fields = Record<string, unknown>;

const DELETE_ACTION = "noteflare_entity_comment_delete";
const COMMENTS_PAGE = 30;
const SAVE_ATTEMPTS = 3;
const GONE = "This page is no longer available to you.";
const CONNECT = "Connect your Slack account in NoteFlare Settings first.";
const OFF = "NoteFlare is not taking changes from this panel right now. Open the page in NoteFlare instead.";
const FAILED = "NoteFlare could not save this. Try again.";
const STALE = "This form is out of date. Close it, open the task again, and repeat your change.";
const UNAVAILABLE = {
  error: {
    status: "custom",
    custom_title: "You can't open this page",
    custom_message: "It may have been moved or deleted, or you may not have access to it in NoteFlare.",
  },
};

const enabled = (env: Env) => env.SLACK_WORK_OBJECTS_ENABLED === "true";
const fields = (value: unknown): Fields =>
  value && typeof value === "object" && !Array.isArray(value) ? (value as Fields) : {};
const seconds = (milliseconds: number) => Math.floor(milliseconds / 1000);
const authentication = (env: Env) => ({
  user_auth_required: true as const,
  user_auth_url: `${new URL(env.BETTER_AUTH_URL).origin}/?view=settings`,
});
const editError = (message: string): Details => ({ error: { status: "edit_error", custom_message: message } });
/** Slack allows comment IDs of up to 25 characters, which is shorter than ours. */
const commentKey = async (commentId: string) => (await sha256Hex(commentId)).slice(0, 24);

function entityPageId(reference: { id?: unknown } | undefined) {
  return typeof reference?.id === "string" && ID_PATTERN.test(reference.id) ? reference.id : null;
}

/**
 * The member behind a Slack account, or null when it has to be connected first. Slack is asked each time, so an account
 * that has been deactivated or turned into a guest is refused even though it is still connected.
 */
async function actorFor(env: Env, installation: SlackInstallation, slackUserId: unknown): Promise<Actor | null> {
  if (typeof slackUserId !== "string") return null;
  try {
    return { installation, ...(await verifiedMember(env, installation, slackUserId)) };
  } catch (error) {
    if (error instanceof HttpError && error.code === "slack_identity_required") return null;
    throw error;
  }
}

/** Prepares what one person sees. `refused` is what they get when they may not see anything. */
async function replyTo<Reply>(
  env: Env,
  installation: SlackInstallation,
  slackUserId: unknown,
  refused: Reply,
  reply: (actor: Actor | null) => Promise<Reply>,
): Promise<Reply> {
  try {
    return await reply(await actorFor(env, installation, slackUserId));
  } catch (error) {
    if (error instanceof HttpError && [403, 404].includes(error.status)) return refused;
    throw error;
  }
}

/** True while this connected person can open the page. */
function viewerSql({ installation, identity }: Actor, pageId: string) {
  const grant = slackActorGrantSql({ installationId: installation.id, generation: installation.generation, identity });
  return {
    sql: `EXISTS (SELECT 1 FROM pages p JOIN spaces s ON s.id = p.space_id
       JOIN workspace_members wm ON wm.workspace_id = p.workspace_id AND wm.user_id = ?
       LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = wm.user_id
      WHERE p.id = ? AND p.workspace_id = ? AND ${memberPageVisibleSql({ role: "wm.role" })} AND ${grant.sql})`,
    binds: [identity.userId, pageId, installation.workspace_id, ...grant.binds],
  };
}

function viewerStatement(env: Env, actor: Actor, pageId: string) {
  const viewer = viewerSql(actor, pageId);
  return env.DB.prepare(`SELECT 1 allowed WHERE ${viewer.sql}`).bind(...viewer.binds);
}

function report(installation: SlackInstallation, method: string, error: unknown) {
  logger.warn(
    "slack.work_object.failed",
    "slack",
    "A Work Object request was not completed.",
    { installationId: installation.id, method, code: error instanceof SlackApiError ? error.code : "unexpected" },
    error,
  );
}

/**
 * Answers one Slack trigger. `load` runs right before the answer is sent, so it reads the content and the
 * person's access at that point. If it fails, Slack still gets an answer instead of an endless wait.
 */
async function answer<Method extends EntityMethod>(
  env: Env,
  installation: SlackInstallation,
  method: Method,
  failure: SlackApiContracts[Method]["input"],
  load: () => Promise<SlackApiContracts[Method]["input"]>,
) {
  try {
    await slackApi(env, installation, method, failure, { beforeDispatch: load });
  } catch (error) {
    report(installation, method, error);
    await recordDeliveryError(env, installation, error);
    // Another call would end the same way. After anything else, such as content that Slack rejects, it can still work.
    if (slackInstallationError(error) || slackTokenPreparationFailure(error)) return;
    if (error instanceof SlackRateLimitError && error.method === method) return;
    await slackApi(env, installation, method, failure).catch((second: unknown) => report(installation, method, second));
  }
}

// ---- The panel ----

/** Keeps the task as the form shows it. Saving compares against this copy to find what changed meanwhile. */
async function saveForm(env: Env, { installation, identity }: Actor, task: Task) {
  const id = crypto.randomUUID().replaceAll("-", "");
  await env.DB.prepare(
    `INSERT INTO slack_product_sessions
        (id, installation_id, generation, slack_user_id, identity_json, state_json, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(
      id,
      installation.id,
      installation.generation,
      identity.slackUserId,
      JSON.stringify(identity),
      JSON.stringify({ entityTask: task }),
      Date.now(),
    )
    .run();
  return id;
}

async function detailsReply(env: Env, actor: Actor | null, pageId: string | null): Promise<Details> {
  if (!actor) return authentication(env);
  if (!pageId) return UNAVAILABLE;
  const { installation, member } = actor;
  const { page, access } = await slackPageWithAccess(
    env,
    { installationId: installation.id, workspaceId: installation.workspace_id, pageId },
    viewerStatement(env, actor, pageId),
  );
  if (!page || !access) return UNAVAILABLE;
  const row = page.details.task;
  const task = row ? (await listTasks(env, member, { listId: row.listId, rowId: row.rowId })).tasks[0] : undefined;
  const form = task?.editable
    ? { id: await saveForm(env, actor, task), task, people: await taskAssignees(env, member, task.listId) }
    : undefined;
  // Access can end while the form is prepared, so it is checked again just before the panel is sent.
  if (row && !(await viewerStatement(env, actor, pageId).first())) return UNAVAILABLE;
  return { metadata: slackEntity(page, { url: slackPageUrl(env, pageId), ...(form ? { form } : {}) }) };
}

const presentDetails = (env: Env, installation: SlackInstallation, triggerId: string, load: () => Promise<Details>) =>
  answer(
    env,
    installation,
    "entity.presentDetails",
    { trigger_id: triggerId, error: { status: "internal_error" } },
    async () => ({ trigger_id: triggerId, ...(await load()) }),
  );

// ---- Comments ----

type Located = { key: string; comment: Comment; thread: CommentThread };

async function locateComments(threads: readonly CommentThread[]): Promise<Located[]> {
  return Promise.all(
    threads.flatMap((thread) =>
      thread.comments.map(async (comment) => ({ key: await commentKey(comment.id), comment, thread })),
    ),
  );
}

async function slackIdsFor(env: Env, installation: SlackInstallation, userIds: readonly string[]) {
  const { results } = await env.DB.prepare(
    `SELECT user_id, slack_user_id FROM slack_authorized_user_links
      WHERE installation_id = ? AND user_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(installation.id, JSON.stringify([...new Set(userIds)]))
    .all<{ user_id: string; slack_user_id: string }>();
  return new Map(results.map((row) => [row.user_id, row.slack_user_id]));
}

/** Sorts comments by time, and marks where a page of them ended. */
const position = ({ key, comment }: Located) => `${String(comment.createdAt).padStart(16, "0")}:${key}`;
const isRoot = ({ comment, thread }: Located) => comment.id === thread.comments[0]?.id;
const liveReplies = (thread: CommentThread) => thread.comments.slice(1).filter(({ deletedAt }) => deletedAt === null);

/** Shows comments the way this person may use them. Only their own comments can be edited or deleted. */
async function commentViews(env: Env, { installation, member }: Actor, items: readonly Located[]) {
  const slackIds = await slackIdsFor(
    env,
    installation,
    items.flatMap((item) => [
      item.comment.userId,
      ...commentMentionUserIds(item.comment.body),
      ...(isRoot(item) ? liveReplies(item.thread).map(({ userId }) => userId) : []),
    ]),
  );
  return Promise.all(
    items.map(async (item): Promise<SlackEntityComment> => {
      const { key, comment, thread } = item;
      const deleted = comment.deletedAt !== null;
      const own = !deleted && comment.userId === member.user.id;
      const { blocks, complete } = deleted
        ? { blocks: slackPlainRichText("This comment was deleted."), complete: false }
        : slackRichText(comment.body, slackIds);
      const replies = isRoot(item) ? liveReplies(thread) : [];
      const people = new Map(replies.map(({ userId, user }) => [userId, user.name]));
      return {
        id: key,
        sender: slackUserField(slackIds.get(comment.userId), comment.user.name),
        timestamp: seconds(comment.createdAt),
        comment: { blocks },
        can_edit: own && complete,
        can_delete: own,
        ...(!deleted && comment.updatedAt > comment.createdAt ? { last_edit_ts: seconds(comment.updatedAt) } : {}),
        ...(isRoot(item)
          ? { can_reply: true, reply_count: replies.length }
          : { thread_root_id: await commentKey(thread.comments[0]!.id) }),
        ...(replies.length
          ? {
              reply_users: [...people].slice(0, 2).map(([userId, name]) => slackUserField(slackIds.get(userId), name)),
              latest_reply_ts: seconds(replies.at(-1)!.createdAt),
            }
          : {}),
      };
    }),
  );
}

type CommentsRequest = { cursor?: unknown; limit?: unknown; rootKey?: unknown };

type CommentsReply = WithoutTrigger<SlackApiContracts["entity.presentComments"]["input"]>;
const NO_COMMENTS = { comments: [], can_post_comment: false };

async function commentsReply(
  env: Env,
  actor: Actor | null,
  pageId: string | null,
  request: CommentsRequest,
): Promise<CommentsReply> {
  if (!actor) return authentication(env);
  if (!pageId || !(await viewerStatement(env, actor, pageId).first())) return NO_COMMENTS;
  const page = asCommentPage(await pageForMember(env, actor.member, pageId, false, "live"));
  await migrateLegacyComments(env, page);
  const threads = (await listCommentThreads(env, actor.member, page)).filter(({ resolvedAt }) => resolvedAt === null);
  const all = await locateComments(threads);
  const root = typeof request.rootKey === "string" && request.rootKey ? request.rootKey : null;
  const chosen = all
    .filter((item) =>
      root
        ? !isRoot(item) &&
          item.comment.deletedAt === null &&
          all.some((other) => other.key === root && other.thread === item.thread)
        : isRoot(item) && (item.comment.deletedAt === null || liveReplies(item.thread).length > 0),
    )
    .filter((item) => typeof request.cursor !== "string" || !request.cursor || position(item) < request.cursor)
    .toSorted((a, b) => (position(a) < position(b) ? -1 : 1));
  const limit = Math.min(COMMENTS_PAGE, Math.max(1, Number(request.limit) || COMMENTS_PAGE));
  // Oldest to newest, as in Slack's own example. The latest ones are sent first, and the cursor asks for earlier ones.
  const shown = chosen.slice(-limit);
  const comments = await commentViews(env, actor, shown);
  // Access can end while the comments are read, so it is checked again just before they are sent.
  if (!(await viewerStatement(env, actor, pageId).first())) return NO_COMMENTS;
  return {
    comments,
    can_post_comment: true,
    delete_action_id: DELETE_ACTION,
    ...(chosen.length > shown.length ? { cursor: position(shown[0]!) } : {}),
  };
}

/** The NoteFlare members mentioned in a comment typed in Slack, if they can open the page. */
async function mentionedMembers(env: Env, installation: SlackInstallation, page: CommentPage, rich: unknown) {
  const { results } = await env.DB.prepare(
    `SELECT link.slack_user_id, u.id, u.name FROM slack_authorized_user_links link JOIN user u ON u.id = link.user_id
       JOIN workspace_members wm ON wm.user_id = u.id AND wm.workspace_id = ?
       JOIN spaces s ON s.id = ? LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = u.id
      WHERE link.installation_id = ? AND link.slack_user_id IN (SELECT value FROM json_each(?))
        AND ${spaceVisibleSql("wm.role")}`,
  )
    .bind(installation.workspace_id, page.space_id, installation.id, JSON.stringify(richTextMentions(rich)))
    .all<{ slack_user_id: string; id: string; name: string }>();
  return new Map(results.map((row) => [row.slack_user_id, { id: row.id, name: row.name }]));
}

async function postComment(env: Env, actor: Actor, page: CommentPage, payload: SlackInteractionPayload, rich: unknown) {
  const { installation, member } = actor;
  const viewer = viewerSql(actor, page.id);
  const rootKey = payload.view?.thread_root_id;
  const body = richTextComment(rich, await mentionedMembers(env, installation, page, rich), installation.team_id);
  let discussion: CommentThread | null = null;
  if (typeof rootKey === "string" && rootKey) {
    const root = (await locateComments(await listCommentThreads(env, member, page))).find(({ key }) => key === rootKey);
    if (!root) throw new HttpError(404, "comment_thread_not_found", "That discussion no longer exists.");
    discussion = root.thread;
  }
  // A repeated delivery has the same trigger, so it finds the first comment instead of adding another.
  const press = await sha256Hex(`${installation.id}:${actor.identity.slackUserId}:${String(payload.trigger_id)}`);
  const operationId = `slack-entity-${press.slice(0, 40)}`;
  const threadId = discussion?.id ?? null;
  const thread = await commentOperation(env, member, page, operationId, null, { rich }, threadId, async (source) => {
    if (!discussion)
      return createCommentThread(env, member, page, body, null, null, {
        ...source,
        before: [slackAccessGuard(env, [viewer])],
      });
    // The panel leaves out resolved discussions, so a reply to one would disappear from it.
    if (discussion.resolvedAt !== null)
      throw new HttpError(409, "comment_thread_resolved", "This discussion is resolved. Reopen it in NoteFlare first.");
    const open = {
      sql: `EXISTS (SELECT 1 FROM comment_threads WHERE id = ? AND resolved_at IS NULL)`,
      binds: [discussion.id],
    };
    const guard = slackAccessGuard(env, [viewer, open]);
    return addCommentReply(env, member, page, discussion.id, body, undefined, undefined, { ...source, guard });
  });
  return { thread, commentId: await operationCommentId(member.user.id, operationId) };
}

async function changeComment(env: Env, actor: Actor, page: CommentPage, payload: SlackInteractionPayload) {
  const rich = fields(
    fields(fields(payload.view?.state?.values).comment_input_block).comment_input_action,
  ).rich_text_value;
  if (payload.type === "view_submission" && payload.view?.callback_id === "work-object-post-comment")
    return postComment(env, actor, page, payload, rich);
  const viewer = viewerSql(actor, page.id);
  const key = payload.type === "view_submission" ? payload.view?.external_id : payload.actions?.[0]?.value;
  const located = (await locateComments(await listCommentThreads(env, actor.member, page))).find(
    (item) => item.key === key,
  );
  if (!located) throw new HttpError(404, "comment_not_found", "That comment no longer exists.");
  const { comment, thread } = located;
  if (payload.type === "view_submission") {
    // It could be edited when the panel was opened, and may have gained formatting in NoteFlare since.
    const slackIds = await slackIdsFor(env, actor.installation, commentMentionUserIds(comment.body));
    if (comment.deletedAt === null && !slackRichText(comment.body, slackIds).complete)
      throw new HttpError(409, "comment_not_editable", "Slack cannot show all of this comment. Edit it in NoteFlare.");
    const members = await mentionedMembers(env, actor.installation, page, rich);
    const body = richTextComment(rich, members, actor.installation.team_id);
    const unchanged = {
      sql: `EXISTS (SELECT 1 FROM comments WHERE id = ? AND updated_at = ?)`,
      binds: [comment.id, comment.updatedAt],
    };
    const guard = slackAccessGuard(env, [viewer, unchanged]);
    return {
      thread: await updateComment(env, actor.member, page, thread.id, comment.id, body, guard),
      commentId: comment.id,
    };
  }
  await softDeleteComment(env, actor.member, page, thread.id, comment.id, slackAccessGuard(env, [viewer]));
  return null;
}

type CommentOutcome = { comment?: SlackEntityComment; error?: string };

async function commentOutcome(
  env: Env,
  installation: SlackInstallation,
  payload: SlackInteractionPayload,
): Promise<CommentOutcome> {
  if (!enabled(env)) return { error: OFF };
  try {
    const actor = await actorFor(env, installation, payload.user?.id);
    if (!actor) return { error: CONNECT };
    const pageId = entityPageId((payload.view ?? payload.container)?.external_ref);
    if (!pageId || !(await viewerStatement(env, actor, pageId).first())) return { error: GONE };
    const page = asCommentPage(await pageForMember(env, actor.member, pageId, false, "live"));
    await migrateLegacyComments(env, page);
    const changed = await changeComment(env, actor, page, payload);
    await broadcastWorkspaceEvent(env, installation.workspace_id, { type: "comments-invalidated", pageId });
    await broadcastWorkspaceEvent(env, installation.workspace_id, { type: "notifications-invalidated" });
    if (!changed) return {};
    const saved = (await locateComments([changed.thread])).find(({ comment }) => comment.id === changed.commentId);
    const [comment] = saved ? await commentViews(env, actor, [saved]) : [];
    return comment ? { comment } : {};
  } catch (error) {
    if (error instanceof HttpError && error.status < 500) return { error: error.message };
    report(installation, "comment", error);
    return { error: FAILED };
  }
}

/** Saves first and tells Slack afterwards, so a Slack failure cannot lose a comment. */
async function applyComment(
  env: Env,
  installation: SlackInstallation,
  triggerId: string,
  payload: SlackInteractionPayload,
) {
  const outcome = await commentOutcome(env, installation, payload);
  await answer(
    env,
    installation,
    "entity.acknowledgeCommentAction",
    { trigger_id: triggerId, error: "Open the panel again to see whether this was saved." },
    () => Promise.resolve({ trigger_id: triggerId, ...outcome }),
  );
}

// ---- Editing a task ----

const FORM_FIELDS = { title: "title", status: "status", assigneeId: "assignee", dueDate: "due_date" } as const;
const FIELD_ERRORS: Record<string, string> = {
  invalid_task_title: FORM_FIELDS.title,
  invalid_task_status: FORM_FIELDS.status,
  invalid_assignee: FORM_FIELDS.assigneeId,
  invalid_due_date: FORM_FIELDS.dueDate,
};

const submittedInput = (payload: SlackInteractionPayload, name: string) => {
  const input = fields(fields(payload.view?.state?.values)[name])[`${name}.input`];
  return input === undefined ? null : fields(input);
};
const formStatus = (payload: SlackInteractionPayload) =>
  parseStatusValue(fields(submittedInput(payload, FORM_FIELDS.status)?.selected_option).value);

/** `conflict` holds other people's changes that the answer to one press of Save told the person about. */
type SavedForm = { entityTask: Task; conflict?: { triggerId: string; values: Partial<TaskFields> } };

const storeForm = (env: Env, formId: string, form: SavedForm) =>
  env.DB.prepare(`UPDATE slack_product_sessions SET state_json = ? WHERE id = ?`)
    .bind(JSON.stringify(form), formId)
    .run();

/** The saved copy that a form was filled from: the one it names, or else the last one this person was shown. */
async function savedForm(env: Env, installation: SlackInstallation, slackUserId: unknown, pageId: string, id?: string) {
  const row = await env.DB.prepare(
    `SELECT id, state_json FROM slack_product_sessions
      WHERE installation_id = ? AND generation = ? AND slack_user_id = ? AND (? IS NULL OR id = ?)
        AND json_extract(state_json, '$.entityTask.detailPageId') = ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1`,
  )
    .bind(installation.id, installation.generation, slackUserId, id ?? null, id ?? null, pageId)
    .first<{ id: string; state_json: string }>();
  return row ? { id: row.id, ...(JSON.parse(row.state_json) as SavedForm) } : null;
}

/**
 * The task that a press of Save is compared with. A later press replaces the changes that the person was told about.
 * The same press delivered again does not, because its answer may never have reached them.
 */
const comparedTask = ({ entityTask, conflict }: SavedForm, triggerId: string): Task =>
  conflict && conflict.triggerId !== triggerId ? { ...entityTask, ...conflict.values } : entityTask;

async function submittedAssignee(env: Env, installation: SlackInstallation, base: Task, input: Fields | null) {
  const choice = parseAssigneeValue(fields(input?.selected_option).value);
  if (choice !== undefined) return choice;
  if (typeof input?.selected_user === "string") {
    const link = await env.DB.prepare(
      `SELECT user_id FROM slack_authorized_user_links WHERE installation_id = ? AND slack_user_id = ?`,
    )
      .bind(installation.id, input.selected_user)
      .first<{ user_id: string }>();
    if (!link) throw new HttpError(422, "invalid_assignee", "That person has not connected NoteFlare to Slack.");
    return link.user_id;
  }
  // Slack leaves out a menu that was not used.
  return base.assigneeId;
}

async function submittedTask(
  env: Env,
  installation: SlackInstallation,
  base: Task,
  status: Task["status"],
  payload: SlackInteractionPayload,
): Promise<TaskFields> {
  const title = submittedInput(payload, FORM_FIELDS.title)?.value;
  const due = submittedInput(payload, FORM_FIELDS.dueDate);
  return {
    title: typeof title === "string" && title.trim() !== base.title.trim() ? title.trim() : base.title,
    status,
    assigneeId: await submittedAssignee(env, installation, base, submittedInput(payload, FORM_FIELDS.assigneeId)),
    dueDate: due ? ((due.selected_date as string | null | undefined) ?? null) : base.dueDate,
  };
}

const pick = (from: TaskFields, names: ReadonlyArray<keyof TaskFields>) =>
  Object.fromEntries(names.map((name) => [name, from[name]])) as Partial<TaskFields>;

function currentValue(task: Task, field: keyof TaskFields) {
  if (field === "status") return TASK_STATUS_LABELS[task.status];
  if (field === "assigneeId") return task.assigneeName ?? "Unassigned";
  if (field === "dueDate") return task.dueDate ?? "no due date";
  return task.title;
}

/** Saves the submitted changes. Returns other people's changes that are in the way, or null once the task is saved. */
async function saveTask(env: Env, actor: Actor, base: Task, formId: string, submitted: TaskFields) {
  const { installation, identity, member } = actor;
  for (let attempt = 1; ; attempt += 1) {
    const current = (await listTasks(env, member, { listId: base.listId, rowId: base.id })).tasks[0];
    if (!current) throw new HttpError(404, "task_not_found", GONE);
    if (!current.editable) throw new HttpError(403, "editor_required", "You can no longer edit this task.");
    const { task, conflicts } = mergeConflictedTask(base, current, submitted);
    if (conflicts.length)
      return {
        values: pick(current, conflicts),
        errors: Object.fromEntries(
          conflicts.map((field) => [
            FORM_FIELDS[field],
            `Someone else changed this to ${currentValue(current, field)}. Change it here to replace that.`,
          ]),
        ),
      };
    const changed = (Object.keys(FORM_FIELDS) as Array<keyof TaskFields>).filter(
      (field) => task[field] !== current[field],
    );
    if (!changed.length) return null;
    const changes = pick(task, changed);
    const operation = await sha256Hex(`${formId}:${current.revision}:${canonicalJson(changes)}`);
    try {
      await mutateTask(
        env,
        member,
        base.listId,
        base.id,
        { ...changes, operationId: `slack-entity-${operation.slice(0, 40)}`, expectedRevision: current.revision },
        slackActorGrantSql({ installationId: installation.id, generation: installation.generation, identity }),
      );
    } catch (error) {
      if (!(error instanceof HttpError && error.status === 409) || attempt === SAVE_ATTEMPTS) throw error;
      continue;
    }
    await storeForm(env, formId, { entityTask: { ...base, ...changes } });
    await broadcastWorkspaceEvent(env, installation.workspace_id, {
      type: "task-list-invalidated",
      pageId: base.listId,
    });
    return null;
  }
}

async function submitTask(
  env: Env,
  installation: SlackInstallation,
  triggerId: string,
  payload: SlackInteractionPayload,
): Promise<SlackEntityInteraction> {
  const refuse = (message: string): SlackEntityInteraction => ({
    handled: true,
    after: (bindings) => presentDetails(bindings, installation, triggerId, () => Promise.resolve(editError(message))),
  });
  if (!enabled(env)) return refuse(OFF);
  const pageId = entityPageId(payload.view?.external_ref);
  let actor: Actor | null;
  try {
    actor = await actorFor(env, installation, payload.user?.id);
    if (!actor) return refuse(CONNECT);
    const choice = formStatus(payload);
    const form = pageId ? await savedForm(env, installation, payload.user?.id, pageId, choice?.formId) : null;
    if (!form) return refuse(STALE);
    const base = comparedTask(form, triggerId);
    const submitted = await submittedTask(env, installation, base, choice?.status ?? base.status, payload);
    const conflict = await saveTask(env, actor, base, form.id, submitted);
    if (conflict) {
      const { errors, values } = conflict;
      return {
        handled: true,
        response: { response_action: "errors", errors },
        // Runs only when the answer was sent in time, so nobody replaces a change that they were not told about.
        after: async (bindings) => {
          await storeForm(bindings, form.id, { entityTask: base, conflict: { triggerId, values } });
        },
      };
    }
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) {
      report(installation, "view_submission", error);
      return refuse(FAILED);
    }
    const field = FIELD_ERRORS[error.code];
    if (field) return { handled: true, response: { response_action: "errors", errors: { [field]: error.message } } };
    return refuse(error.code === "page_not_found" ? GONE : error.message);
  }
  return {
    handled: true,
    after: (bindings) => presentDetails(bindings, installation, triggerId, () => detailsReply(bindings, actor, pageId)),
  };
}

// ---- Entry points ----

export const isSlackEntityEvent = (payload: SlackEventPayload) =>
  payload.type === "event_callback" &&
  ["entity_details_requested", "entity_comments_requested"].includes(String(payload.event?.type));

/** Someone opened the panel of a Work Object, or its comments. Slack shows them whatever is sent back. */
export async function answerSlackEntityEvent(env: Env, payload: SlackEventPayload) {
  const { event } = payload;
  if (!isSlackEntityEvent(payload) || !event || typeof payload.team_id !== "string") return;
  const triggerId = event.trigger_id;
  if (typeof triggerId !== "string" || !triggerId) return;
  const installation = await currentInstallation(env, payload.team_id);
  if (!installation) return;
  const pageId = enabled(env) ? entityPageId(event.external_ref) : null;
  if (event.type === "entity_details_requested") {
    await presentDetails(env, installation, triggerId, () =>
      replyTo<Details>(env, installation, event.user, UNAVAILABLE, (actor) => detailsReply(env, actor, pageId)),
    );
    return;
  }
  await answer(env, installation, "entity.presentComments", { trigger_id: triggerId, ...NO_COMMENTS }, async () => ({
    trigger_id: triggerId,
    ...(await replyTo<CommentsReply>(env, installation, event.user, NO_COMMENTS, (actor) =>
      commentsReply(env, actor, pageId, {
        cursor: event.cursor,
        limit: event.limit,
        rootKey: event.thread_root_id,
      }),
    )),
  }));
}

export async function acceptSlackEntityInteraction(
  env: Env,
  payload: SlackInteractionPayload,
): Promise<SlackEntityInteraction> {
  const kind =
    payload.type === "view_submission" && payload.view?.type === "entity_detail"
      ? "save"
      : payload.type === "view_submission" && payload.view?.type === "entity_comment"
        ? "comment"
        : payload.type === "block_actions" && payload.actions?.[0]?.action_id === DELETE_ACTION
          ? "comment"
          : null;
  if (!kind) return { handled: false };
  // Slack leaves the team out of some actions and names it with the person instead.
  const teamId = payload.team?.id ?? payload.user?.team_id;
  const installation = typeof teamId === "string" ? await currentInstallation(env, teamId) : null;
  const triggerId = payload.trigger_id;
  if (!installation || typeof triggerId !== "string" || !triggerId) return { handled: true };
  if (kind === "save") return submitTask(env, installation, triggerId, payload);
  return { handled: true, after: (bindings) => applyComment(bindings, installation, triggerId, payload) };
}
