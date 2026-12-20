import { useEffect, useState } from "react";
import { sha256Hex } from "../shared/import-integrity";
import type { ClientMemberContext } from "../shared/types";
import { createNetworkCollaboration, type NetworkCollaborationBundle } from "./collaboration";
import { CollaborativeEditor } from "./EditorPage";

type Session = {
  member: ClientMemberContext;
  page: { id: string; title: string; epoch: number; locked: boolean };
  expiresAt: number;
};

function report(host: string, pending: boolean) {
  window.parent.postMessage({ type: "live-status", pending }, host);
}

export function LiveDocument() {
  const params = new URLSearchParams(window.location.search);
  const host = params.get("host") ?? "";
  const pageId = params.get("page");
  const [error, setError] = useState("");
  const [session, setSession] = useState<(Session & { id: string }) | null>(null);
  useEffect(() => {
    if (!host || !pageId || window.parent === window) return undefined;
    const verifier = crypto.randomUUID();
    const controller = new AbortController();
    const signal = controller.signal;
    let timer: number;
    const finish = (message: string) => {
      if (signal.aborted) return;
      report(host, false);
      setError(message);
    };
    async function redeem(id: string) {
      const url = "/api/chatgpt/live/" + id;
      const response = await fetch(url, { method: "POST", headers: { "x-noteflare-verifier": verifier }, signal });
      if (response.status === 202) {
        if (!signal.aborted) timer = window.setTimeout(() => check(id), 2000);
        return;
      }
      if (!response.ok) return finish("Approval declined or expired. Return to the preview to start again.");
      const result = await fetch(url, { signal });
      if (!result.ok)
        return finish("The embedded session could not be confirmed. Check the browser’s cookie settings.");
      const data: Session = await result.json();
      if (data.page.id !== pageId) return finish("The approved document has changed. Open it again.");
      if (!signal.aborted) {
        report(host, false);
        setSession({ ...data, id });
      }
    }
    function check(id: string) {
      void redeem(id).catch(() => finish("Unable to connect to NoteFlare. Return to the preview to try again."));
    }
    const onMessage = (event: MessageEvent) => {
      if (event.source !== window.parent || event.origin !== host || event.data?.type !== "live-request-id") return;
      const id = event.data.id;
      if (typeof id !== "string" || !/^[0-9a-f-]{36}$/.test(id)) return;
      window.removeEventListener("message", onMessage);
      check(id);
    };
    window.addEventListener("message", onMessage);
    void sha256Hex(verifier)
      .then((challenge) => {
        if (!signal.aborted) window.parent.postMessage({ type: "live-request", challenge }, host);
      })
      .catch(() => finish("Open the live editor from the NoteFlare sidebar."));
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      window.removeEventListener("message", onMessage);
    };
  }, [host, pageId]);
  if (error || !host || !pageId || window.parent === window)
    return (
      <p className="startup-splash" role="alert">
        {error || "Open this document from the NoteFlare sidebar."}
      </p>
    );
  if (!session) return <p className="startup-splash">Approve the live session in your signed-in NoteFlare tab.</p>;
  return <LiveRoom session={session} host={host} />;
}

function LiveRoom({ session, host }: { session: Session & { id: string }; host: string }) {
  const { member, page, id, expiresAt } = session;
  const [bundle, setBundle] = useState<NetworkCollaborationBundle>();
  const [status, setStatus] = useState<"offline" | "connecting" | "connected">("connecting");
  const [locked, setLocked] = useState(page.locked);
  const [error, setError] = useState("");
  const [ended, setEnded] = useState(false);
  const [pending, setPending] = useState(false);
  const viewer = member.role === "viewer";
  useEffect(() => {
    let active = true;
    const room = createNetworkCollaboration(page.id, page.epoch, setStatus, viewer, id);
    void room.ready.then(() => {
      if (active) setBundle(room);
    });
    function update() {
      if (!active) return;
      setPending(room.hasUnsyncedChanges);
      report(host, room.hasUnsyncedChanges);
    }
    const message = (raw: string) => {
      update();
      try {
        const notice = JSON.parse(raw);
        if (notice.type === "page-lock" && typeof notice.locked === "boolean") setLocked(notice.locked);
        if (notice.type === "document-schema-upgrade" || (notice.type === "document-size" && notice.readOnly)) {
          setError("Open this document in NoteFlare to continue editing.");
        }
      } catch {
        /* Ignore unknown room messages. */
      }
    };
    function end() {
      if (!active) return;
      room.suspend();
      setEnded(true);
      report(host, false);
    }
    const closed = (event: CloseEvent) => {
      if ([4403, 4410, 4412].includes(event.code)) end();
    };
    const expiry = window.setTimeout(end, Math.max(0, expiresAt - Date.now()));
    room.doc.on("update", update);
    room.provider.on("custom-message", message);
    room.provider.on("connection-close", closed);
    return () => {
      active = false;
      window.clearTimeout(expiry);
      room.doc.off("update", update);
      room.provider.off("custom-message", message);
      room.provider.off("connection-close", closed);
      room.destroy();
    };
  }, [host, page.id, page.epoch, id, viewer, expiresAt]);
  if (ended)
    return (
      <p role="alert" className="startup-splash">
        Live session ended. {pending && "Some edits could not be confirmed. "}Return to the preview to reconnect.
      </p>
    );
  const connected = status === "connected" && Boolean(bundle?.synced);
  const editable = connected && !viewer && !locked && !error;
  return (
    <main className="page-canvas" data-document-page-id={page.id}>
      <div className="document-layout">
        <article className="document-paper">
          <output className={`sync-state sync-${status}`}>
            <i />
            {!connected ? "Connecting…" : !editable ? "Read only" : pending ? "Saving…" : "Live · synced"}
          </output>
          <h1 className="page-title">{page.title}</h1>
          {error && <p role="alert">{error}</p>}
          {bundle && (
            <CollaborativeEditor
              embedded
              bundle={bundle}
              member={member}
              editable={editable}
              retainUploads={false}
              connected={connected}
              offline={!connected}
              pageId={page.id}
              title={page.title}
              contentEpoch={page.epoch}
              isTemplate={false}
              onError={setError}
              commentsOpen={false}
              commentsRevision={0}
              panelTarget={null}
              writingOpen={false}
              onPageCreated={() => {}}
              onWritingLaunchDelivered={() => {}}
              onWritingOpen={() => {}}
              onWritingClose={() => {}}
            />
          )}
        </article>
      </div>
    </main>
  );
}
