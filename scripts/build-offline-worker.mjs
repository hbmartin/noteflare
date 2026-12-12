import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const projectRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const clientRoot = join(projectRoot, "dist/client");
const staticFiles = [
  "index.html",
  "theme-init.js",
  "manifest.webmanifest",
  "favicon.ico",
  "favicon-16x16.png",
  "favicon-32x32.png",
  "apple-touch-icon.png",
  "logo.jpg",
];

/** @type {Record<string, {file: string, css?: string[], assets?: string[], imports?: string[], dynamicImports?: string[]}>} */
const manifest = JSON.parse(await readFile(join(clientRoot, ".vite/manifest.json"), "utf8"));

/** @param {string[]} entries @param {boolean} [fontsOnly] */
function collectAssets(entries, fontsOnly = false) {
  /** @type {Set<string>} */
  const assets = new Set();
  /** @type {Set<string>} */
  const visited = new Set();
  /** @param {string} key */
  function includeChunk(key) {
    if (visited.has(key)) return;
    visited.add(key);
    const chunk = manifest[key];
    if (!chunk?.file) throw new Error(`Missing client bundle entry: ${key}`);
    assets.add(chunk.file);
    for (const path of chunk.css ?? []) assets.add(path);
    for (const path of chunk.assets ?? []) if (!fontsOnly || /\.woff2?$/.test(path)) assets.add(path);
    for (const dependency of chunk.imports ?? []) includeChunk(dependency);
  }
  for (const entry of entries) includeChunk(entry);
  return assets;
}

const appEntries = ["index.html", "src/client/SupportedApp.tsx"];
const assetFiles = collectAssets(appEntries, true);

const paths = [
  ...staticFiles.map((name) => ({ path: join(clientRoot, name), url: name === "index.html" ? "/" : `/${name}` })),
  ...[...assetFiles].map((name) => ({
    path: join(clientRoot, name),
    url: new URL(name, "https://noteflare.invalid/").pathname,
  })),
];
paths.sort((left, right) => (left.url < right.url ? -1 : left.url > right.url ? 1 : 0));
const hash = createHash("sha256");
/** @type {string[]} */
const urls = [];
const template = await readFile(join(projectRoot, "scripts/offline-worker-template.txt"), "utf8");
hash.update(template);
hash.update(await readFile(join(projectRoot, "public/_headers")));
for (const { path, url } of paths) {
  hash.update(url);
  hash.update(await readFile(path));
  urls.push(url);
}
const workerPath = join(clientRoot, "sw.js");
await writeFile(
  workerPath,
  template
    .replace("__CACHE_VERSION__", () => hash.digest("hex").slice(0, 16))
    .replace("__SHELL_ASSETS__", () => JSON.stringify(urls)),
);
execFileSync(process.execPath, ["--check", workerPath]);

/** @type {Map<string, {file: string, rawBytes: number, gzipBytes: number}>} */
const measurements = new Map();
/** @param {Iterable<string>} files */
async function measure(files) {
  const records = [];
  for (const file of [...new Set(files)].sort()) {
    let measurement = measurements.get(file);
    if (!measurement) {
      const bytes = await readFile(join(clientRoot, file));
      measurement = { file, rawBytes: bytes.length, gzipBytes: gzipSync(bytes).length };
      measurements.set(file, measurement);
    }
    records.push(measurement);
  }
  return {
    fileCount: records.length,
    rawBytes: records.reduce((sum, file) => sum + file.rawBytes, 0),
    gzipBytes: records.reduce((sum, file) => sum + file.gzipBytes, 0),
    files: records,
  };
}

const deferredEntries = Object.values(manifest).flatMap((chunk) => chunk.dynamicImports ?? []);
const eagerAssets = collectAssets(appEntries);
const groups = {
  startup: await measure(["index.html", "theme-init.js", ...collectAssets(["index.html"])]),
  supportedApp: await measure(collectAssets(["src/client/SupportedApp.tsx"])),
  lazyChunks: await measure([...collectAssets(deferredEntries)].filter((file) => !eagerAssets.has(file))),
  diagram: await measure(collectAssets(["src/client/DiagramPage.tsx"])),
  notesIframe: await measure(["plugin-ui/noteflare.html"]),
  diagramIframe: await measure(["plugin-ui/noteflare-diagram.html"]),
  offlinePrecache: await measure([...staticFiles, ...assetFiles]),
};
const reportDirectory = join(projectRoot, ".wrangler/quality");
await mkdir(reportDirectory, { recursive: true });
await writeFile(join(reportDirectory, "frontend-assets.json"), JSON.stringify({ groups }, null, 2) + "\n");
for (const [name, group] of Object.entries(groups))
  console.log(`${name}: ${group.fileCount} files, ${group.rawBytes} bytes, ${group.gzipBytes} gzip bytes`);
await unlink(join(clientRoot, ".vite/manifest.json"));
