import * as fc from "fast-check";
import { expect, it } from "vitest";
import { buildTree, findNode, isDescendant, sortedTree } from "../../src/shared/tree-model";
import type { Page, PageNode } from "../../src/shared/types";
import { parameters } from "./parameters";

const pages = fc
  .array(fc.record({ parent: fc.nat(), position: fc.constantFrom("a", "Z", "A", "0", "az") }), {
    maxLength: 24,
  })
  .map((entries): Page[] =>
    entries.map(({ parent, position }, index) => {
      const slot = parent % (index + 2);
      return {
        id: `p${index}`,
        parentId: slot < index ? `p${slot}` : slot === index ? null : "absent",
        position,
        spaceId: "general",
        workspaceId: "workspace",
        title: `Page ${index}`,
        kind: "document",
        icon: null,
        revision: 1,
        contentEpoch: 1,
        isTemplate: false,
        archivedAt: null,
        createdAt: 1,
        updatedAt: index,
      };
    }),
  );

it("attaches every page once and sorts siblings independently of ingress order", () => {
  fc.assert(
    fc.property(pages, (input) => {
      const tree = buildTree(input);
      expect(buildTree(input.toReversed())).toEqual(tree);
      const index = new Map(input.map((page) => [page.id, page]));
      const visited: string[] = [];
      function check(nodes: PageNode[], parent: string | null) {
        const keys = nodes.map((node) => `${node.position}\0${node.id}`);
        expect(keys).toEqual(keys.toSorted());
        for (const node of nodes) {
          const expected = index.get(node.id)!;
          expect(parent).toBe(expected.parentId && index.has(expected.parentId) ? expected.parentId : null);
          visited.push(node.id);
          check(node.children, node.id);
        }
      }
      check(tree, null);
      expect(visited.toSorted()).toEqual([...index.keys()].toSorted());
      expect(sortedTree(tree, {})).toEqual(tree);
    }),
    parameters,
  );
});

it("answers ancestry using the original parent chain", () => {
  fc.assert(
    fc.property(pages, fc.nat(), fc.nat(), (input, a, b) => {
      const tree = buildTree(input);
      const index = new Map(input.map((page) => [page.id, page]));
      const ancestor = input[a % (input.length + 1)]?.id ?? "missing-ancestor";
      const descendant = input[b % (input.length + 1)]?.id ?? "missing-descendant";
      const parents = new Set<string>();
      let parent = index.get(descendant)?.parentId;
      while (parent && index.has(parent)) {
        parents.add(parent);
        parent = index.get(parent)?.parentId;
      }
      expect(findNode(tree, descendant)?.id).toBe(index.get(descendant)?.id);
      expect(isDescendant(tree, ancestor, descendant)).toBe(parents.has(ancestor));
    }),
    parameters,
  );
});
