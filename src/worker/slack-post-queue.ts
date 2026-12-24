import type { ProjectionStatement } from "./table-authority";

/** One post per response, however often its projection is replayed. */
const triagePostId = (rowId: string) => `triage:${rowId}`;

/**
 * Finds a post on this page that a trigger has just queued. Nothing is due most of the time, and the partial
 * index keeps that check to one read.
 */
export const OUTDATED_SLACK_POST_SQL = `SELECT 1 FROM slack_posts post
  JOIN outbox ON outbox.id = 'outbox:slack-post:' || post.id || ':' || (post.shown_revision + 1)
  WHERE post.page_id = ? AND post.wanted_revision > post.shown_revision AND outbox.enqueued_at IS NULL LIMIT 1`;

/**
 * Saves the Slack post for a new form response, to be committed with the response itself. It does nothing when the
 * form has no Slack channel or Slack is disconnected, so it can never keep a response from being saved.
 */
export function formResponsePost(input: {
  formId: string;
  rowId: string;
  principalId: string;
  now: number;
}): ProjectionStatement {
  return {
    sql: `INSERT OR IGNORE INTO slack_posts (id, kind, workspace_id, installation_id, installation_generation, page_id,
        row_id, created_by, channel_id, payload_json, wanted_revision, created_at, updated_at)
      SELECT ?, 'triage', form.workspace_id, installation.id, installation.generation, form.page_id, ?, ?,
        json_extract(form.slack_json, '$.channelId'), json_object('formId', form.id), 1, ?, ?
      FROM public_forms form JOIN slack_installations installation
        ON installation.workspace_id = form.workspace_id AND installation.disconnected_at IS NULL
      WHERE form.id = ? AND form.slack_json IS NOT NULL LIMIT 1`,
    binds: [triagePostId(input.rowId), input.rowId, input.principalId, input.now, input.now, input.formId],
  };
}
