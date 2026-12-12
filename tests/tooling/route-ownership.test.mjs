import assert from "node:assert/strict";
import { test } from "node:test";
import { isWorkerFirst } from "../../scripts/check-route-ownership.mjs";

void test("distinguishes Worker endpoints from asset fallback for each routing profile", () => {
  const portable = ["/api/*", "/.well-known/oauth-*", "/mcp", "!/api/assets/*"];
  assert.equal(isWorkerFirst(portable, "/api/health"), true);
  assert.equal(isWorkerFirst(portable, "/api/assets/banner.png"), false);
  assert.equal(isWorkerFirst(portable, "/.well-known/oauth-authorization-server"), true);
  assert.equal(isWorkerFirst(portable, "/xwell-known/oauth-authorization-server"), false);
  assert.equal(isWorkerFirst(portable, "/mcp/unknown"), false);
  assert.equal(isWorkerFirst(portable, "/workspace/deep-link"), false);
  assert.equal(isWorkerFirst(true, "/workspace/deep-link"), true);
  assert.equal(isWorkerFirst(undefined, "/api/health"), false);
});
