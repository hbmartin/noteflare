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
  expect(callbacks.onPageChanged).toHaveBeenCalledWith(expect.objectContaining({ contentEpoch: 2 }));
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
  expect(onPageChanged).toHaveBeenCalledWith(unlocked);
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
  };
}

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

it("keeps a conflicting title draft and saves it against the latest revision after review", async () => {
  const latest = { ...page, revision: 4, title: "Renamed elsewhere" };
  const { title } = await showCanvas(page);
  vi.mocked(fetch).mockImplementation(async (input, init) => {
    if (init?.method === "PATCH") {
      const body = JSON.parse(String(init.body)) as { revision: number };
      return body.revision === latest.revision
        ? Response.json({ page: { ...latest, revision: 5, title: "Mine" } })
        : Response.json({ error: { code: "revision_conflict", message: "Page changed." } }, { status: 409 });
    }
    return String(input).endsWith(`/api/pages/${page.id}`)
      ? Response.json({ page: latest })
      : Response.json({ threads: [] });
  });
  fireEvent.change(title, { target: { value: "Mine" } });
  await act(async () => fireEvent.blur(title));
  expect(title).toHaveValue("Mine");
  expect(screen.getByText("Page metadata changed. Your title was kept; review it and try again.")).toBeVisible();

  await act(async () => fireEvent.blur(title));
  const saves = vi
    .mocked(fetch)
    .mock.calls.filter(([, init]) => init?.method === "PATCH")
    .map(([, init]) => JSON.parse(String(init?.body)) as { revision: number });
  expect(saves.map((save) => save.revision)).toEqual([1, 4]);
});
