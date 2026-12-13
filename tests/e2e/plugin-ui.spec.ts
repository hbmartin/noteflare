import {
  expect,
  test,
  type APIRequestContext,
  type CDPSession,
  type FrameLocator,
  type Locator,
  type Mouse,
  type Page,
  type PlaywrightTestArgs,
  type PlaywrightTestOptions,
  type PlaywrightWorkerArgs,
  type PlaywrightWorkerOptions,
} from "@playwright/test";

test("the sidebar resumes Save and continue after a NoteFlare approval", async ({ page, request }) => {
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
  await check.click();
  await expect(ui.getByRole("heading", { name: "Next document" })).toBeVisible();
  await expect(dialog).not.toBeVisible();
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

async function completeHostAction(page: Page, name: string) {
  const button = page.getByRole("button", { name, exact: true });
  await expect(button).toBeEnabled();
  await button.evaluate((control: HTMLButtonElement) => control.click());
}

test("the iframe can settle before React commits the last batch", async ({ page, request }) => {
  await page.addInitScript(() => {
    const queues: Array<() => void> = [];
    const NativeMessageChannel = window.MessageChannel;
    let hold = false;
    // Hold React's scheduled work while native window focus and animation frames continue.
    window.MessageChannel = class extends NativeMessageChannel {
      constructor() {
        super();
        const post = this.port2.postMessage.bind(this.port2);
        this.port2.postMessage = (message, options) => {
          const send = () => post(message, Array.isArray(options) ? { transfer: options } : options);
          if (hold) {
            queues.push(send);
            document.documentElement.dataset.heldReactTask = "true";
          } else send();
        };
      }
    };
    window.addEventListener("hold-test-react-tasks", () => {
      hold = true;
    });
    window.addEventListener("release-test-react-tasks", () => {
      hold = false;
      for (const run of queues.splice(0)) run();
    });
  });
  const ui = await mountCreateBridge(page, request, "filled");
  const more = ui.getByRole("button", { name: "More pages" });
  const last = ui.getByRole("button", { name: "Last page", exact: true });
  const complete = page.getByRole("button", { name: "Complete listing" });
  await more.press("Enter");
  await expect(ui.getByText("Loading more pages…")).toBeVisible();
  await page.locator("#fail-next-load").focus();
  await more.evaluate(() => window.dispatchEvent(new Event("hold-test-react-tasks")));
  await complete.evaluate((control: HTMLButtonElement) => control.click());
  await expect(ui.locator("html")).toHaveAttribute("data-held-react-task", "true");
  await focusPluginViewport(page);
  await more.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
  await expect(more).toBeVisible();
  await expect(last).toHaveCount(0);
  await more.evaluate(() => window.dispatchEvent(new Event("release-test-react-tasks")));
  await expect(last).toBeFocused();
});

for (const refreshOutcome of ["target retained", "target removed", "different folder"] as const) {
  test(`blurred paging recovery after a listing refresh with ${refreshOutcome}`, async ({ page, request }) => {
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
    }
    await more.press("Enter");
    await expect(complete).toBeEnabled();
    await host.focus();
    await complete.evaluate((control: HTMLButtonElement) => control.click());
    await expect(last).toBeVisible();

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
    await expect(host).toBeFocused();
    await focusPluginViewport(page);
    const heading = ui.getByRole("complementary", { name: "Wiki navigation" });
    await heading.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    if (refreshOutcome === "target retained") await expect(last).toBeFocused();
    else if (refreshOutcome === "target removed")
      await expect(ui.getByRole("searchbox", { name: "Search wiki" })).toBeFocused();
    else
      expect(await heading.evaluate(() => document.hasFocus() && document.activeElement === document.body)).toBe(true);
  });
}

for (const returnTo of [
  "iframe viewport",
  "preview text",
  "chosen control",
  "right click",
  "context menu without pointer release",
  "preview click during scroll",
  "touch pan",
  "text selection",
] as const) {
  test(`a last batch that arrives while blurred preserves the user's focus on ${returnTo}`, async ({
    browserName,
    page,
    request,
  }) => {
    test.skip(returnTo === "touch pan" && browserName !== "chromium", "Native touch injection uses Chromium CDP");
    const ui = await mountCreateBridge(page, request, "filled");
    await ui.getByRole("button", { name: "First page", exact: true }).click();
    const preview = ui.getByText("First page preview", { exact: true });
    await expect(preview).toBeVisible();
    const last = ui.getByRole("button", { name: "Last page", exact: true });
    const search = ui.getByRole("searchbox", { name: "Search wiki" });
    const more = ui.getByRole("button", { name: "More pages" });
    const complete = page.getByRole("button", { name: "Complete listing" });
    const host = page.locator("#fail-next-load");
    await more.press("Enter");
    await expect(more).toBeFocused();
    await expect(complete).toBeEnabled();
    await host.focus();
    await complete.evaluate((control: HTMLButtonElement) => control.click());
    await expect(last).toBeVisible();
    await expect(more).toHaveCount(0);
    await expect(host).toBeFocused();

    if (returnTo === "chosen control") await search.focus();
    else if (returnTo === "preview text") await preview.click();
    else if (returnTo === "right click" || returnTo === "context menu without pointer release") {
      if (returnTo === "context menu without pointer release") {
        // Model a native context menu that consumes the release before it reaches NoteFlare.
        await preview.evaluate((element) => {
          window.addEventListener(
            "pointerup",
            (event) => {
              event.stopImmediatePropagation();
              element.dataset.releaseWithheld = "true";
            },
            { once: true, capture: true },
          );
        });
      }
      await preview.click({ button: "right" });
      if (returnTo === "context menu without pointer release")
        await expect(preview).toHaveAttribute("data-release-withheld", "true");
    } else if (returnTo === "preview click during scroll") {
      await preview.evaluate((element) => {
        document.body.style.minHeight = "1600px";
        window.addEventListener("scroll", () => (element.dataset.scrolled = "true"), { once: true });
        element.addEventListener("click", () => (element.dataset.clicked = "true"), { once: true });
      });
      const bounds = (await preview.boundingBox())!;
      await page.mouse.move(bounds.x + 4, bounds.y + bounds.height / 2);
      await page.mouse.down();
      await preview.evaluate(() => window.scrollBy(0, 4));
      await expect(preview).toHaveAttribute("data-scrolled", "true");
      await page.mouse.up();
      await expect(preview).toHaveAttribute("data-clicked", "true");
    } else if (returnTo === "touch pan") {
      await preview.evaluate((element) => {
        element.style.paddingBottom = "1200px";
        element.addEventListener(
          "pointercancel",
          () => {
            element.dataset.touchCanceled = "true";
          },
          { once: true },
        );
      });
      const bounds = (await preview.boundingBox())!;
      const client = await page.context().newCDPSession(page);
      await client.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
      const point = (y: number) => ({ x: Math.round(bounds.x + 20), y: Math.round(y) });
      const startY = bounds.y + 200;
      await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point(startY)] });
      for (const distance of [40, 80, 120, 160]) {
        await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [point(startY - distance)] });
      }
      await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await expect(preview).toHaveAttribute("data-touch-canceled", "true");
    } else if (returnTo === "text selection") {
      const point = await preview.evaluate((element) => {
        const range = document.createRange();
        range.selectNodeContents(element);
        const text = range.getBoundingClientRect();
        const frame = window.frameElement!.getBoundingClientRect();
        return { x: frame.x + text.x, y: frame.y + text.y + text.height / 2, width: text.width };
      });
      await page.mouse.move(point.x + 1, point.y);
      await page.mouse.down();
      await page.mouse.move(point.x + point.width - 1, point.y, { steps: 8 });
      await page.mouse.up();
      expect(await preview.evaluate(() => window.getSelection()?.toString().trim())).toBeTruthy();
    } else await focusPluginViewport(page);
    await last.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    if (returnTo === "right click" || returnTo === "context menu without pointer release") {
      expect(await preview.evaluate(() => document.activeElement === document.body)).toBe(true);
      if (returnTo === "right click") {
        for (const key of ["Meta+c", "Control+a", "Alt+ArrowDown", "Shift+ArrowDown", "CapsLock", "Space"]) {
          await page.keyboard.press(key);
          await settlePluginFocus(preview);
          expect(await preview.evaluate(() => document.activeElement === document.body)).toBe(true);
        }
      }
      await page.keyboard.press("ArrowDown");
      await expect(last).toBeFocused();
    } else if (returnTo === "touch pan") {
      expect(await preview.evaluate(() => document.activeElement === document.body)).toBe(true);
      await host.focus();
      await focusPluginViewport(page);
      await expect(last).toBeFocused();
    } else if (
      returnTo === "preview text" ||
      returnTo === "text selection" ||
      returnTo === "preview click during scroll"
    ) {
      expect(await preview.evaluate(() => document.hasFocus() && document.activeElement === document.body)).toBe(true);
      if (returnTo === "preview click during scroll") {
        await page.keyboard.press("ArrowDown");
        await settlePluginFocus(preview);
        expect(await preview.evaluate(() => document.activeElement === document.body)).toBe(true);
      }
      await host.focus();
      await focusPluginViewport(page);
      await last.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(await preview.evaluate(() => document.activeElement === document.body)).toBe(true);
    } else {
      await expect(returnTo === "chosen control" ? search : last).toBeFocused();
    }
  });
}

async function startPagingFromPreview(page: Page, request: APIRequestContext) {
  const ui = await mountCreateBridge(page, request, "filled");
  await ui.getByRole("button", { name: "First page", exact: true }).click();
  const preview = ui.getByText("First page preview", { exact: true });
  const last = ui.getByRole("button", { name: "Last page", exact: true });
  await ui.getByRole("button", { name: "More pages" }).press("Enter");
  await expect(ui.getByText("Loading more pages…")).toBeVisible();
  await page.locator("#fail-next-load").focus();
  return { ui, preview, last };
}

async function observeNavigationKeys(root: Locator) {
  await root.evaluate((element) => {
    document.body.style.minHeight = "4000px";
    document.addEventListener("keydown", (event) => {
      element.setAttribute("data-key-prevented", String(event.defaultPrevented));
    });
  });
}

for (const timing of ["before", "after"] as const) {
  for (const key of ["Tab", "Shift+Tab"] as const) {
    test(`${key} follows native tab order ${timing} the final batch`, async ({ browserName, page, request }) => {
      const { ui, preview, last } = await startPagingFromPreview(page, request);
      if (timing === "after") {
        await completeHostAction(page, "Complete listing");
        await expect(last).toBeVisible();
      }
      await preview.click({ button: "right" });
      await settlePluginFocus(preview);
      expect(await preview.evaluate(() => document.activeElement === document.body)).toBe(true);
      await page.keyboard.press(key);
      // The app leaves Tab to the browser, and the preview is the frame's last content. Shift+Tab reaches the frame's
      // last control. For Tab, Chromium 160 continues to the host's next control after the frame, while Firefox (like
      // Chromium 156) goes to the frame's first control.
      const expected =
        key === "Shift+Tab"
          ? ui.getByRole("button", { name: "Refresh", exact: true })
          : browserName === "firefox"
            ? ui.getByRole("button", { name: "New document", exact: true })
            : page.locator("#fail-next-load");
      await expect(expected).toBeFocused();
      if (timing === "before") {
        await completeHostAction(page, "Complete listing");
        await expect(last).toBeVisible();
      }
      await settlePluginFocus(last);
      await expect(expected).toBeFocused();
    });
  }
}

test("Home at the top leaves a pending paging handoff waiting for another key", async ({ page, request }) => {
  const { ui, preview, last } = await startPagingFromPreview(page, request);
  const root = ui.locator("html");
  await observeNavigationKeys(root);
  await preview.click({ button: "right" });
  await root.evaluate(() => window.scrollTo(0, 0));
  await settlePluginFocus(root);

  await page.keyboard.press("Home");
  await expect(root).toHaveAttribute("data-key-prevented", "false");
  await completeHostAction(page, "Complete listing");
  await expect(last).toBeVisible();
  await settlePluginFocus(root);
  expect(await root.evaluate(() => document.activeElement === document.body && window.scrollY === 0)).toBe(true);

  await page.keyboard.press("Home");
  await expect(root).toHaveAttribute("data-key-prevented", "true");
  await expect(last).toBeFocused();
});

for (const key of ["PageDown", "End"] as const) {
  test(`${key} scrolls before the final batch and can focus it on a second press`, async ({ page, request }) => {
    const { ui, preview, last } = await startPagingFromPreview(page, request);
    const root = ui.locator("html");
    await observeNavigationKeys(root);
    await preview.click({ button: "right" });
    await settlePluginFocus(root);

    await page.keyboard.press(key);
    await expect(root).toHaveAttribute("data-key-prevented", "false");
    await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(500);
    await completeHostAction(page, "Complete listing");
    await expect(last).toBeVisible();
    await settlePluginFocus(root);
    expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
    await expect(last).not.toBeInViewport();

    await page.keyboard.press(key);
    await expect(root).toHaveAttribute("data-key-prevented", "true");
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport();
  });

  test(`${key} scrolls while a final batch is pending and after a failed read`, async ({ page, request }) => {
    const { ui, preview, last } = await startPagingFromPreview(page, request);
    const root = ui.locator("html");
    await observeNavigationKeys(root);
    await preview.click({ button: "right" });
    await settlePluginFocus(root);

    await page.keyboard.press(key);
    await expect(root).toHaveAttribute("data-key-prevented", "false");
    await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);

    const complete = page.getByRole("button", { name: "Complete listing", exact: true });
    await complete.evaluate((control: HTMLButtonElement) => {
      control.value = "fail";
      control.click();
    });
    await expect(ui.getByText("Could not load the next batch.")).toBeVisible();
    await root.evaluate((element) => {
      window.scrollTo(0, 0);
      element.removeAttribute("data-key-prevented");
    });
    await page.keyboard.press(key);
    await expect(root).toHaveAttribute("data-key-prevented", "false");
    await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect(last).toHaveCount(0);
  });

  test(`${key} scrolls normally unless it resumes a paging handoff`, async ({ page, request }) => {
    const { ui, preview, last } = await startPagingFromPreview(page, request);
    const root = ui.locator("html");
    await completeHostAction(page, "Complete listing");
    await expect(last).toBeVisible();
    await observeNavigationKeys(root);
    await preview.click({ button: "right" });
    await settlePluginFocus(preview);
    await preview.evaluate(() => window.scrollTo(0, 1100));
    await expect(last).not.toBeInViewport();

    await page.keyboard.press(key);
    await expect(root).toHaveAttribute("data-key-prevented", "true");
    await expect(last).toBeFocused();
    await expect(last).toBeInViewport();
    await last.evaluate((button: HTMLButtonElement) => {
      button.blur();
      window.scrollTo(0, 0);
    });
    await settlePluginFocus(preview);
    await page.keyboard.press(key);
    await expect(root).toHaveAttribute("data-key-prevented", "false");
    await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await expect(last).not.toBeFocused();
  });
}

for (const activation of ["Tab then Enter", "Space"] as const) {
  test(`${activation} can page after a pointer release and click were withheld`, async ({ page, request }) => {
    const ui = await mountCreateBridge(page, request, "filled");
    const more = ui.getByRole("button", { name: "More pages" });
    await more.evaluate((button) => {
      const prior = document.createElement("button");
      prior.id = "before-pager";
      prior.textContent = "Before pager";
      button.before(prior);
      for (const type of ["pointerup", "click"]) {
        window.addEventListener(type, (event) => event.stopImmediatePropagation(), { once: true, capture: true });
      }
    });
    await ui.getByText("NoteFlare", { exact: true }).click();
    if (activation === "Tab then Enter") {
      await ui.locator("#before-pager").focus();
      await page.keyboard.press("Tab");
    } else {
      await more.focus();
    }
    await expect(more).toBeFocused();
    await page.keyboard.press(activation === "Space" ? "Space" : "Enter");
    await expect(ui.getByText("Loading more pages…")).toBeVisible();
    await completeHostAction(page, "Complete listing");
    await expect(ui.getByRole("button", { name: "Last page", exact: true })).toBeFocused();
  });
}

for (const gesture of ["wheel scroll", "selection into the preview"] as const) {
  test(`a background press with ${gesture} does not take paging focus`, async ({ page, request }) => {
    const ui = await mountCreateBridge(page, request, "filled");
    await ui.getByRole("button", { name: "First page", exact: true }).click();
    const preview = ui.getByText("First page preview", { exact: true });
    const root = ui.locator("html");
    await root.evaluate((element) => {
      document.body.style.cssText = "width:60%;min-height:4000px";
      document.addEventListener("pointerdown", (event) => {
        element.setAttribute("data-background-press", String(event.target === element));
      });
    });
    const more = ui.getByRole("button", { name: "More pages" });
    await more.press("Enter");
    await expect(ui.getByText("Loading more pages…")).toBeVisible();
    const frameBounds = (await page.locator('iframe[title="NoteFlare"]').boundingBox())!;
    const textBounds = (await preview.boundingBox())!;
    const y = textBounds.y + textBounds.height / 2;
    await page.mouse.move(frameBounds.x + frameBounds.width - 45, y);
    await page.mouse.down();
    const last = ui.getByRole("button", { name: "Last page", exact: true });
    try {
      await expect(root).toHaveAttribute("data-background-press", "true");
      expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
      if (gesture === "wheel scroll") {
        await page.mouse.wheel(0, 400);
      } else {
        await page.mouse.move(textBounds.x + 4, y, { steps: 10 });
        await expect.poll(() => root.evaluate(() => window.getSelection()?.toString())).toContain("page preview");
        await root.evaluate(() => window.scrollTo(0, 100));
      }
      await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await completeHostAction(page, "Complete listing");
      await expect(last).toBeVisible();
    } finally {
      await page.mouse.up();
    }
    await settlePluginFocus(root);
    expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
    await page.keyboard.press("ArrowDown");
    if (gesture === "wheel scroll") await expect(last).toBeFocused();
    else {
      await settlePluginFocus(root);
      expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
    }
  });
}

for (const contact of ["ordinary", "context menu", "context menu without pointer release"] as const) {
  test(`a stationary touch held across the final batch leaves focus on the background (${contact})`, async ({
    browserName,
    page,
    request,
  }) => {
    test.skip(browserName !== "chromium", "Native touch injection uses Chromium CDP");
    const ui = await mountCreateBridge(page, request, "filled");
    const more = ui.getByRole("button", { name: "More pages" });
    const last = ui.getByRole("button", { name: "Last page", exact: true });
    const root = ui.locator("html");
    await root.evaluate((element, withholdRelease) => {
      document.body.style.cssText = "width:60%;min-height:4000px";
      document.addEventListener("pointerdown", (event) => {
        if (event.pointerType === "touch" && event.target === element) {
          element.setAttribute("data-background-touch", String(event.pointerId));
        }
      });
      if (withholdRelease) {
        for (const type of ["pointerup", "pointercancel"] as const) {
          window.addEventListener(
            type,
            (event) => {
              if (event.pointerType === "touch") event.stopImmediatePropagation();
            },
            true,
          );
        }
        document.addEventListener("touchend", () => element.setAttribute("data-touch-ended", "true"), { once: true });
      }
    }, contact === "context menu without pointer release");
    await more.press("Enter");
    await expect(ui.getByText("Loading more pages…")).toBeVisible();

    const frameBounds = (await page.locator('iframe[title="NoteFlare"]').boundingBox())!;
    const client = await page.context().newCDPSession(page);
    await client.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(frameBounds.x + frameBounds.width * 0.85), y: Math.round(frameBounds.y + 350) }],
    });
    try {
      await expect(root).toHaveAttribute("data-background-touch", /^\d+$/);
      if (contact !== "ordinary") {
        await root.evaluate((element) => {
          // Model a browser dispatching a long-press menu before the finger is lifted.
          element.dispatchEvent(
            new PointerEvent("contextmenu", {
              bubbles: true,
              pointerId: Number(element.getAttribute("data-background-touch")),
              pointerType: "touch",
              isPrimary: true,
            }),
          );
        });
        await settlePluginFocus(root);
      }
      await expect(more).toBeFocused();
      await completeHostAction(page, "Complete listing");
      await expect(last).toBeVisible();
      expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
    } finally {
      await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await settlePluginFocus(root);
    if (contact === "context menu without pointer release")
      await expect(root).toHaveAttribute("data-touch-ended", "true");
    expect(
      await root.evaluate(() => ({ focusedOnBody: document.activeElement === document.body, y: window.scrollY })),
    ).toEqual({ focusedOnBody: true, y: 0 });
    await page.keyboard.press("ArrowDown");
    await expect(last).toBeFocused();
  });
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

async function dispatchPointer(
  target: Locator,
  type: string,
  init: Pick<PointerEventInit, "pointerId" | "pointerType" | "button" | "buttons" | "clientX" | "clientY">,
) {
  await target.evaluate(
    (element, { eventType, pointer }) => {
      element.dispatchEvent(new PointerEvent(eventType, { bubbles: true, isPrimary: true, ...pointer }));
    },
    { eventType: type, pointer: init },
  );
}

const penTip = { pointerId: 21, pointerType: "pen", button: 0, buttons: 1 };
const penBarrel = { ...penTip, button: 2, buttons: 2 };

for (const release of ["pointerup", "touchend"] as const) {
  test(`a detached pager restores focus from ${release}`, async ({ browserName, page, request }) => {
    test.skip(browserName !== "chromium", "Native touch injection uses Chromium CDP");
    const { more, last, root, body, loadMore } = await mountFilledPager(page, request);
    await loadMore();
    await more.evaluate((element, releaseEvent) => {
      const html = document.documentElement;
      element.addEventListener("touchstart", () => (html.dataset.pagerTouch = "started"), { once: true });
      element.addEventListener(releaseEvent, () => (html.dataset.pagerTouch = String(element.isConnected)), true);
      document.addEventListener(releaseEvent, () => (html.dataset.documentRelease = "true"), true);
      // A context menu may suppress the compatibility mouse sequence, including focus on mousedown.
      window.addEventListener("mousedown", (event) => event.preventDefault(), { capture: true, once: true });
      window.addEventListener("click", (event) => event.stopImmediatePropagation(), { capture: true, once: true });
      // Leave only the release under test, so each detached-target listener is checked on its own.
      const withheld = releaseEvent === "touchend" ? ["pointerup", "pointercancel"] : ["touchend", "touchcancel"];
      for (const type of withheld) element.addEventListener(type, (event) => event.stopImmediatePropagation(), true);
    }, release);

    const bounds = (await more.boundingBox())!;
    const client = await page.context().newCDPSession(page);
    await client.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 1 });
    await client.send("Input.dispatchTouchEvent", {
      type: "touchStart",
      touchPoints: [{ x: Math.round(bounds.x + bounds.width / 2), y: Math.round(bounds.y + bounds.height / 2) }],
    });
    try {
      await expect(root).toHaveAttribute("data-pager-touch", "started");
      await completeHostAction(page, "Complete listing");
      await expect(more).toHaveCount(0);
      await expect(last).toBeVisible();
      await expect(body).toBeFocused();
    } finally {
      await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    await expect(root).toHaveAttribute("data-pager-touch", "false");
    await expect(root).not.toHaveAttribute("data-document-release", "true");
    await expect(last).toBeFocused();
  });
}

for (const release of ["pointerup", "pointercancel"] as const) {
  test(`a detached pager waits for the pen's ${release}`, async ({ browserName, page, request }) => {
    const { more, last, root, body, loadMore } = await mountFilledPager(page, request);
    await loadMore();
    // Keep a handle to the pressed node so releases can be delivered after it is removed.
    const pressedPager = await more.elementHandle();
    if (browserName === "chromium") {
      await dispatchPointer(more, "pointerdown", { ...penTip, pointerType: "touch", pointerId: 30 });
    }
    await dispatchPointer(more, "pointerdown", penTip);
    await completeHostAction(page, "Complete listing");
    await expect(more).toHaveCount(0);
    await expect(last).toBeVisible();
    await settlePluginFocus(root);
    await expect(body).toBeFocused();

    if (browserName === "chromium") {
      await pressedPager.evaluate((element) => {
        const finger = new Touch({ identifier: 30, target: element });
        element.dispatchEvent(new TouchEvent("touchend", { bubbles: true, touches: [], changedTouches: [finger] }));
      });
      await settlePluginFocus(root);
      await expect(body).toBeFocused();
    }

    // The device type must match even if the browser reuses the pen's pointer ID.
    const touchWithPenId = { ...penTip, pointerType: "touch", buttons: 0 };
    await pressedPager.evaluate((element, touch) => {
      element.dispatchEvent(new PointerEvent("pointerup", { ...touch, bubbles: true, isPrimary: true }));
    }, touchWithPenId);
    // A hover only reaches the document from a connected element.
    await dispatchPointer(root, "pointermove", touchWithPenId);
    await settlePluginFocus(root);
    await expect(body).toBeFocused();

    await pressedPager.evaluate(
      (element, { type, pen }) => {
        element.dispatchEvent(new PointerEvent(type, { ...pen, bubbles: true, isPrimary: true, buttons: 0 }));
      },
      { type: release, pen: penTip },
    );
    await expect(last).toBeFocused();
  });
}

for (const { pointerType, release } of [
  { pointerType: "", release: "pointerup" },
  { pointerType: "vendor-stylus", release: "pointercancel" },
]) {
  test(`a detached pager handles ${release} from ${pointerType || "an undisclosed pointer type"}`, async ({
    page,
    request,
  }) => {
    const { more, last, root, body, loadMore } = await mountFilledPager(page, request);
    await loadMore();
    const pressedPager = await more.elementHandle();
    const contact = { ...penTip, pointerType };
    await dispatchPointer(more, "pointerdown", contact);
    await completeHostAction(page, "Complete listing");
    await expect(more).toHaveCount(0);
    await expect(last).toBeVisible();
    await settlePluginFocus(root);
    await expect(body).toBeFocused();

    await pressedPager.evaluate(
      (element, { type, pointer }) => {
        element.dispatchEvent(new PointerEvent(type, { ...pointer, bubbles: true, isPrimary: true, buttons: 0 }));
      },
      { type: release, pointer: contact },
    );
    await expect(last).toBeFocused();
  });
}

for (const contact of ["tip", "tip after barrel press", "barrel only", "barrel only, mouse-event menu"] as const) {
  test(`a pen context menu preserves paging focus rules for ${contact}`, async ({ page, request }) => {
    const { last, root, body, loadMore } = await mountFilledPager(page, request);
    const barrelOnly = contact.startsWith("barrel only");
    await loadMore();
    await dispatchPointer(root, "pointerdown", contact === "tip" ? penTip : penBarrel);
    if (contact === "tip after barrel press") {
      await dispatchPointer(root, "pointermove", { ...penTip, buttons: 3 });
    }
    if (contact === "tip") await dispatchPointer(root, "contextmenu", penTip);
    await completeHostAction(page, "Complete listing");
    await expect(last).toBeVisible();
    if (contact === "barrel only, mouse-event menu") {
      // Some browsers still send contextmenu as a plain MouseEvent, without a pointer ID or type.
      await root.evaluate((element) => {
        element.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, button: 2 }));
      });
    } else if (contact !== "tip") {
      await dispatchPointer(root, "contextmenu", penBarrel);
    }
    await settlePluginFocus(root);
    await expect(body).toBeFocused();

    if (!barrelOnly) {
      await page.keyboard.press("ArrowDown");
      await expect(body).toBeFocused();
      await dispatchPointer(root, "pointerup", { ...penTip, buttons: 0 });
      await settlePluginFocus(root);
      await expect(body).toBeFocused();
    }
    await page.keyboard.press("ArrowDown");
    await expect(last).toBeFocused();
  });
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

for (const gesture of [
  "selection before cancellation",
  "selection after cancellation",
  "native preview drag",
] as const) {
  test(`a ${gesture} cancels paging focus`, async ({ page, request }) => {
    const ui = await mountCreateBridge(page, request, "filled");
    await ui.getByRole("button", { name: "First page", exact: true }).click();
    const preview = ui.getByText("First page preview", { exact: true });
    await ui.getByRole("button", { name: "More pages" }).press("Enter");
    const host = page.locator("#fail-next-load");
    await host.focus();
    await completeHostAction(page, "Complete listing");
    await expect(ui.getByRole("button", { name: "Last page", exact: true })).toBeVisible();
    await expect(host).toBeFocused();

    if (gesture === "native preview drag") {
      await preview.evaluate((element: HTMLElement) => {
        element.draggable = true;
        element.addEventListener("dragstart", () => (element.dataset.dragStarted = "true"), { once: true });
      });
      const bounds = (await preview.boundingBox())!;
      const x = bounds.x + 6;
      const y = bounds.y + bounds.height / 2;
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + 60, y + 18, { steps: 6 });
      await page.mouse.up();
      await expect(preview).toHaveAttribute("data-drag-started", "true");
    } else {
      // Model both delivery orders for selection from native touch handles.
      await preview.evaluate(async (element, selectBeforeCancel) => {
        const event = (type: string, button: number, buttons: number) =>
          new PointerEvent(type, {
            bubbles: true,
            isPrimary: true,
            pointerType: "touch",
            pointerId: 21,
            button,
            buttons,
          });
        const select = () => {
          const range = document.createRange();
          range.selectNodeContents(element);
          const selection = window.getSelection()!;
          selection.removeAllRanges();
          selection.addRange(range);
        };
        element.dispatchEvent(event("pointerdown", 0, 1));
        if (selectBeforeCancel) select();
        else window.focus();
        element.dispatchEvent(event("pointercancel", -1, 0));
        if (!selectBeforeCancel) {
          window.parent.document.querySelector<HTMLInputElement>("#fail-next-load")!.focus();
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
          select();
        }
      }, gesture === "selection before cancellation");
      expect(await preview.evaluate(() => window.getSelection()?.toString())).toBe("First page preview");
    }
    await host.focus();
    await focusPluginViewport(page);
    await settlePluginFocus(preview);
    await page.keyboard.press("ArrowDown");
    await settlePluginFocus(preview);
    expect(await preview.evaluate(() => document.hasFocus() && document.activeElement === document.body)).toBe(true);
  });
}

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

async function withholdScrollbarEvents(
  scroller: Locator,
  { mouseup = false, heldMoves = false }: { mouseup?: boolean; heldMoves?: boolean } = {},
) {
  await scroller.evaluate(
    (_, withheld) => {
      // Preserve the browser's native scrollbar drag while filtering events seen by the app.
      for (const type of withheld.mouseup ? ["pointerup", "mouseup"] : ["pointerup"]) {
        window.addEventListener(type, (event) => event.stopImmediatePropagation(), { once: true, capture: true });
      }
      if (withheld.heldMoves) {
        window.addEventListener(
          "pointermove",
          (event) => {
            if (event.buttons & 1) event.stopImmediatePropagation();
          },
          true,
        );
      }
    },
    { mouseup, heldMoves },
  );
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

type ScrollbarDevice = "mouse" | "pen";

// Drive a pen like page.mouse. Chromium takes pen input through the DevTools mouse events.
// Pass a session to order the pen's input with other input sent on it.
async function scrollbarPointer(
  page: Page,
  device: ScrollbarDevice,
  session?: CDPSession,
): Promise<Pick<Mouse, "move" | "down" | "up">> {
  if (device === "mouse") return page.mouse;
  const client = session ?? (await page.context().newCDPSession(page));
  let position = { x: 0, y: 0 };
  let buttons = 0;
  const send = (type: "mouseMoved" | "mousePressed" | "mouseReleased") =>
    client.send("Input.dispatchMouseEvent", {
      type,
      pointerType: "pen",
      x: Math.round(position.x),
      y: Math.round(position.y),
      button: type === "mouseMoved" && !buttons ? "none" : "left",
      buttons,
      force: buttons ? 0.5 : 0,
      ...(type === "mouseMoved" ? {} : { clickCount: 1 }),
    });
  return {
    async move(x, y, { steps = 1 } = {}) {
      const from = position;
      for (let step = 1; step <= steps; step++) {
        position = { x: from.x + ((x - from.x) * step) / steps, y: from.y + ((y - from.y) * step) / steps };
        await send("mouseMoved");
      }
    },
    async down() {
      buttons = 1;
      await send("mousePressed");
    },
    async up() {
      buttons = 0;
      await send("mouseReleased");
    },
  };
}

const scrollbarDragScenarios = [
  "host focused",
  "pager removed mid-drag",
  "creation warning removed mid-drag",
  "left viewport scrollbar",
  "nested scrollbar with a withheld release",
  "range growth matching the drag distance",
  "range growth with a one-pixel mouse drag",
  "range growth with a withheld mouseup",
  "range growth before the frame regains focus",
  "range growth with a hover before the frame regains focus",
] as const;
// A native thumb drag sends no held moves, so a pen drag shows no travel until its release.
const penScrollbarDragScenarios = [
  "host focused",
  "pager removed mid-drag",
  "left viewport scrollbar",
  "nested scrollbar with a withheld release",
] as const;

for (const [device, scenario] of [
  ...scrollbarDragScenarios.map((name) => ["mouse", name] as const),
  ...penScrollbarDragScenarios.map((name) => ["pen", name] as const),
]) {
  test(`a native ${device === "pen" ? "pen " : ""}scrollbar drag preserves focus with ${scenario}`, ({
    playwright,
    browserName,
    isMobile,
    baseURL,
    request,
  }) =>
    withClassicScrollbars({ playwright, browserName, isMobile, baseURL, request }, async ({ page, ui, more, last }) => {
      const pointer = await scrollbarPointer(page, device);
      const creationWarning = scenario === "creation warning removed mid-drag";
      const original = creationWarning ? ui.getByRole("button", { name: "Dismiss creation warning" }) : more;
      const replacement = creationWarning ? ui.getByRole("group", { name: "Created Created notes." }) : last;
      const host = page.locator("#fail-next-load");
      if (creationWarning) {
        await ui.getByRole("button", { name: "New document" }).click();
        await ui.getByLabel("Title").fill("Created notes");
        await ui.getByRole("button", { name: "Save", exact: true }).click();
        await ui.getByRole("button", { name: "Cancel", exact: true }).click();
        await ui.getByRole("button", { name: "Discard and continue" }).press("Enter");
      }
      const inViewport = scenario === "left viewport scrollbar";
      const growsDuringDrag = scenario.startsWith("range growth");
      const regainsFocus = scenario.endsWith("before the frame regains focus");
      const hoversFirst = scenario === "range growth with a hover before the frame regains focus";
      const shortDrag = scenario === "range growth with a one-pixel mouse drag";
      const withholdMouseup = scenario === "range growth with a withheld mouseup" || regainsFocus;
      const { scroller, bounds, x } = await mountClassicScrollbar(ui, page, inViewport);
      if (growsDuringDrag) {
        await scroller.evaluate((element: HTMLElement) => {
          element.style.height = "350px";
          (element.firstElementChild as HTMLElement).style.height = "1714px";
        });
      }
      if (inViewport || growsDuringDrag || scenario === "nested scrollbar with a withheld release") {
        await withholdScrollbarEvents(scroller, { mouseup: withholdMouseup, heldMoves: withholdMouseup || shortDrag });
      }

      if (creationWarning) await original.focus();
      else {
        await more.press("Enter");
        await expect(ui.getByText("Loading more pages…")).toBeVisible();
      }
      const endDuringDrag =
        scenario === "pager removed mid-drag" || creationWarning || (growsDuringDrag && !regainsFocus);
      if (!endDuringDrag) {
        await host.focus();
        await completeHostAction(page, "Complete listing");
        await expect(last).toBeVisible();
      }

      if (hoversFirst) {
        await scroller.evaluate((element) => {
          document.addEventListener(
            "pointerdown",
            (press) => {
              document.addEventListener("pointermove", (move) => {
                if (
                  move.pointerId === press.pointerId &&
                  move.pointerType === press.pointerType &&
                  move.buttons === 0
                ) {
                  element.setAttribute("data-matching-hover", "true");
                }
              });
            },
            { once: true },
          );
        });
      }
      await pointer.move(x, bounds.y + 25);
      await pointer.down();
      const endY = bounds.y + (shortDrag ? 26 : growsDuringDrag ? 125 : 120);
      try {
        let growth = 0;
        if (growsDuringDrag) {
          const offsets = await scroller.evaluate((element) => {
            const before = element.scrollHeight;
            (element.firstElementChild as HTMLElement).style.height = "2400px";
            return { before, after: element.scrollHeight, top: element.scrollTop };
          });
          growth = offsets.after - offsets.before;
          expect(growth).toBeGreaterThan(0);
          expect(offsets.top).toBe(0);
        }
        await pointer.move(x, endY, { steps: growsDuringDrag ? 1 : 7 });
        if (growsDuringDrag && !shortDrag) {
          await expect
            .poll(() => scroller.evaluate((element, rangeGrowth) => Math.abs(element.scrollTop - rangeGrowth), growth))
            .toBeLessThanOrEqual(1);
        } else {
          await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
        }
        if (endDuringDrag) {
          await expect(original).toBeFocused();
          await completeHostAction(page, creationWarning ? "Complete submitted create" : "Complete listing");
          await expect(replacement).toBeVisible();
          await settlePluginFocus(replacement);
          expect(await replacement.evaluate(() => document.activeElement === document.body)).toBe(true);
        }
      } finally {
        await pointer.up();
      }
      if (endDuringDrag) {
        // If Chromium consumes the release, the next hover reports that no button is held.
        await pointer.move(bounds.x + bounds.width / 2, endY);
      } else {
        // A hover shows the press ended, but not whether the pending scroll was a drag.
        if (hoversFirst) {
          await pointer.move(bounds.x + bounds.width / 2, endY);
          await expect(scroller).toHaveAttribute("data-matching-hover", "true");
          await settlePluginFocus(scroller);
        }
        await expect(host).toBeFocused();
        await focusPluginViewport(page);
      }
      if (withholdMouseup) {
        await settlePluginFocus(scroller);
        await expect(ui.locator("body")).toBeFocused();
        await page.keyboard.press("ArrowDown");
      }
      await expect(replacement).toBeFocused();
    }));
}

for (const device of ["mouse", "pen"] as const) {
  test(`a still ${device} press on the scrollbar track restores focus on release`, ({
    playwright,
    browserName,
    isMobile,
    baseURL,
    request,
  }) =>
    withClassicScrollbars(
      { playwright, browserName, isMobile, baseURL, request },
      async ({ page, ui, more, last, body, loadMore }) => {
        const { scroller, bounds, x } = await mountClassicScrollbar(ui, page);
        await loadMore();
        const pointer = await scrollbarPointer(page, device);
        // The track below the thumb pages the scroller without the press moving.
        await pointer.move(x, bounds.y + bounds.height - 30);
        await pointer.down();
        try {
          await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(0);
          await expect(more).toBeFocused();
          await completeHostAction(page, "Complete listing");
          await expect(last).toBeVisible();
          await settlePluginFocus(scroller);
          await expect(body).toBeFocused();
        } finally {
          await pointer.up();
        }
        await expect(last).toBeFocused();
      },
    ));
}

test("a late scrollbar release does not replay PageDown after the row is enabled", ({
  playwright,
  browserName,
  isMobile,
  baseURL,
  request,
}) =>
  withClassicScrollbars({ playwright, browserName, isMobile, baseURL, request }, async ({ page, ui, more, last }) => {
    const root = ui.locator("html");
    await observeNavigationKeys(root);
    const { scroller, bounds, x } = await mountClassicScrollbar(ui, page);
    await withholdScrollbarEvents(scroller);
    await page.locator("#hold-next-load").check();
    await more.press("Enter");
    await expect(ui.getByText("Loading more pages…")).toBeVisible();

    await page.mouse.move(x, bounds.y + 25);
    await page.mouse.down();
    const bottom = bounds.y + bounds.height - 15;
    try {
      await page.mouse.move(x, bottom, { steps: 7 });
      await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(1000);
      await openFromHost(page, "first");
      await expect(page.getByRole("button", { name: "Complete page load" })).toBeEnabled();
      await expect(more).toBeFocused();
      await completeHostAction(page, "Complete listing");
      await expect(last).toBeDisabled();
    } finally {
      await page.mouse.up();
    }
    await root.evaluate(() => window.scrollTo(0, 800));
    await settlePluginFocus(root);
    await page.keyboard.press("PageDown");
    await expect(root).toHaveAttribute("data-key-prevented", "false");
    await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(800);

    await completeHostAction(page, "Complete page load");
    await expect(last).toBeEnabled();
    // A mouse move with no button down would normally recover the withheld release.
    await page.mouse.move(bounds.x + bounds.width / 2, bottom);
    await settlePluginFocus(root);
    expect(await root.evaluate(() => document.activeElement === document.body && window.scrollY > 800)).toBe(true);

    await page.keyboard.press("PageDown");
    await expect(root).toHaveAttribute("data-key-prevented", "true");
    await expect(last).toBeFocused();
  }));

async function prepareScrollAnchor(scroller: Locator) {
  await scroller.evaluate((element) => {
    const spacer = Object.assign(document.createElement("div"), { style: "height:800px;overflow-anchor:none" });
    const anchor = Object.assign(document.createElement("p"), {
      style: "margin:0;height:500px",
      textContent: "Visible scroll anchor",
    });
    const tail = Object.assign(document.createElement("div"), { style: "height:1100px;overflow-anchor:none" });
    element.replaceChildren(spacer, anchor, tail);
    element.scrollTop = 805;
  });
  await settlePluginFocus(scroller);
}

async function resizeScrollContent(scroller: Locator, height: string) {
  await scroller.evaluate((element, size) => {
    (element.firstElementChild as HTMLElement).style.height = size;
  }, height);
}

for (const layoutChange of [
  "clamping a scroller",
  "scroll anchoring",
  "anchoring with both releases withheld",
] as const) {
  test(`${layoutChange} under a stationary thumb preserves focus until keyboard navigation`, ({
    playwright,
    browserName,
    isMobile,
    baseURL,
    request,
  }) =>
    withClassicScrollbars({ playwright, browserName, isMobile, baseURL, request }, async ({ page, ...pager }) => {
      const { ui, more, last, body, loadMore } = pager;
      const { scroller, bounds, x } = await mountClassicScrollbar(ui, page);
      await loadMore();
      const anchoring = layoutChange !== "clamping a scroller";
      const originalOffset = anchoring ? 805 : 900;
      if (anchoring) {
        await prepareScrollAnchor(scroller);
        await withholdScrollbarEvents(scroller, { mouseup: layoutChange === "anchoring with both releases withheld" });
      } else {
        await scroller.evaluate((element, top) => (element.scrollTop = top), originalOffset);
        await settlePluginFocus(scroller);
      }
      const anchor = scroller.getByText("Visible scroll anchor");
      const anchorTop = anchoring ? await anchor.evaluate((element) => element.getBoundingClientRect().top) : null;

      const y = bounds.y + (anchoring ? 140 : 190);
      await page.mouse.move(x, y);
      await page.mouse.down();
      try {
        await expect(more).toBeFocused();
        expect(await scroller.evaluate((element) => element.scrollTop)).toBe(originalOffset);
        await resizeScrollContent(scroller, anchoring ? "650px" : "1000px");
        await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(anchoring ? 655 : 660);
        if (anchoring) expect(await anchor.evaluate((element) => element.getBoundingClientRect().top)).toBe(anchorTop);
        await settlePluginFocus(scroller);
        await completeHostAction(page, "Complete listing");
        await expect(last).toBeVisible();
      } finally {
        await page.mouse.up();
      }
      await page.mouse.move(bounds.x + bounds.width / 2, y + 20);
      await settlePluginFocus(scroller);
      await expect(body).toBeFocused();
      await page.keyboard.press("ArrowDown");
      await expect(last).toBeFocused();
    }));
}

for (const contactType of ["touch", "pen"] as const) {
  test(`iframe focus return leaves an anchored ${contactType} gesture held`, async ({ browserName, page, request }) => {
    test.skip(browserName !== "chromium", "Uses Chromium scroll anchoring");
    const { ui, last, root, body, loadMore } = await mountFilledPager(page, request);
    const scroller = await mountScrollFixture(ui);
    await prepareScrollAnchor(scroller);
    await loadMore();
    const host = page.locator("#fail-next-load");
    await host.focus();
    await completeHostAction(page, "Complete listing");
    await expect(last).toBeVisible();

    const contact = { ...penTip, pointerType: contactType };
    await dispatchPointer(scroller, "pointerdown", contact);
    await resizeScrollContent(scroller, "650px");
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(655);
    await settlePluginFocus(root);
    await expect(host).toBeFocused();
    await focusPluginViewport(page);
    await settlePluginFocus(root);
    await expect(body).toBeFocused();
    await page.keyboard.press("ArrowDown");
    await expect(body).toBeFocused();

    await dispatchPointer(scroller, "pointerup", { ...contact, buttons: 0 });
    await settlePluginFocus(root);
    await page.keyboard.press("ArrowDown");
    await expect(last).toBeFocused();
  });
}

for (const evidence of ["release jitter after scroll anchoring", "an unrelated mouseup after range growth"] as const) {
  test(`a pen held on a scroller ignores ${evidence}`, async ({ browserName, page, request }) => {
    test.skip(browserName !== "chromium", "Uses Chromium scroll anchoring");
    const { ui, more, last, root, body, loadMore } = await mountFilledPager(page, request);
    const scroller = await mountScrollFixture(ui);
    const anchoring = evidence === "release jitter after scroll anchoring";
    if (anchoring) await prepareScrollAnchor(scroller);
    await loadMore();

    const contact = { ...penTip, clientX: 100, clientY: 100 };
    await dispatchPointer(scroller, "pointerdown", contact);
    await expect(more).toBeFocused();
    if (anchoring) {
      // Only the last two pixels happened after the anchoring adjustment.
      await dispatchPointer(scroller, "pointermove", { ...contact, clientY: 102 });
      await resizeScrollContent(scroller, "650px");
    } else {
      await resizeScrollContent(scroller, "2400px");
      await scroller.evaluate((element) => (element.scrollTop = 200));
    }
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(anchoring ? 655 : 200);
    await settlePluginFocus(scroller);
    await completeHostAction(page, "Complete listing");
    await expect(last).toBeVisible();
    await settlePluginFocus(root);
    await expect(body).toBeFocused();

    if (anchoring) {
      await dispatchPointer(scroller, "pointerup", { ...contact, clientY: 104, buttons: 0 });
      await settlePluginFocus(root);
      await expect(body).toBeFocused();
      await page.keyboard.press("ArrowDown");
    } else {
      await scroller.evaluate((element) => {
        element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 200, button: 0 }));
      });
      await page.keyboard.press("ArrowDown");
      await expect(body).toBeFocused();
      await dispatchPointer(scroller, "pointerup", { ...contact, clientY: 200, buttons: 0 });
    }
    await expect(last).toBeFocused();
  });
}

test("a whole-pixel mouseup after scroll anchoring preserves focus until keyboard navigation", async ({
  browserName,
  page,
  request,
}) => {
  test.skip(browserName !== "chromium", "Uses Chromium scroll anchoring");
  const { ui, more, last, root, body, loadMore } = await mountFilledPager(page, request);
  const scroller = await mountScrollFixture(ui);
  await prepareScrollAnchor(scroller);
  await loadMore();

  // A fractional iframe offset or zoom puts the press between whole pixels.
  const mouse = { pointerId: 1, pointerType: "mouse", button: 0, buttons: 1, clientX: 100.5, clientY: 100.5 };
  expect(await root.evaluate((_, init) => new PointerEvent("pointerdown", init).clientY, mouse)).toBe(100.5);
  await dispatchPointer(scroller, "pointerdown", mouse);
  await expect(more).toBeFocused();
  await resizeScrollContent(scroller, "650px");
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(655);
  await settlePluginFocus(scroller);
  await completeHostAction(page, "Complete listing");
  await expect(last).toBeVisible();
  await settlePluginFocus(root);
  await expect(body).toBeFocused();

  // Chromium can eat pointerup and still send a mouseup, whose coordinates are whole pixels.
  await scroller.evaluate((element) => {
    element.dispatchEvent(new MouseEvent("mouseup", { bubbles: true, clientX: 100, clientY: 100, button: 0 }));
  });
  await dispatchPointer(scroller, "pointermove", { ...mouse, buttons: 0, clientY: 140 });
  await settlePluginFocus(root);
  await expect(body).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(last).toBeFocused();
});

for (const recovery of ["a navigation key", "focus return"] as const) {
  test(`a pen drag with matching travel and no release yields to ${recovery}`, async ({ page, request }) => {
    const { ui, more, last, root, body, loadMore } = await mountFilledPager(page, request);
    const scroller = await mountScrollFixture(ui);
    const host = page.locator("#fail-next-load");
    await loadMore();
    if (recovery === "focus return") {
      await host.focus();
      await completeHostAction(page, "Complete listing");
      await expect(last).toBeVisible();
    }

    // A native thumb drag sends no held moves, but a pen pressed away from a scrollbar must travel with the scroll.
    // With pointerup withheld, scroll and matching travel can arrive in either order.
    const contact = { ...penTip, clientX: 100, clientY: 100 };
    const moved = { ...contact, clientY: 140 };
    await dispatchPointer(scroller, "pointerdown", contact);
    if (recovery === "a navigation key") await dispatchPointer(scroller, "pointermove", moved);
    await scroller.evaluate((element) => (element.scrollTop = 200));
    await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(200);
    await settlePluginFocus(scroller);

    if (recovery === "focus return") {
      await dispatchPointer(scroller, "pointermove", moved);
      await expect(host).toBeFocused();
      await focusPluginViewport(page);
    } else {
      await expect(more).toBeFocused();
      await completeHostAction(page, "Complete listing");
      await expect(last).toBeVisible();
      await settlePluginFocus(root);
      await expect(body).toBeFocused();
      await page.keyboard.press("ArrowDown");
    }
    await expect(last).toBeFocused();
  });
}

for (const device of ["pen", "mouse"] as const) {
  test(`navigation keys scroll normally while a ${device} stays down on the viewport scrollbar`, ({
    playwright,
    browserName,
    isMobile,
    baseURL,
    request,
  }) =>
    withClassicScrollbars(
      { playwright, browserName, isMobile, baseURL, request },
      async ({ page, ui, more, root, body, last, loadMore }) => {
        const { bounds, x } = await mountClassicScrollbar(ui, page, true);
        await root.evaluate((element, pointerType) => {
          document.addEventListener(
            "pointerdown",
            (event) => {
              if (
                event.target === element &&
                event.isTrusted &&
                event.pointerType === pointerType &&
                event.buttons === 1
              ) {
                Object.assign(element.dataset, {
                  contactId: event.pointerId,
                  contactX: event.clientX,
                  contactY: event.clientY,
                });
              }
            },
            { once: true },
          );
        }, device);
        await loadMore();
        const scrollsWithKey = async (key = "ArrowDown", direction: 1 | -1 = 1) => {
          const offset = await root.evaluate(() => window.scrollY);
          await page.keyboard.press(key);
          await expect
            .poll(async () => direction * ((await root.evaluate(() => window.scrollY)) - offset))
            .toBeGreaterThan(0);
          await settlePluginFocus(root);
        };

        const pointer = await scrollbarPointer(page, device);
        const y = bounds.y + 25;
        await pointer.move(x, y);
        await pointer.down();
        try {
          await expect(root).toHaveAttribute("data-contact-id", /^\d+$/);
          // A key can scroll under the still press before the listing hands focus back.
          await expect(more).toBeFocused();
          await scrollsWithKey();
          await completeHostAction(page, "Complete listing");
          await expect(last).toBeVisible();
          await settlePluginFocus(root);
          await expect(body).toBeFocused();

          await scrollsWithKey(device === "mouse" ? "Space" : "ArrowDown");
          await expect(body).toBeFocused();
          if (device === "mouse" && process.platform === "darwin") {
            await scrollsWithKey("Alt+ArrowDown");
            await expect(body).toBeFocused();
            await scrollsWithKey("Meta+ArrowDown");
            await scrollsWithKey("Meta+ArrowUp", -1);
            await expect(body).toBeFocused();
          }
          // Drift beyond the pen slop after a key scrolls the page is not a drag.
          const contact = await root.evaluate((element) => ({
            pointerId: Number(element.dataset.contactId),
            clientX: Number(element.dataset.contactX),
            clientY: Number(element.dataset.contactY),
          }));
          await dispatchPointer(root, "pointermove", {
            ...contact,
            clientY: contact.clientY + 5,
            pointerType: device,
            button: -1,
            buttons: 1,
          });
          await scrollsWithKey();
          await expect(body).toBeFocused();
        } finally {
          await pointer.up();
        }
        await pointer.move(bounds.x + bounds.width / 2, y);
        await settlePluginFocus(root);
        await expect(body).toBeFocused();
        await page.keyboard.press("ArrowDown");
        await expect(last).toBeFocused();
      },
    ));
}

async function watchViewportScroll(root: Locator) {
  await root.evaluate((element) => {
    document.addEventListener("scroll", () => {
      element.setAttribute("data-viewport-scroll-at", String(performance.now()));
    });
  });
}

async function waitForViewportScrollToSettle(root: Locator) {
  await expect
    .poll(() =>
      root.evaluate((element) => performance.now() - Number(element.getAttribute("data-viewport-scroll-at") ?? NaN)),
    )
    .toBeGreaterThan(150);
}

type FilledPager = Awaited<ReturnType<typeof mountFilledPager>>;

async function completeListingWhileHeld(page: Page, { last, root, body }: FilledPager) {
  await completeHostAction(page, "Complete listing");
  await expect(last).toBeVisible();
  await settlePluginFocus(root);
  await expect(body).toBeFocused();
}

async function recoverPagingOnArrowDown(page: Page, { root, body, last }: FilledPager) {
  await settlePluginFocus(root);
  await expect(body).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(last).toBeFocused();
}

async function pressKeyAndObserveScroll(
  page: Page,
  scroller: Locator,
  key: string,
  { axis = "top", sign = 1, waitForEnd = false }: { axis?: "left" | "top"; sign?: -1 | 1; waitForEnd?: boolean } = {},
) {
  await scroller.evaluate(
    (element, { scrollAxis, scrollSign, expectedKey, untilEnd }) => {
      element.removeAttribute("data-key-scroll");
      element.removeAttribute("data-key-scroll-duration");
      const offset = () => (scrollAxis === "left" ? element.scrollLeft : element.scrollTop);
      const target = element === document.scrollingElement ? document : element;

      function onKey(event: KeyboardEvent) {
        if (!event.isTrusted || event.key !== expectedKey) return;
        window.removeEventListener("keydown", onKey, true);
        const start = performance.now();
        const before = offset();
        function onScroll() {
          if ((offset() - before) * scrollSign <= 0) return;
          element.setAttribute("data-key-scroll", "true");
          target.removeEventListener("scroll", onScroll);
        }
        target.addEventListener("scroll", onScroll);
        if (untilEnd) {
          target.addEventListener(
            "scrollend",
            () => element.setAttribute("data-key-scroll-duration", String(performance.now() - start)),
            { once: true },
          );
        }
      }
      window.addEventListener("keydown", onKey, true);
    },
    { scrollAxis: axis, scrollSign: sign, expectedKey: key.split("+").at(-1), untilEnd: waitForEnd },
  );
  await page.keyboard.press(key);
  await expect(scroller).toHaveAttribute("data-key-scroll", "true");
  if (waitForEnd) await expect(scroller).toHaveAttribute("data-key-scroll-duration", /^\d/);
}

const keyThenDragScenarios: {
  title: string;
  key: string;
  device: ScrollbarDevice;
  scrolls: boolean;
  nested?: boolean;
  settle?: boolean;
  dragDuringKey?: boolean;
}[] = [
  { title: "a key that does not scroll", key: "ArrowLeft", device: "mouse", scrolls: false },
  { title: "a modified key that does not scroll", key: "Control+ArrowDown", device: "pen", scrolls: false },
  { title: "a key that scrolls another scroller", key: "ArrowDown", device: "mouse", scrolls: true, nested: true },
  { title: "a key whose scroll settles before the drag", key: "ArrowDown", device: "pen", scrolls: true, settle: true },
  ...(["mouse", "pen"] as const).map((device) => ({
    title: `a key whose scroll is still running when a ${device} drag starts, without scrollend`,
    key: "ArrowDown",
    device,
    scrolls: true,
    dragDuringKey: true,
  })),
];

for (const scenario of keyThenDragScenarios) {
  test(`a native thumb drag restores paging focus after ${scenario.title}`, ({
    playwright,
    browserName,
    isMobile,
    baseURL,
    request,
  }) =>
    withClassicScrollbars(
      { playwright, browserName, isMobile, baseURL, request },
      async ({ page, ui, more, last, root, body, loadMore }) => {
        const { key, nested = false, device, scrolls, settle = false, dragDuringKey = false } = scenario;
        if (nested) await root.evaluate(() => (document.body.style.minHeight = "2800px"));
        const { scroller, bounds, x } = await mountClassicScrollbar(ui, page, !nested);
        await loadMore();
        await root.evaluate(() => window.scrollTo(0, 0));
        await settlePluginFocus(root);
        await watchViewportScroll(root);
        if (dragDuringKey) {
          // Chromium ends a key's scroll with scrollend even mid-drag. Other engines may only have the time limit.
          await root.evaluate(() =>
            window.addEventListener("scrollend", (event) => event.stopImmediatePropagation(), true),
          );
          // Only scrolling during the drag can show that it was one: withhold the release, and keep the
          // listing's arrival from anchoring the scroll.
          await withholdScrollbarEvents(root, { mouseup: true });
          await root.evaluate((element) => (element.style.overflowAnchor = "none"));
        }

        const pointer = await scrollbarPointer(page, device);
        const endY = bounds.y + 120;
        await pointer.move(x, bounds.y + 25);
        await pointer.down();
        try {
          await expect(more).toBeFocused();
          await page.keyboard.press(key);
          if (!scrolls) {
            await settlePluginFocus(root);
            expect(await root.evaluate(() => [window.scrollX, window.scrollY])).toEqual([0, 0]);
          } else if (!dragDuringKey) {
            await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
            if (nested) expect(await scroller.evaluate((element) => element.scrollTop)).toBe(0);
            else if (settle) await waitForViewportScrollToSettle(root);
          }

          // A drag during the key starts at once, stays ahead of the key's scroll, and runs well past it.
          const beforeDrag = dragDuringKey ? 0 : await scroller.evaluate((element) => element.scrollTop);
          await pointer.move(x, endY, { steps: dragDuringKey ? 48 : 7 });
          await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBeGreaterThan(beforeDrag);
          await expect(more).toBeFocused();
          await completeHostAction(page, "Complete listing");
          await expect(last).toBeVisible();
          await settlePluginFocus(root);
          await expect(body).toBeFocused();
        } finally {
          await pointer.up();
        }
        await pointer.move(bounds.x + bounds.width / 2, endY);
        await expect(last).toBeFocused();
      },
    ));
}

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
      await completeListingWhileHeld(page, pager);

      // With nothing focused, Chromium scrolls from the last press, as in the narrow sidebar's page list.
      await pressKeyAndObserveScroll(page, scroller, "ArrowDown", { waitForEnd: true });
      expect(await root.evaluate(() => window.scrollY)).toBe(0);
      await expect(body).toBeFocused();

      await pressKeyAndObserveScroll(page, scroller, "ArrowDown", { waitForEnd: true });
      await expect(body).toBeFocused();
    } finally {
      await page.mouse.up();
    }
    await recoverPagingOnArrowDown(page, pager);
  }));

test("modified navigation keys preserve paging focus during a held press in Firefox and WebKit", async ({
  browserName,
  page,
  request,
}) => {
  test.skip(browserName === "chromium", "Chromium's modifier bindings are covered by the classic scrollbar cases");
  test.skip(
    browserName === "webkit" && process.platform !== "darwin",
    "WebKit's Control+Down binding is macOS-specific",
  );
  const horizontal = browserName === "firefox" && process.platform === "darwin";
  const pager = await mountFilledPager(page, request);
  const { more, root, body, loadMore } = pager;
  await root.evaluate((element, scrollsHorizontally) => {
    element.style.overflowAnchor = "none";
    if (scrollsHorizontally) document.body.style.minWidth = "3500px";
    else document.body.style.minHeight = "2800px";
  }, horizontal);
  await loadMore();
  await expect(more).toBeFocused();
  await watchViewportScroll(root);

  // These engines may use overlay scrollbars. Model stationary contact while keeping keyboard input native.
  const contact = { ...penTip, pointerType: "mouse" };
  await dispatchPointer(root, "pointerdown", contact);
  try {
    await completeListingWhileHeld(page, pager);
    const axis = horizontal ? "left" : "top";
    await pressKeyAndObserveScroll(page, root, horizontal ? "Alt+ArrowRight" : "Control+ArrowDown", { axis });
    await waitForViewportScrollToSettle(root);
    // A modified key can scroll to the end, so scroll back. Any navigation key would take focus after a drag.
    await pressKeyAndObserveScroll(page, root, horizontal ? "ArrowLeft" : "ArrowUp", { axis, sign: -1 });
    await expect(body).toBeFocused();
  } finally {
    await dispatchPointer(root, "pointerup", { ...contact, buttons: 0 });
  }
  await recoverPagingOnArrowDown(page, pager);
});

test("a long native key animation does not count as a scrollbar drag in Firefox", async ({
  playwright,
  browserName,
  baseURL,
  request,
}) => {
  test.skip(browserName !== "firefox", "Uses Firefox's configurable keyboard scroll duration");
  if (!baseURL) throw new Error("The plugin test requires a base URL.");
  const browser = await playwright.firefox.launch({
    firefoxUserPrefs: {
      "general.smoothScroll": true,
      "general.smoothScroll.pages": true,
      "general.smoothScroll.pages.durationMinMS": 900,
      "general.smoothScroll.pages.durationMaxMS": 900,
    },
  });
  try {
    const page = await browser.newPage({ baseURL, reducedMotion: "no-preference" });
    const pager = await mountFilledPager(page, request);
    const { root, body, more, loadMore } = pager;
    await root.evaluate((element) => {
      element.style.overflowAnchor = "none";
      document.body.style.minHeight = "2800px";
    });
    await loadMore();
    await expect(more).toBeFocused();

    const contact = { ...penTip, pointerType: "mouse" };
    await dispatchPointer(root, "pointerdown", contact);
    try {
      await pressKeyAndObserveScroll(page, root, "PageDown", { waitForEnd: true });
      const elapsed = await root.getAttribute("data-key-scroll-duration");
      expect(Number(elapsed)).toBeGreaterThan(400);
      await completeListingWhileHeld(page, pager);
      await pressKeyAndObserveScroll(page, root, "ArrowDown");
      await expect(body).toBeFocused();
    } finally {
      await dispatchPointer(root, "pointerup", { ...contact, buttons: 0 });
    }
    await recoverPagingOnArrowDown(page, pager);
  } finally {
    await browser.close();
  }
});

test("a long task before a key's first scroll frame does not make its scroll a drag", ({
  playwright,
  browserName,
  isMobile,
  baseURL,
  request,
}) =>
  withClassicScrollbars({ playwright, browserName, isMobile, baseURL, request }, async ({ page, ...pager }) => {
    const { ui, more, root, body, loadMore } = pager;
    const { bounds, x } = await mountClassicScrollbar(ui, page, true);
    await loadMore();
    await expect(more).toBeFocused();
    await watchViewportScroll(root);
    await root.evaluate(() => {
      // This runs after the app notes the key, and holds back the key's scroll.
      window.addEventListener(
        "keydown",
        (event) => {
          if (!event.isTrusted) return;
          const end = performance.now() + 250;
          while (performance.now() < end) continue;
        },
        { once: true },
      );
    });

    const y = bounds.y + 25;
    await page.mouse.move(x, y);
    await page.mouse.down();
    try {
      await page.keyboard.press("ArrowDown");
      await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await waitForViewportScrollToSettle(root);

      await completeListingWhileHeld(page, pager);
      await pressKeyAndObserveScroll(page, root, "ArrowDown");
      await expect(body).toBeFocused();
    } finally {
      await page.mouse.up();
    }
    await page.mouse.move(bounds.x + bounds.width / 2, y);
    await recoverPagingOnArrowDown(page, pager);
  }));

test("keyboard scrolling started before pen contact does not take paging focus during the press", ({
  playwright,
  browserName,
  isMobile,
  baseURL,
  request,
}) =>
  withClassicScrollbars({ playwright, browserName, isMobile, baseURL, request }, async ({ page, ...pager }) => {
    const { ui, more, root, body, loadMore } = pager;
    const { bounds, x } = await mountClassicScrollbar(ui, page, true);
    await loadMore();
    await expect(more).toBeFocused();
    await watchViewportScroll(root);
    await root.evaluate((element) => {
      document.addEventListener(
        "keydown",
        (event) => {
          if (event.key === "ArrowDown" && event.isTrusted) element.setAttribute("data-key-started", "true");
        },
        { once: true },
      );
      document.addEventListener(
        "pointerdown",
        (event) => {
          if (event.pointerType === "pen" && event.isTrusted && element.hasAttribute("data-key-started")) {
            element.setAttribute("data-scroll-at-pen-contact", String(window.scrollY));
          }
        },
        { once: true },
      );
    });

    const client = await page.context().newCDPSession(page);
    const pointer = await scrollbarPointer(page, "pen", client);
    const arrowDown = { key: "ArrowDown", code: "ArrowDown", windowsVirtualKeyCode: 40 };
    const y = bounds.y + 25;
    await pointer.move(x, y);
    // Queue the contact right behind the key so it lands before the key's first scroll frame.
    await Promise.all([client.send("Input.dispatchKeyEvent", { type: "rawKeyDown", ...arrowDown }), pointer.down()]);
    try {
      await client.send("Input.dispatchKeyEvent", { type: "keyUp", ...arrowDown });
      const atContact = await root.getAttribute("data-scroll-at-pen-contact");
      expect(atContact).not.toBeNull();
      await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(Number(atContact));
      await waitForViewportScrollToSettle(root);

      await completeListingWhileHeld(page, pager);
      await pressKeyAndObserveScroll(page, root, "ArrowDown");
      await expect(body).toBeFocused();
    } finally {
      await pointer.up();
    }
    await pointer.move(bounds.x + bounds.width / 2, y);
    await recoverPagingOnArrowDown(page, pager);
  }));

test("iframe focus return after same-range scroll anchoring leaves a pen gesture held", async ({
  browserName,
  page,
  request,
}) => {
  test.skip(browserName !== "chromium", "Uses Chromium scroll anchoring");
  const { ui, last, root, body, loadMore } = await mountFilledPager(page, request);
  const scroller = await mountScrollFixture(ui);
  await prepareScrollAnchor(scroller);
  await loadMore();
  const host = page.locator("#fail-next-load");
  await host.focus();
  await completeHostAction(page, "Complete listing");
  await expect(last).toBeVisible();

  const contact = { ...penTip, clientX: 100, clientY: 100 };
  await dispatchPointer(scroller, "pointerdown", contact);
  const anchor = scroller.getByText("Visible scroll anchor");
  const anchorTop = await anchor.evaluate((element) => element.getBoundingClientRect().top);
  const range = await scroller.evaluate((element) => element.scrollHeight - element.clientHeight);
  await scroller.evaluate((element) => {
    (element.firstElementChild as HTMLElement).style.height = "650px";
    (element.lastElementChild as HTMLElement).style.height = "1250px";
  });
  await expect.poll(() => scroller.evaluate((element) => element.scrollTop)).toBe(655);
  expect(await scroller.evaluate((element) => element.scrollHeight - element.clientHeight)).toBe(range);
  expect(await anchor.evaluate((element) => element.getBoundingClientRect().top)).toBe(anchorTop);
  await settlePluginFocus(root);
  await expect(host).toBeFocused();

  await focusPluginViewport(page);
  await settlePluginFocus(root);
  await expect(body).toBeFocused();

  // Horizontal travel and vertical jitter cannot confirm the vertical scroll.
  await dispatchPointer(scroller, "pointermove", { ...contact, clientX: 140, clientY: 102 });
  await page.keyboard.press("ArrowDown");
  await expect(body).toBeFocused();

  await dispatchPointer(scroller, "pointermove", { ...contact, buttons: 0, clientY: 140 });
  await settlePluginFocus(root);
  await expect(body).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(last).toBeFocused();
});

test("a frame blur aimed at the document ends a held gesture", async ({ page, request }) => {
  const { ui, last, root, body, loadMore } = await mountFilledPager(page, request);
  await loadMore();
  await dispatchPointer(root, "pointerdown", { ...penTip, clientX: 100, clientY: 100 });
  await completeHostAction(page, "Complete listing");
  await expect(last).toBeVisible();
  await settlePluginFocus(root);
  await expect(body).toBeFocused();

  // Firefox can aim the frame's blur and focus at the document. A blur from an element is not the frame's.
  await ui.getByRole("searchbox", { name: "Search wiki" }).evaluate((element) => {
    element.dispatchEvent(new FocusEvent("blur"));
    document.dispatchEvent(new FocusEvent("focus"));
  });
  await settlePluginFocus(root);
  await expect(body).toBeFocused();

  await root.evaluate(() => {
    document.dispatchEvent(new FocusEvent("blur"));
    document.dispatchEvent(new FocusEvent("focus"));
  });
  await expect(last).toBeFocused();
});

for (const interaction of ["right click", "keyboard only", "a new focus target"] as const) {
  test(`last-batch focus during host navigation with ${interaction}`, async ({ page, request }) => {
    const ui = await mountCreateBridge(page, request, "filled");
    const more = ui.getByRole("button", { name: "More pages" });
    const last = ui.getByRole("button", { name: "Last page", exact: true });
    const search = ui.getByRole("searchbox", { name: "Search wiki" });
    const complete = page.getByRole("button", { name: "Complete listing" });
    const completeRead = page.getByRole("button", { name: "Complete page load" });
    await page.locator("#hold-next-load").check();
    await more.press("Enter");
    await expect(complete).toBeEnabled();
    await openFromHost(page, "first");
    await expect(completeRead).toBeEnabled();
    await expect(more).toBeFocused();
    await complete.evaluate((control: HTMLButtonElement) => control.click());
    await expect(last).toBeDisabled();
    expect(await last.evaluate(() => document.activeElement === document.body)).toBe(true);
    const root = ui.locator("html");
    const chooseSearch = interaction === "a new focus target";
    if (chooseSearch) await search.focus();
    else {
      await observeNavigationKeys(root);
      if (interaction === "right click") await ui.getByText("NoteFlare", { exact: true }).click({ button: "right" });
      await settlePluginFocus(root);
      await page.keyboard.press("PageDown");
      await expect(root).toHaveAttribute("data-key-prevented", "false");
      await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
    }
    await completeRead.evaluate((control: HTMLButtonElement) => control.click());
    await expect(last).toBeEnabled();
    if (!chooseSearch) {
      await settlePluginFocus(root);
      expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
      await expect.poll(() => root.evaluate(() => window.scrollY)).toBeGreaterThan(0);
      await page.keyboard.press("PageDown");
      await expect(root).toHaveAttribute("data-key-prevented", "true");
    }
    await expect(chooseSearch ? search : last).toBeFocused();
  });
}

test("a preview selection cancels paging after an early navigation key", async ({ page, request }) => {
  const ui = await mountCreateBridge(page, request, "filled");
  const root = ui.locator("html");
  const more = ui.getByRole("button", { name: "More pages" });
  const last = ui.getByRole("button", { name: "Last page", exact: true });
  const preview = ui.getByText("First page preview", { exact: true });
  await ui.getByRole("button", { name: "First page", exact: true }).click();
  await expect(preview).toBeVisible();
  await page.locator("#hold-next-load").check();
  await more.press("Enter");
  await openFromHost(page, "first");
  await expect(page.getByRole("button", { name: "Complete page load" })).toBeEnabled();
  await completeHostAction(page, "Complete listing");
  await expect(last).toBeDisabled();
  await observeNavigationKeys(root);

  await root.evaluate(() => {
    const scroll = document.createElement("div");
    scroll.id = "held-scroll";
    scroll.style.cssText = "height:50px;overflow:auto";
    scroll.append(Object.assign(document.createElement("div"), { style: "height:200px" }));
    document.body.append(scroll);
    scroll.dispatchEvent(
      new PointerEvent("pointerdown", {
        bubbles: true,
        isPrimary: true,
        pointerType: "mouse",
        pointerId: 17,
        button: 0,
        buttons: 1,
      }),
    );
    scroll.scrollTop = 100;
  });
  await settlePluginFocus(root);
  await page.keyboard.press("ArrowDown");
  await expect(root).toHaveAttribute("data-key-prevented", "false");
  await preview.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await settlePluginFocus(root);
  expect(await preview.evaluate(() => window.getSelection()?.toString())).toBe("First page preview");
  await ui.locator("#held-scroll").evaluate((element) => {
    element.dispatchEvent(
      new PointerEvent("pointerup", {
        bubbles: true,
        isPrimary: true,
        pointerType: "mouse",
        pointerId: 17,
        button: 0,
        buttons: 0,
      }),
    );
  });
  await completeHostAction(page, "Complete page load");
  await expect(last).toBeEnabled();
  await page.keyboard.press("ArrowDown");
  await expect(root).toHaveAttribute("data-key-prevented", "false");
  expect(await root.evaluate(() => document.activeElement === document.body)).toBe(true);
});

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
    await expect(keepPagerFocus ? last : search).toBeFocused();
  });
}

for (const focusAfterPaging of ["first new row", "empty batch", "chosen control"] as const) {
  test(`finishing keyboard pagination preserves focus for ${focusAfterPaging}`, async ({ page, request }) => {
    const ui = await mountCreateBridge(page, request, focusAfterPaging === "empty batch" ? "empty" : "filled");
    const search = ui.getByRole("searchbox", { name: "Search wiki" });
    const more = ui.getByRole("button", { name: "More pages" });
    const complete = page.getByRole("button", { name: "Complete listing" });
    await more.press("Enter");
    await expect(more).toBeFocused();
    await expect(complete).toBeEnabled();
    if (focusAfterPaging === "chosen control") await search.focus();
    await complete.evaluate((control: HTMLButtonElement) => control.click());
    await expect(more).toHaveCount(0);
    await expect(
      focusAfterPaging === "first new row" ? ui.getByRole("button", { name: "Last page", exact: true }) : search,
    ).toBeFocused();
  });
}
