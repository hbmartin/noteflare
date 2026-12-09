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
  await expect(linked.getByRole("button", { name: "Add dependency from Blocker" })).toBeFocused();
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
  await connector.press("Enter");
  const earlier = linked.getByRole("button", { name: "Earlier" });
  await earlier.focus();
  await page.keyboard.press("Escape");
  await expect(picker).toBeVisible();
  await expect(earlier).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(picker).toBeHidden();
  await expect(earlier).toBeFocused();

  const restoredRange = page.waitForResponse(
    (response) => response.ok() && new URL(response.url()).searchParams.get("anchor") === baseline,
  );
  await linked.getByRole("button", { name: "Today" }).click();
  await restoredRange;
  await expect(connector).not.toHaveClass(/is-in-label/);
  await connector.scrollIntoViewIfNeeded();
  const current = (await connector.boundingBox())!;
  await page.mouse.move(current.x + current.width / 2, current.y + current.height / 2);
  await page.mouse.down();
  await page.mouse.move(current.x + current.width / 2 + 12, current.y + current.height / 2);
  await expect(linked.locator(".is-drawing")).toHaveCount(1);
  await f.command("update_cells", { rowId: blockerId, values: { [start]: day(41), [end]: day(41) } });
  try {
    await expect(connector).toHaveClass(/is-in-label/);
    await expect(linked.locator(".is-drawing")).toHaveCount(0);
  } finally {
    await page.mouse.up();
  }
});

async function timelineDropFixture(page: Page, extraRows = 0) {
  const f = await migratedTable(page);
  const start = `${f.table.id}-start`;
  const viewId = "timeline-drop";
  const relationId = "blocked";
  const today = new Date().toISOString().slice(0, 10);
  await f.command("create_column", { id: start, name: "Starts", type: "date" });
  await f.command("bulk", {
    commands: [
      "Picker",
      "Source",
      "Target",
      "Later 1",
      "Later 2",
      "Later 3",
      ...Array.from({ length: extraRows }, (_, index) => `Filler ${index}`),
    ].map((name, index) => ({
      kind: "create_row",
      payload: { id: `${f.table.id}-row-${index}`, values: { [f.title]: name, [start]: today } },
    })),
  });
  const revision = await page.request.get(`/api/tables/${f.table.id}/query`).then((response) => response.json());
  await f.command(
    "define_relation",
    { definition: { version: 1, id: relationId, name: "Blocked by", targetPageId: f.table.id, multiple: true } },
    revision.revision,
  );
  await f.command("save_view", {
    id: viewId,
    name: "Timeline drop",
    kind: "timeline",
    columnId: start,
    timeline: {
      endColumnId: null,
      zoom: "week",
      timeZone: "UTC",
      dependencyRelationId: relationId,
      dependencyShift: "overlap",
    },
  });
  await page.goto(`/?page=${f.table.id}`);
  await page.getByLabel("Saved table view").selectOption(viewId);
  const picker = page.getByLabel("Waiting row");
  const connector = page.getByRole("button", { name: "Add dependency from Source" });
  const target = page.getByRole("button", { name: /^Target:/ });
  const draw = page.locator(".table-timeline-link.is-drawing");
  const targetId = `${f.table.id}-row-2`;
  const relationWrites: string[] = [];
  page.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname === `/api/tables/${f.table.id}/commands` &&
      request.postDataJSON()?.kind === "set_relation"
    )
      relationWrites.push(request.postDataJSON().payload.rowId);
  });
  const rowAt = (point: { x: number; y: number }) =>
    page.evaluate(
      ({ x, y }) => document.elementFromPoint(x, y)?.closest("[data-timeline-row]")?.getAttribute("data-timeline-row"),
      point,
    );
  const dragToTarget = async (nearTop = false) => {
    await connector.scrollIntoViewIfNeeded();
    const from = (await connector.boundingBox())!;
    const to = (await target.boundingBox())!;
    const point = { x: to.x + to.width / 2, y: to.y + (nearTop ? 2 : to.height / 2) };
    expect(await rowAt(point)).toBe(targetId);
    await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
    await page.mouse.down();
    await page.mouse.move(point.x, point.y, { steps: 6 });
    await expect(draw).toHaveCount(1);
    return point;
  };
  return { ...f, picker, connector, draw, targetId, relationWrites, rowAt, dragToTarget };
}

for (const withPicker of [true, false])
  test(`Timeline ignores a stationary dependency drop when ${withPicker ? "the picker row" : "a row above"} is deleted`, async ({
    page,
  }, testInfo) => {
    test.skip(testInfo.project.use.hasTouch === true, "Requires desktop mouse input");
    const { table, command, picker, draw, targetId, relationWrites, rowAt, dragToTarget } =
      await timelineDropFixture(page);
    if (withPicker) await page.getByRole("button", { name: "Add dependency from Picker" }).press("Enter");
    await expect(picker).toHaveCount(Number(withPicker));
    const point = await dragToTarget();
    try {
      await command("delete_row", { rowId: `${table.id}-row-0` });
      await expect(page.getByRole("button", { name: /^Picker:/ })).toHaveCount(0);
      await expect(picker).toHaveCount(0);
      const shiftedRow = await rowAt(point);
      expect(shiftedRow).toBeTruthy();
      expect(shiftedRow).not.toBe(targetId);
      await expect(draw).toHaveCount(0);
    } finally {
      await page.mouse.up();
    }
    await expect(picker).toHaveCount(0);

    await dragToTarget();
    await page.mouse.up();
    await expect(page.getByRole("button", { name: "Target waits on Source" })).toBeVisible();
    expect(relationWrites).toEqual([targetId]);
  });

test("Timeline restores the dependency preview when the picker closes mid-drag", async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.hasTouch === true, "Requires desktop mouse input");
  const { picker, connector, draw, targetId, relationWrites, rowAt, dragToTarget } = await timelineDropFixture(page);
  const point = await dragToTarget(true);
  try {
    await connector.press("Enter");
    await expect(picker).toBeFocused();
    expect(await rowAt(point)).not.toBe(targetId);
    await expect(draw).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(picker).toHaveCount(0);
    expect(await rowAt(point)).toBe(targetId);
    await expect(draw).toHaveCount(1);
  } finally {
    await page.mouse.up();
  }
  await expect(page.getByRole("button", { name: "Target waits on Source" })).toBeVisible();
  expect(relationWrites).toEqual([targetId]);
});

test("Timeline restores the dependency preview when scrolling returns the aimed row", async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.hasTouch === true, "Requires desktop mouse input");
  const { table, draw, targetId, relationWrites, rowAt, dragToTarget } = await timelineDropFixture(page, 20);
  const scroller = page.locator(".table-timeline-scroll");
  const row = page.locator(`[data-timeline-row="${targetId}"]`);
  const point = await dragToTarget();
  try {
    const before = await scroller.evaluate((element) => element.scrollTop);
    const height = (await row.boundingBox())!.height;
    await scroller.evaluate((element, offset) => (element.scrollTop = offset), before + height);
    await expect.poll(() => rowAt(point)).toBe(`${table.id}-row-3`);
    await expect(draw).toHaveCount(0);
    await scroller.evaluate((element, offset) => (element.scrollTop = offset), before);
    await expect.poll(() => rowAt(point)).toBe(targetId);
    await expect(draw).toHaveCount(1);
  } finally {
    await page.mouse.up();
  }
  await expect(page.getByRole("button", { name: "Target waits on Source" })).toBeVisible();
  expect(relationWrites).toEqual([targetId]);
});

test("Timeline keeps compact drags and date navigation usable", async ({ page }, testInfo) => {
  test.skip(testInfo.project.use.hasTouch === true, "Requires desktop mouse input");
  const f = await migratedTable(page);
  const start = `${f.table.id}-start`,
    end = `${f.table.id}-end`;
  const rowId = `${f.table.id}-compact`,
    removedId = `${f.table.id}-removed`;
  const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
  const initial = day(0),
    tomorrow = day(1);
  await f.command("create_column", { id: start, name: "Start", type: "date" });
  await f.command("create_column", { id: end, name: "End", type: "date" });
  await f.command("create_row", { id: rowId, values: { [f.title]: "Compact", [start]: initial, [end]: initial } });
  await f.command("create_row", { id: removedId, values: { [f.title]: "Removed", [start]: tomorrow } });
  await f.command("save_view", {
    id: "compact",
    name: "Compact",
    kind: "timeline",
    columnId: start,
    timeline: { endColumnId: end, zoom: "month", timeZone: "UTC" },
  });
  await page.goto(`/?page=${f.table.id}`);
  await page.getByLabel("Saved table view").selectOption("compact");
  const bar = page.getByRole("button", { name: /^Compact:/ });
  const holder = bar.locator("..");
  const dates = async () => {
    const response = await page.request.get(`/api/tables/${f.table.id}/query`);
    const result = (await response.json()) as { rows: Array<{ id: string; cells: Record<string, string> }> };
    const cells = result.rows.find((row) => row.id === rowId)!.cells;
    return [cells[start], cells[end]];
  };
  for (const edge of ["start", "end"] as const) {
    const handle = holder.locator(`.table-timeline-handle.is-${edge}`);
    await handle.scrollIntoViewIfNeeded();
    const bounds = (await handle.boundingBox())!;
    const direction = edge === "start" ? -1 : 1;
    const x = bounds.x + (direction < 0 ? 1 : bounds.width - 1);
    const y = bounds.y + bounds.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + direction * 2.75, y);
    await page.mouse.move(x + direction * 12, y);
    await page.mouse.up();
    await expect.poll(dates).toEqual([day(-1), edge === "start" ? initial : tomorrow]);
  }

  await f.command("update_cells", { rowId, values: { [start]: initial, [end]: initial } });
  await expect(holder).toHaveClass(/is-compact/);
  const removed = page.getByRole("button", { name: /^Removed:/ });
  await removed.scrollIntoViewIfNeeded();
  const source = (await removed.boundingBox())!;
  await page.mouse.move(source.x + source.width / 2, source.y + source.height / 2);
  await page.mouse.down();
  await page.mouse.move(source.x + source.width / 2 + 12, source.y + source.height / 2);
  await expect(removed.locator("..")).toHaveClass(/is-moving/);
  try {
    await f.command("delete_row", { rowId: removedId });
    await expect(removed).toHaveCount(0);
  } finally {
    await page.mouse.move(5, 5);
    await page.mouse.up();
  }

  let completeSave!: () => void;
  const save = new Promise<void>((resolve) => (completeSave = resolve));
  const commands = `**/api/tables/${f.table.id}/commands`;
  await page.route(commands, async (route) => {
    await save;
    await route.continue();
  });
  const details = `**/api/tables/${f.table.id}/rows/${rowId}/page`;
  await page.route(details, (route) => route.fulfill({ status: 503, json: { error: "Deferred row open" } }));
  await bar.scrollIntoViewIfNeeded();
  const barBounds = (await bar.boundingBox())!;
  const x = barBounds.x + barBounds.width / 2,
    y = barBounds.y + barBounds.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 12, y);
  await page.mouse.up();
  try {
    const opened = page.waitForRequest((request) => request.url().endsWith(`/rows/${rowId}/page`));
    await bar.click();
    await opened;
  } finally {
    completeSave();
  }
  await expect.poll(dates).toEqual([tomorrow, tomorrow]);
  await page.unroute(commands);

  let releaseFirstPage!: () => void;
  const firstPage = new Promise<void>((resolve) => (releaseFirstPage = resolve));
  const queryPattern = `**/api/tables/${f.table.id}/query?**`;
  await page.route(queryPattern, async (route) => {
    if (new URL(route.request().url()).searchParams.get("anchor") === day(92)) await firstPage;
    await route.continue().catch(() => {});
  });
  const responseFor = (anchor: string) =>
    page.waitForResponse((response) => response.ok() && new URL(response.url()).searchParams.get("anchor") === anchor);
  const later = page.getByRole("button", { name: "Later" });
  const twice = responseFor(day(184));
  try {
    await later.click();
    await later.click();
    await twice;
  } finally {
    releaseFirstPage();
  }
  await page.clock.setFixedTime(new Date(`${tomorrow}T12:00:00Z`));
  const today = page.getByRole("button", { name: "Today" });
  for (let click = 0; click < 2; click++) {
    const response = responseFor(tomorrow);
    await today.click();
    await response;
  }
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
