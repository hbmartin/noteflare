import { canonicalJson, sha256Hex } from "../shared/import-integrity";
import type { RenameReceipt } from "../shared/page-rename";
import { ID_PATTERN, PAGE_TITLE_MAX, text } from "../shared/validation";
import type { Env, MemberContext } from "./env";
import { HttpError, now } from "./http";
import { pageForMember, requirePageEditor, requirePageUnlocked } from "./page-access";
import { pageJson } from "./page-row";
import { pageStateSql, spaceEditableSql } from "./page-visibility";
import { refreshRenamedPageSearch } from "./search-index";

const retention = 7 * 24 * 60 * 60_000;
const taskOwner = `SELECT 1 FROM table_row_pages link JOIN table_rows r ON r.id=link.row_id
  JOIN pages list ON list.id=r.page_id WHERE link.page_id=? AND list.is_task_list=1`;

export async function requireOrdinaryTitle(database: D1Database, pageId: string) {
  if (await database.prepare(taskOwner).bind(pageId).first())
    throw new HttpError(
      422,
      "task_title_required",
      "Rename this task from its task list so its title stays consistent.",
    );
}

type Stored = { page_id: string; request_hash: string; committed_revision: number; attempt_id: string };

function receiptQuery(db: D1Database, member: MemberContext, operationId: string, timestamp = now()) {
  if (!ID_PATTERN.test(operationId)) throw new HttpError(422, "invalid_input", "Invalid operation ID.");
  return db
    .prepare(`SELECT page_id, request_hash, committed_revision, attempt_id FROM page_rename_receipts
    WHERE workspace_id=? AND actor_id=? AND operation_id=? AND expires_at>?`)
    .bind(member.workspace.id, member.user.id, operationId, timestamp);
}

function receipt(row: Stored, operationId: string): RenameReceipt {
  return { operationId, pageId: row.page_id, committedRevision: row.committed_revision };
}

export async function lookupRename(env: Env, member: MemberContext, pageId: string, operationId: string) {
  const row = await receiptQuery(env.DB, member, operationId).first<Stored>();
  const page = pageJson(await pageForMember(env, member, pageId, false, "live"));
  return { page, receipt: row?.page_id === pageId ? receipt(row, operationId) : null };
}

export async function renamePage(
  env: Env,
  member: MemberContext,
  pageId: string,
  operationId: string,
  body: Record<string, unknown>,
  invalidateOnReadFailure?: () => void,
) {
  const { revision } = body;
  if (
    typeof revision !== "number" ||
    !Number.isSafeInteger(revision) ||
    revision < 0 ||
    Object.keys(body).some((key) => key !== "title" && key !== "revision")
  )
    throw new HttpError(422, "invalid_input", "A rename requires only a title and its starting revision.");
  const title = text(body.title, "title", PAGE_TITLE_MAX);
  const db = env.DB;
  const timestamp = now();
  const lookup = receiptQuery(db, member, operationId, timestamp);
  const hash = await sha256Hex(canonicalJson({ pageId, title, revision }));
  const workspace = member.workspace.id;
  const actor = member.user.id;
  const attempt = crypto.randomUUID();

  // Reuse an expired key even if scheduled cleanup hasn't reached it yet.
  // A live receipt still excludes every retry, including concurrent retries.
  // Keep INSERT immediately after UPDATE so changes() describes only that CAS.
  const results = await db.batch([
    db
      .prepare(`DELETE FROM page_rename_receipts
        WHERE workspace_id=? AND actor_id=? AND operation_id=? AND expires_at<=?`)
      .bind(workspace, actor, operationId, timestamp),
    db
      .prepare(`UPDATE pages AS p SET title=?,revision=revision+1,updated_by=?,updated_at=?
      WHERE p.id=? AND p.workspace_id=? AND p.revision=? AND p.locked_at IS NULL AND ${pageStateSql()}
        AND EXISTS (SELECT 1 FROM workspace_members wm
          JOIN spaces s ON s.workspace_id=wm.workspace_id AND s.id=p.space_id
          LEFT JOIN space_members sm ON sm.space_id=s.id AND sm.user_id=wm.user_id
          WHERE wm.workspace_id=p.workspace_id AND wm.user_id=? AND ${spaceEditableSql("wm.role")})
        AND NOT EXISTS (${taskOwner})
        AND NOT EXISTS (SELECT 1 FROM page_rename_receipts WHERE workspace_id=? AND actor_id=? AND operation_id=?)`)
      .bind(title, actor, timestamp, pageId, workspace, revision, actor, pageId, workspace, actor, operationId),
    db
      .prepare(`INSERT INTO page_rename_receipts
       (workspace_id,actor_id,operation_id,page_id,request_hash,committed_revision,attempt_id,expires_at)
       SELECT workspace_id,?,?,id,?,revision,?,? FROM pages WHERE id=? AND workspace_id=? AND changes()=1`)
      .bind(actor, operationId, hash, attempt, timestamp + retention, pageId, workspace),
    ...refreshRenamedPageSearch(db, workspace, actor, operationId, attempt),
    lookup,
  ]);
  const stored = results.at(-1)?.results[0] as Stored | undefined;
  const changed = stored?.attempt_id === attempt;
  const current = await pageForMember(env, member, pageId, false, "live").catch((error: unknown) => {
    // Receipt recovery is read-only. This attempt is the only one that can
    // notify other tabs, even when we can no longer return the page itself.
    if (changed) invalidateOnReadFailure?.();
    throw error;
  });
  if (!stored) {
    requirePageEditor(current);
    requirePageUnlocked(current);
    await requireOrdinaryTitle(db, pageId);
    throw new HttpError(409, "stale_revision", "The page metadata changed. Reload and try again.");
  }
  if (stored.page_id !== pageId || stored.request_hash !== hash)
    throw new HttpError(409, "idempotency_key_reused", "This operation ID was already used for another rename.");
  return { changed, page: pageJson(current), receipt: receipt(stored, operationId) };
}

export async function pruneExpiredRenames(database: D1Database) {
  await database
    .prepare(`DELETE FROM page_rename_receipts WHERE rowid IN
    (SELECT rowid FROM page_rename_receipts WHERE expires_at<=? ORDER BY expires_at LIMIT 1000)`)
    .bind(now())
    .run();
}
