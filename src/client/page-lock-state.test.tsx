// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Page } from "../shared/types";
import { api } from "./api";
import { pagePermissions } from "./page-session";
import { useRoomPageLock } from "./page-lock-state";

vi.mock("./api", () => ({ api: vi.fn() }));

const page = { id: "page", revision: 1, lock: null, title: "Page", kind: "document" } as unknown as Page;
const lockedAt = (revision: number) => ({ ...page, revision, lock: { at: 1, by: "owner" } }) as unknown as Page;
const unlockedAt = (revision: number) => ({ ...page, revision }) as Page;

/** Renders the hook the way a page does: a reloaded page replaces the metadata it was given. */
function follow(initial: Page) {
  const onPageChanged = vi.fn((next: Page) => view.rerender({ current: next }));
  const view = renderHook(({ current }) => useRoomPageLock(current, onPageChanged), {
    initialProps: { current: initial },
  });
  const notice = (locked: boolean, revision?: number) =>
    act(async () => view.result.current.followRoomLock({ locked, revision }));
  const wait = (ms: number) => act(async () => vi.advanceTimersByTimeAsync(ms));
  return { view, notice, wait, onPageChanged };
}

/** A reload that never answers until its signal aborts it. */
function stalled(_path: string, init?: { signal?: AbortSignal | null | undefined }) {
  return new Promise<never>((_resolve, reject) =>
    init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))),
  );
}

function deferredPage() {
  let resolve!: (value: { page: Page }) => void;
  const promise = new Promise<{ page: Page }>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(api).mockReset();
});

it("ignores unrelated revisions, stale locks and duplicate targets", async () => {
  const { notice, wait, view } = follow(page);
  await notice(false, 4);
  await notice(true, 3);
  await wait(60000);
  expect(api).not.toHaveBeenCalled();
  expect(view.result.current.locked).toBe(false);
  vi.mocked(api).mockResolvedValue({ page: unlockedAt(2) });
  await notice(true, 5);
  await wait(1000);
  await notice(true, 5);
  await wait(60000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(view.result.current.retryNeeded).toBe(true);
  expect(view.result.current.locked).toBe(true);
});

it("pauses on deadline until explicit Retry and never repeats a write", async () => {
  vi.mocked(api)
    .mockImplementationOnce(stalled)
    .mockResolvedValue({ page: unlockedAt(3) });
  const { notice, wait, view } = follow(lockedAt(1));
  await notice(false, 3);
  await wait(60000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(view.result.current.retryNeeded).toBe(true);
  expect(view.result.current.locked).toBe(true);
  act(() => view.result.current.retry());
  await wait(1000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current.locked).toBe(false);
  expect(view.result.current.retryNeeded).toBe(false);
});

it("keeps editing paused while a newer conflicting unlock awaits confirmation", async () => {
  const read = deferredPage();
  vi.mocked(api).mockRejectedValueOnce(new TypeError("Failed to fetch")).mockReturnValueOnce(read.promise);
  const { notice, wait, view } = follow(lockedAt(1));
  await notice(false, 2);
  await wait(1_000);
  expect(view.result.current).toMatchObject({ locked: true, retryNeeded: true });

  await notice(false, 3);
  expect(view.result.current).toMatchObject({ locked: true, retryNeeded: false });
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current.locked).toBe(true);
  await act(async () => read.resolve({ page: unlockedAt(3) }));
  expect(view.result.current).toMatchObject({ locked: false, retryNeeded: false });
});

it("ends a pause when metadata catches up before the next check", async () => {
  vi.mocked(api).mockRejectedValueOnce(new TypeError("Failed to fetch"));
  const { notice, wait, view } = follow(lockedAt(1));
  await notice(false, 2);
  await wait(1_000);
  await notice(false, 3);
  expect(view.result.current.locked).toBe(true);
  view.rerender({ current: unlockedAt(3) });
  expect(view.result.current).toMatchObject({ locked: false, retryNeeded: false });
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
});

it("coalesces newer targets arriving in flight and follows only the last one", async () => {
  const read = deferredPage();
  vi.mocked(api)
    .mockReturnValueOnce(read.promise)
    .mockResolvedValue({ page: lockedAt(5) });
  const { notice, wait, view } = follow(page);
  await notice(true, 2);
  await wait(1000);
  await notice(true, 3);
  await notice(true, 5);
  await wait(2000);
  expect(api).toHaveBeenCalledTimes(1);
  await act(async () => {
    read.resolve({ page: unlockedAt(2) });
    await vi.advanceTimersByTimeAsync(0);
  });
  await wait(1000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current.retryNeeded).toBe(false);
});

it("isolates late reads across account changes and new epochs", async () => {
  for (const next of [
    { user: "b", epoch: 1 },
    { user: "a", epoch: 2 },
  ]) {
    const receive = vi.fn();
    const read = deferredPage();
    vi.mocked(api).mockReturnValueOnce(read.promise);
    const view = renderHook(({ user, epoch }) => useRoomPageLock({ ...page, contentEpoch: epoch }, receive, user), {
      initialProps: { user: "a", epoch: 1 },
    });
    act(() => view.result.current.followRoomLock({ revision: 2, locked: true }));
    await act(async () => vi.advanceTimersByTimeAsync(1000));
    view.rerender(next);
    await act(async () => read.resolve({ page: { ...lockedAt(2), contentEpoch: 1 } }));
    expect(receive).not.toHaveBeenCalled();
    expect(view.result.current.locked).toBe(false);
    view.unmount();
  }
});

it("preserves the editor gates across role, connection, lock, restrictions and personal read mode", () => {
  for (let mask = 0; mask < 128; mask++) {
    const bit = (index: number) => Boolean(mask & (1 << index));
    const [editor, synced, locked, metadataLocked, restricted, reading, task] = [
      bit(0),
      bit(1),
      bit(2),
      bit(3),
      bit(4),
      bit(5),
      bit(6),
    ] as const;
    const result = pagePermissions({ editor, synced, locked, metadataLocked, restricted, reading, task });
    const writable = editor && synced && !locked && !restricted;
    expect(result).toEqual({
      writable,
      content: writable && !reading,
      title: writable && !reading && !task && !metadataLocked,
    });
  }
});

it("follows a restored unlock that the room announces above a lock kept from discarded history", async () => {
  // The restore step moves every page revision past what open tabs kept from history D1 no longer has.
  const restored = unlockedAt(1_800_000_000_010);
  vi.mocked(api).mockResolvedValue({ page: restored });
  const { view, notice, wait, onPageChanged } = follow(lockedAt(12));
  await notice(false, restored.revision);
  expect(view.result.current.locked).toBe(false);
  await wait(1_000);
  expect(onPageChanged).toHaveBeenLastCalledWith(restored, expect.any(Number));
  expect(view.result.current.locked).toBe(false);
});

it("treats a notice without a revision as a reason to check metadata, not as the lock", async () => {
  vi.mocked(api)
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ page: unlockedAt(1) });
  const { view, notice, wait } = follow(page);

  // A notice that agrees with metadata changes nothing.
  await notice(false);
  await wait(5_000);
  expect(api).not.toHaveBeenCalled();

  // One that disagrees, from a room still running older code, is checked against a reload, with manual retry on failure.
  await notice(true);
  expect(view.result.current.locked).toBe(true);
  await wait(1_000);
  act(() => view.result.current.retry());
  await wait(2_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current.locked).toBe(false);
  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(2);

  // A later notice gets its own check.
  await notice(true);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(3);
});

it.each([false, true])(
  "rechecks only a remaining legacy mismatch when newer metadata wins the race (locked=%s)",
  async (locked) => {
    const read = deferredPage();
    const latest = locked ? lockedAt(2) : unlockedAt(2);
    vi.mocked(api).mockReturnValueOnce(read.promise).mockResolvedValue({ page: latest });
    const { notice, view, wait, onPageChanged } = follow(lockedAt(1));
    await notice(false);
    await wait(1_000);
    view.rerender({ current: latest });
    await act(async () => read.resolve({ page: lockedAt(1) }));
    expect(onPageChanged).not.toHaveBeenCalled();
    expect(view.result.current.locked).toBe(locked);
    expect(view.result.current.retryNeeded).toBe(false);
    await wait(60_000);
    expect(api).toHaveBeenCalledTimes(locked ? 2 : 1);
    expect(view.result.current.locked).toBe(locked);
    expect(view.result.current.retryNeeded).toBe(false);
  },
);

it("retains an unresolved legacy mismatch if the response predates the entire check", async () => {
  vi.mocked(api).mockResolvedValue({ page: unlockedAt(1) });
  const { notice, view, wait, onPageChanged } = follow(unlockedAt(2));
  await notice(true);
  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(onPageChanged).not.toHaveBeenCalled();
  expect(view.result.current.locked).toBe(true);
  expect(view.result.current.retryNeeded).toBe(true);
});

it("rejects a retired epoch and switches sessions when a retry discovers a newer one", async () => {
  const restored = { ...unlockedAt(3), contentEpoch: 3 };
  vi.mocked(api)
    .mockResolvedValueOnce({ page: { ...unlockedAt(3), contentEpoch: 1 } })
    .mockResolvedValue({ page: restored });
  const { notice, wait, view, onPageChanged } = follow({ ...lockedAt(2), contentEpoch: 2 });
  await notice(false);
  await wait(1_000);
  expect(view.result.current.retryNeeded).toBe(true);
  expect(onPageChanged).not.toHaveBeenCalled();
  act(() => view.result.current.retry());
  await wait(1_000);
  expect(onPageChanged).toHaveBeenCalledWith(restored, expect.any(Number));
  expect(view.result.current.locked).toBe(false);
  expect(view.result.current.retryNeeded).toBe(false);
});

it("does not let a notice without a revision replace a newer one or cancel a pending check", async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({ page: unlockedAt(3) })
    .mockResolvedValueOnce({ page: unlockedAt(3) });
  const { notice, wait, onPageChanged } = follow(lockedAt(1));
  // The room knows of an unlock at revision 3. An older room's notice that agrees with stale metadata follows it.
  await notice(false, 3);
  await notice(true);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(onPageChanged).toHaveBeenLastCalledWith(unlockedAt(3), expect.any(Number));

  // An older room's lock asks for a check, and its quick unlock, which agrees with metadata, does not cancel it.
  await notice(true);
  await notice(false);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(2);
});

it("checks again when metadata changes to disagree with an older room's last notice", async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({ page: unlockedAt(3) })
    .mockResolvedValue({ page: lockedAt(4) });
  const { view, notice, wait, onPageChanged } = follow(page);
  // The older room's notice agrees with metadata, so nothing is checked yet.
  await notice(false);
  await wait(5_000);
  expect(api).not.toHaveBeenCalled();

  // A delayed metadata update then says locked, which the room's last notice contradicts.
  act(() => view.rerender({ current: lockedAt(2) }));
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(onPageChanged).toHaveBeenLastCalledWith(unlockedAt(3), expect.any(Number));
  expect(view.result.current.locked).toBe(false);

  // A check that confirms what metadata says settles that revision; it is not repeated.
  act(() => view.rerender({ current: lockedAt(4) }));
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(2);
  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current.locked).toBe(true);
});

it("keeps a check that metadata started pending through later notices of either kind", async () => {
  vi.mocked(api).mockResolvedValue({ page: unlockedAt(3) });
  const { view, notice, wait, onPageChanged } = follow(page);
  await notice(false);
  // Locked metadata at revision 2 contradicts the older room's notice and starts a check. A room with revisions then
  // agrees with that metadata, and the older room's next notice agrees too; neither cancels the check.
  act(() => view.rerender({ current: lockedAt(2) }));
  await notice(true, 2);
  await notice(true);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(onPageChanged).toHaveBeenLastCalledWith(unlockedAt(3), expect.any(Number));
  expect(view.result.current.locked).toBe(false);
  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(1);
});

it("sends one reload for a room revision and an older room's check that are pending together", async () => {
  vi.mocked(api).mockResolvedValue({ page: lockedAt(4) });
  const { notice, wait } = follow(page);
  await notice(true);
  await notice(true, 4);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(1);
});

it("keeps a reload in flight when an older room asks for a check meanwhile, and checks after it", async () => {
  const signals: AbortSignal[] = [];
  let answer: (value: { page: Page }) => void = () => {};
  vi.mocked(api)
    .mockImplementationOnce((_path, init) => {
      signals.push(init!.signal!);
      return new Promise((resolve) => {
        answer = resolve as typeof answer;
      });
    })
    .mockResolvedValue({ page: unlockedAt(2) });
  const { notice, wait, onPageChanged } = follow(page);
  await notice(true, 2);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);

  // An older room's notice disagrees with metadata while the reload is in flight.
  await notice(true);
  expect(signals[0]!.aborted).toBe(false);
  await act(async () => {
    answer({ page: unlockedAt(2) });
    await vi.advanceTimersByTimeAsync(0);
  });
  expect(onPageChanged).toHaveBeenCalledWith(unlockedAt(2), expect.any(Number));
  // The check asked for during that reload gets one of its own.
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(2);
});
