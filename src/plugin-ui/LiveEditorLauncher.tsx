import { useEffect, useRef, useState } from "react";
import { LIVE_EDITOR_PATH, LIVE_REVIEW_PATH, type PluginDocument } from "../shared/plugin-contracts";
import type { PluginApi } from "./api";

export type LiveEditorLauncherProps = { page: PluginDocument; api: PluginApi; disabled: boolean; onClose: () => void };

export function LiveEditorLauncher({ page, api, disabled, onClose }: LiveEditorLauncherProps) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" disabled={disabled} onClick={() => setOpen(true)}>
        Open live editor
      </button>
      {open && (
        <LiveEditorDialog
          key={page.id}
          page={page}
          api={api}
          onClose={() => {
            setOpen(false);
            onClose();
          }}
        />
      )}
    </>
  );
}

function LiveEditorDialog({ page, api, onClose }: Omit<LiveEditorLauncherProps, "disabled">) {
  const dialog = useRef<HTMLDialogElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [review, setReview] = useState("");
  const [error, setError] = useState("");
  const [pending, setPending] = useState(false);
  const origin = new URL(page.url).origin;
  const url = new URL(LIVE_EDITOR_PATH, origin);
  url.searchParams.set("page", page.id);
  url.searchParams.set("host", window.origin);
  useEffect(() => {
    const modal = dialog.current!;
    modal.showModal();
    let active = true;
    let requested = false;
    const timer = window.setTimeout(() => {
      const origins = [window.origin, ...Array.from(window.location.ancestorOrigins ?? [])];
      setError(
        requested
          ? "The approval request timed out. Reopen the page to try again."
          : "The editor could not load. Check the allowed frame origins for this client. " + origins.join(" · "),
      );
    }, 30000);
    const receive = (event: MessageEvent) => {
      if (event.origin !== origin || event.source !== frame.current?.contentWindow) return;
      const message = event.data;
      if (message?.type === "live-status") {
        setReview("");
        setPending(message.pending === true);
        return;
      }
      if (requested || message?.type !== "live-request" || !/^[0-9a-f]{64}$/.test(message.challenge)) return;
      requested = true;
      void api
        .prepareLiveEditor(page.id, message.challenge)
        .then(({ id }) => {
          if (!active) return;
          window.clearTimeout(timer);
          setError("");
          setReview(new URL(LIVE_REVIEW_PATH + id, origin).href);
          frame.current?.contentWindow?.postMessage({ type: "live-request-id", id }, origin);
        })
        .catch(() => {
          window.clearTimeout(timer);
          if (active) setError("Unable to request a live session. Reconnect NoteFlare and try again.");
        });
    };
    window.addEventListener("message", receive);
    return () => {
      active = false;
      window.clearTimeout(timer);
      window.removeEventListener("message", receive);
      modal.close();
    };
  }, [api, origin, page.id]);
  return (
    <dialog
      ref={dialog}
      className="live-editor-dialog"
      aria-label="Live NoteFlare editor"
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onClose();
      }}
    >
      <header>
        {review && (
          <button
            onClick={() => void api.link(review).catch(() => setError("Unable to open the approval. Try again."))}
          >
            Approve in NoteFlare ↗
          </button>
        )}
        {error && <span role="alert">{error}</span>}
        {pending && <output>Saving changes…</output>}
        <button disabled={pending} onClick={onClose}>
          Back to preview
        </button>
      </header>
      {/* The editor runs on a separate site from the widget and needs its own origin for the live session. */}
      {origin !== window.origin && (
        // oxlint-disable-next-line react/iframe-missing-sandbox
        <iframe ref={frame} title="NoteFlare web editor" sandbox="allow-scripts allow-same-origin" src={url.href} />
      )}
    </dialog>
  );
}
