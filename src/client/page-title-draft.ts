import { useEffect, useRef, useState } from "react";
import type { Page } from "../shared/types";
import { ApiClientError, api, apiErrorMessage, json } from "./api";

/** A title being typed, and the page revision it started from. */
type TitleDraft = { pageId: string; revision: number; value: string };

/**
 * A title the server refused because the page changed or was locked first. The field shows the saved title again,
 * and this one waits until the member saves it explicitly or keeps the saved title.
 */
export type UnsavedTitle = { pageId: string; value: string; reason: "changed" | "locked" };

/**
 * The editable title of an open page. A draft keeps its text, and the revision it started from, through any
 * metadata that arrives before it is saved, and saving sends that revision. If the page changed or was locked
 * meanwhile, the field shows the saved title, and the refused title is kept apart as `unsaved`. Leaving the field
 * never saves it; only `retry` does, against the page as shown.
 */
export function usePageTitleDraft(page: Page, onPageChanged: (page: Page) => void) {
  const [draft, setDraft] = useState<TitleDraft | null>(null);
  const [unsaved, setUnsaved] = useState<UnsavedTitle | null>(null);
  const [error, setError] = useState<{ pageId: string; message: string } | null>(null);
  const saving = useRef(0);
  const submitting = useRef<TitleDraft | null>(null);
  // A refused save reloads metadata to show the saved title. Leaving or closing the page ends that reload, so a
  // late answer cannot publish metadata for a page archived meanwhile. Saves themselves are never aborted: a title
  // saved as the member leaves still reaches the page tree.
  const pageId = page.id;
  const refreshes = useRef<{ pageId: string; controller: AbortController } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    refreshes.current = { pageId, controller };
    return () => controller.abort();
  }, [pageId]);

  const current = draft?.pageId === page.id ? draft : null;
  const pending = unsaved?.pageId === page.id ? unsaved : null;

  async function submit(next: TitleDraft) {
    const title = next.value.trim() || "Untitled";
    if (title === page.title) {
      setDraft((latest) => (latest === next ? null : latest));
      return;
    }
    const refresh = refreshes.current?.pageId === next.pageId ? refreshes.current.controller.signal : undefined;
    submitting.current = next;
    saving.current += 1;
    try {
      const result = await api<{ page: Page }>(`/api/pages/${encodeURIComponent(next.pageId)}`, {
        method: "PATCH",
        body: json({ title, revision: next.revision }),
      });
      setDraft((latest) => (latest === next ? null : latest));
      setUnsaved((latest) => (latest?.pageId === next.pageId ? null : latest));
      setError(null);
      onPageChanged(result.page);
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
      setDraft((latest) => (latest === next ? null : latest));
      setUnsaved({ pageId: next.pageId, value: next.value, reason });
      setError(null);
      if (refresh && !refresh.aborted) {
        api<{ page: Page }>(`/api/pages/${encodeURIComponent(next.pageId)}`, { signal: refresh }).then(
          ({ page: latest }) => {
            if (!refresh.aborted) onPageChanged(latest);
          },
          () => {
            // The saved title then follows the next metadata the page receives.
          },
        );
      }
    } finally {
      saving.current -= 1;
      if (submitting.current === next) submitting.current = null;
    }
  }

  return {
    /** The text the title field shows. */
    value: current?.value ?? page.title,
    error: error?.pageId === page.id ? error.message : "",
    unsaved: pending,
    /** Whether a typed or refused title would be lost by leaving. */
    dirty: current !== null || pending !== null,
    saving: () => saving.current > 0,
    change(value: string) {
      setError(null);
      setDraft((latest) => ({
        pageId: page.id,
        revision: latest?.pageId === page.id ? latest.revision : page.revision,
        value,
      }));
    },
    /** Saves the typed title, as the field loses focus. */
    save() {
      if (current !== null && submitting.current !== current) void submit(current);
    },
    /** Saves the refused title over the saved one the page now shows. */
    retry() {
      if (pending === null) return;
      const next = { pageId: page.id, revision: page.revision, value: pending.value };
      setUnsaved(null);
      setDraft(next);
      void submit(next);
    },
    /** Keeps the saved title and forgets the refused one. */
    discard() {
      setUnsaved(null);
    },
    showError(message: string) {
      setError({ pageId: page.id, message });
    },
  };
}
