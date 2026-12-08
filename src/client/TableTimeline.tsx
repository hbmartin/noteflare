import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from "react";
import type { CollaborativeColumn, CollaborativeRow } from "../shared/table-protocol";
import {
  addDays,
  dayNumber,
  dayString,
  isDateOnly,
  planTimelineEdit,
  snapMinutes,
  TIMELINE_SCALE,
  timelineBar,
  timelinePosition,
  timelineStepMinutes,
  timelineWindow,
  type TimelineBar,
  type TimelineEdit,
  type TimelineSettings,
  type TimelineWindow,
  type TimelineZoom,
} from "../shared/table-timeline";

/** Pointer movement below this many pixels is a click, not a drag. */
const DRAG_THRESHOLD = 3;

type Preview = { rowId: string; edit: TimelineEdit; minutes: number };
type Pending = Preview & { snapshot: string };
type Drag = Preview & { x: number; step: number; moved: boolean };

const dayFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short", day: "numeric" });
const weekdayFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", weekday: "short", day: "numeric" });
const monthFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short", year: "numeric" });
const shortMonthFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short" });

function ticks(visible: TimelineWindow, zoom: TimelineZoom) {
  const result: { day: number; label: string }[] = [];
  for (let day = visible.start; day < visible.end; day++) {
    const date = new Date(day * 86_400_000);
    const [weekday, dayOfMonth, month] = [date.getUTCDay(), date.getUTCDate(), date.getUTCMonth()];
    if (zoom === "day") result.push({ day, label: weekdayFormat.format(date) });
    else if (zoom === "week" && weekday === 1) result.push({ day, label: dayFormat.format(date) });
    else if (zoom === "month" && dayOfMonth === 1) result.push({ day, label: monthFormat.format(date) });
    else if (zoom === "quarter" && dayOfMonth === 1)
      result.push({ day, label: month ? shortMonthFormat.format(date) : monthFormat.format(date) });
    else if (zoom === "year" && dayOfMonth === 1 && month % 3 === 0)
      result.push({ day, label: monthFormat.format(date) });
  }
  return result;
}

function describeValue(value: unknown, timeZone: string) {
  if (typeof value !== "string" || !value) return "";
  if (isDateOnly(value)) return dayFormat.format(new Date(`${value}T00:00:00Z`));
  const time = Date.parse(value);
  return Number.isFinite(time)
    ? new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(time)
    : value;
}

/** The bar as it would look after an edit, for drag feedback. */
function previewBar(bar: TimelineBar, edit: TimelineEdit, minutes: number): TimelineBar {
  const days = minutes / 1_440,
    minimum = bar.dateOnly ? 1 : 1 / 96;
  if (edit === "move") return { ...bar, start: bar.start + days, end: bar.end + days };
  if (edit === "start") return { ...bar, start: Math.min(bar.start + days, bar.end - minimum) };
  return { ...bar, end: Math.max(bar.end + days, bar.start + minimum) };
}

export function TableTimeline({
  rows,
  startColumn,
  endColumn,
  settings,
  anchor,
  timeZone,
  editable,
  label,
  onAnchorChange,
  onOpen,
  onChange,
  onError,
}: {
  rows: CollaborativeRow[];
  startColumn: CollaborativeColumn;
  endColumn: CollaborativeColumn | null;
  settings: TimelineSettings;
  anchor: string;
  timeZone: string;
  /** False while the table is read-only or a change is being saved. */
  editable: boolean;
  label: (row: CollaborativeRow) => string;
  onAnchorChange: (anchor: string) => void;
  onOpen: (row: CollaborativeRow) => void;
  /** Saves new cell values with the row's current cell revisions; resolves false when it didn't save. */
  onChange: (row: CollaborativeRow, values: Record<string, string>) => Promise<boolean>;
  onError: (message: string) => void;
}) {
  const scale = TIMELINE_SCALE[settings.zoom];
  const visible = useMemo(() => timelineWindow(anchor, settings.zoom), [anchor, settings.zoom]);
  const width = Math.round(visible.days * scale.dayWidth);
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pending, setPending] = useState<Map<string, Pending>>(() => new Map());
  const [now] = useState(() => Date.now());
  // Revisions make a saved preview stop matching once the row refreshes, even if a later change
  // restores the same values.
  const snapshot = (row: CollaborativeRow) =>
    JSON.stringify(
      [startColumn, endColumn].map((column) =>
        column ? [row.cells[column.id] ?? null, row.cellRevisions[column.id] ?? 0] : null,
      ),
    );

  useEffect(() => {
    const cancel = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || !drag.current) return;
      suppressClick.current = drag.current.moved;
      drag.current = null;
      setPreview(null);
    };
    document.addEventListener("keydown", cancel);
    return () => document.removeEventListener("keydown", cancel);
  }, []);

  /** A saved change shows until its row refreshes; the bar can't be edited again before that. */
  const saving = (row: CollaborativeRow) => pending.get(row.id)?.snapshot === snapshot(row);
  const zones = {
    start: startColumn.config?.timeZone as string | undefined,
    end: endColumn?.config?.timeZone as string | undefined,
  };
  const commit = async (row: CollaborativeRow, edit: TimelineEdit, minutes: number) => {
    let changes: { start?: string; end?: string };
    try {
      changes = planTimelineEdit(
        edit,
        row.cells[startColumn.id],
        endColumn ? row.cells[endColumn.id] : null,
        minutes,
        zones,
      );
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "This change can't be made.");
      return;
    }
    const values: Record<string, string> = {};
    if (changes.start !== undefined) values[startColumn.id] = changes.start;
    if (changes.end !== undefined && endColumn) values[endColumn.id] = changes.end;
    if (!Object.keys(values).length) return;
    const entry: Pending = { rowId: row.id, edit, minutes, snapshot: snapshot(row) };
    setPending((current) => new Map(current).set(row.id, entry));
    const saved = await onChange(row, values).catch(() => false);
    // A failed save snaps the bar back; a saved one keeps previewing until the refreshed row arrives.
    if (!saved)
      setPending((current) => {
        if (current.get(row.id) !== entry) return current;
        const next = new Map(current);
        next.delete(row.id);
        return next;
      });
  };

  const begin = (event: PointerEvent<HTMLElement>, row: CollaborativeRow, edit: TimelineEdit, bar: TimelineBar) => {
    if (!editable || event.button !== 0 || saving(row)) return;
    event.stopPropagation();
    event.currentTarget.setPointerCapture?.(event.pointerId);
    drag.current = {
      rowId: row.id,
      edit,
      minutes: 0,
      x: event.clientX,
      step: timelineStepMinutes(settings.zoom, bar.dateOnly),
      moved: false,
    };
  };
  const move = (event: PointerEvent<HTMLElement>) => {
    const current = drag.current;
    if (!current) return;
    const distance = event.clientX - current.x;
    if (!current.moved && Math.abs(distance) < DRAG_THRESHOLD) return;
    current.moved = true;
    const minutes = snapMinutes((distance / scale.dayWidth) * 1_440, current.step);
    if (minutes !== current.minutes || !preview) {
      current.minutes = minutes;
      setPreview({ rowId: current.rowId, edit: current.edit, minutes });
    }
  };
  const end = (event: PointerEvent<HTMLElement>, row: CollaborativeRow) => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    setPreview(null);
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    suppressClick.current = current.moved;
    if (current.moved && current.minutes) void commit(row, current.edit, current.minutes);
  };
  const cancel = () => {
    drag.current = null;
    setPreview(null);
  };
  const keyboard = (event: KeyboardEvent<HTMLButtonElement>, row: CollaborativeRow, bar: TimelineBar) => {
    if (!editable || (event.key !== "ArrowLeft" && event.key !== "ArrowRight") || saving(row)) return;
    event.preventDefault();
    const step = timelineStepMinutes(settings.zoom, bar.dateOnly) * (event.key === "ArrowLeft" ? -1 : 1);
    void commit(row, event.shiftKey && endColumn ? "end" : "move", step);
  };

  const today = timelinePosition(new Date(now).toISOString(), timeZone);
  return (
    <div className="table-timeline">
      <div className="table-timeline-toolbar">
        <button type="button" onClick={() => onAnchorChange(addDays(anchor, -Math.ceil(visible.days / 2)))}>
          Earlier
        </button>
        <button type="button" onClick={() => today !== null && onAnchorChange(dayString(today))}>
          Today
        </button>
        <button type="button" onClick={() => onAnchorChange(addDays(anchor, Math.ceil(visible.days / 2)))}>
          Later
        </button>
        <span>
          {dayFormat.format(new Date(`${visible.from}T00:00:00Z`))} –{" "}
          {dayFormat.format(new Date(`${visible.to}T00:00:00Z`))}
        </span>
      </div>
      <div className="table-timeline-scroll">
        <div
          className="table-timeline-grid"
          style={{ "--timeline-columns": `minmax(150px, 220px) ${width}px` } as CSSProperties}
        >
          <div className="table-timeline-header">
            <div className="table-timeline-corner">{startColumn.name}</div>
            <div className="table-timeline-axis" style={{ width }} aria-hidden="true">
              {ticks(visible, settings.zoom).map((tick) => (
                <span key={tick.day} style={{ left: (tick.day - visible.start) * scale.dayWidth }}>
                  {tick.label}
                </span>
              ))}
              {today !== null && today >= visible.start && today < visible.end && (
                <i className="table-timeline-today" style={{ left: (today - visible.start) * scale.dayWidth }} />
              )}
            </div>
          </div>
          {rows.map((row) => {
            const name = label(row);
            const stored = timelineBar(row.cells[startColumn.id], endColumn ? row.cells[endColumn.id] : null, timeZone);
            const shown = preview?.rowId === row.id ? preview : saving(row) ? pending.get(row.id)! : null;
            const bar = stored && shown ? previewBar(stored, shown.edit, shown.minutes) : stored;
            const range = stored
              ? `${describeValue(row.cells[startColumn.id], timeZone)}${
                  endColumn && row.cells[endColumn.id] ? ` – ${describeValue(row.cells[endColumn.id], timeZone)}` : ""
                }`
              : "";
            return (
              <div className="table-timeline-row" key={row.id}>
                <div className="table-timeline-label">
                  <button type="button" className="quiet-button" onClick={() => onOpen(row)}>
                    {name}
                  </button>
                </div>
                <div className="table-timeline-track" style={{ width }}>
                  {bar && stored ? (
                    <div
                      className={`table-timeline-bar${shown ? " is-moving" : ""}${stored.invalidEnd ? " has-invalid-end" : ""}`}
                      style={{
                        left: (bar.start - visible.start) * scale.dayWidth,
                        width: Math.max(8, (bar.end - bar.start) * scale.dayWidth),
                      }}
                      onPointerDown={(event) => begin(event, row, "move", stored)}
                      onPointerMove={move}
                      onPointerUp={(event) => end(event, row)}
                      onPointerCancel={cancel}
                    >
                      {editable && (
                        <span
                          className="table-timeline-handle is-start"
                          aria-hidden="true"
                          onPointerDown={(event) => begin(event, row, "start", stored)}
                        />
                      )}
                      <button
                        type="button"
                        aria-label={`${name}: ${range}${stored.invalidEnd ? " (end date is before the start)" : ""}`}
                        title={
                          editable ? "Drag to move. Arrow keys move; Shift with arrow keys changes the end." : range
                        }
                        aria-keyshortcuts={
                          editable ? "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight" : undefined
                        }
                        onKeyDown={(event) => keyboard(event, row, stored)}
                        onClick={() => {
                          if (suppressClick.current) suppressClick.current = false;
                          else onOpen(row);
                        }}
                      >
                        {name}
                      </button>
                      {editable && endColumn && (
                        <span
                          className="table-timeline-handle is-end"
                          aria-hidden="true"
                          onPointerDown={(event) => begin(event, row, "end", stored)}
                        />
                      )}
                    </div>
                  ) : (
                    <button
                      type="button"
                      className="table-timeline-unscheduled"
                      disabled={!editable || saving(row)}
                      onClick={() => void onChange(row, { [startColumn.id]: anchor }).catch(() => false)}
                      style={{ left: (dayNumber(anchor) - visible.start) * scale.dayWidth }}
                    >
                      {editable ? `Schedule ${name}` : "No date"}
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
