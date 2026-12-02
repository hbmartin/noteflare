import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { chromium } from "@playwright/test";
import { bombadilScenarios } from "../tests/tooling/test-impact.mjs";
import { withBombadilFixture } from "./bombadil-fixture.mjs";
import { abortable } from "./capacity-process.mjs";

const root = resolve(import.meta.dirname, "..");
const platform = `${process.platform}-${process.arch}`;
const executable = resolve(root, `node_modules/@antithesishq/bombadil/binaries/bombadil-${platform}`);
const reportsRoot = resolve(root, "coverage/bombadil");
const usage =
  "Usage: pnpm test:bombadil [--scenario documents|tables|tasks] [--time-limit 60s] [--reproduce trace.bin]";

const { values } = parseArgs({
  options: {
    scenario: { type: "string", multiple: true },
    "time-limit": { type: "string" },
    reproduce: { type: "string" },
    help: { type: "boolean", short: "h" },
  },
});

async function main() {
  if (values.help) {
    console.log(usage);
    return;
  }
  const scenarios = [...new Set(values.scenario ?? bombadilScenarios)];
  for (const scenario of scenarios)
    if (!bombadilScenarios.includes(scenario)) throw new Error(`Unknown scenario ${scenario}. ${usage}`);
  const replay = values.reproduce && resolve(values.reproduce);
  if (replay && (scenarios.length !== 1 || values["time-limit"] || !existsSync(replay))) {
    throw new Error("Replay needs one --scenario and an existing trace file. Omit --time-limit.");
  }
  const limit = values["time-limit"] ?? "60s";
  if (!/^[1-9]\d*[smhd]$/.test(limit))
    throw new Error("--time-limit must be a positive whole duration such as 60s or 5m.");
  if (!["darwin-arm64", "linux-arm64", "linux-x64"].includes(platform)) {
    throw new Error("Bombadil 0.8.0 supports Apple silicon and Linux x64/arm64.");
  }
  const chrome = process.env.CHROME || chromium.executablePath();
  if (!existsSync(chrome))
    throw new Error(
      "Install Chromium with pnpm exec playwright install chromium or set CHROME to a Chrome executable.",
    );

  await mkdir(reportsRoot, { recursive: true });
  const output = await mkdtemp(resolve(reportsRoot, "run-"));
  const controller = new AbortController();
  const signal = controller.signal;
  const stop = () => controller.abort(new Error("Bombadil run interrupted."));
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  const results = [];
  try {
    for (const scenario of scenarios) {
      signal.throwIfAborted();
      const trace = resolve(output, `${scenario}.bin`);
      const specification = resolve(root, `tests/bombadil/${scenario}.spec.ts`);
      try {
        const code = await withBombadilFixture(scenario, signal, async ({ url, cookies, processes }) => {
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
          const redact = cookies.map((cookie) => cookie.split(";", 1)[0]);
          const [outcome] = await abortable(
            Promise.all([
              browser.exited,
              forward(browser.child.stdout, process.stdout, redact),
              forward(browser.child.stderr, process.stderr, redact),
            ]),
            signal,
          );
          if (!(await browser.finalized)) throw new Error("Could not verify the browser stopped.");
          return outcome.code;
        });
        const actions = code === 0 && !replay ? verifyExploration(trace, scenario) : undefined;
        const violation = code === 2 && existsSync(trace);
        results.push({ scenario, code: violation || code === 0 ? code : 1, trace, actions });
        if (code !== 0) console.error(`${scenario}: ${violation ? "property violation" : `runner error (${code})`}.`);
        if (existsSync(trace))
          console.log(`Replay with pnpm test:bombadil --scenario ${scenario} --reproduce ${JSON.stringify(trace)}`);
      } catch (error) {
        console.error(`${scenario}: ${error.message}`);
        results.push({ scenario, code: 1, trace, error: error.message });
      }
    }
  } finally {
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    await writeFile(resolve(output, "results.json"), `${JSON.stringify(results, null, 2)}\n`);
    console.log(`Bombadil results: ${output}`);
  }
  if (results.some(({ code }) => code !== 0))
    process.exitCode = results.some(({ code }) => code !== 0 && code !== 2) ? 1 : 2;
}

async function forward(input, output, redact) {
  for await (const line of createInterface({ input, crlfDelay: Infinity })) {
    if (
      /^\d+:\d+\.\d+ Waiting$/.test(line) ||
      line === "Reproduce this test using:" ||
      /^\s+bombadil browser test .* --reproduce /.test(line)
    )
      continue;
    output.write(`${redact.reduce((value, cookie) => value.replaceAll(cookie, "[local session]"), line)}\n`);
  }
}

function verifyExploration(trace, scenario) {
  const markers = {
    documents: ["editDocument"],
    tables: ["changeTableView", "searchTable"],
    tasks: ["changeTaskStatus"],
  };
  const output = execFileSync(executable, ["trace", "--json", trace], {
    cwd: root,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const actions = output
    .trim()
    .split("\n")
    .reduce((count, line) => {
      const name = JSON.parse(line).metadata?.action?.Custom?.name;
      return count + Number(markers[scenario].includes(name));
    }, 0);
  if (!actions)
    throw new Error(
      "The trace contains no application action for this scenario. Inspect the trace or increase --time-limit.",
    );
  return actions;
}

await main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
