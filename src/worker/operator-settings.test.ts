import { expect, it } from "vitest";
import type { Env } from "./env";
import { operatorSnapshot } from "./operator-settings";

const tableAuthority = (bindings: Partial<Record<"TABLE" | "PUBLIC_CONTENT", object>>, publicWorker: boolean) =>
  operatorSnapshot({ TABLE_AUTHORITY_ENABLED: "true", ...bindings } as unknown as Env, publicWorker).values
    .TABLE_AUTHORITY_ENABLED?.missing;

it("accepts either table route on the public Worker and requires TABLE on the application", () => {
  // Managed public Workers delegate table operations over the private PublicContent binding.
  expect(tableAuthority({ PUBLIC_CONTENT: {} }, true)).toEqual([]);
  // Standalone public Workers keep their direct Durable Object binding.
  expect(tableAuthority({ TABLE: {} }, true)).toEqual([]);
  expect(tableAuthority({}, true)).toEqual(["PUBLIC_CONTENT"]);
  expect(tableAuthority({ PUBLIC_CONTENT: {} }, false)).toEqual(["TABLE"]);
  expect(tableAuthority({ TABLE: {} }, false)).toEqual([]);
});
