import { applyD1Migrations, createExecutionContext, env, reset, SELF, waitOnExecutionContext } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { enrollAccount } from "../../tests/helpers/security";
import worker from "./index";
import {
  approximateNetwork,
  describeDevice,
  signOutEveryoneElse,
  signOutMember,
  type SessionActor,
  type SessionList,
} from "./sessions";

type Installed = { cookie: string; userId: string; workspaceId: string };

function request(cookie: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  if (cookie) headers.set("cookie", cookie);
  headers.set("origin", "http://example.test");
  return new Request(`http://example.test${path}`, { ...init, headers });
}

// Calls the Worker with auditing on, so tests can read the events it records.
async function call(cookie: string, path: string, method = "GET") {
  const context = createExecutionContext();
  const response = await worker.fetch(request(cookie, path, { method }), { ...env, AUDIT_ENABLED: "true" }, context);
  await waitOnExecutionContext(context);
  return response;
}

async function identify(cookie: string): Promise<Installed> {
  const me = await (
    await SELF.fetch(request(cookie, "/api/me"))
  ).json<{ user: { id: string }; workspace: { id: string } }>();
  return { cookie, userId: me.user.id, workspaceId: me.workspace.id };
}

async function bootstrap() {
  const response = await SELF.fetch("http://example.test/api/install/bootstrap", {
    method: "POST",
    headers: { origin: "http://example.test", "content-type": "application/json" },
    body: JSON.stringify({
      bootstrapToken: "worker-bootstrap-token",
      workspaceName: "Sessions",
      name: "Owner",
      email: "owner@example.test",
      password: "password123",
    }),
  });
  expect(response.status).toBe(200);
  return identify(await enrollAccount(response));
}

async function invite(owner: Installed, role: "editor" | "viewer") {
  const created = await SELF.fetch(
    request(owner.cookie, "/api/invites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role }),
    }),
  );
  const { invite: link } = await created.json<{ invite: { token: string } }>();
  const accepted = await SELF.fetch("http://example.test/api/invites/accept", {
    method: "POST",
    headers: { origin: "http://example.test", "content-type": "application/json" },
    body: JSON.stringify({ token: link.token, name: role, email: `${role}@example.test`, password: "password123" }),
  });
  expect(accepted.status).toBe(200);
  return identify(await enrollAccount(accepted, link.token));
}

async function addSession(
  userId: string,
  id: string,
  { ip = null, agent = null, updatedAt = "2026-12-10T10:00:00.000Z", expiresIn = 86_400_000 } = {} as {
    ip?: string | null;
    agent?: string | null;
    updatedAt?: string;
    expiresIn?: number;
  },
) {
  await env.DB.prepare(
    `INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,ipAddress,userAgent,userId) VALUES(?,?,?,?,?,?,?,?)`,
  )
    .bind(
      id,
      new Date(Date.now() + expiresIn).toISOString(),
      `token-${id}`,
      "2026-12-01T10:00:00.000Z",
      updatedAt,
      ip,
      agent,
      userId,
    )
    .run();
}

const sessionIds = async (userId: string) =>
  (
    await env.DB.prepare("SELECT id FROM session WHERE userId=? ORDER BY id").bind(userId).all<{ id: string }>()
  ).results.map((row) => row.id);

const revision = async (workspaceId: string) =>
  (
    await env.DB.prepare("SELECT revision FROM realtime_revocations WHERE workspace_id=?")
      .bind(workspaceId)
      .first<{ revision: number }>()
  )?.revision ?? 0;

const signOutEvents = async () =>
  (
    await env.DB.prepare(
      `SELECT actor_type, actor_id, target_id, metadata_json FROM audit_events
        WHERE action='auth.sign_out' ORDER BY target_id, id`,
    ).all<{ actor_type: string; actor_id: string | null; target_id: string; metadata_json: string }>()
  ).results.map((row) => ({ ...row, metadata: JSON.parse(row.metadata_json) as Record<string, unknown> }));

// Ages the owner's factor proof past the five-minute window that owner sign-outs require.
async function staleProof(userId: string) {
  await env.DB.prepare("UPDATE session_security SET verified_at=verified_at-600000 WHERE user_id=?").bind(userId).run();
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("session descriptions", () => {
  it("names common browsers and systems", () => {
    expect(
      describeDevice(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 14_5) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15",
      ),
    ).toBe("Safari on macOS");
    expect(
      describeDevice(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36 Edg/131.0",
      ),
    ).toBe("Edge on Windows");
    expect(
      describeDevice(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Chrome on iOS");
    expect(describeDevice("Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0")).toBe(
      "Firefox on Linux",
    );
    expect(describeDevice("node")).toBe("Other client");
    expect(describeDevice(null)).toBe("Unknown device");
  });

  it("keeps only the network part of an address", () => {
    expect(approximateNetwork("203.0.113.77")).toBe("203.0.113.0/24");
    expect(approximateNetwork("::ffff:198.51.100.9")).toBe("198.51.100.0/24");
    expect(approximateNetwork("2001:db8:85a3:42::8a2e:370:7334")).toBe("2001:db8:85a3::/48");
    expect(approximateNetwork("2001:db8::1")).toBe("2001:db8:0::/48");
    expect(approximateNetwork("not an address")).toBeNull();
    expect(approximateNetwork(null)).toBeNull();
  });
});

describe("member sessions", () => {
  it("lists live sessions and signs out one or all of the others", async () => {
    const owner = await bootstrap();
    const [current] = await sessionIds(owner.userId);
    await addSession(owner.userId, "laptop", {
      ip: "203.0.113.77",
      agent: "Mozilla/5.0 (X11; Linux x86_64; rv:133.0) Gecko/20100101 Firefox/133.0",
      updatedAt: "2026-12-12T10:00:00.000Z",
    });
    await addSession(owner.userId, "phone", { updatedAt: "2026-12-11T10:00:00.000Z" });
    await addSession(owner.userId, "expired", { expiresIn: -60_000 });

    const listed = await call(owner.cookie, "/api/sessions");
    expect(listed.status).toBe(200);
    const { sessions, total } = await listed.json<SessionList>();
    expect(total).toBe(3);
    expect(sessions.map((session) => [session.id, session.current])).toEqual([
      [current, true],
      ["laptop", false],
      ["phone", false],
    ]);
    expect(sessions[1]).toMatchObject({
      device: "Firefox on Linux",
      network: "203.0.113.0/24",
      signedInAt: Date.parse("2026-12-01T10:00:00.000Z"),
      lastActiveAt: Date.parse("2026-12-12T10:00:00.000Z"),
    });
    expect(JSON.stringify(sessions)).not.toContain("token-");

    expect((await call(owner.cookie, `/api/sessions/${current}`, "DELETE")).status).toBe(409);
    const before = await revision(owner.workspaceId);
    expect((await call(owner.cookie, "/api/sessions/laptop", "DELETE")).status).toBe(200);
    expect(await sessionIds(owner.userId)).not.toContain("laptop");
    // The session delete trigger fences the session's live connections.
    expect(await revision(owner.workspaceId)).toBeGreaterThan(before);
    expect((await call(owner.cookie, "/api/sessions/laptop", "DELETE")).status).toBe(404);

    const others = await call(owner.cookie, "/api/sessions/sign-out-others", "POST");
    // The expired session is removed too, but it was no longer signed in, so it is not counted.
    expect(await others.json()).toEqual({ count: 1 });
    expect(await sessionIds(owner.userId)).toEqual([current]);
    expect((await SELF.fetch(request(owner.cookie, "/api/me"))).status).toBe(200);
    // Both events share a target and the ids are random, so the assertion does not depend on their order.
    const events = await signOutEvents();
    expect(events.map((event) => [event.actor_id, event.metadata])).toEqual(
      expect.arrayContaining([
        [owner.userId, { reason: "session_revoked", count: 1 }],
        [owner.userId, { reason: "other_sessions", count: 1 }],
      ]),
    );
    expect(events).toHaveLength(2);
  });

  it("always lists the current session and counts the live ones it leaves out", async () => {
    const owner = await bootstrap();
    const [current] = await sessionIds(owner.userId);
    // More recently active than the current session, so a plain most-recent-first page would push it out.
    await env.DB.batch(
      Array.from({ length: 101 }, (_, index) =>
        env.DB.prepare(`INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES(?,?,?,?,?,?)`).bind(
          `recent-${String(index).padStart(3, "0")}`,
          new Date(Date.now() + 86_400_000).toISOString(),
          `token-recent-${index}`,
          "2026-12-01T10:00:00.000Z",
          "2999-01-01T00:00:00.000Z",
          owner.userId,
        ),
      ),
    );
    await addSession(owner.userId, "expired", { expiresIn: -60_000, updatedAt: "2999-01-02T00:00:00.000Z" });
    const { sessions, total } = await (await call(owner.cookie, "/api/sessions")).json<SessionList>();
    expect(sessions).toHaveLength(100);
    expect(sessions[0]).toMatchObject({ id: current, current: true });
    expect(sessions.some((session) => session.id === "expired")).toBe(false);
    expect(total).toBe(102);
  });

  it("cannot sign out another account's session", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "editor");
    const [editorSession] = await sessionIds(editor.userId);
    expect((await call(owner.cookie, `/api/sessions/${editorSession}`, "DELETE")).status).toBe(404);
    expect(await sessionIds(editor.userId)).toEqual([editorSession]);
  });
});

describe("owner sign-outs", () => {
  it("signs a member out everywhere after a recent factor check", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "editor");
    await addSession(editor.userId, "editor-phone");

    expect((await call(editor.cookie, `/api/members/${owner.userId}/sign-out`, "POST")).status).toBe(403);
    expect((await call(owner.cookie, `/api/members/${owner.userId}/sign-out`, "POST")).status).toBe(409);
    expect((await call(owner.cookie, "/api/members/nobody/sign-out", "POST")).status).toBe(404);

    await staleProof(owner.userId);
    const stale = await call(owner.cookie, `/api/members/${editor.userId}/sign-out`, "POST");
    expect(stale.status).toBe(403);
    expect(await stale.json()).toMatchObject({ error: { code: "verification_required" } });
    expect(await sessionIds(editor.userId)).toHaveLength(2);
    await env.DB.prepare("UPDATE session_security SET verified_at=? WHERE user_id=?")
      .bind(Date.now(), owner.userId)
      .run();

    const signedOut = await call(owner.cookie, `/api/members/${editor.userId}/sign-out`, "POST");
    expect(await signedOut.json()).toEqual({ count: 2 });
    expect(await sessionIds(editor.userId)).toEqual([]);
    expect((await SELF.fetch(request(editor.cookie, "/api/me"))).status).toBe(401);
    expect((await SELF.fetch(request(owner.cookie, "/api/me"))).status).toBe(200);
    expect(await signOutEvents()).toEqual([
      expect.objectContaining({
        actor_type: "user",
        actor_id: owner.userId,
        target_id: editor.userId,
        metadata: { reason: "owner_member", count: 2 },
      }),
    ]);
  });

  it("rechecks the owner's role and proof when deleting, and reports an authorized request with nothing to delete", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "editor");
    const [ownerSession] = await sessionIds(owner.userId);
    const actor: SessionActor = {
      user: { id: owner.userId },
      session: { id: ownerSession! },
      workspace: { id: owner.workspaceId },
    };

    // The member's sessions are already gone: an authorized request deletes nothing and says so.
    await env.DB.prepare("DELETE FROM session WHERE userId=?").bind(editor.userId).run();
    expect(await signOutMember(env, actor, editor.userId)).toEqual({ count: 0 });
    await addSession(editor.userId, "editor-laptop");

    // The proof is fresh by the Worker's clock and has lapsed by SQLite's, as when it expires between the request's
    // check and the batch. It cannot expire between the batch's two statements and still pass: the check runs
    // after the delete, so a proof the delete refused is refused by the check too.
    const verifiedAt = Date.now() - 6 * 60_000;
    await env.DB.prepare("UPDATE session_security SET verified_at=? WHERE user_id=?")
      .bind(verifiedAt, owner.userId)
      .run();
    const clock = vi.spyOn(Date, "now").mockReturnValue(verifiedAt + 4 * 60_000);
    try {
      await expect(signOutMember(env, actor, editor.userId)).rejects.toMatchObject({
        status: 403,
        code: "verification_required",
      });
      await expect(signOutEveryoneElse(env, actor)).rejects.toMatchObject({
        status: 403,
        code: "verification_required",
      });
    } finally {
      clock.mockRestore();
    }
    expect(await sessionIds(editor.userId)).toEqual(["editor-laptop"]);

    // The owner is demoted after the request read their membership.
    await env.DB.prepare("UPDATE session_security SET verified_at=? WHERE user_id=?")
      .bind(Date.now(), owner.userId)
      .run();
    await env.DB.prepare("UPDATE workspace_members SET role='owner' WHERE user_id=?").bind(editor.userId).run();
    await env.DB.prepare("UPDATE workspace_members SET role='editor' WHERE user_id=?").bind(owner.userId).run();
    await expect(signOutMember(env, actor, editor.userId)).rejects.toMatchObject({
      status: 403,
      code: "owner_required",
    });
    await expect(signOutEveryoneElse(env, actor)).rejects.toMatchObject({ status: 403, code: "owner_required" });
    expect(await sessionIds(editor.userId)).toEqual(["editor-laptop"]);
    expect(await signOutEvents()).toEqual([]);
  });

  it("signs out everyone except the owner's current session", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "editor");
    const viewer = await invite(owner, "viewer");
    const [current] = await sessionIds(owner.userId);
    await addSession(owner.userId, "owner-laptop");

    expect((await call(editor.cookie, "/api/members/sign-out-everyone", "POST")).status).toBe(403);
    await staleProof(owner.userId);
    expect((await call(owner.cookie, "/api/members/sign-out-everyone", "POST")).status).toBe(403);
    expect(await sessionIds(viewer.userId)).toHaveLength(1);
    await env.DB.prepare("UPDATE session_security SET verified_at=? WHERE user_id=?")
      .bind(Date.now(), owner.userId)
      .run();

    const before = await revision(owner.workspaceId);
    const response = await call(owner.cookie, "/api/members/sign-out-everyone", "POST");
    expect(await response.json()).toEqual({ count: 3 });
    expect(await sessionIds(owner.userId)).toEqual([current]);
    expect(await sessionIds(editor.userId)).toEqual([]);
    expect(await sessionIds(viewer.userId)).toEqual([]);
    expect(await revision(owner.workspaceId)).toBeGreaterThan(before);
    expect((await SELF.fetch(request(owner.cookie, "/api/me"))).status).toBe(200);
    const events = await signOutEvents();
    expect(events.map((event) => [event.target_id, event.actor_id, event.metadata])).toEqual(
      expect.arrayContaining([
        [owner.userId, owner.userId, { reason: "owner_everyone", count: 1 }],
        [editor.userId, owner.userId, { reason: "owner_everyone", count: 1 }],
        [viewer.userId, owner.userId, { reason: "owner_everyone", count: 1 }],
      ]),
    );
    expect(events).toHaveLength(3);
  });
});
