import { applyD1Migrations, env, reset, SELF } from "cloudflare:test";
import { beforeEach, expect, it } from "vitest";
import { enrollAccount } from "../../tests/helpers/security";
import type { RenameResult } from "../shared/page-rename";
import type { Page } from "../shared/types";
import type { MemberContext } from "./env";
import { renamePage, pruneExpiredRenames } from "./page-rename";

const origin = "http://example.test";
const operation = "first-rename";
let cookie: string;
let page: Page;
let path: string;
function call(url: string, method = "GET", body?: unknown, operationId?: string) {
  return SELF.fetch(origin + url, {
    method,
    headers: {
      cookie,
      origin,
      "content-type": "application/json",
      ...(operationId ? { "x-notes-operation-id": operationId } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}
async function create(kind = "document") {
  const response = await call("/api/pages", "POST", { kind });
  expect(response.status).toBe(201);
  return (await response.json<{ page: Page }>()).page;
}
function rename(title = "Planning", revision = page.revision, id = operation) {
  return call(path, "PATCH", { title, revision }, id);
}
function lookup() {
  return call(path + "/renames/" + operation);
}
beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  cookie = "";
  const installed = await call("/api/install/bootstrap", "POST", {
    bootstrapToken: "worker-bootstrap-token",
    workspaceName: "Rename Test",
    name: "Owner",
    email: "owner@example.test",
    password: "password123",
  });
  if (installed.status !== 200) throw new Error(`Rename fixture setup returned HTTP ${installed.status}.`);
  cookie = await enrollAccount(installed);
  page = await create();
  path = "/api/pages/" + page.id;
  // The complete migration history and enrollment can exceed the default 10s
  // under parallel Worker load. Keep this budget separate from request tests.
}, 30_000);

it("recovers a dropped reply after another edit, replaying only the original receipt", async () => {
  const lost = await rename(" Planning ");
  expect(lost.status).toBe(200);
  await lost.body?.cancel();
  const legacy = await call(path, "PATCH", { icon: "P", revision: page.revision + 1 });
  const latest = await legacy.json<RenameResult>();
  expect(latest).not.toHaveProperty("receipt");
  expect(latest.page).toMatchObject({ title: "Planning", icon: "P", revision: page.revision + 2 });
  for (const response of await Promise.all([lookup(), rename(), rename()])) {
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      page: latest.page,
      receipt: { operationId: operation, pageId: page.id, committedRevision: page.revision + 1 },
    });
  }
  expect(await env.DB.prepare("SELECT title FROM page_search_v2 WHERE page_id=?").bind(page.id).first("title")).toBe(
    "Planning",
  );
  expect((await rename("Different")).status).toBe(409);
  expect((await rename("Planning", latest.page.revision)).status).toBe(409);
  const other = await create("diagram");
  expect(
    (await call("/api/pages/" + other.id, "PATCH", { title: "Planning", revision: other.revision }, operation)).status,
  ).toBe(409);
  expect(await (await call("/api/pages/" + other.id + "/renames/" + operation)).json()).toMatchObject({
    receipt: null,
  });
});

it("serializes simultaneous submissions, binding one operation to one mutation", async () => {
  const replies = await Promise.all([rename(), rename(), rename()]);
  for (const response of replies) {
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      page: { revision: page.revision + 1 },
      receipt: { committedRevision: page.revision + 1 },
    });
  }
  expect(await env.DB.prepare("SELECT count(*) FROM page_rename_receipts").first("count(*)")).toBe(1);
});

it("leaves no receipt or search effects for stale, locked and mixed writes", async () => {
  await env.DB.prepare("DELETE FROM page_search_v2 WHERE page_id=?").bind(page.id).run();
  expect((await rename("Too late", page.revision + 1)).status).toBe(409);
  expect(await env.DB.prepare("SELECT 1 FROM page_search_v2 WHERE page_id=?").bind(page.id).first()).toBeNull();
  expect((await call(path, "PATCH", { title: "No", icon: "P", revision: page.revision }, operation)).status).toBe(422);
  await env.DB.prepare("UPDATE pages SET locked_at=1 WHERE id=?").bind(page.id).run();
  expect(await (await rename()).json()).toMatchObject({ error: { code: "page_locked" } });
  expect(await (await lookup()).json()).toMatchObject({
    receipt: null,
    page: { revision: page.revision, title: page.title },
  });
});

it("keeps task titles under the task list for both client versions", async () => {
  const list = await create("table");
  await env.DB.batch([
    env.DB.prepare("UPDATE pages SET is_task_list=1 WHERE id=?").bind(list.id),
    env.DB.prepare(
      "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) SELECT 'row',id,0,created_by,1,1 FROM pages WHERE id=?",
    ).bind(list.id),
    env.DB.prepare("INSERT INTO table_row_pages(row_id,page_id,created_at) VALUES('row',?,1)").bind(page.id),
  ]);
  for (const response of [await rename(), await call(path, "PATCH", { title: "No", revision: page.revision })]) {
    expect(await response.json()).toMatchObject({ error: { code: "task_title_required" } });
  }
  expect(await (await lookup()).json()).toMatchObject({ receipt: null });
});

it("checks live visibility even for a retained receipt", async () => {
  expect((await rename()).status).toBe(200);
  await env.DB.prepare("UPDATE pages SET archived_at=1 WHERE id=?").bind(page.id).run();
  expect((await lookup()).status).toBe(404);
  expect((await rename()).status).toBe(404);
});

it("accepts an expired operation ID at the current revision before and after pruning", async () => {
  expect((await rename()).status).toBe(200);
  const expire = env.DB.prepare("UPDATE page_rename_receipts SET expires_at=1");
  await expire.run();
  expect(await (await lookup()).json()).toMatchObject({ receipt: null, page: { title: "Planning" } });

  async function reuse(title: string, revision: number) {
    const response = await rename(title, revision);
    expect(response.status).toBe(200);
    const result = await response.json<RenameResult>();
    expect(result).toMatchObject({
      page: { title, revision: revision + 1 },
      receipt: { operationId: operation, pageId: page.id, committedRevision: revision + 1 },
    });
    expect(await (await lookup()).json()).toEqual(result);
    expect(await (await rename(title, revision)).json()).toEqual(result);
  }

  await reuse("Before cleanup", page.revision + 1);
  await expire.run();
  await pruneExpiredRenames(env.DB);
  expect(await env.DB.prepare("SELECT 1 FROM page_rename_receipts").first()).toBeNull();
  const stale = await rename();
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ error: { code: "stale_revision" } });
  await reuse("After cleanup", page.revision + 2);
});

it("isolates actors and checks current membership even after the editor opened the page", async () => {
  expect((await rename()).status).toBe(200);
  const { invite } = await (
    await call("/api/invites", "POST", { role: "editor" })
  ).json<{ invite: { token: string } }>();
  cookie = "";
  cookie = await enrollAccount(
    await call("/api/invites/accept", "POST", {
      token: invite.token,
      email: "editor@example.test",
      name: "Editor",
      password: "password123",
    }),
    invite.token,
  );
  const editor = await (await call("/api/me")).json<MemberContext>();
  expect(await (await lookup()).json()).toMatchObject({ receipt: null });
  expect((await rename("Next", page.revision + 1)).status).toBe(200);
  const body = { title: "Late", revision: page.revision + 2 };
  await env.DB.prepare("UPDATE workspace_members SET role='viewer' WHERE user_id=?").bind(editor.user.id).run();
  await expect(renamePage(env, editor, page.id, "late", body)).rejects.toMatchObject({ code: "read_only" });
  await env.DB.prepare("UPDATE spaces SET visibility='private' WHERE id=?").bind(page.spaceId).run();
  expect((await lookup()).status).toBe(404);
  await expect(renamePage(env, editor, page.id, "late", body)).rejects.toMatchObject({ code: "page_not_found" });
  expect(await env.DB.prepare("SELECT title FROM pages WHERE id=?").bind(page.id).first("title")).toBe("Next");
  expect(await env.DB.prepare("SELECT 1 FROM page_rename_receipts WHERE operation_id='late'").first()).toBeNull();
});

it("rolls back the title when the receipt cannot be recorded", async () => {
  const member = await (await call("/api/me")).json<MemberContext>();
  await env.DB.prepare(
    "CREATE TRIGGER reject_receipt BEFORE INSERT ON page_rename_receipts BEGIN SELECT RAISE(ABORT,'receipt unavailable'); END",
  ).run();
  await expect(
    renamePage(env, member, page.id, operation, { title: "Rollback", revision: page.revision }),
  ).rejects.toThrow(/receipt unavailable/);
  expect(await env.DB.prepare("SELECT title,revision FROM pages WHERE id=?").bind(page.id).first()).toEqual({
    title: page.title,
    revision: page.revision,
  });
  expect(await (await lookup()).json()).toMatchObject({ receipt: null });
});

it("preserves a pre-receipt title PATCH across a receipt-aware edit and rollback", async () => {
  const original = await call(path, "PATCH", { revision: page.revision, title: "Old bundle" });
  expect(original.status).toBe(200);
  const prior = await original.json<RenameResult>();
  expect(prior).not.toHaveProperty("receipt");
  const upgraded = await (await rename("Updated bundle", prior.page.revision)).json<RenameResult>();
  expect(upgraded.receipt?.operationId).toBe(operation);
  const rolledBack = await call(path, "PATCH", { revision: upgraded.page.revision, title: "Rolled back" });
  expect(rolledBack.status).toBe(200);
  const after = await rolledBack.json<RenameResult>();
  expect(after).not.toHaveProperty("receipt");
  expect(await (await lookup()).json()).toEqual({ page: after.page, receipt: upgraded.receipt });
});
