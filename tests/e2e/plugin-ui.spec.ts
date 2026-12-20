import {
  expect,
  test,
  type APIRequestContext,
  type FrameLocator,
  type Locator,
  type Page,
  type PlaywrightTestArgs,
  type PlaywrightTestOptions,
  type PlaywrightWorkerArgs,
  type PlaywrightWorkerOptions,
} from "@playwright/test";

async function mountApprovedNavigation(page: Page, request: APIRequestContext) {
  const resource = await request.get("/plugin-ui/noteflare.html");
  expect(resource.ok()).toBe(true);
  await page.goto("/api/health");
  await page.setContent(
    '<iframe title="NoteFlare" style="width:100%;height:800px"></iframe><output id="review"></output>',
  );
  const expectedApproval = "5c654a17-8513-4aa9-bdd9-665b2662ca47";
  const expectedReviewUrl = `https://notes.example/oauth/sidebar-saves/${expectedApproval}`;
  await page.evaluate(
    ({ html, approvalId, reviewUrl }) => {
      const frame = document.querySelector("iframe")!;
      const review = document.querySelector<HTMLOutputElement>("#review")!;
      const doc = {
        id: "doc",
        title: "Approval example",
        url: "https://notes.example/?page=doc",
        spaceId: "space",
        parentId: null,
        markdown: "Original version",
        revision: 1,
        contentEpoch: 1,
        canEdit: true,
        truncated: false,
        unknownBlockIds: [],
      };
      const other = { ...doc, id: "other", title: "Next document" };
      let proposal: { operation_id: string; command: { replace_content: { new_str: string } } } | undefined;
      window.addEventListener("message", (event) => {
        if (event.source !== frame.contentWindow) return;
        const message = event.data;
        if (message.id === undefined) return;
        let result: unknown = {};
        if (message.method === "ui/initialize") {
          result = {
            protocolVersion: message.params.protocolVersion,
            hostInfo: { name: "Approval test host", version: "1" },
            hostCapabilities: { serverTools: {}, openLinks: {} },
            hostContext: { "openai/deepLink": { url: "/pages/doc" } },
          };
        } else if (message.method === "ui/open-link") {
          review.textContent = message.params.url;
        } else if (message.method === "tools/call") {
          const { name, arguments: args } = message.params;
          let content: unknown;
          if (name === "list_spaces")
            content = {
              workspace: { id: "wiki", name: "Wiki" },
              scopes: ["pages:read", "pages:write:sidebar"],
              spaces: [{ id: "space", name: "Space", canEdit: true }],
            };
          if (name === "list_pages")
            content = {
              pages: [
                { ...doc, kind: "document" },
                { ...other, kind: "document" },
              ],
              nextCursor: null,
            };
          if (name === "open_noteflare")
            content = { workspace: { id: "wiki", name: "Wiki" }, initialPageId: args.page_id, linkedPage: null };
          if (name === "fetch_page") content = args.page_id === "other" ? other : doc;
          if (name === "prepare_noteflare_save") {
            proposal = args.change.input;
            content = { approvalId, reviewUrl, expiresAt: Date.now() + 600_000 };
          }
          if (name === "get_noteflare_save_status" && args.approval_id === approvalId) {
            content = { state: "pending" };
            if (proposal && review.dataset.approved) {
              doc.markdown = proposal.command.replace_content.new_str;
              doc.revision = 2;
              content = {
                state: "saved",
                receipt: {
                  id: doc.id,
                  url: doc.url,
                  title: doc.title,
                  revision: 2,
                  operationId: proposal.operation_id,
                },
              };
            }
          }
          if (content !== undefined) result = { content: [], structuredContent: content };
        }
        frame.contentWindow!.postMessage({ jsonrpc: "2.0", id: message.id, result }, "*");
      });
      frame.srcdoc = html;
    },
    { html: await resource.text(), approvalId: expectedApproval, reviewUrl: expectedReviewUrl },
  );
  const ui = page.frameLocator('iframe[title="NoteFlare"]');
  await ui.getByRole("button", { name: "Edit Markdown" }).click();
  await ui.getByLabel("Markdown draft").fill("Sent for approval");
  await ui.getByRole("button", { name: "Next document", exact: true }).click();
  const dialog = ui.getByRole("dialog");
  await dialog.getByRole("button", { name: "Save and continue" }).click();
  await dialog.getByRole("button", { name: "Review in NoteFlare" }).click();
  await expect(page.locator("#review")).toHaveText(expectedReviewUrl);
  const check = dialog.getByRole("button", { name: "Check save status" });
  await check.click();
  await expect(dialog).toBeVisible();
  await expect(check).toBeEnabled();
  await page.locator("#review").evaluate((output) => {
    output.dataset.approved = "true";
  });
  return { ui, dialog, check };
}

for (const action of ["Check save status", "focus return"] as const) {
  test(`the sidebar resumes Save and continue after a NoteFlare approval via ${action}`, async ({ page, request }) => {
    const { ui, dialog, check } = await mountApprovedNavigation(page, request);
    if (action === "focus return") await ui.locator("body").evaluate(() => window.dispatchEvent(new Event("focus")));
    else await check.click();
    await expect(ui.getByRole("heading", { name: "Next document" })).toBeVisible();
    await expect(dialog).not.toBeVisible();
  });
}

async function openNextDocumentWithPreviousReview(page: Page, request: APIRequestContext) {
  const { ui, dialog } = await mountApprovedNavigation(page, request);
  await dialog.getByRole("button", { name: "Discard and continue" }).click();
  await expect(ui.getByRole("heading", { name: "Next document" })).toBeVisible();
  return { ui, dialog };
}

test("settling the last previous review preserves keyboard focus", async ({ page, request }) => {
  const { ui } = await openNextDocumentWithPreviousReview(page, request);
  const previous = ui.getByRole("button", { name: "Check previous save" });
  await previous.press("Enter");
  await expect(previous).toHaveCount(0);
  await expect(ui.getByRole("searchbox", { name: "Search wiki" })).toBeFocused();
});

test("settling the last previous review keeps focus inside the draft dialog", async ({ page, request }) => {
  const { ui, dialog } = await openNextDocumentWithPreviousReview(page, request);
  await ui.getByRole("button", { name: "Edit Markdown" }).click();
  const draft = ui.getByLabel("Markdown draft");
  await draft.fill("Keep this newer draft");
  await ui.getByRole("button", { name: "Cancel", exact: true }).click();
  const previous = dialog.getByRole("button", { name: "Check previous save" });
  await previous.press("Enter");
  await expect(previous).toHaveCount(0);
  await expect(dialog.getByRole("button", { name: "Keep editing" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).not.toBeVisible();
  await expect(draft).toHaveValue("Keep this newer draft");
});

test("bundled MCP App connects through the host bridge and preserves a conflicted draft", async ({ page, request }) => {
  const resource = await request.get("/plugin-ui/noteflare.html");
  expect(resource.ok()).toBe(true);
  const html = await resource.text();
  expect(html).toContain('name="noteflare-plugin-ui"');
  const externalRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().startsWith("https://unsafe.example")) externalRequests.push(req.url());
  });
  await page.goto("/api/health");
  await page.setContent('<iframe title="NoteFlare" style="width:100%;height:800px"></iframe>');
  await page.evaluate((bundle) => {
    const iframe = document.querySelector("iframe")!;
    const doc = {
      id: "doc",
      title: "Private test document",
      url: "https://notes.example/?page=doc",
      spaceId: "space",
      parentId: null,
      markdown: "Original\n\n![image](https://unsafe.example/tracker)\n\n<script>alert(1)</script>",
      revision: 7,
      contentEpoch: 2,
      truncated: false,
      unknownBlockIds: [],
      canEdit: true,
    };
    const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
    const contexts: unknown[] = [];
    const openedLinks: unknown[] = [];
    // These observable elements keep the test independent of app internals.
    const output = document.createElement("output");
    output.id = "bridge-record";
    document.body.append(output);
    window.addEventListener("message", (event) => {
      if (event.source !== iframe.contentWindow) return;
      const msg = event.data as { jsonrpc: string; id?: number; method: string; params: Record<string, unknown> };
      if (msg.id === undefined) return;
      let result: unknown = {};
      if (msg.method === "ui/initialize")
        result = {
          protocolVersion: msg.params.protocolVersion,
          hostInfo: { name: "Acceptance test host", version: "1.0.0" },
          hostCapabilities: {
            serverTools: {},
            updateModelContext: {},
            openLinks: {},
            experimental: { "openai/modelContext": {} },
          },
          hostContext: { theme: "light", displayMode: "inline", "openai/deepLink": { url: "/pages/doc" } },
        };
      else if (msg.method === "tools/call") {
        const input = msg.params as { name: string; arguments: Record<string, unknown> };
        calls.push(input);
        let data: unknown;
        if (input.name === "list_spaces")
          data = {
            workspace: { id: "wiki", name: "Private acceptance wiki" },
            scopes: ["pages:read", "pages:write"],
            spaces: [
              { id: "space", name: "Plugin test", canEdit: true },
              { id: "data", name: "Data space", canEdit: true },
            ],
          };
        else if (input.name === "list_pages") data = { pages: [{ ...doc, kind: "document" }], nextCursor: null };
        else if (input.name === "fetch_page")
          data = input.arguments.page_id === "other" ? { ...doc, id: "other", title: "Other document" } : doc;
        else if (input.name === "open_noteflare")
          data = {
            workspace: { id: "wiki", name: "Private acceptance wiki" },
            initialPageId: input.arguments.page_id === "doc" ? "doc" : null,
            linkedPage:
              input.arguments.page_id === "doc"
                ? null
                : {
                    id: "table",
                    title: "Table test",
                    kind: "table",
                    spaceId: "data",
                    url: "https://notes.example/?page=table",
                  },
          };
        else if (input.name === "fetch_table")
          data = {
            id: "table",
            title: "Table test",
            url: "https://notes.example/?page=table",
            revision: 1,
            contentEpoch: 1,
            complete: true,
            nextCursor: null,
            filter: input.arguments.filter ?? "",
            totalRows: 1,
            columns: [
              {
                id: "status",
                name: "Status",
                type: "select",
                position: 1,
                options: [{ id: "open", label: "Open", position: 1 }],
              },
            ],
            rows: [{ id: "row", position: 1, cells: { status: "open" } }],
          };
        else if (input.name === "update_page")
          result = {
            isError: true,
            content: [{ type: "text", text: "The document changed." }],
            structuredContent: { error: { code: "page_changed", retryable: false } },
          };
        if (data) result = { content: [{ type: "text", text: JSON.stringify(data) }], structuredContent: data };
      } else if (msg.method === "ui/update-model-context") contexts.push(msg.params);
      else if (msg.method === "ui/open-link") openedLinks.push(msg.params.url);
      output.textContent = JSON.stringify({ calls, contexts, openedLinks });
      iframe.contentWindow!.postMessage({ jsonrpc: "2.0", id: msg.id, result }, "*");
    });
    // ChatGPT serves resource HTML in a sandbox. The test imposes a similarly strict CSP.
    iframe.srcdoc = bundle.replace(
      "<head>",
      "<head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'\">",
    );
  }, html);
  const ui = page.frameLocator('iframe[title="NoteFlare"]');
  await expect(ui.getByRole("heading", { name: "Private test document" })).toBeVisible();
  await page.evaluate(() => {
    document.querySelector("iframe")!.contentWindow!.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          content: [],
          structuredContent: { workspace: { id: "wiki", name: "Wiki" }, initialPageId: "other", linkedPage: null },
        },
      },
      "*",
    );
  });
  await expect(ui.getByRole("heading", { name: "Other document" })).toBeVisible();
  await expect(ui.locator("script[src],img,iframe")).toHaveCount(0);
  await ui.getByRole("button", { name: "Edit Markdown" }).click();
  await ui.getByLabel("Markdown draft").fill("My local draft");
  await ui.getByRole("button", { name: "Save", exact: true }).click();
  await expect(ui.getByText(/Your draft is preserved/)).toBeVisible();
  await expect(ui.getByLabel("Markdown draft")).toHaveValue("My local draft");
  await expect(ui.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
  await ui.getByRole("button", { name: "Space roots" }).click();
  await expect(ui.getByRole("dialog")).toBeVisible();
  await ui.getByRole("button", { name: "Keep editing" }).click();
  await expect(ui.getByLabel("Markdown draft")).toHaveValue("My local draft");
  await page.evaluate(() => {
    document.querySelector("iframe")!.contentWindow!.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: "dark", "openai/deepLink": { url: "/pages/doc" } },
      },
      "*",
    );
  });
  await expect(ui.locator("html")).toHaveAttribute("data-theme", "dark");
  await expect(ui.getByRole("heading", { name: "Other document" })).toBeVisible();
  await expect(ui.getByRole("dialog")).not.toBeVisible();
  await expect(ui.getByLabel("Markdown draft")).toHaveValue("My local draft");
  await page.evaluate(() => {
    document.querySelector("iframe")!.contentWindow!.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: {
          "openai/deepLink": { url: "/pages/table" },
        },
      },
      "*",
    );
  });
  await expect(ui.getByRole("dialog")).toBeVisible();
  await expect(ui.getByLabel("Markdown draft")).toHaveValue("My local draft");
  await ui.getByRole("button", { name: "Discard and continue" }).click();
  await expect(ui.getByRole("heading", { name: "Table test" })).toBeVisible();
  await expect(ui.getByLabel("Space")).toHaveValue("data");
  await expect(ui.getByRole("cell", { name: "Open", exact: true })).toBeVisible();
  await ui.getByRole("checkbox", { name: "Select row 1" }).check();
  await ui.getByRole("button", { name: "Attach selected" }).click();
  await expect(ui.getByText("Selection attached to the conversation.")).toBeVisible();
  await ui.getByRole("button", { name: /Open in NoteFlare/ }).click();
  await expect
    .poll(async () => JSON.parse(await page.locator("#bridge-record").innerText()).openedLinks)
    .toEqual(["https://notes.example/?page=table"]);
  const record = JSON.parse(await page.locator("#bridge-record").innerText()) as {
    calls: Array<{ name: string; arguments: Record<string, unknown> }>;
    contexts: unknown[];
  };
  expect(record.calls.find((call) => call.name === "update_page")?.arguments).toMatchObject({
    expected_revision: 7,
    expected_content_epoch: 2,
  });
  expect(JSON.stringify(record.contexts)).toContain('"id":"doc"');
  expect(JSON.stringify(record.contexts)).not.toContain("My local draft");
  expect(JSON.stringify(record.contexts)).toContain("Status: Open");
  expect(record.calls.filter((call) => call.name === "open_noteflare").map((call) => call.arguments)).toEqual([
    { page_id: "doc" },
    { page_id: "table" },
  ]);
  expect(externalRequests).toEqual([]);
});

test("Desktop diagram viewer reads the host file and ignores an older response", async ({ page, request }) => {
  const resource = await request.get("/plugin-ui/noteflare-diagram.html");
  expect(resource.ok()).toBe(true);
  const html = await resource.text();
  const externalRequests: string[] = [];
  page.on("request", (req) => {
    if (req.url().startsWith("https://unsafe.example")) externalRequests.push(req.url());
  });
  await page.goto("/api/health");
  await page.setContent('<iframe title="NoteFlare diagram" style="width:100%;height:800px"></iframe>');
  await page.evaluate((bundle) => {
    const iframe = document.querySelector("iframe")!;
    const send = (message: object) => iframe.contentWindow!.postMessage({ jsonrpc: "2.0", ...message }, "*");
    function open(name: string) {
      send({
        method: "ui/notifications/tool-input",
        params: { arguments: { file: { name: `${name}.noteflare-diagram`, resourceUri: `host-resource://${name}` } } },
      });
    }
    const reopen = document.createElement("button");
    reopen.textContent = "Open renamed diagram";
    const longerName = "x".repeat(255 - ".noteflare-diagram".length);
    reopen.addEventListener("click", () => open(longerName));
    document.body.append(reopen);
    window.addEventListener("message", (event) => {
      if (event.source !== iframe.contentWindow) return;
      const msg = event.data;
      if (msg.method === "ui/initialize")
        send({
          id: msg.id,
          result: {
            protocolVersion: msg.params.protocolVersion,
            hostInfo: { name: "Desktop test host", version: "1.0.0" },
            hostCapabilities: { experimental: { "openai/resource": {} } },
            hostContext: { platform: "desktop" },
          },
        });
      if (msg.method === "ui/notifications/initialized") open("older");
      if (msg.method === "resources/read") {
        const uri = msg.params.uri as string;
        const older = uri.endsWith("older");
        const node = {
          id: "node",
          type: "image",
          label: older ? "First layout" : '<image href="https://unsafe.example/asset">',
          notes: "",
          color: "blue",
          x: 10,
          y: 20,
          width: 120,
          height: 80,
          zIndex: 1,
          parentId: null,
          assetId: "image-id",
          linkedPageId: null,
          linkedViewId: null,
          references: [],
          mentions: [],
        };
        const text = JSON.stringify({
          schemaVersion: 1,
          pageId: "diagram",
          contentEpoch: 1,
          sequence: 3,
          nodes: [node],
          edges: [],
        });
        const content = older ? { uri, text } : { uri, blob: btoa(text) };
        if (older) {
          open("latest");
          setTimeout(() => send({ id: msg.id, result: { contents: [content] } }), 100);
        } else {
          send({ id: msg.id, result: { contents: [content] } });
        }
      }
    });
    iframe.srcdoc = bundle.replace(
      "<head>",
      "<head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'\">",
    );
  }, html);
  const ui = page.frameLocator('iframe[title="NoteFlare diagram"]');
  await expect(ui.getByRole("heading", { name: "latest.noteflare-diagram" })).toBeVisible();
  await expect(ui.locator("svg g[data-node-id='node']")).toBeVisible();
  const svg = await ui.locator("svg").evaluate((diagram) => diagram.outerHTML);
  await page.getByRole("button", { name: "Open renamed diagram" }).click();
  await expect(ui.getByRole("heading", { name: /^x+\.noteflare-diagram$/ })).toBeVisible();
  expect(await ui.locator("svg").evaluate((diagram) => diagram.outerHTML)).toBe(svg);
  await expect(ui.locator("svg image, script[src], iframe")).toHaveCount(0);
  expect(externalRequests).toEqual([]);
});

async function mountCreateBridge(
  page: Page,
  request: APIRequestContext,
  paginationFixture?: "filled" | "empty" | "refresh",
) {
  const resource = await request.get("/plugin-ui/noteflare.html");
  expect(resource.ok()).toBe(true);
  await page.goto("/api/health");
  await page.setContent('<iframe title="NoteFlare" style="width:100%;height:800px"></iframe>');
  await page.evaluate(
    ({ bundle, finalBatch }) => {
      const iframe = document.querySelector("iframe")!;
      const calls: Array<{ name: string; arguments: Record<string, unknown> }> = [];
      const contexts: unknown[] = [];
      const output = document.createElement("output");
      output.id = "save-bridge-record";
      const complete = document.createElement("button");
      complete.textContent = "Complete submitted create";
      complete.disabled = true;
      const failRead = document.createElement("input");
      failRead.type = "checkbox";
      failRead.id = "fail-next-load";
      document.body.append(complete, failRead, output);
      const completeListing = document.createElement("button");
      completeListing.textContent = "Complete listing";
      completeListing.disabled = true;
      const holdRead = document.createElement("input");
      holdRead.type = "checkbox";
      holdRead.id = "hold-next-load";
      const completeRead = document.createElement("button");
      completeRead.textContent = "Complete page load";
      completeRead.disabled = true;
      if (finalBatch) document.body.append(completeListing, holdRead, completeRead);
      const submitted: Array<{ id: number; input: Record<string, unknown> }> = [];
      const template = {
        spaceId: "space",
        parentId: null,
        markdown: "",
        revision: 1,
        contentEpoch: 1,
        truncated: false,
        unknownBlockIds: [],
        canEdit: true,
      };
      const saved = new Map<string, typeof template & { id: string; title: string; url: string }>();
      const record = () => {
        output.textContent = JSON.stringify({ calls, contexts });
      };
      const reply = (id: number, data: unknown) =>
        iframe.contentWindow!.postMessage(
          { jsonrpc: "2.0", id, result: { content: [], structuredContent: data } },
          "*",
        );
      const listedPage = (id: string, title: string) => ({
        ...template,
        id,
        title,
        url: "https://notes.example/?page=" + id,
        kind: "document",
      });
      const firstPage = { ...listedPage("first", "First page"), markdown: "First page preview" };
      const otherDocument = { ...listedPage("other", "Other folder document"), spaceId: "other-space" };
      let hasListed = false;
      let pendingListing: number | undefined;
      let pendingRead: (() => void) | undefined;
      completeListing.addEventListener("click", () => {
        if (pendingListing === undefined) return;
        const { value } = completeListing;
        if (value === "fail") {
          iframe.contentWindow!.postMessage(
            {
              jsonrpc: "2.0",
              id: pendingListing,
              result: { isError: true, content: [{ type: "text", text: "Could not load the next batch." }] },
            },
            "*",
          );
        } else {
          const newPages = [listedPage("following", "Following page")];
          if (value !== "remove") newPages.unshift(listedPage("last", "Last page"));
          if (finalBatch === "refresh") newPages.unshift(firstPage);
          const created = saved.get("created");
          if (value && created) newPages.push({ ...created, kind: "document" });
          reply(pendingListing, {
            pages: finalBatch === "empty" ? [] : newPages,
            nextCursor: null,
          });
        }
        pendingListing = undefined;
        completeListing.disabled = true;
      });
      completeRead.addEventListener("click", () => {
        pendingRead?.();
        pendingRead = undefined;
        completeRead.disabled = true;
      });
      complete.addEventListener("click", () => {
        for (const { id: requestId, input } of submitted.splice(0)) {
          const id = saved.size === 0 ? "created" : `created-${saved.size + 1}`;
          const document = {
            ...template,
            id,
            title: String(input.title),
            markdown: String(input.markdown),
            url: `https://notes.example/?page=${id}`,
          };
          saved.set(id, document);
          reply(requestId, { ...document, operationId: input.operation_id });
        }
        complete.disabled = true;
      });
      window.addEventListener("message", (event) => {
        if (event.source !== iframe.contentWindow) return;
        const msg = event.data as { id?: number; method: string; params: Record<string, unknown> };
        if (msg.id === undefined) return;
        if (msg.method === "ui/initialize") {
          iframe.contentWindow!.postMessage(
            {
              jsonrpc: "2.0",
              id: msg.id,
              result: {
                protocolVersion: msg.params.protocolVersion,
                hostInfo: { name: "Acceptance test host", version: "1.0.0" },
                hostCapabilities: { serverTools: {}, updateModelContext: {}, openLinks: {} },
                hostContext: { theme: "light", displayMode: "inline" },
              },
            },
            "*",
          );
          return;
        }
        if (msg.method === "tools/call") {
          const input = msg.params as { name: string; arguments: Record<string, unknown> };
          calls.push(input);
          record();
          if (input.name === "list_spaces")
            reply(msg.id, {
              workspace: { id: "wiki", name: "Acceptance wiki" },
              scopes: ["pages:read", "pages:write"],
              spaces: [
                { id: "space", name: "Plugin test", canEdit: true },
                { id: "other-space", name: "Other space", canEdit: true },
              ],
            });
          else if (input.name === "list_pages") {
            if (!finalBatch) reply(msg.id, { pages: [], nextCursor: null });
            else if (input.arguments.space_id === otherDocument.spaceId) {
              reply(msg.id, {
                pages: [{ ...listedPage("last", "Last page"), spaceId: otherDocument.spaceId }],
                nextCursor: null,
              });
            } else if (!input.arguments.cursor && !(hasListed && finalBatch === "refresh")) {
              hasListed = true;
              reply(msg.id, { pages: [firstPage], nextCursor: "last-batch" });
            } else {
              pendingListing = msg.id;
              completeListing.disabled = false;
            }
          } else if (input.name === "create_page") {
            submitted.push({ id: msg.id, input: input.arguments });
            complete.disabled = false;
          } else if (input.name === "fetch_page") {
            const document =
              saved.get(String(input.arguments.page_id)) ??
              (finalBatch
                ? [firstPage, otherDocument].find((entry) => entry.id === input.arguments.page_id)
                : undefined);
            if (failRead.checked || !document) {
              failRead.checked = false;
              iframe.contentWindow!.postMessage(
                {
                  jsonrpc: "2.0",
                  id: msg.id,
                  result: {
                    isError: true,
                    content: [{ type: "text", text: "Page not found." }],
                    structuredContent: { error: { code: "page_not_found", retryable: false } },
                  },
                },
                "*",
              );
            } else if (holdRead.checked) {
              holdRead.checked = false;
              const requestId = msg.id;
              pendingRead = () => reply(requestId, document);
              completeRead.disabled = false;
            } else reply(msg.id, document);
          } else if (input.name === "update_page") {
            const command = input.arguments.command as { replace_content: { new_str: string } };
            const previous = saved.get(String(input.arguments.page_id))!;
            const document = {
              ...previous,
              markdown: command.replace_content.new_str,
              revision: previous.revision + 1,
            };
            saved.set(document.id, document);
            reply(msg.id, { ...document, operationId: input.arguments.operation_id });
          }
        } else {
          if (msg.method === "ui/update-model-context") contexts.push(msg.params);
          record();
          iframe.contentWindow!.postMessage({ jsonrpc: "2.0", id: msg.id, result: {} }, "*");
        }
      });
      iframe.srcdoc = bundle.replace(
        "<head>",
        "<head><meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'none'\">",
      );
    },
    { bundle: await resource.text(), finalBatch: paginationFixture },
  );
  return page.frameLocator('iframe[title="NoteFlare"]');
}

test("native Escape keeps an in-flight create attached to its draft and the next save updates that page", async ({
  page,
  request,
}) => {
  const ui = await mountCreateBridge(page, request);
  await ui.getByRole("button", { name: "New document", exact: true }).click();
  await ui.getByLabel("Title").fill("Created notes");
  await ui.getByLabel("Markdown draft").fill("Submitted text");
  await ui.getByRole("button", { name: "Save", exact: true }).click();
  await expect(page.getByRole("button", { name: "Complete submitted create" })).toBeEnabled();
  await page.evaluate(() => {
    document.querySelector("iframe")!.contentWindow!.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          content: [],
          structuredContent: {
            workspace: { id: "wiki", name: "Acceptance wiki" },
            initialPageId: "host-next",
            linkedPage: null,
          },
        },
      },
      "*",
    );
  });
  const dialog = ui.getByRole("dialog");
  await expect(dialog).toBeVisible();
  await expect(dialog.getByText(/cannot undo a save/)).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save and continue" })).toBeDisabled();
  await dialog.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(ui.getByLabel("Title")).toBeDisabled();
  await expect(ui.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
  await expect(ui.getByLabel("Markdown draft")).toBeEnabled();
  await ui.getByLabel("Markdown draft").fill("Newer text after Escape");
  await expect(ui.getByRole("button", { name: "Retry previous save" })).toBeDisabled();
  await page.getByRole("button", { name: "Complete submitted create" }).click();
  await expect(ui.getByText("Previous save confirmed. Your newer changes are still unsaved.")).toBeVisible();
  await expect(ui.getByLabel("Markdown draft")).toHaveValue("Newer text after Escape");
  await expect(ui.getByRole("heading", { name: "Created notes" })).toBeVisible();
  await expect(
    ui.getByRole("navigation", { name: "Recently created" }).getByRole("button", { name: "Created notes" }),
  ).toHaveCSS("font-size", "14px");
  await expect(
    ui.getByRole("navigation", { name: "Page location" }).getByRole("button", { name: "Space roots" }),
  ).toHaveCSS("font-size", "12px");
  await ui.getByRole("button", { name: "Save", exact: true }).click();
  await expect(ui.getByText("Document saved.")).toBeVisible();
  const record = JSON.parse(await page.locator("#save-bridge-record").innerText()) as {
    calls: Array<{ name: string; arguments: Record<string, unknown> }>;
  };
  expect(record.calls.filter((call) => call.name === "create_page")).toHaveLength(1);
  const updates = record.calls.filter((call) => call.name === "update_page");
  expect(updates).toHaveLength(1);
  expect(updates[0]!.arguments).toMatchObject({
    page_id: "created",
    expected_revision: 1,
    expected_content_epoch: 1,
    command: { replace_content: { new_str: "Newer text after Escape" } },
  });
  expect(record.calls.some((call) => call.name === "fetch_page" && call.arguments.page_id === "host-next")).toBe(false);
});

test("late creation notices announce separately and keep keyboard focus when dismissed or opened", async ({
  page,
  request,
}) => {
  const ui = await mountCreateBridge(page, request);
  const button = (name: string) => ui.getByRole("button", { name, exact: true });
  const dialog = ui.getByRole("dialog");
  const search = ui.getByRole("searchbox", { name: "Search wiki" });
  for (const title of ["First notes", "Second notes"]) {
    await button("New document").click();
    await ui.getByLabel("Title").fill(title);
    await button("Save").click();
    await button("Cancel").click();
    await dialog.getByRole("button", { name: "Discard and continue" }).press("Enter");
  }
  await button("Dismiss creation warning").press("Enter");
  await expect(search).toBeFocused();
  await page.getByRole("button", { name: "Complete submitted create" }).click();
  const announcements = ui.locator("output.visually-hidden");
  await expect(announcements).toHaveText("Created First notes. Created Second notes.");
  await expect(announcements.getByRole("button")).toHaveCount(0);
  expect(await announcements.ariaSnapshot()).toContain("- status");
  const firstNotice = ui.getByRole("group", { name: "Created First notes." });
  expect(await firstNotice.ariaSnapshot()).not.toContain("text: Created First notes.");

  const open = button("Open document First notes");
  await page.locator("#fail-next-load").check();
  await open.press("Enter");
  await expect(ui.getByRole("alert")).toHaveText("Page not found.");
  await expect(open).toBeFocused();

  await button("New document").click();
  await ui.getByLabel("Title").fill("Unsaved draft");
  await open.press("Enter");
  await dialog.getByRole("button", { name: "Keep editing" }).press("Enter");
  await expect(ui.getByLabel("Title")).toHaveValue("Unsaved draft");
  await expect(open).toBeFocused();

  await open.press("Enter");
  await dialog.getByRole("button", { name: "Discard and continue" }).press("Enter");
  await expect(ui.getByRole("heading", { name: "First notes" })).toBeFocused();
  await expect(open).toHaveCount(0);
  await button("Dismiss creation confirmation for Second notes").press("Enter");
  await expect(search).toBeFocused();
  await expect(announcements).toBeEmpty();
});

test("creation settlement and dismissal focus the outcome before its actions", async ({ page, request }) => {
  const ui = await mountCreateBridge(page, request);
  const button = (name: string) => ui.getByRole("button", { name, exact: true });
  const dialog = ui.getByRole("dialog");
  for (const title of ["First notes", "Second notes"]) {
    await button("New document").click();
    await ui.getByLabel("Title").fill(title);
    await button("Save").click();
    await button("Cancel").click();
    await dialog.getByRole("button", { name: "Discard and continue" }).press("Enter");
  }

  await button("Dismiss creation warning").focus();
  // Settle without moving keyboard focus to the simulated host.
  await page
    .getByRole("button", { name: "Complete submitted create" })
    .evaluate((control: HTMLButtonElement) => control.click());
  const second = ui.getByRole("group", { name: "Created Second notes." });
  await expect(second).toBeFocused();
  await expect(ui.locator("output.visually-hidden")).toHaveText("Created First notes.");
  await button("Dismiss creation confirmation for First notes").press("Enter");
  await expect(second).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(second).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(button("Open document Second notes")).toBeFocused();

  await button("New document").click();
  await ui.getByLabel("Title").fill("Draft stays open");
  await expect(ui.getByRole("combobox", { name: "Space" })).toBeDisabled();
  await button("Dismiss creation confirmation for Second notes").press("Enter");
  await expect(ui.getByRole("searchbox", { name: "Search wiki" })).toBeFocused();
  await expect(ui.getByLabel("Title")).toHaveValue("Draft stays open");
});

async function openFromHost(page: Page, id: string) {
  await page.evaluate((initialPageId) => {
    document.querySelector("iframe")!.contentWindow!.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          content: [],
          structuredContent: {
            workspace: { id: "wiki", name: "Acceptance wiki" },
            initialPageId,
            linkedPage: null,
          },
        },
      },
      "*",
    );
  }, id);
}

test("opening a created page from the host restores focus only for the removed notice", async ({ page, request }) => {
  const ui = await mountCreateBridge(page, request);
  const button = (name: string) => ui.getByRole("button", { name, exact: true });
  for (const title of ["First notes", "Second notes"]) {
    await button("New document").click();
    await ui.getByLabel("Title").fill(title);
    await button("Save").click();
    await button("Cancel").click();
    await ui.getByRole("dialog").getByRole("button", { name: "Discard and continue" }).press("Enter");
  }
  await button("Dismiss creation warning").focus();
  await page
    .getByRole("button", { name: "Complete submitted create" })
    .evaluate((control: HTMLButtonElement) => control.click());
  const second = ui.getByRole("group", { name: "Created Second notes." });
  await expect(second).toBeFocused();

  await openFromHost(page, "created");
  await expect(ui.getByRole("heading", { name: "First notes" })).toBeVisible();
  await expect(ui.getByRole("group", { name: "Created First notes." })).toHaveCount(0);
  await expect(second).toBeFocused();

  await openFromHost(page, "created-2");
  await expect(ui.getByRole("heading", { name: "Second notes" })).toBeVisible();
  await expect(second).toHaveCount(0);
  await expect(ui.getByRole("searchbox", { name: "Search wiki" })).toBeFocused();
});

for (const gesture of ["right click", "middle click", "disabled button press"] as const) {
  test(`removing a focused creation notice after a ${gesture} restores focus`, async ({ page, request }) => {
    const ui = await mountCreateBridge(page, request, "filled");
    const button = (name: string) => ui.getByRole("button", { name, exact: true });
    await button("New document").click();
    await ui.getByLabel("Title").fill("Created notes");
    await button("Save").click();
    await button("Cancel").click();
    await button("Discard and continue").press("Enter");
    await button("Dismiss creation warning").focus();
    await completeHostAction(page, "Complete submitted create");
    const row = ui.getByRole("group", { name: "Created Created notes." });
    await expect(row).toBeFocused();

    if (gesture === "disabled button press") {
      await page.locator("#hold-next-load").evaluate((control: HTMLInputElement) => {
        control.checked = true;
      });
      await openFromHost(page, "created");
      const open = button("Open document Created notes");
      await expect(open).toBeDisabled();
      const bounds = (await open.boundingBox())!;
      await page.mouse.click(bounds.x + bounds.width / 2, bounds.y + bounds.height / 2);
      await settlePluginFocus(row);
      await completeHostAction(page, "Complete page load");
    } else {
      await row.click({ button: gesture === "right click" ? "right" : "middle", position: { x: 6, y: 15 } });
      await openFromHost(page, "created");
    }
    await expect(row).toHaveCount(0);
    await expect(ui.getByRole("searchbox", { name: "Search wiki" })).toBeFocused();
  });
}

for (const returnTo of [
  "iframe viewport",
  "another control",
  "preview text",
  "viewport after a prior return",
  "viewport after an unrelated right click",
  "viewport after a quick bounce",
  "viewport after choosing a control during a quick bounce",
] as const) {
  test(`focus after the host removes a blurred notice and the user returns to ${returnTo}`, async ({
    page,
    request,
  }) => {
    const ui = await mountCreateBridge(page, request);
    const button = (name: string) => ui.getByRole("button", { name, exact: true });
    await button("New document").click();
    await ui.getByLabel("Title").fill("Created notes");
    await ui.getByLabel("Markdown draft").fill("Preview text");
    await button("Save").click();
    await button("Cancel").click();
    await ui.getByRole("dialog").getByRole("button", { name: "Discard and continue" }).press("Enter");
    await button("Dismiss creation warning").focus();
    await page
      .getByRole("button", { name: "Complete submitted create" })
      .evaluate((control: HTMLButtonElement) => control.click());
    const outcome = ui.getByRole("group", { name: "Created Created notes." });
    await expect(outcome).toBeFocused();
    const host = page.locator("#fail-next-load");
    await host.focus();
    await expect(host).toBeFocused();
    await outcome.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    if (returnTo === "viewport after a prior return" || returnTo === "viewport after an unrelated right click") {
      const neutralText = ui.getByText("NoteFlare", { exact: true });
      await neutralText.click({ button: returnTo === "viewport after an unrelated right click" ? "right" : "left" });
      await settlePluginFocus(neutralText);
      expect(await neutralText.evaluate(() => document.hasFocus() && document.activeElement === document.body)).toBe(
        true,
      );
      await host.focus();
      await expect(host).toBeFocused();
    }

    await openFromHost(page, "created");
    await expect(ui.getByRole("heading", { name: "Created notes" })).toBeVisible();
    await expect(outcome).toHaveCount(0);
    await expect(host).toBeFocused();

    if (
      returnTo === "viewport after a quick bounce" ||
      returnTo === "viewport after choosing a control during a quick bounce"
    ) {
      await host.evaluate((control, chooseDuringBounce) => {
        const iframe = document.querySelector("iframe")!;
        iframe.contentWindow!.focus();
        if (chooseDuringBounce)
          iframe.contentDocument!.querySelector<HTMLInputElement>('input[type="search"]')!.focus();
        control.focus();
      }, returnTo === "viewport after choosing a control during a quick bounce");
      await expect(host).toBeFocused();
    }

    const returnsToBody =
      returnTo === "preview text" ||
      returnTo === "viewport after a prior return" ||
      returnTo === "viewport after an unrelated right click" ||
      returnTo === "viewport after choosing a control during a quick bounce";
    const target =
      returnTo === "another control" ? button("Edit Markdown") : ui.getByRole("searchbox", { name: "Search wiki" });
    const previewText = ui.getByText("Preview text", { exact: true });
    if (returnTo === "preview text") {
      await previewText.click();
    } else if (returnTo !== "another control") {
      await page
        .locator('iframe[title="NoteFlare"]')
        .evaluate((iframe: HTMLIFrameElement) => iframe.contentWindow!.focus());
    } else {
      await target.focus();
    }
    await target.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    if (returnsToBody) {
      expect(await previewText.evaluate(() => document.hasFocus() && document.activeElement === document.body)).toBe(
        true,
      );
    } else {
      await expect(target).toBeFocused();
    }
  });
}

async function focusPluginViewport(page: Page) {
  await page
    .locator('iframe[title="NoteFlare"]')
    .evaluate((iframe: HTMLIFrameElement) => iframe.contentWindow!.focus());
}

async function settlePluginFocus(insideFrame: Locator) {
  await insideFrame.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  );
}

async function completeHostAction(page: Page, name: string, value?: string) {
  const button = page.getByRole("button", { name, exact: true });
  await expect(button).toBeEnabled();
  await button.evaluate((control: HTMLButtonElement, response) => {
    if (response !== undefined) control.value = response;
    control.click();
  }, value);
}

async function mountFilledPager(page: Page, request: APIRequestContext) {
  const ui = await mountCreateBridge(page, request, "filled");
  const more = ui.getByRole("button", { name: "More pages" });
  const last = ui.getByRole("button", { name: "Last page", exact: true });
  const root = ui.locator("html");
  const body = ui.locator("body");
  const loadMore = async () => {
    await more.press("Enter");
    await expect(ui.getByText("Loading more pages…")).toBeVisible();
  };
  return { ui, more, last, root, body, loadMore };
}

test("a document opened from a notice does not take focus during a held preview selection", async ({
  page,
  request,
}) => {
  const ui = await mountCreateBridge(page, request, "filled");
  const button = (name: string) => ui.getByRole("button", { name, exact: true });
  await button("New document").click();
  await ui.getByLabel("Title").fill("Created notes");
  await button("Save").click();
  await button("Cancel").click();
  await button("Discard and continue").press("Enter");
  await completeHostAction(page, "Complete submitted create");
  await button("First page").click();
  const preview = ui.getByText("First page preview", { exact: true });
  await expect(preview).toBeVisible();

  await page.locator("#hold-next-load").evaluate((control: HTMLInputElement) => {
    control.checked = true;
  });
  await button("Open document Created notes").click();
  await expect(page.getByRole("button", { name: "Complete page load" })).toBeEnabled();
  await ui.getByText("NoteFlare", { exact: true }).click();
  expect(await preview.evaluate(() => document.activeElement === document.body)).toBe(true);
  await preview.evaluate(() => {
    document.addEventListener("focusin", (event) => {
      if (event.target instanceof HTMLHeadingElement) document.documentElement.dataset.focusedHeading = "true";
    });
  });
  const bounds = (await preview.boundingBox())!;
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + 2, y);
  await page.mouse.down();
  try {
    await page.mouse.move(bounds.x + bounds.width - 2, y, { steps: 6 });
    expect(await preview.evaluate(() => window.getSelection()?.toString().trim())).toBeTruthy();
    await completeHostAction(page, "Complete page load");
    const heading = ui.getByRole("heading", { name: "Created notes", exact: true });
    await expect(heading).toBeVisible();
    await settlePluginFocus(heading);
    expect(await heading.evaluate(() => document.activeElement === document.body)).toBe(true);
  } finally {
    await page.mouse.up();
  }
  const root = ui.locator("html");
  await settlePluginFocus(root);
  await page.keyboard.press("ArrowDown");
  await settlePluginFocus(root);
  await expect(root).not.toHaveAttribute("data-focused-heading", "true");
});

const classicScrollbarLaunchOptions = {
  ignoreDefaultArgs: ["--hide-scrollbars"],
  args: ["--disable-features=OverlayScrollbar"],
};

async function mountScrollFixture(ui: FrameLocator, inViewport = false) {
  await ui.getByRole("main").evaluate((main, atViewport) => {
    if (atViewport) {
      document.documentElement.dir = "rtl";
      document.body.style.minHeight = "2800px";
      return;
    }
    const scroll = document.createElement("div");
    scroll.id = "scrollbar-fixture";
    scroll.style.cssText = "position:fixed;top:10px;right:15px;z-index:100;height:340px;width:210px;overflow-y:scroll";
    const contents = document.createElement("div");
    contents.style.height = "1800px";
    scroll.append(contents);
    main.append(scroll);
    const style = document.createElement("style");
    style.textContent =
      "#scrollbar-fixture::-webkit-scrollbar{width:18px} #scrollbar-fixture::-webkit-scrollbar-thumb{background:#888}";
    document.head.append(style);
  }, inViewport);
  return ui.locator(inViewport ? "html" : "#scrollbar-fixture");
}

async function mountClassicScrollbar(ui: FrameLocator, page: Page, inViewport = false) {
  const scroller = await mountScrollFixture(ui, inViewport);
  const bounds = (await (inViewport ? page.locator('iframe[title="NoteFlare"]') : scroller).boundingBox())!;
  const gutter = await scroller.evaluate(
    (element, atViewport) =>
      (atViewport ? window.innerWidth : element.getBoundingClientRect().width) - element.clientWidth,
    inViewport,
  );
  expect(gutter).toBeGreaterThan(0);
  const x = inViewport ? bounds.x + 2 + gutter / 2 : bounds.x + bounds.width - gutter / 2;
  return { scroller, bounds, x };
}

type ClassicScrollbarArgs = Pick<PlaywrightWorkerArgs, "playwright"> &
  Pick<PlaywrightWorkerOptions, "browserName"> &
  Pick<PlaywrightTestOptions, "isMobile" | "baseURL"> &
  Pick<PlaywrightTestArgs, "request">;

async function withClassicScrollbars(
  { playwright, browserName, isMobile, baseURL, request }: ClassicScrollbarArgs,
  run: (session: { page: Page } & Awaited<ReturnType<typeof mountFilledPager>>) => Promise<void>,
) {
  test.skip(browserName !== "chromium" || !!isMobile, "Uses a desktop Chromium scrollbar");
  if (!baseURL) throw new Error("The plugin test requires a base URL.");
  const browser = await playwright.chromium.launch(classicScrollbarLaunchOptions);
  try {
    const page = await browser.newPage({ baseURL, viewport: { width: 1200, height: 1000 } });
    await run({ page, ...(await mountFilledPager(page, request)) });
  } finally {
    await browser.close();
  }
}

test("a creation warning removed during a scrollbar drag waits for release", ({
  playwright,
  browserName,
  isMobile,
  baseURL,
  request,
}) =>
  withClassicScrollbars({ playwright, browserName, isMobile, baseURL, request }, async ({ page, ui }) => {
    const original = ui.getByRole("button", { name: "Dismiss creation warning" });
    const replacement = ui.getByRole("group", { name: "Created Created notes." });
    await ui.getByRole("button", { name: "New document" }).click();
    await ui.getByLabel("Title").fill("Created notes");
    await ui.getByRole("button", { name: "Save", exact: true }).click();
    await ui.getByRole("button", { name: "Cancel", exact: true }).click();
    await ui.getByRole("button", { name: "Discard and continue" }).press("Enter");

    const { scroller, bounds, x } = await mountClassicScrollbar(ui, page);
    await original.focus();
    await page.mouse.move(x, bounds.y + 25);
    await page.mouse.down();
    try {
      await page.mouse.move(x, bounds.y + 120, { steps: 7 });
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await expect(original).toBeFocused();
      await completeHostAction(page, "Complete submitted create");
      await expect(replacement).toBeVisible();
      await settlePluginFocus(replacement);
      await expect(ui.locator("body")).toBeFocused();
    } finally {
      await page.mouse.up();
    }
    await page.mouse.move(bounds.x + bounds.width / 2, bounds.y + 120);
    await expect(replacement).toBeFocused();
  }));

test("a key with nothing focused scrolls a held nested scroller without taking paging focus", ({
  playwright,
  browserName,
  isMobile,
  baseURL,
  request,
}) =>
  withClassicScrollbars({ playwright, browserName, isMobile, baseURL, request }, async ({ page, ...pager }) => {
    const { ui, more, root, body, loadMore } = pager;
    await loadMore();
    const scroller = await mountScrollFixture(ui);
    await scroller.evaluate((element) => {
      // A trusted content press establishes Chromium's scroll target without starting a thumb drag. A held thumb
      // pulls its scroller back once a key's scroll ends, which is real drag evidence. The "nested scrollbar with a
      // withheld release" drag scenarios cover a held nested thumb whose release is seen only on hover.
      const child = element.firstElementChild as HTMLElement;
      child.style.pointerEvents = "none";
      const focusableChild = document.createElement("button");
      focusableChild.textContent = "Nested page";
      child.append(focusableChild);
      element.addEventListener("mousedown", (event) => event.preventDefault(), { once: true });
      window.addEventListener(
        "click",
        (event) => {
          if (event.target === element) event.stopImmediatePropagation();
        },
        { capture: true, once: true },
      );
    });

    const bounds = (await scroller.boundingBox())!;
    await page.mouse.move(bounds.x + 25, bounds.y + 25);
    await page.mouse.down();
    try {
      await expect(more).toBeFocused();
      await more.evaluate((button: HTMLButtonElement) => button.blur());
      await completeHostAction(page, "Complete listing");
      await expect(pager.last).toBeVisible();
      await expect(body).toBeFocused();

      // With nothing focused, Chromium scrolls from the last press, as in the narrow sidebar's page list.
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      expect(await root.evaluate(() => window.scrollY)).toBe(0);
      await expect(body).toBeFocused();

      await page.keyboard.press("ArrowDown");
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
      await expect(body).toBeFocused();
    } finally {
      await page.mouse.up();
    }
    await page.keyboard.press("ArrowDown");
    await settlePluginFocus(root);
    await expect(body).toBeFocused();
  }));

async function mountLoadingCreation(page: Page, request: APIRequestContext) {
  const ui = await mountCreateBridge(page, request, "filled");
  const button = (name: string) => ui.getByRole("button", { name, exact: true });
  await button("New document").click();
  await ui.getByLabel("Title").fill("Created notes");
  await button("Save").click();
  await button("Cancel").click();
  await button("Discard and continue").press("Enter");
  await completeHostAction(page, "Complete submitted create");
  await page.locator("#hold-next-load").evaluate((control: HTMLInputElement) => {
    control.checked = true;
  });
  await button("Open document Created notes").click();
  await ui.getByText("NoteFlare", { exact: true }).click();
  const scroller = await mountScrollFixture(ui);
  await settlePluginFocus(scroller);
  return { ui, scroller, heading: ui.getByRole("heading", { name: "Created notes" }) };
}

test("keyboard scrolling started before pointer contact cannot take focus during the press", async ({
  browserName,
  isMobile,
  page,
  request,
}) => {
  test.skip(browserName !== "chromium" || !!isMobile, "Uses desktop Chromium keyboard scrolling");
  const { ui, scroller, heading } = await mountLoadingCreation(page, request);
  await scroller.evaluate((element: HTMLElement) => {
    element.tabIndex = -1;
    element.focus();
    // Press after the app receives the trusted key, before Chromium delivers the first scroll frame.
    window.addEventListener(
      "keydown",
      () =>
        element.dispatchEvent(new PointerEvent("pointerdown", { pointerType: "mouse", isPrimary: true, buttons: 1 })),
      { once: true },
    );
  });
  await page.keyboard.press("PageDown");
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
  await scroller.blur();
  await completeHostAction(page, "Complete page load");
  await expect(heading).toBeVisible();
  await page.keyboard.press("ArrowDown");
  await expect(ui.locator("body")).toBeFocused();
  await scroller.evaluate((element) => element.dispatchEvent(new PointerEvent("pointerup", { pointerType: "mouse" })));
  await settlePluginFocus(heading);
  await page.keyboard.press("ArrowDown");
  await expect(heading).toBeFocused();
});

test("keyboard scrolling under a held pointer stays distinct from a drag when a notice opens", async ({
  browserName,
  isMobile,
  page,
  request,
}) => {
  test.skip(browserName !== "chromium" || !!isMobile, "Uses desktop Chromium keyboard scrolling");
  const { ui, scroller, heading } = await mountLoadingCreation(page, request);
  await scroller.evaluate((element) => {
    (element.firstElementChild as HTMLElement).style.pointerEvents = "none";
    element.addEventListener("mousedown", (event) => event.preventDefault(), { once: true });
    window.addEventListener("click", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
  });
  const bounds = (await scroller.boundingBox())!;
  await page.mouse.move(bounds.x + 25, bounds.y + 25);
  await page.mouse.down();
  try {
    await page.keyboard.press("PageDown");
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
    await completeHostAction(page, "Complete page load");
    await expect(heading).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await expect(ui.locator("body")).toBeFocused();
  } finally {
    await page.mouse.up();
  }
  await settlePluginFocus(heading);
  await page.keyboard.press("ArrowDown");
  await expect(heading).toBeFocused();
});

for (const refreshOutcome of ["target retained", "target removed", "different folder", "jump focused"] as const) {
  test(`paging clears the jump after a listing refresh with ${refreshOutcome}`, async ({ page, request }) => {
    const ui = await mountCreateBridge(page, request, "filled");
    const more = ui.getByRole("button", { name: "More pages" });
    const last = ui.getByRole("button", { name: "Last page", exact: true });
    const complete = page.getByRole("button", { name: "Complete listing" });
    const host = page.locator("#fail-next-load");
    if (refreshOutcome !== "different folder") {
      await ui.getByRole("button", { name: "New document" }).click();
      await ui.getByLabel("Title").fill("Created notes");
      await ui.getByRole("button", { name: "Save", exact: true }).click();
      await ui.getByRole("button", { name: "Cancel", exact: true }).click();
      await ui.getByRole("button", { name: "Discard and continue" }).click();
      await expect(ui.getByRole("dialog")).toHaveCount(0);
    }
    await more.click();
    await expect(ui.getByText("Loading more pages…")).toBeVisible();
    await expect(complete).toBeEnabled();
    await host.focus();
    await complete.evaluate((control: HTMLButtonElement) => control.click());
    await expect(last).toBeVisible();

    const jump = ui.getByRole("button", { name: "Jump to new pages" });
    await expect(jump).toBeVisible();
    if (refreshOutcome === "jump focused") await jump.focus();
    if (refreshOutcome === "different folder") {
      await openFromHost(page, "other");
      await expect(ui.getByRole("heading", { name: "Other folder document" })).toBeVisible();
      await expect(last).toBeVisible();
    } else {
      await page
        .getByRole("button", { name: "Complete submitted create" })
        .evaluate((control: HTMLButtonElement) => control.click());
      await expect(complete).toBeEnabled();
      const removed = refreshOutcome === "target removed";
      await complete.evaluate((control: HTMLButtonElement, remove) => {
        control.value = remove ? "remove" : "keep";
        control.click();
      }, removed);
      if (removed) {
        // A missing row triggers a rebuild that starts from the newly fetched first batch.
        await expect(complete).toBeEnabled();
        await complete.evaluate((control: HTMLButtonElement) => control.click());
        await expect(last).toHaveCount(0);
      }
      await expect(ui.getByRole("navigation", { name: "Recently created" })).toHaveCount(0);
    }
    await expect(jump).toHaveCount(0);
    const done = ui.getByRole("button", { name: "All pages loaded" });
    await expect(refreshOutcome === "jump focused" ? done : host).toBeFocused();
    await expect(done).toHaveCount(refreshOutcome === "different folder" ? 0 : 1);
  });
}

test("a failed continuation keeps the pager available for a deliberate retry", async ({ page, request }) => {
  const { ui, more, loadMore, last } = await mountFilledPager(page, request);
  await loadMore();
  await completeHostAction(page, "Complete listing", "fail");
  await expect(ui.getByText("Could not load the next batch.")).toBeVisible();
  await expect(more).toBeFocused();
  await expect(more).toBeEnabled();
  await loadMore();
  await completeHostAction(page, "Complete listing", "");
  await expect(last).toBeVisible();
  await expect(ui.getByRole("button", { name: "All pages loaded" })).toBeFocused();
});

test("a completed batch does not take focus back from the host or redirect a returning keyboard", async ({
  page,
  request,
}) => {
  const { ui, loadMore, last } = await mountFilledPager(page, request);
  await loadMore();
  const host = page.locator("#fail-next-load");
  await host.focus();
  await completeHostAction(page, "Complete listing");
  await expect(last).toBeVisible();
  await expect(host).toBeFocused();
  await focusPluginViewport(page);
  const search = ui.getByRole("searchbox", { name: "Search wiki" });
  await search.focus();
  await page.keyboard.press("ArrowDown");
  await settlePluginFocus(search);
  await expect(search).toBeFocused();
});

test(
  "pointer and touch users can jump to the newly loaded rows",
  { tag: "@mobile-sidebar" },
  async ({ page, request, hasTouch }) => {
    const { ui, more, last } = await mountFilledPager(page, request);
    if (hasTouch) await more.tap();
    else await more.click();
    await completeHostAction(page, "Complete listing");
    const jump = ui.getByRole("button", { name: "Jump to new pages" });
    if (hasTouch) await jump.tap();
    else await jump.click();
    await expect(last).toBeFocused();
  },
);

for (const keepPagerFocus of [false, true]) {
  test(`an automatic refresh that exhausts the cursor preserves ${keepPagerFocus ? "pager focus" : "focus elsewhere"}`, async ({
    page,
    request,
  }) => {
    const ui = await mountCreateBridge(page, request, "refresh");
    const more = ui.getByRole("button", { name: "More pages" });
    const last = ui.getByRole("button", { name: "Last page", exact: true });
    const search = ui.getByRole("searchbox", { name: "Search wiki" });
    const complete = page.getByRole("button", { name: "Complete listing" });
    await ui.getByRole("button", { name: "New document" }).click();
    await ui.getByLabel("Title").fill("Created notes");
    await ui.getByRole("button", { name: "Save", exact: true }).click();
    await ui.getByRole("button", { name: "Cancel", exact: true }).click();
    await ui.getByRole("button", { name: "Discard and continue" }).click();
    await (keepPagerFocus ? more : search).focus();
    await page
      .getByRole("button", { name: "Complete submitted create" })
      .evaluate((control: HTMLButtonElement) => control.click());
    await expect(complete).toBeEnabled();
    await complete.evaluate((control: HTMLButtonElement) => control.click());
    await expect(more).toHaveCount(0);
    await expect(last).toBeVisible();
    await expect(keepPagerFocus ? ui.getByRole("button", { name: "All pages loaded" }) : search).toBeFocused();
  });
}

for (const focusAfterPaging of ["first new row", "empty batch", "chosen control"] as const) {
  test(`finishing keyboard pagination preserves focus for ${focusAfterPaging}`, async ({
    page,
    request,
    browserName,
  }) => {
    const ui = await mountCreateBridge(page, request, focusAfterPaging === "empty batch" ? "empty" : "filled");
    const search = ui.getByRole("searchbox", { name: "Search wiki" });
    const more = ui.getByRole("button", { name: "More pages" });
    const complete = page.getByRole("button", { name: "Complete listing" });
    await more.press("Enter");
    await expect(more).toBeFocused();
    await expect(complete).toBeEnabled();
    if (focusAfterPaging === "chosen control") await search.focus();
    await more.evaluate((button) => button.setAttribute("data-original", "yes"));
    await complete.evaluate((control: HTMLButtonElement) => control.click());
    const done = ui.getByRole("button", { name: "All pages loaded" });
    await expect(done).toHaveAttribute("data-original", "yes");
    await expect(done).toHaveAttribute("aria-disabled", "true");
    const jump = ui.getByRole("button", { name: "Jump to new pages" });
    await expect(
      ui.getByText(focusAfterPaging === "empty batch" ? "1 page loaded." : "3 pages loaded.", { exact: true }),
    ).toBeVisible();
    await expect(focusAfterPaging === "chosen control" ? search : done).toBeFocused();
    if (focusAfterPaging === "empty batch") await expect(jump).toHaveCount(0);
    if (focusAfterPaging === "first new row") {
      await page.keyboard.press("Enter");
      await expect(complete).toBeDisabled();
      // WebKit on macOS uses Option-Tab to include buttons in keyboard navigation.
      await page.keyboard.press(browserName === "webkit" && process.platform === "darwin" ? "Alt+Tab" : "Tab");
      await expect(jump).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(ui.getByRole("button", { name: "Last page", exact: true })).toBeFocused();
    }
  });
}
