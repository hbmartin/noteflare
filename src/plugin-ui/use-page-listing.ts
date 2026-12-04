import { useCallback, useRef, useState } from "react";
import type { PluginPages } from "../shared/plugin-contracts";
import type { PluginApi } from "./api";

type RecentPage = Pick<PluginPages["pages"][number], "id" | "title" | "spaceId" | "parentId">;
type Folder = {
  spaceId: string;
  parentId?: string;
  listing: PluginPages;
  loaded: number;
  loadingMore: boolean;
  refresh?: symbol;
};

function appendPages(listing: PluginPages, next: PluginPages): PluginPages {
  const pages = new Map(listing.pages.map((page) => [page.id, page]));
  for (const page of next.pages) pages.set(page.id, page);
  return { pages: [...pages.values()], nextCursor: next.nextCursor };
}

export function usePageListing(api: PluginApi) {
  const [listing, setListing] = useState<PluginPages | null>(null);
  const [listingNotice, setListingNotice] = useState("");
  const [recent, setRecent] = useState<RecentPage[]>([]);
  const folder = useRef<Folder | null>(null);

  const invalidateListing = useCallback(() => {
    folder.current = null;
  }, []);
  const resetListing = useCallback(() => {
    invalidateListing();
    setListing(null);
    setListingNotice("");
    setRecent([]);
  }, [invalidateListing]);

  function showListing(next: PluginPages) {
    setListing(next);
    const ids = new Set(next.pages.map((page) => page.id));
    setRecent((previous) => previous.filter((page) => !ids.has(page.id)));
  }

  function replaceListing(spaceId: string, parentId: string | undefined, next: PluginPages | null) {
    folder.current = next ? { spaceId, parentId, listing: next, loaded: 1, loadingMore: false } : null;
    if (next) showListing(next);
    else setListing(null);
    setListingNotice("");
  }

  async function refreshListing(location: Folder, request: symbol) {
    const { spaceId, parentId, loaded } = location;
    const current = () => folder.current === location && location.refresh === request;
    try {
      let next = await api.pages(spaceId, parentId);
      for (let count = 1; current() && count < loaded && next.nextCursor; count++) {
        next = appendPages(next, await api.pages(spaceId, parentId, next.nextCursor));
      }
      if (!current()) return;
      location.listing = next;
      showListing(next);
      setListingNotice("");
    } catch {
      if (current()) setListingNotice("Refresh navigation to see the updated list.");
    } finally {
      if (current()) location.refresh = undefined;
    }
  }

  function showCreated(page: RecentPage) {
    const location = folder.current;
    if (!location?.listing.pages.some((item) => item.id === page.id)) {
      setRecent((previous) => [page, ...previous.filter((item) => item.id !== page.id)]);
    }
    if (location?.spaceId === page.spaceId && location.parentId === (page.parentId ?? undefined)) {
      location.refresh = Symbol();
      if (!location.loadingMore) void refreshListing(location, location.refresh);
    }
  }

  async function loadMore(current: () => boolean) {
    const location = folder.current;
    const cursor = location?.listing.nextCursor;
    if (!location || !cursor || location.loadingMore) return;
    location.loadingMore = true;
    // Keep the continuation stable and replay any interrupted refresh with the new window.
    if (location.refresh) location.refresh = Symbol();
    try {
      const next = await api.pages(location.spaceId, location.parentId, cursor);
      if (folder.current === location && current()) {
        location.loaded++;
        location.listing = appendPages(location.listing, next);
        showListing(location.listing);
      }
    } finally {
      location.loadingMore = false;
      if (folder.current === location && location.refresh) void refreshListing(location, location.refresh);
    }
  }

  return { listing, listingNotice, recent, replaceListing, showCreated, loadMore, resetListing, invalidateListing };
}
