// @vitest-environment jsdom

import { MantineProvider } from "@mantine/core";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page, PagePreview } from "../shared/types";
import { api } from "./api";
import { clearPagePreview, invalidatePagePreview, MentionChip, PAGE_NAVIGATE_EVENT } from "./mentions";
import { setRealtimeAccessAccount } from "./realtime-access-status";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  api: vi.fn(),
}));

const page: Page = {
  id: "page-2",
  workspaceId: "workspace-1",
  spaceId: "space-1",
  parentId: null,
  kind: "document",
  position: "a0",
  title: "Launch plan",
  icon: "🚀",
  revision: 1,
  contentEpoch: 1,
  isTemplate: false,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

const apiMock = vi.mocked(api);
const result = (excerpt: string) => ({ preview: { page, excerpt } });
function pendingPreview() {
  let resolve!: (value: { preview: PagePreview }) => void;
  const promise = new Promise<{ preview: PagePreview }>((done) => (resolve = done));
  return { promise, resolve };
}
const contentRef = () => {};
const card = (id = page.id) => (
  <MentionChip entityType="page" entityId={id} label="Saved title" display="card" contentRef={contentRef} />
);
const renderMenu = (change = vi.fn()) =>
  render(
    <MantineProvider env="test">
      <MentionChip entityType="page" entityId="page-2" label="Plan" contentRef={contentRef} onDisplayChange={change} />
    </MantineProvider>,
  );

beforeEach(() => {
  setRealtimeAccessAccount("member\0workspace-1");
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => {
  cleanup();
  setRealtimeAccessAccount("");
  apiMock.mockReset();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("MentionChip", () => {
  it("shows a card with the page preview and opens the page", async () => {
    vi.mocked(api).mockResolvedValue({ preview: { page, excerpt: "Ship it in March." } });
    const navigate = vi.fn();
    window.addEventListener(PAGE_NAVIGATE_EVENT, navigate);
    render(<MentionChip entityType="page" entityId="page-2" label="Old title" display="card" contentRef={() => {}} />);
    expect(screen.getByText("Loading preview…")).toBeInTheDocument();
    expect(await screen.findByText("Ship it in March.")).toBeInTheDocument();
    expect(screen.getByText("Launch plan")).toBeInTheDocument();
    expect(api).toHaveBeenCalledWith("/api/pages/page-2/preview", {
      cache: "no-store",
      signal: expect.any(AbortSignal),
    });
    // Read-only editors get no display menu.
    expect(screen.queryByRole("button", { name: "Display options for Old title" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Launch plan/ }));
    expect(navigate).toHaveBeenCalledOnce();
    window.removeEventListener(PAGE_NAVIGATE_EVENT, navigate);
  });

  it("falls back to the stored title when the preview is unavailable", async () => {
    vi.mocked(api).mockRejectedValue(new Error("forbidden"));
    render(<MentionChip entityType="page" entityId="page-2" label="Old title" display="card" contentRef={() => {}} />);
    expect(await screen.findByText("Preview unavailable.")).toBeInTheDocument();
    expect(screen.getByText("Old title")).toBeInTheDocument();
  });

  it("drops preview state on session changes and ignores completions from an ended session", async () => {
    const oldRequest = pendingPreview();
    const currentRequest = pendingPreview();
    apiMock
      .mockResolvedValueOnce(result("Original preview"))
      .mockReturnValueOnce(oldRequest.promise)
      .mockReturnValueOnce(currentRequest.promise);
    render(card());
    expect(await screen.findByText("Original preview")).toBeVisible();
    act(() => invalidatePagePreview(page.id));
    expect(screen.getByText("Original preview")).toBeVisible();

    const oldSignal = apiMock.mock.calls[1]?.[1]?.signal;
    act(() => setRealtimeAccessAccount(""));
    expect(screen.queryByText("Original preview")).not.toBeInTheDocument();
    expect(screen.getByText("Saved title")).toBeVisible();
    expect(oldSignal?.aborted).toBe(true);
    act(() => setRealtimeAccessAccount("member\0workspace-1"));
    await act(async () => oldRequest.resolve(result("Obsolete completion")));
    expect(screen.queryByText("Obsolete completion")).not.toBeInTheDocument();
    await act(async () => currentRequest.resolve(result("Current preview")));
    expect(screen.getByText("Current preview")).toBeVisible();
  });

  it("retains the stored label on a failed new target and retries on interaction", async () => {
    apiMock
      .mockResolvedValueOnce(result("First target"))
      .mockRejectedValueOnce(new Error("temporary"))
      .mockResolvedValueOnce(result("Retried preview"));
    const view = render(card());
    expect(await screen.findByText("First target")).toBeVisible();
    view.rerender(card("second-page"));
    expect(screen.queryByText("First target")).not.toBeInTheDocument();
    expect(await screen.findByText("Preview unavailable.")).toBeVisible();
    expect(screen.getByText("Saved title")).toBeVisible();
    fireEvent.pointerEnter(screen.getByRole("button", { name: /Saved title/ }), { pointerType: "mouse" });
    expect(await screen.findByText("Retried preview")).toBeVisible();
  });

  it("retains the displayed preview during refresh and clears it immediately on removal", async () => {
    const pending = pendingPreview();
    const latest = pendingPreview();
    apiMock
      .mockResolvedValueOnce(result("Original excerpt"))
      .mockReturnValueOnce(pending.promise)
      .mockReturnValueOnce(latest.promise)
      .mockResolvedValueOnce(result("Replacement excerpt"));
    render(card());
    expect(await screen.findByText("Original excerpt")).toBeVisible();
    act(() => {
      invalidatePagePreview(page.id);
      invalidatePagePreview(page.id);
    });
    expect(screen.getByText("Original excerpt")).toBeVisible();
    expect(apiMock).toHaveBeenCalledTimes(2);
    await act(async () => pending.resolve(result("Obsolete excerpt")));
    expect(screen.queryByText("Obsolete excerpt")).toBeNull();
    expect(apiMock).toHaveBeenCalledTimes(3);
    act(() => clearPagePreview(page.id));
    expect(screen.queryByText("Original excerpt")).toBeNull();
    await act(async () => latest.resolve(result("Obsolete after removal")));
    expect(screen.queryByText("Obsolete after removal")).toBeNull();
  });

  it("reuses a completed hover preview until the idle cache expires", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-08T10:00:00Z"));
    apiMock.mockResolvedValue(result("Cached excerpt"));
    render(<MentionChip entityType="page" entityId={page.id} label="Plan" contentRef={contentRef} />);
    const chip = screen.getByRole("button", { name: "@Plan" }).parentElement!;
    await act(async () => fireEvent.pointerEnter(chip, { pointerType: "mouse" }));
    expect(screen.getByText("Cached excerpt")).toBeVisible();
    fireEvent.pointerLeave(chip, { pointerType: "mouse" });
    await act(async () => fireEvent.pointerEnter(chip, { pointerType: "mouse" }));
    expect(screen.getByText("Cached excerpt")).toBeVisible();
    expect(apiMock).toHaveBeenCalledOnce();
    fireEvent.pointerLeave(chip, { pointerType: "mouse" });
    vi.setSystemTime(new Date("2026-12-08T10:00:31Z"));
    await act(async () => fireEvent.pointerEnter(chip, { pointerType: "mouse" }));
    expect(apiMock).toHaveBeenCalledTimes(2);
  });

  it("runs a hovered preview before cards when a slot opens", async () => {
    const pending = pendingPreview();
    apiMock
      .mockReturnValueOnce(pending.promise)
      .mockImplementation(
        (_path, options) =>
          new Promise((_resolve, reject) =>
            options?.signal?.addEventListener("abort", () => reject(options.signal?.reason)),
          ),
      );
    render(
      <>
        {["one", "two", "three", "four", "five"].map((id) => (
          <div key={id}>{card(id)}</div>
        ))}
        <MentionChip entityType="page" entityId={page.id} label="Plan" contentRef={contentRef} />
      </>,
    );
    expect(apiMock).toHaveBeenCalledTimes(4);
    fireEvent.pointerEnter(screen.getByRole("button", { name: "@Plan" }).parentElement!, { pointerType: "mouse" });
    await act(async () => pending.resolve(result("Loaded")));
    expect(apiMock.mock.calls[4]?.[0]).toBe("/api/pages/page-2/preview");
  });

  it("shows an unavailable first preview offline and fetches it on reconnect", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    try {
      apiMock.mockResolvedValue(result("Reconnected"));
      render(card());
      expect(screen.getByText("Preview unavailable.")).toBeVisible();
      expect(apiMock).not.toHaveBeenCalled();
      online.mockReturnValue(true);
      await act(async () => window.dispatchEvent(new Event("online")));
      expect(screen.getByText("Reconnected")).toBeVisible();
    } finally {
      online.mockRestore();
    }
  });

  it("shares a target request and starts waiting previews only when a slot opens", async () => {
    const pending: ReturnType<typeof pendingPreview>[] = [];
    apiMock.mockImplementation(() => {
      const request = pendingPreview();
      pending.push(request);
      return request.promise;
    });
    const cards = (last: boolean) => (
      <>
        {card("one")}
        {card("one")}
        {card("two")}
        {card("three")}
        {card("four")}
        {card("five")}
        {last && card("six")}
      </>
    );
    const view = render(cards(true));
    expect(apiMock.mock.calls.map(([path]) => path)).toEqual(
      ["one", "two", "three", "four"].map((id) => "/api/pages/" + id + "/preview"),
    );
    view.rerender(cards(false));
    await act(async () => pending[0]?.resolve(result("Shared preview")));
    expect(screen.getAllByText("Shared preview")).toHaveLength(2);
    expect(apiMock.mock.calls[4]?.[0]).toBe("/api/pages/five/preview");
    expect(apiMock).toHaveBeenCalledTimes(5);
    const remaining = apiMock.mock.calls.slice(1).map(([, init]) => init?.signal);
    view.unmount();
    expect(remaining.every((signal) => signal?.aborted)).toBe(true);
    await act(async () => pending.forEach((request) => request.resolve(result("Resolved"))));
  });

  it("defers offscreen cards and drops their request when they leave", async () => {
    let intersection: IntersectionObserverCallback | undefined;
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        constructor(callback: IntersectionObserverCallback) {
          intersection = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const deferred = pendingPreview();
    apiMock.mockReturnValue(deferred.promise);
    render(card());
    const target = screen.getByRole("button").parentElement!;
    const visibility = (isIntersecting: boolean) =>
      act(() => {
        const bounds = target.getBoundingClientRect();
        intersection?.(
          [
            {
              target,
              isIntersecting,
              boundingClientRect: bounds,
              intersectionRect: bounds,
              rootBounds: bounds,
              intersectionRatio: Number(isIntersecting),
              time: 0,
            },
          ],
          {} as IntersectionObserver,
        );
      });
    expect(apiMock).not.toHaveBeenCalled();
    visibility(true);
    expect(apiMock).toHaveBeenCalledOnce();
    visibility(false);
    expect(apiMock.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    await act(async () => deferred.resolve(result("No longer visible")));
    expect(screen.queryByText("No longer visible")).not.toBeInTheDocument();
  });

  it("does not load previews without a valid target and an active session", () => {
    const view = render(card("not a page ID"));
    expect(screen.getByText("Saved title")).toBeVisible();
    act(() => setRealtimeAccessAccount(""));
    view.rerender(card());
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("switches between mention and card from the display menu", () => {
    const change = vi.fn();
    renderMenu(change);
    fireEvent.click(screen.getByRole("button", { name: "Display options for Plan" }));
    expect(screen.getByRole("menuitemradio", { name: "Display as mention" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Display as mention" }));
    expect(change).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    const trigger = screen.getByRole("button", { name: "Display options for Plan" });
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    expect(screen.getByRole("menuitemradio", { name: "Display as mention" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(screen.getByRole("menuitemradio", { name: "Display as card" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    fireEvent.click(screen.getByRole("button", { name: "Display options for Plan" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Display as card" }));
    expect(change).toHaveBeenCalledWith("card");
  });

  it("closes the display menu shortly after the pointer leaves", () => {
    vi.useFakeTimers();
    apiMock.mockResolvedValue(result("Text"));
    renderMenu();
    const wrap = screen.getByRole("button", { name: "@Plan" }).parentElement!;
    fireEvent.click(screen.getByRole("button", { name: "Display options for Plan" }), { detail: 1 });
    fireEvent.pointerLeave(wrap, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.pointerEnter(wrap, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.pointerLeave(wrap, { pointerType: "mouse" });
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps the hover preview only when the display menu closes over the chip", async () => {
    apiMock.mockResolvedValue(result("Hover excerpt"));
    renderMenu();
    const wrap = screen.getByRole("button", { name: "@Plan" }).parentElement!;
    const matches = wrap.matches.bind(wrap);
    let pointerOnChip = true;
    vi.spyOn(wrap, "matches").mockImplementation((selector) =>
      selector === ":hover" ? pointerOnChip : matches(selector),
    );
    await act(async () => fireEvent.pointerEnter(wrap, { pointerType: "mouse" }));
    expect(screen.getByRole("tooltip")).toHaveTextContent("Hover excerpt");

    const trigger = screen.getByRole("button", { name: "Display options for Plan" });
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.click(trigger, { detail: 1 });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.getByRole("tooltip")).toHaveTextContent("Hover excerpt");

    fireEvent.click(trigger, { detail: 1 });
    pointerOnChip = false;
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Display as card" }));
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });

  it("keeps user mentions as plain chips", () => {
    render(
      <MentionChip entityType="user" entityId="user-2" label="Ada" contentRef={() => {}} onDisplayChange={vi.fn()} />,
    );
    expect(screen.getByText("@Ada")).toHaveClass("mention-user");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
