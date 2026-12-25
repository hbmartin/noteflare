import type { FormSlack } from "../shared/form-slack";
import type { FormField } from "../shared/public-forms";
import type { Env } from "./env";
import { HttpError } from "./http";
import { logger } from "./observability";
import { pageForMember } from "./page-access";
import { pageStateSql } from "./page-visibility";
import {
  slackApi,
  SlackApiError,
  SlackRateLimitError,
  slackTokenPreparationFailure,
  type SlackInstallation,
  type SlackInteractionPayload,
} from "./slack";
import { queueSlackAction, settleSlackAction, slackActionShown, slackClickTime } from "./slack-actions";
import { recordDeliveryError } from "./slack-delivery";
import { openSlackReceiptSql, slackActorGrantSql, SLACK_ACTION_EXPIRY_MS } from "./slack-identity";
import { slackPageUrl } from "./slack-page-card";
import type { PostKind, SlackPost } from "./slack-post-delivery";
import { identityFor, validateChannel, verifiedMember, type Identity } from "./slack-threads";
import { TRIAGE_CLAIM, TRIAGE_STATUS, triageBlocks } from "./slack-triage-blocks";
import { currentInstallation } from "./slack-workspace";
import { tableCommand } from "./table-service";

type Receipt = { identity: Identity | null; optionId: string | null; clickedAt: number };
type Job = {
  receiptId: string;
  installationId: string;
  generation: number;
  slackUserId: string;
  channelId: string;
  postId: string;
  action: "claim" | "status";
};
type Outcome = "accepted" | "connect" | "forbidden" | "locked" | "taken" | "expired" | "conflict" | "gone";
type Cell = { column_id: string; json_value: string | null; cell_revision: number };

const RESPONSE_LIFETIME_MS = 24 * 60 * 60_000;
const ATTEMPTS = 3;
const WITHDRAWN = "This form response is no longer shared here.";
const NOTICES: Record<Exclude<Outcome, "accepted">, string> = {
  connect: "Connect your Slack account in NoteFlare Settings to claim responses or change their status.",
  forbidden: "You need edit access to this form's table in NoteFlare, so nothing changed.",
  locked: "This form's table is locked in NoteFlare, so nothing changed.",
  taken: "Someone else already claimed this response.",
  expired: "Slack took too long to deliver that, so nothing changed. Try again.",
  conflict: "Someone else is changing this response, so nothing changed. Try again in a moment.",
  gone: "This response, or the property behind that button, is no longer available, so nothing changed.",
};

/** Matches a property that a button sets while it still has a type that the button can write. */
const controlSql = (setting: keyof FormSlack, types: string) =>
  `EXISTS (SELECT 1 FROM table_columns control WHERE control.id = json_extract(form.slack_json, '$.${setting}')
    AND control.page_id = p.id AND control.type IN (${types}))`;

/** The form still posts here, an owner still maps the channel to its table, and the response still exists. */
async function requireDestination(env: Env, post: SlackPost, confirmed: boolean) {
  const row = await env.DB.prepare(
    `SELECT form.title, form.fields_json, form.slack_json, response.created_at received_at,
        json_extract(form.slack_json, '$.channelId') channel_id,
        EXISTS (SELECT 1 FROM slack_channel_subscriptions mapping WHERE mapping.installation_id = ?
          AND mapping.channel_id = ? AND mapping.space_id = p.space_id
          AND (mapping.page_id IS NULL OR mapping.page_id = p.id)
          AND mapping.validation_state ${confirmed ? "= 'valid'" : "<> 'invalid'"}) mapped,
        ${controlSql("personColumnId", "'person'")} can_claim,
        ${controlSql("statusColumnId", "'status', 'select'")} can_track
      FROM public_forms form JOIN pages p ON p.id = form.page_id
      LEFT JOIN table_rows response ON response.page_id = p.id AND response.id = ?
      WHERE form.id = ? AND form.page_id = ? AND ${pageStateSql()}`,
  )
    .bind(
      post.installation_id,
      post.channel_id,
      post.row_id,
      (JSON.parse(post.payload_json) as { formId: string }).formId,
      post.page_id,
    )
    .first<{
      title: string;
      fields_json: string;
      slack_json: string | null;
      received_at: number | null;
      channel_id: string | null;
      mapped: number;
      can_claim: number;
      can_track: number;
    }>();
  if (!row || row.received_at === null) throw new HttpError(404, "response_not_found", NOTICES.gone);
  if (!row.slack_json || row.channel_id !== post.channel_id || !row.mapped)
    throw new HttpError(403, "slack_channel_unmapped", NOTICES.gone);
  const slack = JSON.parse(row.slack_json) as FormSlack;
  return {
    title: row.title,
    fields: JSON.parse(row.fields_json) as FormField[],
    slack: {
      ...slack,
      // A property keeps its ID when it becomes text, which would accept an option's ID as its new value.
      personColumnId: row.can_claim ? slack.personColumnId : null,
      statusColumnId: row.can_track ? slack.statusColumnId : null,
    },
    receivedAt: row.received_at,
  };
}

const cellValue = (cell: Cell | undefined): unknown => JSON.parse(cell?.json_value ?? "null");

function answerText(value: unknown, labels: Map<string, string>) {
  if (value === null || value === undefined) return "";
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (Array.isArray(value)) return value.map((id) => labels.get(String(id)) ?? "Deleted option").join(", ");
  return labels.get(String(value)) ?? String(value);
}

async function readResponse(env: Env, post: SlackPost, form: Awaited<ReturnType<typeof requireDestination>>) {
  const { slack } = form;
  const shown = [...slack.visibleColumnIds, slack.statusColumnId, slack.personColumnId].filter((id) => id !== null);
  const [cells, options, people] = await env.DB.batch([
    env.DB.prepare(
      `SELECT column_id, json_value, cell_revision FROM table_cells
        WHERE row_id = ? AND column_id IN (SELECT value FROM json_each(?))`,
    ).bind(post.row_id, JSON.stringify(shown)),
    env.DB.prepare(
      `SELECT id, column_id, label FROM table_select_options
        WHERE column_id IN (SELECT value FROM json_each(?)) ORDER BY position, id`,
    ).bind(JSON.stringify(shown)),
    env.DB.prepare(
      `SELECT person.id, person.name FROM table_cells cell JOIN json_each(cell.json_value) claimed
        JOIN user person ON person.id = claimed.value WHERE cell.row_id = ? AND cell.column_id = ?`,
    ).bind(post.row_id, slack.personColumnId),
  ]);
  return {
    cells: new Map((cells!.results as Cell[]).map((cell) => [cell.column_id, cell])),
    options: options!.results as Array<{ id: string; column_id: string; label: string }>,
    people: new Map((people!.results as Array<{ id: string; name: string }>).map(({ id, name }) => [id, name])),
  };
}

const claimants = (cell: Cell | undefined) => {
  const value = cellValue(cell);
  return Array.isArray(value) ? value.map(String) : [];
};

export const triagePosts: PostKind = {
  // A response stays worth posting after an outage, unlike a message somebody is waiting for.
  expiresAfterMs: RESPONSE_LIFETIME_MS,
  withdrawn: {
    text: WITHDRAWN,
    blocks: [{ type: "context", elements: [{ type: "mrkdwn", verbatim: true, text: WITHDRAWN }] }],
  },
  async compose(env, installation, post) {
    const first = post.state !== "sent";
    const form = await requireDestination(env, post, first);
    // Saved validation can be out of date. A channel that is now shared outside the company must not get new answers.
    await validateChannel(env, installation, post.channel_id);
    const { cells, options, people } = await readResponse(env, post, form);
    const { slack } = form;
    const status = slack.statusColumnId ? cellValue(cells.get(slack.statusColumnId)) : null;
    return {
      ...triageBlocks({
        postId: post.id,
        revision: post.wanted_revision,
        formTitle: form.title,
        url: slackPageUrl(env, post.page_id),
        receivedAt: form.receivedAt,
        claimedBy: slack.personColumnId
          ? claimants(cells.get(slack.personColumnId)).map((id) => people.get(id) ?? "Former member")
          : null,
        status: slack.statusColumnId
          ? {
              current: typeof status === "string" ? status : null,
              options: options.filter((option) => option.column_id === slack.statusColumnId),
            }
          : null,
        // The form decides the order. A field that was taken out of the form is no longer shown.
        answers: form.fields
          .filter(({ columnId }) => slack.visibleColumnIds.includes(columnId) && columnId !== slack.statusColumnId)
          .map((field) => ({
            label: field.label,
            value: answerText(
              cellValue(cells.get(field.columnId)),
              new Map(
                options
                  .filter((option) => option.column_id === field.columnId)
                  .map((option) => [option.id, option.label]),
              ),
            ),
          })),
      }),
      async authorize() {
        const current = await requireDestination(env, post, first);
        // The owner may have hidden an answer while this message was being prepared.
        if (JSON.stringify(current.slack) !== JSON.stringify(slack))
          throw new HttpError(503, "form_changed", "The form changed. Prepare this message again.");
      },
    };
  },
};

export async function acceptSlackTriageInteraction(env: Env, payload: SlackInteractionPayload) {
  const button = payload.actions?.[0];
  const action =
    button?.action_id === TRIAGE_CLAIM ? "claim" : button?.action_id === TRIAGE_STATUS ? "status" : undefined;
  if (payload.type !== "block_actions" || !button || !action) return false;
  const postId = /^(triage:.+):\d+$/.exec(String(button.block_id))?.[1];
  const optionId = button.selected_option?.value;
  const slackUserId = payload.user?.id;
  const channelId = payload.channel?.id;
  if (
    !postId ||
    typeof slackUserId !== "string" ||
    typeof channelId !== "string" ||
    typeof payload.team?.id !== "string" ||
    (action === "status" && typeof optionId !== "string")
  )
    return true;
  const installation = await currentInstallation(env, payload.team.id);
  if (!installation) return true;
  const receipt: Receipt = {
    identity: await identityFor(env, installation, slackUserId),
    optionId: typeof optionId === "string" ? optionId : null,
    clickedAt: slackClickTime(button.action_ts),
  };
  const job: Omit<Job, "receiptId" | "installationId" | "generation"> = { slackUserId, channelId, postId, action };
  await queueSlackAction(env, installation, {
    key: `${slackUserId}:${postId}:${action}:${String(button.action_ts)}`,
    callbackId: button.action_id as string,
    topic: "slack_triage_action",
    receipt,
    job,
  });
  return true;
}

/** Remembers this click unless a later one is known. */
async function isLatestStatusClick(env: Env, postId: string, clickedAt: number) {
  const latest = await env.DB.prepare(
    `UPDATE slack_posts SET status_clicked_at = ? WHERE id = ? AND coalesce(status_clicked_at, 0) <= ?`,
  )
    .bind(clickedAt, postId, clickedAt)
    .run();
  return latest.meta.changes > 0;
}

/** Changes the response as the person who clicked. Their own access to the table decides whether it is allowed. */
async function applyAction(
  env: Env,
  installation: SlackInstallation,
  job: Job,
  input: Receipt,
  receivedAt: number,
): Promise<Outcome> {
  const expired = () => receivedAt <= Date.now() - SLACK_ACTION_EXPIRY_MS;
  // The Slack connection that pressed the button must still be the current one.
  const { identity, member } = await verifiedMember(env, installation, job.slackUserId, input.identity);
  const post = await env.DB.prepare(
    `SELECT * FROM slack_posts WHERE id = ? AND kind = 'triage' AND installation_id = ? AND installation_generation = ?
        AND channel_id = ? AND state IN ('sending', 'sent')`,
  )
    .bind(job.postId, installation.id, installation.generation, job.channelId)
    .first<SlackPost>();
  if (!post) return "gone";
  const grants = [
    openSlackReceiptSql(job.receiptId),
    slackActorGrantSql({ installationId: installation.id, generation: installation.generation, identity }),
    // Status clicks can be handled out of order, so only the latest one may be saved.
    ...(job.action === "status"
      ? [
          {
            sql: `EXISTS(SELECT 1 FROM slack_posts WHERE id = ? AND status_clicked_at = ?)`,
            binds: [post.id, input.clickedAt],
          },
        ]
      : []),
  ];
  const authorization = {
    sql: grants.map(({ sql }) => sql).join(" AND "),
    binds: grants.flatMap(({ binds }) => binds),
  };
  if ((await pageForMember(env, member, post.page_id)).effective_role === "viewer") return "forbidden";
  // The message shows the newest choice, so an older click that arrives after it has nothing left to do.
  const superseded = async () => job.action === "status" && !(await isLatestStatusClick(env, post.id, input.clickedAt));
  if (await superseded()) return "accepted";
  for (let attempt = 1; ; attempt += 1) {
    const form = await requireDestination(env, post, false);
    const columnId = job.action === "claim" ? form.slack.personColumnId : form.slack.statusColumnId;
    if (!columnId) return "gone";
    const cell = (await readResponse(env, post, form)).cells.get(columnId);
    const claimed = job.action === "claim" ? claimants(cell) : [];
    // A repeated delivery finds the change it already made.
    if (job.action === "claim" ? claimed.includes(member.user.id) : cellValue(cell) === input.optionId)
      return "accepted";
    if (claimed.length) return "taken";
    if (expired()) return "expired";
    try {
      await tableCommand(
        env,
        member,
        post.page_id,
        {
          operationId: job.receiptId,
          kind: "update_cells",
          payload: {
            rowId: post.row_id,
            values: { [columnId]: job.action === "claim" ? [member.user.id] : input.optionId },
            // Two people can press Claim at once, and only the first one gets it. Converting a property rewrites its
            // cells, so this also keeps an option's ID out of a property that has just become text.
            expectedCellRevisions: { [columnId]: cell?.cell_revision ?? 0 },
          },
        },
        { authorization },
      );
      return "accepted";
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      // An earlier delivery of this click was saved, and the response has changed again since.
      if (error.code === "idempotency_key_reused") return "accepted";
      if (expired()) return "expired";
      if (await superseded()) return "accepted";
      if (error.code !== "cell_revision_conflict" || attempt === ATTEMPTS) throw error;
    }
  }
}

function failureOutcome(error: unknown): Outcome | null {
  if (error instanceof SlackApiError)
    return ["user_not_found", "users_not_found", "user_not_visible"].includes(error.code) ? "connect" : null;
  if (!(error instanceof HttpError) || error.status >= 500 || error.status === 429) return null;
  switch (error.code) {
    case "slack_identity_required":
      return "connect";
    case "page_locked":
      return "locked";
    case "response_not_found":
    case "slack_channel_unmapped":
      return "gone";
    default:
      if (error.status === 409) return "conflict";
      return error.status === 422 ? "gone" : "forbidden";
  }
}

/** Tells only the person who clicked why nothing changed. */
async function explain(env: Env, installation: SlackInstallation, job: Job, outcome: Exclude<Outcome, "accepted">) {
  const claimed = await env.DB.prepare(
    `UPDATE slack_interaction_receipts SET denial_sent_at = ? WHERE id = ? AND denial_sent_at IS NULL`,
  )
    .bind(Date.now(), job.receiptId)
    .run();
  if (!claimed.meta.changes) return;
  try {
    await slackApi(env, installation, "chat.postEphemeral", {
      channel: job.channelId,
      user: job.slackUserId,
      text: NOTICES[outcome],
    });
  } catch (error) {
    await recordDeliveryError(env, installation, error);
    if (error instanceof SlackRateLimitError || slackTokenPreparationFailure(error)) {
      await env.DB.prepare(`UPDATE slack_interaction_receipts SET denial_sent_at = NULL WHERE id = ?`)
        .bind(job.receiptId)
        .run();
      throw error;
    }
    // The person may have seen it already, so an unconfirmed notice is not repeated.
    logger.warn("slack.triage.notice_failed", "slack", "A Slack notice was not confirmed.", {}, error);
  }
}

/** Applies one click on a response. Returns the post when its message should be redrawn. */
export async function deliverSlackTriageAction(env: Env, payload: Record<string, unknown>): Promise<string | null> {
  const job = payload as Job;
  // After a reinstall, the click fails the checks for the new connection and is closed like any other.
  const installation = await env.DB.prepare(
    `SELECT * FROM slack_installations WHERE id = ? AND disconnected_at IS NULL`,
  )
    .bind(job.installationId)
    .first<SlackInstallation>();
  const outcome = await settleSlackAction<Outcome>(
    env,
    job.receiptId,
    async (input, receivedAt) =>
      installation ? await applyAction(env, installation, job, input as Receipt, receivedAt) : "expired",
    failureOutcome,
  );
  if (!outcome) return null;
  if (!installation) {
    // Slack was disconnected, so there is no message left to update.
    await slackActionShown(env, job.receiptId, "blocked");
    return null;
  }
  // Slack shows the choice somebody made even when it was refused, so every click redraws the message. A message can be
  // clicked before its own delivery has been recorded.
  await env.DB.prepare(
    `UPDATE slack_posts SET wanted_revision = wanted_revision + 1
      WHERE id = ? AND kind = 'triage' AND state IN ('sending', 'sent')`,
  )
    .bind(job.postId)
    .run();
  if (outcome !== "accepted") await explain(env, installation, job, outcome);
  // The post has its own queued redraw from here on.
  await slackActionShown(env, job.receiptId, "sent");
  return job.postId;
}
