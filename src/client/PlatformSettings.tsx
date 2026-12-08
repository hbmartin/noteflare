import { OperatorSettingsView } from "./OperatorSettings";
import type { OperatorSettings } from "../shared/operator-settings";
import { useCallback, useEffect, useState } from "react";
import { api, apiErrorMessage, json } from "./api";
import { PlatformCosts } from "./PlatformCosts";
type Status = {
  operatorSettings?: OperatorSettings;
  capabilities: Record<string, { enabled: boolean; ready: boolean; missing: string[] }>;
  jobs: { kind: string; pending: number; oldestAt: number; failures: number }[];
  usage: { metric: string; period: string; amount: number }[];
  heatmapsEnabled: boolean;
  replication: boolean;
  queueConfigured: boolean;
  semantic: {
    indexedPages: number;
    storedChunks: number;
    installationStoredChunks: number;
    pendingPages: number;
    oldestPendingAt: number | null;
    buildingPages: number;
    today: { tokens: number; queries: number };
  };
  budgets: Record<string, number | null>;
  archive: { pending: number; oldestAt: number | null };
};
type AuditEvent = {
  id: string;
  committedAt: number;
  actorType: string;
  actorId: string | null;
  action: string;
  targetId: string | null;
  outcome: string;
  metadata?: Record<string, unknown>;
};
type AuditView = "all" | "security" | "failures";

const AUDIT_ACTION_LABELS: Record<string, string> = {
  "auth.password": "Password check",
  "auth.second_factor": "Second-factor check",
  "auth.recovery": "Account recovery",
  "auth.factor_added": "Authenticator or passkey added",
  "auth.factor_removed": "Authenticator or passkey removed",
  "auth.sign_out": "Signed out",
  "oauth_grant.revoke": "Connection revoked",
  "page.lock": "Page locked",
  "page.unlock": "Page unlocked",
};
const AUDIT_DETAIL_LABELS: Record<string, string> = {
  totp: "Authenticator code",
  passkey: "Passkey",
  recovery_code: "Recovery code",
  operator_reset: "Owner reset link",
  reauthentication: "Confirming identity",
  rate_limited: "Too many attempts",
  locked: "Account temporarily locked",
  unknown_credential: "Unrecognized passkey",
  code_reused: "Code already used",
  refresh_reuse: "Reused refresh token",
};

export function auditActionLabel(action: string) {
  return AUDIT_ACTION_LABELS[action] ?? action;
}
export function auditActorLabel(event: { actorId: string | null; actorType: string }) {
  return event.actorId ?? (event.actorType === "anonymous" ? "Unknown" : event.actorType);
}
export function auditDetails(metadata: Record<string, unknown> = {}) {
  return ["method", "reason"]
    .map((key) => metadata[key])
    .filter((value): value is string => typeof value === "string")
    .map((value) => AUDIT_DETAIL_LABELS[value] ?? value)
    .join(" · ");
}
type AuditPage = { events: AuditEvent[]; next: { before: number; beforeId: string } | null };
export function PlatformSettings() {
  const [status, setStatus] = useState<Status | null>(null),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [audit, setAudit] = useState<AuditPage | null>(null),
    [actor, setActor] = useState(""),
    [action, setAction] = useState(""),
    [view, setView] = useState<AuditView>("all");
  const load = useCallback(async () => {
    setStatus(await api<Status>("/api/platform"));
  }, []);
  useEffect(() => {
    let active = true;
    void api<Status>("/api/platform")
      .then((value) => {
        if (active) setStatus(value);
      })
      .catch((cause) => {
        if (active) setError(apiErrorMessage(cause, "Platform status is unavailable."));
      });
    return () => {
      active = false;
    };
  }, []);

  const filters = () =>
    new URLSearchParams({
      ...(actor ? { actor } : {}),
      ...(action ? { action } : {}),
      ...(view === "all" ? {} : { category: "security" }),
      ...(view === "failures" ? { outcome: "failure" } : {}),
    });
  async function browseAudit(next = false) {
    setError("");
    setBusy(true);
    try {
      const params = filters();
      if (next && audit?.next) {
        params.set("before", String(audit.next.before));
        params.set("beforeId", audit.next.beforeId);
      }
      setAudit(await api<AuditPage>(`/api/audit?${params}`));
    } catch (cause) {
      setError(apiErrorMessage(cause, "Audit events could not be loaded."));
    } finally {
      setBusy(false);
    }
  }
  async function change(path: string, method: string, body?: unknown) {
    setError("");
    setBusy(true);
    try {
      await api(path, { method, ...(body !== undefined ? { body: json(body) } : {}) });
      await load();
    } catch (cause) {
      setError(apiErrorMessage(cause, "The platform setting could not be saved."));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section id="settings-platform">
      <h2>Cloudflare platform</h2>
      <PlatformCosts />
      <p>
        Optional services use your Cloudflare account’s allowances. Budgets below are application limits; other
        applications may consume the same account quotas.
      </p>
      {error && <p role="alert">{error}</p>}
      <button
        disabled={busy}
        onClick={() => void load().catch((cause) => setError(apiErrorMessage(cause, "Status could not be refreshed.")))}
      >
        Refresh platform status
      </button>
      {status && (
        <>
          {status.operatorSettings && <OperatorSettingsView settings={status.operatorSettings} />}
          <table>
            <thead>
              <tr>
                <th>Capability</th>
                <th>Status</th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(status.capabilities).map(([name, value]) => (
                <tr key={name}>
                  <td>{name}</td>
                  <td>{value.ready ? "Ready" : value.enabled ? `Missing: ${value.missing.join(", ")}` : "Disabled"}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p>
            {status.replication ? "Read replication enabled" : "Primary database reads"} ·{" "}
            {status.queueConfigured ? "Platform queue configured" : "Durable alarm processing"}
          </p>
          <dl>
            {Object.entries(status.budgets).map(([name, value]) => (
              <div key={name}>
                <dt>{name}</dt>
                <dd>{value?.toLocaleString() ?? "Not configured"}</dd>
              </div>
            ))}
          </dl>
          <h3>Search indexing</h3>
          <p>
            {status.semantic.indexedPages.toLocaleString()} indexed pages ·{" "}
            {status.semantic.pendingPages.toLocaleString()} changes pending ·{" "}
            {status.semantic.buildingPages.toLocaleString()} pages being processed.
          </p>
          <p>
            {status.semantic.storedChunks.toLocaleString()} chunks in this workspace;{" "}
            {status.semantic.installationStoredChunks.toLocaleString()} of{" "}
            {status.budgets.semanticChunks?.toLocaleString()} reserved chunks across the installation.
          </p>
          <p>
            Today’s installation usage: {status.semantic.today.tokens.toLocaleString()} embedding tokens and{" "}
            {status.semantic.today.queries.toLocaleString()} meaning searches. Related pages and automatic writing
            sources use this same allowance.
          </p>
          {status.semantic.oldestPendingAt !== null && (
            <p>Oldest pending change: {new Date(status.semantic.oldestPendingAt).toLocaleString()}.</p>
          )}
          <h3>Background work</h3>
          {status.jobs.length ? (
            <ul>
              {status.jobs.map((job) => (
                <li key={job.kind}>
                  {job.kind}: {job.pending} pending, {job.failures} awaiting retry; oldest{" "}
                  {new Date(job.oldestAt).toLocaleString()}
                </li>
              ))}
            </ul>
          ) : (
            <p>No pending platform jobs.</p>
          )}
          <button disabled={busy || !status.jobs.length} onClick={() => void change("/api/platform/retry", "POST")}>
            Retry pending work
          </button>
          <p>{status.archive.pending} audit events awaiting verified archive storage.</p>
          <details>
            <summary>Recent application usage</summary>
            <ul>
              {status.usage.map((row) => (
                <li key={`${row.metric}:${row.period}`}>
                  {row.period} · {row.metric}: {row.amount.toLocaleString()}
                </li>
              ))}
            </ul>
          </details>
          <h3>Reading heatmaps</h3>
          <p>
            Members can opt in to section reading summaries. Only completed weeks with at least five distinct readers
            are shown to the page creator and workspace owners. Raw summaries expire after seven days.
          </p>
          <label>
            <input
              type="checkbox"
              checked={status.heatmapsEnabled}
              disabled={busy || !status.capabilities.heatmaps?.ready}
              onChange={(event) => void change("/api/platform", "PATCH", { heatmapsEnabled: event.target.checked })}
            />
            Enable member reading summaries
          </label>
          <h3>Audit log</h3>
          <label>
            Events
            <select value={view} onChange={(event) => setView(event.target.value as AuditView)}>
              <option value="all">All events</option>
              <option value="security">Sign-in and security</option>
              <option value="failures">Failed sign-in and security attempts</option>
            </select>
          </label>
          <label>
            Actor ID
            <input value={actor} onChange={(event) => setActor(event.target.value)} />
          </label>
          <label>
            Action
            <input value={action} onChange={(event) => setAction(event.target.value)} />
          </label>
          <button disabled={busy} onClick={() => void browseAudit()}>
            Search audit log
          </button>{" "}
          <a href={`/api/audit?${filters()}&format=csv`} download>
            Export this page as CSV
          </a>
          {audit && (
            <>
              <table>
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Actor</th>
                    <th>Action</th>
                    <th>Target</th>
                    <th>Outcome</th>
                    <th>Details</th>
                  </tr>
                </thead>
                <tbody>
                  {audit.events.map((event) => (
                    <tr key={event.id}>
                      <td>{new Date(event.committedAt).toLocaleString()}</td>
                      <td>{auditActorLabel(event)}</td>
                      <td title={event.action}>{auditActionLabel(event.action)}</td>
                      <td>{event.targetId}</td>
                      <td>{event.outcome}</td>
                      <td>{auditDetails(event.metadata)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button disabled={busy || !audit.next} onClick={() => void browseAudit(true)}>
                Older events
              </button>
            </>
          )}
        </>
      )}
    </section>
  );
}
