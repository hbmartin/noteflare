import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

const version = "1.43.0";
const specs = [
  ["Notion API", "docs/api/notion.openapi.json"],
  ["Notion edge API", "docs/api/notion.edge.openapi.json"],
];

/** @param {string} program @param {string[]} args */
function command(program, args) {
  const result = spawnSync(program, args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  if (result.error || result.status !== 0)
    throw new Error(result.error?.message ?? (result.stderr.trim() || `${program} exited with ${result.status}.`));
  return result.stdout;
}

/** @param {string[]} args */
export function reportApiCompatibility(args) {
  if (args.length !== 0 && (args.length !== 2 || args[0] !== "--base" || !args[1]))
    throw new Error("Usage: pnpm api:compat [--base <ref>]");
  const ref = args[1] ?? "origin/main";
  const revision = command("git", ["rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`]).trim();
  const base = command("git", ["merge-base", "HEAD", revision]).trim();
  const sections = [];
  const binary = process.env.OASDIFF_BIN ?? "oasdiff";
  let versionChecked = false;
  for (const [label, file] of specs) {
    if (!label || !file) throw new Error("Invalid OpenAPI report configuration.");
    const previous = command("git", ["show", `${base}:${file}`]);
    const current = readFileSync(file, "utf8");
    for (const source of [previous, current]) {
      const spec = JSON.parse(source);
      if (
        typeof spec?.openapi !== "string" ||
        !spec.paths ||
        Array.isArray(spec.paths) ||
        typeof spec.paths !== "object"
      )
        throw new Error(`Invalid OpenAPI document in ${file}.`);
    }
    if (previous === current) {
      sections.push(`### ${label}\n\nSpecification matches the base.`);
      continue;
    }
    if (!versionChecked) {
      const output = command(binary, ["--version"]);
      if (!new RegExp(`\\bv?${version.replaceAll(".", "\\.")}\\b`).test(output))
        throw new Error(`OpenAPI compatibility requires oasdiff ${version}.`);
      versionChecked = true;
    }
    const changes = command(binary, [
      "breaking",
      `${base}:${file}`,
      file,
      "--allow-external-refs=false",
      "--format",
      "markdown",
    ]);
    sections.push(`### ${label}\n\n${changes.trim() || "No breaking changes reported."}`);
  }
  return `## OpenAPI compatibility (advisory)\n\nBase commit: ${base}\n\n${sections.join("\n\n")}\n`;
}

if (import.meta.main) {
  const report = reportApiCompatibility(process.argv.slice(2));
  process.stdout.write(report);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, report + "\n");
}
