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

/** What the title field shows while a refused title waits: the saved title, newer text typed since, or neither yet. */
export type UnsavedTitleShown = "saved" | "draft" | "loading";

/**
 * The editable title of an open page. A draft keeps its text, and the revision it started from, through any
 * metadata that arrives before it is saved, and saving sends that revision. Saves go one at a time: one asked for
 * while another is in flight waits for it, and drafts continue from the revision that save committed. If the page
 * changed or was locked first, the refused title is kept apart as `unsaved` and nothing waiting is sent. Leaving the
 * field never saves a refused title; only `retry` does, once the field shows the saved title.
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
  // The draft the member saved while another save was in flight. Text typed after that waits for its own save.
  const queued = useRef<TitleDraft | null>(null);
  // The title the last save committed, which the page can show only after the render that follows it.
  const confirmed = useRef<{ pageId: string; title: string; revision: number } | null>(null);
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
  const unsavedShown: UnsavedTitleShown =
    current !== null
      ? "draft"
      : pending !== null && pending.shownAt !== null && page.revision >= pending.shownAt
        ? "saved"
        : "loading";

  function putDraft(next: TitleDraft | null) {
    draftRef.current = next;
    setDraft(next);
  }

  /** The newest title this page is known to have, from metadata or from the last save. */
  function known(forPage: string) {
    const shown = pageRef.current.id === forPage ? pageRef.current : null;
    const saved = confirmed.current?.pageId === forPage ? confirmed.current : null;
    if (saved !== null && (shown === null || saved.revision > shown.revision)) return saved;
    return shown;
  }

  function drain() {
    const next = queued.current;
    queued.current = null;
    if (next !== null) void submit(next);
  }

  async function submit(next: TitleDraft) {
    const title = next.value.trim() || "Untitled";
    const latest = known(next.pageId);
    // Metadata at least as recent as the draft already has its title.
    if (latest !== null && latest.revision >= next.revision && latest.title === title) {
      if (draftRef.current === next) putDraft(null);
      drain();
      return;
    }
    const refresh = refreshes.current?.pageId === next.pageId ? refreshes.current.controller.signal : undefined;
    inFlight.current = next;
    const requestedAt = pageRequestOrder();
    let result: { page: Page };
    try {
      result = await api<{ page: Page }>(`/api/pages/${encodeURIComponent(next.pageId)}`, {
        method: "PATCH",
        body: json({ title, revision: next.revision }),
      });
    } catch (cause) {
      inFlight.current = null;
      refused(next, cause, refresh);
      return;
    }
    inFlight.current = null;
    // The server commits a title only at the revision it was sent with, and moves it on by one. The response can
    // already carry a later save by someone else, which drafts must not skip past.
    const committed = next.revision + 1;
    confirmed.current = { pageId: next.pageId, title, revision: committed };
    const rebase = (later: TitleDraft | null) =>
      later !== null && later.pageId === next.pageId && later.revision === next.revision
        ? { ...later, revision: committed }
        : later;
    const typed = draftRef.current;
    const waiting = queued.current;
    if (typed === next) putDraft(null);
    else putDraft(rebase(typed));
    queued.current = waiting === typed ? draftRef.current : rebase(waiting);
    setError(null);
    onPageChanged(result.page, requestedAt);
    drain();
  }

  function refused(next: TitleDraft, cause: unknown, refresh: AbortSignal | undefined) {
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
      // Nothing was committed, so a title saved meanwhile still starts from a current revision.
      drain();
      return;
    }
    // A title saved or typed meanwhile started from metadata the server just refused. It stays in the field, unsent,
    // until the member saves it again.
    queued.current = null;
    if (draftRef.current === next) putDraft(null);
    const kept: UnsavedTitle = { pageId: next.pageId, value: next.value, reason, shownAt: null };
    setUnsaved(kept);
    setError(null);
    if (!refresh || refresh.aborted) return;
    const reloadedAt = pageRequestOrder();
    api<{ page: Page }>(`/api/pages/${encodeURIComponent(next.pageId)}`, { signal: refresh }).then(
      ({ page: latest }) => {
        if (refresh.aborted) return;
        setUnsaved((shownNow) => (shownNow === kept ? { ...kept, shownAt: latest.revision } : shownNow));
        onPageChanged(latest, reloadedAt);
      },
      () => {
        if (refresh.aborted) return;
        // Without the saved metadata, the first metadata newer than the refused save's can be reviewed.
        setUnsaved((shownNow) => (shownNow === kept ? { ...kept, shownAt: next.revision + 1 } : shownNow));
      },
    );
  }

  /** Sends `next` now, or after the save in flight. */
  function send(next: TitleDraft) {
    if (inFlight.current === null) void submit(next);
    else if (inFlight.current !== next) queued.current = next;
  }

  return {
    /** The text the title field shows. */
    value: current?.value ?? page.title,
    error: error?.pageId === pageId ? error.message : "",
    unsaved: pending,
    /** What the field shows while `unsaved` waits. */
    unsavedShown,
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
    /** Saves the refused title over the saved one the field now shows. */
    retry() {
      if (pending === null || unsavedShown !== "saved") return;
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
