import { createHash, randomBytes } from "node:crypto";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { editableDocument, signInOwner } from "./security-helpers";

const site = "http://localhost:4173";
const pageId = "live-pilot-document";
const hostOrigin = "http://127.0.0.1:4173";

async function sidebarClient(api: APIRequestContext) {
  const redirect_uri = "http://127.0.0.1:3800/callback";
  const registration = await api.post("/oauth/register", {
    data: { client_name: "Local sidebar test", redirect_uris: [redirect_uri] },
  });
  expect(registration.status()).toBe(201);
  const { client_id } = await registration.json();
  const code_verifier = randomBytes(32).toString("base64url");
  const resource = site + "/mcp";
  const approval = await api.post("/oauth/authorize", {
    maxRedirects: 0,
    headers: { origin: site },
    form: {
      response_type: "code",
      client_id,
      redirect_uri,
      resource,
      state: "local-test",
      scope: "pages:read pages:write:sidebar",
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(code_verifier).digest("base64url"),
      decision: "approve",
    },
  });
  const code = new URL(approval.headers().location!).searchParams.get("code")!;
  expect(code).toBeTruthy();
  const exchange = await api.post("/oauth/token", {
    form: { grant_type: "authorization_code", code, client_id, code_verifier, redirect_uri, resource },
  });
  expect(exchange.ok()).toBe(true);
  const { access_token } = await exchange.json();
  return async (method: string, params: Record<string, unknown>) => {
    const protocol = "2026-07-28";
    const response = await api.post("/mcp", {
      headers: {
        authorization: "Bearer " + access_token,
        accept: "application/json",
        "mcp-protocol-version": protocol,
        "mcp-method": method,
        "mcp-name": String(params.name ?? params.uri),
      },
      data: {
        id: 1,
        jsonrpc: "2.0",
        method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": protocol,
            "io.modelcontextprotocol/clientCapabilities": {
              extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } },
            },
          },
        },
      },
    });
    expect(response.ok()).toBe(true);
    const payload = await response.json();
    expect(payload.error).toBeUndefined();
    return payload.result;
  };
}

test("the live sidebar edits one private document alongside the regular editor", async ({ page, context, baseURL }) => {
  test.setTimeout(90000);
  expect(baseURL).toBe(site);
  await signInOwner(page);
  const api = page.request;
  const enable = await api.post("/api/oauth/workspace", { headers: { origin: site }, data: { enabled: true } });
  expect(enable.ok()).toBe(true);
  if (!(await api.get("/api/pages/" + pageId + "/content")).ok()) {
    const space = await api.post("/api/spaces", {
      data: { name: "Private editor pilot " + crypto.randomUUID(), visibility: "private" },
    });
    expect(space.status()).toBe(201);
    const created = await api.post("/api/pages", {
      data: { id: pageId, title: "Live pilot", spaceId: (await space.json()).space.id },
    });
    expect(created.status()).toBe(201);
  }
  await page.goto("/?page=" + pageId);
  const normal = await editableDocument(page, pageId);
  const rpc = await sidebarClient(api);
  const uri = "ui://noteflare/v2/editor.html";
  const [resource] = (await rpc("resources/read", { uri })).contents;
  expect(resource["_meta"].ui.csp.frameDomains).toEqual([site]);

  // Only the host bridge is simulated. The widget, grant, review, partitioned
  // session, editor bundle and both realtime connections run against the Worker.
  const host = await context.newPage();
  await host.exposeFunction("callSidebarTool", (params: Record<string, unknown>) => rpc("tools/call", params));
  await host.goto(hostOrigin + "/api/health");
  await host.setContent('<iframe title="NoteFlare" style="width:440px;height:680px"></iframe><output></output>');
  await host.evaluate(
    ({ html, pageId: target }) => {
      const frame = document.querySelector("iframe")!;
      async function receive(event: MessageEvent) {
        if (event.source !== frame.contentWindow || event.data.id === undefined) return;
        const { method, params, id } = event.data;
        let result: unknown = {};
        if (method === "ui/initialize")
          result = {
            protocolVersion: params.protocolVersion,
            hostInfo: { name: "Local test host", version: "1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { "openai/deepLink": { url: "/pages/" + target } },
          };
        else if (method === "tools/call")
          result = await (
            window as Window & typeof globalThis & { callSidebarTool: (args: unknown) => Promise<unknown> }
          ).callSidebarTool(params);
        else if (method === "ui/open-link") document.querySelector("output")!.textContent = params.url;
        frame.contentWindow!.postMessage({ jsonrpc: "2.0", id, result }, window.origin);
      }
      window.addEventListener("message", (event) => void receive(event));
      frame.srcdoc = html;
    },
    { html: resource.text, pageId },
  );
  const sidebar = host.frameLocator('iframe[title="NoteFlare"]');
  await sidebar.getByRole("button", { name: "Open live editor" }).click({ timeout: 15000 });
  const editor = sidebar.frameLocator('iframe[title="NoteFlare web editor"]').locator(".bn-editor");
  await sidebar.getByRole("button", { name: "Approve in NoteFlare" }).click({ timeout: 15000 });
  const link = host.locator("output");
  await expect(link).toHaveText(/^http:\/\/localhost:4173\/oauth\/live-editor\//);
  await expect(editor).toHaveCount(0);
  const review = await context.newPage();
  await review.goto((await link.textContent())!);
  await review.getByRole("button", { name: "Allow live session" }).click();
  await expect(review.getByText(/Session approved/)).toBeVisible();
  await review.close();
  await expect(editor).toHaveAttribute("contenteditable", "true", { timeout: 20000 });
  const suffix = crypto.randomUUID().slice(0, 8);
  await editor.click();
  await host.keyboard.type("sidebar-" + suffix);
  await expect(normal).toContainText("sidebar-" + suffix);
  await normal.click();
  await page.keyboard.press("End");
  await page.keyboard.type(" normal-" + suffix);
  await expect(editor).toContainText("normal-" + suffix);
  await sidebar.getByRole("button", { name: "Back to preview" }).click();
  await page.reload();
  await expect(await editableDocument(page, pageId)).toContainText("sidebar-" + suffix);
  await expect(normal).toContainText("normal-" + suffix);
});
