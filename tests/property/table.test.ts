import * as fc from "fast-check";
import { expect, it } from "vitest";
import { calculateColumn } from "../../src/shared/table-computed";
import { readTableCoverage } from "../../src/shared/table-coverage";
import { parameters } from "./parameters";

it("aggregates bounded integer cells independently of order and other supported cells", () => {
  const cells = fc.array(
    fc.oneof(fc.integer({ min: -10_000, max: 10_000 }), fc.constantFrom(null, "", "ready", false)),
    {
      maxLength: 60,
    },
  );
  fc.assert(
    fc.property(cells, (input) => {
      const numbers = input.filter((cell): cell is number => typeof cell === "number");
      const empty = input.filter((cell) => cell === null || cell === "").length;
      const sum = numbers.reduce((total, value) => total + value, 0);
      const ordered = numbers.toSorted((a, b) => a - b);
      const expected = {
        row_count: input.length,
        empty_count: empty,
        nonempty_count: input.length - empty,
        sum,
        average: numbers.length ? sum / numbers.length : null,
        min: ordered[0] ?? null,
        max: ordered.at(-1) ?? null,
      } as const;
      for (const kind of Object.keys(expected) as (keyof typeof expected)[]) {
        const result = calculateColumn(kind, input);
        expect(result).toEqual({ kind, value: expected[kind], errorCount: 0, unsupportedCount: 0 });
        expect(calculateColumn(kind, input.toReversed())).toEqual(result);
      }
    }),
    parameters,
  );
});

it("accepts complete safe revision pairs and drops malformed generations or revisions", () => {
  const bad = fc.oneof(
    fc.integer({ max: -1 }),
    fc.string(),
    fc.boolean(),
    fc.constantFrom(null, NaN, Infinity, 0.5, Number.MAX_SAFE_INTEGER + 1),
  );
  fc.assert(
    fc.property(
      fc.integer({ min: 1, max: Number.MAX_SAFE_INTEGER }),
      fc.nat({ max: Number.MAX_SAFE_INTEGER }),
      bad,
      (generation, revision, invalid) => {
        expect(readTableCoverage({ generation, revision, extra: true })).toEqual({ generation, revision });
        expect(readTableCoverage({ generation: invalid, revision })).toBeUndefined();
        expect(readTableCoverage({ generation, revision: invalid })).toBeUndefined();
        expect(readTableCoverage({ generation: 0, revision })).toBeUndefined();
      },
    ),
    parameters,
  );
});
