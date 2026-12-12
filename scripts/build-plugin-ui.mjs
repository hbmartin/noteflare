import { build, context } from "esbuild";
import { mkdir, writeFile } from "node:fs/promises";
import { join, win32 } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
/** @satisfies {import("esbuild").BuildOptions} */
const options = {
  absWorkingDir: root,
  entryPoints: { noteflare: "src/plugin-ui/main.tsx", "noteflare-diagram": "src/plugin-ui/diagram-main.tsx" },
  bundle: true,
  write: false,
  outdir: "plugin-ui",
  format: "esm",
  jsx: "automatic",
  target: ["chrome116", "firefox124", "safari17.4"],
  minify: true,
  define: { "process.env.NODE_ENV": '"production"' },
};
/** @param {import("esbuild").BuildResult} result */
async function writeBundle(result) {
  if (!result.outputFiles) throw new Error("Plugin build did not return outputs.");
  await mkdir(join(root, "public/plugin-ui"), { recursive: true });
  for (const name of Object.keys(options.entryPoints)) {
    const script = result.outputFiles.find((file) => win32.basename(file.path) === `${name}.js`);
    const style = result.outputFiles.find((file) => win32.basename(file.path) === `${name}.css`);
    if (!script || !style) throw new Error(`The ${name} UI script or stylesheet is missing.`);
    const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="noteflare-plugin-ui" content="0.1.0"><title>NoteFlare</title><style>${style.text}</style></head><body><div id="root"></div><script type="module">${script.text.replaceAll("</script", "<\\/script")}</script></body></html>`;
    await writeFile(join(root, "public/plugin-ui", `${name}.html`), html);
    process.stdout.write(`${name} plugin UI: ${Buffer.byteLength(html)} bytes, scripts and styles bundled.\n`);
  }
}
if (process.argv.includes("--watch")) {
  const watcher = await context({
    ...options,
    plugins: [
      {
        name: "noteflare-inline-ui",
        setup(builder) {
          builder.onEnd(async (result) => {
            if (!result.errors.length) await writeBundle(result);
          });
        },
      },
    ],
  });
  await watcher.watch();
  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      void watcher.dispose().then(() => process.exit(0));
    });
} else await writeBundle(await build(options));
