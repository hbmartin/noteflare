import {
  applyD1Migrations,
  env,
  abortAllDurableObjects,
  runInDurableObject,
  evictDurableObject,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env, MemberContext } from "./env";
import {
  collaborativeTable,
  enableTableAuthority,
  queryTable,
  repairTableProjection as requestRepairTableProjection,
  tableRegistry,
  tableRepairStatus,
  tableCommand,
  tableFetch,
  tableReceiptCoverage,
  tableInternal,
  verifyTableProjection,
} from "./table-service";
import { mutateTask, taskListStatements, listTasks } from "./tasks";
import { acceptPageDeletion, processDeletionJob } from "./cleanup";
import { logger } from "./observability";
import { HttpError } from "./http";
import { pageForMember } from "./page-access";
import { tableActorSignature } from "./table-authority";
import { TASK_REPAIR_READ_REVISION, taskColumns } from "../shared/tasks";
import { canonicalJson, sha256Hex } from "../shared/import-integrity";
import type { ProjectionStatement, TableActor } from "./table-authority";

beforeEach(async () => {
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS!);
  await env.DB.batch([
    env.DB.prepare("DELETE FROM table_authority"),
    env.DB.prepare("DELETE FROM workspaces"),
    env.DB.prepare("DELETE FROM user"),
  ]);
});
afterEach(async () => {
  await abortAllDurableObjects();
});
async function fixture(task = false) {
  const key = crypto.randomUUID(),
    pageId = `table-${key}`,
    userId = `owner-${key}`,
    workspaceId = `workspace-${key}`,
    spaceId = `space-${key}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?,?,?,1,1)").bind(
      userId,
      "Owner",
      `${key}@example.test`,
    ),
    env.DB.prepare("INSERT INTO workspaces(id,name,created_at) VALUES(?,?,1)").bind(workspaceId, "Notes"),
    env.DB.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES(?,?,'owner',1)").bind(
      workspaceId,
      userId,
    ),
    env.DB.prepare(
      "INSERT INTO spaces(id,workspace_id,name,slug,visibility,position,created_by,created_at,updated_at) VALUES(?,?,'General','testing','workspace','a0',?,1,1)",
    ).bind(spaceId, workspaceId, userId),
    env.DB.prepare(
      "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,updated_by,created_at,updated_at,is_task_list) VALUES(?,?,?,'table','a0','Tasks',?,?,1,1,?)",
    ).bind(pageId, workspaceId, spaceId, userId, userId, Number(task)),
    env.DB.prepare("INSERT INTO table_state(page_id,revision) VALUES(?,1)").bind(pageId),
    ...(task ? taskListStatements(env.DB, pageId) : []),
  ]);
  const member: MemberContext = {
    user: { id: userId, name: "Owner", email: `${key}@example.test` },
    session: { id: `session-${key}`, expiresAt: new Date(Date.now() + 3600000) },
    workspace: { id: workspaceId, name: "Notes", locationHint: null },
    role: "owner",
  };
  return { pageId, member };
}
async function write(
  pageId: string,
  member: MemberContext,
  kind: Parameters<typeof tableCommand>[3]["kind"],
  payload: Record<string, unknown>,
  operationId: string = crypto.randomUUID(),
) {
  return tableCommand(env, member, pageId, { operationId, kind, payload });
}

async function repairTableProjection(
  ...args: Parameters<typeof requestRepairTableProjection>
): ReturnType<typeof verifyTableProjection> {
  const initial = await requestRepairTableProjection(...args);
  if (!("repair" in initial)) return initial;
  for (let attempt = 0; attempt < 100; attempt++) {
    await advanceTableAlarm(args[0].TABLE.getByName(args[2]));
    const status = await tableRepairStatus(args[0], args[2]);
    if (status.state === "complete") return verifyTableProjection(args[0], args[2]);
    if (status.state === "blocked")
      throw Object.assign(new Error(status.reason), { status: 503, code: "table_projection_blocked" });
  }
  throw new Error("Repair did not finish within its bounded continuations.");
}
async function finishAlarmRepair(pageId: string) {
  for (let attempt = 0; attempt < 100; attempt++) {
    await advanceTableAlarm(env.TABLE.getByName(pageId));
    const status = await tableRepairStatus(env, pageId);
    if (status.state === "complete" || status.state === "blocked") return;
  }
  throw new Error("Alarm repair did not finish.");
}
async function repairRefreshState(stub: DurableObjectStub) {
  return runInDurableObject(stub, async (_instance, state) => {
    const deadlines = JSON.parse(
      state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
    ) as {
      repair: number | null;
      projection: number | null;
      discovery?: number | null;
      taskRefresh?: { id: string; nextAttemptAt: number };
    };
    return { ...deadlines, alarm: await state.storage.getAlarm() };
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}
async function interceptRepairRefresh(
  stub: DurableObjectStub,
  pageId: string,
  send: () => Response | Promise<Response>,
) {
  let original: Env;
  await runInDurableObject(stub, (instance) => {
    const internal = instance as unknown as { env: Env };
    original = internal.env;
    internal.env = {
      ...original,
      WORKSPACE_EVENTS: {
        getByName: (name: string) => ({
          fetch: async (request: Request) => {
            if (new URL(request.url).pathname === "/broadcast") {
              const event = await request.clone().json<{ type: string; pageId?: string; forceRefresh?: boolean }>();
              if (event.type === "task-list-invalidated" && event.pageId === pageId && event.forceRefresh)
                return send();
            }
            return original.WORKSPACE_EVENTS.getByName(name).fetch(request);
          },
        }),
      } as unknown as Env["WORKSPACE_EVENTS"],
    };
  });
  return () =>
    runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: Env }).env = original;
    });
}
async function writeRows(
  pageId: string,
  member: MemberContext,
  commands: { kind: string; payload: Record<string, unknown> }[],
) {
  for (let offset = 0; offset < commands.length; offset += 200)
    await write(pageId, member, "bulk", { commands: commands.slice(offset, offset + 200) });
}
async function changeProjection(pageId: string, statements: ProjectionStatement[]) {
  await env.DB.batch([
    env.DB.prepare(
      "INSERT OR REPLACE INTO table_projection_context SELECT page_id,generation FROM table_authority WHERE page_id=?",
    ).bind(pageId),
    ...statements.map((statement) => env.DB.prepare(statement.sql).bind(...statement.binds)),
    env.DB.prepare("DELETE FROM table_projection_context WHERE page_id=?").bind(pageId),
  ]);
}
async function queuePureRepairSuffix(pageId: string, member: MemberContext, queue: () => Promise<void>) {
  await write(pageId, member, "create_column", { id: "repair-blocker", name: "Repair blocker", type: "text" });
  await write(pageId, member, "create_row", { id: "repair-anchor", values: { "repair-blocker": "Before" } });
  await env.DB.prepare(
    "CREATE TRIGGER hold_pure_repair_suffix BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
  ).run();
  try {
    const pending = await write(pageId, member, "update_cells", {
      rowId: "repair-anchor",
      values: { "repair-blocker": "After" },
    });
    expect(pending.projectionPending).toBe(true);
    await queue();
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=? AND position<0", pending.revision);
      state.storage.sql.exec("UPDATE events SET value='[]' WHERE revision=?", pending.revision);
    });
    await changeProjection(pageId, [
      { sql: "DELETE FROM table_columns WHERE id='repair-blocker' AND page_id=?", binds: [pageId] },
    ]);
  } finally {
    await env.DB.prepare("DROP TRIGGER IF EXISTS hold_pure_repair_suffix").run();
  }
}
/** Queue an unrecoverable pure suffix with more statements than one bookkeeping turn visits. */
async function queueLongPureRepair(pageId: string, member: MemberContext) {
  await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
  await write(pageId, member, "create_row", { id: "row-a", values: { old: "Before" } });
  await env.DB.prepare(
    "CREATE TRIGGER hold_pure_quantum BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
  ).run();
  try {
    const pending = await write(pageId, member, "update_cells", { rowId: "row-a", values: { old: "After" } });
    await write(pageId, member, "delete_column", { columnId: "old" });
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      const step = state.storage.sql
        .exec<{ value: string }>("SELECT value FROM projection_steps WHERE revision=? AND position=0", pending.revision)
        .one();
      const statements = JSON.parse(step.value) as ProjectionStatement[];
      const cell = statements.find((statement) => statement.sql.startsWith("INSERT INTO table_cells("))!;
      const effects = statements.filter(
        (statement) =>
          statement.sql.startsWith("INSERT INTO page_contributors") ||
          statement.sql.startsWith("UPDATE pages SET updated_by="),
      );
      state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=?", pending.revision);
      state.storage.sql.exec(
        "INSERT INTO projection_steps VALUES(?,0,?)",
        pending.revision,
        JSON.stringify([...Array.from({ length: 110 }, () => cell), ...effects]),
      );
      state.storage.sql.exec(
        "UPDATE events SET value=? WHERE revision=?",
        JSON.stringify({ projectionFormat: 2 }),
        pending.revision,
      );
    });
    await changeProjection(pageId, [
      { sql: "DELETE FROM table_columns WHERE id='old' AND page_id=?", binds: [pageId] },
    ]);
    return pending;
  } finally {
    await env.DB.prepare("DROP TRIGGER IF EXISTS hold_pure_quantum").run();
  }
}
async function queueStatusColumnReplacement(pageId: string, member: MemberContext) {
  await write(pageId, member, "create_column", { id: "status", name: "Status", type: "text" });
  await queuePureRepairSuffix(pageId, member, async () => {
    await write(pageId, member, "delete_column", { columnId: "status" });
    await write(pageId, member, "create_column", { id: "status", name: "Status", type: "text" });
    await write(pageId, member, "update_cells", { rowId: "repair-anchor", values: { status: "Rebuilt" } });
  });
}
function countStatusColumnDeletes() {
  return [
    env.DB.prepare("CREATE TABLE pure_repair_effects(kind TEXT)"),
    env.DB.prepare(
      "CREATE TRIGGER count_repair_column_delete AFTER DELETE ON table_columns WHEN OLD.id='status' BEGIN INSERT INTO pure_repair_effects VALUES('column'); END",
    ),
  ];
}
function repairForm(pageId: string, id: string, fields: { columnId: string; options?: { id: string }[] }[]) {
  return env.DB.prepare(
    `INSERT INTO public_forms(id,workspace_id,page_id,url_key,title,fields_json,active,created_by,created_at,updated_at)
    SELECT ?,workspace_id,id,?,'Form',?,1,created_by,1,1 FROM pages WHERE id=?`,
  ).bind(id, id, JSON.stringify(fields), pageId);
}
const EARLIER_RELEASE_REPAIR = "An earlier release started this repair. Retry the repair to resume it.";
const UNSUPPORTED_RELEASE_REPAIR =
  "This release can't resume this repair's checkpoint. Deploy a release that supports it to finish the repair.";
const REPAIR_PROGRESS_UNCONFIRMED =
  "D1 repair replay progress could not be confirmed. Recover a consistent D1 and Durable Object state before retrying.";
function registryState(pageId: string) {
  return env.DB.prepare("SELECT state FROM table_authority WHERE page_id=?").bind(pageId).first<string>("state");
}
async function repairEffects() {
  return (await env.DB.prepare("SELECT kind FROM pure_repair_effects").all()).results;
}
function dropRepairEffects() {
  return env.DB.batch([
    env.DB.prepare("DROP TRIGGER IF EXISTS count_repair_column_delete"),
    env.DB.prepare("DROP TRIGGER IF EXISTS count_repair_registry_write"),
    env.DB.prepare("DROP TABLE IF EXISTS pure_repair_effects"),
  ]);
}
async function loseRepairPublishResponse(pageId: string) {
  await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
    const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
    const original = internal.env;
    internal.env = {
      ...original,
      DB: new Proxy(original.DB, {
        get(target, property) {
          if (property === "batch")
            return async (statements: D1PreparedStatement[]) => {
              const result = await target.batch(statements);
              if ((await registryState(pageId)) === "do") throw new Error("lost_publish_response");
              return result;
            };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
    try {
      let failure: string | undefined;
      for (let turn = 0; turn < 20 && !failure; turn++)
        failure = await internal.resumeRepair().then(
          () => undefined,
          (error: Error) => error.message,
        );
      expect(failure).toBe("lost_publish_response");
    } finally {
      internal.env = original;
    }
    const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value);
    expect(meta.repairIntent).toMatchObject({ phase: "publish", version: 4 });
  });
  expect(await registryState(pageId)).toBe("do");
}
/** Leaves a durable publish checkpoint and counts reused deletes plus registry state writes. */
async function loseCommittedPublish(pageId: string, member: MemberContext) {
  await enableTableAuthority(env, member, pageId);
  await queueStatusColumnReplacement(pageId, member);
  await env.DB.batch(countStatusColumnDeletes());
  await loseRepairPublishResponse(pageId);
  // The committed publish lifted the fence, so a form can use the recreated column before the repair resumes.
  await repairForm(pageId, "late-form", [{ columnId: "status" }]).run();
  await env.DB.prepare(
    "CREATE TRIGGER count_repair_registry_write AFTER UPDATE OF state ON table_authority BEGIN INSERT INTO pure_repair_effects VALUES('registry'); END",
  ).run();
  return (await tableRegistry(env, pageId))!;
}
async function addEffect(pageId: string, revision: number) {
  await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
    const step = state.storage.sql
      .exec<{ position: number; value: string }>(
        "SELECT position,value FROM projection_steps WHERE revision=? AND position>=0 ORDER BY position DESC LIMIT 1",
        revision,
      )
      .one();
    state.storage.sql.exec(
      "UPDATE projection_steps SET value=? WHERE revision=? AND position=?",
      JSON.stringify([
        ...JSON.parse(step.value),
        { sql: "UPDATE pages SET title=title||' effect' WHERE id=?", binds: [pageId] },
      ]),
      revision,
      step.position,
    );
  });
}

describe("per-table authority", () => {
  it("retries failed deadline initialization in the same room and shares concurrent attempts", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
      const internal = instance as unknown as {
        deadlinesLoading: Promise<void> | null;
        initializeDeadlines(): Promise<void>;
      };
      state.storage.sql.exec("DELETE FROM alarm_deadlines");
      internal.deadlinesLoading = null;
      const read = vi.spyOn(state.storage, "getAlarm").mockRejectedValueOnce(new Error("temporary storage failure"));
      try {
        const attempts = await Promise.allSettled([internal.initializeDeadlines(), internal.initializeDeadlines()]);
        expect(attempts.map((value) => value.status)).toEqual(["rejected", "rejected"]);
        expect(read).toHaveBeenCalledTimes(1);
        expect(internal.deadlinesLoading).toBeNull();
        await Promise.all([internal.initializeDeadlines(), internal.initializeDeadlines()]);
        expect(read).toHaveBeenCalledTimes(2);
        expect(
          JSON.parse(
            state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
          ),
        ).toMatchObject({ version: 1 });
      } finally {
        read.mockRestore();
      }
    });
    await write(pageId, member, "create_column", { id: "recovered", name: "Recovered", type: "text" });
    expect((await queryTable(env, member, pageId)).columns.some((column) => column.id === "recovered")).toBe(true);
  });
  it.each(["", "{", "not json"])("validates malformed internal draft lookup JSON: %j", async (body) => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const actor: TableActor = {
      pageId,
      workspaceId: member.workspace.id,
      userId: member.user.id,
      generation: 1,
      expiresAt: Date.now() + 60_000,
    };
    const log = vi.spyOn(logger, "error");
    try {
      const response = await env.TABLE.getByName(pageId).fetch(
        new Request("https://table.internal/draft-rows", {
          method: "POST",
          headers: {
            "x-table-actor": JSON.stringify(actor),
            "x-table-signature": await tableActorSignature(env.BETTER_AUTH_SECRET, actor),
          },
          body,
        }),
      );
      expect(response.status).toBe(422);
      expect(await response.json()).toMatchObject({ error: { code: "table_validation" } });
      expect(log).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });
  it("keeps a ten-second repair retry across socket-only alarms and hibernation", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const clock = Date.now();
    const socket = (
      await tableFetch(
        env,
        { ...member, session: { ...member.session, expiresAt: new Date(clock + 2_000) } },
        pageId,
        "/socket",
      )
    ).webSocket!;
    socket.accept();
    await env.DB.prepare(
      "CREATE TRIGGER fail_repair_start BEFORE UPDATE OF state ON table_authority WHEN NEW.state='repairing' BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      await runInDurableObject(stub, async (instance, state) => {
        const now = vi.spyOn(Date, "now").mockReturnValue(clock);
        try {
          expect(
            (
              await instance.fetch(
                new Request("https://table.internal/repair", {
                  method: "POST",
                  headers: { "x-table-internal": env.BETTER_AUTH_SECRET },
                }),
              )
            ).status,
          ).toBe(500);
          const deadline = JSON.parse(
            state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
          );
          expect(deadline).toMatchObject({ version: 1, repair: clock + 10_000 });
          expect(await state.storage.getAlarm()).toBe(clock + 2_000);
        } finally {
          now.mockRestore();
        }
      });
      await evictDurableObject(stub);
      await runInDurableObject(stub, async (instance, state) => {
        const now = vi.spyOn(Date, "now").mockReturnValue(clock + 2_001);
        try {
          await instance.alarm();
          expect(await state.storage.getAlarm()).toBe(clock + 10_000);
          expect(
            JSON.parse(
              state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
            ).repair,
          ).toBe(clock + 10_000);
        } finally {
          now.mockRestore();
        }
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER fail_repair_start").run();
      socket.close();
    }
    await advanceTableAlarm(stub);
    await finishAlarmRepair(pageId);
    expect((await tableRepairStatus(env, pageId)).state).toBe("complete");
  });
  it("looks up draft rows independently of views with read authorization and bounded input", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await write(pageId, member, "create_row", { id: "hidden", values: { title: "Hidden text" } });
    const visitor = await fixture();
    await env.DB.prepare("INSERT INTO workspace_members VALUES(?,?,'viewer',1)")
      .bind(member.workspace.id, visitor.member.user.id)
      .run();
    const viewer = { ...visitor.member, workspace: member.workspace, role: "viewer" as const };
    const response = await tableFetch(env, viewer, pageId, "/draft-rows", "POST", { rowIds: ["hidden", "missing"] });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      pageId,
      generation: 1,
      rows: [{ id: "hidden", cells: { title: "Hidden text" } }],
      missingRowIds: ["missing"],
    });
    expect(
      (await tableFetch(env, viewer, pageId, "/draft-rows", "POST", { rowIds: Array(101).fill("hidden") })).status,
    ).toBe(422);
    expect(
      (await tableFetch(env, viewer, pageId, "/draft-rows", "POST", { rowIds: ["x".repeat(21_000)] })).status,
    ).toBe(413);
  });
  it.each([undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1, "invalid", 1e20])(
    "rejects socket deadline %s before accepting a pair",
    async (deadline) => {
      const { pageId, member } = await fixture();
      await enableTableAuthority(env, member, pageId);
      const before = await queryTable(env, member, pageId);
      const actor = {
        pageId,
        workspaceId: member.workspace.id,
        userId: member.user.id,
        generation: before.generation,
        expiresAt: Date.now() + 60_000,
        socketExpiresAt: deadline,
      } as TableActor;
      const response = await env.TABLE.getByName(pageId).fetch(
        new Request("https://table.internal/socket", {
          headers: {
            Upgrade: "websocket",
            "x-table-actor": JSON.stringify(actor),
            "x-table-signature": await tableActorSignature(env.BETTER_AUTH_SECRET, actor),
          },
        }),
      );
      expect(response.status).toBe(403);
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) =>
        expect(state.getWebSockets()).toHaveLength(0),
      );
      await write(pageId, member, "create_column", { id: "valid", name: "Valid", type: "text" });
      expect((await queryTable(env, member, pageId)).columns.some((column) => column.id === "valid")).toBe(true);
    },
  );
  it.each(["null", "legacy", "expired", "closing"])("commits commands with %s socket attachments", async (kind) => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    if (kind === "null") {
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        state.acceptWebSocket(new WebSocketPair()[1]);
      });
    } else {
      const socket = (await tableFetch(env, member, pageId, "/socket")).webSocket!;
      socket.accept();
      await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
        const server = state.getWebSockets()[0]!;
        const actor = server.deserializeAttachment() as TableActor;
        if (kind === "legacy") delete actor.socketExpiresAt;
        else actor.socketExpiresAt = Date.now() - 1;
        server.serializeAttachment(actor);
        if (kind === "closing") server.close(4401);
        else await instance.webSocketMessage(server);
      });
    }
    const before = await queryTable(env, member, pageId);
    await write(pageId, member, "create_column", { id: "after-orphan", name: "After orphan", type: "text" });
    const after = await queryTable(env, member, pageId);
    expect(after.revision).toBe(before.revision + 1);
    expect(after.columns.some((column) => column.id === "after-orphan")).toBe(true);
  });
  it("covers table sockets beyond the short actor expiry and fences them before completion", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const response = await tableFetch(env, member, pageId, "/socket"),
      socket = response.webSocket!;
    socket.accept();
    await runInDurableObject(env.WORKSPACE_EVENTS.getByName(member.workspace.id), async (_instance, state) => {
      const room = state.storage.sql
        .exec<{ expires_at: number }>("SELECT expires_at FROM realtime_rooms WHERE room=?", `table:${pageId}`)
        .one();
      expect(room.expires_at).toBeGreaterThan(Date.now() + 4 * 60_000);
    });
    await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
      const server = state.getWebSockets()[0]!,
        actor = server.deserializeAttachment() as TableActor;
      const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61_000);
      try {
        await instance.webSocketMessage(server);
        expect(server.readyState).toBe(WebSocket.OPEN);
        expect(actor.socketExpiresAt).toBeGreaterThan(Date.now());
      } finally {
        clock.mockRestore();
      }
    });
    const closed = new Promise<number>((resolve) =>
      socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
    );
    await env.DB.prepare("UPDATE spaces SET visibility='private' WHERE workspace_id=? AND created_by=?")
      .bind(member.workspace.id, member.user.id)
      .run();
    const { flushRealtimeRevocations } = await import("./realtime-access");
    expect(await flushRealtimeRevocations(env, member.workspace.id)).toBe(true);
    expect(await closed).toBe(4403);
  });
  it("expires legacy and fixed-deadline table sockets without extending them on heartbeat", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    for (const legacy of [false, true]) {
      const response = await tableFetch(env, member, pageId, "/socket"),
        socket = response.webSocket!;
      socket.accept();
      const closed = new Promise<number>((resolve) =>
        socket.addEventListener("close", (event) => resolve(event.code), { once: true }),
      );
      await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
        const server = state.getWebSockets().find((candidate) => candidate.readyState === WebSocket.OPEN)!,
          actor = server.deserializeAttachment() as TableActor;
        if (legacy) delete actor.socketExpiresAt;
        else actor.socketExpiresAt = Date.now() - 1;
        server.serializeAttachment(actor);
        await instance.webSocketMessage(server);
      });
      expect(await closed).toBe(4401);
    }
  });
  it("commits canonical forward relations, replays receipts, calculates one hop, and repairs reverse inputs", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "amount", name: "Amount", type: "number" });
    await write(pageId, member, "create_column", { id: "done", name: "Done", type: "checkbox" });
    for (const [id, amount, done] of [
      ["source", 0, false],
      ["a", 2, false],
      ["b", 3, true],
    ] as const)
      await write(pageId, member, "create_row", { id, values: { amount, done } });
    const before = await queryTable(env, member, pageId),
      operationId = crypto.randomUUID();
    const define = {
      operationId,
      expectedRevision: before.revision,
      kind: "define_relation" as const,
      payload: {
        definition: {
          version: 1,
          id: "tasks",
          name: "Tasks",
          targetPageId: pageId,
          multiple: true,
          derived: [
            { id: "count", name: "Count", kind: "rollup", operation: "count" },
            { id: "sum", name: "Total", kind: "rollup", operation: "sum", columnId: "amount" },
            {
              id: "completed",
              name: "Completed",
              kind: "filtered_rows",
              filter: { kind: "condition", columnId: "done", operator: "eq", value: true },
            },
          ],
        },
      },
    };
    expect((await tableCommand(env, member, pageId, define)).projectionPending).toBe(false);
    expect((await tableCommand(env, member, pageId, define)).replayed).toBe(true);
    const current = await queryTable(env, member, pageId);
    await tableCommand(env, member, pageId, {
      operationId: crypto.randomUUID(),
      expectedRevision: current.revision,
      kind: "set_relation",
      payload: { rowId: "source", relationId: "tasks", rowIds: ["b", "a", "a"], revision: 0 },
    });
    const result = await (
      await tableFetch(env, member, pageId, "/relations?rowId=source")
    ).json<{
      cells: Array<{ rowIds: string[] }>;
      targets: Array<{ derived: Array<{ id: string; value?: number; rowIds?: string[]; state: string }> }>;
    }>();
    expect(result.cells[0]!.rowIds).toEqual(["a", "b"]);
    expect(result.targets[0]!.derived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "count", value: 2, state: "current" }),
        expect.objectContaining({ id: "sum", value: 5, state: "current" }),
        expect.objectContaining({ id: "completed", rowIds: ["b"], state: "current" }),
      ]),
    );
    const reverse = await (
      await tableFetch(env, member, pageId, "/relation-backlinks?rowId=a")
    ).json<{ sources: Array<{ rows: Array<{ id: string }> }> }>();
    expect(reverse.sources[0]!.rows.map((row) => row.id)).toEqual(["source"]);
    await env.DB.prepare("UPDATE table_relation_cells SET row_ids_json='[]' WHERE source_page_id=?").bind(pageId).run();
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(false);
    expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
    await write(pageId, member, "delete_row", { rowId: "b" });
    const missing = await (
      await tableFetch(env, member, pageId, "/relations?rowId=source")
    ).json<{ targets: Array<{ derived: Array<{ state: string }> }> }>();
    expect(missing.targets[0]!.derived[0]!.state).toBe("unavailable");
    await write(pageId, member, "delete_column", { columnId: "done" });
    const invalid = await (
      await tableFetch(env, member, pageId, "/relations?rowId=source")
    ).json<{ targets: Array<{ input: unknown; state: string; derived: Array<{ id: string; state: string }> }> }>();
    expect(invalid.targets[0]!.input).not.toBeNull();
    expect(invalid.targets[0]!.state).toBe("current");
    expect(invalid.targets[0]!.derived).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "completed", state: "invalid" }),
        expect.objectContaining({ id: "count", state: "unavailable" }),
      ]),
    );
  });

  it("captures 20,000 linked identities in 20 indexed manifest pages without table-content reads", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const jobId = crypto.randomUUID(),
      target = JSON.stringify({ version: 1, pageId, workspaceId: member.workspace.id, generation: 1, stage: "stop" });
    await env.DB.batch([
      env.DB.prepare("UPDATE pages SET archived_at=1 WHERE id=?").bind(pageId),
      env.DB.prepare(
        "INSERT INTO deletion_jobs(id,workspace_id,root_page_id,created_at,updated_at,next_attempt_at,phase) VALUES(?,?,?,1,1,0,'staging')",
      ).bind(jobId, member.workspace.id, pageId),
      env.DB.prepare("INSERT INTO deletion_job_pages(job_id,page_id,archived_at) VALUES(?,?,1)").bind(jobId, pageId),
      env.DB.prepare("INSERT INTO deletion_targets(job_id,kind,target) VALUES(?,'table_do',?)").bind(jobId, target),
    ]);
    const stub = env.TABLE.getByName(pageId);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.transactionSync(() => {
        for (let index = 0; index < 20_000; index++)
          state.storage.sql.exec(
            "INSERT INTO rows VALUES(?,?,1,NULL,1,NULL,?)",
            `linked-${String(index).padStart(5, "0")}`,
            index,
            `detail-${index}`,
          );
        state.storage.sql.exec("INSERT INTO rows VALUES('unlinked',20001,1,NULL,1,NULL,NULL)");
      });
      expect(
        state.storage.sql
          .exec(
            "EXPLAIN QUERY PLAN SELECT id,detail_page_id FROM rows WHERE detail_page_id IS NOT NULL AND id>? ORDER BY id LIMIT 1001",
            "",
          )
          .toArray()
          .some((row) => String(row.detail).includes("rows_linked")),
      ).toBe(true);
    });
    let after: string | null = null,
      calls = 0;
    const ids: string[] = [];
    do {
      const params = new URLSearchParams({ deletionJob: jobId, generation: "1", stopTarget: target, revision: "1" });
      if (after) params.set("after", after);
      const response = await runInDurableObject(stub, async (instance, state) => {
        const exec = state.storage.sql.exec.bind(state.storage.sql),
          statements: string[] = [];
        const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation((sql, ...binds) => {
          statements.push(sql);
          return exec(sql, ...binds);
        });
        try {
          const result = await instance.fetch(
            new Request(`https://table.internal/deletion-evidence?${params}`, {
              headers: { "x-table-internal": env.BETTER_AUTH_SECRET },
            }),
          );
          expect(statements.every((sql) => !/\b(cells|computed|properties|views|people)\b/.test(sql))).toBe(true);
          return result;
        } finally {
          spy.mockRestore();
        }
      });
      expect(response.status).toBe(200);
      const raw = await response.text();
      expect(new TextEncoder().encode(raw).byteLength).toBeLessThanOrEqual(1_000_000);
      const manifest = JSON.parse(raw);
      expect(manifest).toMatchObject({ pageId, workspaceId: member.workspace.id, generation: 1, revision: 1 });
      expect(manifest.rows).toHaveLength(1000);
      expect(Object.keys(manifest.rows[0])).toEqual(["id", "detailPageId"]);
      ids.push(...manifest.rows.map((row: { id: string }) => row.id));
      after = manifest.nextCursor;
      calls++;
    } while (after);
    expect(calls).toBe(20);
    expect(new Set(ids).size).toBe(20_000);
    await expect(
      tableInternal(
        env,
        pageId,
        `/deletion-evidence?${new URLSearchParams({
          deletionJob: jobId,
          generation: "1",
          stopTarget: target,
          revision: "2",
        })}`,
      ),
    ).rejects.toMatchObject({ code: "table_snapshot_changed" });
  });
  it("permits exact accepted unfinished deletion evidence after eviction without stopping or advancing", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await env.DB.prepare("UPDATE pages SET archived_at=1 WHERE id=?").bind(pageId).run();
    const { jobId } = await acceptPageDeletion(env, member.workspace.id, member.user.id, pageId);
    const { target } = (await env.DB.prepare(
      "SELECT target FROM deletion_targets WHERE job_id=? AND kind='table_do' AND json_extract(target,'$.stage')='stop'",
    )
      .bind(jobId)
      .first<{ target: string }>())!;
    const stub = env.TABLE.getByName(pageId);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO meta VALUES(2,?)",
        JSON.stringify({
          jobId,
          pageId,
          workspaceId: member.workspace.id,
          generation: 1,
          stopped: false,
          purged: false,
        }),
      );
    });
    await evictDurableObject(stub);
    const params = new URLSearchParams({ deletionJob: jobId, generation: "1", stopTarget: target });
    expect(await tableInternal(env, pageId, `/deletion-evidence?${params}`)).toMatchObject({ rows: [], revision: 1 });
    await runInDurableObject(stub, (_instance, state) => {
      expect(
        JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=2").one().value),
      ).toMatchObject({ stopped: false, purged: false });
      expect(
        JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value),
      ).toMatchObject({ revision: 1, projectedRevision: 1 });
    });
    params.set("deletionJob", crypto.randomUUID());
    await expect(tableInternal(env, pageId, `/deletion-evidence?${params}`)).rejects.toMatchObject({ status: 403 });
  });
  it("replays exact purged-row proof after eviction and rejects unknown generations or changed archive ownership", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const source = (await env.DB.prepare("SELECT space_id FROM pages WHERE id=?")
        .bind(pageId)
        .first<{ space_id: string }>())!,
      detailPageId = `proof-detail-${crypto.randomUUID()}`,
      jobId = crypto.randomUUID(),
      purgeJobId = crypto.randomUUID(),
      leaseUntil = Date.now() + 900_000,
      rowId = "purged-proof-row",
      target = JSON.stringify({ tableId: pageId, rowId, detailPageId, generation: 1, preservedField: "exact" });
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,created_at,updated_at,archived_at,archive_operation_id) VALUES(?,?,?,'document','a1','Detail',?,1,1,2,'detail-archive')",
      ).bind(detailPageId, member.workspace.id, source.space_id, member.user.id),
      env.DB.prepare(
        "INSERT INTO deletion_jobs(id,workspace_id,root_page_id,created_at,updated_at,next_attempt_at,phase) VALUES(?,?,?,1,1,?,'rows')",
      ).bind(jobId, member.workspace.id, detailPageId, leaseUntil),
      env.DB.prepare(
        "INSERT INTO deletion_job_pages(job_id,page_id,archived_at,archive_operation_id) VALUES(?,?,2,'detail-archive')",
      ).bind(jobId, detailPageId),
      env.DB.prepare("INSERT INTO deletion_targets(job_id,kind,target) VALUES(?,'table_row',?)").bind(jobId, target),
      env.DB.prepare("INSERT INTO table_projection_context VALUES(?,1)").bind(pageId),
      env.DB.prepare("DELETE FROM pages WHERE id=?").bind(pageId),
      env.DB.prepare("DELETE FROM table_projection_context WHERE page_id=?").bind(pageId),
    ]);
    const stub = env.TABLE.getByName(pageId),
      tombstone = {
        jobId: purgeJobId,
        pageId,
        workspaceId: member.workspace.id,
        generation: 1,
        stopped: true,
        purged: true,
      };
    const setTombstone = async (generation: number | null) => {
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec("DELETE FROM meta");
        state.storage.sql.exec("INSERT INTO meta VALUES(2,?)", JSON.stringify({ ...tombstone, generation }));
      });
      await evictDurableObject(stub);
    };
    const body = {
      jobId,
      pageId,
      workspaceId: member.workspace.id,
      generation: 1,
      rowId,
      detailPageId,
      target,
      leaseUntil,
    };
    await setTombstone(1);
    const proof = await tableInternal(env, pageId, "/row-deletion-proof", body);
    expect(proof).toEqual({
      purged: true,
      pageId,
      workspaceId: member.workspace.id,
      generation: 1,
      purgeJobId,
      archivedAt: 2,
      archiveOperationId: "detail-archive",
    });
    await evictDurableObject(stub);
    expect(await tableInternal(env, pageId, "/row-deletion-proof", body)).toEqual(proof);
    await expect(tableInternal(env, pageId, "/row-deletion-proof", { ...body, generation: 2 })).rejects.toMatchObject({
      code: "table_generation_conflict",
    });
    await expect(
      tableInternal(env, pageId, "/row-deletion-proof", { ...body, leaseUntil: leaseUntil + 1 }),
    ).rejects.toMatchObject({ code: "deletion_pending" });
    await expect(
      tableInternal(env, pageId, "/row-deletion-proof", { ...body, target: `${target} ` }),
    ).rejects.toMatchObject({ code: "deletion_pending" });
    await env.DB.prepare("UPDATE pages SET archive_operation_id='new-archive' WHERE id=?").bind(detailPageId).run();
    await expect(tableInternal(env, pageId, "/row-deletion-proof", body)).rejects.toMatchObject({
      status: 403,
      code: "table_forbidden",
    });
    await env.DB.prepare("UPDATE pages SET archive_operation_id='detail-archive' WHERE id=?").bind(detailPageId).run();
    await setTombstone(null);
    await expect(tableInternal(env, pageId, "/row-deletion-proof", body)).rejects.toMatchObject({
      status: 503,
      code: "table_deletion_proof_unavailable",
    });
    await setTombstone(1);
    expect(await tableInternal(env, pageId, "/row-deletion-proof", body)).toEqual(proof);
    await env.DB.prepare(
      "INSERT INTO pages(id,workspace_id,space_id,kind,position,title,created_by,created_at,updated_at) VALUES(?,?,?,'table','a2','New table',?,1,1)",
    )
      .bind(pageId, member.workspace.id, source.space_id, member.user.id)
      .run();
    await expect(tableInternal(env, pageId, "/row-deletion-proof", body)).rejects.toMatchObject({
      code: "table_generation_conflict",
    });
  });
  it("preserves dependencies when a bulk updates old cells before adding new properties", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
    const row = await write(pageId, member, "create_row", { values: { old: "Before" } });
    const result = await write(pageId, member, "bulk", {
      commands: [
        { kind: "update_cells", payload: { rowId: row.result.rowId, values: { old: "After" } } },
        { kind: "create_column", payload: { id: "new", name: "New", type: "text" } },
        { kind: "update_cells", payload: { rowId: row.result.rowId, values: { new: "New value" } } },
      ],
    });
    expect(result.projectionPending).toBe(false);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it("recovers an already compacted unfinished event across chunks without replaying completed effects", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
    const row = await write(pageId, member, "create_row", { values: { old: "Before" } });
    await env.DB.prepare(
      "CREATE TRIGGER legacy_projection_failure BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "bulk", {
        commands: [
          { kind: "update_cells", payload: { rowId: row.result.rowId, values: { old: "After" } } },
          { kind: "create_column", payload: { id: "new", name: "New", type: "text" } },
          { kind: "update_cells", payload: { rowId: row.result.rowId, values: { new: "New value" } } },
        ],
      });
      expect(pending.projectionPending).toBe(true);
      const stub = env.TABLE.getByName(pageId);
      await runInDurableObject(stub, async (_instance, state) => {
        await state.storage.deleteAlarm();
        const statements = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position>=0 ORDER BY position",
            pending.revision,
          )
          .toArray()
          .flatMap((step) => JSON.parse(step.value) as ProjectionStatement[]);
        const cells = statements.filter((statement) => statement.sql.startsWith("INSERT INTO table_cells("));
        const parents = statements.filter((statement) => /^INSERT INTO table_(rows|columns)\(/.test(statement.sql));
        const remaining = statements.filter((statement) => !cells.includes(statement) && !parents.includes(statement));
        const completed = { sql: "UPDATE pages SET title=title||' completed' WHERE id=?", binds: [pageId] };
        await env.DB.prepare(completed.sql)
          .bind(...completed.binds)
          .run();
        state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=?", pending.revision);
        for (const [position, step] of [[completed], cells, parents, remaining].entries())
          state.storage.sql.exec(
            "INSERT INTO projection_steps VALUES(?,?,?)",
            pending.revision,
            position,
            JSON.stringify(step),
          );
        state.storage.sql.exec("UPDATE events SET value='[]',next_step=1 WHERE revision=?", pending.revision);
      });
      await env.DB.prepare("DROP TRIGGER legacy_projection_failure").run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect(await env.DB.prepare("SELECT title FROM pages WHERE id=?").bind(pageId).first()).toEqual({
        title: "Tasks completed",
      });
      expect((await queryTable(env, member, pageId)).rows[0]?.cells).toMatchObject({ old: "After", new: "New value" });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS legacy_projection_failure").run();
    }
  });
  it("drains historical missing option and column parents before later impure effects", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "choice", name: "Original", type: "select" });
    await write(pageId, member, "add_option", { columnId: "choice", id: "original-option", label: "Original label" });
    await write(pageId, member, "create_row", { id: "row-a" });
    await env.DB.prepare(
      "CREATE TRIGGER hold_parent_recovery BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "update_cells", {
        rowId: "row-a",
        values: { choice: "original-option" },
      });
      expect(pending.projectionPending).toBe(true);
      const later = await write(pageId, member, "delete_column", { columnId: "choice" });
      await addEffect(pageId, later.revision);
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_columns WHERE id='choice' AND page_id=?", binds: [pageId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_parent_recovery").run();
      await env.DB.prepare("CREATE TABLE historical_recovery_log(value TEXT)").run();
      await env.DB.prepare(
        "CREATE TRIGGER check_historical_option AFTER INSERT ON table_cells WHEN NEW.select_value='original-option' BEGIN INSERT INTO historical_recovery_log(value) SELECT o.label||':'||c.name FROM table_select_options o JOIN table_columns c ON c.id=o.column_id WHERE o.id=NEW.select_value; END",
      ).run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect((await queryTable(env, member, pageId)).columns).toEqual([]);
      expect((await env.DB.prepare("SELECT value FROM historical_recovery_log").all()).results).toEqual([
        { value: "Original label:Original" },
      ]);
      expect(await env.DB.prepare("SELECT title FROM pages WHERE id=?").bind(pageId).first()).toEqual({
        title: "Tasks effect",
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_parent_recovery").run();
      await env.DB.prepare("DROP TRIGGER IF EXISTS check_historical_option").run();
      await env.DB.prepare("DROP TABLE IF EXISTS historical_recovery_log").run();
    }
  });
  it("materializes a legacy all-pure suffix and completes publication after a lost D1 response", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { old: "Before" } });
    await env.DB.prepare(
      "CREATE TRIGGER hold_pure_suffix BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      const pending = await write(pageId, member, "update_cells", { rowId: "row-a", values: { old: "After" } });
      const later = await write(pageId, member, "delete_column", { columnId: "old" });
      await runInDurableObject(stub, (_instance, state) => {
        state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=? AND position<0", pending.revision);
        state.storage.sql.exec("UPDATE events SET value='[]' WHERE revision=?", pending.revision);
      });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_columns WHERE id='old' AND page_id=?", binds: [pageId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_pure_suffix").run();
      await runInDurableObject(stub, async (instance, state) => {
        const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
        const original = internal.env;
        let lost = false;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "batch")
                return async (statements: D1PreparedStatement[]) => {
                  const result = await target.batch(statements);
                  const meta = JSON.parse(
                    state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value,
                  );
                  if (
                    !lost &&
                    meta.repairIntent?.phase === "publish" &&
                    (await tableRegistryForTest(pageId))?.state === "do"
                  ) {
                    lost = true;
                    throw new Error("lost_successful_publication_response");
                  }
                  return result;
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          expect(await internal.resumeRepair()).toEqual({ pending: true });
          expect(await internal.resumeRepair()).toEqual({ pending: true });
          await expect(internal.resumeRepair()).rejects.toThrow("lost_successful_publication_response");
          const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value);
          expect(meta).toMatchObject({
            projectedRevision: pending.revision - 1,
            repairIntent: { version: 4, pureFrom: pending.revision, phase: "publish", revision: later.revision },
          });
          expect(
            state.storage.sql
              .exec("SELECT count(*) count FROM projection_steps WHERE revision>?", meta.projectedRevision)
              .one(),
          ).toMatchObject({ count: expect.any(Number) });
        } finally {
          internal.env = original;
        }
      });
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do", projected_revision: later.revision });
      await evictDurableObject(stub);
      expect(await advanceTableAlarm(stub)).toBe(true);
      await finishAlarmRepair(pageId);
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.storage.sql.exec("SELECT count(*) count FROM projection_steps").one()).toEqual({ count: 0 });
        expect(
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value).repairIntent,
        ).toBeUndefined();
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_pure_suffix").run();
    }
  });
  it.each([
    "legacy",
    "guarded insert",
    "null packet",
    "null record",
    "wrong bind",
    "inconsistent fragments",
    "missing chunk",
  ])("blocks unrecoverable mixed artifacts with %s evidence and permits an explicit owner retry", async (evidence) => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { old: "Before" } });
    await env.DB.prepare(
      "CREATE TRIGGER hold_mixed_suffix BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      const pending = await write(pageId, member, "update_cells", { rowId: "row-a", values: { old: "After" } });
      const later = await write(pageId, member, "save_view", { id: "grid", name: "Grid" });
      if (evidence !== "guarded insert") await addEffect(pageId, later.revision);
      await runInDurableObject(stub, (_instance, state) => {
        const chunk = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position=-1",
            pending.revision,
          )
          .one();
        if (evidence === "legacy" || evidence === "guarded insert") {
          state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=? AND position<0", pending.revision);
          state.storage.sql.exec("UPDATE events SET value='[]' WHERE revision=?", pending.revision);
          if (evidence === "guarded insert") {
            const step = state.storage.sql
              .exec<{ value: string }>(
                "SELECT value FROM projection_steps WHERE revision=? AND position=0",
                pending.revision,
              )
              .one();
            const statements = JSON.parse(step.value) as ProjectionStatement[];
            const cell = statements.find((statement) => statement.sql.startsWith("INSERT INTO table_cells("))!;
            cell.sql = cell.sql.replace(
              "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
              "SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM pages WHERE id=?)",
            );
            cell.binds.push(pageId);
            state.storage.sql.exec(
              "UPDATE projection_steps SET value=? WHERE revision=? AND position=0",
              JSON.stringify(statements),
              pending.revision,
            );
          }
        } else if (evidence === "missing chunk") {
          state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=? AND position=-1", pending.revision);
        } else if (evidence === "inconsistent fragments") {
          const record = JSON.stringify(JSON.parse(chunk.value).records[0]);
          state.storage.sql.exec(
            "UPDATE projection_steps SET value=? WHERE revision=? AND position=-1",
            JSON.stringify({ entry: 0, part: 0, parts: 3, data: record.slice(0, 20) }),
            pending.revision,
          );
          state.storage.sql.exec(
            "INSERT INTO projection_steps VALUES(?,-2,?)",
            pending.revision,
            JSON.stringify({ entry: 0, part: 1, parts: 2, data: record.slice(20) }),
          );
          state.storage.sql.exec(
            "UPDATE events SET value=? WHERE revision=?",
            JSON.stringify({ projectionFormat: 2, prerequisiteFormat: 1, prerequisiteChunks: 2 }),
            pending.revision,
          );
        } else {
          const packet = JSON.parse(chunk.value);
          if (evidence === "wrong bind") packet.records[0].binds[2] = "not-a-number";
          state.storage.sql.exec(
            "UPDATE projection_steps SET value=? WHERE revision=? AND position=-1",
            evidence === "null packet"
              ? "null"
              : evidence === "null record"
                ? '{"records":[null]}'
                : JSON.stringify(packet),
            pending.revision,
          );
        }
      });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_columns WHERE id='old' AND page_id=?", binds: [pageId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_mixed_suffix").run();
      await expect(repairTableProjection(env, member, pageId)).rejects.toMatchObject({
        code: "table_projection_blocked",
      });
      await runInDurableObject(stub, (_instance, state) => {
        expect(
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value).repairIntent,
        ).toMatchObject({ phase: "blocked", blocked: { resumePhase: "drain" } });
      });
      expect((await repairRefreshState(stub)).repair).toBeNull();
      await changeProjection(pageId, [
        {
          sql: "INSERT INTO table_columns(id,page_id,name,type,position,config_json,property_revision,property_generation,name_key) VALUES('old',?,'Old','text',0,?,1,1,'old')",
          binds: [pageId, JSON.stringify({ version: 1 })],
        },
      ]);
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect(await env.DB.prepare("SELECT title FROM pages WHERE id=?").bind(pageId).first()).toEqual({
        title: evidence === "guarded insert" ? "Tasks" : "Tasks effect",
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_mixed_suffix").run();
    }
  });
  it("preserves task detail links during an interrupted rebuild and keeps successful continuations at one second", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const task = await mutateTask(env, member, pageId, null, {
      operationId: crypto.randomUUID(),
      expectedRevision: 1,
      title: "Task",
    });
    await env.DB.prepare(
      "CREATE TRIGGER hold_link_repair BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      await requestRepairTableProjection(env, member, pageId);
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({ status: 500 });
      expect(
        await env.DB.prepare("SELECT page_id FROM table_row_pages WHERE row_id=?").bind(task.rowId).first(),
      ).toEqual({ page_id: task.detailPageId });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_link_repair").run();
    }
    expect(await advanceTableAlarm(env.TABLE.getByName(pageId))).toBe(true);
    await finishAlarmRepair(pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);

    const next = await fixture();
    await enableTableAuthority(env, next.member, next.pageId);
    await writeRows(
      next.pageId,
      next.member,
      Array.from({ length: 205 }, (_v, index) => ({
        kind: "create_row",
        payload: { id: `continuation-${index.toString().padStart(3, "0")}` },
      })),
    );
    const now = Date.now() + 24 * 60 * 60 * 1000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      await expect(requestRepairTableProjection(env, next.member, next.pageId)).resolves.toMatchObject({
        repair: { state: "pending" },
        verification: null,
      });
      expect(await advanceTableAlarm(env.TABLE.getByName(next.pageId))).toBe(true);
      await runInDurableObject(env.TABLE.getByName(next.pageId), async (_instance, state) => {
        expect(await state.storage.getAlarm()).toBe(now + 2001);
      });
      expect(await advanceTableAlarm(env.TABLE.getByName(next.pageId))).toBe(true);
      await finishAlarmRepair(next.pageId);
      expect((await verifyTableProjection(env, next.pageId)).projectionMatches).toBe(true);
    } finally {
      clock.mockRestore();
    }
  });
  it("batches computed refresh deletes and stores aggregated byte-bounded prerequisite chunks", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "value", name: "Value", type: "number" });
    await writeRows(
      pageId,
      member,
      Array.from({ length: 205 }, (_v, index) => ({
        kind: "create_row",
        payload: { id: `computed-${index}`, values: { value: index } },
      })),
    );
    await env.DB.prepare(
      "CREATE TRIGGER hold_computed_batch BEFORE INSERT ON table_computed_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "create_column", {
        id: "formula",
        name: "Formula",
        type: "formula",
        source: 'prop("Value") * 2',
      });
      expect(pending.projectionPending).toBe(true);
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const positives = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position>=0",
            pending.revision,
          )
          .toArray()
          .flatMap((step) => JSON.parse(step.value) as ProjectionStatement[]);
        const deletes = positives.filter((statement) => statement.sql.startsWith("DELETE FROM table_computed_cells"));
        expect(deletes).toHaveLength(3);
        expect(deletes.every((statement) => statement.binds[1] === pageId)).toBe(true);
        const chunks = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position<0",
            pending.revision,
          )
          .toArray();
        expect(chunks).toHaveLength(1);
        expect(JSON.parse(chunks[0]!.value).records).toHaveLength(205);
        expect(new TextEncoder().encode(chunks[0]!.value).byteLength).toBeLessThanOrEqual(1000000);
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_computed_batch").run();
    }
    expect(await advanceTableAlarm(env.TABLE.getByName(pageId))).toBe(true);
    await finishAlarmRepair(pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it("does not resurrect a cancelled publication from a dependent event's preimage", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await env.DB.prepare(
      "CREATE TRIGGER delay_publication_guard BEFORE INSERT ON table_publication_guards WHEN NEW.ok=0 BEGIN SELECT RAISE(ABORT,'temporary_guard_failure'); END",
    ).run();
    try {
      const created = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "create_row",
          operationId: "cancelled-create",
          payload: { id: "cancelled-row", values: { title: "Created" } },
        },
        {
          effects: [{ sql: "INSERT INTO table_publication_guards(page_id,ok) VALUES(?,0)", binds: [pageId] }],
          cancelRowOnPublicationFailure: "cancelled-row",
        },
      );
      expect(created.projectionPending).toBe(true);
      const pending = await write(pageId, member, "update_cells", {
        rowId: "cancelled-row",
        values: { title: "Dependent" },
      });
      await addEffect(pageId, pending.revision);
      await env.DB.prepare("DROP TRIGGER delay_publication_guard").run();
      await expect(repairTableProjection(env, member, pageId)).rejects.toMatchObject({
        code: "table_projection_blocked",
      });
      expect(await env.DB.prepare("SELECT id FROM table_rows WHERE id='cancelled-row'").first()).toBeNull();
      expect((await queryTable(env, member, pageId)).rows).toEqual([]);
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const receipt = JSON.parse(
          state.storage.sql
            .exec<{ result: string }>("SELECT result FROM receipts WHERE operation_id='cancelled-create'")
            .one().result,
        );
        expect(receipt.result.publicationFailed).toBe(true);
        expect(
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value).repairIntent
            .blocked.reason,
        ).toBe("Publication denied this row.");
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS delay_publication_guard").run();
    }
  });
  it("uses fresh alarm metadata after an interleaved command during the registry read", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await env.DB.prepare("UPDATE table_authority SET state='repairing' WHERE page_id=?").bind(pageId).run();
    await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
      const internal = instance as unknown as {
        env: Env;
        alarm(): Promise<void>;
        command(
          actor: TableActor,
          command: { kind: "create_row"; operationId: string; payload: Record<string, unknown> },
          hash: string,
        ): unknown;
      };
      const original = internal.env;
      let interleaved = false;
      internal.env = {
        ...original,
        DB: new Proxy(original.DB, {
          get(target, property) {
            if (property === "prepare")
              return (sql: string) => {
                const prepared = target.prepare(sql);
                if (sql !== "SELECT generation,state FROM table_authority WHERE page_id=?") return prepared;
                return new Proxy(prepared, {
                  get(statement, method) {
                    if (method === "bind")
                      return (...binds: unknown[]) => {
                        const bound = statement.bind(...binds);
                        return new Proxy(bound, {
                          get(result, action) {
                            if (action === "first")
                              return async () => {
                                const registry = await result.first();
                                if (!interleaved) {
                                  interleaved = true;
                                  internal.command(
                                    {
                                      pageId,
                                      workspaceId: member.workspace.id,
                                      userId: member.user.id,
                                      generation: 1,
                                      expiresAt: Date.now() + 60000,
                                    },
                                    {
                                      kind: "create_row",
                                      operationId: "interleaved-row",
                                      payload: { id: "interleaved-row" },
                                    },
                                    "test-hash",
                                  );
                                }
                                return registry;
                              };
                            const value = Reflect.get(result, action);
                            return typeof value === "function" ? value.bind(result) : value;
                          },
                        });
                      };
                    const value = Reflect.get(statement, method);
                    return typeof value === "function" ? value.bind(statement) : value;
                  },
                });
              };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      };
      try {
        state.storage.sql.exec("DELETE FROM alarm_deadlines");
        await state.storage.setAlarm(Date.now() - 1);
        await internal.alarm();
        const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value);
        expect(meta).toMatchObject({ revision: 2, projectedRevision: 2 });
        expect(meta.repairIntent).toMatchObject({ phase: "rows" });
      } finally {
        internal.env = original;
      }
    });
    await finishAlarmRepair(pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    expect((await queryTable(env, member, pageId)).rows.map((row) => row.id)).toEqual(["interleaved-row"]);
  });
  it("keeps bounded link reconciliation atomic under byte pressure and checkpoints only complete row work", async () => {
    const { pageId, member } = await fixture();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,type,position) VALUES('large-a',?,'A','text',0),('large-b',?,'B','text',1)",
      ).bind(pageId, pageId),
      env.DB.prepare(
        "WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<79) INSERT INTO pages(id,workspace_id,space_id,parent_id,kind,position,title,created_by,updated_by,created_at,updated_at) SELECT list.id||'-'||variant.name||'-'||printf('%03d',n.value),list.workspace_id,list.space_id,list.id,'document',printf('a%03d',n.value),variant.name,?,?,1,1 FROM n CROSS JOIN (SELECT 'desired' name UNION ALL SELECT 'old') variant JOIN pages list ON list.id=?",
      ).bind(member.user.id, member.user.id, pageId),
      env.DB.prepare(
        "WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<79) INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) SELECT printf('repair-row%03d',value),?,value,?,1,1 FROM n",
      ).bind(pageId, member.user.id),
      env.DB.prepare(
        "INSERT INTO table_row_pages(row_id,page_id,created_at) SELECT id,?||'-desired-'||substr(id,-3),1 FROM table_rows WHERE page_id=?",
      ).bind(pageId, pageId),
      env.DB.prepare(
        "INSERT INTO table_cells(row_id,column_id,text_value,json_value,updated_at) SELECT row.id,col.id,printf('%08000d',0),json_quote(printf('%08000d',0)),1 FROM table_rows row JOIN table_columns col ON col.page_id=row.page_id WHERE row.page_id=?",
      ).bind(pageId),
    ]);
    await enableTableAuthority(env, member, pageId);
    await changeProjection(pageId, [
      {
        sql: "UPDATE table_row_pages SET page_id=?||'-old-'||substr(row_id,-3) WHERE row_id IN (SELECT id FROM table_rows WHERE page_id=?)",
        binds: [pageId, pageId],
      },
    ]);
    await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
      const internal = instance as unknown as {
        rowProjection(...args: unknown[]): ProjectionStatement[];
        rowRevision(id: string): number;
        repairRowsStatements(rows: unknown[]): Promise<ProjectionStatement[][]>;
      };
      const projection = internal.rowProjection,
        revision = internal.rowRevision;
      let projections = 0,
        revisions = 0;
      internal.rowProjection = (...args) => {
        projections++;
        return projection.apply(internal, args);
      };
      internal.rowRevision = (rowId) => {
        revisions++;
        return revision.call(internal, rowId);
      };
      try {
        const batches = await internal.repairRowsStatements(
          state.storage.sql.exec("SELECT * FROM rows ORDER BY id").toArray(),
        );
        const links = batches.filter((batch) =>
          batch.some((statement) => /^(?:DELETE FROM|INSERT INTO) table_row_pages/.test(statement.sql)),
        );
        expect(links).toHaveLength(1);
        expect(links[0]!.at(0)!.sql).toContain("INSERT OR REPLACE INTO table_publication_guards");
        expect(links[0]!.at(-1)!.sql).toContain("INSERT OR REPLACE INTO table_publication_guards");
        expect(batches.length).toBeGreaterThan(3);
        expect(projections).toBe(80);
        expect(revisions).toBe(80);
      } finally {
        internal.rowProjection = projection;
        internal.rowRevision = revision;
      }
    });
    await env.DB.prepare(
      "CREATE TRIGGER fail_link_transaction BEFORE INSERT ON table_row_pages BEGIN SELECT RAISE(ABORT,'temporary_link_failure'); END",
    ).run();
    try {
      await requestRepairTableProjection(env, member, pageId);
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({ status: 500 });
      expect(
        await env.DB.prepare("SELECT count(*) count FROM table_row_pages WHERE instr(page_id,?)=1")
          .bind(`${pageId}-old-`)
          .first(),
      ).toEqual({ count: 80 });
      await env.DB.prepare("DROP TRIGGER fail_link_transaction").run();
      await env.DB.prepare(
        "CREATE TRIGGER fail_late_cells BEFORE INSERT ON table_cells WHEN NEW.row_id='repair-row079' BEGIN SELECT RAISE(ABORT,'temporary_late_cell_failure'); END",
      ).run();
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({ status: 500 });
      expect(
        await env.DB.prepare("SELECT count(*) count FROM table_row_pages WHERE instr(page_id,?)=1")
          .bind(`${pageId}-desired-`)
          .first(),
      ).toEqual({ count: 80 });
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const intent = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        ).repairIntent;
        expect(intent).toMatchObject({ phase: "rows" });
        expect(intent.rowCursor).toBeUndefined();
      });
      await env.DB.prepare("DROP TRIGGER fail_late_cells").run();
      await finishAlarmRepair(pageId);
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_link_transaction").run();
      await env.DB.prepare("DROP TRIGGER IF EXISTS fail_late_cells").run();
    }
  });
  it.each(["row", "option", "detail"])(
    "retains foreign %s ownership when it changes between repair reads and writes",
    async (kind) => {
      const { pageId, member } = await fixture(kind === "detail");
      const foreign = await fixture();
      await enableTableAuthority(env, member, pageId);
      let rowId = "owned-row",
        detailPageId: string | null = null;
      if (kind === "detail") {
        const task = await mutateTask(env, member, pageId, null, {
          operationId: "ownership-task",
          expectedRevision: 1,
          title: "Owned task",
        });
        rowId = task.rowId;
        detailPageId = task.detailPageId;
      } else {
        await write(pageId, member, "create_column", { id: "owned-column", name: "Owned", type: "select" });
        await write(pageId, member, "add_option", {
          columnId: "owned-column",
          id: "owned-option",
          label: "Owned label",
        });
        await write(pageId, member, "create_row", { id: rowId, values: { "owned-column": "owned-option" } });
      }
      await env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,type,position) VALUES('foreign-column',?,'Foreign','select',0)",
      )
        .bind(foreign.pageId)
        .run();
      const stub = env.TABLE.getByName(pageId);
      await runInDurableObject(stub, async (instance, state) => {
        const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
        const original = internal.env;
        let moved = false;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "batch")
                return async (statements: D1PreparedStatement[]) => {
                  const phase = JSON.parse(
                    state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
                  ).repairIntent?.phase;
                  if (!moved && (kind === "option" || phase === "rows")) {
                    moved = true;
                    if (kind === "option")
                      await changeProjection(pageId, [
                        {
                          sql: "UPDATE table_select_options SET column_id='foreign-column',label='Foreign label' WHERE id='owned-option'",
                          binds: [],
                        },
                      ]);
                    else if (kind === "row")
                      await changeProjection(pageId, [
                        { sql: "DELETE FROM table_id_claims WHERE kind='row' AND id=?", binds: [rowId] },
                        { sql: "UPDATE table_rows SET page_id=? WHERE id=?", binds: [foreign.pageId, rowId] },
                      ]);
                    else
                      await original.DB.prepare("UPDATE pages SET workspace_id=? WHERE id=?")
                        .bind(foreign.member.workspace.id, detailPageId)
                        .run();
                  }
                  return target.batch(statements);
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          const first = kind === "option" ? null : await internal.resumeRepair();
          expect(first).toEqual(kind === "option" ? null : { pending: true });
          await expect(internal.resumeRepair()).rejects.toMatchObject({ code: "table_projection_blocked" });
        } finally {
          internal.env = original;
        }
      });
      const actual =
        kind === "row"
          ? await env.DB.prepare("SELECT page_id FROM table_rows WHERE id=?").bind(rowId).first()
          : kind === "option"
            ? await env.DB.prepare("SELECT column_id,label FROM table_select_options WHERE id='owned-option'").first()
            : await env.DB.prepare("SELECT workspace_id FROM pages WHERE id=?").bind(detailPageId).first();
      const expected =
        kind === "row"
          ? { page_id: foreign.pageId }
          : kind === "option"
            ? { column_id: "foreign-column", label: "Foreign label" }
            : { workspace_id: foreign.member.workspace.id };
      expect(actual).toEqual(expected);
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "repairing", generation: 1 });
    },
  );
  it("recovers newly created parents from steps completed earlier in the same drain", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "new-column", name: "New", type: "select" });
    await env.DB.prepare(
      "CREATE TRIGGER hold_new_parents BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      const pending = await write(pageId, member, "bulk", {
        commands: [
          { kind: "add_option", payload: { columnId: "new-column", id: "new-option", label: "New option" } },
          { kind: "create_row", payload: { id: "new-row", values: { "new-column": "new-option" } } },
        ],
      });
      await runInDurableObject(stub, (_instance, state) => {
        const statements = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position>=0 ORDER BY position",
            pending.revision,
          )
          .toArray()
          .flatMap((step) => JSON.parse(step.value) as ProjectionStatement[]);
        const parents = statements.filter((statement) =>
          /^INSERT INTO table_(columns|select_options|rows)\(/.test(statement.sql),
        );
        const remaining = statements.filter((statement) => !parents.includes(statement));
        state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=? AND position>=0", pending.revision);
        state.storage.sql.exec("INSERT INTO projection_steps VALUES(?,0,?)", pending.revision, JSON.stringify(parents));
        state.storage.sql.exec(
          "INSERT INTO projection_steps VALUES(?,1,?)",
          pending.revision,
          JSON.stringify(remaining),
        );
      });
      await env.DB.prepare("DROP TRIGGER hold_new_parents").run();
      await runInDurableObject(stub, async (instance) => {
        const internal = instance as unknown as { env: Env; project(recover: boolean): Promise<void> };
        const original = internal.env;
        let lost = false;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "batch")
                return async (statements: D1PreparedStatement[]) => {
                  const result = await target.batch(statements);
                  if (!lost) {
                    lost = true;
                    await changeProjection(pageId, [
                      { sql: "DELETE FROM table_columns WHERE id='new-column' AND page_id=?", binds: [pageId] },
                      { sql: "DELETE FROM table_rows WHERE id='new-row' AND page_id=?", binds: [pageId] },
                    ]);
                  }
                  return result;
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          await internal.project(true);
        } finally {
          internal.env = original;
        }
      });
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
      expect((await queryTable(env, member, pageId)).rows[0]?.cells["new-column"]).toBe("new-option");
      expect((await queryTable(env, member, pageId)).columns[0]?.revision).toBe(2);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_new_parents").run();
    }
  });
  it("fragments an oversized Unicode preimage below the byte limit and reconstructs it exactly", async () => {
    const { pageId, member } = await fixture();
    const note = "雪".repeat(350000);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,type,position,config_json) VALUES('large-column',?,'Large','text',0,?)",
      ).bind(pageId, JSON.stringify({ version: 1, note })),
      env.DB.prepare(
        "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) VALUES('large-row',?,0,?,1,1)",
      ).bind(pageId, member.user.id),
    ]);
    await enableTableAuthority(env, member, pageId);
    await env.DB.prepare(
      "CREATE TRIGGER hold_large_preimage BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "update_cells", {
        rowId: "large-row",
        values: { "large-column": "After" },
      });
      expect(pending.projectionPending).toBe(true);
      await addEffect(pageId, pending.revision);
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const chunks = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position<0 ORDER BY position DESC",
            pending.revision,
          )
          .toArray();
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.every((chunk) => new TextEncoder().encode(chunk.value).byteLength <= 1000000)).toBe(true);
        const fragments = chunks
          .map((chunk) => JSON.parse(chunk.value))
          .filter((chunk) => typeof chunk.data === "string");
        const column = JSON.parse(fragments.map((chunk) => chunk.data).join(""));
        expect(JSON.parse(column.binds[column.columns.indexOf("config_json")]).note).toBe(note);
      });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_columns WHERE id='large-column' AND page_id=?", binds: [pageId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_large_preimage").run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect((await queryTable(env, member, pageId)).rows[0]?.cells["large-column"]).toBe("After");
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_large_preimage").run();
    }
  });
  it("resumes a blocked pure rebuild without replaying completed bookkeeping", async () => {
    const { pageId, member } = await fixture();
    const foreign = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { old: "Before" } });
    await env.DB.prepare(
      "CREATE TRIGGER hold_pure_bookkeeping BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "update_cells", { rowId: "row-a", values: { old: "After" } });
      await write(pageId, member, "delete_column", { columnId: "old" });
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=? AND position<0", pending.revision);
        state.storage.sql.exec("UPDATE events SET value='[]' WHERE revision=?", pending.revision);
      });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_columns WHERE id='old' AND page_id=?", binds: [pageId] },
        { sql: "UPDATE table_rows SET page_id=? WHERE id='row-a'", binds: [foreign.pageId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_pure_bookkeeping").run();
      await env.DB.prepare("CREATE TABLE repair_bookkeeping_calls(value INTEGER)").run();
      await env.DB.prepare("INSERT INTO repair_bookkeeping_calls VALUES(0)").run();
      await env.DB.prepare(
        `CREATE TRIGGER count_pure_bookkeeping AFTER UPDATE OF updated_at ON pages WHEN NEW.id='${pageId}' BEGIN UPDATE repair_bookkeeping_calls SET value=value+1; END`,
      ).run();
      await expect(repairTableProjection(env, member, pageId)).rejects.toMatchObject({
        code: "table_projection_blocked",
      });
      const count = await env.DB.prepare("SELECT value FROM repair_bookkeeping_calls").first();
      expect(count).toEqual({ value: 2 });
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const intent = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value,
        ).repairIntent;
        expect(intent).toMatchObject({
          phase: "blocked",
          pureFrom: expect.any(Number),
          generation: 1,
          blocked: { resumePhase: "rows" },
        });
        expect(intent.bookkeeping).toBeDefined();
      });
      await env.DB.prepare("DELETE FROM table_rows WHERE id='row-a' AND page_id=?").bind(foreign.pageId).run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect(await env.DB.prepare("SELECT value FROM repair_bookkeeping_calls").first()).toEqual(count);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_pure_bookkeeping").run();
      await env.DB.prepare("DROP TRIGGER IF EXISTS count_pure_bookkeeping").run();
      await env.DB.prepare("DROP TABLE IF EXISTS repair_bookkeeping_calls").run();
    }
  });
  it("rebuilds pending row deletions and invalidates a publication before recreating a row", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { old: "Before" } });
    await write(pageId, member, "create_row", { id: "row-b", values: { old: "Gone" } });
    await write(pageId, member, "create_row", { id: "row-c", values: { old: "Deleted" } });
    const relation = (kind: "define_relation" | "set_relation", payload: Record<string, unknown>) =>
      queryTable(env, member, pageId).then(({ revision }) =>
        tableCommand(env, member, pageId, {
          operationId: crypto.randomUUID(),
          expectedRevision: revision,
          kind,
          payload,
        }),
      );
    await relation("define_relation", {
      definition: { version: 1, id: "related", name: "Related", targetPageId: pageId, multiple: true },
    });
    for (const [rowId, target] of [
      ["row-a", "row-b"],
      ["row-b", "row-a"],
      ["row-c", "row-a"],
    ])
      await relation("set_relation", { relationId: "related", rowId, rowIds: [target], revision: 0 });
    const relationRows = async () =>
      (
        await env.DB.prepare("SELECT row_id FROM table_relation_cells WHERE source_page_id=? ORDER BY row_id")
          .bind(pageId)
          .all<{ row_id: string }>()
      ).results.map((row) => row.row_id);
    expect(await relationRows()).toEqual(["row-a", "row-b", "row-c"]);
    await env.DB.prepare(
      "CREATE TRIGGER hold_pure_row_delete BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "update_cells", { rowId: "row-a", values: { old: "After" } });
      await write(pageId, member, "bulk", {
        commands: [
          { kind: "delete_row", payload: { rowId: "row-b" } },
          { kind: "delete_row", payload: { rowId: "row-c" } },
          { kind: "create_row", payload: { id: "row-b", values: { old: "Recreated" } } },
        ],
      });
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        state.storage.sql.exec("DELETE FROM projection_steps WHERE revision=? AND position<0", pending.revision);
        state.storage.sql.exec("UPDATE events SET value='[]' WHERE revision=?", pending.revision);
      });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_columns WHERE id='old' AND page_id=?", binds: [pageId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_pure_row_delete").run();
      await env.DB.batch([
        env.DB.prepare(`INSERT INTO publications(id,workspace_id,space_id,url_key,config_json,active,active_generation,
          access_generation,active_access_generation,manifest_key,needs_build,created_by,created_at,updated_at)
          SELECT 'repair-site',workspace_id,space_id,'repair-site','{}',1,1,1,1,'manifest',0,created_by,1,1 FROM pages WHERE id=?`).bind(
          pageId,
        ),
        env.DB.prepare("INSERT INTO publication_roots VALUES('repair-site',?)").bind(pageId),
      ]);
      const publication = () =>
        env.DB.prepare(
          "SELECT access_generation, active_access_generation, needs_build FROM publications WHERE id='repair-site'",
        ).first();
      expect(await requestRepairTableProjection(env, member, pageId)).toHaveProperty("repair");
      expect(await publication()).toEqual({ access_generation: 2, active_access_generation: 1, needs_build: 1 });
      // The repair yields before rebuilding rows. Resume with a fresh authority instance.
      await evictDurableObject(env.TABLE.getByName(pageId));
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect(
        (await env.DB.prepare("SELECT id FROM table_rows WHERE page_id=? ORDER BY id").bind(pageId).all()).results,
      ).toEqual([{ id: "row-a" }, { id: "row-b" }]);
      expect(await relationRows()).toEqual(["row-a"]);
      expect(await publication()).toEqual({ access_generation: 3, active_access_generation: 1, needs_build: 1 });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_pure_row_delete").run();
    }
  });
  it.each(["new", "bookkeeping", "rows", "verify", "blocked", "legacy-bookkeeping", "legacy-verify"] as const)(
    "replays reused column and option deletes exactly once (repair checkpoint: %s)",
    async (checkpoint) => {
      const { pageId, member } = await fixture();
      const stub = env.TABLE.getByName(pageId);
      const legacy = checkpoint === "legacy-bookkeeping" || checkpoint === "legacy-verify";
      const phase =
        checkpoint === "legacy-bookkeeping" ? "bookkeeping" : checkpoint === "legacy-verify" ? "verify" : checkpoint;
      const foreign = checkpoint === "blocked" ? await fixture() : null;
      await enableTableAuthority(env, member, pageId);
      await write(pageId, member, "create_column", { id: "status", name: "Status", type: "text" });
      await write(pageId, member, "create_column", { id: "stage", name: "Stage", type: "select" });
      await write(pageId, member, "add_option", { columnId: "stage", id: "todo", label: "Todo" });
      await queuePureRepairSuffix(pageId, member, async () => {
        await write(pageId, member, "delete_column", { columnId: "status" });
        const recreated = await write(pageId, member, "create_column", { id: "status", name: "Status", type: "text" });
        if (phase === "bookkeeping")
          await runInDurableObject(stub, (_instance, state) => {
            // Put the bounded turn between the two reused deletes.
            const step = state.storage.sql
              .exec<{ position: number; value: string }>(
                "SELECT position,value FROM projection_steps WHERE revision=? AND position>=0 ORDER BY position DESC LIMIT 1",
                recreated.revision,
              )
              .one();
            const skipped = Array.from({ length: 110 }, () => ({
              sql: "DELETE FROM table_computed_cells WHERE row_id=?",
              binds: ["repair-anchor"],
            }));
            state.storage.sql.exec(
              "UPDATE projection_steps SET value=? WHERE revision=? AND position=?",
              JSON.stringify([...(JSON.parse(step.value) as ProjectionStatement[]), ...skipped]),
              recreated.revision,
              step.position,
            );
          });
        await write(pageId, member, "delete_option", { columnId: "stage", optionId: "todo" });
        await write(pageId, member, "add_option", { columnId: "stage", id: "todo", label: "Todo" });
        await write(pageId, member, "update_cells", { rowId: "repair-anchor", values: { status: "Rebuilt" } });
      });
      if (foreign)
        await changeProjection(pageId, [
          {
            sql: "UPDATE table_rows SET page_id=? WHERE id='repair-anchor' AND page_id=?",
            binds: [foreign.pageId, pageId],
          },
        ]);
      await env.DB.batch([
        repairForm(pageId, "column-form", [{ columnId: "status" }]),
        repairForm(pageId, "option-form", [{ columnId: "stage", options: [{ id: "todo" }] }]),
        env.DB.prepare("CREATE TABLE pure_repair_effects(kind TEXT)"),
        env.DB.prepare(
          "CREATE TRIGGER count_repair_bookkeeping AFTER UPDATE OF updated_at ON pages BEGIN INSERT INTO pure_repair_effects VALUES('bookkeeping'); END",
        ),
        env.DB.prepare(
          "CREATE TRIGGER count_repair_column_delete AFTER DELETE ON table_columns WHEN OLD.id='status' BEGIN INSERT INTO pure_repair_effects VALUES('column'); END",
        ),
        env.DB.prepare(
          "CREATE TRIGGER count_repair_option_delete AFTER DELETE ON table_select_options WHEN OLD.id='todo' BEGIN INSERT INTO pure_repair_effects VALUES('option'); END",
        ),
      ]);
      const checkpointRepair = () =>
        runInDurableObject(stub, async (instance, state) => {
          const internal = instance as unknown as { resumeRepair(): Promise<unknown> };
          expect(await internal.resumeRepair()).toEqual({ pending: true });
          const secondTurn =
            foreign || phase === "verify"
              ? await internal.resumeRepair().catch((error: { code: string }) => error.code)
              : undefined;
          const expectedSecondTurn = phase === "verify" ? { pending: true } : undefined;
          expect(secondTurn).toEqual(foreign ? "table_projection_blocked" : expectedSecondTurn);
          const meta = JSON.parse(
            state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
          );
          expect(meta.repairIntent).toMatchObject({
            version: 4,
            phase,
            pureFrom: expect.any(Number),
            bookkeeping: expect.any(Object),
          });
          if (legacy) {
            meta.repairIntent = {
              ...meta.repairIntent,
              mode: "pure",
              ...(phase === "bookkeeping" ? { version: 2, replayFormat: 2 } : { version: 3 }),
            };
            state.storage.sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify(meta));
          }
        });
      try {
        if (checkpoint !== "new") {
          await checkpointRepair();
          await evictDurableObject(stub);
        }
        const alarmAdvanced = foreign ? await advanceTableAlarm(stub) : false;
        expect(alarmAdvanced).toBe(false);
        const parked = foreign ? await tableRepairStatus(env, pageId) : undefined;
        expect(parked?.state).toBe(foreign ? "blocked" : undefined);
        if (foreign) {
          await env.DB.prepare("DELETE FROM table_rows WHERE id='repair-anchor' AND page_id=?")
            .bind(foreign.pageId)
            .run();
        } else if (checkpoint !== "new" && !legacy) await finishAlarmRepair(pageId);
        if (checkpoint === "new" || foreign || legacy) await repairTableProjection(env, member, pageId);
        expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
        expect(
          await env.DB.prepare(
            "SELECT text_value FROM table_cells WHERE row_id='repair-anchor' AND column_id='status'",
          ).first("text_value"),
        ).toBe("Rebuilt");
        expect(
          (await env.DB.prepare("SELECT id,active FROM public_forms WHERE page_id=? ORDER BY id").bind(pageId).all())
            .results,
        ).toEqual([
          { id: "column-form", active: 0 },
          { id: "option-form", active: 0 },
        ]);
        expect(
          (
            await env.DB.prepare(
              "SELECT kind,count(*) count FROM pure_repair_effects GROUP BY kind ORDER BY kind",
            ).all()
          ).results,
        ).toEqual([
          { kind: "bookkeeping", count: 6 },
          { kind: "column", count: 1 },
          { kind: "option", count: 1 },
        ]);
      } finally {
        await env.DB.batch([
          env.DB.prepare("DROP TRIGGER IF EXISTS count_repair_bookkeeping"),
          env.DB.prepare("DROP TRIGGER IF EXISTS count_repair_column_delete"),
          env.DB.prepare("DROP TRIGGER IF EXISTS count_repair_option_delete"),
          env.DB.prepare("DROP TABLE IF EXISTS pure_repair_effects"),
        ]);
      }
    },
  );
  it("acknowledges a committed repair without re-fencing or changing newly published forms", async () => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    try {
      const published = await loseCommittedPublish(pageId, member);
      await evictDurableObject(stub);
      await finishAlarmRepair(pageId);
      expect((await tableRepairStatus(env, pageId)).state).toBe("complete");
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
      expect(await registryState(pageId)).toBe("do");
      expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='late-form'").first("active")).toBe(1);
      expect(await repairEffects()).toEqual([{ kind: "column" }]);
      await runInDurableObject(stub, (_instance, state) => {
        const meta = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        );
        expect(meta.projectedRevision).toBe(published.projected_revision);
        expect(meta.repairIntent).toBeUndefined();
        expect(state.storage.sql.exec("SELECT count(*) count FROM projection_steps").one()).toEqual({ count: 0 });
      });
      expect((await repairRefreshState(stub)).repair).toBeNull();
    } finally {
      await dropRepairEffects();
    }
  });
  it("preserves a parked checkpoint and newer D1 data when its revision is ahead", async () => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    try {
      const published = await loseCommittedPublish(pageId, member);
      const checkpoint = () =>
        runInDurableObject(stub, (_instance, state) => ({
          meta: state.storage.sql.exec("SELECT value FROM meta WHERE id=1").one(),
          journal: state.storage.sql.exec("SELECT count(*) count FROM projection_steps").one(),
        }));
      await runInDurableObject(stub, (_instance, state) => {
        const meta = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        );
        meta.repairIntent.version = 2;
        state.storage.sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify(meta));
      });
      const before = await checkpoint();
      const newer = published.projected_revision + 1;
      await changeProjection(pageId, [
        {
          sql: "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at,row_revision) VALUES('newer-row',?,5,?,1,1,?)",
          binds: [pageId, member.user.id, newer],
        },
        { sql: "UPDATE table_state SET revision=? WHERE page_id=?", binds: [newer, pageId] },
        { sql: "UPDATE table_authority SET projected_revision=? WHERE page_id=?", binds: [newer, pageId] },
      ]);
      await evictDurableObject(stub);
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
        status: 409,
        code: "table_revision_conflict",
      });
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do", projected_revision: newer });
      expect(
        await env.DB.prepare("SELECT row_revision FROM table_rows WHERE id='newer-row'").first("row_revision"),
      ).toBe(newer);
      expect(await checkpoint()).toEqual(before);
      expect((await repairRefreshState(stub)).repair).toBeNull();
      expect(await repairEffects()).toEqual([{ kind: "column" }]);
    } finally {
      await dropRepairEffects();
    }
  });
  it("checks the D1 watermark inside a repair batch before changing rows", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const saved = await write(pageId, member, "create_row", { id: "current-row", values: {} });
    const newer = saved.revision + 1;
    await runInDurableObject(env.TABLE.getByName(pageId), async (instance) => {
      const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
      const original = internal.env;
      let injected = false;
      internal.env = {
        ...original,
        DB: new Proxy(original.DB, {
          get(target, property) {
            if (property === "batch")
              return async (statements: D1PreparedStatement[]) => {
                if (!injected) {
                  injected = true;
                  await changeProjection(pageId, [
                    { sql: "UPDATE table_state SET revision=? WHERE page_id=?", binds: [newer, pageId] },
                  ]);
                }
                return target.batch(statements);
              };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      };
      try {
        await expect(internal.resumeRepair()).rejects.toMatchObject({ status: 409, code: "table_revision_conflict" });
      } finally {
        internal.env = original;
      }
      expect(injected).toBe(true);
    });
    expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "blocked" });
    expect(
      await env.DB.prepare("SELECT revision FROM table_state WHERE page_id=?").bind(pageId).first("revision"),
    ).toBe(newer);
    expect(await tableRegistryForTest(pageId)).toMatchObject({
      state: "repairing",
      projected_revision: saved.revision,
    });
  });

  it.each(["table_authority", "table_state"] as const)(
    "parks repair when %s rolls back between verification and publish",
    async (table) => {
      const { pageId, member } = await fixture();
      const stub = env.TABLE.getByName(pageId);
      await enableTableAuthority(env, member, pageId);
      await queueStatusColumnReplacement(pageId, member);
      await requestRepairTableProjection(env, member, pageId);
      await advanceTableAlarm(stub);
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ phase: "verify" });

      const floor = (await tableRegistry(env, pageId))!.projected_revision;
      // D1 may have acknowledged more progress than the Durable Object has recorded.
      await changeProjection(pageId, [
        { sql: "UPDATE table_authority SET projected_revision=? WHERE page_id=?", binds: [floor + 1, pageId] },
        { sql: "UPDATE table_state SET revision=? WHERE page_id=?", binds: [floor + 1, pageId] },
      ]);
      await runInDurableObject(stub, async (instance, state) => {
        const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
        const original = internal.env;
        const journal = () =>
          state.storage.sql.exec("SELECT * FROM projection_steps ORDER BY revision,position").toArray();
        const before = journal();
        expect(before.length).toBeGreaterThan(0);
        let restored = false;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "batch")
                return async (statements: D1PreparedStatement[]) => {
                  restored = true;
                  await changeProjection(pageId, [
                    {
                      sql:
                        table === "table_authority"
                          ? "UPDATE table_authority SET projected_revision=? WHERE page_id=?"
                          : "UPDATE table_state SET revision=? WHERE page_id=?",
                      binds: [floor, pageId],
                    },
                  ]);
                  return target.batch(statements);
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          await expect(internal.resumeRepair()).rejects.toMatchObject({
            status: 503,
            code: "table_projection_blocked",
          });
        } finally {
          internal.env = original;
        }
        expect(restored).toBe(true);
        expect(journal()).toEqual(before);
      });
      await evictDurableObject(stub);
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
        status: 503,
        code: "table_projection_blocked",
        message: REPAIR_PROGRESS_UNCONFIRMED,
      });
      expect(await tableRepairStatus(env, pageId)).toMatchObject({
        state: "blocked",
        reason: REPAIR_PROGRESS_UNCONFIRMED,
      });
      expect(await registryState(pageId)).toBe("repairing");
      expect((await repairRefreshState(stub)).repair).toBeNull();
    },
  );

  it.each(["lost fence response", "same-revision legacy restore", "already fenced restore"] as const)(
    "checks actual projection content after %s",
    async (scenario) => {
      const { pageId, member } = await fixture();
      const stub = env.TABLE.getByName(pageId);
      try {
        const published = await loseCommittedPublish(pageId, member);
        await changeProjection(pageId, [
          {
            sql: "UPDATE table_cells SET text_value='Before',json_value=json_quote('Before') WHERE row_id='repair-anchor' AND column_id='status'",
            binds: [],
          },
        ]);
        let interrupted: { error: string | undefined; phase: string } | undefined;
        let fencedState: string | null | undefined;
        let fencedWrite: string | undefined;
        if (scenario === "same-revision legacy restore") {
          await runInDurableObject(stub, (_instance, state) => {
            const meta = JSON.parse(
              state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
            );
            meta.repairIntent = { ...meta.repairIntent, version: 2, mode: "pure" };
            state.storage.sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify(meta));
          });
          await evictDurableObject(stub);
          await repairTableProjection(env, member, pageId);
        } else {
          // A fence lifted below the publish is blocked, so the lost fence response starts from the committed publish.
          if (scenario === "already fenced restore")
            await env.DB.prepare("UPDATE table_authority SET projected_revision=?,state='repairing' WHERE page_id=?")
              .bind(published.projected_revision - 1, pageId)
              .run();
          if (scenario === "lost fence response") {
            interrupted = await runInDurableObject(stub, async (instance, state) => {
              const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
              const original = internal.env;
              internal.env = {
                ...original,
                DB: new Proxy(original.DB, {
                  get(target, property) {
                    if (property === "prepare")
                      return (sql: string) => {
                        const stmt = target.prepare(sql);
                        if (!sql.startsWith("UPDATE table_authority SET state='repairing'")) return stmt;
                        return {
                          bind: (...values: unknown[]) => ({
                            run: async () => {
                              await stmt.bind(...values).run();
                              throw new Error("lost_fence_response");
                            },
                          }),
                        };
                      };
                    const value = Reflect.get(target, property);
                    return typeof value === "function" ? value.bind(target) : value;
                  },
                }),
              };
              try {
                const error = await internal.resumeRepair().then(
                  () => undefined,
                  (failure: Error) => failure.message,
                );
                const meta = JSON.parse(
                  state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
                );
                return { error, phase: meta.repairIntent.phase };
              } finally {
                internal.env = original;
              }
            });
          }
          fencedState = await registryState(pageId);
          await evictDurableObject(stub);
          fencedWrite = await write(pageId, member, "save_view", { name: "Still fenced" }).then(
            () => undefined,
            (error: HttpError) => error.code,
          );
          await finishAlarmRepair(pageId);
        }
        expect(interrupted).toEqual(
          scenario === "lost fence response" ? { error: "lost_fence_response", phase: "verify" } : undefined,
        );
        expect(fencedState).toBe(scenario === "same-revision legacy restore" ? undefined : "repairing");
        expect(fencedWrite).toBe(
          scenario === "same-revision legacy restore" ? undefined : "table_projection_repairing",
        );
        expect((await tableRepairStatus(env, pageId)).state).toBe("complete");
        expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
        expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='late-form'").first("active")).toBe(1);
        expect((await repairEffects()).filter(({ kind }) => kind === "column")).toHaveLength(1);
      } finally {
        await dropRepairEffects();
      }
    },
  );

  it.each(["original table", "another table"] as const)("checks a restored option owned by the %s", async (owner) => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "source", name: "Source", type: "select" });
    await write(pageId, member, "create_column", { id: "destination", name: "Destination", type: "select" });
    await write(pageId, member, "add_option", { columnId: "destination", id: "todo", label: "New Todo" });
    await write(pageId, member, "create_row", { id: "select-row", values: { destination: "todo" } });
    await loseRepairPublishResponse(pageId);
    const foreign = owner === "another table" ? await fixture() : undefined;
    if (foreign) {
      await enableTableAuthority(env, foreign.member, foreign.pageId);
      await write(foreign.pageId, foreign.member, "create_column", {
        id: "foreign-source",
        name: "Foreign",
        type: "select",
      });
    }
    const source = foreign ? "foreign-source" : "source";
    await changeProjection(foreign?.pageId ?? pageId, [
      { sql: "UPDATE table_select_options SET column_id=?,label='Old Todo' WHERE id='todo'", binds: [source] },
    ]);
    await env.DB.batch([
      repairForm(pageId, "old-form", [{ columnId: "source", options: [{ id: "todo" }] }]),
      repairForm(pageId, "new-form", [{ columnId: "destination", options: [{ id: "todo" }] }]),
    ]);
    const result = await repairTableProjection(env, member, pageId).then(
      (verification) => verification.projectionMatches,
      (error: HttpError) => error.code,
    );
    expect(result).toBe(foreign ? "table_projection_blocked" : true);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(!foreign);
    expect(await registryState(pageId)).toBe(foreign ? "repairing" : "do");
    expect(await env.DB.prepare("SELECT column_id FROM table_select_options WHERE id='todo'").first("column_id")).toBe(
      foreign ? source : "destination",
    );
    expect(
      (await env.DB.prepare("SELECT id,active FROM public_forms WHERE page_id=? ORDER BY id").bind(pageId).all())
        .results,
    ).toEqual([
      { id: "new-form", active: 1 },
      { id: "old-form", active: foreign ? 1 : 0 },
    ]);
  });

  it("keeps a publish blocked when D1 lifted the fence below it", async () => {
    const { pageId, member } = await fixture();
    try {
      const published = await loseCommittedPublish(pageId, member);
      // For example, D1 was restored to before the fence, or an operator lifted the fence by hand.
      await env.DB.prepare("UPDATE table_authority SET projected_revision=? WHERE page_id=?")
        .bind(published.projected_revision - 1, pageId)
        .run();
      for (let attempt = 0; attempt < 2; attempt++)
        await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
          status: 503,
          code: "table_projection_blocked",
          message: REPAIR_PROGRESS_UNCONFIRMED,
        });
      expect(await tableRepairStatus(env, pageId)).toMatchObject({
        state: "blocked",
        reason: REPAIR_PROGRESS_UNCONFIRMED,
      });
      await expect(write(pageId, member, "save_view", { name: "Parked" })).rejects.toMatchObject({
        code: "table_projection_repairing",
      });
      expect(await tableRegistryForTest(pageId)).toMatchObject({
        state: "do",
        projected_revision: published.projected_revision - 1,
      });
      expect(await repairEffects()).toEqual([{ kind: "column" }]);
      // An operator who lifted the fence by hand, while D1 kept the repair's writes, restores it to resume.
      await env.DB.prepare("UPDATE table_authority SET state='repairing' WHERE page_id=?").bind(pageId).run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect((await tableRepairStatus(env, pageId)).state).toBe("complete");
      expect(await tableRegistryForTest(pageId)).toMatchObject({
        state: "do",
        projected_revision: published.projected_revision,
      });
      expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='late-form'").first("active")).toBe(1);
      // The operator and the publish write the registry; no reused delete is replayed.
      expect(await repairEffects()).toEqual([{ kind: "column" }, { kind: "registry" }, { kind: "registry" }]);
    } finally {
      await dropRepairEffects();
    }
  });
  it("acknowledges a publish an earlier release committed without re-fencing", async () => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    try {
      const published = await loseCommittedPublish(pageId, member);
      await runInDurableObject(stub, (_instance, state) => {
        const meta = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        );
        meta.repairIntent = { ...meta.repairIntent, version: 2, mode: "pure" };
        state.storage.sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify(meta));
      });
      await evictDurableObject(stub);
      await finishAlarmRepair(pageId);
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "blocked", reason: EARLIER_RELEASE_REPAIR });
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect((await tableRepairStatus(env, pageId)).state).toBe("complete");
      expect(await tableRegistryForTest(pageId)).toMatchObject({
        state: "do",
        projected_revision: published.projected_revision,
      });
      expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='late-form'").first("active")).toBe(1);
      expect(await repairEffects()).toEqual([{ kind: "column" }]);
    } finally {
      await dropRepairEffects();
    }
  });
  it.each([
    { version: 3, legacyRetry: false },
    { version: 1, legacyRetry: false },
    { version: 5, legacyRetry: false },
    { version: 5, legacyRetry: true },
  ])("parks version $version checkpoints (legacy retry $legacyRetry)", async ({ version, legacyRetry }) => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    await enableTableAuthority(env, member, pageId);
    await requestRepairTableProjection(env, member, pageId);
    const checkpoint = await runInDurableObject(stub, (_instance, state) => {
      const meta = JSON.parse(
        state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
      );
      meta.repairIntent.version = version;
      if (legacyRetry) meta.repairIntent.legacyRetry = true;
      const stored = JSON.stringify(meta);
      state.storage.sql.exec("UPDATE meta SET value=? WHERE id=1", stored);
      return stored;
    });
    await evictDurableObject(stub);
    const reason = version === 3 ? EARLIER_RELEASE_REPAIR : UNSUPPORTED_RELEASE_REPAIR;
    expect(await tableRepairStatus(env, pageId)).toMatchObject({
      state: "blocked",
      phase: "blocked",
      reason,
    });
    await expect(write(pageId, member, "save_view", { name: "Parked" })).rejects.toMatchObject({
      code: "table_projection_repairing",
      message: "Table projection repair is in progress. If it stays blocked, a table owner can retry it.",
    });
    expect(await advanceTableAlarm(stub)).toBe(true);
    expect(await advanceTableAlarm(stub)).toBe(false);
    expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "repairing" });
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT value FROM meta WHERE id=1").one()).toEqual({ value: checkpoint });
    });
    const retried = await repairTableProjection(env, member, pageId).catch((error: HttpError) => ({
      status: error.status,
      code: error.code,
      message: error.message,
    }));
    expect(retried).toMatchObject(
      version === 3
        ? { projectionMatches: true }
        : { status: 409, code: "table_repair_format_unsupported", message: reason },
    );
    expect(await tableRepairStatus(env, pageId)).toMatchObject(
      version === 3 ? { state: "complete" } : { state: "blocked", reason },
    );
    expect(await registryState(pageId)).toBe(version === 3 ? "do" : "repairing");
    const stored = await runInDurableObject(
      stub,
      (_instance, state) => state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
    );
    // A rejected retry leaves an unsupported checkpoint as it was.
    expect(stored === checkpoint).toBe(version !== 3);
    expect((await repairRefreshState(stub)).repair).toBeNull();
  });
  it.each(["rows", "blocked", "catch-up eviction", "reopened fence", "reopened publish"] as const)(
    "handles ambiguous deletes from an earlier release (%s)",
    async (scenario) => {
      const { pageId, member } = await fixture();
      const stub = env.TABLE.getByName(pageId);
      await enableTableAuthority(env, member, pageId);
      await queueStatusColumnReplacement(pageId, member);
      await env.DB.batch([
        repairForm(pageId, "column-form", [{ columnId: "status" }]),
        ...countStatusColumnDeletes(),
        env.DB.prepare(
          "CREATE TRIGGER count_legacy_row_delete AFTER DELETE ON table_rows WHEN OLD.id='repair-anchor' BEGIN INSERT INTO pure_repair_effects VALUES('row'); END",
        ),
        env.DB.prepare(
          "CREATE TRIGGER count_legacy_page_effect AFTER UPDATE OF updated_at ON pages BEGIN INSERT INTO pure_repair_effects VALUES('bookkeeping'); END",
        ),
        env.DB.prepare("UPDATE table_authority SET state=? WHERE page_id=?").bind(
          scenario.startsWith("reopened") ? "do" : "repairing",
          pageId,
        ),
      ]);
      try {
        await runInDurableObject(stub, (_instance, state) => {
          const meta = JSON.parse(
            state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
          );
          const pureFrom = state.storage.sql
            .exec<{ revision: number }>(
              "SELECT min(revision) revision FROM events WHERE revision>?",
              meta.projectedRevision,
            )
            .one().revision;
          // Version 2 checkpoints without a replay format may come from a build that replayed only reused row deletes,
          // so this one may have skipped the column delete.
          const legacy = { generation: meta.generation, version: 2, mode: "pure", pureFrom, revision: meta.revision };
          if (scenario === "catch-up eviction") {
            const step = state.storage.sql
              .exec<{ position: number; value: string }>(
                "SELECT position,value FROM projection_steps WHERE revision=? AND position>=0 ORDER BY position LIMIT 1",
                pureFrom,
              )
              .one();
            // Model effects this old checkpoint already completed and put the missing column delete in a later turn.
            const completed = [
              { sql: "DELETE FROM table_rows WHERE id=? AND page_id=?", binds: ["repair-anchor", pageId] },
              { sql: "UPDATE pages SET updated_by=?,updated_at=? WHERE id=?", binds: [member.user.id, 1, pageId] },
              ...Array.from({ length: 110 }, () => ({
                sql: "DELETE FROM table_computed_cells WHERE row_id=?",
                binds: ["repair-anchor"],
              })),
            ];
            state.storage.sql.exec(
              "UPDATE projection_steps SET value=? WHERE revision=? AND position=?",
              JSON.stringify([...completed, ...JSON.parse(step.value)]),
              pureFrom,
              step.position,
            );
          }
          meta.repairIntent =
            scenario !== "blocked"
              ? { ...legacy, phase: scenario === "reopened publish" ? "publish" : "rows" }
              : {
                  ...legacy,
                  phase: "blocked",
                  blocked: {
                    revision: meta.revision,
                    position: 0,
                    reason: "Ownership evidence is unavailable.",
                    resumePhase: "rows",
                  },
                };
          state.storage.sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify(meta));
        });
        await evictDurableObject(stub);
        expect(await tableRepairStatus(env, pageId)).toMatchObject({
          state: "blocked",
          reason: EARLIER_RELEASE_REPAIR,
        });
        await expect(write(pageId, member, "save_view", { name: "Parked" })).rejects.toMatchObject({
          code: "table_projection_repairing",
        });
        expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='column-form'").first("active")).toBe(1);
        const reopened = scenario.startsWith("reopened");
        const evict = scenario === "catch-up eviction";
        const result = await requestRepairTableProjection(env, member, pageId).catch((error: HttpError) => ({
          code: error.code,
        }));
        expect(result).toMatchObject(
          reopened
            ? { code: "table_projection_blocked" }
            : {
                repair: { state: "pending", ...(evict ? { phase: "bookkeeping" } : {}) },
              },
        );
        expect(await repairEffects()).toEqual(reopened || evict ? [] : [{ kind: "column" }]);
        if (evict) await evictDurableObject(stub);
        if (!reopened) await finishAlarmRepair(pageId);
        expect(await tableRepairStatus(env, pageId)).toMatchObject(
          reopened
            ? {
                state: "blocked",
                reason: "The legacy repair fence lifted before replay could be confirmed.",
              }
            : { state: "complete" },
        );
        expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(!reopened);
        expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do" });
        expect(
          await env.DB.prepare(
            "SELECT text_value FROM table_cells WHERE row_id='repair-anchor' AND column_id='status'",
          ).first("text_value"),
        ).toBe(reopened ? null : "Rebuilt");
        expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='column-form'").first("active")).toBe(
          reopened ? 1 : 0,
        );
        expect(await repairEffects()).toEqual(reopened ? [] : [{ kind: "column" }]);
      } finally {
        await env.DB.batch([
          env.DB.prepare("DROP TRIGGER IF EXISTS count_legacy_row_delete"),
          env.DB.prepare("DROP TRIGGER IF EXISTS count_legacy_page_effect"),
        ]);
        await dropRepairEffects();
      }
    },
  );
  it("schedules the repair alarm before the first D1 read of an alarm turn", async () => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    try {
      await loseCommittedPublish(pageId, member);
      await evictDurableObject(stub);
      const scheduled = await runInDurableObject(stub, async (instance, state) => {
        const deadline = await state.storage.getAlarm();
        expect(deadline).not.toBeNull();
        const internal = instance as unknown as {
          readRepairRegistry(...args: unknown[]): Promise<unknown>;
          alarm(): Promise<void>;
        };
        let continuation: { repair: number; nativeAlarm: number | null } | undefined;
        const read = vi.spyOn(internal, "readRepairRegistry").mockImplementationOnce(async () => {
          const { repair } = JSON.parse(
            state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
          );
          continuation = { repair, nativeAlarm: await state.storage.getAlarm() };
          // An eviction during this D1 read would end the turn before any later scheduling.
          throw new Error("evicted_during_d1_read");
        });
        const now = vi.spyOn(Date, "now").mockReturnValue(deadline! + 1);
        try {
          await internal.alarm().catch(() => undefined);
        } finally {
          now.mockRestore();
          read.mockRestore();
        }
        return { deadline, continuation };
      });
      expect(scheduled.continuation?.repair).toBeGreaterThan(scheduled.deadline!);
      expect(scheduled.continuation?.nativeAlarm).toBe(scheduled.continuation?.repair);
      await finishAlarmRepair(pageId);
      expect((await tableRepairStatus(env, pageId)).state).toBe("complete");
    } finally {
      await dropRepairEffects();
    }
  });
  it("keeps a discovery alarm across a failed registry read and clears it after recovery", async () => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    await enableTableAuthority(env, member, pageId);
    await env.DB.prepare("UPDATE table_authority SET state='repairing' WHERE page_id=?").bind(pageId).run();
    await runInDurableObject(stub, async (instance, state) => {
      const internal = instance as unknown as { env: Env; scheduleAlarm(delay: number): Promise<void> };
      await internal.scheduleAlarm(1000);
      const deadline = (await state.storage.getAlarm())!;
      const clock = deadline + 1;
      const now = vi.spyOn(Date, "now").mockReturnValue(clock);
      const warning = vi.spyOn(logger, "warn");
      const original = internal.env;
      let alarmAtRead: number | null | undefined;
      let reads = 0;
      internal.env = {
        ...original,
        DB: new Proxy(original.DB, {
          get(target, property) {
            if (property === "prepare")
              return (sql: string) => {
                if (!sql.startsWith("SELECT generation,state FROM table_authority")) return target.prepare(sql);
                return {
                  bind: () => ({
                    first: async () => {
                      reads++;
                      alarmAtRead = await state.storage.getAlarm();
                      // A slow read fails 30 seconds after it started.
                      now.mockReturnValue(clock + 30_000);
                      await internal.scheduleAlarm(1000);
                      throw new Error("registry temporarily unavailable");
                    },
                  }),
                };
              };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      };
      try {
        await instance.alarm();
        expect(alarmAtRead).toBe(clock + 10_000);
        // Discovery backs off from the failure, not from the start of the read.
        expect(await state.storage.getAlarm()).toBe(clock + 40_000);
        now.mockReturnValue(clock + 31_000);
        await instance.alarm();
        expect(reads).toBe(1);
        expect(await state.storage.getAlarm()).toBe(clock + 40_000);
        expect(
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines").one().value),
        ).toMatchObject({ projection: clock + 31_000, discovery: clock + 40_000 });
        expect(warning).toHaveBeenCalledWith(
          "table.repair.discovery_failed",
          "table",
          expect.any(String),
          { tableId: pageId },
          expect.objectContaining({ message: "registry temporarily unavailable" }),
        );
        expect(
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value),
        ).not.toHaveProperty("repairIntent");
      } finally {
        internal.env = original;
        now.mockRestore();
        warning.mockRestore();
      }
    });
    await evictDurableObject(stub);
    expect(await advanceTableAlarm(stub)).toBe(true);
    await finishAlarmRepair(pageId);
    expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "complete" });
    expect(await repairRefreshState(stub)).toMatchObject({ repair: null, projection: null, discovery: null });
  });
  it.each(["succeeds after the owner schedules a retry", "fails after the owner completes repair"] as const)(
    "ignores a discovery read that %s",
    async (scenario) => {
      const { pageId, member } = await fixture();
      const stub = env.TABLE.getByName(pageId);
      await enableTableAuthority(env, member, pageId);
      await runInDurableObject(stub, async (instance, state) => {
        const internal = instance as unknown as {
          env: Env;
          scheduleAlarm(delay: number): Promise<void>;
          resumeRepair(ownerRetry?: boolean): Promise<unknown>;
        };
        await internal.scheduleAlarm(1000);
        const now = vi.spyOn(Date, "now").mockReturnValue((await state.storage.getAlarm())! + 1);
        let entered!: () => void;
        const readStarted = new Promise<void>((resolve) => {
          entered = resolve;
        });
        let resolveRead!: (value: { generation: number; state: string }) => void;
        let rejectRead!: (error: Error) => void;
        const registryRead = new Promise<{ generation: number; state: string }>((resolve, reject) => {
          resolveRead = resolve;
          rejectRead = reject;
        });
        const original = internal.env;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "prepare")
                return (sql: string) => {
                  if (sql !== "SELECT generation,state FROM table_authority WHERE page_id=?")
                    return target.prepare(sql);
                  return {
                    bind: () => ({
                      first: () => {
                        entered();
                        return registryRead;
                      },
                    }),
                  };
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        const retrying = scenario === "succeeds after the owner schedules a retry";
        const resume = vi.spyOn(internal, "resumeRepair");
        const alarm = instance.alarm();
        try {
          await readStarted;
          if (retrying) {
            await env.DB.prepare(
              "CREATE TRIGGER fail_owner_fence BEFORE UPDATE OF state ON table_authority WHEN NEW.state='repairing' BEGIN SELECT RAISE(ABORT,'owner retry required'); END",
            ).run();
            try {
              await internal.resumeRepair(true).catch((error: unknown) => {
                if (!(error instanceof Error) || !error.message.includes("owner retry required")) throw error;
              });
            } finally {
              await env.DB.prepare("DROP TRIGGER fail_owner_fence").run();
            }
          } else {
            for (let turn = 0; turn < 3; turn++) await internal.resumeRepair(true);
          }
          const readWorkDeadlines = () => {
            const { repair, discovery } = JSON.parse(
              state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
            ) as { repair: number | null; discovery?: number | null };
            return { repair, discovery: discovery ?? null };
          };
          const deadlinesAfterOwner = readWorkDeadlines();
          expect(deadlinesAfterOwner).toEqual({ repair: retrying ? Date.now() + 10_000 : null, discovery: null });
          resume.mockClear();
          if (retrying) resolveRead({ generation: 1, state: "do" });
          else rejectRead(new Error("late discovery failure"));
          await alarm;
          expect(resume).not.toHaveBeenCalled();
          expect(readWorkDeadlines()).toEqual(deadlinesAfterOwner);
        } finally {
          resolveRead({ generation: 1, state: "do" });
          await alarm;
          internal.env = original;
          now.mockRestore();
          resume.mockRestore();
        }
      });
      await finishAlarmRepair(pageId);
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "complete" });
    },
  );
  it("keeps a leftover discovery deadline from running a scheduled repair early", async () => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    await enableTableAuthority(env, member, pageId);
    await runInDurableObject(stub, async (instance) => {
      const internal = instance as unknown as { scheduleAlarm(delay: number, owner: string): Promise<void> };
      await internal.scheduleAlarm(5_000, "discovery");
    });
    await env.DB.prepare(
      "CREATE TRIGGER interrupted_repair BEFORE UPDATE OF state ON table_authority WHEN NEW.state='repairing' BEGIN SELECT RAISE(ABORT,'temporary_repair_failure'); END",
    ).run();
    try {
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({ status: 500 });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS interrupted_repair").run();
    }
    await runInDurableObject(stub, async (instance, state) => {
      const deadlines = () =>
        JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
        ) as { repair: number; discovery: number | null };
      // Scheduling the repair's retry dropped the discovery deadline.
      expect(deadlines()).toMatchObject({ repair: expect.any(Number), discovery: null });
      const { repair } = deadlines();
      expect(await state.storage.getAlarm()).toBe(repair);
      // An earlier build could leave a discovery deadline beside a checkpoint. It waits for the repair's own turn.
      state.storage.sql.exec(
        "UPDATE alarm_deadlines SET value=? WHERE id=1",
        JSON.stringify({ ...deadlines(), discovery: repair - 5_000 }),
      );
      const internal = instance as unknown as { alarm(): Promise<void>; resumeRepair(): Promise<unknown> };
      const resume = vi.spyOn(internal, "resumeRepair");
      const now = vi.spyOn(Date, "now").mockReturnValue(repair - 4_999);
      try {
        await internal.alarm();
        expect(resume).not.toHaveBeenCalled();
        expect(await state.storage.getAlarm()).toBe(repair);
      } finally {
        now.mockRestore();
        resume.mockRestore();
      }
    });
    await finishAlarmRepair(pageId);
    expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "complete" });
  });
  it.each([
    ["version 2 drain", { version: 2, phase: "drain" }],
    ["version 4 drain", { version: 4, phase: "drain" }],
    ["version 3 bookkeeping", { version: 3, phase: "bookkeeping" }],
    ["replay format 2 bookkeeping", { version: 2, replayFormat: 2, phase: "bookkeeping" }],
    ["version 4 bookkeeping", { version: 4, phase: "bookkeeping" }],
  ] as const)("fences %s again when D1 matches and replay has yet to advance", async (_name, checkpoint) => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    await enableTableAuthority(env, member, pageId);
    await queueStatusColumnReplacement(pageId, member);
    await env.DB.batch([
      repairForm(pageId, "column-form", [{ columnId: "status" }]),
      ...countStatusColumnDeletes(),
      // For example, D1 was restored to before the legacy fence.
      env.DB.prepare("UPDATE table_authority SET state='do' WHERE page_id=?").bind(pageId),
    ]);
    try {
      await runInDurableObject(stub, (_instance, state) => {
        const meta = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        );
        const pureFrom = state.storage.sql
          .exec<{ revision: number }>(
            "SELECT min(revision) revision FROM events WHERE revision>?",
            meta.projectedRevision,
          )
          .one().revision;
        meta.repairIntent = {
          generation: meta.generation,
          ...checkpoint,
          ...(checkpoint.phase === "bookkeeping" ? { pureFrom, revision: meta.revision } : {}),
        };
        state.storage.sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify(meta));
      });
      await evictDurableObject(stub);
      expect(await tableRepairStatus(env, pageId)).toMatchObject(
        checkpoint.version === 4
          ? { state: "pending", phase: checkpoint.phase }
          : { state: "blocked", reason: EARLIER_RELEASE_REPAIR },
      );
      await expect(write(pageId, member, "save_view", { name: "Parked" })).rejects.toMatchObject({
        code: "table_projection_repairing",
      });
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect((await tableRepairStatus(env, pageId)).state).toBe("complete");
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do" });
      expect(
        await env.DB.prepare(
          "SELECT text_value FROM table_cells WHERE row_id='repair-anchor' AND column_id='status'",
        ).first("text_value"),
      ).toBe("Rebuilt");
      // The resumed repair replays the reused column delete once, which closes the form on the old column.
      expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='column-form'").first("active")).toBe(0);
      expect(await repairEffects()).toEqual([{ kind: "column" }]);
    } finally {
      await dropRepairEffects();
    }
  });
  it.each([
    [{ version: 2, phase: "drain" }, "registry revision", "do"],
    [{ version: 4, phase: "drain" }, "table revision", "repairing"],
    [{ version: 2, phase: "drain" }, "event step", "do"],
    [{ version: 4, phase: "drain" }, "recovery cursor", "do"],
    [{ version: 3, phase: "bookkeeping" }, "bookkeeping cursor", "do"],
    [{ version: 2, replayFormat: 2, phase: "bookkeeping" }, "bookkeeping cursor", "do"],
    [{ version: 4, phase: "bookkeeping" }, "bookkeeping cursor", "do"],
    // Checked after the legacy checkpoint becomes a deletion catch-up, before any catch-up delete.
    [{ version: 2, mode: "pure", phase: "rows" }, "registry revision", "repairing"],
    // Past bookkeeping, D1 lifted the fence below the checkpoint revision.
    [{ version: 4, phase: "headers" }, "recorded bookkeeping", "do"],
  ] as const)("parks checkpoint %j with unconfirmed %s while D1 is %s", async (checkpoint, progress, registry) => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    await enableTableAuthority(env, member, pageId);
    if (checkpoint.phase === "rows") await queueStatusColumnReplacement(pageId, member);
    else await queuePureRepairSuffix(pageId, member, async () => {});
    const projectedRevision = await runInDurableObject(stub, (_instance, state) => {
      const sql = state.storage.sql;
      const meta = JSON.parse(sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value);
      const revision = meta.projectedRevision + 1;
      const intent = { ...checkpoint, generation: meta.generation };
      if (checkpoint.phase === "rows" || checkpoint.phase === "headers")
        Object.assign(intent, { pureFrom: revision, revision: meta.revision, headerStep: 0 });
      if (progress === "bookkeeping cursor") {
        const cursor = sql
          .exec<{ position: number; statement: number }>(
            `SELECT s.position, j.key AS statement FROM projection_steps s, json_each(s.value) j
             WHERE s.revision=? AND s.position>=0 AND json_extract(j.value,'$.sql') LIKE 'UPDATE pages SET updated_by=%'`,
            revision,
          )
          .one();
        Object.assign(intent, { pureFrom: revision, revision: meta.revision, bookkeeping: { revision, ...cursor } });
      }
      if (progress === "event step") sql.exec("UPDATE events SET next_step=1 WHERE revision=?", revision);
      if (progress === "recovery cursor")
        sql.exec(
          "UPDATE events SET value=json_object('recovery',json(?)) WHERE revision=?",
          JSON.stringify({
            generation: meta.generation,
            revision,
            position: 0,
            table: "table_rows",
            key: "table_rows:repair-anchor",
          }),
          revision,
        );
      sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify({ ...meta, repairIntent: intent }));
      return meta.projectedRevision as number;
    });
    await changeProjection(pageId, [
      {
        sql: "UPDATE table_authority SET state=?,projected_revision=? WHERE page_id=?",
        binds: [registry, projectedRevision - Number(progress === "registry revision"), pageId],
      },
      {
        sql: "UPDATE table_state SET revision=? WHERE page_id=?",
        binds: [projectedRevision - Number(progress === "table revision"), pageId],
      },
    ]);
    const journal = () =>
      runInDurableObject(stub, (_instance, state) => {
        const sql = state.storage.sql;
        return {
          events: sql.exec("SELECT * FROM events ORDER BY revision").toArray(),
          steps: sql.exec("SELECT * FROM projection_steps ORDER BY revision,position").toArray(),
        };
      });
    const projection = () =>
      env.DB.prepare(
        `SELECT a.state,a.projected_revision,s.revision,p.updated_at,p.updated_by,
           (SELECT count(*) FROM table_columns WHERE page_id=a.page_id AND id='status') status_columns
         FROM table_authority a JOIN table_state s ON s.page_id=a.page_id JOIN pages p ON p.id=a.page_id
         WHERE a.page_id=?`,
      )
        .bind(pageId)
        .first();
    const before = { journal: await journal(), projection: await projection() };
    expect(before.projection).toMatchObject({ status_columns: Number(checkpoint.phase === "rows") });
    for (let attempt = 0; attempt < 2; attempt++) {
      await evictDurableObject(stub);
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
        status: 503,
        code: "table_projection_blocked",
        message: REPAIR_PROGRESS_UNCONFIRMED,
      });
      expect(await tableRepairStatus(env, pageId)).toMatchObject({
        state: "blocked",
        phase: "blocked",
        reason: REPAIR_PROGRESS_UNCONFIRMED,
      });
    }
    expect({ journal: await journal(), projection: await projection() }).toEqual(before);
    await expect(write(pageId, member, "save_view", { name: "Parked" })).rejects.toMatchObject({
      code: "table_projection_repairing",
    });
    expect((await repairRefreshState(stub)).repair).toBeNull();
  });
  it.each([
    ["do", "bookkeeping pause"],
    ["do", "interrupted drain"],
    ["repairing", "interrupted drain"],
  ] as const)(
    "finishes a repair that starts while D1 is %s behind the Durable Object (%s)",
    async (registry, interruption) => {
      const { pageId, member } = await fixture();
      const stub = env.TABLE.getByName(pageId);
      await enableTableAuthority(env, member, pageId);
      if (interruption === "bookkeeping pause") await queueLongPureRepair(pageId, member);
      else {
        await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
        await write(pageId, member, "create_row", { id: "row-a", values: { title: "First" } });
      }
      const projectedRevision = await runInDurableObject(
        stub,
        (_instance, state) =>
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value)
            .projectedRevision as number,
      );
      // For example, D1 was restored to an earlier snapshot before the repair started.
      await changeProjection(pageId, [
        {
          sql: "UPDATE table_authority SET state=?,projected_revision=? WHERE page_id=?",
          binds: [registry, projectedRevision - 1, pageId],
        },
        { sql: "UPDATE table_state SET revision=? WHERE page_id=?", binds: [projectedRevision - 1, pageId] },
      ]);
      const firstTurn =
        interruption === "bookkeeping pause"
          ? await requestRepairTableProjection(env, member, pageId)
          : await runInDurableObject(stub, async (instance) => {
              const internal = instance as unknown as {
                project(): Promise<boolean>;
                resumeRepair(ownerRetry: boolean): Promise<unknown>;
              };
              // An eviction before the first event drains ends the turn.
              const project = vi.spyOn(internal, "project").mockRejectedValueOnce(new Error("evicted_before_drain"));
              try {
                return await internal.resumeRepair(true).then(
                  () => ({ error: undefined }),
                  (error: Error) => ({ error: error.message }),
                );
              } finally {
                project.mockRestore();
              }
            });
      expect(firstTurn).toMatchObject(
        interruption === "bookkeeping pause"
          ? { repair: { state: "pending", phase: "bookkeeping" } }
          : { error: "evicted_before_drain" },
      );
      const afterFirstTurn = await tableRegistryForTest(pageId);
      await evictDurableObject(stub);
      await finishAlarmRepair(pageId);
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "complete" });
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
      // The first turn starts the repair at the Durable Object's projected revision.
      expect(afterFirstTurn).toMatchObject({ state: "repairing", projected_revision: projectedRevision });
      const revision = await runInDurableObject(
        stub,
        (_instance, state) =>
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value)
            .revision as number,
      );
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do", projected_revision: revision });
    },
  );
  it.each(["table_authority", "table_state"])(
    "rejects a change to %s between checking progress and re-fencing",
    async (table) => {
      const { pageId, member } = await fixture();
      const stub = env.TABLE.getByName(pageId);
      await enableTableAuthority(env, member, pageId);
      const { revision } = await write(pageId, member, "create_row", { id: "repair-row", values: {} });
      await runInDurableObject(stub, async (instance, state) => {
        const sql = state.storage.sql;
        const meta = JSON.parse(sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value);
        meta.repairIntent = { generation: meta.generation, version: 4, phase: "drain" };
        sql.exec("UPDATE meta SET value=? WHERE id=1", JSON.stringify(meta));
        const internal = instance as unknown as {
          fenceRepair(pageId: string, generation: number, revision: number, expectedRevision?: number): Promise<void>;
          resumeRepair(ownerRetry: boolean): Promise<unknown>;
        };
        const fence = internal.fenceRepair.bind(internal);
        const update =
          table === "table_authority"
            ? "UPDATE table_authority SET projected_revision=? WHERE page_id=?"
            : "UPDATE table_state SET revision=? WHERE page_id=?";
        const beforeFence = vi.spyOn(internal, "fenceRepair").mockImplementationOnce(async (...args) => {
          await changeProjection(pageId, [{ sql: update, binds: [revision - 1, pageId] }]);
          return fence(...args);
        });
        try {
          await expect(internal.resumeRepair(true)).rejects.toMatchObject({ code: "table_repair_fence_changed" });
        } finally {
          beforeFence.mockRestore();
        }
      });
      expect(await registryState(pageId)).toBe("do");
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "blocked", phase: "blocked" });
    },
  );
  it.each(["delete_option", "delete_column"] as const)(
    "repairs an option reused under a different property after %s",
    async (kind) => {
      const { pageId, member } = await fixture();
      await enableTableAuthority(env, member, pageId);
      await write(pageId, member, "create_column", { id: "source", name: "Source", type: "select" });
      await write(pageId, member, "create_column", { id: "destination", name: "Destination", type: "select" });
      await write(pageId, member, "add_option", { columnId: "source", id: "todo", label: "Old Todo" });
      await write(pageId, member, "create_row", { id: "select-row", values: { source: "todo" } });
      await queuePureRepairSuffix(pageId, member, async () => {
        await write(
          pageId,
          member,
          kind,
          kind === "delete_option" ? { columnId: "source", optionId: "todo" } : { columnId: "source" },
        );
        await write(pageId, member, "add_option", { columnId: "destination", id: "todo", label: "New Todo" });
        await write(pageId, member, "update_cells", { rowId: "select-row", values: { destination: "todo" } });
      });
      await repairForm(pageId, "old-form", [{ columnId: "source", options: [{ id: "todo" }] }]).run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect(await env.DB.prepare("SELECT column_id,label FROM table_select_options WHERE id='todo'").first()).toEqual({
        column_id: "destination",
        label: "New Todo",
      });
      expect(
        (
          await env.DB.prepare(
            "SELECT column_id,select_value FROM table_cells WHERE row_id='select-row' ORDER BY column_id",
          ).all()
        ).results,
      ).toEqual([
        { column_id: "destination", select_value: "todo" },
        ...(kind === "delete_option" ? [{ column_id: "source", select_value: null }] : []),
      ]);
      expect(await env.DB.prepare("SELECT active FROM public_forms WHERE id='old-form'").first("active")).toBe(0);
    },
  );
  it("invalidates a publication for a byte-identical recreated view once across a lost delete response", async () => {
    const { pageId, member } = await fixture();
    const stub = env.TABLE.getByName(pageId);
    const view = { id: "repair-view", name: "Saved view", kind: "grid", visibleColumnIds: [] };
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "save_view", view);
    const storedView = () =>
      env.DB.prepare("SELECT value_json FROM table_views WHERE page_id=? AND id=?")
        .bind(pageId, view.id)
        .first<string>("value_json");
    const before = await storedView();
    expect(before).not.toBeNull();
    await queuePureRepairSuffix(pageId, member, async () => {
      await write(pageId, member, "delete_view", { viewId: view.id });
      await write(pageId, member, "save_view", view);
    });
    await env.DB.batch([
      env.DB.prepare(`INSERT INTO publications(id,workspace_id,space_id,url_key,config_json,active,active_generation,
        access_generation,active_access_generation,manifest_key,needs_build,created_by,created_at,updated_at,dependencies_ready)
        SELECT 'repair-view-site',workspace_id,space_id,'repair-view-site','{}',1,1,1,1,'manifest',0,created_by,1,1,1
        FROM pages WHERE id=?`).bind(pageId),
      env.DB.prepare(
        "INSERT INTO publication_dependencies(publication_id,generation,kind,target_id) VALUES('repair-view-site',1,'view',json_array(?,?))",
      ).bind(pageId, view.id),
    ]);
    const accessGeneration = () =>
      env.DB.prepare("SELECT access_generation FROM publications WHERE id='repair-view-site'").first<number>(
        "access_generation",
      );
    expect(await accessGeneration()).toBe(1);
    await runInDurableObject(stub, async (instance) => {
      const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
      const original = internal.env;
      internal.env = {
        ...original,
        DB: new Proxy(original.DB, {
          get(target, property) {
            if (property === "batch")
              return async (statements: D1PreparedStatement[]) => {
                const result = await target.batch(statements);
                if ((await accessGeneration()) === 2) throw new Error("lost_view_delete_response");
                return result;
              };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      };
      try {
        await expect(internal.resumeRepair()).rejects.toThrow("lost_view_delete_response");
      } finally {
        internal.env = original;
      }
    });
    expect(await storedView()).toBeNull();
    expect(await accessGeneration()).toBe(2);
    await evictDurableObject(stub);
    await finishAlarmRepair(pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    expect(await storedView()).toBe(before);
    expect(await accessGeneration()).toBe(2);
  });
  it.each([false, true])(
    "restores task links before the original status activity checkpoint (missing row=%s)",
    async (missingRow) => {
      const { pageId, member } = await fixture(true);
      await enableTableAuthority(env, member, pageId);
      const task = await mutateTask(env, member, pageId, null, {
        operationId: "activity-original",
        expectedRevision: 1,
        title: "Task",
      });
      const checkpoint = Date.now() + 86400000;
      const clock = vi.spyOn(Date, "now").mockReturnValue(checkpoint);
      await env.DB.batch([
        env.DB.prepare(
          "INSERT INTO slack_installations(id,workspace_id,team_id,team_name,bot_user_id,bot_token_ciphertext,scopes,installed_by,created_at,updated_at) VALUES('status-installation',?,'STATUS','Status','STATUS-BOT','unused','chat:write',?,1,1)",
        ).bind(member.workspace.id, member.user.id),
        env.DB.prepare(
          "INSERT INTO slack_channel_subscriptions(id,installation_id,space_id,channel_id,event_types_json,cadence,created_by,created_at,updated_at,round2_initialized) SELECT 'status-mapping','status-installation',space_id,'STATUS-CHANNEL','[\"task_status_changed\"]','immediate',?,1,1,1 FROM pages WHERE id=?",
        ).bind(member.user.id, pageId),
      ]);
      await env.DB.prepare("UPDATE round2_runtime SET activity_enabled=1 WHERE id=1").run();
      await env.DB.prepare(
        "CREATE TRIGGER hold_status_recovery BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
      ).run();
      try {
        await expect(
          mutateTask(env, member, pageId, task.rowId, {
            operationId: "activity-pending",
            expectedRevision: 2,
            status: "doing",
          }),
        ).rejects.toMatchObject({ code: "task_projection_pending" });
        await changeProjection(
          pageId,
          missingRow
            ? [{ sql: "DELETE FROM table_rows WHERE id=? AND page_id=?", binds: [task.rowId, pageId] }]
            : [
                { sql: "DELETE FROM table_row_pages WHERE row_id=?", binds: [task.rowId] },
                { sql: "DELETE FROM table_select_options WHERE id=?", binds: [`${pageId}-doing`] },
              ],
        );
        await env.DB.prepare("DROP TRIGGER hold_status_recovery").run();
        clock.mockReturnValue(checkpoint + 1000);
        await runInDurableObject(env.TABLE.getByName(pageId), (instance) =>
          (instance as unknown as { project(recover: boolean): Promise<boolean> }).project(true),
        );
        expect(
          (
            await env.DB.prepare(
              "SELECT event_type FROM workspace_activity WHERE page_id=? AND event_type='task_status_changed'",
            )
              .bind(task.detailPageId)
              .all()
          ).results,
        ).toEqual([{ event_type: "task_status_changed" }]);
        const deliveries = await env.DB.prepare(
          "SELECT a.id,a.created_at,e.id AS delivery,o.id AS queued FROM workspace_activity a JOIN slack_channel_events e ON e.id='activity:'||a.id||':status-mapping' JOIN outbox o ON o.id='outbox:'||e.id WHERE a.page_id=? AND a.event_type='task_status_changed' ORDER BY a.created_at",
        )
          .bind(task.detailPageId)
          .all<{ id: string; created_at: number; delivery: string; queued: string }>();
        expect(deliveries.results).toHaveLength(1);
        expect(deliveries.results[0]!.created_at).toBe(checkpoint);
        expect(
          await env.DB.prepare("SELECT page_id FROM table_row_pages WHERE row_id=?").bind(task.rowId).first(),
        ).toEqual({ page_id: task.detailPageId });
        await mutateTask(env, member, pageId, task.rowId, {
          operationId: "activity-later",
          expectedRevision: 3,
          title: "Task",
          status: "done",
        });
        expect(
          await env.DB.prepare("SELECT id,created_at FROM workspace_activity WHERE id=?")
            .bind(deliveries.results[0]!.id)
            .first(),
        ).toEqual({ id: deliveries.results[0]!.id, created_at: checkpoint });
        expect(
          await env.DB.prepare(
            "SELECT count(*) count FROM workspace_activity a JOIN slack_channel_events e ON e.id='activity:'||a.id||':status-mapping' JOIN outbox o ON o.id='outbox:'||e.id WHERE a.page_id=? AND a.event_type='task_status_changed'",
          )
            .bind(task.detailPageId)
            .first(),
        ).toEqual({ count: 2 });
        if (missingRow) await repairTableProjection(env, member, pageId);
        expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
      } finally {
        clock.mockRestore();
        await env.DB.prepare("DROP TRIGGER IF EXISTS hold_status_recovery").run();
        await env.DB.prepare("UPDATE round2_runtime SET activity_enabled=0 WHERE id=1").run();
      }
    },
  );
  it("finishes link prerequisites across continuations and revalidates lost prefixes before status activity", async () => {
    const { pageId, member } = await fixture(true);
    await env.DB.prepare("UPDATE round2_runtime SET activity_enabled=0 WHERE id=1").run();
    await env.DB.batch([
      env.DB.prepare(
        "WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<99) INSERT INTO pages(id,workspace_id,space_id,parent_id,kind,position,title,created_by,updated_by,created_at,updated_at) SELECT list.id||'-recovery-'||printf('%03d',n.value),list.workspace_id,list.space_id,list.id,'document',printf('a%03d',n.value),'Task',?,?,1,1 FROM n JOIN pages list ON list.id=?",
      ).bind(member.user.id, member.user.id, pageId),
      env.DB.prepare(
        "WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<99) INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) SELECT printf('recovery-row%03d',value),?,value,?,1,1 FROM n",
      ).bind(pageId, member.user.id),
      env.DB.prepare(
        "INSERT INTO table_row_pages(row_id,page_id,created_at) SELECT id,?||'-recovery-'||substr(id,-3),1 FROM table_rows WHERE page_id=?",
      ).bind(pageId, pageId),
      env.DB.prepare(
        "INSERT INTO table_cells(row_id,column_id,select_value,json_value,updated_at) SELECT id,?||'-status',?||'-todo',json_quote(?||'-todo'),1 FROM table_rows WHERE page_id=?",
      ).bind(pageId, pageId, pageId, pageId),
    ]);
    await enableTableAuthority(env, member, pageId);
    await env.DB.prepare(
      "CREATE TRIGGER hold_many_statuses BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      const pending = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "bulk",
          operationId: "many-statuses",
          payload: {
            commands: Array.from({ length: 100 }, (_v, i) => ({
              kind: "update_cells",
              payload: {
                rowId: `recovery-row${i.toString().padStart(3, "0")}`,
                values: { [`${pageId}-status`]: `${pageId}-doing` },
              },
            })),
          },
        },
        { taskMutation: true },
      );
      const checkpoint = (await queryTable(env, member, pageId)).rows[0]!.editedAt;
      await changeProjection(pageId, [{ sql: "DELETE FROM table_rows WHERE page_id=?", binds: [pageId] }]);
      await env.DB.prepare("DROP TRIGGER hold_many_statuses").run();
      await env.DB.prepare("UPDATE round2_runtime SET activity_enabled=1 WHERE id=1").run();
      expect(
        await runInDurableObject(stub, (instance) =>
          (instance as unknown as { project(recover: boolean): Promise<boolean> }).project(true),
        ),
      ).toBe(false);
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_row_pages WHERE row_id='recovery-row000'", binds: [] },
      ]);
      await expect(
        runInDurableObject(stub, (instance) =>
          (instance as unknown as { project(recover: boolean): Promise<boolean> }).project(true),
        ),
      ).rejects.toMatchObject({ code: "table_projection_blocked" });
      await runInDurableObject(stub, (_instance, state) => {
        const event = state.storage.sql
          .exec<{ value: string; next_step: number }>(
            "SELECT value,next_step FROM events WHERE revision=?",
            pending.revision,
          )
          .one();
        expect(JSON.parse(event.value).recovery).toBeUndefined();
        expect(JSON.parse(event.value).recoveryRequired).toEqual({
          generation: 1,
          revision: pending.revision,
          position: 0,
        });
        expect(event.next_step).toBe(0);
      });
      expect(
        await env.DB.prepare(
          "SELECT count(*) count FROM workspace_activity WHERE workspace_id=? AND event_type='task_status_changed'",
        )
          .bind(member.workspace.id)
          .first(),
      ).toEqual({ count: 0 });
      expect(
        await runInDurableObject(stub, (instance) =>
          (instance as unknown as { project(recover: boolean): Promise<boolean> }).project(true),
        ),
      ).toBe(false);
      expect(
        await runInDurableObject(stub, (instance) =>
          (instance as unknown as { project(recover: boolean): Promise<boolean> }).project(true),
        ),
      ).toBe(true);
      expect(
        await env.DB.prepare(
          "SELECT count(*) count FROM workspace_activity WHERE workspace_id=? AND event_type='task_status_changed' AND created_at=?",
        )
          .bind(member.workspace.id, checkpoint)
          .first(),
      ).toEqual({ count: 100 });
      expect(
        await env.DB.prepare(
          "SELECT count(*) count FROM table_row_pages WHERE row_id IN (SELECT id FROM table_rows WHERE page_id=?)",
        )
          .bind(pageId)
          .first(),
      ).toEqual({ count: 100 });
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_many_statuses").run();
      await env.DB.prepare("UPDATE round2_runtime SET activity_enabled=0 WHERE id=1").run();
    }
  });
  it("rejects a foreign row claim even when the recovered task's parent row exists", async () => {
    const { pageId, member } = await fixture(true);
    const foreign = await fixture();
    await enableTableAuthority(env, member, pageId);
    const task = await mutateTask(env, member, pageId, null, {
      operationId: "claim-task",
      expectedRevision: 1,
      title: "Task",
    });
    await env.DB.prepare(
      "CREATE TRIGGER hold_claim_recovery BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      await expect(
        mutateTask(env, member, pageId, task.rowId, {
          operationId: "claim-status",
          expectedRevision: 2,
          status: "doing",
        }),
      ).rejects.toMatchObject({ code: "task_projection_pending" });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_row_pages WHERE row_id=?", binds: [task.rowId] },
        { sql: "DELETE FROM table_select_options WHERE id=?", binds: [`${pageId}-doing`] },
        { sql: "UPDATE table_id_claims SET page_id=? WHERE kind='row' AND id=?", binds: [foreign.pageId, task.rowId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_claim_recovery").run();
      await expect(repairTableProjection(env, member, pageId)).rejects.toMatchObject({
        code: "table_projection_blocked",
      });
      expect(await env.DB.prepare("SELECT page_id FROM table_rows WHERE id=?").bind(task.rowId).first()).toEqual({
        page_id: pageId,
      });
      expect(
        await env.DB.prepare("SELECT page_id FROM table_id_claims WHERE kind='row' AND id=?").bind(task.rowId).first(),
      ).toEqual({ page_id: foreign.pageId });
      expect(
        await env.DB.prepare("SELECT page_id FROM table_row_pages WHERE row_id=?").bind(task.rowId).first(),
      ).toBeNull();
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "repairing", projected_revision: 2 });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_claim_recovery").run();
    }
  });
  it("cancels an atomic publication when its original guard fails after foreign-key recovery", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "choice", name: "Choice", type: "select" });
    await write(pageId, member, "add_option", { columnId: "choice", id: "done", label: "Done" });
    await env.DB.prepare(
      "CREATE TRIGGER hold_cancellable_fk BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "create_row",
          operationId: "cancellable-fk",
          payload: { id: "unpublished-row", values: { choice: "done" } },
        },
        {
          effectsAfter: [
            { sql: "INSERT OR REPLACE INTO table_publication_guards(page_id,ok) VALUES(?,0)", binds: [pageId] },
          ],
          cancelRowOnPublicationFailure: "unpublished-row",
        },
      );
      expect(pending.projectionPending).toBe(true);
      await changeProjection(pageId, [{ sql: "DELETE FROM table_select_options WHERE id='done'", binds: [] }]);
      await env.DB.prepare("DROP TRIGGER hold_cancellable_fk").run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect((await queryTable(env, member, pageId)).rowCount).toBe(0);
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const receipt = JSON.parse(
          state.storage.sql
            .exec<{ result: string }>("SELECT result FROM receipts WHERE operation_id='cancellable-fk'")
            .one().result,
        );
        expect(receipt.result.publicationFailed).toBe(true);
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_cancellable_fk").run();
    }
  });
  it("promotes a joined ordinary drain to recovery after the original foreign-key failure", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { title: "Before" } });
    await env.DB.prepare(
      "CREATE TRIGGER hold_joined_drain BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      await write(pageId, member, "update_cells", { rowId: "row-a", values: { title: "After" } });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_columns WHERE id='title' AND page_id=?", binds: [pageId] },
      ]);
      await env.DB.prepare("DROP TRIGGER hold_joined_drain").run();
      await runInDurableObject(env.TABLE.getByName(pageId), async (instance) => {
        const internal = instance as unknown as { env: Env; project(recover?: boolean): Promise<boolean> };
        const original = internal.env;
        let entered!: () => void, release!: () => void;
        const started = new Promise<void>((resolve) => {
          entered = resolve;
        });
        const resumed = new Promise<void>((resolve) => {
          release = resolve;
        });
        let delayed = false;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "batch")
                return async (statements: D1PreparedStatement[]) => {
                  if (!delayed) {
                    delayed = true;
                    entered();
                    await resumed;
                  }
                  return target.batch(statements);
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          const ordinary = internal.project();
          await started;
          const recovery = internal.project(true);
          release();
          const outcomes = await Promise.allSettled([ordinary, recovery]);
          expect(outcomes[0]).toMatchObject({ status: "rejected" });
          expect(outcomes[1]).toEqual({ status: "fulfilled", value: true });
        } finally {
          internal.env = original;
        }
      });
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_joined_drain").run();
    }
  });
  it("continues missing-parent recovery in durable batches before advancing the event", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "number", name: "Number", type: "number" });
    await writeRows(
      pageId,
      member,
      Array.from({ length: 205 }, (_v, index) => ({
        kind: "create_row",
        payload: { id: `bounded-${index.toString().padStart(3, "0")}`, values: { number: index } },
      })),
    );
    await env.DB.prepare(
      "CREATE TRIGGER hold_bounded_parents BEFORE INSERT ON table_computed_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "create_column", {
        id: "formula",
        name: "Formula",
        type: "formula",
        source: 'prop("Number") * 2',
      });
      await addEffect(pageId, pending.revision);
      await changeProjection(pageId, [{ sql: "DELETE FROM table_rows WHERE page_id=?", binds: [pageId] }]);
      await env.DB.prepare("DROP TRIGGER hold_bounded_parents").run();
      const requests = await runInDurableObject(env.TABLE.getByName(pageId), async (instance) => {
        const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
        const original = internal.env;
        let prepared = 0;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "prepare")
                return (sql: string) => {
                  prepared++;
                  return target.prepare(sql);
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          expect(await internal.resumeRepair()).toEqual({ pending: true });
          return prepared;
        } finally {
          internal.env = original;
        }
      });
      expect(requests).toBeLessThan(50);
      expect(
        await env.DB.prepare("SELECT count(*) count FROM table_rows WHERE page_id=?").bind(pageId).first(),
      ).toEqual({ count: 100 });
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const event = state.storage.sql
          .exec<{ value: string; next_step: number }>(
            "SELECT value,next_step FROM events WHERE revision=?",
            pending.revision,
          )
          .one();
        expect(event.next_step).toBe(0);
        expect(JSON.parse(event.value).recovery).toMatchObject({
          generation: 1,
          revision: pending.revision,
          position: 0,
          table: "table_rows",
        });
        expect(
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value)
            .projectedRevision,
        ).toBe(pending.revision - 1);
      });
      await changeProjection(pageId, [
        { sql: "DELETE FROM table_rows WHERE id='bounded-000' AND page_id=?", binds: [pageId] },
      ]);
      await requestRepairTableProjection(env, member, pageId);
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
        code: "table_projection_blocked",
      });
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const event = state.storage.sql
          .exec<{ value: string; next_step: number }>(
            "SELECT value,next_step FROM events WHERE revision=?",
            pending.revision,
          )
          .one();
        expect(JSON.parse(event.value).recovery).toBeUndefined();
        expect(event.next_step).toBe(0);
      });
      await expect(requestRepairTableProjection(env, member, pageId)).resolves.toMatchObject({
        repair: { state: "pending" },
        verification: null,
      });
      await finishAlarmRepair(pageId);
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_bounded_parents").run();
    }
  });
  it.each(["generation", "revision", "position"] as const)(
    "blocks a recovery cursor with a mismatched %s and clears it on owner retry",
    async (field) => {
      const { pageId, member } = await fixture();
      await enableTableAuthority(env, member, pageId);
      await write(pageId, member, "create_column", { id: "cursor-title", name: "Title", type: "text" });
      await write(pageId, member, "create_row", { id: "cursor-row", values: { "cursor-title": "Before" } });
      await env.DB.prepare(
        "CREATE TRIGGER hold_cursor_validation BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
      ).run();
      try {
        const pending = await write(pageId, member, "update_cells", {
          rowId: "cursor-row",
          values: { "cursor-title": "After" },
        });
        await addEffect(pageId, pending.revision);
        await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
          const event = state.storage.sql
            .exec<{ value: string }>("SELECT value FROM events WHERE revision=?", pending.revision)
            .one();
          const recovery = {
            generation: 1,
            revision: pending.revision,
            position: 0,
            table: "table_rows",
            key: "table_rows:cursor-row",
          };
          recovery[field]++;
          state.storage.sql.exec(
            "UPDATE events SET value=? WHERE revision=?",
            JSON.stringify({ ...JSON.parse(event.value), recovery }),
            pending.revision,
          );
        });
        await changeProjection(pageId, [
          { sql: "DELETE FROM table_columns WHERE id='cursor-title' AND page_id=?", binds: [pageId] },
        ]);
        await env.DB.prepare("DROP TRIGGER hold_cursor_validation").run();
        await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
          code: "table_projection_blocked",
        });
        expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "blocked", phase: "blocked" });
        expect(await env.DB.prepare("SELECT title FROM pages WHERE id=?").bind(pageId).first()).toEqual({
          title: "Tasks",
        });
        expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
        expect(await env.DB.prepare("SELECT title FROM pages WHERE id=?").bind(pageId).first()).toEqual({
          title: "Tasks effect",
        });
      } finally {
        await env.DB.prepare("DROP TRIGGER IF EXISTS hold_cursor_validation").run();
      }
    },
  );
  it("does not cancel a row for an unrelated error mentioning the publication constraint", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "error-title", name: "Title", type: "text" });
    await env.DB.prepare(
      "CREATE TRIGGER unrelated_publication_error BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary table_publication_conflict from another subsystem'); END",
    ).run();
    try {
      const result = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "create_row",
          operationId: "unrelated-error",
          payload: { id: "unrelated-row", values: { "error-title": "Keep" } },
        },
        { cancelRowOnPublicationFailure: "unrelated-row" },
      );
      expect(result.projectionPending).toBe(true);
      expect(result.result.publicationFailed).toBeUndefined();
      expect((await queryTable(env, member, pageId)).rowCount).toBe(1);
      await env.DB.prepare("DROP TRIGGER unrelated_publication_error").run();
      await advanceTableAlarm(env.TABLE.getByName(pageId));
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS unrelated_publication_error").run();
    }
  });
  it("preserves deliberate repair verification status, code, and safe details", async () => {
    const { pageId } = await fixture();
    await runInDurableObject(env.TABLE.getByName(pageId), async (instance) => {
      const internal = instance as unknown as { verification(): Promise<unknown> },
        original = internal.verification;
      internal.verification = async () => {
        throw new HttpError(422, "table_limit", "This table exceeds the verification row limit.", { limit: 20_000 });
      };
      try {
        const response = await instance.fetch(
          new Request("https://table.internal/verify", { headers: { "x-table-internal": env.BETTER_AUTH_SECRET } }),
        );
        expect(response.status).toBe(422);
        expect(await response.json()).toEqual({
          error: {
            code: "table_limit",
            message: "This table exceeds the verification row limit.",
            details: { limit: 20_000 },
          },
        });
      } finally {
        internal.verification = original;
      }
    });
  });

  it("sanitizes and logs unexpected authority exceptions", async () => {
    const { pageId } = await fixture();
    const error = new Error("D1_ERROR: private connection diagnostics");
    const output = vi.spyOn(logger, "error");
    try {
      await runInDurableObject(env.TABLE.getByName(pageId), async (instance) => {
        const internal = instance as unknown as { env: Env };
        const original = internal.env;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, key) {
              if (key === "prepare")
                return () => {
                  throw error;
                };
              const value = Reflect.get(target, key, target);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          const response = await instance.fetch(
            new Request("https://table.internal/deletion-evidence?deletionJob=job&stopTarget=target&generation=1", {
              headers: { "x-table-internal": env.BETTER_AUTH_SECRET },
            }),
          );
          expect(response.status).toBe(500);
          const body = await response.text();
          expect(body).not.toContain("D1_ERROR");
          expect(body).toContain("table_failed");
        } finally {
          internal.env = original;
        }
      });
      expect(output).toHaveBeenCalledWith(
        "table.request.unhandled_error",
        "table",
        expect.any(String),
        expect.objectContaining({ tableId: pageId }),
        error,
      );
    } finally {
      output.mockRestore();
    }
  });

  it.each(["published", "wrong generation", "unconfirmed", "multi-step", "malformed artifact"])(
    "recovers a completed cancellable checkpoint only when %s",
    async (mode) => {
      const { pageId, member } = await fixture();
      await enableTableAuthority(env, member, pageId);
      await write(pageId, member, "create_column", { id: "checkpoint-title", name: "Title", type: "text" });
      await env.DB.prepare(
        "CREATE TRIGGER hold_checkpoint BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
      ).run();
      const pending = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "create_row",
          operationId: "checkpoint-row",
          payload: { id: "checkpoint-row", values: { "checkpoint-title": "Keep" } },
        },
        { cancelRowOnPublicationFailure: "checkpoint-row" },
      );
      const retainedCount = await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
        const internal = instance as unknown as {
          project(): Promise<boolean>;
          finishProjectionEvent(revision: number, workspaceId: string, pageId: string): Promise<void>;
        };
        const finish = internal.finishProjectionEvent;
        internal.finishProjectionEvent = async () => {
          throw new Error("Interrupted before local publication finalization");
        };
        try {
          await state.storage.deleteAlarm();
          await env.DB.prepare("DROP TRIGGER hold_checkpoint").run();
          await expect(internal.project()).rejects.toThrow("Interrupted before local publication finalization");
        } finally {
          internal.finishProjectionEvent = finish;
        }
        expect(
          state.storage.sql
            .exec<{ next_step: number }>("SELECT next_step FROM events WHERE revision=?", pending.revision)
            .one().next_step,
        ).toBe(1);
        const artifacts = state.storage.sql
          .exec<{ position: number }>("SELECT position FROM projection_steps WHERE revision=?", pending.revision)
          .toArray();
        expect(artifacts.some((step) => step.position < 0)).toBe(true);
        expect(artifacts.filter((step) => step.position >= 0)).toEqual([{ position: 0 }]);
        if (mode === "multi-step")
          state.storage.sql.exec("INSERT INTO projection_steps VALUES(?,1,'[]')", pending.revision);
        if (mode === "malformed artifact")
          state.storage.sql.exec(
            "UPDATE projection_steps SET value='{' WHERE revision=? AND position=0",
            pending.revision,
          );
        return artifacts.length + Number(mode === "multi-step");
      });
      if (mode === "wrong generation")
        await env.DB.prepare("UPDATE table_authority SET generation=generation+1 WHERE page_id=?").bind(pageId).run();
      if (mode === "unconfirmed")
        await env.DB.prepare("UPDATE table_authority SET projected_revision=? WHERE page_id=?")
          .bind(pending.revision - 1, pageId)
          .run();
      const publication = await env.DB.prepare(
        "SELECT generation,projected_revision FROM table_authority WHERE page_id=?",
      )
        .bind(pageId)
        .first();
      await env.DB.prepare(
        "CREATE TRIGGER reject_checkpoint_replay BEFORE INSERT ON table_rows WHEN NEW.id='checkpoint-row' BEGIN SELECT RAISE(ABORT,'publication_replayed'); END",
      ).run();
      try {
        await evictDurableObject(env.TABLE.getByName(pageId));
        const recovered = await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
          const internal = instance as unknown as { project(): Promise<boolean> };
          const success = await internal.project().then(
            () => true,
            (error: unknown) => {
              if ((error as { code?: string }).code !== "table_projection_blocked") throw error;
              return false;
            },
          );
          return {
            success,
            meta: JSON.parse(
              state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
            ),
            steps: state.storage.sql
              .exec("SELECT revision FROM projection_steps WHERE revision=?", pending.revision)
              .toArray().length,
          };
        });
        expect(recovered.success).toBe(mode === "published");
        expect(recovered.meta.projectedRevision).toBe(mode === "published" ? pending.revision : pending.revision - 1);
        expect(recovered.steps).toBe(mode === "published" ? 0 : retainedCount);
        expect(
          await env.DB.prepare("SELECT generation,projected_revision FROM table_authority WHERE page_id=?")
            .bind(pageId)
            .first(),
        ).toEqual(publication);
        expect(await env.DB.prepare("SELECT id FROM table_rows WHERE id='checkpoint-row'").first()).toEqual({
          id: "checkpoint-row",
        });
        const later =
          mode === "published"
            ? await write(pageId, member, "create_column", { id: "later", name: "Later", type: "text" })
            : undefined;
        expect(later?.projectionPending).toBe(mode === "published" ? false : undefined);
      } finally {
        await env.DB.prepare("DROP TRIGGER reject_checkpoint_replay").run();
      }
    },
  );

  it("blocks a multi-step cancellable artifact before legacy normalization can merge it", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "atomic-title", name: "Title", type: "text" });
    await env.DB.prepare(
      "CREATE TRIGGER hold_atomic_artifact BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "create_row",
          operationId: "multi-step-cancel",
          payload: { id: "atomic-row", values: { "atomic-title": "Keep" } },
        },
        { cancelRowOnPublicationFailure: "atomic-row" },
      );
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const step = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position=0",
            pending.revision,
          )
          .one();
        const statements = JSON.parse(step.value) as ProjectionStatement[];
        state.storage.sql.exec(
          "UPDATE projection_steps SET value=? WHERE revision=? AND position=0",
          JSON.stringify(statements.slice(0, 1)),
          pending.revision,
        );
        state.storage.sql.exec(
          "INSERT INTO projection_steps VALUES(?,1,?)",
          pending.revision,
          JSON.stringify(statements.slice(1)),
        );
        state.storage.sql.exec("UPDATE events SET value='[]' WHERE revision=?", pending.revision);
      });
      await env.DB.prepare("DROP TRIGGER hold_atomic_artifact").run();
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
        code: "table_projection_blocked",
      });
      expect((await queryTable(env, member, pageId)).rowCount).toBe(1);
      expect(await tableRegistryForTest(pageId)).toMatchObject({ projected_revision: pending.revision - 1 });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_atomic_artifact").run();
    }
  });
  it("blocks an originally atomic cancellable artifact that normalization splits before any D1 effects", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "split-title", name: "Title", type: "text" });
    await env.DB.prepare(
      "CREATE TRIGGER hold_split_artifact BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "create_row",
          operationId: "split-cancel",
          payload: { id: "split-row", values: { "split-title": "Keep" } },
        },
        { cancelRowOnPublicationFailure: "split-row" },
      );
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const statements = JSON.parse(
          state.storage.sql
            .exec<{ value: string }>(
              "SELECT value FROM projection_steps WHERE revision=? AND position=0",
              pending.revision,
            )
            .one().value,
        ) as ProjectionStatement[];
        const sql = statements.find((statement) => statement.sql.startsWith("INSERT INTO table_cells("))!.sql;
        const content = '"'.repeat(1000);
        const expanded = Array.from({ length: 100 }, () => ({
          sql,
          binds: ["split-row", "split-title", content, content, null, null, null, null, JSON.stringify(content), 1, 1],
        }));
        expect(new TextEncoder().encode(JSON.stringify(expanded)).byteLength).toBeLessThan(1_000_000);
        state.storage.sql.exec(
          "UPDATE projection_steps SET value=? WHERE revision=? AND position=0",
          JSON.stringify(expanded),
          pending.revision,
        );
        state.storage.sql.exec("UPDATE events SET value='[]' WHERE revision=?", pending.revision);
      });
      await env.DB.prepare("DROP TRIGGER hold_split_artifact").run();
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({
        code: "table_projection_blocked",
      });
      expect((await queryTable(env, member, pageId)).rows[0]?.cells["split-title"]).toBe("Keep");
      expect(await tableRegistryForTest(pageId)).toMatchObject({ projected_revision: pending.revision - 1 });
      expect(await env.DB.prepare("SELECT id FROM table_rows WHERE id='split-row'").first()).toBeNull();
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        expect(
          state.storage.sql
            .exec("SELECT count(*) count FROM projection_steps WHERE revision=? AND position>=0", pending.revision)
            .one(),
        ).toEqual({ count: 2 });
        expect(state.storage.sql.exec("SELECT next_step FROM events WHERE revision=?", pending.revision).one()).toEqual(
          { next_step: 0 },
        );
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_split_artifact").run();
    }
  });
  it("preserves a published canonical row when an atomic commit acknowledgment reports a conflict", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await env.DB.prepare(
      "CREATE TRIGGER hold_lost_publication BEFORE INSERT ON table_rows BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await tableCommand(
        env,
        member,
        pageId,
        {
          kind: "create_row",
          operationId: "lost-publication",
          payload: { id: "published-row" },
        },
        { cancelRowOnPublicationFailure: "published-row" },
      );
      await env.DB.prepare("DROP TRIGGER hold_lost_publication").run();
      await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
        const internal = instance as unknown as { env: Env; project(): Promise<boolean> },
          original = internal.env;
        let committed = false;
        internal.env = {
          ...original,
          DB: new Proxy(original.DB, {
            get(target, property) {
              if (property === "batch")
                return async (statements: D1PreparedStatement[]) => {
                  const result = await target.batch(statements);
                  if (!committed) {
                    committed = true;
                    throw Object.assign(new Error("Lost committed publication acknowledgment"), {
                      status: 409,
                      code: "table_publication_conflict",
                    });
                  }
                  return result;
                };
              const value = Reflect.get(target, property);
              return typeof value === "function" ? value.bind(target) : value;
            },
          }),
        };
        try {
          await expect(internal.project()).rejects.toMatchObject({ code: "table_publication_conflict" });
          expect(state.storage.sql.exec("SELECT id FROM rows WHERE id='published-row'").one()).toEqual({
            id: "published-row",
          });
          expect(
            state.storage.sql.exec("SELECT next_step FROM events WHERE revision=?", pending.revision).one(),
          ).toEqual({ next_step: 0 });
          const receipt = JSON.parse(
            state.storage.sql
              .exec<{ result: string }>("SELECT result FROM receipts WHERE operation_id='lost-publication'")
              .one().result,
          );
          expect(receipt.result.publicationFailed).toBeUndefined();
          expect(await tableRegistryForTest(pageId)).toMatchObject({ projected_revision: pending.revision });
        } finally {
          internal.env = original;
        }
      });
      expect(await env.DB.prepare("SELECT id FROM table_rows WHERE id='published-row'").first()).toEqual({
        id: "published-row",
      });
      expect((await queryTable(env, member, pageId)).rowCount).toBe(1);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_lost_publication").run();
    }
  });
  it("bounds header validation and publication to100 entities per repair turn", async () => {
    const { pageId, member } = await fixture();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,type,position,config_json) VALUES('many-options',?,'Options','select',0,'{}')",
      ).bind(pageId),
      env.DB.prepare(
        "WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<249) INSERT INTO table_select_options(id,column_id,label,color,position) SELECT printf('header-option-%03d',value),'many-options',printf('Option %d',value),'gray',value FROM n",
      ),
    ]);
    await env.DB.prepare(
      "INSERT INTO table_columns(id,page_id,name,type,position) VALUES('late-header',?,'Late header','text',1)",
    )
      .bind(pageId)
      .run();
    await enableTableAuthority(env, member, pageId);
    await changeProjection(pageId, [
      { sql: "UPDATE table_select_options SET label='Unrepaired' WHERE column_id='many-options'", binds: [] },
    ]);
    const requests = await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
      const internal = instance as unknown as { env: Env; resumeRepair(): Promise<unknown> };
      const original = internal.env;
      let prepared = 0;
      internal.env = {
        ...original,
        DB: new Proxy(original.DB, {
          get(target, property) {
            if (property === "prepare")
              return (sql: string) => {
                prepared++;
                return target.prepare(sql);
              };
            const value = Reflect.get(target, property);
            return typeof value === "function" ? value.bind(target) : value;
          },
        }),
      };
      try {
        expect(await internal.resumeRepair()).toEqual({ pending: true });
        const meta = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        );
        expect(meta).toMatchObject({
          projectedRevision: 1,
          repairIntent: { phase: "headers", version: 4, headerStep: 1 },
        });
        return prepared;
      } finally {
        internal.env = original;
      }
    });
    expect(requests).toBeLessThan(30);
    expect(
      await env.DB.prepare("SELECT name_key FROM table_columns WHERE id='late-header'").first("name_key"),
    ).toBeNull();
    await expect(write(pageId, member, "save_view", { name: "Blocked during headers" })).rejects.toMatchObject({
      code: "table_projection_repairing",
    });
    await expect(env.DB.prepare("UPDATE table_columns SET name='Unsafe' WHERE id='late-header'").run()).rejects.toThrow(
      "table_authority_required",
    );
    const published = await env.DB.prepare(
      "SELECT count(*) count FROM table_select_options WHERE column_id='many-options' AND label<>'Unrepaired'",
    ).first<{ count: number }>();
    expect(published!.count).toBeGreaterThan(0);
    expect(published!.count).toBeLessThanOrEqual(100);
    const other = await fixture();
    await changeProjection(pageId, [
      { sql: "UPDATE table_columns SET page_id=? WHERE id='late-header'", binds: [other.pageId] },
    ]);
    await finishAlarmRepair(pageId);
    expect((await tableRepairStatus(env, pageId)).state).toBe("blocked");
    await expect(write(pageId, member, "save_view", { name: "Still blocked" })).rejects.toMatchObject({
      code: "table_projection_repairing",
    });
    expect(
      await env.DB.prepare("SELECT name_key FROM table_columns WHERE id='late-header'").first("name_key"),
    ).toBeNull();
    await changeProjection(pageId, [
      { sql: "UPDATE table_columns SET page_id=? WHERE id='late-header'", binds: [pageId] },
    ]);
    await evictDurableObject(env.TABLE.getByName(pageId));
    await requestRepairTableProjection(env, member, pageId);
    await finishAlarmRepair(pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    expect(
      await env.DB.prepare("SELECT count(*) count FROM table_columns WHERE page_id=? AND name_key IS NULL")
        .bind(pageId)
        .first("count"),
    ).toBe(0);
    expect(await env.DB.prepare("SELECT name_key FROM table_columns WHERE id='late-header'").first("name_key")).toBe(
      "late header",
    );
  });
  it("checkpoints discarded pure SQL only at bounded traversal boundaries", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const pending = await queueLongPureRepair(pageId, member);
    const writes = await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
      const internal = instance as unknown as { putMeta(meta: unknown): void; resumeRepair(): Promise<unknown> };
      const original = internal.putMeta;
      let count = 0;
      internal.putMeta = (meta) => {
        count++;
        original.call(internal, meta);
      };
      try {
        expect(await internal.resumeRepair()).toEqual({ pending: true });
        const meta = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        );
        expect(meta).toMatchObject({
          projectedRevision: pending.revision - 1,
          repairIntent: {
            version: 4,
            pureFrom: pending.revision,
            phase: "bookkeeping",
            bookkeeping: { revision: pending.revision, position: 0, statement: 99 },
          },
        });
        return count;
      } finally {
        internal.putMeta = original;
      }
    });
    expect(writes).toBeLessThan(8);
    await finishAlarmRepair(pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it("captures only touched-row preimages for a bulk without formulas", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await writeRows(
      pageId,
      member,
      Array.from({ length: 150 }, (_v, index) => ({
        kind: "create_row",
        payload: { id: `untouched-${index}`, values: { title: "Before" } },
      })),
    );
    await env.DB.prepare(
      "CREATE TRIGGER hold_sparse_bulk BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'temporary_failure'); END",
    ).run();
    try {
      const pending = await write(pageId, member, "bulk", {
        commands: [{ kind: "update_cells", payload: { rowId: "untouched-0", values: { title: "After" } } }],
      });
      await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
        const records = state.storage.sql
          .exec<{ value: string }>(
            "SELECT value FROM projection_steps WHERE revision=? AND position<0",
            pending.revision,
          )
          .toArray()
          .flatMap((chunk) => JSON.parse(chunk.value).records);
        expect(records.filter((record: { table: string }) => record.table === "table_rows")).toHaveLength(1);
      });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_sparse_bulk").run();
    }
  });
  it("parks repair after one automatic rebuild and permits an explicit owner reset", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { title: "Canonical" } });
    await env.DB.prepare(
      "CREATE TRIGGER permanent_parity_mismatch AFTER UPDATE ON table_cells WHEN NEW.text_value IS NOT 'Corrupt' BEGIN UPDATE table_cells SET text_value='Corrupt',json_value=json_quote('Corrupt') WHERE row_id=NEW.row_id AND column_id=NEW.column_id; END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      await expect(requestRepairTableProjection(env, member, pageId)).resolves.toMatchObject({
        repair: { state: "pending" },
        verification: null,
      });
      expect(await advanceTableAlarm(stub)).toBe(true);
      expect(await advanceTableAlarm(stub)).toBe(true);
      await runInDurableObject(stub, (_instance, state) => {
        const intent = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        ).repairIntent;
        expect(intent).toMatchObject({ phase: "headers", mismatches: 1 });
        expect(intent.hashes.canonicalHash).not.toBe(intent.hashes.projectionHash);
      });
      // An explicit owner retry resets the budget even before repair is parked.
      await expect(requestRepairTableProjection(env, member, pageId)).resolves.toMatchObject({
        repair: { state: "pending" },
        verification: null,
      });
      expect(await advanceTableAlarm(stub)).toBe(true);
      expect(await advanceTableAlarm(stub)).toBe(true);
      await runInDurableObject(stub, (_instance, state) => {
        expect(
          JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value)
            .repairIntent,
        ).toMatchObject({ phase: "headers", mismatches: 1 });
      });
      await finishAlarmRepair(pageId);
      await evictDurableObject(stub);
      await runInDurableObject(stub, (_instance, state) => {
        const intent = JSON.parse(
          state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE id=1").one().value,
        ).repairIntent;
        expect(intent).toMatchObject({ phase: "blocked", mismatches: 2, blocked: { resumePhase: "headers" } });
      });
      expect((await repairRefreshState(stub)).repair).toBeNull();
      await env.DB.prepare("DROP TRIGGER permanent_parity_mismatch").run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS permanent_parity_mismatch").run();
    }
  });
  it("appends options after surviving positions and repairs legacy ties in canonical order", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "choices", name: "Choices", type: "select" });
    for (const [optionId, label] of [
      ["first", "First"],
      ["middle", "Middle"],
      ["z-last", "Last"],
    ])
      await write(pageId, member, "add_option", { columnId: "choices", id: optionId, label });
    await write(pageId, member, "delete_option", { columnId: "choices", optionId: "first" });
    await write(pageId, member, "add_option", { columnId: "choices", id: "a-new", label: "New" });
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      const column = JSON.parse(
        state.storage.sql.exec<{ value: string }>("SELECT value FROM properties WHERE id='choices'").one().value,
      );
      column.options.at(-1).position = 2;
      state.storage.sql.exec("UPDATE properties SET value=? WHERE id='choices'", JSON.stringify(column));
    });
    const before = (await queryTable(env, member, pageId)).revision;
    expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
    const repaired = await queryTable(env, member, pageId);
    expect(repaired.revision).toBe(before + 1);
    expect(repaired.columns[0]?.options.map((option) => [option.id, option.position])).toEqual([
      ["middle", 0],
      ["z-last", 1],
      ["a-new", 2],
    ]);
    expect((await repairTableProjection(env, member, pageId)).revision).toBe(repaired.revision);
  });
  it("removes deleted visibility references and heals inherited legacy view defaults", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "old", name: "Old", type: "text" });
    await write(pageId, member, "create_column", { id: "keep", name: "Keep", type: "text" });
    await write(pageId, member, "save_view", { id: "grid", name: "Grid" });
    await write(pageId, member, "delete_column", { columnId: "old" });
    const current = await queryTable(env, member, pageId, "viewId=grid");
    expect(current.invalidView).toBe(false);
    expect(current.view!.visibleColumnIds).toEqual(["keep"]);
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      const view = JSON.parse(
        state.storage.sql.exec<{ value: string }>("SELECT value FROM views WHERE id='grid'").one().value,
      );
      view.visibleColumnIds.push("legacy-missing");
      state.storage.sql.exec("UPDATE views SET value=? WHERE id='grid'", JSON.stringify(view));
    });
    await write(pageId, member, "save_view", { id: "grid", revision: current.view!.revision, name: "Renamed" });
    expect((await queryTable(env, member, pageId, "viewId=grid")).view!.visibleColumnIds).toEqual(["keep"]);
  });
  it("converts selected options to displayed labels and reports deleted option failures", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "status", name: "Status", type: "status" });
    await write(pageId, member, "add_option", { columnId: "status", id: "opaque-done", label: "Done" });
    await write(pageId, member, "add_option", { columnId: "status", id: "opaque-gone", label: "Gone" });
    await write(pageId, member, "create_row", { id: "done-row", values: { status: "opaque-done" } });
    await write(pageId, member, "create_row", { id: "gone-row", values: { status: "opaque-gone" } });
    await write(pageId, member, "delete_option", { columnId: "status", optionId: "opaque-gone" });
    const property = (await queryTable(env, member, pageId)).columns.find((column) => column.id === "status")!;
    const preview = await write(pageId, member, "prepare_type", {
      columnId: "status",
      type: "text",
      revision: property.revision,
    });
    expect(preview.result.conversion).toMatchObject({ converted: 1, failures: 1 });
    await expect(write(pageId, member, "add_option", { columnId: "status", label: "Later" })).rejects.toMatchObject({
      code: "property_conversion_pending",
    });
    await expect(
      write(pageId, member, "delete_option", { columnId: "status", optionId: "opaque-done" }),
    ).rejects.toMatchObject({ code: "property_conversion_pending" });
    const conversion = preview.result.conversion as { id: string };
    await write(pageId, member, "commit_type", { columnId: "status", conversionId: conversion.id, clearInvalid: true });
    const rows = (await queryTable(env, member, pageId)).rows;
    expect(rows.find((row) => row.id === "done-row")?.cells.status).toBe("Done");
    expect(rows.find((row) => row.id === "gone-row")?.cells.status).toBeNull();
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it("refreshes explicit option-label formulas including literal IDs on option changes", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "status", name: "Status", type: "status" });
    await write(pageId, member, "create_column", {
      id: "label",
      name: "Label",
      type: "formula",
      source: 'OptionLabel("later")',
    });
    await write(pageId, member, "create_row", { values: {} });
    expect((await queryTable(env, member, pageId)).rows[0]?.computedCells?.label?.value).toMatchObject({
      __err: "MISSING_PROP",
    });
    await write(pageId, member, "add_option", { columnId: "status", id: "later", label: "Done" });
    expect((await queryTable(env, member, pageId)).rows[0]?.computedCells?.label?.value).toBe("Done");
    await write(pageId, member, "delete_option", { columnId: "status", optionId: "later" });
    expect((await queryTable(env, member, pageId)).rows[0]?.computedCells?.label?.value).toMatchObject({
      __err: "MISSING_PROP",
    });
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it.each(["fence", "headers", "rows", "verify"] as const)(
    "resumes interrupted repair %s from an alarm after eviction",
    async (phase) => {
      const { pageId, member } = await fixture();
      await enableTableAuthority(env, member, pageId);
      await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
      await write(pageId, member, "create_row", { id: "row-a", values: { title: "First" } });
      await write(pageId, member, "create_row", { id: "row-b", values: { title: "Second" } });
      const trigger =
        phase === "fence"
          ? "BEFORE UPDATE OF state ON table_authority WHEN NEW.state='repairing'"
          : phase === "headers"
            ? "BEFORE INSERT ON table_columns"
            : phase === "rows"
              ? "BEFORE INSERT ON table_cells WHEN NEW.row_id='row-b'"
              : "BEFORE UPDATE OF state ON table_authority WHEN NEW.state='do'";
      await env.DB.prepare(
        `CREATE TRIGGER interrupted_repair ${trigger} BEGIN SELECT RAISE(ABORT,'temporary_repair_failure'); END`,
      ).run();
      try {
        if (phase === "rows" || phase === "verify") await requestRepairTableProjection(env, member, pageId);
        if (phase === "verify") await advanceTableAlarm(env.TABLE.getByName(pageId));
        await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({ status: 500 });
        await expect(write(pageId, member, "save_view", { name: "Blocked" })).rejects.toMatchObject({
          code: "table_projection_repairing",
        });
        await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
          const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value);
          expect(meta.repairIntent).toMatchObject({ phase: phase === "verify" ? "publish" : phase, generation: 1 });
        });
        await env.DB.prepare("DROP TRIGGER interrupted_repair").run();
        if (phase === "rows" || phase === "verify")
          await env.DB.prepare(
            "CREATE TRIGGER completed_repair_row BEFORE DELETE ON table_rows WHEN OLD.id='row-a' BEGIN SELECT RAISE(ABORT,'completed_row_must_not_reset'); END",
          ).run();
        const stub = env.TABLE.getByName(pageId);
        await evictDurableObject(stub);
        expect(await advanceTableAlarm(stub)).toBe(true);
        await finishAlarmRepair(pageId);
        expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
        expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do", projected_revision: 4 });
      } finally {
        await env.DB.prepare("DROP TRIGGER IF EXISTS interrupted_repair").run();
        await env.DB.prepare("DROP TRIGGER IF EXISTS completed_repair_row").run();
      }
    },
  );
  it("keeps repair fenced after a parity mismatch and rebuilds from the same snapshot", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { title: "Canonical" } });
    await env.DB.prepare(
      "CREATE TRIGGER corrupt_repair_projection AFTER UPDATE ON table_cells WHEN NEW.row_id='row-a' AND NEW.text_value IS NOT 'Corrupt' BEGIN UPDATE table_cells SET text_value='Corrupt',json_value=json_quote('Corrupt') WHERE row_id=NEW.row_id AND column_id=NEW.column_id; END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      await requestRepairTableProjection(env, member, pageId);
      await advanceTableAlarm(stub);
      await runInDurableObject(stub, async (instance, state) => {
        const clock = Date.now() + 1_000_000,
          now = vi.spyOn(Date, "now").mockReturnValue(clock);
        try {
          const response = await instance.fetch(
            new Request("https://table.internal/repair", {
              method: "POST",
              headers: { "x-table-internal": env.BETTER_AUTH_SECRET },
              body: "{}",
            }),
          );
          expect(response.status).toBe(202);
          expect(await response.json()).toMatchObject({
            repair: { state: "pending", phase: "headers" },
            verification: null,
          });
          expect(await state.storage.getAlarm()).toBe(clock + 1000);
        } finally {
          now.mockRestore();
        }
      });
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "repairing", generation: 1 });
      await runInDurableObject(stub, (_instance, state) => {
        const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value);
        expect(meta.repairIntent).toMatchObject({ generation: 1, phase: "headers", revision: 3, headerStep: 0 });
        expect(state.storage.sql.exec("SELECT count(*) count FROM receipts").one()).toEqual({ count: 2 });
      });
      await expect(write(pageId, member, "save_view", { name: "Blocked" })).rejects.toMatchObject({
        code: "table_projection_repairing",
      });
      expect((await queryTable(env, member, pageId)).rows[0]?.cells.title).toBe("Canonical");
      await env.DB.prepare("DROP TRIGGER corrupt_repair_projection").run();
      await evictDurableObject(stub);
      expect(await advanceTableAlarm(stub)).toBe(true);
      await finishAlarmRepair(pageId);
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do", generation: 1 });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS corrupt_repair_projection").run();
    }
  });
  it("does not release another generation's fence when an interrupted repair resumes", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await write(pageId, member, "create_row", { id: "row-a", values: { title: "Canonical" } });
    await env.DB.prepare(
      "CREATE TRIGGER hold_repair_verification BEFORE UPDATE OF state ON table_authority WHEN NEW.state='do' BEGIN SELECT RAISE(ABORT,'temporary_verification_failure'); END",
    ).run();
    const stub = env.TABLE.getByName(pageId);
    try {
      await requestRepairTableProjection(env, member, pageId);
      await advanceTableAlarm(stub);
      await expect(requestRepairTableProjection(env, member, pageId)).rejects.toMatchObject({ status: 500 });
      await env.DB.prepare("DROP TRIGGER hold_repair_verification").run();
      await env.DB.prepare("UPDATE table_authority SET generation=2 WHERE page_id=?").bind(pageId).run();
      await evictDurableObject(stub);
      expect(await advanceTableAlarm(stub)).toBe(true);
      expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "repairing", generation: 2 });
      await expect(tableInternal(env, pageId, "/repair", {})).rejects.toMatchObject({
        code: "table_generation_conflict",
      });
      await runInDurableObject(stub, (_instance, state) => {
        const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value);
        expect(meta.repairIntent).toMatchObject({
          generation: 1,
          phase: "blocked",
          revision: 3,
          blocked: { resumePhase: "publish" },
        });
        expect(state.storage.sql.exec("SELECT count(*) count FROM receipts").one()).toEqual({ count: 2 });
      });
      expect(await env.DB.prepare("SELECT text_value FROM table_cells WHERE row_id='row-a'").first()).toEqual({
        text_value: "Canonical",
      });
      await env.DB.prepare("UPDATE table_authority SET generation=1 WHERE page_id=?").bind(pageId).run();
      expect((await repairRefreshState(stub)).repair).toBeNull();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS hold_repair_verification").run();
    }
  });
  it("continues repair row batches without publishing a partial rebuild", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await write(pageId, member, "bulk", {
      commands: Array.from({ length: 105 }, (_value, index) => ({
        kind: "create_row",
        payload: { id: `row-${String(index).padStart(3, "0")}`, values: { title: String(index) } },
      })),
    });
    await expect(requestRepairTableProjection(env, member, pageId)).resolves.toMatchObject({
      repair: { state: "pending" },
      verification: null,
    });
    expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "repairing" });
    expect(await env.DB.prepare("SELECT count(*) count FROM table_rows WHERE page_id=?").bind(pageId).first()).toEqual({
      count: 105,
    });
    expect(await advanceTableAlarm(env.TABLE.getByName(pageId))).toBe(true);
    await finishAlarmRepair(pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "do" });
  });
  it("retains the recent event window and pending events while lifetime receipts remain replayable", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" }, "old-receipt");
    const stub = env.TABLE.getByName(pageId);
    await runInDurableObject(stub, async (_instance, state) => {
      const meta = JSON.parse(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta").one().value);
      meta.revision = 250;
      meta.projectedRevision = 250;
      state.storage.sql.exec("UPDATE meta SET value=?", JSON.stringify(meta));
      for (let revision = 3; revision <= 250; revision++) {
        state.storage.sql.exec(
          "INSERT INTO events(revision,operation_id,value) VALUES(?,?,'[]')",
          revision,
          `history-${revision}`,
        );
        state.storage.sql.exec("INSERT INTO projection_steps VALUES(?,0,'[]')", revision);
      }
      await state.storage.setAlarm(Date.now() + 1000);
    });
    expect(await advanceTableAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT count(*) count FROM events").one()).toEqual({ count: 100 });
      expect(state.storage.sql.exec("SELECT count(*) count FROM projection_steps").one()).toEqual({ count: 0 });
    });
    await env.DB.prepare(
      "CREATE TRIGGER retained_pending_projection BEFORE UPDATE ON pages BEGIN SELECT RAISE(ABORT,'temporary_projection_failure'); END",
    ).run();
    try {
      expect((await write(pageId, member, "save_view", { name: "Pending view" })).projectionPending).toBe(true);
      await runInDurableObject(stub, (_instance, state) => {
        expect(state.storage.sql.exec("SELECT count(*) count FROM events").one()).toEqual({ count: 101 });
        expect(state.storage.sql.exec("SELECT count(*) count FROM projection_steps WHERE revision=251").one()).toEqual({
          count: 1,
        });
        expect(
          state.storage.sql.exec("SELECT count(*) count FROM receipts WHERE operation_id='old-receipt'").one(),
        ).toEqual({ count: 1 });
      });
      expect(
        await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" }, "old-receipt"),
      ).toMatchObject({ revision: 2, replayed: true });
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS retained_pending_projection").run();
    }
    expect(await advanceTableAlarm(stub)).toBe(true);
    await runInDurableObject(stub, (_instance, state) => {
      expect(state.storage.sql.exec("SELECT count(*) count FROM events").one()).toEqual({ count: 100 });
      expect(state.storage.sql.exec("SELECT count(*) count FROM projection_steps").one()).toEqual({ count: 0 });
    });
  });
  it("seeds once, fences every legacy writer, and replays receipts after reconnect", async () => {
    const { pageId, member } = await fixture();
    await env.DB.prepare("INSERT INTO table_columns(id,page_id,name,type,position) VALUES('legacy',?,'Title','text',0)")
      .bind(pageId)
      .run();
    await enableTableAuthority(env, member, pageId);
    expect(await collaborativeTable(env, pageId)).toBe(true);
    await expect(
      env.DB.prepare(
        "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) VALUES('bypass',?,0,?,1,1)",
      )
        .bind(pageId, member.user.id)
        .run(),
    ).rejects.toThrow("table_authority_required");
    const operationId = crypto.randomUUID();
    const first = await write(pageId, member, "create_row", { values: { legacy: "Hello" } }, operationId);
    expect(first.projectionPending).toBe(false);
    const replay = await write(pageId, member, "create_row", { values: { legacy: "Hello" } }, operationId);
    expect(first.generation).toBe(1);
    expect(replay).toMatchObject({ generation: first.generation, revision: first.revision, replayed: true });
    expect(await tableReceiptCoverage(env, member, pageId, operationId)).toEqual({
      generation: 1,
      revision: first.revision,
    });
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ result: string }>("SELECT result FROM receipts WHERE operation_id=?", operationId)
        .one();
      const legacy = JSON.parse(row.result);
      delete legacy.generation;
      state.storage.sql.exec("UPDATE receipts SET result=? WHERE operation_id=?", JSON.stringify(legacy), operationId);
    });
    expect(await tableReceiptCoverage(env, member, pageId, operationId)).toBeUndefined();
    expect(
      (await write(pageId, member, "create_row", { values: { legacy: "Hello" } }, operationId)).generation,
    ).toBeUndefined();
    await expect(
      write(pageId, member, "create_row", { values: { legacy: "Different" } }, operationId),
    ).rejects.toMatchObject({ code: "idempotency_key_reused" });
    expect((await queryTable(env, member, pageId)).rows).toHaveLength(1);
  });
  it("renames normalized collisions deterministically before cutover", async () => {
    const { pageId, member } = await fixture();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,position,type,property_revision) VALUES(?,?,'Name',0,'text',1)",
      ).bind(`a-${pageId}`, pageId),
      env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,position,type,property_revision) VALUES(?,?,' name ',1,'text',1)",
      ).bind(`b-${pageId}`, pageId),
    ]);
    await enableTableAuthority(env, member, pageId);
    expect((await queryTable(env, member, pageId)).columns.map((column) => column.name)).toEqual([
      "Name",
      " name  (2)",
    ]);
    await expect(write(pageId, member, "create_column", { name: "NAME", type: "text" })).rejects.toMatchObject({
      status: 422,
    });
  });
  it("inserts Board grouping and filter defaults in one revision, and rejects stale moves", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "state", name: "State", type: "select" });
    await write(pageId, member, "add_option", { columnId: "state", id: "todo", label: "Todo" });
    await write(pageId, member, "add_option", { columnId: "state", id: "done", label: "Done" });
    await write(pageId, member, "save_view", {
      id: "board",
      name: "Board",
      kind: "board",
      columnId: "state",
      filters: {
        kind: "group",
        operator: "and",
        filters: [{ kind: "condition", columnId: "state", operator: "eq", value: "todo" }],
      },
    });
    const before = await queryTable(env, member, pageId);
    const result = await write(pageId, member, "create_row", {
      viewId: "board",
      groupId: "done",
      values: { state: "todo" },
    });
    expect(result.revision).toBe(before.revision + 1);
    expect(result.result.visibleInView).toBe(false);
    const row = (await queryTable(env, member, pageId)).rows[0]!;
    expect(row.cells.state).toBe("done");
    await expect(
      write(pageId, member, "move_row", {
        viewId: "board",
        rowId: row.id,
        targetOptionId: "todo",
        expectedCellRevision: 0,
      }),
    ).rejects.toMatchObject({ code: "cell_revision_conflict" });
    await write(pageId, member, "move_row", {
      viewId: "board",
      rowId: row.id,
      targetOptionId: "todo",
      expectedCellRevision: row.cellRevisions.state,
    });
    expect((await queryTable(env, member, pageId, "viewId=board")).groupCounts.todo).toBe(1);
    const inferred = await write(pageId, member, "create_row", { viewId: "board", values: {} });
    expect(inferred.result.visibleInView).toBe(true);
    expect(
      (await queryTable(env, member, pageId)).rows.find((item) => item.id === inferred.result.rowId)?.cells.state,
    ).toBe("todo");
    const unassigned = await write(pageId, member, "create_row", { viewId: "board", groupId: null });
    expect(unassigned.result.visibleInView).toBe(false);
  });
  it("stages conversion, blocks conflicting writes, and invalidates broken saved views", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "amount", name: "Amount", type: "text" });
    const row = await write(pageId, member, "create_row", { values: { amount: "abc" } });
    const prepared = await write(pageId, member, "prepare_type", { columnId: "amount", type: "number", revision: 1 });
    const conversion = prepared.result.conversion as { id: string; failures: number };
    expect(conversion.failures).toBe(1);
    await expect(
      write(pageId, member, "update_cells", { rowId: row.result.rowId, values: { amount: "123" } }),
    ).rejects.toMatchObject({ code: "property_conversion_pending" });
    await expect(
      write(pageId, member, "commit_type", { columnId: "amount", conversionId: conversion.id }),
    ).rejects.toMatchObject({ status: 409 });
    await write(pageId, member, "commit_type", { columnId: "amount", conversionId: conversion.id, clearInvalid: true });
    expect((await queryTable(env, member, pageId)).rows[0]!.cells.amount).toBeNull();
    await write(pageId, member, "save_view", {
      id: "sorted",
      name: "Sorted",
      sorts: [{ columnId: "amount", direction: "asc" }],
    });
    await write(pageId, member, "delete_column", { columnId: "amount" });
    expect((await queryTable(env, member, pageId, "viewId=sorted")).invalidView).toBe(true);
  });
  it("stores formula results and revisions atomically and aggregates all filtered rows", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "amount", name: "Amount", type: "number" });
    await write(pageId, member, "bulk", {
      commands: [
        { kind: "create_row", payload: { values: { amount: 2 } } },
        { kind: "create_row", payload: { values: { amount: 3 } } },
      ],
    });
    const rowRevision = (await queryTable(env, member, pageId)).rows[0]!.revision;
    await write(pageId, member, "create_column", {
      id: "twice",
      name: "Twice",
      type: "formula",
      source: 'prop("Amount") * 2',
      config: { ast: { t: "num", v: 999 } },
    });
    await write(pageId, member, "save_view", {
      id: "grid",
      name: "Totals",
      calculations: { twice: "sum", amount: "average" },
    });
    const data = await queryTable(env, member, pageId, "viewId=grid&limit=1");
    expect(data.rows).toHaveLength(1);
    expect(data.calculations?.twice?.value).toBe(10);
    expect(data.calculations?.amount?.value).toBe(2.5);
    expect(data.rows[0]!.computedCells?.twice?.source).toMatchObject({
      tableId: pageId,
      rowId: data.rows[0]!.id,
      schemaRevision: 2,
      rowRevision,
    });
    await expect(
      write(pageId, member, "update_cells", { rowId: data.rows[0]!.id, values: { twice: 100 } }),
    ).rejects.toMatchObject({ code: "computed_property" });
    await expect(
      write(pageId, member, "update_column", { columnId: "twice", revision: 1, source: 'prop("Twice") + 1' }),
    ).rejects.toMatchObject({ status: 422 });
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    await write(pageId, member, "update_column", { columnId: "amount", name: "Cost", revision: 1 });
    await write(pageId, member, "create_column", { id: "reused-name", name: "Amount", type: "number" });
    const renamed = await queryTable(env, member, pageId);
    await write(pageId, member, "update_column", {
      columnId: "twice",
      name: "Total",
      revision: renamed.columns.find((property) => property.id === "twice")!.revision,
    });
    expect(
      (await queryTable(env, member, pageId)).rows
        .map((row) => row.computedCells?.twice?.value)
        .sort((a, b) => Number(a) - Number(b)),
    ).toEqual([4, 6]);
    const pending = await write(pageId, member, "prepare_type", { columnId: "amount", type: "text", revision: 2 });
    await write(pageId, member, "commit_type", {
      columnId: "amount",
      conversionId: (pending.result.conversion as { id: string }).id,
    });
    const retyped = await queryTable(env, member, pageId, "viewId=grid");
    expect(retyped.invalidView).toBe(true);
    expect(retyped.columns.find((property) => property.id === "twice")!.config?.validationError).toBeTruthy();
    expect(retyped.rows[0]!.computedCells?.twice?.value).toMatchObject({ __err: "DEPENDENCY_ERROR" });
    await write(pageId, member, "create_column", { name: "Unrelated", type: "text" });
    const unchangedError = await queryTable(env, member, pageId, "viewId=grid");
    expect(unchangedError.view?.revision).toBe(retyped.view?.revision);
    await write(pageId, member, "update_column", {
      columnId: "twice",
      revision: unchangedError.columns.find((property) => property.id === "twice")!.revision,
      source: "1",
    });
    expect((await queryTable(env, member, pageId, "viewId=grid")).invalidView).toBe(true);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it("validates property configuration versions, typed calculations and duplicate option identities", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await expect(
      write(pageId, member, "create_column", {
        id: "unsupported",
        name: "Unsupported",
        type: "text",
        config: { version: 2 },
      }),
    ).rejects.toMatchObject({ code: "property_config_version" });
    await write(pageId, member, "create_column", { id: "labels", name: "Labels", type: "multi_select" });
    await write(pageId, member, "create_column", { id: "state", name: "State", type: "select" });
    await write(pageId, member, "add_option", { columnId: "labels", id: "option", label: "One" });
    await expect(
      write(pageId, member, "add_option", { columnId: "state", id: "option", label: "Two" }),
    ).rejects.toMatchObject({ code: "table_id_collision" });
    await expect(
      write(pageId, member, "save_view", { name: "Invalid", calculations: { labels: "unique_count" } }),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      write(pageId, member, "save_view", { name: "Invalid", calculations: { state: "sum" } }),
    ).rejects.toMatchObject({ status: 422 });
    const view = await write(pageId, member, "save_view", {
      id: "counts",
      name: "Count",
      calculations: { labels: "empty_count" },
    });
    expect(view.result.view).toBeDefined();
    expect((await queryTable(env, member, pageId)).columns.every((property) => property.config?.version === 1)).toBe(
      true,
    );
    await write(pageId, member, "delete_column", { columnId: "labels" });
    expect((await queryTable(env, member, pageId, "viewId=counts")).invalidView).toBe(true);
  });
  it("replays a committed cell update after the row was deleted without validating mutable references", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "person", name: "Person", type: "person" });
    const created = await write(pageId, member, "create_row", {});
    const operationId = crypto.randomUUID();
    const payload = { rowId: created.result.rowId, values: { person: [member.user.id] } };
    const committed = await write(pageId, member, "update_cells", payload, operationId);
    await write(pageId, member, "delete_row", { rowId: created.result.rowId });
    expect(await write(pageId, member, "update_cells", payload, operationId)).toMatchObject({
      replayed: true,
      revision: committed.revision,
    });
    expect((await queryTable(env, member, pageId)).rows).toEqual([]);
  });
  it("rejects array-to-scalar guessing during staged conversion", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "people", name: "People", type: "person" });
    await write(pageId, member, "create_row", { values: { people: [member.user.id] } });
    const preview = await write(pageId, member, "prepare_type", { columnId: "people", type: "text", revision: 1 });
    expect(preview.result.conversion).toMatchObject({ failures: 1 });
    expect((await queryTable(env, member, pageId)).rows[0]!.cells.people).toEqual([member.user.id]);
  });
  it("persists a converted generation across restart, stages new rows and removes deleted rows", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "convert-number", name: "Number", type: "text" });
    const original = await write(pageId, member, "create_row", { values: { "convert-number": "123" } });
    const prepared = await write(pageId, member, "prepare_type", {
      columnId: "convert-number",
      type: "number",
      revision: 1,
    });
    expect(prepared.result.conversion).toMatchObject({ converted: 1, empty: 0, failures: 0, total: 1, generation: 2 });
    await abortAllDurableObjects();
    expect((await queryTable(env, member, pageId)).rows[0]!.cells["convert-number"]).toBe("123");
    await write(pageId, member, "create_row", { values: { "convert-number": "456" } });
    await write(pageId, member, "create_row", {});
    await write(pageId, member, "delete_row", { rowId: original.result.rowId });
    const conversion = (await queryTable(env, member, pageId)).columns[0]!.conversion!;
    expect(conversion).toMatchObject({ converted: 1, empty: 1, total: 2 });
    await write(pageId, member, "commit_type", { columnId: "convert-number", conversionId: conversion.id });
    const final = await queryTable(env, member, pageId);
    expect(final.columns[0]).toMatchObject({ type: "number", generation: 2 });
    expect(final.rows.map((row) => row.cells["convert-number"])).toEqual([456, null]);
    expect(
      await env.DB.prepare("SELECT property_generation FROM table_columns WHERE page_id=?").bind(pageId).first(),
    ).toEqual({ property_generation: 2 });
  });
  it("cancels staged conversion without changing original values and can prepare again", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "cancel-type", name: "Original", type: "text" });
    await write(pageId, member, "create_row", { values: { "cancel-type": "abc" } });
    const first = await write(pageId, member, "prepare_type", { columnId: "cancel-type", type: "number", revision: 1 });
    await write(pageId, member, "cancel_type", {
      columnId: "cancel-type",
      conversionId: (first.result.conversion as { id: string }).id,
    });
    const current = await queryTable(env, member, pageId);
    expect(current.rows[0]!.cells["cancel-type"]).toBe("abc");
    expect(current.columns[0]!.type).toBe("text");
    const next = await write(pageId, member, "prepare_type", {
      columnId: "cancel-type",
      type: "number",
      revision: current.columns[0]!.revision,
    });
    expect((next.result.conversion as { id: string }).id).not.toBe((first.result.conversion as { id: string }).id);
  });
  it("retains former member labels but rejects assigning removed people to another row", async () => {
    const { pageId, member } = await fixture();
    const formerId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?,'Former colleague',?,1,1)").bind(
        formerId,
        `${formerId}@test.example`,
      ),
      env.DB.prepare("INSERT INTO workspace_members VALUES(?,?,'editor',1)").bind(member.workspace.id, formerId),
    ]);
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "retained-person", name: "People", type: "person" });
    const row = await write(pageId, member, "create_row", { values: { "retained-person": [formerId] } });
    await env.DB.prepare("DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?")
      .bind(member.workspace.id, formerId)
      .run();
    expect((await queryTable(env, member, pageId)).people).toContainEqual({
      id: formerId,
      name: "Former colleague",
      active: false,
    });
    await write(pageId, member, "update_cells", {
      rowId: row.result.rowId,
      values: { "retained-person": [formerId, member.user.id] },
    });
    await expect(
      write(pageId, member, "create_row", { values: { "retained-person": [formerId] } }),
    ).rejects.toMatchObject({ status: 422 });
  });
  it("groups timestamp months in the viewer timezone and preserves the instant's local clock on drag", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "timestamp", name: "Date", type: "date" });
    await write(pageId, member, "create_row", { values: { timestamp: "2026-03-01T01:00:00.125+00:00" } });
    await write(pageId, member, "save_view", { id: "month", name: "Month", kind: "calendar", columnId: "timestamp" });
    const february = await queryTable(env, member, pageId, "viewId=month&month=2026-02&timeZone=America%2FLos_Angeles");
    expect(february.rowCount).toBe(1);
    expect(
      (await queryTable(env, member, pageId, "viewId=month&month=2026-03&timeZone=America%2FLos_Angeles")).rowCount,
    ).toBe(0);
    await write(pageId, member, "move_row", {
      rowId: february.rows[0]!.id,
      viewId: "month",
      targetDate: "2026-04-01",
      expectedCellRevision: february.rows[0]!.cellRevisions.timestamp,
    });
    expect((await queryTable(env, member, pageId)).rows[0]!.cells.timestamp).toBe("2026-04-01T01:00:00.125+00:00");
  });
  it("saves timeline views and loads the rows whose bars touch the visible days", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    for (const [id, type] of [
      ["name", "text"],
      ["start", "date"],
      ["end", "date"],
    ] as const)
      await write(pageId, member, "create_column", { id, name: id, type });
    const timeline = (settings: Record<string, unknown>, columnId = "start") =>
      write(pageId, member, "save_view", { id: "plan", name: "Plan", kind: "timeline", columnId, timeline: settings });
    for (const [settings, columnId] of [
      [{ endColumnId: null, zoom: "week" }, "name"],
      [{ endColumnId: "start", zoom: "week" }, "start"],
      [{ endColumnId: "name", zoom: "week" }, "start"],
      [{ endColumnId: null, zoom: "decade" }, "start"],
    ] as const)
      await expect(timeline(settings, columnId)).rejects.toMatchObject({ status: 422 });
    await timeline({ endColumnId: "end", zoom: "week" });
    for (const [name, start, end] of [
      ["Inside", "2026-11-10", null],
      ["Spanning", "2026-10-01", "2026-11-01"],
      ["Before", "2026-10-01", "2026-10-20"],
      ["After", "2027-01-05", null],
      ["Unscheduled", null, null],
      // 23:30 in Los Angeles on the window's last day is already the next day in UTC.
      ["Late", "2026-12-21T23:30:00-08:00", null],
    ])
      await write(pageId, member, "create_row", { values: { name, start, end } });
    const names = async (query: string) =>
      (await queryTable(env, member, pageId, query)).rows
        .map((row) => String(row.cells.name))
        .sort((a, b) => a.localeCompare(b));
    // The week zoom loads 14 days before the anchor and 56 days in all: 2026-10-27 to 2026-12-21.
    expect(await names("viewId=plan&anchor=2026-11-10&timeZone=UTC&includeUnscheduled=true")).toEqual([
      "Inside",
      "Spanning",
      "Unscheduled",
    ]);
    const la = "viewId=plan&anchor=2026-11-10&timeZone=America%2FLos_Angeles";
    expect(await names(la)).toEqual(["Inside", "Spanning"]);
    expect(await names("viewId=plan&anchor=2026-11-10&timeZone=unrecognized")).toEqual(["Inside", "Spanning"]);
    await write(pageId, member, "save_view", {
      id: "plan",
      revision: 1,
      timeline: { endColumnId: "end", zoom: "week", timeZone: "America/Los_Angeles" },
    });
    expect(await names(la)).toEqual(["Inside", "Late", "Spanning"]);
    expect(await names("viewId=plan&anchor=2026-11-10&timeZone=Asia%2FTokyo")).toEqual(["Inside", "Late", "Spanning"]);
    await write(pageId, member, "save_view", {
      id: "plan",
      revision: 2,
      filters: { kind: "condition", columnId: "name", operator: "neq", value: "Inside" },
      calculations: { name: "nonempty_count" },
    });
    const filtered = await queryTable(env, member, pageId, "viewId=plan&anchor=2026-11-10&q=Late");
    expect(filtered.rows.map((row) => row.cells.name)).toEqual(["Late"]);
    expect(filtered.calculations?.name).toMatchObject({ value: 1 });
    const today = await queryTable(env, member, pageId, "viewId=plan&anchor=today&limit=1");
    expect(today.timelineAnchor).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // Other views ignore the anchor. Timeline ignores the viewer zone and rejects invalid days.
    expect((await queryTable(env, member, pageId, "anchor=2026-11-10")).rowCount).toBe(6);
    await expect(queryTable(env, member, pageId, "viewId=plan&anchor=2026-11-31")).rejects.toMatchObject({
      status: 422,
    });
    expect(await names("viewId=plan&anchor=2026-11-10&timeZone=Mars%2FOlympus")).toEqual(["Late", "Spanning"]);
    const saved = (await queryTable(env, member, pageId, "viewId=plan")).view!;
    expect(saved).toMatchObject({
      kind: "timeline",
      columnId: "start",
      timeline: { endColumnId: "end", zoom: "week" },
    });
    // Removing the end property sends the view to repair, like any other referenced property.
    await write(pageId, member, "delete_column", { columnId: "end" });
    expect((await queryTable(env, member, pageId, "viewId=plan")).invalidView).toBe(true);
  });
  it("reschedules rows waiting on a moved row in one change and undoes it", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "start", name: "Start", type: "date" });
    await write(pageId, member, "create_column", { id: "end", name: "End", type: "date" });
    await write(pageId, member, "create_column", {
      id: "mirror",
      name: "Start mirror",
      type: "formula",
      source: 'prop("Start")',
    });
    for (const [id, start, end] of [
      ["a", "2026-11-02", "2026-11-04"],
      ["b", "2026-11-06", "2026-11-07"],
      ["c", "2026-11-08", null],
      ["d", "2026-11-20", null],
    ] as const)
      await write(pageId, member, "create_row", { id, values: { start, end } });
    const relation = async (kind: "define_relation" | "set_relation" | "delete_relation", payload: object) =>
      tableCommand(env, member, pageId, {
        operationId: crypto.randomUUID(),
        expectedRevision: (await queryTable(env, member, pageId)).revision,
        kind,
        payload: payload as Record<string, unknown>,
      });
    await relation("define_relation", {
      definition: { version: 1, id: "blocked", name: "Blocked by", targetPageId: pageId, multiple: true },
    });
    // b waits on a, c waits on b, and d waits on both a and c.
    for (const [rowId, rowIds] of [
      ["b", ["a"]],
      ["c", ["b"]],
      ["d", ["a", "c"]],
    ] as const)
      await relation("set_relation", { rowId, relationId: "blocked", rowIds, revision: 0 });
    const timeline = (settings: Record<string, unknown>) =>
      write(pageId, member, "save_view", {
        id: "plan",
        name: "Plan",
        kind: "timeline",
        columnId: "start",
        timeline: { endColumnId: "end", zoom: "week", dependencyRelationId: "blocked", ...settings },
      });
    await expect(timeline({ dependencyRelationId: "missing" })).rejects.toMatchObject({ status: 422 });
    await expect(timeline({ dependencyShift: "sideways" })).rejects.toMatchObject({ status: 422 });
    await timeline({ dependencyShift: "overlap" });
    await write(pageId, member, "save_view", {
      id: "computed",
      name: "Computed",
      kind: "grid",
      filters: { kind: "condition", columnId: "mirror", operator: "eq", value: "2026-11-07" },
    });
    const rows = async () => (await queryTable(env, member, pageId)).rows;
    const formula = async (id: string) => (await rows()).find((row) => row.id === id)!.computedCells?.mirror?.value;
    const viewRevision = async () => (await queryTable(env, member, pageId, "viewId=plan")).view!.revision;
    const dates = async () =>
      Object.fromEntries(
        (await queryTable(env, member, pageId)).rows.map((row) => [row.id, [row.cells.start, row.cells.end]]),
      );
    const revisionsOf = async (rowId: string) =>
      (await queryTable(env, member, pageId)).rows.find((row) => row.id === rowId)!.cellRevisions;
    const reschedule = async (values: Record<string, string>) =>
      write(pageId, member, "reschedule_rows", {
        viewId: "plan",
        expectedViewRevision: await viewRevision(),
        rowId: "a",
        values,
        expectedCellRevisions: await revisionsOf("a"),
      });
    const action = {
      viewId: "plan",
      expectedViewRevision: await viewRevision(),
      rowId: "a",
      values: { start: "2026-11-04", end: "2026-11-06" },
      expectedCellRevisions: await revisionsOf("a"),
    };
    const moved = await write(pageId, member, "reschedule_rows", action, "timeline-move");
    const replayed = await write(pageId, member, "reschedule_rows", action, "timeline-move");
    expect(replayed.replayed).toBe(true);
    expect(replayed.result).toEqual(moved.result);
    const changes = moved.result.changes as Array<{
      rowId: string;
      before: Record<string, string | null>;
      expectedCellRevisions: Record<string, number>;
    }>;
    expect(changes.map((change) => change.rowId)).toEqual(["a", "b", "c"]);
    expect(await dates()).toEqual({
      a: ["2026-11-04", "2026-11-06"],
      b: ["2026-11-07", "2026-11-08"],
      c: ["2026-11-09", null],
      d: ["2026-11-20", null],
    });
    expect(await formula("b")).toBe("2026-11-07");
    expect((await queryTable(env, member, pageId, "viewId=computed")).rows.map((row) => row.id)).toEqual(["b"]);
    const legacy = {
      operationId: "legacy-timeline-move",
      kind: "reschedule_rows" as const,
      payload: {
        viewId: "plan",
        rowId: "a",
        values: action.values,
        expectedCellRevisions: action.expectedCellRevisions,
      },
    };
    await expect(tableCommand(env, member, pageId, legacy)).rejects.toMatchObject({
      status: 409,
      code: "timeline_reload_required",
    });
    const legacyHash = await sha256Hex(canonicalJson(legacy));
    const legacyReceipt = { ...moved, operationId: legacy.operationId };
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO receipts VALUES(?,?,?,?)",
        member.user.id,
        legacy.operationId,
        legacyHash,
        JSON.stringify(legacyReceipt),
      );
    });
    expect(await tableCommand(env, member, pageId, legacy)).toEqual({ ...legacyReceipt, replayed: true });
    // Only c's untouched end changes. Undo must preserve its start too.
    await write(pageId, member, "update_cells", { rowId: "c", values: { end: "2026-11-15" } });
    const currentPlan = await viewRevision();
    await write(pageId, member, "save_view", {
      id: "plan",
      revision: currentPlan,
      timeline: { endColumnId: "end", zoom: "month", dependencyRelationId: "blocked", dependencyShift: "overlap" },
    });
    const undo = changes.map((change) => ({
      rowId: change.rowId,
      values: change.before,
      expectedCellRevisions: change.expectedCellRevisions,
    }));
    await expect(write(pageId, member, "reschedule_rows", { viewId: "plan", undo })).rejects.toMatchObject({
      code: "timeline_reload_required",
    });
    await expect(
      write(pageId, member, "reschedule_rows", {
        viewId: "plan",
        expectedDateColumns: { start: "end", end: "start" },
        undo,
      }),
    ).rejects.toMatchObject({ code: "table_revision_conflict" });
    const undone = await write(pageId, member, "reschedule_rows", {
      viewId: "plan",
      expectedDateColumns: { start: "start", end: "end" },
      undo: [...undo, { rowId: "d", values: { end: "2026-11-01" }, expectedCellRevisions: await revisionsOf("d") }],
    });
    expect(undone.result).toEqual({ restored: 2, skipped: 2 });
    expect(await dates()).toMatchObject({ a: ["2026-11-02", "2026-11-04"], b: ["2026-11-06", "2026-11-07"] });
    expect((await dates()).c).toEqual(["2026-11-09", "2026-11-15"]);
    expect(await formula("a")).toBe("2026-11-02");
    expect(await formula("b")).toBe("2026-11-06");
    expect((await queryTable(env, member, pageId, "viewId=computed")).rows).toHaveLength(0);
    expect(await formula("c")).toBe("2026-11-09");
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    // A stale edge or view revision rejects the whole change.
    await expect(
      write(pageId, member, "reschedule_rows", {
        viewId: "plan",
        expectedViewRevision: await viewRevision(),
        rowId: "a",
        values: { start: "2026-11-03" },
        expectedCellRevisions: { ...(await revisionsOf("a")), end: 1 },
      }),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      write(pageId, member, "reschedule_rows", {
        viewId: "plan",
        expectedViewRevision: 0,
        rowId: "a",
        values: { end: "2026-11-05" },
        expectedCellRevisions: await revisionsOf("a"),
      }),
    ).rejects.toMatchObject({ status: 409, code: "table_revision_conflict" });
    const first = await queryTable(env, member, pageId, "viewId=plan&limit=1&anchor=2026-11-04");
    expect(first.rows).toHaveLength(1);
    await expect(
      relation("set_relation", {
        rowId: "a",
        relationId: "blocked",
        rowIds: ["c"],
        revision: 0,
      }),
    ).rejects.toMatchObject({ status: 422, code: "dependency_loop" });
    expect((await dates()).a).toEqual(["2026-11-02", "2026-11-04"]);
    await expect(
      write(pageId, member, "reschedule_rows", {
        viewId: "plan",
        expectedViewRevision: await viewRevision(),
        rowId: "a",
        values: { other: "x" },
        expectedCellRevisions: {},
      }),
    ).rejects.toMatchObject({ status: 422 });
    // Deleting the relation turns dependency shifting off instead of breaking the view.
    const definition = (await queryTable(env, member, pageId)).relations!.definitions.find(
      (item) => item.id === "blocked",
    )!;
    await relation("delete_relation", { relationId: "blocked", revision: definition.revision });
    const cleared = (await queryTable(env, member, pageId, "viewId=plan")).view!;
    expect(cleared.invalid).toBeFalsy();
    expect(cleared.timeline).toMatchObject({ dependencyRelationId: null, dependencyShift: "none" });
    await reschedule({ start: "2026-11-05", end: "2026-11-07" });
    expect((await dates()).b).toEqual(["2026-11-06", "2026-11-07"]);
  });
  it("removes a deleted row from Timeline dependencies and reconciles legacy missing blockers on edit", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "start", name: "Start", type: "date" });
    for (const id of ["a", "b", "c", "d"])
      await write(pageId, member, "create_row", { id, values: { start: "2026-11-01" } });
    const relation = async (kind: "define_relation" | "set_relation", payload: Record<string, unknown>) =>
      tableCommand(env, member, pageId, {
        operationId: crypto.randomUUID(),
        expectedRevision: (await queryTable(env, member, pageId)).revision,
        kind,
        payload,
      });
    await relation("define_relation", {
      definition: { version: 1, id: "blocked", name: "Blocked by", targetPageId: pageId, multiple: true },
    });
    await relation("set_relation", { relationId: "blocked", rowId: "b", rowIds: ["a", "c"], revision: 0 });
    await relation("set_relation", { relationId: "blocked", rowId: "c", rowIds: ["d"], revision: 0 });
    await write(pageId, member, "save_view", {
      id: "plan",
      name: "Plan",
      kind: "timeline",
      columnId: "start",
      timeline: { endColumnId: null, zoom: "week", dependencyRelationId: "blocked", dependencyShift: "none" },
    });
    const readRelation = async () =>
      (await queryTable(env, member, pageId)).relations!.cells.find((cell) => cell.rowId === "b")!;
    const previous = await readRelation();
    await write(pageId, member, "delete_row", { rowId: "c" });
    const current = await readRelation();
    expect(current.rowIds).toEqual(["a"]);
    expect(current.revision).toBeGreaterThan(previous.revision);
    const stub = env.TABLE.getByName(pageId);
    const count = () =>
      runInDurableObject(
        stub,
        (_instance, state) =>
          state.storage.sql.exec<{ reference_count: number }>("SELECT reference_count FROM relation_stats").one()
            .reference_count,
      );
    expect(await count()).toBe(1);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    await expect(
      relation("set_relation", {
        relationId: "blocked",
        rowId: "b",
        rowIds: ["a", "missing"],
        revision: current.revision,
      }),
    ).rejects.toMatchObject({ code: "relation_validation" });
    // Model a reference stored before row deletion cleaned up inbound links.
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(
        "UPDATE relation_cells SET value=? WHERE relation_id=? AND row_id=?",
        '["a","c"]',
        "blocked",
        "b",
      );
      state.storage.sql.exec("UPDATE relation_stats SET reference_count=2 WHERE id=1");
    });
    await relation("set_relation", {
      relationId: "blocked",
      rowId: "b",
      rowIds: ["c", "d"],
      revision: current.revision,
    });
    expect((await readRelation()).rowIds).toEqual(["d"]);
    expect(await count()).toBe(1);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });

  it("cleans bulk-deleted links atomically across rollback, ID reuse, and receipt replay", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "start", name: "Start", type: "date" });
    await writeRows(
      pageId,
      member,
      ["a", "b", "c", "d"].map((id) => ({ kind: "create_row", payload: { id } })),
    );
    const relation = async (kind: "define_relation" | "set_relation", payload: Record<string, unknown>) =>
      tableCommand(env, member, pageId, {
        operationId: crypto.randomUUID(),
        expectedRevision: (await queryTable(env, member, pageId)).revision,
        kind,
        payload,
      });
    for (const id of ["blocked", "generic"])
      await relation("define_relation", {
        definition: { version: 1, id, name: id, targetPageId: pageId, multiple: true },
      });
    await relation("set_relation", { relationId: "blocked", rowId: "b", rowIds: ["a", "c", "d"], revision: 0 });
    await relation("set_relation", { relationId: "blocked", rowId: "a", rowIds: ["d"], revision: 0 });
    await relation("set_relation", { relationId: "generic", rowId: "b", rowIds: ["c"], revision: 0 });
    await write(pageId, member, "save_view", {
      id: "plan",
      name: "Plan",
      kind: "timeline",
      columnId: "start",
      timeline: { endColumnId: null, zoom: "week", dependencyRelationId: "blocked", dependencyShift: "none" },
    });
    const readRelations = async () => (await queryTable(env, member, pageId)).relations!.cells;
    const count = () =>
      runInDurableObject(
        env.TABLE.getByName(pageId),
        (_instance, state) =>
          state.storage.sql.exec<{ reference_count: number }>("SELECT reference_count FROM relation_stats").one()
            .reference_count,
      );
    const before = await readRelations();
    const commands = ["a", "c"].map((rowId) => ({ kind: "delete_row", payload: { rowId } }));
    await expect(
      write(pageId, member, "bulk", {
        commands: [...commands, { kind: "delete_row", payload: { rowId: "missing" } }],
      }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await readRelations()).toEqual(before);
    expect(await count()).toBe(5);
    const bulk = { commands: [...commands, { kind: "create_row", payload: { id: "a" } }] };
    const committed = await write(pageId, member, "bulk", bulk, "bulk-cleanup");
    expect(await readRelations()).toEqual([
      { rowId: "b", relationId: "blocked", rowIds: ["d"], revision: committed.revision },
      before.find((cell) => cell.relationId === "generic"),
    ]);
    expect(await count()).toBe(2);
    expect((await write(pageId, member, "bulk", bulk, "bulk-cleanup")).replayed).toBe(true);
    expect(await count()).toBe(2);
    const generic = before.find((cell) => cell.relationId === "generic")!;
    await relation("set_relation", {
      relationId: "generic",
      rowId: "b",
      rowIds: ["c", "d"],
      revision: generic.revision,
    });
    expect((await readRelations()).find((cell) => cell.relationId === "generic")?.rowIds).toEqual(["d"]);
    expect(await count()).toBe(2);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });

  it("rejects a move with more than 500 reachable waiting rows before reading their dates", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "start", name: "Start", type: "date" });
    await write(pageId, member, "create_row", { id: "root", values: { start: "2026-11-01" } });
    const waiting = Array.from({ length: 501 }, (_, index) => `waiting-${index}`);
    await writeRows(
      pageId,
      member,
      waiting.map((id) => ({ kind: "create_row", payload: { id } })),
    );
    await tableCommand(env, member, pageId, {
      operationId: crypto.randomUUID(),
      expectedRevision: (await queryTable(env, member, pageId)).revision,
      kind: "define_relation",
      payload: { definition: { version: 1, id: "blocked", name: "Blocked by", targetPageId: pageId, multiple: true } },
    });
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      state.storage.sql.exec(
        "INSERT INTO relation_cells SELECT 'blocked', value, ?, 1 FROM json_each(?)",
        JSON.stringify(["root"]),
        JSON.stringify(waiting),
      );
      state.storage.sql.exec("UPDATE relation_stats SET reference_count=? WHERE id=1", waiting.length);
    });
    await write(pageId, member, "save_view", {
      id: "plan",
      name: "Plan",
      kind: "timeline",
      columnId: "start",
      timeline: { endColumnId: null, zoom: "week", dependencyRelationId: "blocked", dependencyShift: "overlap" },
    });
    const before = await queryTable(env, member, pageId, "viewId=plan&limit=1");
    await expect(
      write(pageId, member, "reschedule_rows", {
        viewId: "plan",
        expectedViewRevision: before.view!.revision,
        rowId: "root",
        values: { start: "2026-11-02" },
        expectedCellRevisions: { start: before.rows[0]!.cellRevisions.start },
      }),
    ).rejects.toThrow("At most 500 waiting rows");
    const after = await queryTable(env, member, pageId, "viewId=plan&limit=1");
    expect(after.revision).toBe(before.revision);
    expect(after.rows[0]!.cells.start).toBe("2026-11-01");
  });

  it("guards custom timeline edges on tasks and reserves Due edits for the task service", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const read = () => queryTable(env, member, pageId);
    const task = await mutateTask(env, member, pageId, null, {
      operationId: crypto.randomUUID(),
      expectedRevision: (await read()).revision,
      title: "Task",
      dueDate: "2026-11-01",
    });
    const due = taskColumns(pageId).due;
    await write(pageId, member, "create_column", { id: "end", name: "End", type: "date" });
    await tableCommand(env, member, pageId, {
      operationId: crypto.randomUUID(),
      expectedRevision: (await read()).revision,
      kind: "define_relation",
      payload: { definition: { version: 1, id: "blocked", name: "Blocked by", targetPageId: pageId, multiple: true } },
    });
    const save = (dependencyShift: string) =>
      write(pageId, member, "save_view", {
        id: "plan",
        name: "Plan",
        kind: "timeline",
        columnId: due,
        timeline: { endColumnId: "end", zoom: "week", dependencyRelationId: "blocked", dependencyShift },
      });
    await expect(save("overlap")).rejects.toMatchObject({ code: "task_service_required" });
    await save("none");
    const row = (await read()).rows[0]!;
    const action = {
      viewId: "plan",
      expectedViewRevision: 1,
      rowId: task.rowId,
      values: { end: "2026-11-05" },
      expectedCellRevisions: { [due]: row.cellRevisions[due], end: 0 },
    };
    await expect(
      write(pageId, member, "reschedule_rows", { ...action, values: { [due]: "2026-11-02" } }),
    ).rejects.toMatchObject({ code: "task_service_required" });
    await write(pageId, member, "reschedule_rows", action);
    const before = await read();
    await mutateTask(env, member, pageId, task.rowId, {
      operationId: crypto.randomUUID(),
      expectedRevision: before.revision,
      dueDate: "2026-11-02",
    });
    const after = (await read()).rows[0]!;
    expect(after.cells).toMatchObject({ [due]: "2026-11-02", end: "2026-11-05" });
  });

  it("hydrates only the requested timeline page at the 20,000-row limit", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "start", name: "Start", type: "date" });
    await write(pageId, member, "save_view", { id: "plan", name: "Plan", kind: "timeline", columnId: "start" });
    const stub = env.TABLE.getByName(pageId);
    await runInDurableObject(stub, (_instance, state) => {
      state.storage.sql.exec(`
        WITH RECURSIVE ids(pos) AS (SELECT 1 UNION ALL SELECT pos+1 FROM ids WHERE pos<20000)
        INSERT INTO rows(id,position,created_at,edited_at) SELECT printf('r%d',pos),pos,1,1 FROM ids
      `);
      state.storage.sql.exec(`
        INSERT INTO cells(row_id,column_id,value,revision)
        SELECT id,'start',json_quote(CASE WHEN position<=200 THEN '2026-11-10' ELSE '2026-01-01' END),1 FROM rows
      `);
    });
    const checkPage = (cursor?: string) =>
      runInDurableObject(stub, (instance) => {
        const table = instance as unknown as {
          query(url: URL, actor: TableActor): Awaited<ReturnType<typeof queryTable>>;
          rowValue(row: unknown): unknown;
        };
        const hydrate = vi.spyOn(table, "rowValue");
        const url = new URL("https://table.internal/?viewId=plan&limit=50&anchor=2026-11-10");
        if (cursor) url.searchParams.set("cursor", cursor);
        try {
          const result = table.query(url, { userId: member.user.id } as TableActor);
          expect(hydrate).toHaveBeenCalledTimes(50);
          return { rowCount: result.rowCount, first: result.rows[0]?.id, nextCursor: result.nextCursor };
        } finally {
          hydrate.mockRestore();
        }
      });
    const start = performance.now();
    const first = await checkPage();
    const next = performance.now();
    expect(first).toMatchObject({ rowCount: 200, first: "r1", nextCursor: expect.any(String) });
    const second = await checkPage(first.nextCursor!);
    expect(second).toMatchObject({ rowCount: 200, first: "r51" });
    console.log("20,000-row Timeline query (ms)", { first: next - start, continuation: performance.now() - next });
  });

  it("creates timeline views only while the timeline flag is on", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "start", name: "Start", type: "date" });
    const off = { ...env, TABLE_TIMELINE_ENABLED: "false" } as Env;
    const save = (target: Env, payload: Record<string, unknown>) =>
      tableCommand(target, member, pageId, { operationId: crypto.randomUUID(), kind: "save_view", payload });
    await expect(save(off, { id: "plan", name: "Plan", kind: "timeline", columnId: "start" })).rejects.toMatchObject({
      status: 503,
      code: "table_view_creation_disabled",
    });
    const created = await save(env, { id: "plan", name: "Plan", kind: "timeline", columnId: "start" });
    expect(created.result.view).toMatchObject({ timeline: { endColumnId: null, zoom: "week" } });
    // An existing timeline stays editable after the flag is turned off.
    await save(off, { id: "plan", name: "Renamed", revision: (created.result.view as { revision: number }).revision });
    expect((await queryTable(env, member, pageId, "viewId=plan")).view).toMatchObject({
      name: "Renamed",
      kind: "timeline",
    });
  });
  it("rejects invalid view kinds before changing the saved view or its projection", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const viewId = "kind-validation";
    await write(pageId, member, "save_view", { id: viewId, name: "Original view" });
    const read = () => queryTable(env, member, pageId, `viewId=${viewId}`);
    const projectedView = () =>
      env.DB.prepare("SELECT value_json FROM table_views WHERE page_id=? AND id=?").bind(pageId, viewId).first();
    const before = await read();
    const projection = await projectedView();
    expect(before.view).toMatchObject({ name: "Original view", kind: "grid" });
    expect(projection).toBeTruthy();

    for (const kind of [null, 1, ["grid"], "unknown"]) {
      await expect(
        write(pageId, member, "save_view", { id: viewId, revision: before.view!.revision, name: "Invalid view", kind }),
      ).rejects.toMatchObject({ status: 422, code: "table_validation", message: "Unknown view kind." });
    }
    const after = await read();
    expect(after.view).toEqual(before.view);
    expect(after.revision).toBe(before.revision);
    expect(await projectedView()).toEqual(projection);
  });
  it("projects a bounded 2,000-cell bulk atomically and rejects cross-table identity claims", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const commands = [
      ...Array.from({ length: 10 }, (_unused, index) => ({
        kind: "create_column",
        payload: { id: `bulk-column-${index}`, name: `Value ${index}`, type: "number" },
      })),
      ...Array.from({ length: 200 }, (_unused, index) => ({
        kind: "create_row",
        payload: {
          values: Object.fromEntries(Array.from({ length: 10 }, (_item, column) => [`bulk-column-${column}`, index])),
        },
      })),
    ];
    const result = await write(pageId, member, "bulk", { commands });
    expect(result.projectionPending).toBe(false);
    expect((await queryTable(env, member, pageId, "limit=1")).rowCount).toBe(200);
    expect(
      await env.DB.prepare(
        "SELECT count(*) count FROM table_cells c JOIN table_rows r ON r.id=c.row_id WHERE r.page_id=?",
      )
        .bind(pageId)
        .first(),
    ).toEqual({ count: 2000 });
    const other = await fixture();
    await enableTableAuthority(env, other.member, other.pageId);
    await expect(
      write(other.pageId, other.member, "create_column", { id: "bulk-column-0", name: "Collision", type: "text" }),
    ).rejects.toMatchObject({ code: "table_id_collision" });
  });
  it("cancels the canonical row when its guarded task publication destination changes", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const command = {
      operationId: crypto.randomUUID(),
      kind: "create_row" as const,
      payload: { id: "cancelled-publication-row" },
    };
    const effects = [{ sql: "INSERT INTO table_publication_guards(page_id,ok) VALUES(?,0)", binds: [pageId] }];
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(
        tableCommand(env, member, pageId, command, {
          effects,
          cancelRowOnPublicationFailure: "cancelled-publication-row",
        }),
      ).rejects.toMatchObject({ code: "table_publication_conflict" });
    }
    expect((await queryTable(env, member, pageId)).rowCount).toBe(0);
    expect(await env.DB.prepare("SELECT id FROM table_rows WHERE page_id=?").bind(pageId).first()).toBeNull();
  });
  it("revokes writer access against current D1 membership and binds cursors to revision/query", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "bulk", {
      commands: [
        { kind: "create_row", payload: {} },
        { kind: "create_row", payload: {} },
      ],
    });
    const data = await queryTable(env, member, pageId, "limit=1");
    await expect(
      queryTable(env, member, pageId, `limit=1&q=x&cursor=${encodeURIComponent(data.nextCursor!)}`),
    ).rejects.toMatchObject({ code: "table_cursor_stale" });
    const viewerId = crypto.randomUUID();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?, 'Reader',?,1,1)").bind(
        viewerId,
        `${viewerId}@example.test`,
      ),
      env.DB.prepare("INSERT INTO workspace_members VALUES(?,?,'viewer',1)").bind(member.workspace.id, viewerId),
    ]);
    await expect(
      write(pageId, { ...member, user: { ...member.user, id: viewerId }, role: "viewer" }, "create_row", {}),
    ).rejects.toMatchObject({ status: 403 });
  });
  it("projects migrated task writes with their page, notifications and stable receipt", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const op = crypto.randomUUID();
    const result = await mutateTask(env, member, pageId, null, {
      operationId: op,
      expectedRevision: 1,
      title: "Collaborative task",
      status: "todo",
    });
    expect((await listTasks(env, member, { listId: pageId })).tasks[0]).toMatchObject({
      id: result.rowId,
      title: "Collaborative task",
      detailPageId: result.detailPageId,
    });
    expect(
      await mutateTask(env, member, pageId, null, {
        operationId: op,
        expectedRevision: 1,
        title: "Collaborative task",
        status: "todo",
      }),
    ).toMatchObject({ rowId: result.rowId, generation: 1, revision: result.revision, replayed: true });
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      const row = state.storage.sql
        .exec<{ result: string }>("SELECT result FROM receipts WHERE operation_id=?", op)
        .one();
      const legacy = JSON.parse(row.result);
      delete legacy.generation;
      state.storage.sql.exec("UPDATE receipts SET result=? WHERE operation_id=?", JSON.stringify(legacy), op);
    });
    const legacy = await mutateTask(env, member, pageId, null, {
      operationId: op,
      expectedRevision: 1,
      title: "Collaborative task",
      status: "todo",
    });
    expect(legacy.generation).toBeUndefined();
    expect(legacy).toMatchObject({ revision: result.revision, replayed: true });
    expect(
      await env.DB.prepare("SELECT count(*) count FROM task_mutation_receipts WHERE row_id=?")
        .bind(result.rowId)
        .first<{ count: number }>(),
    ).toEqual({ count: 1 });
  });
  it("requires a fresh task read after repairing a restored task list", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const first = await mutateTask(env, member, pageId, null, {
      operationId: crypto.randomUUID(),
      expectedRevision: 1,
      title: "Old title",
      assigneeId: member.user.id,
    });
    const rename = { operationId: crypto.randomUUID(), expectedRevision: first.revision, title: "New title" };
    const latest = await mutateTask(env, member, pageId, first.rowId, rename);
    await changeProjection(pageId, [
      {
        sql: "UPDATE table_cells SET text_value='Old title',json_value=json_quote('Old title'),cell_revision=? WHERE row_id=? AND column_id=?",
        binds: [first.revision, first.rowId, taskColumns(pageId).title],
      },
      { sql: "UPDATE table_state SET revision=? WHERE page_id=?", binds: [first.revision, pageId] },
      { sql: "UPDATE table_authority SET projected_revision=? WHERE page_id=?", binds: [first.revision, pageId] },
    ]);
    expect(await requestRepairTableProjection(env, member, pageId)).toMatchObject({ repair: { state: "pending" } });
    const [stale] = (await listTasks(env, member, { mine: true })).tasks;
    expect(stale).toMatchObject({ title: "Old title", revision: TASK_REPAIR_READ_REVISION, editable: false });
    expect(await mutateTask(env, member, pageId, first.rowId, rename)).toMatchObject({ replayed: true });
    const edit = { operationId: crypto.randomUUID(), title: "Edited title" };
    await expect(
      mutateTask(env, member, pageId, first.rowId, { ...edit, expectedRevision: latest.revision }),
    ).rejects.toMatchObject({ status: 503, code: "table_projection_repairing" });
    await finishAlarmRepair(pageId);
    expect(await verifyTableProjection(env, pageId)).toMatchObject({ projectionMatches: true });
    await expect(
      mutateTask(env, member, pageId, first.rowId, { ...edit, expectedRevision: stale!.revision }),
    ).rejects.toMatchObject({ status: 422, code: "invalid_revision" });
    const [fresh] = (await listTasks(env, member, { mine: true })).tasks;
    expect(fresh).toMatchObject({ title: "New title", revision: latest.revision, editable: true });
    expect(
      await mutateTask(env, member, pageId, first.rowId, { ...edit, expectedRevision: fresh!.revision }),
    ).toMatchObject({ revision: latest.revision + 1 });
  });
  it("keeps the completion refresh armed through eviction and a failed broadcast", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const stub = env.TABLE.getByName(pageId);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      await runInDurableObject(stub, (instance) => {
        // Interrupt dispatch after the enqueue transaction commits, as a reset could.
        (instance as unknown as { startTaskRefresh(): void }).startTaskRefresh = () => undefined;
      });
      expect(await repairTableProjection(env, member, pageId)).toMatchObject({ projectionMatches: true });
      const completed = await repairRefreshState(stub);
      expect(completed).toMatchObject({
        repair: null,
        taskRefresh: { id: expect.any(String) },
        alarm: expect.any(Number),
      });
      await evictDurableObject(stub);

      const send = vi.fn().mockImplementationOnce(() => new Response(null, { status: 503 }));
      send.mockImplementationOnce(() => new Response(null, { status: 202 }));
      const restore = await interceptRepairRefresh(stub, pageId, send);
      try {
        expect(await advanceTableAlarm(stub)).toBe(true);
        await expect.poll(() => send.mock.calls.length).toBe(1);
        const retry = await repairRefreshState(stub);
        expect(retry.taskRefresh).toMatchObject({ id: completed.taskRefresh!.id });
        expect(retry.taskRefresh!.nextAttemptAt).toBeGreaterThan(completed.taskRefresh!.nextAttemptAt);
        expect(retry.alarm).toBe(retry.taskRefresh!.nextAttemptAt);
        expect(await advanceTableAlarm(stub)).toBe(true);
        await expect.poll(async () => (await repairRefreshState(stub)).taskRefresh).toBeUndefined();
        expect(send).toHaveBeenCalledTimes(2);
      } finally {
        await restore();
      }
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "complete" });
    } finally {
      now.mockRestore();
    }
  });
  it("completes repair and accepts edits while a fence refresh is still in flight", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const stub = env.TABLE.getByName(pageId);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const fenceAck = deferred<Response>();
    const send = vi
      .fn((): Response | Promise<Response> => new Response(null, { status: 200 }))
      .mockImplementationOnce(() => new Response(null, { status: 503 }))
      .mockImplementationOnce(() => fenceAck.promise)
      .mockImplementationOnce(() => new Response(null, { status: 503 }));
    const restore = await interceptRepairRefresh(stub, pageId, send);
    try {
      const started = await requestRepairTableProjection(env, member, pageId);
      expect(started).toHaveProperty("repair");
      const fence = (await repairRefreshState(stub)).taskRefresh!;
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect(await advanceTableAlarm(stub, fence.nextAttemptAt)).toBe(true);
      await expect.poll(() => send.mock.calls.length).toBe(2);
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ phase: "verify" });
      const complete = await requestRepairTableProjection(env, member, pageId);
      expect(complete).toMatchObject({ projectionMatches: true });
      const completed = (await repairRefreshState(stub)).taskRefresh!;
      expect(completed.id).not.toBe(fence.id);
      await expect.poll(() => send.mock.calls.length).toBe(3);
      await expect(
        mutateTask(env, member, pageId, null, {
          operationId: crypto.randomUUID(),
          expectedRevision: 1,
          title: "After repair",
        }),
      ).resolves.toMatchObject({ revision: 2 });

      fenceAck.resolve(new Response(null, { status: 200 }));
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "complete" });
      const retry = (await repairRefreshState(stub)).taskRefresh;
      expect(retry).toMatchObject({ id: completed.id });
      expect(await advanceTableAlarm(stub, retry!.nextAttemptAt)).toBe(true);
      await expect.poll(() => send.mock.calls.length).toBe(5);
      await expect.poll(async () => (await repairRefreshState(stub)).taskRefresh).toBeUndefined();
    } finally {
      fenceAck.resolve(new Response(null, { status: 200 }));
      await restore();
      now.mockRestore();
    }
  });
  it("retries a fence refresh while the repair is blocked", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const stub = env.TABLE.getByName(pageId);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    const send = vi.fn().mockImplementationOnce(() => new Response(null, { status: 503 }));
    send.mockImplementation(() => new Response(null, { status: 200 }));
    const restore = await interceptRepairRefresh(stub, pageId, send);
    try {
      await requestRepairTableProjection(env, member, pageId);
      await expect.poll(() => send.mock.calls.length).toBe(1);
      await runInDurableObject(stub, async (instance, state) => {
        state.storage.sql.exec("UPDATE meta SET value=json_set(value, '$.repairIntent.phase', 'blocked') WHERE id=1");
        await (instance as unknown as { clearWorkAlarm(owner: "repair"): Promise<void> }).clearWorkAlarm("repair");
      });
      const parked = await repairRefreshState(stub);
      expect(parked).toMatchObject({ repair: null, taskRefresh: { nextAttemptAt: parked.alarm } });
      expect(await advanceTableAlarm(stub)).toBe(true);
      await expect.poll(async () => (await repairRefreshState(stub)).taskRefresh).toBeUndefined();
      expect(await tableRepairStatus(env, pageId)).toMatchObject({ state: "blocked" });
      expect(await advanceTableAlarm(stub)).toBe(false);
    } finally {
      await restore();
      now.mockRestore();
    }
  });
  it("arms a refresh when waking with an old numeric marker", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const stub = env.TABLE.getByName(pageId);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 60_000);
    try {
      await runInDurableObject(stub, async (_instance, state) => {
        state.storage.sql.exec("UPDATE meta SET value=json_set(value, '$.taskRefreshPending', 1) WHERE id=1");
        await state.storage.deleteAlarm();
      });
      await evictDurableObject(stub);
      expect(await repairRefreshState(stub)).toMatchObject({
        alarm: expect.any(Number),
        taskRefresh: { id: expect.any(String) },
      });
      expect(await advanceTableAlarm(stub)).toBe(true);
      await expect.poll(async () => (await repairRefreshState(stub)).taskRefresh).toBeUndefined();
      await evictDurableObject(stub);
      expect(await advanceTableAlarm(stub)).toBe(false);
    } finally {
      now.mockRestore();
    }
  });
  it("clears scheduled refresh work on deletion while delivery is in flight", async () => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const stub = env.TABLE.getByName(pageId);
    const ack = deferred<Response>();
    const send = vi.fn(() => ack.promise);
    const restore = await interceptRepairRefresh(stub, pageId, send);
    try {
      await requestRepairTableProjection(env, member, pageId);
      await expect.poll(() => send.mock.calls.length).toBe(1);
      expect((await repairRefreshState(stub)).taskRefresh).toBeDefined();
      await env.DB.prepare("UPDATE pages SET archived_at=1 WHERE id=?").bind(pageId).run();
      const deletion = await acceptPageDeletion(env, member.workspace.id, member.user.id, pageId);
      await processDeletionJob(env, deletion.jobId);
      ack.resolve(new Response(null, { status: 200 }));
      await expect(tableInternal(env, pageId, "/verify")).rejects.toMatchObject({ code: "table_purged" });
      const purged = await repairRefreshState(stub);
      expect(purged.taskRefresh).toBeUndefined();
      expect(purged.alarm).toBeNull();
    } finally {
      ack.resolve(new Response(null, { status: 200 }));
      await restore();
    }
  });
  it("repairs a D1 projection from authority and purges durable state", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
    await write(pageId, member, "create_row", { values: { title: "Original" } });
    const registry = await env.DB.prepare("SELECT generation FROM table_authority WHERE page_id=?")
      .bind(pageId)
      .first<{ generation: number }>();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO table_projection_context VALUES(?,?)").bind(pageId, registry!.generation),
      env.DB.prepare("UPDATE table_cells SET text_value='Corrupt',json_value='\"Corrupt\"' WHERE column_id='title'"),
      env.DB.prepare("DELETE FROM table_projection_context WHERE page_id=?").bind(pageId),
    ]);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(false);
    await repairTableProjection(env, member, pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    expect(await env.DB.prepare("SELECT text_value FROM table_cells WHERE column_id='title'").first()).toEqual({
      text_value: "Original",
    });
    await env.DB.prepare("UPDATE pages SET archived_at=1 WHERE id=?").bind(pageId).run();
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      state.storage.sql.exec("INSERT INTO publication_snapshots VALUES('private-copy','retired',1,1,'{}')");
      state.storage.sql.exec("INSERT INTO publication_snapshot_rows VALUES('private-copy',0,'private content')");
    });
    const deletion = await acceptPageDeletion(env, member.workspace.id, member.user.id, pageId);
    await processDeletionJob(env, deletion.jobId);
    await expect(tableInternal(env, pageId, "/verify")).rejects.toMatchObject({ code: "table_purged" });
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      expect(state.storage.sql.exec("SELECT 1 FROM publication_snapshots").toArray()).toEqual([]);
      expect(state.storage.sql.exec("SELECT 1 FROM publication_snapshot_rows").toArray()).toEqual([]);
      // Simulate an older deployment which left a copy in an already-purged object.
      state.storage.sql.exec("INSERT INTO publication_snapshots VALUES('old-copy','retired',1,1,'{}')");
      state.storage.sql.exec("INSERT INTO publication_snapshot_rows VALUES('old-copy',0,'old private content')");
    });
    await evictDurableObject(env.TABLE.getByName(pageId));
    await runInDurableObject(env.TABLE.getByName(pageId), (_instance, state) => {
      expect(state.storage.sql.exec("SELECT 1 FROM publication_snapshots").toArray()).toEqual([]);
      expect(state.storage.sql.exec("SELECT 1 FROM publication_snapshot_rows").toArray()).toEqual([]);
    });
  });

  it("repairs swapped header keys and absent cells while preserving explicit nulls", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "alpha", name: "Alpha", type: "text" });
    await write(pageId, member, "create_column", { id: "beta", name: "Beta", type: "text" });
    await write(pageId, member, "create_row", { id: "repair-row", values: { alpha: null } });
    const generation = await env.DB.prepare("SELECT generation FROM table_authority WHERE page_id=?")
      .bind(pageId)
      .first<number>("generation");
    await env.DB.batch([
      env.DB.prepare("INSERT INTO table_projection_context VALUES(?,?)").bind(pageId, generation),
      env.DB.prepare("UPDATE table_columns SET name_key=NULL WHERE page_id=?").bind(pageId),
      env.DB.prepare("UPDATE table_columns SET name='Beta',name_key='beta' WHERE id='alpha'"),
      env.DB.prepare("UPDATE table_columns SET name='Alpha',name_key='alpha' WHERE id='beta'"),
      env.DB.prepare(
        "INSERT INTO table_cells(row_id,column_id,text_value,updated_at) VALUES('repair-row','beta','Stale',1)",
      ),
      env.DB.prepare("DELETE FROM table_projection_context WHERE page_id=?").bind(pageId),
    ]);
    await repairTableProjection(env, member, pageId);
    for (let i = 0; i < 20; i++) {
      if (
        (await env.DB.prepare("SELECT state FROM table_authority WHERE page_id=?").bind(pageId).first("state")) === "do"
      )
        break;
      await runInDurableObject(env.TABLE.getByName(pageId), async (instance) => {
        await (instance as unknown as { resumeRepair(): Promise<unknown> }).resumeRepair();
      });
    }
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    expect(
      (
        await env.DB.prepare("SELECT id,name,name_key FROM table_columns WHERE page_id=? ORDER BY id")
          .bind(pageId)
          .all()
      ).results,
    ).toEqual([
      { id: "alpha", name: "Alpha", name_key: "alpha" },
      { id: "beta", name: "Beta", name_key: "beta" },
    ]);
    expect(
      await env.DB.prepare("SELECT 1 FROM table_cells WHERE row_id='repair-row' AND column_id='beta'").first(),
    ).toBeNull();
    expect((await queryTable(env, member, pageId)).rows[0]!.cells.alpha).toBeNull();
  });
  it.each(["create", "rename", "archive"] as const)(
    "drains pending task %s effects before repairing and preserves failed retries",
    async (kind) => {
      const { pageId, member } = await fixture(true);
      await enableTableAuthority(env, member, pageId);
      const original = await mutateTask(env, member, pageId, null, {
        title: "Original task",
        operationId: "repair-original",
        expectedRevision: 1,
      });
      const trigger =
        kind === "create"
          ? "BEFORE INSERT ON pages WHEN NEW.title='Pending task'"
          : kind === "rename"
            ? "BEFORE UPDATE OF title ON pages WHEN NEW.title='Pending task'"
            : "BEFORE UPDATE OF archived_at ON pages WHEN NEW.archived_at IS NOT NULL";
      await env.DB.prepare(
        `CREATE TRIGGER pending_task_failure ${trigger} BEGIN SELECT RAISE(ABORT,'transient_publication_failure'); END`,
      ).run();
      const body = {
        operationId: "repair-pending",
        expectedRevision: 2,
        ...(kind === "archive" ? { archived: true } : { title: "Pending task" }),
      };
      await expect(
        mutateTask(env, member, pageId, kind === "create" ? null : original.rowId, body),
      ).rejects.toMatchObject({ code: "task_projection_pending" });
      for (let retry = 0; retry < 2; retry++) {
        await expect(repairTableProjection(env, member, pageId)).rejects.toMatchObject({ status: 500 });
        expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "repairing", projected_revision: 2 });
        expect(await tableInternal(env, pageId, "/verify")).toMatchObject({ revision: 3, projectedRevision: 2 });
      }
      await env.DB.prepare("DROP TRIGGER pending_task_failure").run();
      expect((await repairTableProjection(env, member, pageId)).projectionMatches).toBe(true);
      const replay = await mutateTask(env, member, pageId, kind === "create" ? null : original.rowId, body);
      expect(replay.replayed).toBe(true);
      const detail = await env.DB.prepare("SELECT title,archived_at FROM pages WHERE id=?")
        .bind(replay.detailPageId)
        .first<{ title: string; archived_at: number | null }>();
      expect(detail!.title).toBe(kind === "archive" ? "Original task" : "Pending task");
      expect(detail!.archived_at !== null).toBe(kind === "archive");
      expect(
        await env.DB.prepare(
          "SELECT count(*) count FROM task_mutation_receipts WHERE operation_id='repair-pending'",
        ).first(),
      ).toEqual({ count: 1 });
      expect(
        await env.DB.prepare("SELECT count(*) count FROM archive_disconnect_targets WHERE page_id=?")
          .bind(replay.detailPageId)
          .first(),
      ).toEqual({ count: Number(kind === "archive") });
      expect((await queryTable(env, member, pageId)).rows).toHaveLength(kind === "create" ? 2 : 1);
    },
  );
  it("advances the seed watermark only after the complete rebuild and resumes a failed seed", async () => {
    const { pageId, member } = await fixture();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,type,position) VALUES('seed-title',?,'Title','text',0)",
      ).bind(pageId),
      env.DB.prepare(
        "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) VALUES('seed-row',?,0,?,1,1)",
      ).bind(pageId, member.user.id),
      env.DB.prepare(
        "INSERT INTO table_cells(row_id,column_id,text_value,updated_at) VALUES('seed-row','seed-title','Captured',1)",
      ),
      env.DB.prepare(
        "CREATE TRIGGER failed_seed_projection BEFORE INSERT ON table_cells BEGIN SELECT RAISE(ABORT,'transient_seed_failure'); END",
      ),
    ]);
    await expect(enableTableAuthority(env, member, pageId)).rejects.toMatchObject({ status: 500 });
    expect(await tableRegistryForTest(pageId)).toMatchObject({ state: "seeding", projected_revision: 0 });
    expect(await tableInternal(env, pageId, "/verify")).toMatchObject({ revision: 1, projectedRevision: 0 });
    await expect(tableInternal(env, pageId, "/repair", {})).rejects.toMatchObject({
      status: 503,
      code: "table_projection_pending",
    });
    await env.DB.prepare("DROP TRIGGER failed_seed_projection").run();
    await enableTableAuthority(env, member, pageId);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
    expect((await queryTable(env, member, pageId)).rows[0]).toMatchObject({
      id: "seed-row",
      cells: { "seed-title": "Captured" },
    });
    await write(pageId, member, "create_column", { name: "Committed property", type: "text" });
    await expect(tableInternal(env, pageId, "/seed-finish", {})).rejects.toMatchObject({
      status: 409,
      code: "table_seed_conflict",
    });
  });
  it("rejects stale seed uploads and leaves committed cells and computed stamps unchanged", async () => {
    const { pageId, member } = await fixture();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO table_columns(id,page_id,name,type,position) VALUES('seed-number',?,'Number','number',0)",
      ).bind(pageId),
      env.DB.prepare(
        "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at) VALUES('seed-row',?,0,?,1,1)",
      ).bind(pageId, member.user.id),
      env.DB.prepare(
        "INSERT INTO table_cells(row_id,column_id,number_value,updated_at) VALUES('seed-row','seed-number',1,1)",
      ),
    ]);
    await enableTableAuthority(env, member, pageId);
    const baseline = (await queryTable(env, member, pageId)).rows;
    await write(pageId, member, "create_column", {
      id: "seed-formula",
      name: "Formula",
      type: "formula",
      source: 'prop("Number") * 2',
    });
    await write(pageId, member, "update_cells", { rowId: "seed-row", values: { "seed-number": 7 } });
    const current = await queryTable(env, member, pageId);
    await expect(tableInternal(env, pageId, "/seed-rows", { generation: 1, rows: baseline })).rejects.toMatchObject({
      status: 409,
      code: "table_seed_conflict",
    });
    await expect(tableInternal(env, pageId, "/seed-finish", {})).rejects.toMatchObject({
      status: 409,
      code: "table_seed_conflict",
    });
    expect(await queryTable(env, member, pageId)).toEqual(current);
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it("verifies a completed event-free seed without performing another projection write", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    const before = await tableInternal(env, pageId, "/verify");
    await env.DB.prepare(
      "CREATE TRIGGER completed_seed_readonly BEFORE INSERT ON table_projection_context BEGIN SELECT RAISE(ABORT,'completed_seed_must_be_readonly'); END",
    ).run();
    try {
      expect(await tableInternal(env, pageId, "/seed-finish", {})).toEqual(before);
    } finally {
      await env.DB.prepare("DROP TRIGGER IF EXISTS completed_seed_readonly").run();
    }
  });
  it("invalidates direct and transitive formula views when the edited formula changes result type", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "source", name: "Source", type: "formula", source: "1" });
    await write(pageId, member, "create_column", {
      id: "dependent",
      name: "Dependent",
      type: "formula",
      source: 'prop("Source")',
    });
    await write(pageId, member, "create_column", {
      id: "transitive",
      name: "Transitive",
      type: "formula",
      source: 'prop("Dependent")',
    });
    await write(pageId, member, "create_row", { values: {} });
    for (const columnId of ["source", "transitive"])
      await write(pageId, member, "save_view", {
        id: `${columnId}-view`,
        name: columnId,
        filters: { kind: "condition", columnId, operator: "gt", value: 0 },
        calculations: { [columnId]: "sum" },
      });
    const sameTypeBefore = await queryTable(env, member, pageId, "viewId=source-view");
    await write(pageId, member, "update_column", {
      columnId: "source",
      revision: sameTypeBefore.columns.find((column) => column.id === "source")!.revision,
      source: "2",
    });
    const sameTypeAfter = await queryTable(env, member, pageId, "viewId=source-view");
    expect(sameTypeAfter.invalidView).toBe(false);
    expect(sameTypeAfter.view?.revision).toBe(sameTypeBefore.view?.revision);
    const before = await queryTable(env, member, pageId);
    await write(pageId, member, "update_column", {
      columnId: "source",
      revision: before.columns.find((column) => column.id === "source")!.revision,
      source: '"done"',
    });
    for (const columnId of ["source", "transitive"]) {
      const data = await queryTable(env, member, pageId, `viewId=${columnId}-view`);
      expect(data.invalidView).toBe(true);
      expect(data.rows).toHaveLength(1);
      expect(data.columns.find((column) => column.id === columnId)!.config?.resultType).toBe("string");
    }
    expect((await verifyTableProjection(env, pageId)).projectionMatches).toBe(true);
  });
  it.each([false, true])(
    "adds rows through computed equality filters without writing read-only defaults (task=%s)",
    async (task) => {
      const { pageId, member } = await fixture(task);
      await enableTableAuthority(env, member, pageId);
      const titleId = task ? `${pageId}-title` : "default-title";
      if (!task) await write(pageId, member, "create_column", { id: titleId, name: "Title", type: "text" });
      await write(pageId, member, "create_column", {
        id: "default-formula",
        name: "Computed",
        type: "formula",
        source: "1",
      });
      await write(pageId, member, "create_column", { id: "default-creator", name: "Creator", type: "created_by" });
      await write(pageId, member, "save_view", {
        id: "computed-defaults",
        name: "Computed defaults",
        filters: {
          kind: "group",
          operator: "and",
          filters: [
            { kind: "condition", columnId: titleId, operator: "eq", value: "Default title" },
            { kind: "condition", columnId: "default-formula", operator: "eq", value: 1 },
            { kind: "condition", columnId: "default-creator", operator: "eq", value: member.user.id },
          ],
        },
      });
      if (task)
        await mutateTask(env, member, pageId, null, {
          operationId: "computed-default-task",
          expectedRevision: (await queryTable(env, member, pageId)).revision,
          viewId: "computed-defaults",
        });
      else await write(pageId, member, "create_row", { values: {}, viewId: "computed-defaults" });
      const data = await queryTable(env, member, pageId, "viewId=computed-defaults");
      expect(data.rows).toHaveLength(1);
      expect(data.rows[0]!.cells[titleId]).toBe("Default title");
      expect(data.rows[0]!.cells["default-creator"]).toBe(member.user.id);
      expect(data.rows[0]!.computedCells?.["default-formula"]?.value).toBe(1);
    },
  );
  it.each(["select", "status", "multi_select"] as const)(
    "searches normalized %s option labels and keeps pagination/filter counts consistent",
    async (type) => {
      const { pageId, member } = await fixture();
      await enableTableAuthority(env, member, pageId);
      await write(pageId, member, "create_column", { id: "searched-state", name: "State", type });
      await write(pageId, member, "create_column", { id: "searched-title", name: "Title", type: "text" });
      await write(pageId, member, "add_option", {
        columnId: "searched-state",
        id: "selected-option-id",
        label: "Ｒｅａｄｙ  for review",
      });
      const value = type === "multi_select" ? ["selected-option-id"] : "selected-option-id";
      for (const name of ["First", "Second"])
        await write(pageId, member, "create_row", { values: { "searched-state": value, "searched-title": name } });
      const params = new URLSearchParams({ q: "READY for review", limit: "1" });
      const first = await queryTable(env, member, pageId, params.toString());
      expect(first.rowCount).toBe(2);
      expect(first.rows).toHaveLength(1);
      params.set("cursor", first.nextCursor!);
      const second = await queryTable(env, member, pageId, params.toString());
      expect(second.rowCount).toBe(2);
      expect(second.rows[0]!.id).not.toBe(first.rows[0]!.id);
      expect(second.nextCursor).toBeNull();
      expect((await queryTable(env, member, pageId, "q=selected-option-id")).rowCount).toBe(0);
      await write(pageId, member, "save_view", {
        id: "search-filter",
        name: "Search filter",
        filters: { kind: "condition", columnId: "searched-title", operator: "eq", value: "First" },
      });
      expect((await queryTable(env, member, pageId, "viewId=search-filter&q=ready")).rowCount).toBe(1);
      await write(pageId, member, "delete_option", { columnId: "searched-state", optionId: "selected-option-id" });
      expect((await queryTable(env, member, pageId, "q=ready")).rowCount).toBe(0);
    },
  );
  it("moves timestamp rows to the selected viewer month while preserving their source clock", async () => {
    const { pageId, member } = await fixture();
    await enableTableAuthority(env, member, pageId);
    await write(pageId, member, "create_column", { id: "viewer-date", name: "Date", type: "date" });
    const row = await write(pageId, member, "create_row", {
      values: { "viewer-date": "2026-10-02T00:15:00.125+09:00" },
    });
    await write(pageId, member, "save_view", {
      id: "viewer-calendar",
      name: "Calendar",
      kind: "calendar",
      columnId: "viewer-date",
    });
    await write(pageId, member, "move_row", {
      rowId: row.result.rowId,
      viewId: "viewer-calendar",
      targetDate: "2026-11-01",
    });
    expect((await queryTable(env, member, pageId)).rows[0]!.cells["viewer-date"]).toBe("2026-11-01T00:15:00.125+09:00");
    await write(pageId, member, "move_row", {
      rowId: row.result.rowId,
      viewId: "viewer-calendar",
      targetDate: "2026-11-01",
      timeZone: "America/Los_Angeles",
    });
    const data = await queryTable(
      env,
      member,
      pageId,
      "viewId=viewer-calendar&month=2026-11&timeZone=America%2FLos_Angeles",
    );
    expect(data.rows).toHaveLength(1);
    expect(data.rows[0]!.cells["viewer-date"]).toBe("2026-11-02T00:15:00.125+09:00");
    await expect(
      write(pageId, member, "move_row", {
        rowId: row.result.rowId,
        viewId: "viewer-calendar",
        targetDate: "2026-11-02",
        timeZone: "Unknown/Zone",
      }),
    ).rejects.toMatchObject({ status: 422 });
  });
});

async function tableRegistryForTest(pageId: string) {
  return env.DB.prepare("SELECT state,generation,projected_revision FROM table_authority WHERE page_id=?")
    .bind(pageId)
    .first();
}

/** Unlike runDurableObjectAlarm, reach the stored deadline before invoking work.
 * Table alarms distinguish work deadlines from earlier socket-only wakes. */
async function advanceTableAlarm(stub: DurableObjectStub, atLeast = 0) {
  return runInDurableObject(stub, async (instance, state) => {
    const deadline = await state.storage.getAlarm();
    if (deadline === null) return false;
    const original = Date.now;
    Date.now = () => Math.max(original(), deadline + 1, atLeast);
    try {
      await (instance as { alarm(): Promise<void> }).alarm();
      return true;
    } finally {
      Date.now = original;
    }
  });
}

it("keeps the earliest projection deadline while allowing explicit repair retry replacement", async () => {
  const { pageId, member } = await fixture();
  await enableTableAuthority(env, member, pageId);
  await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
    const internal = instance as unknown as {
      scheduleAlarm(delay: number, owner?: "repair" | "projection"): Promise<void>;
    };
    const clock = Date.now(),
      now = vi.spyOn(Date, "now").mockReturnValue(clock);
    try {
      await internal.scheduleAlarm(1000);
      await internal.scheduleAlarm(10_000);
      let deadlines = JSON.parse(
        state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
      );
      expect(deadlines.projection).toBe(clock + 1000);
      expect(await state.storage.getAlarm()).toBe(clock + 1000);
      await internal.scheduleAlarm(1000, "repair");
      await internal.scheduleAlarm(10_000, "repair");
      deadlines = JSON.parse(
        state.storage.sql.exec<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1").one().value,
      );
      expect(deadlines.repair).toBe(clock + 10_000);
      expect(deadlines.projection).toBe(clock + 1000);
    } finally {
      now.mockRestore();
    }
  });
});

it("replays committed tasks with four metadata D1 reads and one authority request", async () => {
  const { pageId, member } = await fixture(true);
  await enableTableAuthority(env, member, pageId);
  const body = { operationId: "counted-task-replay", title: "Original", expectedRevision: 1 };
  const first = await mutateTask(env, member, pageId, null, body);
  const serviceSql: string[] = [],
    authoritySql: string[] = [];
  let rounds = 0,
    original!: Env;
  const stub = env.TABLE.getByName(pageId);
  await runInDurableObject(stub, (instance) => {
    const internal = instance as unknown as { env: Env };
    original = internal.env;
    internal.env = {
      ...original,
      DB: new Proxy(original.DB, {
        get(target, property) {
          if (property === "prepare")
            return (sql: string) => {
              authoritySql.push(sql);
              return target.prepare(sql);
            };
          const value = Reflect.get(target, property);
          return typeof value === "function" ? value.bind(target) : value;
        },
      }),
    };
  });
  const bindings = {
    ...env,
    DB: new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            serviceSql.push(sql);
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
    TABLE: new Proxy(env.TABLE, {
      get(target, property) {
        if (property === "getByName")
          return (name: string) => {
            rounds++;
            return target.getByName(name);
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  } as Env;
  try {
    const replay = await mutateTask(bindings, member, pageId, null, body);
    expect(replay).toMatchObject({ generation: 1, revision: first.revision, replayed: true, rowId: first.rowId });
    // The page and task-receipt reads predate metadata lookup; the remaining four are additional.
    expect(serviceSql).toHaveLength(4);
    expect(authoritySql).toHaveLength(2);
    expect(serviceSql.filter((sql) => sql.includes("FROM table_authority"))).toHaveLength(1);
    expect(rounds).toBe(1);
  } finally {
    await runInDurableObject(stub, (instance) => {
      (instance as unknown as { env: Env }).env = original;
    });
  }
});
it.each(["membership", "space", "protected-session"] as const)(
  "checks current %s authorization despite captured receipt construction data",
  async (kind) => {
    const { pageId, member } = await fixture(true);
    await enableTableAuthority(env, member, pageId);
    const operationId = `fresh-receipt-${kind}`;
    await mutateTask(env, member, pageId, null, { operationId, title: "Private task", expectedRevision: 1 });
    const backup = `backup-${member.user.id}`;
    await env.DB.batch([
      env.DB.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?,'Backup',?,1,1)").bind(
        backup,
        `${backup}@example.test`,
      ),
      env.DB.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES(?,?,'owner',1)").bind(
        member.workspace.id,
        backup,
      ),
    ]);
    await env.DB.prepare("UPDATE workspace_members SET role='editor' WHERE user_id=?").bind(member.user.id).run();
    member.role = "editor";
    const source = await pageForMember(env, member, pageId);
    await env.DB.prepare("INSERT INTO space_members(space_id,user_id,role,created_at) VALUES(?,?,'editor',1)")
      .bind(source.space_id, member.user.id)
      .run();
    await env.DB.prepare("UPDATE spaces SET visibility='private' WHERE id=?").bind(source.space_id).run();
    const captured = await pageForMember(env, member, pageId);
    if (kind === "membership")
      await env.DB.prepare("DELETE FROM workspace_members WHERE user_id=?").bind(member.user.id).run();
    if (kind === "space") await env.DB.prepare("DELETE FROM space_members WHERE user_id=?").bind(member.user.id).run();
    await expect(
      tableReceiptCoverage(env, member, pageId, operationId, {
        page: captured,
        ...(kind === "protected-session" ? { authorization: { sql: "0", binds: [] } } : {}),
      }),
    ).rejects.toMatchObject({ status: 403, code: "table_forbidden" });
  },
);
it("preserves a committed task replay when optional receipt metadata cannot be read", async () => {
  const { pageId, member } = await fixture(true);
  await enableTableAuthority(env, member, pageId);
  const body = { operationId: "unavailable-coverage", title: "Committed", expectedRevision: 1 };
  const first = await mutateTask(env, member, pageId, null, body);
  const warning = vi.spyOn(logger, "warn");
  const bindings = {
    ...env,
    DB: new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            if (sql.includes("SELECT * FROM table_authority")) throw new Error("injected metadata failure");
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  } as Env;
  try {
    const replay = await mutateTask(bindings, member, pageId, null, body);
    expect(replay).toMatchObject({ rowId: first.rowId, revision: first.revision, replayed: true });
    expect(replay).not.toHaveProperty("generation");
    expect(warning).toHaveBeenCalledWith(
      "tasks.replay.coverage_unavailable",
      "tasks",
      expect.any(String),
      { operationId: body.operationId, pageId },
      expect.any(Error),
    );
  } finally {
    warning.mockRestore();
  }
});

it.each(
  (["d1", "do", "missing"] as const).flatMap((state) =>
    (["nonmember", "private-space editor"] as const).map((principal) => ({ state, principal })),
  ),
)("checks $principal receipt page access before $state registry state", async ({ state, principal }) => {
  const { pageId, member } = await fixture();
  if (state === "do") await enableTableAuthority(env, member, pageId);
  if (state === "d1")
    await env.DB.prepare(
      "INSERT INTO table_authority(page_id,state,generation,seed_revision,projected_revision) VALUES(?,'d1',1,1,1)",
    )
      .bind(pageId)
      .run();
  const page = await pageForMember(env, member, pageId);
  await env.DB.prepare("UPDATE spaces SET visibility='private' WHERE id=?").bind(page.space_id).run();
  if (principal === "private-space editor") {
    await addReceiptBackupOwner(member);
    await env.DB.prepare("UPDATE workspace_members SET role='editor' WHERE workspace_id=? AND user_id=?")
      .bind(member.workspace.id, member.user.id)
      .run();
  }
  const outsider =
    principal === "nonmember"
      ? { ...member, user: { ...member.user, id: "not-a-member" } }
      : { ...member, role: "editor" as const };
  let registryReads = 0,
    accessReads = 0;
  const bindings = {
    ...env,
    DB: new Proxy(env.DB, {
      get(target, property) {
        if (property === "prepare")
          return (sql: string) => {
            if (sql.includes("SELECT * FROM table_authority")) registryReads++;
            if (sql.includes("wm.role workspace_role")) accessReads++;
            return target.prepare(sql);
          };
        const value = Reflect.get(target, property);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }),
  } as Env;
  await expect(tableReceiptCoverage(bindings, outsider, pageId, "unknown-operation")).rejects.toMatchObject({
    status: 404,
    code: "page_not_found",
  });
  expect(registryReads).toBe(0);
  expect(accessReads).toBe(1);
});

async function addReceiptBackupOwner(member: MemberContext) {
  const userId = `receipt-backup-${member.user.id}`;
  await env.DB.batch([
    env.DB.prepare("INSERT INTO user(id,name,email,createdAt,updatedAt) VALUES(?,'Backup',?,1,1)").bind(
      userId,
      `${userId}@example.test`,
    ),
    env.DB.prepare("INSERT INTO workspace_members(workspace_id,user_id,role,created_at) VALUES(?,?,'owner',1)").bind(
      member.workspace.id,
      userId,
    ),
  ]);
}
it.each(["d1", "do", "missing"] as const)("hides %s registry state from a removed workspace member", async (state) => {
  const { pageId, member } = await fixture();
  await addReceiptBackupOwner(member);
  if (state === "do") await enableTableAuthority(env, member, pageId);
  if (state === "d1")
    await env.DB.prepare("INSERT INTO table_authority(page_id,state) VALUES(?,'d1')").bind(pageId).run();
  await env.DB.prepare("DELETE FROM workspace_members WHERE workspace_id=? AND user_id=?")
    .bind(member.workspace.id, member.user.id)
    .run();
  await expect(tableReceiptCoverage(env, member, pageId, "receipt")).rejects.toMatchObject({
    status: 404,
    code: "page_not_found",
  });
});
it("uses the live role rather than captured owner privileges before looking up receipt registry state", async () => {
  const { pageId, member } = await fixture();
  await addReceiptBackupOwner(member);
  const page = await pageForMember(env, member, pageId);
  await env.DB.prepare("UPDATE spaces SET visibility='private' WHERE id=?").bind(page.space_id).run();
  await env.DB.prepare("UPDATE workspace_members SET role='editor' WHERE workspace_id=? AND user_id=?")
    .bind(member.workspace.id, member.user.id)
    .run();
  await expect(tableReceiptCoverage(env, member, pageId, "receipt")).rejects.toMatchObject({
    status: 404,
    code: "page_not_found",
  });
});

it("loads canonical repair cells once for an entire row batch", async () => {
  const { pageId, member } = await fixture();
  await enableTableAuthority(env, member, pageId);
  await write(pageId, member, "create_column", { id: "title", name: "Title", type: "text" });
  await write(pageId, member, "create_row", { id: "one", values: { title: null } });
  await write(pageId, member, "create_row", { id: "two", values: { title: "Two" } });
  await runInDurableObject(env.TABLE.getByName(pageId), async (instance, state) => {
    const internal = instance as unknown as {
      rows: (sql: string, ...binds: (string | number | null)[]) => unknown[];
      repairRowsStatements: (rows: unknown[]) => Promise<unknown>;
    };
    const original = internal.rows;
    let reads = 0;
    internal.rows = function (sql, ...binds) {
      if (/FROM cells\b/.test(sql)) reads++;
      return original.call(this, sql, ...binds);
    };
    try {
      await internal.repairRowsStatements(state.storage.sql.exec("SELECT * FROM rows ORDER BY id").toArray());
      expect(reads).toBe(1);
    } finally {
      internal.rows = original;
    }
  });
});
