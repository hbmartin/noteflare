import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterD1 } from "../../tests/helpers/d1-races";
import { protectSlackFixtureUsers } from "../../tests/helpers/security";
import type { Env, MemberContext } from "./env";
import { consumeDeliveryMessage, redriveStaleSlackOutbox, sweepOutbox } from "./jobs";
import {
  deliverSlackConnectPrompt,
  encryptSlackToken,
  handleSlackEvent,
  preparePersonalSlackNotification,
  sendPersonalSlackNotification,
  sendSlackTestMessage,
  slackWorkspaceStatus,
  type SlackInstallation,
} from "./slack";
import { taskListStatements } from "./tasks";
import { acceptSlackPostInteraction, deliverSlackPost } from "./slack-posts";
import {
  acceptSlackWorkspaceInteraction,
  deliverSlackSearchUpdate,
  deliverSlackWorkspaceAction,
  openSlackSearch,
} from "./slack-workspace";

const scopes =
  "commands,chat:write,links:read,links:write,channels:read,channels:history,groups:read,groups:history,users:read,reactions:read,files:write";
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
const POST_ID = "11111111-1111-4111-8111-111111111111";

type Call = { method: string; payload: Record<string, unknown> };
let calls: Call[] = [];
let replies: Record<string, Record<string, unknown> | "lost" | "busy"> = {};
let history: Array<Record<string, unknown>> = [];
const sent = (method: string) => calls.filter((call) => call.method === method);

async function mockSlack(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input));
  const method = url.pathname.split("/").at(-1)!;
  const payload =
    init?.method === "GET"
      ? Object.fromEntries(url.searchParams)
      : (JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
  calls.push({ method, payload });
  const reply = replies[method];
  if (method === "chat.postMessage" && reply !== "busy" && (!reply || reply === "lost" || reply.ok))
    history.push({ ts: ((Date.now() - 1) / 1000).toFixed(6), user: "UBOT", metadata: payload.metadata });
  if (reply === "lost") throw new TypeError("connection lost");
  if (reply === "busy") return new Response(null, { status: 429, headers: { "retry-after": "1" } });
  if (reply) return Response.json(reply);
  if (method === "users.info")
    return Response.json({ ok: true, user: { id: payload.user, team_id: "T123", name: "someone" } });
  if (method === "conversations.info")
    return Response.json({
      ok: true,
      channel: { id: payload.channel, name: "launch", is_channel: true, is_member: true },
    });
  if (method === "conversations.members") return Response.json({ ok: true, members: ["UOWNER", "UVIEWER"] });
  if (method === "conversations.history") return Response.json({ ok: true, messages: history });
  if (method === "chat.postMessage")
    return Response.json({ ok: true, channel: payload.channel, ts: history.at(-1)!.ts });
  if (method.startsWith("views."))
    return Response.json({ ok: true, view: { id: "VSEARCH", hash: `h${calls.length}` } });
  return Response.json({ ok: true });
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  calls = [];
  replies = {};
  history = [];
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO user (id,name,email,createdAt,updatedAt) VALUES ('owner','Owner','owner@example.test',1,1), ('viewer','Viewer','viewer@example.test',1,1)`,
    ),
    env.DB.prepare(`INSERT INTO workspaces (id,name,created_at) VALUES ('workspace','Notes',1)`),
    env.DB.prepare(
      `INSERT INTO workspace_members (workspace_id,user_id,role,created_at) VALUES ('workspace','owner','owner',1), ('workspace','viewer','viewer',1)`,
    ),
    env.DB.prepare(
      `INSERT INTO spaces (id,workspace_id,name,slug,visibility,position,created_at,updated_at) VALUES ('private','workspace','Private plans','private','private','a1',1,1)`,
    ),
    env.DB.prepare(
      `INSERT INTO pages (id,workspace_id,space_id,kind,position,title,plain_text,created_by,updated_by,created_at,updated_at) VALUES
        ('page','workspace','workspace-general','document','a0','Launch *plan*','Ship on Friday','owner','viewer',1,1700000000000),
        ('secret','workspace','private','document','a0','Secret plan','','owner','owner',1,1)`,
    ),
    env.DB.prepare(
      `INSERT INTO slack_installations (id,workspace_id,team_id,team_name,bot_user_id,bot_token_ciphertext,scopes,installed_by,created_at,updated_at) VALUES ('installation','workspace','T123','Slack','UBOT',?,?,'owner',1,1)`,
    ).bind(await encryptSlackToken(runtime(), "xoxb-test"), scopes),
    env.DB.prepare(
      `INSERT INTO account (id,accountId,providerId,userId,createdAt,updatedAt) VALUES ('owner-account','T123:UOWNER','slack','owner',1,1), ('viewer-account','T123:UVIEWER','slack','viewer',1,1)`,
    ),
    env.DB.prepare(
      `INSERT INTO slack_user_links (installation_id,user_id,slack_user_id,linked_at,better_auth_account_id,verification_method,verified_at,migration_state,security_generation,authorization_started_at) VALUES ('installation','owner','UOWNER',1,'owner-account','slack_openid',1,'verified',0,1), ('installation','viewer','UVIEWER',1,'viewer-account','slack_openid',1,'verified',0,1)`,
    ),
  ]);
  await protectSlackFixtureUsers(["owner", "viewer"]);
  vi.stubGlobal("fetch", vi.fn(mockSlack));
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function submission(overrides: { page?: string; channel?: string; note?: string; user?: string } = {}) {
  return {
    type: "view_submission",
    team: { id: "T123" },
    user: { id: overrides.user ?? "UOWNER" },
    view: {
      id: "VSHARE",
      callback_id: "noteflare_share_post",
      private_metadata: `${POST_ID}:${overrides.page ?? "page"}`,
      state: {
        values: {
          channel: { value: { selected_conversation: overrides.channel ?? "CLAUNCH" } },
          note: { value: { value: overrides.note ?? "" } },
        },
      },
    },
  };
}
const submit = (overrides?: Parameters<typeof submission>[0]) =>
  acceptSlackPostInteraction(runtime(), submission(overrides), Date.now() + 2_700);
const post = () =>
  env.DB.prepare(`SELECT state, message_ts, last_error, payload_json FROM slack_posts WHERE id = ?`)
    .bind(POST_ID)
    .first<{ state: string; message_ts: string | null; last_error: string | null; payload_json: string }>();
/** Moves an attempt far enough into the past for channel history to be conclusive. */
const settleAttempt = () =>
  env.DB.prepare(`UPDATE slack_posts SET attempted_at = attempted_at - 61000, created_at = created_at - 61000`).run();

describe("Share to channel", () => {
  it("opens the share form over search results, or says the page is unavailable", async () => {
    const open = (page: string, user: string) =>
      acceptSlackPostInteraction(
        runtime(),
        {
          type: "block_actions",
          team: { id: "T123" },
          user: { id: user },
          trigger_id: "trigger",
          actions: [{ action_id: "noteflare_share_open", action_ts: "1700000000.000001", value: page }],
        },
        Date.now() + 2_700,
      );
    expect(await open("secret", "UOWNER")).toEqual({ handled: true, response: {} });
    expect(JSON.stringify(sent("views.push").at(-1)!.payload.view)).toContain("Secret plan");
    await open("secret", "UVIEWER");
    const denied = JSON.stringify(sent("views.push").at(-1)!.payload.view);
    expect(denied).toContain("no longer available to you");
    expect(denied).not.toContain("Secret plan");
    await open("page", "USTRANGER");
    expect(sent("views.push")).toHaveLength(2);
  });

  it("posts one page card as the bot and reports the result in the form", async () => {
    const accepted = await submit({ note: "Please read <!channel> before *Friday*" });
    expect(accepted.response).toMatchObject({ response_action: "update" });
    // Slack may deliver the same submission twice.
    await submit({ note: "Please read <!channel> before *Friday*" });
    expect(await env.DB.prepare(`SELECT count(*) count FROM outbox WHERE topic = 'slack_post'`).first()).toEqual({
      count: 1,
    });
    const message = { body: {}, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await consumeDeliveryMessage(runtime(), message as never, { outboxId: `outbox:slack-post:${POST_ID}` });
    expect(message.ack).toHaveBeenCalledOnce();
    await deliverSlackPost(runtime(), POST_ID);
    expect(sent("chat.postMessage")).toHaveLength(1);
    const payload = sent("chat.postMessage")[0]!.payload;
    expect(payload).toMatchObject({
      channel: "CLAUNCH",
      parse: "none",
      unfurl_links: false,
      metadata: { event_type: "noteflare_post", event_payload: { delivery_id: POST_ID } },
    });
    const blocks = JSON.stringify(payload.blocks);
    expect(blocks).toContain("<@UOWNER> shared a page from NoteFlare");
    expect(blocks).toContain("/?page=page|Launch");
    expect(blocks).toContain("Ship on Friday");
    expect(blocks).toContain("Edited by Viewer");
    expect(blocks).not.toContain("<!channel>");
    expect(await post()).toMatchObject({ state: "sent", payload_json: "{}", last_error: null });
    expect(JSON.stringify(sent("views.update").at(-1)!.payload)).toContain("Shared to #launch.");
  });

  it("explains a channel the bot cannot use while the form is open", async () => {
    replies["conversations.info"] = {
      ok: true,
      channel: { id: "CLAUNCH", name: "launch", is_channel: true, is_member: false },
    };
    expect((await submit()).response).toEqual({
      response_action: "errors",
      errors: { channel: "Add NoteFlare to #launch first. Type /invite @NoteFlare in that channel." },
    });
    replies["conversations.info"] = {
      ok: true,
      channel: { id: "CLAUNCH", name: "launch", is_channel: true, is_member: true, is_ext_shared: true },
    };
    expect(JSON.stringify((await submit()).response)).toContain("shared with another organization");
    expect(await post()).toBeNull();
  });

  it("keeps private-space pages out of unmapped channels, including after submission", async () => {
    expect(JSON.stringify((await submit({ page: "secret" })).response)).toContain("not mapped to that channel");
    await env.DB.prepare(
      `INSERT INTO slack_channel_subscriptions (id,installation_id,space_id,channel_id,channel_name,created_by,created_at,updated_at)
        VALUES ('mapping','installation','private','CLAUNCH','launch','owner',1,1)`,
    ).run();
    expect((await submit({ page: "secret" })).response).toMatchObject({ response_action: "update" });
    await env.DB.prepare(`DELETE FROM slack_channel_subscriptions`).run();
    expect(await deliverSlackPost(runtime(), POST_ID)).toBe("done");
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect(await post()).toMatchObject({ state: "blocked", last_error: "slack_channel_unmapped" });
  });

  it("stops when the channel mapping is removed after the first checks", async () => {
    await env.DB.prepare(
      `INSERT INTO slack_channel_subscriptions (id,installation_id,space_id,channel_id,channel_name,created_by,created_at,updated_at)
        VALUES ('mapping','installation','private','CLAUNCH','launch','owner',1,1)`,
    ).run();
    await submit({ page: "secret" });
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes("conversations.members"))
        await env.DB.prepare(`DELETE FROM slack_channel_subscriptions`).run();
      return mockSlack(input, init);
    });
    expect(await deliverSlackPost(runtime(), POST_ID)).toBe("done");
    expect(sent("conversations.members")).toHaveLength(1);
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect(await post()).toMatchObject({ state: "blocked", last_error: "slack_channel_unmapped" });
  });

  it("rechecks the member's access and channel membership before posting", async () => {
    await submit({ user: "UVIEWER" });
    await env.DB.prepare(`UPDATE pages SET space_id = 'private' WHERE id = 'page'`).run();
    await deliverSlackPost(runtime(), POST_ID);
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect(await post()).toMatchObject({ state: "blocked", last_error: "page_not_found" });

    await env.DB.prepare(`DELETE FROM slack_posts`).run();
    await env.DB.prepare(`UPDATE pages SET space_id = 'workspace-general' WHERE id = 'page'`).run();
    await submit();
    replies["conversations.members"] = { ok: true, members: ["UVIEWER"] };
    await deliverSlackPost(runtime(), POST_ID);
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect(JSON.stringify(sent("views.update").at(-1)!.payload)).toContain("must both be members of #launch");
  });

  it("finds a post whose response was lost instead of sending it again", async () => {
    await submit();
    replies["chat.postMessage"] = "lost";
    expect(await deliverSlackPost(runtime(), POST_ID)).toEqual({ retryAfter: 60 });
    expect(await post()).toMatchObject({ state: "sending" });
    // History is not conclusive until Slack has had time to show the message.
    expect(await deliverSlackPost(runtime(), POST_ID)).toEqual({ retryAfter: 60 });
    await settleAttempt();
    expect(await deliverSlackPost(runtime(), POST_ID)).toBe("done");
    expect(sent("chat.postMessage")).toHaveLength(1);
    expect(await post()).toMatchObject({ state: "sent", message_ts: history[0]!.ts });
  });

  it("sends again only after a complete search proves the first attempt never arrived", async () => {
    await submit();
    replies["chat.postMessage"] = "lost";
    await deliverSlackPost(runtime(), POST_ID);
    history = [];
    delete replies["chat.postMessage"];
    await settleAttempt();
    expect(await deliverSlackPost(runtime(), POST_ID)).toBe("done");
    expect(sent("chat.postMessage")).toHaveLength(2);
    expect(history).toHaveLength(1);
    expect(await post()).toMatchObject({ state: "sent" });
  });

  it("stops looking for an unconfirmed post after a day, even when history cannot be read", async () => {
    await submit();
    replies["chat.postMessage"] = "lost";
    await deliverSlackPost(runtime(), POST_ID);
    replies["conversations.history"] = "lost";
    await settleAttempt();
    expect(await deliverSlackPost(runtime(), POST_ID)).toEqual({ retryAfter: 60 });
    await env.DB.prepare(`UPDATE slack_posts SET created_at = ?`)
      .bind(Date.now() - 25 * 60 * 60_000)
      .run();
    expect(await deliverSlackPost(runtime(), POST_ID)).toBe("done");
    expect(await post()).toMatchObject({ state: "blocked", last_error: "send_unconfirmed" });
    expect(sent("chat.postMessage")).toHaveLength(1);
    expect(JSON.stringify(sent("views.update").at(-1)!.payload)).toContain("did not confirm this post");
  });

  it("queues a share again when its queue message was lost", async () => {
    await submit();
    const outboxId = `outbox:slack-post:${POST_ID}`;
    const queue = { send: vi.fn(async () => undefined) };
    const bindings = runtime({ DELIVERY_QUEUE: queue } as unknown as Partial<Env>);
    const lose = (redrives: number) =>
      env.DB.prepare(
        `UPDATE outbox SET slack_redrive_due_at = 1, slack_redrive_count = ? WHERE id = ? AND slack_redrive_due_at > ?`,
      )
        .bind(redrives, outboxId, Date.now())
        .run();
    await sweepOutbox(bindings);
    expect((await lose(0)).meta.changes).toBe(1);
    expect(await redriveStaleSlackOutbox(bindings)).toBe(1);
    await env.DB.prepare(`UPDATE outbox SET available_at = 1 WHERE id = ? AND enqueued_at IS NULL`)
      .bind(outboxId)
      .run();
    await sweepOutbox(bindings);
    expect(queue.send).toHaveBeenCalledTimes(2);
    // A share that never runs is closed instead of waiting forever.
    expect((await lose(8)).meta.changes).toBe(1);
    await redriveStaleSlackOutbox(bindings);
    expect(await post()).toMatchObject({ state: "blocked", last_error: "redrive_exhausted" });
  });

  it("gives up on a share that waited too long and on a replaced installation", async () => {
    await submit();
    await env.DB.prepare(`UPDATE slack_posts SET created_at = ?`)
      .bind(Date.now() - 11 * 60_000)
      .run();
    await deliverSlackPost(runtime(), POST_ID);
    expect(await post()).toMatchObject({ state: "blocked", last_error: "expired" });

    await env.DB.prepare(`DELETE FROM slack_posts`).run();
    await submit();
    await env.DB.prepare(`UPDATE slack_installations SET generation = generation + 1`).run();
    await deliverSlackPost(runtime(), POST_ID);
    expect(await post()).toMatchObject({ state: "retired" });
    expect(sent("chat.postMessage")).toHaveLength(0);
  });
});

describe("connection invitation", () => {
  const link = (page: string, eventId: string, extra: Record<string, unknown> = {}) => ({
    type: "event_callback",
    event_id: eventId,
    team_id: "T123",
    ...extra,
    event: {
      type: "link_shared",
      user: "USTRANGER",
      channel: "CLAUNCH",
      message_ts: "1700000000.000100",
      links: [{ url: `http://example.test/?page=${page}` }],
    },
  });
  const prompts = () =>
    env.DB.prepare(`SELECT id, payload_json FROM outbox WHERE topic = 'slack_connect_prompt' ORDER BY created_at, id`)
      .all<{ id: string; payload_json: string }>()
      .then((rows) => rows.results);
  async function deliver() {
    for (const { id } of await prompts())
      await consumeDeliveryMessage(runtime(), { body: {}, attempts: 1, ack: vi.fn(), retry: vi.fn() } as never, {
        outboxId: id,
      });
  }

  it("says the same thing for readable, private and missing pages", async () => {
    const texts: string[] = [];
    for (const page of ["page", "secret", "missing"]) {
      await env.DB.prepare(`DELETE FROM slack_connect_prompts`).run();
      await env.DB.prepare(`DELETE FROM outbox`).run();
      calls = [];
      await handleSlackEvent(runtime(), link(page, `Ev-${page}`));
      await deliver();
      expect(sent("chat.unfurl")).toHaveLength(1);
      texts.push(JSON.stringify(sent("chat.unfurl")[0]!.payload));
    }
    expect(new Set(texts).size).toBe(1);
    expect(texts[0]).toContain('"user_auth_required":true');
    expect(texts[0]).toContain("http://example.test/?view=settings|Connect your Slack account");
    expect(texts[0]).not.toMatch(/Launch|Secret/);
  });

  it("invites each person at most once a week", async () => {
    await handleSlackEvent(runtime(), link("page", "Ev-1"));
    await handleSlackEvent(runtime(), link("page", "Ev-2"));
    expect(await prompts()).toHaveLength(1);
    await env.DB.prepare(`UPDATE slack_connect_prompts SET prompted_at = prompted_at - ?`)
      .bind(8 * 86_400_000)
      .run();
    await handleSlackEvent(runtime(), link("page", "Ev-3"));
    expect(await prompts()).toHaveLength(2);
  });

  it("invites once when two links arrive in the same millisecond", async () => {
    vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await handleSlackEvent(runtime(), link("page", "Ev-1"));
    await handleSlackEvent(runtime(), link("page", "Ev-2"));
    vi.restoreAllMocks();
    expect(await prompts()).toHaveLength(1);
  });

  it.each([
    ["links to other sites", { event: { links: [{ url: "https://example.org/?page=page" }] } }],
    ["links without a page", { event: { links: [{ url: "http://example.test/?view=settings" }] } }],
    ["composer drafts", { event: { source: "composer" } }],
    ["channels shared with another organization", { is_ext_shared_channel: true }],
    ["connected members", { event: { user: "UOWNER" } }],
  ])("does not invite for %s", async (_name, change: Record<string, unknown>) => {
    const base = link("page", "Ev-none", change);
    await handleSlackEvent(runtime(), { ...base, event: { ...base.event, ...(change.event as object | undefined) } });
    expect(await prompts()).toHaveLength(0);
  });

  it("tries again after a brief failure, but never repeats an invitation Slack may be showing", async () => {
    const waiting = () => env.DB.prepare(`SELECT 1 FROM slack_connect_prompts`).first();
    await handleSlackEvent(runtime(), link("page", "Ev-brief"));
    replies["users.info"] = "lost";
    await expect(deliver()).rejects.toMatchObject({ method: "users.info" });
    delete replies["users.info"];
    replies["chat.unfurl"] = "lost";
    await deliver();
    expect(sent("chat.unfurl")).toHaveLength(1);
    // The queue can deliver the same request again.
    delete replies["chat.unfurl"];
    await deliver();
    expect(sent("chat.unfurl")).toHaveLength(1);
    expect(await waiting()).not.toBeNull();
  });

  it("sends one invitation when the same request runs twice at once", async () => {
    await handleSlackEvent(runtime(), link("page", "Ev-twice"));
    await Promise.all([deliver(), deliver()]);
    expect(sent("users.info")).toHaveLength(2);
    expect(sent("chat.unfurl")).toHaveLength(1);
  });

  it("frees the week when Slack definitely refuses an invitation", async () => {
    await handleSlackEvent(runtime(), link("page", "Ev-refused"));
    replies["chat.unfurl"] = { ok: false, error: "cannot_unfurl_url" };
    await deliver();
    expect(await env.DB.prepare(`SELECT 1 FROM slack_connect_prompts`).first()).toBeNull();
  });

  it("frees the week when an invitation expires unsent, but not when it may already be showing", async () => {
    const reservation = () => env.DB.prepare(`SELECT 1 FROM slack_connect_prompts`).first();
    const expire = async () => {
      await env.DB.batch([
        env.DB.prepare(`UPDATE slack_connect_prompts SET prompted_at = prompted_at - 600000`),
        env.DB.prepare(
          `UPDATE outbox SET payload_json = json_set(payload_json, '$.requestedAt', json_extract(payload_json, '$.requestedAt') - 600000)
            WHERE topic = 'slack_connect_prompt'`,
        ),
      ]);
      const [prompt] = await prompts();
      await deliverSlackConnectPrompt(runtime(), JSON.parse(prompt!.payload_json) as Record<string, unknown>);
    };
    await handleSlackEvent(runtime(), link("page", "Ev-shown"));
    await deliver();
    expect(sent("chat.unfurl")).toHaveLength(1);
    await expire();
    expect(await reservation()).not.toBeNull();

    await env.DB.batch([
      env.DB.prepare(`DELETE FROM slack_connect_prompts`),
      env.DB.prepare(`DELETE FROM outbox WHERE topic = 'slack_connect_prompt'`),
    ]);
    await handleSlackEvent(runtime(), link("page", "Ev-busy"));
    replies["chat.unfurl"] = "busy";
    await expect(deliver()).rejects.toMatchObject({ name: "SlackRateLimitError" });
    await expire();
    expect(await reservation()).toBeNull();
    expect(sent("chat.unfurl")).toHaveLength(2);
  });

  it.each([{ is_restricted: true }, { is_bot: true }, { team_id: "T999" }, { deleted: true }])(
    "does not invite accounts that cannot connect: %o",
    async (extra) => {
      replies["users.info"] = { ok: true, user: { id: "USTRANGER", team_id: "T123", ...extra } };
      await handleSlackEvent(runtime(), link("page", "Ev-guest"));
      await deliver();
      expect(sent("chat.unfurl")).toHaveLength(0);
    },
  );
});

describe("page previews", () => {
  it("never shows text from before a private page was opened up", async () => {
    await env.DB.prepare(`UPDATE pages SET plain_text = 'Salary list' WHERE id = 'secret'`).run();
    const bindings = runtime();
    let opened = 0;
    // Lands between reading the text and checking access, wherever those are two reads.
    bindings.DB = afterD1(
      env.DB,
      (sql) => sql.includes("p.plain_text"),
      async () => {
        const change = await env.DB.prepare(
          `UPDATE pages SET plain_text = 'Nothing here', space_id = 'workspace-general', position = 'a9' WHERE id = 'secret'`,
        ).run();
        opened = change.meta.changes;
      },
      { batches: true },
    );
    await handleSlackEvent(bindings, {
      type: "event_callback",
      team_id: "T123",
      event_id: "Ev-opened",
      event: {
        type: "link_shared",
        user: "UVIEWER",
        channel: "D123",
        message_ts: "1700000000.000100",
        links: [{ url: "http://example.test/?page=secret" }],
      },
    });
    const stored = await env.DB.prepare(`SELECT unfurls_json FROM slack_unfurls`).all<{ unfurls_json: string }>();
    expect(opened).toBeGreaterThan(0);
    expect(JSON.stringify(stored.results)).not.toContain("Salary list");
  });

  it("shows where a page lives, who edited it, and a task's state", async () => {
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
      env.DB.prepare(`INSERT INTO table_row_pages (row_id,page_id,created_at) VALUES ('row','page',1)`),
      env.DB.prepare(
        `INSERT INTO table_cells (row_id,column_id,text_value,updated_at) VALUES ('row','tasks-assignee','viewer',1)`,
      ),
      env.DB.prepare(
        `INSERT INTO table_cells (row_id,column_id,select_value,updated_at) VALUES ('row','tasks-status','tasks-doing',1)`,
      ),
      env.DB.prepare(
        `INSERT INTO table_cells (row_id,column_id,date_value,updated_at) VALUES ('row','tasks-due','2026-12-31',1)`,
      ),
    ]);
    await handleSlackEvent(runtime(), {
      type: "event_callback",
      event_id: "Ev-card",
      team_id: "T123",
      event: {
        type: "link_shared",
        user: "UOWNER",
        channel: "CLAUNCH",
        message_ts: "1700000000.000100",
        links: [{ url: "http://example.test/?page=page" }],
      },
    });
    const row = await env.DB.prepare(`SELECT unfurls_json FROM slack_unfurls WHERE id = 'Ev-card'`).first<{
      unfurls_json: string;
    }>();
    const card = row!.unfurls_json;
    expect(card).toContain("<http://example.test/?page=page|Launch");
    expect(card).toContain("Task · General · *In progress* · Assigned to Viewer · Due 2026-12-31 · Edited by Viewer");
    expect(card).not.toContain("noteflare_unfurl");
  });
});

describe("personal message health", () => {
  it("shows a rejected message with its fix until a later one arrives", async () => {
    replies["chat.postMessage"] = { ok: false, error: "messages_tab_disabled" };
    await expect(
      sendPersonalSlackNotification(runtime(), "owner", "workspace", "A note changed", "page"),
    ).rejects.toMatchObject({ code: "messages_tab_disabled" });
    const failed = await slackWorkspaceStatus(runtime(), owner);
    expect(failed.baseUrl).toBe("http://example.test");
    expect(failed.identity.messageFailure?.message).toContain("Messages tab is off");

    await expect(sendSlackTestMessage(runtime(), owner)).rejects.toMatchObject({
      status: 409,
      code: "slack_message_rejected",
      message: expect.stringContaining("Messages tab is off"),
    });
    delete replies["chat.postMessage"];
    await expect(sendSlackTestMessage(runtime(), owner)).rejects.toMatchObject({ code: "slack_rate_limited" });
    expect(sent("chat.postMessage")).toHaveLength(2);
    await env.DB.prepare(`UPDATE slack_test_messages SET requested_at = requested_at - 30000`).run();
    await sendSlackTestMessage(runtime(), owner);
    expect(sent("chat.postMessage").at(-1)!.payload.channel).toBe("UOWNER");
    expect((await slackWorkspaceStatus(runtime(), owner)).identity.messageFailure).toBeNull();
  });

  it("keeps a failure until Slack accepts a message, not just until a digest was skipped", async () => {
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO slack_dm_failures VALUES ('installation','owner','messages_tab_disabled',100)`),
      env.DB.prepare(
        `INSERT INTO notifications (id,workspace_id,user_id,actor_id,page_id,event_type,dedupe_key,data_json,created_at,slack_at)
          VALUES ('later','workspace','owner','viewer','page','mention','later','{}',150,200)`,
      ),
    ]);
    expect((await slackWorkspaceStatus(runtime(), owner)).identity.messageFailure).not.toBeNull();
    await sendPersonalSlackNotification(runtime(), "owner", "workspace", "A note changed", "page");
    expect((await slackWorkspaceStatus(runtime(), owner)).identity.messageFailure).toBeNull();
  });

  it("clears only the rejections that came before an accepted message", async () => {
    const reject = (at: number) =>
      env.DB.prepare(
        `INSERT INTO slack_dm_failures VALUES ('installation','owner','messages_tab_disabled',?)
          ON CONFLICT(installation_id, user_id) DO UPDATE SET failed_at = excluded.failed_at`,
      )
        .bind(at)
        .run();
    const failedAt = () => env.DB.prepare(`SELECT failed_at FROM slack_dm_failures`).first<number>("failed_at");
    const prepared = await preparePersonalSlackNotification(runtime(), "owner", "workspace");
    const send = (during?: () => Promise<unknown>) => {
      const bindings = runtime();
      if (during)
        bindings.DB = afterD1(
          env.DB,
          (sql) => sql.includes("message_failed_at"),
          async () => {
            await during();
          },
        );
      return sendPersonalSlackNotification(bindings, "owner", "workspace", "A note changed", "page", undefined, {
        prepared: prepared!,
      });
    };
    // Rejected after this message was prepared, but before it was sent.
    await reject(100);
    await send();
    expect(await failedAt()).toBeNull();
    // Rejected while this message was on its way.
    await reject(200);
    await send(() => reject(300));
    expect(await failedAt()).toBe(300);
  });

  it("asks an unconnected member to connect", async () => {
    await env.DB.prepare(`DELETE FROM slack_user_links WHERE user_id = 'owner'`).run();
    await expect(sendSlackTestMessage(runtime(), owner)).rejects.toMatchObject({ code: "slack_identity_required" });
  });
});

describe("search by meaning", () => {
  const vector = Array.from({ length: 1024 }, () => 0.1);
  const semantic = () =>
    runtime({
      SEMANTIC_SEARCH_ENABLED: "true",
      AI: { run: vi.fn(async () => ({ data: [vector] })) },
      SEMANTIC_INDEX: { query: vi.fn(async () => ({ matches: [], count: 0 })) },
    } as unknown as Partial<Env>);

  async function openResults(count: number) {
    await env.DB.batch(
      Array.from({ length: count }, (_, index) => `orchid-${String(index).padStart(2, "0")}`).flatMap((id) => [
        env.DB.prepare(`INSERT INTO pages (id,workspace_id,space_id,kind,position,title,created_by,created_at,updated_at)
          VALUES (?, 'workspace', 'workspace-general', 'document', ?, ?, 'owner', 1, 1)`).bind(id, id, `Orchid ${id}`),
        env.DB.prepare(`INSERT INTO page_search_v2 (page_id,workspace_id,space_id,title,tags,body,comments,attachments)
          VALUES (?, 'workspace', 'workspace-general', ?, '', '', '', '')`).bind(id, `Orchid ${id}`),
      ]),
    );
    const installation = await env.DB.prepare(`SELECT * FROM slack_installations`).first<SlackInstallation>();
    await openSlackSearch(semantic(), installation!, "UOWNER", "trigger", "Orchid");
    const session = (await env.DB.prepare(`SELECT id FROM slack_view_sessions`).first<{ id: string }>())!.id;
    await deliverSlackSearchUpdate(semantic(), session, 0);
    return session;
  }
  async function turn(session: string, direction: "next" | "previous", actionTs: string) {
    const { view_hash } = (await env.DB.prepare(`SELECT view_hash FROM slack_view_sessions WHERE id = ?`)
      .bind(session)
      .first<{ view_hash: string }>())!;
    await acceptSlackWorkspaceInteraction(semantic(), {
      type: "block_actions",
      team: { id: "T123" },
      user: { id: "UOWNER" },
      view: {
        id: "VSEARCH",
        hash: view_hash,
        private_metadata: session,
        state: { values: { query: { value: { value: "Orchid" } } } },
      },
      actions: [{ action_id: `noteflare_search_${direction}`, action_ts: actionTs, value: session }],
    });
    const receipt = await env.DB.prepare(
      `SELECT id FROM slack_interaction_receipts WHERE processed_at IS NULL ORDER BY rowid DESC LIMIT 1`,
    ).first<{ id: string }>();
    await deliverSlackWorkspaceAction(semantic(), receipt!.id);
    return shown();
  }
  const shown = () => {
    const view = JSON.stringify(sent("views.update").at(-1)!.payload.view);
    return { view, titles: [...new Set(view.match(/Orchid orchid-\d+/g) ?? [])] };
  };

  it("moves through one ranked result set and offers sharing on each result", async () => {
    const session = await openResults(24);
    const first = shown();
    expect(first.titles).toHaveLength(10);
    expect(first.view.match(/noteflare_share_open/g)).toHaveLength(10);
    const second = await turn(session, "next", "1700000900.000001");
    const third = await turn(session, "next", "1700000900.000002");
    expect(new Set([...first.titles, ...second.titles, ...third.titles]).size).toBe(24);
    expect((await turn(session, "previous", "1700000900.000003")).titles).toEqual(second.titles);
    expect((await turn(session, "previous", "1700000900.000004")).titles).toEqual(first.titles);
    // Paging back reuses the ranking instead of spending another meaning search.
    expect(await env.DB.prepare(`SELECT count(*) count FROM semantic_search_sessions`).first()).toEqual({ count: 1 });
  });

  it("remembers the results a retry actually showed", async () => {
    const session = await openResults(24);
    replies["views.update"] = "busy";
    await expect(turn(session, "next", "1700000900.000001")).rejects.toMatchObject({ method: "views.update" });
    // The ranking expires before the retry, so the retry shows fresh results from the first page.
    await env.DB.batch([
      env.DB.prepare(`UPDATE semantic_search_sessions SET expires_at = 1`),
      env.DB.prepare(`DELETE FROM slack_method_cooldowns`),
    ]);
    replies["views.update"] = "lost";
    const receipt = await env.DB.prepare(`SELECT id FROM slack_interaction_receipts WHERE processed_at IS NULL`).first<{
      id: string;
    }>();
    await expect(deliverSlackWorkspaceAction(semantic(), receipt!.id)).rejects.toMatchObject({
      method: "views.update",
    });
    expect(shown().view).toContain("That search expired");
    const pending = await env.DB.prepare(`SELECT pending_state_json FROM slack_view_sessions WHERE id = ?`)
      .bind(session)
      .first<string>("pending_state_json");
    expect(JSON.parse(pending!)).toMatchObject({ offset: 0 });
  });

  it("restarts from the first page when the ranked results expire", async () => {
    const session = await openResults(24);
    const first = shown();
    await env.DB.prepare(`UPDATE semantic_search_sessions SET expires_at = 1`).run();
    const restarted = await turn(session, "next", "1700000900.000001");
    expect(restarted.view).toContain("That search expired");
    expect(restarted.titles).toEqual(first.titles);
    expect((await turn(session, "next", "1700000900.000002")).titles).not.toEqual(first.titles);
  });
});
