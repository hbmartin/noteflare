import * as fc from "fast-check";
import { expect, it } from "vitest";
import { CollaborationDurability } from "../../src/client/collaboration-durability";
import { parameters } from "./parameters";

it("keeps new edits pending across duplicate and out-of-order acknowledgments", () => {
  const operations = fc.array(fc.oneof(fc.constant("change" as const), fc.nat({ max: 64 })), { maxLength: 70 });
  fc.assert(
    fc.property(operations, (sequence) => {
      const durability = new CollaborationDurability();
      const pending = new Set<number>();
      let totalChanges = 0;
      for (const operation of sequence) {
        if (operation === "change") {
          durability.markChanged();
          pending.add(++totalChanges);
        } else {
          const acknowledged = operation % (totalChanges + 1);
          durability.acknowledge(acknowledged);
          for (const change of pending) if (change <= acknowledged) pending.delete(change);
        }
        expect(durability.hasUnsyncedChanges).toBe(pending.size > 0);
        expect(durability.barrierGeneration()).toBe(pending.size ? totalChanges : null);
      }
    }),
    parameters,
  );
});
