// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Page } from "../shared/types";
import { api } from "./api";
import { invalidateAllPagePreviews, MentionChip, PAGE_NAVIGATE_EVENT } from "./mentions";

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

afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
  invalidateAllPagePreviews();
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
    expect(api).toHaveBeenCalledWith("/api/pages/page-2/preview");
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

  it("switches between mention and card from the display menu", () => {
    const change = vi.fn();
    render(
      <MentionChip
        entityType="page"
        entityId="page-2"
        label="Plan"
        display="inline"
        contentRef={() => {}}
        onDisplayChange={change}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Display options for Plan" }));
    expect(screen.getByRole("menuitemradio", { name: "Display as mention" })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Display as mention" }));
    expect(change).not.toHaveBeenCalled();
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Display options for Plan" }));
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Display options for Plan" }));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "Display as card" }));
    expect(change).toHaveBeenCalledWith("card");
  });

  it("closes the display menu shortly after the pointer leaves", () => {
    vi.useFakeTimers();
    vi.mocked(api).mockReturnValue(new Promise(() => {}));
    render(
      <MentionChip entityType="page" entityId="page-2" label="Plan" contentRef={() => {}} onDisplayChange={vi.fn()} />,
    );
    const wrap = screen.getByRole("button", { name: "@Plan" }).parentElement!;
    fireEvent.click(screen.getByRole("button", { name: "Display options for Plan" }));
    fireEvent.mouseLeave(wrap);
    act(() => {
      vi.advanceTimersByTime(100);
    });
    fireEvent.mouseEnter(wrap);
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseLeave(wrap);
    act(() => {
      vi.advanceTimersByTime(150);
    });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps user mentions as plain chips", () => {
    render(
      <MentionChip entityType="user" entityId="user-2" label="Ada" contentRef={() => {}} onDisplayChange={vi.fn()} />,
    );
    expect(screen.getByText("@Ada")).toHaveClass("mention-user");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});
