import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize, parse, relative, resolve, sep } from "node:path";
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
/** @param {string} left @param {string} right */
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const usage = "Usage: pnpm test:changed [--suite name] [--dry-run] [--staged | [--base ref] [-- paths...]]";
const outside = (name) => name === ".." || name.startsWith("../") || isAbsolute(name);
const gitMetadata = (name) => name.split("/").some((part) => part.toLowerCase() === ".git");
const missingPath = (error) => ["ENOENT", "ENOTDIR"].includes(error.code);
const foldCase = (name) => name.normalize().toLowerCase();

function entryStatus(path) {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch (error) {
    if (!missingPath(error)) throw error;
    return undefined;
  }
}

function fileExists(path) {
  try {
    return statSync(path, { throwIfNoEntry: false })?.isFile() ?? false;
  } catch (error) {
    if (!missingPath(error)) throw error;
    return false;
  }
}

function matchingSpelling(names, name, key = (value) => value.normalize()) {
  if (names.has(name)) return name;
  const normalized = key(name);
  let match;
  for (const candidate of names) {
    if (key(candidate) !== normalized) continue;
    if (match !== undefined) return undefined;
    match = candidate;
  }
  return match;
}

function directoryNames(files) {
  const names = new Set();
  for (const file of files) {
    for (let end = file.lastIndexOf("/"); end > 0; end = file.lastIndexOf("/", end - 1)) {
      const name = file.slice(0, end);
      if (names.has(name)) break;
      names.add(name);
    }
  }
  return names;
}

function indexedCaseHint(tracked, directories, name, checkout, invocation) {
  const candidate = matchingSpelling(new Set([...tracked, ...directories]), name, foldCase);
  if (!candidate || candidate.normalize() === name.normalize()) return "";
  const retry = slash(relative(invocation, resolve(checkout, candidate))) || ".";
  return ` Git tracks ${JSON.stringify(retry)}.`;
}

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

function canonicalPath(path) {
  const suffix = [];
  let ancestor = path;
  for (;;) {
    try {
      return resolve(realpathSync.native(ancestor), ...suffix.toReversed());
    } catch (error) {
      const parent = dirname(ancestor);
      if (parent === ancestor || !missingPath(error)) throw error;
      suffix.push(basename(ancestor));
      ancestor = parent;
    }
  }
}

function relativeAnchor(invocation, path) {
  if (parse(path).root) return undefined;
  let anchor = invocation;
  for (const component of normalize(path).split(sep)) {
    if (component !== "..") break;
    anchor = dirname(anchor);
  }
  return anchor;
}

function indexedDirectoryName(checkout, name, directories) {
  if (!name || directories.has(name)) return name;
  const candidate = matchingSpelling(directories, name, foldCase);
  if (candidate !== undefined) {
    try {
      if (realpathSync.native(resolve(checkout, candidate)) === resolve(checkout, name)) return candidate;
    } catch (error) {
      if (!missingPath(error) && !["EACCES", "EPERM", "ELOOP"].includes(error.code)) throw error;
    }
  }
  return name;
}

function checkoutParent(checkout, directory, input, anchor, indexedDirectory) {
  const ancestors = [];
  for (let ancestor = directory; ; ancestor = dirname(ancestor)) {
    ancestors.push(ancestor);
    if (dirname(ancestor) === ancestor) break;
  }
  const spellings = [];
  let aliasDepth = 0;
  let inside = false;
  let parent;
  let indexedParent;
  // An ancestor can alias the checkout. Once inside, every directory must stay inside.
  for (const ancestor of ancestors.toReversed()) {
    const physical = canonicalPath(ancestor);
    const name = slash(relative(checkout, physical));
    const leaf = basename(ancestor);
    if (inside && outside(name)) throw new Error(`Path is outside the checkout: ${input}`);
    if ((!outside(name) && gitMetadata(name)) || (inside && gitMetadata(leaf)))
      throw new Error(`Path refers to Git metadata: ${input}`);
    if (inside) {
      spellings.push([parent, leaf]);
      const entry = resolve(parent, leaf);
      if (entry !== physical && entryStatus(entry)?.isSymbolicLink()) {
        // A directory alias changes the index lookup prefix. Its spelling must still be checked.
        indexedParent = indexedDirectory(name);
        aliasDepth = spellings.length;
      } else if (ancestor === anchor) {
        indexedParent = indexedDirectory(name);
      } else {
        indexedParent = indexedParent ? `${indexedParent}/${leaf}` : leaf;
      }
    } else {
      indexedParent = outside(name) ? name : indexedDirectory(name);
    }
    inside = !outside(name);
    parent = physical;
  }
  return { parent, inside, spellings, indexedParent, aliasDepth };
}

function directoryListing(parent, listings) {
  let listing = listings.get(parent);
  if (!listing) {
    try {
      listing = { names: new Set(readdirSync(parent)) };
    } catch (error) {
      if (!missingPath(error) && !["EACCES", "EPERM"].includes(error.code)) throw error;
      listing = missingPath(error) ? {} : { error };
    }
    listings.set(parent, listing);
  }
  return listing;
}

function checkedSpelling(parent, leaf, input, listings, { indexed = false, caseHint }) {
  if (!leaf) return leaf;
  const { names, error } = directoryListing(parent, listings);
  const spelling = names && matchingSpelling(names, leaf);
  if (spelling !== undefined) return spelling;
  if (!entryStatus(resolve(parent, leaf))) return leaf;
  if (error) {
    if (indexed) return leaf;
    throw new Error(
      `Could not verify the spelling of ${input} because ${parent} could not be listed (${error.code}).`,
      {
        cause: error,
      },
    );
  }
  throw new Error(`Path case does not match the checkout: ${input}.${caseHint()}`);
}

function gitError(message, cause, hint) {
  return new Error([message, cause.stderr?.trim() || cause.message, hint].filter(Boolean).join("\n"), { cause });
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
      if (error.status !== 1) throw gitError("Could not read Git history to resolve the merge base.", error);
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
    throw gitError(
      "Could not read Git deletion history for the requested paths.",
      error,
      "Name exact existing files individually to skip the deletion scan. Supplying --base still requires a valid merge base.",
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

function isInSubmodule(gitlinks, name) {
  const path = name.normalize();
  for (const link of gitlinks) {
    const boundary = link.normalize();
    if (path === boundary || path.startsWith(`${boundary}/`)) return true;
  }
  return false;
}

function staleGitFile(marker) {
  try {
    const target = /^gitdir: ([^\r\n]+)[\r\n]*$/.exec(readFileSync(marker, "utf8"))?.[1];
    if (target !== undefined) statSync(resolve(dirname(marker), target));
    return false;
  } catch (error) {
    return missingPath(error);
  }
}

function isInNestedRepository(checkout, start, input) {
  for (let directory = start; ; directory = dirname(directory)) {
    const name = slash(relative(checkout, directory));
    if (!name || outside(name)) return false;
    const markerPath = resolve(directory, ".git");
    const marker = entryStatus(markerPath);
    if (marker?.isDirectory() || marker?.isFile()) {
      let root;
      try {
        root = git(directory, ["rev-parse", "--show-toplevel"]).trim();
      } catch (error) {
        if (marker.isFile() && staleGitFile(markerPath)) continue;
        throw gitError(`Could not verify a nested Git worktree for ${input}.`, error);
      }
      if (!relative(directory, realpathSync.native(root))) return true;
    }
  }
}

function historyMatches(candidates, name) {
  if (!name) return candidates;
  const depth = name.split("/").length;
  const prefixes = new Set(candidates.map((entry) => entry.split("/", depth).join("/")));
  const prefix = matchingSpelling(prefixes, name);
  return prefix === undefined ? [] : candidates.filter((entry) => entry === prefix || entry.startsWith(`${prefix}/`));
}

function hasListedDescendant(current, name) {
  const prefix = name ? `${name.normalize()}/` : "";
  // Git can list an untracked nested repository as a directory placeholder.
  for (const entry of current) if (!entry.endsWith("/") && entry.normalize().startsWith(prefix)) return true;
  return false;
}

export function changedPaths(root, { base, staged, paths, cwd = root } = {}) {
  if (paths?.length) {
    const checkout = realpathSync.native(root);
    const invocation = realpathSync.native(cwd);
    const tracked = new Set();
    const gitlinks = new Set();
    for (const record of tokens(git(root, ["ls-files", "-z", "--stage"]))) {
      const name = record.slice(record.indexOf("\t") + 1);
      tracked.add(name);
      if (record.startsWith("160000 ")) gitlinks.add(name);
    }
    const current = new Set([...tracked, ...tokens(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]))]);
    const checkedParents = new Map();
    const listings = new Map();
    const recoveredDirectories = new Map();
    let indexedDirectories;
    const existingDirectories = () => (indexedDirectories ??= directoryNames(tracked));
    const indexedDirectory = (name) => {
      if (!name) return name;
      if (!recoveredDirectories.has(name)) {
        recoveredDirectories.set(name, indexedDirectoryName(checkout, name, existingDirectories()));
      }
      return recoveredDirectories.get(name);
    };
    let history = base === undefined ? undefined : explicitPathBase(root, base);
    let candidates;
    let historyDirectories;
    const loadHistory = () => {
      if (candidates) return;
      history ??= explicitPathBase(root, base);
      const deletions = explicitDeletions(root, history);
      candidates = [...new Set([...current, ...deletions])];
      historyDirectories = new Set([...existingDirectories(), ...directoryNames(deletions)]);
    };
    return [
      ...new Set(
        paths.flatMap((path) => {
          const absolute = resolve(invocation, path);
          const directory = dirname(absolute);
          const anchor = relativeAnchor(invocation, path);
          const parentKey = `${directory}\0${anchor ?? ""}`;
          let checked = checkedParents.get(parentKey);
          if (!checked) {
            checked = checkoutParent(checkout, directory, path, anchor, indexedDirectory);
            checkedParents.set(parentKey, checked);
          }
          const { parent, inside, spellings, indexedParent, aliasDepth } = checked;
          const leaf = basename(absolute);
          const entryPath = resolve(parent, leaf);
          const entryName = slash(relative(checkout, entryPath));
          if (inside && gitMetadata(leaf)) throw new Error(`Path refers to Git metadata: ${path}`);
          const entryStat = entryStatus(entryPath);
          const requestedName = inside && indexedParent ? `${indexedParent}/${leaf}` : entryName;
          const caseHint = () =>
            indexedCaseHint(tracked, historyDirectories ?? existingDirectories(), requestedName, checkout, invocation);
          const validateSpelling = (indexed = false) => {
            const components = indexed ? spellings.slice(0, aliasDepth) : spellings;
            for (const [ancestor, part] of components)
              checkedSpelling(ancestor, part, path, listings, { indexed, caseHint });
            return inside && !indexed ? checkedSpelling(parent, leaf, path, listings, { caseHint }) : leaf;
          };
          // The full Git name takes precedence over on-disk case, including for tracked symlinks and gitlinks.
          const indexed = matchingSpelling(tracked, requestedName);
          if (indexed !== undefined && (!entryStat?.isDirectory() || gitlinks.has(indexed))) {
            validateSpelling(true);
            return [indexed];
          }
          const physicalPath = canonicalPath(entryPath);
          const name = slash(relative(checkout, physicalPath));
          if (outside(name)) throw new Error(`Path is outside the checkout: ${path}`);
          if (gitMetadata(name)) throw new Error(`Path refers to Git metadata: ${path}`);
          const isDirectory =
            entryStat?.isDirectory() || (entryStat?.isSymbolicLink() && entryStatus(physicalPath)?.isDirectory());
          let indexedFolder;
          if (isDirectory) {
            const gitlink = matchingSpelling(gitlinks, name);
            if (gitlink !== undefined) {
              validateSpelling();
              return [gitlink];
            }
            const indexedName = indexedDirectory(name);
            const hasOuterFiles =
              hasListedDescendant(current, name) || (indexedName !== name && hasListedDescendant(current, indexedName));
            if (
              isInSubmodule(gitlinks, name) ||
              (!hasOuterFiles && isInNestedRepository(checkout, physicalPath, path))
            ) {
              validateSpelling();
              throw new Error(`Name individual files inside this submodule or nested Git worktree: ${path}`);
            }
          }
          if (entryStat?.isDirectory()) {
            loadHistory();
            indexedFolder = matchingSpelling(historyDirectories, requestedName);
            validateSpelling(indexedFolder !== undefined);
          } else {
            const spelling = validateSpelling();
            const listed = matchingSpelling(current, entryName);
            if (listed !== undefined) return [listed];
            const namedPath = inside ? resolve(parent, spelling) : physicalPath;
            const named = slash(relative(checkout, namedPath));
            if (
              entryStat &&
              fileExists(physicalPath) &&
              (isInSubmodule(gitlinks, named) ||
                gitIgnored(root, named) ||
                isInNestedRepository(checkout, dirname(namedPath), path))
            )
              return [named];
            const target = matchingSpelling(current, name);
            if (target !== undefined) return [target];
          }

          loadHistory();
          const folder = isDirectory
            ? (indexedFolder ?? indexedDirectoryName(checkout, name, historyDirectories))
            : name;
          const selected =
            folder === name
              ? historyMatches(candidates, name)
              : [name, folder].flatMap((prefix) => historyMatches(candidates, prefix));
          if (selected.length) return selected;
          const hint = history.mergeBase ? "" : " Supply --base <ref> to look for committed deletions.";
          throw new Error(
            `No tracked, untracked, or recently deleted file matches "${path}" from ${cwd}. ` +
              `Use a path relative to the invocation directory or an absolute path in this checkout.${hint}${caseHint()}`,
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

function checkoutFileName(checkout, file) {
  try {
    const physicalPath = realpathSync.native(resolve(checkout, file));
    const name = slash(relative(checkout, physicalPath));
    if (!outside(name) && !gitMetadata(name) && fileExists(physicalPath)) return name;
  } catch (error) {
    if (!missingPath(error) && !["ELOOP", "EACCES", "EPERM"].includes(error.code)) throw error;
  }
  return undefined;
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
  const checkout = realpathSync.native(root);
  const plan = new Map(selected.map((lane) => [lane, { all: false, targets: new Set(), reasons: new Set() }]));
  const add = (lane, target, reason) => {
    const entry = plan.get(lane);
    if (!entry || (target && lane !== "bombadil" && !checkoutFileName(checkout, target))) return;
    entry.reasons.add(reason);
    if (target) entry.targets.add(target);
    else entry.all = true;
  };
  const dependencies = new Set();
  for (const file of paths) {
    if (metadataOnly(file)) continue;
    const resolved = checkoutFileName(checkout, file);
    selectRuntime(file, resolved !== undefined, add);
    if (resolved && [file, resolved].some((name) => /^(src|scripts)\//.test(name) || importedTestInput(name)))
      dependencies.add(resolved);
    for (const target of mutationTargets) {
      if (file === target.source || file === target.test) add("mutation", target.source, file);
    }
  }
  const inputs = [...dependencies];
  for (const lane of Object.keys(vitestConfigs)) {
    if (!plan.has(lane) || plan.get(lane).all || !inputs.length) continue;
    try {
      const files = await findRelated(checkout, lane, inputs);
      const reason = `Vitest import graph for ${inputs.join(", ")}`;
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
