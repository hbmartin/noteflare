import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent,
  type PointerEvent,
} from "react";
import type { CollaborativeColumn, CollaborativeRow } from "../shared/table-protocol";
import {
  dayNumber,
  isDateOnly,
  planTimelineEdit,
  snapMinutes,
  TIMELINE_SCALE,
  timelineBar,
  timelineDateZones,
  timelineTimestamp,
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
/** Fixed geometry, so dependency arrows can be drawn without measuring the page. */
const LABEL_WIDTH = 200;
const ROW_HEIGHT = 36;
const LINK_TARGET_SIZE = 44;

export type TimelineDependencies = {
  /** Each row's blockers, from the view's dependency relation. */
  blockedBy: ReadonlyMap<string, readonly string[]>;
  /** Whether links can be added and removed here. */
  editable: boolean;
  onLink: (waiting: CollaborativeRow, blockerId: string, linked: boolean) => void;
};
type Link = { waiting: string; blocker: string };

/** A right-angled path from a blocker's end to the waiting row's start, and a point on it for its handle. */
function linkPath(x1: number, y1: number, x2: number, y2: number, rowHeight: number) {
  if (x2 - x1 >= 16) return { d: `M${x1} ${y1}H${x1 + 8}V${y2}H${x2}`, handle: { x: x1 + 8, y: (y1 + y2) / 2 } };
  // The waiting row starts before its blocker ends: go round through the gap between rows.
  const lane = y2 > y1 ? y2 - rowHeight / 2 : y2 + rowHeight / 2;
  return {
    d: `M${x1} ${y1}H${x1 + 8}V${lane}H${x2 - 8}V${y2}H${x2}`,
    handle: { x: (x1 + x2) / 2, y: lane },
  };
}

type Preview = { rowId: string; edit: TimelineEdit; minutes: number };
type Pending = { changes: { start?: string; end?: string }; snapshot: string };
type Drag = Preview & {
  pointerId: number;
  capture: HTMLElement;
  snapshot: string;
  x: number;
  step: number;
  moved: boolean;
};
type LinkDrag = {
  from: string;
  pointerId: number;
  capture: HTMLElement;
  clientX: number;
  clientY: number;
  moved: boolean;
  /** The row under the pointer when it last moved. */
  over: string | null;
  stopTracking?: () => void;
};

const dayFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short", day: "numeric" });
const weekdayFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", weekday: "short", day: "numeric" });
const monthFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short", year: "numeric" });
const shortMonthFormat = new Intl.DateTimeFormat(undefined, { timeZone: "UTC", month: "short" });

function rowAt(clientX: number, clientY: number) {
  return (
    document.elementFromPoint?.(clientX, clientY)?.closest("[data-timeline-row]")?.getAttribute("data-timeline-row") ??
    null
  );
}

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

function describeValue(value: unknown, timeZone: string, propertyZone?: string) {
  if (typeof value !== "string" || !value) return "";
  if (isDateOnly(value)) return dayFormat.format(new Date(`${value}T00:00:00Z`));
  const time = timelineTimestamp(value, propertyZone);
  return time !== null
    ? new Intl.DateTimeFormat(undefined, { timeZone, dateStyle: "medium", timeStyle: "short" }).format(time)
    : value;
}

export function TableTimeline({
  interactionKey,
  rows,
  startColumn,
  endColumn,
  settings,
  anchor,
  timeZone,
  editable,
  navigationDisabled = false,
  label,
  onAnchorChange,
  onOpen,
  onChange,
  onError,
  dependencies = null,
}: {
  interactionKey?: string;
  rows: CollaborativeRow[];
  startColumn: CollaborativeColumn;
  endColumn: CollaborativeColumn | null;
  settings: TimelineSettings;
  anchor: string;
  timeZone: string;
  /** False while the table is read-only or a change is being saved. */
  editable: boolean;
  navigationDisabled?: boolean;
  label: (row: CollaborativeRow) => string;
  onAnchorChange: (step: number | "today") => void;
  onOpen: (row: CollaborativeRow) => void;
  /** Saves new cell values with the row's current cell revisions; resolves false when it didn't save. */
  onChange: (row: CollaborativeRow, values: Record<string, string>) => Promise<boolean>;
  onError: (message: string) => void;
  dependencies?: TimelineDependencies | null;
}) {
  const scale = TIMELINE_SCALE[settings.zoom];
  const visible = useMemo(() => timelineWindow(anchor, settings.zoom), [anchor, settings.zoom]);
  const width = Math.round(visible.days * scale.dayWidth);
  const rowHeight = dependencies ? LINK_TARGET_SIZE + 4 : ROW_HEIGHT;
  const canEditLinks = editable && dependencies?.editable;
  const drag = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pending, setPending] = useState<Map<string, Pending>>(() => new Map());
  const [now, setNow] = useState(() => Date.now());
  const markerId = `${useId()}-arrow`;
  const links = useRef<SVGSVGElement>(null);
  const linkDrag = useRef<LinkDrag | null>(null);
  const suppressLinkClick = useRef(false);
  const toolbar = useRef<HTMLElement>(null);
  const rowElements = useRef(new Map<string, HTMLDivElement>());
  const pickerForm = useRef<HTMLFormElement>(null);
  const linkTarget = useRef<HTMLSelectElement>(null);
  const [linkSource, setLinkSource] = useState<string | null>(null);
  const [waitingRow, setWaitingRow] = useState("");
  const [linkPointer, setLinkPointer] = useState<{ from: string; x: number; y: number } | null>(null);
  const [selectedLink, setSelectedLink] = useState<Link | null>(null);
  useEffect(() => {
    if (linkSource) linkTarget.current?.focus();
  }, [linkSource]);
  // Revisions make a saved preview stop matching once the row refreshes, even if a later change
  // restores the same values.
  const snapshot = (row: CollaborativeRow) =>
    JSON.stringify(
      [startColumn, endColumn].map((column) =>
        column ? [row.cells[column.id] ?? null, row.cellRevisions[column.id] ?? 0] : null,
      ),
    );

  const clearDateDrag = useCallback(() => {
    const current = drag.current;
    if (!current) return;
    drag.current = null;
    suppressClick.current = current.moved;
    if (current.capture.hasPointerCapture?.(current.pointerId))
      current.capture.releasePointerCapture(current.pointerId);
    setPreview(null);
  }, []);
  const clearLinkDrag = useCallback(() => {
    const current = linkDrag.current;
    if (!current) return;
    linkDrag.current = null;
    current.stopTracking?.();
    suppressLinkClick.current = current.moved;
    if (current.capture.hasPointerCapture?.(current.pointerId))
      current.capture.releasePointerCapture(current.pointerId);
    setLinkPointer(null);
  }, []);
  const updateLinkPreview = useCallback((current: LinkDrag, target: string | null) => {
    if (target !== current.over) {
      setLinkPointer(null);
      return;
    }
    const rect = links.current?.getBoundingClientRect();
    if (!rect) {
      setLinkPointer(null);
      return;
    }
    const x = current.clientX - rect.left;
    const y = current.clientY - rect.top;
    setLinkPointer((previous) =>
      previous?.from === current.from && previous.x === x && previous.y === y ? previous : { from: current.from, x, y },
    );
  }, []);
  const refreshLinkPreview = useCallback(() => {
    const current = linkDrag.current;
    if (current?.moved) updateLinkPreview(current, rowAt(current.clientX, current.clientY));
  }, [updateLinkPreview]);
  const closePicker = useCallback(
    (restoreFocus: boolean) => {
      if (restoreFocus && linkSource) {
        const row = rowElements.current.get(linkSource);
        const target =
          row?.querySelector<HTMLButtonElement>(".table-timeline-connector") ??
          row?.querySelector<HTMLButtonElement>(".table-timeline-label .quiet-button") ??
          toolbar.current;
        target?.focus({ preventScroll: true });
      }
      setLinkSource(null);
      setWaitingRow("");
    },
    [linkSource],
  );

  const interaction = JSON.stringify([interactionKey, anchor, editable, canEditLinks, navigationDisabled]);
  const activeInteraction = useRef(interaction);
  const pickerSourceExists = !linkSource || rows.some((row) => row.id === linkSource);
  useLayoutEffect(() => {
    const changed = activeInteraction.current !== interaction;
    if (!changed && pickerSourceExists) return;
    activeInteraction.current = interaction;
    // A vanished picker row closes the picker. Drags on other rows continue.
    if (changed) {
      clearDateDrag();
      clearLinkDrag();
    }
    // Return focus only when the picker held it; otherwise leave it where the user put it.
    if (linkSource) closePicker(pickerForm.current?.contains(document.activeElement) ?? false);
  }, [interaction, pickerSourceExists, linkSource, clearDateDrag, clearLinkDrag, closePicker]);

  useLayoutEffect(() => {
    if (drag.current && !drag.current.capture.isConnected) clearDateDrag();
    if (linkDrag.current && !linkDrag.current.capture.isConnected) clearLinkDrag();
    refreshLinkPreview();
  });
  useEffect(() => () => linkDrag.current?.stopTracking?.(), []);

  useEffect(() => {
    const cancel = (event: globalThis.KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || (!drag.current && !linkDrag.current)) return;
      event.preventDefault();
      clearDateDrag();
      clearLinkDrag();
    };
    document.addEventListener("keydown", cancel);
    return () => document.removeEventListener("keydown", cancel);
  }, [clearDateDrag, clearLinkDrag]);

  const cancelPicker = (event: KeyboardEvent<unknown>) => {
    if (event.key !== "Escape" || event.defaultPrevented || !linkSource) return;
    event.preventDefault();
    event.stopPropagation();
    closePicker(true);
  };

  /** A saved change shows until its row refreshes; the bar can't be edited again before that. */
  const saving = (row: CollaborativeRow) => pending.get(row.id)?.snapshot === snapshot(row);
  const zones = timelineDateZones(startColumn, endColumn);
  const plan = (row: CollaborativeRow, edit: TimelineEdit, minutes: number) =>
    planTimelineEdit(
      edit,
      row.cells[startColumn.id],
      endColumn ? row.cells[endColumn.id] : null,
      minutes,
      zones,
      timeZone,
    );
  const commit = async (row: CollaborativeRow, edit: TimelineEdit, minutes: number) => {
    let changes: { start?: string; end?: string };
    try {
      changes = plan(row, edit, minutes);
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "This change can't be made.");
      return;
    }
    const values: Record<string, string> = {};
    if (changes.start !== undefined) values[startColumn.id] = changes.start;
    if (changes.end !== undefined && endColumn) values[endColumn.id] = changes.end;
    if (!Object.keys(values).length) return;
    const entry: Pending = { changes, snapshot: snapshot(row) };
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
    if (event.button !== 0) return;
    suppressClick.current = false;
    if (drag.current && !drag.current.capture.isConnected) clearDateDrag();
    if (!editable || saving(row) || drag.current) return;
    event.stopPropagation();
    const capture = event.target instanceof HTMLElement ? event.target : event.currentTarget;
    drag.current = {
      rowId: row.id,
      pointerId: event.pointerId,
      capture,
      snapshot: snapshot(row),
      edit,
      minutes: 0,
      x: event.clientX,
      step: timelineStepMinutes(settings.zoom, bar.dateOnly),
      moved: false,
    };
    capture.setPointerCapture?.(event.pointerId);
  };
  const dateDragFor = (event: PointerEvent<HTMLElement>, row: CollaborativeRow) => {
    const current = drag.current;
    return current?.pointerId === event.pointerId &&
      current.rowId === row.id &&
      event.currentTarget.contains(current.capture)
      ? current
      : null;
  };
  const move = (event: PointerEvent<HTMLElement>, row: CollaborativeRow) => {
    const current = dateDragFor(event, row);
    if (!current) return;
    const distance = event.clientX - current.x;
    if (!current.moved) {
      if (Math.abs(distance) < DRAG_THRESHOLD) return;
      current.moved = true;
    }
    const minutes = snapMinutes((distance / scale.dayWidth) * 1_440, current.step);
    if (minutes !== current.minutes || !preview) {
      current.minutes = minutes;
      setPreview({ rowId: current.rowId, edit: current.edit, minutes });
    }
  };
  const end = (event: PointerEvent<HTMLElement>, row: CollaborativeRow) => {
    const current = dateDragFor(event, row);
    if (!current) return;
    clearDateDrag();
    if (editable && current.snapshot === snapshot(row) && current.moved && current.minutes)
      void commit(row, current.edit, current.minutes);
  };
  const cancel = (event: PointerEvent<HTMLElement>, row: CollaborativeRow) => {
    if (dateDragFor(event, row)) clearDateDrag();
  };
  const keyboard = (event: KeyboardEvent<HTMLButtonElement>, row: CollaborativeRow, bar: TimelineBar) => {
    if (!editable || (event.key !== "ArrowLeft" && event.key !== "ArrowRight") || saving(row)) return;
    event.preventDefault();
    const step = timelineStepMinutes(settings.zoom, bar.dateOnly) * (event.key === "ArrowLeft" ? -1 : 1);
    void commit(row, event.shiftKey && endColumn ? "end" : "move", step);
  };

  const trackLinkViewport = () => {
    let frame: number | null = null;
    const schedule = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        refreshLinkPreview();
      });
    };
    // Capture scrolls from the timeline and from any container around it.
    window.addEventListener("scroll", schedule, { capture: true, passive: true });
    window.addEventListener("resize", schedule);
    return () => {
      window.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      if (frame !== null) window.cancelAnimationFrame(frame);
    };
  };
  const addLink = (from: string, target: string) => {
    const waiting = rows.find((row) => row.id === target);
    if (!canEditLinks || !dependencies || !waiting || waiting.id === from) return;
    if (dependencies.blockedBy.get(waiting.id)?.includes(from)) return;
    dependencies.onLink(waiting, from, true);
  };
  const beginLink = (event: PointerEvent<HTMLElement>, row: CollaborativeRow) => {
    if (event.button !== 0) return;
    suppressLinkClick.current = false;
    if (linkDrag.current && !linkDrag.current.capture.isConnected) clearLinkDrag();
    if (!canEditLinks || linkDrag.current) return;
    // Touch and pen activate the button normally. Mouse users can also draw a link.
    if (event.pointerType && event.pointerType !== "mouse") return;
    linkDrag.current = {
      from: row.id,
      pointerId: event.pointerId,
      capture: event.currentTarget,
      clientX: event.clientX,
      clientY: event.clientY,
      moved: false,
      over: null,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  };
  const linkDragFor = (event: PointerEvent<HTMLElement>) => {
    const current = linkDrag.current;
    return current?.pointerId === event.pointerId && current.capture === event.currentTarget ? current : null;
  };
  const moveLink = (event: PointerEvent<HTMLElement>) => {
    const current = linkDragFor(event);
    if (!current) return;
    const dx = event.clientX - current.clientX;
    const dy = event.clientY - current.clientY;
    // Browsers repeat the last position when the layout changes under a still pointer. That isn't aiming.
    if (dx === 0 && dy === 0) return;
    if (!current.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      current.moved = true;
      current.stopTracking = trackLinkViewport();
    }
    current.clientX = event.clientX;
    current.clientY = event.clientY;
    current.over = rowAt(event.clientX, event.clientY);
    updateLinkPreview(current, current.over);
  };
  const cancelLink = (event: PointerEvent<HTMLElement>) => {
    if (linkDragFor(event)) clearLinkDrag();
  };
  const finishLink = (event: PointerEvent<HTMLElement>) => {
    event.stopPropagation();
    const current = linkDragFor(event);
    if (!current) return;
    const dx = event.clientX - current.clientX;
    const dy = event.clientY - current.clientY;
    const still = dx === 0 && dy === 0;
    current.moved ||= Math.hypot(dx, dy) >= DRAG_THRESHOLD;
    clearLinkDrag();
    if (!current.moved) return;
    const target = rowAt(event.clientX, event.clientY);
    // A still release lands only where the pointer last aimed, in case rows moved under it since.
    if (target && (!still || target === current.over)) addLink(current.from, target);
  };

  const placed = new Map(
    rows.map((row, index) => {
      const start = row.cells[startColumn.id];
      const endValue = endColumn ? row.cells[endColumn.id] : null;
      const stored = timelineBar(start, endValue, timeZone, zones);
      let changes = saving(row) ? pending.get(row.id)?.changes : undefined;
      if (preview?.rowId === row.id) {
        try {
          changes = plan(row, preview.edit, preview.minutes);
        } catch {
          changes = undefined;
        }
      }
      const bar = changes ? timelineBar(changes.start ?? start, changes.end ?? endValue, timeZone, zones) : stored;
      return [row.id, { row, index, stored, shown: Boolean(changes), bar }];
    }),
  );
  const x = (day: number) => (day - visible.start) * scale.dayWidth;
  const y = (index: number) => index * rowHeight + rowHeight / 2;
  const arrows = dependencies
    ? rows.flatMap((row) =>
        (dependencies.blockedBy.get(row.id) ?? []).flatMap((blocker) => {
          const to = placed.get(row.id),
            from = placed.get(blocker);
          return to?.bar && from?.bar
            ? [
                {
                  waiting: row.id,
                  blocker,
                  label: `${label(row)} waits on ${label(from.row)}`,
                  path: linkPath(x(from.bar.end), y(from.index), x(to.bar.start), y(to.index), rowHeight),
                },
              ]
            : [];
        }),
      )
    : [];
  const selected = arrows.find(
    (arrow) => arrow.waiting === selectedLink?.waiting && arrow.blocker === selectedLink.blocker,
  );
  const removeSelected = () => {
    const waiting = selected && placed.get(selected.waiting)?.row;
    if (!canEditLinks || !dependencies || !waiting || !selected) return;
    setSelectedLink(null);
    dependencies.onLink(waiting, selected.blocker, false);
  };
  const linkStart = linkPointer && placed.get(linkPointer.from);

  const today = timelinePosition(new Date(now).toISOString(), timeZone);
  const navigate = (step: number | "today") => {
    if (navigationDisabled) return;
    if (step === "today") setNow(Date.now());
    onAnchorChange(step);
  };
  return (
    <div className="table-timeline">
      <section className="table-timeline-toolbar" ref={toolbar} tabIndex={-1} aria-label="Timeline navigation">
        <button type="button" aria-disabled={navigationDisabled} onClick={() => navigate(-Math.ceil(visible.days / 2))}>
          Earlier
        </button>
        <button type="button" aria-disabled={navigationDisabled} onClick={() => navigate("today")}>
          Today
        </button>
        <button type="button" aria-disabled={navigationDisabled} onClick={() => navigate(Math.ceil(visible.days / 2))}>
          Later
        </button>
        <span>
          {dayFormat.format(new Date(`${visible.from}T00:00:00Z`))} –{" "}
          {dayFormat.format(new Date(`${visible.to}T00:00:00Z`))}
        </span>
        {selected && (
          <span className="table-timeline-selected-link">
            {selected.label}
            {dependencies?.editable && (
              <button type="button" aria-disabled={!canEditLinks} onClick={removeSelected}>
                Remove dependency
              </button>
            )}
          </span>
        )}
      </section>
      {/* Stays mounted until the interaction effect closes it, so that effect can see where focus is. */}
      {linkSource && (
        <form
          ref={pickerForm}
          onSubmit={(event) => {
            event.preventDefault();
            if (!waitingRow) return;
            closePicker(true);
            addLink(linkSource, waitingRow);
          }}
        >
          <label>
            Waiting row
            <select
              ref={linkTarget}
              value={waitingRow}
              onKeyDown={cancelPicker}
              onChange={(event) => setWaitingRow(event.target.value)}
            >
              <option value="">Choose a row</option>
              {rows
                .filter((row) => row.id !== linkSource && !dependencies?.blockedBy.get(row.id)?.includes(linkSource))
                .map((row) => (
                  <option key={row.id} value={row.id}>
                    {label(row)}
                  </option>
                ))}
            </select>
          </label>
          <button type="submit" disabled={!waitingRow} onKeyDown={cancelPicker}>
            Add dependency
          </button>
          <button type="button" onClick={() => closePicker(true)} onKeyDown={cancelPicker}>
            Cancel
          </button>
        </form>
      )}
      <div className="table-timeline-scroll">
        <div
          className="table-timeline-grid"
          style={
            {
              "--timeline-columns": `${LABEL_WIDTH}px ${width}px`,
              "--timeline-row-height": `${rowHeight}px`,
            } as CSSProperties
          }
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
          <div className="table-timeline-body">
            {rows.map((row) => {
              const name = label(row);
              const { stored, shown, bar } = placed.get(row.id)!;
              const range = stored
                ? `${describeValue(row.cells[startColumn.id], timeZone, zones.start)}${
                    endColumn && row.cells[endColumn.id]
                      ? ` – ${describeValue(row.cells[endColumn.id], timeZone, zones.end)}`
                      : ""
                  }`
                : "";
              const barLeft = bar ? x(bar.start) : 0;
              const barWidth = bar ? Math.max(8, x(bar.end) - barLeft) : 0;
              const linkLeft = barLeft + barWidth + 3;
              const linkFits = linkLeft >= 0 && linkLeft + LINK_TARGET_SIZE <= width;
              const connector = bar && dependencies?.editable && (
                <button
                  type="button"
                  className={`table-timeline-connector${linkFits ? "" : " is-in-label"}`}
                  style={linkFits ? { left: linkLeft } : undefined}
                  aria-label={`Add dependency from ${name}`}
                  aria-disabled={!canEditLinks}
                  title="Add dependency or drag onto a waiting row"
                  onKeyDown={(event) => {
                    if (linkSource === row.id) cancelPicker(event);
                  }}
                  onPointerDown={(event) => beginLink(event, row)}
                  onPointerMove={moveLink}
                  onPointerUp={finishLink}
                  onPointerCancel={cancelLink}
                  onLostPointerCapture={cancelLink}
                  onClick={(event) => {
                    if (!canEditLinks || (suppressLinkClick.current && event.detail !== 0)) return;
                    setLinkSource(row.id);
                    setWaitingRow("");
                  }}
                />
              );
              return (
                <div
                  className="table-timeline-row"
                  key={row.id}
                  ref={(element) => {
                    if (element) rowElements.current.set(row.id, element);
                    else rowElements.current.delete(row.id);
                  }}
                >
                  <div className="table-timeline-label">
                    <button type="button" className="quiet-button" onClick={() => onOpen(row)}>
                      {name}
                    </button>
                    {!linkFits && connector}
                  </div>
                  <div className="table-timeline-track" style={{ width }} data-timeline-row={row.id}>
                    {bar && stored ? (
                      <div
                        className={`table-timeline-bar${shown ? " is-moving" : ""}${stored.invalidEnd ? " has-invalid-end" : ""}${barWidth < 24 ? " is-compact" : ""}`}
                        style={{
                          left: barLeft,
                          width: barWidth,
                        }}
                        onPointerDown={(event) => begin(event, row, "move", stored)}
                        onPointerMove={(event) => move(event, row)}
                        onPointerUp={(event) => end(event, row)}
                        onPointerCancel={(event) => cancel(event, row)}
                        onLostPointerCapture={(event) => cancel(event, row)}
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
                          aria-label={`${name}: ${range}${stored.invalidEnd ? " (end date must be after the start)" : ""}`}
                          title={
                            editable ? "Drag to move. Arrow keys move; Shift with arrow keys changes the end." : range
                          }
                          aria-keyshortcuts={
                            editable ? "ArrowLeft ArrowRight Shift+ArrowLeft Shift+ArrowRight" : undefined
                          }
                          onKeyDown={(event) => keyboard(event, row, stored)}
                          onClick={(event) => {
                            if (!suppressClick.current || event.detail === 0) onOpen(row);
                            suppressClick.current = false;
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
                    {linkFits && connector}
                  </div>
                </div>
              );
            })}
            {dependencies && (
              <svg
                ref={links}
                aria-hidden="true"
                className="table-timeline-links"
                width={width}
                height={rows.length * rowHeight}
                style={{ left: LABEL_WIDTH }}
              >
                <defs>
                  <marker
                    id={markerId}
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="8"
                    markerHeight="8"
                    orient="auto"
                  >
                    <path d="M0 0L8 4L0 8z" />
                  </marker>
                </defs>
                {arrows.map((arrow) => (
                  <path
                    key={`${arrow.blocker}>${arrow.waiting}`}
                    className={`table-timeline-link${arrow === selected ? " is-selected" : ""}`}
                    d={arrow.path.d}
                    markerEnd={`url(#${markerId})`}
                  />
                ))}
                {linkPointer && linkStart?.bar && (
                  <path
                    className="table-timeline-link is-drawing"
                    d={`M${x(linkStart.bar.end)} ${y(linkStart.index)}L${linkPointer.x} ${linkPointer.y}`}
                  />
                )}
              </svg>
            )}
            {arrows.map((arrow) => {
              const isSelected = arrow === selected;
              return (
                <button
                  key={`${arrow.blocker}>${arrow.waiting}`}
                  type="button"
                  className="table-timeline-link-handle"
                  style={{ left: LABEL_WIDTH + arrow.path.handle.x, top: arrow.path.handle.y }}
                  aria-label={arrow.label}
                  aria-pressed={isSelected}
                  title={dependencies?.editable ? `${arrow.label}. Select, then press Delete to remove.` : arrow.label}
                  onClick={() =>
                    setSelectedLink(isSelected ? null : { waiting: arrow.waiting, blocker: arrow.blocker })
                  }
                  onKeyDown={(event) => {
                    if ((event.key === "Delete" || event.key === "Backspace") && isSelected) {
                      event.preventDefault();
                      removeSelected();
                    }
                  }}
                />
              );
            })}
          </div>
        </div>
      </div>
    </div>
  );
}
