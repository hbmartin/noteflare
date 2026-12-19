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

it("sends a queued title from the revision its predecessor committed, not a later one the answer carries", async () => {
  const first = deferred<{ page: Page }>();
  vi.mocked(api)
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValueOnce({ page: { ...page, revision: 6, title: "Second" } });
  const { result } = renderHook(() => usePageTitleDraft(page, vi.fn()));
  act(() => result.current.change("First"));
  act(() => result.current.save());
  act(() => result.current.change("Second"));
  act(() => result.current.save());

  // Another editor saved right after this one, and the answer was read after that.
  await act(async () => first.resolve({ page: { ...page, revision: 5, title: "Someone else's" } }));
  expect(sent()).toEqual([
    { title: "First", revision: 1 },
    { title: "Second", revision: 2 },
  ]);
});

it("sends the title saved during a save, and keeps text typed after it in the field", async () => {
  const first = deferred<{ page: Page }>();
  vi.mocked(api)
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValueOnce({ page: { ...page, revision: 3, title: "Second" } });
  const { result } = renderHook(() => usePageTitleDraft(page, vi.fn()));
  act(() => result.current.change("First"));
  act(() => result.current.save());
  act(() => result.current.change("Second"));
  act(() => result.current.save());
  act(() => result.current.change("Thi"));

  await act(async () => first.resolve({ page: { ...page, revision: 2, title: "First" } }));
  expect(sent()).toEqual([
    { title: "First", revision: 1 },
    { title: "Second", revision: 2 },
  ]);
  expect(result.current.value).toBe("Thi");

  // The text typed meanwhile continues from the queued save's revision.
  vi.mocked(api).mockResolvedValueOnce({ page: { ...page, revision: 4, title: "Third" } });
  act(() => result.current.change("Third"));
  await act(async () => result.current.save());
  expect(sent().at(-1)).toEqual({ title: "Third", revision: 3 });
});

it("sends a queued title that puts back the title from before the save in flight", async () => {
  const first = deferred<{ page: Page }>();
  vi.mocked(api)
    .mockImplementationOnce(() => first.promise)
    .mockResolvedValueOnce({ page: { ...page, revision: 3 } });
  const { result } = renderHook(() => usePageTitleDraft(page, vi.fn()));
  act(() => result.current.change("First"));
  act(() => result.current.save());
  act(() => result.current.change(page.title));
  act(() => result.current.save());

  // The page still shows its old title, which the save in flight has replaced.
  await act(async () => first.resolve({ page: { ...page, revision: 2, title: "First" } }));
  expect(sent()).toEqual([
    { title: "First", revision: 1 },
    { title: page.title, revision: 2 },
  ]);
});

it("sends nothing queued after a refusal, and keeps the newer title in the field", async () => {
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
