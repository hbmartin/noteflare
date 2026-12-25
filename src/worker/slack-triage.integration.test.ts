import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { seedSlackWorkspace, sent, slack } from "../../tests/helpers/slack";
import type { FormSlack } from "../shared/form-slack";
import { formFields } from "../shared/public-forms";
import type { Env, MemberContext } from "./env";
import { formSlackChannels, formSlackProblems, submittedFormSlack } from "./form-slack";
import { consumeDeliveryMessage, redriveStaleSlackOutbox } from "./jobs";
import { encryptSlackToken } from "./slack";
import { revalidateMappings } from "./slack-channels";
import { deliverSlackPost } from "./slack-post-delivery";
import { acceptSlackTriageInteraction } from "./slack-triage";
import { tableActorSignature, type TableActor } from "./table-authority";
import { enableTableAuthority, queryTable, tableCommand } from "./table-service";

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
const page = { id: "table", space_id: "workspace-general", workspace_id: "workspace" };
const settings: FormSlack = {
  channelId: "CLAUNCH",
  personColumnId: "person",
  statusColumnId: "stage",
  visibleColumnIds: ["topic"],
};

const command = (kind: string, payload: Record<string, unknown>) =>
  tableCommand(runtime(), owner, "table", { operationId: crypto.randomUUID(), kind, payload } as never);
const setSlack = (slackSettings: FormSlack | null) =>
  env.DB.prepare(`UPDATE public_forms SET slack_json = ? WHERE id = 'form'`)
    .bind(slackSettings && JSON.stringify(slackSettings))
    .run();
async function submit(id = "submission-0000001", values: Record<string, unknown> = {}) {
  const actor: TableActor = {
    pageId: "table",
    workspaceId: "workspace",
    userId: "form:form",
    generation: (await queryTable(runtime(), owner, "table", "limit=1")).generation,
    expiresAt: Date.now() + 30_000,
    form: { id: "form", version: 1, source: "a".repeat(64) },
  };
  const response = await env.TABLE.getByName("table").fetch(
    new Request("https://table.internal/form-submissions", {
      method: "POST",
      headers: {
        "x-table-actor": JSON.stringify(actor),
        "x-table-signature": await tableActorSignature(env.BETTER_AUTH_SECRET, actor),
      },
      body: JSON.stringify({
        submissionId: id,
        values: { topic: "Broken <!channel> link", email: "me@private.test", ...values },
      }),
    }),
  );
  expect(response.status).toBe(200);
}
type Post = { id: string; row_id: string; state: string; last_error: string | null; message_ts: string | null };
const posts = async () =>
  (await env.DB.prepare(`SELECT * FROM slack_posts WHERE kind = 'triage' ORDER BY created_at, id`).all<Post>()).results;
/** Runs everything the queue would, one message at a time. */
async function work() {
  for (;;) {
    const { results } = await env.DB.prepare(
      `SELECT id FROM outbox WHERE topic IN ('slack_post', 'slack_triage_action') AND enqueued_at IS NULL ORDER BY created_at, id`,
    ).all<{ id: string }>();
    if (!results.length) return;
    for (const { id } of results) {
      await env.DB.prepare(`UPDATE outbox SET enqueued_at = ? WHERE id = ?`).bind(Date.now(), id).run();
      await consumeDeliveryMessage(runtime(), { body: {}, attempts: 1, ack: vi.fn(), retry: vi.fn() } as never, {
        outboxId: id,
      });
    }
  }
}
const latest = () => (sent("chat.update").at(-1) ?? sent("chat.postMessage").at(-1))!.payload;
const shown = () => JSON.stringify(latest().blocks);
type Actions = {
  block_id: string;
  elements: Array<{ action_id: string; initial_option?: { value: string }; options?: unknown[] }>;
};
const buttons = () =>
  (latest().blocks as Array<{ type: string }>).find((block) => block.type === "actions") as Actions | undefined;
let clicks = 0;
async function click(
  user: string,
  action: "claim" | "status",
  optionId?: string,
  { channel = "CLAUNCH", at }: { channel?: string; at?: string } = {},
) {
  clicks += 1;
  return await acceptSlackTriageInteraction(runtime(), {
    type: "block_actions",
    team: { id: "T123" },
    user: { id: user },
    channel: { id: channel },
    actions: [
      {
        action_id: `noteflare_triage_${action}`,
        block_id: buttons()!.block_id,
        action_ts: at ?? `1700000000.${clicks}`,
        ...(optionId ? { selected_option: { value: optionId } } : {}),
      },
    ],
  });
}
const response = async () => {
  const [post] = await posts();
  const table = await queryTable(runtime(), owner, "table");
  return table.rows.find((row) => row.id === post!.row_id)?.cells;
};
/** Changes the table's D1 copy directly, which only its projection may do. */
const project = (...statements: D1PreparedStatement[]) =>
  env.DB.batch([
    env.DB.prepare(
      `INSERT OR REPLACE INTO table_projection_context (page_id, generation) SELECT page_id, generation FROM table_authority`,
    ),
    ...statements,
    env.DB.prepare(`DELETE FROM table_projection_context`),
  ]);
const notices = () => sent("chat.postEphemeral").map((call) => call.payload);

beforeEach(async () => {
  clicks = 0;
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  await seedSlackWorkspace(await encryptSlackToken(runtime(), "xoxb-test"));
  await env.DB.batch([
    env.DB.prepare(`UPDATE workspace_members SET role = 'editor' WHERE user_id = 'viewer'`),
    env.DB.prepare(
      `INSERT INTO pages (id,workspace_id,space_id,kind,position,title,plain_text,created_by,updated_by,created_at,updated_at)
        VALUES ('table','workspace','workspace-general','table','a5','Internal requests','','owner','owner',1,1)`,
    ),
    env.DB.prepare(`INSERT INTO table_state (page_id) VALUES ('table')`),
    env.DB.prepare(
      `INSERT INTO table_columns (id,page_id,name,type,position) VALUES
        ('topic','table','Topic','text',0), ('email','table','Email','text',1), ('stage','table','Stage','select',2)`,
    ),
    env.DB.prepare(
      `INSERT INTO table_select_options (id,column_id,label,position) VALUES ('open','stage','Open',0), ('done','stage','Done & dusted',1)`,
    ),
    env.DB.prepare(
      `INSERT INTO slack_channel_subscriptions (id,installation_id,space_id,page_id,channel_id,channel_name,channel_type,event_types_json,cadence,created_by,created_at,updated_at,validation_state)
        VALUES ('mapping','installation','workspace-general',NULL,'CLAUNCH','launch','public_channel','[]','immediate','owner',1,1,'valid')`,
    ),
    env.DB.prepare(
      `INSERT INTO user (id,name,email,createdAt,updatedAt) VALUES ('form-principal','Public form','form@service.invalid',1,1)`,
    ),
    env.DB.prepare(`INSERT INTO service_identities VALUES ('form-principal','workspace','public_form')`),
  ]);
  await enableTableAuthority(runtime(), owner, "table");
  // Edits ask the real queue for a sweep, which would deliver posts behind the test's back.
  await env.DB.prepare(`UPDATE outbox_sweep_state SET lease_token = 'test', lease_until = ?`)
    .bind(Date.now() + 600_000)
    .run();
  await command("create_column", { id: "person", name: "Owner", type: "person" });
  await runInDurableObject(env.TABLE.getByName("table"), (instance) => {
    const mutable = instance as unknown as { env: Env };
    mutable.env.FORMS_ENABLED = "true";
    mutable.env.FORMS_DAILY_LIMIT = "100";
  });
  const { columns } = await queryTable(runtime(), owner, "table", "limit=1");
  const fields = formFields(
    [
      { columnId: "topic", label: "What is wrong?" },
      { columnId: "email", label: "Your email" },
    ],
    columns,
  );
  await env.DB.prepare(
    `INSERT INTO public_forms (id,workspace_id,page_id,url_key,title,fields_json,slack_json,active,created_by,created_at,updated_at)
      VALUES ('form','workspace','table','key','Report <a> problem',?,?,1,'owner',1,1)`,
  )
    .bind(JSON.stringify(fields), JSON.stringify(settings))
    .run();
});
afterEach(async () => {
  vi.unstubAllGlobals();
  await reset();
});

describe("posting form responses", () => {
  it("posts each response once and hides every answer the owner did not select", async () => {
    await submit();
    await submit();
    expect(await posts()).toHaveLength(1);
    await work();
    expect(sent("chat.postMessage")).toHaveLength(1);
    expect(shown()).toContain("What is wrong?");
    expect(shown()).not.toContain("me@private.test");
    expect(shown()).not.toContain("Your email");
    expect(shown()).toContain("Not claimed yet");
    expect(latest().text).toBe("New response: Report &lt;a&gt; problem");
    // Anonymous text must stay literal, so it cannot notify the channel.
    expect((latest().blocks as Array<{ type: string }>).find((block) => block.type === "rich_text")).toMatchObject({
      elements: [{ elements: [{ text: "What is wrong?\n" }, { type: "text", text: "Broken <!channel> link\n" }] }],
    });
    expect(await posts()).toMatchObject([{ state: "sent", last_error: null }]);
  });

  it("shows a question that is also the status only once", async () => {
    const { columns } = await queryTable(runtime(), owner, "table", "limit=1");
    await env.DB.prepare(`UPDATE public_forms SET fields_json = ?`)
      .bind(JSON.stringify(formFields([{ columnId: "stage", label: "How bad is it?" }], columns)))
      .run();
    await setSlack({ ...settings, visibleColumnIds: ["stage"] });
    await submit("submission-0000001", { topic: undefined, email: undefined, stage: "open" });
    await work();
    expect(shown()).toContain("*Open*");
    expect(shown()).not.toContain("How bad is it?");
  });

  it("saves responses without Slack when the form has no channel or Slack is disconnected", async () => {
    await setSlack(null);
    await submit("submission-0000001");
    await setSlack(settings);
    await env.DB.prepare(`UPDATE slack_installations SET disconnected_at = 1`).run();
    await submit("submission-0000002");
    expect(await posts()).toEqual([]);
    expect((await queryTable(runtime(), owner, "table")).rows).toHaveLength(2);
  });

  it("still posts a response hours later, and never sends an unconfirmed post twice", async () => {
    await submit();
    await env.DB.prepare(`UPDATE slack_posts SET created_at = created_at - 7200000`).run();
    slack.replies["chat.postMessage"] = "lost";
    const [post] = await posts();
    expect(await deliverSlackPost(runtime(), post!.id)).toEqual({ retryAfter: 60 });
    delete slack.replies["chat.postMessage"];
    // Channel history is searched only once a lost message can no longer arrive.
    await env.DB.prepare(`UPDATE slack_posts SET attempted_at = attempted_at - 120000`).run();
    slack.history[0]!.ts = ((Date.now() - 100_000) / 1000).toFixed(6);
    // What the lost message showed is unknown, so it is redrawn once it is found.
    expect(await deliverSlackPost(runtime(), post!.id)).toEqual({ retryAfter: 1 });
    expect(await deliverSlackPost(runtime(), post!.id)).toBe("done");
    expect(sent("chat.update")).toHaveLength(1);
    expect(sent("chat.postMessage")).toHaveLength(1);
    expect(await posts()).toMatchObject([{ state: "sent" }]);
  });

  it("does not post to a channel that is no longer mapped, and tells the owner", async () => {
    await env.DB.prepare(`UPDATE slack_channel_subscriptions SET space_id = 'private'`).run();
    await submit();
    await work();
    expect(sent("chat.postMessage")).toEqual([]);
    expect((await formSlackProblems(runtime(), "table")).get("form")).toContain("Map its channel");
    await env.DB.prepare(`UPDATE slack_channel_subscriptions SET space_id = 'workspace-general'`).run();
    await submit("submission-0000002");
    await work();
    expect((await formSlackProblems(runtime(), "table")).size).toBe(0);
  });

  it("clears the message when the response is deleted or the owner stops posting", async () => {
    await submit();
    await work();
    const [first] = await posts();
    await command("delete_row", { rowId: first!.row_id });
    await work();
    expect(shown()).toContain("no longer shared here");
    expect(shown()).not.toContain("Broken");
    expect(await posts()).toMatchObject([{ state: "retired" }]);

    await submit("submission-0000002");
    await work();
    await setSlack(null);
    const second = (await posts()).find((post) => post.state === "sent")!;
    await command("update_cells", { rowId: second.row_id, values: { topic: "Changed" } });
    await work();
    expect(shown()).toContain("no longer shared here");
  });
});

describe("clearing responses that may no longer be shown", () => {
  const externallyShared = {
    ok: true,
    channel: { id: "CLAUNCH", name: "launch", is_channel: true, is_member: true, is_ext_shared: true },
  };
  beforeEach(async () => {
    await submit();
    await work();
  });

  it("clears every message once a routine check finds the channel shared outside the company", async () => {
    await submit("submission-0000002");
    await work();
    slack.replies["conversations.info"] = externallyShared;
    await revalidateMappings(runtime({ SLACK_CHANNEL_VALIDATION_ENABLED: "true" }));
    await work();
    expect(sent("chat.update").map(({ payload }) => JSON.stringify(payload.blocks))).toEqual([
      expect.stringContaining("no longer shared here"),
      expect.stringContaining("no longer shared here"),
    ]);
    expect(await posts()).toMatchObject([{ state: "retired" }, { state: "retired" }]);
  });

  it("clears the message instead of redrawing it once the channel is shared outside the company", async () => {
    slack.replies["conversations.info"] = externallyShared;
    await click("UVIEWER", "claim");
    await work();
    expect(shown()).toContain("no longer shared here");
    expect(await posts()).toMatchObject([{ state: "retired", last_error: "slack_channel_invalid" }]);
  });

  it("clears the message when the table is deleted for good, then forgets it", async () => {
    await project(env.DB.prepare(`DELETE FROM pages WHERE id = 'table'`));
    expect(await posts()).toMatchObject([{ state: "sent" }]);
    await work();
    expect(shown()).toContain("no longer shared here");
    expect(sent("chat.update")).toHaveLength(1);
    expect(await posts()).toEqual([]);
  });
});

describe("working on a response in Slack", () => {
  beforeEach(async () => {
    await submit();
    await work();
  });

  it("claims it for the person who clicked and updates the message", async () => {
    expect(await click("UVIEWER", "claim")).toBe(true);
    await work();
    expect((await response())!.person).toEqual(["viewer"]);
    expect(shown()).toContain("Claimed by Viewer");
    expect(shown()).not.toContain("noteflare_triage_claim");
    expect(notices()).toEqual([]);
  });

  it("gives a response to the first of two people who claim it", async () => {
    await click("UVIEWER", "claim");
    await click("UOWNER", "claim");
    await work();
    const claimed = (await response())!.person;
    expect([["viewer"], ["owner"]]).toContainEqual(claimed);
    const refused = (claimed as string[])[0] === "viewer" ? "UOWNER" : "UVIEWER";
    expect(notices()).toMatchObject([{ user: refused, text: "Someone else already claimed this response." }]);
  });

  it("changes the status, also when Slack delivers the click twice", async () => {
    const before = buttons()!.block_id;
    await click("UVIEWER", "status", "done", { at: "1700000001.1" });
    await click("UVIEWER", "status", "done", { at: "1700000001.1" });
    await work();
    expect((await response())!.stage).toBe("done");
    expect(shown()).toContain("*Done &amp; dusted*");
    expect(buttons()!.elements.at(-1)!.initial_option!.value).toBe("done");
    expect(buttons()!.block_id).not.toBe(before);
    const receipts = await env.DB.prepare(
      `SELECT outcome FROM slack_interaction_receipts WHERE callback_id = 'noteflare_triage_status'`,
    ).all();
    expect(receipts.results).toEqual([{ outcome: "accepted" }]);
  });

  it("keeps the newest status when an older click arrives after it", async () => {
    // Choosing the status it already has still counts as the newest choice.
    await command("update_cells", { rowId: (await posts())[0]!.row_id, values: { stage: "open" } });
    await work();
    await click("UVIEWER", "status", "open", { at: "1700000002.5" });
    await work();
    await click("UOWNER", "status", "done", { at: "1700000002.1" });
    await work();
    expect((await response())!.stage).toBe("open");
    expect(notices()).toEqual([]);
    await click("UOWNER", "status", "done", { at: "1700000002.9" });
    await work();
    expect((await response())!.stage).toBe("done");
  });

  it.each(["claim", "status"] as const)(
    "does not call a saved %s late when only its record was lost",
    async (action) => {
      await click("UVIEWER", action, action === "status" ? "done" : undefined);
      const pressed = await env.DB.prepare(`SELECT payload_json FROM slack_interaction_receipts`).first("payload_json");
      await work();
      await env.DB.batch([
        env.DB.prepare(
          `UPDATE slack_interaction_receipts SET processed_at = NULL, outcome = NULL, payload_json = ?, received_at = received_at - 600001`,
        ).bind(pressed),
        env.DB.prepare(`UPDATE outbox SET enqueued_at = NULL WHERE topic = 'slack_triage_action'`),
      ]);
      await work();
      expect(await env.DB.prepare(`SELECT outcome FROM slack_interaction_receipts`).first("outcome")).toBe("accepted");
      expect(notices()).toEqual([]);
    },
  );

  it("closes a click made before the app was reinstalled", async () => {
    await click("UVIEWER", "claim");
    await env.DB.prepare(`UPDATE slack_installations SET generation = generation + 1`).run();
    await work();
    expect(await env.DB.prepare(`SELECT outcome, payload_json FROM slack_interaction_receipts`).first()).toEqual({
      outcome: "connect",
      payload_json: null,
    });
    expect((await response())!.person ?? null).toBeNull();
  });

  it("finishes explaining a refusal after the queue gives up", async () => {
    await env.DB.prepare(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = 'viewer'`).run();
    slack.replies["chat.postEphemeral"] = "busy";
    await click("UVIEWER", "claim");
    await expect(work()).rejects.toMatchObject({ method: "chat.postEphemeral" });
    delete slack.replies["chat.postEphemeral"];
    await env.DB.batch([
      env.DB.prepare(`DELETE FROM slack_method_cooldowns`),
      env.DB.prepare(`UPDATE outbox SET enqueued_at = 1, slack_redrive_due_at = 1 WHERE topic = 'slack_triage_action'`),
    ]);
    expect(await redriveStaleSlackOutbox(runtime())).toBe(1);
    await work();
    expect(notices().at(-1)).toMatchObject({ text: expect.stringContaining("edit access") as string });
  });

  it("stops recovering a click whose explanation Slack never accepts, or whose app was disconnected", async () => {
    await env.DB.prepare(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = 'viewer'`).run();
    slack.replies["chat.postEphemeral"] = "busy";
    await click("UVIEWER", "claim");
    await expect(work()).rejects.toMatchObject({ method: "chat.postEphemeral" });
    await env.DB.prepare(
      `UPDATE outbox SET enqueued_at = 1, slack_redrive_due_at = 1, slack_redrive_count = 8 WHERE topic = 'slack_triage_action'`,
    ).run();
    expect(await redriveStaleSlackOutbox(runtime())).toBe(0);
    const state = () =>
      env.DB.prepare(
        `SELECT response_delivery_state FROM slack_interaction_receipts ORDER BY rowid DESC LIMIT 1`,
      ).first("response_delivery_state");
    expect(await state()).toBe("blocked");

    await click("UOWNER", "status", "done");
    await env.DB.prepare(`UPDATE slack_installations SET disconnected_at = 1`).run();
    await work();
    expect(await state()).toBe("blocked");
    expect(await response()).not.toMatchObject({ stage: "done" });
  });

  it("refuses readers and people without a connected account, and puts the menu back", async () => {
    await env.DB.prepare(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = 'viewer'`).run();
    const before = buttons()!.block_id;
    await click("UVIEWER", "status", "done");
    await click("USTRANGER", "claim");
    await work();
    expect(await response()).not.toMatchObject({ stage: "done" });
    expect((await response())!.person ?? null).toBeNull();
    expect(notices().map(({ user, text }) => [user, text])).toEqual([
      ["UVIEWER", "You need edit access to this form's table in NoteFlare, so nothing changed."],
      ["USTRANGER", "Connect your Slack account in NoteFlare Settings to claim responses or change their status."],
    ]);
    expect(buttons()!.block_id).not.toBe(before);
    expect(buttons()!.elements.at(-1)!.initial_option).toBeUndefined();
  });

  it("puts the menu back when a refused click arrives before the message's own delivery was recorded", async () => {
    await env.DB.prepare(`UPDATE workspace_members SET role = 'viewer' WHERE user_id = 'viewer'`).run();
    const [post] = await posts();
    await env.DB.prepare(`UPDATE slack_posts SET state = 'sending', claim_token = 'sender', claimed_at = ?`)
      .bind(Date.now())
      .run();
    await click("UVIEWER", "status", "done");
    await work();
    expect(sent("chat.update")).toEqual([]);
    // What the sender records once Slack has answered.
    await env.DB.prepare(`UPDATE slack_posts SET state = 'sent', claim_token = NULL, claimed_at = NULL`).run();
    expect(await deliverSlackPost(runtime(), post!.id)).toBe("done");
    expect(sent("chat.update")).toHaveLength(1);
  });

  it("ignores clicks that arrive late, name another channel, or lost their Slack connection", async () => {
    await click("UVIEWER", "status", "done");
    await env.DB.prepare(`UPDATE slack_interaction_receipts SET received_at = received_at - 600001`).run();
    await work();
    expect(notices()).toMatchObject([{ text: expect.stringContaining("took too long") as string }]);

    await click("UVIEWER", "status", "done", { channel: "COTHER" });
    await work();

    await click("UVIEWER", "status", "done");
    await env.DB.prepare(`DELETE FROM slack_user_links WHERE user_id = 'viewer'`).run();
    await work();
    expect(await response()).not.toMatchObject({ stage: "done" });
    expect(notices()).toHaveLength(3);
  });

  it("follows changes made in NoteFlare, but only for the response that changed", async () => {
    await submit("submission-0000002", { topic: "Second" });
    await work();
    const [first] = await posts();
    slack.calls = [];
    await command("update_cells", { rowId: first!.row_id, values: { stage: "open", person: ["owner"] } });
    await work();
    expect(sent("chat.update")).toHaveLength(1);
    expect(latest().ts).toBe(first!.message_ts);
    expect(shown()).toContain("Claimed by Owner");
    expect(shown()).toContain("*Open*");
  });

  it.each(["already", "not yet"])(
    "never writes a status into a property that became text (%s saved in D1)",
    async (d1) => {
      await click("UVIEWER", "status", "done");
      await work();
      const saved = () =>
        env.DB.prepare(`SELECT cell_revision FROM table_cells WHERE column_id = 'stage'`).first<number>(
          "cell_revision",
        );
      const before = await saved();
      const stage = (await queryTable(runtime(), owner, "table")).columns.find(({ id }) => id === "stage")!;
      const { result } = await command("prepare_type", { columnId: "stage", type: "text", revision: stage.revision });
      const { id: conversionId } = result.conversion as { id: string };
      await command("commit_type", { columnId: "stage", conversionId });
      if (d1 === "not yet")
        await project(
          env.DB.prepare(`UPDATE table_columns SET type = 'select' WHERE id = 'stage'`),
          env.DB.prepare(
            `UPDATE table_cells SET cell_revision = ?, json_value = '"done"' WHERE column_id = 'stage'`,
          ).bind(before),
        );

      await click("UVIEWER", "status", "open");
      await work();
      const cell = await runInDurableObject(env.TABLE.getByName("table"), (_instance, state) =>
        state.storage.sql.exec(`SELECT value FROM cells WHERE column_id = 'stage'`).one(),
      );
      expect(cell).toEqual({ value: '"Done & dusted"' });
      expect(notices()).toMatchObject([{ text: expect.stringMatching(/so nothing changed/) }]);
      expect(JSON.stringify(buttons()).includes("noteflare_triage_status")).toBe(d1 === "not yet");
    },
  );

  it("explains a locked table", async () => {
    await env.DB.prepare(`UPDATE pages SET locked_at = 1 WHERE id = 'table'`).run();
    await click("UVIEWER", "claim");
    await work();
    expect(notices()).toMatchObject([{ text: expect.stringContaining("locked") as string }]);
  });
});

describe("choosing where responses go", () => {
  const save = async (input: unknown, saved: FormSlack | null = null) => {
    const { columns } = await queryTable(runtime(), owner, "table", "limit=1");
    return submittedFormSlack(runtime(), input, {
      page,
      columns,
      fields: formFields([{ columnId: "topic" }], columns),
      existing: { slack_json: saved && JSON.stringify(saved) },
    });
  };

  it("offers only validated channels mapped to the table, and none without Slack", async () => {
    expect(await formSlackChannels(runtime(), "workspace", page)).toEqual([{ id: "CLAUNCH", name: "launch" }]);
    await env.DB.prepare(`UPDATE slack_channel_subscriptions SET validation_state = 'invalid'`).run();
    expect(await formSlackChannels(runtime(), "workspace", page)).toEqual([]);
    await env.DB.prepare(`UPDATE slack_installations SET disconnected_at = 1`).run();
    expect(await formSlackChannels(runtime(), "workspace", page)).toBeNull();
  });

  it("checks every setting before saving it", async () => {
    expect(JSON.parse((await save(settings))!)).toEqual(settings);
    expect(await save(null, settings)).toBeNull();
    expect(await save(undefined, settings)).toBe(JSON.stringify(settings));
    await expect(save({ ...settings, channelId: "CSECRET" })).rejects.toMatchObject({ code: "form_slack_invalid" });
    await expect(save({ ...settings, personColumnId: "stage" })).rejects.toMatchObject({ status: 422 });
    await expect(save({ ...settings, statusColumnId: "topic" })).rejects.toMatchObject({ status: 422 });
    // This property is not a field of the form, so its value is not an answer.
    await expect(save({ ...settings, visibleColumnIds: ["email"] })).rejects.toMatchObject({ status: 422 });
  });

  it("lets an owner edit a form whose channel needs attention", async () => {
    await env.DB.prepare(`DELETE FROM slack_channel_subscriptions`).run();
    expect(await save({ ...settings, visibleColumnIds: [] }, settings)).toContain("CLAUNCH");
  });
});
