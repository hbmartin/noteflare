import { expect, test } from "@playwright/test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { editableDocument, signInOwner } from "./security-helpers";

const output = process.env.NOTES_PERFORMANCE_REPORT_DIR!;

function median(samples: number[]) {
  return [...samples].sort((a, b) => a - b)[Math.floor(samples.length / 2)]!;
}

test("measures startup in five fresh browser contexts against a built workspace", async ({ page, browser }) => {
  await signInOwner(page);
  const address = page.url();
  const pageId = new URL(address).searchParams.get("page")!;
  const editor = await editableDocument(page, pageId);
  const text = "NoteFlare browser performance fixture";
  await editor.locator(".bn-inline-content").first().click();
  await page.keyboard.insertText(text);
  await expect(editor).toContainText(text);
  await expect.poll(async () => (await page.request.get(`/api/pages/${pageId}/content`)).text()).toContain(text);
  const storageState = await page.context().storageState();
  const samples = [];
  for (let run = 0; run < 5; run++) {
    const fresh = await browser.newContext({ storageState, viewport: { width: 1280, height: 800 } });
    try {
      const measurement = await fresh.newPage();
      await measurement.goto(address, { waitUntil: "commit" });
      // Read the clock in the frame where the editor is ready, so Playwright's retry delay isn't counted.
      const ready = await measurement.waitForFunction(
        ({ id, fixture }) => {
          if (new URL(location.href).searchParams.get("page") !== id) return false;
          const target = document.querySelector(`[data-document-page-id="${CSS.escape(id)}"] .notes-editor .bn-editor`);
          const loaded = target?.getAttribute("contenteditable") === "true" && target.textContent?.includes(fixture);
          return loaded ? performance.now() : false;
        },
        { id: pageId, fixture: text },
        { polling: "raf", timeout: 25_000 },
      );
      samples.push((await ready.jsonValue()) as number); // waitForFunction resolves only with a truthy result
    } finally {
      await fresh.close();
    }
  }
  const startup = {
    browser: browser.version(),
    viewport: { width: 1280, height: 800 },
    samplesMs: samples,
    medianMs: median(samples),
  };
  writeFileSync(join(output, "startup.json"), JSON.stringify(startup, null, 2) + "\n");
});

type EditorSample = {
  count: number;
  mode: string;
  firstPaintMs: number;
  editPaintMs: number;
  totalBlocks: number;
  docUnchangedByPreviews: boolean;
};

test("measures alternating eager and deferred editor renders", async ({ page }) => {
  await page.goto("http://127.0.0.1:4174/tests/diagnostics/editor-performance.html");
  const samples = await page.evaluate(async () => {
    const path = "/tests/e2e/fixtures/editor-render-benchmark.mjs";
    const { renderBenchmark } = (await import(path)) as {
      renderBenchmark: (count: number, eager: boolean) => Promise<EditorSample>;
    };
    await renderBenchmark(100, false);
    await renderBenchmark(100, true);
    const runs: EditorSample[] = [];
    for (const count of [1000, 5000, 10000]) {
      for (let repeat = 0; repeat < 3; repeat++) {
        for (const eager of repeat % 2 ? [false, true] : [true, false]) runs.push(await renderBenchmark(count, eager));
      }
    }
    return runs;
  });
  for (const sample of samples) {
    expect(sample.totalBlocks).toBe(sample.count);
    expect(sample.docUnchangedByPreviews).toBe(true);
  }
  const medians = [1000, 5000, 10000].flatMap((count) =>
    ["eager", "deferred"].map((mode) => {
      const group = samples.filter((sample) => sample.count === count && sample.mode === mode);
      return {
        count,
        mode,
        firstPaintMs: median(group.map((sample) => sample.firstPaintMs)),
        editPaintMs: median(group.map((sample) => sample.editPaintMs)),
      };
    }),
  );
  writeFileSync(join(output, "editor.json"), JSON.stringify({ samples, medians }, null, 2) + "\n");
});
