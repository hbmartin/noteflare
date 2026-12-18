import { useCallback, useEffect, useState } from "react";
import { api, apiErrorMessage, type ApiInit } from "./api";
import { LIVE_ACCESS_PENDING_NOTICE, liveAccessPending } from "./realtime-access-status";

export type SessionSummary = {
  id: string;
  current: boolean;
  device: string;
  network: string | null;
  signedInAt: number;
  lastActiveAt: number;
};
export type SessionList = { sessions: SessionSummary[]; total: number };

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const moment = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The member's own signed-in browsers, with sign-out for any but this one. */
export function SessionsSettings() {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null),
    [total, setTotal] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const load = useCallback(
    () =>
      api<SessionList>("/api/sessions").then((data) => {
        setSessions(data.sessions);
        setTotal(data.total);
      }),
    [],
  );
  useEffect(() => {
    void load().catch((cause) => setError(apiErrorMessage(cause, "Signed-in devices could not be loaded.")));
  }, [load]);
  async function signOut(action: (init: ApiInit) => Promise<{ count: number }>, describe: (count: number) => string) {
    setBusy(true);
    setError("");
    setNotice("");
    let pending = false;
    try {
      const { count } = await action({
        onResponseHeaders: (headers) => {
          pending = liveAccessPending(headers);
        },
      });
      setNotice(pending ? `${describe(count)} ${LIVE_ACCESS_PENDING_NOTICE}` : describe(count));
    } catch (cause) {
      setError(apiErrorMessage(cause, "The session could not be signed out. Try again."));
    } finally {
      await load().catch(() => setError("Signed-in devices could not be refreshed."));
      setBusy(false);
    }
  }
  const others = sessions?.filter((session) => !session.current) ?? [];
  const hidden = Math.max(0, total - (sessions?.length ?? 0));
  return (
    <section className="sessions-settings" aria-labelledby="signed-in-devices">
      <h3 id="signed-in-devices">Signed-in devices</h3>
      <p className="muted">
        Sign out a browser you no longer use or do not recognize. It cannot load anything more, and pages already open
        on it close once live access updates. Networks are shown approximately, and last activity is updated about once
        a day.
      </p>
      {error && (
        <p role="alert" className="form-error">
          {error}
        </p>
      )}
      <p aria-live="polite">{notice}</p>
      <ul className="session-list">
        {sessions?.map((session) => (
          <li key={session.id}>
            <div>
              <strong>
                {session.device}
                {session.current && <span className="session-current">This device</span>}
              </strong>
              <small>
                {[
                  session.network && `Network ${session.network}`,
                  `Last active ${day.format(session.lastActiveAt)}`,
                  `Signed in ${moment.format(session.signedInAt)}`,
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </small>
            </div>
            {!session.current && (
              <button
                type="button"
                disabled={busy}
                aria-label={`Sign out ${session.device}, signed in ${moment.format(session.signedInAt)}`}
                onClick={() =>
                  void signOut(
                    (init) => api(`/api/sessions/${encodeURIComponent(session.id)}`, { ...init, method: "DELETE" }),
                    () => `Signed out ${session.device}.`,
                  )
                }
              >
                Sign out
              </button>
            )}
          </li>
        ))}
      </ul>
      {hidden > 0 && (
        <p className="muted">
          {hidden} more signed-in {hidden === 1 ? "session is" : "sessions are"} not shown. Sign out all other sessions
          includes {hidden === 1 ? "it" : "them"}.
        </p>
      )}
      {(others.length > 0 || hidden > 0) && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (confirm("Sign out every other browser? This device stays signed in."))
              void signOut(
                (init) => api("/api/sessions/sign-out-others", { ...init, method: "POST" }),
                (count) => `Signed out ${count} other ${count === 1 ? "session" : "sessions"}.`,
              );
          }}
        >
          Sign out all other sessions
        </button>
      )}
    </section>
  );
}
