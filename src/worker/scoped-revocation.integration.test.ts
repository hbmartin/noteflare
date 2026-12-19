import {
  abortAllDurableObjects,
  applyD1Migrations,
  createExecutionContext,
  env,
  reset,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { enrollAccount } from "../../tests/helpers/security";
import type { Page } from "../shared/types";
import type { ConnectionAuth } from "./document";
import { parseRoomRevocation } from "./realtime-fences";
import worker from "./index";
import { pageRevisionHighWater, runRestoreStep } from "../../tests/helpers/d1-restore";
import { flushRealtimeRevocations, realtimeAccessStatus } from "./realtime-access";

type Member = { cookie: string; userId: string; workspaceId: string; sessionId: string };
type Live = {
  socket: WebSocket;
  messages: Array<Record<string, unknown>>;
  closed: Promise<number>;
  code(): number | null;
};

function request(cookie: string, path: string, init: RequestInit = {}) {
  const headers = new Headers(init.headers);
  headers.set("cookie", cookie);
  headers.set("origin", "http://example.test");
  return new Request(`http://example.test${path}`, { ...init, headers });
}

async function identify(cookie: string): Promise<Member> {
  const me = await (
    await SELF.fetch(request(cookie, "/api/me"))
  ).json<{ user: { id: string }; workspace: { id: string } }>();
  const session = await env.DB.prepare("SELECT id FROM session WHERE userId=?")
    .bind(me.user.id)
    .first<{ id: string }>();
  return { cookie, userId: me.user.id, workspaceId: me.workspace.id, sessionId: session!.id };
}

async function bootstrap() {
  const response = await SELF.fetch("http://example.test/api/install/bootstrap", {
    method: "POST",
    headers: { origin: "http://example.test", "content-type": "application/json" },
    body: JSON.stringify({
      bootstrapToken: "worker-bootstrap-token",
      workspaceName: "Scoped revocation",
      name: "Owner",
      email: "scoped-owner@example.test",
      password: "password123",
    }),
  });
  expect(response.status).toBe(200);
  const owner = await identify(await enrollAccount(response));
  const pages = await (await SELF.fetch(request(owner.cookie, "/api/pages/tree"))).json<{ pages: Page[] }>();
  return { ...owner, pageId: pages.pages[0]!.id };
}

async function invite(owner: Member, suffix: string, role = "editor") {
  const created = await SELF.fetch(
    request(owner.cookie, "/api/invites", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role }),
    }),
  );
  const token = (await created.json<{ invite: { token: string } }>()).invite.token;
  const accepted = await SELF.fetch("http://example.test/api/invites/accept", {
    method: "POST",
    headers: { origin: "http://example.test", "content-type": "application/json" },
    body: JSON.stringify({ token, name: suffix, email: `scoped-${suffix}@example.test`, password: "password123" }),
  });
  expect(accepted.status).toBe(200);
  return identify(await enrollAccount(accepted, token));
}

function watch(socket: WebSocket): Live {
  const messages: Array<Record<string, unknown>> = [];
  let code: number | null = null;
  const closed = new Promise<number>((resolve) =>
    socket.addEventListener(
      "close",
      (event) => {
        code = event.code;
        resolve(event.code);
      },
      { once: true },
    ),
  );
  socket.addEventListener("message", (event) => {
    if (typeof event.data !== "string") return;
    if (event.data.startsWith("__YPS:")) messages.push(JSON.parse(event.data.slice(6)) as Record<string, unknown>);
    else if (event.data.startsWith("{")) messages.push(JSON.parse(event.data) as Record<string, unknown>);
  });
  socket.accept();
  return { socket, messages, closed, code: () => code };
}

async function open(member: Member, path: string) {
  const response = await SELF.fetch(request(member.cookie, path, { headers: { Upgrade: "websocket" } }));
  expect(response.status).toBe(101);
  return watch(response.webSocket!);
}

/** Connects straight to a room with a grant the handshake issued earlier. */
async function connectWithGrant(
  room: { kind: "document" | "workspace-events"; name: string },
  grant: { userId: string; sessionId?: string; generation: number },
) {
  const stub = room.kind === "document" ? env.DOCUMENT.getByName(room.name) : env.WORKSPACE_EVENTS.getByName(room.name);
  const headers = new Headers({
    Upgrade: "websocket",
    "x-partykit-room": room.name,
    "x-notes-user-id": grant.userId,
    "x-notes-role": "editor",
    "x-notes-expires-at": String(Date.now() + 60_000),
    "x-notes-auth-generation": String(grant.generation),
  });
  if (grant.sessionId) headers.set("x-notes-session-id", grant.sessionId);
  const response = await stub.fetch(new Request(`http://example.test/parties/${room.kind}/${room.name}`, { headers }));
  expect(response.status).toBe(101);
  return watch(response.webSocket!);
}

async function until(predicate: () => boolean, timeout = 3_000) {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for the socket.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** Resolves with the close code, or null once the room has spoken to an accepted socket. */
async function outcome(live: Live) {
  await Promise.race([live.closed, until(() => live.messages.length > 0 || live.code() !== null)]);
  return live.code();
}

const lockMessages = (live: Live) =>
  live.messages.filter((message) => message.type === "page-lock").map((message) => message.locked);

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});
afterEach(async () => {
  await abortAllDurableObjects();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM install_state"),
    // FTS rows have no foreign-key cascade from pages.
    env.DB.prepare("DELETE FROM page_search_v2"),
    env.DB.prepare("DELETE FROM workspaces"),
    env.DB.prepare("DELETE FROM verification"),
    env.DB.prepare("DELETE FROM user"),
  ]);
});

describe("scoped realtime revocation", () => {
  it("signing out another device leaves this device connected", async () => {
    const owner = await bootstrap();
    const document = await open(owner, `/parties/document/${owner.pageId}~1`);
    const events = await open(owner, `/parties/workspace-events/${owner.workspaceId}`);
    await Promise.all([outcome(document), outcome(events)]);
    await env.DB.prepare(
      "INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES('laptop',?,'laptop-token',?,?,?)",
    )
      .bind(
        new Date(Date.now() + 86_400_000).toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
        owner.userId,
      )
      .run();
    const before = await realtimeAccessStatus(env, owner.workspaceId);
    const response = await SELF.fetch(request(owner.cookie, "/api/sessions/laptop", { method: "DELETE" }));
    expect(response.status).toBe(200);
    expect(response.headers.get("X-Notes-Realtime-Status")).toBe("complete");
    const after = await realtimeAccessStatus(env, owner.workspaceId);
    expect(after.revision).toBe(before.revision + 1);
    expect(
      await env.DB.prepare(
        "SELECT scope,user_id,revision FROM realtime_revocation_scopes WHERE workspace_id=? AND subject='laptop'",
      )
        .bind(owner.workspaceId)
        .first(),
    ).toEqual({ scope: "session", user_id: owner.userId, revision: after.revision });
    expect([document.code(), events.code()]).toEqual([null, null]);
    expect([document.socket.readyState, events.socket.readyState]).toEqual([WebSocket.OPEN, WebSocket.OPEN]);
  });

  it("ending a session closes only that session's sockets", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "bystander");
    const sockets = [
      await open(owner, `/parties/document/${owner.pageId}~1`),
      await open(owner, `/parties/workspace-events/${owner.workspaceId}`),
      await open(editor, `/parties/document/${owner.pageId}~1`),
      await open(editor, `/parties/workspace-events/${owner.workspaceId}`),
    ];
    await Promise.all(sockets.map(outcome));
    await env.DB.prepare("DELETE FROM session WHERE id=?").bind(owner.sessionId).run();
    expect(await flushRealtimeRevocations(env, owner.workspaceId)).toBe(true);
    expect(await Promise.all(sockets.slice(0, 2).map((live) => live.closed))).toEqual([4403, 4403]);
    expect(sockets.slice(2).map((live) => live.code())).toEqual([null, null]);
  });

  it("a space grant refreshes only that member's event socket", async () => {
    const owner = await bootstrap();
    const granted = await invite(owner, "granted");
    const bystander = await invite(owner, "bystander");
    const created = await SELF.fetch(
      request(owner.cookie, "/api/spaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Private plans", visibility: "private" }),
      }),
    );
    expect(created.status).toBe(201);
    const space = (await created.json<{ space: { id: string } }>()).space;
    const events = `/parties/workspace-events/${owner.workspaceId}`;
    const refreshed = (live: Live) => live.messages.some((message) => message.type === "workspace-invalidated");

    for (const change of [
      { method: "PUT", body: JSON.stringify({ role: "editor" }) },
      { method: "DELETE", body: undefined },
    ]) {
      const grantedSocket = await open(granted, events);
      const bystanderSocket = await open(bystander, events);
      const ownerSocket = await open(owner, events);
      await Promise.all([grantedSocket, bystanderSocket, ownerSocket].map(outcome));
      const response = await SELF.fetch(
        request(owner.cookie, `/api/spaces/${space.id}/members/${granted.userId}`, {
          method: change.method,
          ...(change.body ? { headers: { "content-type": "application/json" }, body: change.body } : {}),
        }),
      );
      expect(response.status).toBe(200);
      await until(() => refreshed(grantedSocket) && grantedSocket.code() !== null);
      // The workspace-wide refresh used to close every event socket with 1012.
      for (const live of [bystanderSocket, ownerSocket]) {
        expect(live.code()).toBeNull();
        expect(refreshed(live)).toBe(false);
        live.socket.close();
      }
    }
  });

  it("deleting a space grant that does not exist refreshes no one", async () => {
    const owner = await bootstrap();
    const member = await invite(owner, "ungranted");
    const created = await SELF.fetch(
      request(owner.cookie, "/api/spaces", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "Unshared plans", visibility: "private" }),
      }),
    );
    const space = (await created.json<{ space: { id: string } }>()).space;
    const socket = await open(member, `/parties/workspace-events/${owner.workspaceId}`);
    await outcome(socket);
    // Waiting on the execution context covers the background refresh each request may send.
    const change = async (userId: string, init: RequestInit) => {
      const context = createExecutionContext();
      const response = await worker.fetch!(
        request(owner.cookie, `/api/spaces/${space.id}/members/${userId}`, init),
        env,
        context,
      );
      await waitOnExecutionContext(context);
      expect(response.status).toBe(200);
    };
    await change(member.userId, { method: "DELETE" });
    await change("no-such-user", { method: "DELETE" });
    expect(socket.code()).toBeNull();
    // A real grant still refreshes the member, once.
    await change(member.userId, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ role: "viewer" }),
    });
    await until(() => socket.messages.some((message) => message.type === "workspace-invalidated"));
    const positions = await runInDurableObject(env.WORKSPACE_EVENTS.getByName(owner.workspaceId), (_room, state) =>
      state.storage.sql
        .exec<{ user_id: string; seq: number }>("SELECT user_id, seq FROM workspace_private_event_positions")
        .toArray(),
    );
    expect(positions).toEqual([{ user_id: member.userId, seq: 1 }]);
  });

  it("the post-restore step moves open tabs and rooms past what they kept from discarded history", async () => {
    const owner = await bootstrap();
    const room = `${owner.pageId}~1`;
    const read = async () =>
      (await (await SELF.fetch(request(owner.cookie, `/api/pages/${owner.pageId}`))).json<{ page: Page }>()).page;
    const notices = (live: Live) =>
      live.messages
        .filter((message) => message.type === "page-lock")
        .map((message) => ({ locked: message.locked, revision: message.revision }));
    const restorePoint = await read();
    const accessAtRestorePoint = await env.DB.prepare(
      "SELECT revision,completed_revision,workspace_revision FROM realtime_revocations WHERE workspace_id=?",
    )
      .bind(owner.workspaceId)
      .first<{ revision: number; completed_revision: number; workspace_revision: number }>();
    const locking = await SELF.fetch(
      request(owner.cookie, `/api/pages/${owner.pageId}/lock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ locked: true, revision: restorePoint.revision }),
      }),
    );
    expect(locking.status).toBe(200);
    expect(await flushRealtimeRevocations(env, owner.workspaceId)).toBe(true);
    // An open tab holds the lock, at a revision from history the restore will discard.
    const discarded = (await locking.json<{ page: Page }>()).page;
    const before = await open(owner, `/parties/document/${room}`);
    await outcome(before);
    expect(notices(before)).toEqual([{ locked: true, revision: discarded.revision }]);

    // The operator records D1's highest page revision. D1 is then restored to before the lock, live-access revisions
    // included. The room keeps the lock and revision it read, and the workspace coordinator the live-access revision
    // the lock reached.
    const floor = await pageRevisionHighWater();
    await env.DB.batch([
      env.DB.prepare("UPDATE pages SET locked_at=NULL,locked_by=NULL,revision=? WHERE id=?").bind(
        restorePoint.revision,
        owner.pageId,
      ),
      accessAtRestorePoint
        ? env.DB.prepare(
            "UPDATE realtime_revocations SET revision=?,completed_revision=?,workspace_revision=? WHERE workspace_id=?",
          ).bind(
            accessAtRestorePoint.revision,
            accessAtRestorePoint.completed_revision,
            accessAtRestorePoint.workspace_revision,
            owner.workspaceId,
          )
        : env.DB.prepare("DELETE FROM realtime_revocations WHERE workspace_id=?").bind(owner.workspaceId),
      env.DB.prepare("DELETE FROM realtime_revocation_scopes WHERE workspace_id=? AND revision>?").bind(
        owner.workspaceId,
        accessAtRestorePoint?.revision ?? 0,
      ),
    ]);
    // Until D1 passes what the coordinator remembers, every new connection is refused.
    const refused = await SELF.fetch(
      request(owner.cookie, `/parties/document/${room}`, { headers: { Upgrade: "websocket" } }),
    );
    expect(refused.status).toBe(503);
    expect((await refused.json<{ error: { code: string } }>()).error.code).toBe("realtime_revocation_pending");

    // The runbook's file, then delivered by maintenance.
    await runRestoreStep(floor);
    expect(await flushRealtimeRevocations(env, owner.workspaceId)).toBe(true);
    expect(await before.closed).toBe(4403);

    // The tab reconnects. The room and page metadata both report the restored unlock at a revision above the one
    // the tab kept, so the tab takes it.
    const restored = await read();
    expect(restored.lock ?? null).toBeNull();
    expect(restored.revision).toBeGreaterThan(discarded.revision);
    const after = await open(owner, `/parties/document/${room}`);
    expect(await outcome(after)).toBeNull();
    expect(notices(after)).toEqual([{ locked: false, revision: restored.revision }]);
    after.socket.close();
  });

  it("the post-restore step lifts page revisions above any seen, across restores from older backups", async () => {
    const owner = await bootstrap();
    const read = async () =>
      (await (await SELF.fetch(request(owner.cookie, `/api/pages/${owner.pageId}`))).json<{ page: Page }>()).page;
    const original = await read();
    const restoreStep = async (floor: number | "current" = "current") => {
      // Real restores are minutes apart; this keeps each run at least a few milliseconds after the last change.
      await new Promise((resolve) => setTimeout(resolve, 5));
      await runRestoreStep(floor);
      return (await read()).revision;
    };
    // Two restores, each followed by a change that open tabs see.
    const seen: number[] = [];
    for (const locked of [true, false]) {
      const revision = await restoreStep();
      const response = await SELF.fetch(
        request(owner.cookie, `/api/pages/${owner.pageId}/lock`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ locked, revision }),
        }),
      );
      expect(response.status).toBe(200);
      seen.push((await response.json<{ page: Page }>()).page.revision);
      expect(await flushRealtimeRevocations(env, owner.workspaceId)).toBe(true);
    }
    // A restore from the original backup brings back its revision, from before either run.
    const floor = await pageRevisionHighWater();
    await env.DB.prepare("UPDATE pages SET locked_at=NULL,locked_by=NULL,revision=? WHERE id=?")
      .bind(original.revision, owner.pageId)
      .run();
    expect(await restoreStep(floor)).toBeGreaterThan(Math.max(...seen));
  });

  it("the post-restore step lifts page revisions above history from runs that added the clock", async () => {
    const owner = await bootstrap();
    // Earlier runs added the clock to revisions. The backup is from after one such run, and history discarded by
    // the restore from after another.
    const backup = Date.now() * 2 + 5;
    const discarded = Date.now() * 3 + 9;
    await env.DB.prepare("UPDATE pages SET revision=? WHERE id=?").bind(discarded, owner.pageId).run();
    const floor = await pageRevisionHighWater();
    expect(floor).toBe(discarded);
    await env.DB.prepare("UPDATE pages SET revision=? WHERE id=?").bind(backup, owner.pageId).run();

    await runRestoreStep(floor);
    const restored = await env.DB.prepare("SELECT revision FROM pages WHERE id=?")
      .bind(owner.pageId)
      .first<{ revision: number }>();
    expect(restored!.revision).toBeGreaterThan(discarded);
  });

  it("the post-restore step changes nothing unless the high-water mark was recorded", async () => {
    await bootstrap();
    const state = async () => ({
      pages: (await env.DB.prepare("SELECT id,revision FROM pages ORDER BY id").all()).results,
      access: (await env.DB.prepare("SELECT * FROM realtime_revocations ORDER BY workspace_id").all()).results,
    });
    const before = await state();
    await expect(runRestoreStep(null)).rejects.toThrow(/restore_revision_floor/);
    await env.DB.prepare("CREATE TABLE restore_revision_floor(revision INTEGER NOT NULL)").run();
    await expect(runRestoreStep(null)).rejects.toThrow(/NOT NULL/);
    expect(await state()).toEqual(before);
  });

  it("the post-restore step moves a current document index with its page, and leaves tables and stale indexes", async () => {
    const owner = await bootstrap();
    const create = async () => {
      const response = await SELF.fetch(
        request(owner.cookie, "/api/pages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ kind: "document" }),
        }),
      );
      expect(response.status).toBe(201);
      return (await response.json<{ page: Page }>()).page.id;
    };
    const stale = await create();
    const table = await create();
    await env.DB.prepare("UPDATE pages SET kind='table' WHERE id=?").bind(table).run();
    // The document's index is current, the other document's was built before a later change, and the table's is at
    // the table's own revision.
    await env.DB.prepare(
      `INSERT INTO semantic_documents(page_id,workspace_id,space_id,generation,content_epoch,revision,sequence,
         table_generation,model_version,content_hash,indexed_at)
       SELECT id,workspace_id,space_id,1,content_epoch,
         CASE id WHEN ? THEN revision WHEN ? THEN revision-1 ELSE 7 END,0,0,'model','hash',0
       FROM pages WHERE id IN (?,?,?)`,
    )
      .bind(owner.pageId, stale, owner.pageId, stale, table)
      .run();
    const indexes = async () =>
      Object.fromEntries(
        (
          await env.DB.prepare("SELECT page_id,revision FROM semantic_documents WHERE page_id IN (?,?,?)")
            .bind(owner.pageId, stale, table)
            .all<{ page_id: string; revision: number }>()
        ).results.map((row) => [row.page_id, row.revision]),
      );
    const before = await indexes();

    await runRestoreStep();
    const page = await env.DB.prepare("SELECT revision FROM pages WHERE id=?")
      .bind(owner.pageId)
      .first<{ revision: number }>();
    expect(await indexes()).toEqual({ [owner.pageId]: page!.revision, [stale]: before[stale], [table]: 7 });
  });

  it("the post-restore step leaves semantic search state as it found it", async () => {
    const owner = await bootstrap();
    const created = await SELF.fetch(
      request(owner.cookie, "/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "document" }),
      }),
    );
    expect(created.status).toBe(201);
    const unindexed = (await created.json<{ page: Page }>()).page;
    // One page is indexed and searchable; the other has no semantic state at all.
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO semantic_dirty(page_id,workspace_id,generation,updated_at,pending) VALUES(?,?,5,123,0)
         ON CONFLICT(page_id) DO UPDATE SET generation=5,updated_at=123,pending=0`,
      ).bind(owner.pageId, owner.workspaceId),
      env.DB.prepare("DELETE FROM semantic_dirty WHERE page_id=?").bind(unindexed.id),
    ]);
    const semanticState = async () =>
      (
        await env.DB.prepare(
          "SELECT page_id,workspace_id,generation,updated_at,pending FROM semantic_dirty WHERE workspace_id=? ORDER BY page_id",
        )
          .bind(owner.workspaceId)
          .all()
      ).results;
    const pageRevisions = async () =>
      (
        await env.DB.prepare("SELECT revision FROM pages WHERE id IN (?,?) ORDER BY id")
          .bind(owner.pageId, unindexed.id)
          .all<{ revision: number }>()
      ).results.map((row) => row.revision);
    const before = await semanticState();
    const revisionsBefore = await pageRevisions();

    await runRestoreStep();
    expect(await semanticState()).toEqual(before);
    const revisionsAfter = await pageRevisions();
    expect(revisionsAfter[0]).toBeGreaterThan(revisionsBefore[0]!);
    expect(revisionsAfter[1]).toBeGreaterThan(revisionsBefore[1]!);
    expect(await env.DB.prepare("SELECT 1 FROM sqlite_master WHERE name='restore_semantic_dirty'").first()).toBeNull();
  });

  it("a role change closes only that member's document, event, and table sockets", async () => {
    const owner = await bootstrap();
    const demoted = await invite(owner, "demoted");
    const bystander = await invite(owner, "unaffected");
    const created = await SELF.fetch(
      request(owner.cookie, "/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ kind: "table", title: "Scoped table" }),
      }),
    );
    const table = (await created.json<{ page: Page }>()).page;
    expect((await SELF.fetch(request(owner.cookie, `/api/tables/${table.id}/authority`, { method: "POST" }))).ok).toBe(
      true,
    );
    const paths = [
      `/parties/document/${owner.pageId}~1`,
      `/parties/workspace-events/${owner.workspaceId}`,
      `/api/tables/${table.id}/socket`,
    ];
    const demotedSockets = await Promise.all(paths.map((path) => open(demoted, path)));
    const bystanderSockets = await Promise.all(paths.map((path) => open(bystander, path)));
    const ownerSockets = await Promise.all(paths.map((path) => open(owner, path)));
    const changed = await SELF.fetch(
      request(owner.cookie, `/api/members/${demoted.userId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: "viewer" }),
      }),
    );
    expect(changed.status).toBe(200);
    expect(changed.headers.get("X-Notes-Realtime-Status")).toBe("complete");
    expect(await Promise.all(demotedSockets.map((live) => live.closed))).toEqual([4403, 4403, 4403]);
    expect([...bystanderSockets, ...ownerSockets].map((live) => live.code())).toEqual(Array(6).fill(null));
    // The table rechecks the durable fence on every message; an unrelated member's change does not fail it.
    const tableSocket = bystanderSockets[2]!;
    const heard = tableSocket.messages.length;
    tableSocket.socket.send("ping");
    await until(() => tableSocket.messages.length > heard || tableSocket.code() !== null);
    expect(tableSocket.code()).toBeNull();
  });

  it("admits a grant issued before an unrelated revocation and refuses one for the revoked member", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "revoked");
    // A live socket registers the room with the coordinator.
    await outcome(await open(owner, `/parties/document/${owner.pageId}~1`));
    const issued = (await realtimeAccessStatus(env, owner.workspaceId)).revision;
    const removed = await SELF.fetch(request(owner.cookie, `/api/members/${editor.userId}`, { method: "DELETE" }));
    expect(removed.status).toBe(200);
    expect((await realtimeAccessStatus(env, owner.workspaceId)).revision).toBeGreaterThan(issued);
    for (const room of [
      { kind: "document" as const, name: `${owner.pageId}~1` },
      { kind: "workspace-events" as const, name: owner.workspaceId },
    ]) {
      const late = await connectWithGrant(room, {
        userId: owner.userId,
        sessionId: owner.sessionId,
        generation: issued,
      });
      expect(await outcome(late)).toBeNull();
      const revoked = await connectWithGrant(room, {
        userId: editor.userId,
        sessionId: editor.sessionId,
        generation: issued,
      });
      expect(await outcome(revoked)).toBe(4403);
    }
  });

  it("keeps fences across a room restart", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "restart");
    await outcome(await open(owner, `/parties/document/${owner.pageId}~1`));
    const issued = (await realtimeAccessStatus(env, owner.workspaceId)).revision;
    await env.DB.prepare("DELETE FROM session WHERE id=?").bind(editor.sessionId).run();
    expect(await flushRealtimeRevocations(env, owner.workspaceId)).toBe(true);
    // Hibernation and eviction keep storage but drop memory.
    await abortAllDurableObjects();
    const room = { kind: "document" as const, name: `${owner.pageId}~1` };
    expect(
      await outcome(
        await connectWithGrant(room, { userId: editor.userId, sessionId: editor.sessionId, generation: issued }),
      ),
    ).toBe(4403);
    expect(
      await outcome(
        await connectWithGrant(room, { userId: owner.userId, sessionId: owner.sessionId, generation: issued }),
      ),
    ).toBeNull();
  });

  it("applies a revocation whose fanout was missed with the next one", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "missed");
    const editorSocket = await open(editor, `/parties/document/${owner.pageId}~1`);
    const ownerSocket = await open(owner, `/parties/document/${owner.pageId}~1`);
    await Promise.all([outcome(editorSocket), outcome(ownerSocket)]);
    // The trigger records the scope, but no request reconciles it.
    await env.DB.prepare("DELETE FROM session WHERE id=?").bind(editor.sessionId).run();
    expect((await realtimeAccessStatus(env, owner.workspaceId)).complete).toBe(false);
    expect(editorSocket.code()).toBeNull();
    await env.DB.prepare(
      "INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES('tablet',?,'tablet-token',?,?,?)",
    )
      .bind(
        new Date(Date.now() + 86_400_000).toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
        owner.userId,
      )
      .run();
    expect((await SELF.fetch(request(owner.cookie, "/api/sessions/tablet", { method: "DELETE" }))).status).toBe(200);
    expect(await editorSocket.closed).toBe(4403);
    expect(ownerSocket.code()).toBeNull();
    expect((await realtimeAccessStatus(env, owner.workspaceId)).complete).toBe(true);
  });

  it("fences a grant without a recorded session when any of its user's sessions ends", async () => {
    const owner = await bootstrap();
    await outcome(await open(owner, `/parties/document/${owner.pageId}~1`));
    const issued = (await realtimeAccessStatus(env, owner.workspaceId)).revision;
    const room = { kind: "document" as const, name: `${owner.pageId}~1` };
    const legacy = await connectWithGrant(room, { userId: owner.userId, generation: issued });
    const current = await connectWithGrant(room, {
      userId: owner.userId,
      sessionId: owner.sessionId,
      generation: issued,
    });
    await Promise.all([outcome(legacy), outcome(current)]);
    await env.DB.prepare(
      "INSERT INTO session(id,expiresAt,token,createdAt,updatedAt,userId) VALUES('phone',?,'phone-token',?,?,?)",
    )
      .bind(
        new Date(Date.now() + 86_400_000).toISOString(),
        new Date().toISOString(),
        new Date().toISOString(),
        owner.userId,
      )
      .run();
    expect((await SELF.fetch(request(owner.cookie, "/api/sessions/phone", { method: "DELETE" }))).status).toBe(200);
    expect(await legacy.closed).toBe(4403);
    expect(current.code()).toBeNull();
  });

  it("switches open editors to read-only and back when a page is locked, without reconnecting", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "locked-out");
    const room = `${owner.pageId}~1`;
    const editorSocket = await open(editor, `/parties/document/${room}`);
    const ownerSocket = await open(owner, `/parties/document/${room}`);
    await Promise.all([outcome(editorSocket), outcome(ownerSocket)]);
    const readOnly = () =>
      runInDurableObject(env.DOCUMENT.getByName(room), async (instance) =>
        [...instance.getConnections<ConnectionAuth>()].map((connection) => instance.isReadOnly(connection)),
      );
    expect(await readOnly()).toEqual([false, false]);
    expect(lockMessages(editorSocket)).toEqual([false]);
    const page = await (await SELF.fetch(request(owner.cookie, `/api/pages/${owner.pageId}`))).json<{ page: Page }>();
    const lock = async (locked: boolean, revision: number) => {
      const response = await SELF.fetch(
        request(owner.cookie, `/api/pages/${owner.pageId}/lock`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ locked, revision }),
        }),
      );
      expect(response.status).toBe(200);
      return (await response.json<{ page: Page }>()).page;
    };
    const locked = await lock(true, page.page.revision);
    await until(() => lockMessages(editorSocket).length === 2);
    expect(lockMessages(editorSocket)).toEqual([false, true]);
    expect(await readOnly()).toEqual([true, true]);
    const joined = await open(editor, `/parties/document/${room}`);
    await outcome(joined);
    expect(lockMessages(joined)).toEqual([true]);
    const unlocked = await lock(false, locked.revision);
    await until(() => lockMessages(editorSocket).length === 3);
    expect(lockMessages(editorSocket)).toEqual([false, true, false]);
    expect(await readOnly()).toEqual([false, false, false]);
    // Each notice names the page revision the room read the lock at, so a browser can tell it from newer metadata.
    const notices = (live: Live) =>
      live.messages
        .filter((message) => message.type === "page-lock")
        .map((message) => ({ locked: message.locked, revision: message.revision }));
    expect(notices(editorSocket)).toEqual([
      { locked: false, revision: page.page.revision },
      { locked: true, revision: locked.revision },
      { locked: false, revision: unlocked.revision },
    ]);
    expect(notices(joined)).toEqual([
      { locked: true, revision: locked.revision },
      { locked: false, revision: unlocked.revision },
    ]);
    expect([editorSocket.code(), ownerSocket.code(), joined.code()]).toEqual([null, null, null]);
  });

  it("validates room revocation bodies", () => {
    expect(parseRoomRevocation({ generation: 3 })).toEqual({ generation: 3, subjects: [] });
    expect(
      parseRoomRevocation({
        generation: 3,
        subjects: [{ scope: "session", subject: "abc", userId: "user-1", generation: 4 }],
      }),
    ).toEqual({ generation: 3, subjects: [{ scope: "session", subject: "abc", userId: "user-1", generation: 4 }] });
    for (const invalid of [
      null,
      { generation: -1 },
      { generation: 1, subjects: [{ scope: "team", subject: "a", userId: null, generation: 1 }] },
      { generation: 1, subjects: [{ scope: "user", subject: "a b", userId: null, generation: 1 }] },
      { generation: 1, subjects: [{ scope: "user", subject: "a", userId: null, generation: 1.5 }] },
      {
        generation: 1,
        subjects: Array.from({ length: 501 }, () => ({ scope: "user", subject: "a", userId: null, generation: 1 })),
      },
    ])
      expect(parseRoomRevocation(invalid)).toBeNull();
  });
});

describe("0126 scoped realtime revocations", () => {
  it("treats every earlier revision as workspace-wide and records scopes from then on", async () => {
    await reset();
    await applyD1Migrations(
      env.DB,
      env.TEST_MIGRATIONS!.filter((migration) => migration.name < "0126"),
    );
    await env.DB.batch([
      env.DB.prepare("INSERT INTO workspaces(id,name,created_at) VALUES('workspace','Workspace',1)"),
      env.DB.prepare(
        "INSERT INTO realtime_revocations(workspace_id,revision,completed_revision) VALUES('workspace',7,6)",
      ),
    ]);
    await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
    expect(
      await env.DB.prepare(
        "SELECT revision,workspace_revision,completed_revision FROM realtime_revocations WHERE workspace_id='workspace'",
      ).first(),
    ).toEqual({ revision: 7, workspace_revision: 7, completed_revision: 6 });
  });

  it("records who each change affects", async () => {
    const owner = await bootstrap();
    const editor = await invite(owner, "triggers");
    const state = () =>
      env.DB.prepare("SELECT revision,workspace_revision FROM realtime_revocations WHERE workspace_id=?")
        .bind(owner.workspaceId)
        .first<{ revision: number; workspace_revision: number }>();
    const scope = (subject: string) =>
      env.DB.prepare("SELECT scope,revision FROM realtime_revocation_scopes WHERE workspace_id=? AND subject=?")
        .bind(owner.workspaceId, subject)
        .first<{ scope: string; revision: number }>();
    const start = (await state())!;
    await env.DB.prepare("UPDATE workspace_members SET role='viewer' WHERE user_id=?").bind(editor.userId).run();
    expect(await state()).toEqual({ revision: start.revision + 1, workspace_revision: start.workspace_revision });
    expect(await scope(editor.userId)).toEqual({ scope: "user", revision: start.revision + 1 });
    await env.DB.prepare("UPDATE pages SET locked_at=1 WHERE id=?").bind(owner.pageId).run();
    expect(await scope(owner.pageId)).toEqual({ scope: "page", revision: start.revision + 2 });
    await env.DB.prepare("DELETE FROM session WHERE id=?").bind(editor.sessionId).run();
    expect(await scope(editor.sessionId)).toEqual({ scope: "session", revision: start.revision + 3 });
    expect((await state())!.workspace_revision).toBe(start.workspace_revision);
    await env.DB.prepare(
      "UPDATE spaces SET visibility=CASE visibility WHEN 'workspace' THEN 'private' ELSE 'workspace' END WHERE workspace_id=?",
    )
      .bind(owner.workspaceId)
      .run();
    const after = (await state())!;
    expect(after.workspace_revision).toBe(after.revision);
  });
});
