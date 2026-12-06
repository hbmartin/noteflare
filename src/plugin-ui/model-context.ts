import type { App } from "@modelcontextprotocol/ext-apps";
import { z } from "zod";
import { PLUGIN_CONTEXT_MAX_CHARS, type PluginDocument } from "../shared/plugin-contracts";

export type SourceAttachment = { id: string; title: string; text: string };
export type AttachmentResult = { retained: number; updated: number };
export type ContextStatus = "synced" | "over-budget" | "failed";
export type ContextStatusListener = (status: ContextStatus) => void;
export type ContextPage = Pick<PluginDocument, "id" | "title" | "url">;
const attachmentKey = "noteflare/sourceItem";
const attachmentMeta = z.object({
  [attachmentKey]: z.string(),
  "openai/title": z.string(),
});
const hostContextSchema = z
  .object({
    updateId: z.string().min(1).optional(),
    content: z.array(z.unknown()).optional(),
  })
  .nullable();
const hostText = z.object({
  type: z.literal("text"),
  text: z.string(),
  _meta: attachmentMeta,
});
const updateResponse = z.object({
  _meta: z.object({ "openai/modelContext": z.object({ updateId: z.string().min(1) }) }),
});

export function pluginModelContext(app: Pick<App, "getHostCapabilities" | "updateModelContext">) {
  let attachments: SourceAttachment[] = [];
  let page: ContextPage | null = null;
  let selection = "";
  let queue = Promise.resolve();
  let publishing = false;
  let reportStatus: ContextStatusListener | undefined;
  let contextPending = false;
  let retryQueued = false;
  let lastPublished: string | undefined;
  const pendingHostContexts: Array<z.infer<typeof hostContextSchema>> = [];
  const ownUpdates = new Set<string>();
  const size = (items: SourceAttachment[]) => items.reduce((sum, item) => sum + item.text.length, 0);

  function hostAttachments(context: z.infer<typeof hostContextSchema>) {
    const confirmed = new Map<string, SourceAttachment>();
    for (const block of context?.content ?? []) {
      const item = hostText.safeParse(block);
      if (!item.success) continue;
      const { text, _meta } = item.data;
      const id = _meta[attachmentKey];
      confirmed.set(id, { id, title: _meta["openai/title"], text });
    }
    return confirmed;
  }

  async function publish(items: SourceAttachment[], skipUnchanged = false) {
    if (page === null && !items.length && !selection && !app.getHostCapabilities()?.updateModelContext) return;
    let replaceContent = Boolean(items.length || attachments.length);
    for (;;) {
      const content = items.map((item) => ({
        type: "text" as const,
        text: item.text,
        _meta: { [attachmentKey]: item.id, "openai/title": item.title },
      }));
      const structuredContent = {
        page: page && { id: page.id, title: page.title, url: page.url },
        selectedText: selection.slice(0, PLUGIN_CONTEXT_MAX_CHARS - size(items)),
      };
      const snapshot = JSON.stringify({ content, structuredContent });
      if (skipUnchanged && snapshot === lastPublished) return;
      lastPublished = undefined;
      const observed = new Set(attachments.map((item) => item.id));
      let acknowledgedId: string | undefined;
      publishing = true;
      try {
        const response = await app.updateModelContext({
          ...(replaceContent ? { content } : {}),
          structuredContent,
        });
        lastPublished = snapshot;
        attachments = items;
        const parsed = updateResponse.safeParse(response);
        if (parsed.success) {
          acknowledgedId = parsed.data["_meta"]["openai/modelContext"].updateId;
          ownUpdates.add(acknowledgedId);
          if (ownUpdates.size > 16) ownUpdates.delete(ownUpdates.values().next().value!);
        }
      } finally {
        publishing = false;
        const count = attachments.length;
        for (const context of pendingHostContexts.splice(0)) {
          const updateId = context?.updateId;
          if (updateId && ownUpdates.has(updateId)) {
            // The current echo proves that the host saw the new items.
            if (updateId === acknowledgedId) items.forEach((item) => observed.add(item.id));
            continue;
          }
          lastPublished = undefined;
          const confirmed = hostAttachments(context);
          attachments = attachments.filter((item) => !observed.has(item.id) || confirmed.has(item.id));
          for (const id of confirmed.keys()) observed.add(id);
        }
        if (attachments.length < count) queueRecovery();
      }
      if (attachments.length === items.length) return;
      // Reconcile the host after an acknowledged update raced with a removal.
      items = attachments;
      replaceContent = true;
    }
  }

  function enqueue<T>(update: () => Promise<T>) {
    const task = queue.then(update);
    queue = task.then(
      () => {},
      () => {},
    );
    return task;
  }

  function contextPublished() {
    contextPending = false;
    reportStatus?.("synced");
  }

  async function publishContext() {
    try {
      await publish(attachments, true);
    } catch (cause) {
      reportStatus?.("failed");
      throw cause;
    }
    contextPublished();
  }

  function queueRecovery() {
    if (retryQueued || !contextPending || size(attachments) > PLUGIN_CONTEXT_MAX_CHARS) return;
    retryQueued = true;
    void enqueue(async () => {
      retryQueued = false;
      if (contextPending && size(attachments) <= PLUGIN_CONTEXT_MAX_CHARS) await publishContext();
    }).catch(() => {
      // The request's listener has already received the failure.
    });
  }

  return {
    update: (nextPage: ContextPage | null, text = "", onStatus?: ContextStatusListener) =>
      enqueue(async () => {
        page = nextPage;
        selection = text;
        reportStatus = onStatus;
        contextPending = true;
        if (size(attachments) > PLUGIN_CONTEXT_MAX_CHARS) {
          lastPublished = undefined;
          reportStatus?.("over-budget");
          return;
        }
        await publishContext();
      }),
    attach: (items: SourceAttachment[]) =>
      enqueue(async () => {
        if (size(attachments) > PLUGIN_CONTEXT_MAX_CHARS)
          throw new Error("Remove attachments in the composer before attaching more items.");
        const merged = new Map(attachments.map((item) => [item.id, item]));
        const requested = new Map(items.map((item) => [item.id, item]));
        const updated = new Set<string>();
        for (const [id, item] of requested) {
          const previous = merged.get(id);
          if (previous && (previous.title !== item.title || previous.text !== item.text)) updated.add(id);
          merged.set(id, item);
        }
        const values = [...merged.values()];
        if (size(values) > PLUGIN_CONTEXT_MAX_CHARS)
          throw new Error("Choose fewer items. Chat context can include up to 8,000 characters.");
        await publish(values);
        contextPublished();
        const retained = attachments.filter((item) => requested.has(item.id));
        return { retained: retained.length, updated: retained.filter((item) => updated.has(item.id)).length };
      }),
    restore: (value: unknown) => {
      const parsed = hostContextSchema.safeParse(value);
      if (parsed.success) {
        lastPublished = undefined;
        attachments = [...hostAttachments(parsed.data).values()];
      }
    },
    changed: (value: unknown) => {
      const parsed = hostContextSchema.safeParse(value);
      if (!parsed.success) return;
      if (publishing) pendingHostContexts.push(parsed.data);
      else if (!parsed.data?.updateId || !ownUpdates.has(parsed.data.updateId)) {
        lastPublished = undefined;
        const confirmed = hostAttachments(parsed.data);
        const count = attachments.length;
        attachments = attachments.filter((item) => confirmed.has(item.id));
        if (attachments.length < count) queueRecovery();
      }
    },
  };
}
