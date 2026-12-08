// Copies the files Browser Rendering needs for exports into the static assets. They are served to the
// Worker through the ASSETS binding and never enter the Worker bundle.
import { copyFile, mkdir, stat } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const target = join(fileURLToPath(new URL("..", import.meta.url)), "public/export-assets");
// The "latin" file name is fontsource's label; the file carries the whole font, including its MATH table.
const assets = [
  [require.resolve("mermaid/dist/mermaid.min.js"), "mermaid.min.js"],
  [require.resolve("@fontsource/stix-two-math/files/stix-two-math-latin-400-normal.woff2"), "stix-two-math.woff2"],
];

await mkdir(target, { recursive: true });
for (const [source, name] of assets) {
  await copyFile(source, join(target, name));
  process.stdout.write(`export asset ${name}: ${(await stat(join(target, name))).size} bytes\n`);
}
