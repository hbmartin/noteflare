import { recordSecurityAudit } from "./audit";
import type { Env } from "./env";
import { HttpError } from "./http";
import { trackRealtimeUser, trackRealtimeWorkspace } from "./realtime-access";
import { freshSecurityAuthorization, freshSecurityGuard, type FreshSecurityAuthorization } from "./security";
import { SQL_NOW_ISO } from "./sql-clock";

/** A signed-in session as its owner sees it. Session tokens never leave the server. */
export type SessionSummary = {
  id: string;
  current: boolean;
  device: string;
  /** The network the session signed in from, truncated to /24 (IPv4) or /48 (IPv6). */
  network: string | null;
  signedInAt: number;
  lastActiveAt: number;
};

type SessionRow = {
  id: string;
  createdAt: string;
  updatedAt: string;
  ipAddress: string | null;
  userAgent: string | null;
};
export type SessionActor = { user: { id: string }; session: { id: string }; workspace: { id: string } };
/** The signed-in devices page: at most SESSION_LIST_LIMIT sessions, the current one first, and how many are live. */
export type SessionList = { sessions: SessionSummary[]; total: number };

const SESSION_LIST_LIMIT = 100;

const timestamp = (value: string | number) => new Date(value).getTime();

/** A short label such as "Firefox on macOS" from a browser's user agent. */
export function describeDevice(userAgent: string | null) {
  if (!userAgent) return "Unknown device";
  const browser = /\b(Edg|EdgiOS|EdgA)\//.test(userAgent)
    ? "Edge"
    : /\b(OPR|Opera)\//.test(userAgent)
      ? "Opera"
      : /\b(Firefox|FxiOS)\//.test(userAgent)
        ? "Firefox"
        : /\b(Chrome|CriOS|Chromium)\//.test(userAgent)
          ? "Chrome"
          : /\bSafari\//.test(userAgent)
            ? "Safari"
            : null;
  const system = /\biPad\b/.test(userAgent)
    ? "iPadOS"
    : /\b(iPhone|iPod)\b/.test(userAgent)
      ? "iOS"
      : /\bAndroid\b/.test(userAgent)
        ? "Android"
        : /\bCrOS\b/.test(userAgent)
          ? "ChromeOS"
          : /\b(Macintosh|Mac OS X)\b/.test(userAgent)
            ? "macOS"
            : /\bWindows\b/.test(userAgent)
              ? "Windows"
              : /\bLinux\b/.test(userAgent)
                ? "Linux"
                : null;
  if (browser && system) return `${browser} on ${system}`;
  return browser ?? (system ? `Browser on ${system}` : "Other client");
}

/** Hides the host part of an address: enough to recognize a network, not to locate a person. */
export function approximateNetwork(address: string | null) {
  if (!address) return null;
  const ipv4 = /(?:^|:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.\d{1,3}$/.exec(address);
  if (ipv4) return `${ipv4[1]}.${ipv4[2]}.${ipv4[3]}.0/24`;
  if (!address.includes(":")) return null;
  const [head = "", tail] = address.split("::");
  const front = head ? head.split(":") : [];
  const back = tail ? tail.split(":") : [];
  const groups =
    tail === undefined ? front : [...front, ...Array(Math.max(0, 8 - front.length - back.length)).fill("0"), ...back];
  if (groups.length < 3 || groups.some((group) => !/^[\da-f]{1,4}$/i.test(group))) return null;
  return `${groups
    .slice(0, 3)
    .map((group) => group.replace(/^0+(?=.)/, "").toLowerCase())
    .join(":")}::/48`;
}

const LIVE_SESSIONS = `userId=? AND expiresAt>${SQL_NOW_ISO}`;

/** The member's live sessions. The current one always comes first, however many others are more recently active. */
export async function listSessions(env: Env, member: SessionActor): Promise<SessionList> {
  const [rows, live] = await env.DB.batch<unknown>([
    env.DB.prepare(
      `SELECT id, createdAt, updatedAt, ipAddress, userAgent FROM session WHERE ${LIVE_SESSIONS}
        ORDER BY id=? DESC, updatedAt DESC, id DESC LIMIT ${SESSION_LIST_LIMIT}`,
    ).bind(member.user.id, member.session.id),
    env.DB.prepare(`SELECT COUNT(*) AS total FROM session WHERE ${LIVE_SESSIONS}`).bind(member.user.id),
  ]);
  return {
    sessions: (rows!.results as SessionRow[]).map((row) => ({
      id: row.id,
      current: row.id === member.session.id,
      device: describeDevice(row.userAgent),
      network: approximateNetwork(row.ipAddress),
      signedInAt: timestamp(row.createdAt),
      lastActiveAt: timestamp(row.updatedAt),
    })),
    total: (live!.results[0] as { total: number } | undefined)?.total ?? 0,
  };
}

// D1's change count includes rows the cascade and the revocation trigger touch, so deletes return the rows they
// removed instead. Expired rows are removed too but not counted: they were no longer signed in.
const DELETED_SESSIONS = `RETURNING userId, expiresAt>${SQL_NOW_ISO} AS live`;
type DeletedSession = { userId: string; live: number };

function signedOut(rows: DeletedSession[]) {
  const users = new Map<string, number>();
  for (const row of rows) if (row.live) users.set(row.userId, (users.get(row.userId) ?? 0) + 1);
  return { count: [...users.values()].reduce((total, count) => total + count, 0), users };
}

async function deleteSessions(env: Env, where: string, binds: unknown[]) {
  const removed = await env.DB.prepare(`DELETE FROM session WHERE ${where} ${DELETED_SESSIONS}`)
    .bind(...binds)
    .all<DeletedSession>();
  return signedOut(removed.results);
}

/**
 * Signs out one of the member's other sessions. Deleting the row ends its HTTP access at once, and the session
 * delete trigger closes its live connections.
 */
export async function revokeSession(env: Env, member: SessionActor, sessionId: string) {
  if (sessionId === member.session.id)
    throw new HttpError(409, "current_session", "Use Sign out to end the session on this device.");
  await trackRealtimeUser(env, member.user.id);
  const { count } = await deleteSessions(env, "id=? AND userId=?", [sessionId, member.user.id]);
  if (!count) throw new HttpError(404, "session_not_found", "That session has already ended.");
  await recordSecurityAudit(env, {
    userId: member.user.id,
    workspaceId: member.workspace.id,
    action: "auth.sign_out",
    outcome: "success",
    metadata: { reason: "session_revoked", count },
  });
  return { count };
}

export async function revokeOtherSessions(env: Env, member: SessionActor) {
  await trackRealtimeUser(env, member.user.id);
  const { count } = await deleteSessions(env, "userId=? AND id<>?", [member.user.id, member.session.id]);
  if (count)
    await recordSecurityAudit(env, {
      userId: member.user.id,
      workspaceId: member.workspace.id,
      action: "auth.sign_out",
      outcome: "success",
      metadata: { reason: "other_sessions", count },
    });
  return { count };
}

const verificationRequired = () =>
  new HttpError(
    403,
    "verification_required",
    "Verify an authenticator code or passkey again in Security, then sign people out within five minutes.",
  );

async function ownerAuthorization(env: Env, member: SessionActor) {
  try {
    return await freshSecurityAuthorization(env, member.user.id, member.session.id);
  } catch (error) {
    // The shared check reports an uppercase code that Hono routes cannot return.
    if (error instanceof HttpError && error.code === "SECURITY_REQUIRED") throw verificationRequired();
    throw error;
  }
}

/**
 * Deletes sessions for an owner. The request's member snapshot and factor check can be stale by the time of the
 * write, so the guarded delete itself requires that the actor is still an owner with fresh proof. If it removes
 * rows, those conditions held. If it removes none, a check in the same transaction, run after the delete, tells a
 * refused request apart from an authorized one with nothing to delete. SQLite reads the clock per statement and
 * time only moves forward, so a proof that had lapsed at the delete has lapsed at the check too.
 */
async function ownerDeleteSessions(
  env: Env,
  member: SessionActor,
  authorization: FreshSecurityAuthorization,
  where: string,
  binds: unknown[],
) {
  const guard = freshSecurityGuard(authorization);
  const owner = "EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=? AND role='owner')";
  const [removed, check] = await env.DB.batch<unknown>([
    env.DB.prepare(`DELETE FROM session WHERE ${where} AND ${owner} AND ${guard.sql} ${DELETED_SESSIONS}`).bind(
      ...binds,
      member.workspace.id,
      member.user.id,
      ...guard.binds,
    ),
    env.DB.prepare(`SELECT ${owner} AS owner, (${guard.sql}) AS fresh`).bind(
      member.workspace.id,
      member.user.id,
      ...guard.binds,
    ),
  ]);
  const rows = removed!.results as DeletedSession[];
  if (rows.length) return signedOut(rows);
  const state = check!.results[0] as { owner: number; fresh: number } | undefined;
  if (!state?.owner) throw new HttpError(403, "owner_required", "Only a workspace owner can do that.");
  if (!state.fresh) throw verificationRequired();
  return signedOut(rows);
}

// Each signed-out account gets its own event, attributed to the owner who acted. Accounts whose only removed
// sessions had already expired get none.
async function auditOwnerSignOut(env: Env, member: SessionActor, users: Map<string, number>, reason: string) {
  await Promise.all(
    [...users].map(([userId, count]) =>
      recordSecurityAudit(env, {
        userId,
        workspaceId: member.workspace.id,
        actorId: member.user.id,
        action: "auth.sign_out",
        outcome: "success",
        metadata: { reason, count },
      }),
    ),
  );
}

/**
 * An owner signs a teammate out of every session. The owner must have verified a factor in the last five
 * minutes; the delete rechecks that proof so it cannot lapse between the check and the write.
 */
export async function signOutMember(env: Env, member: SessionActor, userId: string) {
  if (userId === member.user.id)
    throw new HttpError(409, "current_user", "Manage your own sessions under Signed-in devices.");
  const authorization = await ownerAuthorization(env, member);
  const target = await env.DB.prepare("SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=?")
    .bind(member.workspace.id, userId)
    .first();
  if (!target) throw new HttpError(404, "member_not_found", "Member not found.");
  await trackRealtimeUser(env, userId);
  const { count, users } = await ownerDeleteSessions(
    env,
    member,
    authorization,
    "userId=? AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=session.userId)",
    [userId, member.workspace.id],
  );
  await auditOwnerSignOut(env, member, users, "owner_member");
  return { count };
}

/** An owner signs out every session in the workspace except the one they are using, including their own others. */
export async function signOutEveryoneElse(env: Env, member: SessionActor) {
  const authorization = await ownerAuthorization(env, member);
  await trackRealtimeWorkspace(env, member.workspace.id);
  const { count, users } = await ownerDeleteSessions(
    env,
    member,
    authorization,
    "id<>? AND userId IN (SELECT user_id FROM workspace_members WHERE workspace_id=?)",
    [member.session.id, member.workspace.id],
  );
  await auditOwnerSignOut(env, member, users, "owner_everyone");
  return { count };
}
