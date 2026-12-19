import { z } from "zod";
import { LIVE_REVIEW_PATH } from "../shared/plugin-contracts";
import { authenticatedMember, requireMember } from "./auth";
import type { Env } from "./env";
import { escapeHtml } from "./html";
import { HttpError, sha256 } from "./http";
import { sidebarGrantForMember, type McpAccess } from "./oauth";
import { pageForMember } from "./page-access";

const approvalTTL = 5 * 60_000;
const sessionTTL = 15 * 60_000;
const unavailable = () =>
  new HttpError(
    404,
    "live_editor_unavailable",
    "This live editor request is unavailable. Open the pilot page in ChatGPT and try again.",
  );

function checkSite(request: Request, env: Env) {
  const site = new URL(env.BETTER_AUTH_URL).origin;
  if (!env.CHATGPT_LIVE_PAGE_HASH || new URL(request.url).origin !== site) throw unavailable();
  if ((request.method === "POST" || request.headers.has("upgrade")) && request.headers.get("origin") !== site)
    throw new HttpError(403, "invalid_origin", "Open the editor from NoteFlare.");
}

export async function liveEditorShell(request: Request, env: Env) {
  checkSite(request, env);
  const site = new URL(env.BETTER_AUTH_URL).origin;
  const endpoint = await sha256(site + "/mcp");
  const widget = `https://mcp-endpoint-${endpoint.slice(0, 32)}.web-sandbox.oaiusercontent.com`;
  const ancestors = site === "http://localhost:4173" ? "http://127.0.0.1:4173" : `https://chatgpt.com ${widget}`;
  const shell = await env.ASSETS.fetch(new Request(site + "/", { headers: { accept: "text/html" } }));
  if (!shell.ok || !shell.headers.get("content-type")?.includes("text/html")) throw unavailable();
  const headers = new Headers(shell.headers);
  headers.set("cache-control", "private, no-store");
  headers.set(
    "content-security-policy",
    `default-src 'self'; connect-src 'self' ${site.replace(/^http/, "ws")}; style-src 'self' 'unsafe-inline'; img-src 'self' blob: data:; font-src 'self' data:; object-src 'none'; base-uri 'none'; frame-src 'none'; form-action 'none'; frame-ancestors ${ancestors}`,
  );
  return new Response(shell.body, { headers });
}

export async function prepareLiveEditor(env: Env, access: McpAccess, pageId: string, challenge: string) {
  if ((await sha256(pageId)) !== env.CHATGPT_LIVE_PAGE_HASH) throw unavailable();
  const page = await pageForMember(env, access.member, pageId);
  if (page.kind !== "document" || page.is_template || page.effective_role === "viewer") throw unavailable();
  const now = Date.now();
  const row =
    await env.DB.prepare(`INSERT INTO mcp_live_sessions(id, grant_id, page_id, content_epoch, challenge, expires_at)
    SELECT ?,?,?,?,?,? WHERE (SELECT count(*) FROM mcp_live_sessions WHERE grant_id=? AND expires_at>?) < 10
    ON CONFLICT(grant_id, challenge) DO NOTHING RETURNING id`)
      .bind(
        crypto.randomUUID(),
        access.grantId,
        pageId,
        page.content_epoch,
        challenge,
        now + approvalTTL,
        access.grantId,
        now,
      )
      .first<{ id: string }>();
  if (row) return row;
  const prior = await env.DB.prepare(
    "SELECT id FROM mcp_live_sessions WHERE grant_id=? AND page_id=? AND content_epoch=? AND challenge=? AND expires_at>? AND cookie_hash IS NULL",
  )
    .bind(access.grantId, pageId, page.content_epoch, challenge, now)
    .first<{ id: string }>();
  if (!prior) throw new HttpError(429, "too_many_requests", "Wait a few minutes before opening another live editor.");
  return prior;
}

function reviewPage(body: string, status = 200) {
  return new Response(
    `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
    <title>NoteFlare · Live editing</title><style>body{font:1rem/1.5 system-ui;max-width:38rem;margin:12vh auto;padding:1rem;overflow-wrap:anywhere}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}</style><main>${body}</main></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "same-origin",
        "content-security-policy":
          "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    },
  );
}

export async function reviewLiveEditor(request: Request, env: Env, id: string) {
  checkSite(request, env);
  if (!z.uuid().safeParse(id).success) throw unavailable();
  try {
    const member = await requireMember(request, env);
    const row = await env.DB.prepare(
      "SELECT grant_id,page_id,content_epoch FROM mcp_live_sessions WHERE id=? AND session_id IS NULL AND expires_at>?",
    )
      .bind(id, Date.now())
      .first<{ grant_id: string; page_id: string; content_epoch: number }>();
    if (!row || (await sha256(row.page_id)) !== env.CHATGPT_LIVE_PAGE_HASH) throw unavailable();
    const access = await sidebarGrantForMember(env, row.grant_id, member);
    const page = await pageForMember(env, member, row.page_id);
    if (
      page.kind !== "document" ||
      page.is_template ||
      page.effective_role === "viewer" ||
      page.content_epoch !== row.content_epoch
    )
      throw unavailable();
    const action = LIVE_REVIEW_PATH + id;
    if (request.method === "GET") {
      return reviewPage(`<h1>Open a live NoteFlare session?</h1>
        <p>Allow the embedded editor in ${escapeHtml(access.clientName)} to read and edit <strong>${escapeHtml(page.title)}</strong> in ${escapeHtml(member.workspace.name)} as ${escapeHtml(member.user.name)} for up to 15 minutes.</p>
        <p>Edits sync immediately. Approve only if you opened this editor yourself.</p>
        <form method="post" action="${action}?decision=approve"><button>Allow live session</button><button formaction="${action}?decision=decline">Decline</button></form>`);
    }
    const decision = new URL(request.url).searchParams.get("decision");
    if (decision !== "approve" && decision !== "decline") throw unavailable();
    const write =
      decision === "approve"
        ? env.DB.prepare(
            "UPDATE mcp_live_sessions SET session_id=?, expires_at=? WHERE id=? AND session_id IS NULL AND expires_at>?",
          ).bind(
            member.session.id,
            Math.min(Date.now() + sessionTTL, member.session.expiresAt.getTime()),
            id,
            Date.now(),
          )
        : env.DB.prepare("DELETE FROM mcp_live_sessions WHERE id=? AND session_id IS NULL").bind(id);
    if (!(await write.run()).meta.changes) throw unavailable();
    return reviewPage(
      decision === "approve"
        ? "<p>Session approved. Return to ChatGPT to open the document.</p>"
        : "<p>Session declined.</p>",
    );
  } catch (error) {
    if (!(error instanceof HttpError)) throw error;
    if (error.status === 401 && request.method === "GET") {
      const login = new URL("/", env.BETTER_AUTH_URL);
      login.searchParams.set("liveEditor", id);
      return new Response(null, { status: 302, headers: { location: login.href, "cache-control": "no-store" } });
    }
    return reviewPage(`<p>${escapeHtml(error.message)}</p>`, error.status);
  }
}

// The iframe keeps its verifier in memory. Only the challenge crosses the Apps bridge.
export async function redeemLiveEditor(request: Request, env: Env, id: string) {
  checkSite(request, env);
  const verifier = request.headers.get("x-noteflare-verifier");
  if (!verifier || !z.uuid().safeParse(verifier).success || !z.uuid().safeParse(id).success) throw unavailable();
  const challenge = await sha256(verifier);
  const row = await env.DB.prepare(
    "SELECT session_id, page_id, expires_at FROM mcp_live_sessions WHERE id=? AND challenge=? AND expires_at>? AND cookie_hash IS NULL",
  )
    .bind(id, challenge, Date.now())
    .first<{ session_id: string | null; page_id: string; expires_at: number }>();
  if (!row || (await sha256(row.page_id)) !== env.CHATGPT_LIVE_PAGE_HASH) throw unavailable();
  const headers = new Headers({ "cache-control": "no-store" });
  if (!row.session_id) return new Response(null, { status: 202, headers });
  const token = crypto.randomUUID();
  const changed = await env.DB.prepare(
    "UPDATE mcp_live_sessions SET cookie_hash=? WHERE id=? AND challenge=? AND cookie_hash IS NULL AND expires_at>?",
  )
    .bind(await sha256(token), id, challenge, Date.now())
    .run();
  if (!changed.meta.changes) throw unavailable();
  headers.set(
    "set-cookie",
    `__Host-nf-live-${id}=${token}; Path=/; HttpOnly; Secure; SameSite=None; Partitioned; Max-Age=${Math.max(0, Math.floor((row.expires_at - Date.now()) / 1000))}`,
  );
  return new Response(null, { status: 204, headers });
}

// Only the pilot bootstrap and the exact approved room accept this cookie.
export async function liveMember(request: Request, env: Env, id: string) {
  checkSite(request, env);
  if (!z.uuid().safeParse(id).success) throw unavailable();
  const token = request.headers
    .get("cookie")
    ?.split(";")
    .map((item) => item.trim())
    .find((item) => item.startsWith(`__Host-nf-live-${id}=`))
    ?.split("=")[1];
  if (!token || !z.uuid().safeParse(token).success) throw unavailable();
  const row =
    await env.DB.prepare(`SELECT live.grant_id,live.page_id,live.content_epoch,live.session_id,live.expires_at,u.id,u.name,u.email
    FROM mcp_live_sessions live JOIN session s ON s.id=live.session_id JOIN user u ON u.id=s.userId
    WHERE live.id=? AND live.cookie_hash=? AND live.expires_at>?`)
      .bind(id, await sha256(token), Date.now())
      .first<{
        grant_id: string;
        page_id: string;
        content_epoch: number;
        session_id: string;
        expires_at: number;
        id: string;
        name: string;
        email: string;
      }>();
  if (!row || (await sha256(row.page_id)) !== env.CHATGPT_LIVE_PAGE_HASH) throw unavailable();
  const member = await authenticatedMember(env, request, row, {
    id: row.session_id,
    expiresAt: new Date(row.expires_at),
  });
  await sidebarGrantForMember(env, row.grant_id, member);
  return { member, pageId: row.page_id, epoch: row.content_epoch };
}

export async function liveDocument(request: Request, env: Env, id: string) {
  const { member, pageId, epoch } = await liveMember(request, env, id);
  const page = await pageForMember(env, member, pageId);
  if (page.kind !== "document" || page.content_epoch !== epoch) throw unavailable();
  return Response.json(
    {
      member: { user: member.user, workspace: member.workspace, role: page.effective_role },
      page: { id: page.id, title: page.title, epoch, locked: Boolean(page.locked_at) },
      expiresAt: member.session.expiresAt.getTime(),
    },
    { headers: { "cache-control": "private, no-store" } },
  );
}
