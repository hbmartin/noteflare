import { expect, test } from "@playwright/test";
import { openNavigation, signInOwner } from "./security-helpers";

test.use({ serviceWorkers: "block" });
test.setTimeout(90_000);

for (const kind of ["document", "diagram"] as const) {
  test(`${kind} keeps a newer title through a lost reply and waits for explicit Save`, async ({ page }) => {
    await signInOwner(page);
    const created = await page.request.post("/api/pages", { data: { kind, title: "Starting title" } });
    expect(created.ok()).toBe(true);
    const { page: original } = await created.json();
    const path = "/api/pages/" + original.id;
    const operations: string[] = [];
    const statuses: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route("**" + path + "/renames/*", async (route) => {
      statuses.push(route.request().url().split("/").at(-1)!);
      await route.continue();
    });
    await page.route("**" + path, async (route) => {
      if (route.request().method() !== "PATCH") return route.continue();
      operations.push(route.request().headers()["x-notes-operation-id"]!);
      if (operations.length > 1) return route.continue();
      const result = await route.fetch();
      expect(result.ok()).toBe(true);
      if (kind === "diagram") {
        const { receipt } = await result.json();
        const change = await page.request.patch(path, {
          data: { title: "Intervening edit", revision: receipt.committedRevision },
        });
        expect(change.ok()).toBe(true);
      }
      await held;
      await route.abort("failed");
    });
    await page.goto("/?page=" + original.id);
    const title = page.getByRole("textbox", { name: "Page title", exact: true });
    await expect(title).toBeEditable({ timeout: 30_000 });
    await title.fill("First edit");
    await title.press("Enter");
    await expect(page.getByText("Saving title…", { exact: true })).toBeVisible();
    await title.fill("Later edit");
    await title.press("Enter");
    const save = page.getByRole("button", { name: "Save title", exact: true });
    await expect(page.getByText(/Newer title unsaved/)).toBeVisible();
    await expect(save).toBeDisabled();
    if (kind === "diagram") await expect(page.locator(".react-flow")).toBeVisible();
    release();
    await expect(save).toBeEnabled({ timeout: 15_000 });
    await expect(
      page.getByText(kind === "diagram" ? /Current title.*Intervening edit/ : /Current title.*First edit/),
    ).toBeVisible();
    await expect(title).toHaveValue("Later edit");
    expect(operations).toHaveLength(1);
    expect(operations[0]).toBeTruthy();
    expect(statuses).toEqual(operations);
    await save.click();
    await expect(save).toHaveCount(0);
    await expect.poll(async () => (await (await page.request.get(path)).json()).page.title).toBe("Later edit");
    expect(operations).toHaveLength(2);
    expect(operations[1]).not.toBe(operations[0]);
  });
}

test("an unconfirmed rename offers comparison and protects later typing on navigation", async ({ page }) => {
  await signInOwner(page);
  const created = await page.request.post("/api/pages", { data: { kind: "document", title: "Original title" } });
  const { page: original } = await created.json();
  const path = "/api/pages/" + original.id;
  let writes = 0;
  await page.route("**" + path, async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    writes++;
    await route.abort();
  });
  await page.goto("/?page=" + original.id);
  const title = page.getByLabel("Page title", { exact: true });
  await expect(title).toBeEditable({ timeout: 30_000 });
  await title.fill("Unconfirmed edit");
  await title.press("Enter");
  await expect(page.getByText(/Couldn’t confirm save.*Original title/)).toBeVisible();
  await title.fill("Unsaved later text");
  await title.press("Enter");
  await page.getByRole("button", { name: "Check again", exact: true }).click();
  await page.getByRole("button", { name: "Keep editing", exact: true }).click();
  await expect(title).toHaveValue("Unsaved later text");
  await openNavigation(page);
  const home = page.getByRole("button", { name: "Home", exact: true });
  page.once("dialog", (dialog) => dialog.dismiss());
  await home.click();
  await expect(title).toHaveValue("Unsaved later text");
  page.once("dialog", (dialog) => dialog.accept());
  await home.click();
  await expect(page.getByRole("heading", { name: "Home", exact: true })).toBeVisible();
  expect(writes).toBe(1);
});
