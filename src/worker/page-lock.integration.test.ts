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
import * as Y from "yjs";
import { enrollAccount } from "../../tests/helpers/security";
import type { Page } from "../shared/types";
import type { ConnectionAuth } from "./document";
import type { Env } from "./env";
import worker from "./index";

const ORIGIN = "http://example.test";
const auditing: Env = { ...env, AUDIT_ENABLED: "true" as const };

function request(cookie: string, path: string, method = "GET", body?: unknown, headers: Record<string, string> = {}) {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: {
      cookie,
      origin: ORIGIN,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function call(cookie: string, path: string, method = "GET", body?: unknown, bindings: Env = env) {
  const context = createExecutionContext();
  const response = await worker.fetch!(request(cookie, path, method, body), bindings, context);
  await waitOnExecutionContext(context);
  return response;
}

async function bootstrap() {
  const response = await SELF.fetch(`${ORIGIN}/api/install/bootstrap`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({
      bootstrapToken: "worker-bootstrap-token",
      workspaceName: "Lock Test",
      name: "Owner",
      email: "owner@example.test",
      password: "password123",
    }),
  });
  expect(response.status).toBe(200);
  const cookie = await enrollAccount(response);
  const me = await (await call(cookie, "/api/me")).json<{ user: { id: string }; workspace: { id: string } }>();
  return { cookie, userId: me.user.id, workspaceId: me.workspace.id };
}

async function createPage(cookie: string, kind: Page["kind"] = "document", parentId: string | null = null) {
  const response = await call(cookie, "/api/pages", "POST", { kind, parentId });
  expect(response.status).toBe(201);
  return (await response.json<{ page: Page }>()).page;
}

async function lock(cookie: string, page: Pick<Page, "id" | "revision">, locked: boolean, bindings: Env = env) {
  return call(cookie, `/api/pages/${page.id}/lock`, "POST", { locked, revision: page.revision }, bindings);
}

async function lockedPage(cookie: string, kind: Page["kind"] = "document") {
  const page = await createPage(cookie, kind);
  const response = await lock(cookie, page, true);
  expect(response.status).toBe(200);
  return (await response.json<{ page: Page }>()).page;
}

// y-protocols sync framing: message type 0, then the sync type (1 step 2, 2 update), then a length-prefixed payload.
function syncMessage(type: 1 | 2, payload: Uint8Array) {
  const length: number[] = [];
  let size = payload.length;
  while (size > 127) {
    length.push((size & 127) | 128);
    size >>>= 7;
  }
  length.push(size);
  return new Uint8Array([0, type, ...length, ...payload]).buffer;
}

function stateVectorOfStep1(message: Uint8Array) {
  let offset = 2,
    size = 0,
    shift = 0;
  for (;;) {
    const byte = message[offset++]!;
    size |= (byte & 127) << shift;
    shift += 7;
    if (byte < 128) break;
  }
  return message.slice(offset, offset + size);
}

async function eventually<T>(read: () => T | undefined, timeout = 5_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("Timed out waiting for the room.");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const errorCode = async (response: Response) => (await response.json<{ error: { code: string } }>()).error.code;

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

afterEach(async () => {
  // Evict live rooms before clearing their installation. A storage reset
  // alone can leave the previous owner visible to the next bootstrap.
  await abortAllDurableObjects();
  await env.DB.batch([env.DB.prepare("DELETE FROM workspaces"), env.DB.prepare("DELETE FROM user")]);
  await reset();
});

describe("page lock", () => {
  it("locks and unlocks a page, fencing realtime grants and auditing each change", async () => {
    const { cookie, userId, workspaceId } = await bootstrap();
    const page = await createPage(cookie);
    const fence = () =>
      env.DB.prepare("SELECT coalesce(max(revision),0) revision FROM realtime_revocations WHERE workspace_id=?")
        .bind(workspaceId)
        .first<number>("revision");
    const before = await fence();

    const locking = await lock(cookie, page, true, auditing);
    expect(locking.status).toBe(200);
    const locked = (await locking.json<{ page: Page }>()).page;
    expect(locked.lock).toEqual({ at: expect.any(Number), by: userId });
    expect(locked.revision).toBe(page.revision + 1);
    expect(await fence()).toBe((before ?? 0) + 1);

    // Repeating the current state is a no-op and needs no revision.
    const repeated = await call(cookie, `/api/pages/${page.id}/lock`, "POST", { locked: true });
    expect(repeated.status).toBe(200);
    expect((await repeated.json<{ page: Page }>()).page).toMatchObject({
      revision: locked.revision,
      lock: locked.lock,
    });

    expect(await errorCode(await lock(cookie, page, false))).toBe("stale_revision");
    expect(await errorCode(await call(cookie, `/api/pages/${page.id}/lock`, "POST", { locked: "yes" }))).toBe(
      "invalid_input",
    );

    const unlocking = await lock(cookie, locked, false, auditing);
    expect(unlocking.status).toBe(200);
    expect((await unlocking.json<{ page: Page }>()).page.lock).toBeNull();
    expect(await fence()).toBe((before ?? 0) + 2);
    const audit = await env.DB.prepare(
      "SELECT action,actor_id,target_id FROM audit_events WHERE target_type='page' AND action LIKE 'page.%lock' ORDER BY committed_at,action",
    ).all<{ action: string; actor_id: string; target_id: string }>();
    expect(audit.results).toEqual([
      { action: "page.lock", actor_id: userId, target_id: page.id },
      { action: "page.unlock", actor_id: userId, target_id: page.id },
    ]);
    const tree = await (await call(cookie, "/api/pages/tree")).json<{ pages: Page[] }>();
    expect(tree.pages.find((candidate) => candidate.id === page.id)?.lock).toBeNull();
  });

  it("keeps a locked page's content read-only while its structure stays editable", async () => {
    const { cookie } = await bootstrap();
    const page = await lockedPage(cookie);
    const tree = await (await call(cookie, "/api/pages/tree")).json<{ pages: Page[] }>();
    expect(tree.pages.find((candidate) => candidate.id === page.id)?.lock).toEqual(page.lock);

    const rename = await call(cookie, `/api/pages/${page.id}`, "PATCH", { title: "Renamed", revision: page.revision });
    expect(rename.status).toBe(409);
    expect(await errorCode(rename)).toBe("page_locked");
    expect(
      await errorCode(await call(cookie, `/api/pages/${page.id}`, "PATCH", { icon: "📌", revision: page.revision })),
    ).toBe("page_locked");
    expect(await errorCode(await call(cookie, `/api/pages/${page.id}/cover`, "PATCH", { attachmentId: null }))).toBe(
      "page_locked",
    );
    expect(
      await errorCode(await call(cookie, `/api/pages/${page.id}/restore-version`, "POST", { versionId: "version" })),
    ).toBe("page_locked");

    const wide = await call(cookie, `/api/pages/${page.id}`, "PATCH", { fullWidth: true, revision: page.revision });
    expect(wide.status).toBe(200);
    expect((await wide.json<{ page: Page }>()).page).toMatchObject({ fullWidth: true, lock: page.lock });
    const child = await createPage(cookie, "document", page.id);
    expect(child.parentId).toBe(page.id);
    const nested = await createPage(cookie);
    await call(cookie, `/api/pages/${page.id}/lock`, "POST", { locked: true });
    const moved = await call(cookie, `/api/pages/${page.id}/move`, "POST", {
      parentId: nested.id,
      beforeId: null,
      afterId: null,
    });
    expect(moved.status).toBe(200);
    expect((await moved.json<{ page: Page }>()).page).toMatchObject({ parentId: nested.id, lock: page.lock });
  });

  it("connects editors to a locked document read-only, keeping their role for an unlock", async () => {
    const { cookie } = await bootstrap();
    const page = await lockedPage(cookie);
    const response = await SELF.fetch(
      request(cookie, `/parties/document/${page.id}~${page.contentEpoch}`, "GET", undefined, { Upgrade: "websocket" }),
    );
    expect(response.status).toBe(101);
    response.webSocket!.accept();
    await runInDurableObject(env.DOCUMENT.getByName(`${page.id}~${page.contentEpoch}`), async (instance) => {
      const room = instance as unknown as {
        getConnections(): Iterable<{ state: { role: string } }>;
        isReadOnly(connection: unknown): boolean;
      };
      const [connection] = Array.from(room.getConnections());
      // The room applies the lock, so unlocking restores editing without a reconnect.
      expect(connection!.state.role).toBe("owner");
      expect(room.isReadOnly(connection)).toBe(true);
    });
    response.webSocket!.close();
  });

  type Room = {
    document: Y.Doc;
    getConnections(): Iterable<{ state: ConnectionAuth | null }>;
    isReadOnly(connection: unknown): boolean;
    onMessage(connection: unknown, message: ArrayBuffer): Promise<void>;
    onCustomMessage(connection: unknown, message: string): void;
    flushPendingUpdates(): void;
    pageLock: { locked: boolean; generation: number; revision: number } | null | undefined;
    recordPageLock(locked: boolean, generation: number, revision: number): void;
    setLockResync(connection: unknown, lockResync: number | undefined): void;
  };

  /** Opens a live connection to a page's room and records what it receives. */
  async function openRoom(cookie: string, page: Page) {
    const name = `${page.id}~${page.contentEpoch}`;
    const response = await SELF.fetch(
      request(cookie, `/parties/document/${name}`, "GET", undefined, { Upgrade: "websocket" }),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const notices: Array<{ locked: boolean; revision: number }> = [];
    let binaryFrames = 0;
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") {
        binaryFrames += 1;
        return;
      }
      const value = JSON.parse(event.data.replace(/^__YPS:/, "")) as {
        type?: string;
        locked: boolean;
        revision: number;
      };
      if (value.type === "page-lock") notices.push({ locked: value.locked, revision: value.revision });
    });
    socket.accept();
    await eventually(() => (notices.length ? true : undefined));
    return { socket, notices, binaryFrames: () => binaryFrames, room: env.DOCUMENT.getByName(name) };
  }

  /**
   * Opens a diagram, locks it, and sends an edit and a barrier the locked room drops and holds back, as a browser
   * that has not yet heard about the lock would. Then unlocks it and waits for the room's resync request.
   */
  async function lockRace() {
    const { cookie } = await bootstrap();
    const page = await createPage(cookie, "diagram");
    const name = `${page.id}~${page.contentEpoch}`;
    const response = await SELF.fetch(
      request(cookie, `/parties/document/${name}`, "GET", undefined, { Upgrade: "websocket" }),
    );
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    const received: Array<string | Uint8Array> = [];
    let closeCode: number | undefined;
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") {
        received.push(event.data);
        return;
      }
      // Binary frames arrive as Blobs here; keep their place in the order while they are read.
      const index = received.push(new Uint8Array()) - 1;
      void (event.data as Blob).arrayBuffer().then((bytes) => {
        received[index] = new Uint8Array(bytes);
      });
    });
    socket.addEventListener("close", (event) => {
      closeCode = event.code;
    });
    socket.accept();
    const stub = env.DOCUMENT.getByName(name);
    const inRoom = <T>(run: (room: Room, connection: { state: ConnectionAuth | null }, storage: SqlStorage) => T) =>
      runInDurableObject(stub, (instance, state) => {
        const room = instance as unknown as Room;
        return run(room, Array.from(room.getConnections())[0]!, state.storage.sql);
      });
    const acks = () =>
      received.filter(
        (message) => typeof message === "string" && message.includes('"type":"document-update-ack"'),
      ) as string[];
    const updateEvents = (storage: SqlStorage) =>
      storage.exec<{ count: number }>("SELECT count(*) AS count FROM update_events").one().count;

    // The browser starts from the room's state.
    const browser = new Y.Doc();
    Y.applyUpdate(browser, await inRoom((room) => Y.encodeStateAsUpdate(room.document)));
    const updates: Uint8Array[] = [];
    browser.on("update", (update: Uint8Array) => updates.push(update));

    const lockResponse = await lock(cookie, page, true);
    expect(lockResponse.status).toBe(200);
    const locked = (await lockResponse.json<{ page: Page }>()).page;

    // Before the browser hears about the lock it sends two edits, the second inside the first, then asks for an
    // acknowledgment. The locked room drops both edits and holds the barrier back.
    const node = new Y.Map<string>();
    browser.getMap("diagram:nodes").set("first", node);
    node.set("label", "Typed in the race");
    const before = await inRoom(async (room, connection, storage) => {
      expect(room.isReadOnly(connection)).toBe(true);
      for (const update of updates) await room.onMessage(connection, syncMessage(2, update));
      room.onCustomMessage(connection, JSON.stringify({ type: "document-update-barrier", generation: 1 }));
      expect(room.document.getMap("diagram:nodes").has("first")).toBe(false);
      expect(connection.state?.lockResync).toBe(1);
      return updateEvents(storage);
    });
    expect(acks()).toEqual([]);

    const seen = received.length;
    const unlocking = await lock(cookie, locked, false);
    expect(unlocking.status).toBe(200);
    // On unlock the room asks this browser for what it is missing, and still has not acknowledged anything.
    const resyncRequest = await eventually(() =>
      received
        .slice(seen)
        .find((message): message is Uint8Array => typeof message !== "string" && message[0] === 0 && message[1] === 0),
    );
    expect(acks()).toEqual([]);
    // The browser answers the request as y-protocols does, with a sync step 2 holding the missing edits.
    const reply = Y.encodeStateAsUpdate(browser, stateVectorOfStep1(resyncRequest));
    return { socket, browser, reply, before, inRoom, acks, updateEvents, closed: () => closeCode };
  }

  it("resyncs an editor whose edits a lock dropped before acknowledging them", async () => {
    const { socket, browser, reply, before, inRoom, acks, updateEvents } = await lockRace();
    await inRoom(async (room, connection, storage) => {
      await room.onMessage(connection, syncMessage(1, reply));
      expect((room.document.getMap("diagram:nodes").get("first") as Y.Map<string>).get("label")).toBe(
        "Typed in the race",
      );
      expect(connection.state?.lockResync).toBeUndefined();
      expect(updateEvents(storage)).toBeGreaterThan(before);
    });
    await eventually(() => (acks().length ? true : undefined));
    expect(acks().map((message) => JSON.parse(message.replace(/^__YPS:/, "")))).toEqual([
      { type: "document-update-ack", generation: 1 },
    ]);
    socket.close();
    browser.destroy();
  });

  it("does not acknowledge a resync reply the room could not apply", async () => {
    const { browser, inRoom, acks, closed } = await lockRace();
    // A reply whose update is not valid Yjs. y-protocols would log it and carry on as if it had applied.
    await inRoom(async (room, connection) => {
      await room.onMessage(connection, syncMessage(1, new Uint8Array([255, 255, 255])));
      expect(room.document.getMap("diagram:nodes").has("first")).toBe(false);
      expect(connection.state?.lockResync).toBe(1);
    });
    // The room ends the connection, so the browser reconnects, resyncs in full and sends its barrier again.
    expect(await eventually(closed)).toBe(1011);
    expect(acks()).toEqual([]);
    browser.destroy();
  });

  it("does not acknowledge a resync reply the room could not store", async () => {
    const { browser, reply, inRoom, acks, closed } = await lockRace();
    await inRoom(async (room, connection) => {
      const flush = room.flushPendingUpdates;
      room.flushPendingUpdates = () => {
        throw new Error("Storage is unavailable.");
      };
      try {
        await room.onMessage(connection, syncMessage(1, reply));
      } finally {
        room.flushPendingUpdates = flush;
      }
      expect(connection.state?.lockResync).toBe(1);
    });
    expect(await eventually(closed)).toBe(1011);
    expect(acks()).toEqual([]);
    browser.destroy();
  });

  it("ends a connection whose edit the room could not apply, rather than acknowledging it later", async () => {
    const { cookie } = await bootstrap();
    const page = await createPage(cookie, "diagram");
    const name = `${page.id}~${page.contentEpoch}`;
    const response = await SELF.fetch(
      request(cookie, `/parties/document/${name}`, "GET", undefined, { Upgrade: "websocket" }),
    );
    const socket = response.webSocket!;
    const strings: string[] = [];
    let closeCode: number | undefined;
    socket.addEventListener("message", (event) => {
      if (typeof event.data === "string") strings.push(event.data);
    });
    socket.addEventListener("close", (event) => {
      closeCode = event.code;
    });
    socket.accept();
    // A frame whose length runs past its end, then a barrier. Before, the room dropped the frame and acknowledged.
    socket.send(new Uint8Array([0, 2, 10, 1, 2]));
    socket.send(`__YPS:${JSON.stringify({ type: "document-update-barrier", generation: 1 })}`);
    expect(await eventually(() => closeCode)).toBe(1011);
    expect(strings.filter((message) => message.includes("document-update-ack"))).toEqual([]);
  });

  it("keeps the room's lock table writable by the previous release", async () => {
    // Start a dedicated room through the real fetch path. Reacquire its stub
    // after eviction so each check exercises startup against persisted SQLite.
    const name = crypto.randomUUID() + "~1";
    const start = async () => {
      const room = env.DOCUMENT.getByName(name);
      const response = await room.fetch(
        new Request("https://document.internal/noop", {
          headers: { "x-notes-internal": env.BETTER_AUTH_SECRET },
        }),
      );
      await response.body?.cancel();
      return room;
    };
    const stub = await start();
    // The previous release inserts three positional values. A fourth column, even with a default, rejects them.
    const previousInsert = (storage: SqlStorage) =>
      storage.exec(
        "INSERT INTO realtime_page_lock VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET locked=excluded.locked,generation=excluded.generation",
        1,
        99,
      );
    await runInDurableObject(stub, (_room, state) => {
      previousInsert(state.storage.sql);
    });

    // A room the release before this one opened has the revision as a fourth column. It moves out on start.
    await runInDurableObject(stub, (_room, state) => {
      const sql = state.storage.sql;
      sql.exec("DROP TABLE realtime_page_lock");
      sql.exec("DROP TABLE realtime_page_lock_revision");
      sql.exec(
        "CREATE TABLE realtime_page_lock(id INTEGER PRIMARY KEY CHECK(id=1),locked INTEGER NOT NULL,generation INTEGER NOT NULL,revision INTEGER NOT NULL DEFAULT 0)",
      );
      sql.exec("INSERT INTO realtime_page_lock VALUES(1,1,5,7)");
    });
    await abortAllDurableObjects();
    await runInDurableObject(await start(), (_room, state) => {
      const sql = state.storage.sql;
      expect(
        sql
          .exec<{ name: string }>("PRAGMA table_info(realtime_page_lock)")
          .toArray()
          .map((column) => column.name),
      ).toEqual(["id", "locked", "generation"]);
      expect(sql.exec("SELECT locked,generation,revision FROM realtime_page_lock_revision").toArray()).toEqual([
        { locked: 1, generation: 5, revision: 7 },
      ]);
      previousInsert(sql);
    });
    await abortAllDurableObjects();
    await runInDurableObject(await start(), (_room, state) => {
      const sql = state.storage.sql;
      expect(sql.exec("SELECT locked,generation FROM realtime_page_lock").toArray()).toEqual([
        { locked: 1, generation: 99 },
      ]);
      previousInsert(sql);
    });
  });

  it("tells open editors when the room learns a newer revision, even with the same lock", async () => {
    const { cookie } = await bootstrap();
    const page = await createPage(cookie, "diagram");
    const first = await openRoom(cookie, page);
    expect(first.notices).toEqual([{ locked: false, revision: page.revision }]);

    // A rename moves the revision on. The next handshake reads it, and the open editor hears about it too.
    const renamed = await call(cookie, `/api/pages/${page.id}`, "PATCH", { title: "Renamed", revision: page.revision });
    expect(renamed.status).toBe(200);
    const revision = (await renamed.json<{ page: Page }>()).page.revision;
    const second = await openRoom(cookie, page);
    await eventually(() => (first.notices.length === 2 ? true : undefined));
    expect(first.notices.at(-1)).toEqual({ locked: false, revision });
    expect(second.notices).toEqual([{ locked: false, revision }]);

    // The page is locked, then unlocked and locked again before the room rereads it: the reread finds it still
    // locked, at a newer revision. Editors hear about that revision, and nobody is asked to resync.
    const lockResponse = await lock(cookie, { id: page.id, revision }, true);
    expect(lockResponse.status).toBe(200);
    const locked = (await lockResponse.json<{ page: Page }>()).page;
    await eventually(() => (first.notices.length === 3 ? true : undefined));
    const framesBefore = first.binaryFrames();
    await runInDurableObject(first.room, (instance) => {
      const room = instance as unknown as Room;
      for (const connection of room.getConnections()) room.setLockResync(connection, 0);
      room.recordPageLock(true, room.pageLock!.generation + 1, locked.revision + 2);
    });
    await eventually(() => (first.notices.length === 4 && second.notices.length === 3 ? true : undefined));
    expect(first.notices.slice(2)).toEqual([
      { locked: true, revision: locked.revision },
      { locked: true, revision: locked.revision + 2 },
    ]);
    expect(first.binaryFrames()).toBe(framesBefore);
    first.socket.close();
    second.socket.close();
  });

  it("rejects table writes while the table page is locked", async () => {
    const { cookie } = await bootstrap();
    const table = await lockedPage(cookie, "table");
    const legacy = await call(cookie, `/api/tables/${table.id}/rows`, "POST", { position: 0 });
    expect(legacy.status).toBe(409);
    expect(await errorCode(legacy)).toBe("page_locked");
    const command = await call(cookie, `/api/tables/${table.id}/commands`, "POST", {
      type: "insert_rows",
      operationId: "locked-table-command",
    });
    expect(command.status).toBe(409);
    expect(await errorCode(command)).toBe("page_locked");
  });
});
