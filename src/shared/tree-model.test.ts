import { describe, expect, it } from "vitest";
import type { Page } from "./types";
import { buildTree, findNode, isDescendant, sortedTree } from "./tree-model";

const page = (id: string, parentId: string | null, position: string): Page => ({
  id,
  parentId,
  position,
  workspaceId: "w",
  spaceId: "w-general",
  kind: "document",
  title: id,
  icon: null,
  revision: 1,
  contentEpoch: 1,
  isTemplate: false,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
});

describe("page tree", () => {
  it("sorts only each selected branch and restores exact manual positions", () => {
    const tree = buildTree([
      page("container", null, "a"),
      { ...page("b", "container", "a"), title: "Note 10", updatedAt: 2 },
      { ...page("a", "container", "b"), title: "note 2", updatedAt: 3 },
      page("nested", "b", "a"),
    ]);
    expect(sortedTree(tree, { root: "title-desc" })[0]!.children.map((child) => child.id)).toEqual(["b", "a"]);
    expect(sortedTree(tree, { root: "manual", container: "title-asc" })[0]!.children.map((child) => child.id)).toEqual([
      "a",
      "b",
    ]);
    expect(sortedTree(tree, { container: "updated-asc" })[0]!.children.map((child) => child.id)).toEqual(["b", "a"]);
    expect(sortedTree(tree, { container: "manual" })[0]!.children.map((child) => child.position)).toEqual(["a", "b"]);
    expect(tree[0]!.children.map((child) => child.id)).toEqual(["b", "a"]);
  });
  it("builds a deterministic ordered immutable tree", () => {
    const source = [page("child-b", "root", "b"), page("root", null, "a"), page("child-a", "root", "a")];
    const tree = buildTree(source);
    expect(tree[0]!.children.map((child) => child.id)).toEqual(["child-a", "child-b"]);
    expect(source[0]).not.toHaveProperty("children");
  });

  it("uses SQLite BINARY-compatible ordering for mixed-case positions", () => {
    const tree = buildTree([page("lower", null, "a"), page("upper", null, "A")]);
    expect(tree.map((item) => item.id)).toEqual(["upper", "lower"]);
  });

  it("finds descendants for cycle prevention", () => {
    const tree = buildTree([page("root", null, "a"), page("child", "root", "a"), page("leaf", "child", "a")]);
    expect(findNode(tree, "leaf")?.id).toBe("leaf");
    expect(isDescendant(tree, "root", "leaf")).toBe(true);
    expect(isDescendant(tree, "leaf", "root")).toBe(false);
  });

  it("searches sibling branches and applies both directions with stable ties", () => {
    const input = [
      page("root", null, "0"),
      page("earlier", "root", "a"),
      page("later", "root", "b"),
      page("leaf", "later", "a"),
    ];
    const tree = buildTree(input);
    expect(findNode(tree, "leaf")?.parentId).toBe("later");
    expect(findNode(tree, "missing")).toBeNull();
    expect(isDescendant(tree, "missing", "leaf")).toBe(false);
    expect(isDescendant(tree, "root", "root")).toBe(false);
    const leaves = buildTree([
      { ...page("a", null, "Z"), title: "Note 10", updatedAt: 3 },
      { ...page("b", null, "0"), title: "Note 2", updatedAt: 1 },
      { ...page("c", null, "0"), title: "note 2", updatedAt: 2 },
    ]);
    expect(sortedTree(leaves, { root: "title-asc" }).map(({ id }) => id)).toEqual(["b", "c", "a"]);
    expect(sortedTree(leaves, { root: "title-desc" }).map(({ id }) => id)).toEqual(["a", "b", "c"]);
    expect(sortedTree(leaves, { root: "updated-desc" }).map(({ id }) => id)).toEqual(["a", "c", "b"]);
    expect(buildTree([page("orphan", "removed-parent", "a")]).map(({ id }) => id)).toEqual(["orphan"]);
  });
});
