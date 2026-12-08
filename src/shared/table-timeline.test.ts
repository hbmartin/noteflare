import { describe, expect, it, vi } from "vitest";
import {
  DependencyLoopError,
  dayNumber,
  overlapsWindow,
  parseTimelineDay,
  planDependencyShift,
  planTimelineEdit,
  shiftTimelineValue,
  snapMinutes,
  timelineBar,
  timelineInterval,
  timelinePosition,
  timelineStepMinutes,
  timelineTimestamp,
  timelineWindow,
  waitingOrder,
  validateTimelineRange,
  type TaskDates,
} from "./table-timeline";

const day = (value: string) => dayNumber(value);

describe("timeline positions and bars", () => {
  it("places dates on whole days and timestamps on the viewer's wall clock", () => {
    expect(timelinePosition("2026-11-03", "Asia/Tokyo")).toBe(day("2026-11-03"));
    expect(timelinePosition("2026-02-30", "UTC")).toBeNull();
    expect(timelinePosition("2026-11-03T12:00:00Z", "UTC")).toBe(day("2026-11-03") + 0.5);
    expect(timelinePosition("2026-11-03T12:00:00Z", "America/New_York")).toBeCloseTo(day("2026-11-03") + 7 / 24);
    expect(timelinePosition("soon", "UTC")).toBeNull();
    expect(timelinePosition("", "UTC")).toBeNull();
    expect(parseTimelineDay("2026-11-30")).toBe("2026-11-30");
    expect(parseTimelineDay("2026-11-31")).toBeNull();
    expect(parseTimelineDay("2026-11")).toBeNull();
  });

  it("treats a date-only end as inclusive and falls back to the start when the end is unusable", () => {
    expect(timelineBar("2026-11-03", null, "UTC")).toEqual({
      start: day("2026-11-03"),
      end: day("2026-11-04"),
      dateOnly: true,
      invalidEnd: false,
    });
    expect(timelineBar("2026-11-03", "2026-11-05", "UTC")).toMatchObject({ end: day("2026-11-06"), invalidEnd: false });
    expect(timelineBar("2026-11-03", "2026-11-03", "UTC")).toMatchObject({ end: day("2026-11-04"), invalidEnd: false });
    expect(timelineBar("2026-11-03", "2026-11-01", "UTC")).toMatchObject({ end: day("2026-11-04"), invalidEnd: true });
    expect(timelineBar("2026-11-03", "later", "UTC")).toMatchObject({ invalidEnd: true });
    const start = day("2026-11-03") + 10 / 24;
    expect(timelineBar("2026-11-03T10:00:00Z", undefined, "UTC")).toEqual({
      start,
      end: day("2026-11-03") + 11 / 24,
      dateOnly: false,
      invalidEnd: false,
    });
    expect(timelineBar("2026-11-03T10:00:00Z", "2026-11-03T10:00:00Z", "UTC")).toMatchObject({
      end: day("2026-11-03") + 11 / 24,
      invalidEnd: true,
    });
    expect(() => validateTimelineRange("2026-11-03T10:00:00Z", "2026-11-03T11:00:00+01:00", "UTC")).toThrow(
      "The end must be after the start.",
    );
    expect(timelineBar(null, "2026-11-03", "UTC")).toBeNull();
  });

  it("loads a window around the anchor and counts only bars inside it", () => {
    const window = timelineWindow("2026-11-10", "week");
    expect(window).toMatchObject({ from: "2026-10-27", to: "2026-12-21", days: 56 });
    expect(window.end - window.start).toBe(56);
    expect(
      overlapsWindow({ start: window.start - 1, end: window.start, dateOnly: true, invalidEnd: false }, window),
    ).toBe(false);
    expect(overlapsWindow({ start: window.end, end: window.end + 1, dateOnly: true, invalidEnd: false }, window)).toBe(
      false,
    );
    expect(
      overlapsWindow({ start: window.start - 5, end: window.end + 5, dateOnly: true, invalidEnd: false }, window),
    ).toBe(true);
  });
});

describe("timeline moves", () => {
  it("snaps dates to days and times to 15 or 60 minutes at close zoom", () => {
    expect(timelineStepMinutes("day", true)).toBe(1_440);
    expect(timelineStepMinutes("day", false)).toBe(15);
    expect(timelineStepMinutes("week", false)).toBe(60);
    expect(timelineStepMinutes("month", false)).toBe(1_440);
    expect(snapMinutes(22, 15)).toBe(15);
    expect(snapMinutes(23, 15)).toBe(30);
    expect(Object.is(snapMinutes(-7, 15), 0)).toBe(true);
  });

  it("shifts dates by days and timestamps while keeping their offset or wall clock", () => {
    expect(shiftTimelineValue("2026-11-03", 2_880)).toBe("2026-11-05");
    expect(() => shiftTimelineValue("2026-11-03", 90)).toThrow("Dates move in whole days.");
    expect(shiftTimelineValue("2026-11-03T10:00:00Z", 90)).toBe("2026-11-03T11:30:00Z");
    expect(shiftTimelineValue("2026-11-03T10:00:00.125+02:00", -60)).toBe("2026-11-03T09:00:00.125+02:00");
    expect(shiftTimelineValue("2026-11-03T23:30", 60)).toBe("2026-11-04T00:30Z");
    expect(shiftTimelineValue("2026-11-03T10:00:00Z", 1_440)).toBe("2026-11-04T10:00:00Z");
    // Whole days keep 10:00 in the property's zone across the end of daylight saving time.
    expect(shiftTimelineValue("2026-10-31T10:00:00-04:00", 2_880, "America/New_York")).toBe(
      "2026-11-02T10:00:00-05:00",
    );
    // An hour after 01:30 EDT on the night clocks go back is 01:30 EST.
    expect(shiftTimelineValue("2026-11-01T01:30:00-04:00", 60, "America/New_York")).toBe("2026-11-01T01:30:00-05:00");
  });

  it("plans moves and resizes that keep the end after the start", () => {
    expect(planTimelineEdit("move", "2026-11-03", "2026-11-05", 2_880 + 300)).toEqual({
      start: "2026-11-05",
      end: "2026-11-07",
    });
    expect(planTimelineEdit("move", "2026-11-03", null, 600)).toEqual({});
    expect(planTimelineEdit("end", "2026-11-03", null, 2_880)).toEqual({ end: "2026-11-05" });
    expect(planTimelineEdit("end", "2026-11-03", "2026-11-04", -1_440)).toEqual({ end: "2026-11-03" });
    expect(() => planTimelineEdit("end", "2026-11-03", "2026-11-04", -4_320)).toThrow(
      "The end can't be before the start.",
    );
    expect(() => planTimelineEdit("start", "2026-11-03", "2026-11-04", 2_880)).toThrow(
      "The end can't be before the start.",
    );
    expect(planTimelineEdit("end", "2026-11-03T10:00:00Z", null, 30)).toEqual({ end: "2026-11-03T11:30:00Z" });
    expect(planTimelineEdit("start", "2026-11-03T10:00:00Z", "2026-11-03T12:00:00Z", 45)).toEqual({
      start: "2026-11-03T10:45:00Z",
    });
    expect(() => planTimelineEdit("move", null, null, 1_440)).toThrow("Set a start date before moving this row.");
  });
});

describe("dependency shifts", () => {
  // b waits on a, c waits on b, and d waits on both a and c.
  const blockedBy = new Map([
    ["b", ["a"]],
    ["c", ["b"]],
    ["d", ["a", "c"]],
  ]);
  const tasks = (overrides: Record<string, TaskDates> = {}) =>
    new Map<string, TaskDates>(
      Object.entries({
        a: { start: "2026-11-02", end: "2026-11-04" },
        b: { start: "2026-11-06", end: "2026-11-07" },
        c: { start: "2026-11-08", end: null },
        d: { start: "2026-11-20", end: null },
        ...overrides,
      }),
    );
  const plan = (mode: "none" | "keepGap" | "overlap", after: TaskDates, limit?: number) =>
    Object.fromEntries(
      planDependencyShift({
        movedId: "a",
        before: { start: "2026-11-02", end: "2026-11-04" },
        tasks: tasks({ a: after }),
        blockedBy,
        mode,
        ...(limit === undefined ? {} : { limit }),
      }),
    );

  it("orders waiting rows after their blockers and rejects loops", () => {
    expect(waitingOrder("a", blockedBy)).toEqual(["b", "c", "d"]);
    expect(waitingOrder("d", blockedBy)).toEqual([]);
    expect(() => waitingOrder("a", new Map([...blockedBy, ["a", ["c"]]]))).toThrow(DependencyLoopError);
    expect(() => waitingOrder("x", new Map([["x", ["x"]]]))).toThrow(DependencyLoopError);
    // A loop elsewhere in the table doesn't stop unrelated rows from moving.
    expect(waitingOrder("a", new Map([...blockedBy, ["y", ["z"]], ["z", ["y"]]]))).toEqual(["b", "c", "d"]);
  });

  it("keeps every gap by moving waiting rows with the blocker's end, either way", () => {
    expect(plan("keepGap", { start: "2026-11-04", end: "2026-11-06" })).toEqual({
      b: { start: "2026-11-08", end: "2026-11-09" },
      c: { start: "2026-11-10" },
      d: { start: "2026-11-22" },
    });
    expect(plan("keepGap", { start: "2026-10-31", end: "2026-11-02" })).toEqual({
      b: { start: "2026-11-04", end: "2026-11-05" },
      c: { start: "2026-11-06" },
      d: { start: "2026-11-18" },
    });
    // Moving the start alone leaves the end, and so every waiting row, where it was.
    expect(plan("keepGap", { start: "2026-11-01", end: "2026-11-04" })).toEqual({});
  });

  it("pushes only the waiting rows that would start before a blocker ends", () => {
    expect(plan("overlap", { start: "2026-11-04", end: "2026-11-06" })).toEqual({
      b: { start: "2026-11-07", end: "2026-11-08" },
      c: { start: "2026-11-09" },
    });
    expect(plan("overlap", { start: "2026-10-31", end: "2026-11-02" })).toEqual({});
    expect(plan("none", { start: "2026-11-04", end: "2026-11-06" })).toEqual({});
    expect(() => plan("overlap", { start: "2026-11-04", end: "2026-11-06" }, 1)).toThrow(
      "At most 1 waiting rows can be checked in one reschedule.",
    );
  });

  it("moves times by minutes and date-only rows by whole days, rounded up", () => {
    const timed = new Map<string, TaskDates>([
      ["a", { start: "2026-11-02T10:30:00Z", end: "2026-11-02T11:30:00Z" }],
      ["b", { start: "2026-11-02T11:00:00Z", end: null }],
      ["c", { start: "2026-11-03", end: null }],
    ]);
    const links = new Map([
      ["b", ["a"]],
      ["c", ["a"]],
    ]);
    const before = { start: "2026-11-02T09:00:00Z", end: "2026-11-02T10:00:00Z" };
    const shifted = (mode: "keepGap" | "overlap") =>
      Object.fromEntries(planDependencyShift({ movedId: "a", before, tasks: timed, blockedBy: links, mode }));
    expect(shifted("keepGap")).toEqual({ b: { start: "2026-11-02T12:30:00Z" }, c: { start: "2026-11-04" } });
    expect(shifted("overlap")).toEqual({ b: { start: "2026-11-02T11:30:00Z" } });
  });
});

it("resolves legacy timestamps and mixed ranges in explicit zones across DST", () => {
  const zone = "America/New_York";
  expect(timelineTimestamp("2026-11-01T01:15", zone)).toBe(Date.parse("2026-11-01T01:15:00-04:00"));
  expect(timelineTimestamp("2026-03-08T02:30", zone)).toBe(Date.parse("2026-03-08T03:00:00-04:00"));
  const repeated = timelineBar("2026-11-01T01:45:00-04:00", "2026-11-01T01:15:00-05:00", zone)!;
  expect(repeated.invalidEnd).toBe(false);
  expect(repeated.end - repeated.start).toBeCloseTo(0.5 / 25, 8);
  expect(planTimelineEdit("move", "2026-11-03", "2026-11-03T01:00:00+09:00", 1440, {}, "Asia/Tokyo")).toEqual({
    start: "2026-11-04",
    end: "2026-11-04T01:00:00+09:00",
  });
});

it("propagates the actual end change when date rounding differs down a chain", () => {
  const result = planDependencyShift({
    movedId: "a",
    before: { start: "2026-11-02T20:00:00Z", end: "2026-11-02T23:00:00Z" },
    tasks: new Map([
      ["a", { start: "2026-11-02T20:00:00Z", end: "2026-11-03T00:00:00Z" }],
      ["b", { start: "2026-11-03", end: null }],
      ["c", { start: "2026-11-04T00:00:00Z", end: null }],
    ]),
    blockedBy: new Map([
      ["b", ["a"]],
      ["c", ["b"]],
    ]),
    mode: "keepGap",
  });
  expect(Object.fromEntries(result)).toEqual({ b: { start: "2026-11-04" }, c: { start: "2026-11-05T00:00:00Z" } });
});

it("pushes timed dependents by the elapsed duration across spring-forward", () => {
  const result = planDependencyShift({
    movedId: "a",
    before: { start: "2026-03-06T08:00:00-08:00", end: "2026-03-06T09:00:00-08:00" },
    tasks: new Map([
      ["a", { start: "2026-03-08T08:00:00-07:00", end: "2026-03-08T09:00:00-07:00" }],
      ["b", { start: "2026-03-07T08:00:00-08:00", end: null }],
    ]),
    blockedBy: new Map([["b", ["a"]]]),
    zones: { start: "America/Los_Angeles" },
    timeZone: "America/Los_Angeles",
    mode: "overlap",
  });
  expect(result.get("b")).toEqual({ start: "2026-03-08T09:00:00-07:00" });
});

it("rejects over-limit graphs before reading their tasks", () => {
  const waiting = Array.from(
    { length: 501 },
    (_, index) => [String(index), { start: "2026-11-20", end: null }] as const,
  );
  const tasks = new Map<string, TaskDates>(waiting);
  tasks.set("root", { start: "2026-11-02", end: "2026-11-03" });
  const args = {
    movedId: "root",
    before: { start: "2026-11-01", end: null },
    blockedBy: new Map(waiting.map(([id]) => [id, ["root"]])),
    mode: "overlap" as const,
  };
  const readTasks = vi.fn(() => tasks);
  expect(() =>
    planDependencyShift({
      ...args,
      get tasks() {
        return readTasks();
      },
    }),
  ).toThrow("At most 500 waiting rows");
  expect(readTasks).not.toHaveBeenCalled();
  expect(planDependencyShift({ ...args, tasks, blockedBy: new Map([...args.blockedBy].slice(0, 500)) }).size).toBe(0);
});

it("passes the greatest signed shift through an undated branch and preserves gaps at the join", () => {
  const before = { start: "2026-11-02T08:00:00Z", end: "2026-11-02T16:00:00Z" };
  const result = planDependencyShift({
    movedId: "root",
    before,
    tasks: new Map([
      ["root", { ...before, end: "2026-11-02T15:00:00Z" }],
      ["undated", { start: null, end: null }],
      ["timed", { start: "2026-11-05T00:00:00Z", end: null }],
      ["whole", { start: "2026-11-03", end: null }],
      ["joined", { start: "2026-11-06T00:00:00Z", end: null }],
    ]),
    blockedBy: new Map([
      ["undated", ["root"]],
      ["timed", ["undated"]],
      ["whole", ["root"]],
      ["joined", ["whole", "timed"]],
    ]),
    mode: "keepGap",
  });
  expect([...result]).toEqual([["timed", { start: "2026-11-04T23:00:00Z" }]]);
});

it("rounds a subsecond overlap up to the first valid minute", () => {
  const before = { start: "2026-11-01T11:00:00Z", end: "2026-11-01T12:00:00Z" };
  const changes = planDependencyShift({
    movedId: "root",
    before,
    tasks: new Map([
      ["root", { ...before, end: "2026-11-01T12:00:00.300Z" }],
      ["timed", { start: "2026-11-01T12:00:00.000Z", end: null }],
    ]),
    blockedBy: new Map([["timed", ["root"]]]),
    mode: "overlap",
  });
  expect(changes.get("timed")?.start).toBe("2026-11-01T12:01:00.000Z");
});

it("keeps a mixed interval's duration when its date-only edge crosses the fall transition", () => {
  const timeZone = "America/New_York";
  const before = { start: "2026-10-31T21:00:00-04:00", end: "2026-10-31T23:00:00-04:00" };
  const dates = { start: "2026-11-01T00:00:00-04:00", end: "2026-11-01" };
  const changes = planDependencyShift({
    movedId: "root",
    before,
    tasks: new Map([
      ["root", { ...before, end: "2026-11-01T00:01:00-04:00" }],
      ["mixed", dates],
    ]),
    blockedBy: new Map([["mixed", ["root"]]]),
    mode: "overlap",
    timeZone,
    zones: { start: timeZone },
  });
  const shifted = changes.get("mixed")!;
  expect(shifted).toEqual({ start: "2026-11-01T23:00:00-05:00", end: "2026-11-02" });
  const initial = timelineInterval(dates.start, dates.end, timeZone)!;
  const after = timelineInterval(shifted.start, shifted.end, timeZone)!;
  expect(after.end - after.start).toBe(initial.end - initial.start);
});

it.each([
  ["2026-10-31", "2026-11-01", "2026-11-03", "2026-11-04", "2026-11-05", "2026-11-06", "13"],
  ["2026-11-01", "2026-10-31", "2026-11-04", "2026-11-03", "2026-11-06", "2026-11-05", "11"],
  ["2026-03-07", "2026-03-08", "2026-03-10", "2026-03-11", "2026-03-12", "2026-03-13", "11"],
  ["2026-03-08", "2026-03-07", "2026-03-11", "2026-03-10", "2026-03-13", "2026-03-12", "13"],
])(
  "shifts whole days from %s to %s across clock changes",
  (previous, moved, start, shifted, joined, shiftedJoin, hour) => {
    const changes = planDependencyShift({
      movedId: "root",
      before: { start: previous, end: null },
      tasks: new Map<string, TaskDates>([
        ["root", { start: moved, end: null }],
        ["undated", { start: null, end: null }],
        ["dated", { start, end: start }],
        ["join", { start: joined, end: null }],
        ["timed", { start: `${start}T12:00:00Z`, end: null }],
      ]),
      blockedBy: new Map([
        ["undated", ["root"]],
        ["dated", ["undated"]],
        ["join", ["dated", "undated"]],
        ["timed", ["undated"]],
      ]),
      mode: "keepGap",
      timeZone: "America/New_York",
    });
    expect(changes.get("dated")).toEqual({ start: shifted, end: shifted });
    expect(changes.get("join")).toEqual({ start: shiftedJoin });
    expect(changes.get("timed")).toEqual({ start: `${shifted}T${hour}:00:00Z` });
  },
);
