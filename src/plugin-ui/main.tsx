import { createRoot } from "react-dom/client";
import { App } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { openResultSchema } from "../shared/plugin-contracts";
import { ID_PATTERN } from "../shared/validation";
import { pluginApi } from "./api";
import { PluginApp, type PluginTarget } from "./PluginApp";
import { RenderBoundary } from "../client/RenderBoundary";
import "./style.css";

const container = document.getElementById("root");
if (!container) throw new Error("Missing NoteFlare UI root.");
const root = createRoot(container);
const app = new App({ name: "NoteFlare", version: "0.1.0" }, {});
let api: ReturnType<typeof pluginApi> | undefined;
let target: PluginTarget | undefined;
let sawToolResult = false;
let startupDeepLink = false;
const deepLinkSchema = z.object({ url: z.string() });

function render() {
  if (api)
    root.render(
      <RenderBoundary resetKey={target?.id} label="The page could not be displayed">
        <PluginApp api={api} {...(target ? { target } : {})} />
      </RenderBoundary>,
    );
}
function applyDeepLink(value: unknown) {
  const parsed = deepLinkSchema.safeParse(value);
  if (!parsed.success || !parsed.data.url.startsWith("/pages/")) return;
  const id = parsed.data.url.slice("/pages/".length);
  if (!ID_PATTERN.test(id)) return;
  target = { id, kind: "resolve" };
  if (!api) startupDeepLink = true;
  render();
}
app.ontoolresult = (result) => {
  const parsed = openResultSchema.safeParse(result.structuredContent);
  if (!parsed.success) return;
  if (sawToolResult || !startupDeepLink) {
    const { initialPageId, linkedPage } = parsed.data;
    if (linkedPage) target = linkedPage;
    else if (initialPageId) target = { id: initialPageId, kind: "document" };
  }
  sawToolResult = true;
  render();
};
app.onhostcontextchanged = (context) => {
  if (context.theme) document.documentElement.dataset.theme = context.theme;
  if (Object.hasOwn(context, "openai/deepLink")) applyDeepLink(context["openai/deepLink"]);
};
root.render(<output>Connecting to NoteFlare…</output>);
void app
  .connect()
  .then(() => {
    const context = app.getHostContext();
    if (context?.theme) document.documentElement.dataset.theme = context.theme;
    applyDeepLink(context?.["openai/deepLink"]);
    api = pluginApi(app);
    render();
  })
  .catch(() => root.render(<p role="alert">Open NoteFlare from the ChatGPT plugin to connect to your workspace.</p>));
