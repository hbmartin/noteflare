import assert from "node:assert/strict";
import childProcess, { execFileSync, spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { changedPaths, commandsFor, runPnpm, selectTests } from "../../scripts/test-changed.mjs";

const root = resolve(import.meta.dirname, "../..");
const noImports = async () => [];
const gitIn = (cwd, ...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
const fetchAttempted = ({ event, argv }) => event === "child_start" && argv?.includes("fetch");

function initRepo(directory) {
  mkdirSync(directory);
  gitIn(directory, "init", "-b", "main");
  gitIn(directory, "config", "user.email", "tests@example.test");
  gitIn(directory, "config", "user.name", "Selector Test");
}

function selectFromCli(directory, ...args) {
  return spawnSync(
    process.execPath,
    [resolve(root, "scripts/test-changed.mjs"), "--dry-run", "--suite", "unit", ...args],
    {
      cwd: directory,
      env: { ...process.env, INIT_CWD: directory },
      encoding: "utf8",
    },
  );
}

function gitTrace(path) {
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

await test("collects committed, staged, unstaged, untracked, deleted, and renamed paths", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-test-selection-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: temporary, stdio: "pipe" });
  const write = (path, contents) => writeFileSync(resolve(temporary, path), contents);
  git("init", "-b", "main");
  git("config", "user.email", "tests@example.test");
  git("config", "user.name", "Selector Test");
  write("old name.ts", "export const step = 1;\n");
  write("deleted.ts", "export const deleted = true;\n");
  write("modified.ts", "export const modified = 1;\n");
  git("add", ".");
  git("commit", "-m", "base");
  git("checkout", "-b", "feature");
  write("committed.ts", "export const committed = 1;\n");
  git("add", "committed.ts");
  git("commit", "-m", "committed change");
  git("mv", "old name.ts", "new name.ts");
  rmSync(resolve(temporary, "deleted.ts"));
  write("modified.ts", "export const modified = 2;\n");
  write("untracked.ts", "export const staged = false;\n");
  assert.deepEqual(changedPaths(temporary, { staged: true }), ["new name.ts", "old name.ts"]);
  assert.deepEqual(changedPaths(temporary, { base: "main" }), [
    "committed.ts",
    "deleted.ts",
    "modified.ts",
    "new name.ts",
    "old name.ts",
    "untracked.ts",
  ]);
  assert.deepEqual(changedPaths(temporary, { paths: ["new name.ts", "deleted.ts", "new name.ts"] }), [
    "deleted.ts",
    "new name.ts",
  ]);
  assert.deepEqual(changedPaths(temporary, { paths: ["."] }), changedPaths(temporary, { base: "main" }));
  assert.throws(() => changedPaths(temporary, { paths: ["../outside.ts"] }), /outside the checkout/);
});

await test("recognizes explicit deletions in HEAD and the merge base and rejects unknown paths", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-explicit-paths-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const git = (...args) => execFileSync("git", args, { cwd: temporary, stdio: "pipe" });
  const cwd = resolve(temporary, "nested");
  mkdirSync(cwd);
  const write = (name) => writeFileSync(resolve(cwd, name), name);
  git("init", "-b", "trunk");
  git("config", "user.email", "tests@example.test");
  git("config", "user.name", "Selector Test");
  write("committed-delete.ts");
  write("kept.ts");
  git("add", ".");
  git("commit", "-m", "base");
  git("checkout", "-b", "feature");
  write("staged-delete.ts");
  git("add", "nested/staged-delete.ts");
  git("rm", "nested/committed-delete.ts");
  git("commit", "-m", "feature changes");
  git("rm", "nested/staged-delete.ts");
  write("untracked.ts");

  assert.deepEqual(
    changedPaths(temporary, { cwd, base: "trunk", paths: ["committed-delete.ts", "staged-delete.ts", "untracked.ts"] }),
    ["nested/committed-delete.ts", "nested/staged-delete.ts", "nested/untracked.ts"],
  );
  assert.deepEqual(changedPaths(temporary, { cwd, paths: ["."] }), [
    "nested/kept.ts",
    "nested/staged-delete.ts",
    "nested/untracked.ts",
  ]);
  assert.throws(() => changedPaths(temporary, { cwd, paths: ["committed-delete.ts"] }), /Supply --base <ref>/);
  assert.throws(() => changedPaths(temporary, { cwd, base: "typo", paths: ["kept.ts"] }), /Cannot resolve --base typo/);
  assert.deepEqual(changedPaths(temporary, { base: "trunk", paths: ["nested"] }), [
    "nested/committed-delete.ts",
    "nested/kept.ts",
    "nested/staged-delete.ts",
    "nested/untracked.ts",
  ]);
  const dryRun = spawnSync(
    process.execPath,
    [
      resolve(root, "scripts/test-changed.mjs"),
      "--dry-run",
      "--suite",
      "tooling",
      "--base",
      "trunk",
      "--",
      "committed-delete.ts",
    ],
    { cwd, env: { ...process.env, INIT_CWD: cwd }, encoding: "utf8" },
  );
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /Changed paths:\n  nested\/committed-delete\.ts/);

  git("branch", "main", "trunk");
  assert.deepEqual(changedPaths(temporary, { cwd, paths: [resolve(cwd, "kept.ts")] }), ["nested/kept.ts"]);
  for (const path of ["typo.ts", "nested/kept.ts"])
    assert.throws(() => changedPaths(temporary, { cwd, paths: [path] }), {
      message:
        `No tracked, untracked, or recently deleted file matches "${path}" from ${cwd}. ` +
        "Use a path relative to the invocation directory or an absolute path in this checkout.",
    });
});

await test("accepts symlinked checkout paths and explicitly named ignored files inside the checkout", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-symlink-paths-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  const alias = resolve(temporary, "alias");
  const outside = resolve(temporary, "outside");
  mkdirSync(resolve(checkout, "src"), { recursive: true });
  mkdirSync(outside);
  symlinkSync(checkout, alias, "junction");
  symlinkSync(resolve(checkout, "src"), resolve(checkout, "src-alias"), "junction");
  symlinkSync(outside, resolve(checkout, "escape"), "junction");
  symlinkSync(resolve(checkout, "src"), resolve(outside, "return"), "junction");
  const git = (...args) => execFileSync("git", args, { cwd: checkout, stdio: "pipe" });
  git("init", "-b", "main");
  git("config", "user.email", "tests@example.test");
  git("config", "user.name", "Selector Test");
  writeFileSync(resolve(checkout, ".gitignore"), "/src/generated.html\n/src-alias\n/escape\n");
  for (const name of ["kept.ts", "removed.ts", "generated.html"]) writeFileSync(resolve(checkout, "src", name), "");
  writeFileSync(resolve(outside, "escape.ts"), "");
  git("add", ".");
  git("commit", "-m", "base");
  git("rm", "src/removed.ts");

  assert.deepEqual(
    changedPaths(checkout, { paths: [resolve(alias, "src/kept.ts"), resolve(alias, "src/removed.ts")] }),
    ["src/kept.ts", "src/removed.ts"],
  );
  const cwd = resolve(alias, "src");
  assert.deepEqual(changedPaths(checkout, { paths: ["src-alias/kept.ts"] }), ["src/kept.ts"]);
  assert.deepEqual(changedPaths(checkout, { cwd, paths: ["."] }), ["src/kept.ts", "src/removed.ts"]);
  assert.deepEqual(changedPaths(checkout, { cwd, paths: ["generated.html"] }), ["src/generated.html"]);
  if (process.platform === "win32" && /^[a-z]:/i.test(alias)) {
    const absolute = resolve(alias, "src/kept.ts");
    const lowercaseDrive = absolute[0].toLowerCase() + absolute.slice(1);
    assert.deepEqual(changedPaths(checkout, { paths: [lowercaseDrive] }), ["src/kept.ts"]);
  }
  for (const path of ["src/Kept.ts", "src/Generated.html", "Src/kept.ts"]) {
    const error = existsSync(resolve(checkout, path)) ? /Path case does not match/ : /No tracked, untracked/;
    assert.throws(() => changedPaths(checkout, { paths: [path] }), error);
  }
  assert.throws(() => changedPaths(checkout, { paths: ["src/Kept.ts"] }), /Git tracks "src\/kept\.ts"/);
  assert.throws(() => changedPaths(checkout, { paths: [".git/HEAD"] }), /Path refers to Git metadata/);
  assert.throws(() => changedPaths(checkout, { paths: [resolve(alias, ".git/HEAD")] }), /Path refers to Git metadata/);
  assert.deepEqual(changedPaths(checkout), ["src/removed.ts"]);
  for (const name of ["escape.ts", "missing.ts"])
    assert.throws(() => changedPaths(checkout, { paths: [`escape/${name}`] }), /outside the checkout/);
  assert.throws(
    () => changedPaths(checkout, { paths: [resolve(temporary, "OUTSIDE/escape.ts")] }),
    /outside the checkout/,
  );
  assert.throws(
    () => changedPaths(checkout, { paths: [resolve(alias, "escape/return/kept.ts")] }),
    /outside the checkout/,
  );
});

await test("reads a deletion under a directory replaced by a file", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-replaced-directory-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const old = resolve(checkout, "old");
  mkdirSync(old);
  writeFileSync(resolve(old, "bar.ts"), "");
  gitIn(checkout, "add", ".");
  gitIn(checkout, "commit", "-m", "base");
  gitIn(checkout, "switch", "-c", "feature");
  rmSync(old, { recursive: true });
  writeFileSync(old, "replacement file");
  gitIn(checkout, "add", "-A");
  gitIn(checkout, "commit", "-m", "replace directory");

  assert.deepEqual(changedPaths(checkout, { paths: ["old/bar.ts"] }), ["old/bar.ts"]);
  assert.throws(() => changedPaths(checkout, { paths: ["old/typo.ts"] }), /No tracked, untracked/);
});

await test("matches equivalent Unicode spellings and keeps the Git name", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-unicode-path-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const composed = "caf\u00e9";
  const decomposed = composed.normalize("NFD");
  mkdirSync(resolve(checkout, decomposed));
  writeFileSync(resolve(checkout, decomposed, "kept.ts"), "");
  writeFileSync(resolve(checkout, decomposed, "deleted.ts"), "");
  gitIn(checkout, "add", ".");
  gitIn(checkout, "commit", "-m", "base");
  const names = gitIn(checkout, "ls-files", "-z").toString().split("\0").filter(Boolean);
  const kept = names.find((name) => name.endsWith("/kept.ts"));
  rmSync(resolve(checkout, decomposed, "deleted.ts"));

  for (const name of [composed, decomposed]) {
    assert.deepEqual(changedPaths(checkout, { paths: [`${name}/kept.ts`] }), [kept]);
    assert.deepEqual(changedPaths(checkout, { paths: [name] }), names);
  }
  assert.deepEqual(changedPaths(checkout, { cwd: resolve(checkout, decomposed), paths: ["kept.ts"] }), [kept]);
});

await test(
  "selects an untracked macOS directory when Git precomposes its name",
  { skip: process.platform !== "darwin" },
  (t) => {
    const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-untracked-unicode-"));
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const checkout = resolve(temporary, "checkout");
    initRepo(checkout);
    gitIn(checkout, "config", "core.precomposeUnicode", "true");
    const composed = "caf\u00e9";
    const decomposed = composed.normalize("NFD");
    const folder = resolve(checkout, decomposed);
    mkdirSync(folder);
    writeFileSync(resolve(folder, "untracked.ts"), "");

    assert.equal(basename(realpathSync.native(folder)), decomposed);
    const expected = [`${composed}/untracked.ts`];
    assert.equal(gitIn(checkout, "ls-files", "--others", "--exclude-standard", "-z").toString(), `${expected[0]}\0`);
    for (const name of [composed, decomposed]) {
      assert.deepEqual(changedPaths(checkout, { paths: [name] }), expected);
    }
  },
);

await test("does not select a directory with a distinct Unicode-normalized twin", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-distinct-unicode-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  gitIn(checkout, "config", "core.precomposeUnicode", "false");
  const composed = "caf\u00e9";
  const decomposed = composed.normalize("NFD");
  const physicalRoot = realpathSync.native(checkout);
  mkdirSync(resolve(physicalRoot, composed));
  const name = basename(realpathSync.native(resolve(physicalRoot, composed)));
  const twin = name === composed ? decomposed : composed;
  const twinPath = resolve(physicalRoot, twin);
  const untracked = resolve(physicalRoot, name, "extra.ts");
  writeFileSync(untracked, "");
  const blob = gitIn(checkout, "hash-object", "-w", untracked).toString().trim();
  gitIn(checkout, "update-index", "--add", "--cacheinfo", `100644,${blob},${twin}/tracked.ts`);

  if (existsSync(twinPath)) {
    // Model an exact realpath for the twin on hosts that collapse NFC and NFD names.
    const native = realpathSync.native;
    t.mock.method(realpathSync, "native", (path) => (path === twinPath ? twinPath : native(path)));
  } else {
    mkdirSync(twinPath);
  }
  assert.notEqual(realpathSync.native(resolve(physicalRoot, name)), realpathSync.native(twinPath));
  assert.deepEqual(changedPaths(checkout, { paths: [name] }), [`${name}/extra.ts`]);
  rmSync(untracked);
  for (const path of [name, `${name}/tracked.ts`]) {
    assert.throws(() => changedPaths(checkout, { paths: [path] }), /No tracked, untracked/);
  }

  gitIn(checkout, "commit", "-m", "record a file under the other Unicode spelling");
  gitIn(checkout, "rm", "--cached", "--", `${twin}/tracked.ts`);
  writeFileSync(resolve(physicalRoot, name, "TRACKED.ts"), "");
  const path = `${name}/tracked.ts`;
  const error = existsSync(resolve(physicalRoot, path)) ? /Path case does not match/ : /No tracked, untracked/;
  assert.throws(() => changedPaths(checkout, { paths: [path] }), error);
});

await test("selects the full indexed path after case-only renames on disk", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-indexed-case-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  const alias = resolve(temporary, "alias");
  initRepo(checkout);
  const upper = resolve(checkout, "Foo.ts");
  const lower = resolve(checkout, "foo.ts");
  writeFileSync(upper, "");
  if (!existsSync(lower)) {
    t.skip("Requires a case-insensitive filesystem.");
    return;
  }
  mkdirSync(resolve(checkout, "Src/nested"), { recursive: true });
  writeFileSync(resolve(checkout, "Src/item.ts"), "");
  writeFileSync(resolve(checkout, "Src/removed.ts"), "");
  symlinkSync(checkout, alias, "junction");
  gitIn(checkout, "config", "core.ignorecase", "true");
  gitIn(checkout, "add", "Foo.ts", "Src");
  gitIn(checkout, "commit", "-m", "track uppercase spelling");
  assert.throws(() => changedPaths(checkout, { paths: ["foo.ts"] }), /Path case does not match.*Git tracks "Foo\.ts"/);
  const intermediate = resolve(checkout, "temporary-name");
  for (const [from, to] of [
    [upper, lower],
    [resolve(checkout, "Src"), resolve(checkout, "src")],
  ]) {
    renameSync(from, intermediate);
    renameSync(intermediate, to);
  }

  assert(readdirSync(checkout).includes("foo.ts"));
  assert.equal(gitIn(checkout, "status", "--porcelain").toString(), "");
  assert.deepEqual(changedPaths(checkout, { paths: ["Foo.ts", "Src/item.ts", resolve(alias, "Src/item.ts")] }), [
    "Foo.ts",
    "Src/item.ts",
  ]);
  assert.throws(() => changedPaths(checkout, { paths: ["foo.ts"] }), /No tracked, untracked.*Git tracks "Foo\.ts"/);
  assert.throws(
    () => changedPaths(checkout, { paths: ["src/item.ts"] }),
    /No tracked, untracked.*Git tracks "Src\/item\.ts"/,
  );

  const folder = resolve(checkout, "src");
  const folderAlias = resolve(checkout, "folder-alias");
  symlinkSync(folder, folderAlias, "junction");
  for (const cwd of [resolve(checkout, "Src"), folderAlias]) {
    assert.deepEqual(changedPaths(checkout, { cwd, paths: ["item.ts"] }), ["Src/item.ts"]);
  }
  assert.deepEqual(changedPaths(checkout, { cwd: resolve(folder, "nested"), paths: ["../item.ts"] }), ["Src/item.ts"]);
  assert.deepEqual(changedPaths(checkout, { paths: ["folder-alias/item.ts"] }), ["Src/item.ts"]);
  assert.throws(
    () => changedPaths(checkout, { cwd: folder, paths: ["item.ts", "../src/item.ts"] }),
    /No tracked, untracked.*Git tracks/,
  );

  rmSync(resolve(folder, "removed.ts"));
  writeFileSync(resolve(folder, "extra.ts"), "");
  const contents = ["Src/item.ts", "Src/removed.ts", "src/extra.ts"];
  for (const path of ["Src", "src"]) {
    assert.deepEqual(changedPaths(checkout, { paths: [path] }), contents);
  }
  assert.deepEqual(changedPaths(checkout, { cwd: folder, paths: ["."] }), contents);
  assert.throws(() => changedPaths(checkout, { paths: ["sRc"] }), /Path case does not match.*Git tracks "Src"/);

  gitIn(checkout, "rm", "--cached", "--", "Src/item.ts", "Src/removed.ts");
  rmSync(resolve(folder, "item.ts"));
  for (const path of ["Src", "src"]) {
    assert.deepEqual(changedPaths(checkout, { paths: [path] }), contents);
  }
});

await test("keeps distinct checkout directories with different casing separate", (t) => {
  const checkout = mkdtempSync(resolve(tmpdir(), "noteflare-distinct-case-"));
  t.after(() => rmSync(checkout, { recursive: true, force: true }));
  mkdirSync(resolve(checkout, "Src"));
  if (existsSync(resolve(checkout, "src"))) {
    t.skip("Requires a case-sensitive filesystem.");
    return;
  }
  mkdirSync(resolve(checkout, "src"));
  writeFileSync(resolve(checkout, "Src/item.ts"), "");
  writeFileSync(resolve(checkout, "src/extra.ts"), "");
  gitIn(checkout, "init", "-b", "main");
  gitIn(checkout, "add", "Src/item.ts");

  assert.deepEqual(changedPaths(checkout, { paths: ["Src"] }), ["Src/item.ts"]);
  assert.deepEqual(changedPaths(checkout, { paths: ["src"] }), ["src/extra.ts"]);
  assert.throws(
    () => changedPaths(checkout, { cwd: resolve(checkout, "src"), paths: ["item.ts"] }),
    /No tracked, untracked/,
  );
});

await test("selects staged and committed deletions under a case-renamed directory", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-deleted-case-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const indexed = resolve(checkout, "Src");
  const folder = resolve(checkout, "src");
  mkdirSync(indexed);
  if (!existsSync(folder)) {
    t.skip("Requires a case-insensitive filesystem.");
    return;
  }
  for (const directory of ["old", "staged"]) mkdirSync(resolve(indexed, directory));
  for (const file of ["Keep.ts", "Staged.ts", "Committed.ts", "old/a.ts", "staged/b.ts"]) {
    writeFileSync(resolve(indexed, file), "");
  }
  gitIn(checkout, "config", "core.ignorecase", "true");
  gitIn(checkout, "add", ".");
  gitIn(checkout, "commit", "-m", "base");
  gitIn(checkout, "switch", "-c", "feature");
  gitIn(checkout, "rm", "Src/Committed.ts", "Src/old/a.ts");
  gitIn(checkout, "commit", "-m", "delete committed file");
  gitIn(checkout, "rm", "Src/Staged.ts", "Src/staged/b.ts");
  const intermediate = resolve(checkout, "temporary-name");
  renameSync(indexed, intermediate);
  renameSync(intermediate, folder);
  const alias = resolve(checkout, "folder-alias");
  symlinkSync(folder, alias, "junction");

  const assertDeletions = () => {
    for (const file of ["Staged.ts", "Committed.ts"]) {
      const selected = [`Src/${file}`];
      assert.deepEqual(changedPaths(checkout, { paths: [`Src/${file}`, `folder-alias/${file}`] }), selected);
      for (const cwd of [folder, alias]) {
        assert.deepEqual(changedPaths(checkout, { cwd, paths: [file] }), selected);
      }
      assert.throws(() => changedPaths(checkout, { paths: [`src/${file}`] }), /Previously tracked "Src\//);
    }
    for (const { directory, selected } of [
      { directory: "old", selected: ["Src/old/a.ts"] },
      { directory: "staged", selected: ["Src/staged/b.ts"] },
    ]) {
      assert.deepEqual(changedPaths(checkout, { paths: [`Src/${directory}`] }), selected);
      assert.deepEqual(changedPaths(checkout, { paths: [`folder-alias/${directory}`] }), selected);
      assert.deepEqual(changedPaths(checkout, { cwd: folder, paths: [directory] }), selected);
    }
  };
  assertDeletions();
  for (const file of ["Keep.ts", "Staged.ts", "Committed.ts"]) {
    const failed = selectFromCli(folder, "--", file.toLowerCase());
    assert.equal(failed.status, 1);
    const [, label, hint] = /(Git tracks|Previously tracked) ("[^"\r\n]+")\./.exec(failed.stderr) ?? [];
    assert.equal(label, file === "Keep.ts" ? "Git tracks" : "Previously tracked");
    assert.equal(hint, JSON.stringify(file));
    const retried = selectFromCli(folder, "--", JSON.parse(hint));
    assert.equal(retried.status, 0, retried.stderr);
    assert(retried.stdout.includes(`  Src/${file}\n`));
  }
  gitIn(checkout, "rm", "--cached", "--", "Src/Keep.ts");
  rmSync(resolve(folder, "Keep.ts"));
  assertDeletions();
});

await test("keeps exact rename sources and suggests the live untracked spelling for a typo", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-rename-case-hint-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const old = "Foo[bar].ts";
  writeFileSync(resolve(checkout, old), "");
  if (!existsSync(resolve(checkout, old.toLowerCase()))) {
    t.skip("Requires a case-insensitive filesystem.");
    return;
  }
  writeFileSync(resolve(checkout, "Hint.ts"), "");
  mkdirSync(resolve(checkout, "Src"));
  writeFileSync(resolve(checkout, "Src/Last.ts"), "");
  gitIn(checkout, "add", ".");
  gitIn(checkout, "commit", "-m", "base");
  gitIn(checkout, "switch", "-c", "feature");
  gitIn(checkout, "mv", old, "temporary-file");
  gitIn(checkout, "mv", "temporary-file", "FOO[bar].ts");
  assert.deepEqual(changedPaths(checkout, { paths: [old] }), [old]);
  const savedLiteralPathspecs = process.env.GIT_LITERAL_PATHSPECS;
  process.env.GIT_LITERAL_PATHSPECS = "1";
  try {
    assert.deepEqual(changedPaths(checkout, { paths: [old] }), [old]);
  } finally {
    if (savedLiteralPathspecs === undefined) delete process.env.GIT_LITERAL_PATHSPECS;
    else process.env.GIT_LITERAL_PATHSPECS = savedLiteralPathspecs;
  }
  gitIn(checkout, "commit", "-m", "rename file by case");
  assert.deepEqual(changedPaths(checkout, { paths: [old] }), [old]);

  gitIn(checkout, "rm", "Src/Last.ts");
  mkdirSync(resolve(checkout, "src"), { recursive: true });
  writeFileSync(resolve(checkout, "src/LAST.ts"), "");
  assert.deepEqual(changedPaths(checkout, { cwd: resolve(checkout, "src"), paths: ["Last.ts"] }), ["Src/Last.ts"]);

  gitIn(checkout, "rm", "Hint.ts");
  writeFileSync(resolve(checkout, "HINT.ts"), "");
  const failed = selectFromCli(checkout, "--", "hint.ts");
  assert.equal(failed.status, 1);
  const hint = /On disk ("[^"\r\n]+")\./.exec(failed.stderr)?.[1];
  assert.equal(hint, '"HINT.ts"');
  const retried = selectFromCli(checkout, "--", JSON.parse(hint));
  assert.equal(retried.status, 0, retried.stderr);
  assert(retried.stdout.includes("  HINT.ts\n"));
});

await test("selects Unicode rename sources by the recorded name from the root and directory aliases", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-unicode-rename-source-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  gitIn(checkout, "config", "core.precomposeUnicode", "true");
  const oldFile = "Café.ts";
  const oldDir = resolve(checkout, "Ädir");
  const newDir = resolve(checkout, "ädir");
  mkdirSync(oldDir);
  if (!existsSync(newDir)) {
    t.skip("Requires a filesystem that folds non-ASCII case.");
    return;
  }
  writeFileSync(resolve(checkout, oldFile), "");
  writeFileSync(resolve(oldDir, "Fête.ts"), "");
  gitIn(checkout, "add", ".");
  gitIn(checkout, "commit", "-m", "record composed names");
  gitIn(checkout, "switch", "-c", "feature");
  gitIn(checkout, "mv", oldFile, "temporary-file");
  gitIn(checkout, "mv", "temporary-file", "CAFÉ.ts");
  gitIn(checkout, "rm", "--cached", "--", "Ädir/Fête.ts");
  const intermediate = resolve(checkout, "temporary-directory");
  renameSync(oldDir, intermediate);
  renameSync(intermediate, newDir);
  renameSync(resolve(newDir, "Fête.ts"), resolve(newDir, "temporary-file"));
  renameSync(resolve(newDir, "temporary-file"), resolve(newDir, "FÊTE.ts"));
  const alias = resolve(checkout, "alias");
  symlinkSync(newDir, alias, "junction");

  const assertRenameSources = () => {
    for (const form of ["NFC", "NFD"]) {
      const argument = oldFile.normalize(form);
      const leaf = "Fête.ts".normalize(form);
      if (existsSync(resolve(newDir, "FÊTE.ts".normalize(form)))) {
        for (const path of [`ädir/${leaf}`, `alias/${leaf}`, resolve(newDir, leaf)]) {
          assert.deepEqual(changedPaths(checkout, { paths: [argument, path] }), [oldFile, "Ädir/Fête.ts"]);
        }
        for (const cwd of [newDir, alias]) {
          assert.deepEqual(changedPaths(checkout, { cwd, paths: [leaf] }), ["Ädir/Fête.ts"]);
        }
        continue;
      }
      // A distinct Unicode spelling can identify a missing file on this filesystem.
      assert.deepEqual(changedPaths(checkout, { paths: [argument] }), [oldFile]);
    }
  };
  assertRenameSources();
  gitIn(checkout, "add", "ädir");
  gitIn(checkout, "commit", "-m", "rename by case");
  assertRenameSources();

  // Simulate oversized command output without putting tens of megabytes in the fixture.
  const bufferSizes = [];
  const realExec = childProcess.execFileSync;
  let outputMiB = 17;
  t.mock.method(childProcess, "execFileSync", (file, args, options) => {
    if (file === "git" && args[0] === "diff" && args.includes("--diff-filter=D")) {
      bufferSizes.push(options.maxBuffer / (1024 * 1024));
      if (options.maxBuffer < outputMiB * 1024 * 1024)
        throw Object.assign(new Error("spawnSync git ENOBUFS"), { code: "ENOBUFS" });
      return `${oldFile}\0`;
    }
    return realExec(file, args, options);
  });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(changedPaths(checkout, { paths: [oldFile] }), [oldFile]);
    assert.deepEqual(bufferSizes.slice(0, 2), [16, 64]);
    outputMiB = 65;
    assert.throws(
      () => changedPaths(checkout, { paths: [oldFile] }),
      /Local Git deletion history exceeds the output limit/,
    );
    assert.deepEqual(changedPaths(checkout, { paths: ["CAFÉ.ts"] }), ["CAFÉ.ts"]);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

await test("prints a case correction that can be retried from the invocation directory", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-case-hint-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const cwd = resolve(checkout, "sub");
  mkdirSync(resolve(cwd, "Docs"), { recursive: true });
  writeFileSync(resolve(cwd, "Foo.ts"), "");
  writeFileSync(resolve(cwd, "Docs/page.md"), "");
  gitIn(checkout, "add", "sub");

  for (const [argument, path, selected] of [
    ["foo.ts", "Foo.ts", "sub/Foo.ts"],
    ["docs", "Docs", "sub/Docs/page.md"],
  ]) {
    const failure = selectFromCli(cwd, "--", argument);
    assert.equal(failure.status, 1);
    const hint = /Git tracks ("[^"\r\n]+")./.exec(failure.stderr)?.[1];
    assert.equal(hint, JSON.stringify(path));
    const retried = selectFromCli(cwd, "--", JSON.parse(hint));
    assert.equal(retried.status, 0, retried.stderr);
    assert(retried.stdout.includes(`  ${selected}\n`));
  }
});

await test("retains the indexed case hint when a live hint probe fails", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-inaccessible-case-hint-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const file = resolve(realpathSync.native(checkout), "Foo.ts");
  writeFileSync(file, "");
  gitIn(checkout, "add", "Foo.ts");
  const originalLstat = fs.lstatSync;
  let code;
  t.mock.method(fs, "lstatSync", (path, options) => {
    if (path === file) throw Object.assign(new Error("Unavailable live hint"), { code });
    return originalLstat(path, options);
  });
  syncBuiltinESMExports();
  try {
    for (code of ["EACCES", "EPERM", "ELOOP"]) {
      assert.throws(() => changedPaths(checkout, { paths: ["foo.ts"] }), /Git tracks "Foo\.ts"/);
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

await test(
  "selects indexed files beneath a directory that can be traversed but not listed",
  { skip: process.platform === "win32" },
  (t) => {
    const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-unlisted-directory-"));
    const checkout = resolve(temporary, "checkout");
    const restricted = resolve(checkout, "restricted");
    const child = resolve(restricted, "child");
    t.after(() => {
      if (existsSync(restricted)) chmodSync(restricted, 0o755);
      rmSync(temporary, { recursive: true, force: true });
    });
    initRepo(checkout);
    mkdirSync(child, { recursive: true });
    writeFileSync(resolve(checkout, ".gitignore"), "*.generated.ts\n");
    writeFileSync(resolve(child, "tracked.ts"), "");
    writeFileSync(resolve(child, "ignored.generated.ts"), "");
    gitIn(checkout, "add", ".");
    chmodSync(restricted, 0o111);
    try {
      readdirSync(restricted);
      t.skip("Current user can list directories without read permission.");
      return;
    } catch (error) {
      assert.match(error.code, /^(EACCES|EPERM)$/);
    }

    assert.deepEqual(changedPaths(checkout, { paths: ["restricted/child/tracked.ts"] }), [
      "restricted/child/tracked.ts",
    ]);
    assert.throws(
      () => changedPaths(checkout, { paths: ["restricted/child/ignored.generated.ts"] }),
      /Could not verify the spelling of restricted\/child\/ignored\.generated\.ts/,
    );
  },
);

await test("selects a submodule root or nested files and gives guidance for nested directories", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-nested-repositories-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  const source = resolve(temporary, "source");
  const nested = resolve(checkout, "pkg/inner");
  initRepo(checkout);
  initRepo(source);
  mkdirSync(resolve(checkout, "pkg"));
  initRepo(nested);
  writeFileSync(resolve(checkout, "pkg/outer.ts"), "");
  gitIn(checkout, "add", "pkg/outer.ts");
  gitIn(checkout, "commit", "-m", "base");
  mkdirSync(resolve(source, "subdir"));
  mkdirSync(resolve(nested, "subdir"));
  writeFileSync(resolve(source, "file.ts"), "submodule file");
  writeFileSync(resolve(source, "subdir/file.ts"), "nested submodule file");
  writeFileSync(resolve(nested, "file.ts"), "nested file");
  gitIn(source, "add", ".");
  gitIn(source, "commit", "-m", "source");
  gitIn(checkout, "-c", "protocol.file.allow=always", "submodule", "add", pathToFileURL(source).href, "vendor");
  gitIn(checkout, "commit", "-m", "record initial submodule commit");

  assert.deepEqual(changedPaths(checkout, { paths: ["vendor/file.ts", "pkg/inner/file.ts"] }), [
    "pkg/inner/file.ts",
    "vendor/file.ts",
  ]);
  for (const path of ["vendor/subdir", "pkg/inner", "pkg/inner/subdir"])
    assert.throws(
      () => changedPaths(checkout, { paths: [path] }),
      /Name individual files inside this submodule or nested Git worktree/,
    );
  assert.deepEqual(changedPaths(checkout, { paths: ["pkg"] }), ["pkg/outer.ts"]);
  assert.deepEqual(changedPaths(checkout, { paths: ["."] }), [".gitmodules", "pkg/outer.ts", "vendor"]);
  assert.deepEqual(changedPaths(checkout), ["pkg/inner/"]);
  assert.deepEqual(changedPaths(checkout, { staged: true }), []);
  mkdirSync(resolve(checkout, "empty-parent"));
  initRepo(resolve(checkout, "empty-parent/inner"));
  writeFileSync(resolve(checkout, "empty-parent/inner/file.ts"), "nested input");
  const empty = selectFromCli(checkout, "--", "empty-parent");
  assert.equal(empty.status, 1);
  assert.match(empty.stderr, /Name individual files inside this submodule or nested Git worktree/);
  for (const path of ["vendor/.git", "pkg/inner/.git/HEAD"])
    assert.throws(() => changedPaths(checkout, { paths: [path] }), /Path refers to Git metadata/);

  const vendor = resolve(checkout, "vendor");
  gitIn(
    vendor,
    "-c",
    "user.name=Selector Test",
    "-c",
    "user.email=tests@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "new revision",
  );
  gitIn(checkout, "add", "vendor");
  assert.deepEqual(changedPaths(checkout, { staged: true }), ["vendor"]);
  assert.deepEqual(changedPaths(checkout, { paths: ["vendor"] }), ["vendor"]);
  const alternate = resolve(checkout, "Vendor");
  const caseInsensitive = existsSync(alternate);
  const intermediate = resolve(checkout, "temporary-vendor");
  if (caseInsensitive) {
    renameSync(vendor, intermediate);
    renameSync(intermediate, alternate);
    for (const path of ["vendor", "Vendor"]) assert.deepEqual(changedPaths(checkout, { paths: [path] }), ["vendor"]);
    renameSync(alternate, intermediate);
    renameSync(intermediate, vendor);
  }
  gitIn(checkout, "submodule", "deinit", "-f", "vendor");
  assert(!existsSync(resolve(vendor, "file.ts")));
  assert.deepEqual(changedPaths(checkout, { paths: ["vendor"] }), ["vendor"]);
  if (caseInsensitive) {
    mkdirSync(vendor, { recursive: true });
    renameSync(vendor, intermediate);
    renameSync(intermediate, alternate);
    assert.deepEqual(changedPaths(checkout, { paths: ["Vendor"] }), ["vendor"]);
  }
});

await test("uses untracked nested directories to select default suites", async (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-nested-impact-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  gitIn(checkout, "commit", "--allow-empty", "-m", "base");
  for (const { path, expected } of [
    { path: "src/worker/vendor-lib", expected: ["unit", "worker", "e2e", "bombadil"] },
    { path: "tests/vendor-lib", expected: ["unit", "worker"] },
  ]) {
    mkdirSync(resolve(checkout, path, ".."), { recursive: true });
    const nested = resolve(checkout, path);
    initRepo(nested);
    writeFileSync(resolve(nested, "file.ts"), "nested input");
    const paths = changedPaths(checkout);
    assert.deepEqual(paths, [`${path}/`]);
    const suites = await selectTests(checkout, paths, expected, noImports);
    for (const lane of expected) assert.equal(suites.get(lane).all, true, lane);
    rmSync(nested, { recursive: true, force: true });
  }
});

await test("selects outer files and deletions beneath a stale Git marker", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-stale-git-directory-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  mkdirSync(resolve(checkout, "stale/sub"), { recursive: true });
  writeFileSync(resolve(checkout, "stale/sub/removed.ts"), "");
  gitIn(checkout, "add", ".");
  gitIn(checkout, "commit", "-m", "track original file");
  writeFileSync(resolve(checkout, "stale/outer.ts"), "");
  writeFileSync(resolve(checkout, "stale/sub/inner.ts"), "");
  gitIn(checkout, "rm", "stale/sub/removed.ts");
  writeFileSync(resolve(checkout, "stale/.git"), "gitdir: ../.git/modules/removed-submodule\n");

  assert.deepEqual(changedPaths(checkout, { paths: ["stale"] }), [
    "stale/outer.ts",
    "stale/sub/inner.ts",
    "stale/sub/removed.ts",
  ]);
  assert.deepEqual(changedPaths(checkout, { paths: ["stale/sub"] }), ["stale/sub/inner.ts", "stale/sub/removed.ts"]);

  rmSync(resolve(checkout, "stale/outer.ts"));
  rmSync(resolve(checkout, "stale/sub/inner.ts"));
  mkdirSync(resolve(temporary, "not-a-repo"));
  const execGit = childProcess.execFileSync;
  t.mock.method(childProcess, "execFileSync", (file, args, options) => {
    try {
      return execGit(file, args, options);
    } catch (error) {
      if (file === "git" && args.includes("--resolve-git-dir") && error.status === 128) {
        // Git 2.56.1 reports the marker path. A preceding warning can also vary by installation.
        error.stderr = `warning: example warning\nfatal: gitfile does not point to a valid repository: ${resolve(checkout, "stale/.git")}\n`;
      }
      throw error;
    }
  });
  syncBuiltinESMExports();
  try {
    for (const marker of [
      "gitdir: ../.git/modules/removed-submodule\n",
      "invalid gitfile\n",
      "gitdir: \n",
      "gitdir: ../../not-a-repo\n",
    ]) {
      writeFileSync(resolve(checkout, "stale/.git"), marker);
      for (const path of ["stale", "stale/sub"]) {
        assert.deepEqual(changedPaths(checkout, { paths: [path] }), ["stale/sub/removed.ts"]);
      }
    }
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  }

  rmSync(resolve(checkout, "stale/.git"));
  gitIn(resolve(checkout, "stale"), "init", "-b", "main");
  writeFileSync(resolve(checkout, ".git/info/exclude"), "/stale/\n");
  writeFileSync(resolve(checkout, "stale/sub/.git"), "gitdir: ../missing-metadata\n");
  assert.throws(
    () => changedPaths(checkout, { paths: ["stale/sub"] }),
    /Name individual files inside this submodule or nested Git worktree/,
  );

  gitIn(checkout, "worktree", "add", "-b", "linked", resolve(checkout, "linked"));
  assert.throws(
    () => changedPaths(checkout, { paths: ["linked"] }),
    /Name individual files inside this submodule or nested Git worktree/,
  );
});

await test("accepts outer ignored files even when a parent has unusable Git metadata", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-ignored-nested-markers-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  writeFileSync(resolve(checkout, ".gitignore"), "/broken/\n/bare/\n");
  mkdirSync(resolve(checkout, "broken"));
  mkdirSync(resolve(checkout, "bare"));
  writeFileSync(resolve(checkout, "broken/.git"), "gitdir: ../missing-worktree\n");
  gitIn(checkout, "init", "--bare", resolve(checkout, "bare/.git"));
  writeFileSync(resolve(checkout, "broken/generated.ts"), "");
  writeFileSync(resolve(checkout, "bare/generated.ts"), "");

  assert.deepEqual(changedPaths(checkout, { paths: ["broken/generated.ts", "bare/generated.ts"] }), [
    "bare/generated.ts",
    "broken/generated.ts",
  ]);
  mkdirSync(resolve(checkout, "bare-pointer"));
  writeFileSync(resolve(checkout, "bare-pointer/.git"), "gitdir: ../bare/.git\n");
  mkdirSync(resolve(checkout, "nul-pointer"));
  writeFileSync(resolve(checkout, "nul-pointer/.git"), "gitdir: ../bare/.git\0ignored\n");
  for (const path of ["bare", "bare-pointer", "nul-pointer"]) {
    const probe = selectFromCli(checkout, "--", path);
    assert.equal(probe.status, 1, `Expected a worktree error for ${path}.`);
    assert(probe.stderr.includes(`Could not verify a nested Git worktree for ${path}.`));
    assert.match(probe.stderr, /must be run in a work tree/);
  }
  if (process.platform !== "win32") {
    const objects = resolve(checkout, "bare/.git/objects");
    chmodSync(objects, 0);
    try {
      const inaccessible = selectFromCli(checkout, "--", "bare-pointer");
      assert.equal(inaccessible.status, 1);
      assert.match(inaccessible.stderr, /Could not verify a nested Git worktree for bare-pointer/);
    } finally {
      chmodSync(objects, 0o755);
    }
  }
});

await test(
  "resolves a gitfile through a symlink before its parent component",
  { skip: process.platform === "win32" },
  (t) => {
    const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-symlink-gitfile-"));
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const checkout = resolve(temporary, "checkout");
    initRepo(checkout);
    const directory = resolve(checkout, "pointer");
    const marker = resolve(realpathSync.native(checkout), "pointer/.git");
    const bare = resolve(temporary, "bare");
    mkdirSync(directory);
    mkdirSync(resolve(bare, "child"), { recursive: true });
    gitIn(temporary, "init", "--bare", resolve(bare, ".git"));
    symlinkSync(resolve(bare, "child"), resolve(directory, "link"), "dir");
    const verify = () => {
      for (const ending of ["\n", "\0ignored\n"]) {
        writeFileSync(marker, `gitdir: link/../.git${ending}`);
        assert.throws(
          () => changedPaths(checkout, { paths: ["pointer"] }),
          /Could not verify a nested Git worktree for pointer\.\n.*must be run in a work tree/,
        );
      }
    };
    verify();

    const execGit = childProcess.execFileSync;
    t.mock.method(childProcess, "execFileSync", (file, args, options) => {
      if (file === "git" && args[0] === "rev-parse" && args[1] === "--resolve-git-dir" && args[2] === marker)
        throw Object.assign(new Error("Git did not resolve the marker"), { status: 128 });
      return execGit(file, args, options);
    });
    syncBuiltinESMExports();
    try {
      verify();
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
  },
);

await test(
  "selects an ignored link by its own name if its file target is in the checkout",
  { skip: process.platform === "win32" },
  (t) => {
    const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-ignored-links-"));
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const checkout = resolve(temporary, "checkout");
    initRepo(checkout);
    writeFileSync(resolve(checkout, ".gitignore"), "/*.gen.ts\n/generated.js\n");
    writeFileSync(resolve(checkout, "tracked.ts"), "");
    writeFileSync(resolve(checkout, "generated.js"), "");
    writeFileSync(resolve(temporary, "external.js"), "");
    gitIn(checkout, "add", ".");
    for (const [link, target] of [
      ["ignored.gen.ts", "generated.js"],
      ["tracked.gen.ts", "tracked.ts"],
      ["dangling.gen.ts", "missing.js"],
      ["external.gen.ts", "../external.js"],
      ["metadata.gen.ts", ".git/HEAD"],
    ])
      symlinkSync(target, resolve(checkout, link));

    assert.deepEqual(changedPaths(checkout, { paths: ["ignored.gen.ts", "tracked.gen.ts"] }), [
      "ignored.gen.ts",
      "tracked.gen.ts",
    ]);
    assert.throws(() => changedPaths(checkout, { paths: ["dangling.gen.ts"] }), /No tracked, untracked/);
    assert.throws(() => changedPaths(checkout, { paths: ["external.gen.ts"] }), /outside the checkout/);
    assert.throws(() => changedPaths(checkout, { paths: ["metadata.gen.ts"] }), /Path refers to Git metadata/);
  },
);

await test(
  "selects the Git name of tracked symlinks through checkout aliases",
  { skip: process.platform === "win32" },
  async (t) => {
    const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-tracked-links-"));
    t.after(() => rmSync(temporary, { recursive: true, force: true }));
    const checkout = resolve(temporary, "checkout");
    const alias = resolve(temporary, "alias");
    mkdirSync(resolve(checkout, "src/client"), { recursive: true });
    symlinkSync(checkout, alias, "dir");
    writeFileSync(resolve(temporary, "external.ts"), "");
    writeFileSync(resolve(checkout, "src/client/local.ts"), "");
    symlinkSync("../../../external.ts", resolve(checkout, "src/client/external-link.ts"));
    symlinkSync("../../missing.html", resolve(checkout, "src/client/dangling.ts"));
    symlinkSync("src/client/local.ts", resolve(checkout, "wrangler.alias.jsonc"));
    const git = (...args) => execFileSync("git", args, { cwd: checkout, stdio: "pipe" });
    git("init", "-b", "main");
    git("add", ".");
    const paths = changedPaths(checkout, {
      paths: ["src/client/external-link.ts", "src/client/dangling.ts", resolve(alias, "wrangler.alias.jsonc")],
    });
    assert.deepEqual(paths, ["src/client/dangling.ts", "src/client/external-link.ts", "wrangler.alias.jsonc"]);

    const config = await selectTests(checkout, [paths[2]], ["worker"], noImports);
    assert.deepEqual(commandsFor("worker", config.get("worker")), [["test:worker"]]);
    const inputs = [];
    const source = await selectTests(
      checkout,
      [...paths.slice(0, 2), "src/client/local.ts"],
      ["unit", "worker"],
      async (_, lane, dependencies) => {
        inputs.push([lane, dependencies]);
        return [];
      },
    );
    assert.deepEqual(inputs, [["worker", ["src/client/local.ts"]]]);
    assert.deepEqual(commandsFor("unit", source.get("unit")), [["test:unit"]]);
  },
);

await test("defers history in a treeless clone with an unavailable promisor remote", async (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-treeless-selector-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const origin = resolve(temporary, "origin");
  const checkout = resolve(temporary, "checkout");
  mkdirSync(origin);
  gitIn(origin, "init", "-b", "main");
  gitIn(origin, "config", "user.email", "tests@example.test");
  gitIn(origin, "config", "user.name", "Selector Test");
  gitIn(origin, "config", "uploadpack.allowFilter", "true");
  gitIn(origin, "config", "uploadpack.allowAnySHA1InWant", "true");
  writeFileSync(resolve(origin, "kept.ts"), "kept");
  writeFileSync(resolve(origin, "deleted.ts"), "deleted");
  mkdirSync(resolve(origin, "Docs"));
  writeFileSync(resolve(origin, "Docs/kept.md"), "kept");
  mkdirSync(resolve(origin, "Src/old"), { recursive: true });
  writeFileSync(resolve(origin, "Src/kept.ts"), "kept");
  writeFileSync(resolve(origin, "Src/old/removed.ts"), "removed");
  gitIn(origin, "add", ".");
  gitIn(origin, "commit", "-m", "base");
  const baseTree = gitIn(origin, "rev-parse", "HEAD^{tree}").toString().trim();
  gitIn(origin, "switch", "-c", "feature");
  gitIn(origin, "rm", "deleted.ts", "Src/old/removed.ts");
  gitIn(origin, "commit", "-m", "delete files");
  gitIn(temporary, "clone", "--filter=tree:0", pathToFileURL(origin).href, checkout);
  gitIn(checkout, "remote", "set-url", "origin", pathToFileURL(resolve(temporary, "offline")).href);
  writeFileSync(resolve(checkout, "untracked.ts"), "untracked");

  assert.deepEqual(changedPaths(checkout, { paths: ["kept.ts", "untracked.ts"] }), ["kept.ts", "untracked.ts"]);
  assert.deepEqual(changedPaths(checkout, { base: "origin/main", paths: ["kept.ts"] }), ["kept.ts"]);
  assert.throws(() => changedPaths(checkout, { base: "missing", paths: ["kept.ts"] }), /Cannot resolve --base missing/);
  const directory = selectFromCli(checkout, "--", ".");
  assert.equal(directory.status, 1);
  assert.match(directory.stderr, /Could not read Git deletion history/);
  assert.match(directory.stderr, /offline/);
  assert.match(directory.stderr, /Name exact existing files individually to skip the deletion scan/);
  assert.match(directory.stderr, /Supplying --base still requires a valid merge base/);
  if (existsSync(resolve(checkout, "docs"))) {
    const mistyped = selectFromCli(checkout, "--", "docs");
    assert.equal(mistyped.status, 1);
    assert.match(mistyped.stderr, /Path case does not match.*Git tracks "Docs"/);
    assert.doesNotMatch(mistyped.stderr, /Could not read Git deletion history/);

    const trace = resolve(temporary, "trace.jsonl");
    const savedTrace = process.env.GIT_TRACE2_EVENT;
    process.env.GIT_TRACE2_EVENT = trace;
    try {
      const typo = selectFromCli(checkout, "--", "Kept.ts");
      assert.equal(typo.status, 1);
      assert.match(typo.stderr, /^Could not read local Git deletion history/);
      assert.match(typo.stderr, /bad tree object|unable to read tree|could not fetch/);
      assert.match(typo.stderr, /Path case does not match.*Git tracks "kept.ts"/);
    } finally {
      if (savedTrace === undefined) delete process.env.GIT_TRACE2_EVENT;
      else process.env.GIT_TRACE2_EVENT = savedTrace;
    }
    const entries = gitTrace(trace);
    const diffs = entries.filter(({ event, argv }) => event === "start" && argv[1] === "diff");
    assert(diffs.length > 0 && diffs.length <= 2);
    assert(diffs.every(({ argv }) => argv.includes("--cached") && argv.includes(":(icase,literal)Kept.ts")));
    const controlTrace = resolve(temporary, "git-capability.jsonl");
    const control = spawnSync("git", ["cat-file", "-t", baseTree], {
      cwd: checkout,
      env: { ...process.env, GIT_NO_LAZY_FETCH: "1", GIT_TRACE2_EVENT: controlTrace },
      encoding: "utf8",
    });
    assert.equal(control.status, 128);
    await t.test(
      "local history avoids a lazy-fetch subprocess",
      { skip: gitTrace(controlTrace).some(fetchAttempted) && "This Git does not honor GIT_NO_LAZY_FETCH" },
      () => assert(!entries.some(fetchAttempted)),
    );

    const intermediate = resolve(checkout, "temporary-src");
    renameSync(resolve(checkout, "Src"), intermediate);
    renameSync(intermediate, resolve(checkout, "src"));
    for (const path of ["Src/old", "Src/old/removed.ts"]) {
      const missing = selectFromCli(checkout, "--", path);
      assert.equal(missing.status, 1);
      assert.match(missing.stderr, /^Could not read Git deletion history/);
      assert.match(missing.stderr, /offline/);
      assert.match(missing.stderr, /Path case does not match the checkout/);
    }
  }
  assert.throws(() => changedPaths(checkout, { paths: ["Docs"] }), /Could not read Git deletion history/);
  assert.throws(() => changedPaths(checkout, { paths: ["deleted.ts"] }), /Could not read Git deletion history/);

  const shallow = resolve(temporary, "shallow");
  gitIn(temporary, "clone", "--depth=1", "--no-single-branch", "--filter=tree:0", pathToFileURL(origin).href, shallow);
  gitIn(shallow, "remote", "set-url", "origin", pathToFileURL(resolve(temporary, "offline")).href);
  assert.deepEqual(changedPaths(shallow, { paths: ["kept.ts"] }), ["kept.ts"]);
  assert.throws(
    () => changedPaths(shallow, { base: "origin/main", paths: ["kept.ts"] }),
    /--base origin\/main has no merge base with HEAD/,
  );
});

await test("prints Git stderr when historical objects cannot be read", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-git-diagnostics-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const removed = resolve(checkout, "removed.ts");
  writeFileSync(removed, "");
  gitIn(checkout, "add", ".");
  gitIn(checkout, "commit", "-m", "base");
  const object = (ref) => {
    const hash = gitIn(checkout, "rev-parse", ref).toString().trim();
    return resolve(checkout, ".git/objects", hash.slice(0, 2), hash.slice(2));
  };
  const tree = object("HEAD^{tree}");
  const common = object("HEAD");
  gitIn(checkout, "switch", "-c", "feature");
  gitIn(checkout, "rm", "removed.ts");
  gitIn(checkout, "commit", "-m", "remove file");
  gitIn(checkout, "switch", "main");
  gitIn(checkout, "commit", "--allow-empty", "-m", "advance main");
  gitIn(checkout, "switch", "feature");

  rmSync(tree);
  const deletion = selectFromCli(checkout, "--", "removed.ts");
  assert.equal(deletion.status, 1);
  assert.match(deletion.stderr, /Could not read Git deletion history.*\n.*unable to read tree/);
  rmSync(common);
  const mergeBase = selectFromCli(checkout, "--base", "main", "--", "removed.ts");
  assert.equal(mergeBase.status, 1);
  assert.match(mergeBase.stderr, /Could not read Git history to resolve the merge base.*\n.*Could not read/);
});

await test("uses the real target of a changed symlink in Vitest", { skip: process.platform === "win32" }, async (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-related-symlink-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const checkout = resolve(temporary, "checkout");
  initRepo(checkout);
  const src = resolve(checkout, "src/shared");
  mkdirSync(src, { recursive: true });
  writeFileSync(resolve(checkout, "package.json"), '{"type":"module"}');
  writeFileSync(
    resolve(checkout, "vitest.config.ts"),
    'export default { test: { globals: true, include: ["src/**/*.test.ts"] } };',
  );
  writeFileSync(resolve(src, "source.ts"), "export const number = 1;");
  symlinkSync("source.ts", resolve(src, "alias.ts"));
  writeFileSync(
    resolve(src, "source.test.ts"),
    'import { number } from "./alias"; test("reads alias", () => expect(number).toBe(1));',
  );
  gitIn(checkout, "add", ".");

  const paths = changedPaths(checkout, { paths: ["src/shared/alias.ts"] });
  assert.deepEqual(paths, ["src/shared/alias.ts"]);
  const plan = await selectTests(checkout, paths, ["unit"]);
  assert.deepEqual(commandsFor("unit", plan.get("unit")), [["test:unit", "src/shared/source.test.ts"]]);
  assert.deepEqual([...plan.get("unit").reasons], ["Vitest import graph for src/shared/source.ts"]);
});

await test("combines Vitest dependencies with explicit browser and Worker impacts", async () => {
  const findings = {
    unit: ["src/shared/tree-model.test.ts"],
    worker: [],
    property: ["tests/property/tree-model.test.ts"],
    mutation: ["src/shared/tree-model.test.ts"],
  };
  const selection = await selectTests(root, ["src/shared/tree-model.ts"], undefined, async (_, lane) => findings[lane]);
  assert.deepEqual(commandsFor("mutation", selection.get("mutation")), [
    ["test:mutation", "--mutate", "src/shared/tree-model.ts"],
  ]);
  assert.deepEqual(commandsFor("bombadil", selection.get("bombadil")), [["test:bombadil", "--scenario", "documents"]]);
  assert.deepEqual(commandsFor("property", selection.get("property")), [
    ["test:property", "tests/property/tree-model.test.ts"],
  ]);
  assert(selection.get("worker").targets.has("src/worker/document-changes.integration.test.ts"));
  assert(!selection.get("e2e").targets.has("tests/e2e/table-authority.spec.ts"));
});

await test("selects direct tests and fixture consumers and routes Playwright through the appropriate config", async () => {
  const selection = await selectTests(
    root,
    ["tests/e2e/held-browser-read.ts", "tests/e2e/phase4-offline-shell.spec.ts", "tests/e2e/diagnostics.spec.ts"],
    undefined,
    noImports,
  );
  assert.deepEqual(commandsFor("e2e", selection.get("e2e")), [
    [
      "test:e2e",
      "tests[/\\\\]e2e[/\\\\]linked-table-recovery\\.spec\\.ts$",
      "tests[/\\\\]e2e[/\\\\]reconnect-drafts\\.spec\\.ts$",
    ],
    ["test:e2e:production", "tests[/\\\\]e2e[/\\\\]phase4-offline-shell\\.spec\\.ts$"],
    ["test:e2e:diagnostics"],
  ]);
  for (const lane of ["unit", "worker", "property", "mutation", "bombadil"])
    assert.deepEqual(commandsFor(lane, selection.get(lane)), []);
  const performance = await selectTests(root, ["tests/e2e/browser-performance.spec.ts"], ["e2e"], noImports);
  assert.deepEqual(commandsFor("e2e", performance.get("e2e")), [["perf:browser"]]);
});

await test("widens selection for migrations and unresolved runtime dependencies while skipping docs", async () => {
  const documentation = await selectTests(root, ["docs/README.md", "CONTRIBUTING.md"], undefined, () =>
    assert.fail("docs should not use Vitest"),
  );
  assert([...documentation].every(([lane, entry]) => commandsFor(lane, entry).length === 0));
  const migrations = await selectTests(root, ["migrations/deleted.sql"], undefined, noImports);
  assert([...migrations].every(([lane, entry]) => entry.all === ["worker", "e2e", "bombadil"].includes(lane)));
  const unknown = await selectTests(root, ["src/worker/removed.ts"], undefined, noImports);
  assert(unknown.get("worker").all && unknown.get("e2e").all && unknown.get("bombadil").all);
  const browser = await selectTests(root, ["src/browser/chunk-recovery.ts"], undefined, noImports);
  assert(browser.get("e2e").all && browser.get("bombadil").all);
  assert.deepEqual(commandsFor("worker", browser.get("worker")), []);
});

await test("uses a full requested suite if dependency discovery fails", async () => {
  const selection = await selectTests(root, ["src/shared/tree-model.ts"], ["property"], async () => {
    throw new Error("transformation failed");
  });
  assert.equal(selection.size, 1);
  assert.deepEqual(commandsFor("property", selection.get("property")), [["test:property"]]);
  assert([...selection.get("property").reasons][0].includes("transformation failed"));
});

await test("traces shared helpers and maps fixtures read from disk", async () => {
  const helper = "tests/helpers/security.ts";
  const worker = "src/worker/authorization.integration.test.ts";
  const selection = await selectTests(
    root,
    [helper, "tests/fixtures/docx/rich-text.docx"],
    ["unit", "worker"],
    async (_, lane, dependencies) => {
      assert.deepEqual(dependencies, [helper]);
      return lane === "worker" ? [worker] : [];
    },
  );
  assert.deepEqual(commandsFor("worker", selection.get("worker")), [["test:worker", worker]]);
  assert.deepEqual(commandsFor("unit", selection.get("unit")), [["test:unit", "src/worker/docx.test.ts"]]);
});

await test("falls back for unknown test inputs and removed helpers", async () => {
  for (const path of ["tests/helpers/removed.ts", "tests/fixtures/new.bin"]) {
    const selection = await selectTests(root, [path], undefined, noImports);
    assert.deepEqual(commandsFor("unit", selection.get("unit")), [["test:unit"]]);
    assert.deepEqual(commandsFor("worker", selection.get("worker")), [["test:worker"]]);
    assert.deepEqual(commandsFor("e2e", selection.get("e2e")), []);
  }
});

await test("selects the full known Worker impact of shared route dependencies", async () => {
  for (const path of ["src/worker/page-access.ts", "src/worker/share-access.ts", "src/shared/public-response.ts"]) {
    const selection = await selectTests(root, [path], ["worker", "e2e", "bombadil"], (_, lane) => {
      assert.notEqual(lane, "worker", "full Worker impact should bypass import discovery");
      return [];
    });
    assert.deepEqual(commandsFor("worker", selection.get("worker")), [["test:worker"]]);
    if (path.endsWith("public-response.ts")) {
      assert.equal(selection.get("e2e").all, false);
      assert(selection.get("e2e").targets.has("tests/e2e/public-share-unlock.spec.ts"));
      assert.deepEqual(commandsFor("bombadil", selection.get("bombadil")), []);
    } else {
      assert(selection.get("e2e").all);
      assert.deepEqual(commandsFor("bombadil", selection.get("bombadil")), [
        ["test:bombadil", "--scenario", "documents", "--scenario", "tables", "--scenario", "tasks"],
      ]);
    }
  }
});

await test("selects property coverage for deleted helpers and file-backed inputs", async (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-property-inputs-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  mkdirSync(resolve(temporary, "tests/property"), { recursive: true });
  writeFileSync(resolve(temporary, "tests/property/cases.json"), "[]");
  writeFileSync(resolve(temporary, "tests/property/cases.bin"), "fixtures");
  writeFileSync(resolve(temporary, "tests/property/helper.ts"), "export const fixture = 1;");
  writeFileSync(resolve(temporary, "tests/property/consumer.test.ts"), "");

  for (const path of ["removed.ts", "cases.json", "cases.bin"]) {
    const selection = await selectTests(temporary, [`tests/property/${path}`], undefined, noImports);
    assert.deepEqual(commandsFor("property", selection.get("property")), [["test:property"]]);
    for (const lane of ["unit", "worker"]) assert.deepEqual(commandsFor(lane, selection.get(lane)), []);
  }
  const consumer = "tests/property/consumer.test.ts";
  for (const path of ["tests/property/helper.ts", consumer]) {
    const selection = await selectTests(temporary, [path], ["property"], (_, lane, dependencies) => {
      assert.equal(lane, "property");
      assert.deepEqual(dependencies, [path]);
      return path === consumer ? [] : [consumer];
    });
    assert.deepEqual(commandsFor("property", selection.get("property")), [["test:property", consumer]]);
  }
});

await test("runs the tooling lane for tooling tests and scripts alongside any independently mapped suites", async () => {
  const cases = [
    ["tests/tooling/test-bombadil.test.mjs"],
    ["tests/tooling/test-impact.mjs"],
    ["tests/tooling/mutation-targets.mjs", "test:mutation"],
    ["scripts/test-changed.mjs"],
    ["scripts/test-bombadil.mjs", "test:bombadil"],
    ["scripts/bombadil-fixture.mjs", "test:bombadil"],
    ["scripts/capacity-process.mjs", "test:bombadil"],
    ["scripts/local-test-owner.mjs", "test:bombadil"],
  ];
  for (const [path, other] of cases) {
    const selection = await selectTests(root, [path], undefined, noImports);
    const selected = [...selection].flatMap(([lane, entry]) => commandsFor(lane, entry));
    assert.deepEqual(selected, other ? [[other], ["test:tooling"]] : [["test:tooling"]], path);
  }
});

await test("selects plugin tests for packaged Markdown, eval data, and script changes", async () => {
  const link = "scripts/link-plugin.test.mjs";
  const evaluate = "scripts/evaluate-plugin.test.mjs";
  /** @type {[string, string[]][]} */
  const cases = [
    ["plugins/noteflare/skills/documents/SKILL.md", [evaluate, link]],
    ["plugins/noteflare/skills/setup/SKILL.md", [link]],
    ["plugins/noteflare/evals/cases.json", [evaluate, link]],
    ["scripts/link-plugin.mjs", [link]],
    ["scripts/evaluate-plugin.mjs", [evaluate]],
  ];
  for (const [file, expected] of cases) {
    const selection = await selectTests(root, [file], ["unit"], noImports);
    assert.deepEqual(commandsFor("unit", selection.get("unit")), [["test:unit", ...expected]]);
  }
});

await test("selects editor and table coverage, and widens browser coverage for shared auth", async () => {
  const editor = await selectTests(root, ["src/client/EditorPage.tsx"], ["e2e"], noImports);
  for (const name of ["upload-cancellation", "writing"])
    assert(editor.get("e2e").targets.has(`tests/e2e/${name}.spec.ts`));
  assert.equal(editor.get("e2e").all, false);

  const auth = await selectTests(root, ["src/worker/auth.ts"], ["e2e"], noImports);
  assert.deepEqual(commandsFor("e2e", auth.get("e2e")), [
    ["test:e2e"],
    ["test:e2e:mobile-sidebar"],
    ["test:e2e:production"],
    ["test:e2e:diagnostics"],
  ]);
  for (const file of ["TableAuthorityGate", "LinkedTableView"]) {
    const table = await selectTests(root, [`src/client/${file}.tsx`], ["e2e", "bombadil"], noImports);
    assert(table.get("e2e").targets.has("tests/e2e/linked-table-recovery.spec.ts"));
    assert.equal(table.get("e2e").all, false);
    assert.deepEqual(commandsFor("bombadil", table.get("bombadil")), [
      ["test:bombadil", "--scenario", "tables", "--scenario", "tasks"],
    ]);
  }
});

await test("resolves explicit paths from the pnpm invocation directory", () => {
  const output = execFileSync(
    process.execPath,
    ["scripts/test-changed.mjs", "--dry-run", "--suite", "e2e", "--", "EditorPage.tsx"],
    { cwd: root, env: { ...process.env, INIT_CWD: resolve(root, "src/client") }, encoding: "utf8" },
  );
  assert.match(output, /  src\/client\/EditorPage\.tsx/);
  assert.match(output, /upload-cancellation/);
});

await test("runs JavaScript and native pnpm entry points with intact arguments", (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-pnpm-launch-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const output = resolve(temporary, "arguments.json");
  const script = `require("node:fs").writeFileSync(${JSON.stringify(output)}, JSON.stringify({
    arguments: process.argv.slice(2), remote: process.env.NOTES_E2E_BASE_URL,
  }));`;
  const entry = resolve(temporary, "pnpm.cjs");
  writeFileSync(entry, script);
  const args = ["filter with spaces and (regex)$"];
  const env = { ...process.env, NOTES_E2E_BASE_URL: "https://example.test" };
  const check = () => assert.deepEqual(JSON.parse(readFileSync(output, "utf8")), { arguments: args });
  assert.equal(runPnpm(temporary, args, { ...env, npm_execpath: entry }).status, 0);
  check();
  rmSync(output);
  assert.equal(
    runPnpm(temporary, ["-e", script.replace("slice(2)", "slice(1)"), "--", ...args], {
      ...env,
      npm_execpath: process.execPath,
    }).status,
    0,
  );
  check();
});

await test("launches pnpm through a Windows command shim", { skip: process.platform !== "win32" }, (t) => {
  const temporary = mkdtempSync(resolve(tmpdir(), "noteflare-pnpm-shim-"));
  t.after(() => rmSync(temporary, { recursive: true, force: true }));
  const shim = resolve(temporary, "pnpm.cmd");
  writeFileSync(shim, "@echo off\r\nexit /b 23\r\n");
  assert.equal(runPnpm(temporary, ["test:unit"], { ...process.env, npm_execpath: shim }).status, 23);
});
