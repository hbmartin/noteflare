// The access predicate and tag matching shape follow Docmost 9974682ab98b9bf1f7eb4f7f62fc475e07738c4a
// apps/server/src/database/repos/{label/label.repo.ts,page/recently-updated-filter.ts}; AGPL-3.0.
import { parsePageListConfig, type PageListItem } from "../shared/page-lists";
import type { Env, MemberContext } from "./env";
import { HttpError } from "./http";
import { pageForMember } from "./page-access";
import { pageStateSql, spaceVisibleSql } from "./page-visibility";

type PageListRow = {
  id: string;
  title: string;
  icon: string | null;
  kind: string;
  space_id: string;
  space_name: string;
  updated_at: number;
  updated_by_name: string | null;
};

const placeholders = (values: readonly unknown[]) => values.map(() => "?").join(",");

/**
 * Lists pages for a live page-list block with the reader's own access. The limit applies after
 * access filtering, so a viewer never sees fewer rows because of pages they cannot open.
 */
export async function queryPageList(env: Env, member: MemberContext, body: Record<string, unknown>) {
  if (typeof body.pageId !== "string" || !body.pageId)
    throw new HttpError(422, "invalid_input", "Choose the page that shows this list.");
  const config = parsePageListConfig(body.config);
  if (!config) throw new HttpError(422, "invalid_input", "This page list's settings can't be read.");
  const host = await pageForMember(env, member, body.pageId);
  if (config.mode === "tags" && !config.tagIds.length) return [];

  const filters: string[] = [];
  const binds: unknown[] = [member.user.id, member.workspace.id, host.id, member.role];
  if (config.scope === "space") {
    filters.push("AND p.space_id = ?");
    binds.push(host.space_id);
  }
  if (config.tagIds.length) {
    if (config.match === "all" && config.tagIds.length > 1) {
      filters.push(
        `AND (SELECT COUNT(DISTINCT pt.tag_id) FROM page_tags pt WHERE pt.page_id = p.id AND pt.tag_id IN (${placeholders(config.tagIds)})) = ?`,
      );
      binds.push(...config.tagIds, config.tagIds.length);
    } else {
      filters.push(
        `AND EXISTS (SELECT 1 FROM page_tags pt WHERE pt.page_id = p.id AND pt.tag_id IN (${placeholders(config.tagIds)}))`,
      );
      binds.push(...config.tagIds);
    }
  }
  if (config.excludeTagIds.length) {
    filters.push(
      `AND NOT EXISTS (SELECT 1 FROM page_tags pt WHERE pt.page_id = p.id AND pt.tag_id IN (${placeholders(config.excludeTagIds)}))`,
    );
    binds.push(...config.excludeTagIds);
  }
  binds.push(config.limit);
  const rows = await env.DB.prepare(
    `SELECT p.id, p.title, p.icon, p.kind, p.space_id, s.name space_name, p.updated_at, u.name updated_by_name
       FROM pages p
       JOIN spaces s ON s.id = p.space_id AND s.workspace_id = p.workspace_id
       LEFT JOIN space_members sm ON sm.space_id = s.id AND sm.user_id = ?
       LEFT JOIN user u ON u.id = p.updated_by
      WHERE p.workspace_id = ? AND p.id <> ? AND ${pageStateSql({ templates: "exclude" })}
        AND ${spaceVisibleSql()}
        AND NOT EXISTS (SELECT 1 FROM table_row_pages r WHERE r.page_id = p.id)
        AND NOT EXISTS (
          SELECT 1 FROM page_import_sources src WHERE src.page_id = p.id AND src.source_role = 'table_row_detail'
        )
        ${filters.join("\n        ")}
      ORDER BY ${config.sort === "title" ? "lower(p.title), p.id" : "p.updated_at DESC, p.id DESC"}
      LIMIT ?`,
  )
    .bind(...binds)
    .all<PageListRow>();
  return rows.results.map((row): PageListItem => ({
    id: row.id,
    title: row.title,
    icon: row.icon,
    kind: row.kind,
    spaceId: row.space_id,
    spaceName: row.space_name,
    updatedAt: row.updated_at,
    updatedByName: row.updated_by_name,
  }));
}
