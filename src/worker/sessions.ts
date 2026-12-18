import { recordSecurityAudit } from "./audit";
import type { Env } from "./env";
import { HttpError } from "./http";
import { trackRealtimeUser, trackRealtimeWorkspace } from "./realtime-access";
import { freshSecurityAuthorization, freshSecurityGuard } from "./security";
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

export async function listSessions(env: Env, member: SessionActor): Promise<SessionSummary[]> {
  const rows = await env.DB.prepare(
    `SELECT id, createdAt, updatedAt, ipAddress, userAgent FROM session
      WHERE userId=? AND expiresAt>${SQL_NOW_ISO} ORDER BY updatedAt DESC, id DESC LIMIT 100`,
  )
    .bind(member.user.id)
    .all<SessionRow>();
  return rows.results
    .map((row) => ({
      id: row.id,
      current: row.id === member.session.id,
      device: describeDevice(row.userAgent),
      network: approximateNetwork(row.ipAddress),
      signedInAt: timestamp(row.createdAt),
      lastActiveAt: timestamp(row.updatedAt),
    }))
    .sort((a, b) => Number(b.current) - Number(a.current));
}

// D1's change count includes rows the cascade and the revocation trigger touch, so deletes return the rows they
// removed instead.
async function deleteSessions(env: Env, where: string, binds: unknown[]) {
  const removed = await env.DB.prepare(`DELETE FROM session WHERE ${where} RETURNING userId`)
    .bind(...binds)
    .all<{ userId: string }>();
  const users = new Map<string, number>();
  for (const row of removed.results) users.set(row.userId, (users.get(row.userId) ?? 0) + 1);
  return { count: removed.results.length, users };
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

async function ownerAuthorization(env: Env, member: SessionActor) {
  try {
    return await freshSecurityAuthorization(env, member.user.id, member.session.id);
  } catch (error) {
    // The shared check reports an uppercase code that Hono routes cannot return.
    if (error instanceof HttpError && error.code === "SECURITY_REQUIRED")
      throw new HttpError(
        403,
        "verification_required",
        "Verify an authenticator code or passkey again in Security, then sign people out within five minutes.",
      );
    throw error;
  }
}

// Each signed-out account gets its own event, attributed to the owner who acted.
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
  const guard = freshSecurityGuard(authorization);
  const { count, users } = await deleteSessions(
    env,
    `userId=? AND EXISTS(SELECT 1 FROM workspace_members WHERE workspace_id=? AND user_id=session.userId)
       AND ${guard.sql}`,
    [userId, member.workspace.id, ...guard.binds],
  );
  await auditOwnerSignOut(env, member, users, "owner_member");
  return { count };
}

/** An owner signs out every session in the workspace except the one they are using, including their own others. */
export async function signOutEveryoneElse(env: Env, member: SessionActor) {
  const authorization = await ownerAuthorization(env, member);
  await trackRealtimeWorkspace(env, member.workspace.id);
  const guard = freshSecurityGuard(authorization);
  const { count, users } = await deleteSessions(
    env,
    `id<>? AND userId IN (SELECT user_id FROM workspace_members WHERE workspace_id=?) AND ${guard.sql}`,
    [member.session.id, member.workspace.id, ...guard.binds],
  );
  await auditOwnerSignOut(env, member, users, "owner_everyone");
  return { count };
}
