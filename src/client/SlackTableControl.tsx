import { useCallback, useEffect, useRef, useState } from "react";
import type { TableView } from "../shared/table-protocol";
import type { SlackTablePost, SlackTables } from "../shared/types";
import { api, apiErrorMessage, json } from "./api";

const POLL_MS = 3000;
const STATES: Record<SlackTablePost["state"], string> = {
  posting: "Posting…",
  live: "Live",
  stopping: "Removing…",
  failed: "Not posted",
};
const settling = (post: SlackTablePost) => post.state === "posting" || post.state === "stopping";

/**
 * Posts a saved view to Slack, where it follows later edits, and lists where the table is shown. Someone who can no
 * longer edit the table can still find and stop what they posted.
 */
export function SlackTableControl({
  pageId,
  canPost,
  view,
  views,
}: {
  pageId: string;
  canPost: boolean;
  view: TableView | null;
  views: TableView[];
}) {
  const path = `/api/pages/${encodeURIComponent(pageId)}/slack-tables`;
  const [open, setOpen] = useState(false);
  const [tables, setTables] = useState<SlackTables | null>(null);
  const [channelId, setChannelId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  // Kept until Slack accepts the request, so pressing Post again after a lost answer cannot post twice.
  const attempt = useRef<{ target: string; id: string } | null>(null);
  const latest = useRef(0);

  const run = useCallback(async (request: () => Promise<SlackTables>, failure: string) => {
    const sequence = ++latest.current;
    try {
      const result = await request();
      if (sequence !== latest.current) return false;
      setTables(result);
      setError("");
      return true;
    } catch (cause) {
      if (sequence !== latest.current) return false;
      setError(apiErrorMessage(cause, failure));
      // A new copy lets the effect below schedule another check after a failed one.
      setTables((current) => current && { ...current });
      return false;
    }
  }, []);
  const load = useCallback(() => run(() => api<SlackTables>(path), "Slack posts could not be loaded."), [path, run]);
  const change = async (request: () => Promise<SlackTables>, failure: string) => {
    setBusy(true);
    const changed = await run(request, failure);
    setBusy(false);
    return changed;
  };

  useEffect(() => {
    if (!open || busy || !tables?.posts.some(settling)) return undefined;
    const timer = window.setTimeout(() => void load(), POLL_MS);
    return () => window.clearTimeout(timer);
  }, [open, busy, tables, load]);

  const title = canPost ? "Post to Slack" : "Slack posts";
  const channels = tables?.channels ?? [];
  const channel = channels.find((candidate) => candidate.id === channelId) ?? channels[0];
  const shared = view !== null && view.ownerId === null && !view.invalid;
  const post = async () => {
    if (!view || !channel) return;
    const target = `${view.id}:${channel.id}`;
    if (attempt.current?.target !== target) attempt.current = { target, id: crypto.randomUUID() };
    const { id } = attempt.current;
    const posted = await change(
      () => api<SlackTables>(path, { method: "POST", body: json({ id, viewId: view.id, channelId: channel.id }) }),
      "This view could not be posted to Slack.",
    );
    if (posted) attempt.current = null;
  };

  return (
    <div className="forms-control">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          if (!open) void load();
        }}
      >
        {title}
      </button>
      {open && error && <p role="alert">{error}</p>}
      {open && !tables && !error && <output>Loading Slack posts…</output>}
      {open && tables && (
        <section aria-label={title}>
          <h3>{title}</h3>
          {!canPost ? (
            tables.posts.length === 0 && <p>This table is not posted in Slack.</p>
          ) : tables.status === "unavailable" ? (
            <p>Slack is not connected to this workspace. An owner can connect it in Settings.</p>
          ) : tables.status === "disconnected" ? (
            <p>Connect your Slack account in Settings to post this table.</p>
          ) : !shared ? (
            <p>
              {view?.invalid
                ? "Repair this view before posting it."
                : view
                  ? "This view is personal. Choose one that everyone with access to the table can see."
                  : "Choose a saved view above to post it."}
            </p>
          ) : !channel ? (
            <p>No channel is available. A workspace owner can map one to this table's space in Slack settings.</p>
          ) : (
            <>
              <p>
                Everyone in the channel can read this view, even people who cannot open the table. Edits appear in Slack
                within about a minute.
              </p>
              <label>
                Channel
                <select value={channel.id} disabled={busy} onChange={(event) => setChannelId(event.target.value)}>
                  {channels.map((candidate) => (
                    <option key={candidate.id} value={candidate.id}>
                      #{candidate.name}
                    </option>
                  ))}
                </select>
              </label>
              <button type="button" disabled={busy} onClick={() => void post()}>
                Post “{view.name}”
              </button>
            </>
          )}
          {tables.posts.length > 0 && (
            <ul aria-label="Slack posts">
              {tables.posts.map((item) => {
                const name = views.find((candidate) => candidate.id === item.viewId)?.name ?? "Removed view";
                return (
                  <li key={item.id}>
                    <span>
                      {name} in {item.channelName}: {STATES[item.state]}
                    </span>
                    {item.problem && (
                      <p>{item.state === "live" ? `The last update failed. ${item.problem}` : item.problem}</p>
                    )}
                    {item.canStop && item.state !== "stopping" && (
                      <button
                        type="button"
                        aria-label={
                          item.state === "failed"
                            ? `Dismiss ${name} in ${item.channelName}`
                            : `Stop sharing ${name} in ${item.channelName}`
                        }
                        disabled={busy}
                        onClick={() =>
                          void change(
                            () => api<SlackTables>(`${path}/${encodeURIComponent(item.id)}`, { method: "DELETE" }),
                            "This Slack post could not be removed.",
                          )
                        }
                      >
                        {item.state === "failed" ? "Dismiss" : "Stop sharing"}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
        </section>
      )}
    </div>
  );
}
