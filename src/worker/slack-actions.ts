import type { Env } from "./env";
import type { SlackInstallation } from "./slack";

/** When Slack says a button was pressed. Slack may deliver the press later, or out of order. */
export function slackClickTime(actionTs: unknown) {
  const now = Date.now();
  return typeof actionTs === "string" && /^\d{1,20}\.\d{1,9}$/.test(actionTs)
    ? Math.min(now, Number(actionTs) * 1000)
    : now;
}

/**
 * Saves a Slack click or form, and queues the work it asks for. Slack repeats a delivery with the same key, which
 * makes the second one a no-op.
 */
export async function queueSlackAction(
  env: Env,
  installation: SlackInstallation,
  action: {
    key: string;
    callbackId: string;
    topic: "slack_dm_action" | "slack_triage_action";
    receipt: unknown;
    job: Record<string, unknown>;
  },
) {
  const now = Date.now();
  const interactionId = `${installation.id}:${action.key}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT OR IGNORE INTO slack_interaction_receipts (id, installation_id, interaction_id, callback_id, payload_json,
          received_at, response_delivery_state) VALUES (?, ?, ?, ?, ?, ?, 'pending')`,
    ).bind(crypto.randomUUID(), installation.id, interactionId, action.callbackId, JSON.stringify(action.receipt), now),
    env.DB.prepare(
      `INSERT OR IGNORE INTO outbox (id, workspace_id, topic, payload_json, available_at, created_at)
        SELECT 'outbox:' || ? || ':' || id, ?, ?, json_set(?, '$.receiptId', id), ?, ?
          FROM slack_interaction_receipts WHERE interaction_id = ? AND processed_at IS NULL`,
    ).bind(
      action.topic,
      installation.workspace_id,
      action.topic,
      JSON.stringify({
        ...action.job,
        installationId: installation.id,
        generation: installation.generation,
      }),
      now,
      now,
      interactionId,
    ),
  ]);
}

/** Runs a queued action once and records how it ended. A repeated delivery returns the recorded outcome. */
export async function settleSlackAction<Outcome extends string>(
  env: Env,
  receiptId: string,
  apply: (input: unknown, receivedAt: number) => Promise<Outcome>,
  /** Null means the failure may pass, so the queue should try again. */
  failure: (error: unknown) => Outcome | null,
): Promise<Outcome | null> {
  const recorded = () =>
    env.DB.prepare(
      `SELECT payload_json, received_at, processed_at, outcome FROM slack_interaction_receipts WHERE id = ?`,
    )
      .bind(receiptId)
      .first<{ payload_json: string | null; received_at: number; processed_at: number | null; outcome: Outcome }>();
  const receipt = await recorded();
  if (!receipt) return null;
  if (receipt.processed_at !== null || !receipt.payload_json) return receipt.outcome;
  let outcome: Outcome | null;
  try {
    outcome = await apply(JSON.parse(receipt.payload_json), receipt.received_at);
  } catch (error) {
    // Another consumer may have committed the same click first.
    const current = await recorded();
    if (current && current.processed_at !== null) return current.outcome;
    outcome = failure(error);
    if (!outcome) throw error;
  }
  const saved = await env.DB.prepare(
    `UPDATE slack_interaction_receipts SET processed_at = ?, outcome = ?, payload_json = NULL
      WHERE id = ? AND processed_at IS NULL`,
  )
    .bind(Date.now(), outcome, receiptId)
    .run();
  // When another consumer finished in the meantime, its result is the one to show.
  return saved.meta.changes ? outcome : ((await recorded())?.outcome ?? outcome);
}

/** Records that Slack shows the result, or refused to. Until then, recovery delivers the action again. */
export async function slackActionShown(env: Env, receiptId: string, state: "sent" | "blocked") {
  await env.DB.prepare(`UPDATE slack_interaction_receipts SET response_delivery_state = ? WHERE id = ?`)
    .bind(state, receiptId)
    .run();
}
