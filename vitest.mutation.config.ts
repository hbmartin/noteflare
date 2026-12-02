import { defineConfig } from "vitest/config";
import { mutationTargets } from "./tests/tooling/mutation-targets.mjs";

export default defineConfig({
  test: {
    include: mutationTargets.map(({ test }) => test),
    environment: "node",
    allowOnly: false,
    fsModuleCache: false,
  },
});
