import { useEffect, useRef, useState } from "react";
import type { Page } from "../shared/types";
import { ApiClientError, api, apiErrorMessage, json } from "./api";
import { type PageChanged, pageRequestOrder } from "./page-request-order";

/** A title being typed, and the page revision it started from. */
type TitleDraft = { pageId: string; revision: number; value: string };

/**
 * A title the server refused because the page changed or was locked first. The field shows the saved title again,
 * and this one waits until the member saves it explicitly or keeps the saved title. `shownAt` is the page revision
 * the field has to show before saving it again is offered, or null until the saved metadata has loaded.
 */
export type UnsavedTitle = { pageId: string; value: string; reason: "changed" | "locked"; shownAt: number | null };

/**
 * The editable title of an open page. A draft keeps its text, and the revision it started from, through any
 * metadata that arrives before it is saved, and saving sends that revision. Saves go one at a time: one asked for
 * while another is in flight waits for it, and a draft typed meanwhile continues from the revision that save
 * produced. If the page changed or was locked first, the field shows the saved title, and the refused title is kept
 * apart as `unsaved`. Leaving the field never saves it; only `retry` does, once the field shows the saved metadata.
 */
export function usePageTitleDraft(page: Page, onPageChanged: PageChanged) {
  const pageId = page.id;
  const [draft, setDraft] = useState<TitleDraft | null>(null);
  // The latest draft, for saves that finish or start after the render that asked for them.
  const draftRef = useRef<TitleDraft | null>(null);
  const [unsaved, setUnsaved] = useState<UnsavedTitle | null>(null);
  const [error, setError] = useState<{ pageId: string; message: string } | null>(null);
  const pageRef = useRef(page);
  useEffect(() => {
    pageRef.current = page;
  }, [page]);
  const inFlight = useRef<TitleDraft | null>(null);
  const queued = useRef(false);
  // A refused save reloads metadata to show the saved title. Leaving or closing the page ends that reload, so a
  // late answer cannot publish metadata for a page archived meanwhile. Saves themselves are never aborted: a title
  // saved as the member leaves still reaches the page tree.
  const refreshes = useRef<{ pageId: string; controller: AbortController } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    refreshes.current = { pageId, controller };
    return () => controller.abort();
  }, [pageId]);

  const current = draft?.pageId === pageId ? draft : null;
  const pending = unsaved?.pageId === pageId ? unsaved : null;
  const retryReady = pending !== null && pending.shownAt !== null && page.revision >= pending.shownAt;

  function putDraft(next: TitleDraft | null) {
    draftRef.current = next;
    setDraft(next);
  }

  async function submit(next: TitleDraft) {
    const shown = pageRef.current;
    const title = next.value.trim() || "Untitled";
    if (shown.id === next.pageId && title === shown.title) {
      if (draftRef.current === next) putDraft(null);
      return;
    }
    const refresh = refreshes.current?.pageId === next.pageId ? refreshes.current.controller.signal : undefined;
    inFlight.current = next;
    const requestedAt = pageRequestOrder();
    try {
      const result = await api<{ page: Page }>(`/api/pages/${encodeURIComponent(next.pageId)}`, {
        method: "PATCH",
        body: json({ title, revision: next.revision }),
      });
      // A draft typed during this save started from the same revision, and this save is the only change since.
      const latest = draftRef.current;
      if (latest === next) putDraft(null);
      else if (latest !== null && latest.pageId === next.pageId && latest.revision === next.revision)
        putDraft({ ...latest, revision: result.page.revision });
      setError(null);
      onPageChanged(result.page, requestedAt);
    } catch (cause) {
      const reason =
        cause instanceof ApiClientError && cause.status === 409
          ? cause.code === "stale_revision"
            ? "changed"
            : cause.code === "page_locked"
              ? "locked"
              : null
          : null;
      if (reason === null) {
        setError({ pageId: next.pageId, message: apiErrorMessage(cause, "The title could not be saved.") });
        return;
      }
      if (draftRef.current === next) putDraft(null);
      const refused: UnsavedTitle = { pageId: next.pageId, value: next.value, reason, shownAt: null };
      setUnsaved(refused);
      setError(null);
      if (refresh && !refresh.aborted) {
        const reloadedAt = pageRequestOrder();
        api<{ page: Page }>(`/api/pages/${encodeURIComponent(next.pageId)}`, { signal: refresh }).then(
          ({ page: latest }) => {
            if (refresh.aborted) return;
            setUnsaved((shownNow) => (shownNow === refused ? { ...refused, shownAt: latest.revision } : shownNow));
            onPageChanged(latest, reloadedAt);
          },
          () => {
            if (refresh.aborted) return;
            // Without the saved metadata, the first metadata newer than the refused save's can be reviewed.
            setUnsaved((shownNow) => (shownNow === refused ? { ...refused, shownAt: next.revision + 1 } : shownNow));
          },
        );
      }
    } finally {
      inFlight.current = null;
      if (queued.current) {
        queued.current = false;
        const latest = draftRef.current;
        if (latest !== null) void submit(latest);
      }
    }
  }

  /** Sends `next` now, or after the save in flight. */
  function send(next: TitleDraft) {
    if (inFlight.current === null) void submit(next);
    else if (inFlight.current !== next) queued.current = true;
  }

  return {
    /** The text the title field shows. */
    value: current?.value ?? page.title,
    error: error?.pageId === pageId ? error.message : "",
    unsaved: pending,
    /** Whether the field shows the saved metadata a refused title has to be reviewed against. */
    retryReady,
    /** Whether a typed or refused title would be lost by leaving. */
    dirty: current !== null || pending !== null,
    saving: () => inFlight.current !== null,
    change(value: string) {
      setError(null);
      const latest = draftRef.current;
      putDraft({ pageId, revision: latest?.pageId === pageId ? latest.revision : page.revision, value });
    },
    /** Saves the typed title, as the field loses focus. */
    save() {
      const latest = draftRef.current;
      if (latest !== null && latest.pageId === pageId) send(latest);
    },
    /** Saves the refused title over the saved one the page now shows. */
    retry() {
      if (pending === null || !retryReady) return;
      const next = { pageId, revision: page.revision, value: pending.value };
      setUnsaved(null);
      putDraft(next);
      send(next);
    },
    /** Keeps the saved title and forgets the refused one. */
    discard() {
      setUnsaved(null);
    },
    showError(message: string) {
      setError({ pageId, message });
    },
  };
}
