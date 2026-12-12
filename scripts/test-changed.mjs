import { execFileSync } from "node:child_process";
import { accessSync, constants, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, normalize, parse, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { spawnSync } from "cross-spawn";
import { createVitest } from "vitest/node";
import { mutationTargets } from "../tests/tooling/mutation-targets.mjs";
import {
  bombadilScenarios,
  importedTestInput,
  metadataOnly,
  selectRuntime,
  suites,
} from "../tests/tooling/test-impact.mjs";

const git = (cwd, args, env, maxBuffer = 16 * 1024 * 1024) =>
  execFileSync("git", args, {
    cwd,
    env,
    encoding: "utf8",
    maxBuffer,
    stdio: ["ignore", "pipe", "pipe"],
  });
const slash = (path) => path.split(sep).join("/");
const tokens = (output) => output.split("\0").slice(0, -1);
/** @param {string} left @param {string} right */
const compare = (left, right) => (left < right ? -1 : left > right ? 1 : 0);
const usage = "Usage: pnpm test:changed [--suite name] [--dry-run] [--staged | [--base ref] [-- paths...]]";
const outside = (name) => name === ".." || name.startsWith("../") || isAbsolute(name);
const gitMetadata = (name) => name.split("/").some((part) => part.toLowerCase() === ".git");
const missingPath = (error) => ["ENOENT", "ENOTDIR"].includes(error.code);
const unavailablePath = (error) => ["EACCES", "EPERM", "ELOOP"].includes(error.code);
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

function formatCaseHint(candidate, name, label, checkout, invocation, invocationPrefix) {
  if (!candidate || candidate.normalize() === name.normalize()) return "";
  const from =
    invocationPrefix && candidate.startsWith(`${invocationPrefix}/`) ? resolve(checkout, invocationPrefix) : invocation;
  const retry = slash(relative(from, resolve(checkout, candidate))) || ".";
  return ` ${label} ${JSON.stringify(retry)}.`;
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

function revisionFor(root, candidates = ["origin/main", "main"], env) {
  for (const candidate of candidates) {
    try {
      return git(root, ["rev-parse", "--verify", "--end-of-options", `${candidate}^{commit}`], env).trim();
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

function directorySpelling(directories, name, sameDirectory) {
  const candidate = matchingSpelling(directories, name, foldCase);
  return candidate !== undefined && sameDirectory(candidate, name) ? candidate : undefined;
}

function checkoutParent(checkout, directory, input, anchor) {
  const ancestors = [];
  for (let ancestor = directory; ; ancestor = dirname(ancestor)) {
    ancestors.push(ancestor);
    if (dirname(ancestor) === ancestor) break;
  }
  const spellings = [];
  let aliasDepth = 0;
  let inside = false;
  let parent;
  let prefix;
  let suffixStart = 0;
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
        prefix = name;
        suffixStart = spellings.length;
        aliasDepth = spellings.length;
      } else if (ancestor === anchor) {
        prefix = name;
        suffixStart = spellings.length;
      }
    } else {
      prefix = name;
    }
    inside = !outside(name);
    parent = physical;
  }
  const suffix = spellings
    .slice(suffixStart)
    .map(([, leaf]) => leaf)
    .join("/");
  return { parent, inside, spellings, prefix, suffix, aliasDepth };
}

class PathCaseError extends Error {}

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
  throw new PathCaseError(`Path case does not match the checkout: ${input}.${caseHint()}`);
}

function gitError(message, cause, hint) {
  return new Error([message, cause.stderr?.trim() || cause.message, hint].filter(Boolean).join("\n"), { cause });
}

function historyWithSpelling(historyError, spellingError) {
  if (!spellingError) return historyError;
  return new Error(`${historyError.message}\n${spellingError.message}`, { cause: historyError });
}

function explicitPathBase(root, base, env) {
  const head = revisionFor(root, ["HEAD"], env);
  const revision = revisionFor(root, base === undefined ? undefined : [base], env);
  if (base !== undefined && !revision) throw new Error(`Cannot resolve --base ${base}.`);
  let mergeBase;
  if (head && revision) {
    try {
      mergeBase = git(root, ["merge-base", revision, head], env).trim();
    } catch (error) {
      if (error.status !== 1) throw gitError("Could not read Git history to resolve the merge base.", error);
    }
  }
  if (base !== undefined && !mergeBase) throw new Error(`--base ${base} has no merge base with HEAD.`);
  return { head, mergeBase };
}

function deletedByDiff(root, refs, pathspec = [], env, maxBuffer) {
  return tokens(
    git(
      root,
      ["diff", "--name-only", "-z", "--no-renames", "--diff-filter=D", ...refs, "--", ...pathspec],
      env,
      maxBuffer,
    ),
  );
}

function explicitDeletions(root, { head, mergeBase }) {
  // Treat rename sources as deletions. Compare the index as well as the worktree.
  const deleted = (...refs) => deletedByDiff(root, refs);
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

function readLocalDeletions(root, ref, pathspec, env) {
  try {
    let deleted;
    try {
      deleted = deletedByDiff(root, ["--cached", ref], pathspec, env);
    } catch (error) {
      if (error.code !== "ENOBUFS" || pathspec.length) throw error;
      deleted = deletedByDiff(root, ["--cached", ref], pathspec, env, 64 * 1024 * 1024);
    }
    return { files: new Set(deleted) };
  } catch (error) {
    return { error };
  }
}

function localDeletion(root, { head, mergeBase }, { name, prefix, matchFile, matchesAlias, env, cache }) {
  // Git pathspecs fold ASCII case. Use JS matching for Unicode names and implicit parent aliases.
  const unicode = /[^\p{ASCII}]/u.test(name) || /[^\p{ASCII}]/u.test(prefix ?? "");
  const pathspec = unicode ? [] : [`:(icase,literal)${name}`];
  let failure;
  for (const ref of new Set([head, mergeBase])) {
    if (!ref) continue;
    let result = unicode ? cache.get(ref) : undefined;
    if (!result) {
      result = readLocalDeletions(root, ref, pathspec, env);
      if (unicode) cache.set(ref, result);
    }
    if (result.error) {
      failure ??= result.error;
      continue;
    }
    const match = matchFile(result.files, name);
    if (match !== undefined) return match;
    const aliases = [...result.files].filter(matchesAlias);
    if (aliases.length === 1) return aliases[0];
  }
  if (failure?.code === "ENOBUFS")
    throw gitError(
      "Local Git deletion history exceeds the output limit for this lookup.",
      failure,
      "Name an existing file using its exact current spelling to skip the deletion scan.",
    );
  if (failure) throw gitError("Could not read local Git deletion history for the requested path.", failure);
  return undefined;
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

function isInSubmodule(gitlinks, name, sameDirectory) {
  const parts = name.split("/");
  for (const link of gitlinks) {
    const boundary = parts.slice(0, link.split("/").length).join("/");
    if (foldCase(boundary) === foldCase(link) && sameDirectory(link, boundary)) return true;
  }
  return false;
}

function checkAccessIfPresent(path, mode) {
  try {
    accessSync(path, mode);
  } catch (error) {
    if (!missingPath(error)) throw error;
  }
}

function invalidGitDirectory(checkout, target) {
  try {
    const status = statSync(target);
    accessSync(target, constants.R_OK | (status.isDirectory() ? constants.X_OK : 0));
    if (!status.isDirectory()) return true;
    // Git also reports inaccessible repository metadata as an invalid target.
    checkAccessIfPresent(resolve(target, "HEAD"), constants.R_OK);
    let common = target;
    if (process.env.GIT_COMMON_DIR) {
      common = resolve(checkout, process.env.GIT_COMMON_DIR);
    } else {
      const pointer = resolve(target, "commondir");
      const pointerStatus = statSync(pointer, { throwIfNoEntry: false });
      if (pointerStatus && !pointerStatus.isFile()) return false;
      if (pointerStatus) common = resolve(target, readFileSync(pointer, "utf8").replace(/[\r\n]+$/, ""));
    }
    const objects = process.env.GIT_OBJECT_DIRECTORY
      ? resolve(checkout, process.env.GIT_OBJECT_DIRECTORY)
      : resolve(common, "objects");
    checkAccessIfPresent(objects, constants.X_OK);
    checkAccessIfPresent(resolve(common, "refs"), constants.X_OK);
  } catch (error) {
    return missingPath(error);
  }

  // Check the resolved target so Git does not have to resolve a relative gitdir through the marker path.
  try {
    git(checkout, ["rev-parse", "--resolve-git-dir", slash(target)]);
    return false;
  } catch (error) {
    return error.status === 128;
  }
}

function invalidGitFile(checkout, marker) {
  try {
    git(checkout, ["rev-parse", "--resolve-git-dir", slash(marker)]);
    return false;
  } catch (error) {
    if (error.status !== 128) return false;
  }

  let contents;
  try {
    contents = readFileSync(marker, "utf8").replace(/[\r\n]+$/, "");
  } catch (error) {
    return missingPath(error);
  }
  const prefix = "gitdir: ";
  if (!contents.startsWith(prefix)) return true;
  const target = contents.slice(prefix.length).split("\0", 1)[0];
  if (!target) return true;
  // Let the filesystem follow links before processing any parent components.
  const absolute = isAbsolute(target) ? target : `${dirname(marker)}${sep}${target}`;
  try {
    return invalidGitDirectory(checkout, realpathSync.native(absolute));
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
        if (marker.isFile() && marker.size <= 1024 * 1024 && invalidGitFile(checkout, markerPath)) continue;
        throw gitError(`Could not verify a nested Git worktree for ${input}.`, error);
      }
      if (!relative(directory, realpathSync.native(root))) return true;
    }
  }
}

function historyMatches(candidates, name, matchPrefix) {
  if (!name) return candidates;
  const depth = name.split("/").length;
  const prefixes = new Set(candidates.map((entry) => entry.split("/", depth).join("/")));
  const prefix = matchPrefix(prefixes, name);
  return prefix === undefined ? [] : candidates.filter((entry) => entry === prefix || entry.startsWith(`${prefix}/`));
}

function physicalDirectoryPrefixes(directories, name, sameDirectory) {
  const folded = foldCase(name);
  return [...directories].filter((prefix) => foldCase(prefix) === folded && sameDirectory(prefix, name));
}

function untrackedEntries(root) {
  // Git can list an untracked nested repository as a directory placeholder.
  return tokens(git(root, ["ls-files", "-z", "--others", "--exclude-standard"]));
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
    const untracked = untrackedEntries(root);
    const nestedDirectories = untracked.filter((name) => name.endsWith("/"));
    const current = new Set([...tracked, ...untracked.filter((name) => !name.endsWith("/"))]);
    const checkedParents = new Map();
    const listings = new Map();
    const realDirectories = new Map();
    const realDirectory = (name) => {
      const path = resolve(checkout, name);
      if (!realDirectories.has(path)) {
        try {
          realDirectories.set(path, realpathSync.native(path));
        } catch (error) {
          if (!missingPath(error) && !unavailablePath(error)) throw error;
          realDirectories.set(path, undefined);
        }
      }
      return realDirectories.get(path);
    };
    const sameDirectory = (left, right) => {
      if (left === right) return true;
      const physical = realDirectory(left);
      return physical !== undefined && physical === realDirectory(right);
    };
    const matchingFile = (files, name) => {
      const match = matchingSpelling(files, name);
      if (match === undefined || dirname(match) === dirname(name)) return match;
      if (!realDirectory(dirname(name)) || sameDirectory(dirname(match), dirname(name))) return match;
      return undefined;
    };
    const directoryLookup = (directories) => {
      const recovered = new Map();
      return (name) => {
        if (!name) return name;
        if (!recovered.has(name)) recovered.set(name, directorySpelling(directories(), name, sameDirectory) ?? name);
        return recovered.get(name);
      };
    };
    let indexedDirectories;
    const existingDirectories = () => (indexedDirectories ??= directoryNames(tracked));
    const indexedDirectory = directoryLookup(existingDirectories);
    let currentDirectories;
    const listedDirectories = () => (currentDirectories ??= directoryNames(current));
    let history = base === undefined ? undefined : explicitPathBase(root, base);
    let localHistory;
    const localDeletionCache = new Map();
    let deletions;
    let deletedDirectories;
    let candidates;
    let historyDirectories;
    let candidateDirectories;
    const historicalDirectory = directoryLookup(() => historyDirectories);
    const loadHistory = () => {
      if (candidates) return;
      history ??= explicitPathBase(root, base);
      deletions = new Set(explicitDeletions(root, history));
      candidates = [...new Set([...current, ...deletions])];
      deletedDirectories = directoryNames(deletions);
      historyDirectories = new Set([...existingDirectories(), ...deletedDirectories]);
      candidateDirectories = new Set([...listedDirectories(), ...deletedDirectories]);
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
            checked = checkoutParent(checkout, directory, path, anchor);
            checkedParents.set(parentKey, checked);
          }
          const { parent, inside, spellings, prefix, suffix, aliasDepth } = checked;
          const leaf = basename(absolute);
          const entryPath = resolve(parent, leaf);
          const entryName = slash(relative(checkout, entryPath));
          if (inside && gitMetadata(leaf)) throw new Error(`Path refers to Git metadata: ${path}`);
          const entryStat = entryStatus(entryPath);
          const gitName = (recover) => (inside ? [recover(prefix), suffix, leaf].filter(Boolean).join("/") : entryName);
          let requestedName = gitName(indexedDirectory);
          const caseHint = () => {
            const invocationName = slash(relative(checkout, invocation));
            const recover = deletions ? historicalDirectory : indexedDirectory;
            const invocationPrefix = outside(invocationName) ? undefined : recover(invocationName);
            const indexedNames = new Set([...tracked, ...existingDirectories()]);
            const folded = foldCase(requestedName);
            const live = [...new Set([...current, ...listedDirectories()])].filter((candidate) => {
              if (foldCase(candidate) !== folded) return false;
              try {
                return entryStatus(resolve(checkout, candidate)) !== undefined;
              } catch (error) {
                if (!unavailablePath(error)) throw error;
                return false;
              }
            });
            const recorded = matchingSpelling(indexedNames, requestedName, foldCase);
            if (live.length > 1 && (!recorded || !live.every((name) => sameDirectory(recorded, name)))) return "";
            const known = live.length > 1 ? recorded : (live[0] ?? recorded);
            const previous =
              known === undefined && deletions
                ? matchingSpelling(new Set([...deletions, ...deletedDirectories]), requestedName, foldCase)
                : undefined;
            const label = previous ? "Previously tracked" : indexedNames.has(known) ? "Git tracks" : "On disk";
            return formatCaseHint(known ?? previous, requestedName, label, checkout, invocation, invocationPrefix);
          };
          const validateSpelling = (indexed = false) => {
            const components = indexed ? spellings.slice(0, aliasDepth) : spellings;
            for (const [ancestor, part] of components)
              checkedSpelling(ancestor, part, path, listings, { indexed, caseHint });
            return inside && !indexed ? checkedSpelling(parent, leaf, path, listings, { caseHint }) : leaf;
          };
          // The full Git name takes precedence over on-disk case, including for tracked symlinks and gitlinks.
          const indexed = matchingFile(tracked, requestedName);
          if (
            indexed !== undefined &&
            (!entryStat?.isDirectory() || (gitlinks.has(indexed) && sameDirectory(indexed, entryName)))
          ) {
            validateSpelling(true);
            return [indexed];
          }
          const physicalPath = canonicalPath(entryPath);
          const name = slash(relative(checkout, physicalPath));
          if (outside(name)) throw new Error(`Path is outside the checkout: ${path}`);
          if (gitMetadata(name)) throw new Error(`Path refers to Git metadata: ${path}`);
          const isDirectory =
            entryStat?.isDirectory() || (entryStat?.isSymbolicLink() && entryStatus(physicalPath)?.isDirectory());
          const requestedDirectory = (directories) => {
            if (!entryStat?.isDirectory()) return undefined;
            const candidate = matchingSpelling(directories, requestedName);
            return candidate !== undefined && sameDirectory(candidate, name) ? candidate : undefined;
          };
          const directoryGitlink = () => {
            const gitlink = directorySpelling(gitlinks, name, sameDirectory);
            if (gitlink !== undefined) return gitlink;
            const hasOuterFiles = physicalDirectoryPrefixes(listedDirectories(), name, sameDirectory).length > 0;
            if (
              isInSubmodule(gitlinks, name, sameDirectory) ||
              (!hasOuterFiles && isInNestedRepository(checkout, physicalPath, path))
            ) {
              throw new Error(`Name individual files inside this submodule or nested Git worktree: ${path}`);
            }
            return undefined;
          };
          let spelling;
          let spellingError;
          try {
            spelling = validateSpelling(isDirectory && requestedDirectory(existingDirectories()) !== undefined);
          } catch (error) {
            if (!(error instanceof PathCaseError)) throw error;
            spellingError = error;
          }
          if (isDirectory && !spellingError) {
            const gitlink = directoryGitlink();
            if (gitlink !== undefined) return [gitlink];
          }
          if (!entryStat?.isDirectory() && !spellingError) {
            const listed = matchingFile(current, entryName);
            if (listed !== undefined) return [listed];
            const namedPath = inside ? resolve(parent, spelling) : physicalPath;
            const named = slash(relative(checkout, namedPath));
            if (
              entryStat &&
              fileExists(physicalPath) &&
              (isInSubmodule(gitlinks, named, sameDirectory) ||
                gitIgnored(root, named) ||
                isInNestedRepository(checkout, dirname(namedPath), path))
            )
              return [named];
            const target = matchingFile(current, name);
            if (target !== undefined) return [target];
          }

          if (spellingError && !isDirectory && entryStat && fileExists(physicalPath)) {
            const env = { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_LITERAL_PATHSPECS: "0" };
            const typedParts = [...(suffix ? suffix.split("/") : []), leaf];
            const typedSuffix = typedParts.join("/").normalize();
            const physicalParent = slash(relative(checkout, parent));
            const matchesAlias = (deleted) => {
              if (!inside) return false;
              const deletedParent = slash(dirname(deleted));
              if (
                basename(deleted).normalize() === leaf.normalize() &&
                foldCase(deletedParent) === foldCase(physicalParent) &&
                sameDirectory(deletedParent, physicalParent)
              )
                return true;
              if (!prefix) return false;
              const parts = deleted.split("/");
              if (parts.length <= typedParts.length) return false;
              const previousPrefix = parts.slice(0, -typedParts.length).join("/");
              return (
                parts.slice(-typedParts.length).join("/").normalize() === typedSuffix &&
                foldCase(previousPrefix) === foldCase(prefix) &&
                sameDirectory(previousPrefix, prefix)
              );
            };
            let deleted;
            try {
              localHistory ??= history ?? explicitPathBase(root, undefined, env);
              deleted = localDeletion(root, localHistory, {
                name: requestedName,
                prefix,
                matchFile: matchingFile,
                matchesAlias,
                env,
                cache: localDeletionCache,
              });
            } catch (error) {
              throw historyWithSpelling(error, spellingError);
            }
            if (deleted === undefined) throw spellingError;
            validateSpelling(true);
            return [deleted];
          }

          try {
            loadHistory();
          } catch (error) {
            if (!spellingError) throw error;
            if (isDirectory && directorySpelling(existingDirectories(), name, sameDirectory) !== undefined) {
              throw spellingError;
            }
            throw historyWithSpelling(error, spellingError);
          }
          requestedName = gitName(historicalDirectory);
          let selected;
          if (isDirectory) {
            const indexedFolder = requestedDirectory(historyDirectories);
            if (spellingError) {
              validateSpelling(indexedFolder !== undefined);
              const gitlink = directoryGitlink();
              if (gitlink !== undefined) return [gitlink];
            }
            const prefixes = [name, ...physicalDirectoryPrefixes(candidateDirectories, name, sameDirectory)];
            selected = !name
              ? candidates
              : candidates.filter((entry) =>
                  prefixes.some((directoryName) => entry === directoryName || entry.startsWith(`${directoryName}/`)),
                );
          } else {
            const deleted = matchingFile(deletions, requestedName);
            const removedDirectory = matchingFile(deletedDirectories, requestedName);
            if (deleted !== undefined || removedDirectory !== undefined) {
              validateSpelling(true);
              if (removedDirectory === undefined) return [deleted];
              return candidates.filter(
                (entry) => entry === deleted || entry === removedDirectory || entry.startsWith(`${removedDirectory}/`),
              );
            }
            if (spellingError) validateSpelling();
            selected = historyMatches(candidates, name, matchingFile);
          }
          if (selected.length) return selected;
          if (
            isDirectory &&
            nestedDirectories.some((entry) => {
              if (!name) return true;
              const ancestor = entry.split("/", name.split("/").length).join("/");
              return foldCase(ancestor) === foldCase(name) && sameDirectory(ancestor, name);
            })
          )
            throw new Error(`Name individual files inside this submodule or nested Git worktree: ${path}`);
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
  return [...new Set([...diff(mergeBase, "HEAD"), ...index, ...diff(), ...untrackedEntries(root)])].sort(compare);
}

function checkoutFileName(checkout, file) {
  try {
    const physicalPath = realpathSync.native(resolve(checkout, file));
    const name = slash(relative(checkout, physicalPath));
    if (!outside(name) && !gitMetadata(name) && fileExists(physicalPath)) return name;
  } catch (error) {
    if (!missingPath(error) && !unavailablePath(error)) throw error;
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
const performanceSpec = "tests/e2e/browser-performance.spec.ts";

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
      const separate = [diagnosticsSpec, performanceSpec, productionSpecs[0], productionSpecs[2]];
      const normal = files.filter((file) => !separate.includes(file));
      const production = files.filter((file) => productionSpecs.includes(file));
      return [
        ...(normal.length ? [["test:e2e", ...normal.map(escapedSpec)]] : []),
        ...(files.includes("tests/e2e/notes.spec.ts") ? [["test:e2e:mobile-sidebar"]] : []),
        ...(production.length ? [["test:e2e:production", ...production.map(escapedSpec)]] : []),
        ...(files.includes(diagnosticsSpec) ? [["test:e2e:diagnostics"]] : []),
        ...(files.includes(performanceSpec) ? [["perf:browser"]] : []),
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
    return spawnSync(process.execPath, [entry, ...args], { cwd: root, env: childEnv, stdio: "inherit" });
  }
  return spawnSync(entry, args, { cwd: root, env: childEnv, stdio: "inherit" });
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
