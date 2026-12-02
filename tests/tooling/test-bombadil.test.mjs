import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import { test } from "node:test";
import { countExplorationActions, waitForBrowser } from "../../scripts/test-bombadil.mjs";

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
  "stops reading logs after the leader exits even when a descendant retains both pipes",
  { timeout: 8000 },
  async (t) => {
    const browser = subprocess(
      t,
      `
    const { spawn } = require("node:child_process");
    spawn(process.execPath, ["-e", "setTimeout(() => {}, 2500)"], {
      stdio: ["ignore", 1, 2],
    }).unref();
  `,
    );
    const outcome = await waitForBrowser(browser, {
      signal: new AbortController().signal,
      timeoutMs: 2000,
      mode: "exploration",
      drainMs: 50,
    });
    assert.equal(outcome.code, 0);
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
});
