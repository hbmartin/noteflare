import * as fc from "fast-check";
import { expect, it } from "vitest";
import { cleanTitle, titleTransition } from "../../src/client/title-state";
import { parameters } from "./parameters";

it("only the original operation can settle a save and no result consumes later typing", () => {
  const events = fc.oneof(
    fc.string({ maxLength: 200 }).map((value) => ({ type: "edit", value, revision: 10 }) as const),
    fc.constant({ type: "checking", operationId: "A" } as const),
    fc.constant({ type: "unknown", operationId: "A" } as const),
    fc.constant({ type: "saved", operationId: "old", currentRevision: 11 } as const),
    fc.constant({
      type: "submit",
      submission: { value: "extra", revision: 10, operationId: "duplicate" },
      retry: false,
    } as const),
  );
  fc.assert(
    fc.property(fc.array(events, { maxLength: 30 }), fc.integer({ min: 11, max: 1000 }), (sequence, revision) => {
      const submission = { operationId: "A", value: "Original", revision: 10 };
      let state = titleTransition(cleanTitle, { type: "submit", submission, retry: false });
      let last: string | undefined;
      for (const event of sequence) {
        state = titleTransition(state, event);
        if (event.type === "edit") last = event.value;
        expect(state.pending?.operationId).toBe("A");
        expect(state.pending?.value).toBe("Original");
        expect(state.draft?.value).toBe(last);
      }
      const saved = titleTransition(state, { type: "saved", operationId: "A", currentRevision: revision });
      const refused = titleTransition(state, { type: "refused", operationId: "A", reason: "changed" });
      expect(refused.refused?.value).toBe("Original");
      for (const result of [saved, refused]) {
        expect(result.pending).toBeNull();
        expect(result.draft?.value).toBe(last);
        expect(result.draft?.explicit).toBe(last === undefined ? undefined : true);
        expect(titleTransition(result, { type: "unknown", operationId: "A" })).toBe(result);
      }
    }),
    parameters,
  );
});
