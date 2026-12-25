import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedSlackWorkspace, sent, slack } from "../../tests/helpers/slack";
import { createCommentThread, setThreadResolved, type CommentPage } from "./comments";
import type { Env, MemberContext } from "./env";
import { consumeDeliveryMessage, redriveStaleSlackOutbox } from "./jobs";
import { deliverNotification, snoozeOutboxId } from "./notifications";
import { encryptSlackToken } from "./slack";
import { acceptSlackDmInteraction } from "./slack-dm-actions";
import { nextMorning } from "./slack-schedule";
import { taskListStatements } from "./tasks";

const TS = "1700000000.000100";
const page: CommentPage = {
  id: "page",
  workspace_id: "workspace",
  space_id: "workspace-general",
  content_epoch: 1,
  created_by: "owner",
  effective_role: "owner",
};
const body = (text: string) => [{ type: "paragraph", content: [{ type: "text", text }] }];
const first = <T>(sql: string, ...binds: unknown[]) =>
  env.DB.prepare(sql)
    .bind(...binds)
    .first<T>();
const readAt = (id: string) =>
  env.DB.prepare(`SELECT read_at FROM notifications WHERE id = ?`).bind(id).first<number>("read_at");
const lastView = (method: string) => JSON.stringify(sent(method).at(-1)?.payload ?? null);

const runtime = (overrides: Partial<Env> = {}) =>
  ({
    ...env,
    SLACK_CLIENT_ID: "client",
    SLACK_CLIENT_SECRET: "secret",
    SLACK_SIGNING_SECRET: "signing",
    SLACK_TOKEN_ENCRYPTION_KEY: "test-token-key-long-enough-for-encryption",
    ...overrides,
  }) as unknown as Env;

const owner: MemberContext = {
  user: { id: "owner", name: "Owner", email: "owner@example.test" },
  role: "owner",
  workspace: { id: "workspace", name: "Notes", locationHint: null },
  session: { id: "session", expiresAt: new Date(Date.now() + 60_000) },
};

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  await seedSlackWorkspace(await encryptSlackToken(runtime(), "xoxb-test"));
  await env.DB.batch(
    ["mention", "reply", "task_assigned", "reminder", "thread_resolved"].flatMap((event) =>
      ["owner", "viewer"].map((user) =>
        env.DB.prepare(
          `INSERT INTO notification_preferences (user_id, event_type, in_app, email, slack, timezone)
            VALUES (?, ?, 1, 'off', 'immediate', 'America/Los_Angeles')`,
        ).bind(user, event),
      ),
    ),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function notify(
  event: string,
  options: { user?: string; page?: string; thread?: string; comment?: string } = {},
) {
  const user = options.user ?? "viewer";
  const id = `${event}:source:${user}`;
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO notifications (id,workspace_id,user_id,actor_id,page_id,thread_id,event_type,dedupe_key,data_json,created_at)
        VALUES (?,'workspace',?,?,?,?,?,?,?,?)`,
    ).bind(
      id,
      user,
      user === "viewer" ? "owner" : "viewer",
      options.page ?? "page",
      options.thread ?? null,
      event,
      id,
      JSON.stringify(options.comment ? { commentId: options.comment } : {}),
      Date.now(),
    ),
    env.DB.prepare(
      `INSERT INTO outbox (id,workspace_id,topic,payload_json,available_at,created_at) VALUES (?,'workspace','notification','{}',1,1)`,
    ).bind(`outbox:${id}`),
  ]);
  return id;
}
/** The owner comments, which mentions the viewer. */
async function mention(user = "viewer") {
  const thread = await createCommentThread(runtime(), owner, page, body("Can you check the *launch* date?"));
  const id = await notify("mention", { user, thread: thread.id, comment: thread.comments[0]!.id });
  return { id, threadId: thread.id };
}
async function assignTask() {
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
  return notify("task_assigned", { user: "owner" });
}
const taskStatus = () =>
  first<{ select_value: string }>(`SELECT select_value FROM table_cells WHERE column_id = 'tasks-status'`);

async function press(
  notificationId: string,
  action: string,
  options: { user?: string; choice?: string; at?: string } = {},
) {
  return acceptSlackDmInteraction(
    runtime(),
    {
      type: "block_actions",
      team: { id: "T123" },
      user: { id: options.user ?? "UVIEWER" },
      trigger_id: "trigger",
      channel: { id: "D123" },
      message: { ts: TS },
      actions: [
        {
          action_id: `noteflare_dm_${action}`,
          block_id: notificationId,
          action_ts: options.at ?? "1700000900.000001",
          ...(options.choice ? { selected_option: { value: options.choice } } : { value: action }),
        },
      ],
    },
    Date.now() + 2_700,
  );
}
async function sendReply(notificationId: string, text: string, user = "UVIEWER") {
  return acceptSlackDmInteraction(
    runtime(),
    {
      type: "view_submission",
      team: { id: "T123" },
      user: { id: user },
      view: {
        id: "VREPLY",
        callback_id: "noteflare_dm_reply",
        private_metadata: JSON.stringify({ notificationId, channelId: "D123", messageTs: TS }),
        state: { values: { reply: { value: { value: text } } } },
      },
    },
    Date.now() + 2_700,
  );
}
/** Delivers every queued press, as often as asked. */
async function deliver(topic = "slack_dm_action", bindings: Env = runtime()) {
  const rows = await env.DB.prepare(`SELECT id FROM outbox WHERE topic = ?`).bind(topic).all<{ id: string }>();
  for (const { id } of rows.results)
    await consumeDeliveryMessage(bindings, { body: {}, attempts: 1, ack: vi.fn(), retry: vi.fn() } as never, {
      outboxId: id,
    });
  return rows.results.length;
}
const receipt = () =>
  first<{ outcome: string; payload_json: string | null }>(
    `SELECT outcome, payload_json FROM slack_interaction_receipts ORDER BY rowid DESC LIMIT 1`,
  );
const comments = () =>
  env.DB.prepare(`SELECT user_id, plain_text FROM comments ORDER BY created_at, rowid`)
    .all<{ user_id: string; plain_text: string }>()
    .then(({ results }) => results);

describe("personal Slack messages", () => {
  const buttons = () =>
    [...lastView("chat.postMessage").matchAll(/"action_id":"noteflare_dm_(\w+)"/g)].map((m) => m[1]);

  it("offers only the actions this member can finish", async () => {
    const { id } = await mention();
    await deliverNotification(runtime(), id, `outbox:${id}`);
    const message = sent("chat.postMessage")[0]!.payload;
    expect(message.channel).toBe("UVIEWER");
    // A viewer who did not start the thread cannot resolve it.
    expect(buttons()).toEqual(["reply", "snooze"]);
    const text = JSON.stringify(message.blocks);
    expect(text).toContain("> Can you check the ∗launch∗ date?");
    expect(text).toContain("/?page=page|Open in NoteFlare");
    expect(text).toContain(`"block_id":"${id}"`);

    const own = await mention("owner");
    await deliverNotification(runtime(), own.id, `outbox:${own.id}`);
    expect(buttons()).toEqual(["reply", "resolve", "snooze"]);
    const task = await assignTask();
    await deliverNotification(runtime(), task, `outbox:${task}`);
    expect(buttons()).toEqual(["done", "snooze"]);
    const reminder = await notify("reminder");
    await deliverNotification(runtime(), reminder, `outbox:${reminder}`);
    expect(buttons()).toEqual(["snooze"]);
    const resolved = await notify("thread_resolved");
    await deliverNotification(runtime(), resolved, `outbox:${resolved}`);
    expect(buttons()).toEqual([]);
  });

  it("drops the buttons when the thread is already resolved", async () => {
    const { id, threadId } = await mention();
    await setThreadResolved(runtime(), owner, page, threadId, true);
    await deliverNotification(runtime(), id, `outbox:${id}`);
    expect(buttons()).toEqual([]);
  });
});

describe("Reply", () => {
  it("posts the member's words once, as them, and updates the message", async () => {
    const { id } = await mention();
    expect(await press(id, "reply")).toEqual({ handled: true, response: {} });
    const form = lastView("views.open");
    expect(form).toContain("Can you check the ∗launch∗ date?");
    expect(form).toContain('"callback_id":"noteflare_dm_reply"');

    const text = "Friday <works>\n*really*";
    expect(await sendReply(id, text)).toEqual({ handled: true, response: {} });
    await sendReply(id, text);
    await deliver();
    await deliver();
    expect(await comments()).toEqual([
      { user_id: "owner", plain_text: "Can you check the *launch* date?" },
      { user_id: "viewer", plain_text: "Friday <works> *really*" },
    ]);
    expect(await receipt()).toEqual({ outcome: "accepted", payload_json: null });
    expect(await readAt(id)).not.toBeNull();
    // The person who asked hears about the answer.
    expect(await first(`SELECT user_id FROM notifications WHERE event_type = 'reply'`)).toEqual({ user_id: "owner" });
    const updated = sent("chat.update").at(-1)!.payload;
    expect(updated).toMatchObject({ channel: "D123", ts: TS });
    expect(JSON.stringify(updated)).toContain("You replied in NoteFlare.");
    expect(JSON.stringify(updated)).not.toContain("noteflare_dm_reply");
  });

  it("keeps the form open when the reply cannot be sent", async () => {
    const { id } = await mention();
    expect((await sendReply(id, "   ")).response).toEqual({
      response_action: "errors",
      errors: { reply: "Write a reply before sending it." },
    });
    await env.DB.prepare(`UPDATE pages SET space_id = 'private' WHERE id = 'page'`).run();
    expect(JSON.stringify((await sendReply(id, "Friday")).response)).toContain("no longer available to you");
    expect(await deliver()).toBe(0);
  });

  it("does not reply after access is lost, and removes the old text", async () => {
    const { id } = await mention();
    await sendReply(id, "Friday");
    await env.DB.prepare(`UPDATE pages SET space_id = 'private' WHERE id = 'page'`).run();
    await deliver();
    expect(await comments()).toHaveLength(1);
    expect(await receipt()).toEqual({ outcome: "denied", payload_json: null });
    expect(lastView("chat.update")).toContain("no longer available to you");
    expect(lastView("chat.update")).not.toMatch(/Launch|Can you check/);
  });

  it("opens nothing for a page the member can no longer see", async () => {
    const { id } = await mention();
    await env.DB.prepare(`UPDATE pages SET space_id = 'private' WHERE id = 'page'`).run();
    await press(id, "reply");
    expect(lastView("views.open")).toContain("no longer available to you");
    expect(lastView("views.open")).not.toMatch(/Launch|Can you check/);
    await deliver();
    expect(lastView("chat.update")).not.toMatch(/Launch|Can you check/);
  });
});

describe("Resolve and Mark done", () => {
  it("resolves the thread and removes the buttons", async () => {
    const { id, threadId } = await mention("owner");
    await press(id, "resolve", { user: "UOWNER" });
    await press(id, "resolve", { user: "UOWNER" });
    expect(await deliver()).toBe(1);
    expect(await first(`SELECT resolved_by FROM comment_threads WHERE id = ?`, threadId)).toEqual({
      resolved_by: "owner",
    });
    expect(lastView("chat.update")).toContain("This thread is resolved.");
    expect(lastView("chat.update")).not.toContain('"type":"actions"');
  });

  it("refuses a member who may not resolve the thread", async () => {
    const { id, threadId } = await mention();
    await press(id, "resolve");
    await deliver();
    expect(await first(`SELECT resolved_at FROM comment_threads WHERE id = ?`, threadId)).toEqual({
      resolved_at: null,
    });
    expect(await receipt()).toMatchObject({ outcome: "forbidden" });
    expect(lastView("chat.update")).toContain("You no longer have permission");
  });

  it("completes the task once, even if the first delivery is repeated", async () => {
    const id = await assignTask();
    await press(id, "done", { user: "UOWNER" });
    slack.replies["chat.update"] = "busy";
    await expect(deliver()).rejects.toMatchObject({ method: "chat.update" });
    expect(await taskStatus()).toEqual({ select_value: "tasks-done" });
    const revision = await first(`SELECT revision FROM table_state WHERE page_id = 'tasks'`);
    delete slack.replies["chat.update"];
    await env.DB.prepare(`DELETE FROM slack_method_cooldowns`).run();
    await deliver();
    expect(await first(`SELECT revision FROM table_state WHERE page_id = 'tasks'`)).toEqual(revision);
    expect(lastView("chat.update")).toContain("This task is done.");
    expect(await readAt(id)).not.toBeNull();
  });

  it("says when someone else is editing the task list", async () => {
    const id = await assignTask();
    await env.DB.prepare(
      `INSERT INTO table_leases (page_id,token_hash,holder_user_id,holder_session_id,expires_at) VALUES ('tasks','other','viewer','other',?)`,
    )
      .bind(Date.now() + 60_000)
      .run();
    await press(id, "done", { user: "UOWNER" });
    await deliver();
    expect(await taskStatus()).toBeNull();
    expect(lastView("chat.update")).toContain("Someone else is editing this");
    expect(lastView("chat.update")).toContain("noteflare_dm_done");
  });
});

describe("Snooze", () => {
  const snooze = (id: string) =>
    first<{ available_at: number; enqueued_at: number | null }>(
      `SELECT available_at, enqueued_at FROM outbox WHERE id = ?`,
      snoozeOutboxId(id),
    );
  const wake = async (id: string) => {
    await env.DB.prepare(
      `UPDATE outbox SET available_at = 1, payload_json = json_set(payload_json, '$.wakeAt', 1) WHERE id = ?`,
    )
      .bind(snoozeOutboxId(id))
      .run();
    await deliver("slack_notification_snooze");
  };

  it("sends the message again at the chosen time, and moves it when asked again", async () => {
    const { id } = await mention();
    const before = Date.now();
    await press(id, "snooze", { choice: "hour" });
    await deliver();
    const hour = (await snooze(id))!.available_at;
    expect(hour - before).toBeGreaterThanOrEqual(3_600_000);
    expect(lastView("chat.update")).toContain("Snoozed until <!date^");
    expect(lastView("chat.update")).toContain("noteflare_dm_snooze");
    expect(await readAt(id)).toBeNull();

    await press(id, "snooze", { choice: "tomorrow", at: "1700000900.000002" });
    await deliver();
    expect((await snooze(id))!.available_at).toBe(nextMorning(Date.now(), "tomorrow", "America/Los_Angeles"));
    // A message queued for the earlier time finds that it was moved.
    await deliver("slack_notification_snooze");
    expect(sent("chat.postMessage")).toHaveLength(0);

    await wake(id);
    await wake(id);
    expect(sent("chat.postMessage")).toHaveLength(1);
    expect(lastView("chat.postMessage")).toContain("You snoozed this message.");
    expect(lastView("chat.postMessage")).toContain("noteflare_dm_reply");

    // The second message can be snoozed as well.
    await press(id, "snooze", { choice: "hour", at: "1700000900.000003" });
    await deliver();
    await wake(id);
    expect(sent("chat.postMessage")).toHaveLength(2);
  });

  it.each([
    ["it was read in NoteFlare", `UPDATE notifications SET read_at = 1`],
    ["access was lost", `UPDATE pages SET space_id = 'private' WHERE id = 'page'`],
    ["the thread was resolved", `UPDATE comment_threads SET resolved_at = 1`],
    ["Slack messages were turned off", `UPDATE notification_preferences SET slack = 'off'`],
  ])("stays quiet when %s", async (_reason, change) => {
    const { id } = await mention();
    await press(id, "snooze", { choice: "hour" });
    await deliver();
    await env.DB.prepare(change).run();
    await wake(id);
    expect(sent("chat.postMessage")).toHaveLength(0);
  });

  it("ignores a time that was not offered", async () => {
    const { id } = await mention();
    await press(id, "snooze", { choice: "never" });
    expect(await deliver()).toBe(0);
  });
});

describe("who can act", () => {
  it("does nothing for anyone but the recipient", async () => {
    const { id } = await mention();
    await press(id, "resolve", { user: "UOWNER" });
    await press(id, "resolve", { user: "USTRANGER" });
    await deliver();
    expect(await first(`SELECT count(*) count FROM comment_threads WHERE resolved_at IS NOT NULL`)).toEqual({
      count: 0,
    });
    expect(JSON.stringify(sent("chat.update"))).not.toMatch(/Launch|Can you check/);
  });

  it("asks a disconnected member to connect", async () => {
    const { id } = await mention("owner");
    await press(id, "resolve", { user: "UOWNER" });
    await env.DB.prepare(`DELETE FROM slack_user_links WHERE user_id = 'owner'`).run();
    await deliver();
    expect(await first(`SELECT count(*) count FROM comment_threads WHERE resolved_at IS NOT NULL`)).toEqual({
      count: 0,
    });
    expect(lastView("chat.update")).toContain("Connect your Slack account");
  });

  it("drops a press made before the app was reinstalled, and accepts a new one", async () => {
    const { id, threadId } = await mention("owner");
    await press(id, "resolve", { user: "UOWNER" });
    await env.DB.batch([
      env.DB.prepare(`UPDATE slack_installations SET generation = generation + 1`),
      env.DB.prepare(`UPDATE slack_user_links SET installation_generation = installation_generation + 1`),
    ]);
    await deliver();
    expect(sent("chat.update")).toHaveLength(0);
    expect(await first(`SELECT resolved_at FROM comment_threads WHERE id = ?`, threadId)).toEqual({
      resolved_at: null,
    });
    await press(id, "resolve", { user: "UOWNER", at: "1700000900.000002" });
    await deliver();
    expect(await first(`SELECT resolved_by FROM comment_threads WHERE id = ?`, threadId)).toEqual({
      resolved_by: "owner",
    });
  });

  it("explains a press that Slack or the queue delivered too late", async () => {
    const { id } = await mention("owner");
    await press(id, "resolve", { user: "UOWNER" });
    await env.DB.batch([
      env.DB.prepare(`UPDATE slack_interaction_receipts SET received_at = received_at - 660000`),
      env.DB.prepare(`UPDATE outbox SET enqueued_at = 1, slack_redrive_due_at = 1 WHERE topic = 'slack_dm_action'`),
    ]);
    expect(await redriveStaleSlackOutbox(runtime())).toBe(1);
    await env.DB.prepare(`UPDATE outbox SET available_at = 1 WHERE topic = 'slack_dm_action'`).run();
    await deliver();
    expect(await receipt()).toMatchObject({ outcome: "expired" });
    expect(lastView("chat.update")).toContain("Slack took too long to deliver that");
    expect(lastView("chat.update")).toContain("noteflare_dm_resolve");
  });
});
