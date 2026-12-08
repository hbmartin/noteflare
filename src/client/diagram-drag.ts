import type { NodeChange, XYPosition } from "@xyflow/react";
import { snapPointToAngle } from "../shared/diagram";

export type NodeDrag = { anchorId: string; origins: ReadonlyMap<string, XYPosition> };

/**
 * While Shift is held, moves every dragged node along the grabbed node's direction from its drag origin,
 * rounded to 15° steps. The angle snap replaces the grid snap for that move.
 */
export function constrainNodeDrag<T extends NodeChange>(changes: T[], drag: NodeDrag | null, shift: boolean): T[] {
  if (!drag || !shift) return changes;
  const origin = drag.origins.get(drag.anchorId);
  const anchor = changes.find((change) => change.type === "position" && change.id === drag.anchorId);
  if (!origin || anchor?.type !== "position" || !anchor.position) return changes;
  const snapped = snapPointToAngle(origin, anchor.position);
  const dx = snapped.x - origin.x;
  const dy = snapped.y - origin.y;
  return changes.map((change) => {
    if (change.type !== "position" || !change.position) return change;
    const start = drag.origins.get(change.id);
    if (!start) return change;
    return { ...change, position: { x: Math.round(start.x + dx), y: Math.round(start.y + dy) } };
  });
}
