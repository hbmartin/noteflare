import * as fc from "fast-check";
import { expect, it } from "vitest";
import { diffDocuments } from "../../src/shared/block-diff";
import type { ProseMirrorJson } from "../../src/shared/types";
import { parameters } from "./parameters";

function document(blocks: readonly { id: string; text: string }[]): ProseMirrorJson {
  return {
    type: "doc",
    content: [
      {
        type: "blockGroup",
        content: blocks.map(({ id, text }) => ({
          type: "blockContainer",
          attrs: { id },
          content: [{ type: "paragraph", content: [{ type: "text", text }] }],
        })),
      },
    ],
  };
}

it("classifies inserts, removals, and text edits without counting index shifts as moves", () => {
  const changes = fc.array(
    fc.record({
      text: fc.string({ maxLength: 30 }),
      action: fc.constantFrom("keep", "remove", "modify", "insert"),
    }),
    { maxLength: 18 },
  );
  fc.assert(
    fc.property(changes, (entries) => {
      const blocks = entries.map((entry, index) => ({ ...entry, id: `b${index}` }));
      const before = document(blocks.filter(({ action }) => action !== "insert"));
      const after = document(
        blocks
          .filter(({ action }) => action !== "remove")
          .map((block) => ({
            ...block,
            text: block.action === "modify" ? `${block.text}!` : block.text,
          })),
      );
      const diff = diffDocuments(before, after);
      const byKind = { insert: "added", remove: "removed", modify: "modified" } as const;
      const expected = blocks.flatMap(({ action, id }) => (action === "keep" ? [] : [`${id}:${byKind[action]}`]));
      expect(diff.changes.map(({ id, kind }) => `${id}:${kind}`).toSorted()).toEqual(expected.toSorted());
      expect(diff.identical).toBe(expected.length === 0);
      expect(diffDocuments(before, structuredClone(before)).identical).toBe(true);
    }),
    parameters,
  );
});

it("reports the minimum number of sibling moves for a permutation", () => {
  fc.assert(
    fc.property(fc.uniqueArray(fc.integer({ min: 0, max: 50 }), { maxLength: 14 }), (order) => {
      const makeBlocks = (ids: number[]) => ids.map((id) => ({ id: `b${id}`, text: String(id) }));
      const diff = diffDocuments(document(makeBlocks(order.toSorted((a, b) => a - b))), document(makeBlocks(order)));
      // A quadratic reference computes the longest subsequence that can stay in place.
      const longestEndingAt: number[] = [];
      for (const [index, value] of order.entries()) {
        const prior = longestEndingAt.filter((_, previous) => order[previous]! < value);
        longestEndingAt[index] = Math.max(0, ...prior) + 1;
      }
      expect(diff.counts).toEqual({
        added: 0,
        removed: 0,
        modified: 0,
        moved: order.length - Math.max(0, ...longestEndingAt),
      });
    }),
    parameters,
  );
});
