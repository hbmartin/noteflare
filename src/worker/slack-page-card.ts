import type { TaskStatus } from "../shared/tasks";
import type { Env } from "./env";
import type { SlackPageCard } from "./slack-blocks";

type CardRow = {
  title: string;
  kind: string;
  plain_text: string;
  updated_at: number;
  space_name: string;
  editor_name: string | null;
  task_list_id: string | null;
  task_status: string | null;
  assignee_name: string | null;
  due_date: string | null;
};

function cardStatement(env: Env, workspaceId: string, pageId: string) {
  return env.DB.prepare(
    `SELECT p.title, p.kind, p.plain_text, p.updated_at, space.name space_name, editor.name editor_name,
        task_list.id task_list_id, coalesce(status.select_value, task_list.id || '-todo') task_status,
        assignee.name assignee_name, due.date_value due_date
       FROM pages p JOIN spaces space ON space.id = p.space_id
       LEFT JOIN user editor ON editor.id = p.updated_by
       LEFT JOIN table_row_pages detail ON detail.page_id = p.id
       LEFT JOIN table_rows task_row ON task_row.id = detail.row_id
       LEFT JOIN pages task_list ON task_list.id = task_row.page_id AND task_list.is_task_list = 1
        AND task_list.space_id = p.space_id
       LEFT JOIN table_cells status ON status.row_id = task_row.id AND status.column_id = task_list.id || '-status'
       LEFT JOIN table_cells assigned ON assigned.row_id = task_row.id AND assigned.column_id = task_list.id || '-assignee'
       LEFT JOIN user assignee ON assignee.id = assigned.text_value
       LEFT JOIN table_cells due ON due.row_id = task_row.id AND due.column_id = task_list.id || '-due'
      WHERE p.id = ? AND p.workspace_id = ?`,
  ).bind(pageId, workspaceId);
}

function cardFrom(row: CardRow): SlackPageCard {
  return {
    title: row.title,
    kind: row.kind,
    excerpt: row.plain_text,
    spaceName: row.space_name,
    editorName: row.editor_name,
    updatedAt: row.updated_at,
    task:
      row.task_list_id && row.task_status
        ? {
            status: row.task_status.slice(row.task_list_id.length + 1) as TaskStatus,
            assigneeName: row.assignee_name,
            dueDate: row.due_date,
          }
        : null,
  };
}

/**
 * Loads what a Slack preview shows about one page. This applies no access rule: after loading the card,
 * every caller authorizes the member and the destination channel for this page. That check covers the
 * page's own space, so task fields are left out when the task list is in another one.
 */
export async function slackPageCard(env: Env, workspaceId: string, pageId: string): Promise<SlackPageCard | null> {
  const row = await cardStatement(env, workspaceId, pageId).first<CardRow>();
  return row ? cardFrom(row) : null;
}

/**
 * Loads the card and the caller's access check from the same moment. Read separately, the check could
 * approve a page that was opened up only after its private text had been removed.
 */
export async function slackPageCardWithAccess(
  env: Env,
  workspaceId: string,
  pageId: string,
  access: D1PreparedStatement,
): Promise<{ card: SlackPageCard | null; access: unknown }> {
  const [card, checked] = await env.DB.batch<unknown>([cardStatement(env, workspaceId, pageId), access]);
  const row = card!.results[0] as CardRow | undefined;
  return { card: row ? cardFrom(row) : null, access: checked!.results[0] ?? null };
}

export function slackPageUrl(env: Env, pageId: string) {
  return `${new URL(env.BETTER_AUTH_URL).origin}/?page=${encodeURIComponent(pageId)}`;
}
