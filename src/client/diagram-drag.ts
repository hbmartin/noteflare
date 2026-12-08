import type { NodeChange, SnapGrid, XYPosition } from "@xyflow/react";
import { snapPointToAngle } from "../shared/diagram";

export type NodeDrag = { anchorId: string; origins: ReadonlyMap<string, XYPosition> };
export const diagramGrid: SnapGrid = [16, 16];

/**
 * Constrain raw drag positions with one offset. Angle snap uses the grabbed node.
 * Grid snap uses the first live node in the selection, matching React Flow.
 */
export function constrainNodeDrag<T extends NodeChange>(
  changes: T[],
  drag: NodeDrag | null,
  shift: boolean,
  liveNodes: { has(id: string): boolean },
): T[] {
  if (!drag) return changes;
  const live = changes.filter((change) => change.type !== "position" || liveNodes.has(change.id));
  const positions = new Map(
    live.flatMap((change) => (change.type === "position" && change.position ? [[change.id, change] as const] : [])),
  );
  const anchorId = shift ? drag.anchorId : [...drag.origins.keys()].find((id) => positions.has(id));
  const anchor = anchorId === undefined ? undefined : positions.get(anchorId);
  if (anchor?.type !== "position" || !anchor.position) return live.length === changes.length ? changes : live;
  const origin = drag.origins.get(anchor.id)!;
  const base = shift ? origin : anchor.position;
  const snapped = shift
    ? snapPointToAngle(origin, anchor.position)
    : {
        x: Math.round(base.x / diagramGrid[0]) * diagramGrid[0],
        y: Math.round(base.y / diagramGrid[1]) * diagramGrid[1],
      };
  const dx = snapped.x - base.x;
  const dy = snapped.y - base.y;
  return live.map((change) => {
    if (change.type !== "position" || !change.position) return change;
    const start = drag.origins.get(change.id);
    if (!start) return change;
    const position = shift ? start : change.position;
    return { ...change, position: { x: Math.round(position.x + dx), y: Math.round(position.y + dy) } };
  });
}
