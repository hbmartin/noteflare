import { resolveLocalDateTime } from "./date-mentions";

/**
 * Timeline geometry and rescheduling. Each calendar day in the shared timezone has equal width, with timed values ordered by instant.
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
  timeZone?: string;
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
const TIMESTAMP = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/i;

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

function dayString(day: number): string {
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
  if (timeZone === "UTC") return Math.floor(instant / 1000) * 1000;
  const parts = wallFormatter(timeZone).formatToParts(new Date(instant));
  const part = (type: Intl.DateTimeFormatPartTypes) => parts.find((item) => item.type === type)!.value;
  return Date.parse(
    `${part("year").padStart(4, "0")}-${part("month")}-${part("day")}T${part("hour")}:${part("minute")}:${part("second")}Z`,
  );
}

const dayStarts = new Map<string, number>();
function dayStart(day: string, zone: string): number {
  if (zone === "UTC") return dayNumber(day) * DAY_MS;
  const key = `${zone}/${day}`;
  const cached = dayStarts.get(key);
  if (cached !== undefined) return cached;
  const instant = resolveLocalDateTime(day, zone, 0, 0) ?? NaN;
  if (dayStarts.size >= 1024) dayStarts.delete(dayStarts.keys().next().value!);
  dayStarts.set(key, instant);
  return instant;
}

/** A stored date-time has a stable instant even when the original value omitted its offset. */
export function timelineTimestamp(value: unknown, propertyZone = "UTC"): number | null {
  if (typeof value !== "string") return null;
  const parts = TIMESTAMP.exec(value);
  if (!parts || !parseTimelineDay(parts[1])) return null;
  const [, day, hour, minute, second = "00", fraction = "", offset] = parts;
  const ms = Number(second) * 1000 + Math.floor(Number(fraction || 0) * 1000);
  const midnight = hour === "24" && minute === "00" && ms === 0;
  if ((!midnight && Number(hour) > 23) || Number(minute) > 59 || Number(second) > 59) return null;
  const localDay = midnight ? addDays(day!, 1) : day!;
  const localHour = midnight ? "00" : hour;
  const timestamp = `${localDay}T${localHour}:${minute}:${second}${fraction}`;
  if (offset || propertyZone === "UTC") {
    const instant = Date.parse(timestamp + (offset ?? "Z"));
    return Number.isFinite(instant) ? instant : null;
  }
  const resolved = resolveLocalDateTime(localDay, propertyZone, Number(localHour), Number(minute));
  if (resolved === null) return null;
  const exactMinute = new Date(wallMs(resolved, propertyZone)).toISOString().slice(0, 16) === timestamp.slice(0, 16);
  return exactMinute ? resolved + ms : resolved;
}

function instantPosition(instant: number, zone: string): number {
  if (zone === "UTC") return instant / DAY_MS;
  const day = new Date(wallMs(instant, zone)).toISOString().slice(0, 10);
  const start = dayStart(day, zone);
  const end = dayStart(addDays(day, 1), zone);
  // Give each date the same visual width while keeping both occurrences of a repeated hour in order.
  return dayNumber(day) + (instant - start) / (end - start);
}

export function timelinePosition(value: unknown, timeZone: string, propertyZone?: string): number | null {
  if (typeof value === "string" && isDateOnly(value)) return parseTimelineDay(value) ? dayNumber(value) : null;
  const instant = timelineTimestamp(value, propertyZone);
  return instant === null ? null : instantPosition(instant, timeZone);
}

export type TimelineBar = {
  start: number;
  end: number;
  dateOnly: boolean;
  invalidEnd: boolean;
};

export type TimelineZones = { start?: string; end?: string };

export function timelineDateZones(
  start: { config?: Record<string, unknown> | undefined } | null | undefined,
  end?: { config?: Record<string, unknown> | undefined } | null,
): TimelineZones {
  return {
    ...(typeof start?.config?.timeZone === "string" ? { start: start.config.timeZone } : {}),
    ...(typeof end?.config?.timeZone === "string" ? { end: end.config.timeZone } : {}),
  };
}

export function timelineInterval(
  start: unknown,
  end: unknown,
  timeZone: string,
  zones: TimelineZones = {},
): TimelineBar | null {
  const startDay = parseTimelineDay(start);
  const from = startDay ? dayStart(startDay, timeZone) : timelineTimestamp(start, zones.start);
  if (from === null || !Number.isFinite(from)) return null;
  const fallback = startDay ? dayStart(addDays(startDay, 1), timeZone) : from + 3_600_000;
  const endDay = parseTimelineDay(end);
  const until = endDay ? dayStart(addDays(endDay, 1), timeZone) : timelineTimestamp(end, zones.end);
  const missing = end === null || end === undefined || end === "";
  const invalidEnd = !missing && (until === null || !Number.isFinite(until) || until <= from);
  return {
    start: from,
    end: invalidEnd || until === null ? fallback : until,
    dateOnly: startDay !== null,
    invalidEnd,
  };
}

export function validateTimelineRange(start: unknown, end: unknown, timeZone: string, zones: TimelineZones = {}) {
  if (start === null || start === undefined || start === "") return;
  const interval = timelineInterval(start, end, timeZone, zones);
  if (!interval || interval.invalidEnd) {
    if (interval && timelineTimestamp(end, zones.end) === interval.start)
      throw new Error("The end must be after the start.");
    throw new Error("The end can't be before the start.");
  }
}

export function timelineBar(
  start: unknown,
  end: unknown,
  timeZone: string,
  zones: TimelineZones = {},
): TimelineBar | null {
  const interval = timelineInterval(start, end, timeZone, zones);
  return (
    interval && {
      ...interval,
      start: instantPosition(interval.start, timeZone),
      end: instantPosition(interval.end, timeZone),
    }
  );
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

export function timelineInstantWindow(window: TimelineWindow, zone: string) {
  return { start: dayStart(window.from, zone), end: dayStart(addDays(window.to, 1), zone) };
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

/** Timeline edits use calendar days; a dependency shift may instead require elapsed time. */
export function shiftTimelineValue(
  value: string,
  minutes: number,
  propertyZone?: string,
  elapsed = false,
  calendarZone?: string,
): string {
  if (isDateOnly(value)) {
    if (minutes % 1440) throw new Error("Dates move in whole days.");
    return addDays(value, minutes / 1440);
  }
  const instant = timelineTimestamp(value, propertyZone);
  if (instant === null) throw new Error("The existing date is invalid.");
  const [, day, hour, minute, second = "00", fraction = "", offset] = TIMESTAMP.exec(value)!;
  const zone = propertyZone ?? calendarZone;
  if (!elapsed && minutes % 1440 === 0) {
    if (!zone) return `${addDays(day!, minutes / 1440)}${value.slice(10)}${offset ? "" : "Z"}`;
    const wall = new Date(wallMs(instant, zone)).toISOString();
    const targetDay = addDays(wall.slice(0, 10), minutes / 1440);
    const target = resolveLocalDateTime(targetDay, zone, Number(wall.slice(11, 13)), Number(wall.slice(14, 16)));
    if (target === null) throw new Error("Choose a valid local time.");
    const shifted = target + Number(wall.slice(17, 19)) * 1000;
    return zone === "UTC" && offset === "Z"
      ? `${new Date(shifted).toISOString().slice(0, 19)}${fraction}Z`
      : zonedTimestamp(shifted, zone, fraction);
  }
  const moved = instant + minutes * 60_000;
  if (propertyZone && !(propertyZone === "UTC" && offset === "Z")) return zonedTimestamp(moved, propertyZone, fraction);
  const wall = new Date(Date.parse(`${day}T${hour}:${minute}:${second}Z`) + minutes * 60_000).toISOString();
  const precision = value.slice(0, offset ? -offset.length : undefined).length === 16 ? 16 : 19;
  return `${wall.slice(0, precision)}${precision === 19 ? fraction : ""}${offset ?? "Z"}`;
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
  zones: TimelineZones = {},
  timeZone?: string,
): { start?: string; end?: string } {
  if (typeof start !== "string" || timelinePosition(start, timeZone ?? "UTC", zones.start) === null)
    throw new Error("Set a start date before moving this row.");
  const hasEnd = typeof end === "string" && end !== "";
  const wholeDays = isDateOnly(start) || (hasEnd && isDateOnly(end));
  const delta = wholeDays ? snapMinutes(minutes, 1_440) : minutes;
  if (!delta) return {};
  const changes: { start?: string; end?: string } = {};
  if (edit === "move" || edit === "start")
    changes.start = shiftTimelineValue(start, delta, zones.start, false, timeZone);
  if (edit === "move" && hasEnd) changes.end = shiftTimelineValue(end, delta, zones.end, false, timeZone);
  if (edit === "end")
    changes.end = hasEnd
      ? shiftTimelineValue(end, delta, zones.end, false, timeZone)
      : // A new end starts where the bar ends now: the same day, or one hour after a timestamp.
        shiftTimelineValue(start, delta + (isDateOnly(start) ? 0 : 60), zones.start, false, timeZone);
  validateTimelineRange(changes.start ?? start, changes.end ?? end, timeZone ?? "UTC", zones);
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
export function waitingOrder(
  movedId: string | undefined,
  blockedBy: ReadonlyMap<string, readonly string[]>,
  limit?: number,
): string[] {
  const waitingOn = new Map<string, string[]>();
  for (const [waiting, blockers] of blockedBy) {
    for (const blocker of new Set(blockers)) {
      const bucket = waitingOn.get(blocker);
      if (bucket) bucket.push(waiting);
      else waitingOn.set(blocker, [waiting]);
    }
  }
  const reached = new Set(movedId === undefined ? [...blockedBy.keys(), ...waitingOn.keys()] : [movedId]);
  const queue = [...reached];
  for (let index = 0; index < queue.length; index++)
    for (const next of waitingOn.get(queue[index]!) ?? [])
      if (!reached.has(next)) {
        reached.add(next);
        if (limit !== undefined && reached.size - 1 > limit)
          throw new Error(`At most ${limit} waiting rows can be checked in one reschedule.`);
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

/** True when a proposed blocker already waits on the row, directly or indirectly. */
export function closesDependencyLoop(
  rowId: string,
  blockers: readonly string[],
  blockedBy: ReadonlyMap<string, readonly string[]>,
): boolean {
  const queued = new Set(blockers);
  for (const blocker of queued) {
    if (blocker === rowId) return true;
    for (const parent of blockedBy.get(blocker) ?? []) queued.add(parent);
  }
  return false;
}

function wholeDayEnd(dates: TaskDates, bar: TimelineBar): string | null {
  const start = parseTimelineDay(dates.start);
  if (!start) return null;
  const end = parseTimelineDay(dates.end);
  if (!end && dates.end) return null;
  return addDays(bar.invalidEnd ? start : (end ?? start), 1);
}

/** Keep candidate shifts in both units so undated branches can serve either kind of row. */
type DependencyDisplacement = { elapsed: number; calendarDays: number; elapsedOnly: number };

function endDisplacement(
  before: TaskDates,
  previous: TimelineBar,
  after: TaskDates,
  next: TimelineBar,
): DependencyDisplacement {
  const previousDay = wholeDayEnd(before, previous);
  const nextDay = wholeDayEnd(after, next);
  const elapsed = next.end - previous.end;
  return previousDay && nextDay
    ? { elapsed, calendarDays: dayNumber(nextDay) - dayNumber(previousDay), elapsedOnly: -Infinity }
    : { elapsed, calendarDays: -Infinity, elapsedOnly: elapsed };
}

/** Plan absolute changes for all affected waiting rows before writing any of them. */
export function planDependencyShift(input: {
  movedId: string;
  before: TaskDates;
  tasks: ReadonlyMap<string, TaskDates>;
  blockedBy: ReadonlyMap<string, readonly string[]>;
  mode: DependencyShift;
  zones?: TimelineZones;
  timeZone?: string;
  order?: readonly string[];
  limit?: number;
}): Map<string, { start: string; end?: string }> {
  const changes = new Map<string, { start: string; end?: string }>();
  if (input.mode === "none") return changes;
  const zones = input.zones ?? {};
  const zone = input.timeZone ?? "UTC";
  const interval = (dates: TaskDates | undefined) =>
    dates ? timelineInterval(dates.start, dates.end, zone, zones) : null;
  const displacement = new Map<string, DependencyDisplacement>();
  if (input.mode === "keepGap") {
    const rootBefore = interval(input.before);
    const rootDates = input.tasks.get(input.movedId);
    const rootAfter = interval(rootDates);
    if (!rootBefore || !rootDates || !rootAfter || rootBefore.end === rootAfter.end) return changes;
    displacement.set(input.movedId, endDisplacement(input.before, rootBefore, rootDates, rootAfter));
  }
  const limit = input.limit ?? DEPENDENCY_SHIFT_LIMIT;
  const order = input.order ?? waitingOrder(input.movedId, input.blockedBy, limit);
  const before = new Map([...input.tasks].map(([id, dates]) => [id, interval(dates)]));
  const current = new Map(before);

  for (const id of order) {
    const bar = before.get(id);
    const dates = input.tasks.get(id);
    let blockerShift: DependencyDisplacement | undefined;
    let required = -Infinity;
    for (const blocker of input.blockedBy.get(id) ?? []) {
      const next = current.get(blocker);
      const shift = displacement.get(blocker);
      if (input.mode === "overlap") {
        if (next) required = Math.max(required, next.end);
      } else if (shift) {
        blockerShift = blockerShift
          ? {
              elapsed: Math.max(blockerShift.elapsed, shift.elapsed),
              calendarDays: Math.max(blockerShift.calendarDays, shift.calendarDays),
              elapsedOnly: Math.max(blockerShift.elapsedOnly, shift.elapsedOnly),
            }
          : shift;
      } else if (bar && next) {
        required = Math.max(required, Math.min(bar.start, next.end));
      }
    }
    if (input.mode === "keepGap" && !blockerShift) continue;
    if (!bar || typeof dates?.start !== "string") {
      if (blockerShift && dates) displacement.set(id, blockerShift);
      continue;
    }
    if (blockerShift) {
      if (wholeDayEnd(dates, bar) !== null) {
        if (Number.isFinite(blockerShift.calendarDays))
          required = Math.max(required, dayStart(addDays(dates.start, blockerShift.calendarDays), zone));
        required = Math.max(required, bar.start + blockerShift.elapsedOnly);
      } else required = Math.max(required, bar.start + blockerShift.elapsed);
    }
    if (input.mode === "overlap" && required <= bar.start) continue;
    if (input.mode === "keepGap" && required === bar.start) {
      displacement.set(id, endDisplacement(dates, bar, dates, bar));
      continue;
    }
    if (bar.invalidEnd) throw new Error("Repair the waiting row's dates before rescheduling.");

    const end = typeof dates.end === "string" && dates.end ? dates.end : undefined;
    const startDay = parseTimelineDay(dates.start);
    const endDay = parseTimelineDay(end);
    const calendarEdge = startDay ?? (endDay ? addDays(endDay, 1) : null);
    let days = 0;
    let elapsedMinutes = Math.ceil((required - bar.start) / 60_000);
    if (calendarEdge) {
      // Anchor mixed intervals on their calendar edge and move the timestamp by the same elapsed time.
      const original = dayStart(calendarEdge, zone);
      const target = original + required - bar.start;
      let day = new Date(wallMs(target, zone)).toISOString().slice(0, 10);
      if (dayStart(day, zone) < target) day = addDays(day, 1);
      days = dayNumber(day) - dayNumber(calendarEdge);
      elapsedMinutes = (dayStart(day, zone) - original) / 60_000;
    }
    const start = startDay
      ? addDays(startDay, days)
      : shiftTimelineValue(dates.start, elapsedMinutes, zones.start, true);
    const next = {
      start,
      ...(end
        ? { end: endDay ? addDays(endDay, days) : shiftTimelineValue(end, elapsedMinutes, zones.end, true) }
        : {}),
    };
    const shiftedDates = { start, end: next.end ?? dates.end };
    const shifted = interval(shiftedDates);
    if (!shifted || shifted.invalidEnd || shifted.start < required)
      throw new Error("These dates can't preserve the dependency gap.");
    if (input.mode === "keepGap") displacement.set(id, endDisplacement(dates, bar, shiftedDates, shifted));
    if (!elapsedMinutes && !days) continue;
    current.set(id, shifted);
    changes.set(id, next);
  }
  return changes;
}
