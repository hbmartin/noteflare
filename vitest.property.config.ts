import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/property/**/*.test.ts"],
    environment: "node",
    allowOnly: false,
    testTimeout: 30_000,
    reporters: ["default", "json"],
    outputFile: { json: "coverage/property/results.json" },
    coverage: { reportsDirectory: "coverage/property/coverage" },
  },
});
