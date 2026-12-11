import { bindingMember } from "../../tests/helpers/binding-member";
import { applyD1Migrations, env, reset, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Env, MemberContext } from "./env";
import { USAGE_COUNTERS } from "../shared/platform-costs";
import { auditStatement, archiveAudit, setAuditActor, withAuditRequest } from "./audit";
import {
  consumePlatformQueue,
  enqueuePlatformJob,
  notifyPlatformJob,
  notifyPlatformJobs,
  persistPlatformJob,
  PlatformJobDeferred,
  platformJobId,
  recoverPlatformJobs,
  runPlatformJob,
  reservePlatformUsage,
  type QueueDispatchCooldown,
  type QueueDispatchRow,
} from "./platform-jobs";
import { finalizeHeatmaps, heatmapWeek, readHeatmap } from "./heatmaps";
import { backgroundUsage, withUsage } from "./usage";
import { logger } from "./observability";

beforeEach(async () => {
  await reset();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  await env.DB.batch([
    env.DB.prepare(
      "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES('owner','Owner','owner@platform.test',1,1)",
    ),
    env.DB.prepare("INSERT INTO workspaces(id,name,created_at) VALUES('workspace','Notes',1)"),
    env.DB.prepare(
      "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES('workspace','owner','owner',1)",
    ),
  ]);
});
const bindings = () => env as unknown as Env;
const pageInsert = (database: D1Database, id: string) =>
  database
    .prepare(
      "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,created_at,updated_at) VALUES(?,'workspace','workspace-general','document','a0','Page','owner',1,1)",
    )
    .bind(id);
describe("durable platform release", () => {
  it("retains audit transaction semantics when resource instrumentation is enabled", async () => {
    const writeDataPoint = vi.fn();
    await withUsage(
      { ...bindings(), COST_REPORTING_ENABLED: "true", AUDIT_ENABLED: "true", OBSERVABILITY: { writeDataPoint } },
      "test",
      async (configured) => {
        await withAuditRequest(configured, "instrumented", async (audited) => {
          setAuditActor({ type: "user", id: "owner", workspaceId: "workspace" });
          await pageInsert(audited.DB, "instrumented-page").run();
        });
      },
      { workspaceId: "workspace", pageId: "instrumented-page" },
    );
    expect(
      await env.DB.prepare("SELECT actor_id FROM audit_events WHERE target_id='instrumented-page'").first("actor_id"),
    ).toBe("owner");
    expect(writeDataPoint).toHaveBeenCalledTimes(1);
  });
  it.each([false, true])("counts audited background queries and storage once with parent usage %s", async (parent) => {
    const writeDataPoint = vi.fn();
    const pending: Promise<unknown>[] = [];
    const config = {
      ...bindings(),
      COST_REPORTING_ENABLED: "true" as const,
      AUDIT_ENABLED: "true" as const,
      OBSERVABILITY: { writeDataPoint },
    };
    const work = (source: Env) =>
      withAuditRequest(source, "background-parent", async (audited) => {
        setAuditActor({ type: "user", id: "owner", workspaceId: "workspace" });
        backgroundUsage({ waitUntil: (promise) => pending.push(promise) }, audited, "background", {}, async (bg) => {
          await bg.DB.prepare("SELECT 1").all();
          await bg.BUCKET.get("missing-artifact");
          await withAuditRequest(bg, "background-child", async (nested) => {
            setAuditActor({ type: "user", id: "owner", workspaceId: "workspace" });
            await nested.DB.batch([pageInsert(nested.DB, "instrumented-background"), nested.DB.prepare("SELECT 1")]);
          });
        });
      });
    if (parent) await withUsage(config, "http", work);
    else await work(config);
    await Promise.all(pending);
    const points = writeDataPoint.mock.calls.map(([point]) => point).filter((point) => point.blobs[3] === "background");
    expect(points).toHaveLength(1);
    const counters = Object.fromEntries(USAGE_COUNTERS.map((key, index) => [key, points[0].doubles[index]]));
    // The mutation batch includes two audit context statements and two caller statements.
    expect(counters).toMatchObject({ requests: 0, d1Queries: 5, d1MeasuredQueries: 5, r2ClassB: 1 });
    expect(
      await env.DB.prepare("SELECT actor_id FROM audit_events WHERE target_id='instrumented-background'").first(
        "actor_id",
      ),
    ).toBe("owner");
  });
  it("commits audit evidence with mutations and rolls both back together", async () => {
    await withAuditRequest({ ...bindings(), AUDIT_ENABLED: "true" }, "request", async (configured) => {
      setAuditActor({ type: "user", id: "owner", workspaceId: "workspace" });
      await pageInsert(configured.DB, "committed").run();
      await expect(
        configured.DB.batch([pageInsert(configured.DB, "rolled-back"), pageInsert(configured.DB, "committed")]),
      ).rejects.toThrow(/UNIQUE constraint failed/);
    });
    const events = await env.DB.prepare("SELECT target_id,actor_id,action,correlation_id FROM audit_events").all();
    expect(events.results).toEqual([
      { target_id: "committed", actor_id: "owner", action: "page.insert", correlation_id: "request" },
    ]);
    expect(await env.DB.prepare("SELECT 1 FROM pages WHERE id='rolled-back'").first()).toBeNull();
    expect(await env.DB.prepare("SELECT 1 FROM audit_mutation_context").first()).toBeNull();
    await env.DB.prepare("DELETE FROM pages WHERE id='committed'").run();
    expect(await env.DB.prepare("SELECT count(*) count FROM audit_events").first("count")).toBe(1);
    await expect(env.DB.prepare("UPDATE audit_events SET action='changed'").run()).rejects.toThrow(
      /audit_event_immutable/,
    );
  });
  it("does not confuse concurrent actors or record unrelated content", async () => {
    await Promise.all(
      ["a", "b"].map((id) =>
        withAuditRequest({ ...bindings(), AUDIT_ENABLED: "true" }, id, async (configured) => {
          setAuditActor({ type: "integration", id, workspaceId: "workspace" });
          await pageInsert(configured.DB, id).run();
        }),
      ),
    );
    const events = await env.DB.prepare(
      "SELECT actor_id,target_id,metadata_json FROM audit_events ORDER BY target_id",
    ).all();
    expect(events.results).toEqual([
      { actor_id: "a", target_id: "a", metadata_json: "{}" },
      { actor_id: "b", target_id: "b", metadata_json: "{}" },
    ]);
  });
  it("coalesces work and does not let an older completion erase a newer generation", async () => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
    await enqueuePlatformJob(bindings(), intent);
    await enqueuePlatformJob(bindings(), intent);
    const handler = vi.fn(async () => {
      await enqueuePlatformJob(bindings(), { ...intent, generation: "2" });
    });
    await runPlatformJob(bindings(), platformJobId(intent), { fixture: handler });
    expect(handler).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare("SELECT generation FROM platform_jobs").first("generation")).toBe("2");
    const latest = vi.fn(async () => {});
    await runPlatformJob(bindings(), platformJobId(intent), { fixture: latest });
    await runPlatformJob(bindings(), platformJobId(intent), { fixture: latest });
    expect(latest).toHaveBeenCalledTimes(1);
    expect(await env.DB.prepare("SELECT 1 FROM platform_jobs").first()).toBeNull();
  });
  it("recovers expired queue messages and failed attempts from durable intents", async () => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
    await enqueuePlatformJob(bindings(), intent);
    await env.DB.prepare("UPDATE platform_jobs SET created_at=?,available_at=?,lease_until=?,lease_token='expired'")
      .bind(Date.now() - 2 * 86400_000, 0, Date.now() - 1)
      .run();
    await env.DB.prepare("UPDATE platform_jobs SET queue_redispatch_at=?")
      .bind(Date.now() + 300_000)
      .run();
    await recoverPlatformJobs(
      bindings(),
      {
        fixture: async () => {
          throw new Error("provider credential must not be persisted");
        },
      },
      1,
    );
    const pending = await env.DB.prepare("SELECT last_error,lease_token,attempts FROM platform_jobs").first();
    expect(pending).toEqual({ last_error: "processing_failed", lease_token: null, attempts: 1 });
    await env.DB.prepare("UPDATE platform_jobs SET available_at=0").run();
    await recoverPlatformJobs(bindings(), { fixture: async () => {} }, 1);
    expect(await env.DB.prepare("SELECT 1 FROM platform_jobs").first()).toBeNull();
  });
  it.each(["normal", "recovery"] as const)(
    "defers redispatch after a %s send without delaying the consumer",
    async (source) => {
      const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
      const id = platformJobId(intent);
      const due = Date.now();
      const send = vi.fn().mockResolvedValue({});
      const configured = { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
      const handler = vi.fn(async () => {});
      const clock = vi.spyOn(Date, "now").mockReturnValue(due);
      try {
        await enqueuePlatformJob(source === "normal" ? configured : bindings(), intent);
        if (source === "recovery") await recoverPlatformJobs(configured, { fixture: handler });
        expect(await env.DB.prepare("SELECT available_at,queue_redispatch_at FROM platform_jobs").first()).toEqual({
          available_at: due,
          queue_redispatch_at: due + 300_000,
        });
        clock.mockReturnValue(due + 5000);
        await recoverPlatformJobs(configured, { fixture: handler });
        expect(send.mock.calls).toEqual(
          source === "normal" ? [[{ platformJobId: id }, { delaySeconds: 0 }]] : [[{ platformJobId: id }]],
        );

        const ack = vi.fn();
        clock.mockReturnValue(due);
        await consumePlatformQueue(
          configured,
          { messages: [{ body: { platformJobId: id }, ack }] } as unknown as MessageBatch<unknown>,
          { fixture: handler },
        );
        expect(handler).toHaveBeenCalledOnce();
        expect(ack).toHaveBeenCalledOnce();
        expect(await env.DB.prepare("SELECT 1 FROM platform_jobs").first()).toBeNull();
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("starts a consumer retry's grace period at its scheduled delivery time", async () => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
    const id = platformJobId(intent);
    const now = Date.now();
    const send = vi.fn().mockResolvedValue({});
    const configured = { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await enqueuePlatformJob(bindings(), intent);
      await runPlatformJob(configured, id, {
        fixture: async () => {
          throw new PlatformJobDeferred(25_750);
        },
      });
      expect(send.mock.calls).toEqual([[{ platformJobId: id }, { delaySeconds: 26 }]]);
      expect(await env.DB.prepare("SELECT available_at,queue_redispatch_at FROM platform_jobs").first()).toEqual({
        available_at: now + 25_750,
        queue_redispatch_at: now + 326_000,
      });
      clock.mockReturnValue(now + 325_999);
      await recoverPlatformJobs(configured, {});
      expect(send).toHaveBeenCalledOnce();
      clock.mockReturnValue(now + 326_000);
      await recoverPlatformJobs(configured, {});
      expect(send).toHaveBeenLastCalledWith({ platformJobId: id });
      expect(send).toHaveBeenCalledTimes(2);
    } finally {
      clock.mockRestore();
    }
  });

  it("sets an immediate wake's delivery time from the row's existing availability and lease", async () => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
    const id = platformJobId(intent);
    const now = Date.now();
    const send = vi.fn().mockResolvedValue({});
    const configured = { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await enqueuePlatformJob(bindings(), intent);
      await env.DB.prepare("UPDATE platform_jobs SET available_at=?,lease_token='running',lease_until=?")
        .bind(now + 8000, now + 12_000)
        .run();
      expect(await notifyPlatformJob(configured, intent)).toBe(true);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: id }, { delaySeconds: 12 });
      expect(await env.DB.prepare("SELECT queue_redispatch_at FROM platform_jobs").first("queue_redispatch_at")).toBe(
        now + 312_000,
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("leaves a job due after a failed Queue send", async () => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
    const id = platformJobId(intent);
    const send = vi.fn().mockResolvedValue({});
    const configured = { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
    await enqueuePlatformJob(bindings(), intent);
    send.mockRejectedValueOnce(new Error("Queue unavailable"));

    expect(await notifyPlatformJob(configured, intent)).toBe(false);
    expect(await env.DB.prepare("SELECT queue_redispatch_at FROM platform_jobs").first("queue_redispatch_at")).toBe(0);
    await recoverPlatformJobs(configured, {});
    expect(send).toHaveBeenLastCalledWith({ platformJobId: id });
    expect(send).toHaveBeenCalledTimes(2);
  });

  it("preserves wake timing and inline recovery when D1 omits the incarnation column", async () => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
    const id = platformJobId(intent);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const warn = vi.spyOn(logger, "warn");
    const send = vi.fn<Queue["send"]>();
    const handler = vi.fn(async () => {});
    const selectJobs = vi.fn();
    const DB = new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            if (sql.includes("ORDER BY available_at,id")) selectJobs(sql);
            return target.prepare(sql.replace("created_at,dispatch_incarnation,", "created_at,"));
          };
        return bindingMember(target, property);
      },
    });
    const configured = { ...bindings(), DB, PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
    try {
      await persistPlatformJob(bindings(), intent);
      await env.DB.prepare("UPDATE platform_jobs SET available_at=?,lease_until=? WHERE id=?")
        .bind(now + 60_000, now + 90_000, id)
        .run();
      expect(await notifyPlatformJob(configured, intent)).toBe(true);
      expect(await notifyPlatformJobs(configured, [id])).toEqual({ failed: [], recorded: [] });
      clock.mockReturnValue(now + 90_000);
      await expect(recoverPlatformJobs(configured, {})).rejects.toThrow(
        "platform_queue_dispatch_incarnation_unavailable",
      );
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: id }, { delaySeconds: 90 });
      expect(await env.DB.prepare("SELECT queue_redispatch_at FROM platform_jobs").first("queue_redispatch_at")).toBe(
        0,
      );
      expect(warn.mock.calls.map(([event]) => event)).toEqual([
        "platform.enqueue.dispatch_incarnation_unavailable",
        "platform.enqueue.dispatch_incarnation_skipped",
        "platform.recovery.dispatch_incarnation_unavailable",
      ]);
      await recoverPlatformJobs({ ...bindings(), DB }, { fixture: handler });
      expect(selectJobs).toHaveBeenLastCalledWith(expect.stringMatching(/^SELECT id FROM platform_jobs/));
      expect(handler).toHaveBeenCalledOnce();
      expect(await env.DB.prepare("SELECT 1 FROM platform_jobs").first()).toBeNull();
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  it.each(["x'00'", "''"])("skips a malformed publication token (%s)", async (token) => {
    const intent = { workspaceId: "workspace", kind: "fixture", generation: "1", payload: {} };
    const bad = { ...intent, key: "bad" };
    const good = { ...intent, key: "good" };
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const warn = vi.spyOn(logger, "warn");
    const send = vi.fn<Queue["send"]>();
    const configured = { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
    try {
      await persistPlatformJob(bindings(), bad);
      await persistPlatformJob(bindings(), good);
      await env.DB.prepare(`UPDATE platform_jobs SET dispatch_incarnation=${token} WHERE id=?`)
        .bind(platformJobId(bad))
        .run();
      const outcomes = await notifyPlatformJobs(configured, [platformJobId(bad), platformJobId(good)]);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: platformJobId(good) }, { delaySeconds: 0 });
      expect(outcomes.failed).toEqual([]);
      expect(outcomes.recorded.map(({ id }) => id)).toEqual([platformJobId(good)]);
      expect(
        (await env.DB.prepare("SELECT queue_redispatch_at FROM platform_jobs ORDER BY job_key").all()).results,
      ).toEqual([{ queue_redispatch_at: 0 }, { queue_redispatch_at: now + 300_000 }]);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "platform.enqueue.dispatch_incarnation_skipped",
        "platform",
        expect.any(String),
        { skipped: 1 },
      );
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  it("sends a scheduled single-job wake without a deadline write when the token is empty", async () => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "empty-token", generation: "1", payload: {} };
    const id = platformJobId(intent);
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    const warn = vi.spyOn(logger, "warn");
    const send = vi.fn<Queue["send"]>();
    try {
      await persistPlatformJob(bindings(), intent);
      await env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation='',available_at=? WHERE id=?")
        .bind(now + 60_000, id)
        .run();
      expect(
        await notifyPlatformJob(
          { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } },
          intent,
        ),
      ).toBe(true);
      expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: id }, { delaySeconds: 60 });
      expect(
        await env.DB.prepare("SELECT queue_redispatch_at FROM platform_jobs WHERE id=?")
          .bind(id)
          .first("queue_redispatch_at"),
      ).toBe(0);
      expect(warn).toHaveBeenCalledExactlyOnceWith(
        "platform.enqueue.dispatch_incarnation_unavailable",
        "platform",
        expect.any(String),
      );
    } finally {
      warn.mockRestore();
      clock.mockRestore();
    }
  });

  describe("single-job wakes whose deadline write fails", () => {
    const maintenance = () => env.PLATFORM!.getByName("maintenance");
    const storedCooldowns = () =>
      runInDurableObject(maintenance(), (_instance, state) =>
        state.storage.get<QueueDispatchCooldown[]>("queueDispatchCooldowns"),
      );
    async function recoveryPhase(configured: Env) {
      await runInDurableObject(maintenance(), async (instance, state) => {
        const mutable = instance as unknown as { env: Env };
        const original = mutable.env;
        mutable.env = configured;
        try {
          await state.storage.put("phase", 2);
          await instance.alarm();
        } finally {
          await state.storage.deleteAlarm();
          mutable.env = original;
        }
      });
    }

    it.each([
      { source: "request", delay: 0, legacy: false },
      { source: "request", delay: 0, legacy: true },
      // The first failed attempt backs off two seconds.
      { source: "consumer", delay: 2_000, legacy: false },
      { source: "consumer", delay: 2_000, legacy: true },
    ])("keeps a $source wake cooldown (legacy: $legacy)", async ({ source, delay, legacy }) => {
      const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
      const id = platformJobId(intent);
      const send = vi.fn().mockResolvedValue({});
      const configured = { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
      const now = Date.now();
      const clock = vi.spyOn(Date, "now").mockReturnValue(now);
      try {
        await enqueuePlatformJob(bindings(), intent);
        if (legacy)
          await env.DB.prepare("UPDATE platform_jobs SET dispatch_incarnation=NULL WHERE id=?").bind(id).run();
        await env.DB.prepare(`CREATE TRIGGER reject_queue_deadline BEFORE UPDATE OF queue_redispatch_at ON platform_jobs
        WHEN NEW.queue_redispatch_at > 0 BEGIN SELECT RAISE(ABORT,'fixture_rejected'); END`).run();
        const woke =
          source === "request"
            ? await notifyPlatformJob(configured, intent)
            : await runPlatformJob(configured, id, {
                fixture: async () => {
                  throw new Error("provider failed");
                },
              }).then(() => true);
        expect(woke).toBe(true);
        expect(send).toHaveBeenCalledExactlyOnceWith({ platformJobId: id }, { delaySeconds: delay / 1000 });
        const row = await env.DB.prepare(
          "SELECT id,generation,created_at,dispatch_incarnation,queue_dispatch_revision,queue_redispatch_at FROM platform_jobs",
        ).first<QueueDispatchRow & { queue_redispatch_at: number }>();
        expect(row).toMatchObject({ queue_redispatch_at: 0 });
        const at = now + delay + 300_000;
        expect(await storedCooldowns()).toEqual([
          {
            id,
            generation: row!.generation,
            created_at: row!.created_at,
            dispatch_incarnation: row!.dispatch_incarnation,
            queue_dispatch_revision: row!.queue_dispatch_revision,
            ...(legacy ? { legacyObservedAfterMigration: true } : {}),
            attempts: 1,
            at,
          },
        ]);

        await env.DB.prepare("DROP TRIGGER reject_queue_deadline").run();
        clock.mockReturnValue(now + 60_000);
        await recoveryPhase(configured);
        expect(send).toHaveBeenCalledOnce();
        clock.mockReturnValue(at);
        await recoveryPhase(configured);
        expect(send).toHaveBeenLastCalledWith({ platformJobId: id });
        expect(send).toHaveBeenCalledTimes(2);
      } finally {
        clock.mockRestore();
        await env.DB.prepare("DROP TRIGGER IF EXISTS reject_queue_deadline").run();
      }
    });

    it("ignores reports sent to another coordinator instance or with malformed rows", async () => {
      const row = { id: "job", generation: "1", created_at: 0, queue_dispatch_revision: 0 };
      const other = env.PLATFORM!.getByName("other");
      await other.recordQueueDispatchFailures([{ row, redispatchAt: Date.now() + 300_000 }]);
      expect(
        await runInDurableObject(other, (_instance, state) => state.storage.get("queueDispatchCooldowns")),
      ).toBeUndefined();
      await maintenance().recordQueueDispatchFailures([
        { row: { ...row, created_at: "0" }, redispatchAt: Date.now() + 300_000 },
        { row: { ...row, dispatch_incarnation: 42 }, redispatchAt: Date.now() + 300_000 },
        { row: { ...row, dispatch_incarnation: "" }, redispatchAt: Date.now() + 300_000 },
        { row, redispatchAt: Number.NaN },
        { row: { ...row, id: "" }, redispatchAt: Date.now() + 300_000 },
      ] as never);
      expect(await storedCooldowns()).toBeUndefined();
      await maintenance().recordQueueDispatchFailures(
        Array.from({ length: 11 }, () => ({ row, redispatchAt: Date.now() + 300_000 })),
      );
      expect(await storedCooldowns()).toBeUndefined();
    });
  });
  it.each(
    [
      { name: "replacement generation", set: "generation='2'", generation: "2", token: null },
      {
        name: "consumer lease",
        set: "lease_token='consumer',lease_until=9999999999999",
        generation: "1",
        token: "consumer",
      },
    ].flatMap((change) => ["normal", "recovery"].map((source) => ({ ...change, source }))),
  )("discards a $source send result after a $name changes the row", async ({ set, generation, token, source }) => {
    const intent = { workspaceId: "workspace", kind: "fixture", key: "page", generation: "1", payload: {} };
    await enqueuePlatformJob(bindings(), intent);
    const send = vi.fn(async () => {
      await env.DB.prepare(`UPDATE platform_jobs SET ${set}`).run();
      return { metadata: { metrics: { backlogCount: 0, backlogBytes: 0 } } };
    });
    const configured = { ...bindings(), PLATFORM_QUEUE: { send, sendBatch: vi.fn(), metrics: vi.fn() } };
    if (source === "normal") await notifyPlatformJob(configured, intent);
    else await recoverPlatformJobs(configured, {});
    expect(send).toHaveBeenCalledOnce();
    expect(
      await env.DB.prepare(`SELECT generation,lease_token,queue_redispatch_at,queue_send_failures,queue_dispatch_revision
        FROM platform_jobs`).first(),
    ).toEqual({
      generation,
      lease_token: token,
      queue_redispatch_at: 0,
      queue_send_failures: 0,
      queue_dispatch_revision: 1,
    });
  });
  it("reserves application quotas atomically", async () => {
    const results = await Promise.all(
      Array.from({ length: 5 }, () => reservePlatformUsage(bindings(), "workspace", "test", "day", 1, 3)),
    );
    expect(results.filter(Boolean)).toHaveLength(3);
    expect(await env.DB.prepare("SELECT amount FROM platform_usage").first("amount")).toBe(3);
  });
  it("resumes a verified immutable archive after the retention policy changes", async () => {
    const day = 86400_000;
    await auditStatement(env.DB, {
      id: "retention-retry",
      workspaceId: "workspace",
      actorType: "system",
      actorId: null,
      action: "page.update",
      targetType: "page",
      targetId: "page",
      outcome: "success",
      committedAt: Date.now() - day,
    }).run();
    const db = new Proxy(env.DB, {
      get(target, key) {
        if (key === "batch")
          return async () => {
            throw new Error("interrupted D1 commit");
          };
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const config = { ...bindings(), AUDIT_ENABLED: "true" as const };
    await expect(archiveAudit({ ...config, DB: db, AUDIT_ARCHIVE_DAYS: "400" })).rejects.toThrow("interrupted D1");
    const manifestKey = (await env.BUCKET.list({ prefix: "audit/" })).objects.find((object) =>
      object.key.endsWith(".json"),
    )!.key;
    const before = (await env.BUCKET.head(manifestKey))!;
    await archiveAudit({ ...config, AUDIT_ARCHIVE_DAYS: "365" });
    const archived = await env.DB.prepare("SELECT expires_at FROM audit_archives").first<number>("expires_at");
    expect(archived).toBeGreaterThanOrEqual(before.uploaded.getTime() + 400 * day);
    expect((await env.BUCKET.head(manifestKey))?.version).toBe(before.version);
    expect(
      await env.DB.prepare("SELECT archive_id FROM audit_events WHERE id='retention-retry'").first("archive_id"),
    ).toEqual(expect.stringMatching(/^audit:/));
  });
  it("requires verified archive bytes before pruning old searchable events", async () => {
    const event = {
      id: "event",
      workspaceId: "workspace",
      actorType: "system",
      actorId: null,
      action: "page.update",
      targetType: "page",
      targetId: "deleted-page",
      outcome: "success" as const,
      committedAt: Date.now() - 31 * 86400_000,
      metadata: { body: "must not escape", count: 1 },
    };
    await auditStatement(env.DB, event).run();
    expect(await env.DB.prepare("SELECT metadata_json FROM audit_events").first("metadata_json")).toBe('{"count":1}');
    const broken = {
      put: vi.fn(async () => {}),
      get: vi.fn(async () => ({ text: async () => "wrong bytes" })),
      delete: vi.fn(),
    } as unknown as R2Bucket;
    await expect(archiveAudit({ ...bindings(), AUDIT_ENABLED: "true", AUDIT_BUCKET: broken })).rejects.toThrow(
      "audit_archive_verification_failed",
    );
    expect(await env.DB.prepare("SELECT 1 FROM audit_events WHERE id='event'").first()).not.toBeNull();
    await archiveAudit({ ...bindings(), AUDIT_ENABLED: "true" });
    expect(await env.DB.prepare("SELECT 1 FROM audit_events WHERE id='event'").first()).toBeNull();
    const archive = await env.DB.prepare("SELECT object_key FROM audit_archives").first<{ object_key: string }>();
    const content = await (await env.BUCKET.get(archive!.object_key))!.text();
    expect(content).toContain('"id":"event"');
    expect(content).not.toContain("must not escape");
  });
  it("retains delayed archives for a full lock period after both object uploads", async () => {
    const started = Date.now();
    await auditStatement(env.DB, {
      id: "delayed",
      workspaceId: "workspace",
      actorType: "system",
      actorId: null,
      action: "page.update",
      targetType: "page",
      targetId: null,
      outcome: "success",
      committedAt: started - 400 * 86400_000,
    }).run();
    await archiveAudit({
      ...bindings(),
      AUDIT_ENABLED: "true",
      AUDIT_BUCKET: env.BUCKET,
      AUDIT_ARCHIVE_DAYS: "1",
      AUDIT_ARCHIVE_LOCK_DAYS: "365",
    });
    const archive = await env.DB.prepare("SELECT object_key,expires_at FROM audit_archives").first<{
      object_key: string;
      expires_at: number;
    }>();
    expect(archive!.expires_at).toBeGreaterThanOrEqual(started + 365 * 86400_000);
    expect(await env.BUCKET.head(archive!.object_key)).not.toBeNull();
  });
  it.each([false, true])(
    "defers a locked archive and keeps cleaning after a failed delete (throws %s)",
    async (throws) => {
      const key = "audit/locked.ndjson";
      const eligible = "audit/eligible.ndjson";
      const objects = new Set([key, `${key}.manifest.json`, eligible, `${eligible}.manifest.json`]);
      await env.DB.batch(
        [
          ["locked", key, 1],
          ["eligible", eligible, 2],
        ].map(([id, object, expiry]) =>
          env.DB.prepare(
            "INSERT INTO audit_archives(id,workspace_id,object_key,digest,event_count,first_at,last_at,verified_at,expires_at) VALUES(?,'workspace',?,'digest',1,1,1,1,?)",
          ).bind(id, object, expiry),
        ),
      );
      const started = Date.now();
      const retryAt = started + 86400_000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(started);
      const remove = vi.fn(async (keys: string[]) => {
        if (keys.includes(key) && Date.now() < retryAt) {
          // Leave the manifest behind after an interrupted deletion.
          objects.delete(key);
          if (throws) throw new Error("object locked");
        } else for (const object of keys) objects.delete(object);
      });
      const bucket = {
        delete: remove,
        head: async (object: string) => (objects.has(object) ? { uploaded: new Date(1) } : null),
      } as unknown as R2Bucket;
      const config = { ...bindings(), AUDIT_ENABLED: "true" as const, AUDIT_BUCKET: bucket };
      const locked = () =>
        env.DB.prepare("SELECT expires_at,cleanup_not_before FROM audit_archives WHERE id='locked'").first();
      try {
        await archiveAudit(config);
        expect(await locked()).toEqual({ expires_at: 1, cleanup_not_before: retryAt });
        expect(await env.DB.prepare("SELECT id FROM audit_archives WHERE id='eligible'").first()).toBeNull();
        expect(objects).toEqual(new Set([`${key}.manifest.json`]));
        clock.mockReturnValue(retryAt - 1);
        await archiveAudit(config);
        expect(remove).toHaveBeenCalledTimes(2);
        expect(await locked()).not.toBeNull();
        clock.mockReturnValue(retryAt);
        await archiveAudit(config);
        expect(remove).toHaveBeenCalledTimes(3);
        expect(objects.size).toBe(0);
        expect(await locked()).toBeNull();
      } finally {
        clock.mockRestore();
      }
    },
  );
  it("extends physical retention after a policy increase without rewriting the legacy owner expiry", async () => {
    await env.DB.prepare(
      "INSERT INTO audit_archives(id,workspace_id,object_key,digest,event_count,first_at,last_at,verified_at,expires_at) VALUES('legacy','workspace','audit/legacy','digest',1,1,1,1,1)",
    ).run();
    const uploaded = Date.now() - 86400_000;
    const remove = vi.fn();
    const bucket = {
      head: vi.fn(async (key: string) => ({ uploaded: new Date(key.endsWith(".json") ? uploaded : 1) })),
      delete: remove,
    } as unknown as R2Bucket;
    await archiveAudit({
      ...bindings(),
      AUDIT_ENABLED: "true",
      AUDIT_BUCKET: bucket,
      AUDIT_ARCHIVE_DAYS: "730",
      AUDIT_ARCHIVE_LOCK_DAYS: "365",
    });
    expect(remove).not.toHaveBeenCalled();
    expect(
      await env.DB.prepare("SELECT expires_at,cleanup_not_before FROM audit_archives WHERE id='legacy'").first(),
    ).toEqual({ expires_at: 1, cleanup_not_before: uploaded + 730 * 86400_000 });
  });
  const bindingFailure = (code: number) => new Error(`delete: private provider detail (${code})`);
  it.each([
    ["binding internal error", bindingFailure(10001), "transient"],
    ["binding service unavailable", bindingFailure(10043), "transient"],
    ["binding rate limit", bindingFailure(10058), "transient"],
    ["binding lock", bindingFailure(10069), "lock"],
    ["unknown binding code", bindingFailure(10012), "unknown"],
    ["structured status", { status: 503 }, "transient"],
    ["structured statusCode", { statusCode: 502 }, "transient"],
    ["structured rate limit", { status: 429 }, "transient"],
    ["structured gateway timeout", { status: 504 }, "transient"],
    ["undefined status with transient statusCode", { status: undefined, statusCode: 503 }, "transient"],
    ["numeric status with transient statusCode", { status: 400, statusCode: 503 }, "unknown"],
    ["structured lock with transient status", { code: "ObjectLockedByBucketPolicy", status: 503 }, "lock"],
    ["binding lock with transient status", Object.assign(bindingFailure(10069), { status: 503 }), "lock"],
    [
      "binding transient error with structured lock",
      Object.assign(bindingFailure(10043), { code: "ObjectLockedByBucketPolicy" }),
      "lock",
    ],
  ] as const)(
    "classifies %s and keeps the archive pointer until its scheduled cleanup retry succeeds",
    async (_name, error, reason) => {
      const waitMs = reason === "transient" ? 600_000 : 86_400_000;
      const key = "audit/retry.ndjson";
      const objects = new Set([key, `${key}.manifest.json`]);
      await env.DB.prepare(
        `INSERT INTO audit_archives(id,workspace_id,object_key,digest,event_count,first_at,last_at,verified_at,expires_at)
       VALUES('retry','workspace',?,'digest',1,1,1,1,1)`,
      )
        .bind(key)
        .run();
      const started = Date.now();
      const remove = vi.fn(async (keys: string[]) => {
        if (Date.now() === started) throw error;
        for (const objectKey of keys) objects.delete(objectKey);
      });
      const bucket = {
        delete: remove,
        head: async (object: string) => (objects.has(object) ? { uploaded: new Date(1) } : null),
      } as unknown as R2Bucket;
      const configured: Env = { ...bindings(), AUDIT_ENABLED: "true", AUDIT_BUCKET: bucket };
      const pointer = () =>
        env.DB.prepare("SELECT expires_at,cleanup_not_before FROM audit_archives WHERE id='retry'").first();
      const clock = vi.spyOn(Date, "now").mockReturnValue(started);
      const warn = vi.spyOn(logger, "warn");
      try {
        await archiveAudit(configured);
        expect(await pointer()).toEqual({ expires_at: 1, cleanup_not_before: started + waitMs });
        expect(warn).toHaveBeenCalledWith(
          "audit.archive.delete_deferred",
          "platform",
          "Audit archive deletion will be retried",
          { step: "delete", reason },
        );
        clock.mockReturnValue(started + waitMs - 1);
        await archiveAudit(configured);
        expect(remove).toHaveBeenCalledTimes(1);
        clock.mockReturnValue(started + waitMs);
        await archiveAudit(configured);
        expect(await pointer()).toBeNull();
        expect(objects.size).toBe(0);
      } finally {
        clock.mockRestore();
        warn.mockRestore();
      }
    },
  );
  it("publishes only finalized exact five-reader groups and never exports reader keys", async () => {
    const week = heatmapWeek(Date.now()) - 7 * 86400_000;
    for (const [page, count] of [
      ["four", 4],
      ["five", 5],
      ["expired", 5],
    ] as const) {
      for (let reader = 0; reader < count; reader++)
        await env.DB.prepare("INSERT INTO heatmap_readers VALUES('workspace',?,'1:1','heading',?,?,2,2,?)")
          .bind(page, week, `private-${reader}`, Date.now() - (page === "expired" ? 8 * 86400_000 : 0))
          .run();
    }
    const send = vi.fn(async () => {});
    await finalizeHeatmaps({ ...bindings(), BASIN_ENABLED: "true", HEATMAP_PIPELINE: { send } });
    expect((await env.DB.prepare("SELECT page_id,readers FROM heatmap_aggregates").all()).results).toEqual([
      { page_id: "five", readers: 5 },
    ]);
    expect(await env.DB.prepare("SELECT count(*) count FROM heatmap_readers").first("count")).toBe(0);
    expect(JSON.stringify(send.mock.calls)).not.toContain("private-");
    await finalizeHeatmaps({ ...bindings(), BASIN_ENABLED: "true", HEATMAP_PIPELINE: { send } });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("does not authorize readership reports using a stale owner role", async () => {
    await env.DB.prepare(
      "INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES('creator','Creator','creator@platform.test',1,1)",
    ).run();
    await pageInsert(env.DB, "report").run();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES('workspace','creator','owner',1)",
      ),
      env.DB.prepare("UPDATE pages SET created_by='creator' WHERE id='report'"),
      env.DB.prepare("UPDATE workspace_members SET role='viewer' WHERE user_id='owner'"),
    ]);
    const stale = { user: { id: "owner" }, workspace: { id: "workspace" }, role: "owner" } as MemberContext;
    await expect(readHeatmap(bindings(), stale, "report")).rejects.toMatchObject({
      status: 403,
      code: "heatmap_owner_required",
    });
  });
});
