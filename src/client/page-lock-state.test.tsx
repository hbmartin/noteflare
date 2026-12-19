// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Page } from "../shared/types";
import { api } from "./api";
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

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  vi.mocked(api).mockReset();
});

it("reloads metadata that is behind the room, with backoff, even when both say unlocked", async () => {
  vi.mocked(api)
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValueOnce({ page: lockedAt(2) })
    .mockResolvedValueOnce({ page: unlockedAt(3) });
  const { view, notice, wait, onPageChanged } = follow(page);

  // The room announces a lock and an unlock that metadata at revision 1 has not seen.
  await notice(true, 2);
  await notice(false, 3);
  expect(view.result.current.locked).toBe(false);

  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  // A failed reload is tried again, after a longer wait.
  await wait(1_999);
  expect(api).toHaveBeenCalledTimes(1);
  await wait(1);
  expect(api).toHaveBeenCalledTimes(2);
  expect(onPageChanged).toHaveBeenLastCalledWith(lockedAt(2), expect.any(Number));
  // Revision 2 is still behind the room, so it reloads again, and the wait keeps growing.
  await wait(3_999);
  expect(api).toHaveBeenCalledTimes(2);
  await wait(1);
  expect(api).toHaveBeenCalledTimes(3);
  expect(onPageChanged).toHaveBeenLastCalledWith(unlockedAt(3), expect.any(Number));
  expect(view.result.current.locked).toBe(false);

  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(3);
});

it("reloads again for a newer notice that keeps the same lock", async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({ page: lockedAt(2) })
    .mockResolvedValueOnce({ page: lockedAt(4) });
  const { view, notice, wait } = follow(lockedAt(1));
  await notice(true, 2);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);

  await notice(true, 4);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current.locked).toBe(true);
  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(2);
});

it("gives each reload a deadline, so a stalled request is retried", async () => {
  vi.mocked(api)
    .mockImplementationOnce(stalled)
    .mockResolvedValueOnce({ page: unlockedAt(2) });
  const { notice, wait, onPageChanged } = follow(lockedAt(1));
  await notice(false, 2);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  // The first request never answers. It is abandoned after 15 seconds and tried again two seconds later.
  await wait(15_000);
  expect(api).toHaveBeenCalledTimes(1);
  await wait(2_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(onPageChanged).toHaveBeenLastCalledWith(unlockedAt(2), expect.any(Number));
});

it("stops reloading once metadata keeps answering older than the room, as after a D1 restore", async () => {
  vi.mocked(api).mockResolvedValue({ page: unlockedAt(1) });
  const { view, notice, wait } = follow(page);
  await notice(false, 2);
  await wait(1_000 + 2_000 + 4_000);
  expect(api).toHaveBeenCalledTimes(3);
  await wait(120_000);
  expect(api).toHaveBeenCalledTimes(3);
  expect(view.result.current.locked).toBe(false);
});

it("keeps one reload budget for a room revision while metadata creeps toward it", async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({ page: unlockedAt(2) })
    .mockResolvedValueOnce({ page: unlockedAt(3) })
    .mockResolvedValue({ page: unlockedAt(4) });
  const { notice, wait, onPageChanged } = follow(page);
  await notice(false, 9);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  expect(onPageChanged).toHaveBeenLastCalledWith(unlockedAt(2), expect.any(Number));
  // Each newer revision restarts the reload, but neither the backoff nor the limit starts over.
  await wait(1_999);
  expect(api).toHaveBeenCalledTimes(1);
  await wait(1);
  expect(api).toHaveBeenCalledTimes(2);
  await wait(4_000);
  expect(api).toHaveBeenCalledTimes(3);
  expect(onPageChanged).toHaveBeenLastCalledWith(unlockedAt(4), expect.any(Number));
  await wait(120_000);
  expect(api).toHaveBeenCalledTimes(3);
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

  // One that disagrees, from a room still running older code, is checked against a reload, retried on failure.
  await notice(true);
  expect(view.result.current.locked).toBe(false);
  await wait(1_000);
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

it("does not let a notice without a revision replace a newer one or cancel a pending check", async () => {
  vi.mocked(api)
    .mockResolvedValueOnce({ page: unlockedAt(3) })
    .mockResolvedValueOnce({ page: unlockedAt(3) });
  const { notice, wait, onPageChanged } = follow(page);
  // The room knows of an unlock at revision 3. An older room's notice that agrees with stale metadata follows it.
  await notice(false, 3);
  await notice(false);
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
  await notice(false, 2);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);

  // An older room's notice disagrees with metadata while the reload is in flight.
  await notice(true);
  expect(signals[0]!.aborted).toBe(false);
  await act(async () => answer({ page: unlockedAt(2) }));
  expect(onPageChanged).toHaveBeenCalledWith(unlockedAt(2), expect.any(Number));
  // The check asked for during that reload gets one of its own.
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(2);
});

it("starts a new check at the base delay after the room's reloads have spent their budget", async () => {
  vi.mocked(api).mockResolvedValue({ page: unlockedAt(1) });
  const { notice, wait } = follow(page);
  await notice(false, 2);
  await wait(1_000 + 2_000 + 4_000);
  expect(api).toHaveBeenCalledTimes(3);

  await notice(true);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(4);
});
