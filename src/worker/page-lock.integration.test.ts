import {
  applyD1Migrations,
  createExecutionContext,
  env,
  reset,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { enrollAccount } from "../../tests/helpers/security";
import type { Page } from "../shared/types";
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

const errorCode = async (response: Response) => (await response.json<{ error: { code: string } }>()).error.code;

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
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
