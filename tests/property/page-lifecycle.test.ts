import * as fc from "fast-check";
import { expect, it } from "vitest";
import { PageTree } from "../../src/client/page-state";
import { newerLock, sessionLock, type LockNotice } from "../../src/client/page-session";
import type { Page } from "../../src/shared/types";
import { parameters } from "./parameters";

it("retains the latest lock across permutations, duplicates and metadata refreshes", () => {
  fc.assert(
    fc.property(
      fc.array(fc.record({ revision: fc.integer({ min: 1, max: 16 }), locked: fc.boolean() }), {
        minLength: 1,
        maxLength: 40,
      }),
      fc.record({ revision: fc.integer({ min: 1, max: 16 }), locked: fc.boolean() }),
      (events, metadata) => {
        const latest = events.reduce<LockNotice | null>(newerLock, null);
        const reverse = [...events, ...events].toReversed().reduce<LockNotice | null>(newerLock, null);
        expect(latest).toEqual(reverse);
        const revision = Math.max(metadata.revision, ...events.map((event) => event.revision));
        const locked = [...events, metadata].some((event) => event.revision === revision && event.locked);
        const decision = sessionLock(metadata, latest);
        expect(decision.locked).toBe(locked);
        expect(decision.target).toBe(
          latest && latest.locked !== metadata.locked && latest.revision >= metadata.revision ? latest.revision : null,
        );
      },
    ),
    parameters,
  );
});

it("a repeated removal never invalidates a newer lookup or resurrects an older one", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("read", "archive", "duplicate", "restore", "empty"), { minLength: 1, maxLength: 40 }),
      (events) => {
        const tree = new PageTree("workspace");
        const row = { workspaceId: "workspace", id: "one" } as Page;
        let operation = 0;
        let absent = false;
        let repeatedRemovals = 0;
        const requests: Array<{ at: number; accepts: (page: Page) => boolean }> = [];
        for (const [index, event] of events.entries()) {
          const generation = index + 1;
          if (event === "read") requests.push({ at: operation, accepts: tree.beginLookup(row.id) });
          if (event === "archive") {
            operation++;
            tree.remove([row.id], generation, String(operation));
            absent = true;
          }
          if (event === "duplicate" && operation)
            repeatedRemovals += tree.remove([row.id], generation, String(operation)).size;
          if (event === "restore" || event === "empty") {
            if (event === "restore") tree.removals.release([row.id], tree.removals.checkpoint());
            else tree.snapshot([], generation);
            absent = false;
          }
          for (const request of requests) expect(request.accepts(row)).toBe(!absent && request.at === operation);
        }
        expect(repeatedRemovals).toBe(0);
      },
    ),
    parameters,
  );
});
