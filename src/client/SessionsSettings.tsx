import { useCallback, useEffect, useState } from "react";
import { api, apiErrorMessage } from "./api";

export type SessionSummary = {
  id: string;
  current: boolean;
  device: string;
  network: string | null;
  signedInAt: number;
  lastActiveAt: number;
};

const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" });
const moment = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/** The member's own signed-in browsers, with sign-out for any but this one. */
export function SessionsSettings() {
  const [sessions, setSessions] = useState<SessionSummary[] | null>(null),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(""),
    [notice, setNotice] = useState("");
  const load = useCallback(
    () => api<{ sessions: SessionSummary[] }>("/api/sessions").then((data) => setSessions(data.sessions)),
    [],
  );
  useEffect(() => {
    void load().catch((cause) => setError(apiErrorMessage(cause, "Signed-in devices could not be loaded.")));
  }, [load]);
  async function signOut(action: () => Promise<{ count: number }>, describe: (count: number) => string) {
    setBusy(true);
    setError("");
    setNotice("");
    try {
      setNotice(describe((await action()).count));
    } catch (cause) {
      setError(apiErrorMessage(cause, "The session could not be signed out. Try again."));
    } finally {
      await load().catch(() => setError("Signed-in devices could not be refreshed."));
      setBusy(false);
    }
  }
  const others = sessions?.filter((session) => !session.current) ?? [];
  return (
    <section className="sessions-settings" aria-labelledby="signed-in-devices">
      <h3 id="signed-in-devices">Signed-in devices</h3>
      <p className="muted">
        Sign out a browser you no longer use or do not recognize. It loses access at once, including pages already open.
        Networks are shown approximately, and last activity is updated about once a day.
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
                    () => api(`/api/sessions/${encodeURIComponent(session.id)}`, { method: "DELETE" }),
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
      {others.length > 0 && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (confirm("Sign out every other browser? This device stays signed in."))
              void signOut(
                () => api("/api/sessions/sign-out-others", { method: "POST" }),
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
