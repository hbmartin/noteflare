// @vitest-environment jsdom
import { BlockNoteEditor, type PartialBlock } from "@blocknote/core";
import { afterEach, describe, expect, it } from "vitest";
import { canAddAfterBlock, canMoveBlock, duplicateBlock, insertBlockBelow, moveBlock } from "./block-menu";
import { footnotesExtension, tabsExtension } from "./editor-feature-blocks";
import { notesSchema } from "./mentions";

const editors: BlockNoteEditor<any, any, any>[] = [];
afterEach(() => {
  for (const editor of editors.splice(0)) editor.unmount();
  document.body.replaceChildren();
});

function editorWith(initialContent: PartialBlock<any, any, any>[]) {
  const editor = BlockNoteEditor.create({
    schema: notesSchema,
    extensions: [tabsExtension, footnotesExtension],
    initialContent,
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  editor.mount(host);
  editors.push(editor);
  return editor;
}

type Outline = string | [string, Outline[]];
// Block ids in document order, with children nested, so tests can compare structure at a glance.
function outline(blocks: { id: string; children: unknown[] }[]): Outline[] {
  return blocks.map((block) =>
    block.children.length ? [block.id, outline(block.children as { id: string; children: unknown[] }[])] : block.id,
  );
}
const text = (id: string, content = id) => ({ id, type: "paragraph" as const, content });
const doc = (editor: BlockNoteEditor<any, any, any>) => editor.prosemirrorState.doc;
const structure = (editor: BlockNoteEditor<any, any, any>) => outline(editor.document);

describe("block menu actions", () => {
  it("swaps a block with its siblings and keeps nested children with it", () => {
    const editor = editorWith([text("a"), { ...text("b"), children: [text("b1"), text("b2")] }, text("c")]);
    expect(canMoveBlock(doc(editor), "a", -1)).toBe(false);
    expect(moveBlock(editor, "a", -1)).toBe(false);

    expect(moveBlock(editor, "b", -1)).toBe(true);
    expect(structure(editor)).toEqual([["b", ["b1", "b2"]], "a", "c"]);
    expect(moveBlock(editor, "b", 1)).toBe(true);
    expect(structure(editor)).toEqual(["a", ["b", ["b1", "b2"]], "c"]);

    // Nested blocks move among their siblings and never leave their parent.
    expect(canMoveBlock(doc(editor), "b1", -1)).toBe(false);
    expect(canMoveBlock(doc(editor), "b2", 1)).toBe(false);
    expect(moveBlock(editor, "b2", -1)).toBe(true);
    expect(structure(editor)).toEqual(["a", ["b", ["b2", "b1"]], "c"]);
  });

  it("moves list items within their list", () => {
    const editor = editorWith([
      { id: "one", type: "numberedListItem", content: "One" },
      { id: "two", type: "numberedListItem", content: "Two" },
      { id: "after", type: "paragraph", content: "After" },
    ]);
    expect(moveBlock(editor, "two", -1)).toBe(true);
    expect(editor.document.slice(0, 2).map((block) => [block.id, block.type])).toEqual([
      ["two", "numberedListItem"],
      ["one", "numberedListItem"],
    ]);
  });

  it("keeps tab panels inside their tabs block", () => {
    const editor = editorWith([
      text("before"),
      {
        id: "tabs",
        type: "tabs",
        children: [
          { id: "first", type: "tabPanel", props: { label: "First" }, children: [text("p1"), text("p2")] },
          { id: "second", type: "tabPanel", props: { label: "Second" }, children: [text("q1")] },
        ],
      },
      text("after"),
    ]);
    for (const panel of ["first", "second"]) {
      expect(canMoveBlock(doc(editor), panel, -1)).toBe(false);
      expect(canMoveBlock(doc(editor), panel, 1)).toBe(false);
      expect(canAddAfterBlock(doc(editor), panel)).toBe(false);
      expect(duplicateBlock(editor, panel)).toBeNull();
      expect(insertBlockBelow(editor, panel)).toBeNull();
    }
    // Neighbours swap with the whole tabs block, and blocks inside a panel move within it.
    expect(moveBlock(editor, "after", -1)).toBe(true);
    expect(moveBlock(editor, "p2", -1)).toBe(true);
    expect(structure(editor)).toEqual([
      "before",
      "after",
      [
        "tabs",
        [
          ["first", ["p2", "p1"]],
          ["second", ["q1"]],
        ],
      ],
    ]);
    doc(editor).check();
  });

  it("duplicates a block with its children under fresh ids, right after the original", () => {
    const editor = editorWith([{ ...text("a", "Parent"), children: [text("child", "Child")] }, text("b")]);
    const copy = duplicateBlock(editor, "a");
    expect(copy).toBeTruthy();
    expect(copy).not.toBe("a");
    const [original, duplicate, next] = editor.document;
    expect([original!.id, next!.id]).toEqual(["a", "b"]);
    expect(duplicate!.id).toBe(copy);
    expect(duplicate!.content).toEqual(original!.content);
    expect(duplicate!.children).toHaveLength(1);
    expect(duplicate!.children[0]!.id).not.toBe("child");
    expect(duplicate!.children[0]!.content).toEqual(original!.children[0]!.content);
  });

  it("inserts an empty paragraph below a block and puts the cursor in it", () => {
    const editor = editorWith([{ ...text("a"), children: [text("child")] }, text("b")]);
    const inserted = insertBlockBelow(editor, "a");
    expect(structure(editor)).toEqual([["a", ["child"]], inserted, "b"]);
    expect(editor.getTextCursorPosition().block.id).toBe(inserted);
    expect(editor.getBlock(inserted!)?.content).toEqual([]);
  });
});
