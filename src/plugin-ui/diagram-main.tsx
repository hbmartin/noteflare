import { App } from "@modelcontextprotocol/ext-apps";
import { createRoot } from "react-dom/client";
import { z } from "zod";
import { DIAGRAM_PREVIEW_EXTENSION } from "../shared/export-format";
import { pluginFileInputSchema } from "../shared/plugin-contracts";
import { previewDiagramFile } from "../shared/diagram-preview";
import "./style.css";

const app = new App({ name: "NoteFlare diagram viewer", version: "0.1.0" }, {});
const hostFileResultSchema = z.object({
  contents: z.array(
    z.union([z.object({ uri: z.string(), text: z.string() }), z.object({ uri: z.string(), blob: z.string() })]),
  ),
});
const root = createRoot(document.getElementById("root")!);
let connected = false;
let generation = 0;
let pending: unknown;

async function showFile(args: unknown) {
  const token = ++generation;
  const input = pluginFileInputSchema.safeParse(args);
  if (!input.success || !input.data.file.name.toLowerCase().endsWith(DIAGRAM_PREVIEW_EXTENSION)) {
    root.render(<p role="alert">Open a NoteFlare diagram export to preview it here.</p>);
    return;
  }
  if (!app.getHostCapabilities()?.experimental?.["openai/resource"]) {
    root.render(<p role="alert">Open this diagram in ChatGPT Desktop to preview it.</p>);
    return;
  }
  const { name, resourceUri } = input.data.file;
  root.render(<output>Loading diagram…</output>);
  let content;
  try {
    const response = await app.request(
      {
        method: "resources/read",
        params: { uri: resourceUri, _meta: { "openai/resource": { representation: "text" } } },
      },
      hostFileResultSchema,
    );
    content = response.contents.find((item) => item.uri === resourceUri);
  } catch {
    // Host errors can contain local file paths. Keep those out of the viewer.
  }
  if (token !== generation) return;
  if (!content) {
    root.render(<p role="alert">ChatGPT could not read this diagram export.</p>);
    return;
  }
  let svg: string;
  try {
    svg = previewDiagramFile(content, name);
  } catch (error) {
    const message = error instanceof Error ? error.message : "This diagram export could not be previewed.";
    root.render(<p role="alert">{message}</p>);
    return;
  }
  root.render(
    <main className="diagram-file">
      <h1>{name}</h1>
      {/* The shared renderer generates and escapes this SVG from validated JSON. */}
      <div className="diagram-file-canvas" dangerouslySetInnerHTML={{ __html: svg }} />
    </main>,
  );
}

app.ontoolinput = ({ arguments: args }) => {
  if (connected) void showFile(args);
  else pending = args;
};
app.onhostcontextchanged = ({ theme }) => {
  if (theme) document.documentElement.dataset.theme = theme;
};
root.render(<output>Connecting to the diagram viewer…</output>);
void app
  .connect()
  .then(() => {
    connected = true;
    const theme = app.getHostContext()?.theme;
    if (theme) document.documentElement.dataset.theme = theme;
    if (pending) void showFile(pending);
    else root.render(<output>Waiting for a diagram export…</output>);
  })
  .catch(() => root.render(<p role="alert">The diagram viewer could not connect to ChatGPT.</p>));
