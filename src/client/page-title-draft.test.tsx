// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { Page } from "../shared/types";
import { ApiClientError, api } from "./api";
import { usePageTitleDraft } from "./page-title-draft";

vi.mock("./api", async (importOriginal) => ({ ...(await importOriginal<typeof import("./api")>()), api: vi.fn() }));

const page = { id: "page", revision: 1, title: "Page" } as unknown as Page;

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

  await act(async () => fail(new ApiClientError(503, "unavailable", "Try again later.")));
  expect(result.current.saving()).toBe(false);
  expect(result.current.value).toBe("Mine");
  expect(result.current.error).toBe("Try again later.");
  expect(result.current.unsaved).toBeNull();

  // A conflict for any other reason is an error to retry by leaving the field again, not a title to review.
  vi.mocked(api).mockRejectedValueOnce(new ApiClientError(409, "deletion_pending", "This page is being deleted."));
  await act(async () => result.current.save());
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

it("sends a title typed during a save after that save, from the revision it produced", async () => {
  const first = deferred<{ page: Page }>();
  vi.mocked(api)
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValueOnce({ page: { ...page, revision: 3, title: "Second" } });
  const onPageChanged = vi.fn();
  const { result } = renderHook(() => usePageTitleDraft(page, onPageChanged));
  act(() => result.current.change("First"));
  act(() => result.current.save());
  act(() => result.current.change("Second"));
  act(() => result.current.save());
  expect(sent()).toEqual([{ title: "First", revision: 1 }]);

  await act(async () => first.resolve({ page: { ...page, revision: 2, title: "First" } }));
  expect(sent()).toEqual([
    { title: "First", revision: 1 },
    { title: "Second", revision: 2 },
  ]);
  expect(result.current.unsaved).toBeNull();
  expect(result.current.dirty).toBe(false);
  expect(onPageChanged).toHaveBeenLastCalledWith({ ...page, revision: 3, title: "Second" }, expect.any(Number));
});

it("keeps a refused title through a later save that succeeds", async () => {
  vi.mocked(api).mockImplementation(async (_path, init) => {
    if (init?.method !== "PATCH") return { page: { ...page, revision: 2, title: "Elsewhere" } };
    if (sent().length === 1) throw stale();
    return { page: { ...page, revision: 3, title: "Another" } };
  });
  const { result } = renderHook(() => usePageTitleDraft(page, vi.fn()));
  act(() => result.current.change("Mine"));
  await act(async () => result.current.save());
  expect(result.current.unsaved?.value).toBe("Mine");

  act(() => result.current.change("Another"));
  await act(async () => result.current.save());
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
  expect(view.result.current.retryReady).toBe(false);
  act(() => view.result.current.retry());
  expect(sent()).toHaveLength(1);

  const latest = { ...page, revision: 4, title: "Elsewhere" };
  await act(async () => reload.resolve({ page: latest }));
  // The reload has answered, but the page has yet to show it.
  expect(view.result.current.retryReady).toBe(false);
  view.rerender({ current: latest });
  expect(view.result.current.retryReady).toBe(true);
});

it("falls back to any newer metadata when the saved metadata cannot be loaded", async () => {
  vi.mocked(api).mockImplementation(async (_path, init) => {
    if (init?.method === "PATCH") throw stale();
    throw new TypeError("Failed to fetch");
  });
  const view = renderHook(({ current }) => usePageTitleDraft(current, vi.fn()), { initialProps: { current: page } });
  act(() => view.result.current.change("Mine"));
  await act(async () => view.result.current.save());
  expect(view.result.current.retryReady).toBe(false);
  view.rerender({ current: { ...page, revision: 2, title: "Elsewhere" } });
  expect(view.result.current.retryReady).toBe(true);
});
