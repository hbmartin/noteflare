import { createExtension } from "@blocknote/core";
import { Plugin } from "prosemirror-state";
import { untypedTransferFiles, withDetectedType } from "./file-type";

/**
 * Re-sends a drop or paste with the detected types so BlockNote picks an image or video block for a photo
 * that arrived untyped. The original event is cancelled before ProseMirror sees it; files are read only
 * after it, and the replacement event goes through BlockNote's usual handlers.
 */
export const untypedFileInsertionExtension = createExtension(() => ({
  key: "untypedFileInsertion",
  prosemirrorPlugins: [
    new Plugin({
      view(view) {
        // Re-sent events go straight to BlockNote, including files that stayed untyped.
        const resent = new WeakSet<Event>();
        const intercept = (event: Event) => {
          if (resent.has(event) || !view.editable) return;
          const drop = event.type === "drop";
          const transfer = drop ? (event as DragEvent).dataTransfer : (event as ClipboardEvent).clipboardData;
          const files = untypedTransferFiles(transfer);
          if (!files) return;
          event.preventDefault();
          event.stopImmediatePropagation();
          const position = drop ? { clientX: (event as DragEvent).clientX, clientY: (event as DragEvent).clientY } : {};
          void Promise.all(files.map(withDetectedType)).then((typed) => {
            if (!view.dom.isConnected || !view.editable) return;
            const corrected = new DataTransfer();
            for (const file of typed) corrected.items.add(file);
            const replacement = new Event(event.type, { bubbles: true, cancelable: true });
            Object.defineProperties(replacement, {
              [drop ? "dataTransfer" : "clipboardData"]: { value: corrected },
              clientX: { value: position.clientX ?? 0 },
              clientY: { value: position.clientY ?? 0 },
            });
            resent.add(replacement);
            view.dom.dispatchEvent(replacement);
          });
        };
        view.dom.addEventListener("drop", intercept, true);
        view.dom.addEventListener("paste", intercept, true);
        return {
          destroy() {
            view.dom.removeEventListener("drop", intercept, true);
            view.dom.removeEventListener("paste", intercept, true);
          },
        };
      },
    }),
  ],
}));
