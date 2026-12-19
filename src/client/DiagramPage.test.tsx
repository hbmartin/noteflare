import { DiagramRestoreOwner } from "./diagram-restore-owner";
// @vitest-environment jsdom
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { DiagramPage } from "./DiagramPage";
import { onApiUnauthorized } from "./api";
import { setRealtimeAccessAccount } from "./realtime-access-status";
import type { Page, ClientMemberContext } from "../shared/types";
import { createNetworkCollaboration } from "./collaboration";
vi.mock("./collaboration", async (original) => ({
  ...(await original<typeof import("./collaboration")>()),
  createNetworkCollaboration: vi.fn(),
}));
const page = {
  id: "diagram",
  parentId: null,
  position: "a0",
  icon: null,
  createdAt: 1,
  updatedAt: 1,
  workspaceId: "wiki",
  spaceId: "space",
  contentEpoch: 1,
  revision: 1,
  title: "Diagram",
  kind: "diagram",
  archivedAt: null,
} as Page;
const member = {
  role: "owner",
  user: { id: "owner", name: "Owner" },
  workspace: { id: "wiki" },
  features: {},
} as ClientMemberContext;
function bundle(onStatus: (state: "connected" | "offline") => void) {
  const events = new Map<string, Set<(value: any) => void>>();
  const emit = (key: string, value: any) => events.get(key)?.forEach((callback) => callback(value));
  const result = {
    doc: new Y.Doc(),
    ready: new Promise<void>(() => {}),
    synced: true,
    hasUnsyncedChanges: false,
    provider: {
      on: (key: string, callback: (value: any) => void) => {
        const set = events.get(key) ?? new Set();
        set.add(callback);
        events.set(key, set);
      },
      off: (key: string, callback: (value: any) => void) => events.get(key)?.delete(callback),
    },
    suspend: vi.fn(() => onStatus("offline")),
    resume: vi.fn(async () => {
      onStatus("connected");
      emit("sync", true);
    }),
    destroy: vi.fn(),
    emit,
    events,
  };
  return result;
}
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(1);
  setRealtimeAccessAccount("owner\0wiki");
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input) =>
      String(input).endsWith("/comments?revision=0") ? Response.json({ threads: [] }) : Response.json({ page }),
    ),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRealtimeAccessAccount("");
});
function show() {
  const next = bundle(() => {});
  vi.mocked(createNetworkCollaboration).mockReturnValue(
    next as unknown as ReturnType<typeof createNetworkCollaboration>,
  );
  const callbacks = {
    onPageChanged: vi.fn(),
    onPageUnavailable: vi.fn(),
    onAccessDenied: vi.fn(),
    onSelectPage: vi.fn(),
  };
  const props = { restoreOwner: new DiagramRestoreOwner(), page, member, backlinksRevision: 0, ...callbacks };
  const view = render(<DiagramPage {...props} />);
  return { next, callbacks, view, props };
}
it("passes semantic capability to Related pages without refreshing it on workspace events", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input) =>
      String(input).endsWith("/related")
        ? Response.json({ related: [], retrievalStatus: "available" })
        : String(input).endsWith("/backlinks")
          ? Response.json({ backlinks: [] })
          : Response.json({ page, threads: [] }),
    ),
  );
  const { view, props } = show();
  view.rerender(
    <DiagramPage {...props} member={{ ...member, features: { expandedEmbeds: false, semanticSearch: true } }} />,
  );
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Backlinks" })));
  expect(screen.getByRole("button", { name: "Refresh related pages" })).toBeInTheDocument();
  const requests = () => vi.mocked(fetch).mock.calls.filter(([input]) => String(input).endsWith("/related"));
  expect(requests()).toHaveLength(1);
  await act(async () =>
    view.rerender(
      <DiagramPage
        {...props}
        member={{ ...member, features: { expandedEmbeds: false, semanticSearch: true } }}
        backlinksRevision={1}
      />,
    ),
  );
  expect(requests()).toHaveLength(1);
});
it("wires successful sync into retry reset and removes all listeners on cleanup", async () => {
  const { next, view } = show();
  for (let index = 0; index < 6; index++) {
    await act(async () => {
      next.emit("connection-close", new CloseEvent("close", { code: 4403 }));
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(next.resume).toHaveBeenCalledTimes(index + 1);
  }
  await act(async () => view.unmount());
  expect([...next.events.values()].every((set) => set.size === 0)).toBe(true);
});
it("resumes after the shared ready auth result without another security status check", async () => {
  let finish!: (result: "ready") => void;
  const stop = onApiUnauthorized(
    () =>
      new Promise<"ready">((resolve) => {
        finish = resolve;
      }),
  );
  const { next, callbacks } = show();
  let denied = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      if (!denied) {
        denied = true;
        return Response.json({ error: { code: "challenge_required", message: "Verify" } }, { status: 401 });
      }
      return Response.json({ page });
    }),
  );
  try {
    await act(async () => {
      next.emit("connection-close", new CloseEvent("close", { code: 4403 }));
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(next.resume).not.toHaveBeenCalled();
    await act(async () => {
      finish("ready");
      await vi.advanceTimersByTimeAsync(3000);
    });
    expect(next.resume).toHaveBeenCalledOnce();
    expect(callbacks.onAccessDenied).not.toHaveBeenCalled();
    expect(callbacks.onPageUnavailable).not.toHaveBeenCalled();
    expect(vi.mocked(fetch).mock.calls.some(([path]) => String(path).includes("security/status"))).toBe(false);
  } finally {
    stop();
  }
});
it("separates restore warnings from schema upgrades across the actual keyed remount", async () => {
  const { next, callbacks, view, props } = show();
  next.hasUnsyncedChanges = true;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ page: { ...page, contentEpoch: 2 } })),
  );
  await act(async () => {
    next.emit("connection-close", new CloseEvent("close", { code: 4410 }));
    await vi.advanceTimersByTimeAsync(10);
  });
  expect(screen.getByText(/cannot be merged/)).toBeVisible();
  expect(screen.queryByText(/Reload to edit linked page cards/)).toBeNull();
  expect(callbacks.onPageChanged).toHaveBeenCalledWith(
    expect.objectContaining({ contentEpoch: 2 }),
    expect.any(Number),
  );
  const fresh = bundle(() => {});
  vi.mocked(createNetworkCollaboration).mockReturnValue(
    fresh as unknown as ReturnType<typeof createNetworkCollaboration>,
  );
  await act(async () => view.rerender(<DiagramPage key="diagram:2" {...props} page={{ ...page, contentEpoch: 2 }} />));
  expect(screen.getByText(/local edits were not merged/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Dismiss restore notice" }));
  expect(screen.queryByText(/local edits were not merged/)).toBeNull();
  await act(async () => fresh.emit("custom-message", JSON.stringify({ type: "document-schema-upgrade" })));
  expect(screen.getByText(/Reload to edit linked page cards/)).toBeVisible();
});

it("shows the restore notice when a workspace event remounts before the close response", async () => {
  const { next, view, props } = show();
  next.hasUnsyncedChanges = true;
  const fresh = bundle(() => {});
  vi.mocked(createNetworkCollaboration).mockReturnValue(
    fresh as unknown as ReturnType<typeof createNetworkCollaboration>,
  );
  await act(async () => {
    props.restoreOwner.observe([{ ...page, contentEpoch: 2 }]);
    view.rerender(<DiagramPage key="event-first:2" {...props} page={{ ...page, contentEpoch: 2 }} />);
  });
  expect(next.destroy).toHaveBeenCalledOnce();
  expect(screen.getByText(/local edits were not merged/)).toBeVisible();
  expect(screen.queryByText(/Reload to edit linked page cards/)).toBeNull();
});

it("reloads the page when its room reports an unlock the page tree has not caught up with", async () => {
  const unlocked = { ...page, revision: 2, lock: null };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input) =>
      String(input).endsWith(`/api/pages/${page.id}`)
        ? Response.json({ page: unlocked })
        : Response.json({ threads: [] }),
    ),
  );
  const next = bundle(() => {});
  vi.mocked(createNetworkCollaboration).mockReturnValue(
    next as unknown as ReturnType<typeof createNetworkCollaboration>,
  );
  const onPageChanged = vi.fn();
  render(
    <DiagramPage
      restoreOwner={new DiagramRestoreOwner()}
      page={{ ...page, lock: { at: 1, by: "owner" } }}
      member={member}
      backlinksRevision={0}
      onPageChanged={onPageChanged}
      onPageUnavailable={vi.fn()}
      onAccessDenied={vi.fn()}
      onSelectPage={vi.fn()}
    />,
  );
  await act(async () =>
    next.emit("custom-message", JSON.stringify({ type: "page-lock", locked: false, revision: unlocked.revision })),
  );
  expect(onPageChanged).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1_000));
  expect(onPageChanged).toHaveBeenCalledWith(unlocked, expect.any(Number));
});

/** Shows a diagram whose canvas renders and connects, and returns a way to send room messages and new metadata. */
async function showCanvas(initial: Page) {
  // The canvas renders once the bundle is ready, so it needs a layout observer and presence.
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  const base = bundle(() => {});
  const next = {
    ...base,
    ready: Promise.resolve(),
    provider: {
      ...base.provider,
      awareness: { clientID: 1, getStates: () => new Map(), setLocalStateField: vi.fn(), on: vi.fn(), off: vi.fn() },
    },
  };
  let reportStatus: (state: "offline" | "connecting" | "connected") => void = () => {};
  vi.mocked(createNetworkCollaboration).mockImplementation((_pageId, _epoch, onStatus) => {
    reportStatus = onStatus;
    return next as unknown as ReturnType<typeof createNetworkCollaboration>;
  });
  const props = {
    restoreOwner: new DiagramRestoreOwner(),
    member,
    backlinksRevision: 0,
    onPageChanged: vi.fn(),
    onPageUnavailable: vi.fn(),
    onAccessDenied: vi.fn(),
    onSelectPage: vi.fn(),
  };
  const view = render(<DiagramPage {...props} page={initial} />);
  await act(async () => reportStatus("connected"));
  return {
    title: screen.getByRole("textbox", { name: "Page title" }),
    process: screen.getByRole("button", { name: /Process/ }),
    notice: (locked: boolean, revision: number) =>
      act(async () => next.emit("custom-message", JSON.stringify({ type: "page-lock", locked, revision }))),
    metadata: (current: Page) => view.rerender(<DiagramPage {...props} page={current} />),
    onPageChanged: props.onPageChanged,
    unmount: () => view.unmount(),
  };
}

/** The title saves the diagram page has sent, oldest first. */
const titleSaves = () =>
  vi
    .mocked(fetch)
    .mock.calls.filter(([, init]) => init?.method === "PATCH")
    .map(([, init]) => JSON.parse(String(init?.body)) as { title: string; revision: number });

/** Answers title saves with `save`, page reloads with `reload`, and anything else with no comments. */
function answerTitleRequests(
  save: (body: { revision: number; title: string }) => Response,
  reload: () => Promise<Response>,
) {
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (init?.method === "PATCH") return save(JSON.parse(String(init.body)) as { revision: number; title: string });
    return String(input).endsWith(`/api/pages/${page.id}`) ? reload() : Response.json({ threads: [] });
  });
}

const refused = (code: "stale_revision" | "page_locked", message: string) =>
  Response.json({ error: { code, message } }, { status: 409 });

it("lets the canvas follow the room's unlock at once but keeps the title read-only until page metadata does", async () => {
  const unlocked = { ...page, revision: 2, lock: null };
  const { title, process, notice, metadata } = await showCanvas({ ...page, lock: { at: 1, by: "owner" } } as Page);
  expect(title).toHaveAttribute("readonly");
  expect(process).toBeDisabled();

  await notice(false, unlocked.revision);
  expect(process).toBeEnabled();
  // A draft typed now would be keyed to the locked revision and lost when the unlock's revision arrives.
  expect(title).toHaveAttribute("readonly");

  metadata(unlocked);
  expect(title).not.toHaveAttribute("readonly");
  fireEvent.change(title, { target: { value: "Renamed after the unlock" } });
  expect(title).toHaveValue("Renamed after the unlock");
});

it("keeps a title draft through metadata changes and saves it against the revision it started from", async () => {
  const { title, notice, metadata } = await showCanvas(page);
  fireEvent.change(title, { target: { value: "Unsaved title" } });
  // Someone else changes the icon, and the room announces a lock and an unlock that metadata missed. The reloaded
  // metadata moves on to revision 3 with the old title.
  await notice(true, 2);
  await notice(false, 3);
  metadata({ ...page, revision: 3, icon: "🧭" });
  expect(title).toHaveValue("Unsaved title");
  expect(title).not.toHaveAttribute("readonly");

  vi.mocked(fetch).mockClear();
  await act(async () => fireEvent.blur(title));
  const save = vi.mocked(fetch).mock.calls.find(([, init]) => init?.method === "PATCH");
  expect(JSON.parse(String(save?.[1]?.body))).toEqual({ title: "Unsaved title", revision: 1 });
});

it("shows the saved title after a conflicting change and saves the refused title only when asked", async () => {
  const latest = { ...page, revision: 4, title: "Renamed elsewhere" };
  const { title, metadata, onPageChanged } = await showCanvas(page);
  answerTitleRequests(
    (body) =>
      body.revision === latest.revision
        ? Response.json({ page: { ...latest, revision: 5, title: body.title } })
        : refused("stale_revision", "The page metadata changed. Reload and try again."),
    async () => Response.json({ page: latest }),
  );
  fireEvent.change(title, { target: { value: "Mine" } });
  await act(async () => fireEvent.blur(title));
  expect(onPageChanged).toHaveBeenLastCalledWith(latest, expect.any(Number));
  metadata(latest);
  expect(title).toHaveValue("Renamed elsewhere");
  expect(screen.getByText(/The page changed before your title “Mine” was saved/)).toBeVisible();

  // Focusing the field, say to copy the saved title, and leaving it saves nothing.
  await act(async () => {
    fireEvent.focus(title);
    fireEvent.blur(title);
  });
  expect(titleSaves()).toEqual([{ title: "Mine", revision: 1 }]);

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save my title" })));
  expect(titleSaves()).toEqual([
    { title: "Mine", revision: 1 },
    { title: "Mine", revision: 4 },
  ]);
  expect(screen.queryByText(/The page changed before/)).not.toBeInTheDocument();
});

it("keeps a title refused by a lock, with guidance, until the page is unlocked", async () => {
  const locked = { ...page, revision: 2, lock: { at: 1, by: "owner" } };
  const { title, metadata } = await showCanvas(page);
  answerTitleRequests(
    () => refused("page_locked", "This page is locked. Unlock it to edit."),
    async () => Response.json({ page: locked }),
  );
  fireEvent.change(title, { target: { value: "Mine" } });
  await act(async () => fireEvent.blur(title));
  metadata(locked);
  expect(title).toHaveValue("Diagram");
  expect(
    screen.getByText(/The page was locked before your title “Mine” was saved\. Save it once the page is unlocked\./),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Save my title" })).toBeDisabled();

  metadata({ ...page, revision: 3 });
  expect(screen.getByRole("button", { name: "Save my title" })).toBeEnabled();
  fireEvent.click(screen.getByRole("button", { name: "Keep the saved title" }));
  expect(screen.queryByText(/The page was locked before/)).not.toBeInTheDocument();
  expect(titleSaves()).toEqual([{ title: "Mine", revision: 1 }]);
});

it("waits for the saved metadata before offering to save a title the lock refused", async () => {
  const locked = { ...page, revision: 2, lock: { at: 1, by: "owner" } };
  let answer: (response: Response) => void = () => {};
  const { title, metadata } = await showCanvas(page);
  answerTitleRequests(
    () => refused("page_locked", "This page is locked. Unlock it to edit."),
    () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      }),
  );
  fireEvent.change(title, { target: { value: "Mine" } });
  await act(async () => fireEvent.blur(title));
  // Metadata here still says unlocked, and no room notice has arrived, but the server has just refused the save.
  expect(screen.getByRole("button", { name: "Save my title" })).toBeDisabled();
  fireEvent.click(screen.getByRole("button", { name: "Save my title" }));
  expect(titleSaves()).toHaveLength(1);

  await act(async () => answer(Response.json({ page: locked })));
  metadata(locked);
  expect(screen.getByRole("button", { name: "Save my title" })).toBeDisabled();
  metadata({ ...page, revision: 3 });
  expect(screen.getByRole("button", { name: "Save my title" })).toBeEnabled();
});

it("drops a refused title's metadata reload once the diagram closes", async () => {
  let answer: (response: Response) => void = () => {};
  const { title, onPageChanged, unmount } = await showCanvas(page);
  answerTitleRequests(
    () => refused("stale_revision", "The page metadata changed. Reload and try again."),
    () =>
      new Promise<Response>((resolve) => {
        answer = resolve;
      }),
  );
  fireEvent.change(title, { target: { value: "Mine" } });
  await act(async () => fireEvent.blur(title));
  // The diagram is archived and closes before the reload answers with metadata from before the archive.
  unmount();
  await act(async () => answer(Response.json({ page: { ...page, revision: 4 } })));
  expect(onPageChanged).not.toHaveBeenCalled();
});
