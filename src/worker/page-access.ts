import { permitsContentChange } from "./page-lock";
import { setUsageIdentity } from "./usage";
import type { Role } from "../shared/types";
import type { Env, MemberContext } from "./env";
import type { PageJsonRow } from "./page-row";
import { HttpError } from "./http";
import type { ReadDatabase } from "./read-session";
import { pageStateSql, spaceVisibleSql } from "./page-visibility";

export type PageRow = PageJsonRow & {
  created_by: string;
  plain_text: string;
  indexed_seq: number;
  visibility?: "workspace" | "private";
  space_role?: Exclude<Role, "owner"> | null;
  effective_role?: Role;
};

export type SpaceRow = {
  id: string;
  workspace_id: string;
  name: string;
  slug: string;
  description: string;
  icon: string | null;
  position: string;
  visibility: "workspace" | "private";
  space_role: Exclude<Role, "owner"> | null;
  created_at: number;
  updated_at: number;
};

export function requirePageEditor(page: PageRow) {
  if (page.effective_role === "viewer") throw new HttpError(403, "read_only", "Your role in this space is read-only.");
}

/** Content writes stop while a page is locked; structure, comments and sharing do not. */
export function requirePageUnlocked(page: Pick<PageJsonRow, "locked_at">) {
  if (!permitsContentChange(page)) throw new HttpError(409, "page_locked", "This page is locked. Unlock it to edit.");
}

export async function spaceForMember(env: Env, member: MemberContext, spaceId: string) {
  const row = await env.DB.prepare(
    `SELECT s.*, sm.role space_role FROM spaces s
      LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ?
     WHERE s.id = ? AND s.workspace_id = ?
       AND ${spaceVisibleSql()}`,
  )
    .bind(member.user.id, spaceId, member.workspace.id, member.role)
    .first<SpaceRow>();
  if (!row) throw new HttpError(404, "space_not_found", "Space not found.");
  return row;
}

export async function editableSpaceForMember(env: Env, member: MemberContext, spaceId: string) {
  const space = await spaceForMember(env, member, spaceId);
  if (effectiveSpaceRole(member.role, space.visibility, space.space_role ?? null) === "viewer")
    throw new HttpError(403, "space_forbidden", "You cannot write to this space.");
  return space;
}

export async function spacesForMember(env: Env, member: MemberContext) {
  const rows = await env.DB.prepare(
    `SELECT s.*, sm.role space_role FROM spaces s
      LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ?
     WHERE s.workspace_id = ?
       AND ${spaceVisibleSql()}
     ORDER BY s.position, s.id`,
  )
    .bind(member.user.id, member.workspace.id, member.role)
    .all<SpaceRow>();
  return rows.results;
}

export async function pageForMember(
  env: Env,
  member: MemberContext,
  pageId: string,
  includeArchived = false,
  membership: "captured" | "live" = "captured",
) {
  const live = membership === "live";
  const row = await env.DB.prepare(
    `SELECT p.*, s.visibility, sm.role space_role${live ? ", wm.role workspace_role" : ""}
       FROM pages p
       ${live ? "JOIN workspace_members wm ON wm.workspace_id=p.workspace_id AND wm.user_id=?" : ""}
       JOIN spaces s ON s.id = p.space_id AND s.workspace_id = p.workspace_id
       LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ${live ? "wm.user_id" : "?"}
      WHERE p.id = ? AND p.workspace_id = ? AND ${pageStateSql({ archived: includeArchived ? "include" : "exclude" })}
        AND ${spaceVisibleSql(live ? "wm.role" : "?")}`,
  )
    .bind(member.user.id, pageId, member.workspace.id, ...(live ? [] : [member.role]))
    .first<PageRow & { workspace_role?: Role }>();
  if (!row) throw new HttpError(404, "page_not_found", "Page not found.");
  setUsageIdentity(member.workspace.id, row.id);
  return {
    ...row,
    effective_role: effectiveSpaceRole(
      live ? row.workspace_role! : member.role,
      row.visibility!,
      row.space_role ?? null,
    )!,
  };
}

export function effectiveSpaceRole(
  workspaceRole: Role,
  visibility: "workspace" | "private",
  grant: Exclude<Role, "owner"> | null,
): Role | null {
  if (workspaceRole === "owner") return "owner";
  if (visibility === "private" && !grant) return null;
  if (workspaceRole === "viewer" || grant === "viewer") return "viewer";
  return "editor";
}

export const SIDEBAR_HIDDEN_ANCESTORS_SQL = `FROM ancestors
  LEFT JOIN table_row_pages row_detail ON row_detail.page_id=ancestors.id
  LEFT JOIN page_import_sources source ON source.page_id=ancestors.id
  WHERE row_detail.page_id IS NOT NULL OR source.source_role='table_row_detail'`;

/** Leaves table-row detail pages out of a listing of pages `p`. Their own subpages stay listed. */
export const EXCLUDE_ROW_DETAIL_PAGES_SQL = `NOT EXISTS (SELECT 1 FROM table_row_pages r WHERE r.page_id = p.id)
        AND NOT EXISTS (
          SELECT 1 FROM page_import_sources src WHERE src.page_id = p.id AND src.source_role = 'table_row_detail'
        )`;

export async function sidebarHiddenPageIds(database: ReadDatabase, workspaceId: string, pageIds: readonly string[]) {
  if (!pageIds.length) return [];
  const hidden = await database
    .prepare(
      `WITH RECURSIVE ancestors(root_id,id,parent_id) AS (
       SELECT page.id,page.id,page.parent_id FROM pages page
        WHERE page.workspace_id=? AND page.id IN (SELECT value FROM json_each(?))
       UNION
       SELECT ancestors.root_id,parent.id,parent.parent_id FROM pages parent
        JOIN ancestors ON parent.id=ancestors.parent_id WHERE parent.workspace_id=?
     ) SELECT DISTINCT ancestors.root_id id ${SIDEBAR_HIDDEN_ANCESTORS_SQL}`,
    )
    .bind(workspaceId, JSON.stringify(pageIds), workspaceId)
    .all<{ id: string }>();
  return hidden.results.map((row) => row.id);
}
