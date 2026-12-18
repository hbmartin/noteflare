import { test, expect, type Locator, type Page } from "@playwright/test";
import type { DiagramContentEnvelope } from "../../src/shared/types";
import { signInOwner } from "./security-helpers";

test.setTimeout(60000);
test.use({ serviceWorkers: "block" });
async function documentPage(page: Page, title: string) {
  const result = await page.request.post("/api/pages", { data: { kind: "document", title: `${title} ${Date.now()}` } });
  expect(result.ok()).toBeTruthy();
  const { page: created } = await result.json();
  await page.goto(`/?page=${created.id}`);
  await expect(page.locator(".bn-editor")).toBeVisible();
  await expect(page.locator(".bn-editor")).toHaveAttribute("contenteditable", "true");
  return created;
}
async function insertPageMention(page: Page, title: string) {
  await page.locator(".bn-editor").click();
  await page.keyboard.type(`@${title}`);
  await page.locator(".bn-suggestion-menu").getByText(title, { exact: true }).click();
}
async function features(page: Page) {
  await page.context().route("**/api/me", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, features: { ...data.features, editorBlocksV2: true } } });
  });
}

test("disconnect pauses authoring while keeping the cached document readable", async ({ page, context }) => {
  await signInOwner(page);
  await documentPage(page, "Connected authoring");
  const editor = page.locator(".bn-editor");
  await expect(editor).toHaveAttribute("contenteditable", "true");
  await editor.click();
  await page.keyboard.insertText("Read this while disconnected");
  await expect(editor).toContainText("Read this while disconnected");
  await context.setOffline(true);
  await expect(editor).toHaveAttribute("contenteditable", "false");
  await expect(editor).toContainText("Read this while disconnected");
  await expect(page.getByText("Reading cached copy · connect to edit")).toBeVisible();
  await context.setOffline(false);
  await expect(editor).toHaveAttribute("contenteditable", "true");
});

test("an untyped dropped photo becomes an image block stored as an image", async ({ page }) => {
  await signInOwner(page);
  const created = await documentPage(page, "Untyped photo");
  const editor = page.locator(".bn-editor");
  await editor.click();
  await editor.evaluate((element) => {
    // A 1x1 PNG with no declared type, as some apps and share sheets hand it over.
    const png = Uint8Array.from(
      atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
      (character) => character.charCodeAt(0),
    );
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File([png], "IMG_0042", { type: "" }));
    const box = element.getBoundingClientRect();
    const event = new DragEvent("drop", {
      dataTransfer,
      bubbles: true,
      cancelable: true,
      clientX: box.left + 20,
      clientY: box.top + 10,
    });
    element.dispatchEvent(event);
  });
  await expect(editor.locator('[data-content-type="image"]')).toHaveCount(1);
  await expect(editor.locator('[data-content-type="image"] img')).toBeVisible();
  await expect
    .poll(async () => {
      const stored = await page.request.get(`/api/pages/${created.id}/attachments`);
      return ((await stored.json()) as { attachments: Array<{ mime: string }> }).attachments.map((item) => item.mime);
    })
    .toEqual(["image/png"]);
});

/** A document with the caret on its first line, ahead of a second line the tests move the caret to. */
async function uploadDestination(page: Page, title: string) {
  await signInOwner(page);
  const created = await documentPage(page, title);
  const editor = page.locator(".bn-editor");
  await editor.click();
  await page.keyboard.insertText("Original destination");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("New caret position");
  const blocks = editor.locator(":scope > .bn-block-group > .bn-block-outer");
  const origin = editor.getByText("Original destination", { exact: true });
  await origin.click();
  return { created, editor, blocks, origin };
}

/** Paste the files at the caret, or drop them just below the target's first line. `png` files carry a 1px image. */
async function transferFiles(target: Locator, method: "paste" | "drop", files: Array<{ name: string; png?: boolean }>) {
  await target.evaluate(
    (element, { eventType, entries }) => {
      const png = Uint8Array.from(
        atob("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="),
        (character) => character.charCodeAt(0),
      );
      const data = new DataTransfer();
      for (const entry of entries) data.items.add(new File([entry.png ? png : "plain text"], entry.name));
      if (eventType === "paste") {
        const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
        if (!event.clipboardData?.files.length) Object.defineProperty(event, "clipboardData", { value: data });
        element.dispatchEvent(event);
        return;
      }
      const box = element.getBoundingClientRect();
      element.dispatchEvent(
        new DragEvent("drop", {
          dataTransfer: data,
          bubbles: true,
          cancelable: true,
          clientX: box.left + 15,
          clientY: box.bottom - 3,
        }),
      );
    },
    { eventType: method, entries: files },
  );
}

for (const method of ["paste", "drop"] as const) {
  test(`multiple untyped files kept in order after a delayed ${method} and caret move`, async ({ page }) => {
    const { created, editor, blocks, origin } = await uploadDestination(page, "Original upload destination");

    let finishFirst!: () => void;
    const firstResponse = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    let requests = 0;
    await page.route(`**/api/pages/${created.id}/attachments`, async (route) => {
      if (route.request().method() === "POST" && ++requests === 1) await firstResponse;
      await route.continue();
    });
    try {
      await transferFiles(origin, method, [{ name: "untyped-photo", png: true }, { name: "generic-document" }]);
      const placeholder = blocks.nth(1);
      await expect(placeholder.getByRole("region", { name: "Uploading untyped-photo" })).toBeVisible();
      const id = await placeholder
        .locator('[data-content-type="file"]')
        .evaluate((element) => element.closest("[data-id]")?.getAttribute("data-id"));
      expect(id).toBeTruthy();
      await editor.getByText("New caret position", { exact: true }).click();
      finishFirst();

      const promoted = blocks.nth(1).locator('[data-content-type="image"]');
      await expect(promoted.locator("img")).toBeVisible();
      expect(await promoted.evaluate((element) => element.closest("[data-id]")?.getAttribute("data-id"))).toBe(id);
      await expect(blocks.nth(2).locator('[data-content-type="file"]')).toContainText("generic-document");
      await expect(blocks.nth(3)).toContainText("New caret position");
      expect(requests).toBe(2);
    } finally {
      finishFirst();
    }
  });

  test(`removing the first placeholder of a ${method} still inserts the next file at its destination`, async ({
    page,
  }) => {
    const { created, editor, blocks, origin } = await uploadDestination(page, "Removed upload placeholder");

    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    // The placeholder renders before its request reaches the route. Deleting it earlier would abort the request
    // unseen, and the route would then hold kept-document instead.
    let interceptFirst!: (body: string) => void;
    const firstIntercepted = new Promise<string>((resolve) => {
      interceptFirst = resolve;
    });
    let requests = 0;
    await page.route(`**/api/pages/${created.id}/attachments`, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      if (++requests > 1) return route.continue();
      interceptFirst(route.request().postDataBuffer()?.toString("latin1") ?? "");
      await firstHeld;
      // Removing the placeholder aborts this upload, so the request may already be gone.
      await route.abort().catch(() => undefined);
    });
    try {
      await transferFiles(origin, method, [{ name: "removed-file" }, { name: "kept-document" }]);
      const placeholder = blocks.nth(1);
      await expect(placeholder.getByRole("region", { name: "Uploading removed-file" })).toBeVisible();
      expect(await firstIntercepted).toContain('filename="removed-file"');
      await placeholder.hover();
      await page.locator('[data-test="dragHandle"]').click();
      await page.getByText("Delete", { exact: true }).last().click();

      await expect(editor.getByRole("region", { name: /^Uploading / })).toHaveCount(0);
      await expect(blocks).toHaveCount(3);
      await expect(blocks.nth(0)).toContainText("Original destination");
      await expect(blocks.nth(1).locator('[data-content-type="file"]')).toContainText("kept-document");
      await expect(blocks.nth(2)).toContainText("New caret position");
      await expect(editor).not.toContainText("removed-file");
      expect(requests).toBe(2);
    } finally {
      releaseFirst();
    }
  });
}

test("an embedded callout input keeps ownership of an untyped file paste", async ({ page }) => {
  await signInOwner(page);
  await documentPage(page, "File paste in a callout control");
  const editor = page.locator(".bn-editor");
  await editor.click();
  await page.keyboard.type("/callout", { delay: 80 });
  await page.getByText("Callout", { exact: true }).last().click();
  const input = editor.getByRole("textbox", { name: "Callout icon" });
  await input.focus();
  const handledByEditor = await input.evaluate((element) => {
    const data = new DataTransfer();
    data.items.add(new File(["untyped"], "embedded-file"));
    const event = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true });
    if (!event.clipboardData?.files.length) Object.defineProperty(event, "clipboardData", { value: data });
    element.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(handledByEditor).toBe(false);
  await expect(editor.locator('[data-content-type="file"]')).toHaveCount(0);
  await expect(input).toBeFocused();
});

test("a failed pasted file retries in its original block with one attachment identity", async ({ page }) => {
  await signInOwner(page);
  const created = await documentPage(page, "Upload lifecycle");
  const attempts: string[] = [];
  await page.route(`**/api/pages/${created.id}/attachments`, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    attempts.push(/name="attachmentId"\r\n\r\n([^\r\n]+)/.exec(route.request().postData() ?? "")?.[1] ?? "");
    if (attempts.length === 1) {
      await route.fulfill({
        status: 503,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "temporary_upload_failure", message: "Retry this upload." } }),
      });
      return;
    }
    await route.continue();
  });
  const editor = page.locator(".bn-editor");
  await editor.click();
  await editor.evaluate((element) => {
    const clipboardData = new DataTransfer();
    clipboardData.items.add(
      new File(["Media lifecycle fixture"], "wiki-upload.txt", { type: "application/octet-stream" }),
    );
    const event = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
    // Firefox sanitizes files supplied to the ClipboardEvent constructor. Supply
    // the same clipboard interface explicitly so the fixture represents a file paste.
    if (!event.clipboardData?.files.length) Object.defineProperty(event, "clipboardData", { value: clipboardData });
    element.dispatchEvent(event);
  });
  const upload = page.getByRole("region", { name: "Uploading wiki-upload.txt" });
  await expect(upload).toBeVisible();
  await expect(upload).toContainText("Upload failed");
  await upload.getByRole("button", { name: "Retry upload" }).click();
  await expect(upload).toHaveCount(0);
  await expect(editor).toContainText("wiki-upload.txt");
  expect(attempts).toHaveLength(2);
  expect(attempts[0]).not.toBe("");
  expect(attempts[1]).toBe(attempts[0]);
  const stored = await page.request.get(`/api/pages/${created.id}/attachments`);
  expect(stored.ok()).toBeTruthy();
  expect((await stored.json()).attachments).toHaveLength(1);
});

test("migrated code text converges through real disconnected editor bindings without duplicating tails", async ({
  page,
}) => {
  await signInOwner(page);
  const results = await page.evaluate(async () => {
    const path = "/tests/e2e/fixtures/editor-code-reconciliation.mjs";
    const { reconcileCodeReplicas } = await import(path);
    return reconcileCodeReplicas();
  });
  expect(results).toHaveLength(2);
  for (const result of results) {
    expect(result.disconnected).toEqual(["left\nright A", "left\nright B"]);
    expect(result.merged[0]).toBe(result.merged[1]);
    expect(result.merged[0]).toMatch(/^left\nright (?:A B|B A)$/);
    expect(result.identitiesRetained).toBe(true);
    expect(result.anchorsRetained).toBe(true);
    expect(result.annotationsRetained, JSON.stringify(result.annotationDeltas)).toBe(true);
    expect(result.annotationAliasesRetained, JSON.stringify(result.annotationDeltas)).toBe(true);
    expect(result.undone).toEqual(["left\nright B", "left\nright B"]);
    expect(result.redone).toEqual(result.merged);
  }
});

test("unsupported initial and received code embeds preserve shared bytes and block editor writes", async ({ page }) => {
  await signInOwner(page);
  const results = await page.evaluate(async () => {
    const path = "/tests/e2e/fixtures/editor-code-reconciliation.mjs";
    const { rejectUnsupportedCode } = await import(path);
    return rejectUnsupportedCode();
  });
  expect(results).toEqual([
    { received: false, controlledError: true, bytesRetained: true, identityRetained: true },
    {
      received: true,
      controlledError: true,
      bytesRetained: true,
      writesBlocked: true,
      identityRetained: true,
      anchorRetained: true,
      repaired: true,
    },
  ]);
});

test("unsupported historical previews and restores leave the live editor writable", async ({ page }) => {
  await signInOwner(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const results = await page.evaluate(async () => {
    const path = "/tests/e2e/fixtures/editor-code-reconciliation.mjs";
    const { rejectHistoricalCode } = await import(path);
    return rejectHistoricalCode();
  });
  expect(results).toEqual(
    [false, true].map((restore) => ({
      restore,
      unchanged: true,
      editable: true,
      cleared: true,
      content: "after-safe",
    })),
  );
  expect(errors).toEqual([]);
});

test("remote updates preserve a queued historical restore and finalize it once", async ({ page }) => {
  await signInOwner(page);
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const results = await page.evaluate(async () => {
    const fixturePath = "/tests/e2e/fixtures/editor-code-reconciliation.mjs";
    const fixture = await import(fixturePath);
    return fixture.restoreSnapshotDuringRemoteUpdate();
  });
  expect(results).toEqual(
    [false, true].flatMap((encoded) =>
      [1, 3].map((updates) => ({
        encoded,
        updates,
        renders: 1,
        content: "old",
        preview: "old",
        editable: true,
        cleared: true,
        undo: 1,
      })),
    ),
  );
  expect(errors).toEqual([]);
});

test("ordinary edits inspect changed code scopes and new empty structure needs no code rescan", async ({ page }) => {
  await signInOwner(page);
  const result = await page.evaluate(async () => {
    const path = "/tests/e2e/fixtures/editor-code-reconciliation.mjs";
    const { inspectChangedCodeScopes } = await import(path);
    return inspectChangedCodeScopes();
  });
  expect(result.unrelated).toEqual([0, 0]);
  expect(result.affected).toBeGreaterThan(0);
  expect(result.untouched).toBe(0);
  expect(result.structural).toEqual([0, 0]);
  expect(result.forced).toEqual([2, 2]);
  expect(result.listenerRemoved).toBe(true);
});

test("HTML code imports preserve whitespace and reopen with plain text line breaks", async ({ page }) => {
  await signInOwner(page);
  const toggle = page.getByRole("button", { name: "Open navigation" });
  if (await toggle.isVisible()) await toggle.click();
  await page.getByRole("button", { name: "Import notes", exact: true }).click();
  const title = `code-import-${Date.now()}`;
  const dialog = page.getByRole("dialog", { name: "Import notes" });
  await dialog.locator('input[type="file"]').setInputFiles({
    name: `${title}.html`,
    mimeType: "text/html",
    buffer: Buffer.from(
      '<pre><code>\n  <strong>first</strong><br><a href="https://example.test">second</a>\n\tend</code></pre>',
    ),
  });
  await dialog.getByRole("button", { name: "Upload and inspect" }).click();
  const job = page.getByRole("dialog", { name: "Imports & exports" }).locator(".activity-list > li").first();
  await expect(job.locator(".job-status")).toHaveText("awaiting confirmation", { timeout: 30_000 });
  await job.getByRole("button", { name: "Confirm import" }).click();
  await expect(job.locator(".job-status")).toHaveText("succeeded", { timeout: 30_000 });
  await job.getByRole("button", { name: "Open page" }).click();
  await expect(page.getByLabel("Page title")).toHaveValue(title);
  const code = page.locator('.bn-editor [data-content-type="codeBlock"] code');
  await expect(code).toBeVisible();
  await expect.poll(() => code.textContent()).toBe("\n  first\nsecond\n\tend");
  await expect(code.locator("strong,em,a")).toHaveCount(0);
  await page.reload();
  await expect(code).toBeVisible();
  await expect.poll(() => code.textContent()).toBe("\n  first\nsecond\n\tend");
});

test("native API tables reopen and collaborative editing preserves stable row identities", async ({
  page,
  context,
}) => {
  await signInOwner(page);
  const created = await documentPage(page, "Native API table");
  const tokenResponse = await page.request.post("/api/integrations", { data: { name: `Table browser ${Date.now()}` } });
  expect(tokenResponse.ok()).toBeTruthy();
  const { integration, token } = await tokenResponse.json();
  expect(
    (
      await page.request.patch(`/api/integrations/${integration.id}`, {
        data: { readContent: true, insertContent: true, updateContent: true },
      })
    ).ok(),
  ).toBeTruthy();
  expect(
    (
      await page.request.put(`/api/integrations/${integration.id}/grants`, { data: { rootPageIds: [created.id] } })
    ).ok(),
  ).toBeTruthy();
  const headers = { Authorization: `Bearer ${token}`, "Notion-Version": "2026-03-11" };
  const rich = (text: string) => [{ type: "text", text: { content: text } }];
  const appended = await page.request.patch(`/v1/blocks/${created.id}/children`, {
    headers,
    data: {
      children: [
        {
          object: "block",
          type: "table",
          table: {
            table_width: 2,
            has_column_header: true,
            children: [
              { object: "block", type: "table_row", table_row: { cells: [rich("Heading A"), rich("Heading B")] } },
              { object: "block", type: "table_row", table_row: { cells: [rich("Cell A"), rich("Cell B")] } },
            ],
          },
        },
      ],
    },
  });
  expect(appended.ok(), await appended.text()).toBeTruthy();
  const tableId = (await appended.json()).results[0].id;
  const rows = await (await page.request.get(`/v1/blocks/${tableId}/children`, { headers })).json();
  await page.reload();
  await expect(page.locator(".bn-editor table")).toBeVisible();
  await expect(page.locator(".bn-editor table")).toContainText("Cell A");
  const other = await context.newPage();
  await other.goto(`/?page=${created.id}`);
  await expect(other.locator(".bn-editor table")).toContainText("Cell A");
  await page.locator(".bn-editor table td").last().hover();
  await page.locator(".bn-extend-button-add-remove-rows").click();
  await expect(page.locator(".bn-editor table tr")).toHaveCount(3);
  await expect(other.locator(".bn-editor table tr")).toHaveCount(3);
  await expect
    .poll(async () => {
      const response = await page.request.get(`/v1/blocks/${tableId}/children`, { headers });
      expect(response.ok()).toBeTruthy();
      return (await response.json()).results.length;
    })
    .toBe(3);
  const extended = await (await page.request.get(`/v1/blocks/${tableId}/children`, { headers })).json();
  expect(extended.results.slice(0, 2).map((row: { id: string }) => row.id)).toEqual(
    rows.results.map((row: { id: string }) => row.id),
  );
  expect(new Set(extended.results.map((row: { id: string }) => row.id)).size).toBe(3);
  for (const row of rows.results as Array<{ id: string }>) {
    const response = await page.request.get(`/v1/blocks/${row.id}`, { headers });
    expect(response.ok(), `Original native row ${row.id} remains addressable after row extension`).toBeTruthy();
    expect((await response.json()).id).toBe(row.id);
  }
  const cell = page.locator(".bn-editor table td").filter({ hasText: "Cell A" }).first();
  await cell.click();
  await cell.evaluate(async (element) => {
    const inline = element.querySelector(".bn-inline-content") ?? element;
    (element.closest("[contenteditable=true]") as HTMLElement)?.focus();
    const range = document.createRange();
    range.selectNodeContents(inline);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    // Let the native selectionchange update ProseMirror before typing. Home
    // scrolls rather than collapsing selected table text on some platforms.
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.keyboard.insertText("Edited ");
  await expect(other.locator(".bn-editor table")).toContainText(/Edited .*Cell A/);
  const after = await (await page.request.get(`/v1/blocks/${tableId}/children`, { headers })).json();
  expect(after.results.map((row: { id: string }) => row.id)).toEqual(
    extended.results.map((row: { id: string }) => row.id),
  );
  await page.reload();
  await expect(page.locator(".bn-editor table")).toContainText(/Edited .*Cell A/);
  await other.close();
});

test("find replacement reveals hidden tabs, supports undo and converges remotely", async ({ page, context }) => {
  await features(page);
  await signInOwner(page);
  const created = await documentPage(page, "Tabbed search");
  const editor = page.locator(".bn-editor");
  await editor.click();
  await page.keyboard.type("/tabs", { delay: 80 });
  await page.getByText("Tabs", { exact: true }).last().click();
  await expect(page.getByRole("tab", { name: "Tab 1", exact: true })).toBeVisible();
  const panelParagraph = () =>
    editor
      .locator('[data-content-type="tabPanel"]')
      .locator('xpath=ancestor::*[@data-node-type="blockContainer"][1]')
      .locator('[data-content-type="paragraph"]:visible')
      .first();
  const empty = panelParagraph();
  await empty.click();
  await empty.evaluate(async (element) => {
    const content = element.querySelector("p") ?? element;
    (element.closest("[contenteditable=true]") as HTMLElement)?.focus();
    const range = document.createRange();
    range.selectNodeContents(content);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.keyboard.type("/tabs", { delay: 80 });
  await expect(page.getByText("Tabs", { exact: true })).toHaveCount(0);
  await page.keyboard.press("Escape");
  for (let index = 0; index < 5; index++) await page.keyboard.press("Backspace");
  await page.keyboard.insertText("Alpha needle");
  await page.getByRole("tab", { name: "Tab 2", exact: true }).click();
  await panelParagraph().click();
  await panelParagraph().evaluate(async (element) => {
    const range = document.createRange();
    range.selectNodeContents(element.querySelector("p") ?? element);
    range.collapse(true);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    await new Promise(requestAnimationFrame);
    await new Promise(requestAnimationFrame);
  });
  await page.keyboard.insertText("Beta needle");
  await page.getByRole("tab", { name: "Tab 1", exact: true }).click();
  const other = await context.newPage();
  await other.goto(`/?page=${created.id}`);
  await expect(other.locator(".bn-editor")).toContainText("Beta needle");
  await page.getByRole("button", { name: "Find and replace", exact: true }).click();
  await page.getByLabel("Find text", { exact: true }).fill("needle");
  await expect(page.getByRole("search")).toContainText("1 of 2");
  await page.getByRole("button", { name: "Next match" }).click();
  await expect(page.getByRole("tab", { name: "Tab 2", exact: true })).toHaveAttribute("aria-selected", "true");
  await page.getByLabel("Replace with").fill("replaced");
  await page.getByRole("button", { name: "Replace all", exact: true }).click();
  await expect(other.locator(".bn-editor")).toContainText("Beta replaced");
  await page.getByRole("button", { name: "Close find" }).click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(other.locator(".bn-editor")).toContainText("Beta needle");
  await expect(page.locator(".notes-search-result")).toHaveCount(0);
  await page.getByRole("button", { name: "Present page" }).click();
  const presentation = page.getByRole("dialog", { name: "Presentation mode" });
  await expect(presentation).toBeVisible();
  await expect(presentation).toContainText("Slide 1 of");
  await presentation.getByRole("button", { name: "Laser pointer" }).click();
  await expect(presentation.getByRole("button", { name: "Laser pointer" })).toHaveAttribute("aria-pressed", "true");
  const stage = presentation.locator(".notes-presentation-stage");
  await stage.hover({ position: { x: 80, y: 100 } });
  await expect(presentation.locator(".notes-presentation-laser")).toBeVisible();
  await presentation.getByRole("button", { name: "Laser pointer" }).click();
  await expect(presentation.locator(".notes-presentation-laser")).toHaveCount(0);
  await presentation.getByRole("button", { name: "Next slide" }).click();
  await expect(presentation).toContainText("Alpha needle");
  await page.setViewportSize({ width: 950, height: 700 });
  await presentation.getByRole("button", { name: "Close presentation" }).click();
  await expect(presentation).toBeHidden();
  await expect(page.getByRole("button", { name: "Present page" })).toBeFocused();
  await page.getByRole("tab", { name: "Tab 2", exact: true }).click();
  await page.getByRole("button", { name: "Move tab left", exact: true }).click();
  await expect(page.getByRole("tab").first()).toHaveText("Tab 2");
  await page.getByRole("button", { name: "Duplicate tab", exact: true }).click();
  await expect(page.getByRole("tab")).toHaveCount(3);
  await page.getByLabel("Tab label", { exact: true }).fill("Copied panel");
  await expect(page.getByRole("tab", { name: "Copied panel", exact: true })).toHaveAttribute("aria-selected", "true");
  page.once("dialog", (confirmation) => confirmation.accept());
  await page.getByRole("button", { name: "Delete tab", exact: true }).click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await page.getByRole("button", { name: "Add tab", exact: true }).click();
  await expect(page.getByRole("tab")).toHaveCount(3);
  await expect(other.locator(".bn-editor")).toContainText("Alpha needle");
  await expect(other.locator(".bn-editor")).toContainText("Beta needle");
  await other.close();
});

test("removing a presentation source unmounts its snapshot and restores access to the shell", async ({ page }) => {
  await signInOwner(page);
  const created = await documentPage(page, "Presentation source access");
  await page.locator(".bn-editor").click();
  await page.keyboard.insertText("Private source text");
  await page.getByRole("button", { name: "Present page" }).click();
  await expect(page.getByRole("dialog", { name: "Presentation mode" })).toBeVisible();
  expect((await page.request.delete(`/api/pages/${created.id}`)).ok()).toBeTruthy();
  await expect(page.getByRole("dialog", { name: "Presentation mode" })).toHaveCount(0);
  await expect.poll(() => page.locator("#root").evaluate((root) => (root as HTMLElement).inert)).toBe(false);
});

test("slash conversion stays in place and deleting then undoing restores remote content", async ({ page, context }) => {
  await signInOwner(page);
  const created = await documentPage(page, "Block positioning");
  const editor = page.locator(".bn-editor");
  await editor.click();
  await page.keyboard.insertText("First paragraph");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Middle paragraph");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Last paragraph");
  const other = await context.newPage();
  await other.goto(`/?page=${created.id}`);
  await expect(other.locator(".bn-editor")).toContainText("Middle paragraph");
  const middle = editor.locator(".bn-inline-content").filter({ hasText: "Middle paragraph" }).first();
  await middle.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.type("/callout", { delay: 80 });
  await page.getByText("Callout", { exact: true }).last().click();
  const blocks = editor.locator(":scope > .bn-block-group > .bn-block-outer");
  await expect(blocks.nth(0)).toContainText("First paragraph");
  await expect(blocks.nth(1).locator(".editor-callout")).toBeVisible();
  await expect(blocks.nth(2)).toContainText("Last paragraph");
  const inline = blocks.nth(1).locator(".bn-inline-content").first();
  await inline.click();
  await page.keyboard.insertText("Converted content");
  await expect(other.locator(".bn-editor")).toContainText("Converted content");
  // Separate the typing group from removal using Yjs's documented 500ms
  // capture window, then exercise the native whole-block delete action.
  // oxlint-disable-next-line playwright/no-wait-for-timeout -- Yjs groups edits by elapsed time; the next action must start a distinct undo group.
  await page.waitForTimeout(550);
  await inline.hover();
  await page.locator('[data-test="dragHandle"]').click();
  await page.getByText("Delete", { exact: true }).last().click();
  await expect(other.locator(".bn-editor")).not.toContainText("Converted content");
  await editor.locator(".bn-inline-content").first().click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(other.locator(".bn-editor")).toContainText("Converted content");
  await expect(blocks.nth(0)).toContainText("First paragraph");
  await expect(blocks.last()).toContainText("Last paragraph");
  await other.close();
});

test("status and footnotes persist, navigate, converge, and remain readable with creation disabled", async ({
  page,
  context,
}) => {
  await features(page);
  await signInOwner(page);
  const created = await documentPage(page, "Status footnotes");
  const editor = page.locator(".bn-editor");
  await editor.click();
  await page.keyboard.type("/status", { delay: 80 });
  await page.getByText("Status badge", { exact: true }).last().click();
  await page.getByLabel("Status label", { exact: true }).fill("Approved");
  await page.getByLabel("Status color", { exact: true }).selectOption("green");
  const paragraph = editor.locator(".bn-inline-content").first();
  await paragraph.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
    (element.closest("[contenteditable=true]") as HTMLElement)?.focus();
  });
  await page.keyboard.press("Enter");
  await page.keyboard.type("/footnote", { delay: 80 });
  await page.getByText("Footnote", { exact: true }).last().click();
  const reference = editor.locator("[data-footnote-reference]");
  await expect(reference).toHaveText("1");
  await reference.click();
  const definition = editor.locator(".editor-footnote-definition .bn-inline-content");
  await expect(definition).toBeVisible();
  await definition.evaluate((element) => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const selection = window.getSelection()!;
    selection.removeAllRanges();
    selection.addRange(range);
  });
  await page.keyboard.insertText("Evidence for approval");
  const other = await context.newPage();
  await other.goto(`/?page=${created.id}`);
  await expect(other.getByLabel("Status label", { exact: true })).toHaveValue("Approved");
  await expect(other.locator(".editor-footnote-definition")).toContainText("Evidence for approval");
  await page.getByRole("button", { name: "Back to footnote reference" }).click();
  await expect(reference).toBeFocused();
  // Focus-triggered member refreshes may still be inside route.fetch(). Drain
  // the feature override before navigation cancels their original requests.
  await context.unrouteAll({ behavior: "wait" });
  const disabledFeatures = page.waitForResponse(
    (response) => new URL(response.url()).pathname === "/api/me" && response.ok(),
  );
  await page.reload();
  expect((await (await disabledFeatures).json()).features.editorBlocksV2).toBe(false);
  await expect(page.getByLabel("Status label", { exact: true })).toHaveValue("Approved");
  await expect(page.locator(".editor-footnote-definition")).toContainText("Evidence for approval");
  await expect(page.locator("[data-footnote-reference]")).toHaveText("1");
  await other.close();
});

test("diagram page cards resolve titles, preserve aliases, and discard denied previews", async ({ page }) => {
  await features(page);
  await signInOwner(page);
  const source = await documentPage(page, "Card source");
  await page.locator(".bn-editor").click();
  await page.keyboard.insertText("Source preview text");
  await expect
    .poll(async () => {
      const result = await page.request.get(`/api/pages/${source.id}/card-preview`);
      return (await result.json()).text;
    })
    .toContain("Source preview text");
  const result = await page.request.post("/api/pages", { data: { kind: "diagram", title: `Cards ${Date.now()}` } });
  expect(result.ok()).toBeTruthy();
  const { page: diagram } = await result.json();
  await page.goto(`/?page=${diagram.id}`);
  await page
    .getByRole("navigation", { name: "Diagram stencils" })
    .getByRole("button", { name: /Process/ })
    .click();
  await page.locator(".react-flow__node").click({ position: { x: 15, y: 15 } });
  await page.getByLabel("Find a page", { exact: true }).first().fill(source.title);
  await page
    .locator(".diagram-suggestions")
    .getByRole("button", { name: new RegExp(source.title) })
    .click();
  const preview = page.locator(".diagram-card-preview");
  await expect(preview).toContainText("Source preview text");
  await expect(preview.getByRole("link")).toHaveText(source.title);
  await expect(preview.locator("[contenteditable]")).toHaveCount(0);
  await page.getByLabel("Node label", { exact: true }).fill("Personal alias");
  await expect(preview.getByRole("link")).toHaveText("Personal alias");
  await page.route(`**/api/pages/${source.id}/card-preview*`, (route) =>
    route.fulfill({ status: 403, json: { error: "forbidden" } }),
  );
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent("notes:workspace-event", { detail: { type: "workspace-invalidated" } })),
  );
  await expect(preview).toContainText("Linked page unavailable.");
  await expect(preview).not.toContainText("Source preview text");
  await expect(preview).not.toContainText(source.title);
});

test("mention display menu stays in view and restores keyboard focus", async ({ page }) => {
  await signInOwner(page);
  const target = await documentPage(page, "Mention target");
  const previewResponse = await page.request.get("/api/pages/" + target.id + "/preview");
  expect(previewResponse.ok()).toBeTruthy();
  expect(previewResponse.headers()["cache-control"]).toBe("private, no-store");
  let releasePreview!: () => void;
  const pendingPreview = new Promise<void>((resolve) => (releasePreview = resolve));
  const previewPattern = `**/api/pages/${target.id}/preview`;
  const preview = await previewResponse.json();
  await page.route(previewPattern, async (route) => {
    await pendingPreview;
    await route
      .fulfill({
        json: {
          ...preview,
          preview: { ...preview.preview, excerpt: "A two-line preview with enough text to wrap. ".repeat(8) },
        },
      })
      .catch(() => {});
  });
  await documentPage(page, "Mention menu");
  await insertPageMention(page, target.title);
  await page.setViewportSize({ width: 390, height: 844 });

  const mention = page.getByRole("button", { name: "@" + target.title, exact: true });
  const trigger = page.getByRole("button", { name: "Display options for " + target.title });
  const menu = page.getByRole("menu");
  const inline = menu.getByRole("menuitemradio", { name: "Display as mention" });
  const card = menu.getByRole("menuitemradio", { name: "Display as card" });
  await mention.focus();
  await page.keyboard.press("Tab");
  await expect(trigger).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(inline).toBeFocused();
  await expect
    .poll(async () => {
      const bounds = await menu.boundingBox();
      return !!bounds && bounds.x >= 0 && bounds.x + bounds.width <= 390;
    })
    .toBe(true);
  await page.keyboard.press("ArrowDown");
  await expect(card).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(trigger).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(inline).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(menu).toBeHidden();
  await expect(mention).toBeFocused();

  const tooltip = page.locator(".mention-preview");
  await mention.hover();
  await trigger.click();
  await expect(menu).toBeVisible();
  await inline.hover();
  await mention.hover();
  await expect(menu).toBeHidden();
  await expect(tooltip).toBeVisible();

  await mention.hover();
  await trigger.click();
  await inline.click();
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await mention.hover();
  await trigger.click();
  await card.hover();
  await expect(card).toBeVisible();
  await card.click();
  const renderedCard = page.locator("button.mention-card");
  await expect(renderedCard).toContainText("Loading preview…");
  const loadingHeight = (await renderedCard.boundingBox())!.height;
  releasePreview();
  await expect(renderedCard).toContainText("A two-line preview");
  expect((await renderedCard.boundingBox())!.height).toBe(loadingHeight);
  await page.setViewportSize({ width: 1280, height: 740 });
  await page.getByRole("button", { name: "Read mode", exact: true }).click();
  await expect(page.locator("button.mention-card")).toBeVisible();
  await expect(trigger).toBeHidden();
});

test("touch dismissal of the mention display menu keeps the preview closed", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.use.hasTouch, "Requires touch input");
  await signInOwner(page);
  const target = await documentPage(page, "Touch mention target");
  await documentPage(page, "Touch mention menu");
  await insertPageMention(page, target.title);

  const trigger = page.getByRole("button", { name: `Display options for ${target.title}` });
  const menu = page.getByRole("menu");
  await trigger.tap();
  await expect(menu).toBeVisible();
  await trigger.tap();
  await expect(menu).toBeHidden();
  await expect(page.locator(".mention-preview")).toHaveCount(0);
});

test("the block menu moves, duplicates and inserts blocks", async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.hasTouch === true, "Requires a desktop mouse");
  await signInOwner(page);
  await documentPage(page, "Block menu");
  const editor = page.locator(".bn-editor");
  await editor.click();
  await page.keyboard.insertText("Alpha");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Beta");
  const texts = editor.locator(".bn-block-outer[data-id] .bn-inline-content");
  const openMenu = async (text: string) => {
    await editor.locator(".bn-block-outer[data-id]").filter({ hasText: text }).first().hover();
    await page.locator('[data-test="dragHandle"]').click();
  };

  await openMenu("Beta");
  await expect(page.getByRole("menuitem", { name: "Move down" })).toHaveCount(0);
  await page.getByRole("menuitem", { name: "Move up" }).click();
  await expect(texts).toHaveText(["Beta", "Alpha"]);
  await openMenu("Beta");
  await page.getByRole("menuitem", { name: "Duplicate" }).click();
  await expect(texts).toHaveText(["Beta", "Beta", "Alpha"]);
  // Each block action is its own undo step.
  await texts.last().click();
  await page.keyboard.press("ControlOrMeta+z");
  await expect(texts).toHaveText(["Beta", "Alpha"]);
  await openMenu("Alpha");
  await page.getByRole("menuitem", { name: "Insert below" }).click();
  await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
  await page.keyboard.insertText("Gamma");
  await page.keyboard.press("Escape");
  await expect(texts).toHaveText(["Beta", "Alpha", "Gamma"]);
});

test("touch block menu opens from a tap handle inside the screen", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.use.hasTouch, "Requires touch input");
  await signInOwner(page);
  await documentPage(page, "Touch block menu");
  const editor = page.locator(".bn-editor");
  await editor.tap();
  await page.keyboard.insertText("Alpha");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText("Beta");
  const texts = editor.locator(".bn-block-outer[data-id] .bn-inline-content");
  const handle = page.locator('.bn-side-menu [draggable="true"]');
  // BlockNote's handle sat off the left edge of phone screens; it must now fit, at a 24px touch target.
  const expectHandleOnScreen = async () => {
    await expect(handle).toBeVisible();
    const box = (await handle.boundingBox())!;
    const width = page.viewportSize()!.width;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    expect(Math.round(box.width)).toBeGreaterThanOrEqual(24);
    expect(Math.round(box.height)).toBeGreaterThanOrEqual(24);
  };

  await texts.filter({ hasText: "Beta" }).tap();
  await expectHandleOnScreen();
  await expect(page.locator(".bn-side-menu").getByRole("button", { name: "Add block" })).toBeHidden();
  await handle.tap();
  await page.getByRole("menuitem", { name: "Move up" }).tap();
  await expect(texts).toHaveText(["Beta", "Alpha"]);

  await texts.filter({ hasText: "Alpha" }).tap();
  await expectHandleOnScreen();
  await handle.tap();
  await page.getByRole("menuitem", { name: "Insert below" }).tap();
  await expect(page.locator(".bn-suggestion-menu")).toBeVisible();
  await expect(texts).toHaveCount(3);
});

test("diagram drags switch between grid and angle snap before the drop", async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.hasTouch === true, "Requires a desktop mouse and keyboard");
  await signInOwner(page);
  const result = await page.request.post("/api/pages", { data: { kind: "diagram", title: "Constrained drag" } });
  expect(result.ok()).toBeTruthy();
  const { page: diagram } = await result.json();
  await page.goto("/?page=" + diagram.id);
  const stencils = page.getByRole("navigation", { name: "Diagram stencils" });
  await stencils.getByRole("button", { name: /Process/ }).click();
  const node = page.locator(".react-flow__node").filter({ has: page.locator(".diagram-node-process") });
  await expect(node).toBeVisible();
  const position = (locator: Locator = node) =>
    locator.evaluate((element) => {
      const { m41, m42 } = new DOMMatrixReadOnly(getComputedStyle(element).transform);
      return { x: m41, y: m42 };
    });
  const zoomLevel = () =>
    page
      .locator(".react-flow__viewport")
      .evaluate((element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).a);
  const zoom = await zoomLevel();
  const bounds = (await node.boundingBox())!;
  const initial = await position();
  const start = { x: bounds.x + 20, y: bounds.y + 20 };
  await page.mouse.move(start.x, start.y);
  await page.mouse.down();
  // The first movement crosses the drag threshold and establishes React Flow's pointer origin.
  await page.mouse.move(start.x + 8, start.y);
  await page.mouse.move(start.x + 8 + 96 * zoom, start.y + 12 * zoom);
  const grid = { x: Math.round((initial.x + 96) / 16) * 16, y: Math.round((initial.y + 12) / 16) * 16 };
  const angle = { x: Math.round(initial.x + Math.hypot(96, 12)), y: Math.round(initial.y) };
  await expect.poll(position).toEqual(grid);
  await page.keyboard.down("Shift");
  await expect.poll(position).toEqual(angle);
  await page.keyboard.up("Shift");
  await expect.poll(position).toEqual(grid);
  await page.keyboard.down("Shift");
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect.poll(position).toEqual(angle);
  await expect
    .poll(async () => {
      const content = await page.request.get("/api/pages/" + diagram.id + "/content");
      return ((await content.json()) as DiagramContentEnvelope).nodes[0];
    })
    .toMatchObject(angle);

  const moved = (await node.boundingBox())!;
  await page.mouse.move(moved.x + 20, moved.y + 20);
  await page.mouse.down();
  await page.mouse.move(moved.x + 28, moved.y + 20);
  await page.mouse.move(moved.x + 28 + 32 * zoom, moved.y + 20);
  const last = { x: Math.round((angle.x + 32) / 16) * 16, y: Math.round(angle.y / 16) * 16 };
  await expect.poll(position).toEqual(last);
  await page.evaluate(() => window.dispatchEvent(new Event("blur")));
  await page.mouse.up();
  await expect.poll(position).toEqual(last);

  await stencils.getByRole("button", { name: /Decision/ }).click();
  const second = page.locator(".react-flow__node").filter({ has: page.locator(".diagram-node-decision") });
  await expect(second).toBeVisible();
  await page.locator(".react-flow__controls-fitview").click();
  await expect.poll(zoomLevel).toBeLessThan(zoom);
  const groupZoom = await zoomLevel();
  const firstBounds = (await node.boundingBox())!;
  const secondBounds = (await second.boundingBox())!;
  await page.keyboard.down("Shift");
  await page.mouse.move(Math.min(firstBounds.x, secondBounds.x) - 20, Math.min(firstBounds.y, secondBounds.y) - 20);
  await page.mouse.down();
  await page.mouse.move(
    Math.max(firstBounds.x + firstBounds.width, secondBounds.x + secondBounds.width) + 20,
    Math.max(firstBounds.y + firstBounds.height, secondBounds.y + secondBounds.height) + 20,
    { steps: 8 },
  );
  await page.mouse.up();
  await page.keyboard.up("Shift");
  await expect(page.locator(".react-flow__node.selected")).toHaveCount(2);
  const firstStart = await position();
  const secondStart = await position(second);
  await page.mouse.move(secondBounds.x + 20, secondBounds.y + 20);
  await page.mouse.down();
  await page.mouse.move(secondBounds.x + 28, secondBounds.y + 20);
  await page.keyboard.down("Shift");
  await page.mouse.move(secondBounds.x + 28 + 64 * groupZoom, secondBounds.y + 20 + 6 * groupZoom);
  await page.mouse.up();
  await page.keyboard.up("Shift");
  const firstMoved = { x: Math.round(firstStart.x + Math.hypot(64, 6)), y: Math.round(firstStart.y) };
  const secondMoved = { x: Math.round(secondStart.x + Math.hypot(64, 6)), y: Math.round(secondStart.y) };
  await expect.poll(position).toEqual(firstMoved);
  await expect.poll(() => position(second)).toEqual(secondMoved);
  await expect
    .poll(async () => {
      const content = await page.request.get("/api/pages/" + diagram.id + "/content");
      const { nodes } = (await content.json()) as DiagramContentEnvelope;
      return nodes.map(({ type, x, y }) => ({ type, x, y }));
    })
    .toEqual(
      expect.arrayContaining([
        { type: "process", ...firstMoved },
        { type: "decision", ...secondMoved },
      ]),
    );
  const peer = await page.context().newPage();
  await peer.goto("/?page=" + diagram.id);
  const remove = peer.locator(".react-flow__node").filter({ has: peer.locator(".diagram-node-process") });
  await expect(
    peer.getByRole("navigation", { name: "Diagram stencils" }).getByRole("button", { name: /Process/ }),
  ).toBeEnabled();
  await remove.press("Enter");
  await expect(remove).toHaveClass(/selected/);
  await page.bringToFront();
  const active = (await second.boundingBox())!;
  const held = { x: active.x + 20, y: active.y + 20 };
  await page.mouse.move(held.x, held.y);
  await page.mouse.down();
  await page.mouse.move(held.x + 8, held.y);
  await page.mouse.move(held.x + 8 + 19 * groupZoom, held.y + 11 * groupZoom);
  try {
    await remove.dispatchEvent("keydown", { key: "Delete", code: "Delete", bubbles: true });
    await expect(remove).toHaveCount(0);
    await expect(node).toHaveCount(0);
    await page.mouse.move(held.x + 8 + 69 * groupZoom, held.y + 27 * groupZoom);
  } finally {
    await page.mouse.up();
    await peer.close();
  }
  const survivor = { x: Math.round((secondMoved.x + 69) / 16) * 16, y: Math.round((secondMoved.y + 27) / 16) * 16 };
  await expect.poll(() => position(second)).toEqual(survivor);
  await expect
    .poll(async () => {
      const content = await page.request.get("/api/pages/" + diagram.id + "/content");
      const { nodes } = (await content.json()) as DiagramContentEnvelope;
      return nodes.map(({ type, x, y }) => ({ type, x, y }));
    })
    .toEqual([{ type: "decision", ...survivor }]);
});
