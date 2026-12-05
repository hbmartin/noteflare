import { useCallback, useRef, useState } from "react";
import type { PluginPages } from "../shared/plugin-contracts";
import type { PluginApi } from "./api";

type RecentPage = Pick<PluginPages["pages"][number], "id" | "title" | "spaceId" | "parentId">;
type ListingWindow = {
  earlierPages: PluginPages["pages"];
  lastBatch: PluginPages;
  lastBatchCursor?: string;
  batchCount: number;
};
type RefreshRequest = { rebuild: boolean };
type Folder = {
  spaceId: string;
  parentId?: string;
  window: ListingWindow;
  loadingMore: boolean;
  refresh?: RefreshRequest;
  needsRebuild?: boolean;
};

function appendPages(earlierPages: PluginPages["pages"], next: PluginPages): PluginPages {
  const pages = new Map(earlierPages.map((page) => [page.id, page]));
  for (const page of next.pages) pages.set(page.id, page);
  return { pages: [...pages.values()], nextCursor: next.nextCursor };
}

function firstBatch(lastBatch: PluginPages): ListingWindow {
  return { earlierPages: [], lastBatch, batchCount: 1 };
}

function extendWindow(window: ListingWindow, lastBatch: PluginPages, lastBatchCursor: string): ListingWindow {
  return {
    earlierPages: appendPages(window.earlierPages, window.lastBatch).pages,
    lastBatch,
    lastBatchCursor,
    batchCount: window.batchCount + 1,
  };
}

export function usePageListing(api: PluginApi) {
  const [listing, setListing] = useState<PluginPages | null>(null);
  const [listingNotice, setListingNotice] = useState("");
  const [rebuilding, setRebuilding] = useState(false);
  const [recent, setRecent] = useState<RecentPage[]>([]);
  const folder = useRef<Folder | null>(null);

  const invalidateListing = useCallback(() => {
    folder.current = null;
  }, []);
  const resetListing = useCallback(() => {
    invalidateListing();
    setListing(null);
    setListingNotice("");
    setRebuilding(false);
    setRecent([]);
  }, [invalidateListing]);

  function showListing(next: PluginPages) {
    setListing(next);
    const ids = new Set(next.pages.map((page) => page.id));
    setRecent((previous) => previous.filter((page) => !ids.has(page.id)));
  }

  function replaceListing(spaceId: string, parentId: string | undefined, next: PluginPages | null) {
    folder.current = next ? { spaceId, parentId, window: firstBatch(next), loadingMore: false } : null;
    if (next) showListing(next);
    else setListing(null);
    setListingNotice("");
    setRebuilding(false);
  }

  function commitWindow(location: Folder, next: ListingWindow) {
    location.window = next;
    showListing(appendPages(next.earlierPages, next.lastBatch));
  }

  async function refreshListing(location: Folder, request: RefreshRequest) {
    const { spaceId, parentId, window } = location;
    const current = () => folder.current === location && location.refresh === request;
    try {
      let next = window;
      if (!request.rebuild) {
        const lastBatch = await api.pages(spaceId, parentId, window.lastBatchCursor);
        if (!current()) return;
        const ids = new Set(lastBatch.pages.map((page) => page.id));
        request.rebuild = window.batchCount > 1 && window.lastBatch.pages.some((page) => !ids.has(page.id));
        next = { ...window, lastBatch };
      }
      if (request.rebuild) {
        setRebuilding(true);
        // A row may have moved into any earlier batch. After a tail check, repair can take one read per loaded batch.
        next = firstBatch(await api.pages(spaceId, parentId));
        while (current() && next.batchCount < window.batchCount && next.lastBatch.nextCursor) {
          const cursor = next.lastBatch.nextCursor;
          next = extendWindow(next, await api.pages(spaceId, parentId, cursor), cursor);
        }
      }
      if (!current()) return;
      commitWindow(location, next);
      location.needsRebuild = false;
      setListingNotice("");
    } catch {
      if (current()) {
        location.needsRebuild = request.rebuild;
        setListingNotice("Refresh navigation to see the updated list.");
      }
    } finally {
      if (current()) {
        location.refresh = undefined;
        setRebuilding(false);
      }
    }
  }

  function requestRefresh(location: Folder, rebuild = false) {
    const request = { rebuild: rebuild || location.refresh?.rebuild === true || location.needsRebuild === true };
    location.refresh = request;
    setRebuilding(request.rebuild);
    if (!location.loadingMore) void refreshListing(location, request);
  }

  function refreshNavigation() {
    const location = folder.current;
    if (location && !location.refresh?.rebuild) requestRefresh(location, true);
  }

  function showCreated(page: RecentPage) {
    const location = folder.current;
    const window = location?.window;
    if (
      !window?.earlierPages.some((item) => item.id === page.id) &&
      !window?.lastBatch.pages.some((item) => item.id === page.id)
    ) {
      setRecent((previous) => [page, ...previous.filter((item) => item.id !== page.id)]);
    }
    if (location?.spaceId === page.spaceId && location.parentId === (page.parentId ?? undefined)) {
      requestRefresh(location);
    }
  }

  async function loadMore(current: () => boolean) {
    const location = folder.current;
    const cursor = location?.window.lastBatch.nextCursor;
    if (!location || !cursor || location.loadingMore) return;
    location.loadingMore = true;
    // Invalidate the old read while paging so it cannot commit a stale continuation.
    if (location.refresh) location.refresh = { ...location.refresh };
    try {
      const next = await api.pages(location.spaceId, location.parentId, cursor);
      if (folder.current === location && current()) {
        // The prior last batch becomes part of the cached prefix. A tail check would skip it.
        if (location.refresh) location.refresh.rebuild = true;
        commitWindow(location, extendWindow(location.window, next, cursor));
      }
    } finally {
      location.loadingMore = false;
      if (folder.current === location && location.refresh) void refreshListing(location, location.refresh);
    }
  }

  return {
    listing,
    listingNotice,
    rebuilding,
    recent,
    replaceListing,
    refreshNavigation,
    showCreated,
    loadMore,
    resetListing,
    invalidateListing,
  };
}
