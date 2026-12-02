import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { closeBombadilFixture } from "../../scripts/bombadil-fixture.mjs";
import { countExplorationActions, runBombadilScenarios, waitForBrowser } from "../../scripts/test-bombadil.mjs";

const root = resolve(import.meta.dirname, "../..");

function subprocess(t, script) {
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = once(child, "exit").then(([code, signal]) => ({ code, signal }));
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill();
    await exited;
  });
  return { child, exited };
}

await test(
  "preserves a property violation when open pipes outlast the browser deadline",
  { timeout: 8000 },
  async (t) => {
    const browser = {
      child: { stdout: new PassThrough(), stderr: new PassThrough() },
      exited: Promise.resolve({ code: 2, signal: null }),
    };
    // The in-memory pipes do not keep the event loop alive for AbortSignal.timeout.
    const keepAlive = setTimeout(() => {}, 1000);
    t.after(() => clearTimeout(keepAlive));
    const outcome = await waitForBrowser(browser, {
      signal: new AbortController().signal,
      timeoutMs: 25,
      mode: "exploration",
      drainMs: 75,
    });
    assert.deepEqual(outcome, { code: 2, signal: null });
    assert(browser.child.stdout.destroyed && browser.child.stderr.destroyed);
  },
);

await test("bounds a replay when the leader never exits", { timeout: 8000 }, async (t) => {
  const browser = subprocess(t, "setInterval(() => {}, 1000)");
  await assert.rejects(
    waitForBrowser(browser, {
      signal: new AbortController().signal,
      timeoutMs: 100,
      mode: "replay",
    }),
    /Bombadil replay timed out/,
  );
  assert(browser.child.stdout.destroyed && browser.child.stderr.destroyed);
});

await test("reports a violation and replay hint even when cleanup prevents later scenarios", async (t) => {
  const output = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-report-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const options = { scenarios: ["documents", "tables", "tasks"], output, signal: new AbortController().signal };
  const messages = [];
  const warnings = [];
  const logger = { log: (message) => messages.push(message), error: (message) => warnings.push(message) };
  const started = [];
  const cleanupError = new Error("Fixture directory may remain at /tmp/bombadil-example.");
  const report = await runBombadilScenarios(
    options,
    async (scenario, trace) => {
      started.push(scenario);
      writeFileSync(trace, "");
      return { outcome: { code: 2, signal: null }, cleanupError };
    },
    logger,
  );
  const trace = resolve(output, "documents.bin");
  assert.deepEqual(started, ["documents"]);
  assert.deepEqual(report, {
    exitCode: 1,
    cleanupFailed: true,
    results: [
      { scenario: "documents", code: 2, trace, browserCode: 2, cleanupError: cleanupError.message },
      { scenario: "tables", code: 1, skipped: true, error: "Skipped after cleanup failure." },
      { scenario: "tasks", code: 1, skipped: true, error: "Skipped after cleanup failure." },
    ],
  });
  assert.deepEqual(messages, [
    `Replay with pnpm test:bombadil --scenario documents --reproduce ${JSON.stringify(trace)}`,
  ]);
  assert.deepEqual(warnings, ["documents: property violation.", `documents: ${cleanupError.message}`]);

  const clean = await runBombadilScenarios(
    { ...options, scenarios: ["documents"] },
    async () => ({
      outcome: { code: 2, signal: null },
    }),
    logger,
  );
  assert.equal(clean.exitCode, 2);
  assert.equal(clean.cleanupFailed, false);
});

await test("preserves a successful browser exit or a run error alongside a cleanup failure", async (t) => {
  const output = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-cleanup-report-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const options = { scenarios: ["tables"], output, signal: new AbortController().signal };
  const logger = { log: () => {}, error: () => {} };
  const cleanupError = new Error("Worker shutdown could not be verified");
  const trace = resolve(output, "tables.bin");
  const passed = await runBombadilScenarios(
    options,
    async () => ({
      outcome: { code: 0, signal: null },
      cleanupError,
    }),
    logger,
  );
  assert.deepEqual(passed.results, [
    { scenario: "tables", code: 1, trace, browserCode: 0, cleanupError: cleanupError.message },
  ]);
  const failed = await runBombadilScenarios(
    options,
    async () => ({
      runError: new Error("Fixture startup failed"),
      cleanupError,
    }),
    logger,
  );
  assert.deepEqual(failed.results, [
    { scenario: "tables", code: 1, trace, error: "Fixture startup failed", cleanupError: cleanupError.message },
  ]);
});

await test("reports the retained fixture directory when shutdown is unverified", async (t) => {
  const directory = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-fixture-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = resolve(directory, "state");
  writeFileSync(state, "fixture state");
  await assert.rejects(closeBombadilFixture(directory, { stopAll: async () => false }), (error) => {
    assert.match(error.message, /Could not verify Bombadil process cleanup/);
    assert(error.message.includes(directory));
    return true;
  });
  const server = Promise.resolve({
    close: async () => {
      throw new Error("Worker did not close");
    },
  });
  await assert.rejects(closeBombadilFixture(directory, { stopAll: async () => true }, server), (error) => {
    assert.match(error.message, /Worker did not close/);
    assert(error.message.includes(directory));
    return true;
  });
  assert(existsSync(state));
  await closeBombadilFixture(directory, { stopAll: async () => true });
  assert(!existsSync(directory));
});

await test("prints usage for bad flags and resolves replay paths from the invocation directory", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-replay-cli-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  writeFileSync(resolve(temporary, "table trace.bin"), "");
  const run = (...args) => {
    const result = spawnSync(process.execPath, ["scripts/test-bombadil.mjs", ...args], {
      cwd: root,
      env: { ...process.env, INIT_CWD: temporary },
      encoding: "utf8",
      timeout: 10_000,
    });
    assert.ifError(result.error);
    return result;
  };
  const typo = run("--scenaro", "tables");
  assert.equal(typo.status, 1);
  assert.match(typo.stderr, /Unknown option.*--scenaro/);
  assert.match(typo.stderr, /Usage: pnpm test:bombadil/);
  assert.doesNotMatch(typo.stderr, /node:internal/);

  const invalidTimeout = run("--scenario", "tables", "--reproduce", "table trace.bin", "--replay-timeout", "0s");
  assert.equal(invalidTimeout.status, 1);
  assert.match(invalidTimeout.stderr, /--replay-timeout must be a positive whole duration/);
});

await test("distinguishes a trace with no actions from invalid decoder output", () => {
  assert.throws(() => countExplorationActions(" \n\n", "tables"), /contains no application action/);
  assert.throws(() => countExplorationActions("{}\n{bad", "tables"), /Invalid JSON on line 2/);
  const action = JSON.stringify({ metadata: { action: { Custom: { name: "changeTableView" } } } });
  assert.equal(countExplorationActions(`{}\r\n\n${action}\r\n`, "tables"), 1);
  assert.throws(() => countExplorationActions(action, "constructor"), /Unknown scenario constructor/);
});
