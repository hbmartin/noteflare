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
