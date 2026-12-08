import { expect, test, type Page } from "@playwright/test";
import { completeEnrollment, signInOwner, createTestSpace, editableDocument } from "./security-helpers";

async function migratedTable(page: Page) {
  await signInOwner(page);
  const space = await createTestSpace(page, "Collaborative tables");
  const created = await page.request.post("/api/pages", {
    data: { kind: "table", title: `Collaborative ${Date.now()}`, spaceId: space.id, parentId: null },
  });
  expect(created.status()).toBe(201);
  const table = (await created.json()).page;
  const enabled = await page.request.post(`/api/tables/${table.id}/authority`);
  expect(enabled.status()).toBe(200);
  const command = async (kind: string, payload: Record<string, unknown>, expectedRevision?: number) => {
    const response = await page.request.post(`/api/tables/${table.id}/commands`, {
      data: { operationId: crypto.randomUUID(), kind, payload, expectedRevision },
    });
    expect(response.status()).toBe(200);
    return response.json();
  };
  const title = `${table.id}-title`,
    state = `${table.id}-state`,
    amount = `${table.id}-amount`;
  const todo = `${table.id}-todo`,
    done = `${table.id}-done`;
  await command("create_column", { id: title, name: "Title", type: "text" });
  await command("create_column", { id: amount, name: "Amount", type: "number" });
  await command("create_column", { id: state, name: "State", type: "select" });
  await command("add_option", { columnId: state, id: todo, label: "Todo" });
  await command("add_option", { columnId: state, id: done, label: "Done" });
  return { table, space, title, state, amount, todo, done, command };
}

test("migrated Grid and Board insert the explicit group over saved equality defaults", async ({ page }) => {
  const f = await migratedTable(page);
  const viewId = `${f.table.id}-board`;
  await f.command("save_view", {
    id: viewId,
    name: "Ready board",
    kind: "board",
    columnId: f.state,
    filters: {
      kind: "group",
      operator: "and",
      filters: [{ kind: "condition", columnId: f.state, operator: "eq", value: f.todo }],
    },
  });
  await page.goto(`/?page=${f.table.id}`);
  await expect(page.getByLabel("Saved table view")).toBeVisible();
  await page.getByLabel("Saved table view").selectOption(viewId);
  await page.getByLabel("New row title").fill("Board insertion");
  await page.getByRole("button", { name: "Add in Done", exact: true }).click();
  await expect
    .poll(async () => {
      const query = await (await page.request.get(`/api/tables/${f.table.id}/query`)).json();
      return query.rows.find((row: { cells: Record<string, unknown> }) => row.cells[f.title] === "Board insertion")
        ?.cells[f.state];
    })
    .toBe(f.done);
  const filtered = await (await page.request.get(`/api/tables/${f.table.id}/query?viewId=${viewId}`)).json();
  expect(filtered.rowCount).toBe(0);
  await page.getByLabel("Saved table view").selectOption("");
  await expect(page.getByLabel("Title", { exact: true })).toHaveValue("Board insertion");
  await expect(page.getByLabel("State", { exact: true })).toHaveValue(f.done);
});

test("Timeline pointer activation, linked dependency picker, paging and Undo", async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.hasTouch === true, "Requires desktop mouse input");
  test.setTimeout(90_000);
  await page.context().route("**/api/me", async (route) => {
    const response = await route.fetch();
    const data = await response.json();
    await route.fulfill({ response, json: { ...data, features: { ...data.features, editorBlocksV2: true } } });
  });
  const f = await migratedTable(page);
  const viewId = "timeline-plan";
  const start = `${f.table.id}-timeline-start`;
  const end = `${f.table.id}-timeline-end`;
  const relationId = "timeline-blocked";
  const blockerId = `${f.table.id}-blocker`;
  const waitingId = `${f.table.id}-waiting`;
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const baseline = day(0),
    waiting = day(1),
    pushed = day(2),
    later = day(5);
  await f.command("create_column", { id: start, name: "Starts", type: "date" });
  await f.command("create_column", { id: end, name: "Ends", type: "date" });
  await f.command("bulk", {
    commands: [
      {
        kind: "create_row",
        payload: { id: blockerId, values: { [f.title]: "Blocker", [start]: baseline, [end]: baseline } },
      },
      { kind: "create_row", payload: { id: waitingId, values: { [f.title]: "Waiting", [start]: waiting } } },
      ...Array.from({ length: 101 }, (_, i) => ({
        kind: "create_row",
        payload: { id: `${f.table.id}-filler-${i}`, values: { [f.title]: `Filler ${i}`, [start]: later } },
      })),
    ],
  });
  const query = () => page.request.get(`/api/tables/${f.table.id}/query`).then((response) => response.json());
  await f.command(
    "define_relation",
    {
      definition: { version: 1, id: relationId, name: "Blocked by", targetPageId: f.table.id, multiple: true },
    },
    (await query()).revision,
  );
  await f.command("save_view", {
    id: viewId,
    name: "Timeline plan",
    kind: "timeline",
    columnId: start,
    timeline: {
      endColumnId: end,
      zoom: "week",
      timeZone: "UTC",
      dependencyRelationId: relationId,
      dependencyShift: "overlap",
    },
  });
  await page.goto(`/?page=${f.table.id}`);
  await page.getByLabel("Saved table view").selectOption(viewId);
  const bar = page.getByRole("button", { name: /^Blocker:/ });
  const opened = page.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === `/api/tables/${f.table.id}/rows/${blockerId}/page` &&
      response.request().method() === "POST",
  );
  await bar.click();
  expect((await opened).ok()).toBe(true);

  const created = await page.request.post("/api/pages", {
    data: { kind: "document", title: "Linked timeline", spaceId: f.space.id },
  });
  expect(created.ok()).toBe(true);
  const host = (await created.json()).page;
  await page.goto(`/?page=${host.id}`);
  const editor = await editableDocument(page, host.id);
  await editor.click();
  await page.keyboard.type("/database");
  await page.getByText("Linked database", { exact: true }).last().click();
  const linked = page.locator(".editor-linked-table");
  await linked.getByLabel("Find a table").fill(f.table.title);
  await linked.getByRole("button", { name: f.table.title, exact: true }).click();
  await linked.getByLabel("Saved table view").selectOption(viewId);

  await linked.getByRole("button", { name: "Add dependency from Blocker" }).press("Enter");
  const picker = linked.getByLabel("Waiting row");
  await expect(picker).toBeFocused();
  await picker.selectOption(waitingId);
  await linked.getByRole("button", { name: "Add dependency", exact: true }).press("Enter");
  await expect(linked.getByRole("button", { name: "Waiting waits on Blocker" })).toHaveCount(1);
  await linked.getByRole("button", { name: "Load more rows" }).click();
  await expect(linked.getByRole("button", { name: "Filler 100", exact: true })).toHaveCount(1);
  await expect(linked.getByRole("button", { name: "Waiting waits on Blocker" })).toHaveCount(1);

  const linkedBar = linked.getByRole("button", { name: /^Blocker:/ });
  await linkedBar.scrollIntoViewIfNeeded();
  const rect = (await linkedBar.boundingBox())!;
  const x = rect.x + rect.width / 2;
  const y = rect.y + rect.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 32, y, { steps: 6 });
  await page.mouse.up();
  await expect(linked.getByText("Moved 1 waiting row too.")).toBeVisible();
  const dateOfWaiting = async () =>
    (await query()).rows.find((row: { id: string; cells: Record<string, string> }) => row.id === waitingId)?.cells[
      start
    ];
  await expect.poll(dateOfWaiting).toBe(pushed);
  await linked.getByRole("button", { name: "Undo", exact: true }).click();
  await expect.poll(dateOfWaiting).toBe(waiting);
  await linked.getByRole("button", { name: "Waiting waits on Blocker" }).click();
  await linked.getByRole("button", { name: "Remove dependency" }).click();
  await expect(linked.getByRole("button", { name: "Waiting waits on Blocker" })).toHaveCount(0);

  const connector = linked.getByRole("button", { name: "Add dependency from Blocker" });
  const waitingBar = linked.getByRole("button", { name: /^Waiting:/ });
  await waitingBar.scrollIntoViewIfNeeded();
  await connector.scrollIntoViewIfNeeded();
  const source = (await connector.boundingBox())!;
  const target = (await waitingBar.boundingBox())!;
  const fromX = source.x + source.width / 2;
  const fromY = source.y + source.height / 2;
  const toX = target.x + target.width / 2;
  const toY = target.y + target.height / 2;

  await page.mouse.move(fromX, fromY);
  await page.mouse.down();
  await page.mouse.move(toX, toY, { steps: 6 });
  await expect(linked.locator(".table-timeline-link.is-drawing")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(linked.locator(".table-timeline-link.is-drawing")).toHaveCount(0);
  await page.mouse.up();
  await expect(linked.getByRole("button", { name: "Waiting waits on Blocker" })).toHaveCount(0);

  await page.mouse.move(fromX, fromY);
  await page.mouse.down();
  await page.mouse.move(toX, toY, { steps: 6 });
  await page.mouse.up();
  await expect(linked.getByRole("button", { name: "Waiting waits on Blocker" })).toHaveCount(1);
  expect(await dateOfWaiting()).toBe(waiting);
});

test("Timeline touch opens the link picker without moving either bar", async ({ page }, testInfo) => {
  test.skip(!testInfo.project.use.hasTouch, "Requires touch input");
  const f = await migratedTable(page);
  const start = `${f.table.id}-timeline-start`;
  const today = new Date().toISOString().slice(0, 10);
  await f.command("create_column", { id: start, name: "Starts", type: "date" });
  const blockerId = `${f.table.id}-blocker`;
  const waitingId = `${f.table.id}-waiting`;
  await f.command("create_row", { id: blockerId, values: { [f.title]: "Blocker", [start]: today } });
  await f.command("create_row", { id: waitingId, values: { [f.title]: "Waiting", [start]: today } });
  const query = async () => (await page.request.get(`/api/tables/${f.table.id}/query`)).json();
  await f.command(
    "define_relation",
    { definition: { version: 1, id: "blocked", name: "Blocked by", targetPageId: f.table.id, multiple: true } },
    (await query()).revision,
  );
  await f.command("save_view", {
    id: "plan",
    name: "Timeline plan",
    kind: "timeline",
    columnId: start,
    timeline: { endColumnId: null, zoom: "week", dependencyRelationId: "blocked", dependencyShift: "overlap" },
  });
  await page.goto(`/?page=${f.table.id}`);
  await page.getByLabel("Saved table view").selectOption("plan");
  const connector = page.getByRole("button", { name: "Add dependency from Blocker" });
  await connector.tap();
  const picker = page.getByLabel("Waiting row");
  await expect(picker).toBeVisible();
  await picker.selectOption(waitingId);
  const linked = page.waitForResponse(
    (response) =>
      response.url().endsWith(`/api/tables/${f.table.id}/commands`) &&
      response.request().method() === "POST" &&
      response.request().postDataJSON().kind === "set_relation",
  );
  await page.getByRole("button", { name: "Add dependency", exact: true }).tap();
  expect((await linked).ok()).toBe(true);
  const result = await query();
  expect(result.rows.map((row: { cells: Record<string, string> }) => row.cells[start])).toEqual([today, today]);
  expect(result.relations.cells).toMatchObject([{ rowId: waitingId, rowIds: [blockerId] }]);
});

test("two browser writers converge on ordered cells and reload canonical data after reconnect", async ({
  page,
  browser,
}) => {
  test.setTimeout(90000);
  const f = await migratedTable(page);
  await f.command("create_row", { values: { [f.title]: "Initial", [f.amount]: 1 } });
  await page.goto(`/?page=${f.table.id}`);
  const baseURL = new URL(page.url()).origin;
  const inviteResponse = await page.request.post("/api/invites", { data: { role: "editor" } });
  expect(inviteResponse.ok()).toBe(true);
  const { invite } = await inviteResponse.json();
  const peerContext = await browser.newContext({ baseURL, extraHTTPHeaders: { origin: baseURL } });
  const peer = await peerContext.newPage();
  try {
    const signup = await peerContext.request.post("/api/invites/accept", {
      data: {
        token: invite.token,
        name: `Table editor ${crypto.randomUUID()}`,
        email: `table-${crypto.randomUUID()}@example.test`,
        password: "password123",
      },
    });
    expect(signup.ok()).toBe(true);
    await peer.goto("/");
    await completeEnrollment(peer);
    await expect(peer.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
    const owner = await (await page.request.get("/api/me")).json();
    const editorResponse = await peer.request.get("/api/me");
    expect(editorResponse.status()).toBe(200);
    const editor = await editorResponse.json();
    expect(editor.role).toBe("editor");
    expect(editor.user.id).not.toBe(owner.user.id);
    expect((await peer.request.get(`/api/pages/${f.table.id}`)).status()).toBe(200);
    const privateSpace = (
      await (
        await page.request.post("/api/spaces", {
          data: { name: `Private comparison ${crypto.randomUUID()}`, visibility: "private" },
        })
      ).json()
    ).space;
    const privatePage = (
      await (
        await page.request.post("/api/pages", {
          data: { kind: "document", title: "Private comparison", spaceId: privateSpace.id },
        })
      ).json()
    ).page;
    expect((await peer.request.get(`/api/pages/${privatePage.id}`)).status()).toBe(404);
    expect(
      (await (await peer.request.get("/api/spaces")).json()).spaces.some(
        (space: { id: string; visibility: string }) => space.id === f.table.spaceId && space.visibility === "workspace",
      ),
    ).toBe(true);
    await peer.goto(`/?page=${f.table.id}`);
    await expect(peer.getByLabel("Title", { exact: true })).toHaveValue("Initial");
    const title = page.getByLabel("Title", { exact: true });
    await title.fill("First writer");
    await title.press("Tab");
    await expect(peer.getByLabel("Title", { exact: true })).toHaveValue("First writer");
    const amount = peer.getByLabel("Amount", { exact: true });
    await amount.fill("42");
    await amount.press("Tab");
    await expect(page.getByLabel("Amount", { exact: true })).toHaveValue("42");
    await peer.getByLabel("Title", { exact: true }).fill("Second writer");
    await peer.getByLabel("Title", { exact: true }).press("Tab");
    await expect(title).toHaveValue("Second writer");
    await peerContext.setOffline(true);
    await title.fill("During reconnect");
    await title.press("Tab");
    await expect
      .poll(
        async () => (await (await page.request.get(`/api/tables/${f.table.id}/query`)).json()).rows[0].cells[f.title],
      )
      .toBe("During reconnect");
    await peerContext.setOffline(false);
    await expect(peer.getByLabel("Title", { exact: true })).toHaveValue("During reconnect", { timeout: 25000 });
    const query = await (await page.request.get(`/api/tables/${f.table.id}/query`)).json();
    expect(query.rows[0].cells[f.amount]).toBe(42);
    expect(query.projectedRevision).toBe(query.revision);
  } finally {
    await peerContext.close();
  }
});

test("reverted property drafts follow server updates while different formula edits retain conflicts", async ({
  page,
}) => {
  const f = await migratedTable(page);
  const formulaId = `${f.table.id}-formula`;
  await f.command("create_column", { id: formulaId, name: "Twice", type: "formula", source: "2" });
  const changeProperty = async (columnId: string, payload: Record<string, unknown>) => {
    const query = await (await page.request.get(`/api/tables/${f.table.id}/query`)).json();
    const column = query.columns.find((item: { id: string }) => item.id === columnId);
    await f.command("update_column", { columnId, revision: column.revision, ...payload });
  };
  await page.goto(`/?page=${f.table.id}`);
  await page.getByRole("button", { name: "Properties", exact: true }).click();

  const name = page.getByLabel("Name for Title", { exact: true });
  await name.fill("Temporary name");
  await name.fill("Title");
  await name.press("Tab");
  await changeProperty(f.title, { name: "Remote title" });
  await expect(page.getByLabel("Name for Remote title", { exact: true })).toHaveValue("Remote title");
  await expect(page.getByRole("button", { name: "Reload latest settings", exact: true })).toHaveCount(0);

  const source = page.getByLabel("Formula for Twice", { exact: true });
  await expect(source).toHaveValue("2");
  await source.fill("3");
  await source.fill("2");
  await changeProperty(formulaId, { source: "4" });
  await expect(source).toHaveValue("4");
  await expect(page.getByRole("button", { name: "Reload latest settings", exact: true })).toHaveCount(0);

  await source.fill("5");
  await changeProperty(formulaId, { source: "6" });
  await expect(page.getByRole("button", { name: "Reload latest settings", exact: true })).toBeVisible();
  await expect(source).toHaveValue("5");
  await page.getByRole("button", { name: "Update formula", exact: true }).click();
  await expect(page.getByRole("button", { name: "Reload latest settings", exact: true })).toBeVisible();
  const query = await (await page.request.get(`/api/tables/${f.table.id}/query`)).json();
  expect(query.columns.find((column: { id: string }) => column.id === formulaId).config.source).toBe("6");
  await page.getByRole("button", { name: "Reload latest settings", exact: true }).click();
  await expect(source).toHaveValue("6");
});
