// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { hasPendingWork } from "../browser/pending-work";
import type { Page } from "../shared/types";
import { ApiClientError, api, invalidateUnauthorizedRequests } from "./api";
import { usePageTitleDraft } from "./page-title-draft";

vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), api: vi.fn() }));

const page: Page = {
  id: "page",
  workspaceId: "wiki",
  spaceId: "space",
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

afterEach(() => vi.mocked(api).mockReset());

it("sends a title once while its save is in flight, and keeps it in the field when saving fails", async () => {
  let fail: (error: unknown) => void = () => {};
  vi.mocked(api).mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        fail = reject;
      }),
  );
  const { result } = renderHook(() => usePageTitleDraft(page, vi.fn()));
  act(() => result.current.change("Mine"));
  act(() => result.current.save());
  act(() => result.current.save());
  expect(api).toHaveBeenCalledTimes(1);
  expect(result.current.saving()).toBe(true);

  await act(async () => fail(new ApiClientError(503, "unavailable", "Try again later.", false, { notSent: true })));
  expect(result.current.saving()).toBe(false);
  expect(result.current.value).toBe("Mine");
  expect(result.current.error).toBe("Try again later.");
  expect(result.current.unsaved).toBeNull();

  // After a verified failure only an explicit save can submit the draft again.
  vi.mocked(api).mockRejectedValueOnce(new ApiClientError(409, "deletion_pending", "This page is being deleted."));
  await act(async () => result.current.saveNewer());
  expect(api).toHaveBeenCalledTimes(2);
  expect(result.current.value).toBe("Mine");
  expect(result.current.error).toBe("This page is being deleted.");
  expect(result.current.unsaved).toBeNull();
});

it("forgets a draft that matches the saved title without sending it", async () => {
  const { result } = renderHook(() => usePageTitleDraft(page, vi.fn()));
  act(() => result.current.change(" Page "));
  expect(result.current.dirty).toBe(true);
  await act(async () => result.current.save());
  expect(api).not.toHaveBeenCalled();
  expect(result.current.dirty).toBe(false);
});

/** An answer the test releases when it chooses. */
function deferred<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: unknown) => void = () => {};
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

const sent = () =>
  vi
    .mocked(api)
    .mock.calls.filter(([, init]) => init?.method === "PATCH")
    .map(([, init]) => JSON.parse(String(init?.body)) as { title: string; revision: number });

const stale = () => new ApiClientError(409, "stale_revision", "The page metadata changed. Reload and try again.");

function operationId() {
  return new Headers(vi.mocked(api).mock.calls[0]?.[1]?.headers).get("x-notes-operation-id")!;
}

it.each(["Second", page.title])("keeps %s local through repeated blurs until explicitly saved", async (value) => {
  const first = deferred<{ page: Page }>();
  vi.mocked(api)
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValueOnce({ page: { ...page, revision: 3, title: value } });
  const view = renderHook(({ current }) => usePageTitleDraft(current, vi.fn()), { initialProps: { current: page } });
  const { result } = view;
  act(() => result.current.change("First"));
  act(() => result.current.save());
  act(() => result.current.change(value));
  act(() => result.current.save());
  expect(result.current.explicit).toBe(true);
  expect(result.current.canSubmit).toBe(false);
  const saved = { ...page, revision: 2, title: "First" };
  await act(async () => first.resolve({ page: saved }));
  view.rerender({ current: saved });
  act(() => result.current.save());
  expect(sent()).toEqual([{ title: "First", revision: 1 }]);
  expect(result.current.value).toBe(value);
  await act(async () => result.current.saveNewer());
  expect(sent().at(-1)).toEqual({ title: value, revision: 2 });
  expect(result.current.dirty).toBe(false);
});

it("keeps a refused title through a later save that succeeds", async () => {
  vi.mocked(api).mockImplementation(async (_path, init) => {
    if (init?.method !== "PATCH") return { page: { ...page, revision: 2, title: "Elsewhere" } };
    if (sent().length === 1) throw stale();
    return { page: { ...page, revision: 3, title: "Another" } };
  });
  const view = renderHook(({ current }) => usePageTitleDraft(current, vi.fn()), { initialProps: { current: page } });
  const { result } = view;
  act(() => result.current.change("Mine"));
  await act(async () => result.current.save());
  expect(result.current.unsaved?.value).toBe("Mine");
  view.rerender({ current: { ...page, revision: 2, title: "Elsewhere" } });

  act(() => result.current.change("Another"));
  await act(async () => result.current.saveNewer());
  expect(sent()).toHaveLength(2);
  expect(result.current.unsaved?.value).toBe("Mine");
});

it("offers to save a refused title only once the page shows the saved metadata", async () => {
  const reload = deferred<{ page: Page }>();
  vi.mocked(api).mockImplementation((_path, init) =>
    init?.method === "PATCH" ? Promise.reject(stale()) : reload.promise,
  );
  const view = renderHook(({ current }) => usePageTitleDraft(current, vi.fn()), { initialProps: { current: page } });
  act(() => view.result.current.change("Mine"));
  await act(async () => view.result.current.save());
  expect(view.result.current.unsaved?.value).toBe("Mine");
  expect(view.result.current.unsavedShown).toBe("loading");
  act(() => view.result.current.retry());
  expect(sent()).toHaveLength(1);

  const latest = { ...page, revision: 4, title: "Elsewhere" };
  await act(async () => reload.resolve({ page: latest }));
  // The reload has answered, but the page has yet to show it.
  expect(view.result.current.unsavedShown).toBe("loading");
  view.rerender({ current: latest });
  expect(view.result.current.unsavedShown).toBe("saved");
});

it("falls back to any newer metadata when the saved metadata cannot be loaded", async () => {
  vi.mocked(api).mockImplementation(async (_path, init) => {
    if (init?.method === "PATCH") throw stale();
    throw new TypeError("Failed to fetch");
  });
  const view = renderHook(({ current }) => usePageTitleDraft(current, vi.fn()), { initialProps: { current: page } });
  act(() => view.result.current.change("Mine"));
  await act(async () => view.result.current.save());
  expect(view.result.current.unsavedShown).toBe("loading");
  view.rerender({ current: { ...page, revision: 2, title: "Elsewhere" } });
  expect(view.result.current.unsavedShown).toBe("saved");
});

it("recovers the original operation while a newer title waits for review of an intervening edit", async () => {
  const first = deferred<never>();
  const lookup = deferred<unknown>();
  const latest = { ...page, revision: 5, title: "Someone else's" };
  vi.mocked(api)
    .mockImplementationOnce(() => first.promise)
    .mockImplementationOnce(() => lookup.promise)
    .mockResolvedValueOnce({ page: { ...page, revision: 6, title: "Third" } });
  const changed = vi.fn();
  const view = renderHook(({ current }) => usePageTitleDraft(current, changed), { initialProps: { current: page } });
  const { result } = view;
  act(() => result.current.change("First"));
  act(() => result.current.save());
  act(() => result.current.change("Second"));
  act(() => result.current.save());
  await act(async () => first.reject(new TypeError("Lost reply")));
  expect(result.current.pending?.phase).toBe("checking");
  expect(operationId()).toBeTruthy();
  expect(vi.mocked(api).mock.calls[1]?.[0]).toBe("/api/pages/page/renames/" + operationId());
  act(() => result.current.change("Third"));
  await act(async () =>
    lookup.resolve({ page: latest, receipt: { pageId: page.id, operationId: operationId(), committedRevision: 2 } }),
  );
  expect(result.current.pending).toBeNull();
  expect(result.current.value).toBe("Third");
  expect(result.current.canSubmit).toBe(false);
  expect(changed).toHaveBeenCalledWith(latest, expect.any(Number));
  view.rerender({ current: latest });
  act(() => result.current.save());
  expect(sent()).toHaveLength(1);
  await act(async () => result.current.saveNewer());
  expect(sent().at(-1)).toEqual({ title: "Third", revision: 5 });
  expect(new Headers(vi.mocked(api).mock.calls[2]?.[1]?.headers).get("x-notes-operation-id")).not.toBe(operationId());
});

it.each(["expired", "old server", "mismatched"])("does not replay when status is %s", async (mode) => {
  const first = deferred<never>();
  const latest = { ...page, title: "Current", revision: 4 };
  vi.mocked(api).mockImplementationOnce(() => first.promise);
  if (mode === "old server")
    vi.mocked(api).mockRejectedValueOnce(new ApiClientError(404, "not_found", "Unknown route"));
  vi.mocked(api).mockResolvedValue({
    page: latest,
    receipt: mode === "mismatched" ? { operationId: "other", pageId: page.id, committedRevision: 2 } : null,
  });
  const view = renderHook(({ current }) => usePageTitleDraft(current, vi.fn()), { initialProps: { current: page } });
  const { result } = view;
  act(() => result.current.change("First"));
  act(() => result.current.save());
  act(() => result.current.change("Second"));
  await act(async () => first.reject(new ApiClientError(503, "unavailable", "Unknown outcome")));
  view.rerender({ current: latest });
  expect(result.current.pending?.phase).toBe("unknown");
  expect(result.current.compared).toBe(true);
  await act(async () => result.current.check());
  act(() => result.current.saveNewer());
  act(() => result.current.keepEditing());
  act(() => result.current.save());
  expect(result.current.value).toBe("Second");
  expect(sent()).toHaveLength(1);
  expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/api/pages/page/renames/" + operationId());
});

it("warns about newer text and isolates the next page from a late save", async () => {
  const pending = deferred<unknown>();
  vi.mocked(api).mockImplementationOnce(() => pending.promise);
  const changed = vi.fn();
  const navigation = { current: null as (() => boolean) | null };
  const owner = { navigation, userId: "owner", onPageUnavailable: vi.fn(), onAccessDenied: vi.fn() };
  const view = renderHook(({ current }) => usePageTitleDraft(current, changed, owner), {
    initialProps: { current: page },
  });
  const { result } = view;
  const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  act(() => result.current.change("First"));
  act(() => result.current.save());
  expect(navigation.current?.()).toBe(true);
  act(() => result.current.change("Second"));
  expect(navigation.current?.()).toBe(false);
  expect(result.current.value).toBe("Second");
  expect(hasPendingWork()).toBe(true);
  expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
  expect(navigation.current?.()).toBe(true);
  view.rerender({ current: { ...page, id: "other", title: "Other" } });
  act(() => result.current.change("Another"));
  const saved = { ...page, title: "First", revision: 2 };
  await act(async () => pending.resolve({ page: saved }));
  expect(result.current.value).toBe("Another");
  expect(changed).toHaveBeenCalledWith(saved, expect.any(Number));
  confirm.mockRestore();
  view.unmount();
  expect(hasPendingWork()).toBe(false);
});

it.each(["request_failed", "invalid_origin", "read_only", "workspace_access_changed"])(
  "keeps the title draft and page open on a %s refusal",
  async (code) => {
    const owner = { userId: "owner", onPageUnavailable: vi.fn(), onAccessDenied: vi.fn() };
    vi.mocked(api).mockRejectedValueOnce(new ApiClientError(403, code, "Cannot save this title."));
    const { result } = renderHook(() => usePageTitleDraft(page, vi.fn(), owner));
    act(() => result.current.change("Mine"));
    await act(async () => result.current.save());
    expect(result.current).toMatchObject({
      value: "Mine",
      pending: null,
      explicit: true,
      error: "Cannot save this title.",
    });
    expect(owner.onPageUnavailable).not.toHaveBeenCalled();
    expect(owner.onAccessDenied).not.toHaveBeenCalled();
  },
);

it.each(["PATCH", "receipt", "fallback"])(
  "allows checking the original receipt after revalidation interrupts the %s",
  async (step) => {
    const reply = deferred<unknown>();
    const owner = { userId: "owner", onPageUnavailable: vi.fn(), onAccessDenied: vi.fn() };
    const changed = vi.fn();
    if (step !== "PATCH") vi.mocked(api).mockRejectedValueOnce(new TypeError("Lost reply"));
    if (step === "fallback") vi.mocked(api).mockRejectedValueOnce(new TypeError("Lost lookup"));
    vi.mocked(api).mockImplementationOnce(() => reply.promise);
    const { result } = renderHook(() => usePageTitleDraft(page, changed, owner));
    act(() => result.current.change("Mine"));
    await act(async () => result.current.save());
    expect(result.current.saving()).toBe(true);
    act(() => result.current.change("Later"));
    const saved = { ...page, revision: 2, title: "Mine" };
    const answer = { page: saved, receipt: { operationId: operationId(), pageId: page.id, committedRevision: 2 } };
    invalidateUnauthorizedRequests();
    await act(async () => {
      if (step === "PATCH") reply.resolve(answer);
      else reply.reject(new ApiClientError(404, "page_not_found", "Obsolete response"));
    });
    expect(changed).not.toHaveBeenCalled();
    expect(owner.onPageUnavailable).not.toHaveBeenCalled();
    expect(result.current.pending?.phase).toBe("unknown");
    expect(result.current.saving()).toBe(false);
    vi.mocked(api).mockResolvedValueOnce(answer);
    await act(async () => result.current.check());
    expect(vi.mocked(api).mock.calls.at(-1)?.[0]).toBe("/api/pages/page/renames/" + operationId());
    expect(changed).toHaveBeenCalledWith(saved, expect.any(Number));
    expect(result.current.pending).toBeNull();
    expect(result.current.value).toBe("Later");
    expect(sent()).toHaveLength(1);
  },
);

it("ends the current view when access is lost while checking a save", async () => {
  const owner = { userId: "owner", onPageUnavailable: vi.fn(), onAccessDenied: vi.fn() };
  const changed = vi.fn();
  vi.mocked(api)
    .mockRejectedValueOnce(new TypeError("Lost reply"))
    .mockRejectedValueOnce(new ApiClientError(404, "page_not_found", "Missing"));
  const { result } = renderHook(() => usePageTitleDraft(page, changed, owner));
  act(() => result.current.change("Mine"));
  await act(async () => result.current.save());
  expect(owner.onPageUnavailable).toHaveBeenCalledWith(page.id);
  expect(changed).not.toHaveBeenCalled();
  expect(sent()).toHaveLength(1);
});

it("sends nothing after a refusal, and keeps the newer title in the field", async () => {
  const first = deferred<{ page: Page }>();
  vi.mocked(api).mockImplementation((_path, init) =>
    init?.method === "PATCH" ? first.promise : Promise.resolve({ page: { ...page, revision: 2, title: "Elsewhere" } }),
  );
  const view = renderHook(({ current }) => usePageTitleDraft(current, vi.fn()), { initialProps: { current: page } });
  act(() => view.result.current.change("First"));
  act(() => view.result.current.save());
  act(() => view.result.current.change("Second"));
  act(() => view.result.current.save());

  await act(async () => first.reject(stale()));
  expect(sent()).toHaveLength(1);
  expect(view.result.current.unsaved?.value).toBe("First");
  expect(view.result.current.value).toBe("Second");
  // The field shows newer text, not the saved title, so the refused title can't be saved over it.
  view.rerender({ current: { ...page, revision: 2, title: "Elsewhere" } });
  expect(view.result.current.unsavedShown).toBe("draft");
  act(() => view.result.current.retry());
  expect(sent()).toHaveLength(1);
});

it("never publishes a previous account's successful submission into the next account", async () => {
  const first = deferred<unknown>();
  vi.mocked(api).mockImplementationOnce(() => first.promise);
  const changed = vi.fn();
  const view = renderHook(
    ({ userId }) => usePageTitleDraft(page, changed, { userId, onPageUnavailable: vi.fn(), onAccessDenied: vi.fn() }),
    { initialProps: { userId: "owner" } },
  );
  act(() => view.result.current.change("Mine"));
  act(() => view.result.current.save());
  act(() => view.result.current.change("Later"));
  view.rerender({ userId: "other" });
  expect(view.result.current.value).toBe(page.title);
  await act(async () => first.resolve({ page: { ...page, title: "Mine", revision: 2 } }));
  expect(changed).not.toHaveBeenCalled();
  expect(view.result.current.dirty).toBe(false);
});

it("keeps one pending operation through a Worker rollback and subsequent upgrade", async () => {
  const committed = { ...page, title: "First", revision: 2 };
  const changed = vi.fn();
  vi.mocked(api)
    .mockRejectedValueOnce(new TypeError("Reply lost"))
    .mockRejectedValueOnce(new ApiClientError(404, "not_found", "API route not found."))
    .mockResolvedValueOnce({ page: committed });
  const view = renderHook(({ current }) => usePageTitleDraft(current, changed), { initialProps: { current: page } });
  act(() => view.result.current.change("First"));
  await act(async () => view.result.current.save());
  expect(view.result.current.pending?.phase).toBe("unknown");
  view.rerender({ current: committed });
  act(() => view.result.current.change("Second"));
  vi.mocked(api).mockResolvedValueOnce({
    page: committed,
    receipt: { pageId: page.id, operationId: operationId(), committedRevision: 2 },
  });
  await act(async () => view.result.current.check());
  expect(view.result.current.pending).toBeNull();
  expect(view.result.current.value).toBe("Second");
  expect(view.result.current.explicit).toBe(true);
  expect(sent()).toEqual([{ title: "First", revision: 1 }]);
  expect(vi.mocked(api).mock.calls.map(([url]) => url)).toEqual([
    "/api/pages/page",
    "/api/pages/page/renames/" + operationId(),
    "/api/pages/page",
    "/api/pages/page/renames/" + operationId(),
  ]);
});
