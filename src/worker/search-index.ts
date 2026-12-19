import { pageStateSql } from "./page-visibility.ts";
const SEARCH_COLUMNS = `(page_id, workspace_id, space_id, title, tags, body, comments, attachments, headings)`;

const SEARCH_PROJECTION = `SELECT p.id, p.workspace_id, p.space_id, p.title,
    COALESCE((SELECT group_concat(t.name, ' ') FROM page_tags pt JOIN tags t ON t.id = pt.tag_id WHERE pt.page_id = p.id), ''),
    COALESCE(p.plain_text, ''),
    COALESCE((SELECT group_concat(c.plain_text, ' ') FROM comment_threads ct JOIN comments c ON c.thread_id = ct.id WHERE ct.page_id = p.id AND c.deleted_at IS NULL), ''),
    COALESCE((SELECT group_concat(a.name, ' ') FROM attachments a WHERE a.page_id = p.id), ''), p.headings_text
  FROM pages p`;

// Archived pages stay indexed: the archive-state search filter reads `pages.archived_at`
// through the join, so removing them here would empty `archive=archived` results.
const SEARCHABLE_PAGE = pageStateSql({ archived: "include", templates: "exclude" });

export function refreshPageSearchV2Statements(database: D1Database, pageId: string, expectedContentEpoch?: number) {
  const epochGuard = expectedContentEpoch === undefined ? "" : ` AND p.content_epoch = ?`;
  const deleteStatement =
    expectedContentEpoch === undefined
      ? database.prepare(`DELETE FROM page_search_v2 WHERE page_id = ?`).bind(pageId)
      : database
          .prepare(
            `DELETE FROM page_search_v2 WHERE page_id = ?
              AND EXISTS (SELECT 1 FROM pages p WHERE p.id = ? AND p.content_epoch = ?)`,
          )
          .bind(pageId, pageId, expectedContentEpoch);
  const insertStatement = database
    .prepare(
      `INSERT INTO page_search_v2 ${SEARCH_COLUMNS}
       ${SEARCH_PROJECTION}
       WHERE p.id = ?${epochGuard} AND ${SEARCHABLE_PAGE}`,
    )
    .bind(pageId, ...(expectedContentEpoch === undefined ? [] : [expectedContentEpoch]));
  return [deleteStatement, insertStatement];
}

export function refreshPageSearchV2ForIdsStatements(database: D1Database, pageIds: readonly string[]) {
  return refreshMatchingPages(database, "SELECT value FROM json_each(?)", [JSON.stringify([...new Set(pageIds)])]);
}

export function refreshRenamedPageSearch(
  database: D1Database,
  workspaceId: string,
  actorId: string,
  operationId: string,
  attemptId: string,
) {
  return refreshMatchingPages(
    database,
    "SELECT page_id FROM page_rename_receipts WHERE workspace_id=? AND actor_id=? AND operation_id=? AND attempt_id=?",
    [workspaceId, actorId, operationId, attemptId],
  );
}

function refreshMatchingPages(database: D1Database, query: string, args: string[]) {
  return [
    database.prepare(`DELETE FROM page_search_v2 WHERE page_id IN (${query})`).bind(...args),
    database
      .prepare(
        `INSERT INTO page_search_v2 ${SEARCH_COLUMNS}
         ${SEARCH_PROJECTION}
         WHERE p.id IN (${query}) AND ${SEARCHABLE_PAGE}`,
      )
      .bind(...args),
  ];
}

export function refreshPageSearchV2SubtreeStatements(database: D1Database, rootPageId: string) {
  const subtree = `WITH RECURSIVE subtree(id) AS (
    SELECT ? UNION ALL SELECT p.id FROM pages p JOIN subtree parent ON p.parent_id = parent.id
  ) SELECT id FROM subtree`;
  return [
    database.prepare(`DELETE FROM page_search_v2 WHERE page_id IN (${subtree})`).bind(rootPageId),
    database
      .prepare(
        `INSERT INTO page_search_v2 ${SEARCH_COLUMNS}
         ${SEARCH_PROJECTION}
         WHERE p.id IN (${subtree}) AND ${SEARCHABLE_PAGE}`,
      )
      .bind(rootPageId),
  ];
}
