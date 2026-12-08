import type { Page } from "../shared/types";

export type PageJsonRow = {
  id: string;
  workspace_id: string;
  space_id?: string | null;
  parent_id: string | null;
  kind: Page["kind"];
  position: string;
  title: string;
  icon: string | null;
  full_width?: number;
  cover_attachment_id?: string | null;
  cover_x?: number;
  cover_y?: number;
  is_task_list?: number;
  locked_at?: number | null;
  locked_by?: string | null;
  revision: number;
  content_epoch: number;
  is_template?: number;
  archived_at: number | null;
  archived_by?: string | null;
  archive_operation_id?: string | null;
  created_at: number;
  updated_at: number;
};

export function pageJson(row: PageJsonRow): Page {
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    spaceId: row.space_id ?? `${row.workspace_id}-general`,
    parentId: row.parent_id,
    kind: row.kind,
    position: row.position,
    title: row.title,
    icon: row.icon,
    fullWidth: Boolean(row.full_width),
    cover: row.cover_attachment_id
      ? { attachmentId: row.cover_attachment_id, x: row.cover_x ?? 0.5, y: row.cover_y ?? 0.5 }
      : null,
    taskList: Boolean(row.is_task_list),
    lock: row.locked_at ? { at: row.locked_at, by: row.locked_by ?? null } : null,
    revision: row.revision,
    contentEpoch: row.content_epoch,
    isTemplate: Boolean(row.is_template),
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
