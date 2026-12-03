import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { bombadilScenarios } from "../tests/tooling/test-impact.mjs";
import { abortable } from "./capacity-process.mjs";

const root = resolve(import.meta.dirname, "..");
const platform = `${process.platform}-${process.arch}`;
const executable = resolve(root, `node_modules/@antithesishq/bombadil/binaries/bombadil-${platform}`);
const reportsRoot = resolve(root, "coverage/bombadil");
const usage =
  "Usage: pnpm test:bombadil [--scenario documents|tables|tasks] [--time-limit 60s | --reproduce trace.bin [--replay-timeout 5m]]";
const maxTimerMs = 2_147_483_647;
const explorationGraceMs = 30_000;

function durationMs(value, flag, overhead = 0) {
  const duration = /^([1-9]\d*)([smhd])$/.exec(value);
  if (!duration) throw new Error(`${flag} must be a positive whole duration such as 60s or 5m.`);
  const milliseconds = Number(duration[1]) * { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }[duration[2]];
  if (milliseconds + overhead > maxTimerMs) throw new Error(`${flag} exceeds the maximum supported timeout.`);
  return milliseconds;
}

function parseOptions(argv) {
  const { values } = parseArgs({
    args: argv,
    options: {
      scenario: { type: "string", multiple: true },
      "time-limit": { type: "string" },
      reproduce: { type: "string" },
      "replay-timeout": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) return { help: true };
  const scenarios = [...new Set(values.scenario ?? bombadilScenarios)];
  for (const scenario of scenarios)
    if (!bombadilScenarios.includes(scenario)) throw new Error(`Unknown scenario ${scenario}.`);
  const replay =
    values.reproduce === undefined ? undefined : resolve(process.env.INIT_CWD ?? process.cwd(), values.reproduce);
  if (replay && (scenarios.length !== 1 || values["time-limit"] !== undefined))
    throw new Error("Replay needs one --scenario. Omit --time-limit.");
  if (replay && !statSync(replay, { throwIfNoEntry: false })?.isFile())
    throw new Error(`Replay needs an existing trace file: ${replay}`);
  if (!replay && values["replay-timeout"] !== undefined) throw new Error("--replay-timeout requires --reproduce.");
  const limit = values["time-limit"] ?? "60s";
  const timeoutMs = replay
    ? durationMs(values["replay-timeout"] ?? "5m", "--replay-timeout")
    : durationMs(limit, "--time-limit", explorationGraceMs) + explorationGraceMs;
  return { scenarios, replay, limit, timeoutMs };
}

async function main(argv) {
  let options;
  try {
    options = parseOptions(argv);
  } catch (error) {
    throw new Error(`${error.message}\n${usage}`, { cause: error });
  }
  if (options.help) {
    console.log(usage);
    return;
  }
  const { replay, limit, timeoutMs } = options;
  if (!["darwin-arm64", "linux-arm64", "linux-x64"].includes(platform)) {
    throw new Error("Bombadil 0.8.0 supports Apple silicon and Linux x64/arm64.");
  }
  const { chromium } = await import("@playwright/test");
  const chrome = process.env.CHROME || chromium.executablePath();
  if (!existsSync(chrome))
    throw new Error(
      "Install Chromium with pnpm exec playwright install chromium or set CHROME to a Chrome executable.",
    );

  const { withBombadilFixture } = await import("./bombadil-fixture.mjs");
  await mkdir(reportsRoot, { recursive: true });
  const output = await mkdtemp(resolve(reportsRoot, "run-"));
  const controller = new AbortController();
  const signal = controller.signal;
  const stop = () => controller.abort(new Error("Bombadil run interrupted."));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const results = [];
  try {
    const run = await runAndWriteBombadilReport({ ...options, output, signal, results }, (scenario, trace) => {
      const specification = resolve(root, `tests/bombadil/${scenario}.spec.ts`);
      return withBombadilFixture(scenario, signal, async ({ url, cookies, processes }) => {
        const args = [
          "browser",
          "test",
          "--headless",
          "--instrument-javascript",
          "inline",
          "--width",
          "1366",
          "--height",
          "900",
          "--output-path",
          trace,
          ...(replay ? ["--reproduce", replay] : ["--time-limit", limit, "--exit-on-violation"]),
          ...cookies.flatMap((cookie) => ["--cookie", cookie.replace(/;\s*(Max-Age|SameSite|Expires)=[^;]*/gi, "")]),
          url,
          specification,
        ];
        const browser = await processes.start(`bombadil_${scenario}`, executable, args, {
          cwd: root,
          env: { ...process.env, CHROME: chrome },
          stdio: ["ignore", "pipe", "pipe"],
        });
        return waitForBrowser(browser, {
          signal,
          timeoutMs,
          mode: replay ? "replay" : "exploration",
          redact: cookies.map((cookie) => cookie.split(";", 1)[0]),
        });
      });
    });
    process.exitCode = signal.aborted ? 1 : run.exitCode;
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    // A server that could not close may still keep the process alive.
    if (results.some(({ cleanupError }) => cleanupError)) setTimeout(() => process.exit(1), 1000).unref();
  }
}

export async function runAndWriteBombadilReport({ results = [], ...options }, runScenario, logger = console) {
  const reportPath = resolve(options.output, "results.json");
  let run;
  let failure;
  let reportError;
  try {
    run = await runBombadilScenarios({ ...options, results }, runScenario, logger);
  } catch (error) {
    failure = { error };
  } finally {
    try {
      await writeFile(reportPath, `${JSON.stringify(results, null, 2)}\n`);
    } catch (error) {
      reportError = error;
    }
  }
  if (failure && reportError) {
    const cause = failure.error;
    throw new AggregateError(
      [cause, reportError],
      `${cause?.message ?? String(cause)} Could not write Bombadil results: ${reportError.message}`,
      { cause },
    );
  }
  if (reportError) throw reportError;
  const location = `Bombadil results: ${reportPath}`;
  try {
    logger.log(location);
  } catch (error) {
    const original = failure?.error ?? error;
    throw new AggregateError(
      failure ? [failure.error, error] : [error],
      `${original?.message ?? String(original)}\n${location}`,
      { cause: error },
    );
  }
  if (failure) throw failure.error;
  return run;
}

export async function runBombadilScenarios(
  { scenarios, output, signal, replay, results = [], verifyTrace = verifyExploration },
  runScenario,
  logger = console,
) {
  let cleanupFailed = false;
  for (const scenario of scenarios) {
    if (cleanupFailed) {
      results.push({ scenario, code: 1, skipped: true, error: "Skipped after cleanup failure." });
      continue;
    }
    if (signal.aborted) break;
    const trace = resolve(output, `${scenario}.bin`);
    let attempt;
    try {
      attempt = await runScenario(scenario, trace);
    } catch (runError) {
      attempt = { runError };
    }
    const { outcome, runError, cleanupError } = attempt;
    const browserCode = outcome?.code;
    const hasTrace = existsSync(trace);
    const violation = browserCode === 2 && hasTrace;
    const passed = browserCode === 0 && !runError && !cleanupError && !signal.aborted;
    const result = { scenario, code: violation ? 2 : passed ? 0 : 1, trace };
    if (passed && !replay) {
      try {
        result.actions = verifyTrace(trace, scenario);
      } catch (error) {
        result.code = 1;
        result.error = error.message;
      }
    }
    if (runError) result.error = runError.message;
    if (signal.aborted && browserCode === 0 && !result.error)
      result.error = signal.reason?.message ?? String(signal.reason);
    if (cleanupError) {
      cleanupFailed = true;
      result.cleanupError = cleanupError.message;
    }
    if (outcome && (runError || cleanupError || signal.aborted)) result.browserCode = browserCode;
    results.push(result);

    if (result.error) logger.error(`${scenario}: ${result.error}`);
    if (outcome && browserCode !== 0)
      logger.error(`${scenario}: ${violation ? "property violation" : `runner error (${browserCode})`}.`);
    if (cleanupError) logger.error(`${scenario}: ${result.cleanupError}`);
    if (hasTrace) {
      if (browserCode !== 0 && browserCode !== 2) logger.error(`${scenario}: The trace may be incomplete.`);
      logger.log(`Replay with pnpm test:bombadil --scenario ${scenario} --reproduce ${JSON.stringify(trace)}`);
    }
  }
  const failed =
    signal.aborted || cleanupFailed || results.some(({ code, error }) => code === 1 || error !== undefined);
  return { results, cleanupFailed, exitCode: failed ? 1 : results.some(({ code }) => code === 2) ? 2 : 0 };
}

export async function waitForBrowser(browser, { signal, timeoutMs, mode, redact = [], drainMs = 2000 }) {
  const deadline = AbortSignal.timeout(timeoutMs);
  const running = AbortSignal.any([signal, deadline]);
  const { stdout, stderr } = browser.child;
  const output = createInterface({ input: stdout, crlfDelay: Infinity });
  const errors = createInterface({ input: stderr, crlfDelay: Infinity });
  const drained = Promise.all([forward(output, process.stdout, redact), forward(errors, process.stderr, redact)]);
  drained.catch(() => {});
  try {
    const outcome = await abortable(browser.exited, running).catch((error) => {
      if (error === deadline.reason)
        throw new Error(`Bombadil ${mode} timed out after ${timeoutMs / 1000}s.`, { cause: error });
      throw error;
    });
    const draining = AbortSignal.any([signal, AbortSignal.timeout(drainMs)]);
    try {
      await abortable(drained, draining);
    } catch (error) {
      if (!draining.aborted || !Object.is(error, draining.reason))
        return {
          outcome,
          runError: new Error(`Could not forward Bombadil output: ${error?.message ?? String(error)}`, {
            cause: error,
          }),
        };
    }
    return { outcome };
  } finally {
    output.close();
    errors.close();
    stdout.destroy();
    stderr.destroy();
  }
}

async function forward(lines, output, redact) {
  for await (const line of lines) {
    if (
      /^\d+:\d+\.\d+ Waiting$/.test(line) ||
      line === "Reproduce this test using:" ||
      /^\s+bombadil browser test .* --reproduce /.test(line)
    )
      continue;
    output.write(`${redact.reduce((value, cookie) => value.replaceAll(cookie, "[local session]"), line)}\n`);
  }
}

export function countExplorationActions(output, scenario) {
  const markers = {
    documents: ["editDocument"],
    tables: ["changeTableView", "searchTable"],
    tasks: ["changeTaskStatus"],
  };
  if (!Object.hasOwn(markers, scenario)) throw new Error(`Unknown scenario ${scenario}.`);
  const expected = markers[scenario];
  let actions = 0;
  for (const [index, line] of output.split("\n").entries()) {
    if (!line.trim()) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch (cause) {
      throw new Error(`Invalid JSON on line ${index + 1} of the decoded Bombadil trace.`, { cause });
    }
    if (expected.includes(event?.metadata?.action?.Custom?.name)) actions++;
  }
  if (!actions)
    throw new Error(
      "The trace contains no application action for this scenario. Inspect the trace or increase --time-limit.",
    );
  return actions;
}

function verifyExploration(trace, scenario) {
  const output = execFileSync(executable, ["trace", "--json", trace], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    killSignal: "SIGKILL",
  });
  return countExplorationActions(output, scenario);
}

if (import.meta.main)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
