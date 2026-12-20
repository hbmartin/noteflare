import { useCallback, useRef, useState } from "react";
import type { PluginPages } from "../shared/plugin-contracts";
import type { PluginApi } from "./api";

export type RecentPage = Pick<PluginPages["pages"][number], "id" | "title" | "spaceId" | "parentId">;
type ListingWindow = {
  earlierPages: PluginPages["pages"];
  lastBatch: PluginPages;
  lastBatchCursor?: string;
  batchCount: number;
};
type RefreshRequest = { rebuild: boolean; rebuildAgain?: boolean };
type RefreshStatus = "tail" | "rebuild" | null;
type ListingSnapshot = { listing: PluginPages; showPager: boolean; firstNewPageId?: string | undefined };
type Folder = {
  showPager: boolean;
  spaceId: string;
  parentId?: string | undefined;
  window: ListingWindow;
  loadingMore: boolean;
  refresh?: RefreshRequest | undefined;
  retryRefresh?: RefreshRequest | undefined;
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
  const [listingSnapshot, setListingSnapshot] = useState<ListingSnapshot | null>(null);
  const [listingNotice, setListingNotice] = useState("");
  const [loadingMore, setLoadingMore] = useState(false);
  const [paginationError, setPaginationError] = useState("");
  const [refreshStatus, setRefreshStatus] = useState<RefreshStatus>(null);
  const [recent, setRecent] = useState<RecentPage[]>([]);
  const folder = useRef<Folder | null>(null);

  const invalidateListing = useCallback(() => {
    folder.current = null;
  }, []);
  const resetListing = useCallback(() => {
    invalidateListing();
    setListingSnapshot(null);
    setListingNotice("");
    setLoadingMore(false);
    setPaginationError("");
    setRefreshStatus(null);
    setRecent([]);
  }, [invalidateListing]);

  function showListing(next: ListingSnapshot) {
    setListingSnapshot(next);
    const ids = new Set(next.listing.pages.map((page) => page.id));
    setRecent((previous) => previous.filter((page) => !ids.has(page.id)));
  }

  function replaceListing(spaceId: string, parentId: string | undefined, next: PluginPages | null) {
    const location = next
      ? { showPager: !!next.nextCursor, spaceId, parentId, window: firstBatch(next), loadingMore: false }
      : null;
    folder.current = location;
    if (location && next) showListing({ showPager: location.showPager, listing: next });
    else setListingSnapshot(null);
    setListingNotice("");
    setLoadingMore(false);
    setPaginationError("");
    setRefreshStatus(null);
  }

  function commitWindow(location: Folder, next: ListingWindow) {
    const listing = appendPages(next.earlierPages, next.lastBatch);
    // Only explicit continuations have a jump target. A refresh can reorder or remove those rows.
    const appended = next.batchCount > location.window.batchCount;
    const firstNewPageId = appended ? listing.pages[next.earlierPages.length]?.id : undefined;
    location.window = next;
    location.showPager ||= !!listing.nextCursor;
    showListing({ listing, showPager: location.showPager, firstNewPageId });
  }

  async function refreshListing(location: Folder, request: RefreshRequest) {
    const { spaceId, parentId, window } = location;
    const active = () => folder.current === location && location.refresh === request;
    const current = () => active() && !request.rebuildAgain;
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
        setRefreshStatus("rebuild");
        // A row may have moved into any earlier batch. After a tail check, repair can take one read per loaded batch.
        next = firstBatch(await api.pages(spaceId, parentId));
        while (current() && next.batchCount < window.batchCount && next.lastBatch.nextCursor) {
          const cursor = next.lastBatch.nextCursor;
          next = extendWindow(next, await api.pages(spaceId, parentId, cursor), cursor);
        }
      }
      if (!current()) return;
      commitWindow(location, next);
      if (window.lastBatch.nextCursor !== next.lastBatch.nextCursor) setPaginationError("");
      location.retryRefresh = undefined;
      setListingNotice("");
    } catch {
      if (current()) {
        location.retryRefresh = request;
        setListingNotice("Refresh navigation to see the updated list.");
      }
    } finally {
      if (active()) {
        location.refresh = undefined;
        if (request.rebuildAgain) requestRefresh(location, true);
        else setRefreshStatus(null);
      }
    }
  }

  function requestRefresh(location: Folder, rebuild = false) {
    const request = {
      rebuild: rebuild || location.refresh?.rebuild === true || location.retryRefresh?.rebuild === true,
    };
    location.refresh = request;
    setRefreshStatus(request.rebuild ? "rebuild" : "tail");
    if (!location.loadingMore) void refreshListing(location, request);
  }

  function refreshNavigation() {
    const location = folder.current;
    if (!location) return;
    // A restored creation can settle during a rebuild. Coalesce those updates
    // and restart after the pending read. Pagination already queues refreshes.
    if (!location.loadingMore && location.refresh?.rebuild) {
      location.refresh.rebuildAgain = true;
      return;
    }
    requestRefresh(location, true);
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

  async function loadMore(sameFolderView: () => boolean) {
    const location = folder.current;
    if (!location?.window.lastBatch.nextCursor || location.loadingMore || location.refresh) return;
    location.loadingMore = true;
    setLoadingMore(true);
    setPaginationError("");
    if (location.retryRefresh) requestRefresh(location);
    try {
      while (folder.current === location && sameFolderView()) {
        if (location.refresh) {
          await refreshListing(location, location.refresh);
          if (location.retryRefresh && !location.refresh) return;
          continue;
        }
        const cursor = location.window.lastBatch.nextCursor;
        if (!cursor) return;
        const next = await api.pages(location.spaceId, location.parentId, cursor);
        if (folder.current !== location || !sameFolderView()) return;
        // A create may have queued a refresh since the read began. Check the old tail before
        // caching it in the prefix, then load the continuation from the refreshed cursor.
        if (location.refresh) continue;
        commitWindow(location, extendWindow(location.window, next, cursor));
        return;
      }
    } catch (cause) {
      if (folder.current === location && sameFolderView()) {
        setPaginationError(cause instanceof Error ? cause.message : "Could not load more pages.");
      }
    } finally {
      location.loadingMore = false;
      if (folder.current === location) {
        setLoadingMore(false);
        if (location.refresh) void refreshListing(location, location.refresh);
      }
    }
  }

  return {
    listingSnapshot,
    listingNotice,
    loadingMore,
    paginationError,
    refreshStatus,
    recent,
    replaceListing,
    refreshNavigation,
    showCreated,
    loadMore,
    resetListing,
    invalidateListing,
  };
}
