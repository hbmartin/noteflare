import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { changedPaths, commandsFor, selectTests } from "../../scripts/test-changed.mjs";

const root = resolve(import.meta.dirname, "../..");
const noImports = async () => [];

await test("collects committed, staged, unstaged, untracked, deleted, and renamed paths", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-test-selection-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: temporary, stdio: "pipe" });
  const write = (path, contents) => writeFileSync(resolve(temporary, path), contents);
  git("init", "-b", "main");
  git("config", "user.email", "tests@example.test");
  git("config", "user.name", "Selector Test");
  write("old name.ts", "export const step = 1;\n");
  write("deleted.ts", "export const deleted = true;\n");
  write("modified.ts", "export const modified = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  git("checkout", "-b", "feature");
  write("committed.ts", "export const committed = 1;\n");
  git("add", "committed.ts");
  git("commit", "-m", "committed change");
  git("mv", "old name.ts", "new name.ts");
  rmSync(resolve(temporary, "deleted.ts"));
  write("modified.ts", "export const modified = 2;\n");
  write("untracked.ts", "export const staged = false;\n");
  assert.deepEqual(changedPaths(temporary, { staged: true }), ["new name.ts", "old name.ts"]);
  assert.deepEqual(changedPaths(temporary, { base: "main" }), [
    "committed.ts",
    "deleted.ts",
    "modified.ts",
    "new name.ts",
    "old name.ts",
    "untracked.ts",
  ]);
  assert.deepEqual(changedPaths(temporary, { paths: ["new name.ts", "deleted.ts", "new name.ts"] }), [
    "deleted.ts",
    "new name.ts",
  ]);
  assert.throws(() => changedPaths(temporary, { paths: ["../outside.ts"] }), /outside the checkout/);
});

await test("combines Vitest dependencies with explicit browser and Worker impacts", async () => {
  const findings = {
    unit: ["src/shared/tree-model.test.ts"],
    worker: [],
    property: ["tests/property/tree-model.test.ts"],
    mutation: ["src/shared/tree-model.test.ts"],
  };
  const selection = await selectTests(root, ["src/shared/tree-model.ts"], undefined, async (_, lane) => findings[lane]);
  assert.deepEqual(commandsFor("mutation", selection.get("mutation")), [
    ["test:mutation", "--mutate", "src/shared/tree-model.ts"],
  ]);
  assert.deepEqual(commandsFor("bombadil", selection.get("bombadil")), [["test:bombadil", "--scenario", "documents"]]);
  assert.deepEqual(commandsFor("property", selection.get("property")), [
    ["test:property", "tests/property/tree-model.test.ts"],
  ]);
  assert(selection.get("worker").targets.has("src/worker/document-changes.integration.test.ts"));
  assert(!selection.get("e2e").targets.has("tests/e2e/table-authority.spec.ts"));
});

await test("selects direct tests and fixture consumers and routes Playwright through the appropriate config", async () => {
  const selection = await selectTests(
    root,
    ["tests/e2e/held-browser-read.ts", "tests/e2e/phase4-offline-shell.spec.ts", "tests/e2e/diagnostics.spec.ts"],
    undefined,
    noImports,
  );
  assert.deepEqual(commandsFor("e2e", selection.get("e2e")), [
    [
      "test:e2e",
      "tests[/\\\\]e2e[/\\\\]linked-table-recovery\\.spec\\.ts$",
      "tests[/\\\\]e2e[/\\\\]reconnect-drafts\\.spec\\.ts$",
    ],
    ["test:e2e:production", "tests[/\\\\]e2e[/\\\\]phase4-offline-shell\\.spec\\.ts$"],
    ["test:e2e:diagnostics"],
  ]);
  for (const lane of ["unit", "worker", "property", "mutation", "bombadil"])
    assert.deepEqual(commandsFor(lane, selection.get(lane)), []);
});

await test("widens selection for migrations and unresolved runtime dependencies while skipping docs", async () => {
  const documentation = await selectTests(root, ["docs/README.md", "CONTRIBUTING.md"], undefined, () =>
    assert.fail("docs should not use Vitest"),
  );
  assert([...documentation].every(([lane, entry]) => commandsFor(lane, entry).length === 0));
  const migrations = await selectTests(root, ["migrations/deleted.sql"], undefined, noImports);
  assert([...migrations].every(([lane, entry]) => entry.all === ["worker", "e2e", "bombadil"].includes(lane)));
  const unknown = await selectTests(root, ["src/worker/removed.ts"], undefined, noImports);
  assert(unknown.get("worker").all && unknown.get("e2e").all && unknown.get("bombadil").all);
});

await test("uses a full requested suite if dependency discovery fails", async () => {
  const selection = await selectTests(root, ["src/shared/tree-model.ts"], ["property"], async () => {
    throw new Error("transformation failed");
  });
  assert.equal(selection.size, 1);
  assert.deepEqual(commandsFor("property", selection.get("property")), [["test:property"]]);
  assert([...selection.get("property").reasons][0].includes("transformation failed"));
});
