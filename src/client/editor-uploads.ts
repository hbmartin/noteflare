import { createExtension, type ExtensionOptions } from "@blocknote/core";
import type { Node as PMNode } from "prosemirror-model";
import { Plugin, PluginKey } from "prosemirror-state";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { isGenericMediaType } from "../shared/file-signature";
import { uploadAttachment } from "./uploads";
import { retainPendingWork } from "../browser/pending-work";

export type UploadResult =
  | string
  | {
      // Consumed only by BlockNote’s native file insertion handler.
      mediaBlockType: "image" | "video";
      props: { name: string; url: string };
    };

type Entry = {
  file: File;
  attachmentId: string;
  controller: AbortController;
  element: HTMLElement;
  status: HTMLOutputElement;
  progress: HTMLProgressElement;
  retry: HTMLButtonElement;
  preview?: string;
  resolve: (result: UploadResult) => void;
  release: () => void;
  attempt: number;
  completed?: UploadResult;
};
const key = new PluginKey("notesLocalUploads");
/** Whether a block still holds a file. Its first child carries the block's props, and every file block has a `url`. */
const holdsFile = (block: PMNode) => block.firstChild !== null && "url" in block.firstChild.attrs;

/** Device-local upload state. No File, blob URL, or progress enters the document. */
export class EditorUploads {
  private entries = new Map<string, Entry>();
  private changed: (() => void) | null = null;
  private ready = false;
  constructor(private readonly pageId: string) {}
  setReady(ready: boolean) {
    this.ready = ready;
    for (const entry of this.entries.values()) {
      entry.retry.disabled = !ready;
      if (ready && entry.completed) this.applyCompleted(entry);
    }
  }
  upload(file: File, blockId?: string): Promise<UploadResult> {
    if (!this.ready || !blockId) return Promise.reject(new Error("Connect to the document before uploading."));
    this.forget(blockId);
    return new Promise((resolve) => {
      const element = document.createElement("section");
      element.className = "local-upload";
      element.contentEditable = "false";
      element.setAttribute("aria-label", `Uploading ${file.name}`);
      const name = document.createElement("strong");
      name.textContent = file.name;
      const status = document.createElement("output");
      status.setAttribute("aria-live", "polite");
      const progress = document.createElement("progress");
      progress.max = 1;
      progress.value = 0;
      progress.setAttribute("aria-label", `Upload progress for ${file.name}`);
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Retry upload";
      retry.hidden = true;
      const cancel = document.createElement("button");
      cancel.type = "button";
      cancel.textContent = "Cancel upload";
      const entry: Entry = {
        file,
        attachmentId: crypto.randomUUID(),
        controller: new AbortController(),
        element,
        status,
        progress,
        retry,
        resolve,
        release: retainPendingWork(),
        attempt: 0,
      };
      if (file.type.startsWith("image/") || file.type.startsWith("video/")) {
        entry.preview = URL.createObjectURL(file);
        const media = document.createElement(file.type.startsWith("image/") ? "img" : "video");
        media.src = entry.preview;
        if (media instanceof HTMLImageElement) media.alt = file.name;
        else {
          media.controls = true;
          media.preload = "metadata";
        }
        element.appendChild(media);
      }
      retry.addEventListener("click", () => {
        if (this.ready) void this.start(blockId, entry);
      });
      cancel.addEventListener("click", () => {
        this.forget(blockId);
        this.changed?.();
      });
      for (const child of [name, status, progress, retry, cancel]) element.appendChild(child);
      this.entries.set(blockId, entry);
      this.changed?.();
      // Refreshing decorations can cancel the entry before the request starts.
      if (this.entries.get(blockId) === entry) void this.start(blockId, entry);
    });
  }
  private async start(blockId: string, entry: Entry) {
    const attempt = ++entry.attempt;
    entry.controller = new AbortController();
    entry.retry.hidden = true;
    entry.progress.value = 0;
    entry.status.textContent = "Uploading…";
    try {
      const result = await uploadAttachment(
        this.pageId,
        entry.file,
        (fraction) => {
          if (attempt === entry.attempt) entry.progress.value = fraction;
        },
        {
          attachmentId: entry.attachmentId,
          signal: entry.controller.signal,
          onFinalizing: () => {
            entry.status.textContent = "Finalizing…";
          },
        },
      );
      if (this.entries.get(blockId) !== entry || attempt !== entry.attempt) return;
      const url = `/api/attachments/${result.id}`;
      const mediaBlockType = result.mime.startsWith("image/") ? "image" : result.mime === "video/mp4" ? "video" : null;
      entry.completed =
        isGenericMediaType(entry.file.type) && mediaBlockType
          ? { mediaBlockType, props: { name: entry.file.name, url } }
          : url;
      entry.status.textContent = this.ready ? "Uploaded" : "Uploaded. Waiting for the document to reconnect…";
      if (this.ready) this.applyCompleted(entry);
    } catch {
      if (this.entries.get(blockId) !== entry || attempt !== entry.attempt) return;
      entry.status.textContent = this.ready ? "Upload failed. Retry or cancel." : "Connect to retry this upload.";
      entry.retry.hidden = false;
      entry.retry.disabled = !this.ready;
    }
  }
  private applyCompleted(entry: Entry) {
    for (const [id, current] of this.entries) {
      if (current !== entry || !entry.completed) continue;
      this.forget(id, entry.completed);
      this.changed?.();
      break;
    }
  }
  dispose() {
    for (const id of this.entries.keys()) this.forget(id);
    this.changed?.();
  }
  private forget(blockId: string, result: UploadResult = "") {
    const entry = this.entries.get(blockId);
    if (!entry) return;
    this.entries.delete(blockId);
    entry.attempt++;
    entry.controller.abort();
    entry.release();
    if (entry.preview) URL.revokeObjectURL(entry.preview);
    entry.resolve(result);
  }
  bind(view: EditorView) {
    this.changed = () => {
      if (!view.isDestroyed) view.dispatch(view.state.tr.setMeta(key, true));
    };
    return () => {
      this.changed = null;
      this.dispose();
    };
  }
  decorations(doc: PMNode) {
    if (!this.entries.size) return DecorationSet.empty;
    const remaining = new Set(this.entries.keys()),
      decorations: Decoration[] = [];
    doc.descendants((node, pos) => {
      const id = node.attrs.id as string;
      const entry = this.entries.get(id);
      if (!entry || !holdsFile(node)) return true;
      remaining.delete(id);
      decorations.push(Decoration.widget(pos + 1, () => entry.element, { key: entry.attachmentId, side: -1 }));
      return false;
    });
    // A deleted block, or one that undo turned back into the block its placeholder took over under the same ID,
    // never receives a late upload.
    for (const id of remaining) this.forget(id);
    return DecorationSet.create(doc, decorations);
  }
}
export const editorUploadsExtension = createExtension(({ options }: ExtensionOptions<{ manager: EditorUploads }>) => ({
  key: "notesLocalUploads",
  prosemirrorPlugins: [
    new Plugin({
      key,
      props: { decorations: (state) => options.manager.decorations(state.doc) },
      view(view) {
        const unbind = options.manager.bind(view);
        return { destroy: unbind };
      },
    }),
  ],
}));
