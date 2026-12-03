import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { closeBombadilFixture } from "../../scripts/bombadil-fixture.mjs";
import {
  countExplorationActions,
  runAndWriteBombadilReport,
  runBombadilScenarios,
  waitForBrowser,
} from "../../scripts/test-bombadil.mjs";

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
    const attempt = await waitForBrowser(browser, {
      signal: new AbortController().signal,
      timeoutMs: 25,
      mode: "exploration",
      drainMs: 75,
    });
    assert.deepEqual(attempt, { outcome: { code: 2, signal: null } });
    assert(browser.child.stdout.destroyed && browser.child.stderr.destroyed);
  },
);

await test(
  "drains real pipes while a descendant remains connected after the leader exits",
  { timeout: 8000 },
  async (t) => {
    const server = createServer();
    let socket;
    server.once("connection", (peer) => {
      socket = peer;
    });
    t.after(async () => {
      socket?.destroy();
      if (server.listening) await new Promise((done) => server.close(done));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");

    // This separate connection lets the test stop the holder after its parent has exited.
    const holder = `
    const socket = require("node:net").connect(${server.address().port}, "127.0.0.1");
    socket.once("connect", () => process.send("ready"));
    socket.once("close", () => process.exit(0));
    socket.on("error", () => process.exit(1));
    setTimeout(() => process.exit(1), 5000).unref();
  `;
    const connected = once(server, "connection", { signal: AbortSignal.timeout(3000) });
    const browser = subprocess(
      t,
      `
    const child = require("node:child_process").spawn(process.execPath, ["-e", ${JSON.stringify(holder)}], {
      stdio: ["ignore", 1, 2, "ipc"],
    });
    child.once("message", () => process.exit(2));
    child.once("exit", () => process.exit(1));
  `,
    );
    const [peer] = await connected;
    assert.deepEqual(
      await waitForBrowser(browser, {
        signal: new AbortController().signal,
        timeoutMs: 3000,
        mode: "exploration",
        drainMs: 50,
      }),
      { outcome: { code: 2, signal: null } },
    );
    assert(browser.child.stdout.destroyed && browser.child.stderr.destroyed);
    assert.equal(peer.destroyed, false);
    const released = once(peer, "close", { signal: AbortSignal.timeout(1000) });
    peer.end();
    await released;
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

await test("preserves a known violation and replay command when interrupted during log draining", async (t) => {
  const output = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-interrupted-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const controller = new AbortController();
  const browser = {
    child: { stdout: new PassThrough(), stderr: new PassThrough() },
    exited: Promise.resolve({ code: 2, signal: null }),
  };
  const messages = [];
  const report = await runBombadilScenarios(
    { scenarios: ["tables", "tasks"], output, signal: controller.signal },
    async (scenario, trace) => {
      assert.equal(scenario, "tables");
      writeFileSync(trace, "trace");
      setImmediate(() => controller.abort(new Error("Bombadil run interrupted.")));
      return waitForBrowser(browser, {
        signal: controller.signal,
        timeoutMs: 1000,
        mode: "exploration",
      });
    },
    { log: (message) => messages.push(message), error: () => {} },
  );
  const trace = resolve(output, "tables.bin");
  assert.equal(report.exitCode, 1);
  assert.deepEqual(report.results, [{ scenario: "tables", code: 2, browserCode: 2, trace }]);
  assert.deepEqual(messages, [`Replay with pnpm test:bombadil --scenario tables --reproduce ${JSON.stringify(trace)}`]);
  assert(browser.child.stdout.destroyed && browser.child.stderr.destroyed);
});

await test("keeps browser status and replay hints when post-exit log forwarding fails", async (t) => {
  const output = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-forwarding-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const trace = resolve(output, "tables.bin");
  const cases = [
    [0, new Error("log stream failed"), "log stream failed"],
    [2, new Error("log stream failed"), "log stream failed"],
    [0, "stream closed", "stream closed"],
    [0, null, "null"],
    [0, undefined, "undefined"],
  ];
  for (const [code, failure, detail] of cases) {
    const message = `Could not forward Bombadil output: ${detail}`;
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    const errors = [];
    const logs = [];
    const report = await runBombadilScenarios(
      { scenarios: ["tables"], output, signal, replay: true },
      async (_, traceFile) => {
        writeFileSync(traceFile, "trace already written");
        setImmediate(() => stdout.emit("error", failure));
        return waitForBrowser(
          { child: { stdout, stderr }, exited: Promise.resolve({ code, signal: null }) },
          { signal, timeoutMs: 1000, mode: "replay" },
        );
      },
      { log: (line) => logs.push(line), error: (line) => errors.push(line) },
    );
    assert.deepEqual(report.results, [
      { scenario: "tables", code: code === 2 ? 2 : 1, trace, error: message, browserCode: code },
    ]);
    assert.equal(report.exitCode, 1);
    assert.deepEqual(
      errors,
      code === 2 ? [`tables: ${message}`, "tables: property violation."] : [`tables: ${message}`],
    );
    assert.deepEqual(logs, [`Replay with pnpm test:bombadil --scenario tables --reproduce ${JSON.stringify(trace)}`]);
    assert(stdout.destroyed && stderr.destroyed);
  }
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
    async (_, cleanTrace) => {
      writeFileSync(cleanTrace, "trace from this run");
      return { outcome: { code: 2, signal: null } };
    },
    logger,
  );
  assert.equal(clean.exitCode, 2);
  assert.equal(clean.cleanupFailed, false);
});

await test("offers a replay command for a trace after timeout with either cleanup outcome", async (t) => {
  const output = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-timeout-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const timeout = new Error("Bombadil exploration timed out.");
  const cleanupError = new Error("Could not verify cleanup.");
  for (const cleanupFailed of [false, true]) {
    const messages = [];
    const warnings = [];
    const report = await runBombadilScenarios(
      { scenarios: ["tables"], output, signal: new AbortController().signal },
      async (_, trace) => {
        writeFileSync(trace, "trace");
        if (cleanupFailed) return { runError: timeout, cleanupError };
        throw timeout;
      },
      { log: (message) => messages.push(message), error: (message) => warnings.push(message) },
    );
    const trace = resolve(output, "tables.bin");
    assert.deepEqual(report.results, [
      {
        scenario: "tables",
        code: 1,
        trace,
        error: timeout.message,
        ...(cleanupFailed ? { cleanupError: cleanupError.message } : {}),
      },
    ]);
    assert.equal(report.exitCode, 1);
    assert.deepEqual(messages, [
      `Replay with pnpm test:bombadil --scenario tables --reproduce ${JSON.stringify(trace)}`,
    ]);
    assert(warnings.includes("tables: The trace may be incomplete."));
  }
});

await test("writes partial results when an unexpected reporting error escapes the loop", async (t) => {
  const output = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-partial-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  const announcements = [];
  await assert.rejects(
    runAndWriteBombadilReport(
      { scenarios: ["tables", "documents"], output, replay: true, signal: new AbortController().signal },
      async (scenario) => {
        if (scenario === "documents") throw new Error("Fixture failed.");
        return { outcome: { code: 0, signal: null } };
      },
      {
        log: (message) => announcements.push(message),
        error: () => {
          throw new Error("Output sink failed.");
        },
      },
    ),
    /Output sink failed/,
  );
  const reportPath = resolve(output, "results.json");
  assert.deepEqual(announcements, [`Bombadil results: ${reportPath}`]);
  assert.deepEqual(JSON.parse(readFileSync(reportPath, "utf8")), [
    { scenario: "tables", code: 0, trace: resolve(output, "tables.bin") },
    { scenario: "documents", code: 1, trace: resolve(output, "documents.bin"), error: "Fixture failed." },
  ]);
});

await test("only warns about incomplete traces when capture failed", async (t) => {
  const output = mkdtempSync(resolve(tmpdir(), "noteflare-bombadil-capture-"));
  t.after(() => rmSync(output, { recursive: true, force: true }));
  for (const mode of ["cleanup", "interrupted", "no actions", "failed exit", "signaled exit"]) {
    const controller = new AbortController();
    const messages = [];
    const warnings = [];
    const report = await runBombadilScenarios(
      {
        output,
        scenarios: ["tables"],
        signal: controller.signal,
        verifyTrace: () => {
          throw new Error("The trace contains no application action.");
        },
      },
      async (_, trace) => {
        writeFileSync(trace, "trace");
        if (mode === "interrupted") controller.abort(new Error("Interrupted after exit."));
        if (mode === "failed exit") return { outcome: { code: 1, signal: null } };
        if (mode === "signaled exit") return { outcome: { code: null, signal: "SIGTERM" } };
        const cleanupError = mode === "cleanup" ? new Error("Fixture cleanup failed.") : undefined;
        return { outcome: { code: 0, signal: null }, cleanupError };
      },
      { log: (message) => messages.push(message), error: (message) => warnings.push(message) },
    );
    assert.equal(report.exitCode, 1, mode);
    assert.equal(warnings.includes("tables: The trace may be incomplete."), mode.endsWith("exit"), mode);
    if (mode === "no actions") assert.deepEqual(warnings, ["tables: The trace contains no application action."]);
    assert.match(messages[0], /Replay with pnpm test:bombadil/);
  }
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
  await assert.rejects(closeBombadilFixture(directory, { stopAll: async () => false }, server), {
    message: [
      "Bombadil fixture cleanup failed:",
      "Could not verify Bombadil process cleanup.",
      "Worker shutdown failed: Worker did not close",
      `Fixture directory may remain at ${directory}.`,
    ].join("\n"),
  });
  const probeError = new Error("Process probe unavailable");
  await assert.rejects(
    closeBombadilFixture(
      directory,
      {
        stopAll: async () => {
          throw probeError;
        },
      },
      server,
    ),
    (error) => {
      assert.match(error.message, /Process probe unavailable/);
      assert.match(error.message, /Worker did not close/);
      assert(error.message.includes(directory));
      assert.equal(error.cause.errors[0].cause, probeError);
      return true;
    },
  );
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
