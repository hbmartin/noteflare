import type { App } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { PLUGIN_CONTEXT_MAX_CHARS, type PluginDocument } from "../shared/plugin-contracts";

export type SourceAttachment = { id: string; title: string; text: string };
type ContextPage = Pick<PluginDocument, "id" | "title" | "url">;
const attachmentKey = "noteflare/sourceItem";
const attachmentMeta = z.object({
  [attachmentKey]: z.string(),
  "openai/title": z.string(),
});
const hostContextSchema = z
  .object({
    updateId: z.string().optional(),
    content: z.array(z.unknown()).optional(),
  })
  .nullable();
const hostText = z.object({
  type: z.literal("text"),
  text: z.string().max(PLUGIN_CONTEXT_MAX_CHARS),
  _meta: attachmentMeta,
});
const updateResponse = z.object({
  _meta: z.object({ "openai/modelContext": z.object({ updateId: z.string() }) }),
});

export function pluginModelContext(app: App) {
  let attachments: SourceAttachment[] = [];
  let page: ContextPage | null = null;
  let selection = "";
  let queue = Promise.resolve();
  let publishing = false;
  let pendingHostContext: unknown;
  const ownUpdates = new Set<string>();
  const size = (items: SourceAttachment[]) => items.reduce((sum, item) => sum + item.text.length, 0);

  function applyHostContext(value: unknown, restore = false) {
    const parsed = hostContextSchema.safeParse(value);
    if (!parsed.success) return;
    const context = parsed.data;
    if (context?.updateId && ownUpdates.has(context.updateId)) return;
    const confirmed = new Map<string, SourceAttachment>();
    for (const block of context?.content ?? []) {
      const item = hostText.safeParse(block);
      if (!item.success) continue;
      const { text, _meta } = item.data;
      const id = _meta[attachmentKey];
      confirmed.set(id, { id, title: _meta["openai/title"], text });
    }
    if (restore) {
      const items = [...confirmed.values()];
      if (size(items) <= PLUGIN_CONTEXT_MAX_CHARS) attachments = items;
    } else {
      attachments = attachments.filter((item) => confirmed.has(item.id));
    }
  }

  async function publish(items: SourceAttachment[], replaceContent = false) {
    const remaining = PLUGIN_CONTEXT_MAX_CHARS - size(items);
    if (remaining < 0) throw new Error("Choose fewer items. Chat context can include up to 8,000 characters.");
    if (page === null && !items.length && !selection && !app.getHostCapabilities()?.updateModelContext) return;
    publishing = true;
    try {
      const response = await app.updateModelContext({
        ...(replaceContent || items.length || attachments.length
          ? {
              content: items.map((item) => ({
                type: "text" as const,
                text: item.text,
                _meta: { [attachmentKey]: item.id, "openai/title": item.title },
              })),
            }
          : {}),
        structuredContent: {
          page: page && { id: page.id, title: page.title, url: page.url },
          selectedText: selection.slice(0, remaining),
        },
      });
      attachments = items;
      const parsed = updateResponse.safeParse(response);
      if (parsed.success) {
        ownUpdates.add(parsed.data["_meta"]["openai/modelContext"].updateId);
        if (ownUpdates.size > 16) ownUpdates.delete(ownUpdates.values().next().value!);
      }
    } finally {
      publishing = false;
      if (pendingHostContext !== undefined) {
        applyHostContext(pendingHostContext);
        pendingHostContext = undefined;
      }
    }
    // A host removal can arrive before a concurrent context update is acknowledged.
    if (attachments.length < items.length) await publish(attachments, true);
  }

  function enqueue(update: () => Promise<void>) {
    const task = queue.then(update);
    queue = task.catch(() => {});
    return task;
  }

  return {
    update: (nextPage: ContextPage | null, text = "") =>
      enqueue(async () => {
        page = nextPage;
        selection = text;
        await publish(attachments);
      }),
    attach: (items: SourceAttachment[]) =>
      enqueue(async () => {
        const merged = new Map(attachments.map((item) => [item.id, item]));
        items.forEach((item) => merged.set(item.id, item));
        await publish([...merged.values()]);
      }),
    restore: (value: unknown) => applyHostContext(value, true),
    changed: (value: unknown) => {
      if (publishing) pendingHostContext = value;
      else applyHostContext(value);
    },
  };
}
