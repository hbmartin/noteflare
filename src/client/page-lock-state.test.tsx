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
  expect(view.result.current.metadataCurrent).toBe(true);

  // The room announces a lock and an unlock that metadata at revision 1 has not seen.
  await notice(true, 2);
  await notice(false, 3);
  expect(view.result.current.locked).toBe(false);
  expect(view.result.current.metadataCurrent).toBe(false);

  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(1);
  // A failed reload is tried again, after a longer wait.
  await wait(1_999);
  expect(api).toHaveBeenCalledTimes(1);
  await wait(1);
  expect(api).toHaveBeenCalledTimes(2);
  expect(onPageChanged).toHaveBeenLastCalledWith(lockedAt(2));
  // Revision 2 is still behind the room, so it reloads again.
  expect(view.result.current.metadataCurrent).toBe(false);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(3);
  expect(view.result.current).toMatchObject({ locked: false, metadataCurrent: true });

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
  expect(view.result.current.metadataCurrent).toBe(true);

  await notice(true, 4);
  expect(view.result.current.metadataCurrent).toBe(false);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current).toMatchObject({ locked: true, metadataCurrent: true });
});

it("treats a notice without a revision as a reason to check metadata, not as the lock", async () => {
  vi.mocked(api)
    .mockRejectedValueOnce(new TypeError("Failed to fetch"))
    .mockResolvedValue({ page: unlockedAt(1) });
  const { view, notice, wait } = follow(page);

  // A notice that agrees with metadata changes nothing.
  await notice(false);
  expect(view.result.current.metadataCurrent).toBe(true);
  await wait(5_000);
  expect(api).not.toHaveBeenCalled();

  // One that disagrees, from a room still running older code, is checked against a reload, retried on failure.
  await notice(true);
  expect(view.result.current).toMatchObject({ locked: false, metadataCurrent: false });
  await wait(1_000);
  await wait(2_000);
  expect(api).toHaveBeenCalledTimes(2);
  expect(view.result.current).toMatchObject({ locked: false, metadataCurrent: true });
  await wait(60_000);
  expect(api).toHaveBeenCalledTimes(2);

  // A later notice gets its own check.
  await notice(true);
  await wait(1_000);
  expect(api).toHaveBeenCalledTimes(3);
});
