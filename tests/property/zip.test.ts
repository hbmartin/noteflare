import * as fc from "fast-check";
import { expect, it } from "vitest";
import { createZip, readZip } from "../../src/shared/zip";
import { parameters } from "./parameters";

it("round-trips independent bytes under unique portable archive paths", async () => {
  const files = fc.array(
    fc.record({
      stem: fc.constantFrom("Page", "file with spaces", "資料", "résumé", "空白 🚀"),
      bytes: fc.uint8Array({ maxLength: 384 }),
    }),
    { maxLength: 12 },
  );
  await fc.assert(
    fc.asyncProperty(files, async (input) => {
      const entries = input.map(({ stem, bytes }, index) => ({ path: `folder-${index}/${stem}.txt`, bytes }));
      expect(await readZip(createZip(entries))).toEqual(entries);
    }),
    parameters,
  );
});
