// @vitest-environment jsdom

import type { NodeChange } from "@xyflow/react";
import { describe, expect, it } from "vitest";
import type { DiagramEdge } from "../shared/types";
import { constrainNodeDrag, type NodeDrag } from "./diagram-drag";
import { flowEdge } from "./diagram-rendering";

const drag: NodeDrag = {
  anchorId: "a",
  origins: new Map([
    ["a", { x: 0, y: 0 }],
    ["b", { x: 200, y: 40 }],
  ]),
};

const moved = (id: string, x: number, y: number): NodeChange => ({
  type: "position",
  id,
  position: { x, y },
  dragging: true,
});

describe("constrainNodeDrag", () => {
  it("moves every dragged node along the grabbed node's 15° direction", () => {
    const changes: NodeChange[] = [
      moved("a", 96, 8),
      moved("b", 296, 48),
      moved("c", 5, 5),
      { type: "select", id: "a", selected: true },
    ];
    const constrained = constrainNodeDrag(changes, drag, true);
    // 4.8° from the drag origin rounds to horizontal and keeps the 96.3 px distance.
    expect(constrained[0]).toMatchObject({ position: { x: 96, y: 0 } });
    expect(constrained[1]).toMatchObject({ position: { x: 296, y: 40 } });
    // 9.5° rounds up to the 15° step.
    const steeper = constrainNodeDrag([moved("a", 96, 16)], drag, true);
    expect(steeper[0]).toMatchObject({ position: { x: 94, y: 25 } });
    expect(constrained.slice(2)).toEqual(changes.slice(2));
  });

  it("applies the grid offset of the first selected node even when grabbing another", () => {
    const changes = [moved("a", 97, 12), moved("b", 297, 52)];
    expect(constrainNodeDrag(changes, { ...drag, anchorId: "b" }, false)).toEqual([
      moved("a", 96, 16),
      moved("b", 296, 56),
    ]);
    expect(constrainNodeDrag(changes, drag, true)).toEqual([moved("a", 98, 0), moved("b", 298, 40)]);
  });

  it("keeps changes without an active drag or an angle reference", () => {
    const changes = [moved("a", 96, 16), moved("b", 296, 56)];
    expect(constrainNodeDrag(changes, null, true)).toBe(changes);
    const others = [moved("b", 296, 56)];
    expect(constrainNodeDrag(others, drag, true)).toBe(others);
  });
});

describe("flowEdge", () => {
  it("draws orthogonal edges as steps, matching the SVG export", () => {
    const edge: DiagramEdge = {
      id: "e",
      source: "a",
      target: "b",
      sourceHandle: "right",
      targetHandle: "left",
      path: "step",
      label: "",
      color: "slate",
      arrow: true,
    };
    expect(flowEdge(edge).type).toBe("step");
    expect(flowEdge({ ...edge, path: "smoothstep" }).type).toBe("smoothstep");
    expect(flowEdge({ ...edge, path: "straight" }).type).toBe("straight");
  });
});
