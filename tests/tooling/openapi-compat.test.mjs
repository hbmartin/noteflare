import assert from "node:assert/strict";
import { spawnSync, execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const script = fileURLToPath(new URL("../../scripts/check-api-compat.mjs", import.meta.url));

void test(
  "keeps a breaking Notion change advisory and fails for malformed OpenAPI",
  { skip: !process.env.OASDIFF_BIN },
  (t) => {
    const cwd = mkdtempSync(join(tmpdir(), "noteflare-openapi-"));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    mkdirSync(join(cwd, "docs/api"), { recursive: true });
    const standard = join(cwd, "docs/api/notion.openapi.json");
    const edge = join(cwd, "docs/api/notion.edge.openapi.json");
    const spec = {
      openapi: "3.1.0",
      info: { title: "Contract", version: "1.0.0" },
      paths: {
        "/v1/pages": {
          get: { operationId: "listPages", responses: { 200: { description: "OK" } } },
        },
      },
    };
    const git = (args) => execFileSync("git", args, { cwd, stdio: "pipe" });
    const check = () =>
      spawnSync(process.execPath, [script, "--base", "HEAD"], {
        cwd,
        encoding: "utf8",
        env: { ...process.env, GITHUB_STEP_SUMMARY: "" },
      });
    git(["init", "-q"]);
    writeFileSync(standard, JSON.stringify(spec));
    writeFileSync(edge, JSON.stringify(spec));
    git(["add", "docs"]);
    git(["-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "commit", "-qm", "base"]);

    writeFileSync(standard, JSON.stringify({ ...spec, paths: {} }));
    const advisory = check();
    assert.equal(advisory.status, 0, advisory.stderr);
    assert.match(advisory.stdout, /\/v1\/pages/);
    assert.match(advisory.stdout, /Notion edge API\n\nSpecification matches the base/);

    writeFileSync(standard, "{");
    const invalid = check();
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /SyntaxError/);
  },
);
