// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Job, Page } from "../shared/types";
import { api, ApiClientError } from "./api";
import { DuplicateDialog } from "./DuplicateDialog";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  api: vi.fn(),
}));

const page: Page = {
  id: "page-1",
  workspaceId: "workspace-1",
  spaceId: "space-1",
  parentId: null,
  kind: "document",
  position: "a0",
  title: "Project brief",
  icon: null,
  revision: 1,
  contentEpoch: 1,
  isTemplate: false,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

const job: Job = {
  id: "job-1",
  workspaceId: page.workspaceId,
  spaceId: page.spaceId,
  type: "template_clone",
  duplicate: true,
  status: "queued",
  progress: { current: 0, total: 0, label: "" },
  warnings: [],
  result: null,
  error: null,
  hasDownload: false,
  cleanupPending: false,
  expiresAt: null,
  createdAt: 1,
  updatedAt: 1,
};

afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});

describe("DuplicateDialog", () => {
  it("queues a duplicate with comments only when asked", async () => {
    vi.mocked(api).mockResolvedValue({ job });
    const onQueued = vi.fn();
    render(<DuplicateDialog page={page} onClose={vi.fn()} onQueued={onQueued} />);
    expect(screen.getByRole("heading", { name: "Duplicate “Project brief”" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("checkbox", { name: /Include comments/ }));
    fireEvent.click(screen.getByRole("button", { name: "Duplicate" }));
    await waitFor(() => expect(onQueued).toHaveBeenCalledWith(job));
    expect(api).toHaveBeenCalledWith("/api/pages/page-1/duplicate", {
      method: "POST",
      body: JSON.stringify({ includeComments: true }),
    });
  });

  it("omits the comment option for tables and reports failures", async () => {
    vi.mocked(api).mockRejectedValue(
      new ApiClientError(409, "relation_format_required", "This table contains relations."),
    );
    const onClose = vi.fn();
    render(<DuplicateDialog page={{ ...page, kind: "table" }} onClose={onClose} onQueued={vi.fn()} />);
    expect(screen.queryByRole("checkbox", { name: /Include comments/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Duplicate" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("This table contains relations.");
    expect(api).toHaveBeenCalledWith("/api/pages/page-1/duplicate", {
      method: "POST",
      body: JSON.stringify({ includeComments: false }),
    });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });
});
