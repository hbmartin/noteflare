import { moveCalendarDate, validateCalendarZone } from "./table-calendar";

/**
 * Timeline geometry and rescheduling. Positions are measured in days on the viewer's wall clock, so a
 * date-only value covers its whole calendar day wherever the viewer is, and a timestamp sits at the
 * local time the viewer sees.
 */
export const TIMELINE_ZOOMS = ["day", "week", "month", "quarter", "year"] as const;
export type TimelineZoom = (typeof TIMELINE_ZOOMS)[number];
export const DEPENDENCY_SHIFTS = ["none", "keepGap", "overlap"] as const;
/**
 * What happens to waiting rows when a blocker moves: nothing, the same shift (keeping every gap), or
 * only the pushes needed so no waiting row starts before its blockers end.
 */
export type DependencyShift = (typeof DEPENDENCY_SHIFTS)[number];
export type TimelineSettings = {
  endColumnId: string | null;
  zoom: TimelineZoom;
  /** A relation from the table to itself: each row lists the rows it is blocked by. */
  dependencyRelationId?: string | null;
  dependencyShift?: DependencyShift;
};
export const DEFAULT_TIMELINE: TimelineSettings = {
  endColumnId: null,
  zoom: "week",
  dependencyRelationId: null,
  dependencyShift: "none",
};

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

export function isDependencyShift(value: unknown): value is DependencyShift {
  return DEPENDENCY_SHIFTS.includes(value as DependencyShift);
}

/** The most waiting rows one reschedule may move. */
export const DEPENDENCY_SHIFT_LIMIT = 500;

export class DependencyLoopError extends Error {
  readonly code = "dependency_loop";
  constructor() {
    super("These rows block each other in a loop. Remove one of the links, then try again.");
  }
}

/**
 * Every row that waits on `movedId`, directly or through other rows, ordered so each row comes after
 * all of its blockers that are also moving. A loop anywhere in that chain is an error.
 */
export function waitingOrder(movedId: string, blockedBy: ReadonlyMap<string, readonly string[]>): string[] {
  const waitingOn = new Map<string, string[]>();
  for (const [waiting, blockers] of blockedBy)
    for (const blocker of new Set(blockers)) waitingOn.set(blocker, [...(waitingOn.get(blocker) ?? []), waiting]);
  const reached = new Set([movedId]);
  const queue = [movedId];
  for (let index = 0; index < queue.length; index++)
    for (const next of waitingOn.get(queue[index]!) ?? [])
      if (!reached.has(next)) {
        reached.add(next);
        queue.push(next);
      }
  const blockersLeft = new Map([...reached].map((id) => [id, 0]));
  for (const id of reached)
    for (const next of waitingOn.get(id) ?? []) blockersLeft.set(next, blockersLeft.get(next)! + 1);
  const ready = [...reached].filter((id) => blockersLeft.get(id) === 0);
  const order: string[] = [];
  for (let index = 0; index < ready.length; index++) {
    const id = ready[index]!;
    order.push(id);
    for (const next of waitingOn.get(id) ?? []) {
      const left = blockersLeft.get(next)! - 1;
      blockersLeft.set(next, left);
      if (!left) ready.push(next);
    }
  }
  if (order.length !== reached.size) throw new DependencyLoopError();
  return order.filter((id) => id !== movedId);
}

export type TaskDates = { start: unknown; end: unknown };

/** Whole seconds, as minutes, so day arithmetic in floating point doesn't add a stray minute. */
function minutesBetween(fromDay: number, toDay: number) {
  return Math.round((toDay - fromDay) * 86_400) / 60;
}

/**
 * The new dates for rows waiting on a moved row. `tasks` holds every row's current dates, with the
 * moved row's new dates; `before` is the moved row's dates before the change. Rows only move later in
 * "overlap" mode; in "keepGap" mode they follow the moved row's end in either direction. Date-only rows
 * move by whole days, rounded up so a gap never shrinks.
 */
export function planDependencyShift(input: {
  movedId: string;
  before: TaskDates;
  tasks: ReadonlyMap<string, TaskDates>;
  blockedBy: ReadonlyMap<string, readonly string[]>;
  mode: DependencyShift;
  zones?: { start?: string; end?: string };
  limit?: number;
}): Map<string, { start: string; end?: string }> {
  const changes = new Map<string, { start: string; end?: string }>();
  if (input.mode === "none") return changes;
  const order = waitingOrder(input.movedId, input.blockedBy);
  const limit = input.limit ?? DEPENDENCY_SHIFT_LIMIT;
  if (order.length > limit) throw new Error(`At most ${limit} waiting rows can move at once.`);
  const zones = input.zones ?? {};
  const current = new Map(input.tasks);
  // Compare in UTC so the plan doesn't depend on where the person moving the row is.
  const barOf = (dates: TaskDates | undefined) => (dates ? timelineBar(dates.start, dates.end, "UTC") : null);
  const shift = (id: string, minutes: number) => {
    const dates = current.get(id);
    if (!dates || typeof dates.start !== "string" || !barOf(dates)) return;
    const end = typeof dates.end === "string" && dates.end ? dates.end : null;
    const wholeDays = isDateOnly(dates.start) || (end !== null && isDateOnly(end));
    const delta = wholeDays ? Math.ceil(minutes / 1_440) * 1_440 : Math.ceil(minutes);
    if (!delta) return;
    const next = {
      start: shiftTimelineValue(dates.start, delta, zones.start),
      ...(end === null ? {} : { end: shiftTimelineValue(end, delta, zones.end) }),
    };
    current.set(id, { start: next.start, end: next.end ?? dates.end });
    changes.set(id, next);
  };
  if (input.mode === "keepGap") {
    const before = barOf(input.before),
      after = barOf(current.get(input.movedId));
    if (!before || !after) return changes;
    const minutes = minutesBetween(before.end, after.end);
    if (minutes) for (const id of order) shift(id, minutes);
    return changes;
  }
  for (const id of order) {
    const bar = barOf(current.get(id));
    if (!bar) continue;
    let required = -Infinity;
    for (const blocker of input.blockedBy.get(id) ?? []) {
      const blocking = barOf(current.get(blocker));
      if (blocking) required = Math.max(required, blocking.end);
    }
    if (required > bar.start) shift(id, minutesBetween(bar.start, required));
  }
  return changes;
}
