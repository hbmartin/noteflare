import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";

const tool = process.platform === "win32" ? "fallow.cmd" : "fallow";
const options = {
  encoding: /** @type {const} */ ("utf8"),
  shell: process.platform === "win32",
  maxBuffer: 32 * 1024 * 1024,
};
const status = spawnSync(tool, ["type-aware", "status", "--format", "json", "--quiet"], options);
if (status.error || status.status !== 0) throw new Error(status.error?.message ?? status.stderr);
const companion = JSON.parse(status.stdout);
const analysis = spawnSync(tool, ["dead-code", "--type-aware", "--format", "json"], options);
if (analysis.error || !analysis.stdout) throw new Error(analysis.error?.message ?? analysis.stderr);
const report = JSON.parse(analysis.stdout);
const evidence = report["_meta"]?.type_aware;
const output = ".wrangler/quality/fallow-types.json";
mkdirSync(".wrangler/quality", { recursive: true });
writeFileSync(output, JSON.stringify({ companion, report }, null, 2) + "\n");
console.log(`Companion: ${companion.available ? companion.package_version : "unavailable"}`);
if (!evidence?.executed) throw new Error(`Type-aware analysis did not run. See ${output}.`);
console.log(`Semantic evidence: ${evidence.identity.completeness}`);
for (const project of evidence.projects) {
  console.log(`${project.config}: ${project.status} (${project.blocking_diagnostic_count} blocking diagnostics)`);
}
/** @type {Map<string, number>} */
const omissions = new Map();
for (const query of evidence.queries) {
  if (query.status === "complete") continue;
  const reason = query.reason_code ?? query.status;
  omissions.set(reason, (omissions.get(reason) ?? 0) + 1);
}
for (const [reason, count] of omissions) console.log(`${reason}: ${count} queries`);
console.log(`Full report: ${output}`);
if (analysis.status !== 0 && report.gate_outcomes?.["error-severity-findings"]?.status !== "fail") {
  process.exitCode = analysis.status ?? 1;
}
