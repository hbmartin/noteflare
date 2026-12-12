import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";

const root = ".wrangler/quality";
mkdirSync(root, { recursive: true });
const output = mkdtempSync(join(root, "browser-"));
const cli = createRequire(import.meta.url).resolve("@playwright/test/cli");
try {
  const suite = spawnSync(process.execPath, [cli, "test", "--config", "playwright.performance.config.ts"], {
    stdio: "inherit",
    env: { ...process.env, NOTES_PERFORMANCE_REPORT_DIR: output },
  });
  if (suite.error || suite.status !== 0)
    throw new Error(suite.error?.message ?? `Playwright exited with ${suite.status}`);
  const commit = spawnSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" });
  if (commit.error || commit.status !== 0) throw new Error(commit.error?.message ?? commit.stderr);
  const report = {
    commit: commit.stdout.trim(),
    platform: `${process.platform}-${process.arch}`,
    node: process.version,
    startup: JSON.parse(readFileSync(join(output, "startup.json"), "utf8")),
    editor: JSON.parse(readFileSync(join(output, "editor.json"), "utf8")),
  };
  writeFileSync(join(output, "report.json"), JSON.stringify(report, null, 2) + "\n");
} finally {
  rmSync(join(output, "state"), { recursive: true, force: true });
  console.log(`Browser performance results: ${output}`);
}
