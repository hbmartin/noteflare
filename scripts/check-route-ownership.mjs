import { readFileSync } from "node:fs";
import { unstable_readConfig } from "wrangler";

const workerRoutes = [
  "/api/health",
  "/parties/document/test-room",
  "/parties/workspace-events/test-room",
  "/api/tables/test-room/socket",
  "/mcp",
  "/oauth/authorize",
  "/oauth/sidebar-saves/test-id",
  "/oauth/live-editor/test-id",
  "/api/chatgpt/editor",
  "/api/chatgpt/live/test-id",
  "/oauth/token",
  "/.well-known/oauth-protected-resource/mcp",
  "/.well-known/oauth-authorization-server",
  "/share/test-key",
  "/share/test-key/pages/test-page",
];
const apiSpecs = ["docs/api/notion.openapi.json", "docs/api/notion.edge.openapi.json"];

/** @param {string} route @param {string} pattern */
function matches(route, pattern) {
  const expression = pattern
    .split("*")
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${expression}$`).test(route);
}

/** @param {boolean | string[] | undefined} patterns @param {string} route */
export function isWorkerFirst(patterns, route) {
  if (!Array.isArray(patterns)) return patterns === true;
  return (
    patterns.some((pattern) => !pattern.startsWith("!") && matches(route, pattern)) &&
    !patterns.some((pattern) => pattern.startsWith("!") && matches(route, pattern.slice(1)))
  );
}

if (import.meta.main) {
  const paths = new Set(workerRoutes);
  for (const file of apiSpecs) {
    const spec = JSON.parse(readFileSync(file, "utf8"));
    for (const path of Object.keys(spec.paths)) paths.add(path.replace(/\{[^}]+\}/g, "test-id"));
  }
  for (const environment of ["", "production"]) {
    const profile = environment || "portable";
    const config = unstable_readConfig({ config: "wrangler.jsonc", env: environment }, { hideWarnings: true });
    if (config.assets?.not_found_handling !== "single-page-application")
      throw new Error(`${profile} assets must serve the SPA fallback.`);
    for (const path of paths) {
      if (!isWorkerFirst(config.assets.run_worker_first, path))
        throw new Error(`${profile} assets can intercept Worker route ${path}.`);
    }
    console.log(`${profile}: ${paths.size} routes reach the Worker before assets.`);
  }
}
