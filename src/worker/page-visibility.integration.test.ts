import { enrollAccount } from "../../tests/helpers/security";
import { applyD1Migrations, env, reset, SELF } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";

function request(cookie: string, path: string) {
  return new Request(`http://example.test${path}`, { headers: { cookie, origin: "http://example.test" } });
}

async function bootstrap() {
  const response = await SELF.fetch("http://example.test/api/install/bootstrap", {
    method: "POST",
    headers: { origin: "http://example.test", "content-type": "application/json" },
    body: JSON.stringify({
      bootstrapToken: "worker-bootstrap-token",
      workspaceName: "Visibility Notes",
      name: "Owner",
      email: "owner@example.test",
      password: "password123",
    }),
  });
  expect(response.status).toBe(200);
  return await enrollAccount(response);
}

async function inviteEditor(ownerCookie: string) {
  const inviteResponse = await SELF.fetch(
    new Request("http://example.test/api/invites", {
      method: "POST",
      headers: { cookie: ownerCookie, origin: "http://example.test", "content-type": "application/json" },
      body: JSON.stringify({ role: "editor" }),
    }),
  );
  expect(inviteResponse.status).toBe(201);
  const { invite } = await inviteResponse.json<{ invite: { token: string } }>();
  const response = await SELF.fetch("http://example.test/api/invites/accept", {
    method: "POST",
    headers: { origin: "http://example.test", "content-type": "application/json" },
    body: JSON.stringify({
      token: invite.token,
      name: "Editor",
      email: "editor@example.test",
      password: "password123",
    }),
  });
  expect(response.status).toBe(200);
  return await enrollAccount(response, invite.token);
}

async function me(cookie: string) {
  return await (
    await SELF.fetch(request(cookie, "/api/me"))
  ).json<{ user: { id: string }; workspace: { id: string } }>();
}

/** One page per visibility rule, all titled so a single title search finds every one of them. */
async function seedPages(workspaceId: string, spaceId: string, ownerId: string) {
  const privateSpaceId = crypto.randomUUID();
  const pages = {
    live: crypto.randomUUID(),
    staged: crypto.randomUUID(),
    archived: crypto.randomUUID(),
    template: crypto.randomUUID(),
    private: crypto.randomUUID(),
  };
  const insert = (id: string, space: string, title: string, extra = "") =>
    env.DB.prepare(
      `INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,updated_by,created_at,updated_at)
       VALUES (?,?,?,'document',?,?,?,?,1,1)`,
    ).bind(id, workspaceId, space, `z${title}`, `Visibility ${title}${extra}`, ownerId, ownerId);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO spaces(id,workspace_id,name,slug,visibility,position,created_at,updated_at) VALUES (?,?,'Hidden','hidden','private','z0',1,1)",
    ).bind(privateSpaceId, workspaceId),
    insert(pages.live, spaceId, "live"),
    insert(pages.staged, spaceId, "staged"),
    insert(pages.archived, spaceId, "archived"),
    insert(pages.template, spaceId, "template"),
    insert(pages.private, privateSpaceId, "private"),
    env.DB.prepare("UPDATE pages SET import_job_id='staged-import' WHERE id=?").bind(pages.staged),
    env.DB.prepare("UPDATE pages SET archived_at=2 WHERE id=?").bind(pages.archived),
    env.DB.prepare("UPDATE pages SET is_template=1 WHERE id=?").bind(pages.template),
  ]);
  return pages;
}

async function titleSearch(cookie: string) {
  const response = await SELF.fetch(request(cookie, "/api/search/titles?q=Visibility&limit=20"));
  expect(response.status).toBe(200);
  const { suggestions } = await response.json<{ suggestions: Array<{ page: { id: string } }> }>();
  return suggestions.map((suggestion) => suggestion.page.id);
}

async function treeIds(cookie: string) {
  const response = await SELF.fetch(request(cookie, "/api/pages/tree"));
  expect(response.status).toBe(200);
  const { pages } = await response.json<{ pages: Array<{ id: string }> }>();
  return pages.map((page) => page.id);
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

describe("shared page visibility", () => {
  it("hides staged imports, archived pages, templates and private spaces from members", async () => {
    const ownerCookie = await bootstrap();
    const editorCookie = await inviteEditor(ownerCookie);
    const owner = await me(ownerCookie);
    const editor = await me(editorCookie);
    const tree = await (
      await SELF.fetch(request(ownerCookie, "/api/pages/tree"))
    ).json<{ pages: Array<{ spaceId: string }> }>();
    const pages = await seedPages(owner.workspace.id, tree.pages[0]!.spaceId, owner.user.id);

    expect(await treeIds(editorCookie)).toContain(pages.live);
    for (const hidden of [pages.staged, pages.archived, pages.template, pages.private])
      expect(await treeIds(editorCookie)).not.toContain(hidden);
    expect(await titleSearch(editorCookie)).toEqual([pages.live]);
    expect((await titleSearch(ownerCookie)).sort()).toEqual([pages.live, pages.private].sort());

    for (const hidden of [pages.staged, pages.private])
      expect((await SELF.fetch(request(editorCookie, `/api/pages/${hidden}`))).status).toBe(404);
    expect((await SELF.fetch(request(ownerCookie, `/api/pages/${pages.staged}`))).status).toBe(404);

    await env.DB.batch(
      Object.entries(pages).map(([name, pageId]) =>
        env.DB.prepare(
          `INSERT INTO notifications(id,workspace_id,user_id,event_type,actor_id,space_id,page_id,dedupe_key,created_at)
           SELECT ?,p.workspace_id,?,'mention',?,p.space_id,p.id,?,1 FROM pages p WHERE p.id=?`,
        ).bind(`notification-${name}`, editor.user.id, owner.user.id, `visibility-${name}`, pageId),
      ),
    );
    const notifications = await (
      await SELF.fetch(request(editorCookie, "/api/notifications"))
    ).json<{ notifications: Array<{ page: { id: string } }> }>();
    expect(notifications.notifications.map((notification) => notification.page.id)).toEqual([pages.live]);
  });
});
