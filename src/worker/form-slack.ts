import { formSlack, type FormSlack } from "../shared/form-slack";
import type { FormField } from "../shared/public-forms";
import type { CollaborativeColumn } from "../shared/table-protocol";
import type { Env } from "./env";
import { HttpError } from "./http";
import type { PageRow } from "./page-access";

export type FormPage = Pick<PageRow, "id" | "space_id" | "workspace_id">;

/** The validated channels an owner mapped to this table, or null while Slack is not connected. */
export async function formSlackChannels(env: Env, workspaceId: string, page: FormPage) {
  const installationId = await env.DB.prepare(
    `SELECT id FROM slack_installations WHERE workspace_id = ? AND disconnected_at IS NULL`,
  )
    .bind(workspaceId)
    .first<string>("id");
  if (!installationId) return null;
  const { results } = await env.DB.prepare(
    `SELECT channel_id id, MAX(channel_name) name FROM slack_channel_subscriptions
      WHERE installation_id = ? AND space_id = ? AND (page_id IS NULL OR page_id = ?) AND validation_state = 'valid'
      GROUP BY channel_id ORDER BY lower(name), channel_id`,
  )
    .bind(installationId, page.space_id, page.id)
    .all<{ id: string; name: string }>();
  return results;
}

function problem(error: string) {
  const lost = "The last response was saved here, but it was not posted to Slack.";
  switch (error) {
    // Someone deleted the response before it could be posted.
    case "response_not_found":
      return null;
    case "slack_channel_unmapped":
      return `${lost} Map its channel to this table's space in Slack settings.`;
    case "slack_channel_invalid":
    case "not_in_channel":
    case "channel_not_found":
      return `${lost} Type /invite @NoteFlare in the channel, and use an internal channel that is not archived.`;
    case "send_unconfirmed":
    case "ambiguous":
      return "Slack did not confirm the last post. Check the channel.";
    default:
      return `${lost} Slack was unavailable or refused it (${error}).`;
  }
}

/** Why the latest response to each form is missing from Slack. */
export async function formSlackProblems(env: Env, pageId: string) {
  const { results } = await env.DB.prepare(
    `SELECT form_id, state, last_error FROM (
        SELECT json_extract(payload_json, '$.formId') form_id, state, last_error,
          ROW_NUMBER() OVER (PARTITION BY json_extract(payload_json, '$.formId') ORDER BY created_at DESC, id) latest
        FROM slack_posts WHERE page_id = ? AND kind = 'triage')
      WHERE latest = 1 AND state = 'blocked'`,
  )
    .bind(pageId)
    .all<{ form_id: string; last_error: string | null }>();
  return new Map(results.map((post) => [post.form_id, problem(post.last_error ?? "unknown")]));
}

/** The settings to save, as JSON. Leaving them out keeps what the form already has. */
export async function submittedFormSlack(
  env: Env,
  input: unknown,
  form: {
    page: FormPage;
    columns: CollaborativeColumn[];
    fields: FormField[];
    existing: { slack_json: string | null } | null;
  },
) {
  const saved = form.existing?.slack_json ?? null;
  if (input === undefined) return saved;
  if (input === null) return null;
  let slack: FormSlack;
  try {
    slack = formSlack(input, form.columns, form.fields);
  } catch (error) {
    throw new HttpError(422, "form_slack_invalid", error instanceof Error ? error.message : "Invalid Slack settings.");
  }
  // A form that already posts there can still be edited while its channel needs attention.
  if (!saved || (JSON.parse(saved) as FormSlack).channelId !== slack.channelId) {
    const channels = await formSlackChannels(env, form.page.workspace_id, form.page);
    if (!channels?.some((channel) => channel.id === slack.channelId))
      throw new HttpError(422, "form_slack_invalid", "Choose a channel that is mapped to this table's space or page.");
  }
  return JSON.stringify(slack);
}
