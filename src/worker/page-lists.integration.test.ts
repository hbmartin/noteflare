import { applyD1Migrations, env, reset, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { enrollAccount } from "../../tests/helpers/security";
import type { PageListItem } from "../shared/page-lists";
import type { Page, Space } from "../shared/types";

const ORIGIN = "http://example.test";

function request(cookie: string, path: string, method = "GET", body?: unknown) {
  return new Request(`${ORIGIN}${path}`, {
    method,
    headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

async function fixture() {
  const installed = await SELF.fetch(`${ORIGIN}/api/install/bootstrap`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({
      bootstrapToken: "worker-bootstrap-token",
      workspaceName: "Page lists",
      name: "Owner",
      email: "lists-owner@example.test",
      password: "password123",
    }),
  });
  expect(installed.status).toBe(200);
  const owner = await enrollAccount(installed);
  const invite = await (
    await SELF.fetch(request(owner, "/api/invites", "POST", { role: "viewer" }))
  ).json<{ invite: { token: string } }>();
  const accepted = await SELF.fetch(`${ORIGIN}/api/invites/accept`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({
      token: invite.invite.token,
      name: "Viewer",
      email: "lists-viewer@example.test",
      password: "password123",
    }),
  });
  expect(accepted.status).toBe(200);
  const viewer = await enrollAccount(accepted, invite.invite.token);
  const general = (await (await SELF.fetch(request(owner, "/api/spaces"))).json<{ spaces: Space[] }>()).spaces[0]!;
  const secret = (
    await (
      await SELF.fetch(request(owner, "/api/spaces", "POST", { name: "Secret", visibility: "private" }))
    ).json<{ space: Space }>()
  ).space;
  let updatedAt = 1_000;
  const created: string[] = [];
  const page = async (title: string, spaceId = general.id) => {
    const response = await SELF.fetch(request(owner, "/api/pages", "POST", { title, spaceId, kind: "document" }));
    expect(response.status).toBe(201);
    const result = (await response.json<{ page: Page }>()).page;
    await env.DB.prepare("UPDATE pages SET updated_at=? WHERE id=?")
      .bind((updatedAt += 1_000), result.id)
      .run();
    created.push(result.id);
    return result;
  };
  const tag = async (name: string) =>
    (await (await SELF.fetch(request(owner, "/api/tags", "POST", { name }))).json<{ tag: { id: string } }>()).tag.id;
  const label = async (target: Page, ...tagIds: string[]) => {
    for (const tagId of tagIds)
      expect((await SELF.fetch(request(owner, `/api/pages/${target.id}/tags/${tagId}`, "PUT"))).status).toBe(200);
  };
  const [plan, roadmap, archive] = [await tag("Plan"), await tag("Roadmap"), await tag("Archive")];
  const host = await page("Index");
  const alpha = await page("Alpha");
  const bravo = await page("bravo");
  const charlie = await page("Charlie");
  const template = await page("Template");
  const archived = await page("Archived");
  const hidden = await page("Hidden", secret.id);
  const privateHost = await page("Private index", secret.id);
  await label(host, plan);
  await label(alpha, plan, roadmap);
  await label(bravo, plan);
  await label(charlie, plan, archive);
  await label(template, plan);
  await label(archived, plan);
  await label(hidden, plan, roadmap);
  await env.DB.batch([
    // Bootstrap pages would otherwise mix into every list.
    env.DB.prepare(`UPDATE pages SET archived_at=? WHERE id NOT IN (${created.map(() => "?").join(",")})`).bind(
      Date.now(),
      ...created,
    ),
    env.DB.prepare("UPDATE pages SET is_template=1 WHERE id=?").bind(template.id),
    env.DB.prepare("UPDATE pages SET archived_at=? WHERE id=?").bind(Date.now(), archived.id),
    // The newest page sits in the private space, so a viewer's limit must skip it.
    env.DB.prepare("UPDATE pages SET updated_at=? WHERE id=?").bind(99_999, hidden.id),
  ]);
  return { owner, viewer, host, privateHost, alpha, bravo, charlie, hidden, tags: { plan, roadmap, archive } };
}

async function query(cookie: string, pageId: string, config: Record<string, unknown>) {
  return SELF.fetch(request(cookie, "/api/page-lists/query", "POST", { pageId, config }));
}
async function titles(cookie: string, pageId: string, config: Record<string, unknown>) {
  const response = await query(cookie, pageId, config);
  expect(response.status).toBe(200);
  return (await response.json<{ items: PageListItem[] }>()).items.map((item) => item.title);
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("page lists", () => {
  it("lists recently updated pages each reader can open, applying the limit after access", async () => {
    const f = await fixture();
    const recent = { mode: "recent", scope: "workspace" };
    expect(await titles(f.owner, f.host.id, recent)).toEqual(["Hidden", "Private index", "Charlie", "bravo", "Alpha"]);
    expect(await titles(f.viewer, f.host.id, recent)).toEqual(["Charlie", "bravo", "Alpha"]);
    expect(await titles(f.viewer, f.host.id, { ...recent, limit: 1 })).toEqual(["Charlie"]);
    expect(await titles(f.owner, f.host.id, { ...recent, scope: "space" })).toEqual(["Charlie", "bravo", "Alpha"]);
    expect(await titles(f.owner, f.host.id, { ...recent, scope: "space", sort: "title" })).toEqual([
      "Alpha",
      "bravo",
      "Charlie",
    ]);
    const [item] = (await (await query(f.viewer, f.host.id, { ...recent, limit: 1 })).json<{ items: PageListItem[] }>())
      .items;
    expect(item).toEqual({
      id: f.charlie.id,
      title: "Charlie",
      icon: null,
      kind: "document",
      spaceId: f.charlie.spaceId,
      spaceName: expect.any(String),
      updatedAt: expect.any(Number),
      updatedByName: "Owner",
    });
  });

  it("matches any or all tags and leaves out excluded tags", async () => {
    const f = await fixture();
    const tagged = (config: Record<string, unknown>) =>
      titles(f.owner, f.host.id, { mode: "tags", scope: "workspace", sort: "title", ...config });
    expect(await tagged({ tagIds: JSON.stringify([f.tags.plan]) })).toEqual(["Alpha", "bravo", "Charlie", "Hidden"]);
    expect(await tagged({ tagIds: JSON.stringify([f.tags.plan, f.tags.roadmap]), match: "all" })).toEqual([
      "Alpha",
      "Hidden",
    ]);
    expect(await tagged({ tagIds: JSON.stringify([f.tags.roadmap, f.tags.archive]) })).toEqual([
      "Alpha",
      "Charlie",
      "Hidden",
    ]);
    expect(
      await tagged({ tagIds: JSON.stringify([f.tags.plan]), excludeTagIds: JSON.stringify([f.tags.archive]) }),
    ).toEqual(["Alpha", "bravo", "Hidden"]);
    expect(
      await titles(f.viewer, f.host.id, {
        mode: "tags",
        tagIds: JSON.stringify([f.tags.roadmap]),
        scope: "workspace",
      }),
    ).toEqual(["Alpha"]);
    // A tag list with nothing chosen matches nothing rather than every page.
    expect(await tagged({ tagIds: "[]" })).toEqual([]);
  });

  it("requires a host page the reader can open and settings it can read", async () => {
    const f = await fixture();
    const hidden = await query(f.viewer, f.privateHost.id, { mode: "recent" });
    expect(hidden.status).toBe(404);
    for (const config of [
      { mode: "everything" },
      { tagIds: "not json" },
      { tagIds: JSON.stringify(["not-a-uuid"]) },
      { limit: 51 },
      { limit: 2.5 },
      { heading: "x".repeat(121) },
      { showSpace: "yes" },
    ]) {
      const response = await query(f.owner, f.host.id, config);
      expect(response.status).toBe(422);
    }
    expect((await SELF.fetch(request(f.owner, "/api/page-lists/query", "POST", { config: {} }))).status).toBe(422);
  });
});
