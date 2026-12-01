import { retiredPublicationSnapshots } from "./publication-snapshots";
import { restartablePublicationFailure, publicationNeedsJob } from "./publication-failure";
import { DurableObject } from "cloudflare:workers";
import type { Env } from "./env";
import {
  dispatchIncarnationOrder,
  isTokenlessDispatchSnapshot,
  isValidDispatchIncarnation,
  platformJobDeadlineSql,
  queueDispatchCooldownKey,
  QUEUE_REDISPATCH_GRACE_MS,
  recoverPlatformJobs,
  readDispatchCooldownMatches,
  type DispatchCooldownMatch,
  type PlatformHandlers,
  type QueueDispatchCooldown,
  type QueueDispatchDeadlineWrite,
  type QueueDispatchFailureReport,
  type QueueDispatchOutcomes,
  type QueueDispatchSnapshot,
} from "./platform-jobs";
import { handleSemanticJob, sweepSemanticJobs, semanticEnabled, unclaimedSemanticWork } from "./semantic";
import { processPublicationBuildJob } from "./publication-builder";
import { enqueuePendingPublications, processHostnameSyncJob } from "./publications";
import { processImageDerivativeJob, cleanupImageDerivatives } from "./images";
import { runKeyRotationJob } from "./secrets";
import { archiveAudit, exportAuditToBasin, withAuditRequest } from "./audit";
import { cleanupShareAccess } from "./share-access";
import { finalizeHeatmaps } from "./heatmaps";
import { cleanupPublicForms } from "./forms";
import { cleanupPublicationArtifacts, cleanupPublicationHostnames } from "./publication-storage";
import { cleanupPublicCache } from "./public-cache";
import { logger } from "./observability";
import {
  aiGenerationAccessObjectName,
  authorizeAiGeneration,
  type AiGenerationAccessRequest,
  type AiGenerationAccessResult,
} from "./ai-generation-access";

export { wakePlatform } from "./platform-wakeup";

type MaintenanceSchedule = {
  active: boolean;
  running: boolean;
  scanning: boolean;
  notBefore: number;
  wakeAt: number | null;
  wakeKind?: "immediate" | "deadline";
  jobRetryAt?: number | null;
  jobDeadlineRead?: { id: string; wakeAt: number | null };
  jobDeadlineRefreshed?: true;
  retries?: Record<string, { attempts: number; at: number }>;
};

const dispatchCooldownKey = "queueDispatchCooldowns";
const dispatchCooldownResetAppliedKey = "queueDispatchCooldownResetAppliedWhilePaused";
const dispatchCooldownMaxMs = 3_600_000;
const dispatchCooldownProbeIntervalMs = 60_000;
const restorePausePollMs = 60_000;
const maxDispatchCooldowns = 100;
const maxReportedDispatchFailures = 10;
const maxAmbiguousDispatchCooldowns = 10;

const isSafeInteger = (value: unknown): value is number => Number.isSafeInteger(value);

type DispatchCooldownEvidence = {
  minimumRevisions: ReadonlyMap<string, number>;
  latestIncarnationOrders: ReadonlyMap<string, string>;
  tokenizedIds: ReadonlySet<string>;
};

type DispatchCooldownReset = {
  pause_requested: number;
  pause_ack: number;
  reset_requested: number;
  reset_applied: number;
};

type DispatchCooldownProbe = {
  candidates: QueueDispatchCooldown[];
  evidence: DispatchCooldownEvidence;
  resetApplied: number;
};

function dispatchIncarnationKey({ id, dispatch_incarnation, created_at }: QueueDispatchSnapshot) {
  return JSON.stringify(typeof dispatch_incarnation === "string" ? [id, dispatch_incarnation] : [id, null, created_at]);
}

function dispatchCreationKey({ id, created_at }: QueueDispatchSnapshot) {
  return JSON.stringify([id, created_at]);
}

function reportedDispatchFailure(input: unknown, receivedAt: number): QueueDispatchDeadlineWrite | null {
  if (!input || typeof input !== "object") return null;
  const { row, redispatchAt } = input as {
    row?: Partial<QueueDispatchSnapshot>;
    redispatchAt?: unknown;
  };
  const incarnation = row?.dispatch_incarnation ?? null;
  if (
    !row ||
    typeof row !== "object" ||
    typeof row.id !== "string" ||
    !row.id ||
    typeof row.generation !== "string" ||
    !isSafeInteger(row.created_at) ||
    !isValidDispatchIncarnation(incarnation) ||
    !isSafeInteger(row.queue_dispatch_revision) ||
    !isSafeInteger(redispatchAt)
  )
    return null;
  const { id, generation, created_at, queue_dispatch_revision } = row;
  const tokenlessUntil = Math.min(redispatchAt, receivedAt + QUEUE_REDISPATCH_GRACE_MS);
  return {
    row: { id, generation, created_at, dispatch_incarnation: incarnation, queue_dispatch_revision },
    redispatchAt,
    // Workers reading the migrated column send null for legacy rows. Earlier Workers omit the field.
    ...(row.dispatch_incarnation === null ? { legacyObservedAfterMigration: true } : {}),
    ...(row.dispatch_incarnation === undefined ? { tokenlessUntil } : {}),
  };
}

function dispatchCooldownEvictions(
  entries: ReadonlyMap<string, QueueDispatchCooldown>,
  refreshed: ReadonlySet<string>,
  storedActive: ReadonlySet<string>,
  reported: ReadonlySet<string>,
  now: number,
  matches: ReadonlyMap<string, DispatchCooldownMatch> | undefined,
  deadline: (key: string, entry: QueueDispatchCooldown) => number,
) {
  const tokenizedReports = new Set<string>();
  const activeTokenizedRevisions = new Map<string, number>();
  for (const [key, entry] of entries) {
    if (typeof entry.dispatch_incarnation !== "string") continue;
    if (reported.has(key)) tokenizedReports.add(entry.id);
    if (deadline(key, entry) > now) {
      const snapshot = dispatchCreationKey(entry);
      const revision = entry.queue_dispatch_revision;
      activeTokenizedRevisions.set(snapshot, Math.max(activeTokenizedRevisions.get(snapshot) ?? revision, revision));
    }
  }
  const freshOverlap = (key: string, entry: QueueDispatchCooldown) =>
    !matches && (entry.tokenlessUntil ?? 0) > now && reported.has(key) && !tokenizedReports.has(entry.id);
  const candidates = [...entries].sort(
    ([leftKey, left], [rightKey, right]) =>
      Number(right.legacyObservedAfterMigration === true) - Number(left.legacyObservedAfterMigration === true) ||
      Number(freshOverlap(rightKey, right)) - Number(freshOverlap(leftKey, left)) ||
      Number(refreshed.has(rightKey)) - Number(refreshed.has(leftKey)) ||
      Number(storedActive.has(rightKey)) - Number(storedActive.has(leftKey)) ||
      deadline(rightKey, right) - deadline(leftKey, left) ||
      leftKey.localeCompare(rightKey),
  );
  // Keep one preferred active snapshot per job ahead of any additional snapshots.
  const preferred = new Map<string, string>();
  const ambiguousOverlaps = new Map<string, string>();
  for (const [key, entry] of candidates) {
    if (deadline(key, entry) <= now) continue;
    const tokenizedRevision =
      !matches?.has(key) && isTokenlessDispatchSnapshot(entry)
        ? activeTokenizedRevisions.get(dispatchCreationKey(entry))
        : undefined;
    if (tokenizedRevision !== undefined && entry.queue_dispatch_revision <= tokenizedRevision) {
      // A replacement can reuse the timestamp and restart the revision. Reserve one active overlap per job
      // while keeping the exact cooldown eligible for its ordinary slot.
      if ((entry.tokenlessUntil ?? 0) > now && !ambiguousOverlaps.has(entry.id)) ambiguousOverlaps.set(entry.id, key);
    } else if (!preferred.has(entry.id)) {
      preferred.set(entry.id, key);
    }
  }
  const reserved = new Set([...ambiguousOverlaps.values()].slice(0, maxAmbiguousDispatchCooldowns));
  const evictable = candidates.filter(([key]) => !reserved.has(key));
  const overflow = evictable.length - maxDispatchCooldowns;
  if (overflow <= 0) return [];
  const evictionRank = ([key, entry]: [string, QueueDispatchCooldown]) => {
    if (deadline(key, entry) <= now) return 0;
    if (preferred.get(entry.id) !== key) return 1;
    return reported.has(key) ? 3 : 2;
  };
  evictable.sort(
    (left, right) =>
      evictionRank(left) - evictionRank(right) ||
      deadline(...left) - deadline(...right) ||
      left[0].localeCompare(right[0]),
  );
  return evictable.slice(0, overflow).map(([key]) => key);
}

export const platformHandlers: PlatformHandlers = {
  semantic: handleSemanticJob,
  publication: (env, job) => processPublicationBuildJob(env, job.payload),
  hostname: (env, job) => processHostnameSyncJob(env, job.payload),
  image: (env, job) => processImageDerivativeJob(env, job.payload),
  "key-rotation": runKeyRotationJob,
};

// One phase per alarm gets its own CPU/query allowance. D1 intents, rather than
// this wakeup, remain authoritative if an alarm or queue delivery is lost.
export class PlatformCoordinator extends DurableObject<Env> {
  private readonly isMaintenance: boolean;
  private lastDispatchCooldownProbeAt: number | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.isMaintenance = Boolean(env.PLATFORM && ctx.id.equals(env.PLATFORM.idFromName("maintenance")));
    if (this.isMaintenance) {
      ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS queue_dispatch_cooldown_reset (
        id INTEGER PRIMARY KEY CHECK(id=1),
        pause_requested INTEGER NOT NULL DEFAULT 0 CHECK(pause_requested IN (0,1)),
        pause_ack INTEGER NOT NULL DEFAULT 0 CHECK(pause_ack IN (0,1)),
        reset_requested INTEGER NOT NULL DEFAULT 0 CHECK(typeof(reset_requested)='integer' AND reset_requested>=0),
        reset_applied INTEGER NOT NULL DEFAULT 0 CHECK(typeof(reset_applied)='integer' AND reset_applied>=0),
        CHECK(reset_applied<=reset_requested),
        CHECK(pause_requested=1 OR reset_requested=reset_applied)
      )`);
      ctx.storage.sql.exec("INSERT OR IGNORE INTO queue_dispatch_cooldown_reset(id) VALUES(1)");
      // Re-running the original pause command must leave an acknowledged pause in place.
      ctx.storage.sql.exec(`CREATE TRIGGER IF NOT EXISTS queue_dispatch_preserve_pause_ack
        BEFORE UPDATE OF pause_ack ON queue_dispatch_cooldown_reset
        WHEN OLD.pause_requested=1 AND NEW.pause_requested=1 AND OLD.pause_ack=1 AND NEW.pause_ack=0
        BEGIN SELECT RAISE(IGNORE); END`);
    }
  }

  private cooldownReset() {
    return this.ctx.storage.sql
      .exec<DispatchCooldownReset>(
        "SELECT pause_requested,pause_ack,reset_requested,reset_applied FROM queue_dispatch_cooldown_reset WHERE id=1",
      )
      .one();
  }

  private blocksDispatchUpdates(reset: DispatchCooldownReset) {
    return (
      reset.reset_requested !== reset.reset_applied ||
      (reset.pause_ack === 1 && this.ctx.storage.kv.get<boolean>(dispatchCooldownResetAppliedKey) === true)
    );
  }

  // Alarms run one at a time, so this boundary acknowledges that the preceding phase has finished.
  private async pauseForCooldownReset() {
    if (!this.isMaintenance) return false;
    const reset = this.cooldownReset();
    if (!reset.pause_requested) {
      if (reset.pause_ack || this.ctx.storage.kv.get<boolean>(dispatchCooldownResetAppliedKey) === true) {
        this.ctx.storage.transactionSync(() => {
          this.ctx.storage.kv.delete(dispatchCooldownResetAppliedKey);
          if (reset.pause_ack)
            this.ctx.storage.sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_ack=0 WHERE id=1");
        });
      }
      return false;
    }
    if (!reset.pause_ack || reset.reset_requested !== reset.reset_applied) {
      this.ctx.storage.transactionSync(() => {
        if (reset.reset_requested !== reset.reset_applied) {
          this.ctx.storage.kv.delete(dispatchCooldownKey);
          this.ctx.storage.kv.put(dispatchCooldownResetAppliedKey, true);
          const schedule = this.ctx.storage.kv.get<MaintenanceSchedule>("schedule");
          if (schedule) {
            delete schedule.retries?.[1];
            delete schedule.retries?.[2];
            delete schedule.retries?.scan;
            delete schedule.jobRetryAt;
            delete schedule.jobDeadlineRead;
            delete schedule.jobDeadlineRefreshed;
            this.ctx.storage.kv.put("schedule", schedule);
          }
        } else {
          // A new pause can arrive before the preceding release alarm runs.
          this.ctx.storage.kv.delete(dispatchCooldownResetAppliedKey);
        }
        this.ctx.storage.sql.exec(
          "UPDATE queue_dispatch_cooldown_reset SET pause_ack=1,reset_applied=reset_requested WHERE id=1",
        );
      });
      if (reset.reset_requested !== reset.reset_applied) this.lastDispatchCooldownProbeAt = undefined;
    }
    await this.ctx.storage.setAlarm(Date.now() + restorePausePollMs);
    return true;
  }

  // The operator helper re-arms the pause check without scheduling normal maintenance.
  async wakeForCooldownReset() {
    return this.ctx.blockConcurrencyWhile(async () => {
      if (!this.isMaintenance || this.cooldownReset().pause_requested !== 1) return false;
      await this.setEarlierAlarm(Date.now() + 1000);
      return true;
    });
  }

  // Internal binding RPC only: no fetch route exposes this method. Authorization
  // instances are workspace-scoped and never wake maintenance or persist input.
  async authorizeAiGeneration(input: AiGenerationAccessRequest): Promise<AiGenerationAccessResult> {
    if (
      typeof input?.workspaceId !== "string" ||
      !input.workspaceId ||
      input.workspaceId.length > 255 ||
      !this.env.PLATFORM ||
      !this.ctx.id.equals(this.env.PLATFORM.idFromName(aiGenerationAccessObjectName(input.workspaceId)))
    )
      return { allowed: false, status: 403, code: "conversation_locked" };
    return authorizeAiGeneration(this.env, input);
  }
  // Internal binding RPC only. Single-job wakes report an accepted Queue send whose deadline write failed.
  async recordQueueDispatchFailures(input: QueueDispatchFailureReport[]) {
    if (!this.isMaintenance) return;
    if (!Array.isArray(input) || input.length > maxReportedDispatchFailures) return;
    const receivedAt = Date.now();
    const failed = input
      .map((report) => reportedDispatchFailure(report, receivedAt))
      .filter((failure) => failure !== null);
    if (failed.length) await this.recordDispatchCooldowns({ failed, recorded: [] });
  }
  private async scheduleState(): Promise<MaintenanceSchedule> {
    return (
      (await this.ctx.storage.get<MaintenanceSchedule>("schedule")) ?? {
        active: false,
        running: false,
        scanning: false,
        notBefore: 0,
        wakeAt: null,
      }
    );
  }
  private async setEarlierAlarm(at: number) {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) await this.ctx.storage.setAlarm(at);
  }
  async wake(at?: number, jobRetryAt?: number) {
    await this.ctx.blockConcurrencyWhile(async () => {
      const reset = this.isMaintenance ? this.cooldownReset() : undefined;
      const blocked = reset && this.blocksDispatchUpdates(reset);
      // A wake can request maintenance even when its timestamps refer to the old database.
      const requestedAt = blocked ? undefined : at;
      const now = Date.now();
      const state = await this.scheduleState();
      const nextWake = Math.max(
        now + 1000,
        requestedAt !== undefined && Number.isFinite(requestedAt) ? requestedAt : 0,
        state.running ? now + 5000 : state.notBefore,
      );
      // A request may belong to a phase that has already finished this cycle.
      const immediate = requestedAt === undefined || !Number.isFinite(requestedAt) || requestedAt <= now;
      const tracksRetry = !blocked && jobRetryAt !== undefined && Number.isFinite(jobRetryAt);
      if (tracksRetry) {
        state.jobRetryAt = Math.min(state.jobRetryAt ?? Infinity, jobRetryAt);
        if (state.jobDeadlineRead)
          state.jobDeadlineRead.wakeAt = Math.min(state.jobDeadlineRead.wakeAt ?? Infinity, jobRetryAt);
      }
      const earlierWake =
        state.wakeAt === null ||
        nextWake < state.wakeAt ||
        (nextWake === state.wakeAt && immediate && state.wakeKind !== "immediate");
      if (earlierWake) {
        state.wakeAt = nextWake;
        state.wakeKind = immediate ? "immediate" : "deadline";
      }
      if (earlierWake || tracksRetry) await this.ctx.storage.put("schedule", state);
      await this.setEarlierAlarm(reset?.pause_requested ? now + restorePausePollMs : nextWake);
    });
  }
  private async maintenance(operation: number | "scan", run: () => Promise<void>) {
    const retry = (await this.scheduleState()).retries?.[operation];
    if (retry && retry.at > Date.now()) return false;
    try {
      await run();
    } catch {
      await this.ctx.blockConcurrencyWhile(async () => {
        const state = await this.scheduleState();
        const attempts = Math.min((state.retries?.[operation]?.attempts ?? 0) + 1, 7);
        const at = Date.now() + Math.min(3600000, 60000 * 2 ** (attempts - 1));
        await this.ctx.storage.put("schedule", {
          ...state,
          retries: { ...state.retries, [operation]: { attempts, at } },
        });
      });
      logger.warn("platform.maintenance.failed", "platform", "Platform maintenance retains a delayed retry", {
        phase: operation,
      });
      return false;
    }
    if (retry)
      await this.ctx.blockConcurrencyWhile(async () => {
        const state = await this.scheduleState();
        const retries = { ...state.retries };
        delete retries[operation];
        await this.ctx.storage.put("schedule", { ...state, retries });
      });
    return true;
  }
  private async beginJobDeadlineRead() {
    const id = crypto.randomUUID();
    await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.scheduleState();
      await this.ctx.storage.put("schedule", { ...state, jobDeadlineRead: { id, wakeAt: null } });
    });
    return id;
  }
  private finishJobDeadlineRead(state: MaintenanceSchedule, id: string, due: number | null | undefined) {
    if (state.jobDeadlineRead?.id !== id) return;
    if (due !== undefined) {
      const earliest = Math.min(due ?? Infinity, state.jobDeadlineRead.wakeAt ?? Infinity);
      state.jobRetryAt = Number.isFinite(earliest) ? earliest : null;
      state.jobDeadlineRefreshed = true;
    }
    delete state.jobDeadlineRead;
  }
  private async dispatchCooldowns() {
    return (await this.ctx.storage.get<QueueDispatchCooldown[]>(dispatchCooldownKey)) ?? [];
  }
  // Callers pass outcomes rather than a snapshot: Queue wakes can report failures while a phase runs.
  private async recordDispatchCooldowns(outcomes: QueueDispatchOutcomes) {
    let saved = await this.mergeDispatchCooldowns(outcomes);
    if (typeof saved !== "boolean") {
      const { candidates, evidence, resetApplied } = saved;
      // The probe checks both stored and incoming snapshots without holding the storage lock.
      let matches: ReadonlyMap<string, DispatchCooldownMatch> | undefined;
      try {
        matches = await readDispatchCooldownMatches(this.env.DB, candidates);
      } catch {
        logger.warn(
          "platform.maintenance.dispatch_cooldown_check_failed",
          "platform",
          "Trimming Queue dispatch cooldowns without confirming which jobs have changed",
        );
      }
      saved = await this.mergeDispatchCooldowns(outcomes, { matches, evidence, resetApplied });
    }
    if (saved === true) return;
    logger.warn(
      "platform.maintenance.dispatch_cooldowns_failed",
      "platform",
      "Could not save Queue dispatch cooldowns; recovery may send accepted wakes again",
      { failed: outcomes.failed.length },
    );
    throw new Error("platform_dispatch_cooldowns_unavailable");
  }
  private mergeDispatchCooldowns(
    { failed, recorded }: QueueDispatchOutcomes,
    checked?: Omit<DispatchCooldownProbe, "candidates"> & {
      matches: ReadonlyMap<string, DispatchCooldownMatch> | undefined;
    },
  ): Promise<boolean | DispatchCooldownProbe> {
    return this.ctx.blockConcurrencyWhile(async () => {
      // Catch storage errors here so a rejected operation does not escape the lock callback.
      try {
        const reset = this.isMaintenance ? this.cooldownReset() : undefined;
        const resetApplied = reset?.reset_applied ?? 0;
        if ((reset && this.blocksDispatchUpdates(reset)) || (checked && checked.resetApplied !== resetApplied)) {
          logger.warn(
            "platform.maintenance.dispatch_cooldowns_discarded_for_restore",
            "platform",
            "Discarded Queue dispatch outcomes for a D1 restore",
            { failed: failed.length, recorded: recorded.length },
          );
          return true;
        }
        const stored = await this.dispatchCooldowns();
        const now = Date.now();
        const matches = checked?.matches;
        const retained = stored.filter(
          (entry) =>
            entry.at + dispatchCooldownMaxMs > now && isValidDispatchIncarnation(entry.dispatch_incarnation ?? null),
        );
        // Keep evidence from before the probe even if another merge removed those entries.
        const minimumRevisions = new Map(checked?.evidence.minimumRevisions);
        const latestIncarnationOrders = new Map(checked?.evidence.latestIncarnationOrders);
        const tokenizedIds = new Set(checked?.evidence.tokenizedIds);
        const rememberRevision = (row: QueueDispatchSnapshot, revision = row.queue_dispatch_revision) => {
          if (typeof row.dispatch_incarnation === "string") tokenizedIds.add(row.id);
          const order = dispatchIncarnationOrder(row.dispatch_incarnation);
          if (order && order > (latestIncarnationOrders.get(row.id) ?? "")) latestIncarnationOrders.set(row.id, order);
          const key = dispatchIncarnationKey(row);
          minimumRevisions.set(key, Math.max(minimumRevisions.get(key) ?? revision, revision));
        };
        // A NULL incarnation observed after migration identifies the last legacy row for the job.
        for (const entry of retained) {
          if (typeof entry.dispatch_incarnation === "string" || entry.legacyObservedAfterMigration === true)
            rememberRevision(entry);
        }
        for (const { row, legacyObservedAfterMigration } of failed) {
          if (typeof row.dispatch_incarnation === "string" || legacyObservedAfterMigration === true)
            rememberRevision(row);
        }
        // A successful write advances the revision of the snapshot it wrote.
        for (const row of recorded) rememberRevision(row, row.queue_dispatch_revision + 1);
        const superseded = (row: QueueDispatchSnapshot, tokenlessUntil?: number) => {
          if ((tokenlessUntil ?? 0) > now) return false;
          const order = dispatchIncarnationOrder(row.dispatch_incarnation);
          return (
            (typeof row.dispatch_incarnation !== "string" && tokenizedIds.has(row.id)) ||
            Boolean(order && order < (latestIncarnationOrders.get(row.id) ?? order)) ||
            row.queue_dispatch_revision <
              (minimumRevisions.get(dispatchIncarnationKey(row)) ?? row.queue_dispatch_revision)
          );
        };

        const entries = new Map<string, QueueDispatchCooldown>();
        for (const entry of retained) {
          const key = queueDispatchCooldownKey(entry);
          if (!superseded(entry, entry.tokenlessUntil) && matches?.get(key) !== "stale") entries.set(key, entry);
        }
        const trimDeadline = (key: string, entry: QueueDispatchCooldown) => {
          const match = matches?.get(key);
          if (match === "overlap" || (match === undefined && isTokenlessDispatchSnapshot(entry))) {
            return entry.tokenlessUntil ?? 0;
          }
          return entry.at;
        };
        const storedActive = new Set(
          [...entries].filter(([key, entry]) => trimDeadline(key, entry) > now).map(([key]) => key),
        );
        const reported = new Set<string>();
        const refreshed = new Set<string>();
        for (const { row, redispatchAt, legacyObservedAfterMigration, tokenlessUntil } of failed) {
          const snapshot = legacyObservedAfterMigration ? { ...row, legacyObservedAfterMigration } : row;
          const key = queueDispatchCooldownKey(snapshot);
          const prior = entries.get(key);
          const overlapUntil = Math.max(prior?.tokenlessUntil ?? -Infinity, tokenlessUntil ?? -Infinity);
          if (superseded(row, overlapUntil) || matches?.get(key) === "stale") continue;
          if (prior && !reported.has(key)) refreshed.add(key);
          const attempts = Math.min((prior?.attempts ?? 0) + 1, 7);
          const backoff = Math.min(dispatchCooldownMaxMs, 60_000 * 2 ** (attempts - 1));
          entries.set(key, {
            ...snapshot,
            ...(Number.isFinite(overlapUntil) ? { tokenlessUntil: overlapUntil } : {}),
            attempts,
            at: Math.max(prior?.at ?? 0, redispatchAt, now + backoff),
          });
          reported.add(key);
        }
        if (matches) {
          for (const [key, entry] of entries) {
            if (matches.get(key) === "overlap" && trimDeadline(key, entry) <= now) entries.delete(key);
          }
        }
        if (entries.size > maxDispatchCooldowns) {
          const lastProbe = this.lastDispatchCooldownProbeAt;
          const recentProbe =
            lastProbe !== undefined && now >= lastProbe && now - lastProbe < dispatchCooldownProbeIntervalMs;
          const storedKeys = !checked && recentProbe ? new Set(stored.map(queueDispatchCooldownKey)) : undefined;
          const refreshOnly = storedKeys && [...entries.keys()].every((key) => storedKeys.has(key));
          const evictions =
            checked || refreshOnly
              ? dispatchCooldownEvictions(entries, refreshed, storedActive, reported, now, matches, trimDeadline)
              : undefined;
          // A refresh can reuse a recent probe while the active overlaps still fit in the reserve.
          if (!checked && evictions?.length !== 0) {
            this.lastDispatchCooldownProbeAt = now;
            return {
              candidates: [...entries.values()],
              evidence: { minimumRevisions, latestIncarnationOrders, tokenizedIds },
              resetApplied,
            };
          }
          for (const key of evictions ?? []) entries.delete(key);
        }
        const next = [...entries.values()];
        if (next.length === stored.length && next.every((entry, index) => entry === stored[index])) return true;
        if (next.length) await this.ctx.storage.put(dispatchCooldownKey, next);
        else await this.ctx.storage.delete(dispatchCooldownKey);
        return true;
      } catch {
        return false;
      }
    });
  }
  private async refreshJobDeadline() {
    const id = await this.beginJobDeadlineRead();
    let due: number | null | undefined;
    try {
      const queueEnabled = Boolean(this.env.PLATFORM_QUEUE);
      const { deadline, from, bindings, invalidIncarnation } = platformJobDeadlineSql(
        queueEnabled,
        queueEnabled ? await this.dispatchCooldowns() : [],
      );
      const invalidCount = invalidIncarnation ? `,count(CASE WHEN ${invalidIncarnation} THEN 1 END) invalid_count` : "";
      const statement = this.env.DB.prepare(`SELECT min(${deadline}) due${invalidCount} FROM ${from}`);
      const query = bindings.length ? statement.bind(...bindings) : statement;
      if (invalidIncarnation) {
        const deadlines = await query.first<{ due: number | null; invalid_count: number }>();
        due = deadlines?.due ?? null;
        if (deadlines?.invalid_count) {
          logger.warn(
            "platform.recovery.dispatch_incarnation_excluded",
            "platform",
            "Queue recovery excludes jobs with invalid dispatch incarnations from scheduling",
            { excluded: deadlines.invalid_count },
          );
        }
      } else {
        due = await query.first<number>("due");
      }
    } catch {
      logger.warn(
        "platform.maintenance.job_deadline_failed",
        "platform",
        "Job deadline read failed; retaining the fallback",
      );
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.scheduleState();
      this.finishJobDeadlineRead(state, id, due);
      await this.ctx.storage.put("schedule", state);
    });
  }
  // Called by the Cloudflare Durable Object alarm runtime.
  async alarm() {
    const phase = (await this.ctx.storage.get<number>("phase")) ?? 0;
    const ready = await this.ctx.blockConcurrencyWhile(async () => {
      if (await this.pauseForCooldownReset()) return false;
      const state = await this.scheduleState();
      if (state.notBefore > Date.now()) {
        await this.ctx.storage.setAlarm(state.notBefore);
        return false;
      }
      // The one-second delivery delay does not make a generic request future work.
      // Requests received after cycle entry survive the final scan.
      const wakeAt =
        phase === 0 &&
        !state.active &&
        (state.wakeKind === "immediate" || (state.wakeAt !== null && state.wakeAt <= Date.now()))
          ? null
          : state.wakeAt;
      await this.ctx.storage.put("schedule", {
        ...state,
        active: true,
        running: true,
        scanning: false,
        wakeAt,
      });
      return true;
    });
    if (!ready) return;
    const completed = await this.maintenance(phase, async () => {
      await withAuditRequest(this.env, `platform-alarm:${phase}:${crypto.randomUUID()}`, async (alarmEnv) => {
        switch (phase) {
          case 0:
            await sweepSemanticJobs(alarmEnv, 10);
            break;
          case 1: {
            // A failed cooldown save fails the phase, but a sweep error keeps precedence.
            let cooldownFailure: Error | undefined;
            await enqueuePendingPublications(alarmEnv, async (dispatchState) => {
              if (dispatchState.failed.length || dispatchState.recorded.length)
                await this.recordDispatchCooldowns(dispatchState).catch((error: Error) => {
                  cooldownFailure = error;
                });
            });
            if (cooldownFailure) throw cooldownFailure;
            break;
          }
          case 2: {
            const cooldowns = alarmEnv.PLATFORM_QUEUE ? await this.dispatchCooldowns() : [];
            const { queueAttempts, queueSendFailures, cooldownReadFailed, dispatchState } = await recoverPlatformJobs(
              alarmEnv,
              platformHandlers,
              alarmEnv.PLATFORM_QUEUE ? 10 : 1,
              cooldowns,
              () => this.dispatchCooldowns(),
            );
            if (cooldownReadFailed) {
              logger.warn(
                "platform.maintenance.dispatch_cooldown_read_failed",
                "platform",
                "Queue recovery stopped before the next send because it could not read dispatch cooldowns",
              );
            }
            if (dispatchState.failed.length || dispatchState.recorded.length)
              await this.recordDispatchCooldowns(dispatchState);
            if (cooldownReadFailed) throw new Error("platform_queue_cooldown_read_failed");
            if (queueAttempts > 0 && dispatchState.failed.length === queueAttempts) {
              logger.warn(
                "platform.maintenance.dispatch_state_unavailable",
                "platform",
                "Backing off Queue recovery because no dispatch deadline could be recorded",
              );
              throw new Error("platform_queue_dispatch_state_unavailable");
            }
            if (queueAttempts > 0 && queueSendFailures === queueAttempts)
              throw new Error("platform_queue_recovery_failed");
            break;
          }
          case 3:
            await archiveAudit(alarmEnv);
            break;
          case 4:
            await exportAuditToBasin(alarmEnv);
            break;
          case 5:
            await finalizeHeatmaps(alarmEnv);
            break;
          case 6:
            await cleanupShareAccess(alarmEnv);
            await cleanupPublicForms(alarmEnv);
            break;
          case 7:
            await cleanupImageDerivatives(alarmEnv);
            break;
          case 8:
            await cleanupPublicationArtifacts(alarmEnv);
            break;
          case 9:
            await cleanupPublicationHostnames(alarmEnv);
            break;
          case 10:
            await cleanupPublicCache(alarmEnv);
            break;
        }
      });
    });
    if (phase === 2 && completed) await this.refreshJobDeadline();
    if (phase < 10) {
      await this.ctx.blockConcurrencyWhile(async () => {
        const state = await this.scheduleState(),
          next = Date.now() + 5000;
        await this.ctx.storage.put({ phase: phase + 1, schedule: { ...state, running: false, notBefore: next } });
        await this.ctx.storage.setAlarm(next);
      });
      return;
    }
    await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.scheduleState();
      await this.ctx.storage.put("schedule", { ...state, scanning: true });
    });
    let readId: string | undefined;
    let scanned: { job_due: number | null; maintenance_due: number | null } | null | undefined;
    await this.maintenance("scan", async () => {
      readId = await this.beginJobDeadlineRead();
      const now = Date.now(),
        retries = (await this.scheduleState()).retries;
      const phaseDue = (operation: number) => Math.max(now, retries?.[operation]?.at ?? 0);
      const queueEnabled = Boolean(this.env.PLATFORM_QUEUE);
      const { deadline, from, bindings } = platformJobDeadlineSql(
        queueEnabled,
        queueEnabled ? await this.dispatchCooldowns() : [],
        now,
      );
      // D1 permits at most five compound SELECT terms. Combine each phase's work.
      scanned = await this.env.DB.prepare(`SELECT min(job_due) job_due,min(maintenance_due) maintenance_due FROM (
      SELECT ${deadline} job_due,NULL maintenance_due FROM ${from}
      UNION ALL SELECT NULL,max(s.next_attempt_at,?) ${retiredPublicationSnapshots}
      UNION ALL SELECT NULL,? FROM publications p WHERE ?=1 AND ((${publicationNeedsJob}) OR (${restartablePublicationFailure}))
      UNION ALL SELECT NULL,? WHERE ?=1 AND EXISTS(SELECT 1 FROM semantic_dirty d WHERE ${unclaimedSemanticWork} LIMIT 1)
      UNION ALL SELECT NULL,coalesce(min(archive_due,basin_due),archive_due,basin_due) FROM (
        SELECT (SELECT ? FROM audit_events WHERE ?=1 AND archive_id IS NULL LIMIT 1) archive_due,
          (SELECT ? FROM audit_events WHERE ?=1 AND basin_exported_at IS NULL LIMIT 1) basin_due))`)
        .bind(
          ...bindings,
          phaseDue(8),
          phaseDue(1),
          this.env.PUBLIC_PUBLISHING_ENABLED === "true" ? 1 : 0,
          phaseDue(0),
          semanticEnabled(this.env) ? 1 : 0,
          phaseDue(3),
          this.env.AUDIT_ENABLED === "true" ? 1 : 0,
          phaseDue(4),
          this.env.BASIN_ENABLED === "true" ? 1 : 0,
        )
        .first<{ job_due: number | null; maintenance_due: number | null }>();
    });
    await this.ctx.blockConcurrencyWhile(async () => {
      const state = await this.scheduleState();
      const now = Date.now(),
        notBefore = now + 5000;
      if (readId)
        this.finishJobDeadlineRead(state, readId, scanned === undefined ? undefined : (scanned?.job_due ?? null));
      const retryDue = Math.min(...Object.values(state.retries ?? {}).map((retry) => retry.at));
      const jobDeadline = state.jobRetryAt ?? Infinity;
      // An overdue deadline that neither read could refresh should follow scan backoff.
      const scanRetryAt = !state.jobDeadlineRefreshed && jobDeadline <= now ? (state.retries?.scan?.at ?? 0) : 0;
      const jobDue = Math.max(jobDeadline, state.retries?.[2]?.at ?? 0, scanRetryAt);
      const due = Math.min(scanned?.maintenance_due ?? Infinity, state.wakeAt ?? Infinity, jobDue, retryDue);
      delete state.jobDeadlineRefreshed;
      await this.ctx.storage.put({
        phase: 0,
        schedule: { ...state, active: false, running: false, scanning: false, notBefore },
      });
      if (this.isMaintenance && this.cooldownReset().pause_requested === 1) await this.setEarlierAlarm(now + 1000);
      else if (Number.isFinite(due)) await this.ctx.storage.setAlarm(Math.max(notBefore, due));
      else await this.ctx.storage.deleteAlarm();
    });
  }
}
