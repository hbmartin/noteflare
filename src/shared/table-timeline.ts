import { moveCalendarDate, validateCalendarZone } from "./table-calendar";

/**
 * Timeline geometry and rescheduling. Positions are measured in days on the viewer's wall clock, so a
 * date-only value covers its whole calendar day wherever the viewer is, and a timestamp sits at the
 * local time the viewer sees.
 */
export const TIMELINE_ZOOMS = ["day", "week", "month", "quarter", "year"] as const;
export type TimelineZoom = (typeof TIMELINE_ZOOMS)[number];
export type TimelineSettings = { endColumnId: string | null; zoom: TimelineZoom };
export const DEFAULT_TIMELINE: TimelineSettings = { endColumnId: null, zoom: "week" };

const DAY_MS = 86_400_000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** Pixels per day, the days shown before the anchor, and the total days loaded for each zoom. */
export const TIMELINE_SCALE: Record<TimelineZoom, { dayWidth: number; before: number; days: number }> = {
  day: { dayWidth: 96, before: 3, days: 14 },
  week: { dayWidth: 32, before: 14, days: 56 },
  month: { dayWidth: 12, before: 30, days: 183 },
  quarter: { dayWidth: 4, before: 60, days: 366 },
  year: { dayWidth: 1.25, before: 120, days: 1_096 },
};

export function isTimelineZoom(value: unknown): value is TimelineZoom {
  return TIMELINE_ZOOMS.includes(value as TimelineZoom);
}

export function isDateOnly(value: unknown): boolean {
  return typeof value === "string" && DATE_ONLY.test(value);
}

/** A strict YYYY-MM-DD day, or null. */
export function parseTimelineDay(value: unknown): string | null {
  if (typeof value !== "string" || !DATE_ONLY.test(value)) return null;
  const time = Date.parse(`${value}T00:00:00Z`);
  return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value ? value : null;
}

export function dayNumber(day: string): number {
  return Date.parse(`${day}T00:00:00Z`) / DAY_MS;
}

export function dayString(day: number): string {
  return new Date(Math.floor(day) * DAY_MS).toISOString().slice(0, 10);
}

export function addDays(day: string, days: number): string {
  return dayString(dayNumber(day) + days);
}

const wallFormatters = new Map<string, Intl.DateTimeFormat>();
function wallFormatter(timeZone: string) {
  let formatter = wallFormatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    wallFormatters.set(timeZone, formatter);
  }
  return formatter;
}

/** The wall clock of an instant in a zone, as milliseconds on a UTC scale. */
function wallMs(instant: number, timeZone: string): number {
  const parts = wallFormatter(timeZone).formatToParts(new Date(instant));
  const part = (type: Intl.DateTimeFormatPartTypes) => Number(parts.find((item) => item.type === type)!.value);
  return Date.UTC(part("year"), part("month") - 1, part("day"), part("hour"), part("minute"), part("second"));
}

/** Where a date value sits, in days on the viewer's wall clock; null when the value isn't a date. */
export function timelinePosition(value: unknown, timeZone: string): number | null {
  if (typeof value !== "string" || !value) return null;
  if (DATE_ONLY.test(value)) return parseTimelineDay(value) === null ? null : dayNumber(value);
  const instant = Date.parse(value);
  if (!Number.isFinite(instant) || !/^\d{4}-\d{2}-\d{2}T/.test(value)) return null;
  return (wallMs(instant, timeZone) + (instant % 1000)) / DAY_MS;
}

export type TimelineBar = {
  start: number;
  end: number;
  /** Whole-day bars move in whole days. */
  dateOnly: boolean;
  /** The end is earlier than the start or unreadable, so the bar shows only its start. */
  invalidEnd: boolean;
};

/** A bar from a start and an optional end. A date-only end includes its whole day. */
export function timelineBar(start: unknown, end: unknown, timeZone: string): TimelineBar | null {
  const from = timelinePosition(start, timeZone);
  if (from === null) return null;
  const dateOnly = isDateOnly(start);
  const fallback = from + (dateOnly ? 1 : 1 / 24);
  if (end === null || end === undefined || end === "")
    return { start: from, end: fallback, dateOnly, invalidEnd: false };
  const until = timelinePosition(end, timeZone);
  if (until === null) return { start: from, end: fallback, dateOnly, invalidEnd: true };
  const inclusive = isDateOnly(end) ? until + 1 : until;
  if (inclusive < from) return { start: from, end: fallback, dateOnly, invalidEnd: true };
  return { start: from, end: inclusive === from ? fallback : inclusive, dateOnly, invalidEnd: false };
}

export type TimelineWindow = { from: string; to: string; start: number; end: number; days: number };

/** The days loaded around an anchor day for a zoom. */
export function timelineWindow(anchor: string, zoom: TimelineZoom): TimelineWindow {
  const scale = TIMELINE_SCALE[zoom];
  const from = addDays(anchor, -scale.before);
  return {
    from,
    to: addDays(from, scale.days - 1),
    start: dayNumber(from),
    end: dayNumber(from) + scale.days,
    days: scale.days,
  };
}

export function overlapsWindow(bar: TimelineBar, window: Pick<TimelineWindow, "start" | "end">): boolean {
  return bar.start < window.end && bar.end > window.start;
}

/** The smallest step a bar moves by: whole days for dates, 15 or 60 minutes for times at close zoom. */
export function timelineStepMinutes(zoom: TimelineZoom, dateOnly: boolean): number {
  if (dateOnly) return 1_440;
  return zoom === "day" ? 15 : zoom === "week" ? 60 : 1_440;
}

export function snapMinutes(minutes: number, step: number): number {
  const snapped = Math.round(minutes / step) * step;
  return Object.is(snapped, -0) ? 0 : snapped;
}

function zonedTimestamp(instant: number, timeZone: string, fraction: string): string {
  const wall = wallMs(instant, timeZone);
  const offset = Math.round((wall - Math.floor(instant / 1000) * 1000) / 60_000);
  const sign = offset >= 0 ? "+" : "-",
    magnitude = Math.abs(offset);
  return `${new Date(wall).toISOString().slice(0, 19)}${fraction}${sign}${String(Math.floor(magnitude / 60)).padStart(2, "0")}:${String(magnitude % 60).padStart(2, "0")}`;
}

/**
 * Moves a date value by whole minutes. Date-only values move by whole days. Whole-day moves of a
 * timestamp keep its wall-clock time (in the property's zone when it has one); shorter moves shift the
 * instant and keep the value's own offset.
 */
export function shiftTimelineValue(value: string, minutes: number, propertyZone?: string): string {
  if (isDateOnly(value)) {
    if (minutes % 1_440) throw new Error("Dates move in whole days.");
    return addDays(value, minutes / 1_440);
  }
  const instant = Date.parse(value);
  if (!Number.isFinite(instant)) throw new Error("The existing date is invalid.");
  if (propertyZone) validateCalendarZone(propertyZone);
  if (minutes % 1_440 === 0) {
    const day = propertyZone ? new Date(wallMs(instant, propertyZone)).toISOString().slice(0, 10) : value.slice(0, 10);
    // A non-null target always yields a value.
    return moveCalendarDate(value, addDays(day, minutes / 1_440), propertyZone)!;
  }
  const fraction = /T\d{2}:\d{2}:\d{2}(\.\d+)/.exec(value)?.[1] ?? "";
  const moved = instant + minutes * 60_000;
  if (propertyZone) return zonedTimestamp(moved, propertyZone, fraction);
  const parsed = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(Z|[+-]\d{2}:?\d{2})?$/i.exec(value);
  if (!parsed) return new Date(moved).toISOString();
  // A fixed offset shifts its wall clock by exactly the same minutes as the instant.
  const wall = new Date(Date.parse(`${parsed[1]}Z`) + minutes * 60_000).toISOString();
  const precision = parsed[1]!.length === 16 ? 16 : 19;
  return `${wall.slice(0, precision)}${precision === 19 ? fraction : ""}${parsed[2] ?? ""}`;
}

export type TimelineEdit = "move" | "start" | "end";

/**
 * The cells a move or resize writes. Moving keeps the bar's length; resizing changes one edge and
 * never lets the end fall before the start. An unset end is created from the start.
 */
export function planTimelineEdit(
  edit: TimelineEdit,
  start: unknown,
  end: unknown,
  minutes: number,
  zones: { start?: string; end?: string } = {},
): { start?: string; end?: string } {
  if (typeof start !== "string" || timelinePosition(start, "UTC") === null)
    throw new Error("Set a start date before moving this row.");
  const hasEnd = typeof end === "string" && end !== "";
  const wholeDays = isDateOnly(start) || (hasEnd && isDateOnly(end));
  const delta = wholeDays ? snapMinutes(minutes, 1_440) : minutes;
  if (!delta) return {};
  const changes: { start?: string; end?: string } = {};
  if (edit === "move" || edit === "start") changes.start = shiftTimelineValue(start, delta, zones.start);
  if (edit === "move" && hasEnd) changes.end = shiftTimelineValue(end, delta, zones.end);
  if (edit === "end")
    changes.end = hasEnd
      ? shiftTimelineValue(end, delta, zones.end)
      : // A new end starts where the bar ends now: the same day, or one hour after a timestamp.
        shiftTimelineValue(start, delta + (isDateOnly(start) ? 0 : 60), zones.start);
  const nextStart = changes.start ?? start,
    nextEnd = changes.end ?? (hasEnd ? end : undefined);
  if (nextEnd !== undefined) {
    const from = timelinePosition(nextStart, "UTC")!,
      until = timelinePosition(nextEnd, "UTC");
    const ends = until === null ? null : isDateOnly(nextEnd) ? until + 1 : until;
    // Compare in UTC so the check doesn't depend on where the viewer is.
    if (ends === null || ends <= from) throw new Error("The end can't be before the start.");
  }
  return changes;
}
