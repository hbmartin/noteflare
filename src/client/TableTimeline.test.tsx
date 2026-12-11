// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CollaborativeColumn, CollaborativeRow } from "../shared/table-protocol";
import { TableTimeline, type TimelineDependencies } from "./TableTimeline";

const column = (id: string, type: CollaborativeColumn["type"] = "date"): CollaborativeColumn => ({
  id,
  name: id,
  type,
  position: 0,
  revision: 1,
  options: [],
});
const row = (id: string, start: string | null, end: string | null = null): CollaborativeRow => ({
  id,
  position: 0,
  cells: { name: id, start, end },
  cellRevisions: { start: 1, end: 1 },
  detailPageId: null,
  createdAt: 1,
  createdBy: null,
  editedAt: 1,
  editedBy: null,
});

// The week zoom draws 32 pixels per day from 2026-10-27, so 2026-11-10 starts at 14 days × 32.
const START_LEFT = "448px";

function setup({
  rows = [row("Launch", "2026-11-10", "2026-11-12"), row("Someday", null)],
  editable = true,
  onChange = vi.fn(async () => true),
  dependencies = null,
}: {
  rows?: CollaborativeRow[];
  editable?: boolean;
  onChange?: (...args: never[]) => Promise<boolean>;
  dependencies?: TimelineDependencies | null;
} = {}) {
  const props = {
    onChange: onChange as unknown as (row: CollaborativeRow, values: Record<string, string>) => Promise<boolean>,
    onOpen: vi.fn(),
    onError: vi.fn(),
    onAnchorChange: vi.fn(),
  };
  const timeline = (overrides?: Partial<ComponentProps<typeof TableTimeline>>) => (
    <TableTimeline
      rows={rows}
      startColumn={column("start")}
      endColumn={column("end")}
      settings={{ endColumnId: "end", zoom: "week" }}
      anchor="2026-11-10"
      timeZone="UTC"
      editable={editable}
      label={(item) => String(item.cells.name)}
      dependencies={dependencies}
      {...props}
      {...overrides}
    />
  );
  const view = render(timeline());
  const bar = () => screen.getByRole("button", { name: /^Launch:/ }).parentElement!;
  return {
    ...props,
    ...view,
    bar,
    update: (overrides: Partial<ComponentProps<typeof TableTimeline>>) => view.rerender(timeline(overrides)),
    changeView: (key: string) => view.rerender(timeline({ interactionKey: key })),
  };
}

function drag(target: Element, distance: number, finish: "up" | "escape" = "up") {
  fireEvent.pointerDown(target, { button: 0, clientX: 100, pointerId: 1 });
  fireEvent.pointerMove(target, { clientX: 100 + distance, pointerId: 1 });
  if (finish === "escape") fireEvent.keyDown(document, { key: "Escape" });
  fireEvent.pointerUp(target, { clientX: 100 + distance, pointerId: 1 });
}

afterEach(() => {
  cleanup();
  // Link tests stub hit-testing on the document itself; the prototype's version comes back.
  Reflect.deleteProperty(document, "elementFromPoint");
});

describe("TableTimeline", () => {
  it("discards a date drag when the view changes", () => {
    const { bar, changeView, container, onChange } = setup();
    const target = bar();
    fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 100 });
    fireEvent.pointerMove(target, { pointerId: 1, clientX: 170 });
    expect(container.querySelector(".table-timeline-bar.is-moving")).not.toBeNull();
    changeView("next-view-revision");
    expect(container.querySelector(".table-timeline-bar.is-moving")).toBeNull();
    fireEvent.pointerUp(target, { pointerId: 1, clientX: 170 });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("draws bars from start to an inclusive end and offers to schedule undated rows", () => {
    const { bar, onChange, onOpen } = setup();
    expect(bar().style.left).toBe(START_LEFT);
    expect(bar().style.width).toBe("96px");
    fireEvent.click(screen.getByRole("button", { name: "Schedule Someday" }));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: "Someday" }), { start: "2026-11-10" });
    fireEvent.click(screen.getByRole("button", { name: /^Launch:/ }));
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ id: "Launch" }));
  });

  it("shows read-only bars without handles or scheduling", () => {
    const { container } = setup({ editable: false });
    expect(container.querySelector(".table-timeline-handle")).toBeNull();
    expect(screen.getByRole("button", { name: "No date" })).toBeDisabled();
  });

  it("ignores small movements, cancels on Escape and moves whole days", async () => {
    const { bar, onChange } = setup();
    drag(bar(), 2);
    drag(bar(), 70, "escape");
    expect(onChange).not.toHaveBeenCalled();
    // 70 pixels is just over two days, which snaps to two.
    await act(async () => drag(bar(), 70));
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: "Launch" }), {
      start: "2026-11-12",
      end: "2026-11-14",
    });
  });

  it("keeps a moved bar in place while saving and snaps back if the save fails", async () => {
    let finish!: (saved: boolean) => void;
    const onChange = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
    const { bar } = setup({ onChange });
    act(() => drag(bar(), 64));
    expect(bar().style.left).toBe("512px");
    await act(async () => finish(false));
    expect(bar().style.left).toBe(START_LEFT);
  });

  it("resizes from the edges and refuses an end before the start", async () => {
    const first = setup();
    await act(async () => drag(first.container.querySelector(".table-timeline-handle.is-end")!, 32));
    expect(first.onChange).toHaveBeenLastCalledWith(expect.anything(), { end: "2026-11-13" });
    // Until the saved row arrives, the bar keeps its new shape and can't be edited again.
    drag(first.bar(), 64);
    expect(first.onChange).toHaveBeenCalledTimes(1);
    cleanup();
    const second = setup();
    await act(async () => drag(second.container.querySelector(".table-timeline-handle.is-start")!, 32 * 5));
    expect(second.onError).toHaveBeenCalledWith("The end can't be before the start.");
    expect(second.onChange).not.toHaveBeenCalled();
    expect(second.bar().style.left).toBe(START_LEFT);
  });

  it("lets a bar move again once its saved row arrives", async () => {
    const onChange = vi.fn(async () => true);
    const view = setup({ onChange });
    await act(async () => drag(view.bar(), 32));
    const saved = { ...row("Launch", "2026-11-11", "2026-11-13"), cellRevisions: { start: 2, end: 2 } };
    view.rerender(
      <TableTimeline
        rows={[saved]}
        startColumn={column("start")}
        endColumn={column("end")}
        settings={{ endColumnId: "end", zoom: "week" }}
        anchor="2026-11-10"
        timeZone="UTC"
        editable
        label={(item) => String(item.cells.name)}
        onChange={onChange}
        onOpen={view.onOpen}
        onError={view.onError}
        onAnchorChange={view.onAnchorChange}
      />,
    );
    expect(view.bar().style.left).toBe("480px");
    await act(async () => drag(view.bar(), 32));
    expect(onChange).toHaveBeenLastCalledWith(expect.anything(), { start: "2026-11-12", end: "2026-11-14" });
  });

  it("moves with arrow keys and changes the end with Shift", async () => {
    const { onChange } = setup();
    const button = screen.getByRole("button", { name: /^Launch:/ });
    await act(async () => fireEvent.keyDown(button, { key: "ArrowRight" }));
    expect(onChange).toHaveBeenLastCalledWith(expect.anything(), { start: "2026-11-11", end: "2026-11-13" });
    cleanup();
    const second = setup();
    await act(async () =>
      fireEvent.keyDown(screen.getByRole("button", { name: /^Launch:/ }), { key: "ArrowLeft", shiftKey: true }),
    );
    expect(second.onChange).toHaveBeenLastCalledWith(expect.anything(), { end: "2026-11-11" });
  });

  describe("dependencies", () => {
    const rows = [row("Design", "2026-11-10", "2026-11-12"), row("Build", "2026-11-14", "2026-11-15")];
    const linked = (editable = true) => {
      const onLink = vi.fn();
      return {
        onLink,
        dependencies: { blockedBy: new Map([["Build", ["Design"]]]), editable, onLink } as TimelineDependencies,
      };
    };
    const dropOn = (rowId: string, connector: Element) => {
      const track = document.querySelector(`[data-timeline-row="${rowId}"]`)!;
      document.elementFromPoint = vi.fn(() => track);
      fireEvent.pointerDown(connector, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
      fireEvent.pointerMove(connector, { clientX: 40, clientY: 50, pointerId: 1 });
      fireEvent.pointerUp(connector, { clientX: 40, clientY: 50, pointerId: 1 });
    };
    const connectorOf = (name: string) => screen.getByRole("button", { name: `Add dependency from ${name}` });

    it("draws an arrow per link and removes the selected one", () => {
      const { onLink, dependencies } = linked();
      const { container } = setup({ rows, dependencies });
      expect(container.querySelectorAll(".table-timeline-links path.table-timeline-link")).toHaveLength(1);
      const handle = screen.getByRole("button", { name: "Build waits on Design" });
      fireEvent.click(handle);
      expect(handle).toHaveAttribute("aria-pressed", "true");
      fireEvent.click(screen.getByRole("button", { name: "Remove dependency" }));
      expect(onLink).toHaveBeenCalledWith(expect.objectContaining({ id: "Build" }), "Design", false);
    });

    it("removes a selected link with Delete", () => {
      const { onLink, dependencies } = linked();
      setup({ rows, dependencies });
      const handle = screen.getByRole("button", { name: "Build waits on Design" });
      fireEvent.click(handle);
      fireEvent.keyDown(handle, { key: "Delete" });
      expect(onLink).toHaveBeenCalledWith(expect.objectContaining({ id: "Build" }), "Design", false);
    });

    it("routes dragged links through the shared relation write handler", () => {
      const { onLink, dependencies } = linked();
      setup({
        rows: [...rows, row("Ship", "2026-11-18", null)],
        dependencies,
      });
      dropOn("Ship", connectorOf("Build"));
      expect(onLink).toHaveBeenCalledWith(expect.objectContaining({ id: "Ship" }), "Build", true);
      expect(onLink).toHaveBeenCalledTimes(1);
    });

    it("clears the link preview on browser cancellation and view changes", () => {
      const { onLink, dependencies } = linked();
      const { changeView, container } = setup({ rows, dependencies });
      const connector = connectorOf("Build");
      for (const cancel of [
        () => fireEvent.pointerCancel(connector, { pointerId: 1 }),
        () => fireEvent.lostPointerCapture(connector, { pointerId: 1 }),
        () => changeView("next-view-revision"),
      ]) {
        fireEvent.pointerDown(connector, { button: 0, clientX: 10, clientY: 10, pointerId: 1 });
        fireEvent.pointerMove(connector, { clientX: 40, clientY: 50, pointerId: 1 });
        expect(container.querySelector(".table-timeline-link.is-drawing")).not.toBeNull();
        cancel();
        expect(container.querySelector(".table-timeline-link.is-drawing")).toBeNull();
        fireEvent.pointerUp(connector, { clientX: 40, clientY: 50, pointerId: 1 });
      }
      expect(onLink).not.toHaveBeenCalled();
    });

    it("adds a link with the focusable picker and restores focus", () => {
      const { onLink, dependencies } = linked();
      setup({ rows: [...rows, row("Ship", "2026-11-18", null)], dependencies });
      const trigger = screen.getByRole("button", { name: "Add dependency from Build" });
      fireEvent.click(trigger);
      const target = screen.getByLabelText("Waiting row");
      expect(target).toHaveFocus();
      fireEvent.change(target, { target: { value: "Ship" } });
      fireEvent.click(screen.getByRole("button", { name: /^Add dependency$/ }));
      expect(onLink).toHaveBeenCalledWith(expect.objectContaining({ id: "Ship" }), "Build", true);
      expect(trigger).toHaveFocus();
    });

    it("returns focus from a picker that closes on its own, but only when the picker held it", () => {
      const { dependencies } = linked();
      const { changeView, update } = setup({ rows: [...rows, row("Ship", "2026-11-18", null)], dependencies });
      const trigger = connectorOf("Build");
      fireEvent.click(trigger);
      expect(screen.getByLabelText("Waiting row")).toHaveFocus();
      update({ editable: false });
      expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();
      update({ editable: true });

      fireEvent.click(trigger);
      expect(screen.getByLabelText("Waiting row")).toHaveFocus();
      changeView("next-view-revision");
      expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
      expect(trigger).toHaveFocus();

      fireEvent.click(trigger);
      const elsewhere = screen.getByRole("button", { name: "Ship" });
      elsewhere.focus();
      changeView("later-view-revision");
      expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
      expect(elsewhere).toHaveFocus();
    });

    it("returns focus to the current connector when paging moves it to the row label", () => {
      const { update } = setup({ rows, dependencies: linked().dependencies });
      const trigger = connectorOf("Build");
      fireEvent.click(trigger);
      update({ anchor: "2026-10-05" });
      const replacement = connectorOf("Build");
      expect(trigger).not.toBeInTheDocument();
      expect(replacement).toHaveFocus();
      expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
    });

    it("focuses the row label or navigation when the picker loses its opener", () => {
      const { update } = setup({ rows, dependencies: linked().dependencies });
      fireEvent.click(connectorOf("Build"));
      update({ editable: false, dependencies: linked(false).dependencies });
      expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Build" })).toHaveFocus();

      update({});
      fireEvent.click(connectorOf("Build"));
      update({ rows: rows.slice(0, 1), dependencies: null });
      expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
      expect(screen.getByRole("region", { name: "Timeline navigation" })).toHaveFocus();
    });

    it("keeps another row's date drag when the picker's row disappears", () => {
      const { container, onChange, update } = setup({ rows, dependencies: linked().dependencies });
      fireEvent.click(connectorOf("Design"));
      const target = screen.getByRole("button", { name: /^Build:/ }).parentElement!;
      fireEvent.pointerDown(target, { button: 0, pointerId: 1, clientX: 100 });
      fireEvent.pointerMove(target, { pointerId: 1, clientX: 170 });
      update({ rows: rows.slice(1) });
      expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
      expect(container.querySelector(".table-timeline-bar.is-moving")).not.toBeNull();
      fireEvent.pointerUp(target, { pointerId: 1, clientX: 170 });
      expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ id: "Build" }), expect.any(Object));
    });

    describe("when rows move under a still pointer", () => {
      const visibleRows = [...rows, row("Ship", "2026-11-18", null), row("Release", "2026-11-19", null)];
      const point = { clientX: 40, clientY: 50, pointerId: 1 };
      const drawing = (container: HTMLElement) => container.querySelectorAll(".table-timeline-link.is-drawing").length;
      /** Starts a link drag from Build, aimed at Ship. Hit-testing then answers with whichever row `under.id` names. */
      const aimAtShip = (container: HTMLElement) => {
        const under = { id: "Ship" };
        document.elementFromPoint = vi.fn(() => container.querySelector(`[data-timeline-row="${under.id}"]`));
        const connector = connectorOf("Build");
        fireEvent.pointerDown(connector, { button: 0, clientX: 10, clientY: 10, pointerId: point.pointerId });
        fireEvent.pointerMove(connector, point);
        expect(drawing(container)).toBe(1);
        return { connector, under };
      };
      const shipLink = [expect.objectContaining({ id: "Ship" }), "Build", true];
      const releaseLink = [expect.objectContaining({ id: "Release" }), "Build", true];

      it.each([false, true])("requires fresh movement after the picker row disappears (moves: %s)", (moves) => {
        const { onLink, dependencies } = linked();
        const { container, update } = setup({ rows: visibleRows, dependencies });
        fireEvent.click(connectorOf("Design"));
        const { connector, under } = aimAtShip(container);

        under.id = "Release";
        update({ rows: visibleRows.slice(1) });
        expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
        expect(drawing(container)).toBe(0);
        // Browsers repeat the last position after a layout change.
        fireEvent.pointerMove(connector, point);
        expect(drawing(container)).toBe(0);

        const release = moves ? { ...point, clientY: 51 } : point;
        if (moves) {
          under.id = "Ship";
          fireEvent.pointerMove(connector, release);
        }
        expect(drawing(container)).toBe(Number(moves));
        fireEvent.pointerUp(connector, release);
        fireEvent.click(connector, { detail: 1 });
        expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
        expect(onLink.mock.calls).toEqual(moves ? [shipLink] : []);
      });

      it("keeps the drop when the picker closes without moving the row under the pointer", () => {
        const { onLink, dependencies } = linked();
        const { container } = setup({ rows: visibleRows, dependencies });
        fireEvent.click(connectorOf("Design"));
        const { connector } = aimAtShip(container);
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
        expect(drawing(container)).toBe(1);
        fireEvent.pointerUp(connector, point);
        expect(onLink.mock.calls).toEqual([shipLink]);
      });

      it("ignores a still drop after keyboard activation opens the picker mid-drag", () => {
        const { onLink, dependencies } = linked();
        const { container } = setup({ rows: visibleRows, dependencies });
        const { connector, under } = aimAtShip(container);
        under.id = "Release";
        fireEvent.click(connector, { detail: 0 });
        expect(screen.getByLabelText("Waiting row")).toBeInTheDocument();
        expect(drawing(container)).toBe(0);
        fireEvent.pointerUp(connector, point);
        expect(onLink).not.toHaveBeenCalled();
      });

      it("restores the preview when closing the picker returns the aimed row before release", () => {
        const { onLink, dependencies } = linked();
        const { container } = setup({ rows: visibleRows, dependencies });
        const { connector, under } = aimAtShip(container);
        under.id = "Release";
        fireEvent.click(connector, { detail: 0 });
        const picker = screen.getByLabelText("Waiting row");
        expect(drawing(container)).toBe(0);
        under.id = "Ship";
        fireEvent.keyDown(picker, { key: "Escape" });
        expect(picker).not.toBeInTheDocument();
        expect(drawing(container)).toBe(1);
        fireEvent.pointerUp(connector, point);
        expect(onLink.mock.calls).toEqual([shipLink]);
      });

      it("follows a layout shift that fires no event before a still release", () => {
        vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
        try {
          const { onLink, dependencies } = linked();
          const { container } = setup({ rows: visibleRows, dependencies });
          const { connector, under } = aimAtShip(container);
          // Content above the timeline moves Release under the pointer, without a scroll, resize or render.
          under.id = "Release";
          act(() => {
            vi.advanceTimersToNextFrame();
          });
          expect(drawing(container)).toBe(0);
          under.id = "Ship";
          act(() => {
            vi.advanceTimersToNextFrame();
          });
          expect(drawing(container)).toBe(1);
          fireEvent.pointerUp(connector, point);
          expect(onLink.mock.calls).toEqual([shipLink]);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          vi.useRealTimers();
        }
      });

      it("uses movement reported only on release once the drag threshold is met", () => {
        const { onLink, dependencies } = linked();
        const { container } = setup({ rows: visibleRows, dependencies });
        const connector = connectorOf("Build");
        document.elementFromPoint = vi.fn(() => container.querySelector('[data-timeline-row="Ship"]'));
        fireEvent.pointerDown(connector, { button: 0, clientX: 40, clientY: 49, pointerId: point.pointerId });
        fireEvent.pointerUp(connector, point);
        expect(onLink).not.toHaveBeenCalled();
        fireEvent.pointerDown(connector, { button: 0, clientX: 10, clientY: 10, pointerId: point.pointerId });
        fireEvent.pointerUp(connector, point);
        fireEvent.click(connector, { detail: 1 });
        expect(onLink.mock.calls).toEqual([shipLink]);
        expect(screen.queryByLabelText("Waiting row")).not.toBeInTheDocument();
      });

      it.each(["stays", "moves", "releases elsewhere"] as const)(
        "drops only where it last aimed after remote edits reorder rows (pointer %s)",
        (pointer) => {
          const { onLink, dependencies } = linked();
          const { container, update } = setup({ rows: visibleRows, dependencies });
          const { connector, under } = aimAtShip(container);
          under.id = "Release";
          update({ rows: [visibleRows[0]!, visibleRows[1]!, visibleRows[3]!, visibleRows[2]!] });
          expect(drawing(container)).toBe(0);
          fireEvent.pointerMove(connector, point);
          expect(drawing(container)).toBe(0);
          const release = pointer === "stays" ? point : { ...point, clientY: 52 };
          if (pointer === "moves") fireEvent.pointerMove(connector, release);
          expect(drawing(container)).toBe(Number(pointer === "moves"));
          fireEvent.pointerUp(connector, release);
          expect(onLink.mock.calls).toEqual(pointer === "stays" ? [] : [releaseLink]);
        },
      );
    });

    it("shows links read-only without connectors or removal", () => {
      const { dependencies } = linked(false);
      const { container } = setup({ rows, dependencies });
      expect(container.querySelector(".table-timeline-connector")).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Build waits on Design" }));
      expect(screen.queryByRole("button", { name: "Remove dependency" })).not.toBeInTheDocument();
      expect(screen.getByText("Build waits on Design")).toBeInTheDocument();
    });
  });
});
