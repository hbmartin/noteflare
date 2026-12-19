// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useMemo, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Page } from "../shared/types";
import type { ClientMemberContext } from "../shared/types";
import { ApiClientError } from "./api";
import { createCollaboration, OfflineStorageTimeoutError } from "./collaboration";
import { EditorPage } from "./EditorPage";
import { EditorUploads } from "./editor-uploads";
import type { WritingLaunchRequest } from "./writing-target";
import * as Y from "yjs";
import { UnsupportedCodeContentError } from "y-prosemirror";

const mocks = vi.hoisted(() => {
  const handlers = new Map<string, (value: unknown) => void>();
  const provider = {
    connect: vi.fn(),
    disconnect: vi.fn(),
    destroy: vi.fn(),
    off: vi.fn(),
    on: vi.fn((event: string, handler: (value: never) => void) => {
      handlers.set(event, handler as (value: unknown) => void);
    }),
    awareness: { setLocalState: vi.fn() },
    synced: true,
    sendMessage: vi.fn(),
  };
  return {
    api: vi.fn(),
    destroy: vi.fn(),
    stop: vi.fn(),
    storeUpdate: vi.fn(),
    handlers,
    provider,
    ready: Promise.resolve() as Promise<void>,
    lateReady: Promise.resolve() as Promise<void>,
    slashItems: null as null | ((query: string) => Promise<Array<{ title: string; onItemClick: () => void }>>),
    emojiItems: null as null | ((query: string) => Promise<Array<{ id: string; onItemClick: () => void }>>),
    emojiPicked: vi.fn(),
    unsynced: false,
    writingPanel: vi.fn(),
    editorCreated: vi.fn(),
    documents: [] as Array<import("yjs").Doc>,
    realDocument: false,
    connectionStatus: null as null | ((status: "offline" | "connecting" | "connected") => void),
  };
});

vi.mock("./api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./api")>()),
  api: mocks.api,
}));

vi.mock("./collaboration", async () => ({
  OFFLINE_COPY_MISSING_MESSAGE: "This offline document copy is no longer on this device.",
  OfflineStorageTimeoutError: class MockOfflineStorageTimeoutError extends Error {
    constructor() {
      super("Offline document storage did not finish loading.");
    }
  },
  createCollaboration: vi.fn(
    (
      _workspace: string,
      _page: string,
      _epoch: number,
      onStatus: (status: "offline" | "connecting" | "connected") => void,
    ) => {
      mocks.connectionStatus = onStatus;
      queueMicrotask(() => onStatus("connected"));
      return {
        doc: (() => {
          const doc = new Y.Doc();
          mocks.documents.push(doc);
          return mocks.realDocument
            ? doc
            : {
                getMap: vi.fn(() => new Map()),
                getXmlFragment: vi.fn((name: string) => doc.getXmlFragment(name)),
                on: vi.fn(),
                off: vi.fn(),
              };
        })(),
        provider: mocks.provider,
        indexeddb: { _storeUpdate: mocks.storeUpdate, db: null, _dbsize: 0 },
        ready: mocks.ready,
        lateReady: mocks.lateReady,
        get hasUnsyncedChanges() {
          return mocks.unsynced;
        },
        destroy: mocks.destroy,
        suspend: () => mocks.provider.disconnect(),
        resume: () => mocks.provider.connect(),
        stop: mocks.stop,
      };
    },
  ),
  loadOfflineCopy: vi.fn(),
  userColor: vi.fn(() => "#2563eb"),
}));

vi.mock("@blocknote/core/comments", () => ({
  CommentsExtension: vi.fn(() => ({})),
  DefaultThreadStoreAuth: class {},
  ThreadStoreAuth: class {},
  ThreadStore: class {
    auth: unknown;
    constructor(auth: unknown) {
      this.auth = auth;
    }
  },
}));

vi.mock("@blocknote/core/yjs", () => ({
  withCollaboration: vi.fn((options) => options),
  YjsThreadStore: class {},
}));

vi.mock("@blocknote/mantine", () => ({
  BlockNoteView: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

vi.mock("./CommentDrafts", async () => {
  const { createContext } = await import("react");
  return {
    CommentDraftContext: createContext(null),
    DraftCommentsControllers: () => null,
    DraftThreadsSidebar: () => <div data-testid="thread-sidebar" />,
  };
});
vi.mock("./comment-quick-reactions", () => ({
  QuickReactions: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@blocknote/react", () => ({
  SideMenuController: () => null,
  getDefaultReactSlashMenuItems: () => [],
  getDefaultReactEmojiPickerItems: async () =>
    ["😀", "😄", "😁"].map((id) => ({ id, onItemClick: () => mocks.emojiPicked(id) })),
  GridSuggestionMenuController: ({ getItems }: { getItems: typeof mocks.emojiItems }) => {
    mocks.emojiItems = getItems;
    return null;
  },
  SuggestionMenuController: ({
    getItems,
    triggerCharacter,
  }: {
    getItems: typeof mocks.slashItems;
    triggerCharacter: string;
  }) => {
    if (triggerCharacter === "/") mocks.slashItems = getItems;
    return null;
  },
  ThreadsSidebar: () => <div data-testid="thread-sidebar" />,
  FloatingComposerController: () => null,
  FloatingThreadController: () => null,
  FormattingToolbarController: () => null,
  FormattingToolbar: () => null,
  getFormattingToolbarItems: () => [],
  useCreateBlockNote: (_options: unknown, [bundle, pageId]: [unknown, string]) =>
    useMemo(() => {
      mocks.editorCreated(bundle, pageId);
      return {
        document: [{ id: "paragraph", type: "paragraph", content: "Snapshot document" }],
        insertInlineContent: vi.fn(),
        prosemirrorState: { doc: {}, selection: { from: 0, to: 0 } },
      };
    }, [bundle, pageId]),
}));

vi.mock("./writing-target", async (original) => ({
  ...(await original<typeof import("./writing-target")>()),
  captureWritingTarget: () => ({ kind: "page", epoch: 1, blocks: [], fromOffset: 0, toOffset: 0, text: "" }),
}));
vi.mock("./WritingPanel", () => ({
  WritingPanel: (props: { launchRequest?: WritingLaunchRequest }) => {
    mocks.writingPanel(props);
    return <div data-testid="writing-panel" />;
  },
}));

vi.mock("./BacklinksPanel", () => ({ BacklinksPanel: () => null }));
vi.mock("./editor-blocks", async () => ({
  editorBlockFactories: [],
  EmbedFeatureContext: (await import("react")).createContext(false),
  safeBookmarkUrl: (value: string) => value,
}));
vi.mock("./mentions", () => ({ notesSchema: {}, notesCommentSchema: {} }));
vi.mock("./editor-feature-blocks", () => ({ tabsExtension: {}, footnotesExtension: {}, insertFootnote: vi.fn() }));
vi.mock("./deferred-syntax", () => ({ deferredSyntaxExtension: () => ({}) }));
vi.mock("./find-replace", () => ({ findReplaceExtension: {}, FindReplace: () => null }));
vi.mock("./Presentation", () => ({
  Presentation: ({ title }: { title: string }) => <div data-testid="presentation-snapshot">{title}</div>,
}));

const page: Page = {
  id: "page-1",
  workspaceId: "workspace-1",
  spaceId: "workspace-1-general",
  parentId: null,
  kind: "document",
  position: "a0",
  title: "Page",
  icon: null,
  revision: 1,
  contentEpoch: 1,
  isTemplate: false,
  archivedAt: null,
  createdAt: 1,
  updatedAt: 1,
};

const member: ClientMemberContext = {
  user: { id: "user-1", name: "Owner", email: "owner@example.test" },
  workspace: { id: "workspace-1", name: "Workspace", locationHint: null },
  role: "owner",
};

const storedValues = new Map<string, string>();
const storage = {
  clear: () => storedValues.clear(),
  getItem: (key: string) => storedValues.get(key) ?? null,
  removeItem: (key: string) => storedValues.delete(key),
  setItem: (key: string, value: string) => storedValues.set(key, value),
};

async function advanceRetry(milliseconds: number) {
  await act(async () => {
    vi.advanceTimersByTime(milliseconds);
    await Promise.resolve();
  });
}

describe("EditorPage close reconciliation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(Math, "random").mockReturnValue(1);
    mocks.api.mockReset();
    vi.mocked(createCollaboration).mockClear();
    mocks.destroy.mockReset();
    mocks.handlers.clear();
    mocks.provider.connect.mockReset();
    mocks.provider.disconnect.mockReset();
    mocks.provider.on.mockClear();
    mocks.provider.synced = true;
    mocks.connectionStatus = null;
    mocks.ready = Promise.resolve();
    mocks.lateReady = Promise.resolve();
    mocks.slashItems = null;
    mocks.emojiItems = null;
    mocks.emojiPicked.mockClear();
    mocks.unsynced = false;
    mocks.writingPanel.mockClear();
    mocks.editorCreated.mockClear();
    mocks.realDocument = false;
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: storage });
    localStorage.clear();
  });
  it("pauses document and title editing until authoritative synchronization completes", async () => {
    mocks.provider.synced = false;
    mocks.api.mockResolvedValue({ page });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    expect(screen.getByRole("textbox", { name: "Page title" })).toHaveAttribute("readonly");
    await act(async () => {
      mocks.handlers.get("sync")?.(true);
    });
    expect(screen.getByRole("textbox", { name: "Page title" })).not.toHaveAttribute("readonly");
    await act(async () => {
      mocks.connectionStatus?.("offline");
    });
    expect(screen.getByRole("textbox", { name: "Page title" })).toHaveAttribute("readonly");
    expect(screen.getByText("Reading cached copy · connect to edit")).toBeInTheDocument();
  });

  it("follows the room's page lock without reconnecting", async () => {
    mocks.api.mockResolvedValue({ page });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    const title = screen.getByRole("textbox", { name: "Page title" });
    expect(title).not.toHaveAttribute("readonly");
    const customMessage = mocks.handlers.get("custom-message")!;
    await act(async () => customMessage(JSON.stringify({ type: "page-lock", locked: true, revision: 2 })));
    expect(title).toHaveAttribute("readonly");
    await act(async () => customMessage(JSON.stringify({ type: "page-lock", locked: "yes", revision: 3 })));
    expect(title).toHaveAttribute("readonly");
    await act(async () => customMessage(JSON.stringify({ type: "page-lock", locked: false, revision: 3 })));
    expect(title).not.toHaveAttribute("readonly");
    expect(mocks.provider.connect).not.toHaveBeenCalled();
  });

  it("follows whichever of the room's lock notice and page metadata is newer, in either order", async () => {
    mocks.api.mockResolvedValue({ page });
    const props = {
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const lockedPage = { ...page, lock: { at: 1, by: "user" }, revision: page.revision + 1 };
    const unlockedPage = { ...page, revision: page.revision + 2 };
    const view = render(<EditorPage {...props} page={page} />);
    await act(async () => Promise.resolve());
    const title = screen.getByRole("textbox", { name: "Page title" });
    const customMessage = mocks.handlers.get("custom-message")!;
    const notice = (locked: boolean, revision?: number) =>
      act(async () => customMessage(JSON.stringify({ type: "page-lock", locked, revision })));

    // The room's notice on connecting arrives, then metadata for a lock the room has not heard about yet.
    await notice(false, page.revision);
    expect(title).not.toHaveAttribute("readonly");
    view.rerender(<EditorPage {...props} page={lockedPage} />);
    expect(title).toHaveAttribute("readonly");
    // A notice that predates the lock, or comes from a room too old to say, arrives after the metadata.
    await notice(false, page.revision);
    expect(title).toHaveAttribute("readonly");
    await notice(false);
    expect(title).toHaveAttribute("readonly");
    await notice(true, lockedPage.revision);
    expect(title).toHaveAttribute("readonly");

    // The room's unlock arrives first and wins, then metadata catches up.
    await notice(false, unlockedPage.revision);
    expect(title).not.toHaveAttribute("readonly");
    view.rerender(<EditorPage {...props} page={unlockedPage} />);
    expect(title).not.toHaveAttribute("readonly");
  });

  it("follows the room's unlock when page metadata still says locked, then reloads the page", async () => {
    const lockedPage = { ...page, lock: { at: 1, by: "user" } };
    const unlocked = { ...page, lock: null, revision: page.revision + 1 };
    mocks.api.mockImplementation(async (path: string) =>
      path === `/api/pages/${page.id}` ? { page: unlocked } : { page: lockedPage },
    );
    const onPageChanged = vi.fn();
    render(
      <EditorPage
        page={lockedPage}
        member={member}
        onPageChanged={onPageChanged}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    const title = screen.getByRole("textbox", { name: "Page title" });
    expect(title).toHaveAttribute("readonly");
    const customMessage = mocks.handlers.get("custom-message")!;
    await act(async () =>
      customMessage(JSON.stringify({ type: "page-lock", locked: false, revision: unlocked.revision })),
    );
    // The member's own role comes back without waiting for the page tree.
    expect(title).not.toHaveAttribute("readonly");
    await vi.waitFor(() => expect(onPageChanged).toHaveBeenCalledWith(unlocked, expect.any(Number)), {
      timeout: 3_000,
    });
  });

  it("preserves a pending upload across an inconclusive lock check until Retry confirms the unlock", async () => {
    const locked = { ...page, lock: { at: 1, by: "user" } };
    const unlocked = { ...page, revision: page.revision + 1 };
    const ready = vi.spyOn(EditorUploads.prototype, "setReady");
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    let signal: AbortSignal | null | undefined;
    let checks = 0;
    mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === `/api/pages/${page.id}/attachments`) {
        signal = init?.signal;
        await pending;
        return { attachment: { id: "attachment", mime: "text/plain" } };
      }
      if (path === `/api/pages/${page.id}` && ++checks === 1) throw new TypeError("Lost metadata reply");
      return { page: unlocked };
    });
    const props = {
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const view = render(<EditorPage {...props} page={locked} />);
    await act(async () => Promise.resolve());
    await advanceRetry(0);
    await act(async () =>
      mocks.handlers.get("custom-message")!(
        JSON.stringify({ type: "page-lock", locked: false, revision: unlocked.revision }),
      ),
    );
    const manager = ready.mock.contexts.at(-1) as EditorUploads;
    const file = new File(["text"], "document.txt", { type: "text/plain" });
    const settled = vi.fn();
    const uploaded = manager.upload(file, "block");
    void uploaded.then(settled);
    await advanceRetry(1_000);
    expect(screen.getByLabelText("Page title")).toHaveAttribute("readonly");
    expect(signal?.aborted).toBe(false);
    await act(async () => finish());
    expect(settled).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await advanceRetry(1_000);
    expect(props.onPageChanged).toHaveBeenCalledWith(unlocked, expect.any(Number));
    view.rerender(<EditorPage {...props} page={unlocked} />);
    expect(await uploaded).toBe("/api/attachments/attachment");
    expect(checks).toBe(2);

    // A confirmed lock still discards the local placeholder.
    mocks.api.mockImplementationOnce(() => new Promise(() => {}));
    const second = manager.upload(file, "second");
    act(() => mocks.handlers.get("custom-message")!(JSON.stringify({ type: "page-lock", locked: true, revision: 3 })));
    expect(await second).toBe("");
  });

  it("preserves pending document changes when a lock read reveals a new epoch", async () => {
    const restored = { ...page, revision: 2, contentEpoch: 2 };
    const onPageChanged = vi.fn();
    mocks.api.mockResolvedValue({ page: restored });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={onPageChanged}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    await advanceRetry(0);
    mocks.unsynced = true;
    act(() => mocks.handlers.get("custom-message")!(JSON.stringify({ type: "page-lock", locked: true, revision: 2 })));
    await advanceRetry(1_000);
    expect(onPageChanged).toHaveBeenCalledWith(restored, expect.any(Number));
    expect(mocks.provider.disconnect).toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem("notes:recovery:user-1:workspace-1:page-1") ?? "null")).toMatchObject([
      { reason: "epoch", epoch: 1 },
    ]);
  });

  it("shows the saved title after a conflicting change and saves the refused title only when asked", async () => {
    const latest = { ...page, revision: page.revision + 3, title: "Renamed elsewhere" };
    const saves: Array<{ title: string; revision: number }> = [];
    mocks.api.mockImplementation(async (path: string, init?: RequestInit) => {
      if (init?.method === "PATCH") {
        const body = JSON.parse(String(init.body)) as { title: string; revision: number };
        saves.push(body);
        if (body.revision !== latest.revision)
          throw new ApiClientError(409, "stale_revision", "The page metadata changed. Reload and try again.");
        return { page: { ...latest, revision: latest.revision + 1, title: body.title } };
      }
      return path === `/api/pages/${page.id}` ? { page: latest } : { page };
    });
    const props = {
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const view = render(<EditorPage {...props} page={page} />);
    await act(async () => Promise.resolve());
    const title = screen.getByRole("textbox", { name: "Page title" });
    fireEvent.change(title, { target: { value: "Mine" } });
    await act(async () => fireEvent.blur(title));
    expect(props.onPageChanged).toHaveBeenLastCalledWith(latest, expect.any(Number));
    view.rerender(<EditorPage {...props} page={latest} />);
    expect(title).toHaveValue("Renamed elsewhere");
    expect(screen.getByText(/The page changed before your title “Mine” was saved/)).toBeVisible();

    await act(async () => {
      fireEvent.focus(title);
      fireEvent.blur(title);
    });
    expect(saves).toEqual([{ title: "Mine", revision: page.revision }]);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Save my title" })));
    expect(saves).toEqual([
      { title: "Mine", revision: page.revision },
      { title: "Mine", revision: latest.revision },
    ]);
    expect(screen.queryByText(/The page changed before/)).not.toBeInTheDocument();
  });

  it("keeps a title explicitly unsaved if the connection drops before blur", async () => {
    mocks.api.mockResolvedValue({ page: { ...page, title: "Mine", revision: 2 } });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    const title = screen.getByLabelText("Page title");
    fireEvent.change(title, { target: { value: "Mine" } });
    act(() => mocks.connectionStatus?.("offline"));
    fireEvent.blur(title);
    expect(title).toHaveValue("Mine");
    expect(screen.getByText(/Title unsaved/)).toBeVisible();
    const save = screen.getByRole("button", { name: "Save title" });
    expect(save).toBeDisabled();
    act(() => mocks.connectionStatus?.("connected"));
    fireEvent.blur(title);
    expect(save).toBeEnabled();
    const saves = () => mocks.api.mock.calls.filter(([, options]) => options?.method === "PATCH");
    expect(saves()).toHaveLength(0);
    await act(async () => fireEvent.click(save));
    expect(saves()).toHaveLength(1);
  });

  it.each(["save", "lookup", "refresh"])(
    "quarantines unsynced body edits if a title %s discovers lost access",
    async (step) => {
      const onPageUnavailable = vi.fn();
      const onAccessDenied = vi.fn();
      const missing = new ApiClientError(404, "page_not_found", "Missing");
      mocks.api.mockImplementation(async (_path: string, init?: RequestInit) => {
        if (init?.method === "PATCH") {
          if (step === "lookup") throw new TypeError("Lost reply");
          if (step === "refresh") throw new ApiClientError(409, "stale_revision", "Refresh");
          throw missing;
        }
        throw new ApiClientError(403, "workspace_forbidden", "Workspace access was removed.");
      });
      render(
        <EditorPage
          page={page}
          member={member}
          onPageChanged={vi.fn()}
          onPageUnavailable={onPageUnavailable}
          onAccessDenied={onAccessDenied}
          onSelectPage={vi.fn()}
          backlinksRevision={0}
        />,
      );
      await act(async () => Promise.resolve());
      const title = screen.getByLabelText("Page title");
      fireEvent.change(title, { target: { value: "Mine" } });
      await act(async () => {
        fireEvent.blur(title);
        mocks.unsynced = true;
      });
      expect(onPageUnavailable).not.toHaveBeenCalled();
      expect(onAccessDenied).not.toHaveBeenCalled();
      expect(mocks.provider.disconnect).toHaveBeenCalled();
      expect(title).toHaveAttribute("readonly");
      expect(screen.getByText(/Current access could not be confirmed/)).toBeVisible();
      expect(JSON.parse(localStorage.getItem("notes:recovery:user-1:workspace-1:page-1") ?? "null")).toMatchObject([
        { reason: "access", epoch: 1 },
      ]);
    },
  );

  it("offers to save a title the lock refused only once metadata reaches the room's unlock", async () => {
    const locked = { ...page, revision: page.revision + 1, lock: { at: 1, by: "user" } };
    const unlocked = { ...page, revision: page.revision + 2, lock: null };
    const saves: Array<{ title: string; revision: number }> = [];
    mocks.api.mockImplementation(async (_path: string, init?: RequestInit) => {
      if (init?.method !== "PATCH") return { page: locked };
      saves.push(JSON.parse(String(init.body)) as { title: string; revision: number });
      throw new ApiClientError(409, "page_locked", "This page is locked. Unlock it to edit.");
    });
    const props = {
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const view = render(<EditorPage {...props} page={page} />);
    await act(async () => Promise.resolve());
    const title = screen.getByRole("textbox", { name: "Page title" });
    fireEvent.change(title, { target: { value: "Mine" } });
    await act(async () => fireEvent.blur(title));
    view.rerender(<EditorPage {...props} page={locked} />);
    expect(screen.getByText(/The page was locked before your title “Mine” was saved/)).toBeVisible();
    const saveMine = () => screen.getByRole("button", { name: "Save my title" });
    expect(saveMine()).toBeDisabled();

    // The room's unlock makes the page writable, but metadata still has the locked revision.
    await act(async () =>
      mocks.handlers.get("custom-message")!(
        JSON.stringify({ type: "page-lock", locked: false, revision: unlocked.revision }),
      ),
    );
    expect(title).not.toHaveAttribute("readonly");
    expect(saveMine()).toBeDisabled();

    view.rerender(<EditorPage {...props} page={unlocked} />);
    expect(saveMine()).toBeEnabled();
    expect(saves).toHaveLength(1);
  });

  it("offers a personal reading mode only while the page is writable", async () => {
    mocks.api.mockResolvedValue({ page });
    const props = {
      page,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const { rerender } = render(<EditorPage {...props} member={member} />);
    await act(async () => Promise.resolve());
    const title = screen.getByRole("textbox", { name: "Page title" });
    expect(title).not.toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: "Read mode" }));
    expect(screen.getByRole("button", { name: "Reading" })).toHaveAttribute("aria-pressed", "true");
    expect(title).toHaveAttribute("readonly");
    fireEvent.click(screen.getByRole("button", { name: "Reading" }));
    expect(title).not.toHaveAttribute("readonly");

    rerender(<EditorPage {...props} member={{ ...member, role: "viewer" }} />);
    expect(screen.queryByRole("button", { name: /^(Read mode|Reading)$/ })).not.toBeInTheDocument();
    expect(title).toHaveAttribute("readonly");
  });

  it("discards a presentation snapshot when source permissions change", async () => {
    mocks.api.mockResolvedValue({ page });
    const props = {
      page,
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const view = render(<EditorPage {...props} />);
    await act(async () => Promise.resolve());
    fireEvent.click(screen.getByRole("button", { name: "Present page" }));
    expect(screen.getByTestId("presentation-snapshot")).toHaveTextContent("Page");
    await act(async () => view.rerender(<EditorPage {...props} page={{ ...page, title: "Renamed source" }} />));
    expect(screen.getByTestId("presentation-snapshot")).toHaveTextContent("Page");
    await act(async () => view.rerender(<EditorPage {...props} member={{ ...member, role: "viewer" }} />));
    expect(screen.queryByTestId("presentation-snapshot")).toBeNull();
  });

  afterEach(() => {
    for (const doc of mocks.documents.splice(0)) doc.destroy();
    vi.useRealTimers();
    vi.restoreAllMocks();
    window.history.replaceState(null, "", "/");
  });

  it.each([false, true])("uses existing recovery controls for unsupported code (received=%s)", async (received) => {
    mocks.realDocument = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    let ready!: () => void;
    mocks.ready = new Promise<void>((resolve) => (ready = resolve));
    mocks.api.mockResolvedValue({ page });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    const doc = mocks.documents.at(-1)!,
      code = new Y.XmlElement("codeBlock"),
      text = new Y.XmlText();
    doc.transact(() => {
      text.insert(0, "preserved");
      code.insert(0, [text]);
      doc.getXmlFragment("document-store").insert(0, [code]);
    }, mocks.provider);
    if (received) await act(async () => ready());
    doc.transact(() => text.insertEmbed(4, { unsupported: "image" }), mocks.provider);
    const bytes = Y.encodeStateAsUpdate(doc);
    await act(async () => {
      if (received) {
        (doc as unknown as { emit: (event: string, args: unknown[]) => void }).emit("unsupported-code-content", [
          new UnsupportedCodeContentError(),
        ]);
      } else ready();
    });
    expect(screen.getByText("This content could not be displayed")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Open version history" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Download recovery copy" })).toBeInTheDocument();
    expect(Y.encodeStateAsUpdate(doc)).toEqual(bytes);
    const creations = mocks.editorCreated.mock.calls.length;
    expect(creations > 0).toBe(received);
    expect(doc["_observers"].get("unsupported-code-content")?.size ?? 0).toBe(0);
    doc.transact(() => text.delete(4, 1), mocks.provider);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Try again" })));
    expect(screen.queryByText("This content could not be displayed")).toBeNull();
    expect(mocks.editorCreated.mock.calls.length).toBeGreaterThan(creations);
  });

  it("reports unsupported historical content without closing the live editor", async () => {
    mocks.realDocument = true;
    mocks.api.mockResolvedValue({ page });
    const view = render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    const doc = mocks.documents.at(-1)!;
    const before = Y.encodeStateAsUpdate(doc),
      creations = vi.mocked(createCollaboration).mock.calls.length;
    expect(doc["_observers"].get("unsupported-snapshot-content")?.size).toBe(1);
    await act(async () => {
      (doc as unknown as { emit(event: string, args: unknown[]): void }).emit("unsupported-snapshot-content", [
        new UnsupportedCodeContentError(),
      ]);
    });
    expect(
      screen.getByText(
        "This saved version contains unsupported code content. The current document is still available.",
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("This content could not be displayed")).toBeNull();
    expect(vi.mocked(createCollaboration).mock.calls.length).toBe(creations);
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    view.unmount();
    expect(doc["_observers"].get("unsupported-snapshot-content")?.size ?? 0).toBe(0);
  });

  it("ignores a queued error from a replaced document without remounting the guard", async () => {
    mocks.realDocument = true;
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.api.mockResolvedValue({ page });
    const props = {
      page,
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const view = render(<EditorPage {...props} />);
    await act(async () => Promise.resolve());
    const bundle = vi.mocked(createCollaboration).mock.results[0]!.value;
    const original = bundle.doc,
      replacement = new Y.Doc(),
      code = new Y.XmlElement("codeBlock"),
      text = new Y.XmlText();
    mocks.documents.push(replacement);
    text.insert(0, "replacement");
    code.insert(0, [text]);
    replacement.getXmlFragment("document-store").insert(0, [code]);
    const bytes = Y.encodeStateAsUpdate(replacement);
    expect(original["_observers"].get("unsupported-code-content")?.size).toBe(1);
    await act(async () => {
      (original as unknown as { emit: (event: string, args: unknown[]) => void }).emit("unsupported-code-content", [
        new UnsupportedCodeContentError(),
      ]);
      // Keep the guard mounted while its document changes before the queued
      // state update renders. Error-boundary retries already cover remounts.
      bundle.doc = replacement;
      view.rerender(<EditorPage {...props} />);
    });
    expect(screen.queryByText("This content could not be displayed")).toBeNull();
    expect(original["_observers"].get("unsupported-code-content")?.size ?? 0).toBe(0);
    expect(replacement["_observers"].get("unsupported-code-content")?.size).toBe(1);
    expect(vi.mocked(createCollaboration)).toHaveBeenCalledTimes(1);
    expect(Y.encodeStateAsUpdate(replacement)).toEqual(bytes);
    await act(async () => {
      text.insertEmbed(2, { unsupported: "image" });
      (replacement as unknown as { emit: (event: string, args: unknown[]) => void }).emit("unsupported-code-content", [
        new UnsupportedCodeContentError(),
      ]);
    });
    expect(screen.getByText("This content could not be displayed")).toBeInTheDocument();
    expect(replacement["_observers"].get("unsupported-code-content")?.size ?? 0).toBe(0);
  });

  it("does not repeat startup code traversal for unrelated renders", async () => {
    mocks.realDocument = true;
    mocks.api.mockResolvedValue({ page });
    let ready!: () => void;
    mocks.ready = new Promise<void>((resolve) => (ready = resolve));
    const props = {
      page,
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const view = render(<EditorPage {...props} />);
    const doc = mocks.documents.at(-1)!,
      code = new Y.XmlElement("codeBlock"),
      container = new Y.XmlElement("blockContainer"),
      group = new Y.XmlElement("blockGroup"),
      text = new Y.XmlText();
    text.insert(0, "preserved");
    code.insert(0, [text]);
    container.setAttribute("id", "code");
    container.insert(0, [code]);
    group.insert(0, [container]);
    doc.transact(() => doc.getXmlFragment("document-store").insert(0, [group]), mocks.provider);
    const inspect = vi.spyOn(text, "toDelta");
    await act(async () => ready());
    const startupInspections = inspect.mock.calls.length;
    expect(startupInspections).toBeGreaterThan(0);
    for (let revision = 1; revision <= 4; revision++) {
      await act(async () => view.rerender(<EditorPage {...props} backlinksRevision={revision} />));
    }
    expect(inspect).toHaveBeenCalledTimes(startupInspections);
    expect(doc["_observers"].get("unsupported-code-content")?.size).toBe(1);
  });

  it.each([
    ["?page=page-1&compareFrom=first&compareTo=last", true, true],
    ["?page=other&compareFrom=first&compareTo=last", true, false],
    ["?page=page-1&compareFrom=first", true, false],
    ["?page=page-1&compareTo=last", true, false],
    ["?page=page-1&compareFrom=first&compareTo=last", false, false],
  ])("opens History only for a complete current-page comparison (%s, enabled=%s)", async (query, enabled, open) => {
    window.history.replaceState(null, "", `/${query}`);
    mocks.api.mockResolvedValue({ versions: [], comparison: { diff: null } });
    render(
      <EditorPage
        page={page}
        member={{ ...member, features: { expandedEmbeds: false, diffDigests: enabled } }}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    expect(Boolean(screen.queryByRole("heading", { name: "History" }))).toBe(open);
  });

  it("retains launches through initialization, acknowledges delivery, and does not replay after a child remount", async () => {
    let initialized!: () => void;
    mocks.ready = new Promise<void>((resolve) => {
      initialized = resolve;
    });
    const consumed = vi.fn();
    const first = { id: "first", pageId: page.id, conversationId: "conversation-one" };
    const props = {
      page,
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
      writingLaunchRequest: first,
      onWritingLaunchConsumed: consumed,
    };
    const view = render(<EditorPage {...props} />);
    await act(async () => Promise.resolve());
    expect(consumed).toHaveBeenCalledWith("first");
    expect(mocks.writingPanel).not.toHaveBeenCalled();
    await act(async () => initialized());
    expect(mocks.writingPanel.mock.calls.at(-1)?.[0].launchRequest).toEqual(first);
    mocks.writingPanel.mockClear();
    mocks.ready = Promise.resolve();
    await act(async () => view.rerender(<EditorPage {...props} onPageChanged={vi.fn()} />));
    expect(createCollaboration).toHaveBeenCalledTimes(2);
    expect(mocks.writingPanel).toHaveBeenCalled();
    expect(mocks.writingPanel.mock.calls.at(-1)?.[0].launchRequest).toBeUndefined();
    expect(consumed).toHaveBeenCalledOnce();
    const second = { ...first, id: "second", conversationId: "conversation-two" };
    await act(async () => view.rerender(<EditorPage {...props} writingLaunchRequest={second} />));
    expect(mocks.writingPanel.mock.calls.at(-1)?.[0].launchRequest).toEqual(second);
    expect(consumed).toHaveBeenLastCalledWith("second");
  });

  it("keeps the page mounted when local sign-out blocks a new document store", async () => {
    vi.mocked(createCollaboration).mockImplementationOnce(() => {
      throw new Error("Local sign-out is removing offline documents.");
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => Promise.resolve());
    expect(screen.getByLabelText("Page title")).toBeInTheDocument();
    expect(screen.getByText("Reading cached copy · connect to edit")).toBeInTheDocument();
    expect(
      screen.getAllByText("Offline storage is unavailable, so editing and collaboration are disabled for this page."),
    ).not.toHaveLength(0);
  });

  it("continues metadata reconciliation after the initial retry budget", async () => {
    const unavailable = vi.fn();
    mocks.api.mockRejectedValue(new ApiClientError(503, "unavailable", "Unavailable"));
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={unavailable}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );

    const connectionClose = mocks.handlers.get("connection-close");
    expect(connectionClose).toBeTypeOf("function");
    await act(async () => {
      connectionClose!(new CloseEvent("close", { code: 4410 }));
      await Promise.resolve();
    });
    for (const delay of [1_000, 2_000, 4_000, 8_000]) await advanceRetry(delay);

    expect(mocks.api.mock.calls.filter(([path]) => path === "/api/pages/page-1")).toHaveLength(5);
    expect(mocks.provider.disconnect).toHaveBeenCalledOnce();
    expect(mocks.provider.connect).not.toHaveBeenCalled();
    expect(unavailable).not.toHaveBeenCalled();

    mocks.api.mockResolvedValue({ page });
    await advanceRetry(16_000);
    expect(mocks.provider.connect).not.toHaveBeenCalled();
    await advanceRetry(29_999);
    expect(mocks.provider.connect).not.toHaveBeenCalled();
    await advanceRetry(1);
    expect(mocks.provider.connect).toHaveBeenCalledOnce();
  });

  it("quarantines unsynced owner edits after the size limit makes the editor read-only", async () => {
    mocks.unsynced = true;
    mocks.api.mockResolvedValue({ page });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );

    const customMessage = mocks.handlers.get("custom-message");
    const connectionClose = mocks.handlers.get("connection-close");
    expect(customMessage).toBeTypeOf("function");
    expect(connectionClose).toBeTypeOf("function");
    localStorage.setItem(
      "notes:recovery:user-1:workspace-1:page-1",
      JSON.stringify([{ key: "account:user-1:workspace-1:page-1:0:2", epoch: 0, reason: "epoch" }]),
    );
    await act(async () => {
      customMessage!(JSON.stringify({ type: "document-size", bytes: 20_000_000, readOnly: true }));
      connectionClose!(new CloseEvent("close", { code: 4410 }));
      await Promise.resolve();
    });

    expect(JSON.parse(localStorage.getItem("notes:recovery:user-1:workspace-1:page-1") ?? "null")).toEqual([
      { key: "account:user-1:workspace-1:page-1:0:2", epoch: 0, reason: "epoch" },
      { key: "account:user-1:workspace-1:page-1:1:2", epoch: 1, reason: "epoch" },
    ]);
  });

  it("keeps the editor closed when offline storage is unavailable", async () => {
    vi.useRealTimers();
    mocks.ready = Promise.reject(new Error("IndexedDB unavailable"));
    mocks.lateReady = mocks.ready;

    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    expect(
      await screen.findByText(
        "Offline storage is unavailable, so editing and collaboration are disabled for this page.",
      ),
    ).toBeInTheDocument();
    expect(screen.getByLabelText("Page title")).toHaveAttribute("readonly");
    expect(screen.queryByText("Opening your offline copy…")).not.toBeInTheDocument();
  });

  it("opens the editor when an offline copy finishes loading after the deadline", async () => {
    vi.useRealTimers();
    let finishLoading!: () => void;
    mocks.ready = Promise.reject(new OfflineStorageTimeoutError());
    mocks.lateReady = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });

    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    expect(await screen.findByText("Offline storage is still loading.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry loading this copy" })).toBeInTheDocument();
    await act(async () => finishLoading());
    await waitFor(() => {
      expect(screen.queryByText("Offline storage is still loading.")).not.toBeInTheDocument();
      expect(screen.queryByText("Opening your offline copy…")).not.toBeInTheDocument();
      expect(mocks.slashItems).toBeTypeOf("function");
    });
  });

  it("retries a slow offline copy without reloading the page", async () => {
    vi.useRealTimers();
    mocks.ready = Promise.reject(new OfflineStorageTimeoutError());
    mocks.lateReady = new Promise<void>(() => {});
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    fireEvent.click(await screen.findByRole("button", { name: "Retry loading this copy" }));
    await waitFor(() => expect(createCollaboration).toHaveBeenCalledTimes(2));
    expect(screen.getByLabelText("Page title")).toHaveValue("Page");
  });

  it("keeps a quarantined write available to export after a storage retry and remount", async () => {
    vi.useRealTimers();
    const key = "account:user-1:workspace-1:page-1:1:2";
    localStorage.setItem(
      "notes:recovery:user-1:workspace-1:page-1",
      JSON.stringify([{ key, epoch: 1, reason: "storage" }]),
    );
    mocks.ready = Promise.reject(new OfflineStorageTimeoutError());
    mocks.lateReady = new Promise<void>(() => {});
    const props = {
      page,
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
      backlinksRevision: 0,
    };
    const view = render(<EditorPage {...props} />);
    expect(await screen.findByRole("button", { name: "Export Markdown" })).toBeInTheDocument();
    expect(screen.getByLabelText("Page title")).toHaveAttribute("readonly");
    mocks.ready = Promise.resolve();
    fireEvent.click(screen.getByRole("button", { name: "Retry loading this copy" }));
    await waitFor(() => expect(createCollaboration).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("button", { name: "Export Markdown" })).toBeInTheDocument();
    view.unmount();
    render(<EditorPage {...props} />);
    expect(await screen.findByRole("button", { name: "Export Markdown" })).toBeInTheDocument();
    expect(screen.getByLabelText("Page title")).toHaveAttribute("readonly");
  });

  it("keeps access quarantine visible when a storage recovery entry already exists", async () => {
    vi.useRealTimers();
    mocks.unsynced = true;
    localStorage.setItem(
      "notes:recovery:user-1:workspace-1:page-1",
      JSON.stringify([{ key: "account:user-1:workspace-1:page-1:1:2", epoch: 1, reason: "storage" }]),
    );
    mocks.api.mockRejectedValue(new ApiClientError(401, "unauthorized", "Sign in again."));
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await act(async () => {
      mocks.handlers.get("connection-close")!(new CloseEvent("close", { code: 4410 }));
      await Promise.resolve();
    });
    expect(await screen.findByText(/Current access could not be confirmed/)).toBeInTheDocument();
    expect(screen.getByText(/The saved copy may be incomplete/)).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem("notes:recovery:user-1:workspace-1:page-1") ?? "null")).toMatchObject([
      { reason: "access", storageFailed: true },
    ]);
    expect(screen.queryByRole("button", { name: "Dismiss" })).not.toBeInTheDocument();
  });

  it("shows recovery entries written by another tab", async () => {
    vi.useRealTimers();
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    const key = "notes:recovery:user-1:workspace-1:page-1";
    localStorage.setItem(
      key,
      JSON.stringify([{ key: "account:user-1:workspace-1:page-1:0:2", epoch: 0, reason: "epoch" }]),
    );
    fireEvent(window, new StorageEvent("storage", { key }));
    expect(await screen.findByText(/Edits from epoch 0 were not merged/)).toBeInTheDocument();
  });

  it("adds accessible names to comment editors generated by BlockNote", async () => {
    vi.useRealTimers();
    mocks.api.mockResolvedValue({ threads: [] });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Comments" }));
    screen
      .getByTestId("thread-sidebar")
      .insertAdjacentHTML("beforeend", '<div role="textbox" contenteditable="false"></div>');
    expect(await screen.findByRole("textbox", { name: "Comment content" })).toBeInTheDocument();
  });

  it.each([
    [new ApiClientError(422, "invalid_icon", "Choose one emoji."), "Choose one emoji."],
    [new Error("offline"), "The page icon could not be saved."],
  ])("reports page-icon PATCH failures without an unhandled rejection", async (failure, message) => {
    vi.useRealTimers();
    vi.spyOn(window, "prompt").mockReturnValue("🔥");
    mocks.api.mockRejectedValue(failure);
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Page details" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add icon" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(message);
  });

  it("lists the member's frequently used emojis first and counts each pick", async () => {
    vi.useRealTimers();
    const key = "notes:ui:workspace-1:user-1:emoji-frequency";
    localStorage.setItem(key, JSON.stringify([{ emoji: "😁", count: 2 }]));
    const props = {
      page,
      member,
      onPageChanged: vi.fn(),
      onPageUnavailable: vi.fn(),
      onAccessDenied: vi.fn(),
      onSelectPage: vi.fn(),
    };
    const view = render(<EditorPage {...props} backlinksRevision={0} />);
    await waitFor(() => expect(mocks.emojiItems).toBeTypeOf("function"));
    const loadItems = mocks.emojiItems;
    view.rerender(<EditorPage {...props} backlinksRevision={1} />);
    expect(mocks.emojiItems).toBe(loadItems);
    const items = await mocks.emojiItems!("sm");
    expect(items.map((item) => item.id)).toEqual(["😁", "😀", "😄"]);
    act(() => items[2]!.onItemClick());
    expect(mocks.emojiPicked).toHaveBeenCalledWith("😄");
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
      { emoji: "😄", count: 1 },
      { emoji: "😁", count: 2 },
    ]);
    expect((await mocks.emojiItems!("sm")).map((item) => item.id)).toEqual(["😁", "😄", "😀"]);
  });

  it("keeps an editor error through an icon failure and successful retry", async () => {
    vi.useRealTimers();
    let iconAttempts = 0;
    vi.spyOn(window, "prompt").mockReturnValue("🔥");
    mocks.api.mockImplementation(async (path, init) => {
      if (path === "/api/pages" && init?.method === "POST")
        throw new ApiClientError(503, "unavailable", "The sub-page could not be created now.");
      if (path === `/api/pages/${page.id}` && init?.method === "PATCH") {
        iconAttempts += 1;
        if (iconAttempts === 1) throw new Error("offline");
        return { page: { ...page, icon: "🔥", revision: 2 } };
      }
      throw new Error(`Unexpected ${path}`);
    });
    render(
      <EditorPage
        page={page}
        member={member}
        onPageChanged={vi.fn()}
        onPageUnavailable={vi.fn()}
        onAccessDenied={vi.fn()}
        onSelectPage={vi.fn()}
        backlinksRevision={0}
      />,
    );
    await waitFor(() => expect(mocks.slashItems).toBeTypeOf("function"));
    const items = await mocks.slashItems!("");
    await act(async () => items.find((item) => item.title === "Sub-page")!.onItemClick());
    expect(await screen.findByText("The sub-page could not be created now.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Page details" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add icon" }));
    expect(await screen.findByText("The page icon could not be saved.")).toBeInTheDocument();
    expect(screen.getByText("The sub-page could not be created now.")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Page details" }));
    fireEvent.click(await screen.findByRole("button", { name: "Add icon" }));
    await waitFor(() => expect(screen.queryByText("The page icon could not be saved.")).not.toBeInTheDocument());
    expect(screen.getByText("The sub-page could not be created now.")).toBeInTheDocument();
  });
});
