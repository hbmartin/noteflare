import type { BlockNoteEditor } from "@blocknote/core";
import { SideMenuExtension, SuggestionMenu } from "@blocknote/core/extensions";
import {
  AddBlockButton,
  BlockColorsItem,
  DragHandleButton,
  RemoveBlockItem,
  SideMenu,
  TableColumnHeaderItem,
  TableRowHeaderItem,
  useBlockNoteEditor,
  useComponentsContext,
  useDictionary,
  useExtension,
  useExtensionState,
} from "@blocknote/react";
import { Fragment, Slice, type Node as PMNode } from "prosemirror-model";
import type { ReactNode } from "react";
import { yUndoPluginKey } from "y-prosemirror";
import { remapFeatureSlice } from "./editor-copy";

export type AnyEditor = BlockNoteEditor<any, any, any>;
type LocatedBlock = { node: PMNode; pos: number; parent: PMNode; index: number };

function locate(doc: PMNode, id: string) {
  let found: LocatedBlock | undefined;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name === "blockContainer" && node.attrs.id === id) {
      const $pos = doc.resolve(pos);
      found = { node, pos, parent: $pos.parent, index: $pos.index() };
    }
    return !found;
  });
  return found;
}

// Tab panels belong to their tabs block, whose strip already moves and duplicates them. Block actions skip them so
// a panel never leaves its tabs and no other block lands between panels.
const isTabPanel = (node: PMNode) => node.firstChild?.type.name === "tabPanel";

/** Whether the block can swap places with its previous (-1) or next (1) sibling. */
export function canMoveBlock(doc: PMNode, id: string, delta: -1 | 1) {
  const block = locate(doc, id);
  if (!block || isTabPanel(block.node)) return false;
  const index = block.index + delta;
  return index >= 0 && index < block.parent.childCount;
}

/** Whether the block can be duplicated or have a block inserted after it. */
export function canAddAfterBlock(doc: PMNode, id: string) {
  const block = locate(doc, id);
  return Boolean(block && !isTabPanel(block.node));
}

// Each action is its own undo step, like the tab strip's moves, so Undo never also removes text typed just before
// or after it.
function undoableStep<T>(editor: AnyEditor, change: () => T) {
  const undo = yUndoPluginKey.getState(editor.prosemirrorState)?.undoManager;
  undo?.stopCapturing();
  try {
    return change();
  } finally {
    undo?.stopCapturing();
  }
}

// A comment belongs to the text it was left on. A copy that kept the thread id would join the original's anchor,
// so selecting the thread would highlight both copies and everything between them.
function withoutComments(node: PMNode): PMNode {
  const marks = node.marks.filter((mark) => mark.type.name !== "comment");
  if (node.isText) return marks.length === node.marks.length ? node : node.mark(marks);
  return node.type.create(node.attrs, Fragment.fromArray([...node.content.content].map(withoutComments)), marks);
}

/**
 * Swaps a block with its sibling in the same parent. Moving the existing nodes keeps the identities of nested blocks,
 * table rows, comments and footnotes, and a block never changes parent, so tabs and columns keep their shape.
 */
export function moveBlock(editor: AnyEditor, id: string, delta: -1 | 1) {
  const doc = editor.prosemirrorState.doc;
  if (!canMoveBlock(doc, id, delta)) return false;
  const block = locate(doc, id)!;
  const sibling = block.parent.child(block.index + delta);
  const from = delta < 0 ? block.pos - sibling.nodeSize : block.pos;
  const to = from + sibling.nodeSize + block.node.nodeSize;
  undoableStep(editor, () =>
    editor.transact((tr) => tr.replaceWith(from, to, delta < 0 ? [block.node, sibling] : [sibling, block.node])),
  );
  return true;
}

/**
 * Inserts a copy of the block and its children right after it, with fresh block, row and footnote ids and without
 * the original's comments.
 */
export function duplicateBlock(editor: AnyEditor, id: string) {
  const block = locate(editor.prosemirrorState.doc, id);
  if (!block || isTabPanel(block.node)) return null;
  const copy = withoutComments(remapFeatureSlice(new Slice(Fragment.from(block.node), 0, 0)).content.firstChild!);
  undoableStep(editor, () => editor.transact((tr) => tr.insert(block.pos + block.node.nodeSize, copy)));
  return String(copy.attrs.id);
}

/** Adds an empty paragraph after the block and puts the cursor in it. */
export function insertBlockBelow(editor: AnyEditor, id: string) {
  if (!canAddAfterBlock(editor.prosemirrorState.doc, id)) return null;
  const [inserted] = undoableStep(editor, () => editor.insertBlocks([{ type: "paragraph" }], id, "after"));
  if (!inserted) return null;
  editor.setTextCursorPosition(inserted, "start");
  return inserted.id;
}

function MenuItem({ label, onClick }: { label: string; onClick: () => void }) {
  const Components = useComponentsContext()!;
  return (
    <Components.Generic.Menu.Item className="bn-menu-item" onClick={onClick}>
      {label}
    </Components.Generic.Menu.Item>
  );
}

/**
 * The drag handle menu: block actions, then BlockNote's delete, color and table header items. `children` adds
 * items such as Copy link to block.
 */
function BlockMenuItems({ children }: { children?: ReactNode }) {
  const dict = useDictionary();
  const editor = useBlockNoteEditor<any, any, any>();
  const suggestionMenu = useExtension(SuggestionMenu);
  const block = useExtensionState(SideMenuExtension, { editor, selector: (state) => state?.block });
  if (!block) return null;
  const doc = editor.prosemirrorState.doc;
  return (
    <>
      {canMoveBlock(doc, block.id, -1) && <MenuItem label="Move up" onClick={() => moveBlock(editor, block.id, -1)} />}
      {canMoveBlock(doc, block.id, 1) && <MenuItem label="Move down" onClick={() => moveBlock(editor, block.id, 1)} />}
      {canAddAfterBlock(doc, block.id) && (
        <>
          <MenuItem label="Duplicate" onClick={() => duplicateBlock(editor, block.id)} />
          <MenuItem
            label="Insert below"
            onClick={() => {
              if (insertBlockBelow(editor, block.id)) suggestionMenu.openSuggestionMenu("/");
            }}
          />
        </>
      )}
      {children}
      <RemoveBlockItem>{dict.drag_handle.delete_menuitem}</RemoveBlockItem>
      <BlockColorsItem>{dict.drag_handle.colors_menuitem}</BlockColorsItem>
      <TableRowHeaderItem>{dict.drag_handle.header_row_menuitem}</TableRowHeaderItem>
      <TableColumnHeaderItem>{dict.drag_handle.header_column_menuitem}</TableColumnHeaderItem>
    </>
  );
}

/**
 * The editor's side menu. On touch screens CSS leaves only the drag handle, which fits the editor's gutter and
 * opens the same menu when tapped; Insert below stands in for the add button there.
 */
export function BlockSideMenu({ children, menuItems }: { children?: ReactNode; menuItems?: ReactNode }) {
  return (
    <SideMenu>
      <AddBlockButton />
      <DragHandleButton>
        <BlockMenuItems>{menuItems}</BlockMenuItems>
      </DragHandleButton>
      {children}
    </SideMenu>
  );
}

/** The side menu for editors without block links. */
export const NotesSideMenu = () => <BlockSideMenu />;
