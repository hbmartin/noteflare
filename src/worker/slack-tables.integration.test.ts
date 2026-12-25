import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { afterD1 } from "../../tests/helpers/d1-races";
import { mockSlack, seedSlackWorkspace, sent, slack } from "../../tests/helpers/slack";
import type { Env, MemberContext } from "./env";
import { consumeDeliveryMessage } from "./jobs";
import { encryptSlackToken } from "./slack";
import { deliverSlackPost, giveUpOnSlackPost } from "./slack-post-delivery";
import { postSlackTable, slackTables, stopSlackTable } from "./slack-tables";
import { enableTableAuthority, tableCommand } from "./table-service";

const runtime = (overrides: Partial<Env> = {}) =>
  ({
    ...env,
    SLACK_CLIENT_ID: "client",
    SLACK_CLIENT_SECRET: "secret",
    SLACK_SIGNING_SECRET: "signing",
    SLACK_TOKEN_ENCRYPTION_KEY: "test-token-key-long-enough-for-encryption",
    ...overrides,
  }) as unknown as Env;
const memberOf = (id: string, role: MemberContext["role"]): MemberContext => ({
  user: { id, name: id === "owner" ? "Owner" : "Viewer", email: `${id}@example.test` },
  role,
  workspace: { id: "workspace", name: "Notes", locationHint: null },
  session: { id: `${id}-session`, expiresAt: new Date(Date.now() + 600_000) },
});
const owner = memberOf("owner", "owner");
const editor = memberOf("viewer", "editor");
const VIEW = "view-open";
let post = "";

const command = (kind: string, payload: Record<string, unknown>) =>
  tableCommand(runtime(), owner, "table", { operationId: crypto.randomUUID(), kind, payload } as never);
const edit = (value: string) => command("update_cells", { rowId: "row-1", values: { name: value } });
const share = (overrides: { id?: string; viewId?: string; channelId?: string } = {}, member = owner) =>
  postSlackTable(runtime(), member, "table", { id: post, viewId: VIEW, channelId: "CLAUNCH", ...overrides });
const row = () =>
  env.DB.prepare(`SELECT state, message_ts, last_error, wanted_revision, shown_revision FROM slack_posts WHERE id = ?`)
    .bind(post)
    .first<{
      state: string;
      message_ts: string | null;
      last_error: string | null;
      wanted_revision: number;
      shown_revision: number;
    }>();
const queued = async () =>
  (await env.DB.prepare(`SELECT id FROM outbox WHERE topic = 'slack_post' ORDER BY id`).all<{ id: string }>()).results
    .length;
/** Lets the next refresh start at once instead of a minute after the last one. */
const minuteLater = () => env.DB.prepare(`UPDATE slack_posts SET refreshed_at = refreshed_at - 60000`).run();
const externallyShared = {
  ok: true,
  channel: { id: "CLAUNCH", name: "launch", is_channel: true, is_member: true, is_ext_shared: true },
};
const shown = (method: "chat.postMessage" | "chat.update") => JSON.stringify(sent(method).at(-1)!.payload.blocks);
/** Deletes for good, which also needs permission to delete the table's own data. */
const purge = (sql: string) =>
  env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO table_projection_context (page_id, generation) SELECT page_id, generation FROM table_authority`,
    ),
    env.DB.prepare(sql),
  ]);
async function posted() {
  await share();
  expect(await deliverSlackPost(runtime(), post)).toBe("done");
  expect(await row()).toMatchObject({ state: "sent" });
  await minuteLater();
}

beforeEach(async () => {
  post = crypto.randomUUID();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  await seedSlackWorkspace(await encryptSlackToken(runtime(), "xoxb-test"));
  await env.DB.batch([
    env.DB.prepare(`UPDATE workspace_members SET role = 'editor' WHERE user_id = 'viewer'`),
    env.DB.prepare(
      `INSERT INTO pages (id,workspace_id,space_id,kind,position,title,plain_text,created_by,updated_by,created_at,updated_at)
        VALUES ('table','workspace','workspace-general','table','a5','Launch <tasks>','','owner','owner',1,1)`,
    ),
    env.DB.prepare(`INSERT INTO table_state (page_id) VALUES ('table')`),
    env.DB.prepare(
      `INSERT INTO table_columns (id,page_id,name,type,position) VALUES
        ('name','table','Name','text',0), ('count','table','Count','number',1), ('stage','table','Stage','select',2),
        ('maker','table','Made by','created_by',3)`,
    ),
    env.DB.prepare(
      `INSERT INTO table_select_options (id,column_id,label,position) VALUES ('open','stage','Open',0), ('done','stage','Done',1)`,
    ),
    env.DB.prepare(
      `INSERT INTO table_rows (id,page_id,position,created_by,created_at,updated_at) VALUES
        ('row-1','table',0,'owner',1,1), ('row-2','table',1,'owner',1,1)`,
    ),
    env.DB.prepare(
      `INSERT INTO table_cells (row_id,column_id,text_value,number_value,select_value,updated_at) VALUES
        ('row-1','name','Write the brief',NULL,NULL,1), ('row-1','count',NULL,3,NULL,1), ('row-1','stage',NULL,NULL,'open',1),
        ('row-2','name','Hidden by the filter',NULL,NULL,1), ('row-2','stage',NULL,NULL,'done',1)`,
    ),
    env.DB.prepare(
      `INSERT INTO slack_channel_subscriptions (id,installation_id,space_id,page_id,channel_id,channel_name,channel_type,event_types_json,cadence,created_by,created_at,updated_at,validation_state)
        VALUES ('mapping','installation','workspace-general',NULL,'CLAUNCH','launch','public_channel','[]','immediate','owner',1,1,'valid')`,
    ),
  ]);
  await enableTableAuthority(runtime(), owner, "table");
  // Edits ask the real queue for a sweep, which would deliver posts behind the test's back.
  await env.DB.prepare(`UPDATE outbox_sweep_state SET lease_token = 'test', lease_until = ?`)
    .bind(Date.now() + 600_000)
    .run();
  const saved = {
    name: "Open work",
    kind: "grid",
    columnId: null,
    filters: { kind: "condition", columnId: "stage", operator: "eq", value: "open" },
    sorts: [],
    visibleColumnIds: ["stage", "name", "count", "maker"],
  };
  await command("save_view", { id: VIEW, ...saved, personal: false });
  await command("save_view", { id: "view-mine", ...saved, name: "Mine", personal: true });
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await reset();
});

describe("posting a table to Slack", () => {
  it("shows the saved view's own rows and properties", async () => {
    await share();
    // The browser can repeat a request it got no answer to.
    await share();
    expect(await queued()).toBe(1);
    const message = { body: {}, attempts: 1, ack: vi.fn(), retry: vi.fn() };
    await consumeDeliveryMessage(runtime(), message as never, { outboxId: `outbox:slack-post:${post}` });
    expect(message.ack).toHaveBeenCalledOnce();
    expect(sent("chat.postMessage")).toHaveLength(1);
    const { blocks } = sent("chat.postMessage")[0]!.payload as { blocks: Array<Record<string, unknown>> };
    expect(blocks.find((block) => block.type === "data_table")).toMatchObject({
      caption: "Launch <tasks>: Open work",
      rows: [
        [{ text: "Stage" }, { text: "Name" }, { text: "Count" }, { text: "Made by" }],
        [{ text: "Open" }, { text: "Write the brief" }, { type: "raw_number", value: 3, text: "3" }, { text: "Owner" }],
      ],
    });
    expect(JSON.stringify(blocks)).not.toContain("Hidden by the filter");
    expect(JSON.stringify(blocks)).toContain("?page=table|Launch &lt;tasks&gt;");
    expect(await slackTables(runtime(), owner, "table")).toEqual({
      status: "ready",
      channels: [{ id: "CLAUNCH", name: "launch" }],
      posts: [{ id: post, viewId: VIEW, channelName: "#launch", state: "live", problem: null, canStop: true }],
    });
  });

  it("refuses personal views, repeated posts, readers and channels no owner mapped", async () => {
    await expect(share({ viewId: "view-mine" })).rejects.toMatchObject({ code: "view_not_found" });
    await expect(share({ viewId: "missing" })).rejects.toMatchObject({ code: "view_not_found" });
    await expect(share({ channelId: "COTHER" })).rejects.toMatchObject({ code: "slack_channel_unmapped" });
    await expect(share({}, memberOf("viewer", "viewer"))).rejects.toMatchObject({ code: "read_only" });
    await share();
    await expect(share({ id: crypto.randomUUID() })).rejects.toMatchObject({ code: "slack_table_exists" });
    await env.DB.prepare(`DELETE FROM slack_user_links WHERE user_id = 'viewer'`).run();
    await expect(share({ id: crypto.randomUUID() }, editor)).rejects.toMatchObject({
      code: "slack_identity_required",
    });
    expect(await queued()).toBe(1);
  });

  it("keeps private channels secret from people who are not in them", async () => {
    await env.DB.prepare(`UPDATE slack_channel_subscriptions SET channel_type = 'private_channel'`).run();
    await posted();
    slack.replies["conversations.members"] = { ok: true, members: ["UOWNER"] };
    slack.replies["users.conversations"] = { ok: true, channels: [{ id: "CELSEWHERE" }] };
    const seen = await slackTables(runtime(), editor, "table");
    expect(seen.channels).toEqual([]);
    expect(seen.posts).toMatchObject([{ channelName: "a private channel", canStop: false }]);
    await expect(share({ id: crypto.randomUUID() }, editor)).rejects.toMatchObject({ code: "slack_channel_unmapped" });
  });

  it("asks Slack once about all private channels, and not at all for readers", async () => {
    await env.DB.batch([
      env.DB.prepare(`UPDATE slack_channel_subscriptions SET channel_type = 'private_channel'`),
      env.DB.prepare(
        `INSERT INTO slack_channel_subscriptions (id,installation_id,space_id,page_id,channel_id,channel_name,channel_type,event_types_json,cadence,created_by,created_at,updated_at,validation_state)
          VALUES ('mapping-2','installation','workspace-general',NULL,'CSECRET','secret','private_channel','[]','immediate','owner',1,1,'valid')`,
      ),
    ]);
    slack.replies["users.conversations"] = { ok: true, channels: [{ id: "CLAUNCH" }] };
    expect((await slackTables(runtime(), editor, "table")).channels).toEqual([{ id: "CLAUNCH", name: "launch" }]);
    expect(slack.calls.map((call) => call.method)).toEqual(["users.conversations"]);
    expect(slack.calls[0]!.payload).toMatchObject({ user: "UVIEWER", types: "private_channel" });

    slack.calls = [];
    expect((await slackTables(runtime(), memberOf("viewer", "viewer"), "table")).channels).toEqual([]);
    expect(slack.calls).toEqual([]);

    await env.DB.prepare(
      `UPDATE rateLimit SET count = 40, lastRequest = lastRequest + 60000 WHERE key LIKE '%viewer'`,
    ).run();
    await expect(slackTables(runtime(), editor, "table")).rejects.toMatchObject({ status: 429 });
    expect(slack.calls).toEqual([]);
  });

  it("explains why a post did not go through, and lets the member dismiss it", async () => {
    slack.replies["conversations.members"] = { ok: true, members: [] };
    await share();
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect((await slackTables(runtime(), owner, "table")).posts).toMatchObject([
      { state: "failed", problem: expect.stringContaining("/invite @NoteFlare") },
    ]);
    expect((await slackTables(runtime(), editor, "table")).posts).toEqual([]);
    await stopSlackTable(runtime(), owner, "table", post);
    expect((await slackTables(runtime(), owner, "table")).posts).toEqual([]);
  });

  it("does not post for someone who becomes a reader just before the message is sent", async () => {
    await share({}, editor);
    const bindings = runtime();
    let calls = 0;
    // Slack is asked about the person, the channel and its members before it gets the message.
    bindings.DB = afterD1(
      env.DB,
      (sql) => sql.includes("slack_method_cooldowns") && ++calls === 4,
      async () => {
        await env.DB.prepare(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = 'viewer'`).run();
      },
    );
    expect(await deliverSlackPost(bindings, post)).toBe("done");
    expect(calls).toBe(4);
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect(await row()).toMatchObject({ state: "blocked", last_error: "read_only" });
  });

  it("stops before sending when asked in time", async () => {
    await share();
    await stopSlackTable(runtime(), owner, "table", post);
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(sent("chat.postMessage")).toHaveLength(0);
    expect(await row()).toMatchObject({ state: "retired" });
  });
});

describe("keeping a posted table current", () => {
  it("combines edits into one refresh a minute", async () => {
    await share();
    await deliverSlackPost(runtime(), post);
    expect(await queued()).toBe(1);
    await edit("Write the plan");
    await edit("Approve the plan");
    expect(await queued()).toBe(2);
    const outcome = await deliverSlackPost(runtime(), post);
    expect(outcome).toMatchObject({ retryAfter: expect.any(Number) });
    expect((outcome as { retryAfter: number }).retryAfter).toBeGreaterThan(50);
    expect(sent("chat.update")).toHaveLength(0);
    await minuteLater();
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(sent("chat.update")).toHaveLength(1);
    expect(sent("chat.update")[0]!.payload).toMatchObject({ channel: "CLAUNCH", ts: (await row())!.message_ts });
    expect(shown("chat.update")).toContain("Approve the plan");
    // Up to date, so nothing more is sent until the next edit.
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(sent("chat.update")).toHaveLength(1);
    await edit("Ship it");
    expect(await queued()).toBe(3);
  });

  it("shows an edit made while the message was being sent", async () => {
    await share();
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).endsWith("chat.postMessage")) await edit("Changed meanwhile");
      return await mockSlack(input, init);
    });
    expect(await deliverSlackPost(runtime(), post)).toMatchObject({ retryAfter: expect.any(Number) });
    await minuteLater();
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("Changed meanwhile");
  });

  it("wakes the queue as soon as a table changes", async () => {
    await posted();
    await env.DB.prepare(`UPDATE outbox_sweep_state SET lease_until = 0`).run();
    await edit("Write the plan");
    await vi.waitFor(async () => {
      const due = await env.DB.prepare(`SELECT enqueued_at FROM outbox WHERE id = ?`)
        .bind(`outbox:slack-post:${post}:1`)
        .first<{ enqueued_at: number | null }>();
      expect(due?.enqueued_at).toEqual(expect.any(Number));
    }, 5_000);
  });

  it("clears the message when asked to stop", async () => {
    await posted();
    await expect(stopSlackTable(runtime(), editor, "table", post)).rejects.toMatchObject({
      code: "slack_table_not_found",
    });
    await stopSlackTable(runtime(), owner, "table", post);
    await stopSlackTable(runtime(), owner, "table", post);
    expect(await queued()).toBe(2);
    expect((await slackTables(runtime(), owner, "table")).posts).toMatchObject([{ state: "stopping" }]);
    // Slack may not answer. Clearing the message again is harmless.
    slack.replies["chat.update"] = "lost";
    await expect(deliverSlackPost(runtime(), post)).rejects.toMatchObject({ name: "SlackApiError" });
    delete slack.replies["chat.update"];
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
    expect(shown("chat.update")).not.toContain("Write the brief");
    expect(await row()).toMatchObject({ state: "retired" });
    expect((await slackTables(runtime(), owner, "table")).posts).toEqual([]);
  });

  it.each([
    [
      "the person who posted leaves",
      `UPDATE workspace_members SET role = 'owner' WHERE user_id = 'viewer'; DELETE FROM workspace_members WHERE user_id = 'owner'`,
    ],
    ["the channel mapping goes away", `DELETE FROM slack_channel_subscriptions`],
    ["the channel becomes invalid", `UPDATE slack_channel_subscriptions SET validation_state = 'invalid'`],
    [
      "the table moves to an unmapped space",
      `UPDATE pages SET space_id = 'private', position = 'b1' WHERE id = 'table'`,
    ],
    ["the table is archived", `UPDATE pages SET archived_at = 1 WHERE id = 'table'`],
  ])("clears the message when %s", async (_, change) => {
    await posted();
    await env.DB.batch(change.split("; ").map((sql) => env.DB.prepare(sql)));
    expect(await queued()).toBe(2);
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
    expect(await row()).toMatchObject({ state: "retired" });
  });

  it("clears a private table when the owner who posted it loses that role", async () => {
    await env.DB.batch([
      env.DB.prepare(`UPDATE pages SET space_id = 'private', position = 'b1' WHERE id = 'table'`),
      env.DB.prepare(`UPDATE slack_channel_subscriptions SET space_id = 'private'`),
    ]);
    await posted();
    await env.DB.batch([
      env.DB.prepare(`UPDATE workspace_members SET role = 'owner' WHERE user_id = 'viewer'`),
      env.DB.prepare(`UPDATE workspace_members SET role = 'editor' WHERE user_id = 'owner'`),
    ]);
    expect(await queued()).toBe(2);
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
  });

  it("clears the message instead of updating it once the channel is shared outside the company", async () => {
    await posted();
    await edit("For our eyes only");
    slack.replies["conversations.info"] = externallyShared;
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(sent("chat.update")).toHaveLength(1);
    expect(shown("chat.update")).toContain("no longer shared here");
    expect(await row()).toMatchObject({ state: "retired", last_error: "slack_channel_invalid" });
  });

  it.each(["archived first", "at once"])("clears the message when the table is deleted for good, %s", async (how) => {
    await posted();
    if (how === "archived first") await env.DB.prepare(`UPDATE pages SET archived_at = 1 WHERE id = 'table'`).run();
    await purge(`DELETE FROM pages WHERE id = 'table'`);
    expect(await queued()).toBe(2);
    slack.replies["chat.update"] = "lost";
    await expect(deliverSlackPost(runtime(), post)).rejects.toMatchObject({ name: "SlackApiError" });
    delete slack.replies["chat.update"];
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
    // Nothing about the deleted table is kept once Slack has cleared it.
    expect(await row()).toBeNull();
  });

  it("does not outlive a deleted workspace", async () => {
    await posted();
    await purge(`DELETE FROM workspaces WHERE id = 'workspace'`);
    expect(await row()).toBeNull();
    expect(await queued()).toBe(0);
  });

  it("keeps clearing a message until Slack does it, even after an outage or a lost connection", async () => {
    await posted();
    await env.DB.prepare(`DELETE FROM slack_channel_subscriptions`).run();
    slack.replies["chat.update"] = { ok: false, error: "invalid_auth" };
    await expect(deliverSlackPost(runtime(), post)).rejects.toMatchObject({ code: "invalid_auth" });
    expect((await slackTables(runtime(), owner, "table")).posts).toMatchObject([{ state: "stopping" }]);
    await giveUpOnSlackPost(runtime(), post);
    const next = await env.DB.prepare(`SELECT available_at FROM outbox WHERE instr(id, ?) = 1`)
      .bind(`outbox:slack-post:${post}:clear:`)
      .first<number>("available_at");
    expect(next).toBeGreaterThan(Date.now() + 50 * 60_000);
    // An owner reauthorizes Slack.
    delete slack.replies["chat.update"];
    await env.DB.prepare(`UPDATE slack_installations SET auth_error = NULL, auth_error_at = NULL`).run();
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
    expect(await row()).toMatchObject({ state: "retired", last_error: "slack_channel_unmapped" });
  });

  it("remembers to clear a view that is made personal while Slack is unavailable", async () => {
    await posted();
    await command("save_view", { id: VIEW, revision: 1, personal: true });
    slack.replies["conversations.info"] = { ok: false, error: "internal_error" };
    slack.replies["chat.update"] = { ok: false, error: "internal_error" };
    await expect(deliverSlackPost(runtime(), post)).rejects.toMatchObject({ code: "internal_error" });
    await giveUpOnSlackPost(runtime(), post);
    slack.replies = {};
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
    expect(await row()).toMatchObject({ state: "retired" });
  });

  it("shows an edit that Slack refused while the connection was lost", async () => {
    await posted();
    await edit("Write the plan");
    slack.replies["chat.update"] = { ok: false, error: "token_revoked" };
    await expect(deliverSlackPost(runtime(), post)).rejects.toMatchObject({ code: "token_revoked" });
    delete slack.replies["chat.update"];
    await env.DB.prepare(`UPDATE slack_installations SET auth_error = NULL, auth_error_at = NULL`).run();
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("Write the plan");
  });

  it("clears the message when the view is made personal just before the edit is sent", async () => {
    await posted();
    await edit("Too late");
    const bindings = runtime();
    let calls = 0;
    // The first Slack call checks the channel. The second is the edit, after the table was read.
    bindings.DB = afterD1(
      env.DB,
      (sql) => sql.includes("slack_method_cooldowns") && ++calls === 2,
      async () => {
        await command("save_view", { id: VIEW, revision: 1, personal: true });
      },
    );
    expect(await deliverSlackPost(bindings, post)).toBe("done");
    expect(sent("chat.update")).toHaveLength(1);
    expect(shown("chat.update")).toContain("no longer shared here");
  });

  it("clears the message when access ends just before the edit is sent", async () => {
    await posted();
    await edit("Too late");
    const bindings = runtime();
    bindings.DB = afterD1(
      env.DB,
      (sql) => sql.includes("FROM slack_channel_subscriptions"),
      async () => {
        await env.DB.prepare(`DELETE FROM slack_channel_subscriptions`).run();
      },
    );
    expect(await deliverSlackPost(bindings, post)).toBe("done");
    expect(sent("chat.update")).toHaveLength(1);
    expect(shown("chat.update")).not.toContain("Too late");
  });

  it("clears the message when the view is deleted, and keeps it when the view only needs repair", async () => {
    await posted();
    await command("delete_column", { columnId: "stage" });
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    // A broken view would show the rows that its filter left out.
    expect(sent("chat.update")).toHaveLength(0);
    expect(await row()).toMatchObject({ state: "sent", last_error: "table_view_invalid" });
    await minuteLater();
    await command("delete_view", { viewId: VIEW });
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
  });

  it("clears a view that needs repair once its channel is shared outside the company", async () => {
    await posted();
    await command("delete_column", { columnId: "stage" });
    slack.replies["conversations.info"] = externallyShared;
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("no longer shared here");
    expect(await row()).toMatchObject({ state: "retired", last_error: "slack_channel_invalid" });
  });

  it("gives up on a message Slack no longer has, and waits out a rate limit", async () => {
    await posted();
    await edit("Write the plan");
    slack.replies["chat.update"] = "busy";
    expect(await deliverSlackPost(runtime(), post)).toEqual({ retryAfter: 1 });
    expect(await row()).toMatchObject({ state: "sent" });
    slack.replies["chat.update"] = { ok: false, error: "message_not_found" };
    await vi.waitFor(async () => expect(await deliverSlackPost(runtime(), post)).toBe("done"), 5_000);
    expect(await row()).toMatchObject({ state: "retired", last_error: "message_not_found" });
  });

  it("tries again at the next change after repeated failures", async () => {
    await posted();
    await edit("Write the plan");
    await giveUpOnSlackPost(runtime(), post);
    expect(await row()).toMatchObject({ state: "sent", last_error: "redrive_exhausted" });
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(sent("chat.update")).toHaveLength(0);
    await edit("Ship it");
    expect(await deliverSlackPost(runtime(), post)).toBe("done");
    expect(shown("chat.update")).toContain("Ship it");
    expect(await row()).toMatchObject({ last_error: null });
  });
});
