/// <reference types="@cloudflare/vitest-plugin/types" />
import { env } from "cloudflare:test";
import { vi } from "vitest";
import { protectSlackFixtureUsers } from "./security";

const scopes =
  "commands,chat:write,links:read,links:write,channels:read,channels:history,groups:read,groups:history,users:read,reactions:read,files:write";

/** The recorded calls to a pretend Slack, and the replies that replace its default success. */
export const slack = {
  calls: [] as Array<{ method: string; payload: Record<string, unknown> }>,
  replies: {} as Record<string, Record<string, unknown> | "lost" | "busy">,
  history: [] as Array<Record<string, unknown>>,
};
export const sent = (method: string) => slack.calls.filter((call) => call.method === method);

export async function mockSlack(input: RequestInfo | URL, init?: RequestInit) {
  const url = new URL(String(input));
  const method = url.pathname.split("/").at(-1)!;
  const payload =
    init?.method === "GET"
      ? Object.fromEntries(url.searchParams)
      : (JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
  slack.calls.push({ method, payload });
  const reply = slack.replies[method];
  if (method === "chat.postMessage" && reply !== "busy" && (!reply || reply === "lost" || reply.ok))
    slack.history.push({ ts: ((Date.now() - 1) / 1000).toFixed(6), user: "UBOT", metadata: payload.metadata });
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
  if (method === "users.conversations") return Response.json({ ok: true, channels: [] });
  if (method === "conversations.members") return Response.json({ ok: true, members: ["UOWNER", "UVIEWER"] });
  if (["conversations.history", "conversations.replies"].includes(method))
    return Response.json({ ok: true, messages: slack.history });
  if (method === "chat.postMessage")
    return Response.json({ ok: true, channel: payload.channel, ts: slack.history.at(-1)!.ts });
  if (method === "chat.update") return Response.json({ ok: true, channel: payload.channel, ts: payload.ts });
  if (method.startsWith("views."))
    return Response.json({ ok: true, view: { id: "VSEARCH", hash: `h${slack.calls.length}` } });
  return Response.json({ ok: true });
}

/**
 * Seeds a migrated database with a connected owner and viewer, one open page and one private page. The
 * worker's own types cannot be loaded here, so the caller passes the encrypted bot token.
 */
export async function seedSlackWorkspace(botTokenCiphertext: string) {
  Object.assign(slack, { calls: [], replies: {}, history: [] });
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
    ).bind(botTokenCiphertext, scopes),
    env.DB.prepare(
      `INSERT INTO account (id,accountId,providerId,userId,createdAt,updatedAt) VALUES ('owner-account','T123:UOWNER','slack','owner',1,1), ('viewer-account','T123:UVIEWER','slack','viewer',1,1)`,
    ),
    env.DB.prepare(
      `INSERT INTO slack_user_links (installation_id,user_id,slack_user_id,linked_at,better_auth_account_id,verification_method,verified_at,migration_state,security_generation,authorization_started_at) VALUES ('installation','owner','UOWNER',1,'owner-account','slack_openid',1,'verified',0,1), ('installation','viewer','UVIEWER',1,'viewer-account','slack_openid',1,'verified',0,1)`,
    ),
  ]);
  await protectSlackFixtureUsers(["owner", "viewer"]);
  vi.stubGlobal("fetch", vi.fn(mockSlack));
}
