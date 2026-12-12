import { defineConfig } from "@playwright/test";
import { join } from "node:path";

const reportDirectory = process.env.NOTES_PERFORMANCE_REPORT_DIR;
if (!reportDirectory) throw new Error("Run this configuration through pnpm perf:browser.");
process.env.NOTES_E2E_COOKIES = join(reportDirectory, "state", "owner-cookies.json");

export default defineConfig({
  testDir: "tests/e2e",
  testMatch: "browser-performance.spec.ts",
  outputDir: join(reportDirectory, "test-results"),
  timeout: 240_000,
  workers: 1,
  retries: 0,
  use: {
    browserName: "chromium",
    baseURL: "http://localhost:4173",
    viewport: { width: 1280, height: 800 },
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
  },
  webServer: [
    {
      command: "node scripts/e2e-production-server.mjs",
      url: "http://localhost:4173/api/health",
      env: { NOTES_PRODUCTION_E2E_STATE: join(reportDirectory, "state"), NOTES_E2E_RESET: "0" },
      timeout: 300_000,
    },
    {
      command: "pnpm exec vite --config tests/diagnostics/vite.config.mjs",
      url: "http://127.0.0.1:4174/tests/diagnostics/editor-performance.html",
      timeout: 30_000,
    },
  ],
});
