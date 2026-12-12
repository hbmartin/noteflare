// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { BlockNoteEditor, type Block, type PartialBlock } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { yUndoPluginKey } from "y-prosemirror";
import * as Y from "yjs";
import { EditorUploads, editorUploadsExtension, type UploadResult } from "./editor-uploads";
import { uploadAttachment } from "./uploads";

vi.mock("./uploads", () => ({ uploadAttachment: vi.fn() }));

/**
 * An editor whose uploads stay pending until the test settles each one by file name. With `collaboration`, history
 * runs through the Yjs undo manager, as in the app. With `manager`, uploads go through the app's `EditorUploads`
 * instead, and the test holds each request through the mocked `uploadAttachment`.
 */
function editorWithHeldUploads(
  initialContent: PartialBlock[],
  { collaboration, manager }: { collaboration?: Y.Doc; manager?: EditorUploads } = {},
) {
  const finishes = new Map<string, (url: string) => void>();
  const upload = vi.fn((file: File, blockId?: string): Promise<UploadResult> =>
    manager ? manager.upload(file, blockId) : new Promise<string>((resolve) => finishes.set(file.name, resolve)),
  );
  const extensions = manager ? [editorUploadsExtension({ manager })] : [];
  const editor = collaboration
    ? BlockNoteEditor.create(
        withCollaboration({
          uploadFile: upload,
          extensions,
          collaboration: {
            fragment: collaboration.getXmlFragment("document-store"),
            user: { name: "Test", color: "#123456" },
          },
        }),
      )
    : BlockNoteEditor.create({ initialContent, uploadFile: upload, extensions });
  const host = document.body.appendChild(document.createElement("div"));
  editor.mount(host);
  if (collaboration) editor.replaceBlocks(editor.document, initialContent);
  const transfer = (names: string[]) => {
    const files = names.map((name) => new File([name], name));
    return {
      types: ["Files"],
      getData: () => "",
      items: files.map((file) => ({ type: file.type, getAsFile: () => file })),
    };
  };
  const paste = (names: string[]) => {
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", { value: transfer(names) });
    editor.prosemirrorView.dom.dispatchEvent(event);
  };
  /** Drops files onto a block. Returns the coordinate lookup, which finds nothing after the first call. */
  const drop = (names: string[], targetId: string) => {
    let target: number | undefined;
    editor.prosemirrorState.doc.descendants((node, pos) => {
      // Inside the block's content node.
      if (node.attrs.id === targetId) target = pos + 2;
      return target === undefined;
    });
    // jsdom has no layout. Later lookups find nothing, as after the page scrolls away from the drop point.
    const lookup = vi
      .spyOn(editor.prosemirrorView, "posAtCoords")
      .mockReturnValueOnce({ pos: target!, inside: -1, affinity: 0 })
      .mockReturnValue(null);
    const event = new Event("drop", { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      dataTransfer: { value: transfer(names) },
      clientX: { value: 10 },
      clientY: { value: 10 },
    });
    editor.prosemirrorView.dom.dispatchEvent(event);
    return lookup;
  };
  const finish = (name: string, url: string) => finishes.get(name)!(url);
  const uploadedId = (call: number) => (upload.mock.calls[call] as unknown as [File, string])[1];
  /** Each block's text or `type:name`, indented two spaces per nesting level. */
  const outline = () => {
    const lines: string[] = [];
    const visit = (blocks: Block[], depth: number) => {
      for (const block of blocks) {
        const label =
          block.type === "paragraph"
            ? (block.content as Array<{ text: string }>).map((part) => part.text).join("")
            : `${block.type}:${(block.props as { name: string }).name}`;
        lines.push("  ".repeat(depth) + label);
        visit(block.children, depth + 1);
      }
    };
    visit(editor.document, 0);
    return lines;
  };
  const close = () => {
    editor.unmount();
    host.remove();
    collaboration?.destroy();
  };
  return { editor, upload, paste, drop, finish, uploadedId, outline, close };
}

/** A batch in which one placeholder is deleted while its upload is pending. */
type RemovalCase = {
  removed: string;
  method?: "paste" | "drop";
  initialContent: PartialBlock[];
  files: string[];
  removedIndex: number;
  /** Whether the removed placeholder took over the empty "origin" block instead of following it. */
  reusesOrigin?: boolean;
  /** Other blocks deleted together with the placeholder. */
  alsoRemove?: string[];
  expected: string[];
};

describe("shipped native upload callers", () => {
  it.each(["read-only", "unmounted"])("stops a multi-file paste after its editor becomes %s", async (transition) => {
    let finish!: (url: string) => void;
    const upload = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const editor = BlockNoteEditor.create({ initialContent: [{ type: "paragraph" }], uploadFile: upload });
    const host = document.body.appendChild(document.createElement("div"));
    editor.mount(host);
    const ended = vi.fn(),
      stop = editor.onUploadEnd(ended);
    try {
      const files = [new File(["a"], "one.txt"), new File(["b"], "two.txt")];
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          types: ["Files"],
          getData: () => "",
          items: files.map((file) => ({ type: file.type, getAsFile: () => file })),
        },
      });
      editor.prosemirrorView.dom.dispatchEvent(event);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      if (transition === "read-only") editor.isEditable = false;
      else editor.unmount();
      finish("");
      await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1));
      expect(upload).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      editor.unmount();
      host.remove();
    }
  });
  it("keeps pasted files at their original destination after clipboard access ends and the caret moves", async () => {
    let finishFirst!: (result: Record<string, unknown>) => void;
    const firstUpload = new Promise<Record<string, unknown>>((resolve) => {
      finishFirst = resolve;
    });
    const upload = vi.fn((file: File) =>
      file.name === "photo" ? firstUpload : Promise.resolve("/api/attachments/file"),
    );
    const editor = BlockNoteEditor.create({
      initialContent: [
        { id: "origin", type: "paragraph", content: "Original destination" },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      uploadFile: upload,
    });
    const host = document.body.appendChild(document.createElement("div"));
    editor.mount(host);
    try {
      let clipboardReadable = true;
      const event = new Event("paste", { bubbles: true, cancelable: true });
      const files = [new File(["image"], "photo"), new File(["file"], "document")];
      Object.defineProperty(event, "clipboardData", {
        value: {
          types: ["Files"],
          getData: () => "",
          items: files.map((file) => ({ type: file.type, getAsFile: () => (clipboardReadable ? file : null) })),
        },
      });
      editor.setTextCursorPosition("origin");
      editor.prosemirrorView.dom.dispatchEvent(event);
      clipboardReadable = false;
      const first = editor.document[1];
      expect(first?.type).toBe("file");
      expect(upload).toHaveBeenCalledTimes(1);

      editor.setTextCursorPosition("later");
      finishFirst({ mediaBlockType: "image", props: { name: "photo", url: "/api/attachments/image" } });
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
      expect(editor.document.map((block) => block.type)).toEqual(["paragraph", "image", "file", "paragraph"]);
      expect(editor.document[1]).toMatchObject({
        id: first?.id,
        props: { name: "photo", url: "/api/attachments/image" },
      });
      expect(editor.document[2]).toMatchObject({ props: { name: "document", url: "/api/attachments/file" } });
    } finally {
      editor.unmount();
      host.remove();
    }
  });

  const removalCases: RemovalCase[] = [
    {
      removed: "the first placeholder",
      initialContent: [
        { id: "origin", type: "paragraph", content: "Original destination" },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      files: ["one", "two", "three"],
      removedIndex: 0,
      expected: ["Original destination", "file:two", "file:three", "New caret position"],
    },
    {
      removed: "a later placeholder after an earlier one survives",
      initialContent: [
        { id: "origin", type: "paragraph", content: "Original destination" },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      files: ["one", "two", "three"],
      removedIndex: 1,
      expected: ["Original destination", "file:one", "file:three", "New caret position"],
    },
    {
      // The first file takes over the empty paragraph, so the next one goes before the following block.
      removed: "a placeholder that replaced an empty paragraph",
      initialContent: [
        { id: "origin", type: "paragraph" },
        { id: "after", type: "paragraph", content: "Following block" },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      files: ["one", "two"],
      removedIndex: 0,
      reusesOrigin: true,
      expected: ["file:two", "Following block", "New caret position"],
    },
    {
      // The block after the gap still marks the destination.
      removed: "the placeholder together with the block before it",
      initialContent: [
        { id: "origin", type: "paragraph", content: "Before the gap" },
        { id: "after", type: "paragraph", content: "After the gap" },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      files: ["one", "two"],
      removedIndex: 0,
      alsoRemove: ["origin"],
      expected: ["file:two", "After the gap", "New caret position"],
    },
    ...(["paste", "drop"] as const).map((method): RemovalCase => ({
      // A sole child has no neighbours, so its parent marks the destination.
      removed: `a nested block's only child after a ${method}`,
      method,
      initialContent: [
        { id: "parent", type: "paragraph", content: "Parent", children: [{ id: "origin", type: "paragraph" }] },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      files: ["one", "two"],
      removedIndex: 0,
      reusesOrigin: true,
      expected: ["Parent", "  file:two", "New caret position"],
    })),
    {
      // With nothing left of the destination, the file goes to the caret.
      removed: "the placeholder and every block around it",
      initialContent: [
        { id: "origin", type: "paragraph", content: "Before the gap" },
        { id: "after", type: "paragraph", content: "After the gap" },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      files: ["one", "two"],
      removedIndex: 0,
      alsoRemove: ["origin", "after"],
      expected: ["New caret position", "file:two"],
    },
  ];
  it.each(removalCases)(
    "keeps inserting the rest of a batch at its destination after $removed is removed",
    async ({
      method = "paste",
      initialContent,
      files,
      removedIndex,
      reusesOrigin = false,
      alsoRemove = [],
      expected,
    }) => {
      const { editor, upload, paste, drop, finish, uploadedId, outline, close } = editorWithHeldUploads(initialContent);
      try {
        let lookup = vi.spyOn(editor.prosemirrorView, "posAtCoords");
        if (method === "drop") lookup = drop(files, "origin");
        else {
          editor.setTextCursorPosition("origin");
          paste(files);
        }
        for (const [index, name] of files.entries()) {
          await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(index + 1));
          if (index !== removedIndex) {
            finish(name, `/api/attachments/${name}`);
            continue;
          }
          // Deleting a placeholder settles its upload with "", as EditorUploads does.
          editor.removeBlocks([uploadedId(index), ...alsoRemove]);
          editor.setTextCursorPosition("later");
          finish(name, "");
        }
        const last = files.length - 1;
        await vi.waitFor(() =>
          expect(editor.getBlock(uploadedId(last))?.props).toMatchObject({ url: `/api/attachments/${files[last]}` }),
        );
        expect(outline()).toEqual(expected);
        // An empty block the first file landed in is taken over rather than followed.
        expect(uploadedId(removedIndex) === "origin").toBe(reusesOrigin);
        // Every surviving file has its own upload result, not just the last one.
        const urls = files.map((_, index) =>
          index === removedIndex
            ? null
            : (editor.getBlock(uploadedId(index))?.props as { url?: string } | undefined)?.url,
        );
        expect(urls).toEqual(files.map((name, index) => (index === removedIndex ? null : `/api/attachments/${name}`)));
        // Only a drop's first file reads the drop position; later ones follow the batch's own blocks.
        expect(lookup).toHaveBeenCalledTimes(method === "drop" ? 1 : 0);
      } finally {
        close();
      }
    },
  );

  it("undoing a placeholder leaves earlier typing alone while the rest of the batch arrives", async () => {
    const { editor, upload, paste, finish, uploadedId, outline, close } = editorWithHeldUploads(
      [
        { id: "origin", type: "paragraph", content: "Original destination" },
        { id: "later", type: "paragraph", content: "New caret position" },
      ],
      { collaboration: new Y.Doc() },
    );
    try {
      yUndoPluginKey.getState(editor.prosemirrorState)!.undoManager.clear();
      editor.setTextCursorPosition("origin", "end");
      // Typed just before the paste, well within the undo manager's capture window.
      editor.insertInlineContent(" and notes");
      paste(["one", "two"]);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      expect(outline()).toEqual(["Original destination and notes", "file:one", "New caret position"]);

      expect(editor.undo()).toBe(true);
      expect(outline()).toEqual(["Original destination and notes", "New caret position"]);
      finish("one", "");
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
      finish("two", "/api/attachments/two");
      await vi.waitFor(() =>
        expect(editor.getBlock(uploadedId(1))?.props).toMatchObject({ url: "/api/attachments/two" }),
      );
      expect(outline()).toEqual(["Original destination and notes", "file:two", "New caret position"]);

      // The upload result, the second placeholder and the typing each undo on their own.
      expect(editor.undo()).toBe(true);
      expect(editor.getBlock(uploadedId(1))?.props).toMatchObject({ url: "" });
      expect(editor.undo()).toBe(true);
      expect(outline()).toEqual(["Original destination and notes", "New caret position"]);
      expect(editor.undo()).toBe(true);
      expect(outline()).toEqual(["Original destination", "New caret position"]);
    } finally {
      close();
    }
  });

  it("undoing a placeholder that took over an empty paragraph cancels its upload and starts the next file", async () => {
    const requests: Array<{ signal: AbortSignal; finish: (id: string) => void }> = [];
    vi.mocked(uploadAttachment).mockImplementation(
      (_pageId, file, _progress, options) =>
        new Promise((resolve) =>
          requests.push({
            signal: options!.signal!,
            finish: (id) =>
              resolve({ id, pageId: "page", name: file.name, mime: "application/octet-stream", size: file.size }),
          }),
        ),
    );
    const manager = new EditorUploads("page");
    manager.setReady(true);
    const { editor, paste, uploadedId, outline, close } = editorWithHeldUploads(
      [
        { id: "origin", type: "paragraph" },
        { id: "after", type: "paragraph", content: "Next" },
      ],
      { collaboration: new Y.Doc(), manager },
    );
    try {
      yUndoPluginKey.getState(editor.prosemirrorState)!.undoManager.clear();
      editor.setTextCursorPosition("origin", "end");
      paste(["one", "two"]);
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      expect(uploadedId(0)).toBe("origin");
      expect(outline()).toEqual(["file:one", "Next"]);

      // Undo turns the placeholder back into the empty paragraph it took over, under the same ID.
      expect(editor.undo()).toBe(true);
      expect(outline()).toEqual(["", "Next"]);
      expect(requests[0]!.signal.aborted).toBe(true);
      expect(document.querySelector('[aria-label="Uploading one"]')).toBeNull();
      // The next file starts without anyone retrying or cancelling the undone one.
      await vi.waitFor(() => expect(requests).toHaveLength(2));

      requests[0]!.finish("one");
      requests[1]!.finish("two");
      await vi.waitFor(() =>
        expect(editor.getBlock(uploadedId(1))?.props).toMatchObject({ url: "/api/attachments/two" }),
      );
      expect(editor.getBlock("origin")?.type).toBe("paragraph");
      expect(outline()).toEqual(["", "file:two", "Next"]);
    } finally {
      close();
    }
  });

  it("keeps the placeholder busy until overlapping replacement uploads both settle", async () => {
    const finishes: Array<(url: string) => void> = [];
    const editor = BlockNoteEditor.create({
      initialContent: [{ id: "media", type: "file" }],
      uploadFile: () => new Promise<string>((resolve) => finishes.push(resolve)),
    });
    const host = document.body.appendChild(document.createElement("div"));
    editor.mount(host);
    try {
      const first = editor.uploadFile!(new File(["first"], "first.txt"), "media");
      const second = editor.uploadFile!(new File(["second"], "second.txt"), "media");
      finishes[0]!("");
      await first;
      expect(host.querySelectorAll(".bn-file-loading-preview")).toHaveLength(1);
      finishes[1]!("");
      await second;
      expect(host.querySelectorAll(".bn-file-loading-preview")).toHaveLength(0);
      expect(host.querySelectorAll(".bn-add-file-button")).toHaveLength(1);
    } finally {
      editor.unmount();
      host.remove();
    }
  });
  it("does not apply cancelled or removed paste uploads", async () => {
    let finish!: (url: string) => void;
    const upload = vi.fn(
      () =>
        new Promise<string>((resolve) => {
          finish = resolve;
        }),
    );
    const editor = BlockNoteEditor.create({ initialContent: [{ type: "paragraph" }], uploadFile: upload });
    const host = document.body.appendChild(document.createElement("div"));
    editor.mount(host);
    const ended = vi.fn();
    const stop = editor.onUploadEnd(ended);
    try {
      for (const removed of [false, true]) {
        const event = new Event("paste", { bubbles: true, cancelable: true });
        const file = new File(["content"], "cancelled.txt", { type: "application/octet-stream" });
        Object.defineProperty(event, "clipboardData", {
          value: { types: ["Files"], getData: () => "", items: [{ type: file.type, getAsFile: () => file }] },
        });
        editor.prosemirrorView.dom.dispatchEvent(event);
        await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(removed ? 2 : 1));
        const id = (upload.mock.calls.at(-1) as unknown as [File, string])[1];
        if (removed) editor.removeBlocks([id]);
        const update = vi.spyOn(editor, "updateBlock");
        // Exercise both the cancellation sentinel and successful completion after deletion.
        finish(removed ? "/api/attachments/late" : "");
        await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(removed ? 2 : 1));
        expect(update).not.toHaveBeenCalled();
        expect(Boolean(editor.getBlock(id))).toBe(!removed);
        expect(editor.prosemirrorView.dom.querySelectorAll(".bn-file-loading-preview")).toHaveLength(0);
        expect(editor.prosemirrorView.dom.querySelectorAll(".bn-add-file-button")).toHaveLength(1);
        update.mockRestore();
      }
    } finally {
      stop();
      editor.unmount();
      host.remove();
    }
  });
});
