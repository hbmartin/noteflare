import * as fc from "fast-check";
import { expect, it } from "vitest";
import {
  addDays,
  DependencyLoopError,
  planDependencyShift,
  shiftTimelineValue,
  timelineInterval,
  timelineBar,
  waitingOrder,
  type DependencyShift,
  type TaskDates,
} from "../../src/shared/table-timeline";
import { parameters } from "./parameters";

const BASE = "2026-11-01";
const graphs = fc.integer({ min: 1, max: 8 }).chain((size) =>
  fc.record({
    tasks: fc.array(fc.record({ start: fc.integer({ min: 0, max: 30 }), length: fc.integer({ min: 0, max: 4 }) }), {
      minLength: size,
      maxLength: size,
    }),
    links: fc.array(fc.tuple(fc.nat(size - 1), fc.nat(size - 1)), { maxLength: size * 2 }),
    delta: fc.integer({ min: -5, max: 5 }),
  }),
);

/** Row r0 moves by `delta` days; each link says the first row waits on the second. */
function build(input: { tasks: { start: number; length: number }[]; links: [number, number][]; delta: number }) {
  const dates = new Map<string, TaskDates>(
    input.tasks.map((task, index) => [
      `r${index}`,
      { start: addDays(BASE, task.start), end: task.length ? addDays(BASE, task.start + task.length) : null },
    ]),
  );
  const blockedBy = new Map<string, string[]>();
  for (const [waiting, blocker] of input.links)
    blockedBy.set(`r${waiting}`, [...new Set([...(blockedBy.get(`r${waiting}`) ?? []), `r${blocker}`])]);
  const before = dates.get("r0")!;
  const after = {
    start: addDays(String(before.start), input.delta),
    end: before.end ? addDays(String(before.end), input.delta) : null,
  };
  return { dates, blockedBy, before, moved: new Map(dates).set("r0", after) };
}

function reachableLoop(blockedBy: Map<string, string[]>) {
  const waitingOn = new Map<string, string[]>();
  for (const [waiting, blockers] of blockedBy)
    for (const blocker of blockers) waitingOn.set(blocker, [...(waitingOn.get(blocker) ?? []), waiting]);
  const state = new Map<string, "open" | "done">();
  const visit = (node: string): boolean => {
    if (state.get(node) === "open") return true;
    if (state.get(node) === "done") return false;
    state.set(node, "open");
    if ((waitingOn.get(node) ?? []).some(visit)) return true;
    state.set(node, "done");
    return false;
  };
  return visit("r0");
}

function apply(graph: ReturnType<typeof build>, mode: DependencyShift) {
  const changes = planDependencyShift({
    movedId: "r0",
    before: graph.before,
    tasks: graph.moved,
    blockedBy: graph.blockedBy,
    mode,
  });
  const after = new Map(graph.moved);
  for (const [id, change] of changes) after.set(id, { start: change.start, end: change.end ?? after.get(id)!.end });
  return after;
}

const bar = (dates: TaskDates | undefined) => timelineBar(dates?.start, dates?.end, "UTC")!;

it("rejects a dependency traversal exactly when its reachable rows form a loop", () => {
  fc.assert(
    fc.property(graphs, fc.constantFrom<DependencyShift>("keepGap", "overlap"), (input, mode) => {
      const graph = build(input);
      const outcome = (() => {
        try {
          apply(graph, mode);
          return "planned";
        } catch (error) {
          return error instanceof DependencyLoopError ? "loop" : "error";
        }
      })();
      const traverses = mode === "overlap" || input.delta !== 0;
      expect(outcome).toBe(traverses && reachableLoop(graph.blockedBy) ? "loop" : "planned");
    }),
    parameters,
  );
});

/** Rows that move with r0, or none when a loop would reject the move. */
function moving(graph: ReturnType<typeof build>) {
  return reachableLoop(graph.blockedBy) ? [] : waitingOrder("r0", graph.blockedBy);
}

it("keeps the gap between every moving blocker and the row waiting on it", () => {
  fc.assert(
    fc.property(graphs, (input) => {
      const graph = build(input);
      const waiting = moving(graph);
      const after = waiting.length ? apply(graph, "keepGap") : graph.moved;
      const moved = new Set(["r0", ...waiting]);
      const pairs = waiting.flatMap((row) =>
        (graph.blockedBy.get(row) ?? []).filter((blocker) => moved.has(blocker)).map((blocker) => [row, blocker]),
      );
      const gap = (dates: Map<string, TaskDates>, [row, blocker]: string[]) =>
        bar(dates.get(row!)).start - bar(dates.get(blocker!)).end;
      for (const pair of pairs) expect(gap(after, pair)).toBeGreaterThanOrEqual(gap(graph.dates, pair));
    }),
    parameters,
  );
});

it("leaves no waiting row starting before a blocker ends, and never pulls one earlier", () => {
  fc.assert(
    fc.property(graphs, (input) => {
      const graph = build(input);
      const waiting = moving(graph);
      const after = waiting.length ? apply(graph, "overlap") : graph.moved;
      expect(waiting.filter((row) => bar(after.get(row)).start < bar(graph.dates.get(row)).start)).toEqual([]);
      expect(
        waiting.flatMap((row) =>
          (graph.blockedBy.get(row) ?? []).filter((blocker) => bar(after.get(blocker)).end > bar(after.get(row)).start),
        ),
      ).toEqual([]);
    }),
    parameters,
  );
});

it("preserves mixed date and timestamp constraints after rounding and across clock changes", () => {
  fc.assert(
    fc.property(
      fc.array(fc.constantFrom("day", "offset", "local"), { minLength: 1, maxLength: 6 }),
      fc.integer({ min: -2880, max: 2880 }),
      fc.constantFrom("2026-03-07", "2026-10-31"),
      fc.constantFrom<DependencyShift>("keepGap", "overlap"),
      (kinds, delta, rootDate, mode) => {
        const timeZone = "America/New_York";
        const zones = { start: timeZone, end: timeZone };
        const before = { start: `${rootDate}T08:00:00`, end: `${rootDate}T23:00:00` };
        const current = {
          ...before,
          end: shiftTimelineValue(before.end, delta, timeZone, true),
        };
        const tasks = new Map<string, TaskDates>([["root", current]]);
        const blockedBy = new Map<string, string[]>();
        for (const [index, kind] of kinds.entries()) {
          const id = String(index);
          const date = addDays(rootDate, index + 1);
          const start = kind === "day" ? date : `${date}T01:30:00${kind === "offset" ? "-05:00" : ""}`;
          tasks.set(id, { start, end: null });
          blockedBy.set(id, [index ? String(index - 1) : "root"]);
        }
        const changes = planDependencyShift({ movedId: "root", before, tasks, blockedBy, mode, zones, timeZone });
        const interval = (dates: TaskDates) => timelineInterval(dates.start, dates.end, timeZone, zones)!;
        const after = (id: string) => interval({ ...tasks.get(id)!, ...changes.get(id) });
        for (const [row, [blocker]] of blockedBy) {
          const was = interval(tasks.get(row)!);
          const blockerWas = interval(blocker === "root" ? before : tasks.get(blocker!)!);
          const moved = after(row);
          const blockerMoved = after(blocker!);
          const minimum =
            mode === "keepGap" ? was.start + blockerMoved.end - blockerWas.end : Math.max(was.start, blockerMoved.end);
          expect(moved.start).toBeGreaterThanOrEqual(minimum);
        }
      },
    ),
    parameters,
  );
});
