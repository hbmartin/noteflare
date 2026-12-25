import type { Role } from "../shared/types";
import type { Env } from "./env";
import { effectiveSpaceRole } from "./page-access";
import { memberPageVisibleSql } from "./page-visibility";
import { digestLink, digestText, personalActionBlocks } from "./slack-blocks";

const EXCERPT_MAX = 500;
// Slack's limit for a block ID, which carries the notification ID for every action in the message.
const BLOCK_ID_MAX = 255;

export type PersonalMessageRow = {
  id: string;
  event_type: string;
  page_id: string;
  thread_id: string | null;
  data_json: string;
};

/**
 * Builds one personal Slack message and offers only the actions this member can finish now. Returns null
 * when the recipient can no longer see the page or, if checked, no longer uses that Slack account.
 */
export async function personalSlackMessage(
  env: Env,
  row: PersonalMessageRow,
  copy: string,
  options: {
    status?: string;
    replied?: boolean;
    /** The Slack account that will receive the message is still linked. Checked in the same read as page access. */
    recipient?: { sql: string; binds: unknown[] };
  } = {},
) {
  const context = await env.DB.prepare(
    `SELECT wm.role, s.visibility, sm.role space_role, n.user_id, thread.id thread_id, thread.created_by thread_author,
        thread.resolved_at, comment.plain_text comment_text, task_list.id task_list_id,
        coalesce(status.select_value, task_list.id || '-todo') task_status, list_space.visibility list_visibility,
        n.event_type = 'reminder' AND json_extract(n.data_json, '$.tokenId') IS NOT NULL AND NOT EXISTS(
          SELECT 1 FROM date_reminders reminder WHERE reminder.page_id = p.id AND reminder.user_id = n.user_id
            AND reminder.token_id = json_extract(n.data_json, '$.tokenId') AND reminder.state <> 'canceled'
            AND reminder.due_at = json_extract(n.data_json, '$.dueAt')) reminder_replaced,
        list_member.role list_role
       FROM notifications n JOIN pages p ON p.id = n.page_id JOIN spaces s ON s.id = p.space_id
       JOIN workspace_members wm ON wm.workspace_id = n.workspace_id AND wm.user_id = n.user_id
       LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = n.user_id
       LEFT JOIN comment_threads thread ON thread.id = n.thread_id AND thread.page_id = p.id
       LEFT JOIN comments comment ON comment.id = json_extract(n.data_json, '$.commentId')
         AND comment.thread_id = thread.id AND comment.deleted_at IS NULL
       LEFT JOIN table_row_pages detail ON detail.page_id = p.id AND n.event_type = 'task_assigned'
       LEFT JOIN table_rows task_row ON task_row.id = detail.row_id
       LEFT JOIN pages task_list ON task_list.id = task_row.page_id AND task_list.is_task_list = 1
         AND task_list.archived_at IS NULL
       LEFT JOIN spaces list_space ON list_space.id = task_list.space_id
       LEFT JOIN space_members list_member ON list_member.space_id = list_space.id AND list_member.user_id = n.user_id
       LEFT JOIN table_cells status ON status.row_id = task_row.id AND status.column_id = task_list.id || '-status'
      WHERE n.id = ? AND ${memberPageVisibleSql({ role: "wm.role", templates: "exclude" })}
        ${options.recipient ? `AND ${options.recipient.sql}` : ""}`,
  )
    .bind(row.id, ...(options.recipient?.binds ?? []))
    .first<{
      role: Role;
      visibility: "workspace" | "private";
      space_role: Exclude<Role, "owner"> | null;
      user_id: string;
      thread_id: string | null;
      thread_author: string | null;
      resolved_at: number | null;
      comment_text: string | null;
      task_list_id: string | null;
      task_status: string | null;
      reminder_replaced: number;
      list_visibility: "workspace" | "private" | null;
      list_role: Exclude<Role, "owner"> | null;
    }>();
  if (!context) return null;
  const conversation = ["mention", "reply"].includes(row.event_type) && context.thread_id !== null;
  const settled = conversation
    ? context.resolved_at !== null
    : context.reminder_replaced === 1 ||
      (context.task_list_id !== null && context.task_status === `${context.task_list_id}-done`);
  const pageRole = effectiveSpaceRole(context.role, context.visibility, context.space_role);
  const listRole = context.list_visibility
    ? effectiveSpaceRole(context.role, context.list_visibility, context.list_role)
    : null;
  const excerpt = conversation && context.comment_text ? digestText(context.comment_text.trim(), EXCERPT_MAX) : "";
  const url = `${env.BETTER_AUTH_URL}/?page=${encodeURIComponent(row.page_id)}`;
  return {
    settled,
    threadId: conversation ? context.thread_id : null,
    commentText: conversation ? (context.comment_text ?? "") : "",
    text: digestText(copy, 500),
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          verbatim: true,
          text: [
            digestText(copy, 500),
            ...(excerpt ? excerpt.split("\n").map((line) => `> ${line}`) : []),
            digestLink(url, "Open in NoteFlare"),
          ].join("\n"),
        },
      },
      ...(options.status
        ? [{ type: "context", elements: [{ type: "mrkdwn", verbatim: true, text: options.status }] }]
        : []),
      ...(settled || row.id.length > BLOCK_ID_MAX
        ? []
        : personalActionBlocks(row.id, {
            reply: conversation && !options.replied,
            resolve: conversation && (pageRole !== "viewer" || context.thread_author === context.user_id),
            done: listRole !== null && listRole !== "viewer",
            snooze: !options.replied && ["mention", "reply", "task_assigned", "reminder"].includes(row.event_type),
          })),
    ],
  };
}
