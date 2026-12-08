import { describe, expect, it } from "vitest";
import {
  dayNumber,
  overlapsWindow,
  parseTimelineDay,
  planTimelineEdit,
  shiftTimelineValue,
  snapMinutes,
  timelineBar,
  timelinePosition,
  timelineStepMinutes,
  timelineWindow,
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
      end: start + 1 / 24,
      dateOnly: false,
      invalidEnd: false,
    });
    expect(timelineBar("2026-11-03T10:00:00Z", "2026-11-03T10:00:00Z", "UTC")).toMatchObject({
      end: start + 1 / 24,
      invalidEnd: false,
    });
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
    expect(shiftTimelineValue("2026-11-03T23:30", 60)).toBe("2026-11-04T00:30");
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
