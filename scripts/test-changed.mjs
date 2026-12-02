import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import crossSpawn from "cross-spawn";
import { createVitest } from "vitest/node";
import { mutationTargets } from "../tests/tooling/mutation-targets.mjs";
import {
  bombadilScenarios,
  importedTestInput,
  metadataOnly,
  selectRuntime,
  suites,
} from "../tests/tooling/test-impact.mjs";

const git = (cwd, args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
const slash = (path) => path.split(sep).join("/");
const tokens = (output) => output.split("\0").slice(0, -1);
const fileExists = (path) => statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
/** @param {string} left @param {string} right */
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const usage = "Usage: pnpm test:changed [--suite name] [--dry-run] [--staged | [--base ref] [-- paths...]]";
const outside = (name) => name === ".." || name.startsWith("../") || isAbsolute(name);
const gitMetadata = (name) => name.split("/").some((part) => part.toLowerCase() === ".git");
const missingPath = (error) => ["ENOENT", "ENOTDIR"].includes(error.code);

function diffPaths(output) {
  const fields = tokens(output);
  const paths = [];
  for (let i = 0; i < fields.length;) {
    const status = fields[i++];
    paths.push(fields[i++]);
    if (/^[RC]/.test(status)) paths.push(fields[i++]);
  }
  return paths;
}

function revisionFor(root, candidates = ["origin/main", "main"]) {
  for (const candidate of candidates) {
    try {
      return git(root, ["rev-parse", "--verify", "--end-of-options", `${candidate}^{commit}`]).trim();
    } catch {
      // Try the next ref when this one is unavailable.
    }
  }
  return undefined;
}

function canonicalPath(path, realpath = realpathSync) {
  const suffix = [];
  let ancestor = path;
  for (;;) {
    try {
      return resolve(realpath(ancestor), ...suffix.toReversed());
    } catch (error) {
      const parent = dirname(ancestor);
      if (parent === ancestor || !missingPath(error)) throw error;
      suffix.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

function checkoutParent(checkout, directory, input) {
  const parent = canonicalPath(directory);
  if (parent === directory) return parent;
  // Walking up the alias distinguishes entering the checkout from leaving it through a directory link.
  let outsideBelow = false;
  for (let ancestor = directory; dirname(ancestor) !== ancestor; ancestor = dirname(ancestor)) {
    const name = slash(relative(checkout, ancestor === directory ? parent : canonicalPath(ancestor)));
    if (gitMetadata(name)) throw new Error(`Path refers to Git metadata: ${input}`);
    if (outside(name)) outsideBelow = true;
    else if (outsideBelow) throw new Error(`Path is outside the checkout: ${input}`);
  }
  return parent;
}

function explicitPathBase(root, base) {
  const head = revisionFor(root, ["HEAD"]);
  const revision = revisionFor(root, base === undefined ? undefined : [base]);
  if (base !== undefined && !revision) throw new Error(`Cannot resolve --base ${base}.`);
  let mergeBase;
  if (head && revision) {
    try {
      mergeBase = git(root, ["merge-base", revision, head]).trim();
    } catch (error) {
      if (error.status !== 1)
        throw new Error("Could not read Git history to resolve the merge base.", { cause: error });
    }
  }
  if (base !== undefined && !mergeBase) throw new Error(`--base ${base} has no merge base with HEAD.`);
  return { head, mergeBase };
}

function explicitDeletions(root, { head, mergeBase }) {
  // Treat rename sources as deletions. Compare the index as well as the worktree.
  const deleted = (...refs) =>
    tokens(git(root, ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", ...refs, "--"]));
  try {
    return [...(head ? deleted("--cached", head) : []), ...deleted(), ...(mergeBase ? deleted(mergeBase, head) : [])];
  } catch (error) {
    throw new Error(
      "Could not read Git deletion history for the requested paths. Make the required Git objects available, " +
        "or name existing files individually.",
      { cause: error },
    );
  }
}

function gitIgnored(root, file) {
  try {
    git(root, ["check-ignore", "--quiet", "--", `./${file}`]);
    return true;
  } catch (error) {
    if (error.status !== 1) throw error;
    return false;
  }
}

export function changedPaths(root, { base, staged, paths, cwd = root } = {}) {
  if (paths?.length) {
    const checkout = realpathSync(root);
    const invocation = realpathSync(cwd);
    const tracked = new Set(tokens(git(root, ["ls-files", "-z", "--cached"])));
    const current = new Set([...tracked, ...tokens(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]))]);
    let history = base === undefined ? undefined : explicitPathBase(root, base);
    let candidates;
    return [
      ...new Set(
        paths.flatMap((path) => {
          const absolute = resolve(invocation, path);
          const parent = checkoutParent(checkout, dirname(absolute), path);
          const leaf = basename(absolute);
          const entryPath = resolve(parent, leaf);
          const entryName = slash(relative(checkout, entryPath));
          const lexicalName = slash(relative(checkout, absolute));
          if (gitMetadata(lexicalName) || gitMetadata(entryName))
            throw new Error(`Path refers to Git metadata: ${path}`);
          const entryStat = lstatSync(entryPath, { throwIfNoEntry: false });
          if (
            canonicalPath(parent, realpathSync.native) !== parent ||
            (entryStat?.isSymbolicLink() && !readdirSync(parent).includes(leaf))
          ) {
            throw new Error(`Path case does not match the checkout: ${path}`);
          }
          // The index owns the name of the final entry, including a symlink with an unavailable target.
          if (tracked.has(entryName) && !entryStat?.isDirectory()) return [entryName];
          const physicalPath = canonicalPath(entryPath);
          const name = slash(relative(checkout, physicalPath));
          if (gitMetadata(name)) throw new Error(`Path refers to Git metadata: ${path}`);
          if (outside(name)) throw new Error(`Path is outside the checkout: ${path}`);
          if (canonicalPath(physicalPath, realpathSync.native) !== physicalPath)
            throw new Error(`Path case does not match the checkout: ${path}`);
          if (!entryStat?.isDirectory()) {
            if (current.has(entryName)) return [entryName];
            if (current.has(name)) return [name];
          }
          if (entryStat?.isFile() && gitIgnored(root, name)) return [name];

          history ??= explicitPathBase(root, base);
          candidates ??= [...new Set([...current, ...explicitDeletions(root, history)])];
          const match = (entry) => !name || entry === name || entry.startsWith(`${name}/`);
          const selected = candidates.filter(match);
          if (selected.length) return selected;
          const hint = history.mergeBase ? "" : " Supply --base <ref> to look for committed deletions.";
          throw new Error(
            `No tracked, untracked, or recently deleted file matches "${path}" from ${cwd}. ` +
              `Use a path relative to the invocation directory or an absolute path in this checkout.${hint}`,
          );
        }),
      ),
    ].sort(compare);
  }
  const diff = (...args) => diffPaths(git(root, ["diff", "--name-status", "-z", "--find-renames", ...args, "--"]));
  const index = diff("--cached");
  if (staged) return [...new Set(index)].sort(compare);
  const revision = revisionFor(root, base === undefined ? undefined : [base]);
  if (!revision) throw new Error(`Cannot resolve ${base ?? "origin/main or main"}. Supply --base or explicit paths.`);
  const mergeBase = git(root, ["merge-base", revision, "HEAD"]).trim();
  const untracked = tokens(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]));
  return [...new Set([...diff(mergeBase, "HEAD"), ...index, ...diff(), ...untracked])].sort(compare);
}

function checkoutFile(checkout, file) {
  try {
    const physicalPath = realpathSync(resolve(checkout, file));
    const name = slash(relative(checkout, physicalPath));
    return !outside(name) && !gitMetadata(name) && fileExists(physicalPath);
  } catch (error) {
    if (!missingPath(error) && !["ELOOP", "EACCES", "EPERM"].includes(error.code)) throw error;
    return false;
  }
}

const vitestConfigs = {
  unit: "vitest.config.ts",
  worker: "vitest.worker.config.ts",
  property: "vitest.property.config.ts",
  mutation: "vitest.mutation.config.ts",
};

async function relatedTests(root, lane, files) {
  const vitest = await createVitest("test", {
    root,
    config: resolve(root, vitestConfigs[lane]),
    watch: false,
    related: files.map((file) => resolve(root, file)),
  });
  try {
    return (await vitest.getRelevantTestSpecifications()).map(({ moduleId }) => slash(relative(root, moduleId)));
  } finally {
    await vitest.close();
  }
}

export async function selectTests(root, paths, selected = suites, findRelated = relatedTests) {
  const checkout = realpathSync(root);
  const plan = new Map(selected.map((lane) => [lane, { all: false, targets: new Set(), reasons: new Set() }]));
  const add = (lane, target, reason) => {
    const entry = plan.get(lane);
    if (!entry || (target && lane !== "bombadil" && !checkoutFile(checkout, target))) return;
    entry.reasons.add(reason);
    if (target) entry.targets.add(target);
    else entry.all = true;
  };
  const dependencies = [];
  for (const file of paths) {
    if (metadataOnly(file)) continue;
    const exists = checkoutFile(checkout, file);
    selectRuntime(file, exists, add);
    if (exists && (/^(src|scripts)\//.test(file) || importedTestInput(file))) dependencies.push(file);
    for (const target of mutationTargets) {
      if (file === target.source || file === target.test) add("mutation", target.source, file);
    }
  }
  for (const lane of Object.keys(vitestConfigs)) {
    if (!plan.has(lane) || plan.get(lane).all || !dependencies.length) continue;
    try {
      const files = await findRelated(root, lane, dependencies);
      const reason = `Vitest import graph for ${dependencies.join(", ")}`;
      if (lane === "mutation") {
        const tests = new Set(files);
        for (const target of mutationTargets) if (tests.has(target.test)) add(lane, target.source, reason);
      } else {
        for (const file of files) add(lane, file, reason);
      }
    } catch (error) {
      add(lane, null, `dependency lookup failed (${error instanceof Error ? error.message : String(error)})`);
    }
  }
  return plan;
}

const escapedSpec = (file) => `${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll("/", "[/\\\\]")}$`;
const productionSpecs = ["phase1-production", "phase3-date-mentions", "phase4-offline-shell"].map(
  (name) => `tests/e2e/${name}.spec.ts`,
);
const diagnosticsSpec = "tests/e2e/diagnostics.spec.ts";

export function commandsFor(lane, { all, targets }) {
  const files = all ? [] : [...targets].sort(compare);
  if (!all && !files.length) return [];
  switch (lane) {
    case "unit":
      return [["test:unit", ...files]];
    case "worker":
      return [["test:worker", ...files]];
    case "property":
      return [["test:property", ...files]];
    case "tooling":
      return [["test:tooling"]];
    case "mutation":
      return [["test:mutation", ...(files.length ? ["--mutate", files.join(",")] : [])]];
    case "bombadil":
      return [
        ["test:bombadil", ...bombadilScenarios.filter((id) => files.includes(id)).flatMap((id) => ["--scenario", id])],
      ];
    case "e2e": {
      if (all) return [["test:e2e"], ["test:e2e:mobile-sidebar"], ["test:e2e:production"], ["test:e2e:diagnostics"]];
      const normal = files.filter(
        (file) => file !== diagnosticsSpec && ![productionSpecs[0], productionSpecs[2]].includes(file),
      );
      const production = files.filter((file) => productionSpecs.includes(file));
      return [
        ...(normal.length ? [["test:e2e", ...normal.map(escapedSpec)]] : []),
        ...(files.includes("tests/e2e/notes.spec.ts") ? [["test:e2e:mobile-sidebar"]] : []),
        ...(production.length ? [["test:e2e:production", ...production.map(escapedSpec)]] : []),
        ...(files.includes(diagnosticsSpec) ? [["test:e2e:diagnostics"]] : []),
      ];
    }
    default:
      throw new Error(`Unknown suite ${lane}`);
  }
}

export function runPnpm(root, args, env = process.env) {
  const childEnv = { ...env };
  delete childEnv.NOTES_E2E_BASE_URL;
  const entry = childEnv.npm_execpath || "pnpm";
  if (/\.[cm]?js$/i.test(entry)) {
    return crossSpawn.sync(process.execPath, [entry, ...args], { cwd: root, env: childEnv, stdio: "inherit" });
  }
  return crossSpawn.sync(entry, args, { cwd: root, env: childEnv, stdio: "inherit" });
}

async function main(argv) {
  const delimiter = argv.indexOf("--");
  const paths = delimiter < 0 ? undefined : argv.slice(delimiter + 1);
  const { values } = parseArgs({
    args: delimiter < 0 ? argv : argv.slice(0, delimiter),
    options: {
      base: { type: "string" },
      staged: { type: "boolean" },
      suite: { type: "string", multiple: true },
      "dry-run": { type: "boolean" },
      help: { type: "boolean", short: "h" },
    },
  });
  if (values.help) {
    console.log(`${usage}\nSuites: ${suites.join(", ")}`);
    return;
  }
  if (paths && !paths.length) throw new Error("Supply at least one path after --.");
  if (values.staged && (values.base !== undefined || paths)) throw new Error(usage);
  const selected = [...new Set(values.suite ?? suites)];
  for (const lane of selected)
    if (!suites.includes(lane)) throw new Error(`Unknown suite ${lane}. Choose from ${suites.join(", ")}.`);
  const cwd = process.env.INIT_CWD ?? process.cwd();
  const root = git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim();
  const files = changedPaths(root, { base: values.base, staged: values.staged, paths, cwd });
  const plan = await selectTests(root, files, selected);
  console.log(files.length ? `Changed paths:\n${files.map((file) => `  ${file}`).join("\n")}` : "No changed paths.");
  const commands = [];
  for (const [lane, selection] of plan) {
    const next = commandsFor(lane, selection);
    if (!next.length) continue;
    console.log(
      `\n${lane} ${selection.all ? "(full suite)" : ""}\n${[...selection.reasons]
        .sort(compare)
        .map((reason) => `  ${reason}`)
        .join("\n")}`,
    );
    for (const args of next)
      console.log(`  pnpm ${args.map((arg) => (/\s|[\\$]/.test(arg) ? JSON.stringify(arg) : arg)).join(" ")}`);
    commands.push(...next);
  }
  if (!commands.length) console.log("No runtime tests selected.");
  if (values["dry-run"]) return;
  for (const args of commands) {
    const result = runPnpm(root, args);
    if (result.status !== 0) {
      console.error(`Failed: pnpm ${args[0]} (${result.error?.message ?? result.signal ?? `exit ${result.status}`}).`);
      process.exitCode = 1;
    }
  }
}

if (import.meta.main)
  await main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
