// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { BlockNoteEditor, type PartialBlock } from "@blocknote/core";

/** An editor whose uploads stay pending until the test settles each one by file name. */
function editorWithHeldUploads(initialContent: PartialBlock[]) {
  const finishes = new Map<string, (url: string) => void>();
  const upload = vi.fn((file: File) => new Promise<string>((resolve) => finishes.set(file.name, resolve)));
  const editor = BlockNoteEditor.create({ initialContent, uploadFile: upload });
  const host = document.body.appendChild(document.createElement("div"));
  editor.mount(host);
  const paste = (names: string[]) => {
    const files = names.map((name) => new File([name], name));
    const event = new Event("paste", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "clipboardData", {
      value: {
        types: ["Files"],
        getData: () => "",
        items: files.map((file) => ({ type: file.type, getAsFile: () => file })),
      },
    });
    editor.prosemirrorView.dom.dispatchEvent(event);
  };
  const finish = (name: string, url: string) => finishes.get(name)!(url);
  const uploadedId = (call: number) => (upload.mock.calls[call] as unknown as [File, string])[1];
  const outline = () =>
    editor.document.map((block) =>
      block.type === "paragraph"
        ? (block.content as Array<{ text: string }>).map((part) => part.text).join("")
        : `${block.type}:${(block.props as { name: string }).name}`,
    );
  const close = () => {
    editor.unmount();
    host.remove();
  };
  return { editor, upload, paste, finish, uploadedId, outline, close };
}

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

  it("keeps inserting the rest of a paste at its destination after the first placeholder is removed", async () => {
    const { editor, upload, paste, finish, uploadedId, outline, close } = editorWithHeldUploads([
      { id: "origin", type: "paragraph", content: "Original destination" },
      { id: "later", type: "paragraph", content: "New caret position" },
    ]);
    try {
      editor.setTextCursorPosition("origin");
      paste(["one", "two", "three"]);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      // Deleting a placeholder settles its upload with "", as EditorUploads does.
      editor.removeBlocks([uploadedId(0)]);
      editor.setTextCursorPosition("later");
      finish("one", "");

      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
      finish("two", "/api/attachments/two");
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
      finish("three", "/api/attachments/three");
      await vi.waitFor(() =>
        expect(editor.getBlock(uploadedId(2))?.props).toMatchObject({ url: "/api/attachments/three" }),
      );
      expect(outline()).toEqual(["Original destination", "file:two", "file:three", "New caret position"]);
      expect(editor.getBlock(uploadedId(1))?.props).toMatchObject({ url: "/api/attachments/two" });
    } finally {
      close();
    }
  });

  it("puts the next file after an earlier surviving placeholder when a later one is removed", async () => {
    const { editor, upload, paste, finish, uploadedId, outline, close } = editorWithHeldUploads([
      { id: "origin", type: "paragraph", content: "Original destination" },
      { id: "later", type: "paragraph", content: "New caret position" },
    ]);
    try {
      editor.setTextCursorPosition("origin");
      paste(["one", "two", "three"]);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      finish("one", "/api/attachments/one");
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
      editor.removeBlocks([uploadedId(1)]);
      finish("two", "");

      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
      finish("three", "/api/attachments/three");
      await vi.waitFor(() =>
        expect(editor.getBlock(uploadedId(2))?.props).toMatchObject({ url: "/api/attachments/three" }),
      );
      expect(outline()).toEqual(["Original destination", "file:one", "file:three", "New caret position"]);
    } finally {
      close();
    }
  });

  it("puts the next file before the following block when the removed placeholder replaced an empty one", async () => {
    const { editor, upload, paste, finish, uploadedId, outline, close } = editorWithHeldUploads([
      { id: "empty", type: "paragraph" },
      { id: "after", type: "paragraph", content: "Following block" },
      { id: "later", type: "paragraph", content: "New caret position" },
    ]);
    try {
      editor.setTextCursorPosition("empty");
      paste(["one", "two"]);
      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
      // The first file takes over the empty paragraph, so nothing precedes it.
      expect(uploadedId(0)).toBe("empty");
      editor.removeBlocks([uploadedId(0)]);
      editor.setTextCursorPosition("later");
      finish("one", "");

      await vi.waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
      finish("two", "/api/attachments/two");
      await vi.waitFor(() =>
        expect(editor.getBlock(uploadedId(1))?.props).toMatchObject({ url: "/api/attachments/two" }),
      );
      expect(outline()).toEqual(["file:two", "Following block", "New caret position"]);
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
