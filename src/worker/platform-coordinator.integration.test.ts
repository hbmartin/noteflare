import { bindingMember } from "../../tests/helpers/binding-member";
import { applyD1Migrations, env, reset, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "./env";
import { enqueuePendingPublications, type Publication } from "./publications";
import { countedD1 } from "../../tests/helpers/count-d1";
import {
  enqueuePlatformJob,
  notifyPlatformJob,
  persistPlatformJob,
  PlatformJobDeferred,
  platformJobId as jobIdForIntent,
  runPlatformJob,
  type QueueDispatchCooldown,
  type QueueDispatchFailureReport,
  type QueueDispatchRow,
} from "./platform-jobs";
import { logger } from "./observability";

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
});

async function auditEvents(count: number) {
  await env.DB.batch(
    Array.from({ length: count }, (_, index) =>
      env.DB.prepare(
        "INSERT INTO audit_events(id,workspace_id,actor_type,action,target_type,outcome,committed_at) VALUES(?,'workspace','system','page.update','page','success',?)",
      ).bind(`event-${index}`, Date.now()),
    ),
  );
}

async function alarmAt(phase: number, overrides: Partial<Env>) {
  const stub = env.PLATFORM!.getByName("maintenance");
  return runInDurableObject(stub, async (instance, state) => {
    const mutable = instance as unknown as { env: Env };
    const original = mutable.env;
    mutable.env = { ...original, AUDIT_ENABLED: "false", BASIN_ENABLED: "false", ...overrides };
    try {
      await state.storage.deleteAlarm();
      await state.storage.put("phase", phase);
      await state.storage.delete("schedule");
      await instance.alarm();
      return { alarm: await state.storage.getAlarm(), phase: await state.storage.get<number>("phase") };
    } finally {
      await state.storage.deleteAlarm();
      mutable.env = original;
    }
  });
}

describe("audit maintenance wakeups", () => {
  it("sleeps until retired snapshot cleanup is due even with optional services disabled", async () => {
    await env.DB.prepare(
      "INSERT INTO publication_table_snapshots(handle,object_id,page_id,publication_id,generation,access_generation,created_at,next_attempt_at) VALUES('retired','object','gone-page','gone-publication',1,1,1,?)",
    )
      .bind(Date.now() + 60_000)
      .run();
    expect(await env.DB.prepare("SELECT 1 FROM platform_jobs LIMIT 1").first()).toBeNull();
    expect((await alarmAt(10, {})).alarm).toBeGreaterThan(Date.now() + 55_000);
    await env.DB.prepare("DELETE FROM publication_table_snapshots").run();
    expect((await alarmAt(10, {})).alarm).toBeNull();
  });
  it.each([
    { feature: "archive", phase: 3, count: 11, flag: "AUDIT_ENABLED", column: "archive_id", completed: "verified" },
    { feature: "Basin", phase: 4, count: 21, flag: "BASIN_ENABLED", column: "basin_exported_at", completed: 1 },
  ] as const)("keeps cycling for $feature rows beyond one bounded batch", async (testCase) => {
    await auditEvents(testCase.count);
    const send = vi.fn(async () => {});
    const configured = { [testCase.flag]: "true", AUDIT_PIPELINE: { send } } as Partial<Env>;
    await alarmAt(testCase.phase, configured);
    expect(
      await env.DB.prepare(`SELECT count(*) count FROM audit_events WHERE ${testCase.column} IS NULL`).first("count"),
    ).toBe(1);
    expect(await env.DB.prepare("SELECT 1 FROM platform_jobs LIMIT 1").first()).toBeNull();
    const before = Date.now();
    const pending = await alarmAt(10, configured);
    expect(pending.phase).toBe(0);
    expect(pending.alarm).toBeGreaterThanOrEqual(before + 5000);
    await env.DB.prepare(`UPDATE audit_events SET ${testCase.column}=?`).bind(testCase.completed).run();
    expect((await alarmAt(10, configured)).alarm).toBeNull();
  });

  it("stops a disabled installation even when audit rows remain", async () => {
    await auditEvents(1);
    expect((await alarmAt(10, {})).alarm).toBeNull();
  });

  it("stops an enabled installation with no pending events", async () => {
    expect((await alarmAt(10, { AUDIT_ENABLED: "true", BASIN_ENABLED: "true" })).alarm).toBeNull();
  });

  it("retries failed archive work on later phases without an immediate loop", async () => {
    await auditEvents(1);
    const put = vi.fn(async () => {
      throw new Error("archive unavailable");
    });
    const configured = {
      AUDIT_ENABLED: "true",
      AUDIT_BUCKET: { put, get: vi.fn(async () => null) },
    } as unknown as Partial<Env>;
    const before = Date.now();
    const failed = await alarmAt(3, configured);
    expect(failed.phase).toBe(4);
    expect(failed.alarm).toBeGreaterThanOrEqual(before + 5000);
    const nextCycle = await alarmAt(10, configured);
    expect(nextCycle.phase).toBe(0);
    expect(nextCycle.alarm).toBeGreaterThanOrEqual(before + 5000);
    expect(put).toHaveBeenCalledOnce();
    expect(await env.DB.prepare("SELECT archive_id FROM audit_events").first("archive_id")).toBeNull();
  });
});

it("pulls a distant retry alarm forward when new work arrives", async () => {
  const stub = env.PLATFORM!.getByName("maintenance");
  await runInDurableObject(stub, async (instance, state) => {
    await state.storage.setAlarm(Date.now() + 3_600_000);
    await instance.wake();
    expect(await state.storage.getAlarm()).toBeLessThanOrEqual(Date.now() + 1000);
    await state.storage.deleteAlarm();
  });
});
it("accounts for active job leases when choosing the next maintenance deadline", async () => {
  const lease = Date.now() + 300_000;
  await env.DB.prepare(
    "INSERT INTO platform_jobs(id,workspace_id,kind,job_key,generation,payload_json,available_at,created_at,updated_at,lease_until) VALUES('leased','workspace','publication','site','1','{}',0,0,0,?)",
  )
    .bind(lease)
    .run();
  expect((await alarmAt(10, {})).alarm).toBe(lease);
});

const fixtureIncarnation = (id: string) => `fixture-${id}`;
const unnumberedIncarnation = "b".repeat(32);
const numberedIncarnation = (sequence: number) => `v1:${String(sequence).padStart(19, "0")}:${"a".repeat(32)}`;

function recoveryJob(id: string, due: number, lease: number | null = null, incarnation = fixtureIncarnation(id)) {
  return env.DB.prepare(
    `INSERT INTO platform_jobs(id,workspace_id,kind,job_key,generation,payload_json,available_at,created_at,updated_at,lease_until,dispatch_incarnation)
     VALUES(?,'workspace','semantic',?,'1','{}',?,0,0,?,?)`,
  ).bind(id, id, due, lease, incarnation);
}

const queueSendResponse = { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
const dispatchRow = (id: string): QueueDispatchRow => ({
  id,
  generation: "1",
  created_at: 0,
  dispatch_incarnation: fixtureIncarnation(id),
  queue_dispatch_revision: 0,
});
const cooldownEntry = (
  id: string,
  at: number,
  overrides: Partial<QueueDispatchCooldown> = {},
): QueueDispatchCooldown => ({
  ...dispatchRow(id),
  attempts: 1,
  at,
  ...overrides,
});
const cooldownProbe = "SELECT c.key AS position,CASE";
const maintenance = () => env.PLATFORM!.getByName("maintenance");
const storedCooldowns = () =>
  runInDurableObject(maintenance(), (_instance, state) =>
    state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns"),
  );

function queueRecoveryEnv(source: Env, send: Queue["send"], rejectScan: () => boolean): Env {
  const DB = new Proxy(source.DB, {
    get(target, property) {
      if (property === "prepare")
        return (sql: string) => {
          if (rejectScan() && sql.includes("SELECT min(job_due)")) throw new Error("Final scan unavailable");
          return target.prepare(sql);
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return {
    ...source,
    DB,
    SEMANTIC_SEARCH_ENABLED: "false",
    PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() },
  };
}

it("pauses at the alarm boundary and resets cooldowns from the discarded D1 history", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const warn = vi.spyOn(logger, "warn");
  const restored = { ...dispatchRow("restored"), dispatch_incarnation: numberedIncarnation(1) };
  const discarded = { ...restored, dispatch_incarnation: numberedIncarnation(9), at: now + 900_000, attempts: 1 };
  const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
  const configured = queueRecoveryEnv(env as Env, send, () => false);
  try {
    await env.DB.batch([
      recoveryJob(restored.id, now - 1, null, restored.dispatch_incarnation),
      env.DB.prepare(`CREATE TRIGGER reject_restored_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN OLD.id='restored' AND NEW.queue_redispatch_at>0
        BEGIN SELECT RAISE(ABORT,'fixture_restored_deadline_failed'); END`),
    ]);
    await runInDurableObject(maintenance(), async (instance, state) => {
      const recoveryRetry = { attempts: 7, at: now + 3_600_000 };
      const unrelatedRetry = { attempts: 4, at: now + 480_000 };
      const baseSchedule = { active: true, running: false, scanning: false, notBefore: 0, wakeAt: now + 60_000 };
      const schedule = {
        ...baseSchedule,
        jobRetryAt: now + 900_000,
        jobDeadlineRead: { id: "discarded", wakeAt: now + 900_000 },
        jobDeadlineRefreshed: true,
        retries: { 1: recoveryRetry, 2: recoveryRetry, 3: unrelatedRetry, scan: recoveryRetry },
      };
      await state.storage.put({ phase: 2, schedule, queueDispatchCooldowns: [discarded] });
      const sql = state.storage.sql;
      const control = () => sql.exec("SELECT * FROM queue_dispatch_cooldown_reset WHERE id=1").one();
      const repeatablePause = "UPDATE queue_dispatch_cooldown_reset SET pause_requested=1,pause_ack=0 WHERE id=1";
      const report = { row: discarded, redispatchAt: now + 300_000 };
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      mutable.env = configured;
      sql.exec(repeatablePause);
      try {
        await instance.alarm();
        sql.exec(repeatablePause);
        expect(control()).toMatchObject({ pause_ack: 1, reset_applied: 0 });
        expect(await state.storage.getAlarm()).toBe(now + 60_000);

        sql.exec("UPDATE queue_dispatch_cooldown_reset SET reset_requested=reset_applied+1 WHERE id=1 AND pause_ack=1");
        expect(() => sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=0 WHERE id=1")).toThrow(
          /CHECK constraint failed/,
        );
        await instance.recordQueueDispatchFailures([report]);
        await instance.wake(now + 120_000, now + 120_000);
        expect(await state.storage.get("queueDispatchCooldowns")).toEqual([discarded]);
        const wake = { wakeAt: now + 1000, wakeKind: "immediate" };
        expect(await state.storage.get("schedule")).toEqual({ ...schedule, ...wake });
        expect(await state.storage.getAlarm()).toBe(now + 60_000);
        await instance.alarm();
        sql.exec(repeatablePause);
        expect(control()).toMatchObject({ pause_ack: 1, reset_requested: 1, reset_applied: 1 });
        expect(await state.storage.get("phase")).toBe(2);
        await instance.recordQueueDispatchFailures([report]);
        expect(await state.storage.get("queueDispatchCooldowns")).toBeUndefined();
        await instance.alarm();
        expect(await state.storage.get("queueDispatchCooldownResetAppliedWhilePaused")).toBe(true);
        sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=0 WHERE id=1");
        await instance.recordQueueDispatchFailures([report]);
        await instance.wake(now + 120_000, now + 120_000);
        expect(await state.storage.get("queueDispatchCooldowns")).toBeUndefined();
        expect(await state.storage.get("schedule")).toEqual({
          ...baseSchedule,
          ...wake,
          retries: { 3: unrelatedRetry },
        });
        expect(await state.storage.getAlarm()).toBe(now + 1000);
        expect(control()).toMatchObject({ pause_ack: 1 });
        expect(send).not.toHaveBeenCalled();
        await instance.alarm();
        expect(control()).toMatchObject({ pause_ack: 0 });
      } finally {
        mutable.env = original;
        await state.storage.deleteAlarm();
      }
    });
    expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: restored.id });
    expect(await storedCooldowns()).toEqual([{ ...restored, at: now + 300_000, attempts: 1 }]);
    expect(
      warn.mock.calls.filter(([event]) => event === "platform.maintenance.dispatch_cooldowns_discarded_for_restore"),
    ).toEqual(
      Array.from({ length: 3 }, () => [
        "platform.maintenance.dispatch_cooldowns_discarded_for_restore",
        "platform",
        expect.any(String),
        { failed: 1, recorded: 0 },
      ]),
    );
    clock.mockReturnValue(now + 299_999);
    await alarmAt(2, configured);
    expect(send).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 300_000);
    await alarmAt(2, configured);
    expect(send).toHaveBeenCalledTimes(2);
  } finally {
    warn.mockRestore();
    clock.mockRestore();
  }
});

it("re-arms an idle restore pause without starting a maintenance phase", async () => {
  // Keep the real alarm in the future until the test consumes it explicitly.
  const now = Date.now() + 3_600_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const stub = maintenance();
  try {
    expect(await env.PLATFORM!.getByName("other").wakeForCooldownReset()).toBe(false);
    expect(await stub.wakeForCooldownReset()).toBe(false);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(await state.storage.getAlarm()).toBeNull();
      await state.storage.put("phase", 2);
      state.storage.sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=1 WHERE id=1");
    });

    expect(await stub.wakeForCooldownReset()).toBe(true);
    clock.mockReturnValue(now + 500);
    expect(await stub.wakeForCooldownReset()).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT pause_ack FROM queue_dispatch_cooldown_reset WHERE id=1").one()).toEqual({
        pause_ack: 0,
      });
      expect(await state.storage.getAlarm()).toBe(now + 1000);
    });
    clock.mockReturnValue(now + 1000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT pause_ack FROM queue_dispatch_cooldown_reset WHERE id=1").one()).toEqual({
        pause_ack: 1,
      });
      expect(await state.storage.getAlarm()).toBe(now + 61_000);
      expect(await state.storage.get("phase")).toBe(2);
      expect(await state.storage.get("schedule")).toBeUndefined();
    });
  } finally {
    clock.mockRestore();
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
  }
});

it("keeps an acknowledgement alarm when an idle scan finishes after a new pause", async () => {
  const now = Date.now() + 3_600_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const stub = maintenance();
  try {
    await runInDurableObject(stub, async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      const DB = new Proxy(original.DB, {
        get(target, property) {
          if (property !== "prepare") return bindingMember(target, property);
          return (sql: string) => {
            const statement = target.prepare(sql);
            if (!sql.startsWith("SELECT min(job_due)")) return statement;
            return {
              bind: (...values: unknown[]) => ({
                async first() {
                  const deadlines = await statement.bind(...values).first();
                  state.storage.sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=1 WHERE id=1");
                  expect(await instance.wakeForCooldownReset()).toBe(true);
                  return deadlines;
                },
              }),
            };
          };
        },
      });
      mutable.env = {
        ...original,
        DB,
        AUDIT_ENABLED: "false",
        BASIN_ENABLED: "false",
        SEMANTIC_SEARCH_ENABLED: "false",
      };
      try {
        await state.storage.put("phase", 10);
        await instance.alarm();
        expect(state.storage.sql.exec("SELECT pause_ack FROM queue_dispatch_cooldown_reset WHERE id=1").one()).toEqual({
          pause_ack: 0,
        });
        expect(await state.storage.getAlarm()).toBe(now + 1000);
      } finally {
        mutable.env = original;
      }
    });
    clock.mockReturnValue(now + 1000);
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    await runInDurableObject(stub, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT pause_ack FROM queue_dispatch_cooldown_reset WHERE id=1").one()).toEqual({
        pause_ack: 1,
      });
      expect(await state.storage.get("phase")).toBe(0);
    });
  } finally {
    clock.mockRestore();
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAlarm());
  }
});

it("preserves cooldowns and wake deadlines when a pause is canceled", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const row = dispatchRow("fenced");
  const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
  const configured = queueRecoveryEnv(env as Env, send, () => true);
  try {
    await recoveryJob(row.id, now - 1).run();
    await runInDurableObject(maintenance(), async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      const priorRetry = { attempts: 4, at: now + 480_000 };
      await state.storage.put({
        phase: 10,
        schedule: {
          active: true,
          running: false,
          scanning: false,
          notBefore: 0,
          wakeAt: null,
          retries: { 3: priorRetry },
        },
      });
      mutable.env = configured;
      try {
        state.storage.sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=1 WHERE id=1");
        await state.storage.deleteAlarm();
        await instance.wake(now + 100_000, now + 80_000);
        expect(await state.storage.getAlarm()).toBe(now + 60_000);
        await instance.alarm();
        await instance.recordQueueDispatchFailures([{ row, redispatchAt: now + 300_000 }]);
        state.storage.sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=0 WHERE id=1");
        clock.mockReturnValue(now + 60_000);
        await instance.alarm();
        expect(await state.storage.getAlarm()).toBe(now + 80_000);
        expect(await state.storage.get("schedule")).toMatchObject({
          wakeAt: now + 100_000,
          jobRetryAt: now + 80_000,
          retries: { 3: priorRetry, scan: { attempts: 1, at: now + 120_000 } },
        });
      } finally {
        mutable.env = original;
        await state.storage.deleteAlarm();
      }
    });
    expect(await storedCooldowns()).toEqual([{ ...row, at: now + 300_000, attempts: 1 }]);
    clock.mockReturnValue(now + 299_999);
    await alarmAt(2, configured);
    expect(send).not.toHaveBeenCalled();
    clock.mockReturnValue(now + 300_000);
    await alarmAt(2, configured);
    expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: row.id });
  } finally {
    clock.mockRestore();
  }
});

it.each([
  { interruption: "a rollback clears the acknowledgement", repaused: false },
  { interruption: "a second pause starts before release acknowledgement", repaused: true },
])("accepts updates after a reset when $interruption", async ({ repaused }) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const row = dispatchRow("restored");
  try {
    await runInDurableObject(maintenance(), async (instance, state) => {
      const sql = state.storage.sql;
      const flag = "queueDispatchCooldownResetAppliedWhilePaused";
      try {
        sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=1,reset_requested=1 WHERE id=1");
        await instance.alarm();
        expect(await state.storage.get(flag)).toBe(true);
        sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=0 WHERE id=1");
        if (repaused) {
          sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=1,pause_ack=0 WHERE id=1");
          await instance.alarm();
        } else {
          // The pre-#330 alarm updates SQL without knowing about the KV flag.
          sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_ack=0 WHERE id=1");
        }
        expect(await state.storage.get(flag)).toBe(repaused ? undefined : true);
        await instance.recordQueueDispatchFailures([{ row, redispatchAt: now + 300_000 }]);
        await instance.wake(now + 120_000, now + 80_000);
        expect(await state.storage.get("schedule")).toMatchObject({
          wakeAt: now + 120_000,
          jobRetryAt: now + 80_000,
        });
        if (repaused) sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=0 WHERE id=1");
        await instance.wake();
        expect(await state.storage.getAlarm()).toBe(now + 1000);
        const schedule = await state.storage.get<object>("schedule");
        await state.storage.put("schedule", { ...schedule, notBefore: now + 60_000 });
        await instance.alarm();
        expect(await state.storage.get(flag)).toBeUndefined();
        expect(await state.storage.get("queueDispatchCooldowns")).toEqual([cooldownEntry(row.id, now + 300_000)]);
      } finally {
        await state.storage.deleteAlarm();
      }
    });
  } finally {
    clock.mockRestore();
  }
});

it("discards the result of an overflow probe that completes after the reset", async () => {
  const now = Date.now();
  let signalProbeStarted!: () => void;
  let finishProbe!: () => void;
  const probeStarted = new Promise<void>((resolve) => {
    signalProbeStarted = resolve;
  });
  const releaseProbe = new Promise<void>((resolve) => {
    finishProbe = resolve;
  });
  await runInDurableObject(maintenance(), async (instance, state) => {
    const mutable = instance as unknown as { env: Env };
    const original = mutable.env;
    const DB = new Proxy(original.DB, {
      get(target, property) {
        if (property !== "prepare") return bindingMember(target, property);
        return (sql: string) => {
          if (!sql.startsWith(cooldownProbe)) return target.prepare(sql);
          return {
            bind: () => ({
              all: async () => {
                signalProbeStarted();
                await releaseProbe;
                throw new Error("fixture_probe_failed");
              },
            }),
          };
        };
      },
    });
    await state.storage.put(
      "queueDispatchCooldowns",
      Array.from({ length: 100 }, (_, index) => cooldownEntry(`held-${index}`, now + 600_000)),
    );
    mutable.env = { ...original, DB };
    const discarded = { ...dispatchRow("restored"), dispatch_incarnation: numberedIncarnation(9) };
    const pending = instance.recordQueueDispatchFailures([{ row: discarded, redispatchAt: now + 300_000 }]);
    try {
      await Promise.race([
        probeStarted,
        pending.then(() => {
          throw new Error("Expected the overflow probe to block before the reset");
        }),
      ]);
      state.storage.sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=1,reset_requested=1 WHERE id=1");
      await instance.alarm();
      state.storage.sql.exec("UPDATE queue_dispatch_cooldown_reset SET pause_requested=0 WHERE id=1");
      await state.storage.put("schedule", { notBefore: now + 60_000 });
      await instance.alarm();
      const restored = { ...discarded, dispatch_incarnation: numberedIncarnation(1) };
      await instance.recordQueueDispatchFailures([{ row: restored, redispatchAt: now + 300_000 }]);
      finishProbe();
      await pending;
      expect(await state.storage.get("queueDispatchCooldowns")).toEqual([
        { ...restored, at: now + 300_000, attempts: 1 },
      ]);
    } finally {
      finishProbe();
      mutable.env = original;
      await state.storage.deleteAlarm();
      await pending;
    }
  });
});

it("stores a report on the first merge after the competing cooldown passes its retention cutoff", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const row = { ...dispatchRow("job"), dispatch_incarnation: numberedIncarnation(2) };
  try {
    await runInDurableObject(maintenance(), async (instance, state) => {
      await state.storage.put("queueDispatchCooldowns", [
        cooldownEntry(row.id, now - 3_600_000, { dispatch_incarnation: numberedIncarnation(8) }),
      ]);
      await instance.recordQueueDispatchFailures([{ row, redispatchAt: now + 300_000 }]);
      expect(await state.storage.get("queueDispatchCooldowns")).toEqual([{ ...row, at: now + 300_000, attempts: 1 }]);
    });
  } finally {
    clock.mockRestore();
  }
});

it("dispatches past a full batch of malformed jobs and ignores their deadlines", async () => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const warn = vi.spyOn(logger, "warn");
  const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
  const configured = queueRecoveryEnv(env as Env, send, () => false);
  try {
    await env.DB.batch([
      ...Array.from({ length: 11 }, (_, index) => recoveryJob(`malformed-${index}`, now - 2)),
      recoveryJob("healthy", now - 1),
      env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation=x'00' WHERE id LIKE 'malformed-%'"),
      env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation='' WHERE id='malformed-0'"),
    ]);
    await alarmAt(2, configured);
    expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "healthy" });
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "platform.recovery.dispatch_incarnation_excluded",
      "platform",
      expect.any(String),
      { excluded: 11 },
    );
    const next = await runInDurableObject(maintenance(), (_instance, state) =>
      state.storage.get<{ jobRetryAt: number }>("schedule"),
    );
    expect(next?.jobRetryAt).toBe(now + 300_000);
    expect((await alarmAt(10, configured)).alarm).toBe(now + 300_000);

    await env.DB.prepare("DELETE FROM platform_jobs WHERE id='healthy'").run();
    expect((await alarmAt(10, configured)).alarm).toBeNull();
    await env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation='repaired' WHERE id='malformed-0'").run();
    await alarmAt(2, configured);
    expect(send.mock.calls.map(([message]) => message)).toEqual([
      { platformJobId: "healthy" },
      { platformJobId: "malformed-0" },
    ]);
  } finally {
    warn.mockRestore();
    clock.mockRestore();
  }
});

it.each([false, true])("handles an incomplete Queue recovery projection (mixed: %s)", async (mixed) => {
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  const warn = vi.spyOn(logger, "warn");
  const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
  const configured = queueRecoveryEnv(env as Env, send, () => false);
  const DB = new Proxy(configured.DB, {
    get(target, property) {
      if (property === "prepare")
        return (sql: string) => {
          const projection = mixed
            ? "created_at,CASE WHEN id='first' THEN x'00' ELSE dispatch_incarnation END AS dispatch_incarnation,"
            : "created_at,";
          return target.prepare(sql.replace("created_at,dispatch_incarnation,", projection));
        };
      return bindingMember(target, property);
    },
  });
  try {
    await env.DB.batch([recoveryJob("first", now - 2), recoveryJob("second", now - 1)]);
    await alarmAt(2, { ...configured, DB });
    const schedule = await runInDurableObject(maintenance(), (_instance, state) =>
      state.storage.get<{ retries?: Record<number, unknown> }>("schedule"),
    );
    expect(warn).toHaveBeenCalledWith(
      "platform.recovery.dispatch_incarnation_unavailable",
      "platform",
      expect.any(String),
      { skipped: mixed ? 1 : 2 },
    );
    expect(send.mock.calls.map(([message]) => message)).toEqual(mixed ? [{ platformJobId: "second" }] : []);
    expect(schedule?.retries?.[2]).toEqual(mixed ? undefined : { attempts: 1, at: now + 60_000 });
  } finally {
    warn.mockRestore();
    clock.mockRestore();
  }
});

it.each([
  { name: "inline recovery", nextAlarm: 15_000, followingAlarm: 70_000 },
  {
    name: "both reads unavailable",
    failDeadlineRead: true,
    nextAlarm: 70_000,
    followingAlarm: 200_000,
    scanAttempts: 2,
  },
  { name: "fresh wake", failDeadlineRead: true, wakeAfterRecovery: true, nextAlarm: 15_000, followingAlarm: 70_000 },
  { name: "future deadline", failDeadlineRead: true, availableIn: 30_000, nextAlarm: 30_000, followingAlarm: 70_000 },
])(
  "schedules the next alarm after a failed scan with $name",
  async ({ failDeadlineRead, wakeAfterRecovery, availableIn = -2, nextAlarm, followingAlarm, scanAttempts = 1 }) => {
    const now = Date.now();
    const cachedDeadline = now + availableIn;
    const runsInline = cachedDeadline < now;
    await env.DB.batch([recoveryJob("first", cachedDeadline), recoveryJob("second", cachedDeadline + 1)]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        const DB = new Proxy(env.DB, {
          get(target, property) {
            if (property === "prepare")
              return (sql: string) => {
                if (sql.includes("SELECT min(job_due)")) throw new Error("Final scan unavailable");
                if (failDeadlineRead && sql.startsWith("SELECT min(max(available_at"))
                  throw new Error("Job deadline unavailable");
                return target.prepare(sql);
              };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        mutable.env = { ...original, DB, SEMANTIC_SEARCH_ENABLED: "false" };
        delete mutable.env.PLATFORM_QUEUE;
        const alarmPhase = async (phase: number, offset: number) => {
          clock.mockReturnValue(now + offset);
          await state.storage.put("phase", phase);
          await instance.alarm();
        };
        const schedule = () =>
          state.storage.get<{ jobRetryAt: number | null; retries?: Record<string, { attempts: number }> }>("schedule");
        try {
          await instance.wake(undefined, cachedDeadline);
          await instance.alarm();
          await alarmPhase(2, 5000);
          expect(await env.DB.prepare("SELECT count(*) FROM platform_jobs").first("count(*)")).toBe(runsInline ? 1 : 2);
          expect((await schedule())?.jobRetryAt).toBe(cachedDeadline + (runsInline && !failDeadlineRead ? 1 : 0));
          expect((await schedule())?.retries?.[2]).toBeUndefined();
          if (wakeAfterRecovery) await instance.wake();
          await alarmPhase(10, 10_000);
          expect(await state.storage.getAlarm()).toBe(now + nextAlarm);

          await alarmPhase(0, nextAlarm);
          await alarmPhase(2, nextAlarm + 5000);
          await alarmPhase(10, nextAlarm + 10_000);
          expect(await state.storage.getAlarm()).toBe(now + followingAlarm);
          expect((await schedule())?.jobRetryAt).toBe(runsInline && !failDeadlineRead ? null : cachedDeadline);
          expect((await schedule())?.retries?.scan?.attempts).toBe(scanAttempts);
          expect((await schedule())?.retries?.[2]).toBeUndefined();
        } finally {
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
    } finally {
      clock.mockRestore();
    }
  },
);

it.each([false, true])("backs off Queue recovery during a total outage (failed scan: %s)", async (failScan) => {
  const now = Date.now();
  const due = now - 1;
  await env.DB.batch([recoveryJob("first", due), recoveryJob("second", due)]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  let queueUnavailable = true;
  const send = vi.fn(async ({ platformJobId }: { platformJobId: string }) => {
    if (queueUnavailable) throw new Error("Queue unavailable");
    // Simulate the consumer finishing an accepted job before the next scan.
    await env.DB.prepare("DELETE FROM platform_jobs WHERE id=?").bind(platformJobId).run();
    return queueSendResponse;
  });
  try {
    await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      mutable.env = queueRecoveryEnv(original, send, () => failScan && queueUnavailable);
      const alarmPhase = async (phase: number, offset: number) => {
        clock.mockReturnValue(now + offset);
        await state.storage.put("phase", phase);
        await instance.alarm();
      };
      const retry = async () =>
        (await state.storage.get<{ retries?: Record<number, { attempts: number; at: number }> }>("schedule"))
          ?.retries?.[2];
      const pending = () => env.DB.prepare("SELECT id FROM platform_jobs ORDER BY id").all<{ id: string }>();

      try {
        await instance.wake(undefined, due);
        await alarmPhase(0, 0);
        await alarmPhase(2, 5000);
        expect(send.mock.calls).toEqual([[{ platformJobId: "first" }], [{ platformJobId: "second" }]]);
        expect((await pending()).results).toEqual([{ id: "first" }, { id: "second" }]);
        expect(await retry()).toEqual({ attempts: 1, at: now + 65_000 });
        await alarmPhase(10, 10_000);
        expect(await state.storage.getAlarm()).toBe(now + 65_000);

        clock.mockReturnValue(now + 20_000);
        await instance.wake();
        expect(await state.storage.getAlarm()).toBe(now + 21_000);
        await alarmPhase(0, 21_000);
        await alarmPhase(2, 26_000);
        expect(send).toHaveBeenCalledTimes(2);
        await alarmPhase(10, 31_000);
        expect(await state.storage.getAlarm()).toBe(now + 65_000);

        await alarmPhase(2, 65_000);
        expect(send).toHaveBeenCalledTimes(4);
        expect(await retry()).toEqual({ attempts: 2, at: now + 185_000 });
        await alarmPhase(10, 70_000);
        expect(await state.storage.getAlarm()).toBe(now + 185_000);

        queueUnavailable = false;
        await alarmPhase(2, 185_000);
        expect(send).toHaveBeenCalledTimes(6);
        expect(await retry()).toBeUndefined();
        expect((await pending()).results).toEqual([]);
        await alarmPhase(10, 190_000);
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        await state.storage.deleteAlarm();
        mutable.env = original;
      }
    });
  } finally {
    clock.mockRestore();
  }
});

it.each(["first", "all", "send failure", "setup failure"] as const)(
  "isolates dispatch state write failures for %s jobs",
  async (failure) => {
    const now = Date.now();
    await env.DB.batch([recoveryJob("first", now - 1), recoveryJob("second", now - 1)]);
    const queueRejected = failure === "send failure";
    if (queueRejected) await env.DB.prepare("UPDATE platform_jobs SET queue_send_failures=5 WHERE id='first'").run();
    const exercise = async () => {
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const send = vi.fn(async ({ platformJobId }: { platformJobId: string }) => {
        if (queueRejected && platformJobId === "first") throw new Error("fixture_queue_rejected");
        return queueSendResponse;
      });
      const firstSends = () => send.mock.calls.filter(([message]) => message.platformJobId === "first").length;
      const condition = failure === "first" || queueRejected ? "AND OLD.id='first'" : "";
      try {
        await env.DB.prepare(`CREATE TRIGGER reject_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
      WHEN NEW.queue_redispatch_at>0 ${condition} BEGIN SELECT RAISE(ABORT,'fixture_d1_write_failed'); END`).run();
        if (failure === "setup failure") {
          // A second creation fails during setup after the real trigger already exists.
          await env.DB.prepare(`CREATE TRIGGER reject_deadline BEFORE UPDATE ON platform_jobs
        BEGIN SELECT 1; END`).run();
        }
        await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
          const mutable = instance as unknown as { env: Env };
          const original = mutable.env;
          mutable.env = queueRecoveryEnv(original, send, () => false);
          const runPhase = async (time: number) => {
            clock.mockReturnValue(time);
            await state.storage.put("phase", 2);
            await instance.alarm();
          };
          const retry = async () =>
            (await state.storage.get<{ retries?: Record<number, unknown> }>("schedule"))?.retries?.[2];
          try {
            await runPhase(now);
            expect(send.mock.calls).toEqual([[{ platformJobId: "first" }], [{ platformJobId: "second" }]]);
            expect(
              (await env.DB.prepare("SELECT id,queue_redispatch_at FROM platform_jobs ORDER BY id").all()).results,
            ).toEqual([
              { id: "first", queue_redispatch_at: 0 },
              {
                id: "second",
                queue_redispatch_at: failure === "all" ? 0 : now + 300_000,
              },
            ]);
            expect(await retry()).toEqual(failure === "all" ? { attempts: 1, at: now + 60_000 } : undefined);
            const deadline = now + (queueRejected ? 32 * 60_000 : 300_000);
            expect(await state.storage.get("queueDispatchCooldowns")).toEqual(
              expect.arrayContaining([expect.objectContaining({ id: "first", attempts: 1, at: deadline })]),
            );
            await env.DB.prepare("DROP TRIGGER reject_deadline").run();
            await runPhase(now + 5000);
            await runPhase(now + 60_000);
            expect(await retry()).toBeUndefined();
            expect(send).toHaveBeenCalledTimes(2);
            await runPhase(deadline - 5000);
            expect(firstSends()).toBe(1);
            await runPhase(deadline);
            expect(firstSends()).toBe(2);
            expect(await state.storage.get("queueDispatchCooldowns")).toBeUndefined();
          } finally {
            await state.storage.deleteAlarm();
            mutable.env = original;
          }
        });
      } finally {
        try {
          await env.DB.prepare("DROP TRIGGER IF EXISTS reject_deadline").run();
        } finally {
          clock.mockRestore();
        }
      }
    };
    const result = await exercise().catch((error: Error) => error.message);
    const setupError = expect.stringContaining("already exists");
    expect(result).toEqual(failure === "setup failure" ? setupError : undefined);
    expect(vi.isMockFunction(Date.now)).toBe(false);
    expect(
      await env.DB.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name='reject_deadline'").first(),
    ).toBeNull();
  },
);

it.each(["owner retry", "replacement"] as const)("cools down a failing job until an intervening %s", async (change) => {
  const now = Date.now();
  await env.DB.batch([recoveryJob("failing", now - 1), recoveryJob("healthy", now - 1)]);
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  let rejectFailing = true;
  const send = vi.fn(async ({ platformJobId }: { platformJobId: string }) => {
    if (rejectFailing && platformJobId === "failing") throw new Error("fixture_queue_rejected");
    return queueSendResponse;
  });
  try {
    await env.DB.prepare(`CREATE TRIGGER reject_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
      WHEN NEW.queue_redispatch_at>0 AND OLD.id='failing'
      BEGIN SELECT RAISE(ABORT,'fixture_d1_write_failed'); END`).run();
    await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      mutable.env = queueRecoveryEnv(original, send, () => false);
      const runPhase = async (phase: number, offset: number) => {
        clock.mockReturnValue(now + offset);
        await state.storage.put("phase", phase);
        await instance.alarm();
      };
      try {
        await runPhase(2, 0);
        expect(await state.storage.get("schedule")).toMatchObject({ jobRetryAt: now + 60_000 });
        await runPhase(10, 5000);
        expect(await state.storage.getAlarm()).toBe(now + 60_000);
        await recoveryJob("fresh", now + 5000).run();
        await runPhase(2, 10_000);
        expect(send.mock.calls.map(([message]) => message)).toEqual([
          { platformJobId: "failing" },
          { platformJobId: "healthy" },
          { platformJobId: "fresh" },
        ]);

        await recoveryJob("healthy-again", now + 60_000).run();
        await runPhase(2, 60_000);
        expect(send).toHaveBeenCalledTimes(5);
        expect(await state.storage.get("schedule")).toMatchObject({ jobRetryAt: now + 180_000 });
        await runPhase(2, 65_000);
        expect(send).toHaveBeenCalledTimes(5);

        if (change === "owner retry")
          await env.DB.prepare(`UPDATE platform_jobs SET available_at=?,queue_redispatch_at=0,queue_send_failures=0,
            queue_dispatch_revision=queue_dispatch_revision+1 WHERE id='failing'`)
            .bind(now + 65_000)
            .run();
        else await env.DB.prepare("UPDATE platform_jobs SET generation='2' WHERE id='failing'").run();
        await env.DB.prepare("DROP TRIGGER reject_deadline").run();
        rejectFailing = false;
        await runPhase(2, 70_000);
        expect(send).toHaveBeenCalledTimes(6);
        expect(
          await env.DB.prepare(
            "SELECT queue_redispatch_at,queue_dispatch_revision FROM platform_jobs WHERE id='failing'",
          ).first(),
        ).toEqual({ queue_redispatch_at: now + 370_000, queue_dispatch_revision: 2 });
        expect(send).toHaveBeenLastCalledWith({ platformJobId: "failing" });
      } finally {
        await state.storage.deleteAlarm();
        mutable.env = original;
      }
    });
  } finally {
    try {
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_deadline").run();
    } finally {
      clock.mockRestore();
    }
  }
});

describe("Queue dispatch cooldown trimming", () => {
  const ids = (prefix: string, count: number) => Array.from({ length: count }, (_, index) => `${prefix}-${index}`);

  // Runs phase 2 at each offset. Deadline writes fail for `write-failure-*` jobs.
  async function recoverWithCooldowns(
    now: number,
    cooldowns: QueueDispatchCooldown[],
    {
      offsets = [0],
      rejectCheck = false,
      send: sendJob,
    }: { offsets?: number[]; rejectCheck?: boolean; send?: Queue["send"] } = {},
  ) {
    const send = vi.fn<Queue["send"]>(sendJob ?? (async () => queueSendResponse));
    const retained: string[][] = [];
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await env.DB.prepare(`CREATE TRIGGER reject_trim_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at>0 AND OLD.id LIKE 'write-failure-%'
        BEGIN SELECT RAISE(ABORT,'fixture_d1_write_failed'); END`).run();
      await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        const configured = queueRecoveryEnv(original, send, () => false);
        const DB = new Proxy(configured.DB, {
          get(target, property) {
            if (property === "prepare")
              return (sql: string) => {
                if (rejectCheck && sql.startsWith(cooldownProbe)) throw new Error("fixture_cooldown_check_failed");
                return target.prepare(sql);
              };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        mutable.env = { ...configured, DB, AUDIT_ENABLED: "true" };
        try {
          await state.storage.put("queueDispatchCooldowns", cooldowns);
          for (const offset of offsets) {
            clock.mockReturnValue(now + offset);
            await state.storage.put("phase", 2);
            await instance.alarm();
            const stored = await state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns");
            retained.push((stored ?? []).map(({ id }) => id));
          }
        } finally {
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
    } finally {
      clock.mockRestore();
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_trim_deadline").run();
    }
    return { sent: send.mock.calls.map(([message]) => (message as { platformJobId: string }).platformJobId), retained };
  }

  it("clears cooldowns through the recorded revision of the same incarnation", async () => {
    const now = Date.now();
    const held = ids("held", 12);
    const due = ["confirmed", "stale-created", "stale-generation", "stale-no-op", "stale-revision"];
    const failing = ids("write-failure", 4);
    await env.DB.batch([...held, ...due, ...failing].map((id) => recoveryJob(id, now - 1)));
    await env.DB.prepare("UPDATE platform_jobs SET queue_dispatch_revision=1 WHERE id='confirmed'").run();
    const { sent, retained } = await recoverWithCooldowns(
      now,
      [
        ...held.map((id) => cooldownEntry(id, now + 900_000)),
        cooldownEntry("confirmed", now + 900_000),
        cooldownEntry("confirmed", now - 1, { queue_dispatch_revision: 1 }),
        cooldownEntry("stale-created", now + 900_000, { created_at: 1, dispatch_incarnation: "older-incarnation" }),
        cooldownEntry("stale-generation", now + 900_000, { generation: "older" }),
        cooldownEntry("stale-no-op", now - 1),
        cooldownEntry("stale-revision", now + 900_000, { queue_dispatch_revision: 1 }),
      ],
      {
        send: async (message) => {
          const { platformJobId } = message as { platformJobId: string };
          if (platformJobId === "stale-no-op")
            await env.DB.prepare("UPDATE platform_jobs SET generation='2' WHERE id=?").bind(platformJobId).run();
          return queueSendResponse;
        },
      },
    );
    expect(sent).toEqual([...due, ...failing]);
    const expected = [...held, ...failing, "stale-created", "stale-no-op", "stale-revision"];
    expect(retained[0]).toHaveLength(expected.length);
    expect(retained[0]).toEqual(expect.arrayContaining(expected));
  });

  it.each([
    { check: "succeeds", evicted: ["gone-0", "gone-1"] },
    { check: "fails", evicted: ["live-0"] },
  ] as const)("keeps the fence it just wrote when the liveness read $check", async ({ check, evicted }) => {
    const now = Date.now();
    const live = ids("live", 98);
    // Live fences end 20 to 60 minutes out. The fresh fence ends first.
    await env.DB.batch([
      ...live.map((id) => recoveryJob(id, now + 3_600_000)),
      recoveryJob("write-failure-0", now - 1),
    ]);
    const { sent, retained } = await recoverWithCooldowns(
      now,
      [
        ...live.map((id, index) => cooldownEntry(id, now + 1_200_000 + index * 24_000)),
        ...ids("gone", 2).map((id) => cooldownEntry(id, now + 3_000_000)),
      ],
      // The second phase runs after the outage backoff from the first.
      { offsets: [0, 65_000], rejectCheck: check === "fails" },
    );
    expect(sent).toEqual(["write-failure-0"]);
    const removed: readonly string[] = evicted;
    const expected = [...live, "gone-0", "gone-1", "write-failure-0"].filter((id) => !removed.includes(id));
    expect(retained[0]).toHaveLength(expected.length);
    expect(retained[0]).toEqual(expect.arrayContaining(expected));
    expect(retained[1]).toEqual(retained[0]);
  });

  it("evicts expired entries before active fences", async () => {
    const now = Date.now();
    const held = ids("held", 96);
    const expired = ids("expired", 4);
    const failing = ids("write-failure", 4);
    await env.DB.batch([
      ...[...held, ...expired].map((id) => recoveryJob(id, now + 3_600_000)),
      ...failing.map((id) => recoveryJob(id, now - 1)),
    ]);
    const { sent, retained } = await recoverWithCooldowns(now, [
      ...held.map((id) => cooldownEntry(id, now + 900_000)),
      ...expired.map((id) => cooldownEntry(id, now - 1)),
    ]);
    expect(sent).toEqual(failing);
    expect(retained[0]).toHaveLength(100);
    expect(retained[0]).toEqual(expect.arrayContaining([...held, ...failing]));
  });

  const obsoleteReports = [
    { reason: "finished job", row: dispatchRow("finished") },
    { reason: "older snapshot", row: { ...dispatchRow("held-0"), generation: "old" } },
    {
      reason: "older snapshot during D1 outage",
      row: { ...dispatchRow("held-0"), generation: "old" },
      rejectCheck: true,
    },
    { reason: "different creation timestamp", row: { ...dispatchRow("held-0"), created_at: 1 } },
    {
      reason: "different incarnation token",
      row: { ...dispatchRow("held-0"), dispatch_incarnation: "older-incarnation" },
    },
  ];
  it.each(obsoleteReports)(
    "keeps the live entries when a full list receives a report for a $reason",
    async ({ row, rejectCheck }) => {
      const now = Date.now();
      const held = ids("held", 100);
      await env.DB.batch(held.map((id) => recoveryJob(id, now - 1)));
      const stored = held.map((id, index) => cooldownEntry(id, now + 300_000 + index));
      await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        const DB = new Proxy(original.DB, {
          get(target, property) {
            if (property === "prepare")
              return (sql: string) => {
                if (rejectCheck && sql.startsWith(cooldownProbe)) throw new Error("fixture_probe_failed");
                return target.prepare(sql);
              };
            return bindingMember(target, property);
          },
        });
        mutable.env = { ...original, DB };
        try {
          await state.storage.put("queueDispatchCooldowns", stored);
          await instance.recordQueueDispatchFailures([{ row, redispatchAt: now + 600_000 }]);
          expect(await state.storage.get("queueDispatchCooldowns")).toEqual(stored);
        } finally {
          mutable.env = original;
        }
      });
    },
  );

  it.each(["older", "newer"])("keeps the higher revision on overflow after storing the %s one first", async (first) => {
    const now = Date.now();
    const held = ids("held", 99);
    await env.DB.batch([...held, "job", "incoming"].map((id) => recoveryJob(id, now - 1)));
    await env.DB.prepare("UPDATE platform_jobs SET generation='2' WHERE id='job'").run();
    const older = { row: dispatchRow("job"), redispatchAt: now + 600_000 };
    const newer = {
      row: { ...older.row, generation: "2", queue_dispatch_revision: 1 },
      redispatchAt: now + 300_000,
    };
    const [stored, incoming] = first === "older" ? [older, newer] : [newer, older];
    await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      let probes = 0;
      const DB = new Proxy(original.DB, {
        get(target, property) {
          if (property === "prepare")
            return (sql: string) => {
              if (sql.startsWith(cooldownProbe)) {
                probes++;
                throw new Error("fixture_probe_failed");
              }
              return target.prepare(sql);
            };
          return bindingMember(target, property);
        },
      });
      mutable.env = { ...original, DB };
      try {
        await state.storage.put("queueDispatchCooldowns", [
          ...held.map((id, index) => cooldownEntry(id, now + 120_000 + index)),
          { ...stored.row, at: stored.redispatchAt, attempts: 1 },
        ]);
        await instance.recordQueueDispatchFailures([
          incoming,
          { row: dispatchRow("incoming"), redispatchAt: now + 300_000 },
        ]);
        const cooldowns = await state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns");
        expect(probes).toBe(1);
        expect(cooldowns).toHaveLength(100);
        expect(cooldowns?.filter(({ id }) => id === "job")).toEqual([
          { ...newer.row, at: newer.redispatchAt, attempts: 1 },
        ]);
        expect(cooldowns).toContainEqual(cooldownEntry("incoming", now + 300_000));
      } finally {
        mutable.env = original;
      }
    });
  });

  function observeCooldownProbe(database: D1Database, reject: boolean) {
    const probe = vi.fn(() => {
      if (reject) throw new Error("fixture_probe_failed");
    });
    const DB = new Proxy(database, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            if (sql.startsWith(cooldownProbe)) probe();
            return target.prepare(sql);
          };
        return bindingMember(target, property);
      },
    });
    return { DB, probe };
  }

  async function recordAtCapacity(
    DB: D1Database,
    stored: QueueDispatchCooldown[],
    reports: QueueDispatchFailureReport[],
  ) {
    await runInDurableObject(maintenance(), async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      mutable.env = { ...original, DB };
      try {
        await state.storage.put("queueDispatchCooldowns", stored);
        await instance.recordQueueDispatchFailures(reports);
      } finally {
        mutable.env = original;
      }
    });
    return storedCooldowns();
  }

  it.each([
    { probe: "succeeds", rejectProbe: false, createdAt: 0, priorRevision: 9, keepPrior: false },
    { probe: "fails for a reused timestamp", rejectProbe: true, createdAt: 0, priorRevision: 9, keepPrior: true },
    { probe: "fails for a different timestamp", rejectProbe: true, createdAt: 1, priorRevision: 9, keepPrior: false },
    {
      probe: "fails for a reused timestamp and revision",
      rejectProbe: true,
      createdAt: 0,
      priorRevision: 0,
      keepPrior: true,
    },
  ])(
    "defers Queue recovery for a tokenless replacement when the overflow probe $probe",
    async ({ rejectProbe, createdAt, priorRevision, keepPrior }) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const held = ids("held", 99);
      const liveToken = numberedIncarnation(2);
      const { dispatch_incarnation: _token, ...tokenless } = { ...dispatchRow("live"), created_at: createdAt };
      const prior = cooldownEntry(tokenless.id, now + 600_000, {
        dispatch_incarnation: numberedIncarnation(1),
        queue_dispatch_revision: priorRevision,
      });
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      const configured = queueRecoveryEnv(env as Env, send, () => false);
      const { DB, probe } = observeCooldownProbe(configured.DB, rejectProbe);
      probe.mockImplementation(() => {
        clock.mockReturnValue(now + 20_000);
        if (rejectProbe) throw new Error("fixture_probe_failed");
      });
      try {
        await env.DB.batch([
          ...held.map((id) => recoveryJob(id, now + 1_200_000)),
          recoveryJob(tokenless.id, now - 1, null, liveToken),
          env.DB.prepare("UPDATE platform_jobs SET created_at=? WHERE id=?").bind(createdAt, tokenless.id),
        ]);
        const retained = await recordAtCapacity(
          DB,
          [...held.map((id) => cooldownEntry(id, now + 1_200_000)), prior],
          [{ row: tokenless, redispatchAt: now + 900_000 }],
        );
        expect(probe).toHaveBeenCalledOnce();
        expect(retained).toEqual([
          ...held.map((id) => cooldownEntry(id, now + 1_200_000)),
          ...(keepPrior ? [prior] : []),
          {
            ...tokenless,
            dispatch_incarnation: null,
            attempts: 1,
            at: now + 900_000,
            tokenlessUntil: now + 300_000,
          },
        ]);

        clock.mockReturnValue(now + 60_000);
        await alarmAt(2, configured);
        expect(send).not.toHaveBeenCalled();
        const nextDeadline = now + 300_000;
        const schedule = await runInDurableObject(maintenance(), (_instance, state) => state.storage.get("schedule"));
        expect(schedule).toMatchObject({ jobRetryAt: nextDeadline });
        expect((await alarmAt(10, configured)).alarm).toBe(nextDeadline);
        clock.mockReturnValue(nextDeadline - 1);
        await alarmAt(2, configured);
        expect(send).not.toHaveBeenCalled();
        clock.mockReturnValue(nextDeadline);
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: tokenless.id });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    { revision: 4, refreshed: false },
    { revision: 4, refreshed: true },
    { revision: 5, refreshed: false },
  ])(
    "keeps rev 5 through its full deadline alongside an ambiguous rev $revision overlap (refreshed: $refreshed)",
    async ({ revision, refreshed }) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const held = ids("held", refreshed ? 98 : 99);
      const tokenless = { id: "job", generation: "1", created_at: 0, queue_dispatch_revision: revision };
      const live = cooldownEntry(tokenless.id, now + 500_000, { queue_dispatch_revision: 5 });
      const older = cooldownEntry(tokenless.id, now + 300_000, {
        ...tokenless,
        dispatch_incarnation: null,
        tokenlessUntil: now + 180_000,
      });
      const { DB, probe } = observeCooldownProbe(env.DB, true);
      try {
        await env.DB.batch([
          recoveryJob(tokenless.id, now - 1),
          env.DB.prepare("UPDATE platform_jobs SET queue_dispatch_revision=5 WHERE id=?").bind(tokenless.id),
        ]);
        const retained = await recordAtCapacity(
          DB,
          [
            ...held.map((id, index) => cooldownEntry(id, now + (index === 0 ? 120_000 : 800_000))),
            live,
            ...(refreshed ? [older] : []),
          ],
          [
            { row: tokenless, redispatchAt: now + 300_000 },
            ...(refreshed ? [{ row: dispatchRow("incoming"), redispatchAt: now + 300_000 }] : []),
            { row: dispatchRow("additional"), redispatchAt: now + 300_000 },
          ],
        );
        expect(probe).toHaveBeenCalledOnce();
        expect(retained).toHaveLength(101);
        expect(retained?.filter(({ id }) => id === tokenless.id)).toEqual([
          live,
          { ...older, attempts: refreshed ? 2 : 1, tokenlessUntil: now + 300_000 },
        ]);
        expect(retained?.filter(({ id }) => id.startsWith("held-")).map(({ id }) => id)).toEqual(held.slice(1));
        expect(retained?.at(-1)).toEqual(cooldownEntry("additional", now + 300_000));
        const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
        const configured = queueRecoveryEnv(env as Env, send, () => false);
        clock.mockReturnValue(live.at - 1);
        await alarmAt(2, configured);
        expect(send).not.toHaveBeenCalled();
        clock.mockReturnValue(live.at);
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: live.id });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([5, 6])("keeps a newly reported exact cooldown alongside a stored rev %s overlap", async (revision) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const held = ids("held", 99).map((id) => cooldownEntry(id, now + 800_000));
    const live = cooldownEntry("job", now + 500_000, { queue_dispatch_revision: 6 });
    const overlap = cooldownEntry(live.id, now + 600_000, {
      queue_dispatch_revision: revision,
      dispatch_incarnation: null,
      tokenlessUntil: now + 200_000,
    });
    const { DB, probe } = observeCooldownProbe(env.DB, true);
    try {
      await env.DB.batch([
        recoveryJob(live.id, now - 1),
        env.DB.prepare("UPDATE platform_jobs SET queue_dispatch_revision=6 WHERE id=?").bind(live.id),
      ]);
      const retained = await recordAtCapacity(DB, [...held, overlap], [{ row: live, redispatchAt: live.at }]);
      expect(probe).toHaveBeenCalledOnce();
      expect(retained).toEqual([...held, overlap, live]);

      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      const configured = queueRecoveryEnv(env as Env, send, () => false);
      clock.mockReturnValue(now + 200_000);
      await alarmAt(2, configured);
      expect(send).not.toHaveBeenCalled();
      clock.mockReturnValue(live.at);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: live.id });
    } finally {
      clock.mockRestore();
    }
  });

  it("bounds the ambiguity reserve across failed probes and reclaims it on a successful probe", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const jobs = ids("job", 10);
      const extraJob = "job-10";
      const allIds = [...jobs, extraJob, ...ids("held", 89)];
      await env.DB.batch([
        ...allIds.map((id) => recoveryJob(id, now - 1)),
        env.DB.prepare("UPDATE platform_jobs SET queue_dispatch_revision=5"),
      ]);
      const exactCooldown = (id: string) => cooldownEntry(id, now + 600_000, { queue_dispatch_revision: 5 });
      const exact = allIds.map(exactCooldown);
      const overlapReport = (id: string) => ({
        row: { id, generation: "1", created_at: 0, queue_dispatch_revision: 4 },
        redispatchAt: now + 300_000,
      });
      const extra = overlapReport(extraJob);
      const { DB, probe } = observeCooldownProbe(env.DB, true);
      const first = (await recordAtCapacity(DB, exact, jobs.map(overlapReport))) ?? [];
      expect(first).toHaveLength(110);
      const second = (await recordAtCapacity(DB, first, [extra])) ?? [];
      expect(probe).toHaveBeenCalledTimes(2);
      expect(second).toHaveLength(110);
      expect(second.filter(({ queue_dispatch_revision }) => queue_dispatch_revision === 5)).toEqual(exact);
      expect(second).toContainEqual({
        ...extra.row,
        dispatch_incarnation: null,
        attempts: 1,
        at: now + 300_000,
        tokenlessUntil: now + 300_000,
      });
      const refresh = exactCooldown("job-0");
      const refreshOnly = [{ row: refresh, redispatchAt: refresh.at }];
      clock.mockReturnValue(now + 59_999);
      const refreshed = (await recordAtCapacity(DB, second, refreshOnly)) ?? [];
      expect(probe).toHaveBeenCalledTimes(2);
      expect(refreshed).toEqual([{ ...refresh, attempts: 2 }, ...second.slice(1)]);

      const checked = observeCooldownProbe(env.DB, false);
      clock.mockReturnValue(now + 60_000);
      const pruned = await recordAtCapacity(checked.DB, refreshed, refreshOnly);
      expect(checked.probe).toHaveBeenCalledOnce();
      expect(pruned).toEqual([{ ...refresh, attempts: 3 }, ...exact.slice(1)]);
    } finally {
      clock.mockRestore();
    }
  });

  it("probes a refresh when an expired exact cooldown no longer qualifies its overlap for the reserve", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const refresh = cooldownEntry("held-0", now + 800_000);
      const held = [refresh, ...ids("other", 98).map((id) => cooldownEntry(id, now + 800_000))];
      const exact = cooldownEntry("job", now + 30_000, { queue_dispatch_revision: 5 });
      const { dispatch_incarnation: _token, ...tokenless } = dispatchRow(exact.id);
      const overlap = {
        ...tokenless,
        dispatch_incarnation: null,
        at: now + 300_000,
        attempts: 1,
        tokenlessUntil: now + 300_000,
      };
      const { DB, probe } = observeCooldownProbe(env.DB, true);
      const stored =
        (await recordAtCapacity(DB, [...held, exact], [{ row: tokenless, redispatchAt: overlap.at }])) ?? [];
      expect(stored).toEqual([...held, exact, overlap]);
      expect(probe).toHaveBeenCalledOnce();

      clock.mockReturnValue(exact.at);
      const trimmed = await recordAtCapacity(DB, stored, [{ row: refresh, redispatchAt: refresh.at }]);
      expect(probe).toHaveBeenCalledTimes(2);
      expect(trimmed).toEqual([{ ...refresh, attempts: 2 }, ...held.slice(1), overlap]);
    } finally {
      clock.mockRestore();
    }
  });

  it("probes an overflow when a report reintroduces a pruned tokenless key", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const held = ids("held", 99);
      await env.DB.batch([
        ...[...held, "job"].map((id) => recoveryJob(id, now - 1)),
        env.DB.prepare("UPDATE platform_jobs SET queue_dispatch_revision=5 WHERE id='job'"),
      ]);
      const at = now + 600_000;
      const exact = [
        ...held.map((id) => cooldownEntry(id, at)),
        cooldownEntry("job", at, { queue_dispatch_revision: 5 }),
      ];
      const { dispatch_incarnation: _token, ...tokenless } = dispatchRow("job");
      const overlapRow = { ...tokenless, queue_dispatch_revision: 4 };
      const failed = observeCooldownProbe(env.DB, true);
      const stored = (await recordAtCapacity(failed.DB, exact, [{ row: overlapRow, redispatchAt: now + 5000 }])) ?? [];
      expect(failed.probe).toHaveBeenCalledOnce();
      expect(stored).toEqual([
        ...exact,
        { ...overlapRow, dispatch_incarnation: null, tokenlessUntil: now + 5000, attempts: 1, at: now + 60_000 },
      ]);

      clock.mockReturnValue(now + 10_000);
      const checked = observeCooldownProbe(env.DB, false);
      const trimmed = await recordAtCapacity(checked.DB, stored, [{ row: overlapRow, redispatchAt: at }]);
      expect(checked.probe).toHaveBeenCalledOnce();
      expect(trimmed).toEqual(exact);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps the replacement overlap reported after a successful probe started", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const held = ids("held", 99);
      const job = "replaced";
      const priorToken = numberedIncarnation(1);
      const prior = cooldownEntry(job, now + 600_000, {
        dispatch_incarnation: priorToken,
        queue_dispatch_revision: 5,
      });
      const { dispatch_incarnation: _token, ...tokenless } = dispatchRow(job);
      await env.DB.batch([
        ...held.map((id) => recoveryJob(id, now + 1_200_000)),
        recoveryJob(job, now - 1, null, priorToken),
        env.DB.prepare("UPDATE platform_jobs SET queue_dispatch_revision=5 WHERE id=?").bind(job),
      ]);
      await runInDurableObject(maintenance(), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        const failed = observeCooldownProbe(original.DB, true);
        const DB = new Proxy(original.DB, {
          get(target, property) {
            if (property !== "prepare") return bindingMember(target, property);
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (!sql.startsWith(cooldownProbe)) return statement;
              return {
                bind: (input: string) => ({
                  all: async () => {
                    const result = await statement.bind(input).all();
                    await env.DB.batch([
                      env.DB.prepare("DELETE FROM platform_jobs WHERE id=?").bind(job),
                      recoveryJob(job, now - 1, null, numberedIncarnation(2)),
                    ]);
                    mutable.env = { ...original, DB: failed.DB };
                    await instance.recordQueueDispatchFailures([{ row: tokenless, redispatchAt: now + 300_000 }]);
                    return result;
                  },
                }),
              };
            };
          },
        });
        mutable.env = { ...original, DB };
        try {
          await state.storage.put("queueDispatchCooldowns", [
            ...held.map((id) => cooldownEntry(id, now + 1_200_000)),
            prior,
          ]);
          const obsolete = { row: dispatchRow("finished"), redispatchAt: now + 300_000 };
          await instance.recordQueueDispatchFailures([obsolete]);
        } finally {
          mutable.env = original;
        }
        expect(failed.probe).toHaveBeenCalledOnce();
      });
      const retained = await storedCooldowns();
      expect(retained).toHaveLength(101);
      expect(retained?.filter(({ id }) => id === job)).toEqual([
        prior,
        { ...tokenless, dispatch_incarnation: null, attempts: 1, at: now + 300_000, tokenlessUntil: now + 300_000 },
      ]);
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      await alarmAt(
        2,
        queueRecoveryEnv(env as Env, send, () => false),
      );
      expect(send).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { proof: "current D1 probe", rejectProbe: false, newReport: false },
    { proof: "stored explicit null report", rejectProbe: true, newReport: false },
    { proof: "incoming explicit null report", rejectProbe: true, newReport: true },
  ])("ranks a verified legacy cooldown by its full deadline ($proof)", async ({ rejectProbe, newReport }) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const held = ids("held", newReport ? 100 : 99);
    const legacy = cooldownEntry("legacy", now + (newReport ? 60_000 : 600_000), {
      dispatch_incarnation: null,
      ...(rejectProbe ? { legacyObservedAfterMigration: true } : { tokenlessUntil: now - 1 }),
    });
    const { DB, probe } = observeCooldownProbe(env.DB, rejectProbe);
    try {
      await env.DB.batch([
        ...[...held, legacy.id, "incoming"].map((id) => recoveryJob(id, now - 1)),
        env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation=NULL WHERE id='legacy'"),
      ]);
      const retained = await recordAtCapacity(
        DB,
        [...held.map((id, index) => cooldownEntry(id, now + 300_000 + index)), ...(newReport ? [] : [legacy])],
        [
          newReport
            ? { row: { ...dispatchRow(legacy.id), dispatch_incarnation: null }, redispatchAt: now - 1 }
            : { row: dispatchRow("incoming"), redispatchAt: now + 400_000 },
        ],
      );
      expect(probe).toHaveBeenCalledOnce();
      expect(retained).toHaveLength(100);
      expect(retained?.map(({ id }) => id)).toEqual([...held.slice(1), legacy.id, ...(newReport ? [] : ["incoming"])]);
      expect(retained?.find(({ id }) => id === legacy.id)).toEqual(legacy);
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      await alarmAt(
        2,
        queueRecoveryEnv(env as Env, send, () => false),
      );
      expect(send.mock.calls.map(([message]) => message)).toEqual([
        { platformJobId: held[0] },
        ...(newReport ? [{ platformJobId: "incoming" }] : []),
      ]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { probeResult: "confirmed overlap", rejectProbe: false, overlapMs: 300_000 },
    { probeResult: "failed with active overlap", rejectProbe: true, overlapMs: 300_000 },
    { probeResult: "failed with expired overlap", rejectProbe: true, overlapMs: -1 },
    { probeResult: "failed with no overlap deadline", rejectProbe: true, overlapMs: null },
  ])(
    "evicts an unverified or overlap-only entry before a longer exact cooldown ($probeResult)",
    async ({ rejectProbe, overlapMs }) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const held = ids("held", 98);
        await env.DB.batch([...held, "exact", "overlap", "incoming"].map((id) => recoveryJob(id, now - 1)));
        const { DB, probe } = observeCooldownProbe(env.DB, rejectProbe);
        const exact = cooldownEntry("exact", now + 1_200_000);
        const overlap = cooldownEntry("overlap", now + 2_400_000, {
          dispatch_incarnation: null,
          ...(overlapMs === null ? {} : { tokenlessUntil: now + overlapMs }),
        });
        const retained = await recordAtCapacity(
          DB,
          [...held.map((id) => cooldownEntry(id, now + 1_800_000)), exact, overlap],
          [{ row: dispatchRow("incoming"), redispatchAt: now + 1_200_000 }],
        );
        expect(probe).toHaveBeenCalledOnce();
        expect(retained?.map(({ id }) => id)).toEqual([...held, exact.id, "incoming"]);
        const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
        await alarmAt(
          2,
          queueRecoveryEnv(env as Env, send, () => false),
        );
        expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: overlap.id });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each([
    { state: "expired", oldAt: -1, staleAt: 180_000, staleToken: "stale" },
    { state: "active", oldAt: 60_000, staleAt: 1_200_000, staleToken: "opaque-override" },
  ])("keeps a refreshed $state cooldown when order is unknown", async ({ oldAt, staleAt, staleToken }) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const held = ids("held", 98);
    const live = dispatchRow("job");
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    const { DB, probe } = observeCooldownProbe(configured.DB, true);
    try {
      await recoveryJob("job", now - 1).run();
      await runInDurableObject(maintenance(), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        mutable.env = { ...original, DB };
        try {
          await state.storage.put("queueDispatchCooldowns", [
            ...held.map((id) => cooldownEntry(id, now + 600_000)),
            cooldownEntry("job", now + oldAt),
            cooldownEntry("job", now + staleAt, { dispatch_incarnation: staleToken, attempts: 6 }),
          ]);
          await instance.recordQueueDispatchFailures([
            { row: live, redispatchAt: now + 300_000 },
            { row: dispatchRow("incoming"), redispatchAt: now + 300_000 },
          ]);
          const retained = await state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns");
          expect(probe).toHaveBeenCalledOnce();
          expect(retained?.map(({ id }) => id)).toEqual([...held, "job", "incoming"]);
          expect(retained?.find(({ id }) => id === "job")).toEqual({ ...live, at: now + 300_000, attempts: 2 });
        } finally {
          mutable.env = original;
        }
      });
      clock.mockReturnValue(now + 299_999);
      await alarmAt(2, configured);
      expect(send).not.toHaveBeenCalled();
      clock.mockReturnValue(now + 300_000);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "job" });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { earlier: "numbered", oldToken: numberedIncarnation(1), lateRefresh: false },
    { earlier: "numbered", oldToken: numberedIncarnation(1), lateRefresh: true },
    { earlier: "0119", oldToken: unnumberedIncarnation, lateRefresh: false },
    { earlier: "0119", oldToken: unnumberedIncarnation, lateRefresh: true },
  ])(
    "keeps the newer incarnation at capacity ($earlier prior token, late refresh: $lateRefresh)",
    async ({ oldToken, lateRefresh }) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const held = ids("held", lateRefresh ? 98 : 99);
      const stale = { ...dispatchRow("job"), dispatch_incarnation: oldToken, queue_dispatch_revision: 9 };
      const live = { ...dispatchRow("job"), dispatch_incarnation: numberedIncarnation(2) };
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      const configured = queueRecoveryEnv(env as Env, send, () => false);
      const { DB, probe } = observeCooldownProbe(configured.DB, true);
      const redispatchAt = now + 300_000;
      try {
        await recoveryJob("job", now - 1, null, live.dispatch_incarnation).run();
        await runInDurableObject(maintenance(), async (instance, state) => {
          const mutable = instance as unknown as { env: Env };
          const original = mutable.env;
          mutable.env = { ...original, DB };
          try {
            await state.storage.put("queueDispatchCooldowns", [
              ...held.map((id) => cooldownEntry(id, now + 600_000)),
              { ...stale, at: lateRefresh ? now - 1 : now + 900_000, attempts: 1 },
              ...(lateRefresh ? [{ ...live, at: redispatchAt, attempts: 1 }] : []),
            ]);
            await instance.recordQueueDispatchFailures([
              { row: lateRefresh ? stale : live, redispatchAt },
              // Force a probe even after the obsolete incarnation is removed.
              { row: { ...dispatchRow("held-0"), dispatch_incarnation: "unresolved" }, redispatchAt },
              ...(lateRefresh ? [{ row: dispatchRow("incoming"), redispatchAt }] : []),
            ]);
            expect(probe).toHaveBeenCalledOnce();
            const cooldowns = await state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns");
            expect(cooldowns?.map(({ id }) => id)).toEqual([...held, "job", ...(lateRefresh ? ["incoming"] : [])]);
            expect(cooldowns?.find(({ id }) => id === "job")).toEqual({ ...live, at: redispatchAt, attempts: 1 });
          } finally {
            mutable.env = original;
          }
        });
        clock.mockReturnValue(redispatchAt - 1);
        await alarmAt(2, configured);
        expect(send).not.toHaveBeenCalled();
        clock.mockReturnValue(redispatchAt);
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "job" });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("removes stored empty tokens before considering legacy reports", async () => {
    const now = Date.now();
    const row = { ...dispatchRow("job"), dispatch_incarnation: null };
    await runInDurableObject(maintenance(), async (instance, state) => {
      await state.storage.put("queueDispatchCooldowns", [
        cooldownEntry("job", now + 300_000, { dispatch_incarnation: "" }),
      ]);
      await instance.recordQueueDispatchFailures([{ row, redispatchAt: now + 300_000 }]);
    });
    expect(await storedCooldowns()).toEqual([
      { ...row, legacyObservedAfterMigration: true, at: now + 300_000, attempts: 1 },
    ]);
  });

  it.each([
    { first: 2, storedVerified: true, reportVerified: true },
    { first: 3, storedVerified: true, reportVerified: true },
    { first: 2, storedVerified: false, reportVerified: true },
    { first: 3, storedVerified: true, reportVerified: false },
    { first: 2, storedVerified: false, reportVerified: false },
    { first: 3, storedVerified: false, reportVerified: false },
  ])(
    "keeps every live cooldown at capacity (first legacy revision: $first, stored: $storedVerified, report: $reportVerified)",
    async ({ first, storedVerified, reportVerified }) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const held = ids("held", 99);
      const { dispatch_incarnation: _token, ...legacyFields } = dispatchRow("job");
      const legacy = (revision: number) => ({
        ...legacyFields,
        queue_dispatch_revision: revision,
      });
      const deadline = (revision: number) => now + (revision === 3 ? 300_000 : 600_000);
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      const configured = queueRecoveryEnv(env as Env, send, () => false);
      try {
        await env.DB.batch([
          ...held.map((id) => recoveryJob(id, now - 1)),
          recoveryJob("job", now - 1),
          env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation=NULL,queue_dispatch_revision=3 WHERE id='job'"),
        ]);
        const second = first === 2 ? 3 : 2;
        const verified = storedVerified || reportVerified;
        await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
          const mutable = instance as unknown as { env: Env };
          const original = mutable.env;
          const { DB, probe } = observeCooldownProbe(original.DB, verified);
          const unresolvedConflict = verified && first === 2;
          mutable.env = { ...original, DB };
          try {
            await state.storage.put("queueDispatchCooldowns", [
              ...held.map((id, index) => cooldownEntry(id, now + 600_000 + index)),
              {
                ...legacy(first),
                dispatch_incarnation: null,
                ...(storedVerified ? { legacyObservedAfterMigration: true } : {}),
                at: deadline(first),
                attempts: 1,
              },
            ]);
            await instance.recordQueueDispatchFailures([
              {
                row: { ...legacy(second), ...(reportVerified ? { dispatch_incarnation: null } : {}) },
                redispatchAt: deadline(second),
              },
              ...(unresolvedConflict
                ? [
                    {
                      row: { ...dispatchRow("held-0"), dispatch_incarnation: "unresolved-incarnation" },
                      redispatchAt: now + 300_000,
                    },
                  ]
                : []),
            ]);
            const retained = await state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns");
            expect(probe).toHaveBeenCalledTimes(storedVerified && reportVerified && !unresolvedConflict ? 0 : 1);
            expect(retained).toHaveLength(100);
            const revisions = (retained ?? [])
              .filter(({ id }) => id === "job")
              .map((row) => row.queue_dispatch_revision);
            expect(revisions).toEqual([3]);
            expect(retained?.map(({ id }) => id)).toEqual(expect.arrayContaining(held));
          } finally {
            mutable.env = original;
          }
        });
        clock.mockReturnValue(now + 299_999);
        await alarmAt(2, configured);
        expect(send).not.toHaveBeenCalled();
        clock.mockReturnValue(now + 300_000);
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "job" });
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("keeps one active overlap per job when evicting multiple unresolved snapshots", async () => {
    const now = Date.now();
    const held = ids("held", 96);
    const duplicates = [
      cooldownEntry("first", now + 60_000, { dispatch_incarnation: null }),
      cooldownEntry("first", now + 120_000, { dispatch_incarnation: null, created_at: 1 }),
      cooldownEntry("second", now + 180_000, { dispatch_incarnation: null }),
      cooldownEntry("second", now + 240_000, { dispatch_incarnation: null, created_at: 1 }),
    ].map((entry) => ({ ...entry, tokenlessUntil: entry.at }));
    await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      const { DB, probe } = observeCooldownProbe(original.DB, true);
      mutable.env = { ...original, DB };
      try {
        await state.storage.put("queueDispatchCooldowns", [
          ...held.map((id) => cooldownEntry(id, now + 900_000)),
          ...duplicates,
        ]);
        const incoming = ["reported-0", "reported-1"];
        await instance.recordQueueDispatchFailures(
          incoming.map((id) => ({ row: dispatchRow(id), redispatchAt: now + 300_000 })),
        );
        expect(probe).toHaveBeenCalledTimes(1);
        const retained = await state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns");
        expect(retained).toHaveLength(100);
        expect(retained?.map(({ id }) => id)).toEqual([...held, "first", "second", ...incoming]);
        expect(retained?.filter(({ dispatch_incarnation }) => dispatch_incarnation === null)).toEqual([
          duplicates[1],
          duplicates[3],
        ]);
      } finally {
        mutable.env = original;
      }
    });
  });

  it.each([false, true])("keeps a verified legacy replacement (stored null: %s)", async (explicitNull) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const held = ids("held", 99);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    const { DB, probe } = observeCooldownProbe(configured.DB, true);
    try {
      // The fixture represents a row re-inserted at the same timestamp before 0119 ran.
      await env.DB.batch([
        ...held.map((id) => recoveryJob(id, now - 1)),
        recoveryJob("replacement", now - 1),
        env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation=NULL WHERE id='replacement'"),
      ]);
      await env.DB.prepare(`CREATE TRIGGER reject_replacement_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at>0 AND OLD.id='replacement'
        BEGIN SELECT RAISE(ABORT,'fixture_replacement_deadline_failed'); END`).run();
      const { dispatch_incarnation: _token, ...legacy } = dispatchRow("replacement");
      await runInDurableObject(maintenance(), async (_instance, state) => {
        await state.storage.put("queueDispatchCooldowns", [
          ...held.map((id) => cooldownEntry(id, now + 600_000)),
          {
            ...legacy,
            ...(explicitNull ? { dispatch_incarnation: null } : {}),
            queue_dispatch_revision: 2,
            at: now + 600_000,
            attempts: 1,
          },
        ]);
      });
      await alarmAt(2, { ...configured, DB });
      expect(probe).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "replacement" });
      const retained = await storedCooldowns();
      expect(retained?.map(({ id }) => id)).toEqual([...held, "replacement"]);
      expect(retained?.at(-1)).toEqual(
        cooldownEntry("replacement", now + 300_000, {
          dispatch_incarnation: null,
          legacyObservedAfterMigration: true,
        }),
      );
      clock.mockReturnValue(now + 299_999);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledOnce();
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_replacement_deadline").run();
      clock.mockRestore();
    }
  });

  it("clears earlier legacy revisions on a successful deadline write", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    const other = cooldownEntry("legacy", now + 600_000, { dispatch_incarnation: null, created_at: 1 });
    try {
      await env.DB.batch([
        recoveryJob("legacy", now - 1),
        env.DB.prepare(
          "UPDATE platform_jobs SET dispatch_incarnation=NULL,queue_dispatch_revision=3 WHERE id='legacy'",
        ),
      ]);
      await runInDurableObject(maintenance(), async (_instance, state) => {
        await state.storage.put("queueDispatchCooldowns", [
          cooldownEntry("legacy", now + 600_000, { dispatch_incarnation: null, queue_dispatch_revision: 2 }),
          cooldownEntry("legacy", now - 1, { dispatch_incarnation: null, queue_dispatch_revision: 3 }),
          other,
        ]);
      });
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "legacy" });
      expect(await storedCooldowns()).toEqual([other]);
    } finally {
      clock.mockRestore();
    }
  });

  it.each([false, true])(
    "merges a refreshed report while the probe is in flight (tokenless: %s)",
    async (tokenless) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const held = ids("held", 98);
      const exact = dispatchRow("held-0");
      const { dispatch_incarnation: _token, ...omitted } = exact;
      const overlap = tokenless ? { dispatch_incarnation: null, tokenlessUntil: now - 1 } : {};
      try {
        await env.DB.batch([...held, "incoming"].map((id) => recoveryJob(id, now - 1)));
        await runInDurableObject(maintenance(), async (instance, state) => {
          const mutable = instance as unknown as { env: Env };
          const original = mutable.env;
          let probes = 0;
          const DB = new Proxy(original.DB, {
            get(target, property) {
              if (property === "prepare")
                return (sql: string) => {
                  const statement = target.prepare(sql);
                  if (!sql.startsWith(cooldownProbe)) return statement;
                  return {
                    bind: (input: string) => ({
                      all: async () => {
                        const result = await statement.bind(input).all();
                        probes++;
                        if (probes === 1)
                          await instance.recordQueueDispatchFailures([
                            { row: tokenless ? omitted : exact, redispatchAt: now + 600_000 },
                          ]);
                        return result;
                      },
                    }),
                  };
                };
              return bindingMember(target, property);
            },
          });
          mutable.env = { ...original, DB };
          try {
            await state.storage.put("queueDispatchCooldowns", [
              cooldownEntry(exact.id, now + 300_000, overlap),
              ...[...held.slice(1), "gone-0", "gone-1"].map((id) => cooldownEntry(id, now + 300_000)),
            ]);
            await instance.recordQueueDispatchFailures([{ row: dispatchRow("incoming"), redispatchAt: now + 300_000 }]);
            const stored = await state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns");
            expect(probes).toBe(1);
            expect(stored?.map(({ id }) => id)).toEqual([...held, "incoming"]);
            expect(stored?.[0]).toEqual(
              cooldownEntry(exact.id, now + 600_000, {
                attempts: 2,
                ...(tokenless ? { dispatch_incarnation: null, tokenlessUntil: now + 300_000 } : {}),
              }),
            );
          } finally {
            mutable.env = original;
          }
        });
      } finally {
        clock.mockRestore();
      }
    },
  );
});

describe("Queue dispatch cooldown ordering", () => {
  const publication = { workspaceId: "workspace", kind: "publication", key: "site" };
  const publicationJobId = jobIdForIntent(publication);
  const readPublicationJob = () =>
    env.DB.prepare(
      "SELECT id,generation,created_at,dispatch_incarnation,queue_dispatch_revision FROM platform_jobs WHERE id=?",
    )
      .bind(publicationJobId)
      .first<QueueDispatchRow>();
  // Hold the legacy timestamp fixed independently of D1's wall clock.
  const fixPublicationJobTimestamp = () =>
    env.DB.prepare("UPDATE platform_jobs SET created_at=0 WHERE id=?").bind(publicationJobId);

  async function insertPublicationJob() {
    await env.DB.batch([
      env.DB.prepare("INSERT INTO workspaces(id,name,created_at) VALUES('workspace','Workspace',1)"),
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES('owner','Owner','owner@example.test',1,1)",
      ),
      env.DB.prepare(`INSERT INTO publications
        (id,workspace_id,space_id,url_key,config_json,active,created_by,created_at,updated_at)
        VALUES('site','workspace','workspace-general','site','{}',1,'owner',1,1)`),
      fixPublicationJobTimestamp(),
    ]);
  }

  async function recreatePublicationJob() {
    await env.DB.batch([
      env.DB.prepare("DELETE FROM platform_jobs WHERE id=?").bind(publicationJobId),
      env.DB.prepare("UPDATE publications SET needs_build=0 WHERE id='site'"),
      env.DB.prepare("UPDATE publications SET needs_build=1 WHERE id='site'"),
      fixPublicationJobTimestamp(),
    ]);
  }

  it("keeps a recreated publication job's cooldown despite an older row's higher revision", async () => {
    await insertPublicationJob();
    await env.DB.prepare("UPDATE platform_jobs SET queue_dispatch_revision=2 WHERE id=?").bind(publicationJobId).run();
    const older = (await readPublicationJob())!;
    await recreatePublicationJob();
    const recreated = (await readPublicationJob())!;
    expect(recreated).toMatchObject({ id: older.id, created_at: older.created_at, queue_dispatch_revision: 0 });
    expect(recreated.dispatch_incarnation).not.toBe(older.dispatch_incarnation);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    try {
      await maintenance().recordQueueDispatchFailures([{ row: older, redispatchAt: now + 300_000 }]);
      await env.DB.prepare(`CREATE TRIGGER reject_recreated_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at>0 BEGIN SELECT RAISE(ABORT,'fixture_recreated_deadline_failed'); END`).run();
      expect(await notifyPlatformJob(configured, publication)).toBe(true);
      expect(await storedCooldowns()).toContainEqual({ ...recreated, attempts: 1, at: now + 300_000 });
      await env.DB.prepare("DROP TRIGGER reject_recreated_deadline").run();

      clock.mockReturnValue(now + 299_999);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledTimes(1);
      clock.mockReturnValue(now + 300_000);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenLastCalledWith({ platformJobId: publicationJobId });
    } finally {
      clock.mockRestore();
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_recreated_deadline").run();
    }
  });

  it("isolates cooldowns and delayed deadline writes when every legacy field repeats", async () => {
    await insertPublicationJob();
    const original = (await readPublicationJob())!;
    await recreatePublicationJob();
    const selected = (await readPublicationJob())!;
    expect(selected).toEqual({ ...original, dispatch_incarnation: expect.any(String) });
    expect(selected.dispatch_incarnation).not.toBe(original.dispatch_incarnation);
    await maintenance().recordQueueDispatchFailures([{ row: original, redispatchAt: Date.now() + 300_000 }]);
    const send = vi.fn<Queue["send"]>(async () => {
      await recreatePublicationJob();
      return queueSendResponse;
    });

    await alarmAt(
      2,
      queueRecoveryEnv(env as Env, send, () => false),
    );
    expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: publicationJobId });
    const recreated = await readPublicationJob();
    expect(recreated).toEqual({ ...selected, dispatch_incarnation: expect.any(String) });
    expect(recreated?.dispatch_incarnation).not.toBe(selected.dispatch_incarnation);
    expect(
      await env.DB.prepare("SELECT queue_redispatch_at FROM platform_jobs WHERE id=?")
        .bind(publicationJobId)
        .first("queue_redispatch_at"),
    ).toBe(0);
  });

  it("honors old legacy storage and new tokenless reports on their matching rows", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    const legacyRow = (id: string) => ({ id, generation: "1", created_at: 0, queue_dispatch_revision: 0 });
    try {
      await env.DB.batch([
        recoveryJob("legacy", now - 1),
        recoveryJob("tokenized", now - 1),
        env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation=NULL WHERE id='legacy'"),
      ]);
      await runInDurableObject(maintenance(), async (instance, state) => {
        // Storage from the old Worker omits the field, as do its RPC reports.
        await state.storage.put("queueDispatchCooldowns", [{ ...legacyRow("legacy"), attempts: 1, at: now + 240_000 }]);
        await instance.recordQueueDispatchFailures([{ row: legacyRow("tokenized"), redispatchAt: now + 240_000 }]);
      });
      await alarmAt(2, configured);
      expect(send).not.toHaveBeenCalled();
      expect(await storedCooldowns()).toEqual([
        { ...legacyRow("legacy"), attempts: 1, at: now + 240_000 },
        {
          ...legacyRow("tokenized"),
          dispatch_incarnation: null,
          tokenlessUntil: now + 240_000,
          attempts: 1,
          at: now + 240_000,
        },
      ]);

      clock.mockReturnValue(now + 240_000);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledTimes(2);
      expect(send).toHaveBeenNthCalledWith(1, { platformJobId: "legacy" });
      expect(send).toHaveBeenLastCalledWith({ platformJobId: "tokenized" });
      expect(await storedCooldowns()).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([{ generation: "older" }, { created_at: 1 }, { queue_dispatch_revision: 1 }])(
    "does not defer a tokenized row when a tokenless report differs in %j",
    async (mismatch) => {
      const now = Date.now();
      const { dispatch_incarnation: _token, ...tokenless } = dispatchRow("job");
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      await recoveryJob(tokenless.id, now - 1).run();
      await maintenance().recordQueueDispatchFailures([
        { row: { ...tokenless, ...mismatch }, redispatchAt: now + 300_000 },
      ]);
      await alarmAt(
        2,
        queueRecoveryEnv(env as Env, send, () => false),
      );
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: tokenless.id });
    },
  );

  it("keeps a tokenless report distinct from a verified NULL and an exact fence", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const row = { ...dispatchRow("job"), dispatch_incarnation: numberedIncarnation(2) };
    const { dispatch_incarnation: _token, ...tokenless } = row;
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    try {
      await recoveryJob(row.id, now - 1, null, row.dispatch_incarnation).run();
      await maintenance().recordQueueDispatchFailures([
        { row: { ...tokenless, dispatch_incarnation: null }, redispatchAt: now + 600_000 },
        { row: tokenless, redispatchAt: now + 300_000 },
      ]);
      expect(await storedCooldowns()).toEqual([
        {
          ...tokenless,
          dispatch_incarnation: null,
          legacyObservedAfterMigration: true,
          attempts: 1,
          at: now + 600_000,
        },
        { ...tokenless, dispatch_incarnation: null, tokenlessUntil: now + 300_000, attempts: 1, at: now + 300_000 },
      ]);

      await maintenance().recordQueueDispatchFailures([{ row, redispatchAt: now + 420_000 }]);
      expect(await storedCooldowns()).toEqual([
        { ...tokenless, dispatch_incarnation: null, tokenlessUntil: now + 300_000, attempts: 1, at: now + 300_000 },
        { ...row, attempts: 1, at: now + 420_000 },
      ]);
      clock.mockReturnValue(now + 60_000);
      expect((await alarmAt(10, configured)).alarm).toBe(now + 420_000);
      clock.mockReturnValue(now + 300_000);
      await alarmAt(2, configured);
      expect(send).not.toHaveBeenCalled();
      clock.mockReturnValue(now + 420_000);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: row.id });
    } finally {
      clock.mockRestore();
    }
  });

  it("saves partial batch outcomes when a later cooldown read fails", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const sent = () => send.mock.calls.map(([message]) => message);
    try {
      await env.DB.batch(["first", "second", "third"].map((id) => recoveryJob(id, now - 1)));
      await env.DB.prepare(`CREATE TRIGGER reject_first_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at>0 AND OLD.id='first'
        BEGIN SELECT RAISE(ABORT,'fixture_first_deadline_failed'); END`).run();
      await runInDurableObject(maintenance(), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        mutable.env = queueRecoveryEnv(original, send, () => false);
        const get = state.storage.get.bind(state.storage);
        let cooldownReads = 0;
        const storageGet = vi.spyOn(state.storage, "get").mockImplementation(((
          key: string | string[],
          options?: DurableObjectGetOptions,
        ) => {
          if (key === "queueDispatchCooldowns" && ++cooldownReads === 4)
            return Promise.reject(new Error("fixture_later_cooldown_read_failed"));
          return typeof key === "string" ? get(key, options) : get(key, options);
        }) as typeof state.storage.get);
        const runPhase = async (offset: number) => {
          clock.mockReturnValue(now + offset);
          await state.storage.put("phase", 2);
          await instance.alarm();
        };
        try {
          await state.storage.put("queueDispatchCooldowns", [cooldownEntry("second", now - 1)]);
          await runPhase(0);
          expect(sent()).toEqual([{ platformJobId: "first" }, { platformJobId: "second" }]);
          expect(await get("queueDispatchCooldowns")).toEqual([cooldownEntry("first", now + 300_000)]);
          expect(await get("schedule")).toMatchObject({ retries: { 2: { attempts: 1, at: now + 60_000 } } });

          await env.DB.prepare("DROP TRIGGER reject_first_deadline").run();
          await runPhase(60_000);
          expect(send).toHaveBeenCalledTimes(3);
          expect(send).toHaveBeenLastCalledWith({ platformJobId: "third" });
          expect(await get("schedule")).not.toHaveProperty("retries.2");
          await runPhase(295_000);
          expect(send).toHaveBeenCalledTimes(3);
          await runPhase(300_000);
          expect(sent().slice(3)).toEqual([{ platformJobId: "first" }, { platformJobId: "second" }]);
        } finally {
          storageGet.mockRestore();
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
    } finally {
      clock.mockRestore();
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_first_deadline").run();
    }
  });

  it("logs the pre-send read failure even when the cooldown save also fails", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const warn = vi.spyOn(logger, "warn");
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    try {
      await env.DB.batch([recoveryJob("first", now - 1), recoveryJob("second", now - 1)]);
      await runInDurableObject(maintenance(), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        mutable.env = queueRecoveryEnv(original, send, () => false);
        const get = state.storage.get.bind(state.storage);
        let cooldownReads = 0;
        const storageGet = vi.spyOn(state.storage, "get").mockImplementation(((
          key: string | string[],
          options?: DurableObjectGetOptions,
        ) => {
          if (key === "queueDispatchCooldowns" && ++cooldownReads >= 3)
            return Promise.reject(new Error("fixture_cooldown_storage_unavailable"));
          return typeof key === "string" ? get(key, options) : get(key, options);
        }) as typeof state.storage.get);
        try {
          await state.storage.put("phase", 2);
          await instance.alarm();
          expect(await get("schedule")).toMatchObject({ retries: { 2: { attempts: 1, at: now + 60_000 } } });
        } finally {
          storageGet.mockRestore();
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "first" });
      expect(warn.mock.calls.map(([event]) => event)).toEqual([
        "platform.maintenance.dispatch_cooldown_read_failed",
        "platform.maintenance.dispatch_cooldowns_failed",
        "platform.maintenance.failed",
      ]);
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  it.each([
    { scenario: "successful empty batch", due: false, events: ["platform.maintenance.job_deadline_failed"] },
    {
      scenario: "read failure before the first send",
      due: true,
      events: ["platform.maintenance.dispatch_cooldown_read_failed", "platform.maintenance.failed"],
    },
  ])("skips the cooldown save for a $scenario", async ({ due, events }) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const warn = vi.spyOn(logger, "warn");
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    try {
      await recoveryJob("job", due ? now - 1 : now + 60_000).run();
      await runInDurableObject(maintenance(), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        mutable.env = queueRecoveryEnv(original, send, () => false);
        const get = state.storage.get.bind(state.storage);
        let cooldownReads = 0;
        const storageGet = vi.spyOn(state.storage, "get").mockImplementation(((
          key: string | string[],
          options?: DurableObjectGetOptions,
        ) => {
          if (key === "queueDispatchCooldowns" && ++cooldownReads >= 2)
            return Promise.reject(new Error("fixture_cooldown_storage_unavailable"));
          return typeof key === "string" ? get(key, options) : get(key, options);
        }) as typeof state.storage.get);
        try {
          await state.storage.put("phase", 2);
          await instance.alarm();
          const schedule = await get<{ retries?: Record<number, unknown> }>("schedule");
          expect(schedule?.retries?.[2]).toEqual(due ? { attempts: 1, at: now + 60_000 } : undefined);
          expect(cooldownReads).toBe(2);
        } finally {
          storageGet.mockRestore();
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
      expect(send).not.toHaveBeenCalled();
      expect(warn.mock.calls.map(([event]) => event)).toEqual(events);
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  it("keeps a consumer retry cooldown when an earlier recovery batch finishes", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const first = { workspaceId: "workspace", kind: "fixture", key: "first", generation: "1", payload: {} };
    const firstId = jobIdForIntent(first);
    const sent: Array<{ id: string; delaySeconds?: number }> = [];
    const send = vi.fn<Queue["send"]>(async (message, options) => {
      const { platformJobId: id } = message as { platformJobId: string };
      sent.push(options?.delaySeconds === undefined ? { id } : { id, delaySeconds: options.delaySeconds });
      if (id === "second" && sent.length === 2) {
        await env.DB.prepare(`CREATE TRIGGER reject_retry_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
          WHEN NEW.queue_redispatch_at>0 AND OLD.job_key='first'
          BEGIN SELECT RAISE(ABORT,'fixture_retry_deadline_failed'); END`).run();
        await runPlatformJob(configured, firstId, {
          fixture: async () => {
            throw new PlatformJobDeferred(2000);
          },
        });
      }
      return queueSendResponse;
    });
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    try {
      await persistPlatformJob(env as Env, first);
      await recoveryJob("second", now).run();
      await alarmAt(2, configured);
      const stored = await runInDurableObject(maintenance(), (_instance, state) =>
        state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns"),
      );
      const current = await env.DB.prepare(
        "SELECT queue_dispatch_revision,dispatch_incarnation FROM platform_jobs WHERE id=?",
      )
        .bind(firstId)
        .first<Pick<QueueDispatchRow, "queue_dispatch_revision" | "dispatch_incarnation">>();
      expect(current?.queue_dispatch_revision).toBeGreaterThan(1);
      expect(stored).toEqual([cooldownEntry(firstId, now + 302_000, { created_at: now, ...current! })]);
      expect(sent).toEqual([{ id: firstId }, { id: "second" }, { id: firstId, delaySeconds: 2 }]);

      await env.DB.prepare("DROP TRIGGER reject_retry_deadline").run();
      clock.mockReturnValue(now + 6_000);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledTimes(3);
      clock.mockReturnValue(now + 302_000);
      await alarmAt(2, configured);
      expect(sent.filter(({ id }) => id === firstId)).toHaveLength(3);
    } finally {
      clock.mockRestore();
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_retry_deadline").run();
    }
  });

  it.each([false, true])("keeps the later deadline when an older report arrives (same snapshot: %s)", async (same) => {
    const now = Date.now();
    await recoveryJob("job", now - 1).run();
    await env.DB.prepare("UPDATE platform_jobs SET generation='2' WHERE id='job'").run();
    const current = { ...dispatchRow("job"), generation: "2", queue_dispatch_revision: 1 };
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = queueRecoveryEnv(env as Env, send, () => false);
    try {
      await maintenance().recordQueueDispatchFailures([{ row: current, redispatchAt: now + 330_000 }]);
      await maintenance().recordQueueDispatchFailures([
        { row: same ? current : dispatchRow("job"), redispatchAt: now + 300_000 },
      ]);
      const stored = await runInDurableObject(maintenance(), (_instance, state) =>
        state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns"),
      );
      expect(stored).toContainEqual({ ...current, at: now + 330_000, attempts: same ? 2 : 1 });

      clock.mockReturnValue(now + 300_000);
      await alarmAt(2, configured);
      expect(send).not.toHaveBeenCalled();
      clock.mockReturnValue(now + 330_000);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: "job" });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { snapshot: "same revision", skipsSecond: true },
    { snapshot: "newer revision", advancesRevision: true, skipsSecond: true },
    { snapshot: "newer tokenless revision", advancesRevision: true, omitToken: true, skipsSecond: true },
    { snapshot: "older revision", skipsSecond: false },
    { snapshot: "recreated row", replacementToken: "replacement", skipsSecond: true },
    {
      snapshot: "older numbered token",
      selectedToken: numberedIncarnation(2),
      lateToken: numberedIncarnation(1),
      skipsSecond: false,
    },
    {
      snapshot: "newer numbered token",
      selectedToken: numberedIncarnation(1),
      replacementToken: numberedIncarnation(2),
      skipsSecond: true,
    },
    {
      snapshot: "earlier 0119 token",
      selectedToken: numberedIncarnation(2),
      lateToken: unnumberedIncarnation,
      skipsSecond: false,
    },
    { snapshot: "earlier legacy NULL", selectedToken: numberedIncarnation(2), lateToken: null, skipsSecond: false },
    {
      snapshot: "omitted token from a pre-0119 Worker",
      selectedToken: numberedIncarnation(2),
      omitToken: true,
      skipsSecond: true,
    },
    {
      snapshot: "omitted token with a different creation time",
      selectedToken: numberedIncarnation(2),
      omitToken: true,
      reportCreatedAt: 1,
      skipsSecond: false,
    },
    {
      snapshot: "0120 replacement of an 0119 token",
      selectedToken: unnumberedIncarnation,
      replacementToken: numberedIncarnation(2),
      skipsSecond: true,
    },
  ])(
    "rechecks a cooldown for the $snapshot before a later send in the same batch",
    async ({
      snapshot,
      selectedToken,
      lateToken,
      replacementToken,
      advancesRevision,
      omitToken,
      reportCreatedAt,
      skipsSecond,
    }) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const send = vi.fn<Queue["send"]>(async (message) => {
        const { platformJobId: id } = message as { platformJobId: string };
        if (id === "first") {
          const row = dispatchRow("second");
          if (reportCreatedAt !== undefined) row.created_at = reportCreatedAt;
          if (advancesRevision) {
            await env.DB.prepare("UPDATE platform_jobs SET generation='2' WHERE id='second'").run();
            row.generation = "2";
            row.queue_dispatch_revision = 1;
          }
          if (lateToken !== undefined) row.dispatch_incarnation = lateToken;
          if (replacementToken) {
            await env.DB.batch([
              env.DB.prepare("DELETE FROM platform_jobs WHERE id='second'"),
              recoveryJob("second", now - 1, null, replacementToken),
            ]);
            row.dispatch_incarnation = replacementToken;
          }
          const { dispatch_incarnation: _token, ...legacyRow } = row;
          await maintenance().recordQueueDispatchFailures([
            { row: omitToken ? legacyRow : row, redispatchAt: now + 300_000 },
          ]);
          throw new Error("fixture_queue_unavailable");
        }
        return queueSendResponse;
      });
      const configured = queueRecoveryEnv(env as Env, send, () => false);
      try {
        await env.DB.batch([recoveryJob("first", now - 1), recoveryJob("second", now - 1, null, selectedToken)]);
        if (snapshot === "older revision" || snapshot === "recreated row")
          await env.DB.prepare("UPDATE platform_jobs SET generation='2' WHERE id='second'").run();
        await alarmAt(2, configured);
        expect(send.mock.calls.map(([message]) => message)).toEqual(
          skipsSecond ? [{ platformJobId: "first" }] : [{ platformJobId: "first" }, { platformJobId: "second" }],
        );
        const schedule = await runInDurableObject(maintenance(), (_instance, state) =>
          state.storage.get<{ retries?: Record<number, unknown> }>("schedule"),
        );
        expect(schedule?.retries?.[2]).toEqual(skipsSecond ? { attempts: 1, at: now + 60_000 } : undefined);

        await env.DB.prepare("DELETE FROM platform_jobs WHERE id='first'").run();
        clock.mockReturnValue(now + 299_000);
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledTimes(skipsSecond ? 1 : 2);
        clock.mockReturnValue(now + 300_000);
        await alarmAt(2, configured);
        expect(send).toHaveBeenLastCalledWith({ platformJobId: "second" });
        expect(send).toHaveBeenCalledTimes(skipsSecond ? 2 : 3);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["unchanged", "older", "expired"])(
    "ignores a %s tokenless revision when rechecking a batch",
    async (scenario) => {
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const advanceRow = () => env.DB.prepare("UPDATE platform_jobs SET generation='2' WHERE id='second'").run();
      const { dispatch_incarnation: _token, ...original } = dispatchRow("second");
      const row = scenario === "older" ? original : { ...original, generation: "2", queue_dispatch_revision: 1 };
      const report = () =>
        maintenance().recordQueueDispatchFailures([
          { row, redispatchAt: now + (scenario === "expired" ? 600_000 : 300_000) },
        ]);
      const send = vi.fn<Queue["send"]>(async (message) => {
        if ((message as { platformJobId: string }).platformJobId === "first") {
          if (scenario !== "older") await advanceRow();
          if (scenario !== "unchanged") await report();
          if (scenario === "expired") clock.mockReturnValue(now + 300_000);
        }
        return queueSendResponse;
      });
      try {
        await env.DB.batch([recoveryJob("first", now - 1), recoveryJob("second", now - 1)]);
        if (scenario === "older") await advanceRow();
        if (scenario === "unchanged") await report();
        await alarmAt(
          2,
          queueRecoveryEnv(env as Env, send, () => false),
        );
        expect(send.mock.calls.map(([message]) => message)).toEqual([
          { platformJobId: "first" },
          { platformJobId: "second" },
        ]);
      } finally {
        clock.mockRestore();
      }
    },
  );
});

it.each([false, true])(
  "schedules Queue redispatch per job after a partial failure (failed scan: %s)",
  async (failScan) => {
    const now = Date.now();
    await env.DB.batch([recoveryJob("failed", now - 1), recoveryJob("sent", now - 1)]);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    let rejectFirst = true;
    let rejectScan = failScan;
    const send = vi.fn(async ({ platformJobId }: { platformJobId: string }) => {
      if (rejectFirst && platformJobId === "failed") throw new Error("Queue unavailable");
      return queueSendResponse;
    });
    const sentIds = () => send.mock.calls.map(([message]) => message.platformJobId);
    try {
      await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        mutable.env = queueRecoveryEnv(original, send, () => rejectScan);
        const alarmPhase = async (phase: number, offset: number) => {
          clock.mockReturnValue(now + offset);
          await state.storage.put("phase", phase);
          await instance.alarm();
        };
        const schedule = () => state.storage.get<{ jobRetryAt: number; retries?: Record<number, unknown> }>("schedule");
        try {
          await alarmPhase(2, 0);
          expect(sentIds()).toEqual(["failed", "sent"]);
          expect((await schedule())?.jobRetryAt).toBe(now + 60_000);
          expect((await schedule())?.retries?.[2]).toBeUndefined();
          await alarmPhase(10, 5000);
          expect(await state.storage.getAlarm()).toBe(now + 60_000);

          clock.mockReturnValue(now + 10_000);
          await recoveryJob("fresh", now + 10_000).run();
          await instance.wake();
          expect(await state.storage.getAlarm()).toBe(now + 11_000);
          await alarmPhase(0, 11_000);
          await alarmPhase(2, 16_000);
          expect(sentIds()).toEqual(["failed", "sent", "fresh"]);
          await alarmPhase(10, 21_000);
          expect(await state.storage.getAlarm()).toBe(now + 60_000);

          rejectFirst = false;
          rejectScan = false;
          await alarmPhase(2, 60_000);
          expect(sentIds()).toEqual(["failed", "sent", "fresh", "failed"]);
          expect((await schedule())?.jobRetryAt).toBe(now + 300_000);
          await alarmPhase(10, 65_000);
          expect(await state.storage.getAlarm()).toBe(now + 300_000);
          await alarmPhase(2, 300_000);
          expect(sentIds()).toEqual(["failed", "sent", "fresh", "failed", "sent"]);
        } finally {
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
    } finally {
      clock.mockRestore();
    }
  },
);

it("retains a wake recorded after the phase 2 deadline read and clears it after recovery drains", async () => {
  const now = Date.now();
  const due = now + 25_000;
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  await recoveryJob("first", now - 1).run();
  try {
    await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
      const mutable = instance as unknown as { env: Env };
      const original = mutable.env;
      let enqueueDuringRead = true;
      const DB = new Proxy(env.DB, {
        get(target, property) {
          if (property === "prepare")
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (!sql.startsWith("SELECT min(max(available_at")) return statement;
              return {
                async first(column: string) {
                  const observed = await statement.first(column);
                  if (enqueueDuringRead) {
                    enqueueDuringRead = false;
                    await recoveryJob("leased", now, due).run();
                    await instance.wake(due, due);
                  }
                  return observed;
                },
              };
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      mutable.env = { ...original, DB, SEMANTIC_SEARCH_ENABLED: "false" };
      delete mutable.env.PLATFORM_QUEUE;
      try {
        await instance.wake(undefined, now - 1);
        await state.storage.put("phase", 2);
        await instance.alarm();
        expect((await state.storage.get<{ jobRetryAt: number }>("schedule"))?.jobRetryAt).toBe(due);
        clock.mockReturnValue(due);
        await state.storage.put("phase", 2);
        await instance.alarm();
        expect((await state.storage.get<{ jobRetryAt: number | null }>("schedule"))?.jobRetryAt).toBeNull();
        expect(await env.DB.prepare("SELECT id FROM platform_jobs").first()).toBeNull();
        clock.mockReturnValue(due + 5000);
        await state.storage.put("phase", 10);
        await instance.alarm();
        clock.mockReturnValue(due + 10_000);
        await instance.alarm();
        clock.mockReturnValue(due + 15_000);
        await state.storage.put("phase", 10);
        await instance.alarm();
        expect(await state.storage.getAlarm()).toBeNull();
      } finally {
        await state.storage.deleteAlarm();
        mutable.env = original;
      }
    });
  } finally {
    clock.mockRestore();
  }
});

it.each([false, true])(
  "supersedes a stale Queue deadline and retains wakes during the final scan (%s)",
  async (newWake) => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const sent = vi.fn(async () => queueSendResponse);
    await recoveryJob("queued", now - 1).run();
    try {
      await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        const due = now + 25_000;
        const DB = new Proxy(env.DB, {
          get(target, property) {
            if (property === "prepare")
              return (sql: string) => {
                const statement = target.prepare(sql);
                if (!newWake || !sql.includes("SELECT min(job_due)")) return statement;
                return {
                  bind: (...values: unknown[]) => ({
                    async first() {
                      const snapshot = await statement.bind(...values).first();
                      await recoveryJob("fresh", due).run();
                      await instance.wake(due, due);
                      return snapshot;
                    },
                  }),
                };
              };
            const value = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
          },
        });
        mutable.env = {
          ...original,
          DB,
          SEMANTIC_SEARCH_ENABLED: "false",
          PLATFORM_QUEUE: { send: sent, sendBatch: vi.fn(), metrics: vi.fn() },
        };
        try {
          await state.storage.put("phase", 2);
          await instance.alarm();
          expect(sent).toHaveBeenCalledOnce();
          expect((await state.storage.get<{ jobRetryAt: number }>("schedule"))?.jobRetryAt).toBe(now + 300_000);
          await env.DB.prepare("DELETE FROM platform_jobs WHERE id='queued'").run();
          clock.mockReturnValue(now + 5000);
          await state.storage.put("phase", 10);
          await instance.alarm();
          expect((await state.storage.get<{ jobRetryAt: number | null }>("schedule"))?.jobRetryAt).toBe(
            newWake ? due : null,
          );
          expect(await state.storage.getAlarm()).toBe(newWake ? due : null);
        } finally {
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
    } finally {
      clock.mockRestore();
    }
  },
);

describe("publication Queue dispatch in phase 1", () => {
  async function seedPublications(perGroup: number) {
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES('owner','Owner','owner@phase.test',1,1)",
      ),
      env.DB.prepare("INSERT INTO workspaces(id,name,created_at) VALUES('workspace','Workspace',1)"),
      ...["restart", "missing"].flatMap((group) =>
        Array.from({ length: perGroup }, (_, index) => {
          const id = `${group}-${index}`;
          return env.DB.prepare(`INSERT INTO publications
            (id,workspace_id,space_id,url_key,config_json,active,generation,access_generation,needs_build,created_by,created_at,updated_at)
            VALUES(?,'workspace','workspace-general',?,'{}',1,1,1,1,'owner',1,?)`).bind(id, id, index + 1);
        }),
      ),
      env.DB.prepare(`UPDATE publications SET build_failure_json='{"kind":"state"}' WHERE id LIKE 'restart-%'`),
      env.DB.prepare("DELETE FROM platform_jobs WHERE job_key LIKE 'missing-%'"),
    ]);
  }

  it.each([
    { failGroup: false, overflow: false, calls: 47 },
    { failGroup: true, overflow: false, calls: 47 },
    { failGroup: true, overflow: true, calls: 48 },
  ])(
    "dispatches both full batches in $calls D1 calls (failed group: $failGroup, overflow: $overflow)",
    async ({ failGroup, overflow, calls }) => {
      await seedPublications(20);
      if (failGroup)
        await env.DB.prepare(`CREATE TRIGGER reject_group BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at>0 AND OLD.job_key='restart-0'
        BEGIN SELECT RAISE(ABORT,'fixture_deadline_group_failed'); END`).run();
      const now = Date.now() + 10_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      const d1 = countedD1(env.DB);
      try {
        if (overflow)
          await runInDurableObject(env.PLATFORM!.getByName("maintenance"), (_instance, state) =>
            state.storage.put(
              "queueDispatchCooldowns",
              Array.from({ length: 100 }, (_, index) => cooldownEntry(`gone-${index}`, now + 300_000)),
            ),
          );
        const configured = {
          DB: d1.database,
          AUDIT_ENABLED: "true",
          PUBLIC_PUBLISHING_ENABLED: "true",
          PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() },
        } as const;
        expect(await alarmAt(1, configured)).toEqual({ phase: 2, alarm: now + 5000 });
        expect(d1.calls).toBe(calls);
        expect(send).toHaveBeenCalledTimes(40);
        const dispatched = await env.DB.prepare("SELECT count(*) FROM platform_jobs WHERE queue_redispatch_at=?")
          .bind(now + 300_000)
          .first("count(*)");
        expect(dispatched).toBe(failGroup ? 30 : 40);
        clock.mockReturnValue(now + 5000);
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledTimes(40);
      } finally {
        clock.mockRestore();
        await env.DB.prepare("DROP TRIGGER IF EXISTS reject_group").run();
      }
    },
  );

  it("reports a failed cooldown save as its own failure, not a failed wake", async () => {
    await seedPublications(2);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured: Env = { ...queueRecoveryEnv(env as Env, send, () => false), PUBLIC_PUBLISHING_ENABLED: "true" };
    const warn = vi.spyOn(logger, "warn");
    try {
      await expect(
        enqueuePendingPublications(configured, async () => {
          throw new Error("fixture_record_failed");
        }),
      ).rejects.toThrow("fixture_record_failed");
      expect(send).toHaveBeenCalledTimes(4);
      expect(warn).not.toHaveBeenCalledWith("publication.wake.failed", expect.anything(), expect.anything());

      // The coordinator's own save fails in phase 1 after a group's deadline write fails.
      await env.DB.prepare("DELETE FROM platform_jobs").run();
      await env.DB.prepare(`CREATE TRIGGER reject_group BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at>0 AND OLD.job_key='missing-0'
        BEGIN SELECT RAISE(ABORT,'fixture_deadline_group_failed'); END`).run();
      await runInDurableObject(env.PLATFORM!.getByName("maintenance"), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        mutable.env = { ...configured, AUDIT_ENABLED: "false" };
        const put = state.storage.put.bind(state.storage);
        const storagePut = vi.spyOn(state.storage, "put").mockImplementation(((
          key: string | Record<string, unknown>,
          value?: unknown,
        ) => {
          if (key === "queueDispatchCooldowns") return Promise.reject(new Error("fixture_storage_failed"));
          return typeof key === "string" ? put(key, value) : put(key);
        }) as typeof state.storage.put);
        try {
          await state.storage.put("phase", 1);
          await instance.alarm();
          expect(await state.storage.get("phase")).toBe(2);
          expect(await state.storage.get<{ retries?: Record<number, unknown> }>("schedule")).toMatchObject({
            retries: { 1: { attempts: 1 } },
          });
        } finally {
          storagePut.mockRestore();
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
      expect(warn).toHaveBeenCalledWith(
        "platform.maintenance.dispatch_cooldowns_failed",
        "platform",
        expect.any(String),
        { failed: 4 },
      );
      expect(warn).not.toHaveBeenCalledWith("publication.wake.failed", expect.anything(), expect.anything());
    } finally {
      warn.mockRestore();
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_group").run();
    }
  });

  it("sends already saved jobs when a later intent fails and preserves the sweep error", async () => {
    await seedPublications(2);
    await env.DB.prepare(`CREATE TRIGGER reject_intent BEFORE INSERT ON platform_jobs
        WHEN NEW.job_key='missing-1' BEGIN SELECT RAISE(ABORT,'fixture_intent_failed'); END`).run();
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured = {
      ...queueRecoveryEnv(env as Env, send, () => false),
      PUBLIC_PUBLISHING_ENABLED: "true",
    } as const;
    try {
      await expect(enqueuePendingPublications(configured)).rejects.toThrow("fixture_intent_failed");
      expect(send.mock.calls.map(([message]) => message)).toEqual([
        { platformJobId: '["workspace","publication","restart-0"]' },
        { platformJobId: '["workspace","publication","restart-1"]' },
        { platformJobId: '["workspace","publication","missing-0"]' },
      ]);
      expect(
        await env.DB.prepare("SELECT count(*) FROM platform_jobs WHERE queue_redispatch_at>0").first("count(*)"),
      ).toBe(3);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS reject_intent").run();
    }
  });

  it("preserves delayed delivery grace when a failed sweep flushes its accepted wakes", async () => {
    const now = Date.now() + 10_000;
    await seedPublications(2);
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
    const configured: Env = { ...queueRecoveryEnv(env as Env, send, () => false), PUBLIC_PUBLISHING_ENABLED: "true" };
    const delayed = { platformJobId: '["workspace","publication","missing-0"]' };
    try {
      await env.DB.prepare(`CREATE TRIGGER delay_fixture_publication AFTER INSERT ON platform_jobs
        WHEN NEW.job_key='missing-0' BEGIN
          UPDATE platform_jobs SET available_at=${now + 120_000} WHERE id=NEW.id;
        END`).run();
      await env.DB.prepare(`CREATE TRIGGER reject_intent BEFORE INSERT ON platform_jobs
        WHEN NEW.job_key='missing-1' BEGIN SELECT RAISE(ABORT,'fixture_intent_failed'); END`).run();
      await env.DB.prepare(`CREATE TRIGGER reject_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at>0 AND OLD.job_key='missing-0'
        BEGIN SELECT RAISE(ABORT,'fixture_d1_write_failed'); END`).run();

      await alarmAt(1, configured);
      expect(send).toHaveBeenCalledTimes(3);
      expect(send).toHaveBeenCalledWith(delayed, { delaySeconds: 120 });
      await env.DB.prepare("DROP TRIGGER reject_deadline").run();

      for (const offset of [5000, 120_000]) {
        clock.mockReturnValue(now + offset);
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledTimes(3);
      }
      clock.mockReturnValue(now + 300_000);
      await alarmAt(2, configured);
      expect(send.mock.calls.slice(3).map(([message]) => message)).toEqual([
        { platformJobId: '["workspace","publication","restart-0"]' },
        { platformJobId: '["workspace","publication","restart-1"]' },
      ]);
      clock.mockReturnValue(now + 305_000);
      const finalScan = await alarmAt(10, { ...configured, PUBLIC_PUBLISHING_ENABLED: "false" });
      expect(finalScan.alarm).toBe(now + 420_000);
      clock.mockReturnValue(now + 420_000);
      await alarmAt(2, configured);
      expect(send).toHaveBeenCalledTimes(6);
      expect(send).toHaveBeenLastCalledWith(delayed);
    } finally {
      clock.mockRestore();
      for (const trigger of ["delay_fixture_publication", "reject_intent", "reject_deadline"])
        await env.DB.prepare(`DROP TRIGGER IF EXISTS ${trigger}`).run();
    }
  });

  it.each([false, true])(
    "protects the publication snapshot when a new generation has completed: %s",
    async (completed) => {
      await seedPublications(1);
      const send = vi.fn<Queue["send"]>(async () => queueSendResponse);
      const configured = {
        ...queueRecoveryEnv(env as Env, send, () => false),
        PUBLIC_PUBLISHING_ENABLED: "true",
      } as const;
      const DB = new Proxy(configured.DB, {
        get(target, property) {
          if (property === "prepare")
            return (sql: string) => {
              const statement = target.prepare(sql);
              if (
                !sql.startsWith("SELECT * FROM publications") ||
                !sql.includes("NOT EXISTS(SELECT 1 FROM platform_jobs")
              )
                return statement;
              return {
                async all() {
                  const snapshot = await statement.all();
                  await env.DB.prepare("UPDATE publications SET generation=2 WHERE id='missing-0'").run();
                  if (completed) {
                    await env.DB.batch([
                      env.DB.prepare("UPDATE publications SET needs_build=0 WHERE id='missing-0'"),
                      env.DB.prepare("DELETE FROM platform_jobs WHERE job_key='missing-0'"),
                    ]);
                  }
                  return snapshot;
                },
              };
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await enqueuePendingPublications({ ...configured, DB });

      // Settings saves use the base key, while checkpoint continuations append the checkpoint position.
      for (const key of ["missing-0", "missing-0:1:1:"])
        await enqueuePlatformJob(configured, {
          workspaceId: "workspace",
          key,
          kind: "publication",
          generation: "1",
          payload: { publicationId: "missing-0", generation: 1 },
        });
      const jobs = await env.DB.prepare(
        "SELECT job_key,generation FROM platform_jobs WHERE job_key LIKE 'missing-%'",
      ).all();
      expect(jobs.results).toEqual(completed ? [] : [{ job_key: "missing-0", generation: "2" }]);
    },
  );

  it.each(["partial", "write", "read"] as const)(
    "preserves durable jobs after a %s dispatch failure",
    async (failure) => {
      await seedPublications(2);
      if (failure === "write") {
        await env.DB.prepare(`CREATE TRIGGER reject_publication_deadline BEFORE UPDATE OF queue_redispatch_at
        ON platform_jobs WHEN NEW.queue_redispatch_at>0 AND OLD.job_key='missing-1'
        BEGIN SELECT RAISE(ABORT,'fixture_d1_write_failed'); END`).run();
      }
      const send = vi.fn(async ({ platformJobId }: { platformJobId: string }) => {
        if (failure === "partial") {
          if (platformJobId.endsWith('"missing-0"]')) throw new Error("fixture_queue_send_failed");
          if (platformJobId.endsWith('"restart-0"]')) {
            await env.DB.prepare("UPDATE platform_jobs SET generation='3' WHERE id=?").bind(platformJobId).run();
          }
        }
        return queueSendResponse;
      });
      const configured = queueRecoveryEnv(env as Env, send, () => false);
      const DB = new Proxy(configured.DB, {
        get(target, property) {
          if (property === "prepare")
            return (sql: string) => {
              if (failure === "read" && sql.includes("json_each(?)")) throw new Error("fixture_dispatch_read_failed");
              return target.prepare(sql);
            };
          const value = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      try {
        await alarmAt(1, { ...configured, DB, PUBLIC_PUBLISHING_ENABLED: "true" });
        expect(send).toHaveBeenCalledTimes(failure === "read" ? 0 : 4);

        await env.DB.prepare("DROP TRIGGER IF EXISTS reject_publication_deadline").run();
        const pending = await env.DB.prepare(
          "SELECT job_key,generation,queue_redispatch_at>0 AS dispatched FROM platform_jobs ORDER BY job_key",
        ).all();
        expect(pending.results).toEqual([
          { job_key: "missing-0", generation: "1", dispatched: 0 },
          { job_key: "missing-1", generation: "1", dispatched: Number(failure === "partial") },
          { job_key: "restart-0", generation: failure === "partial" ? "3" : "2", dispatched: 0 },
          { job_key: "restart-1", generation: "2", dispatched: Number(failure === "partial") },
        ]);
        send.mockClear();
        await alarmAt(2, configured);
        expect(send).toHaveBeenCalledTimes({ partial: 2, write: 0, read: 4 }[failure]);
      } finally {
        await env.DB.prepare("DROP TRIGGER IF EXISTS reject_publication_deadline").run();
      }
    },
  );
});

describe("publication recovery deadlines", () => {
  async function pendingPublication(now: number) {
    const checkpoint = JSON.stringify({ version: 2, offset: 3 });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES('owner','Owner','owner@deadlines.test',1,1)",
      ),
      env.DB.prepare("INSERT INTO workspaces(id,name,created_at) VALUES('workspace','Workspace',1)"),
      env.DB.prepare(
        "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,created_at,updated_at,content_epoch,indexed_seq) VALUES('root','workspace','workspace-general','document','a','Root','owner',1,1,1,1)",
      ),
      env.DB.prepare(
        "INSERT INTO document_projections(page_id,content_epoch,sequence,schema_version,r2_key,content_hash,byte_size,updated_at) VALUES('root',1,1,1,'projection','hash',1,1)",
      ),
      env.DB.prepare(
        "INSERT INTO publications(id,workspace_id,space_id,url_key,config_json,active,generation,access_generation,active_generation,active_access_generation,manifest_key,needs_build,build_content_version,content_version,build_checkpoint_json,created_by,created_at,updated_at) VALUES('site','workspace','workspace-general','key','{}',1,8,3,7,3,'previous',1,1,1,?,'owner',1,1)",
      ).bind(checkpoint),
      env.DB.prepare("INSERT INTO publication_roots VALUES('site','root')"),
    ]);
    await env.DB.prepare("UPDATE platform_jobs SET available_at=? WHERE job_key='site'")
      .bind(now + 3_600_000)
      .run();
    return checkpoint;
  }
  async function fail(checkpoint: string, kind = "content", legacy = false, epochOnly = false) {
    await env.DB.prepare("UPDATE publications SET build_failure_checkpoint_json=?,build_failure_json=? WHERE id='site'")
      .bind(
        checkpoint,
        JSON.stringify({
          version: 1,
          kind,
          code: "captured_content",
          legacy,
          sources: legacy
            ? []
            : [
                {
                  pageId: "root",
                  contentEpoch: 1,
                  sequence: 1,
                  key: "projection",
                  ...(epochOnly ? { comparison: "epoch" } : {}),
                },
              ],
        }),
      )
      .run();
  }
  const current = () => env.DB.prepare("SELECT * FROM publications WHERE id='site'").first<Publication>();

  it.each([false, true])(
    "starts a prompt next cycle for a failure discovered after phase 1: legacy=%s",
    async (legacy) => {
      const now = Date.now(),
        clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const checkpoint = await pendingPublication(now);
        const bindings = { PUBLIC_PUBLISHING_ENABLED: "true" } as Partial<Env>;
        await alarmAt(1, bindings);
        await fail(checkpoint, "content", legacy);
        if (!legacy) await env.DB.prepare("UPDATE document_projections SET sequence=2 WHERE page_id='root'").run();
        const lease = now + 60_000;
        await env.DB.prepare("UPDATE platform_jobs SET lease_token='held',lease_until=? WHERE job_key='site'")
          .bind(lease)
          .run();
        expect(await alarmAt(10, bindings)).toEqual({ phase: 0, alarm: now + 5000 });
        clock.mockReturnValue(now + 5000);
        await alarmAt(1, bindings);
        const replacement = (await current())!;
        expect(replacement.generation).toBe(9);
        expect(replacement.active_generation).toBe(7);
        expect(replacement.access_generation).toBe(3);
        expect(replacement.manifest_key).toBe("previous");
        expect(replacement.build_checkpoint_json).toBeNull();
        expect(replacement.build_failure_json).toBeNull();
        expect(
          await env.DB.prepare(
            "SELECT generation,lease_token,lease_until FROM platform_jobs WHERE job_key='site'",
          ).first(),
        ).toEqual({ generation: "9", lease_token: "held", lease_until: lease });
        await alarmAt(1, bindings);
        expect((await current())!.generation).toBe(9);
        expect((await alarmAt(10, bindings)).alarm).toBe(lease);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it.each(["unchanged", "transient", "configuration", "checkpoint", "disabled", "epoch-only"])(
    "retains the existing retry deadline for %s failures",
    async (scenario) => {
      const now = Date.now(),
        clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        const checkpoint = await pendingPublication(now);
        await fail(
          scenario === "checkpoint" ? JSON.stringify({ version: 2, offset: 2 }) : checkpoint,
          ["transient", "configuration"].includes(scenario) ? scenario : "content",
          false,
          scenario === "epoch-only",
        );
        if (scenario !== "unchanged")
          await env.DB.prepare(
            "UPDATE document_projections SET sequence=2,r2_key='new-projection' WHERE page_id='root'",
          ).run();
        const bindings = { PUBLIC_PUBLISHING_ENABLED: scenario === "disabled" ? "false" : "true" } as Partial<Env>;
        expect((await alarmAt(10, bindings)).alarm).toBe(now + 3_600_000);
        await alarmAt(1, bindings);
        expect((await current())!.generation).toBe(8);
        expect((await current())!.build_checkpoint_json).toBe(checkpoint);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("sleeps instead of recreating work for an exhausted state failure", async () => {
    const checkpoint = await pendingPublication(Date.now());
    await fail(checkpoint, "state");
    await env.DB.prepare("UPDATE publications SET build_state_recovery_count=1 WHERE id='site'").run();
    await env.DB.prepare("DELETE FROM platform_jobs").run();
    await enqueuePendingPublications({ ...env, PUBLIC_PUBLISHING_ENABLED: "true" } as Env);
    expect(await env.DB.prepare("SELECT 1 FROM platform_jobs").first()).toBeNull();
    expect((await alarmAt(10, { PUBLIC_PUBLISHING_ENABLED: "true" })).alarm).toBeNull();
  });

  it("does not retire an advanced checkpoint or an activated build from delayed failure metadata", async () => {
    const now = Date.now(),
      checkpoint = await pendingPublication(now);
    await fail(checkpoint, "content", true);
    const advanced = JSON.stringify({ version: 2, offset: 4 });
    await env.DB.prepare("UPDATE publications SET build_checkpoint_json=? WHERE id='site'").bind(advanced).run();
    await enqueuePendingPublications({ ...env, PUBLIC_PUBLISHING_ENABLED: "true" } as Env);
    expect((await current())!.build_checkpoint_json).toBe(advanced);
    expect((await current())!.generation).toBe(8);
    await env.DB.prepare("UPDATE publications SET needs_build=0 WHERE id='site'").run();
    await fail(advanced, "content", true);
    await enqueuePendingPublications({ ...env, PUBLIC_PUBLISHING_ENABLED: "true" } as Env);
    expect((await current())!.generation).toBe(8);
  });
});

it("backs off failed snapshot releases persistently without running full cycles every five seconds", async () => {
  const { cleanupPublicationSnapshots } = await import("./publication-snapshots");
  await env.DB.prepare(
    "INSERT INTO publication_table_snapshots(handle,object_id,page_id,publication_id,generation,access_generation,created_at) VALUES('failed','object','gone','gone',1,1,1)",
  ).run();
  let calls = 0;
  const table = {
    idFromString: () => ({}),
    get: () => ({
      releasePublicationSnapshot: async () => {
        calls++;
        throw new Error("unavailable");
      },
    }),
  } as unknown as Env["TABLE"];
  const configured = { ...env, TABLE: table } as Env;
  const start = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(start);
  try {
    for (let i = 0; i < 8; i++) {
      const now = Date.now();
      await cleanupPublicationSnapshots(configured);
      const row = (await env.DB.prepare(
        "SELECT next_attempt_at,cleanup_attempts FROM publication_table_snapshots",
      ).first<{ next_attempt_at: number; cleanup_attempts: number }>())!;
      expect(row.cleanup_attempts).toBe(i + 1);
      expect(row.next_attempt_at - now).toBe(Math.min(3_600_000, 60_000 * 2 ** i));
      expect((await alarmAt(10, {})).alarm).toBe(row.next_attempt_at);
      await cleanupPublicationSnapshots(configured);
      expect(calls).toBe(i + 1);
      clock.mockReturnValue(row.next_attempt_at);
    }
  } finally {
    clock.mockRestore();
  }
});
