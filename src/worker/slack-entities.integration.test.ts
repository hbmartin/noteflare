import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterD1 } from "../../tests/helpers/d1-races";
import { mockSlack, seedSlackWorkspace, sent, slack } from "../../tests/helpers/slack";
import { createCommentThread, setThreadResolved, type CommentPage } from "./comments";
import type { Env, MemberContext } from "./env";
import { consumeDeliveryMessage } from "./jobs";
import { encryptSlackToken, handleSlackEvent, type SlackInteractionPayload } from "./slack";
import { acceptSlackEntityInteraction, answerSlackEntityEvent } from "./slack-entities";
import { deliverShareRefresh } from "./slack-shares";
import { acceptSlackWorkspaceInteraction, deliverSlackWorkspaceAction } from "./slack-workspace";
import { taskListStatements } from "./tasks";

const page: CommentPage = {
  id: "page",
  workspace_id: "workspace",
  space_id: "workspace-general",
  content_epoch: 1,
  created_by: "owner",
  effective_role: "owner",
};
const member = (id: "owner" | "viewer"): MemberContext => ({
  user: { id, name: id, email: `${id}@example.test` },
  role: id,
  workspace: { id: "workspace", name: "Notes", locationHint: null },
  session: { id: "session", expiresAt: new Date(Date.now() + 60_000) },
});
const runtime = (overrides: Partial<Env> = {}) =>
  ({
    ...env,
    SLACK_CLIENT_ID: "client",
    SLACK_CLIENT_SECRET: "secret",
    SLACK_SIGNING_SECRET: "signing",
    SLACK_TOKEN_ENCRYPTION_KEY: "test-token-key-long-enough-for-encryption",
    SLACK_WORK_OBJECTS_ENABLED: "true",
    ...overrides,
  }) as unknown as Env;
const off = () => runtime({ SLACK_WORK_OBJECTS_ENABLED: "false" });
const body = (text: string) => [{ type: "paragraph", content: [{ type: "text", text }] }];
const run = (sql: string, ...binds: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...binds)
    .run();
const makePrivate = () => run(`UPDATE pages SET space_id = 'private' WHERE id = 'page'`);

type Payload = {
  comments: Array<Record<string, unknown> & { id: string }>;
  comment: Record<string, unknown> & { id: string };
  error?: { status: string; custom_message: string };
  metadata: {
    entity_type: string;
    entity_payload: { fields: { status: { edit?: { select: { current_value: string } } } } };
  };
};
const last = (method: string) => sent(method).at(-1)!.payload as unknown as Payload;

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  await seedSlackWorkspace(await encryptSlackToken(runtime(), "xoxb-test"));
});
afterEach(() => {
  vi.unstubAllGlobals();
});

async function request(
  type: "details" | "comments",
  options: { user?: string; page?: string; env?: Env; [field: string]: unknown } = {},
) {
  const { user = "UOWNER", page: id = "page", env: bindings = runtime(), ...event } = options;
  await answerSlackEntityEvent(bindings, {
    type: "event_callback",
    team_id: "T123",
    event: { type: `entity_${type}_requested`, user, external_ref: { id }, trigger_id: "trigger", ...event },
  });
  return last(type === "details" ? "entity.presentDetails" : "entity.presentComments");
}

/** Sends one press or form, then does the work that follows Slack's acknowledgment. */
async function interact(payload: SlackInteractionPayload, bindings = runtime()) {
  const { response, after } = await acceptSlackEntityInteraction(bindings, payload);
  await after?.(bindings);
  return response as { response_action: string; errors: Record<string, string>; options: unknown[] } | undefined;
}

async function makeTask() {
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO pages (id,workspace_id,space_id,kind,position,title,is_task_list,created_by,created_at,updated_at)
        VALUES ('tasks','workspace','workspace-general','table','a2','Tasks',1,'owner',1,1)`,
    ),
    env.DB.prepare(`INSERT INTO table_state (page_id) VALUES ('tasks')`),
    ...taskListStatements(env.DB, "tasks"),
    env.DB.prepare(
      `INSERT INTO table_rows (id,page_id,position,created_by,created_at,updated_at) VALUES ('row','tasks',1,'owner',1,1)`,
    ),
    env.DB.prepare(`UPDATE pages SET parent_id = 'tasks' WHERE id = 'page'`),
    env.DB.prepare(`INSERT INTO table_row_pages (row_id,page_id,created_at) VALUES ('row','page',1)`),
    env.DB.prepare(
      `INSERT INTO table_cells (row_id,column_id,text_value,updated_at) VALUES ('row','tasks-title','Launch *plan*',1), ('row','tasks-assignee','owner',1)`,
    ),
  ]);
}
const task = async () => {
  const { results } = await env.DB.prepare(
    `SELECT replace(column_id, 'tasks-', '') name, replace(coalesce(text_value, select_value, date_value), 'tasks-', '') value
       FROM table_cells`,
  ).all<{ name: string; value: string | null }>();
  return Object.fromEntries(results.map(({ name, value }) => [name, value]));
};
const setCell = (column: string, field: string, value: string) =>
  run(
    `INSERT INTO table_cells (row_id,column_id,${field},updated_at) VALUES ('row',?,?,2)
      ON CONFLICT (row_id,column_id) DO UPDATE SET ${field} = excluded.${field}`,
    `tasks-${column}`,
    value,
  );
async function openForm(user = "UOWNER") {
  const { metadata } = await request("details", { user });
  return metadata.entity_payload.fields.status.edit!.select.current_value.split(":")[1]!;
}
/** Each press of Save has its own trigger, unless the test names one to repeat a delivery. */
const submission = (
  formId: string,
  values: Record<string, Record<string, unknown>> = {},
  { user = "UOWNER", trigger = crypto.randomUUID() }: { user?: string; trigger?: string } = {},
): SlackInteractionPayload => ({
  type: "view_submission",
  team: { id: "T123" },
  user: { id: user },
  trigger_id: trigger,
  view: {
    type: "entity_detail",
    external_ref: { id: "page" },
    state: {
      values: Object.fromEntries(
        Object.entries({
          title: { value: "Launch *plan*" },
          status: { selected_option: { value: `todo:${formId}` } },
          due_date: { selected_date: null },
          ...values,
        }).map(([name, value]) => [name, { [`${name}.input`]: value }]),
      ),
    },
  },
});
const save = (...submitted: Parameters<typeof submission>) => interact(submission(...submitted));

describe("the Work Object panel", () => {
  it("shows a page to someone who can open it", async () => {
    expect(await request("details", { user: "UVIEWER" })).toMatchObject({
      trigger_id: "trigger",
      metadata: {
        external_ref: { id: "page" },
        entity_type: "slack#/entities/content_item",
        entity_payload: { attributes: { title: { text: "Launch *plan*" } } },
      },
    });
  });

  it("says the same about a page that is hidden and one that does not exist", async () => {
    const hidden = await request("details", { user: "UVIEWER", page: "secret" });
    expect(hidden).toMatchObject({ error: { status: "custom" } });
    expect(await request("details", { user: "UVIEWER", page: "missing" })).toEqual(hidden);
    expect(JSON.stringify(slack.calls)).not.toContain("Secret");
  });

  it("asks someone without a connected account to connect", async () => {
    expect(await request("details", { user: "UGUEST" })).toEqual({
      trigger_id: "trigger",
      user_auth_required: true,
      user_auth_url: `${new URL(env.BETTER_AUTH_URL).origin}/?view=settings`,
    });
    expect(await request("comments", { user: "UGUEST" })).toMatchObject({ user_auth_required: true });
  });

  it("does not trust an account that was connected before Slack was reinstalled", async () => {
    await run(`UPDATE slack_installations SET generation = generation + 1`);
    expect(await request("details")).toMatchObject({ user_auth_required: true });
  });

  it.each([{ is_restricted: true }, { deleted: true }, { is_stranger: true }])(
    "shows and saves nothing once Slack says that a connected account is %o",
    async (status) => {
      await makeTask();
      const form = await openForm();
      slack.replies["users.info"] = { ok: true, user: { id: "UOWNER", team_id: "T123", name: "someone", ...status } };
      expect(await request("details")).toMatchObject({ error: { status: "custom" } });
      expect(await request("comments")).toEqual({ trigger_id: "trigger", comments: [], can_post_comment: false });
      await save(form, { title: { value: "Changed" } });
      expect(last("entity.presentDetails").error).toMatchObject({ status: "edit_error" });
      expect(await task()).toMatchObject({ title: "Launch *plan*" });
    },
  );

  it("still answers when Slack cannot say who the person is", async () => {
    slack.replies["users.info"] = "busy";
    expect(await request("details")).toEqual({ trigger_id: "trigger", error: { status: "internal_error" } });
    expect(await request("comments")).toMatchObject({ comments: [], can_post_comment: false });
  });

  it("shows nothing while the feature is off", async () => {
    expect(await request("details", { env: off() })).toMatchObject({ error: { status: "custom" } });
    expect(await request("comments", { env: off() })).toMatchObject({ comments: [], can_post_comment: false });
  });

  it("still answers when the content cannot be read", async () => {
    const DB = new Proxy(env.DB, {
      get: (target, key) =>
        key === "batch"
          ? () => Promise.reject(new Error("D1 is down"))
          : (Reflect.get(target, key) as () => void).bind(target),
    });
    expect(await request("details", { env: runtime({ DB }) })).toEqual({
      trigger_id: "trigger",
      error: { status: "internal_error" },
    });
  });

  it("answers again when Slack rejects the content", async () => {
    slack.replies["entity.presentDetails"] = { ok: false, error: "invalid_metadata_format" };
    expect(await request("details")).toEqual({ trigger_id: "trigger", error: { status: "internal_error" } });
    expect(sent("entity.presentDetails")).toHaveLength(2);
  });

  it("shows nothing when access ends while the form is prepared", async () => {
    await makeTask();
    await run(`UPDATE workspace_members SET role = 'editor' WHERE user_id = 'viewer'`);
    const racing = runtime({
      DB: afterD1(
        env.DB,
        (sql) => sql.includes("INSERT INTO slack_product_sessions"),
        async () => {
          await makePrivate();
        },
      ),
    });
    expect(await request("details", { user: "UVIEWER", env: racing })).toMatchObject({ error: { status: "custom" } });
    expect(JSON.stringify(slack.calls)).not.toContain("Launch");
  });

  it("offers the form only to people who can edit the task", async () => {
    await makeTask();
    expect((await request("details")).metadata.entity_payload.fields.status.edit).toBeDefined();
    expect((await request("details", { user: "UVIEWER" })).metadata.entity_payload.fields.status.edit).toBeUndefined();
  });
});

describe("editing a task in the panel", () => {
  beforeEach(makeTask);

  it("saves every changed field and shows the result", async () => {
    const form = await openForm();
    const reply = await save(
      form,
      {
        title: { value: "Launch party" },
        status: { selected_option: { value: `done:${form}` } },
        assignee: { selected_option: { value: "member:viewer" } },
        due_date: { selected_date: "2026-12-31" },
      },
      { trigger: "save" },
    );
    expect(reply).toBeUndefined();
    expect(await task()).toMatchObject({
      title: "Launch party",
      status: "done",
      assignee: "viewer",
      due: "2026-12-31",
    });
    expect(last("entity.presentDetails")).toMatchObject({
      trigger_id: "save",
      metadata: { entity_payload: { attributes: { title: { text: "Launch party" } } } },
    });
  });

  it("saves a repeated delivery once", async () => {
    const form = await openForm();
    const change = { title: { value: "Launch party" } };
    await save(form, change);
    await setCell("title", "text_value", "Renamed again");
    const reply = await save(form, change);
    expect(reply).toBeUndefined();
    expect(await task()).toMatchObject({ title: "Renamed again" });
  });

  it("keeps the assignee when its menu was not used, and clears it on request", async () => {
    const form = await openForm();
    await save(form, { assignee: { selected_option: { value: "UOWNER" } }, title: { value: "One" } });
    expect(await task()).toMatchObject({ title: "One", assignee: "owner" });
    await save(await openForm(), { title: { value: "One" }, assignee: { selected_option: { value: "unassigned" } } });
    expect((await task()).assignee ?? null).toBeNull();
  });

  it("keeps other people's changes to other fields", async () => {
    const form = await openForm();
    await setCell("due", "date_value", "2027-01-15");
    await save(form, { status: { selected_option: { value: `done:${form}` } } });
    expect(await task()).toMatchObject({ status: "done", due: "2027-01-15" });
  });

  it("asks before replacing someone else's change to the same field", async () => {
    const form = await openForm();
    await setCell("title", "text_value", "Their title");
    const change = { title: { value: "My title" } };
    const reply = await save(form, change);
    expect(reply).toMatchObject({
      response_action: "errors",
      errors: { title: expect.stringContaining("Their title") },
    });
    expect(await task()).toMatchObject({ title: "Their title" });
    expect(await save(form, change)).toBeUndefined();
    expect(await task()).toMatchObject({ title: "My title" });
  });

  it("asks again when the same press is delivered again, or was not answered in time", async () => {
    const form = await openForm();
    await setCell("title", "text_value", "Their title");
    const change = { title: { value: "My title" } };
    const asks = { errors: { title: expect.stringContaining("Their title") } };
    // The route gives up on a slow answer, and then the work that follows an answer does not run.
    expect((await acceptSlackEntityInteraction(runtime(), submission(form, change))).response).toMatchObject(asks);
    expect(await save(form, change, { trigger: "press" })).toMatchObject(asks);
    expect(await save(form, change, { trigger: "press" })).toMatchObject(asks);
    expect(await task()).toMatchObject({ title: "Their title" });
    await setCell("title", "text_value", "Newer title");
    expect(await save(form, change)).toMatchObject({ errors: { title: expect.stringContaining("Newer title") } });
    expect(await save(form, change)).toBeUndefined();
    expect(await task()).toMatchObject({ title: "My title" });
  });

  it("shows a problem next to its field", async () => {
    const form = await openForm();
    expect(await save(form, { title: { value: " " } })).toMatchObject({ errors: { title: expect.any(String) } });
    expect(await save(form, { assignee: { selected_user: "UGUEST" } })).toMatchObject({
      errors: { assignee: expect.stringContaining("not connected") },
    });
  });

  it.each([
    [
      "the person lost access",
      async () => {
        await run(`UPDATE workspace_members SET role = 'owner' WHERE user_id = 'viewer'`);
        await run(`DELETE FROM workspace_members WHERE user_id = 'owner'`);
      },
    ],
    [
      "the person lost edit access",
      async () => {
        await run(`UPDATE workspace_members SET role = 'owner' WHERE user_id = 'viewer'`);
        await run(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = 'owner'`);
      },
    ],
    ["the task was archived", () => run(`UPDATE pages SET archived_at = 1 WHERE id = 'page'`)],
    ["Slack was reinstalled", () => run(`UPDATE slack_installations SET generation = generation + 1`)],
  ])("saves nothing after %s", async (_, change) => {
    const form = await openForm();
    const before = await task();
    await change();
    await save(form, { title: { value: "Too late" } });
    expect(await task()).toEqual(before);
    expect(last("entity.presentDetails").error).toMatchObject({ status: "edit_error" });
  });

  it("does not accept another person's form, or one that has expired", async () => {
    const form = await openForm();
    await run(`UPDATE workspace_members SET role = 'editor' WHERE user_id = 'viewer'`);
    await save(form, { title: { value: "Not mine" } }, { user: "UVIEWER" });
    expect(last("entity.presentDetails").error?.custom_message).toContain("out of date");
    await run(`DELETE FROM slack_product_sessions`);
    await save(form, { title: { value: "Expired" } });
    expect(last("entity.presentDetails").error?.custom_message).toContain("out of date");
    expect(await task()).toMatchObject({ title: "Launch *plan*" });
  });

  it("lists the people who can be assigned", async () => {
    const { metadata } = await request("details");
    expect(metadata.entity_payload.fields).toMatchObject({
      assignee: {
        edit: {
          select: {
            current_value: "member:owner",
            static_options: [{ value: "unassigned" }, { value: "member:owner" }, { value: "member:viewer" }],
          },
        },
      },
    });
  });

  it("saves a form from which Slack left out the unchanged status", async () => {
    await setCell("status", "select_value", "tasks-doing");
    await openForm();
    await setCell("title", "text_value", "Their title");
    await openForm();
    const press = submission("", { title: { value: "My title" } });
    delete (press.view!.state!.values as Record<string, unknown>).status;
    expect(await interact(press)).toBeUndefined();
    expect(await task()).toMatchObject({ title: "My title", status: "doing", assignee: "owner" });
  });
});

describe("comments in the panel", () => {
  const rich = (text: string, ...more: unknown[]) => ({
    type: "rich_text",
    elements: [{ type: "rich_text_section", elements: [{ type: "text", text }, ...more] }],
  });
  const write = (
    text: unknown,
    options: { user?: string; trigger?: string; root?: string; edit?: string; page?: string; env?: Env } = {},
  ) =>
    interact(
      {
        type: "view_submission",
        team: { id: "T123" },
        user: { id: options.user ?? "UVIEWER" },
        trigger_id: options.trigger ?? "post",
        view: {
          type: "entity_comment",
          callback_id: options.edit ? "work-object-edit-comment" : "work-object-post-comment",
          external_ref: { id: options.page ?? "page" },
          ...(options.edit ? { external_id: options.edit } : {}),
          ...(options.root ? { thread_root_id: options.root } : {}),
          state: { values: { comment_input_block: { comment_input_action: { rich_text_value: text } } } },
        },
      },
      options.env,
    );
  const remove = (id: string, user = "UVIEWER", bindings = runtime()) =>
    interact(
      {
        type: "block_actions",
        team: null,
        user: { id: user, team_id: "T123" },
        trigger_id: "delete",
        container: { type: "entity_comment", external_ref: { id: "page" } },
        actions: [{ action_id: "noteflare_entity_comment_delete", value: id }],
      } as unknown as SlackInteractionPayload,
      bindings,
    );
  const acknowledged = () => last("entity.acknowledgeCommentAction");
  const stored = async () =>
    (
      await env.DB.prepare(
        `SELECT thread_id, user_id, plain_text, deleted_at FROM comments ORDER BY created_at, id`,
      ).all<{
        thread_id: string;
        user_id: string;
        plain_text: string;
        deleted_at: number | null;
      }>()
    ).results;

  it("posts, answers, edits and deletes comments as the person in Slack", async () => {
    await write(rich("Is this still *right*?"));
    const root = acknowledged().comment;
    expect(root).toMatchObject({
      sender: { user_id: "UVIEWER" },
      can_edit: true,
      can_delete: true,
      can_reply: true,
      reply_count: 0,
      comment: { blocks: rich("Is this still *right*?") },
    });
    expect(root.id.length).toBeLessThanOrEqual(25);

    await write(rich("Yes"), { user: "UOWNER", trigger: "reply", root: root.id });
    expect(acknowledged().comment).toMatchObject({ sender: { user_id: "UOWNER" }, thread_root_id: root.id });
    expect((await request("comments", { user: "UVIEWER" })).comments).toMatchObject([
      { id: root.id, can_edit: true, reply_count: 1, reply_users: [{ user_id: "UOWNER" }] },
    ]);
    expect((await request("comments", { user: "UVIEWER", thread_root_id: root.id })).comments).toMatchObject([
      { thread_root_id: root.id, can_edit: false, can_delete: false, comment: { blocks: rich("Yes") } },
    ]);

    await write(rich("Is this right?"), { trigger: "edit", edit: root.id });
    expect(acknowledged().comment).toMatchObject({ id: root.id, comment: { blocks: rich("Is this right?") } });
    await remove(root.id);
    expect(acknowledged()).toEqual({ trigger_id: "delete" });
    expect(await stored()).toMatchObject([
      { user_id: "viewer", deleted_at: expect.any(Number) },
      { user_id: "owner", plain_text: "Yes", deleted_at: null },
    ]);
    // The answer stays readable under a placeholder.
    expect((await request("comments")).comments).toMatchObject([{ id: root.id, can_edit: false, can_delete: false }]);
    expect(JSON.stringify(last("entity.presentComments"))).toContain("This comment was deleted.");
  });

  it("adds one comment when Slack delivers it twice", async () => {
    await write(rich("Once"));
    const first = acknowledged();
    await write(rich("Once"));
    expect(acknowledged()).toEqual(first);
    expect(await stored()).toHaveLength(1);
    await write(rich("Once"), { trigger: "another" });
    expect(await stored()).toHaveLength(2);
  });

  it("mentions only connected people who can open the page", async () => {
    const mention = { type: "user", user_id: "UOWNER" };
    await write(rich("Ask ", mention, { type: "user", user_id: "UGUEST" }));
    expect(acknowledged().comment).toMatchObject({
      comment: { blocks: { elements: [{ elements: [{}, mention, {}] }] } },
    });
    const mentions = await env.DB.prepare(`SELECT user_id FROM notifications WHERE event_type = 'mention'`).all();
    expect(mentions.results).toEqual([{ user_id: "owner" }]);
  });

  it("changes only the person's own comments", async () => {
    await write(rich("Mine"));
    const { id } = acknowledged().comment;
    await write(rich("Changed"), { user: "UOWNER", trigger: "edit", edit: id });
    expect(acknowledged().error).toEqual(expect.any(String));
    expect(await stored()).toMatchObject([{ plain_text: "Mine", deleted_at: null }]);
  });

  it("does not offer to edit a comment that Slack cannot show in full", async () => {
    await createCommentThread(runtime(), member("viewer"), page, [
      { type: "paragraph", content: [{ type: "text", text: "Red", styles: { textColor: "red" } }] },
    ]);
    expect((await request("comments", { user: "UVIEWER" })).comments).toMatchObject([
      { can_edit: false, can_delete: true },
    ]);
  });

  it("does not replace formatting that was added after the panel was opened", async () => {
    await write(rich("Plain"));
    const { id } = acknowledged().comment;
    const red = [{ type: "paragraph", content: [{ type: "text", text: "Red", styles: { textColor: "red" } }] }];
    const format = () =>
      run(`UPDATE comments SET body_json = ?, plain_text = 'Red', updated_at = updated_at + 1000`, JSON.stringify(red));
    const racing = runtime({
      DB: afterD1(
        env.DB,
        (sql) => sql.includes("SELECT user_id, deleted_at, body_json FROM comments"),
        async () => {
          await format();
        },
      ),
    });
    await write(rich("Changed"), { trigger: "racing", edit: id, env: racing });
    expect(acknowledged().error).toEqual(expect.any(String));
    expect(await stored()).toMatchObject([{ plain_text: "Red" }]);
    await write(rich("Changed"), { trigger: "edit", edit: id });
    expect(acknowledged().error).toContain("Edit it in NoteFlare");
    expect(await stored()).toMatchObject([{ plain_text: "Red" }]);
  });

  it("leaves out resolved discussions", async () => {
    const thread = await createCommentThread(runtime(), member("owner"), page, body("Settled"));
    await setThreadResolved(runtime(), member("owner"), page, thread.id, true);
    expect((await request("comments")).comments).toEqual([]);
  });

  it("saves no reply to a discussion that was resolved while the panel was open", async () => {
    await write(rich("Question"));
    const root = acknowledged().comment.id;
    const { id } = (await env.DB.prepare(`SELECT id FROM comment_threads`).first<{ id: string }>())!;
    const racing = runtime({
      DB: afterD1(
        env.DB,
        (sql) => sql.includes("SELECT * FROM comment_operations"),
        async () => {
          await setThreadResolved(runtime(), member("owner"), page, id, true);
        },
      ),
    });
    await write(rich("Racing"), { root, trigger: "racing", env: racing });
    expect(acknowledged().error).toEqual(expect.any(String));
    await write(rich("Late"), { root, trigger: "late" });
    expect(acknowledged().error).toContain("Reopen it in NoteFlare");
    expect(await stored()).toMatchObject([{ plain_text: "Question" }]);
    expect(await stored()).toHaveLength(1);
  });

  it("shows the latest comments and earlier ones on request", async () => {
    for (const [index, text] of ["One", "Two", "Three"].entries()) {
      const { id } = await createCommentThread(runtime(), member("owner"), page, body(text));
      await run(`UPDATE comments SET created_at = ? WHERE thread_id = ?`, 1000 + index, id);
    }
    const recent = await request("comments", { limit: 2 });
    expect(recent.comments.map(({ timestamp }) => timestamp)).toHaveLength(2);
    expect(JSON.stringify(recent)).toMatch(/Two.*Three/);
    const older = await request("comments", { limit: 2, cursor: (recent as unknown as { cursor: string }).cursor });
    expect(JSON.stringify(older)).toContain("One");
    expect(older).not.toHaveProperty("cursor");
  });

  it("shows and accepts nothing without access to the page", async () => {
    await createCommentThread(runtime(), member("owner"), page, body("Private words"));
    await makePrivate();
    expect(await request("comments", { user: "UVIEWER" })).toEqual({
      trigger_id: "trigger",
      comments: [],
      can_post_comment: false,
    });
    await write(rich("Let me in"));
    expect(acknowledged().error).toContain("no longer available");
    expect(await stored()).toHaveLength(1);
    expect(JSON.stringify(slack.calls)).not.toContain("Private words");
  });

  it("sends nothing when access ends while the comments are read", async () => {
    await createCommentThread(runtime(), member("owner"), page, body("Private words"));
    const racing = runtime({
      DB: afterD1(
        env.DB,
        (sql) => sql.includes("FROM comments"),
        async () => {
          await makePrivate();
        },
      ),
    });
    expect(await request("comments", { user: "UVIEWER", env: racing })).toMatchObject({ comments: [] });
  });

  it.each([
    ["posted", "FROM comment_operations", {}],
    ["answered", "FROM comment_operations", { answer: true }],
    ["edited", "deleted_at, body_json FROM comments", { edit: true }],
    ["deleted", "user_id, deleted_at FROM comments", { edit: true }],
  ])(
    "saves nothing when access ends while a comment is being %s",
    async (action, statement, { answer, edit }: { answer?: boolean; edit?: boolean }) => {
      await write(rich("Before"));
      const { id } = acknowledged().comment;
      const before = await stored();
      const racing = runtime({
        DB: afterD1(
          env.DB,
          (sql) => sql.includes(statement),
          async () => {
            await makePrivate();
          },
        ),
      });
      if (action === "deleted") await remove(id, "UVIEWER", racing);
      else
        await write(rich("After"), {
          trigger: "late",
          env: racing,
          ...(answer ? { root: id } : {}),
          ...(edit ? { edit: id } : {}),
        });
      expect(await env.DB.prepare(`SELECT space_id FROM pages WHERE id = 'page'`).first<string>("space_id")).toBe(
        "private",
      );
      expect(acknowledged()).toMatchObject({ error: expect.any(String) });
      expect(await stored()).toEqual(before);
    },
  );

  it("explains why a comment was not saved", async () => {
    await write(rich("Hello"), { env: off() });
    expect(acknowledged().error).toContain("not taking changes");
    await write(rich("Hello"), { user: "UGUEST" });
    expect(acknowledged().error).toContain("Connect");
    slack.replies["users.info"] = {
      ok: true,
      user: { id: "UOWNER", team_id: "T123", name: "someone", is_restricted: true },
    };
    await write(rich("Hello"), { user: "UOWNER" });
    expect(acknowledged().error).toContain("guest accounts");
    delete slack.replies["users.info"];
    await write(rich("Hello"), { root: "missing" });
    expect(acknowledged().error).toContain("no longer exists");
    await write({ type: "rich_text", elements: [] });
    expect(acknowledged().error).toEqual(expect.any(String));
    expect(await stored()).toEqual([]);
  });

  it("keeps a comment that Slack could not be told about", async () => {
    slack.replies["entity.acknowledgeCommentAction"] = "busy";
    await write(rich("Kept"));
    expect(await stored()).toMatchObject([{ plain_text: "Kept" }]);
  });
});

describe("previews in a message", () => {
  const link = "http://example.test/?page=page";
  const PUBLIC_SHARE = "noteflare_unfurl_share";
  async function post(options: { env?: Env; links?: string[] } = {}) {
    const bindings = options.env ?? runtime();
    await handleSlackEvent(bindings, {
      type: "event_callback",
      event_id: crypto.randomUUID(),
      team_id: "T123",
      event: {
        type: "link_shared",
        user: "UOWNER",
        channel: "CLAUNCH",
        message_ts: "1700000000.000100",
        links: (options.links ?? [link]).map((url) => ({ url })),
      },
    });
    const { results } = await env.DB.prepare(`SELECT id FROM outbox WHERE topic = 'slack_unfurl'`).all<{
      id: string;
    }>();
    for (const { id } of results)
      await consumeDeliveryMessage(bindings, { body: {}, attempts: 1, ack: vi.fn(), retry: vi.fn() } as never, {
        outboxId: id,
      });
    return sent("chat.unfurl").map(({ payload }) => payload as { metadata?: { entities: object[] }; unfurls?: object });
  }
  /** Previews that can be shared publicly are drawn by the refresh queue. */
  async function refresh(bindings: Env) {
    const { results } = await env.DB.prepare(`SELECT id FROM slack_share_refreshes ORDER BY revision`).all<{
      id: string;
    }>();
    for (const { id } of results) await deliverShareRefresh(bindings, id);
    return last("chat.unfurl").metadata;
  }
  async function mapChannel() {
    await run(`UPDATE round2_runtime SET share_enabled = 1`);
    await run(
      `INSERT INTO slack_channel_subscriptions (id,installation_id,space_id,page_id,channel_id,channel_name,channel_type,event_types_json,cadence,created_by,created_at,updated_at,validation_state)
        VALUES ('mapping','installation','workspace-general',NULL,'CLAUNCH','launch','public_channel','[]','immediate','owner',1,1,'valid')`,
    );
  }

  it("shows a page as a Work Object", async () => {
    const [preview, ...others] = await post();
    expect(others).toEqual([]);
    expect(preview).toMatchObject({
      channel: "CLAUNCH",
      ts: "1700000000.000100",
      metadata: { entities: [{ app_unfurl_url: link, url: link, external_ref: { id: "page" } }] },
    });
    // Slack takes one kind of preview or the other in a call.
    expect(preview).not.toHaveProperty("unfurls");
    expect(JSON.stringify(preview)).not.toContain(PUBLIC_SHARE);
  });

  it("keeps the earlier card while the feature is off", async () => {
    const [preview] = await post({ env: off() });
    expect(preview).toHaveProperty(["unfurls", link]);
    expect(preview).not.toHaveProperty("metadata");
  });

  it.each(["feature_not_enabled", "invalid_metadata_format"])("falls back to the card after %s", async (error) => {
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const entity = String(init?.body).includes('"entities"');
      slack.replies = entity ? { "chat.unfurl": { ok: false, error } } : {};
      return mockSlack(input, init);
    });
    const previews = await post();
    expect(previews).toHaveLength(2);
    expect(previews[1]).toHaveProperty(["unfurls", link]);
  });

  it("does not send a second preview after an answer that says nothing about the format", async () => {
    slack.replies["chat.unfurl"] = { ok: false, error: "cannot_unfurl_message" };
    await expect(post()).rejects.toMatchObject({ code: "cannot_unfurl_message" });
    expect(sent("chat.unfurl")).toHaveLength(1);
  });

  it("sends nothing about a page that the person cannot see", async () => {
    await run(`UPDATE workspace_members SET role = 'owner' WHERE user_id = 'viewer'`);
    await run(`UPDATE workspace_members SET role = 'editor' WHERE user_id = 'owner'`);
    expect(await post({ links: ["http://example.test/?page=secret"] })).toEqual([]);
  });

  it("offers public sharing where the channel allows it, and keeps it through a refresh", async () => {
    await mapChannel();
    const bindings = runtime({ SLACK_SHARE_REFRESH_ENABLED: "true", SLACK_CHANNEL_VALIDATION_ENABLED: "true" });
    await post({ env: bindings });
    const reference = (await env.DB.prepare(`SELECT id FROM slack_share_references`).first<string>("id"))!;
    const action = (name: string) => ({
      entity_payload: { actions: { overflow_actions: [{ action_id: `${PUBLIC_SHARE}_${name}`, value: reference }] } },
    });
    expect(await refresh(bindings)).toMatchObject({ entities: [action("create")] });

    // Slack describes the attachment of a Work Object differently from the link in its container.
    await acceptSlackWorkspaceInteraction(bindings, {
      type: "block_actions",
      team: { id: "T123" },
      user: { id: "UOWNER" },
      container: {
        type: "message_attachment",
        channel_id: "CLAUNCH",
        message_ts: "1700000000.000100",
        app_unfurl_url: link,
        external_ref: { id: "page" },
      },
      app_unfurl: { app_unfurl_url: "https://example.org/other" },
      actions: [{ action_id: `${PUBLIC_SHARE}_create`, action_ts: "1700000903.000001", value: reference }],
    });
    const receipt = await env.DB.prepare(`SELECT id FROM slack_interaction_receipts`).first<string>("id");
    await deliverSlackWorkspaceAction(bindings, receipt!);
    expect(await refresh(bindings)).toMatchObject({ entities: [action("view")] });
  });

  it("replaces a preview with an empty one when its page is no longer visible", async () => {
    await mapChannel();
    const bindings = runtime({ SLACK_SHARE_REFRESH_ENABLED: "true", SLACK_CHANNEL_VALIDATION_ENABLED: "true" });
    await post({ env: bindings });
    await run(`UPDATE pages SET archived_at = 1 WHERE id = 'page'`);
    const replaced = await refresh(bindings);
    expect(replaced).toMatchObject({ entities: [{ app_unfurl_url: link, external_ref: { id: "page" } }] });
    expect(JSON.stringify(replaced)).toContain("no longer available");
    expect(JSON.stringify(replaced)).not.toContain("Launch");
  });
});

it("leaves every other Slack interaction to its own handler", async () => {
  for (const payload of [
    { type: "view_submission", view: { callback_id: "noteflare_task" } },
    { type: "block_actions", actions: [{ action_id: "noteflare_dm_reply" }] },
    { type: "block_suggestion", action_id: "noteflare_assignee" },
  ] as SlackInteractionPayload[])
    expect(await acceptSlackEntityInteraction(runtime(), payload)).toEqual({ handled: false });
});
