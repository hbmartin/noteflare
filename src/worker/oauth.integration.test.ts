import {
  applyD1Migrations,
  createExecutionContext,
  env,
  reset,
  runInDurableObject,
  SELF,
  waitOnExecutionContext,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { enrollAccount } from "../../tests/helpers/security";
import {
  authorizeOAuthGet,
  authorizeOAuthPost,
  mcpAccess,
  oauthToken,
  pruneOAuthSecurityRecords,
  registerOAuthClient,
} from "./oauth";
import { mcpRequest, pruneStagedMcpPages, sidebarSaveReview } from "./mcp";
import { sha256 } from "./http";
import { seal, unseal } from "./ai-auth";
import { sourceRateLimitKey } from "./source-rate-limit";
import { withAuditRequest } from "./audit";
import type { Env } from "./env";
import { protectedCommentBlockIds } from "./comments";
import type { DocumentContentEnvelope, ProseMirrorJson } from "../shared/types";
import {
  documentResultSchema,
  pagesResultSchema,
  spacesResultSchema,
  MENTION_SEARCH_TOOL,
  PLUGIN_DIAGRAM_UI_URI,
  PLUGIN_UI_URI,
  PREPARE_SIDEBAR_SAVE,
  SIDEBAR_SAVE_STATUS,
  TABLE_COLUMNS_TOOL,
  pluginToolContracts,
} from "../shared/plugin-contracts";

const ORIGIN = "http://example.test";
const RESOURCE = `${ORIGIN}/mcp`;

function form(values: Record<string, string>) {
  return new URLSearchParams(values).toString();
}

async function bootstrap() {
  const response = await SELF.fetch(`${ORIGIN}/api/install/bootstrap`, {
    method: "POST",
    headers: { origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({
      bootstrapToken: "worker-bootstrap-token",
      workspaceName: "OAuth Notes",
      name: "Owner",
      email: "owner@example.test",
      password: "password123",
    }),
  });
  expect(response.status).toBe(200);
  const cookie = await enrollAccount(response);
  expect(
    (
      await SELF.fetch(`${ORIGIN}/api/oauth/workspace`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ enabled: true }),
      })
    ).status,
  ).toBe(200);
  return cookie;
}

async function register(redirects = ["http://127.0.0.1:3800/callback"]) {
  const response = await SELF.fetch(`${ORIGIN}/oauth/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ client_name: "Test MCP client", redirect_uris: redirects }),
  });
  expect(response.status).toBe(201);
  return (await response.json<{ client_id: string }>()).client_id;
}

async function challenge(verifier: string) {
  const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return btoa(String.fromCharCode(...hash))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function authorizationParams(clientId: string, redirectUri = "http://127.0.0.1:3800/callback") {
  return form({
    response_type: "code",
    client_id: clientId,
    redirect_uri: redirectUri,
    resource: RESOURCE,
    scope: "pages:read",
    state: "client-state",
    code_challenge: "a".repeat(43),
    code_challenge_method: "S256",
  });
}

async function exhaustRate(key: string, count: number) {
  await env.DB.prepare("INSERT INTO rateLimit(id,key,count,lastRequest) VALUES (?,?,?,?)")
    .bind(crypto.randomUUID(), key, count, (Math.floor(Date.now() / 60_000) + 1) * 60_000)
    .run();
}

async function connect(cookie: string, scopes = "pages:read pages:write comments:write") {
  const clientId = await register();
  const me = await (
    await SELF.fetch(`${ORIGIN}/api/me`, { headers: { cookie, origin: ORIGIN } })
  ).json<{ user: { id: string }; workspace: { id: string } }>();
  const grantId = crypto.randomUUID();
  const token = crypto.randomUUID().replaceAll("-", "");
  await env.DB.batch([
    env.DB.prepare(`INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at)
      SELECT ?,?,?,?,?,generation,? FROM account_security WHERE user_id=?`).bind(
      grantId,
      clientId,
      me.user.id,
      me.workspace.id,
      scopes,
      Date.now(),
      me.user.id,
    ),
    env.DB.prepare("INSERT INTO oauth_access_tokens(token_hash,grant_id,resource,expires_at) VALUES(?,?,?,?)").bind(
      await sha256(token),
      grantId,
      RESOURCE,
      Date.now() + 60_000,
    ),
  ]);
  const tree = await (
    await SELF.fetch(`${ORIGIN}/api/pages/tree`, { headers: { cookie, origin: ORIGIN } })
  ).json<{ pages: Array<{ id: string; spaceId: string }> }>();
  return { clientId, grantId, token, ...me, page: tree.pages[0]! };
}

async function issueCode(cookie: string, scope = "pages:read") {
  const clientId = await register();
  const verifier = "v".repeat(43);
  const params = new URLSearchParams(authorizationParams(clientId));
  params.set("scope", scope);
  params.set("code_challenge", await challenge(verifier));
  params.set("decision", "approve");
  const approval = await SELF.fetch(`${ORIGIN}/oauth/authorize`, {
    method: "POST",
    redirect: "manual",
    headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
    body: params.toString(),
  });
  const code = new URL(approval.headers.get("location")!).searchParams.get("code");
  expect(code).toBeTruthy();
  return {
    clientId,
    codeHash: await sha256(code!),
    tokenRequest: {
      grant_type: "authorization_code",
      client_id: clientId,
      code: code!,
      redirect_uri: "http://127.0.0.1:3800/callback",
      resource: RESOURCE,
      code_verifier: verifier,
    },
  };
}

function exchangeTokens(request: Record<string, string>) {
  return SELF.fetch(`${ORIGIN}/oauth/token`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: form(request),
  });
}

function toggleMcp(cookie: string, enabled: boolean) {
  return SELF.fetch(`${ORIGIN}/api/oauth/workspace`, {
    method: "POST",
    headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ enabled }),
  });
}

const APPS_UI_CAPABILITIES = {
  extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
};

async function rawToolCall(
  token: string,
  name: string,
  args: Record<string, unknown>,
  bindings: Env = env,
  clientCapabilities: object = {},
) {
  const context = createExecutionContext();
  const response = await mcpRequest(
    new Request(RESOURCE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": name,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name,
          arguments: args,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
          },
        },
      }),
    }),
    bindings,
    context,
  );
  await waitOnExecutionContext(context);
  return response;
}

async function toolCall(
  token: string,
  name: string,
  args: Record<string, unknown>,
  bindings: Env = env,
  clientCapabilities: object = {},
) {
  const response = await rawToolCall(token, name, args, bindings, clientCapabilities);
  expect(response.status).toBe(200);
  return response.json<{
    result: {
      isError?: boolean;
      content: Array<{ text: string }>;
      structuredContent?: { error: { code: string; retryable: boolean } };
      _meta?: Record<string, unknown>;
    };
  }>();
}

function failingMutations(status: number, error = "test_rejection"): Env {
  return {
    ...env,
    DOCUMENT: new Proxy(env.DOCUMENT, {
      get(target, property, receiver) {
        if (property === "getByName")
          return (name: string) => {
            const room = target.getByName(name);
            return {
              fetch: (request: Request) =>
                new URL(request.url).pathname === "/api-mutate"
                  ? Promise.resolve(Response.json({ error }, { status }))
                  : room.fetch(request),
            };
          };
        return Reflect.get(target, property, receiver);
      },
    }),
  };
}

function afterDatabaseRead(match: string, action: () => Promise<void>, occurrence = 1): Env {
  let reads = 0;
  return {
    ...env,
    DB: new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(statement, {
                get(stmt, method) {
                  if (method === "bind") return (...values: unknown[]) => wrap(stmt.bind(...values));
                  if (method === "first")
                    return async (...args: []) => {
                      const result = await stmt.first(...args);
                      if (sql.includes(match) && ++reads === occurrence) await action();
                      return result;
                    };
                  const value = Reflect.get(stmt, method);
                  return typeof value === "function" ? value.bind(stmt) : value;
                },
              });
            return wrap(target.prepare(sql));
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  };
}

async function seedCommentBlocks(connection: Awaited<ReturnType<typeof connect>>) {
  const nativeId = crypto.randomUUID();
  const nestedId = crypto.randomUUID();
  const block = (id: string, text: string): ProseMirrorJson => ({
    type: "blockContainer",
    attrs: { id },
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
  const container = block(nativeId, "Parent");
  container.content!.push({ type: "blockGroup", content: [block(nestedId, "Nested")] });
  const room = env.DOCUMENT.getByName(`${connection.page.id}~1`);
  expect(
    (
      await room.fetch(
        new Request("https://document.internal/api-mutate", {
          method: "POST",
          headers: { "x-notes-internal": env.BETTER_AUTH_SECRET, "content-type": "application/json" },
          body: JSON.stringify({
            actorId: connection.user.id,
            operations: [{ type: "append_children", children: [container] }],
          }),
        }),
      )
    ).status,
  ).toBe(200);
  const snapshot = await (
    await room.fetch(
      new Request("https://document.internal/content", {
        headers: { "x-notes-internal": env.BETTER_AUTH_SECRET },
      }),
    )
  ).json<DocumentContentEnvelope>();
  const alias = (await env.DB.prepare("SELECT id FROM api_blocks WHERE page_id=? AND internal_id=?")
    .bind(connection.page.id, nativeId)
    .first<{ id: string }>())!.id;
  return { nativeId, nestedId, alias, snapshot, room };
}

describe("OAuth MCP foundation", () => {
  it("issues and rotates tokens and publishes an MCP page with audit and semantic triggers enabled", async () => {
    const cookie = await bootstrap(),
      code = await issueCode(cookie, "pages:read pages:write"),
      bindings = { ...env, AUDIT_ENABLED: "true" } satisfies Env;
    const tokenRequest = (values: Record<string, string>) =>
      withAuditRequest(bindings, "oauth-trigger-counts", (auditEnv) =>
        oauthToken(
          new Request(`${ORIGIN}/oauth/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: form(values),
          }),
          auditEnv,
        ),
      );
    const issued = await tokenRequest(code.tokenRequest);
    expect(issued.status).toBe(200);
    const tokens = await issued.json<{ access_token: string; refresh_token: string }>();
    const rotated = await tokenRequest({
      grant_type: "refresh_token",
      client_id: code.clientId,
      refresh_token: tokens.refresh_token,
      resource: RESOURCE,
    });
    expect(rotated.status).toBe(200);
    const replacement = await rotated.json<{ access_token: string }>();
    const tree = await (
      await SELF.fetch(`${ORIGIN}/api/pages/tree`, { headers: { cookie, origin: ORIGIN } })
    ).json<{ pages: Array<{ spaceId: string }> }>();
    const input = {
      space_id: tree.pages[0]!.spaceId,
      title: "Audited MCP creation",
      markdown: "Published content remains searchable.",
      operation_id: "audited-trigger-publication",
    };
    const create = () =>
      withAuditRequest(bindings, "mcp-trigger-counts", (auditEnv) =>
        toolCall(replacement.access_token, "create_page", input, auditEnv),
      );
    const published = await create();
    expect(published.result.isError).not.toBe(true);
    expect(await create()).toEqual(published);
    const page = await env.DB.prepare("SELECT id,import_job_id FROM pages WHERE title=?")
      .bind(input.title)
      .first<{ id: string; import_job_id: string | null }>();
    expect(page).toMatchObject({ id: expect.any(String), import_job_id: null });
    expect(
      await env.DB.prepare("SELECT pending FROM semantic_dirty WHERE page_id=?").bind(page!.id).first("pending"),
    ).toBe(1);
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) count FROM audit_events WHERE target_id=? AND action IN ('page.insert','page.update')",
      )
        .bind(page!.id)
        .first<number>("count"),
    ).toBeGreaterThan(0);
    const attribution = await env.DB.prepare(
      "SELECT actor_type,actor_id,workspace_id FROM audit_events WHERE target_id=? AND action='page.insert'",
    )
      .bind(page!.id)
      .all<{ actor_type: string; actor_id: string | null; workspace_id: string }>();
    const creator = await env.DB.prepare("SELECT created_by,workspace_id FROM pages WHERE id=?")
      .bind(page!.id)
      .first<{ created_by: string; workspace_id: string }>();
    expect(attribution.results).toEqual([
      expect.objectContaining({
        actor_type: "user",
        actor_id: creator!.created_by,
        workspace_id: creator!.workspace_id,
      }),
    ]);
    expect((await tokenRequest(code.tokenRequest)).status).toBe(400);
  });
  it("rejects an unknown comment block without creating a thread or operation receipt", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    const response = await toolCall(connection.token, "create_comment", {
      page_id: connection.page.id,
      block_id: crypto.randomUUID(),
      body: "Unknown block",
      operation_id: "unknown-block",
    });
    expect(response.result).toMatchObject({ isError: true, structuredContent: { error: { code: "block_not_found" } } });
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM comment_threads").first()).toEqual({ count: 0 });
    expect(
      await env.DB.prepare(
        "SELECT operation_id FROM oauth_operation_receipts WHERE operation_id='unknown-block'",
      ).first(),
    ).toBeNull();
  });

  it("rolls back a failed token issuance so the same authorization code can be retried", async () => {
    const cookie = await bootstrap();
    const issued = await issueCode(cookie);
    await env.DB.prepare(`CREATE TRIGGER reject_test_token BEFORE INSERT ON oauth_refresh_tokens
      BEGIN SELECT RAISE(ABORT,'Injected token failure'); END`).run();
    expect((await exchangeTokens(issued.tokenRequest)).status).toBe(500);
    for (const table of ["oauth_grants", "oauth_access_tokens", "oauth_refresh_tokens"])
      expect(await env.DB.prepare(`SELECT COUNT(*) count FROM ${table}`).first()).toEqual({ count: 0 });
    expect(
      await env.DB.prepare("SELECT consumed_at FROM oauth_authorization_codes WHERE code_hash=?")
        .bind(issued.codeHash)
        .first(),
    ).toEqual({ consumed_at: null });
    await env.DB.prepare("DROP TRIGGER reject_test_token").run();
    expect((await exchangeTokens(issued.tokenRequest)).status).toBe(200);
    expect((await exchangeTokens(issued.tokenRequest)).status).toBe(400);
  });

  it("keeps grants and pending authorization codes revoked across disable and re-enable", async () => {
    const cookie = await bootstrap();
    const issued = await issueCode(cookie);
    const tokenResponse = await exchangeTokens(issued.tokenRequest);
    expect(tokenResponse.status).toBe(200);
    const tokens = await tokenResponse.json<{ access_token: string; refresh_token: string }>();
    const pending = await issueCode(cookie);
    expect((await toggleMcp(cookie, false)).status).toBe(200);
    expect((await toggleMcp(cookie, true)).status).toBe(200);
    expect(
      await mcpAccess(new Request(RESOURCE, { headers: { authorization: `Bearer ${tokens.access_token}` } }), env),
    ).toBeNull();
    expect(
      (
        await exchangeTokens({
          grant_type: "refresh_token",
          client_id: issued.clientId,
          refresh_token: tokens.refresh_token,
          resource: RESOURCE,
        })
      ).status,
    ).toBe(400);
    expect((await exchangeTokens(pending.tokenRequest)).status).toBe(400);
    const next = await issueCode(cookie);
    expect((await exchangeTokens(next.tokenRequest)).status).toBe(200);
  });

  describe("refresh token reuse grace", () => {
    type TokenPair = { access_token: string; refresh_token: string; expires_in: number };
    const refreshWith = (clientId: string, refreshToken: string) =>
      exchangeTokens({
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: refreshToken,
        resource: RESOURCE,
      });
    const liveGrants = async () =>
      (
        await env.DB.prepare("SELECT COUNT(*) count FROM oauth_grants WHERE revoked_at IS NULL").first<{
          count: number;
        }>()
      )?.count;
    const connected = async () => {
      const issued = await issueCode(await bootstrap());
      const tokens = await (await exchangeTokens(issued.tokenRequest)).json<TokenPair>();
      return { clientId: issued.clientId, tokens };
    };

    it("replays a lost rotation response with the same pair until the successor is used", async () => {
      const { clientId, tokens } = await connected();
      const rotated = await refreshWith(clientId, tokens.refresh_token);
      expect(rotated.status).toBe(200);
      const successor = await rotated.json<TokenPair>();

      const replay = await refreshWith(clientId, tokens.refresh_token);
      expect(replay.status).toBe(200);
      const replayed = await replay.json<TokenPair>();
      expect(replayed).toMatchObject({
        access_token: successor.access_token,
        refresh_token: successor.refresh_token,
        token_type: "Bearer",
      });
      expect(replayed.expires_in).toBeGreaterThan(0);
      expect(replayed.expires_in).toBeLessThanOrEqual(900);
      expect(await liveGrants()).toBe(1);
      expect(
        await env.DB.prepare("SELECT COUNT(*) count FROM oauth_refresh_tokens").first<{ count: number }>(),
      ).toEqual({ count: 2 });

      // Once the successor has been used, the parent can no longer be replayed.
      expect((await refreshWith(clientId, successor.refresh_token)).status).toBe(200);
      const reuse = await refreshWith(clientId, tokens.refresh_token);
      expect(reuse.status).toBe(400);
      expect((await reuse.json<{ error_description: string }>()).error_description).toBe(
        "The refresh token was already used.",
      );
      expect(await liveGrants()).toBe(0);
    });

    it("revokes reuse after the grace window and prunes the sealed successor", async () => {
      const { clientId, tokens } = await connected();
      const successor = await (await refreshWith(clientId, tokens.refresh_token)).json<TokenPair>();
      const parentHash = await sha256(tokens.refresh_token);
      await env.DB.prepare("UPDATE oauth_refresh_tokens SET consumed_at=consumed_at-? WHERE token_hash=?")
        .bind(61_000, parentHash)
        .run();
      await pruneOAuthSecurityRecords(env);
      expect(
        await env.DB.prepare("SELECT successor_hash,successor_sealed FROM oauth_refresh_tokens WHERE token_hash=?")
          .bind(parentHash)
          .first(),
      ).toEqual({ successor_hash: await sha256(successor.refresh_token), successor_sealed: null });

      const reuse = await oauthToken(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form({
            grant_type: "refresh_token",
            client_id: clientId,
            refresh_token: tokens.refresh_token,
            resource: RESOURCE,
          }),
        }),
        { ...env, AUDIT_ENABLED: "true" },
      );
      expect(reuse.status).toBe(400);
      expect(await liveGrants()).toBe(0);
      expect(
        await env.DB.prepare(
          "SELECT actor_type,actor_id,action,target_type,target_id,outcome,metadata_json FROM audit_events",
        ).all(),
      ).toMatchObject({
        results: [
          {
            actor_type: "system",
            actor_id: null,
            action: "oauth_grant.revoke",
            target_type: "user",
            target_id: (await env.DB.prepare("SELECT user_id FROM oauth_grants").first<{ user_id: string }>())!.user_id,
            outcome: "failure",
            metadata_json: JSON.stringify({ reason: "refresh_reuse" }),
          },
        ],
      });
      expect(
        await mcpAccess(new Request(RESOURCE, { headers: { authorization: `Bearer ${successor.access_token}` } }), env),
      ).toBeNull();
    });

    it("keeps a sealed successor through pruning while it is inside the window", async () => {
      const { clientId, tokens } = await connected();
      expect((await refreshWith(clientId, tokens.refresh_token)).status).toBe(200);
      await pruneOAuthSecurityRecords(env);
      expect((await refreshWith(clientId, tokens.refresh_token)).status).toBe(200);
      expect(await liveGrants()).toBe(1);
    });

    it("lets a concurrent refresh of the same token receive the winning pair", async () => {
      const { clientId, tokens } = await connected();
      let winner: TokenPair | undefined;
      const bindings = afterDatabaseRead("SELECT refresh.grant_id", async () => {
        const response = await refreshWith(clientId, tokens.refresh_token);
        expect(response.status).toBe(200);
        winner = await response.json<TokenPair>();
      });
      const response = await oauthToken(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form({
            grant_type: "refresh_token",
            client_id: clientId,
            refresh_token: tokens.refresh_token,
            resource: RESOURCE,
          }),
        }),
        bindings,
      );
      expect(response.status).toBe(200);
      const loser = await response.json<TokenPair>();
      expect(winner).toBeDefined();
      expect(loser.access_token).toBe(winner!.access_token);
      expect(loser.refresh_token).toBe(winner!.refresh_token);
      expect(await liveGrants()).toBe(1);
      expect(
        await mcpAccess(new Request(RESOURCE, { headers: { authorization: `Bearer ${loser.access_token}` } }), env),
      ).not.toBeNull();
    });

    it("does not replay to a different client", async () => {
      const { clientId, tokens } = await connected();
      expect((await refreshWith(clientId, tokens.refresh_token)).status).toBe(200);
      const otherClient = await register();
      expect((await refreshWith(otherClient, tokens.refresh_token)).status).toBe(400);
      expect(await liveGrants()).toBe(1);
    });
  });

  it("accepts live public and native comment IDs, including nested blocks, and replays after deletion", async () => {
    const connection = await connect(await bootstrap());
    const blocks = await seedCommentBlocks(connection);
    const responses = [];
    for (const id of [blocks.alias, blocks.nativeId, blocks.nestedId]) {
      const response = await toolCall(connection.token, "create_comment", {
        page_id: connection.page.id,
        body: "Valid comment",
        block_id: id,
        operation_id: `comment:${id}`,
      });
      expect(response.result.isError).not.toBe(true);
      responses.push(response);
    }
    const blockedEdit = await toolCall(connection.token, "update_page", {
      page_id: connection.page.id,
      operation_id: "protect-native-comment",
      command: { type: "replace_content", replace_content: { new_str: "Replacement", allow_deleting_content: true } },
    });
    expect(blockedEdit.result.isError).toBe(true);
    expect(JSON.stringify(blockedEdit)).toContain("comments or comment anchors");
    expect(
      (
        await blocks.room.fetch(
          new Request("https://document.internal/api-mutate", {
            method: "POST",
            headers: { "x-notes-internal": env.BETTER_AUTH_SECRET, "content-type": "application/json" },
            body: JSON.stringify({
              actorId: connection.user.id,
              operations: [{ type: "delete_block", internalId: blocks.nativeId }],
            }),
          }),
        )
      ).status,
    ).toBe(200);
    expect(
      await toolCall(connection.token, "create_comment", {
        page_id: connection.page.id,
        body: "Valid comment",
        block_id: blocks.alias,
        operation_id: `comment:${blocks.alias}`,
      }),
    ).toEqual(responses[0]);
    const rejected = await toolCall(connection.token, "create_comment", {
      page_id: connection.page.id,
      body: "Deleted target",
      block_id: blocks.alias,
      operation_id: "deleted-target",
    });
    expect(rejected.result.structuredContent?.error.code).toBe("block_not_found");
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM comment_threads").first()).toEqual({ count: 3 });
    expect(
      await env.DB.prepare(
        "SELECT COUNT(*) count FROM oauth_operation_receipts WHERE tool_name='create_comment'",
      ).first(),
    ).toEqual({ count: 3 });
  });

  it("rejects a foreign public ID even when it matches a live native ID and ignores poisoned protection IDs", async () => {
    const connection = await connect(await bootstrap());
    const blocks = await seedCommentBlocks(connection);
    await env.DB.prepare(`INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,created_at,updated_at)
      SELECT 'foreign-page',workspace_id,space_id,kind,'z9','Other page',created_by,created_at,updated_at FROM pages WHERE id=?`)
      .bind(connection.page.id)
      .run();
    await env.DB.prepare(`INSERT INTO api_blocks(id,page_id,internal_id,content_hash,created_at,updated_at)
      VALUES (?,'foreign-page','foreign-native','hash',1,1)`)
      .bind(blocks.nativeId)
      .run();
    const rejected = await toolCall(connection.token, "create_comment", {
      page_id: connection.page.id,
      body: "Foreign target",
      block_id: blocks.nativeId,
      operation_id: "foreign-target",
    });
    expect(rejected.result.structuredContent?.error.code).toBe("block_not_found");
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM comment_threads").first()).toEqual({ count: 0 });
    for (const id of [blocks.alias, blocks.nestedId, blocks.nativeId, "unmatched-raw-id"]) {
      await env.DB.prepare(`INSERT INTO comment_threads(id,workspace_id,space_id,page_id,created_by,block_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,1,1)`)
        .bind(
          crypto.randomUUID(),
          connection.workspace.id,
          connection.page.spaceId,
          connection.page.id,
          connection.user.id,
          id,
        )
        .run();
    }
    // Native nested IDs remain valid even when the derived API index is missing.
    await env.DB.prepare("DELETE FROM api_blocks WHERE page_id=? AND internal_id=?")
      .bind(connection.page.id, blocks.nestedId)
      .run();
    expect(await protectedCommentBlockIds(env, connection.page.id, blocks.snapshot.document)).toEqual(
      new Set([blocks.nativeId, blocks.nestedId]),
    );
    await env.DB.prepare("UPDATE api_blocks SET deleted_at=1 WHERE id=?").bind(blocks.alias).run();
    expect(await protectedCommentBlockIds(env, connection.page.id, blocks.snapshot.document)).toEqual(
      new Set([blocks.nativeId, blocks.nestedId]),
    );
    await env.DB.prepare("DELETE FROM comment_threads WHERE page_id=?").bind(connection.page.id).run();
    await env.DB.prepare(`INSERT INTO comment_threads(id,workspace_id,space_id,page_id,created_by,block_id,created_at,updated_at)
      VALUES ('poisoned',?,?,?,?,?,1,1)`)
      .bind(connection.workspace.id, connection.page.spaceId, connection.page.id, connection.user.id, blocks.nativeId)
      .run();
    const edited = await toolCall(connection.token, "update_page", {
      page_id: connection.page.id,
      operation_id: "ignore-foreign-comment",
      command: { type: "replace_content", replace_content: { new_str: "Replacement", allow_deleting_content: true } },
    });
    expect(edited.result.isError).not.toBe(true);
  });

  it("keeps live public comment targets usable and protected when their derived index is stale", async () => {
    const connection = await connect(await bootstrap());
    const blocks = await seedCommentBlocks(connection);
    await env.DB.prepare("UPDATE api_blocks SET deleted_at=1 WHERE id=?").bind(blocks.alias).run();
    const commented = await toolCall(connection.token, "create_comment", {
      page_id: connection.page.id,
      block_id: blocks.alias,
      body: "Live target",
      operation_id: "stale-index-comment",
    });
    expect(commented.result.isError).not.toBe(true);
    expect(await protectedCommentBlockIds(env, connection.page.id, blocks.snapshot.document)).toEqual(
      new Set([blocks.nativeId]),
    );
    const edited = await toolCall(connection.token, "update_page", {
      page_id: connection.page.id,
      operation_id: "stale-index-edit",
      command: { type: "replace_content", replace_content: { new_str: "Replacement", allow_deleting_content: true } },
    });
    expect(edited.result.isError).toBe(true);
    expect(JSON.stringify(edited)).toContain("comments or comment anchors");
  });

  it("rejects consent when its browser session is signed out during client resolution", async () => {
    const cookie = await bootstrap();
    const clientId = await register();
    const bindings = afterDatabaseRead(
      "SELECT client_id,name,redirect_uris_json,metadata_url,updated_at FROM oauth_clients WHERE client_id=?",
      async () => {
        const signout = await SELF.fetch(`${ORIGIN}/api/auth/sign-out`, {
          method: "POST",
          headers: { cookie, origin: ORIGIN },
        });
        expect(signout.status).toBe(200);
      },
    );
    const response = await authorizeOAuthPost(
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: `${authorizationParams(clientId)}&decision=approve`,
      }),
      bindings,
    );
    expect(new URL(response.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM oauth_authorization_codes").first()).toEqual({ count: 0 });
  });

  it("lets only one concurrent exchange consume a code and leaves the winning grant usable", async () => {
    const issued = await issueCode(await bootstrap());
    const responses = await Promise.all([exchangeTokens(issued.tokenRequest), exchangeTokens(issued.tokenRequest)]);
    expect(responses.map((response) => response.status).sort((left, right) => left - right)).toEqual([200, 400]);
    const tokens = await responses.find((response) => response.status === 200)!.json<{ access_token: string }>();
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM oauth_grants").first()).toEqual({ count: 1 });
    expect(
      await mcpAccess(new Request(RESOURCE, { headers: { authorization: `Bearer ${tokens.access_token}` } }), env),
    ).not.toBeNull();
  });

  it.each([
    "SELECT mcp_enabled,mcp_generation",
    "SELECT client_id,name,redirect_uris_json,metadata_url,updated_at FROM oauth_clients WHERE client_id=?",
  ])("rejects consent already in progress across a disable and re-enable cycle during %s", async (query) => {
    const cookie = await bootstrap();
    const clientId = await register();
    const bindings = afterDatabaseRead(query, async () => {
      expect((await toggleMcp(cookie, false)).status).toBe(200);
      expect((await toggleMcp(cookie, true)).status).toBe(200);
    });
    const response = await authorizeOAuthPost(
      new Request(`${ORIGIN}/oauth/authorize`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: `${authorizationParams(clientId)}&decision=approve`,
      }),
      bindings,
    );
    expect(new URL(response.headers.get("location")!).searchParams.get("error")).toBe("access_denied");
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM oauth_authorization_codes").first()).toEqual({ count: 0 });
  });

  it.each(["authorization_code", "refresh_token"])(
    "rejects an in-flight %s exchange after disabling and re-enabling MCP",
    async (grantType) => {
      const cookie = await bootstrap();
      const issued = await issueCode(cookie);
      let values: Record<string, string> = issued.tokenRequest;
      if (grantType === "refresh_token") {
        const tokens = await (await exchangeTokens(issued.tokenRequest)).json<{ refresh_token: string }>();
        values = {
          grant_type: grantType,
          client_id: issued.clientId,
          refresh_token: tokens.refresh_token,
          resource: RESOURCE,
        };
      }
      const bindings = afterDatabaseRead(
        grantType === "authorization_code" ? "SELECT 1 valid FROM workspace_members member" : "SELECT refresh.grant_id",
        async () => {
          expect((await toggleMcp(cookie, false)).status).toBe(200);
          expect((await toggleMcp(cookie, true)).status).toBe(200);
        },
      );
      const response = await oauthToken(
        new Request(`${ORIGIN}/oauth/token`, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form(values),
        }),
        bindings,
      );
      expect(response.status).toBe(400);
      expect((await response.json<{ error_description: string }>()).error_description).toBe(
        grantType === "refresh_token"
          ? "The refresh token is no longer valid."
          : "The authorization code is invalid or already used.",
      );

      expect(await env.DB.prepare("SELECT COUNT(*) count FROM oauth_grants WHERE revoked_at IS NULL").first()).toEqual({
        count: 0,
      });
      expect(await env.DB.prepare("SELECT COUNT(*) count FROM oauth_access_tokens").first()).toEqual({
        count: grantType === "refresh_token" ? 1 : 0,
      });
    },
  );

  it("revokes all workspace members' grants atomically without changing other workspaces or previous revocation times", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    const issued = await issueCode(cookie);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES ('other-member','Member','member@example.test',1,1)",
      ),
      env.DB.prepare("INSERT INTO workspace_members VALUES (?, 'other-member','editor',1)").bind(
        connection.workspace.id,
      ),
      env.DB.prepare("INSERT INTO workspaces(id,name,created_at,mcp_enabled) VALUES ('other-workspace','Other',1,1)"),
      env.DB.prepare(`INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at,revoked_at)
        SELECT 'other-member-grant',client_id,'other-member',workspace_id,scopes,security_generation,created_at,NULL FROM oauth_grants WHERE id=?`).bind(
        connection.grantId,
      ),
      env.DB.prepare(`INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at,revoked_at)
        SELECT 'other-workspace-grant',client_id,user_id,'other-workspace',scopes,security_generation,created_at,NULL FROM oauth_grants WHERE id=?`).bind(
        connection.grantId,
      ),
      env.DB.prepare(`INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at,revoked_at)
        SELECT 'already-revoked',client_id,user_id,workspace_id,scopes,security_generation,created_at,123 FROM oauth_grants WHERE id=?`).bind(
        connection.grantId,
      ),
    ]);
    await env.DB.prepare(
      "CREATE TRIGGER reject_test_disable BEFORE UPDATE ON oauth_grants BEGIN SELECT RAISE(ABORT,'Injected disable failure'); END",
    ).run();
    expect((await toggleMcp(cookie, false)).status).toBe(500);
    expect(
      await env.DB.prepare("SELECT mcp_enabled,mcp_generation FROM workspaces WHERE id=?")
        .bind(connection.workspace.id)
        .first(),
    ).toEqual({ mcp_enabled: 1, mcp_generation: 0 });
    expect(
      await env.DB.prepare("SELECT consumed_at FROM oauth_authorization_codes WHERE code_hash=?")
        .bind(issued.codeHash)
        .first(),
    ).toEqual({ consumed_at: null });
    await env.DB.prepare("DROP TRIGGER reject_test_disable").run();
    expect((await toggleMcp(cookie, true)).status).toBe(200);
    expect(
      await env.DB.prepare("SELECT revoked_at FROM oauth_grants WHERE id=?").bind(connection.grantId).first(),
    ).toEqual({ revoked_at: null });
    expect((await toggleMcp(cookie, false)).status).toBe(200);
    const rows = (
      await env.DB.prepare("SELECT id,revoked_at FROM oauth_grants ORDER BY id").all<{
        id: string;
        revoked_at: number | null;
      }>()
    ).results;
    expect(rows.find((row) => row.id === "other-workspace-grant")?.revoked_at).toBeNull();
    expect(rows.find((row) => row.id === "already-revoked")?.revoked_at).toBe(123);
    for (const id of [connection.grantId, "other-member-grant"])
      expect(rows.find((row) => row.id === id)?.revoked_at).toBeGreaterThan(123);
    expect(
      await env.DB.prepare("SELECT COUNT(*) count FROM oauth_authorization_codes WHERE code_hash=?")
        .bind(issued.codeHash)
        .first(),
    ).toEqual({ count: 0 });
  });

  it("rejects malformed registrations before spending the shared client budget", async () => {
    for (const [contentType, body, status] of [
      ["text/plain", "{}", 415],
      ["application/json", "{", 400],
      ["application/json", "[]", 400],
      ["application/json", JSON.stringify({ redirect_uris: ["http://192.168.1.1/callback"] }), 400],
    ] as const) {
      const response = await SELF.fetch(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": contentType },
        body,
      });
      expect(response.status).toBe(status);
    }
    expect(
      await env.DB.prepare("SELECT count FROM rateLimit WHERE key='oauth-client-registrations'").first(),
    ).toBeNull();
    await register();
    expect(await env.DB.prepare("SELECT count FROM rateLimit WHERE key='oauth-client-registrations'").first()).toEqual({
      count: 1,
    });
  });

  it("reports the remaining authorization and registration rate windows", async () => {
    const request = new Request(`${ORIGIN}/oauth/authorize`);
    const sourceKey = `oauth-authorize:${await sourceRateLimitKey(request)}`;
    const nextWindow = (Math.floor(Date.now() / 60_000) + 1) * 60_000;
    await exhaustRate(sourceKey, 30);
    await exhaustRate("oauth-client-registrations", 100);
    await env.DB.prepare("UPDATE rateLimit SET lastRequest=?").bind(nextWindow).run();
    const source = await SELF.fetch(`${ORIGIN}/oauth/authorize?${authorizationParams("not-registered")}`);
    const registration = await SELF.fetch(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://127.0.0.1:3800/callback"] }),
    });
    // A future recorded window cannot be reopened by a lagging request.
    // Its retry time exceeds the old hard-coded 60 seconds.
    for (const response of [source, registration]) {
      expect(response.status).toBe(429);
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(60);
      expect(Number(response.headers.get("retry-after"))).toBeLessThanOrEqual(120);
    }
  });

  it("touches registered client activity only when the previous activity is old", async () => {
    const clientId = await register();
    const initial = (await env.DB.prepare("SELECT updated_at FROM oauth_clients WHERE client_id=?")
      .bind(clientId)
      .first<{ updated_at: number }>())!;
    const params = authorizationParams(clientId);
    expect((await authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${params}`), env)).status).toBe(302);
    expect(
      await env.DB.prepare("SELECT updated_at FROM oauth_clients WHERE client_id=?").bind(clientId).first(),
    ).toEqual(initial);
    await env.DB.prepare("UPDATE oauth_clients SET updated_at=? WHERE client_id=?")
      .bind(Date.now() - 2 * 60 * 60_000, clientId)
      .run();
    expect((await authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${params}`), env)).status).toBe(302);
    const touched = (await env.DB.prepare("SELECT updated_at FROM oauth_clients WHERE client_id=?")
      .bind(clientId)
      .first<{ updated_at: number }>())!;
    expect(touched.updated_at).toBeGreaterThan(initial.updated_at - 60_000);
    expect((await authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${params}`), env)).status).toBe(302);
    expect(
      await env.DB.prepare("SELECT updated_at FROM oauth_clients WHERE client_id=?").bind(clientId).first(),
    ).toEqual(touched);
  });

  it("shares an installation limit across anonymous metadata fetches and registrations", async () => {
    await exhaustRate("oauth-client-registrations", 100);
    const fetcher = vi.fn(async (input: URL | string) =>
      Response.json({ client_id: String(input), redirect_uris: ["http://127.0.0.1:3800/callback"] }),
    );
    vi.stubGlobal("fetch", fetcher);
    await expect(
      authorizeOAuthGet(
        new Request(`${ORIGIN}/oauth/authorize?${authorizationParams("https://client.public.org/client.json")}`),
        env,
      ),
    ).rejects.toMatchObject({ status: 429 });
    const response = await registerOAuthClient(
      new Request(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ redirect_uris: ["https://client.public.org/callback"] }),
      }),
      env,
    );
    expect(response.status).toBe(429);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM oauth_clients").first()).toEqual({ count: 0 });
  });

  it("shares the source authorization budget across GET and POST before metadata resolution", async () => {
    const request = new Request(`${ORIGIN}/oauth/authorize`);
    await exhaustRate(`oauth-authorize:${await sourceRateLimitKey(request)}`, 30);
    const fetcher = vi.fn();
    vi.stubGlobal("fetch", fetcher);
    const params = authorizationParams("https://client.public.org/client.json");
    for (const input of [
      new Request(`${ORIGIN}/oauth/authorize?${params}`),
      new Request(request, {
        method: "POST",
        headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
        body: `${params}&decision=approve`,
      }),
    ])
      await expect(
        input.method === "POST" ? authorizeOAuthPost(input, env) : authorizeOAuthGet(input, env),
      ).rejects.toMatchObject({ status: 429 });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it("admits only one new client at capacity and permits existing metadata refreshes", async () => {
    const clientId = "https://client.public.org/client.json";
    const uris = JSON.stringify(["http://127.0.0.1:3800/callback"]);
    await env.DB.prepare(`INSERT INTO oauth_clients(client_id,name,redirect_uris_json,metadata_url,created_at,updated_at)
      WITH RECURSIVE counter(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM counter WHERE value<998)
      SELECT 'client-'||value,'Client',?,NULL,0,0 FROM counter`)
      .bind(uris)
      .run();
    await env.DB.prepare("INSERT INTO oauth_clients VALUES (?,'Metadata client',?,?,0,0)")
      .bind(clientId, uris, clientId)
      .run();
    const requests = [1, 2].map((value) =>
      registerOAuthClient(
        new Request(`${ORIGIN}/oauth/register`, {
          method: "POST",
          headers: { "content-type": "application/json", "cf-connecting-ip": `192.0.2.${value}` },
          body: JSON.stringify({ redirect_uris: ["https://client.public.org/callback"] }),
        }),
        env,
      ),
    );
    expect(
      (await Promise.all(requests)).map((response) => response.status).sort((left, right) => left - right),
    ).toEqual([201, 503]);
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM oauth_clients").first()).toEqual({ count: 1000 });
    const fetcher = vi.fn(async () => Response.json({ client_id: clientId, redirect_uris: JSON.parse(uris) }));
    vi.stubGlobal("fetch", fetcher);
    expect(
      (await authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${authorizationParams(clientId)}`), env)).status,
    ).toBe(302);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await expect(
      authorizeOAuthGet(
        new Request(`${ORIGIN}/oauth/authorize?${authorizationParams("https://new.public.org/client.json")}`),
        env,
      ),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "refreshes known metadata without spending an exhausted registration budget (at capacity: %s)",
    async (atCapacity) => {
      const clientId = "https://client.public.org/client.json";
      const uris = JSON.stringify(["http://127.0.0.1:3800/callback"]);
      await env.DB.prepare("INSERT INTO oauth_clients VALUES (?,'Metadata client',?,?,0,0)")
        .bind(clientId, uris, clientId)
        .run();
      if (atCapacity)
        await env.DB.prepare(`INSERT INTO oauth_clients(client_id,name,redirect_uris_json,metadata_url,created_at,updated_at)
        WITH RECURSIVE counter(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM counter WHERE value<999)
        SELECT 'client-'||value,'Client',?,NULL,0,0 FROM counter`)
          .bind(uris)
          .run();
      await exhaustRate("oauth-client-registrations", 100);
      const fetcher = vi.fn(async () => Response.json({ client_id: clientId, redirect_uris: JSON.parse(uris) }));
      vi.stubGlobal("fetch", fetcher);
      const request = new Request(`${ORIGIN}/oauth/authorize?${authorizationParams(clientId)}`);
      expect((await authorizeOAuthGet(request, env)).status).toBe(302);
      expect((await authorizeOAuthGet(request, env)).status).toBe(302);
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(
        await env.DB.prepare("SELECT count FROM rateLimit WHERE key='oauth-client-registrations'").first(),
      ).toEqual({ count: 100 });
      await expect(
        authorizeOAuthGet(
          new Request(`${ORIGIN}/oauth/authorize?${authorizationParams("https://new.public.org/client.json")}`),
          env,
        ),
      ).rejects.toMatchObject({ status: 429 });
      expect(fetcher).toHaveBeenCalledTimes(1);
    },
  );

  it("caches validated metadata across sign-in and consent, then refreshes it", async () => {
    const cookie = await bootstrap();
    const clientId = "https://client.public.org/client.json";
    let redirect = "http://127.0.0.1/callback";
    const fetcher = vi.fn(async () =>
      Response.json({
        client_id: clientId,
        client_name: "Metadata client",
        redirect_uris: [redirect],
      }),
    );
    vi.stubGlobal("fetch", fetcher);
    const params = authorizationParams(clientId, "http://127.0.0.1:53211/callback");
    expect((await authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${params}`), env)).status).toBe(302);
    expect(
      (await authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${params}`, { headers: { cookie } }), env))
        .status,
    ).toBe(200);
    expect(
      (
        await authorizeOAuthPost(
          new Request(`${ORIGIN}/oauth/authorize`, {
            method: "POST",
            headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
            body: `${params}&decision=deny`,
          }),
          env,
        )
      ).status,
    ).toBe(302);
    expect(fetcher).toHaveBeenCalledTimes(1);
    await env.DB.prepare("UPDATE oauth_clients SET updated_at=? WHERE client_id=?")
      .bind(Date.now() - 6 * 60_000, clientId)
      .run();
    redirect = "http://127.0.0.1/new-callback";
    await expect(
      authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${params}`, { headers: { cookie } }), env),
    ).rejects.toMatchObject({ status: 400 });
    expect(
      (
        await authorizeOAuthGet(
          new Request(
            `${ORIGIN}/oauth/authorize?${authorizationParams(clientId, "http://127.0.0.1:53211/new-callback")}`,
            { headers: { cookie } },
          ),
          env,
        )
      ).status,
    ).toBe(200);
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["http://127.0.0.1/callback", "http://127.0.0.1:53211/callback", 200],
    ["http://[::1]/callback", "http://[::1]:53211/callback", 200],
    ["http://localhost:3800/callback", "http://localhost:53211/callback", 400],
    ["http://127.0.0.1/callback", "http://127.0.0.1:53211/other", 400],
    ["http://127.0.0.1/callback?q=one", "http://127.0.0.1:53211/callback?q=two", 400],
    ["http://127.0.0.1/callback", "http://127.0.0.1:99999/callback", 400],
    ["https://client.public.org/callback", "https://client.public.org:53211/callback", 400],
  ])("binds redirect components except loopback IP ports: %s → %s", async (registered, requested, status) => {
    const cookie = await bootstrap();
    const clientId = await register([registered]);
    const consent = await SELF.fetch(`${ORIGIN}/oauth/authorize?${authorizationParams(clientId, requested)}`, {
      headers: { cookie },
      redirect: "manual",
    });
    expect(consent.status).toBe(status);
  });

  it.each(["private redirect", "mismatched identity", "oversized metadata", "redirect limit"])(
    "rejects unsafe CIMD %s without caching it",
    async (scenario) => {
      const clientId = "https://client.public.org/client.json";
      const fetcher = vi.fn(async () =>
        scenario === "private redirect"
          ? new Response(null, { status: 302, headers: { location: "https://127.0.0.1/internal" } })
          : scenario === "redirect limit"
            ? new Response(null, { status: 302, headers: { location: "/again.json" } })
            : Response.json({
                client_id: scenario === "mismatched identity" ? "https://other.public.org/client.json" : clientId,
                redirect_uris: ["http://127.0.0.1/callback"],
                client_name: scenario === "oversized metadata" ? "x".repeat(33_000) : "Client",
              }),
      );
      vi.stubGlobal("fetch", fetcher);
      await expect(
        authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${authorizationParams(clientId)}`), env),
      ).rejects.toMatchObject({ status: 400 });
      expect(fetcher).toHaveBeenCalledTimes(scenario === "redirect limit" ? 4 : 1);
      expect(await env.DB.prepare("SELECT client_id FROM oauth_clients").first()).toBeNull();
    },
  );

  it("prunes abandoned clients and old grants while preserving codes, tokens, receipts and recently reused clients", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    const now = Date.now();
    const oldClient = now - 8 * 24 * 60 * 60_000;
    const oldGrant = now - 31 * 24 * 60 * 60_000;
    const ids = [
      "abandoned",
      "live-code",
      "consumed-code",
      "reused",
      "receipt-client",
      "empty-client",
      "recent-revocation",
    ];
    const uris = JSON.stringify(["http://127.0.0.1:3800/callback"]);
    await env.DB.batch(
      ids.map((id) =>
        env.DB.prepare("INSERT INTO oauth_clients VALUES (?,'Client',?,NULL,?,?)").bind(id, uris, oldClient, oldClient),
      ),
    );
    for (const [clientId, consumed] of [
      ["live-code", null],
      ["consumed-code", now],
    ] as const) {
      await env.DB.prepare(`INSERT INTO oauth_authorization_codes(code_hash,client_id,user_id,workspace_id,redirect_uri,resource,scopes,code_challenge,security_generation,expires_at,consumed_at)
        SELECT ?,?,?,?,? ,?,'pages:read','challenge',generation,?,? FROM account_security WHERE user_id=?`)
        .bind(
          clientId,
          clientId,
          connection.user.id,
          connection.workspace.id,
          "http://127.0.0.1:3800/callback",
          RESOURCE,
          now + 60_000,
          consumed,
          connection.user.id,
        )
        .run();
    }
    await env.DB.batch([
      env.DB.prepare("UPDATE oauth_grants SET created_at=?,revoked_at=? WHERE id=?").bind(
        oldGrant,
        oldGrant,
        connection.grantId,
      ),
      env.DB.prepare("UPDATE oauth_clients SET updated_at=? WHERE client_id=?").bind(oldClient, connection.clientId),
      ...["receipt-client", "empty-client", "recent-revocation"].map((id) =>
        env.DB.prepare(`INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at,revoked_at)
        SELECT ?,?,?,?,'pages:read',generation,?,? FROM account_security WHERE user_id=?`).bind(
          id,
          id,
          connection.user.id,
          connection.workspace.id,
          oldGrant,
          id === "recent-revocation" ? now : oldGrant,
          connection.user.id,
        ),
      ),
      env.DB.prepare(
        "INSERT INTO oauth_operation_receipts VALUES ('receipt-client','retained','create_comment','hash','{}',?,?)",
      ).bind(oldGrant, now + 60_000),
    ]);
    expect(
      (await authorizeOAuthGet(new Request(`${ORIGIN}/oauth/authorize?${authorizationParams("reused")}`), env)).status,
    ).toBe(302);
    const before = await env.DB.prepare("SELECT COUNT(*) count FROM pages").first();
    await pruneOAuthSecurityRecords(env);
    const remaining = await env.DB.prepare("SELECT client_id FROM oauth_clients ORDER BY client_id").all<{
      client_id: string;
    }>();
    expect(remaining.results.map((row) => row.client_id).sort()).toEqual(
      [...ids.filter((id) => !["abandoned", "empty-client"].includes(id)), connection.clientId].sort(),
    );
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM pages").first()).toEqual(before);
    const migration = env.TEST_MIGRATIONS!.find((entry) => entry.name === "0064_oauth_cleanup_indexes.sql")!;
    for (const query of migration.queries) await env.DB.prepare(query).run();
    expect(
      await env.DB.prepare("SELECT operation_id FROM oauth_operation_receipts WHERE grant_id='receipt-client'").first(),
    ).toEqual({ operation_id: "retained" });
  });

  it("keeps active connections visible and paginates older connections through the member settings routes", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    const headers = { cookie, origin: ORIGIN };
    expect(await (await SELF.fetch(`${ORIGIN}/api/oauth/workspace`, { headers })).json()).toEqual({ enabled: true });
    await env.DB.prepare(`INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at,revoked_at)
      WITH RECURSIVE counter(value) AS (SELECT 1 UNION ALL SELECT value+1 FROM counter WHERE value<105)
      SELECT 'revoked-'||value,client_id,user_id,workspace_id,scopes,security_generation,created_at+value,created_at+value
      FROM counter CROSS JOIN oauth_grants WHERE id=?`)
      .bind(connection.grantId)
      .run();
    const first = await (
      await SELF.fetch(`${ORIGIN}/api/oauth/connections`, { headers })
    ).json<{ connections: Array<{ id: string }>; nextCursor: string | null }>();
    expect(first.connections).toHaveLength(100);
    expect(first.connections[0]!.id).toBe(connection.grantId);
    expect(first.nextCursor).not.toBeNull();
    const second = await (
      await SELF.fetch(`${ORIGIN}/api/oauth/connections?cursor=${first.nextCursor}`, { headers })
    ).json<typeof first>();
    expect(second.connections).toHaveLength(6);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.connections, ...second.connections].map((row) => row.id)).size).toBe(106);
    expect((await SELF.fetch(`${ORIGIN}/api/oauth/connections?cursor=invalid`, { headers })).status).toBe(400);
    expect(
      (
        await SELF.fetch(`${ORIGIN}/api/oauth/connections/${connection.grantId}`, {
          method: "DELETE",
          headers: { cookie, origin: "https://foreign.public.org" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await SELF.fetch(`${ORIGIN}/api/oauth/connections/${connection.grantId}`, { method: "DELETE", headers })).status,
    ).toBe(204);
    expect(
      await mcpAccess(new Request(RESOURCE, { headers: { authorization: `Bearer ${connection.token}` } }), env),
    ).toBeNull();
    const otherOwner = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES (?,'Other owner','other@example.test',1,1)",
      ).bind(otherOwner),
      env.DB.prepare("INSERT INTO workspace_members VALUES (?,?,'owner',1)").bind(connection.workspace.id, otherOwner),
      env.DB.prepare("UPDATE workspace_members SET role='viewer' WHERE user_id=?").bind(connection.user.id),
    ]);
    expect(
      (
        await SELF.fetch(`${ORIGIN}/api/oauth/workspace`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ enabled: false }),
        })
      ).status,
    ).toBe(403);
  });

  it("challenges rejected tokens with their grant's scopes so reconnecting keeps sidebar access", async () => {
    const cookie = await bootstrap();
    const sidebarScopes = "pages:read pages:write:sidebar";
    const issued = await issueCode(cookie, sidebarScopes);
    const { access_token: sidebar } = await (
      await exchangeTokens(issued.tokenRequest)
    ).json<{ access_token: string }>();
    const general = await connect(cookie);
    expect((await toggleMcp(cookie, false)).status).toBe(200);
    expect((await toggleMcp(cookie, true)).status).toBe(200);
    const rejection = async (name: string, authorization?: string) => {
      const response = await SELF.fetch(RESOURCE, {
        method: "POST",
        headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: {} } }),
      });
      expect(response.status).toBe(401);
      return response.headers.get("www-authenticate")!;
    };

    for (const name of ["update_page", "create_page", "search_pages"]) {
      const header = await rejection(name, `Bearer ${sidebar}`);
      expect(header).toContain(`scope="${sidebarScopes}"`);
      expect(header).toContain('error="invalid_token"');
    }
    expect(await rejection("update_page", `Bearer ${general.token}`)).toContain(
      'scope="pages:read pages:write comments:write"',
    );
    expect(await rejection("list_notifications", `Bearer ${sidebar}`)).toContain(`scope="${sidebarScopes}"`);
    await env.DB.prepare("UPDATE oauth_access_tokens SET expires_at=? WHERE token_hash=?")
      .bind(Date.now() - 1_000, await sha256(sidebar))
      .run();
    await pruneOAuthSecurityRecords(env);
    expect(
      await env.DB.prepare("SELECT token_hash FROM oauth_access_tokens WHERE token_hash=?")
        .bind(await sha256(sidebar))
        .first(),
    ).toBeNull();
    expect(
      (
        await SELF.fetch(RESOURCE, {
          method: "POST",
          headers: { authorization: `Bearer ${sidebar}`, "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        })
      ).status,
    ).toBe(401);
    const reconnectScope = (await rejection(PREPARE_SIDEBAR_SAVE, `Bearer ${sidebar}`)).match(/scope="([^"]+)"/)?.[1];
    expect(reconnectScope).toBe(sidebarScopes);
    const reissued = await issueCode(cookie, reconnectScope!);
    expect(await (await exchangeTokens(reissued.tokenRequest)).json()).toMatchObject({ scope: sidebarScopes });
    expect(await rejection(PREPARE_SIDEBAR_SAVE)).toContain(`scope="${sidebarScopes}"`);
    for (const authorization of ["Bearer malformed", `Bearer ${"x".repeat(40)}`, undefined]) {
      expect(await rejection("create_page", authorization)).toContain('scope="pages:read"');
      expect(await rejection("update_page", authorization)).toContain('scope="pages:read"');
    }
    await env.DB.prepare("UPDATE oauth_reconnect_hints SET expires_at=0").run();
    await pruneOAuthSecurityRecords(env);
    expect(await rejection("update_page", `Bearer ${sidebar}`)).toContain('scope="pages:read"');
    expect(await rejection("search_pages")).toContain('scope="pages:read"');
  });

  it("distinguishes rejected bearer tokens from missing credentials", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    await env.DB.prepare("UPDATE oauth_access_tokens SET expires_at=0 WHERE grant_id=?").bind(connection.grantId).run();
    for (const authorization of [undefined, "Basic abc", `Bearer ${connection.token}`, "Bearer malformed"]) {
      const response = await SELF.fetch(RESOURCE, {
        method: "POST",
        headers: { "content-type": "application/json", ...(authorization ? { authorization } : {}) },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      });
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")!.includes('error="invalid_token"')).toBe(
        authorization?.startsWith("Bearer") ?? false,
      );
    }
  });

  it.each([
    [422, "test_rejection", "invalid_mutation", false],
    [413, "test_rejection", "document_limit", false],
    [404, "block_not_found", "block_not_found", false],
    [410, "test_rejection", "page_not_found", false],
    [409, "revision_changed", "page_changed", false],
    [409, "This document is read-only.", "document_read_only", false],
    [409, "duplicate_date_token", "duplicate_date_token", false],
    [409, "idempotency_key_reused", "idempotency_key_reused", false],
    [409, "test_rejection", "mutation_conflict", false],
    [401, "test_rejection", "document_unavailable", true],
    [403, "test_rejection", "document_unavailable", true],
    [408, "test_rejection", "document_unavailable", true],
    [429, "test_rejection", "document_busy", true],
    [503, "test_rejection", "document_unavailable", true],
  ] as const)(
    "preserves the create and update failure class for DO %s %s",
    async (status, rejection, code, retryable) => {
      const cookie = await bootstrap();
      const connection = await connect(cookie);
      const args = {
        space_id: connection.page.spaceId,
        title: "Rejected page",
        markdown: "Content",
        operation_id: "rejected-create",
      };
      const created = await toolCall(connection.token, "create_page", args, failingMutations(status, rejection));
      expect(created.result).toMatchObject({ isError: true, structuredContent: { error: { code, retryable } } });
      const replay = await toolCall(connection.token, "create_page", args);
      expect(replay.result.isError ?? false).toBe(!retryable);
      expect(replay.result.structuredContent?.error).toEqual(retryable ? undefined : { code, retryable });
      const published = await toolCall(connection.token, "create_page", {
        ...args,
        title: "Update target",
        operation_id: "update-target",
      });
      const pageId = (JSON.parse(published.result.content[0]!.text) as { id: string }).id;
      const updated = await toolCall(
        connection.token,
        "update_page",
        {
          page_id: pageId,
          command: { type: "insert_content", insert_content: { content: "Another line", position: { type: "end" } } },
          operation_id: "rejected-update",
        },
        failingMutations(status, rejection),
      );
      expect(updated.result).toMatchObject({ isError: true, structuredContent: { error: { code, retryable } } });
      expect(await env.DB.prepare("SELECT id FROM pages WHERE id=?").bind(pageId).first()).toEqual({ id: pageId });
    },
  );

  it("serves stateless 2026 discovery and read tools with a member token", async () => {
    const cookie = await bootstrap();
    const clientId = await register();
    const me = await (
      await SELF.fetch(`${ORIGIN}/api/me`, { headers: { cookie, origin: ORIGIN } })
    ).json<{ user: { id: string }; workspace: { id: string } }>();
    const grantId = crypto.randomUUID();
    const token = "m".repeat(64);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at)
         SELECT ?,?,?,?,?,generation,? FROM account_security WHERE user_id=?`,
      ).bind(
        grantId,
        clientId,
        me.user.id,
        me.workspace.id,
        "pages:read pages:write comments:write",
        Date.now(),
        me.user.id,
      ),
      env.DB.prepare("INSERT INTO oauth_access_tokens(token_hash,grant_id,resource,expires_at) VALUES(?,?,?,?)").bind(
        hash,
        grantId,
        RESOURCE,
        Date.now() + 60_000,
      ),
    ]);
    const call = (method: string, params: Record<string, unknown> = {}) =>
      SELF.fetch(RESOURCE, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          accept: "application/json",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": method,
          ...(method === "tools/call" ? { "mcp-name": String(params.name) } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method,
          params: {
            ...params,
            _meta: {
              "io.modelcontextprotocol/protocolVersion": "2026-07-28",
              "io.modelcontextprotocol/clientCapabilities": {},
            },
          },
        }),
      });
    const discovery = await call("server/discover");
    expect(discovery.status).toBe(200);
    const listed = await call("tools/list");
    expect(listed.status).toBe(200);
    expect(JSON.stringify(await listed.json())).toContain("search_pages");
    const searched = await call("tools/call", { name: "search_pages", arguments: { query: "Welcome" } });
    expect(searched.status).toBe(200);
    expect(JSON.stringify(await searched.json())).toContain("pages");
    const tree = await (
      await SELF.fetch(`${ORIGIN}/api/pages/tree`, { headers: { cookie, origin: ORIGIN } })
    ).json<{ pages: Array<{ id: string; spaceId: string }> }>();
    const commentArgs = {
      page_id: tree.pages[0]!.id,
      body: "MCP comment",
      operation_id: "same-comment",
    };
    const comment = await call("tools/call", { name: "create_comment", arguments: commentArgs });
    expect(comment.status).toBe(200);
    const firstComment = await comment.json();
    expect(JSON.stringify(firstComment)).toContain("threadId");
    const replay = await call("tools/call", { name: "create_comment", arguments: commentArgs });
    expect(await replay.json()).toEqual(firstComment);
    const threads = await env.DB.prepare("SELECT COUNT(*) count FROM comment_threads WHERE page_id=?")
      .bind(commentArgs.page_id)
      .first<{ count: number }>();
    expect(threads?.count).toBe(1);
    const savedComment = await env.DB.prepare(
      "SELECT body_json FROM comments WHERE thread_id IN (SELECT id FROM comment_threads WHERE page_id=?)",
    )
      .bind(commentArgs.page_id)
      .first<{ body_json: string }>();
    expect(JSON.parse(savedComment!.body_json)).toMatchObject([
      { type: "paragraph", content: [{ type: "text", text: "MCP comment" }] },
    ]);
    const createArgs = {
      space_id: tree.pages[0]!.spaceId,
      title: "MCP created page",
      markdown: "A **created** document.\n",
      operation_id: "same-page",
    };
    const created = await call("tools/call", { name: "create_page", arguments: createArgs });
    expect(created.status).toBe(200);
    const firstCreate = await created.json();
    expect(JSON.stringify(firstCreate)).toContain("MCP created page");
    const retriedCreate = await call("tools/call", { name: "create_page", arguments: createArgs });
    expect(await retriedCreate.json()).toEqual(firstCreate);
    const createdRows = await env.DB.prepare("SELECT id FROM pages WHERE workspace_id=? AND title=?")
      .bind(me.workspace.id, createArgs.title)
      .all<{ id: string }>();
    expect(createdRows.results).toHaveLength(1);
    const createdPageId = createdRows.results[0]!.id;
    const indexed = await env.DB.prepare("SELECT body FROM page_search_v2 WHERE page_id=?")
      .bind(createdPageId)
      .first<{ body: string }>();
    expect(indexed?.body).toContain("created");
    const updateArgs = {
      page_id: createdPageId,
      command: { type: "insert_content", insert_content: { content: "Another line", position: { type: "end" } } },
      operation_id: "same-update",
    };
    const updated = await call("tools/call", { name: "update_page", arguments: updateArgs });
    expect(updated.status).toBe(200);
    const firstUpdate = await updated.json();
    expect(JSON.stringify(firstUpdate)).toContain("revision");
    const retriedUpdate = await call("tools/call", { name: "update_page", arguments: updateArgs });
    expect(await retriedUpdate.json()).toEqual(firstUpdate);
    const fetched = await call("tools/call", {
      name: "fetch_page",
      arguments: { page_id: createdPageId },
    });
    const fetchedResult = await fetched.json<{
      result: { content: Array<{ text: string }>; structuredContent: unknown };
    }>();
    expect(fetchedResult.result.structuredContent).toEqual(JSON.parse(fetchedResult.result.content[0]!.text));
    const content = fetchedResult.result.content[0]!.text;
    expect(content).toContain("created");
    expect(content).toContain("Another line");
    expect(content.match(/Another line/g)).toHaveLength(1);
    const replacementOwner = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES (?,'Other owner','other@example.test',1,1)",
      ).bind(replacementOwner),
      env.DB.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES (?,?,'owner',1)").bind(
        me.workspace.id,
        replacementOwner,
      ),
    ]);
    await env.DB.prepare("UPDATE workspace_members SET role='viewer' WHERE workspace_id=? AND user_id=?")
      .bind(me.workspace.id, me.user.id)
      .run();
    const deniedEdit = await call("tools/call", {
      name: "update_page",
      arguments: { ...updateArgs, operation_id: "viewer-update" },
    });
    expect(JSON.stringify(await deniedEdit.json())).toContain("read-only");
    const legacy = await SELF.fetch(RESOURCE, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "initialize", params: {} }),
    });
    expect(legacy.status).not.toBe(200);
    await env.DB.prepare("UPDATE oauth_grants SET revoked_at=? WHERE id=?").bind(Date.now(), grantId).run();
    const revoked = await call("tools/call", { name: "fetch_page", arguments: { page_id: createdPageId } });
    expect(revoked.status).toBe(401);
  });

  it("advertises this host as a protected resource and an authorization server", async () => {
    const resource = await SELF.fetch(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
    const authorization = await SELF.fetch(`${ORIGIN}/.well-known/oauth-authorization-server`);
    expect(resource.status).toBe(200);
    expect(await resource.json()).toMatchObject({
      resource: RESOURCE,
      authorization_servers: [ORIGIN],
      scopes_supported: ["pages:read"],
    });
    expect(await authorization.json()).toMatchObject({
      issuer: ORIGIN,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
      scopes_supported: [
        "pages:read",
        "pages:write",
        "pages:write:sidebar",
        "pages:propose",
        "comments:write",
        "notifications:read",
        "notifications:write",
      ],
    });
  });

  it("requires registered redirects, exact audience, PKCE, and one-use authorization codes", async () => {
    const cookie = await bootstrap();
    const clientId = await register();
    const verifier = "v".repeat(43);
    const params = {
      response_type: "code",
      client_id: clientId,
      redirect_uri: "http://127.0.0.1:53211/callback",
      resource: RESOURCE,
      scope: "pages:read pages:write",
      state: "opaque-client-state",
      code_challenge: await challenge(verifier),
      code_challenge_method: "S256",
    };
    const consent = await SELF.fetch(`${ORIGIN}/oauth/authorize?${form(params)}`, { headers: { cookie } });
    expect(consent.status).toBe(200);
    expect(consent.headers.get("content-security-policy")).toContain("form-action 'self' http://127.0.0.1:53211");
    const consentHtml = await consent.text();
    expect(consentHtml).toContain("Test MCP client");
    expect(consentHtml).toContain(
      "<li>Create and edit documents, including replacing their content, from conversations and apps (<code>pages:write</code>)</li>",
    );
    const injectedDecision = await SELF.fetch(`${ORIGIN}/oauth/authorize?${form({ ...params, decision: "deny" })}`, {
      headers: { cookie },
    });
    expect(await injectedDecision.text()).not.toContain('type="hidden" name="decision"');
    const signedOut = await SELF.fetch(`${ORIGIN}/oauth/authorize?${form(params)}`, { redirect: "manual" });
    expect(signedOut.status).toBe(302);
    expect(new URL(signedOut.headers.get("location")!).searchParams.get("oauthAuthorize")).toContain(
      "/oauth/authorize?",
    );
    const badRedirect = await SELF.fetch(
      `${ORIGIN}/oauth/authorize?${form({ ...params, redirect_uri: "https://evil.example/callback" })}`,
      { headers: { cookie }, redirect: "manual" },
    );
    expect(badRedirect.status).toBe(400);
    for (const [changes, expectedError] of [
      [{ resource: `${ORIGIN}/other` }, "invalid_target"],
      [{ scope: "" }, "invalid_scope"],
      [{ code_challenge: "short" }, "invalid_request"],
    ] as const) {
      const rejected = await SELF.fetch(`${ORIGIN}/oauth/authorize?${form({ ...params, ...changes })}`, {
        headers: { cookie },
        redirect: "manual",
      });
      expect(rejected.status).toBe(302);
      const location = new URL(rejected.headers.get("location")!);
      expect(location.origin).toBe("http://127.0.0.1:53211");
      expect(location.searchParams.get("error")).toBe(expectedError);
      expect(location.searchParams.get("state")).toBe(params.state);
    }
    const deny = await SELF.fetch(`${ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...params, decision: "deny" }),
      redirect: "manual",
    });
    expect(deny.status).toBe(302);
    const denial = new URL(deny.headers.get("location")!);
    expect(denial.searchParams.get("error")).toBe("access_denied");
    expect(denial.searchParams.get("state")).toBe(params.state);
    expect(denial.searchParams.get("iss")).toBe(ORIGIN);
    const invalidDecision = await SELF.fetch(`${ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...params, decision: "other" }),
      redirect: "manual",
    });
    expect(invalidDecision.status).toBe(302);
    expect(new URL(invalidDecision.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
    const approve = await SELF.fetch(`${ORIGIN}/oauth/authorize`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...params, decision: "approve" }),
      redirect: "manual",
    });
    expect(approve.status).toBe(302);
    const location = new URL(approve.headers.get("location")!);
    expect(location.origin).toBe("http://127.0.0.1:53211");
    expect(location.searchParams.get("state")).toBe(params.state);
    expect(location.searchParams.get("iss")).toBe(ORIGIN);
    const code = location.searchParams.get("code")!;
    const tokenRequest = {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: params.redirect_uri,
      resource: RESOURCE,
      code_verifier: verifier,
    };
    const wrongPort = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...tokenRequest, redirect_uri: "http://127.0.0.1:3800/callback" }),
    });
    expect(wrongPort.status).toBe(400);
    const wrongVerifier = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ ...tokenRequest, code_verifier: "x".repeat(43) }),
    });
    expect(wrongVerifier.status).toBe(400);
    const exchange = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form(tokenRequest),
    });
    expect(exchange.status).toBe(200);
    const tokens = await exchange.json<{ access_token: string; refresh_token: string }>();
    const access = await mcpAccess(
      new Request(RESOURCE, { headers: { authorization: `Bearer ${tokens.access_token}` } }),
      env,
    );
    expect(access?.scopes).toEqual(new Set(["pages:read", "pages:write"]));
    const refreshRequest = {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: tokens.refresh_token,
      resource: RESOURCE,
    };
    const refreshed = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form(refreshRequest),
    });
    expect(refreshed.status).toBe(200);
    const refreshedTokens = await refreshed.json<{ access_token: string; refresh_token: string }>();
    expect(refreshedTokens.refresh_token).not.toBe(tokens.refresh_token);
    // Outside the lost-response grace window, a replay revokes the whole grant.
    await env.DB.prepare("UPDATE oauth_refresh_tokens SET consumed_at=consumed_at-? WHERE token_hash=?")
      .bind(61_000, await sha256(tokens.refresh_token))
      .run();
    const replay = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form(refreshRequest),
    });
    expect(replay.status).toBe(400);
    expect(
      await mcpAccess(
        new Request(RESOURCE, { headers: { authorization: `Bearer ${refreshedTokens.access_token}` } }),
        env,
      ),
    ).toBeNull();
    const reuse = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form(tokenRequest),
    });
    expect(reuse.status).toBe(400);
    const revoke = await SELF.fetch(`${ORIGIN}/oauth/revoke`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ client_id: clientId, token: refreshedTokens.refresh_token }),
    });
    expect(revoke.status).toBe(200);
    expect(
      await mcpAccess(new Request(RESOURCE, { headers: { authorization: `Bearer ${tokens.access_token}` } }), env),
    ).toBeNull();
  });

  it("rejects local client metadata URLs before fetching", async () => {
    const cookie = await bootstrap();
    const response = await SELF.fetch(
      `${ORIGIN}/oauth/authorize?${form({
        response_type: "code",
        client_id: "https://127.0.0.1/client.json",
        redirect_uri: "http://127.0.0.1:3800/callback",
        resource: RESOURCE,
        scope: "pages:read",
        state: "state",
        code_challenge: "a".repeat(43),
        code_challenge_method: "S256",
      })}`,
      { headers: { cookie } },
    );
    expect(response.status).toBe(400);
  });

  it("invalidates access after an account security generation change", async () => {
    const cookie = await bootstrap();
    const clientId = await register();
    const me = await (
      await SELF.fetch(`${ORIGIN}/api/me`, { headers: { cookie, origin: ORIGIN } })
    ).json<{ user: { id: string }; workspace: { id: string } }>();
    const grantId = crypto.randomUUID();
    const token = "g".repeat(64);
    const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token)))]
      .map((byte) => byte.toString(16).padStart(2, "0"))
      .join("");
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at)
         SELECT ?,?,?,?,?,generation,? FROM account_security WHERE user_id=?`,
      ).bind(grantId, clientId, me.user.id, me.workspace.id, "pages:read", Date.now(), me.user.id),
      env.DB.prepare("INSERT INTO oauth_access_tokens(token_hash,grant_id,resource,expires_at) VALUES(?,?,?,?)").bind(
        hash,
        grantId,
        RESOURCE,
        Date.now() + 60_000,
      ),
    ]);
    const request = new Request(RESOURCE, { headers: { authorization: `Bearer ${token}` } });
    expect(await mcpAccess(request, env)).not.toBeNull();
    const insufficient = await SELF.fetch(RESOURCE, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "create_comment", arguments: {} },
      }),
    });
    expect(insufficient.status).toBe(403);
    expect(insufficient.headers.get("www-authenticate")).toContain('scope="pages:read comments:write"');
    await env.DB.prepare("UPDATE account_security SET generation=generation+1 WHERE user_id=?").bind(me.user.id).run();
    expect(await mcpAccess(request, env)).toBeNull();
    const revoked = await env.DB.prepare("SELECT revoked_at FROM oauth_grants WHERE id=?")
      .bind(grantId)
      .first<{ revoked_at: number | null }>();
    expect(revoked?.revoked_at).not.toBeNull();
  });

  it("prunes an abandoned MCP page and its staged receipt", async () => {
    const cookie = await bootstrap();
    const clientId = await register();
    const me = await (
      await SELF.fetch(`${ORIGIN}/api/me`, { headers: { cookie, origin: ORIGIN } })
    ).json<{ user: { id: string }; workspace: { id: string } }>();
    const tree = await (
      await SELF.fetch(`${ORIGIN}/api/pages/tree`, { headers: { cookie, origin: ORIGIN } })
    ).json<{ pages: Array<{ spaceId: string }> }>();
    const pageId = crypto.randomUUID();
    const grantId = crypto.randomUUID();
    const token = "s".repeat(64);
    const args = { space_id: tree.pages[0]!.spaceId, title: "Abandoned", markdown: "", operation_id: "abandoned" };
    const createdAt = Date.now() - 2 * 24 * 60 * 60_000;
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO oauth_grants(id,client_id,user_id,workspace_id,scopes,security_generation,created_at)
         SELECT ?,?,?,?,?,generation,? FROM account_security WHERE user_id=?`,
      ).bind(grantId, clientId, me.user.id, me.workspace.id, "pages:write", createdAt, me.user.id),
      env.DB.prepare("INSERT INTO oauth_access_tokens VALUES (?,?,?,?)").bind(
        await sha256(token),
        grantId,
        RESOURCE,
        Date.now() + 60_000,
      ),
      env.DB.prepare(
        `INSERT INTO pages
         (id,workspace_id,space_id,parent_id,kind,position,title,import_job_id,created_by,updated_by,created_at,updated_at)
         VALUES (?,?,?,NULL,'document','z0','Abandoned',?,?,?,?,?)`,
      ).bind(
        pageId,
        me.workspace.id,
        tree.pages[0]!.spaceId,
        `mcp:create:${pageId}`,
        me.user.id,
        me.user.id,
        createdAt,
        createdAt,
      ),
      env.DB.prepare(
        `INSERT INTO oauth_operation_receipts
         (grant_id,operation_id,tool_name,input_hash,result_json,created_at,expires_at)
         VALUES (?,?,'create_page',?,?,?,?)`,
      ).bind(
        grantId,
        "abandoned",
        await sha256(JSON.stringify({ ...args, parent_id: null })),
        JSON.stringify({ status: "staged", pageId, children: [] }),
        createdAt,
        Date.now() + 60_000,
      ),
    ]);
    await env.DB.prepare("UPDATE pages SET import_job_id=?,updated_at=? WHERE id=?")
      .bind(`mcp:cleanup:${pageId}`, Date.now(), pageId)
      .run();
    const firstClaimPageId = crypto.randomUUID();
    await env.DB.prepare(`INSERT INTO pages
      (id,workspace_id,space_id,kind,position,title,import_job_id,created_by,created_at,updated_at)
      VALUES (?,?,?,'document','z1','First cleanup',?,?,?,?)`)
      .bind(
        firstClaimPageId,
        me.workspace.id,
        tree.pages[0]!.spaceId,
        `mcp:create:${firstClaimPageId}`,
        me.user.id,
        createdAt,
        createdAt,
      )
      .run();
    expect(
      await env.DB.prepare("SELECT page_id FROM page_title_normalization_queue WHERE page_id=?")
        .bind(firstClaimPageId)
        .first(),
    ).toBeNull();
    await pruneStagedMcpPages(env);
    // The claim also inserts a normalization-queue row: D1 meta.changes is greater than one.
    expect(await env.DB.prepare("SELECT id FROM pages WHERE id=?").bind(firstClaimPageId).first()).toBeNull();
    expect(await env.DB.prepare("SELECT id FROM pages WHERE id=?").bind(pageId).first()).not.toBeNull();
    await env.DB.prepare("UPDATE pages SET updated_at=? WHERE id=?")
      .bind(Date.now() - 2 * 60_000, pageId)
      .run();
    await pruneStagedMcpPages(env);
    expect(await env.DB.prepare("SELECT id FROM pages WHERE id=?").bind(pageId).first()).toBeNull();
    const receipt = await env.DB.prepare("SELECT result_json FROM oauth_operation_receipts WHERE grant_id=?")
      .bind(grantId)
      .first<{ result_json: string }>();
    expect(JSON.parse(receipt!.result_json)).toMatchObject({
      status: "failed",
      error: { code: "page_creation_expired" },
    });
    expect(JSON.parse(receipt!.result_json)).not.toHaveProperty("children");
    expect((await toolCall(token, "create_page", args)).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "page_creation_expired", retryable: false } },
    });
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM pages WHERE title='Abandoned'").first()).toEqual({
      count: 0,
    });
  });

  it("bounds registration and token request bodies before parsing", async () => {
    const registration = await SELF.fetch(`${ORIGIN}/oauth/register`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ client_name: "x".repeat(33_000), redirect_uris: ["https://client.example/callback"] }),
    });
    expect(registration.status).toBe(413);
    const token = await SELF.fetch(`${ORIGIN}/oauth/token`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: form({ grant_type: "refresh_token", token: "x".repeat(9_000) }),
    });
    expect(token.status).toBe(413);
  });

  it("rejects redirect hosts that could alter the consent page CSP", async () => {
    for (const redirect of [
      "https://*.client.example/callback",
      "https://semi;colon.example/callback",
      "https://comma,host.example/callback",
    ]) {
      const response = await SELF.fetch(`${ORIGIN}/oauth/register`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ client_name: "Unsafe redirect", redirect_uris: [redirect] }),
      });
      expect(response.status).toBe(400);
    }
  });
});

async function discoveryCall(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  bindings: Env = env,
  clientCapabilities: object = {},
) {
  const context = createExecutionContext();
  const response = await mcpRequest(
    new Request(RESOURCE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": method,
        ...(method === "resources/read" ? { "mcp-name": String(params.uri) } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": "2026-07-28",
            "io.modelcontextprotocol/clientCapabilities": clientCapabilities,
          },
        },
      }),
    }),
    bindings,
    context,
  );
  await waitOnExecutionContext(context);
  expect(response.status).toBe(200);
  return response.json<{
    error?: { code: number; data?: unknown };
    result: {
      capabilities?: { extensions?: object };
      tools?: Array<{
        name: string;
        inputSchema: unknown;
        outputSchema: unknown;
        annotations: Record<string, boolean>;
        _meta: Record<string, unknown>;
      }>;
      contents?: Array<{ text: string; mimeType: string; _meta: unknown }>;
    };
  }>();
}

function markdownWriteBindings(flag: "false" | undefined): Env {
  const bindings: Env = { ...env };
  if (flag === undefined) delete bindings.NOTION_MARKDOWN_WRITES_ENABLED;
  else bindings.NOTION_MARKDOWN_WRITES_ENABLED = flag;
  return bindings;
}

describe("MCP durable update input identity", () => {
  it("checks original input and revision when D1 receipts are missing, including disabled writes", async () => {
    const connection = await connect(await bootstrap());
    const before = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    const input = {
      page_id: connection.page.id,
      command: { type: "insert_content", insert_content: { content: "Identity append" } },
      operation_id: "protected-update",
      expected_revision: before.revision,
      expected_content_epoch: before.contentEpoch,
    };
    const updated = await toolCall(connection.token, "update_page", input);
    expect(updated.result.isError).not.toBe(true);
    expect(
      (
        await toolCall(connection.token, "update_page", {
          page_id: connection.page.id,
          command: { type: "insert_content", insert_content: { content: "Later append" } },
          operation_id: "later-update",
        })
      ).result.isError,
    ).not.toBe(true);
    for (const flag of ["true", "false", undefined] as const) {
      await env.DB.prepare("DELETE FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?")
        .bind(connection.grantId, input.operation_id)
        .run();
      const bindings = flag === "true" ? env : markdownWriteBindings(flag);
      for (const changed of [
        { ...input, command: { type: "insert_content", insert_content: { content: "Different append" } } },
        { ...input, expected_revision: before.revision + 1 },
        { ...input, expected_content_epoch: before.contentEpoch + 1 },
      ]) {
        expect((await toolCall(connection.token, "update_page", changed, bindings)).result).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "operation_id_reused", retryable: false } },
        });
        expect(
          await env.DB.prepare("SELECT 1 FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?")
            .bind(connection.grantId, input.operation_id)
            .first(),
        ).toBeNull();
      }
      expect(await toolCall(connection.token, "update_page", input, bindings)).toEqual(updated);
    }
    const fetched = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    expect(fetched.markdown.match(/Identity append/g)).toHaveLength(1);
    expect(fetched.markdown.match(/Later append/g)).toHaveLength(1);
    expect(fetched.markdown).not.toContain("Different append");
  });

  it("preserves legacy ID-only receipt replay without creating a v2 identity", async () => {
    const connection = await connect(await bootstrap());
    const input = {
      page_id: connection.page.id,
      command: { type: "insert_content", insert_content: { content: "Requested differently" } },
      operation_id: "legacy-update",
    };
    const room = env.DOCUMENT.getByName(`${connection.page.id}~1`);
    const legacy = await room.fetch(
      new Request("https://document.internal/api-mutate", {
        method: "POST",
        headers: { "content-type": "application/json", "x-notes-internal": env.BETTER_AUTH_SECRET },
        body: JSON.stringify({
          actorId: connection.user.id,
          operationId: `mcp:${connection.grantId}:${input.operation_id}`,
          operations: [
            {
              type: "append_children",
              children: [
                {
                  type: "blockContainer",
                  attrs: { id: "legacy-block" },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "Legacy append" }] }],
                },
              ],
            },
          ],
        }),
      }),
    );
    expect(legacy.status).toBe(200);
    const { sequence } = await legacy.json<{ sequence: number }>();
    const replay = await toolCall(connection.token, "update_page", input, markdownWriteBindings("false"));
    expect(replay.result.isError).not.toBe(true);
    expect(JSON.parse(replay.result.content[0]!.text)).toMatchObject({ revision: sequence });
    await runInDurableObject(room, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT * FROM api_operation_inputs").toArray()).toEqual([]);
    });
    const fetched = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    expect(fetched.markdown.match(/Legacy append/g)).toHaveLength(1);
    expect(fetched.markdown).not.toContain("Requested differently");
  });

  it.each(["identity", "receipt"])("does not fall back to a legacy receipt when a v2 %s is missing", async (lost) => {
    const connection = await connect(await bootstrap());
    const input = {
      page_id: connection.page.id,
      command: { type: "insert_content", insert_content: { content: "Unverifiable append" } },
      operation_id: "unverifiable-update",
    };
    expect((await toolCall(connection.token, "update_page", input)).result.isError).not.toBe(true);
    await env.DB.prepare("DELETE FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?")
      .bind(connection.grantId, input.operation_id)
      .run();
    const room = env.DOCUMENT.getByName(`${connection.page.id}~1`);
    await runInDurableObject(room, async (instance, state) => {
      const instanceRoom = instance as unknown as { document: Y.Doc; compact(): Promise<void> };
      const document = instanceRoom.document;
      if (lost === "identity") state.storage.sql.exec("DELETE FROM api_operation_inputs");
      else document.getMap("api-operation-receipts").delete(`mcp:v2:${connection.grantId}:${input.operation_id}`);
      document.getMap("api-operation-receipts").set(`mcp:${connection.grantId}:${input.operation_id}`, "legacy");
      await instanceRoom.compact();
    });
    for (const bindings of [env, markdownWriteBindings("false")])
      expect((await toolCall(connection.token, "update_page", input, bindings)).result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "operation_receipt_unverifiable", retryable: false } },
      });
    expect(
      await env.DB.prepare("SELECT 1 FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?")
        .bind(connection.grantId, input.operation_id)
        .first(),
    ).toBeNull();
    const fetched = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    expect(fetched.markdown.match(/Unverifiable append/g)).toHaveLength(1);
  });
});

describe("MCP document limits", () => {
  it("paginates complete canonical content with sealed snapshot guards and response budgets", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    const room = env.DOCUMENT.getByName(`${connection.page.id}~1`);
    await room.fetch(
      new Request("https://document.internal/noop", { headers: { "x-notes-internal": env.BETTER_AUTH_SECRET } }),
    );
    await runInDurableObject(room, async (instance) => {
      const instanceRoom = instance as unknown as { document: Y.Doc; compact(): Promise<void> };
      const group = new Y.XmlElement("blockGroup");
      group.insert(
        0,
        Array.from({ length: 1100 }, (_, index) => {
          const container = new Y.XmlElement("blockContainer");
          container.setAttribute("id", `read-${index}`);
          const paragraph = new Y.XmlElement("paragraph");
          const text = new Y.XmlText();
          text.insert(0, index === 0 ? `📝${'"\\'.repeat(140000)}` : `Paragraph ${index}`);
          paragraph.insert(0, [text]);
          container.insert(0, [paragraph]);
          return container;
        }),
      );
      instanceRoom.document.transact(() => {
        const fragment = instanceRoom.document.getXmlFragment("document-store");
        if (fragment.length) fragment.delete(0, fragment.length);
        fragment.insert(0, [group]);
      });
      await instanceRoom.compact();
    });
    let response = await toolCall(connection.token, "fetch_page", { page_id: connection.page.id });
    const first = documentResultSchema.parse(response.result.structuredContent);
    expect(first).toMatchObject({ offset: 0, complete: false, truncated: true });
    expect(first.nextCursor).toBeTruthy();
    const parts: string[] = [];
    let current = first;
    for (let count = 0; count < 200; count++) {
      expect(new TextEncoder().encode(JSON.stringify(response.result)).length).toBeLessThanOrEqual(48000);
      expect(current.markdown).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
      parts.push(current.markdown);
      if (current.complete) break;
      response = await toolCall(connection.token, "fetch_page", {
        page_id: connection.page.id,
        cursor: current.nextCursor,
      });
      const next = documentResultSchema.parse(response.result.structuredContent);
      expect(next.offset).toBe(current.nextOffset);
      current = next;
    }
    expect(current.complete).toBe(true);
    expect(parts.join("").length).toBe(first.textLength);
    expect(parts.join("")).toContain("Paragraph 1099");
    expect(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id, offset: 1 })).result,
    ).toMatchObject({ isError: true, structuredContent: { error: { code: "snapshot_required" } } });
    expect(
      (
        await toolCall(connection.token, "fetch_page", {
          page_id: connection.page.id,
          offset: 1,
          expected_revision: first.revision,
          expected_content_epoch: first.contentEpoch,
          expected_sequence: first.sequence,
        })
      ).result,
    ).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_offset" } } });
    expect(
      (
        await toolCall(connection.token, "fetch_page", {
          page_id: connection.page.id,
          cursor: first.nextCursor,
          limit: 32000,
        })
      ).result,
    ).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_source_cursor" } } });
    const secondConnection = await connect(cookie);
    expect(
      (await toolCall(secondConnection.token, "fetch_page", { page_id: connection.page.id, cursor: first.nextCursor }))
        .result,
    ).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_source_cursor" } } });
    const binding = `document:${connection.workspace.id}:${connection.user.id}:${connection.grantId}:${connection.page.id}:16000`;
    const cursorBody = await unseal<Record<string, unknown>>(env.BETTER_AUTH_SECRET, binding, first.nextCursor!);
    const expiredCursor = await seal(env.BETTER_AUTH_SECRET, binding, { ...cursorBody, expiresAt: Date.now() - 1 });
    const expired = (
      await toolCall(connection.token, "fetch_page", { page_id: connection.page.id, cursor: expiredCursor })
    ).result;
    expect(expired).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_source_cursor" } } });
    const updated = await toolCall(connection.token, "update_page", {
      page_id: connection.page.id,
      operation_id: "after-read",
      expected_revision: first.revision,
      expected_content_epoch: first.contentEpoch,
      command: { type: "insert_content", insert_content: { content: "After snapshot", position: { type: "end" } } },
    });
    expect(updated.result.isError).not.toBe(true);
    expect(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id, cursor: first.nextCursor }))
        .result,
    ).toMatchObject({ isError: true, structuredContent: { error: { code: "source_changed" } } });
    await env.DB.prepare("UPDATE oauth_grants SET revoked_at=? WHERE id=?").bind(Date.now(), connection.grantId).run();
    const revoked = await SELF.fetch(RESOURCE, {
      method: "POST",
      headers: {
        authorization: `Bearer ${connection.token}`,
        "content-type": "application/json",
        accept: "application/json",
        "mcp-protocol-version": "2026-07-28",
        "mcp-method": "tools/call",
        "mcp-name": "fetch_page",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "fetch_page", arguments: { page_id: connection.page.id, cursor: first.nextCursor } },
      }),
    });
    expect(revoked.status).toBe(401);
  });
  it("rejects an oversized editable draft before commit and accepts a corrected draft with the same version guards", async () => {
    const connection = await connect(await bootstrap());
    const room = env.DOCUMENT.getByName(`${connection.page.id}~1`);
    await room.fetch(
      new Request("https://document.internal/noop", { headers: { "x-notes-internal": env.BETTER_AUTH_SECRET } }),
    );
    await runInDurableObject(room, async (instance) => {
      const instanceRoom = instance as unknown as { document: Y.Doc; compact(): Promise<void> };
      const block = (id: string, value: string) => {
        const container = new Y.XmlElement("blockContainer");
        container.setAttribute("id", id);
        const paragraph = new Y.XmlElement("paragraph");
        const text = new Y.XmlText();
        text.insert(0, value);
        paragraph.insert(0, [text]);
        container.insert(0, [paragraph]);
        return container;
      };
      // The nested subtree projects as one unknown marker, leaving this 9,999-block document editable without truncation.
      const parent = block("folded-parent", "Folded parent");
      const nested = new Y.XmlElement("blockGroup");
      nested.insert(
        0,
        Array.from({ length: 9_997 }, (_, index) => block(`nested-${index}`, `Nested paragraph ${index}`)),
      );
      parent.insert(1, [nested]);
      const group = new Y.XmlElement("blockGroup");
      group.insert(0, [block("ordinary", "Ordinary paragraph"), parent]);
      instanceRoom.document.transact(() => {
        const fragment = instanceRoom.document.getXmlFragment("document-store");
        if (fragment.length) fragment.delete(0, fragment.length);
        fragment.insert(0, [group]);
      });
      await instanceRoom.compact();
    });
    const fullDocument = async () =>
      (
        await room.fetch(
          new Request("https://document.internal/content", { headers: { "x-notes-internal": env.BETTER_AUTH_SECRET } }),
        )
      ).json<DocumentContentEnvelope>();
    const originalDocument = await fullDocument();
    const before = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    expect(before.canEdit).toBe(true);
    expect(before.truncated).toBe(false);
    expect(before.markdown.length).toBeLessThan(4_000);
    expect(before.markdown).toContain('<unknown url="notion://blocks/');
    const input = {
      page_id: connection.page.id,
      operation_id: "oversized-draft",
      expected_revision: before.revision,
      expected_content_epoch: before.contentEpoch,
      command: {
        type: "replace_content",
        replace_content: { new_str: `${before.markdown}\nNew A\n\nNew B\n` },
      },
    };
    expect((await toolCall(connection.token, "update_page", input)).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "document_limit", retryable: false } },
    });
    expect(
      documentResultSchema.parse(
        (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
      ),
    ).toEqual(before);
    expect(await fullDocument()).toEqual(originalDocument);
    expect(
      await env.DB.prepare("SELECT 1 FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?")
        .bind(connection.grantId, input.operation_id)
        .first(),
    ).toBeNull();
    await runInDurableObject(room, async (instance, state) => {
      const document = (instance as unknown as { document: Y.Doc }).document;
      expect(document.getMap("api-operation-receipts").has(`mcp:v2:${connection.grantId}:${input.operation_id}`)).toBe(
        false,
      );
      expect(state.storage.sql.exec("SELECT * FROM api_operation_inputs").toArray()).toEqual([]);
    });
    const corrected = {
      ...input,
      operation_id: "corrected-draft",
      command: { type: "replace_content", replace_content: { new_str: `${before.markdown}\nNew A\n` } },
    };
    expect((await toolCall(connection.token, "update_page", corrected)).result.isError).not.toBe(true);
    const after = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    expect(after.markdown).toContain("New A");
    expect(after.markdown).not.toContain("New B");
    expect(after.revision).toBeGreaterThan(before.revision);
    expect(after.contentEpoch).toBe(before.contentEpoch);
    expect(
      await env.DB.prepare("SELECT 1 FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?")
        .bind(connection.grantId, corrected.operation_id)
        .first(),
    ).not.toBeNull();
    await runInDurableObject(room, async (instance, state) => {
      const document = (instance as unknown as { document: Y.Doc }).document;
      expect(
        document.getMap("api-operation-receipts").has(`mcp:v2:${connection.grantId}:${corrected.operation_id}`),
      ).toBe(true);
      expect(state.storage.sql.exec("SELECT operation_id FROM api_operation_inputs").toArray()).toEqual([
        { operation_id: `mcp:v2:${connection.grantId}:${corrected.operation_id}` },
      ]);
    });
  });
});

describe("MCP Markdown write gate", () => {
  it.each(["false", undefined] as const)("blocks new creates and updates when the write flag is %s", async (flag) => {
    const connection = await connect(await bootstrap());
    const bindings = markdownWriteBindings(flag);
    const before = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    const pageRows = () => env.DB.prepare("SELECT * FROM pages ORDER BY id").all();
    const receipts = () => env.DB.prepare("SELECT * FROM oauth_operation_receipts ORDER BY operation_id").all();
    const originalPages = (await pageRows()).results;
    const originalReceipts = (await receipts()).results;
    const disabled = {
      isError: true,
      structuredContent: { error: { code: "markdown_writes_disabled", retryable: true } },
    };
    expect(
      (
        await toolCall(
          connection.token,
          "create_page",
          {
            space_id: connection.page.spaceId,
            title: "Disabled create",
            markdown: "Never published",
            operation_id: "disabled-create",
          },
          bindings,
        )
      ).result,
    ).toMatchObject(disabled);
    for (const guarded of [false, true]) {
      expect(
        (
          await toolCall(
            connection.token,
            "update_page",
            {
              page_id: connection.page.id,
              command: { type: "insert_content", insert_content: { content: "Never appended" } },
              operation_id: `disabled-update-${guarded}`,
              ...(guarded ? { expected_revision: before.revision, expected_content_epoch: before.contentEpoch } : {}),
            },
            bindings,
          )
        ).result,
      ).toMatchObject(disabled);
    }
    expect((await pageRows()).results).toEqual(originalPages);
    expect((await receipts()).results).toEqual(originalReceipts);
    expect(
      documentResultSchema.parse(
        (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
      ),
    ).toEqual(before);
  });

  it.each(["false", undefined] as const)(
    "does not resume or publish staged creates when the write flag is %s",
    async (flag) => {
      const connection = await connect(await bootstrap());
      const input = {
        space_id: connection.page.spaceId,
        title: "Staged create",
        markdown: "Pending content",
        operation_id: "staged-gate",
      };
      expect((await toolCall(connection.token, "create_page", input, failingMutations(503))).result.isError).toBe(true);
      await env.DB.prepare("UPDATE pages SET updated_at=1 WHERE title=?").bind(input.title).run();
      const stagedPage = () => env.DB.prepare("SELECT * FROM pages WHERE title=?").bind(input.title).first();
      const stagedReceipt = () =>
        env.DB.prepare("SELECT * FROM oauth_operation_receipts WHERE operation_id=?").bind(input.operation_id).first();
      const beforePage = await stagedPage();
      const beforeReceipt = await stagedReceipt();
      expect(beforePage).toMatchObject({ import_job_id: expect.stringContaining("mcp:create:") });
      expect(
        (await toolCall(connection.token, "create_page", input, markdownWriteBindings(flag))).result,
      ).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "markdown_writes_disabled", retryable: true } },
      });
      expect(await stagedPage()).toEqual(beforePage);
      expect(await stagedReceipt()).toEqual(beforeReceipt);
      expect((await toolCall(connection.token, "create_page", input)).result.isError).not.toBe(true);
    },
  );

  it("returns completed OAuth create and update receipts while writes are disabled", async () => {
    const connection = await connect(await bootstrap());
    const create = {
      space_id: connection.page.spaceId,
      title: "Completed create",
      markdown: "Original",
      operation_id: "completed-create",
    };
    const created = await toolCall(connection.token, "create_page", create);
    const pageId = (JSON.parse(created.result.content[0]!.text) as { id: string }).id;
    const update = {
      page_id: pageId,
      command: { type: "insert_content", insert_content: { content: "One append" } },
      operation_id: "completed-update",
    };
    const updated = await toolCall(connection.token, "update_page", update);
    for (const flag of ["false", undefined] as const) {
      const bindings = markdownWriteBindings(flag);
      expect(await toolCall(connection.token, "create_page", create, bindings)).toEqual(created);
      expect(await toolCall(connection.token, "update_page", update, bindings)).toEqual(updated);
      for (const [tool, input] of [
        ["create_page", { ...create, title: "Different" }],
        ["update_page", { ...update, command: { type: "insert_content", insert_content: { content: "Different" } } }],
      ] as const)
        expect((await toolCall(connection.token, tool, input, bindings)).result).toMatchObject({
          isError: true,
          structuredContent: { error: { code: "operation_id_reused", retryable: false } },
        });
    }
    const fetched = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: pageId })).result.structuredContent,
    );
    expect(fetched.markdown.match(/One append/g)).toHaveLength(1);
  });

  it("recovers a completed Durable Object update receipt without another content mutation while writes are disabled", async () => {
    const connection = await connect(await bootstrap());
    const input = {
      page_id: connection.page.id,
      command: { type: "insert_content", insert_content: { content: "Recovered once" } },
      operation_id: "room-completed-update",
    };
    const updated = await toolCall(connection.token, "update_page", input);
    expect(updated.result.isError).not.toBe(true);
    for (const flag of ["false", undefined] as const) {
      await env.DB.prepare("DELETE FROM oauth_operation_receipts WHERE grant_id=? AND operation_id=?")
        .bind(connection.grantId, input.operation_id)
        .run();
      expect(await toolCall(connection.token, "update_page", input, markdownWriteBindings(flag))).toEqual(updated);
    }
    const fetched = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    expect(fetched.markdown.match(/Recovered once/g)).toHaveLength(1);
  });

  it("keeps current authorization checks ahead of completed receipts and disabled-write errors", async () => {
    const connection = await connect(await bootstrap());
    const create = {
      space_id: connection.page.spaceId,
      title: "Permission test",
      markdown: "Saved",
      operation_id: "permission-create",
    };
    const created = await toolCall(connection.token, "create_page", create);
    const pageId = (JSON.parse(created.result.content[0]!.text) as { id: string }).id;
    const update = {
      page_id: pageId,
      command: { type: "insert_content", insert_content: { content: "Saved append" } },
      operation_id: "permission-update",
    };
    expect((await toolCall(connection.token, "update_page", update)).result.isError).not.toBe(true);
    const bindings = markdownWriteBindings("false");
    await env.DB.prepare(
      "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES ('other-gate-owner','Owner','other-gate-owner@example.test',1,1)",
    ).run();
    await env.DB.prepare(
      "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES (?,'other-gate-owner','owner',1)",
    )
      .bind(connection.workspace.id)
      .run();
    await env.DB.prepare("UPDATE workspace_members SET role='viewer' WHERE workspace_id=? AND user_id=?")
      .bind(connection.workspace.id, connection.user.id)
      .run();
    expect((await toolCall(connection.token, "create_page", create, bindings)).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "space_forbidden" } },
    });
    expect((await toolCall(connection.token, "update_page", update, bindings)).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "read_only" } },
    });
    const revokedBindings = {
      ...afterDatabaseRead("SELECT access.grant_id", async () => {
        await env.DB.prepare("UPDATE oauth_grants SET revoked_at=? WHERE id=?")
          .bind(Date.now(), connection.grantId)
          .run();
      }),
      NOTION_MARKDOWN_WRITES_ENABLED: "false",
    } as Env;
    expect((await toolCall(connection.token, "create_page", create, revokedBindings)).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "mcp_access_denied" } },
    });
  });

  it("keeps reads, comments and scope-based tool discovery available while writes are disabled", async () => {
    const connection = await connect(await bootstrap());
    const bindings = markdownWriteBindings("false");
    const listed = await discoveryCall(connection.token, "tools/list", {}, bindings);
    expect(listed.result.tools?.map((tool) => tool.name)).toEqual(
      expect.arrayContaining(["create_page", "update_page", "create_comment", "fetch_page"]),
    );
    expect((await toolCall(connection.token, "list_spaces", {}, bindings)).result.isError).not.toBe(true);
    expect(
      (await toolCall(connection.token, "list_pages", { space_id: connection.page.spaceId }, bindings)).result.isError,
    ).not.toBe(true);
    expect((await toolCall(connection.token, "search_pages", { query: "Welcome" }, bindings)).result.isError).not.toBe(
      true,
    );
    const fetched = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id }, bindings)).result
        .structuredContent,
    );
    expect(fetched.canEdit).toBe(false);
    expect(
      (
        await toolCall(
          connection.token,
          "create_comment",
          { page_id: connection.page.id, body: "Comments remain available", operation_id: "disabled-flag-comment" },
          bindings,
        )
      ).result.isError,
    ).not.toBe(true);
  });
});

describe("ChatGPT plugin contracts", () => {
  it("reads typed tables and diagrams through authenticated MCP with bounded, revision-aware continuation", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    const create = async (kind: "table" | "diagram") => {
      const response = await SELF.fetch(`${ORIGIN}/api/pages`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({ kind, title: `Plugin ${kind}`, spaceId: connection.page.spaceId }),
      });
      expect(response.status).toBe(201);
      return (await response.json<{ page: { id: string } }>()).page.id;
    };
    const tableId = await create("table"),
      diagramId = await create("diagram");
    await env.DB.prepare(
      "INSERT INTO table_columns(id,page_id,name,type,position) VALUES('typed-column',?,'Count','number',100)",
    )
      .bind(tableId)
      .run();
    for (let index = 0; index < 55; index++)
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) VALUES(?,?,?,?,?,?)",
        ).bind(`typed-row-${index}`, tableId, index, connection.user.id, 1, 1),
        env.DB.prepare(
          "INSERT INTO table_cells(row_id,column_id,number_value,updated_at) VALUES(?,'typed-column',?,1)",
        ).bind(`typed-row-${index}`, index),
      ]);
    const first = pluginToolContracts.fetch_table.outputSchema.parse(
      (await toolCall(connection.token, "fetch_table", { page_id: tableId })).result.structuredContent,
    );
    expect(first.complete).toBe(false);
    expect(first.rows).toHaveLength(50);
    expect(first.columns.some((column) => column.type === "number")).toBe(true);
    const second = pluginToolContracts.fetch_table.outputSchema.parse(
      (await toolCall(connection.token, "fetch_table", { page_id: tableId, cursor: first.nextCursor! })).result
        .structuredContent,
    );
    expect(second.complete).toBe(true);
    expect(second.rows).toHaveLength(5);
    const diagram = pluginToolContracts.fetch_diagram.outputSchema.parse(
      (await toolCall(connection.token, "fetch_diagram", { page_id: diagramId })).result.structuredContent,
    );
    expect(diagram).toMatchObject({ id: diagramId, complete: true, totalNodes: 0, totalEdges: 0 });
    await env.DB.prepare("UPDATE table_state SET revision=revision+1 WHERE page_id=?").bind(tableId).run();
    expect(
      (await toolCall(connection.token, "fetch_table", { page_id: tableId, cursor: first.nextCursor! })).result,
    ).toMatchObject({ isError: true, structuredContent: { error: { code: "source_changed" } } });
    expect((await toolCall(connection.token, "fetch_diagram", { page_id: crypto.randomUUID() })).result.isError).toBe(
      true,
    );
  });
  it("opens authorized documents and links other page kinds to NoteFlare", async () => {
    const connection = await connect(await bootstrap());
    const opened = await toolCall(connection.token, "open_noteflare", { page_id: connection.page.id });
    expect(JSON.parse(opened.result.content[0]!.text)).toMatchObject({
      initialPageId: connection.page.id,
      linkedPage: null,
    });
    await env.DB.prepare("UPDATE pages SET kind='diagram' WHERE id=?").bind(connection.page.id).run();
    const linked = await toolCall(connection.token, "open_noteflare", { page_id: connection.page.id });
    expect(JSON.parse(linked.result.content[0]!.text)).toMatchObject({
      initialPageId: null,
      linkedPage: {
        id: connection.page.id,
        kind: "diagram",
        spaceId: connection.page.spaceId,
        url: `${ORIGIN}/?page=${connection.page.id}`,
      },
    });
    expect((await toolCall(connection.token, "open_noteflare", { page_id: crypto.randomUUID() })).result.isError).toBe(
      true,
    );
  });

  it.each(["legacy", "collaborative"])("lists %s wide-table columns by snapshot and reads a subset", async (mode) => {
    const cookie = await bootstrap();
    const connection = await connect(cookie);
    const response = await SELF.fetch(`${ORIGIN}/api/pages`, {
      method: "POST",
      headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ kind: "table", title: "Wide", spaceId: connection.page.spaceId }),
    });
    expect(response.status).toBe(201);
    const {
      page: { id: page_id },
    } = await response.json<{ page: { id: string } }>();
    const columnId = (index: number) => `wide-column-${index}`;
    await env.DB.batch([
      ...Array.from({ length: 26 }, (_, index) =>
        env.DB.prepare("INSERT INTO table_columns(id,page_id,name,type,position) VALUES(?,?,?,'text',?)").bind(
          columnId(index),
          page_id,
          `Column ${index}`,
          index + 10,
        ),
      ),
      env.DB.prepare(
        "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) VALUES('wide-row',?,1,?,1,1)",
      ).bind(page_id, connection.user.id),
      ...Array.from({ length: 6 }, (_, index) => {
        const value = "x".repeat(9000);
        return env.DB.prepare(
          "INSERT INTO table_cells(row_id,column_id,text_value,json_value,updated_at) VALUES('wide-row',?,?,?,1)",
        ).bind(columnId(index), value, JSON.stringify(value));
      }),
      env.DB.prepare(
        "INSERT INTO table_cells(row_id,column_id,text_value,json_value,updated_at) VALUES('wide-row',?,'Open','\"Open\"',1)",
      ).bind(columnId(25)),
    ]);
    if (mode === "collaborative") {
      const enabled = await SELF.fetch(`${ORIGIN}/api/tables/${page_id}/authority`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN },
      });
      const body = await enabled.json<{ authority?: { state: string } }>();
      if (!enabled.ok || body.authority?.state !== "do")
        throw new Error(`Could not enable collaborative table authority (${enabled.status}).`);
    }
    expect((await toolCall(connection.token, "fetch_table", { page_id })).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "table_row_too_large" } },
    });
    const schema = pluginToolContracts[TABLE_COLUMNS_TOOL].outputSchema;
    const first = schema.parse(
      (await toolCall(connection.token, TABLE_COLUMNS_TOOL, { page_id })).result.structuredContent,
    );
    expect(first.columns).toHaveLength(25);
    expect(first.nextCursor).toBeTruthy();
    const second = schema.parse(
      (
        await toolCall(connection.token, TABLE_COLUMNS_TOOL, {
          page_id,
          cursor: first.nextCursor!,
        })
      ).result.structuredContent,
    );
    expect(second).toMatchObject({ nextCursor: null, revision: first.revision, contentEpoch: first.contentEpoch });
    expect(second.columns).toContainEqual({ id: columnId(25), name: "Column 25" });
    const otherGrant = await connect(cookie);
    expect(
      (
        await toolCall(otherGrant.token, TABLE_COLUMNS_TOOL, {
          page_id,
          cursor: first.nextCursor!,
        })
      ).result.structuredContent,
    ).toMatchObject({ error: { code: "invalid_source_cursor" } });
    const projected = pluginToolContracts.fetch_table.outputSchema.parse(
      (
        await toolCall(connection.token, "fetch_table", {
          page_id,
          column_ids: [columnId(25)],
        })
      ).result.structuredContent,
    );
    expect(projected.columns.map(({ id }) => id)).toEqual([columnId(25)]);
    expect(projected.rows).toMatchObject([{ cells: { [columnId(25)]: "Open" } }]);
    if (mode === "collaborative") {
      const changed = await SELF.fetch(`${ORIGIN}/api/tables/${page_id}/commands`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN, "content-type": "application/json" },
        body: JSON.stringify({
          kind: "update_column",
          operationId: "wide-column-rename",
          payload: { columnId: columnId(25), revision: 1, name: "Status" },
        }),
      });
      if (!changed.ok) throw new Error(`Could not update the collaborative column (${changed.status}).`);
    } else {
      await env.DB.batch([
        env.DB.prepare("UPDATE table_columns SET name='Status' WHERE id=?").bind(columnId(25)),
        env.DB.prepare("UPDATE table_state SET revision=revision+1 WHERE page_id=?").bind(page_id),
      ]);
    }
    expect(
      (
        await toolCall(connection.token, TABLE_COLUMNS_TOOL, {
          page_id,
          cursor: first.nextCursor!,
        })
      ).result.structuredContent,
    ).toMatchObject({ error: { code: "source_changed" } });
    await env.DB.prepare("UPDATE pages SET archived_at=1 WHERE id=?").bind(page_id).run();
    expect((await toolCall(connection.token, TABLE_COLUMNS_TOOL, { page_id })).result.structuredContent).toMatchObject({
      error: { code: "page_not_found" },
    });
  });

  it("returns a tool-level OAuth challenge when the connection is revoked during a request", async () => {
    const connection = await connect(await bootstrap());
    const bindings = afterDatabaseRead("SELECT access.grant_id", async () => {
      await env.DB.prepare("UPDATE oauth_grants SET revoked_at=? WHERE id=?")
        .bind(Date.now(), connection.grantId)
        .run();
    });
    const response = await toolCall(connection.token, "list_spaces", {}, bindings);
    expect(response.result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "mcp_access_denied" } },
    });
    expect(response.result["_meta"]?.["mcp/www_authenticate"]).toEqual([
      expect.stringContaining('scope="pages:read pages:write comments:write", error="invalid_token"'),
    ]);
  });

  it.each(["grant revocation", "workspace membership removal"] as const)(
    "withholds a document chunk after %s during its room read",
    async (change) => {
      const connection = await connect(await bootstrap());
      const secret = "Content held until authorization is rechecked";
      const created = await toolCall(connection.token, "create_page", {
        space_id: connection.page.spaceId,
        title: "Delayed private response",
        markdown: secret,
        operation_id: "delayed-read-page",
      });
      expect(created.result.isError).not.toBe(true);
      const pageId = (JSON.parse(created.result.content[0]!.text) as { id: string }).id;
      if (change === "workspace membership removal") {
        // Preserve the final-owner constraint while removing only this reader's membership.
        await env.DB.batch([
          env.DB.prepare(
            "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES ('remaining-read-owner','Owner','remaining-read-owner@example.test',1,1)",
          ),
          env.DB.prepare(
            "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES (?,'remaining-read-owner','owner',1)",
          ).bind(connection.workspace.id),
        ]);
      }
      // Room reads held while access changed: their status and body.
      const heldReads: Array<{ status: number; body: string }> = [];
      let revokedAt: number | null = null;
      const bindings: Env = {
        ...env,
        DOCUMENT: new Proxy(env.DOCUMENT, {
          get(target, property, receiver) {
            if (property === "getByName")
              return (name: string) => {
                const room = target.getByName(name);
                return {
                  fetch: async (request: Request) => {
                    const response = await room.fetch(request);
                    if (new URL(request.url).pathname === "/content") {
                      heldReads.push({
                        status: response.status,
                        body: JSON.stringify(await response.clone().json<DocumentContentEnvelope>()),
                      });
                      // Hold the successful room response until access has changed.
                      if (change === "grant revocation") {
                        revokedAt = Date.now();
                        await env.DB.prepare("UPDATE oauth_grants SET revoked_at=? WHERE id=?")
                          .bind(revokedAt, connection.grantId)
                          .run();
                      } else
                        await env.DB.prepare("DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?")
                          .bind(connection.workspace.id, connection.user.id)
                          .run();
                    }
                    return response;
                  },
                };
              };
            return Reflect.get(target, property, receiver);
          },
        }),
      };
      const response = await toolCall(connection.token, "fetch_page", { page_id: pageId }, bindings);
      expect(heldReads).toHaveLength(1);
      expect(heldReads[0]!.status).toBe(200);
      expect(heldReads[0]!.body).toContain(secret);
      expect(response.result).toMatchObject({
        isError: true,
        structuredContent: { error: { code: "mcp_access_denied" } },
      });
      expect(response.result.structuredContent).not.toHaveProperty("markdown");
      expect(JSON.stringify(response.result)).not.toContain(secret);
      expect(response.result["_meta"]?.["mcp/www_authenticate"]).toEqual([
        expect.stringContaining('error="invalid_token"'),
      ]);
      expect(
        await env.DB.prepare("SELECT revoked_at FROM oauth_grants WHERE id=?").bind(connection.grantId).first(),
      ).toEqual({ revoked_at: revokedAt });
    },
  );

  it("declares output schemas, OAuth scopes, supported commands, and global and thread UI entrypoints", async () => {
    const connection = await connect(await bootstrap());
    const { result } = await discoveryCall(connection.token, "tools/list");
    expect(result.tools?.map((tool) => tool.name).sort()).toEqual([
      "create_comment",
      "create_page",
      "fetch_diagram",
      "fetch_page",
      "fetch_table",
      TABLE_COLUMNS_TOOL,
      "list_pages",
      "list_spaces",
      "open_noteflare",
      "preview_noteflare_diagram_file",
      MENTION_SEARCH_TOOL,
      "search_pages",
      "update_page",
    ]);
    for (const tool of result.tools!) {
      expect(tool.outputSchema).toMatchObject({ type: "object" });
      expect(tool["_meta"].securitySchemes).toEqual([
        {
          type: "oauth2",
          scopes:
            tool.name === "create_comment"
              ? ["pages:read", "comments:write"]
              : [tool.name === "create_page" || tool.name === "update_page" ? "pages:write" : "pages:read"],
        },
      ]);
      expect(tool.annotations.idempotentHint).toBe(true);
    }
    const open = result.tools!.find((tool) => tool.name === "open_noteflare")!;
    expect(result.tools!.find((tool) => tool.name === TABLE_COLUMNS_TOOL)).toMatchObject({
      annotations: { readOnlyHint: true },
      _meta: { ui: { visibility: ["app"] } },
    });
    expect(open["_meta"].ui).toMatchObject({ resourceUri: PLUGIN_UI_URI });
    expect(open["_meta"]["openai/ui"]).toEqual({ entrypoints: [{ type: "global" }, { type: "thread" }] });
    const file = result.tools!.find((tool) => tool.name === "preview_noteflare_diagram_file")!;
    expect(file["_meta"]).toMatchObject({
      ui: { resourceUri: PLUGIN_DIAGRAM_UI_URI, visibility: ["app"] },
      "openai/ui": { entrypoints: [{ type: "file", extensions: [".noteflare-diagram"] }] },
    });
    const update = result.tools!.find((tool) => tool.name === "update_page")!;
    expect(update.annotations).toMatchObject({ readOnlyHint: false, destructiveHint: true });
    expect(update["_meta"].ui).toEqual({ visibility: ["model", "app"] });
    for (const type of ["replace_content", "insert_content", "update_content", "replace_content_range"])
      expect(JSON.stringify(update.inputSchema)).toContain(type);
    const spaces = await toolCall(connection.token, "list_spaces", {});
    expect(spaces.result.structuredContent).toEqual(JSON.parse(spaces.result.content[0]!.text));
    expect(spacesResultSchema.parse(spaces.result.structuredContent)).toMatchObject({
      workspace: { id: connection.workspace.id },
      spaces: [{ id: connection.page.spaceId, canEdit: true }],
    });
  });

  it("finds filtered wiki pages and recorded contributions across later edits", async () => {
    const connection = await connect(await bootstrap(), "pages:read");
    const kat = crypto.randomUUID();
    const otherKat = crypto.randomUUID();
    const replacementOwner = crypto.randomUUID();
    const privateSpace = crypto.randomUUID();
    const playbook = crypto.randomUUID();
    const decoy = crypto.randomUUID();
    const privatePage = crypto.randomUUID();
    const privateFirst = crypto.randomUUID();
    const { workspace, user, page } = connection;
    const since = (milliseconds: number) => new Date(milliseconds).toISOString();
    const insertMember = (id: string, email: string, name = "Kat", role = "editor") => [
      env.DB.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES (?,?,?,1,1)").bind(id, name, email),
      env.DB.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES (?,?,?,1)").bind(
        workspace.id,
        id,
        role,
      ),
    ];
    const insertPage = (id: string, spaceId: string, parentId: string | null, title: string, updatedAt: number) =>
      env.DB.prepare(
        `INSERT INTO pages(id,workspace_id,space_id,parent_id,kind,position,title,created_by,updated_by,created_at,updated_at)
         VALUES (?,?,?,?,'document','a0',?,?,?,1,?)`,
      ).bind(id, workspace.id, spaceId, parentId, title, user.id, user.id, updatedAt);
    const indexPage = (id: string, spaceId: string, title: string, body: string) =>
      env.DB.prepare(
        `INSERT INTO page_search_v2(page_id,workspace_id,space_id,title,tags,body,comments,attachments,headings)
         VALUES (?,?,?,?,'',?,'','','')`,
      ).bind(id, workspace.id, spaceId, title, body);
    await env.DB.batch([
      ...insertMember(kat, "kat@example.test"),
      ...insertMember(replacementOwner, "other-owner@example.test", "Other owner", "owner"),
      env.DB.prepare("UPDATE workspace_members SET role='editor' WHERE workspace_id=? AND user_id=?").bind(
        workspace.id,
        user.id,
      ),
      env.DB.prepare(
        "INSERT INTO spaces(id,workspace_id,name,slug,visibility,position,created_at,updated_at) VALUES (?,?,'Private','private','private','b0',1,1)",
      ).bind(privateSpace, workspace.id),
      insertPage(playbook, page.spaceId, page.id, "Sales Playbook", 200),
      insertPage(decoy, page.spaceId, null, "Sales notes", 240),
      insertPage(privatePage, privateSpace, null, "Private playbook", 180),
      indexPage(playbook, page.spaceId, "Sales Playbook", "Quarterly renewal walkthrough"),
      indexPage(decoy, page.spaceId, "Sales notes", "Sales preparation"),
      indexPage(privatePage, privateSpace, "Private playbook", "Quarterly renewal walkthrough"),
      env.DB.prepare(
        "INSERT INTO page_contributors(page_id,user_id,first_edit_at,last_edit_at) VALUES (?,?,70,110)",
      ).bind(playbook, kat),
      env.DB.prepare(
        "INSERT INTO page_contributors(page_id,user_id,first_edit_at,last_edit_at) VALUES (?,?,70,95)",
      ).bind(decoy, kat),
      env.DB.prepare(
        "INSERT INTO page_contributors(page_id,user_id,first_edit_at,last_edit_at) VALUES (?,?,70,120)",
      ).bind(privatePage, kat),
    ]);
    const find = async (args: Record<string, unknown>) =>
      pluginToolContracts.search_pages.outputSchema.parse(
        (await toolCall(connection.token, "search_pages", args)).result.structuredContent,
      );
    const title = await find({ query: "Sales Playbook" });
    expect(title.pages[0]).toMatchObject({ id: playbook, title: "Sales Playbook", url: `${ORIGIN}/?page=${playbook}` });
    const concept = await find({
      query: "renewal walkthrough",
      kind: "document",
      space_id: page.spaceId,
      updated_since: since(150),
    });
    expect(concept.pages).toEqual([
      expect.objectContaining({
        id: playbook,
        spaceId: page.spaceId,
        spaceName: expect.any(String),
        updatedAt: 200,
        snippet: expect.stringContaining("renewal"),
        breadcrumbs: [expect.objectContaining({ id: page.id })],
      }),
    ]);
    expect(
      (await find({ query: "Sales", sort: "recent", updated_since: since(100) })).pages.map((row) => row.id),
    ).toEqual([decoy, playbook]);
    const recent = await find({ contributor: "Kat", updated_since: since(100) });
    expect(recent.contributor).toEqual({ id: kat, name: "Kat", historySince: expect.any(Number) });
    expect(recent.pages).toEqual([
      expect.objectContaining({ id: playbook, updatedAt: 200, contributorLastEditedAt: 110 }),
    ]);
    await env.DB.batch(insertMember(otherKat, "other-kat@example.test"));
    expect(
      (await toolCall(connection.token, "search_pages", { contributor: "Kat" })).result.structuredContent,
    ).toMatchObject({ error: { code: "ambiguous_contributor" } });
    expect((await find({ contributor: kat, updated_since: since(100) })).pages.map((row) => row.id)).toEqual([
      playbook,
    ]);

    await env.DB.batch([
      env.DB.prepare("INSERT INTO space_members(space_id,user_id,role,created_at) VALUES (?,?,'viewer',1)").bind(
        privateSpace,
        user.id,
      ),
      insertPage(privateFirst, privateSpace, null, "Recent private fixture", 500),
      ...Array.from({ length: 21 }, (_, i) =>
        insertPage(crypto.randomUUID(), page.spaceId, null, `Recent fixture ${i}`, 400 + i),
      ),
    ]);
    const first = await find({ updated_since: since(100) });
    expect(first.pages).toHaveLength(20);
    expect(first.pages.map((row) => row.id)).toContain(privateFirst);
    expect(first.nextCursor).toEqual(expect.any(String));
    const visibleBefore = (await find({ updated_since: since(100), cursor: first.nextCursor })).pages.map(
      (row) => row.id,
    );
    expect(visibleBefore).toContain(privatePage);
    await env.DB.prepare("DELETE FROM space_members WHERE space_id=? AND user_id=?").bind(privateSpace, user.id).run();
    const next = await find({ updated_since: since(100), cursor: first.nextCursor });
    expect(next.pages.map((row) => row.id)).toEqual(visibleBefore.filter((id) => id !== privatePage));
    expect(
      (await toolCall(connection.token, "search_pages", { updated_since: since(200), cursor: first.nextCursor })).result
        .structuredContent,
    ).toMatchObject({ error: { code: "invalid_cursor" } });
    const legacy = btoa(JSON.stringify({ query: "Sales", offset: 1 }));
    expect((await find({ query: "Sales", cursor: legacy })).pages).toHaveLength(1);
  });

  it("rejects a modification date in seconds and accepts the same date in milliseconds or ISO form", async () => {
    const connection = await connect(await bootstrap(), "pages:read");
    const tomorrow = Date.now() + 86_400_000;
    const search = async (updated_since: string | number) =>
      (await toolCall(connection.token, "search_pages", { updated_since })).result;
    const seconds = await search(Math.floor(tomorrow / 1000));
    expect(seconds.isError).toBe(true);
    expect(seconds.content[0]!.text).toContain("Use Unix time in milliseconds, not seconds.");
    for (const value of [tomorrow, new Date(tomorrow).toISOString()])
      expect((await search(value)).structuredContent).toMatchObject({ pages: [] });
    expect((await search(tomorrow - 2 * 86_400_000)).structuredContent).toMatchObject({
      pages: [{ id: connection.page.id }],
    });
  });

  it("leaves table row detail pages out of recent and contributor searches", async () => {
    const connection = await connect(await bootstrap(), "pages:read");
    const { workspace, user, page } = connection;
    const [table, row, linkedDetail, importedDetail, edited] = Array.from({ length: 5 }, () => crypto.randomUUID());
    const insertPage = (id: string, parentId: string | null, kind: string, title: string, updatedAt: number) =>
      env.DB.prepare(
        `INSERT INTO pages(id,workspace_id,space_id,parent_id,kind,position,title,created_by,updated_by,created_at,updated_at)
         VALUES (?,?,?,?,?,'a0',?,?,?,?,?)`,
      ).bind(id, workspace.id, page.spaceId, parentId, kind, title, user.id, user.id, updatedAt, updatedAt);
    const later = Date.now() + 1_000;
    await env.DB.batch([
      insertPage(table!, null, "table", "Imported table", later),
      insertPage(edited!, null, "document", "Edited document", later + 1),
      insertPage(linkedDetail!, table!, "document", "Linked row", later + 2),
      insertPage(importedDetail!, table!, "document", "Imported row", later + 3),
      env.DB.prepare("INSERT INTO table_state(page_id,revision) VALUES (?,1)").bind(table!),
      env.DB.prepare(
        "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) VALUES (?,?,0,?,1,1)",
      ).bind(row!, table!, user.id),
      env.DB.prepare("INSERT INTO table_row_pages(row_id,page_id,created_at) VALUES (?,?,1)").bind(row!, linkedDetail!),
      env.DB.prepare(
        "INSERT INTO page_import_sources(page_id,source_path,source_role,created_at) VALUES (?,'row.md','table_row_detail',1)",
      ).bind(importedDetail!),
    ]);
    for (const args of [{}, { contributor: user.id }]) {
      const found = pluginToolContracts.search_pages.outputSchema.parse(
        (await toolCall(connection.token, "search_pages", { ...args, updated_since: later })).result.structuredContent,
      );
      expect(found.pages.map(({ id }) => id)).toEqual([edited, table]);
    }
  });

  it("lists matching member IDs when a contributor name is ambiguous or partial", async () => {
    const connection = await connect(await bootstrap(), "pages:read");
    const addMember = async (name: string) => {
      const id = crypto.randomUUID();
      await env.DB.batch([
        env.DB.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES (?,?,?,1,1)").bind(
          id,
          name,
          `${id}@example.test`,
        ),
        env.DB.prepare(
          "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES (?,?,'editor',1)",
        ).bind(connection.workspace.id, id),
      ]);
      return id;
    };
    const search = async (contributor: string) =>
      (await toolCall(connection.token, "search_pages", { contributor })).result;
    const jones = await addMember("Kat Jones");
    const unrelated = await addMember("Skat Player");
    const partial = await search("kat");
    expect(partial.structuredContent).toMatchObject({ error: { code: "contributor_not_found" } });
    expect(partial.content[0]!.text).toContain(`"Kat Jones" (${jones})`);
    expect(partial.content[0]!.text).not.toContain(unrelated);
    expect((await search(jones)).structuredContent).toMatchObject({ contributor: { id: jones, name: "Kat Jones" } });

    const marie = await addMember("Anne-Marie Dupont");
    const elodie = await addMember("Élodie Durand");
    for (const [typed, id] of [
      ["Marie", marie],
      ["anne marie", marie],
      ["élod", elodie],
      ["Elodie", elodie],
    ] as const)
      expect((await search(typed)).content[0]!.text).toContain(`(${id})`);

    const kats = [await addMember("Kat"), await addMember("Kat")];
    const ambiguous = await search("Kat");
    expect(ambiguous.structuredContent).toMatchObject({ error: { code: "ambiguous_contributor" } });
    for (const id of kats) expect(ambiguous.content[0]!.text).toContain(`"Kat" (${id})`);
    expect(ambiguous.content[0]!.text).not.toContain(jones);
    expect((await search("nobody")).content[0]!.text).toBe("No current workspace member has that exact name or ID.");
    for (let index = 0; index < 11; index += 1) await addMember(`Sam ${index}`);
    const crowded = (await search("Sam")).content[0]!.text;
    expect(crowded.match(/"Sam \d+"/g)).toHaveLength(10);
    expect(crowded).toContain("More members match");
  });

  it("asks for a new operation ID instead of returning the link of a settled proposal", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie, "pages:read pages:propose");
    const input = { space_id: connection.page.spaceId, parent_id: null, title: "Settled", markdown: "Draft" };
    const propose = async (operation_id: string) =>
      (await toolCall(connection.token, "propose_create_page", { ...input, operation_id })).result;
    const open = async (operation_id: string) =>
      pluginToolContracts.propose_create_page.outputSchema.parse((await propose(operation_id)).structuredContent);
    const update = (assignment: string, id: string) =>
      env.DB.prepare(`UPDATE mcp_sidebar_saves SET ${assignment} WHERE id=?`).bind(id).run();

    const expired = await open("expired");
    expect(await open("expired")).toEqual(expired);
    await update("expires_at=1", expired.approvalId);
    const repeated = await propose("expired");
    expect(repeated.structuredContent).toMatchObject({ error: { code: "proposal_expired", retryable: false } });
    expect(repeated.content[0]!.text).toContain("new operation_id");

    const declined = await open("declined");
    await SELF.fetch(`${declined.reviewUrl}?decision=decline`, { method: "POST", headers: { cookie, origin: ORIGIN } });
    expect((await propose("declined")).structuredContent).toMatchObject({ error: { code: "proposal_declined" } });

    const raced = await toolCall(
      connection.token,
      "propose_create_page",
      { ...input, operation_id: "raced" },
      afterDatabaseRead("FROM mcp_sidebar_saves WHERE grant_id=? AND operation_id=?", async () => {
        await update("state='declined',draft_sealed=NULL", (await open("raced")).approvalId);
      }),
    );
    expect(raced.result.structuredContent).toMatchObject({ error: { code: "proposal_declined" } });

    const failed = await open("failed");
    await update("state='failed',error_code='too_many_blocks'", failed.approvalId);
    const rejected = await propose("failed");
    expect(rejected.structuredContent).toMatchObject({ error: { code: "proposal_failed" } });
    expect(rejected.content[0]!.text).toContain("too_many_blocks");

    // The write may have landed, so the caller keeps the approval ID it needs to check.
    const unconfirmed = await open("unconfirmed");
    await update("state='approved',expires_at=1", unconfirmed.approvalId);
    expect(await open("unconfirmed")).toEqual({ ...unconfirmed, expiresAt: 1 });

    expect((await open("fresh")).approvalId).not.toBe(expired.approvalId);
  });

  it("counts open chat proposals and sidebar saves against separate limits", async () => {
    const connection = await connect(await bootstrap(), "pages:read pages:write:sidebar pages:propose");
    const input = (operation_id: string) => ({
      space_id: connection.page.spaceId,
      parent_id: null,
      title: "Limited",
      markdown: "Draft",
      operation_id,
    });
    const propose = async (id: string) =>
      (await toolCall(connection.token, "propose_create_page", input(id))).result.structuredContent;
    const prepare = async (id: string) =>
      (
        await toolCall(
          connection.token,
          PREPARE_SIDEBAR_SAVE,
          { change: { kind: "create", input: input(id) } },
          env,
          APPS_UI_CAPABILITIES,
        )
      ).result.structuredContent;
    for (const [create, prefix] of [
      [propose, "chat"],
      [prepare, "sidebar"],
    ] as const) {
      for (let index = 0; index < 10; index += 1)
        expect(await create(`${prefix}-${index}`)).toMatchObject({ approvalId: expect.any(String) });
      expect(await create(`${prefix}-10`)).toMatchObject({ error: { code: "too_many_pending_saves" } });
    }
  });

  it("creates and appends from chat only after review and recovers the original receipt", async () => {
    const cookie = await bootstrap();
    const direct = await connect(cookie);
    const issued = await issueCode(cookie, "pages:read pages:propose");
    const exchange = await exchangeTokens(issued.tokenRequest);
    expect(exchange.status).toBe(200);
    const tokens = await exchange.json<{ access_token: string; refresh_token: string; scope: string }>();
    expect(tokens.scope).toBe("pages:read pages:propose");
    let token = tokens.access_token;
    const { result } = await discoveryCall(token, "tools/list");
    const tools = Object.fromEntries(result.tools!.map((tool) => [tool.name, tool]));
    for (const name of ["propose_create_page", "propose_append_page", "get_operation_status"]) {
      expect(tools[name]).toMatchObject({
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: ["pages:read", "pages:propose"] }],
          ui: { visibility: ["model", "app"] },
        },
      });
    }
    for (const name of ["create_page", "update_page", PREPARE_SIDEBAR_SAVE]) expect(tools[name]).toBeUndefined();
    const spaces = spacesResultSchema.parse((await toolCall(token, "list_spaces", {})).result.structuredContent);
    expect(spaces).toMatchObject({
      writeAccess: { markdownWritesEnabled: true, connector: { direct: false, conversationReview: true } },
      spaces: [{ id: direct.page.spaceId, canEdit: false, memberCanCreate: true }],
    });

    const create = {
      space_id: direct.page.spaceId,
      parent_id: direct.page.id,
      title: "Reviewed follow-up",
      markdown: "A note from chat.",
      operation_id: "chat-create",
    };
    const readOnly = await connect(cookie, "pages:read");
    const denied = await rawToolCall(readOnly.token, "propose_create_page", create);
    expect(denied.status).toBe(403);
    expect(denied.headers.get("www-authenticate")).toContain('scope="pages:read pages:propose"');
    expect((await rawToolCall(token, "create_page", create)).headers.has("www-authenticate")).toBe(false);
    const proposeCreate = async (input: typeof create) =>
      pluginToolContracts.propose_create_page.outputSchema.parse(
        (await toolCall(token, "propose_create_page", input)).result.structuredContent,
      );
    const status = async (approvalId: string) =>
      pluginToolContracts.get_operation_status.outputSchema.parse(
        (await toolCall(token, "get_operation_status", { approval_id: approvalId })).result.structuredContent,
      );
    const decision = (reviewUrl: string, approve = true) =>
      SELF.fetch(`${reviewUrl}?decision=${approve ? "approve" : "decline"}`, {
        method: "POST",
        headers: { cookie, origin: ORIGIN },
      });
    const oversized = {
      ...create,
      markdown: Array.from({ length: 101 }, (_, index) => `Paragraph ${index}`).join("\n\n"),
      operation_id: "chat-create-oversized",
    };
    expect((await toolCall(token, "propose_create_page", oversized)).result.structuredContent).toMatchObject({
      error: { code: "too_many_blocks" },
    });
    expect(
      await env.DB.prepare("SELECT COUNT(*) count FROM mcp_sidebar_saves WHERE operation_id=?")
        .bind(oversized.operation_id)
        .first(),
    ).toEqual({ count: 0 });
    const pending = await proposeCreate(create);
    expect(await proposeCreate(create)).toEqual(pending);
    expect(await status(pending.approvalId)).toEqual({ state: "pending" });
    const pageCount = () => env.DB.prepare("SELECT COUNT(*) count FROM pages WHERE title=?").bind(create.title).first();
    expect(await pageCount()).toEqual({ count: 0 });
    expect(await (await SELF.fetch(pending.reviewUrl, { headers: { cookie } })).text()).toContain(create.markdown);
    expect((await decision(pending.reviewUrl)).status).toBe(200);
    expect((await decision(pending.reviewUrl)).status).toBe(200);
    expect(await pageCount()).toEqual({ count: 1 });
    const rotated = await exchangeTokens({
      grant_type: "refresh_token",
      client_id: issued.clientId,
      resource: RESOURCE,
      refresh_token: tokens.refresh_token,
    });
    expect(rotated.status).toBe(200);
    token = (await rotated.json<{ access_token: string }>()).access_token;
    const saved = await status(pending.approvalId);
    expect(saved).toMatchObject({ state: "saved", receipt: { title: create.title, operationId: create.operation_id } });
    const child = saved.receipt!;
    expect(child.url).toBe(`${ORIGIN}/?page=${child.id}`);
    const read = async (id = direct.page.id) =>
      documentResultSchema.parse((await toolCall(token, "fetch_page", { page_id: id })).result.structuredContent);
    expect(await read(child.id)).toMatchObject({
      parentId: direct.page.id,
      markdown: expect.stringContaining(create.markdown),
    });

    const { nativeId } = await seedCommentBlocks(direct);
    expect(
      (
        await toolCall(direct.token, "create_comment", {
          page_id: direct.page.id,
          block_id: nativeId,
          body: "Keep this anchor",
          operation_id: "append-anchor",
        })
      ).result.isError,
    ).not.toBe(true);
    const before = await read();
    expect(before.writeAccess).toMatchObject({ memberCanEdit: true, locked: false });
    const append = {
      page_id: before.id,
      expected_revision: before.revision,
      expected_content_epoch: before.contentEpoch,
      markdown: "An appended paragraph.",
      operation_id: "chat-append",
    };
    const appendCall = async (input: typeof append) => (await toolCall(token, "propose_append_page", input)).result;
    const proposeAppend = async (input: typeof append) =>
      pluginToolContracts.propose_append_page.outputSchema.parse((await appendCall(input)).structuredContent);
    expect((await appendCall({ ...append, markdown: "  " })).structuredContent).toMatchObject({
      error: { code: "empty_append" },
    });
    const stale = await proposeAppend({ ...append, operation_id: "chat-stale" });
    const decline = await proposeAppend({ ...append, operation_id: "chat-decline" });
    expect((await decision(decline.reviewUrl, false)).status).toBe(200);
    expect(await status(decline.approvalId)).toEqual({ state: "declined" });
    const expires = await proposeAppend({ ...append, operation_id: "chat-expired" });
    await env.DB.prepare("UPDATE mcp_sidebar_saves SET expires_at=1 WHERE id=?").bind(expires.approvalId).run();
    expect(await status(expires.approvalId)).toEqual({ state: "expired" });
    expect((await decision(expires.reviewUrl)).status).toBe(410);
    const locked = await proposeAppend({ ...append, operation_id: "chat-locked" });
    await env.DB.prepare("UPDATE pages SET locked_at=1 WHERE id=?").bind(before.id).run();
    expect((await decision(locked.reviewUrl)).status).toBe(409);
    expect(await status(locked.approvalId)).toEqual({ state: "failed", errorCode: "page_locked" });
    await env.DB.prepare("UPDATE pages SET locked_at=NULL WHERE id=?").bind(before.id).run();
    const proposal = await proposeAppend(append);
    expect((await read()).markdown).toBe(before.markdown);
    const preview = await (await SELF.fetch(proposal.reviewUrl, { headers: { cookie } })).text();
    expect(preview).toContain("Append to");
    expect(preview).toContain(append.markdown);
    expect(preview).not.toContain("Current Markdown");
    expect(
      (await Promise.all([decision(proposal.reviewUrl), decision(proposal.reviewUrl)])).map((r) => r.status),
    ).toEqual([200, 200]);
    const appended = await status(proposal.approvalId);
    expect(appended).toMatchObject({ state: "saved", receipt: { id: before.id, operationId: append.operation_id } });
    expect(await proposeAppend(append)).toEqual(proposal);
    expect((await appendCall({ ...append, markdown: "Changed input" })).structuredContent).toMatchObject({
      error: { code: "operation_id_reused" },
    });
    await env.DB.prepare("DELETE FROM oauth_operation_receipts WHERE operation_id=?").bind(append.operation_id).run();
    expect(await status(proposal.approvalId)).toEqual(appended);
    expect((await decision(stale.reviewUrl)).status).toBe(409);
    expect(await status(stale.approvalId)).toEqual({ state: "failed", errorCode: "page_changed" });
    const after = await read();
    expect(after.markdown.startsWith(before.markdown.trimEnd())).toBe(true);
    expect(after.markdown.split(append.markdown)).toHaveLength(2);
    expect(
      await env.DB.prepare("SELECT block_id FROM comment_threads WHERE page_id=?").bind(before.id).first(),
    ).toEqual({ block_id: nativeId });
    const otherGrant = await connect(cookie, "pages:read pages:propose");
    expect(
      (await toolCall(otherGrant.token, "get_operation_status", { approval_id: proposal.approvalId })).result
        .structuredContent,
    ).toMatchObject({ error: { code: "save_unavailable" } });
    const revoked = await proposeCreate({ ...create, title: "Revoked chat draft", operation_id: "chat-revoked" });
    expect((await toggleMcp(cookie, false)).status).toBe(200);
    expect((await decision(revoked.reviewUrl)).status).toBe(404);
    expect(await env.DB.prepare("SELECT id FROM pages WHERE title='Revoked chat draft'").first()).toBeNull();
  });

  it("creates and replaces documents only after the member approves a sidebar save in NoteFlare", async () => {
    const scopes = "pages:read pages:write:sidebar";
    const cookie = await bootstrap();
    const issued = await issueCode(cookie, scopes);
    const response = await exchangeTokens(issued.tokenRequest);
    expect(response.status).toBe(200);
    const { access_token: token, scope } = await response.json<{ access_token: string; scope: string }>();
    expect(scope).toBe(scopes);

    const call = (name: string, args: Record<string, unknown>) =>
      toolCall(token, name, args, env, APPS_UI_CAPABILITIES);
    const { result } = await discoveryCall(token, "tools/list", {}, env, APPS_UI_CAPABILITIES);
    const tools = Object.fromEntries(result.tools!.map((tool) => [tool.name, tool]));
    expect(tools.open_noteflare).toMatchObject({
      _meta: {
        ui: { resourceUri: PLUGIN_UI_URI, visibility: ["app"] },
        "openai/ui": { entrypoints: [{ type: "global" }] },
      },
    });
    expect(tools.search_pages).toMatchObject({ _meta: { ui: { visibility: ["model", "app"] } } });
    for (const name of [PREPARE_SIDEBAR_SAVE, SIDEBAR_SAVE_STATUS]) {
      expect(tools[name]).toMatchObject({
        _meta: {
          securitySchemes: [{ type: "oauth2", scopes: ["pages:read", "pages:write:sidebar"] }],
          ui: { visibility: ["app"] },
        },
      });
    }
    expect(tools.create_page).toBeUndefined();
    expect(tools.update_page).toBeUndefined();
    expect(tools.create_comment).toBeUndefined();
    expect(tools.update_notifications).toBeUndefined();

    const spaces = spacesResultSchema.parse((await call("list_spaces", {})).result.structuredContent);
    const destination = spaces.spaces.find((space) => space.canEdit)!;
    const create = {
      space_id: destination.id,
      title: "Sidebar pilot page",
      markdown: "Initial sidebar draft",
      operation_id: "sidebar-create",
    };
    const rawCreate = await rawToolCall(token, "create_page", create, env, APPS_UI_CAPABILITIES);
    expect(rawCreate.status).toBe(403);
    expect(rawCreate.headers.has("www-authenticate")).toBe(false);
    const prepare = async (change: Record<string, unknown>) =>
      pluginToolContracts[PREPARE_SIDEBAR_SAVE].outputSchema.parse(
        (await call(PREPARE_SIDEBAR_SAVE, { change })).result.structuredContent,
      );
    const status = async (approvalId: string) =>
      pluginToolContracts[SIDEBAR_SAVE_STATUS].outputSchema.parse(
        (await call(SIDEBAR_SAVE_STATUS, { approval_id: approvalId })).result.structuredContent,
      );
    const decision = (url: string, value = "approve", origin = ORIGIN) =>
      SELF.fetch(`${url}?decision=${value}`, { method: "POST", headers: { cookie, origin } });
    const pending = await prepare({ kind: "create", input: create });
    expect(await prepare({ kind: "create", input: create })).toEqual(pending);
    expect(
      (await call(PREPARE_SIDEBAR_SAVE, { change: { kind: "create", input: { ...create, markdown: "changed" } } }))
        .result.structuredContent,
    ).toMatchObject({ error: { code: "operation_id_reused" } });
    expect(await status(pending.approvalId)).toEqual({ state: "pending" });
    expect(await env.DB.prepare("SELECT id FROM pages WHERE title=?").bind(create.title).first()).toBeNull();
    const anonymous = await SELF.fetch(pending.reviewUrl, { redirect: "manual" });
    expect(anonymous.status).toBe(302);
    expect(new URL(anonymous.headers.get("location")!).searchParams.get("mcpSave")).toBe(pending.approvalId);
    expect((await decision(pending.reviewUrl, "approve", "https://unrelated.example")).status).toBe(403);
    const review = await SELF.fetch(pending.reviewUrl, { headers: { cookie } });
    expect(review.status).toBe(200);
    expect(review.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    // Under no-referrer a browser would send "Origin: null" on the approval POST, which is rejected.
    expect(review.headers.get("referrer-policy")).toBe("same-origin");
    expect((await decision(pending.reviewUrl, "approve", "null")).status).toBe(403);
    expect(await review.text()).toContain("Initial sidebar draft");
    expect(await env.DB.prepare("SELECT id FROM pages WHERE title=?").bind(create.title).first()).toBeNull();
    const approvals = await Promise.all([decision(pending.reviewUrl), decision(pending.reviewUrl)]);
    expect(approvals.map((approvalResponse) => approvalResponse.status)).toEqual([200, 200]);
    const saved = await status(pending.approvalId);
    expect(saved.state).toBe("saved");
    const page = saved.receipt!;
    expect(await env.DB.prepare("SELECT COUNT(*) count FROM pages WHERE title=?").bind(create.title).first()).toEqual({
      count: 1,
    });
    expect(
      await env.DB.prepare("SELECT draft_sealed FROM mcp_sidebar_saves WHERE id=?").bind(pending.approvalId).first(),
    ).toEqual({ draft_sealed: null });

    const read = async () =>
      documentResultSchema.parse((await call("fetch_page", { page_id: page.id })).result.structuredContent);
    const before = await read();
    expect(before).toMatchObject({ canEdit: true, markdown: expect.stringContaining("Initial sidebar draft") });
    const update = {
      page_id: page.id,
      command: { type: "replace_content", replace_content: { new_str: "Sidebar update" } },
      operation_id: "sidebar-update",
      expected_revision: before.revision,
      expected_content_epoch: before.contentEpoch,
    };
    const rawUpdate = await rawToolCall(token, "update_page", update, env, APPS_UI_CAPABILITIES);
    expect(rawUpdate.status).toBe(403);
    const declined = await prepare({ kind: "update", input: { ...update, operation_id: "sidebar-decline" } });
    expect((await decision(declined.reviewUrl, "decline")).status).toBe(200);
    expect(await status(declined.approvalId)).toEqual({ state: "declined" });
    const stale = await prepare({ kind: "update", input: { ...update, operation_id: "sidebar-stale" } });
    const replacement = await prepare({ kind: "update", input: update });
    expect((await read()).markdown).toBe(before.markdown);
    expect(await (await SELF.fetch(replacement.reviewUrl, { headers: { cookie } })).text()).toContain(
      "Current Markdown",
    );
    expect((await decision(replacement.reviewUrl)).status).toBe(200);
    const replaced = await status(replacement.approvalId);
    expect(replaced).toMatchObject({ state: "saved" });
    await env.DB.batch([
      env.DB.prepare("DELETE FROM oauth_operation_receipts WHERE operation_id=?").bind(update.operation_id),
      env.DB.prepare("UPDATE mcp_sidebar_saves SET expires_at=? WHERE id=?").bind(
        Date.now() - 1_000,
        replacement.approvalId,
      ),
    ]);
    expect(await status(replacement.approvalId)).toEqual(replaced);
    expect((await decision(stale.reviewUrl)).status).toBe(409);
    expect(await status(stale.approvalId)).toEqual({ state: "failed", errorCode: "page_changed" });
    expect((await read()).markdown.match(/Sidebar update/g)).toHaveLength(1);
    const revoked = await prepare({
      kind: "create",
      input: { ...create, title: "Revoked", operation_id: "sidebar-revoked" },
    });
    expect((await toggleMcp(cookie, false)).status).toBe(200);
    expect((await decision(revoked.reviewUrl)).status).toBe(404);
    expect((await toggleMcp(cookie, true)).status).toBe(200);
    expect((await decision(revoked.reviewUrl)).status).toBe(404);
    expect(await env.DB.prepare("SELECT id FROM pages WHERE title='Revoked'").first()).toBeNull();
  });

  it("finishes sidebar saves approved in time when the window closes during the write", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie, "pages:read pages:write:sidebar");
    const call = (name: string, args: Record<string, unknown>) =>
      toolCall(connection.token, name, args, env, APPS_UI_CAPABILITIES);
    const title = "Creation across approval expiry";
    const prepared = await call(PREPARE_SIDEBAR_SAVE, {
      change: {
        kind: "create",
        input: { space_id: connection.page.spaceId, operation_id: "expiring-create", title, markdown: "Draft" },
      },
    });
    const { approvalId, reviewUrl } = pluginToolContracts[PREPARE_SIDEBAR_SAVE].outputSchema.parse(
      prepared.result.structuredContent,
    );
    const status = async () => (await call(SIDEBAR_SAVE_STATUS, { approval_id: approvalId })).result.structuredContent;
    const now = Date.now();
    const expiry = now + 10_000;
    await env.DB.prepare("UPDATE mcp_sidebar_saves SET expires_at=? WHERE id=?").bind(expiry, approvalId).run();

    let arrive!: () => void;
    let release!: () => void;
    const atPublication = new Promise<void>((resolve) => {
      arrive = resolve;
    });
    const publish = new Promise<void>((resolve) => {
      release = resolve;
    });
    const publicationStatements = new WeakSet<D1PreparedStatement>();
    const beforePublish = {
      ...env,
      DB: new Proxy(env.DB, {
        get(target, method) {
          if (method === "prepare")
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (!sql.includes("UPDATE oauth_operation_receipts SET result_json=?")) return statement;
              return new Proxy(statement, {
                get(targetStatement, key) {
                  if (key === "bind")
                    return (...values: unknown[]) => {
                      const bound = targetStatement.bind(...values);
                      publicationStatements.add(bound);
                      return bound;
                    };
                  const value = Reflect.get(targetStatement, key, targetStatement);
                  return typeof value === "function" ? value.bind(targetStatement) : value;
                },
              });
            };
          if (method === "batch")
            return async (statements: D1PreparedStatement[]) => {
              if (statements.some((statement) => publicationStatements.has(statement))) {
                arrive();
                await publish;
              }
              return target.batch(statements);
            };
          const value = Reflect.get(target, method, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    const context = createExecutionContext();
    const approve = (bindings: Env) =>
      sidebarSaveReview(
        new Request(`${reviewUrl}?decision=approve`, { method: "POST", headers: { cookie, origin: ORIGIN } }),
        bindings,
        context,
        approvalId,
      );
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const first = approve(beforePublish);
    try {
      await Promise.race([
        atPublication,
        first.then((result) => {
          throw new Error(`First approval ended before publication with HTTP ${result.status}`);
        }),
      ]);
      const afterDecision = afterDatabaseRead(
        "SELECT * FROM mcp_sidebar_saves WHERE id=?",
        async () => {
          clock.mockReturnValue(expiry + 1);
        },
        2,
      );
      const second = await approve(afterDecision);
      expect(second.status).toBe(200);
      expect(await second.text()).toContain("Document saved");
      const row = (id: string) =>
        env.DB.prepare("SELECT state,error_code FROM mcp_sidebar_saves WHERE id=?").bind(id).first();
      expect(await row(approvalId)).toEqual({ state: "saved", error_code: null });
      release();
      expect((await first).status).toBe(200);
      const saved = pluginToolContracts[SIDEBAR_SAVE_STATUS].outputSchema.parse(await status());
      expect(saved).toMatchObject({ state: "saved", receipt: { title, operationId: "expiring-create" } });
      expect(await env.DB.prepare("SELECT COUNT(*) count FROM pages WHERE title=?").bind(title).first()).toEqual({
        count: 1,
      });

      const before = documentResultSchema.parse(
        (await call("fetch_page", { page_id: saved.receipt!.id })).result.structuredContent,
      );
      const replacement = pluginToolContracts[PREPARE_SIDEBAR_SAVE].outputSchema.parse(
        (
          await call(PREPARE_SIDEBAR_SAVE, {
            change: {
              kind: "update",
              input: {
                page_id: before.id,
                command: { type: "replace_content", replace_content: { new_str: "Approved in time" } },
                operation_id: "expiring-update",
                expected_revision: before.revision,
                expected_content_epoch: before.contentEpoch,
              },
            },
          })
        ).result.structuredContent,
      );
      const deadline = Date.now() + 10_000;
      await env.DB.prepare("UPDATE mcp_sidebar_saves SET expires_at=? WHERE id=?")
        .bind(deadline, replacement.approvalId)
        .run();
      const replaced = await sidebarSaveReview(
        new Request(`${replacement.reviewUrl}?decision=approve`, {
          method: "POST",
          headers: { cookie, origin: ORIGIN },
        }),
        afterDatabaseRead(
          "SELECT * FROM mcp_sidebar_saves WHERE id=?",
          async () => {
            clock.mockReturnValue(deadline + 1);
          },
          2,
        ),
        context,
        replacement.approvalId,
      );
      expect(replaced.status).toBe(200);
      expect(await row(replacement.approvalId)).toEqual({ state: "saved", error_code: null });
      expect(
        (await call(SIDEBAR_SAVE_STATUS, { approval_id: replacement.approvalId })).result.structuredContent,
      ).toMatchObject({ state: "saved", receipt: { id: before.id, operationId: "expiring-update" } });
      expect(
        documentResultSchema.parse((await call("fetch_page", { page_id: before.id })).result.structuredContent)
          .markdown,
      ).toContain("Approved in time");
      await env.DB.prepare("UPDATE pages SET archived_at=? WHERE id=?").bind(Date.now(), saved.receipt!.id).run();
      expect(await status()).toEqual({ state: "saved", errorCode: "page_unavailable" });
    } finally {
      release();
      try {
        await first;
        await waitOnExecutionContext(context);
      } finally {
        clock.mockRestore();
      }
    }
  });

  it("withholds sidebar writes from clients without MCP Apps support", async () => {
    const issued = await issueCode(await bootstrap(), "pages:read pages:write:sidebar");
    const { access_token: token } = await (await exchangeTokens(issued.tokenRequest)).json<{ access_token: string }>();

    const { result } = await discoveryCall(token, "tools/list");
    const names = result.tools!.map((tool) => tool.name);
    expect(names).toEqual(expect.arrayContaining(["search_pages", "fetch_page", "list_spaces", "open_noteflare"]));
    expect(names).not.toContain("create_page");
    expect(names).not.toContain("update_page");
    expect(names).not.toContain(PREPARE_SIDEBAR_SAVE);
    expect(names).not.toContain(SIDEBAR_SAVE_STATUS);

    const spaces = spacesResultSchema.parse((await toolCall(token, "list_spaces", {})).result.structuredContent);
    expect(spaces.spaces.length).toBeGreaterThan(0);
    expect(spaces.spaces.every((space) => !space.canEdit)).toBe(true);
    const listed = pagesResultSchema.parse(
      (await toolCall(token, "list_pages", { space_id: spaces.spaces[0]!.id })).result.structuredContent,
    );
    expect(listed.pages.length).toBeGreaterThan(0);
    expect(listed.pages.every((page) => !page.canEdit)).toBe(true);
    const document = listed.pages.find((page) => page.kind === "document")!;
    const fetched = documentResultSchema.parse(
      (await toolCall(token, "fetch_page", { page_id: document.id })).result.structuredContent,
    );
    expect(fetched.canEdit).toBe(false);

    const pages = () => env.DB.prepare("SELECT COUNT(*) count FROM pages").first<{ count: number }>();
    const before = await pages();
    const input = {
      space_id: spaces.spaces[0]!.id,
      title: "Unavailable sidebar draft",
      markdown: "Draft content",
      operation_id: "sidebar-without-apps",
    };
    const create = await rawToolCall(token, PREPARE_SIDEBAR_SAVE, { change: { kind: "create", input } });
    expect(create.status).toBe(400);
    expect(await create.json()).toMatchObject({
      id: 1,
      error: { code: -32021, data: { requiredCapabilities: APPS_UI_CAPABILITIES } },
    });
    expect(await pages()).toEqual(before);
  });

  it("keeps expired approvals and approvals from a different member from writing", async () => {
    const owner = await bootstrap();
    const connection = await connect(owner, "pages:read pages:write:sidebar");
    const invited = await SELF.fetch(`${ORIGIN}/api/invites`, {
      method: "POST",
      headers: { cookie: owner, origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({ role: "editor" }),
    });
    expect(invited.status).toBe(201);
    const { invite } = await invited.json<{ invite: { token: string } }>();
    const accepted = await SELF.fetch(`${ORIGIN}/api/invites/accept`, {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/json" },
      body: JSON.stringify({
        token: invite.token,
        name: "Another editor",
        email: "another@example.test",
        password: "password123",
      }),
    });
    const other = await enrollAccount(accepted, invite.token);
    const draft = {
      kind: "create",
      input: {
        space_id: connection.page.spaceId,
        title: "Approval guard",
        markdown: "Private draft",
        operation_id: "approval-guard",
      },
    };
    const prepared = await toolCall(
      connection.token,
      PREPARE_SIDEBAR_SAVE,
      { change: draft },
      env,
      APPS_UI_CAPABILITIES,
    );
    const { approvalId, reviewUrl } = pluginToolContracts[PREPARE_SIDEBAR_SAVE].outputSchema.parse(
      prepared.result.structuredContent,
    );
    const response = await SELF.fetch(reviewUrl, { headers: { cookie: other } });
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain("Private draft");
    expect(
      (
        await SELF.fetch(`${reviewUrl}?decision=approve`, {
          method: "POST",
          headers: { cookie: other, origin: ORIGIN },
        })
      ).status,
    ).toBe(404);
    await env.DB.prepare("UPDATE mcp_sidebar_saves SET expires_at=0 WHERE id=?").bind(approvalId).run();
    expect(
      (
        await SELF.fetch(`${reviewUrl}?decision=approve`, {
          method: "POST",
          headers: { cookie: owner, origin: ORIGIN },
        })
      ).status,
    ).toBe(410);
    expect(
      (await toolCall(connection.token, SIDEBAR_SAVE_STATUS, { approval_id: approvalId }, env, APPS_UI_CAPABILITIES))
        .result.structuredContent,
    ).toEqual({ state: "expired" });
    expect(await env.DB.prepare("SELECT id FROM pages WHERE title='Approval guard'").first()).toBeNull();
  });

  it("refuses stale sidebar drafts and settles saves whose page changed or became unavailable", async () => {
    const cookie = await bootstrap();
    const connection = await connect(cookie, "pages:read pages:write:sidebar");
    const call = (name: string, args: Record<string, unknown>) =>
      toolCall(connection.token, name, args, env, APPS_UI_CAPABILITIES);
    const prepare = async (change: Record<string, unknown>) =>
      (await call(PREPARE_SIDEBAR_SAVE, { change })).result.structuredContent;
    const approval = async (change: Record<string, unknown>) =>
      pluginToolContracts[PREPARE_SIDEBAR_SAVE].outputSchema.parse(await prepare(change));
    const status = async (approvalId: string) =>
      pluginToolContracts[SIDEBAR_SAVE_STATUS].outputSchema.parse(
        (await call(SIDEBAR_SAVE_STATUS, { approval_id: approvalId })).result.structuredContent,
      );
    const approve = (url: string) =>
      SELF.fetch(`${url}?decision=approve`, { method: "POST", headers: { cookie, origin: ORIGIN } });
    const saves = () => env.DB.prepare("SELECT COUNT(*) count FROM mcp_sidebar_saves").first<{ count: number }>();

    const before = documentResultSchema.parse(
      (await call("fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    const update = (operation: string, changes: Record<string, unknown> = {}) => ({
      kind: "update",
      input: {
        page_id: connection.page.id,
        command: { type: "replace_content", replace_content: { new_str: `Draft ${operation}` } },
        operation_id: operation,
        expected_revision: before.revision,
        expected_content_epoch: before.contentEpoch,
        ...changes,
      },
    });
    expect(await prepare(update("stale-revision", { expected_revision: before.revision + 1 }))).toMatchObject({
      error: { code: "page_changed" },
    });
    expect(await prepare(update("unknown-epoch", { expected_content_epoch: 999_999 }))).toMatchObject({
      error: { code: "page_changed" },
    });
    expect(await saves()).toEqual({ count: 0 });

    const first = await approval(update("first"));
    const overtaken = await approval(update("overtaken"));
    const spaceList = await call("list_spaces", {});
    expect(spaceList.result).toMatchObject({
      _meta: {
        "noteflare/openReviews": expect.arrayContaining([
          { id: first.approvalId, pageId: connection.page.id, epoch: before.contentEpoch, reviewUrl: first.reviewUrl },
        ]),
      },
    });
    expect(JSON.stringify(spaceList.result.structuredContent)).not.toContain(first.approvalId);
    expect(JSON.stringify(spaceList.result)).not.toContain("Draft first");
    expect((await approve(first.reviewUrl)).status).toBe(200);
    expect(await prepare(update("first"))).toEqual(first);
    expect(await prepare(update("first", { expected_revision: before.revision + 1 }))).toMatchObject({
      error: { code: "operation_id_reused" },
    });
    const preview = await SELF.fetch(overtaken.reviewUrl, { headers: { cookie } });
    expect(preview.status).toBe(409);
    const previewText = await preview.text();
    expect(previewText).toContain("The document changed");
    expect(previewText).not.toContain("<form");
    expect(await status(overtaken.approvalId)).toEqual({ state: "failed", errorCode: "page_changed" });

    expect(await status(first.approvalId)).toMatchObject({ state: "saved" });
    const current = documentResultSchema.parse(
      (await call("fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    const waiting = await approval(update("waiting", { expected_revision: current.revision }));
    await env.DB.prepare("UPDATE pages SET archived_at=? WHERE id=?").bind(Date.now(), connection.page.id).run();
    expect(await status(waiting.approvalId)).toEqual({ state: "pending", errorCode: "page_unavailable" });
    const tracked = () =>
      env.DB.prepare("SELECT state,draft_sealed FROM mcp_sidebar_saves WHERE id=?").bind(waiting.approvalId).first();
    expect(await tracked()).toMatchObject({ state: "pending", draft_sealed: expect.any(String) });
    expect((await SELF.fetch(waiting.reviewUrl, { headers: { cookie } })).status).toBe(404);
    expect(await status(waiting.approvalId)).toEqual({ state: "failed", errorCode: "page_unavailable" });
    expect(await tracked()).toEqual({ state: "failed", draft_sealed: null });
    expect(await status(first.approvalId)).toEqual({ state: "saved", errorCode: "page_unavailable" });
    expect(await status(overtaken.approvalId)).toEqual({ state: "failed", errorCode: "page_changed" });
    expect((await SELF.fetch(first.reviewUrl, { headers: { cookie } })).status).toBe(200);
  });

  it("discovers composer mentions and resolves page references with current authorization", async () => {
    const connection = await connect(await bootstrap());
    const { id } = connection.page;
    const uri = `noteflare://pages/${id}`;
    const bindings = { ...env, CHATGPT_PLUGIN_ID: "noteflare-test", CHATGPT_PLUGIN_MARKETPLACE: "pilot" };
    const discovery = await discoveryCall(connection.token, "server/discover", {}, bindings);
    expect(discovery.result.capabilities?.extensions).toMatchObject({
      "openai/mentions": { searchTool: MENTION_SEARCH_TOOL },
    });
    const blank = await toolCall(connection.token, MENTION_SEARCH_TOOL, { query: " " }, bindings);
    expect(blank.result).toMatchObject({ content: [], structuredContent: { items: [] } });
    await env.DB.prepare("UPDATE pages SET title='Pilot Runbook' WHERE id=?").bind(id).run();
    const mentions = await toolCall(connection.token, MENTION_SEARCH_TOOL, { query: "pilot" }, bindings);
    expect(mentions.result).toMatchObject({
      content: [],
      structuredContent: { items: [{ type: "resource_link", name: "Pilot Runbook", uri }] },
    });
    const resource = await discoveryCall(connection.token, "resources/read", { uri }, bindings);
    const descriptor = JSON.parse(resource.result.contents![0]!.text);
    expect(descriptor).toEqual({
      id,
      title: "Pilot Runbook",
      kind: "document",
      url: `${ORIGIN}/?page=${id}`,
      readTool: "fetch_page",
      chatgptLinks: {
        web: `https://chatgpt.com/plugins/noteflare-test/app/open_noteflare?path=%2Fpages%2F${id}`,
        desktop: `codex://plugins/noteflare-test@pilot/app/open_noteflare?path=%2Fpages%2F${id}`,
        ios: `chatgpt://plugins/noteflare-test@pilot/app/open_noteflare?path=%2Fpages%2F${id}`,
      },
    });
    const fetched = await toolCall(connection.token, "fetch_page", { page_id: id }, bindings);
    expect(fetched.result.structuredContent).toMatchObject({ chatgptLinks: descriptor.chatgptLinks });
    await env.DB.prepare("UPDATE pages SET archived_at=1 WHERE id=?").bind(id).run();
    expect((await discoveryCall(connection.token, "resources/read", { uri }, bindings)).error?.code).toBe(-32602);
    expect(
      (await toolCall(connection.token, MENTION_SEARCH_TOOL, { query: "pilot" })).result.structuredContent,
    ).toEqual({ items: [] });
    await env.DB.prepare("UPDATE oauth_grants SET scopes='pages:write' WHERE id=?").bind(connection.grantId).run();
    const writeOnly = await discoveryCall(connection.token, "server/discover");
    expect(writeOnly.result.capabilities?.extensions ?? {}).not.toHaveProperty("openai/mentions");
  });

  it("fills composer mention slots with visible matches before applying the limit", async () => {
    const connection = await connect(await bootstrap());
    const { user, workspace, page } = connection;
    const hidden = "hidden-row-detail";
    await env.DB.batch([
      env.DB.prepare("UPDATE pages SET title='Deploy guide', updated_at=1 WHERE id=?").bind(page.id),
      ...[hidden, ...Array.from({ length: 35 }, (_, index) => `hidden-child-${index}`)].map((id, index) =>
        env.DB.prepare(
          `INSERT INTO pages(id,workspace_id,space_id,parent_id,kind,position,title,created_by,updated_by,created_at,updated_at)
           VALUES(?,?,?,?,'document',?,'Deploy guide',?,?,1,2)`,
        ).bind(id, workspace.id, page.spaceId, index ? hidden : page.id, `h${index}`, user.id, user.id),
      ),
      env.DB.prepare(
        "INSERT INTO page_import_sources(page_id,source_path,source_role,created_at) VALUES(?,'hidden.md','table_row_detail',1)",
      ).bind(hidden),
    ]);
    const matches = await toolCall(connection.token, MENTION_SEARCH_TOOL, { query: "Deploy guide" });
    expect(matches.result.structuredContent).toEqual({
      items: [
        {
          type: "resource_link",
          name: "Deploy guide",
          uri: `noteflare://pages/${page.id}`,
          title: expect.stringContaining("Deploy guide"),
          mimeType: "application/json",
        },
      ],
    });
  });

  it("serves a self-contained UI resource through assets with an empty external resource policy", async () => {
    const connection = await connect(await bootstrap());
    const bindings = {
      ...env,
      ASSETS: {
        fetch: vi.fn().mockResolvedValue(
          new Response('<html><meta name="noteflare-plugin-ui" content="0.1.0"></html>', {
            headers: { "content-type": "text/html" },
          }),
        ),
      },
    } as unknown as Env;
    const resource = await discoveryCall(connection.token, "resources/read", { uri: PLUGIN_UI_URI }, bindings);
    expect(resource.result.contents![0]).toMatchObject({
      mimeType: "text/html;profile=mcp-app",
      _meta: {
        ui: { csp: { connectDomains: [], resourceDomains: [], frameDomains: [] } },
        "openai/ui": { availableDisplayModes: ["inline", "fullscreen"] },
      },
    });
    expect(resource.result.contents![0]!.text).toContain('name="noteflare-plugin-ui"');
  });

  it("filters private spaces and hidden navigation pages and applies effective write permissions", async () => {
    const connection = await connect(await bootstrap());
    const privateId = crypto.randomUUID();
    const privatePage = crypto.randomUUID();
    const hiddenId = crypto.randomUUID();
    const stagedId = crypto.randomUUID();
    const replacementOwner = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES (?,'Other owner','navigation-owner@example.test',1,1)",
      ).bind(replacementOwner),
      env.DB.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES (?,?,'owner',1)").bind(
        connection.workspace.id,
        replacementOwner,
      ),
      env.DB.prepare("UPDATE workspace_members SET role='editor' WHERE workspace_id=? AND user_id=?").bind(
        connection.workspace.id,
        connection.user.id,
      ),
      env.DB.prepare(
        "INSERT INTO spaces(id,workspace_id,name,slug,visibility,position,created_at,updated_at) VALUES (?,?,'Secret','secret','private','b0',1,1)",
      ).bind(privateId, connection.workspace.id),
      env.DB.prepare(
        "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,'document','a0','Private runbook',?,?,1,1)",
      ).bind(privatePage, connection.workspace.id, privateId, connection.user.id, connection.user.id),
      env.DB.prepare("UPDATE pages SET is_template=1 WHERE id=?").bind(connection.page.id),
      env.DB.prepare(
        "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,updated_by,created_at,updated_at,archived_at) VALUES (?,?,?,'document','a1','Archived',?,?,1,1,2)",
      ).bind(hiddenId, connection.workspace.id, connection.page.spaceId, connection.user.id, connection.user.id),
      env.DB.prepare(
        "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,updated_by,created_at,updated_at,import_job_id) VALUES (?,?,?,'document','a2','Staged runbook',?,?,1,1,'staged-import')",
      ).bind(stagedId, connection.workspace.id, connection.page.spaceId, connection.user.id, connection.user.id),
    ]);
    const spaces = spacesResultSchema.parse(
      (await toolCall(connection.token, "list_spaces", {})).result.structuredContent,
    );
    expect(spaces.spaces.map((space) => space.id)).not.toContain(privateId);
    expect(
      (await toolCall(connection.token, MENTION_SEARCH_TOOL, { query: "runbook" })).result.structuredContent,
    ).toEqual({ items: [] });
    expect((await toolCall(connection.token, "list_pages", { space_id: privateId })).result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "space_not_found" } },
    });
    const listed = pagesResultSchema.parse(
      (await toolCall(connection.token, "list_pages", { space_id: connection.page.spaceId })).result.structuredContent,
    );
    expect(listed.pages.map((page) => page.id)).not.toContain(connection.page.id);
    expect(listed.pages.map((page) => page.id)).not.toContain(hiddenId);
    expect(listed.pages.map((page) => page.id)).not.toContain(stagedId);
    await env.DB.prepare("INSERT INTO space_members(space_id,user_id,role,created_at) VALUES (?,?,'viewer',1)")
      .bind(privateId, connection.user.id)
      .run();
    const granted = spacesResultSchema.parse(
      (await toolCall(connection.token, "list_spaces", {})).result.structuredContent,
    );
    expect(granted.spaces.find((space) => space.id === privateId)?.canEdit).toBe(false);
    const uri = `noteflare://pages/${privatePage}`;
    expect(
      (await toolCall(connection.token, MENTION_SEARCH_TOOL, { query: "runbook" })).result.structuredContent,
    ).toMatchObject({ items: [{ uri, title: "Private runbook · Secret · document" }] });
    expect((await discoveryCall(connection.token, "resources/read", { uri })).result.contents).toHaveLength(1);
    expect(
      (
        await toolCall(connection.token, "create_page", {
          space_id: privateId,
          title: "Denied",
          markdown: "",
          operation_id: "viewer-create",
        })
      ).result.isError,
    ).toBe(true);
    await env.DB.prepare("DELETE FROM space_members WHERE space_id=? AND user_id=?")
      .bind(privateId, connection.user.id)
      .run();
    expect((await discoveryCall(connection.token, "resources/read", { uri })).error?.code).toBe(-32602);
  });

  it("paginates roots without duplicates and rejects cursors or parents from another destination", async () => {
    const connection = await connect(await bootstrap());
    await env.DB.prepare(
      "INSERT INTO page_import_sources(page_id,source_path,source_role,created_at) VALUES (NULL,'missing-table-row','table_row_detail',1)",
    ).run();
    const ids = Array.from({ length: 55 }, () => crypto.randomUUID());
    await env.DB.batch(
      ids.map((id, index) =>
        env.DB.prepare(
          "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,'document',?,'Navigation',?,?,1,1)",
        ).bind(
          id,
          connection.workspace.id,
          connection.page.spaceId,
          `b${String(index).padStart(3, "0")}`,
          connection.user.id,
          connection.user.id,
        ),
      ),
    );
    const first = pagesResultSchema.parse(
      (await toolCall(connection.token, "list_pages", { space_id: connection.page.spaceId })).result.structuredContent,
    );
    expect(first.pages).toHaveLength(50);
    expect(first.nextCursor).toBeTruthy();
    const second = pagesResultSchema.parse(
      (await toolCall(connection.token, "list_pages", { space_id: connection.page.spaceId, cursor: first.nextCursor }))
        .result.structuredContent,
    );
    expect(second.nextCursor).toBeNull();
    const all = [...first.pages, ...second.pages].map((page) => page.id);
    expect(new Set(all).size).toBe(all.length);
    expect(ids.every((id) => all.includes(id))).toBe(true);
    expect(
      (
        await toolCall(connection.token, "list_pages", {
          space_id: connection.page.spaceId,
          parent_id: connection.page.id,
          cursor: first.nextCursor,
        })
      ).result,
    ).toMatchObject({ isError: true, structuredContent: { error: { code: "invalid_cursor" } } });
    const otherSpace = crypto.randomUUID();
    await env.DB.prepare(
      "INSERT INTO spaces(id,workspace_id,name,slug,position,created_at,updated_at) VALUES (?,?,'Other','other','c0',1,1)",
    )
      .bind(otherSpace, connection.workspace.id)
      .run();
    expect(
      (await toolCall(connection.token, "list_pages", { space_id: otherSpace, parent_id: connection.page.id })).result
        .isError,
    ).toBe(true);
  });

  it("hides staged pages, table detail pages, and their descendants while returning ordinary children", async () => {
    const connection = await connect(await bootstrap());
    const detail = crypto.randomUUID();
    const descendant = crypto.randomUUID();
    const staged = crypto.randomUUID();
    const child = crypto.randomUUID();
    await env.DB.batch([
      ...[
        { id: detail, parent: null, stage: null },
        { id: descendant, parent: detail, stage: null },
        { id: staged, parent: null, stage: `mcp:create:${staged}` },
        { id: child, parent: connection.page.id, stage: null },
      ].map((row) =>
        env.DB.prepare(
          "INSERT INTO pages(id,workspace_id,space_id,parent_id,kind,position,title,import_job_id,created_by,updated_by,created_at,updated_at) VALUES (?,?,?,?,'document','b0','Child',?,?,?,1,1)",
        ).bind(
          row.id,
          connection.workspace.id,
          connection.page.spaceId,
          row.parent,
          row.stage,
          connection.user.id,
          connection.user.id,
        ),
      ),
      env.DB.prepare(
        "INSERT INTO page_import_sources(page_id,source_path,source_role,created_at) VALUES (?,'table-row','table_row_detail',1)",
      ).bind(detail),
      env.DB.prepare(
        "INSERT INTO page_import_sources(page_id,source_path,source_role,created_at) VALUES (NULL,'missing-table-row','table_row_detail',1)",
      ),
    ]);
    const roots = pagesResultSchema.parse(
      (await toolCall(connection.token, "list_pages", { space_id: connection.page.spaceId })).result.structuredContent,
    );
    expect(roots.pages.some((page) => page.id === detail || page.id === staged)).toBe(false);
    expect(roots.pages.map((page) => page.id)).toContain(connection.page.id);
    const hiddenChildren = pagesResultSchema.parse(
      (await toolCall(connection.token, "list_pages", { space_id: connection.page.spaceId, parent_id: detail })).result
        .structuredContent,
    );
    expect(hiddenChildren.pages).toEqual([]);
    const children = pagesResultSchema.parse(
      (
        await toolCall(connection.token, "list_pages", {
          space_id: connection.page.spaceId,
          parent_id: connection.page.id,
        })
      ).result.structuredContent,
    );
    expect(children.pages.map((page) => page.id)).toContain(child);
  });

  it.each(["create_page", "update_page"])(
    "preserves literal checkbox labels and checked states through %s and fetch_page",
    async (tool) => {
      const connection = await connect(await bootstrap());
      const markdown = "- [x] First\n- [ ] [x] = completed\n";
      const written = await toolCall(
        connection.token,
        tool,
        tool === "create_page"
          ? {
              space_id: connection.page.spaceId,
              title: "Literal checkbox labels",
              markdown,
              operation_id: "literal-checkbox-create",
            }
          : {
              page_id: connection.page.id,
              command: { type: "replace_content", replace_content: { new_str: markdown } },
              operation_id: "literal-checkbox-update",
            },
      );
      expect(written.result.isError).not.toBe(true);
      const pageId = (JSON.parse(written.result.content[0]!.text) as { id: string }).id;
      const response = await env.DOCUMENT.getByName(`${pageId}~1`).fetch(
        new Request("https://document.internal/content", {
          headers: { "x-notes-internal": env.BETTER_AUTH_SECRET },
        }),
      );
      expect(response.status).toBe(200);
      const envelope = await response.json<DocumentContentEnvelope>();
      expect(envelope.document.content?.[0]?.content?.map((block) => block.content?.[0])).toMatchObject([
        {
          type: "checkListItem",
          attrs: { checked: true },
          content: [{ type: "text", text: "First" }],
        },
        {
          type: "checkListItem",
          attrs: { checked: false },
          content: [{ type: "text", text: "[x] = completed" }],
        },
      ]);
      const fetched = documentResultSchema.parse(
        (await toolCall(connection.token, "fetch_page", { page_id: pageId })).result.structuredContent,
      );
      expect(fetched.markdown).toBe("- [x] First\n- [ ] \\[x\\] = completed\n");
      expect(fetched.revision).toBe(envelope.sequence);
    },
  );

  it("rejects stale revisions and epochs before mutation and replays successful writes before version checks", async () => {
    const connection = await connect(await bootstrap());
    const created = await toolCall(connection.token, "create_page", {
      space_id: connection.page.spaceId,
      title: "Conflict test",
      markdown: "Base",
      operation_id: "conflict-create",
    });
    const id = JSON.parse(created.result.content[0]!.text).id as string;
    const before = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: id })).result.structuredContent,
    );
    const input = {
      page_id: id,
      expected_revision: before.revision,
      expected_content_epoch: before.contentEpoch,
      operation_id: "guarded-save",
      command: { type: "replace_content", replace_content: { new_str: "Saved" } },
    };
    const saved = await toolCall(connection.token, "update_page", input);
    expect(saved.result.isError).not.toBe(true);
    expect(saved.result.structuredContent).toEqual(JSON.parse(saved.result.content[0]!.text));
    expect(await toolCall(connection.token, "update_page", input)).toEqual(saved);
    const stale = await toolCall(connection.token, "update_page", { ...input, operation_id: "stale-save" });
    expect(stale.result).toMatchObject({
      isError: true,
      structuredContent: { error: { code: "page_changed", retryable: false } },
    });
    const current = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: id })).result.structuredContent,
    );
    expect(current.markdown).toContain("Saved");
    await env.DB.prepare("UPDATE pages SET content_epoch=content_epoch+1 WHERE id=?").bind(id).run();
    const restored = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: id })).result.structuredContent,
    );
    const wrongEpoch = await toolCall(connection.token, "update_page", {
      ...input,
      operation_id: "old-epoch",
      expected_revision: restored.revision,
    });
    expect(wrongEpoch.result).toMatchObject({ isError: true, structuredContent: { error: { code: "page_changed" } } });
    // A successful receipt remains authoritative even when a restore has changed the epoch.
    expect(await toolCall(connection.token, "update_page", input)).toEqual(saved);
    expect(
      await env.DB.prepare(
        "SELECT operation_id FROM oauth_operation_receipts WHERE operation_id IN ('stale-save','old-epoch')",
      ).all(),
    ).toMatchObject({ results: [] });
  });

  it("requires paired version guards and explicit command shapes, and reports read-only capabilities", async () => {
    const connection = await connect(await bootstrap());
    expect(
      (
        await toolCall(connection.token, "update_page", {
          page_id: connection.page.id,
          operation_id: "missing-epoch",
          expected_revision: 0,
          command: { type: "replace_content", replace_content: { new_str: "test" } },
        })
      ).result.isError,
    ).toBe(true);
    expect(
      (
        await toolCall(connection.token, "update_page", {
          page_id: connection.page.id,
          operation_id: "invalid-command",
          command: { type: "anything" },
        })
      ).result.isError,
    ).toBe(true);
    await env.DB.prepare("UPDATE oauth_grants SET scopes='pages:read' WHERE id=?").bind(connection.grantId).run();
    const doc = documentResultSchema.parse(
      (await toolCall(connection.token, "fetch_page", { page_id: connection.page.id })).result.structuredContent,
    );
    expect(doc.canEdit).toBe(false);
    expect(
      spacesResultSchema
        .parse((await toolCall(connection.token, "list_spaces", {})).result.structuredContent)
        .spaces.every((space) => !space.canEdit),
    ).toBe(true);
    const listed = await discoveryCall(connection.token, "tools/list");
    expect(listed.result.tools?.some((tool) => tool.name === "update_page")).toBe(false);
  });
});

describe("MCP and locked pages", () => {
  it("refuses document edits while the page is locked and allows them after unlocking", async () => {
    const connection = await connect(await bootstrap());
    await env.DB.prepare("UPDATE pages SET locked_at=1, locked_by=? WHERE id=?")
      .bind(connection.user.id, connection.page.id)
      .run();
    const command = { type: "replace_content", replace_content: { new_str: "Locked", allow_deleting_content: true } };
    const refused = await toolCall(connection.token, "update_page", {
      page_id: connection.page.id,
      operation_id: "locked-edit",
      command,
    });
    expect(refused.result.isError).toBe(true);
    expect(refused.result.structuredContent?.error).toMatchObject({ code: "page_locked", retryable: false });

    await env.DB.prepare("UPDATE pages SET locked_at=NULL, locked_by=NULL WHERE id=?").bind(connection.page.id).run();
    const edited = await toolCall(connection.token, "update_page", {
      page_id: connection.page.id,
      operation_id: "unlocked-edit",
      command,
    });
    expect(edited.result.isError).not.toBe(true);
  });
});

describe("MCP notification tools", () => {
  async function seedInbox(connection: Awaited<ReturnType<typeof connect>>) {
    const now = Date.now();
    const { user, workspace, page } = connection;
    const notification = (
      id: string,
      userId: string,
      eventType: string,
      createdAt: number,
      extra: { readAt?: number; archivedAt?: number; data?: Record<string, unknown> } = {},
    ) =>
      env.DB.prepare(
        `INSERT INTO notifications(id,workspace_id,user_id,event_type,actor_id,space_id,page_id,thread_id,data_json,dedupe_key,read_at,archived_at,created_at)
         VALUES(?,?,?,?,'actor',?,?,?,?,?,?,?,?)`,
      ).bind(
        id,
        workspace.id,
        userId,
        eventType,
        page.spaceId,
        page.id,
        extra.data ? "thread" : null,
        JSON.stringify(extra.data ?? {}),
        id,
        extra.readAt ?? null,
        extra.archivedAt ?? null,
        createdAt,
      );
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES('actor','Avery','avery@example.test',1,1),('other','Other','other@example.test',1,1)",
      ),
      env.DB.prepare(
        "INSERT INTO comment_threads(id,workspace_id,space_id,page_id,created_by,created_at,updated_at) VALUES('thread',?,?,?,'actor',?,?)",
      ).bind(workspace.id, page.spaceId, page.id, now, now),
      env.DB.prepare(
        "INSERT INTO comments(id,thread_id,user_id,body_json,plain_text,created_at,updated_at) VALUES('comment','thread','actor','[]',?,?,?)",
      ).bind(`Look here ${"x".repeat(400)}`, now, now),
      notification("mention", user.id, "mention", now - 3000, { data: { commentId: "comment" } }),
      notification("reply", user.id, "reply", now - 2000, { readAt: now }),
      notification("edit", user.id, "page_edit", now - 1000),
      notification("archived", user.id, "reminder", now, { archivedAt: now }),
      notification("foreign", "other", "mention", now),
    ]);
  }
  type Inbox = {
    notifications: Array<{ id: string; event: string; read: boolean; excerpt: string | null; actor: unknown }>;
    unreadCount: number;
    nextOffset: number | null;
  };
  const structured = (response: Awaited<ReturnType<typeof toolCall>>) => {
    expect(response.result.isError).toBeFalsy();
    return response.result.structuredContent as unknown;
  };

  it("registers the tools only for connections granted notification scopes", async () => {
    const cookie = await bootstrap();
    const plain = await connect(cookie);
    const plainTools = (await discoveryCall(plain.token, "tools/list")).result.tools!.map((tool) => tool.name);
    expect(plainTools).not.toContain("list_notifications");
    expect(plainTools).not.toContain("update_notifications");

    const granted = await connect(cookie, "notifications:read notifications:write");
    const tools = (await discoveryCall(granted.token, "tools/list")).result.tools!;
    expect(tools.map((tool) => tool.name).sort()).toEqual(["list_notifications", "update_notifications"]);
    expect(tools.find((tool) => tool.name === "list_notifications")).toMatchObject({
      annotations: { readOnlyHint: true, destructiveHint: false },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notifications:read"] }] },
    });
    expect(tools.find((tool) => tool.name === "update_notifications")).toMatchObject({
      annotations: { readOnlyHint: false, destructiveHint: true },
      _meta: { securitySchemes: [{ type: "oauth2", scopes: ["notifications:write"] }] },
    });
  });

  it("lists the member's live inbox with comment excerpts and pages through it", async () => {
    const connection = await connect(await bootstrap(), "notifications:read");
    await seedInbox(connection);
    const first = <Inbox>structured(await toolCall(connection.token, "list_notifications", { limit: 2 }));
    expect(first.notifications.map((item) => [item.id, item.read])).toEqual([
      ["edit", false],
      ["reply", true],
    ]);
    expect(first).toMatchObject({ unreadCount: 2, nextOffset: 2 });
    const rest = <Inbox>structured(await toolCall(connection.token, "list_notifications", { limit: 2, offset: 2 }));
    expect(rest.nextOffset).toBeNull();
    expect(rest.notifications).toEqual([
      expect.objectContaining({
        id: "mention",
        event: "mention",
        read: false,
        actor: { id: "actor", name: "Avery" },
        threadId: "thread",
        commentId: "comment",
        excerpt: `Look here ${"x".repeat(270)}`,
        page: expect.objectContaining({ id: connection.page.id, url: expect.stringContaining(connection.page.id) }),
      }),
    ]);
    const unread = <Inbox>structured(await toolCall(connection.token, "list_notifications", { unread_only: true }));
    expect(unread.notifications.map((item) => item.id)).toEqual(["edit", "mention"]);
  });

  it("marks and archives only the member's own notifications", async () => {
    const connection = await connect(await bootstrap(), "notifications:read notifications:write");
    await seedInbox(connection);
    const marked = <{ action: string; ids: string[]; unreadCount: number }>structured(
      await toolCall(connection.token, "update_notifications", {
        ids: ["mention", "foreign", "mention"],
        action: "read",
      }),
    );
    expect(marked).toEqual({ action: "read", ids: ["mention", "foreign"], unreadCount: 1 });
    expect(
      await env.DB.prepare("SELECT read_at FROM notifications WHERE id='foreign'").first<{ read_at: number | null }>(),
    ).toEqual({ read_at: null });
    const archived = <{ unreadCount: number }>(
      structured(await toolCall(connection.token, "update_notifications", { ids: ["edit"], action: "archive" }))
    );
    expect(archived.unreadCount).toBe(0);
    const inbox = <Inbox>structured(await toolCall(connection.token, "list_notifications", {}));
    expect(inbox.notifications.map((item) => item.id)).toEqual(["reply", "mention"]);
  });
});
