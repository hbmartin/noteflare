import { useEffect, useState, type FormEvent } from "react";
import type { Job, Page } from "../shared/types";
import { api, apiErrorMessage, json } from "./api";

/** Copies a page next to its source. Comment threads come along only when asked. */
export function DuplicateDialog({
  page,
  onClose,
  onQueued,
}: {
  page: Page;
  onClose: () => void;
  onQueued: (job: Job) => void;
}) {
  const [includeComments, setIncludeComments] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const commentsAvailable = page.kind !== "table";

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const result = await api<{ job: Job }>(`/api/pages/${encodeURIComponent(page.id)}/duplicate`, {
        method: "POST",
        body: json({ includeComments: commentsAvailable && includeComments }),
      });
      onQueued(result.job);
    } catch (cause) {
      setError(apiErrorMessage(cause, "The page could not be duplicated."));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="activity-scrim" aria-hidden="true" onClick={onClose} />
      <dialog className="export-dialog" open aria-modal="true" aria-labelledby="duplicate-title">
        <header>
          <div>
            <p className="eyebrow">Make a copy</p>
            <h2 id="duplicate-title">Duplicate “{page.title || "Untitled"}”</h2>
          </div>
          <button className="icon-button" aria-label="Close duplicate" onClick={onClose} autoFocus>
            ×
          </button>
        </header>
        <form onSubmit={(event) => void submit(event)}>
          <p>
            The copy appears right after the original, with its content, files, tags and cover. Child pages are not
            copied.
          </p>
          {commentsAvailable && (
            <label className="portable-option" htmlFor="duplicate-comments">
              <input
                id="duplicate-comments"
                type="checkbox"
                checked={includeComments}
                onChange={(event) => setIncludeComments(event.target.checked)}
              />
              <strong>Include comments</strong>
              <small>Copy comment threads and replies without notifying anyone.</small>
            </label>
          )}
          {error && (
            <p className="form-error" role="alert">
              {error}
            </p>
          )}
          <footer>
            <button type="button" className="quiet-button" onClick={onClose}>
              Cancel
            </button>
            <button type="submit" className="primary-small" disabled={busy}>
              {busy ? "Starting…" : "Duplicate"}
            </button>
          </footer>
        </form>
      </dialog>
    </>
  );
}
