import { REALTIME_CLOCK_SKEW_MS, REALTIME_GRANT_MS, REALTIME_ROOM_MARGIN_MS } from "../shared/realtime-limits";

/**
 * Scoped live-access fences.
 *
 * Every revocation still advances one workspace revision, but most revisions
 * now name who they affect. A grant issued at revision `g` stays valid unless
 * the workspace fence, or a fence for the grant's user or session, is above `g`.
 * A page scope fences nobody: it asks that page's room to reread its lock.
 */
export type RealtimeSubjectScope = "user" | "session" | "page";
export type RealtimeSubjectFence = {
  scope: RealtimeSubjectScope;
  subject: string;
  /** The session's owner, so grants issued before sessions were recorded still match. */
  userId: string | null;
  generation: number;
};
export type RealtimeGrantIdentity = { userId: string; sessionId?: string | null | undefined };

/** A subject fence outlives every grant that could predate it, with room for skew. */
export const REALTIME_SUBJECT_RETENTION_MS = 2 * (REALTIME_GRANT_MS + REALTIME_ROOM_MARGIN_MS + REALTIME_CLOCK_SKEW_MS);
/** Larger batches fall back to a workspace fence. */
export const REALTIME_SUBJECT_BATCH_LIMIT = 500;

const SUBJECT_PATTERN = /^[A-Za-z0-9_-]{1,200}$/;
const SCOPES = new Set<string>(["user", "session", "page"]);

export const SUBJECT_FENCES_DDL =
  "CREATE TABLE IF NOT EXISTS realtime_subject_fences(scope TEXT NOT NULL,subject TEXT NOT NULL,user_id TEXT,generation INTEGER NOT NULL,applied_at INTEGER NOT NULL,PRIMARY KEY(scope,subject))";

function validGeneration(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0;
}

/** Validates a room's revoke-access body. Unknown or malformed subjects reject the whole request. */
export function parseRoomRevocation(value: unknown): { generation: number; subjects: RealtimeSubjectFence[] } | null {
  if (!value || typeof value !== "object") return null;
  const body = value as { generation?: unknown; subjects?: unknown };
  if (!validGeneration(body.generation)) return null;
  if (body.subjects === undefined) return { generation: body.generation, subjects: [] };
  if (!Array.isArray(body.subjects) || body.subjects.length > REALTIME_SUBJECT_BATCH_LIMIT) return null;
  const subjects: RealtimeSubjectFence[] = [];
  for (const entry of body.subjects as unknown[]) {
    if (!entry || typeof entry !== "object") return null;
    const item = entry as Record<string, unknown>;
    if (
      typeof item.scope !== "string" ||
      !SCOPES.has(item.scope) ||
      typeof item.subject !== "string" ||
      !SUBJECT_PATTERN.test(item.subject) ||
      !(item.userId === null || (typeof item.userId === "string" && SUBJECT_PATTERN.test(item.userId))) ||
      !validGeneration(item.generation)
    )
      return null;
    subjects.push({
      scope: item.scope as RealtimeSubjectScope,
      subject: item.subject,
      userId: item.userId,
      generation: item.generation,
    });
  }
  return { generation: body.generation, subjects };
}

export function applySubjectFences(sql: SqlStorage, subjects: RealtimeSubjectFence[], now = Date.now()) {
  for (const fence of subjects)
    sql.exec(
      `INSERT INTO realtime_subject_fences VALUES(?,?,?,?,?)
       ON CONFLICT(scope,subject) DO UPDATE SET generation=max(generation,excluded.generation),
         user_id=COALESCE(excluded.user_id,user_id),applied_at=max(applied_at,excluded.applied_at)`,
      fence.scope,
      fence.subject,
      fence.userId,
      fence.generation,
      now,
    );
}

/** The highest user or session fence that applies to one grant. */
export function subjectFence(sql: SqlStorage, grant: RealtimeGrantIdentity) {
  const session = grant.sessionId ?? null;
  return (
    sql
      .exec<{ fence: number | null }>(
        `SELECT max(generation) fence FROM realtime_subject_fences
       WHERE (scope='user' AND subject=?) OR (scope='session' AND (subject=? OR (? IS NULL AND user_id=?)))`,
        grant.userId,
        session ?? "",
        session,
        grant.userId,
      )
      .one().fence ?? 0
  );
}

/** Fences at or below the workspace fence, or older than any grant they could stop, are spent. */
export function pruneSubjectFences(sql: SqlStorage, workspaceFence: number, now = Date.now()) {
  sql.exec(
    "DELETE FROM realtime_subject_fences WHERE generation<=? OR applied_at<?",
    workspaceFence,
    now - REALTIME_SUBJECT_RETENTION_MS,
  );
}

/**
 * The D1 fence for one grant: the latest workspace-wide revision, or the
 * latest revision that named the grant's user or session.
 */
export async function durableRealtimeFence(db: D1Database, workspaceId: string, grant: RealtimeGrantIdentity) {
  const session = grant.sessionId ?? null;
  const row = await db
    .prepare(
      `SELECT max(
         COALESCE((SELECT workspace_revision FROM realtime_revocations WHERE workspace_id=?1),0),
         COALESCE((SELECT max(revision) FROM realtime_revocation_scopes WHERE workspace_id=?1 AND (
           (scope='user' AND subject=?2) OR (scope='session' AND (subject=?3 OR (?4 IS NULL AND user_id=?2)))
         )),0)
       ) fence`,
    )
    .bind(workspaceId, grant.userId, session ?? "", session)
    .first<{ fence: number }>();
  return row?.fence ?? 0;
}
