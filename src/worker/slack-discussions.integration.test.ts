import { applyD1Migrations, env, reset } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedSlackWorkspace, sent, slack } from "../../tests/helpers/slack";
import { addCommentReply, listCommentThreads, setThreadResolved, type CommentPage } from "./comments";
import type { Env, MemberContext } from "./env";
import { consumeDeliveryMessage } from "./jobs";
import { encryptSlackToken, listSlackChannelSubscriptions } from "./slack";
import {
  acceptSlackReply,
  acceptSlackThreadAction,
  deliverSlackMutation,
  setSlackDiscussions,
  setSlackMirror,
} from "./slack-threads";

const ROOT = "1700000000.000100";
const page: CommentPage = {
  id: "page",
  workspace_id: "workspace",
  space_id: "workspace-general",
  content_epoch: 1,
  created_by: "owner",
  effective_role: "owner",
};
const body = (text: string) => [{ type: "paragraph", content: [{ type: "text", text }] }];
const runtime = () =>
  ({
    ...env,
    SLACK_CLIENT_ID: "client",
    SLACK_CLIENT_SECRET: "secret",
    SLACK_SIGNING_SECRET: "signing",
    SLACK_TOKEN_ENCRYPTION_KEY: "test-token-key-long-enough-for-encryption",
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
  await env.DB.prepare(
    `INSERT INTO slack_channel_subscriptions (id,installation_id,space_id,channel_id,channel_name,event_types_json,created_by,
        created_at,updated_at,validation_state,mirror_enabled,discussions_enabled)
      VALUES ('mapping','installation','workspace-general','C123','launch','["mention"]','owner',1,1,'valid',1,1)`,
  ).run();
  await link("page");
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const change = (set: string) => env.DB.prepare(`UPDATE slack_channel_subscriptions SET ${set}`).run();
/** Records that the first message in the Slack thread links to this page. */
async function link(pageId: string, state = "updated") {
  await env.DB.prepare(
    `INSERT INTO slack_share_references (id,installation_id,installation_generation,page_id,channel_id,message_ts,url,
        observed_user_id,reference_kind,state,created_at,updated_at)
      VALUES (?,'installation',0,?,'C123',?,?,'owner','page',?,1,1)`,
  )
    .bind(crypto.randomUUID(), pageId, ROOT, `https://notes.example.test/?page=${pageId}&${crypto.randomUUID()}`, state)
    .run();
}
let clock = 0;
const reply = (text: string, user = "UOWNER") =>
  acceptSlackReply(runtime(), {
    type: "event_callback",
    team_id: "T123",
    event_id: `Ev${(clock += 1)}`,
    event: {
      type: "message",
      channel: "C123",
      channel_type: "channel",
      user,
      ts: `17000001${String(clock).padStart(2, "0")}.000100`,
      thread_ts: ROOT,
      text,
    },
  });
const consume = (outboxId: string) =>
  consumeDeliveryMessage(runtime(), { body: {}, attempts: 1, ack: vi.fn(), retry: vi.fn() } as never, { outboxId });
/** Delivers the queued Slack work, then what that work queued. Finished work ignores a repeat. */
async function deliver() {
  for (let round = 0; round < 3; round += 1) {
    const { results } = await env.DB.prepare(
      `SELECT id FROM outbox WHERE topic IN ('slack_inbound_reply','slack_thread_reply','slack_thread_action','slack_interaction_response')
        ORDER BY created_at, rowid`,
    ).all<{ id: string }>();
    for (const { id } of results) await consume(id);
  }
}
const threads = () => listCommentThreads(runtime(), owner, page);
const said = async () => (await threads()).map((thread) => thread.comments.map((comment) => comment.plainText));
const posted = () => sent("chat.postMessage").map((call) => call.payload);

describe("starting a discussion from a Slack reply", () => {
  it("saves the first reply as a comment thread and says so once in the Slack thread", async () => {
    await reply("Can we ship *this* week?");
    await deliver();
    expect(await said()).toEqual([["Can we ship this week?"]]);
    expect(posted()).toHaveLength(1);
    expect(posted()[0]).toMatchObject({ channel: "C123", thread_ts: ROOT });
    expect(posted()[0]!.text).toContain("Replies in this thread are saved as comments on");
    expect(JSON.stringify(posted()[0]!.blocks)).not.toContain("ship");

    await reply("Friday works", "UVIEWER");
    await deliver();
    expect(await said()).toEqual([["Can we ship this week?", "Friday works"]]);
    expect(posted()).toHaveLength(1);
    expect((await threads())[0]!.comments.map((comment) => comment.userId)).toEqual(["owner", "viewer"]);
  });

  it("sends NoteFlare answers back to the thread without touching the member's own message", async () => {
    await reply("Can we ship this week?");
    await deliver();
    const [thread] = await threads();
    await addCommentReply(runtime(), owner, page, thread!.id, body("Yes, on Friday"));
    await deliver();
    expect(posted()).toHaveLength(2);
    expect(posted()[1]).toMatchObject({ thread_ts: ROOT, text: "Owner: Yes, on Friday" });

    await setThreadResolved(runtime(), owner, page, thread!.id, true);
    await deliver();
    const updates = sent("chat.update").map((call) => call.payload);
    expect(updates).toHaveLength(1);
    expect(updates[0]!.ts).not.toBe(ROOT);
    expect(updates[0]!.text).toContain("This thread is resolved");
    expect(JSON.stringify(updates[0]!.blocks)).toContain("noteflare_thread_reopen");
  });

  it("resolves the thread from the notice", async () => {
    await reply("Can we ship this week?");
    await deliver();
    const linkId = await env.DB.prepare(`SELECT id FROM slack_thread_links`).first<string>("id");
    await acceptSlackThreadAction(runtime(), {
      type: "block_actions",
      team: { id: "T123" },
      user: { id: "UOWNER" },
      channel: { id: "C123" },
      message: { ts: "1700000200.000100", thread_ts: ROOT },
      actions: [{ action_id: "noteflare_thread_resolve", action_ts: "1700000300.000100", value: linkId! }],
    });
    await deliver();
    expect((await threads())[0]!.resolvedAt).not.toBeNull();
  });

  it("keeps two first replies in one thread", async () => {
    await reply("First");
    await reply("Second", "UVIEWER");
    await deliver();
    expect(await said()).toEqual([["First", "Second"]]);
    expect(posted()).toHaveLength(1);
  });

  it("posts one notice when Slack loses the response, and saves a repeated delivery once", async () => {
    slack.replies["chat.postMessage"] = "lost";
    await reply("Once");
    const receipt = await env.DB.prepare(`SELECT id FROM slack_inbound_receipts`).first<string>("id");
    await deliverSlackMutation(runtime(), receipt!, false);
    await deliverSlackMutation(runtime(), receipt!, false);
    expect(await said()).toEqual([["Once"]]);
    const notice = await env.DB.prepare(`SELECT id FROM outbox WHERE topic = 'slack_thread_reply'`).first<string>("id");
    await consume(notice!);
    expect(posted()).toHaveLength(1);
    expect(await env.DB.prepare(`SELECT state FROM slack_thread_deliveries`).first<string>("state")).toBe("sending");
  });

  it("does not also announce the comment in the channel", async () => {
    await env.DB.prepare(`UPDATE round2_runtime SET activity_enabled = 0`).run();
    await reply("Please check, <@UVIEWER>");
    await deliver();
    expect(await said()).toHaveLength(1);
    expect(await env.DB.prepare(`SELECT COUNT(*) total FROM slack_channel_events`).first<number>("total")).toBe(0);
  });
});

describe("replies that stay in Slack", () => {
  const nothing = { comments: [], messages: [] };
  const outcome = async () => {
    await deliver();
    return { comments: await said(), messages: slack.calls.filter((call) => call.method.startsWith("chat.")) };
  };

  it.each([
    ["discussions are off", "discussions_enabled = 0"],
    ["mirroring is off", "mirror_enabled = 0"],
    ["the channel is muted", "muted_at = 1"],
    ["the channel failed validation", "validation_state = 'invalid'"],
    ["the channel is mapped to another page", "page_id = 'secret'"],
  ])("ignores a reply when %s", async (_reason, set) => {
    await change(set);
    await reply("Hello");
    expect(await outcome()).toEqual(nothing);
  });

  it("ignores a reply when the switch is turned off before the reply is saved", async () => {
    await reply("Hello");
    await change("discussions_enabled = 0");
    expect(await outcome()).toEqual(nothing);
  });

  it("ignores a reply from someone who has not connected NoteFlare", async () => {
    await reply("Hello", "USTRANGER");
    expect(await env.DB.prepare(`SELECT COUNT(*) total FROM slack_inbound_receipts`).first<number>("total")).toBe(0);
    expect(await outcome()).toEqual(nothing);
  });

  it("ignores a message that links to two pages, but not one that links to the same page twice", async () => {
    await env.DB.prepare(
      `INSERT INTO pages (id,workspace_id,space_id,kind,position,title,created_by,created_at,updated_at)
        VALUES ('other','workspace','workspace-general','document','a1','Other','owner',1,1)`,
    ).run();
    await link("other");
    await reply("Hello");
    expect(await outcome()).toEqual(nothing);
    await env.DB.prepare(`DELETE FROM slack_share_references WHERE page_id = 'other'`).run();
    await link("page");
    await reply("Hello again");
    await deliver();
    expect(await said()).toEqual([["Hello again"]]);
  });

  it("drops a reply quietly when its author can no longer see the page", async () => {
    await reply("Hello", "UVIEWER");
    await env.DB.prepare(`DELETE FROM workspace_members WHERE user_id = 'viewer'`).run();
    expect(await outcome()).toEqual(nothing);
  });

  it("starts nothing for a page that was archived", async () => {
    await env.DB.prepare(`UPDATE pages SET archived_at = 1 WHERE id = 'page'`).run();
    await reply("Hello");
    expect(await outcome()).toEqual(nothing);
  });
});

describe("the channel switch", () => {
  const enabled = async () => (await listSlackChannelSubscriptions(runtime(), owner))[0]!.discussionsEnabled;

  it("needs thread mirroring and an owner", async () => {
    await change("discussions_enabled = 0, mirror_enabled = 0");
    await expect(setSlackDiscussions(runtime(), owner, "mapping", true)).rejects.toMatchObject({
      code: "slack_mirror_required",
    });
    await change("mirror_enabled = 1");
    const viewer: MemberContext = { ...owner, user: { ...owner.user, id: "viewer" }, role: "viewer" };
    await expect(setSlackDiscussions(runtime(), viewer, "mapping", true)).rejects.toMatchObject({ status: 409 });
    expect(await enabled()).toBe(false);
    await setSlackDiscussions(runtime(), owner, "mapping", true);
    expect(await enabled()).toBe(true);
  });

  it("lets running discussions continue when it is turned off, and ends them with the mirror", async () => {
    await reply("First");
    await deliver();
    await setSlackDiscussions(runtime(), owner, "mapping", false);
    await reply("Second");
    await deliver();
    expect(await said()).toEqual([["First", "Second"]]);
    await setSlackMirror(runtime(), owner, "mapping", false);
    await reply("Third");
    await deliver();
    expect(await said()).toEqual([["First", "Second"]]);
  });
});
