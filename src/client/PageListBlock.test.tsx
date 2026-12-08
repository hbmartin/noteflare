// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { PageListItem } from "../shared/page-lists";
import type { ClientMemberContext } from "../shared/types";
import { api } from "./api";
import { EditorFeatureContext } from "./editor-feature-context";
import { PageListBlock, requestPageListSettings } from "./PageListBlock";

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  api: vi.fn(),
}));

const TAG = "0b8f5f4e-55d2-4d8a-9c3c-1f2e3d4c5b6a";
const OTHER = "6f1e2d3c-4b5a-4968-8776-655443322110";
const member = {
  user: { id: "user-1", name: "Owner", email: "owner@example.test" },
  workspace: { id: "workspace-1", name: "Workspace", locationHint: null },
  role: "editor",
} as unknown as ClientMemberContext;
const item: PageListItem = {
  id: "page-2",
  title: "Launch plan",
  icon: "🚀",
  kind: "document",
  spaceId: "space-1",
  spaceName: "General",
  updatedAt: Date.UTC(2026, 10, 3),
  updatedByName: "Ada",
};

function wrapper(onSelectPage = vi.fn()) {
  return ({ children }: { children: ReactNode }) => (
    <EditorFeatureContext.Provider value={{ hostId: "host", member, onSelectPage }}>
      {children}
    </EditorFeatureContext.Provider>
  );
}

function mockApi() {
  vi.mocked(api).mockImplementation(async (path: string) => {
    if (path === "/api/page-lists/query") return { items: [item] };
    if (path === "/api/tags")
      return {
        tags: [
          { id: TAG, name: "Plan" },
          { id: OTHER, name: "Old" },
        ],
      };
    throw new Error(`Unexpected ${path}`);
  });
}

afterEach(() => {
  cleanup();
  vi.mocked(api).mockReset();
});

describe("PageListBlock", () => {
  it("lists pages from the reader's own query and opens them", async () => {
    mockApi();
    const onSelectPage = vi.fn();
    render(<PageListBlock id="list-1" props={{ mode: "recent", showSpace: true }} editable={false} save={vi.fn()} />, {
      wrapper: wrapper(onSelectPage),
    });
    fireEvent.click(await screen.findByRole("button", { name: /Launch plan/ }));
    expect(onSelectPage).toHaveBeenCalledWith("page-2");
    expect(screen.getByText(/General ·/)).toBeInTheDocument();
    expect(screen.getByText(/· Ada/)).toBeInTheDocument();
    expect(api).toHaveBeenCalledWith(
      "/api/page-lists/query",
      expect.objectContaining({ method: "POST", body: expect.stringContaining('"pageId":"host"') }),
    );
    expect(screen.queryByRole("button", { name: "Settings" })).not.toBeInTheDocument();
  });

  it("queries nothing until tags are chosen or when settings can't be read", () => {
    mockApi();
    const { unmount } = render(
      <PageListBlock id="list-2" props={{ mode: "tags", tagIds: "[]" }} editable={false} save={vi.fn()} />,
      { wrapper: wrapper() },
    );
    expect(screen.getByText("No tags chosen yet.")).toBeInTheDocument();
    unmount();
    render(<PageListBlock id="list-3" props={{ mode: "everything" }} editable={false} save={vi.fn()} />, {
      wrapper: wrapper(),
    });
    expect(screen.getByText("This list's settings can't be read, so it shows no pages.")).toBeInTheDocument();
    expect(api).not.toHaveBeenCalled();
  });

  it("opens settings after insertion and saves only the settings that changed", async () => {
    mockApi();
    const save = vi.fn();
    requestPageListSettings("list-4");
    render(
      <PageListBlock
        id="list-4"
        props={{ mode: "recent", heading: "Team", excludeTagIds: JSON.stringify([OTHER]) }}
        editable
        save={save}
      />,
      { wrapper: wrapper() },
    );
    fireEvent.change(await screen.findByRole("combobox", { name: "Filter by Plan" }), {
      target: { value: "include" },
    });
    fireEvent.click(screen.getByRole("radio", { name: "Pages with chosen tags" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save).toHaveBeenCalledWith({ mode: "tags", tagIds: JSON.stringify([TAG]) });
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument());
  });

  it("requires a tag for tag lists and replaces unreadable settings whole", async () => {
    mockApi();
    const save = vi.fn();
    render(<PageListBlock id="list-5" props={{ limit: 500 }} editable save={save} />, { wrapper: wrapper() });
    fireEvent.click(screen.getByRole("button", { name: "Settings" }));
    fireEvent.click(screen.getByRole("radio", { name: "Pages with chosen tags" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Choose at least one tag to include.");
    fireEvent.click(screen.getByRole("radio", { name: "Recently updated pages" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(save).toHaveBeenCalledWith({
      mode: "recent",
      tagIds: "[]",
      excludeTagIds: "[]",
      match: "any",
      scope: "space",
      sort: "updated",
      limit: 10,
      heading: "",
      showSpace: false,
    });
  });
});
