import { registerPublicationSnapshot } from "./publication-snapshots";
import { appendLocalAudit, flushLocalAudit } from "./audit";
import { formValues, type FormField } from "../shared/public-forms";
import {
  deletionCheckpointFailure,
  deletionCheckpointStatement,
  deletionWireError,
  DeletionLeaseLostError,
  type DeletionCheckpointSnapshot,
} from "./deletion-jobs";
import { CanonicalRelations, relationProjectionIsPure } from "./table-relations";
import {
  relationDefinition,
  relationRowIds,
  rollupRelation,
  filterRelatedRows,
  type RelationInput,
} from "../shared/table-relations";
import { DurableObject } from "cloudflare:workers";
import { REALTIME_GRANT_MS, REALTIME_CLOCK_SKEW_MS, TABLE_RENEWAL_LEAD_MS } from "../shared/realtime-limits";
import type { Env } from "./env";
import type { ColumnType } from "../shared/types";
import { canonicalJson, sha256Hex, uuidFromHash } from "../shared/import-integrity";
import { TABLE_MAX_ROWS, TABLE_PAGE_MAX, TABLE_BULK_MAX_BODY_BYTES } from "../shared/table-limits";
import {
  TABLE_COLUMN_TYPES,
  TableRequestError,
  TABLE_ID_PATTERN,
  TABLE_PROTOCOL_VERSION,
  isTableIdList,
  metadataColumns,
  normalizedColumnName,
  tableFilterDefaults,
  validateTableValue,
  allowedCalculationKinds,
  versionedPropertyConfig,
  type CollaborativeColumn,
  type CollaborativeRow,
  type TableCommand,
  type TableCommandResult,
  type TableFilter,
  type TableQueryResult,
  type TableQueryCoverage,
  type TableValue,
  type TableView,
} from "../shared/table-protocol";
import { normalizeSearchValue } from "../shared/search-normalization";
import {
  computeRowFormulas,
  calculateColumn,
  type CalculationKind,
  type CalculationResult,
} from "../shared/table-computed";
import type { ComputedValue } from "../shared/formula";
import { compileFormula, retypeFormulaProperties, prepareFormulaEvaluation } from "../shared/formula";
import { compareTableProjectionContent, type TableSnapshot } from "./table-projection";
import { broadcastWorkspaceEvent } from "./workspace-events";
import { calendarDay, moveCalendarDate, validateCalendarZone } from "../shared/table-calendar";
import {
  closesDependencyLoop,
  DEFAULT_TIMELINE,
  DEPENDENCY_SHIFT_LIMIT,
  DependencyLoopError,
  isDependencyShift,
  isTimelineZoom,
  overlapsWindow,
  parseTimelineDay,
  timelineDateZones,
  timelineInterval,
  timelineInstantWindow,
  timelineWindow,
  planDependencyShift,
  waitingOrder,
  validateTimelineRange,
  type TimelineZones,
  type TaskDates,
  type TimelineSettings,
} from "../shared/table-timeline";
import { validateTaskTableCommand } from "../shared/task-table-policy";
import { taskColumns } from "../shared/tasks";
import { acceptedPageDeletionSql } from "./deletion-policy";
import { logger } from "./observability";
import { publicTaskRowIds } from "./public-task-rows";
import { pageStateSql, spaceVisibleSql } from "./page-visibility";
import {
  applySubjectFences,
  durableRealtimeFence,
  parseRoomRevocation,
  pruneSubjectFences,
  SUBJECT_FENCES_DDL,
  subjectFence,
} from "./realtime-fences";

export type ProjectionStatement = { sql: string; binds: (string | number | null)[] };
const REPAIR_ENTITY_LIMIT = 100;
const PROJECTION_MAX_BYTES = 1_000_000;
const DELETE_PROJECTED_ROW = "DELETE FROM table_rows WHERE id=? AND page_id=?";
const PROJECTION_INSERT_SQL = {
  table_columns:
    "INSERT INTO table_columns(id,page_id,name,type,position,config_json,property_revision,property_generation,name_key) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET name=excluded.name,type=excluded.type,position=excluded.position,config_json=excluded.config_json,property_revision=excluded.property_revision,property_generation=excluded.property_generation,name_key=excluded.name_key",
  table_select_options:
    "INSERT INTO table_select_options(id,column_id,label,label_search_value,position,color) VALUES(?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET label=excluded.label,label_search_value=excluded.label_search_value,position=excluded.position,color=excluded.color",
  table_rows:
    "INSERT INTO table_rows(id,page_id,position,created_by,created_at,updated_at,updated_by,row_revision) VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET position=excluded.position,updated_at=excluded.updated_at,updated_by=excluded.updated_by,row_revision=excluded.row_revision",
  table_row_pages:
    "INSERT INTO table_row_pages(row_id,page_id,created_at) VALUES(?,?,?) ON CONFLICT(row_id) DO NOTHING",
  table_cells:
    "INSERT INTO table_cells(row_id,column_id,text_value,text_search_value,number_value,boolean_value,date_value,select_value,json_value,cell_revision,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(row_id,column_id) DO UPDATE SET text_value=excluded.text_value,text_search_value=excluded.text_search_value,number_value=excluded.number_value,boolean_value=excluded.boolean_value,date_value=excluded.date_value,select_value=excluded.select_value,json_value=excluded.json_value,cell_revision=excluded.cell_revision,updated_at=excluded.updated_at",
  table_computed_cells:
    "INSERT INTO table_computed_cells(row_id,column_id,value_json,source_json,revision) VALUES(?,?,?,?,?) ON CONFLICT(row_id,column_id) DO UPDATE SET value_json=excluded.value_json,source_json=excluded.source_json,revision=excluded.revision",
  table_views:
    "INSERT INTO table_views(page_id,id,owner_id,value_json) VALUES(?,?,?,?) ON CONFLICT(page_id,id) DO UPDATE SET owner_id=excluded.owner_id,value_json=excluded.value_json",
  table_people:
    "INSERT INTO table_people(page_id,user_id,name) VALUES(?,?,?) ON CONFLICT(page_id,user_id) DO UPDATE SET name=excluded.name",
};

const COMPUTED_DELETE_SQL =
  "DELETE FROM table_computed_cells WHERE row_id IN (SELECT value FROM json_each(?)) AND row_id IN (SELECT id FROM table_rows WHERE page_id=?)";
// A trigger queues this row for the first change since a posted table was last refreshed.
const OUTDATED_SLACK_TABLE_SQL = `SELECT 1 FROM slack_posts post
  JOIN outbox ON outbox.id = 'outbox:slack-post:' || post.id || ':' || (post.shown_revision + 1)
  WHERE post.page_id = ? AND post.kind = 'table' AND post.state = 'sent' AND outbox.enqueued_at IS NULL LIMIT 1`;
type Prerequisite = { table: string; columns: string[]; binds: ProjectionStatement["binds"] };
type PendingEvent = {
  revision: number;
  operation_id: string;
  value: string;
  cancel_row_id: string | null;
  next_step: number;
};
type CommandProjection = {
  revision: number;
  time: number;
  projection: ProjectionStatement[];
  prerequisites: Map<string, Prerequisite>;
  createdRows: Set<string>;
  deletedRows: Set<string>;
  createdColumns: Set<string>;
  createdOptions: Set<string>;
};
export type TableActor = {
  pageId: string;
  workspaceId: string;
  userId: string;
  /** The signed-in session behind the grant, so signing out one device fences only its sockets. */
  sessionId?: string;
  generation: number;
  expiresAt: number;
  socketExpiresAt?: number;
  socketRenewable?: boolean;
  authGeneration?: number;
  creation?: { board: boolean; calendar: boolean; gallery?: boolean; timeline?: boolean };
  authorization?: { sql: string; binds: unknown[] };
  effects?: ProjectionStatement[];
  effectsAfter?: ProjectionStatement[];
  detailPageId?: string;
  allowDeleteDetail?: boolean;
  cancelRowOnPublicationFailure?: string;
  form?: { id: string; version: number; source: string; principalId?: string; fields?: FormField[] };
  taskMutation?: true;
  taskList?: boolean;
  deletionJob?: string;
};
type DeletionIntent = {
  jobId: string;
  pageId: string;
  workspaceId: string;
  generation: number | null;
  stopped: boolean;
  purged: boolean;
};
type RecoveryCursor = { generation: number; revision: number; position: number; table: string; key: string };
type RepairStatementCursor = { revision: number; position: number; statement: number };
const REPAIR_INTENT_VERSION = 4;
const LEGACY_REPAIR_FORMAT = "An earlier release started this repair. Retry the repair to resume it.";
const UNSUPPORTED_REPAIR_FORMAT =
  "This release can't resume this repair's checkpoint. Deploy a release that supports it to finish the repair.";
const REPAIR_PROGRESS_UNCONFIRMED =
  "D1 repair replay progress could not be confirmed. Recover a consistent D1 and Durable Object state before retrying.";
type WorkAlarm = "repair" | "projection" | "discovery";
type TaskRefreshAttempt = { refreshId: string; pageId: string; workspaceId: string };
type AlarmDeadlines = {
  version: 1;
  repair: number | null;
  projection: number | null;
  discovery?: number | null;
  taskRefresh?: { id: string; nextAttemptAt: number };
};
const TASK_REFRESH_RETRY_MS = 10_000;
type RepairWatermark = { projected_revision: number; table_revision: number };
type RepairIntent = {
  generation: number;
  version?: number;
  phase: NonNullable<TableRepairStatus["phase"]>;
  pureFrom?: number;
  bookkeeping?: RepairStatementCursor;
  reconcileCursor?: string;
  blocked?: {
    revision: number;
    position: number;
    reason: string;
    resumePhase: Exclude<RepairIntent["phase"], "blocked">;
  };
  hashes?: { canonicalHash: string; projectionHash: string };
  publishWatermark?: RepairWatermark;
  mismatches?: number;
  revision?: number;
  headerStep?: number;
  rowCursor?: string;
  // Historical fields retained until a legacy repair finishes deletion catch-up. A version 2 checkpoint without
  // `replayFormat` can come from builds that skipped reused-entity deletes, replayed only reused-row deletes
  // (from 731018d), or replayed deletes for every reused entity type (from 09b710b).
  mode?: "pure";
  replayFormat?: 2;
  deletionCatchup?: { through?: RepairStatementCursor; cursor?: RepairStatementCursor };
  legacyRetry?: true;
};
type RepairRegistry = RepairWatermark & { generation: number; state: string };
type RepairHashes = NonNullable<RepairIntent["hashes"]>;
function repairConflict(error: unknown) {
  return ["table_revision_conflict", "table_generation_conflict", "table_repair_fence_changed"].includes(
    (error as { code?: string } | null)?.code ?? "",
  );
}
function repairFormat(version: RepairIntent["version"]) {
  if (version === REPAIR_INTENT_VERSION) return "current";
  if (version === undefined || version === 2 || version === 3) return "legacy";
  return "unsupported";
}
function repairRegistryAtRevision(registry: RepairRegistry, revision: number) {
  return registry.projected_revision === revision && registry.table_revision === revision;
}
function repairWatermarkBehind(current: RepairWatermark, expected: RepairWatermark) {
  return current.projected_revision < expected.projected_revision || current.table_revision < expected.table_revision;
}
function compareRepairCursors(left: RepairStatementCursor, right: RepairStatementCursor) {
  return left.revision - right.revision || left.position - right.position || left.statement - right.statement;
}
function currentRepairIntent(intent: RepairIntent, phase: RepairIntent["phase"]): RepairIntent {
  const {
    mode: _mode,
    legacyRetry: _legacyRetry,
    replayFormat: _replayFormat,
    deletionCatchup: _deletionCatchup,
    rowCursor: _rowCursor,
    reconcileCursor: _reconcileCursor,
    hashes: _hashes,
    ...rest
  } = intent;
  return { ...rest, version: REPAIR_INTENT_VERSION, phase, headerStep: 0 };
}
function resumeLegacyRepair(intent: RepairIntent, fenced: boolean): RepairIntent {
  if (intent.phase === "fence") return currentRepairIntent(intent, "fence");
  const pure = intent.mode === "pure" || intent.pureFrom !== undefined || intent.phase === "bookkeeping";
  const knowsReplayFormat = intent.version === 3 || intent.replayFormat === 2;
  // Legacy catch-up and unknown replay formats also need the original fence.
  if (!fenced && (intent.deletionCatchup || (pure && !knowsReplayFormat)))
    fail("The legacy repair fence lifted before replay could be confirmed.", 503, "table_projection_blocked");
  if (intent.phase === "drain") return currentRepairIntent(intent, "drain");
  if (pure && (!Number.isSafeInteger(intent.pureFrom) || intent.pureFrom! < 1 || intent.pureFrom! > intent.revision!))
    fail("Missing legacy repair journal position.", 503, "table_projection_blocked");
  if (intent.deletionCatchup) return { ...intent, legacyRetry: true };
  if (pure && !knowsReplayFormat && (intent.phase !== "bookkeeping" || intent.bookkeeping)) {
    // A legacy reader may have replayed only row deletes. Catch up the other deletes in the completed prefix,
    // then resume the original journal without repeating its page bookkeeping or row deletes.
    const through = intent.phase === "bookkeeping" ? intent.bookkeeping : undefined;
    return { ...intent, phase: "bookkeeping", legacyRetry: true, deletionCatchup: through ? { through } : {} };
  }
  if (intent.phase === "bookkeeping") return currentRepairIntent(intent, "bookkeeping");
  if (intent.phase === "publish" || intent.phase === "verify" || !fenced) return currentRepairIntent(intent, "verify");
  return currentRepairIntent(intent, "headers");
}
type Meta = TableActor & {
  revision: number;
  projectedRevision: number;
  seeded: boolean;
  schemaRevision?: number;
  repairIntent?: RepairIntent;
  // An earlier build stored pending refreshes here.
  taskRefreshPending?: number;
};
export type TableRepairStatus = {
  state: "pending" | "blocked" | "complete";
  generation: number;
  revision: number;
  phase: "fence" | "drain" | "bookkeeping" | "headers" | "rows" | "reconcile" | "verify" | "publish" | "blocked" | null;
  reason?: string;
};
type StoredRow = {
  id: string;
  position: number;
  created_at: number;
  created_by: string | null;
  edited_at: number;
  edited_by: string | null;
  detail_page_id: string | null;
};
type LinkTarget = [rowId: string, detailPageId: string | null, createdAt: number, oldPageId: string | null];
function fail(message: string, status = 422, code = "table_validation"): never {
  throw new TableRequestError(message, status, code);
}
function id(value: unknown, name = "ID"): string {
  if (typeof value !== "string" || !TABLE_ID_PATTERN.test(value)) return fail(`${name} is invalid.`);
  return value;
}
function title(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 200)
    return fail("Enter a name of up to 200 characters.");
  return value.trim();
}
function type(value: unknown): ColumnType {
  if (!TABLE_COLUMN_TYPES.includes(value as never)) return fail("Unknown property type.");
  return value as ColumnType;
}
function base64(value: unknown) {
  return btoa(unescape(encodeURIComponent(JSON.stringify(value))));
}
function unbase64(value: string) {
  try {
    return JSON.parse(decodeURIComponent(escape(atob(value))));
  } catch {
    return fail("Invalid table cursor.");
  }
}
export async function tableActorSignature(secret: string, actor: TableActor) {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return [...new Uint8Array(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonicalJson(actor))))]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
}

/** SQLite owns table ordering and receipts. D1 is rebuilt from durable projection events. */
/** Existing grants may outlive short internal actor leases, but never their fixed deadline. */
function validSocketGrant(
  actor: TableActor | null | undefined,
  now = Date.now(),
): actor is TableActor & { socketExpiresAt: number } {
  return Boolean(actor && Number.isFinite(actor.socketExpiresAt) && actor.socketExpiresAt! > now);
}

export class TableAuthority extends DurableObject<Env> {
  private readonly relations: CanonicalRelations;
  private snapshotWork: Promise<unknown> = Promise.resolve();
  private projecting: Promise<boolean> | null = null;
  private repairWork: Promise<unknown> | null = null;
  private deletionIntent: DeletionIntent | null = null;
  private purged = false;
  private deadlinesLoading: Promise<void> | null = null;
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.relations = new CanonicalRelations(ctx.storage.sql);
    ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS meta(id INTEGER PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS alarm_deadlines(id INTEGER PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS access_fence(id INTEGER PRIMARY KEY,generation INTEGER NOT NULL);
      INSERT OR IGNORE INTO access_fence VALUES(1,0);
      ${SUBJECT_FENCES_DDL};
      CREATE TABLE IF NOT EXISTS properties(id TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS rows(id TEXT PRIMARY KEY,position REAL NOT NULL,created_at INTEGER NOT NULL,created_by TEXT,edited_at INTEGER NOT NULL,edited_by TEXT,detail_page_id TEXT);
      CREATE TABLE IF NOT EXISTS row_revisions(id TEXT PRIMARY KEY,revision INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS rows_position ON rows(position,id);
      CREATE INDEX IF NOT EXISTS rows_linked ON rows(id) WHERE detail_page_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS cells(row_id TEXT NOT NULL,column_id TEXT NOT NULL,value TEXT NOT NULL,revision INTEGER NOT NULL,PRIMARY KEY(row_id,column_id));
      CREATE INDEX IF NOT EXISTS cells_column ON cells(column_id,row_id);
      CREATE TABLE IF NOT EXISTS views(id TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS people(id TEXT PRIMARY KEY,name TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS conversions(id TEXT PRIMARY KEY,column_id TEXT NOT NULL,type TEXT NOT NULL,revision INTEGER NOT NULL,failures INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS converted_cells(conversion_id TEXT NOT NULL,row_id TEXT NOT NULL,value TEXT NOT NULL,invalid INTEGER NOT NULL,source_revision INTEGER NOT NULL,PRIMARY KEY(conversion_id,row_id));
      CREATE TABLE IF NOT EXISTS form_limits(key TEXT PRIMARY KEY,window INTEGER NOT NULL,count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts(actor_id TEXT NOT NULL,operation_id TEXT NOT NULL,hash TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(actor_id,operation_id));
      CREATE TABLE IF NOT EXISTS computed(row_id TEXT NOT NULL,column_id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(row_id,column_id));
      CREATE TABLE IF NOT EXISTS staged_computed(row_id TEXT NOT NULL,column_id TEXT NOT NULL,value TEXT NOT NULL,PRIMARY KEY(row_id,column_id));
      CREATE TABLE IF NOT EXISTS events(revision INTEGER PRIMARY KEY,operation_id TEXT NOT NULL,value TEXT NOT NULL,cancel_row_id TEXT,next_step INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS projection_steps(revision INTEGER NOT NULL,position INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(revision,position));`);
    ctx.storage.sql
      .exec(`CREATE TABLE IF NOT EXISTS publication_snapshots(id TEXT PRIMARY KEY,publication_id TEXT NOT NULL,generation INTEGER NOT NULL,created_at INTEGER NOT NULL,metadata TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS publication_snapshot_rows(snapshot_id TEXT NOT NULL,ordinal INTEGER NOT NULL,value TEXT NOT NULL,PRIMARY KEY(snapshot_id,ordinal));`);
    const deletion = this.rows<{ value: string }>("SELECT value FROM meta WHERE id=2")[0];
    if (deletion) {
      this.deletionIntent = JSON.parse(deletion.value) as DeletionIntent;
      this.purged = this.deletionIntent.purged;
      if (this.purged)
        ctx.storage.transactionSync(() => {
          ctx.storage.sql.exec("DELETE FROM publication_snapshot_rows");
          ctx.storage.sql.exec("DELETE FROM publication_snapshots");
        });
    }
    if (
      !this.deletionIntent &&
      this.rows("SELECT id FROM meta WHERE id=1 AND json_extract(value,'$.taskRefreshPending')>0").length
    ) {
      void ctx.blockConcurrencyWhile(async () => {
        await this.initializeDeadlines();
        await ctx.storage.transaction(async () => {
          const meta = this.meta();
          delete meta.taskRefreshPending;
          this.putMeta(meta);
          const deadlines = this.deadlines();
          deadlines.taskRefresh ??= { id: crypto.randomUUID(), nextAttemptAt: Date.now() };
          this.putDeadlines(deadlines);
          await this.armAlarm();
        });
      });
    }
  }
  /** The room's own fence for a grant: workspace-wide, or for its member or session. */
  private localFence(actor: Pick<TableActor, "userId" | "sessionId">) {
    const workspace = this.rows<{ generation: number }>("SELECT generation FROM access_fence WHERE id=1")[0]!
      .generation;
    return Math.max(workspace, subjectFence(this.ctx.storage.sql, actor));
  }
  private rows<T>(sql: string, ...binds: (string | number | null)[]): T[] {
    return this.ctx.storage.sql.exec(sql, ...binds).toArray() as unknown as T[];
  }
  private meta(): Meta {
    const result = this.rows<{ value: string }>("SELECT value FROM meta WHERE id=1")[0];
    if (!result) return fail("Table has not been seeded.", 503, "table_not_seeded");
    return JSON.parse(result.value) as Meta;
  }
  private putMeta(meta: Meta) {
    this.requireActive();
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES(1,?)", JSON.stringify(meta));
  }
  private requireActive() {
    if (this.deletionIntent || this.purged)
      fail("Permanent deletion has been accepted for this table.", 409, "deletion_pending");
  }
  private async initializeDeadlines() {
    this.deadlinesLoading ??= (async () => {
      if (this.rows("SELECT id FROM alarm_deadlines WHERE id=1").length) return;
      const legacy = await this.ctx.storage.getAlarm();
      const meta = this.rows<{ value: string }>("SELECT value FROM meta WHERE id=1")[0];
      const state = meta ? (JSON.parse(meta.value) as Meta) : null;
      const repair = state?.repairIntent && state.repairIntent.phase !== "blocked" ? (legacy ?? Date.now()) : null;
      const projection = !repair && legacy !== null ? legacy : null;
      this.ctx.storage.sql.exec(
        "INSERT OR IGNORE INTO alarm_deadlines VALUES(1,?)",
        JSON.stringify({ version: 1, repair, projection }),
      );
    })().catch((error: unknown) => {
      this.deadlinesLoading = null;
      throw error;
    });
    await this.deadlinesLoading;
  }
  private deadlines() {
    return JSON.parse(
      this.rows<{ value: string }>("SELECT value FROM alarm_deadlines WHERE id=1")[0]!.value,
    ) as AlarmDeadlines;
  }
  private putDeadlines(deadlines: AlarmDeadlines) {
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO alarm_deadlines VALUES(1,?)", JSON.stringify(deadlines));
  }
  private async armAlarm() {
    const deadlines = this.deadlines();
    const discovery = deadlines.discovery ?? null;
    const repairing = this.rows<{ value: string }>("SELECT value FROM meta WHERE id=1")[0];
    const intent = repairing ? (JSON.parse(repairing.value) as Meta).repairIntent : undefined;
    const active = !this.deletionIntent && !this.purged;
    const next = Math.min(
      this.expireSockets(),
      active ? (deadlines.taskRefresh?.nextAttemptAt ?? Infinity) : Infinity,
      active ? (deadlines.repair ?? Infinity) : Infinity,
      active && !intent ? (discovery ?? Infinity) : Infinity,
      active && !intent && discovery === null ? (deadlines.projection ?? Infinity) : Infinity,
    );
    if (Number.isFinite(next)) await this.ctx.storage.setAlarm(Math.max(Date.now() + 1, next));
    else await this.ctx.storage.deleteAlarm();
  }
  private async scheduleAlarm(delay: number, owner: WorkAlarm = "projection") {
    await this.initializeDeadlines();
    if (this.deletionIntent || this.purged) return;
    const state = this.deadlines();
    const requested = Date.now() + delay;
    state[owner] = owner === "projection" ? Math.min(state.projection ?? Infinity, requested) : requested;
    // A scheduled repair supersedes discovery, so a stale discovery deadline can't fire once the repair finishes.
    if (owner === "repair") state.discovery = null;
    this.putDeadlines(state);
    await this.armAlarm();
  }
  private async clearWorkAlarm(owner?: WorkAlarm) {
    await this.initializeDeadlines();
    const state = this.deadlines();
    if (owner) state[owner] = null;
    else {
      state.repair = null;
      state.projection = null;
      state.discovery = null;
      delete state.taskRefresh;
    }
    this.putDeadlines(state);
    await this.armAlarm();
  }
  private ready(actor: TableActor) {
    const remaining = Math.max(0, (actor.socketExpiresAt ?? 0) - Date.now());
    return JSON.stringify({
      type: "table-ready",
      revision: this.meta().revision,
      generation: this.meta().generation,
      authorizationRemainingMs: remaining,
      renewalDelayMs: actor.socketRenewable ? Math.max(0, remaining - TABLE_RENEWAL_LEAD_MS) : null,
    });
  }
  private async trackRepair<T>(work: () => Promise<T>): Promise<T> {
    this.requireActive();
    if (this.repairWork) fail("Repair is already running.", 409);
    const pending = work();
    this.repairWork = pending;
    try {
      return await pending;
    } finally {
      this.repairWork = null;
    }
  }
  private repairStatus(): TableRepairStatus {
    const meta = this.meta(),
      intent = meta.repairIntent,
      format = intent && repairFormat(intent.version);
    if (format === "unsupported" || (format === "legacy" && !intent?.legacyRetry))
      return {
        state: "blocked",
        generation: meta.generation,
        revision: meta.revision,
        phase: "blocked",
        reason: format === "unsupported" ? UNSUPPORTED_REPAIR_FORMAT : LEGACY_REPAIR_FORMAT,
      };
    return {
      state: intent?.phase === "blocked" ? "blocked" : intent || this.repairWork ? "pending" : "complete",
      generation: meta.generation,
      revision: meta.revision,
      phase: intent?.phase ?? null,
      ...(intent?.blocked ? { reason: intent.blocked.reason.slice(0, 500) } : {}),
    };
  }
  private columns(): CollaborativeColumn[] {
    return this.rows<{ value: string }>("SELECT value FROM properties")
      .map((row) => {
        const column = JSON.parse(row.value) as CollaborativeColumn;
        return { ...column, config: versionedPropertyConfig(column.config) };
      })
      .sort((a, b) => a.position - b.position || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  private column(columnId: unknown): CollaborativeColumn {
    const value = this.rows<{ value: string }>("SELECT value FROM properties WHERE id=?", id(columnId))[0];
    if (!value) return fail("Property not found.", 404, "column_not_found");
    const column = JSON.parse(value.value) as CollaborativeColumn;
    return { ...column, config: versionedPropertyConfig(column.config) };
  }
  private row(rowId: unknown): StoredRow {
    const row = this.rows<StoredRow>("SELECT * FROM rows WHERE id=?", id(rowId))[0];
    if (!row) return fail("Row not found.", 404, "row_not_found");
    return row;
  }
  private views(actor: TableActor): TableView[] {
    return this.rows<{ value: string }>("SELECT value FROM views")
      .map((row) => JSON.parse(row.value) as TableView)
      .filter((view) => !view.ownerId || view.ownerId === actor.userId);
  }
  private view(viewId: unknown, actor: TableActor): TableView {
    const view = this.views(actor).find((item) => item.id === viewId);
    if (!view) return fail("View not found.", 404, "view_not_found");
    return view;
  }
  private rowValue(row: StoredRow): CollaborativeRow {
    const cells: Record<string, TableValue> = {},
      cellRevisions: Record<string, number> = {};
    for (const cell of this.rows<{ column_id: string; value: string; revision: number }>(
      "SELECT * FROM cells WHERE row_id=?",
      row.id,
    )) {
      cells[cell.column_id] = JSON.parse(cell.value) as TableValue;
      cellRevisions[cell.column_id] = cell.revision;
    }
    for (const column of this.columns())
      if (metadataColumns.has(column.type))
        cells[column.id] =
          column.type === "created_time"
            ? new Date(row.created_at).toISOString()
            : column.type === "created_by"
              ? row.created_by
              : column.type === "last_edited_time"
                ? new Date(row.edited_at).toISOString()
                : row.edited_by;
    return {
      id: row.id,
      revision: this.rowRevision(row.id),
      position: row.position,
      cells,
      cellRevisions,
      computedCells: Object.fromEntries(
        this.rows<{ column_id: string; value: string }>(
          "SELECT column_id,value FROM computed WHERE row_id=?",
          row.id,
        ).map((cell) => [cell.column_id, JSON.parse(cell.value) as ComputedValue]),
      ),
      detailPageId: row.detail_page_id,
      createdAt: row.created_at,
      createdBy: row.created_by,
      editedAt: row.edited_at,
      editedBy: row.edited_by,
    };
  }
  private rowRevision(rowId: string): number {
    return (
      this.rows<{ revision: number }>("SELECT revision FROM row_revisions WHERE id=?", rowId)[0]?.revision ??
      this.meta().revision
    );
  }
  private async authorize(request: Request, write: boolean): Promise<TableActor> {
    const raw = request.headers.get("x-table-actor"),
      signature = request.headers.get("x-table-signature");
    if (!raw || !signature) return fail("Missing table authorization.", 403, "table_forbidden");
    const actor = JSON.parse(raw) as TableActor;
    if (
      !actor ||
      actor.expiresAt < Date.now() ||
      actor.expiresAt > Date.now() + 90_000 ||
      signature !== (await tableActorSignature(this.env.BETTER_AUTH_SECRET, actor))
    )
      return fail("Expired table authorization.", 403, "table_forbidden");
    if (actor.form) {
      if (
        this.env.FORMS_ENABLED !== "true" ||
        !write ||
        request.method !== "POST" ||
        new URL(request.url).pathname !== "/form-submissions" ||
        actor.userId !== `form:${actor.form.id}` ||
        actor.effects ||
        actor.effectsAfter ||
        actor.authorization ||
        actor.taskMutation ||
        actor.detailPageId ||
        actor.deletionJob ||
        typeof actor.form.source !== "string" ||
        !/^[a-f0-9]{64}$/.test(actor.form.source)
      )
        return fail("Form access is limited to submitting a response.", 403, "form_forbidden");
      const form =
        await this.env.DB.prepare(`SELECT f.fields_json,si.user_id principal_id FROM public_forms f JOIN service_identities si ON si.workspace_id=f.workspace_id JOIN pages p ON p.id=f.page_id JOIN table_authority a ON a.page_id=p.id
        WHERE f.id=? AND f.version=? AND f.active=1 AND (f.expires_at IS NULL OR f.expires_at>?) AND f.page_id=? AND f.workspace_id=?
        AND ${pageStateSql()} AND p.is_task_list=0 AND a.state='do' AND a.generation=?`)
          .bind(actor.form.id, actor.form.version, Date.now(), actor.pageId, actor.workspaceId, actor.generation)
          .first<{ fields_json: string; principal_id: string }>();
      if (!form || this.repairWork || this.meta().repairIntent)
        return fail("This form is unavailable.", 403, "form_unavailable");
      return {
        ...actor,
        form: { ...actor.form, fields: JSON.parse(form.fields_json) as FormField[], principalId: form.principal_id },
      };
    }
    const page =
      await this.env.DB.prepare(`SELECT p.id,p.is_task_list,p.locked_at,wm.role,s.visibility,sm.role space_role,a.state,a.generation FROM pages p JOIN spaces s ON s.id=p.space_id
      JOIN workspace_members wm ON wm.workspace_id=p.workspace_id AND wm.user_id=? LEFT JOIN space_members sm ON sm.space_id=s.id AND sm.user_id=wm.user_id
      JOIN table_authority a ON a.page_id=p.id WHERE p.id=? AND p.workspace_id=? AND p.kind='table' AND ${pageStateSql()} ${actor.authorization ? `AND (${actor.authorization.sql})` : ""}`)
        .bind(actor.userId, actor.pageId, actor.workspaceId, ...(actor.authorization?.binds ?? []))
        .first<{
          is_task_list: number;
          locked_at: number | null;
          role: string;
          visibility: string;
          space_role: string | null;
          generation: number;
          state: string;
        }>();
    if (
      !page ||
      page.generation !== actor.generation ||
      !["do", "repairing"].includes(page.state) ||
      (page.role !== "owner" && page.visibility !== "workspace" && !page.space_role)
    )
      return fail("Table is unavailable.", 403, "table_forbidden");
    if (write && (page.state === "repairing" || this.repairWork || this.meta().repairIntent))
      return fail("Projection repair is running. Retry shortly.", 503, "table_projection_repairing");
    if (write && (page.role === "viewer" || (page.role !== "owner" && page.space_role === "viewer")))
      return fail("This table is read-only.", 403, "read_only");
    if (write && page.locked_at) return fail("This page is locked. Unlock it to edit.", 409, "page_locked");
    if (actor.authGeneration !== undefined) {
      // Only a workspace-wide change, or one naming this member or session, fences the grant.
      const current = await durableRealtimeFence(this.env.DB, actor.workspaceId, actor);
      if (actor.authGeneration < Math.max(current, this.localFence(actor)))
        return fail("Access changed. Reconnect to continue.", 403, "table_forbidden");
    }
    return { ...actor, taskList: Boolean(page.is_task_list) };
  }
  override async fetch(request: Request): Promise<Response> {
    try {
      this.expireSockets();
      const url = new URL(request.url),
        path = url.pathname;
      if (path === "/revoke-access") {
        if (request.headers.get("x-notes-internal") !== this.env.BETTER_AUTH_SECRET)
          return new Response("Forbidden", { status: 403 });
        const revocation = parseRoomRevocation(await request.json<unknown>().catch(() => null));
        if (!revocation) return new Response("Invalid generation", { status: 422 });
        this.ctx.storage.sql.exec(
          "UPDATE access_fence SET generation=max(generation,?) WHERE id=1",
          revocation.generation,
        );
        // Table writes check the page lock on every request, so page scopes need no action here.
        applySubjectFences(
          this.ctx.storage.sql,
          revocation.subjects.filter((fence) => fence.scope !== "page"),
        );
        for (const socket of this.ctx.getWebSockets()) {
          const socketActor = socket.deserializeAttachment() as TableActor | null;
          if (!socketActor || (socketActor.authGeneration ?? 0) < this.localFence(socketActor))
            socket.close(4403, "Access changed. Reconnect to continue.");
        }
        pruneSubjectFences(
          this.ctx.storage.sql,
          this.rows<{ generation: number }>("SELECT generation FROM access_fence WHERE id=1")[0]!.generation,
        );
        return new Response(null, { status: 204 });
      }
      if (path === "/row-deletion-proof" || path === "/deletion-evidence") {
        if (request.headers.get("x-table-internal") !== this.env.BETTER_AUTH_SECRET)
          fail("Forbidden.", 403, "table_forbidden");
        return Response.json(
          path === "/row-deletion-proof" ? await this.purgedRowProof(request) : await this.deletionEvidence(request),
        );
      }
      if (["/purge", "/stop-repair-for-deletion"].includes(path)) {
        if (request.headers.get("x-table-internal") !== this.env.BETTER_AUTH_SECRET)
          fail("Forbidden.", 403, "table_forbidden");
        return Response.json(
          path === "/purge" ? await this.purgeForDeletion(request) : await this.stopForDeletion(request),
        );
      }
      if (this.purged) return fail("This table was permanently deleted.", 410, "table_purged");
      this.requireActive();
      if (
        [
          "/seed",
          "/seed-rows",
          "/seed-finish",
          "/verify",
          "/repair",
          "/repair-status",
          "/export",
          "/public-query",
          "/publication-view",
          "/publication-snapshot",
          "/delete-row",
        ].includes(path)
      ) {
        if (request.headers.get("x-table-internal") !== this.env.BETTER_AUTH_SECRET)
          return fail("Forbidden.", 403, "table_forbidden");
        if (path === "/delete-row") return Response.json(await this.deleteJobRow(request));
        if (path === "/repair-status") return Response.json(this.repairStatus());
        if (path === "/seed") {
          const body = await request.json<{
            meta: Meta;
            columns: CollaborativeColumn[];
            views?: TableView[];
            people?: Array<{ id: string; name: string }>;
          }>();
          const seeded = this.ctx.storage.transactionSync((): boolean => {
            this.requireActive();
            const existing = this.rows<{ value: string }>("SELECT value FROM meta WHERE id=1")[0];
            if (existing) {
              const previous = JSON.parse(existing.value) as Meta;
              if (previous.generation !== body.meta.generation) return fail("Another table generation exists.", 409);
              return previous.seeded;
            }
            this.putMeta(body.meta);
            for (const column of body.columns)
              this.ctx.storage.sql.exec(
                "INSERT INTO properties VALUES(?,?)",
                column.id,
                JSON.stringify({ ...column, config: versionedPropertyConfig(column.config) }),
              );
            for (const view of body.views ?? [])
              this.ctx.storage.sql.exec("INSERT INTO views VALUES(?,?)", view.id, JSON.stringify(view));
            for (const person of body.people ?? [])
              this.ctx.storage.sql.exec("INSERT INTO people VALUES(?,?)", person.id, person.name);
            return body.meta.seeded;
          });
          return Response.json({ ok: true, seeded });
        }
        if (path === "/seed-rows") {
          const body = await request.json<{ generation: number; rows: CollaborativeRow[] }>();
          this.requireActive();
          const meta = this.meta();
          if (body.generation !== meta.generation) return fail("Seed generation mismatch.", 409);
          if (meta.seeded) return fail("The table seed is already complete.", 409, "table_seed_conflict");
          if (body.rows.length > 100) return fail("Seed batch is too large.");
          this.ctx.storage.transactionSync(() => {
            for (const row of body.rows) {
              this.ctx.storage.sql.exec(
                "INSERT OR REPLACE INTO rows VALUES(?,?,?,?,?,?,?)",
                row.id,
                row.position,
                row.createdAt,
                row.createdBy,
                row.editedAt,
                row.editedBy,
                row.detailPageId,
              );
              this.ctx.storage.sql.exec(
                "INSERT OR REPLACE INTO row_revisions VALUES(?,?)",
                row.id,
                row.revision ?? meta.revision,
              );
              for (const [column, value] of Object.entries(row.cells))
                this.ctx.storage.sql.exec(
                  "INSERT OR REPLACE INTO cells VALUES(?,?,?,?)",
                  row.id,
                  column,
                  JSON.stringify(value),
                  row.cellRevisions[column] ?? 1,
                );
            }
          });
          return Response.json({ ok: true });
        }
        if (path === "/seed-finish") {
          const meta = this.meta();
          if (this.rows("SELECT revision FROM events LIMIT 1").length)
            return fail("A seed baseline cannot replace committed table events.", 409, "table_seed_conflict");
          if (meta.seeded) return Response.json(await this.verification());
          const properties = this.columns(),
            prepared = prepareFormulaEvaluation(properties);
          this.ctx.storage.transactionSync(() => {
            this.ctx.storage.sql.exec("DELETE FROM computed");
            for (const row of this.rows<StoredRow>("SELECT * FROM rows ORDER BY id")) {
              const computed = computeRowFormulas({
                tableId: meta.pageId,
                tableRevision: meta.revision,
                schemaRevision: meta.schemaRevision ?? 0,
                rowId: row.id,
                rowRevision: this.rowRevision(row.id),
                cells: this.rowValue(row).cells,
                properties,
                prepared,
              });
              for (const [columnId, value] of Object.entries(computed))
                this.ctx.storage.sql.exec(
                  "INSERT INTO computed VALUES(?,?,?)",
                  row.id,
                  columnId,
                  JSON.stringify(value),
                );
            }
          });
          await this.repair(true);
          this.putMeta({ ...meta, seeded: true, projectedRevision: meta.revision });
          return Response.json(await this.verification());
        }
        if (path === "/verify") return Response.json(await this.verification());
        if (path === "/publication-snapshot") return Response.json(await this.publicationSnapshot(url));
        if (path === "/publication-view") {
          const registry = await this.env.DB.prepare("SELECT state,generation FROM table_authority WHERE page_id=?")
            .bind(this.meta().pageId)
            .first<{ state: string; generation: number }>();
          this.requireActive();
          const meta = this.meta();
          if (
            !registry ||
            !["do", "repairing"].includes(registry.state) ||
            registry.generation !== meta.generation ||
            !meta.seeded ||
            Number(url.searchParams.get("generation")) !== meta.generation
          )
            return fail("Table migration changed. Reload the settings.", 503, "table_seed_pending");
          const { view, invalidView, columns } = this.queryInputs(url, {
            pageId: meta.pageId,
            workspaceId: meta.workspaceId,
            userId: "public-publication",
            generation: meta.generation,
            expiresAt: Date.now() + 1000,
          });
          if (!view || view.ownerId || invalidView)
            return fail("The public view is unavailable.", 404, "view_not_found");
          const properties = new Map(columns.map((column) => [column.id, column]));
          const group = view.columnId ? properties.get(view.columnId) : null;
          if (
            view.visibleColumnIds.some((propertyId) => !properties.has(propertyId)) ||
            view.sorts.some((sort) => !properties.has(sort.columnId) || !["asc", "desc"].includes(sort.direction)) ||
            (view.kind === "board" && (!group || !["select", "status"].includes(group.type))) ||
            (view.kind === "calendar" && group?.type !== "date") ||
            (view.kind === "timeline" &&
              (group?.type !== "date" ||
                (view.timeline?.endColumnId && properties.get(view.timeline.endColumnId)?.type !== "date"))) ||
            Object.entries(view.calculations ?? {}).some(([propertyId, kind]) => {
              const column = properties.get(propertyId);
              return !column || !allowedCalculationKinds(column).includes(kind);
            })
          )
            return fail("The public view is unavailable.", 404, "view_not_found");
          return Response.json({ id: view.id });
        }
        if (path === "/public-query") {
          const meta = this.meta();
          if (!meta.seeded || meta.projectedRevision !== meta.revision || meta.repairIntent)
            return fail("Table publication is catching up.", 503, "table_projection_pending");
          const actor: TableActor = {
            pageId: meta.pageId,
            workspaceId: meta.workspaceId,
            userId: "public-publication",
            generation: meta.generation,
            expiresAt: Date.now() + 1000,
          };
          const taskRowIds = await publicTaskRowIds(this.env, meta.pageId);
          const current = this.meta();
          if (current.revision !== meta.revision || current.generation !== meta.generation)
            return fail("Table publication is catching up.", 503, "table_projection_pending");
          const result = this.query(url, actor, taskRowIds);
          if (result.view?.ownerId || result.invalidView)
            return fail("The public view is unavailable.", 404, "view_not_found");
          return Response.json(result);
        }
        if (path === "/export") {
          const cursor = url.searchParams.get("after");
          const meta = this.meta(),
            revision = meta.revision;
          if (url.searchParams.has("revision") && Number(url.searchParams.get("revision")) !== revision)
            return fail("The table changed while its snapshot was captured. Retry.", 409, "table_snapshot_changed");
          const rows = this.rows<StoredRow>(
            `SELECT * FROM rows ${cursor ? "WHERE id>?" : ""} ORDER BY id LIMIT 100`,
            ...(cursor ? [cursor] : []),
          );
          return Response.json({
            pageId: meta.pageId,
            workspaceId: meta.workspaceId,
            generation: meta.generation,
            relations: this.relations.snapshot(rows.map((row) => row.id)),
            columns: this.columns(),
            views: this.rows<{ value: string }>("SELECT value FROM views ORDER BY id").map(
              (view) => JSON.parse(view.value) as TableView,
            ),
            people: this.rows<{ id: string; name: string }>("SELECT * FROM people ORDER BY id"),
            revision,
            rows: rows.map((row) => this.rowValue(row)),
            nextCursor: rows.length === 100 ? rows.at(-1)!.id : null,
          });
        }
        if (this.repairWork) return Response.json({ repair: this.repairStatus(), verification: null }, { status: 202 });
        const repaired = await this.resumeRepair(true);
        if ("pending" in repaired)
          return Response.json({ repair: this.repairStatus(), verification: null }, { status: 202 });
        return Response.json(repaired);
      }
      const actor = await this.authorize(request, path === "/commands" || path === "/form-submissions");
      const meta = this.meta();
      if (meta.pageId !== actor.pageId || meta.generation !== actor.generation || !meta.seeded)
        return fail("Table generation is not active.", 503);
      if (path === "/receipt" && request.method === "GET") {
        return this.receiptResponse(actor, id(url.searchParams.get("operationId"), "Operation ID"));
      }
      if (path === "/retrieval-rows" && request.method === "GET") {
        const raw = url.searchParams.get("ids") ?? "[]";
        if (raw.length > 10000) return fail("Row lookup is too large.", 413);
        const input: unknown = JSON.parse(raw);
        if (!Array.isArray(input) || !input.length || input.length > 40) return fail("Choose between one and 40 rows.");
        const ids = [...new Set(input.map((value) => id(value)))];
        const rows = ids.flatMap((rowId) =>
          this.rows<StoredRow>("SELECT * FROM rows WHERE id=?", rowId).map((row) => this.rowValue(row)),
        );
        await this.authorize(request, false);
        if (this.meta().revision !== meta.revision)
          return fail("The table changed. Retry retrieval.", 409, "table_revision_conflict");
        return Response.json({
          pageId: meta.pageId,
          generation: meta.generation,
          revision: meta.revision,
          columns: this.columns(),
          rows,
          nextCursor: null,
        });
      }
      if (path === "/draft-rows" && request.method === "POST") {
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > 20_000) return fail("Draft lookup body is too large.", 413);
        let body: { rowIds?: unknown } | null;
        try {
          body = JSON.parse(raw) as { rowIds?: unknown } | null;
        } catch {
          return fail("Invalid draft lookup body.");
        }
        if (!body || !Array.isArray(body.rowIds) || body.rowIds.length > 100 || !body.rowIds.length)
          return fail("Choose between one and 100 draft rows.");
        const ids = [...new Set(body.rowIds.map((value) => id(value)))];
        const rows = ids.flatMap((rowId) =>
          this.rows<StoredRow>("SELECT * FROM rows WHERE id=?", rowId).map((row) => this.rowValue(row)),
        );
        const result = {
          pageId: meta.pageId,
          generation: meta.generation,
          revision: meta.revision,
          columns: this.columns(),
          rows,
          missingRowIds: ids.filter((rowId) => !rows.some((row) => row.id === rowId)),
        };
        await this.authorize(request, false);
        if (this.meta().revision !== meta.revision)
          return fail("The table changed. Retry draft verification.", 409, "table_revision_conflict");
        return Response.json(result);
      }
      if (path === "/form-submissions" && actor.form) {
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > 65536) return fail("Form response is too large.", 413);
        const input = JSON.parse(raw) as { submissionId: string; values: unknown };
        if (!/^[a-zA-Z0-9_-]{16,100}$/.test(input.submissionId)) return fail("Invalid submission ID.");
        const minute = Math.floor(Date.now() / 60000),
          limitKey = `minute:${actor.form.id}:${actor.form.source}`;
        this.ctx.storage.sql.exec("DELETE FROM form_limits WHERE window<?", minute - 1440);
        const attempts =
          this.rows<{ count: number }>("SELECT count FROM form_limits WHERE key=? AND window=?", limitKey, minute)[0]
            ?.count ?? 0;
        if (attempts >= 10) return fail("Too many form attempts. Try again shortly.", 429, "form_rate_limited");
        this.ctx.storage.sql.exec(
          "INSERT INTO form_limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET window=excluded.window,count=CASE WHEN window=excluded.window THEN count+1 ELSE 1 END",
          limitKey,
          minute,
        );
        let values: Record<string, TableValue>;
        try {
          values = formValues(actor.form.fields!, this.columns(), input.values);
        } catch (error) {
          return fail(error instanceof Error ? error.message : "Invalid form response.", 422, "form_invalid");
        }
        const command: TableCommand = {
          operationId: input.submissionId,
          kind: "create_row",
          payload: { id: uuidFromHash(await sha256Hex(`${actor.form.id}:${input.submissionId}`)), values },
        };
        const hash = await sha256Hex(canonicalJson(command));
        await this.validateReferences(actor, command);
        await this.scheduleAlarm(1000);
        await this.authorize(request, true);
        this.ctx.storage.transactionSync(() => {
          const receipt = this.rows<{ hash: string }>(
            "SELECT hash FROM receipts WHERE actor_id=? AND operation_id=?",
            actor.userId,
            command.operationId,
          )[0];
          if (receipt && receipt.hash !== hash)
            fail("That submission ID describes another response.", 409, "idempotency_key_reused");
          if (!receipt) {
            const day = Math.floor(Date.now() / 86400000) * 1440,
              key = `day:${actor.form!.id}`;
            const successes =
              this.rows<{ count: number }>("SELECT count FROM form_limits WHERE key=? AND window=?", key, day)[0]
                ?.count ?? 0;
            const configuredLimit = Number(this.env.FORMS_DAILY_LIMIT ?? 100),
              dailyLimit =
                Number.isSafeInteger(configuredLimit) && configuredLimit >= 1 && configuredLimit <= 100000
                  ? configuredLimit
                  : 100;
            if (successes >= dailyLimit)
              fail("This form has reached its daily response limit.", 429, "form_daily_limit");
            this.ctx.storage.sql.exec(
              "INSERT INTO form_limits VALUES(?,?,1) ON CONFLICT(key) DO UPDATE SET window=excluded.window,count=CASE WHEN window=excluded.window THEN count+1 ELSE 1 END",
              key,
              day,
            );
          }
          this.command(actor, command, hash);
        });
        try {
          await this.project();
        } catch {
          await this.scheduleAlarm(1000);
        }
        return Response.json({ accepted: true });
      }
      if (path === "/commands") {
        const raw = await request.text();
        if (new TextEncoder().encode(raw).byteLength > TABLE_BULK_MAX_BODY_BYTES)
          return fail("Command exceeds the table body limit.");
        const command = JSON.parse(raw) as TableCommand;
        id(command.operationId, "Operation ID");
        if (!command.payload || typeof command.payload !== "object" || Array.isArray(command.payload))
          return fail("Invalid command payload.");
        if (actor.taskList && !actor.taskMutation) validateTaskTableCommand(actor.pageId, command);
        const hash = await sha256Hex(canonicalJson(command));
        const receipt = this.rows<{ hash: string }>(
          "SELECT hash FROM receipts WHERE actor_id=? AND operation_id=?",
          actor.userId,
          command.operationId,
        )[0];
        if (receipt && receipt.hash !== hash)
          return fail("That operation ID describes a different command.", 409, "idempotency_key_reused");
        if (!receipt) await this.validateReferences(actor, command);
        await this.scheduleAlarm(1000);
        await this.authorize(request, true);
        const result = this.ctx.storage.transactionSync(() => this.command(actor, command, hash));
        try {
          await this.project();
        } catch {
          if (!this.purged) await this.scheduleAlarm(1000);
        }
        const committed = this.rows<{ result: string }>(
          "SELECT result FROM receipts WHERE actor_id=? AND operation_id=?",
          actor.userId,
          command.operationId,
        )[0];
        if (committed && (JSON.parse(committed.result) as TableCommandResult).result.publicationFailed)
          return fail(
            "The publication destination changed. The table row was cancelled.",
            409,
            "table_publication_conflict",
          );
        return Response.json({ ...result, projectionPending: this.meta().projectedRevision < result.revision });
      }
      if (path === "/relation-edges") {
        const targetId = url.searchParams.get("targetPageId"),
          targetRowId = url.searchParams.get("targetRowId"),
          after = url.searchParams.get("after") ?? "";
        if (!targetId || !targetRowId) return fail("Choose a target row.");
        const allowed = await this.env.DB.prepare(
          `SELECT 1 FROM pages source JOIN pages target ON source.space_id=target.space_id AND source.workspace_id=target.workspace_id WHERE source.id=? AND target.id=? AND ${pageStateSql({ page: "target" })}`,
        )
          .bind(actor.pageId, targetId)
          .first();
        if (!allowed) return fail("Related table unavailable.", 403, "relation_target_unavailable");
        const result = this.relationEdges(targetId, targetRowId, after);
        await this.authorize(request, false);
        return Response.json(result);
      }
      if (path === "/relation-backlinks") {
        const targetRow = this.row(url.searchParams.get("rowId")),
          after = url.searchParams.get("after") ?? "";
        const candidates =
          await this.env.DB.prepare(`SELECT DISTINCT p.id,a.generation,p.title FROM table_relation_sources relation
          JOIN pages p ON p.id=relation.source_page_id JOIN pages target ON target.id=? AND target.space_id=p.space_id AND target.workspace_id=p.workspace_id
          JOIN table_authority a ON a.page_id=p.id AND a.state='do'
          WHERE relation.target_page_id=? AND relation.deleted=0 AND ${pageStateSql()} AND p.id>? ORDER BY p.id LIMIT 20`)
            .bind(actor.pageId, actor.pageId, after)
            .all<{ id: string; generation: number; title: string }>();
        const sources = await Promise.all(
          candidates.results.map(async (source) => {
            const grant: TableActor = {
              pageId: source.id,
              workspaceId: actor.workspaceId,
              userId: actor.userId,
              generation: source.generation,
              expiresAt: Date.now() + 60_000,
              ...(actor.authGeneration === undefined ? {} : { authGeneration: actor.authGeneration }),
              ...(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId }),
            };
            try {
              if (source.id === actor.pageId)
                return { ...this.relationEdges(actor.pageId, targetRow.id, ""), title: source.title };
              const params = new URLSearchParams({ targetPageId: actor.pageId, targetRowId: targetRow.id });
              const response = await this.env.TABLE.getByName(source.id).fetch(
                new Request(`https://table.internal/relation-edges?${params}`, {
                  headers: {
                    "x-table-actor": JSON.stringify(grant),
                    "x-table-signature": await tableActorSignature(this.env.BETTER_AUTH_SECRET, grant),
                  },
                }),
              );
              if (!response.ok) return null;
              return { ...(await response.json<Record<string, unknown>>()), title: source.title };
            } catch {
              return null;
            }
          }),
        );
        await this.authorize(request, false);
        return Response.json({
          sources: sources.filter(Boolean),
          nextCursor: candidates.results.length === 20 ? candidates.results.at(-1)!.id : null,
          consistency: "projected-discovery-canonical-values",
        });
      }
      if (path === "/relation-inputs") {
        const result = this.relationInputs(url);
        await this.authorize(request, false);
        return Response.json(result);
      }
      if (path === "/relations") {
        if (url.searchParams.has("sourceRevision") && Number(url.searchParams.get("sourceRevision")) !== meta.revision)
          return fail(
            "The source table changed. Refresh before reading related values.",
            409,
            "table_revision_conflict",
          );
        const row = this.row(url.searchParams.get("rowId"));
        const snapshot = this.relations.snapshot([row.id]);
        const targets = await Promise.all(
          snapshot.definitions.map(async (definition) => {
            const ids = snapshot.cells.find((cell) => cell.relationId === definition.id)?.rowIds ?? [];
            try {
              const input = await this.relatedInput(actor, definition.targetPageId, ids);
              const derived = (definition.derived ?? []).map((d) => {
                try {
                  return {
                    id: d.id,
                    ...(d.kind === "rollup"
                      ? rollupRelation(ids, input, d.columnId, d.operation)
                      : {
                          rowIds: filterRelatedRows(ids, input, d.filter),
                          state: ids.some(
                            (targetRowId) => !input.rows.some((candidate) => candidate.id === targetRowId),
                          )
                            ? "unavailable"
                            : "current",
                          source: { generation: input.generation, revision: input.revision },
                        }),
                  };
                } catch {
                  return {
                    id: d.id,
                    value: null,
                    state: "invalid",
                    source: { generation: input.generation, revision: input.revision },
                  };
                }
              });
              return { relationId: definition.id, input, derived, state: "current" };
            } catch {
              return { relationId: definition.id, input: null, derived: [], state: "unavailable" };
            }
          }),
        );
        await this.authorize(request, false);
        if (this.meta().revision !== meta.revision)
          return fail(
            "The source table changed. Refresh before reading related values.",
            409,
            "table_revision_conflict",
          );
        return Response.json({ ...snapshot, targets });
      }
      if (path === "/coverage") {
        const result = { ...this.queryCoverage(url, actor), people: await this.people(actor) };
        await this.authorize(request, false);
        const current = this.meta();
        if (current.generation !== result.generation || current.revision !== result.revision)
          return fail("The table changed. Retry coverage verification.", 409, "table_revision_conflict");
        return Response.json(result);
      }
      if (path === "/query") {
        const result = { ...this.query(new URL(request.url), actor), people: await this.people(actor) };
        await this.authorize(request, false);
        return Response.json(result);
      }
      if (path === "/changes") {
        const after = Number(new URL(request.url).searchParams.get("after") ?? 0);
        const events = this.rows<{ revision: number; operation_id: string }>(
          "SELECT revision,operation_id FROM events WHERE revision>? ORDER BY revision LIMIT 100",
          after,
        );
        return Response.json({
          revision: meta.revision,
          events,
          snapshotRequired: after < Math.max(0, meta.revision - 100),
        });
      }
      if (path === "/socket") {
        if (!validSocketGrant(actor) || actor.socketExpiresAt > Date.now() + REALTIME_GRANT_MS + REALTIME_CLOCK_SKEW_MS)
          return fail("Reconnect to refresh authorization.", 403, "table_forbidden");
        const pair = new WebSocketPair();
        this.ctx.acceptWebSocket(pair[1], [actor.userId]);
        pair[1].serializeAttachment(actor);
        await this.initializeDeadlines();
        await this.armAlarm();
        pair[1].send(this.ready(actor));
        return new Response(null, { status: 101, webSocket: pair[0] });
      }
      return new Response("Not found", { status: 404 });
    } catch (error) {
      if (error instanceof TableRequestError)
        return Response.json({ error: { code: error.code, message: error.message } }, { status: error.status });
      const deliberate = deletionWireError(error);
      if (deliberate)
        return Response.json(
          { error: { code: deliberate.code, message: deliberate.message, details: deliberate.details } },
          { status: deliberate.status },
        );
      logger.error(
        "table.request.unhandled_error",
        "table",
        "Unhandled table request error.",
        { tableId: this.ctx.id.name, requestPath: new URL(request.url).pathname },
        error,
      );
      return Response.json(
        { error: { code: "table_failed", message: "Table data is temporarily unavailable. Please retry shortly." } },
        { status: 500 },
      );
    }
  }
  /** Synchronous by contract: the receipt response immediately follows live authorization. */
  private receiptResponse(actor: TableActor, operationId: string): Response {
    const receipt = this.rows<{ result: string }>(
      "SELECT result FROM receipts WHERE actor_id=? AND operation_id=?",
      actor.userId,
      operationId,
    )[0];
    const result = receipt ? (JSON.parse(receipt.result) as TableCommandResult) : null;
    return Response.json(result ? { generation: result.generation, revision: result.revision } : null);
  }
  private relationEdges(targetId: string, targetRowId: string, after: string) {
    const meta = this.meta();
    const matches = this.ctx.storage.sql
      .exec<{ relation_id: string; row_id: string; value: string; revision: number }>(
        `SELECT c.* FROM relation_cells c JOIN relation_definitions d ON d.id=c.relation_id
          WHERE d.deleted=0 AND json_extract(d.value,'$.targetPageId')=? AND c.row_id>? AND EXISTS(SELECT 1 FROM json_each(c.value) WHERE value=?) ORDER BY c.row_id,c.relation_id LIMIT 2020`,
        targetId,
        after,
        targetRowId,
      )
      .toArray();
    const uniqueRows = [...new Set(matches.map((cell) => cell.row_id))].slice(0, 100);
    const cells = matches.filter((cell) => uniqueRows.includes(cell.row_id));
    const rows = uniqueRows.flatMap((rowId) => {
      const row = this.rows<StoredRow>("SELECT * FROM rows WHERE id=?", rowId)[0];
      return row ? [this.rowValue(row)] : [];
    });
    return {
      pageId: meta.pageId,
      generation: meta.generation,
      revision: meta.revision,
      definitions: this.relations.definitions().filter((definition) => definition.targetPageId === targetId),
      cells,
      rows,
      nextCursor: uniqueRows.length === 100 ? uniqueRows.at(-1) : null,
    };
  }
  private relationInputs(url: URL): RelationInput {
    const selected = url.searchParams.get("rowIds"),
      after = url.searchParams.get("after") ?? "";
    let ids: string[] | null = null;
    if (selected !== null) {
      try {
        ids = relationRowIds(JSON.parse(selected));
      } catch {
        return fail("Invalid row selection.", 422, "relation_validation");
      }
    }
    const rows = ids
      ? this.rows<StoredRow>(
          "SELECT * FROM rows WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id",
          JSON.stringify(ids),
        )
      : this.rows<StoredRow>("SELECT * FROM rows WHERE id>? ORDER BY id LIMIT 100", after);
    const meta = this.meta();
    return {
      pageId: meta.pageId,
      generation: meta.generation,
      revision: meta.revision,
      columns: this.columns(),
      rows: rows.map((row) => this.rowValue(row)),
      nextCursor: ids || rows.length < 100 ? null : rows.at(-1)!.id,
    };
  }
  private async relatedInput(actor: TableActor, targetPageId: string, rowIds: string[]): Promise<RelationInput> {
    const sameSpace = async () =>
      await this.env.DB.prepare(`SELECT a.generation FROM pages source JOIN pages target ON source.space_id=target.space_id AND source.workspace_id=target.workspace_id JOIN table_authority a ON a.page_id=target.id
      WHERE source.id=? AND target.id=? AND ${pageStateSql({ page: "target" })} AND a.state='do'`)
        .bind(actor.pageId, targetPageId)
        .first<{ generation: number }>();
    const target = await sameSpace();
    if (!target)
      return fail("Choose an available canonical table in the same space.", 422, "relation_target_unavailable");
    const params = new URLSearchParams({ rowIds: JSON.stringify(rowIds) });
    if (targetPageId === actor.pageId)
      return this.relationInputs(new URL(`https://table.internal/relation-inputs?${params}`));
    const grant: TableActor = {
      pageId: targetPageId,
      workspaceId: actor.workspaceId,
      userId: actor.userId,
      generation: target.generation,
      expiresAt: Date.now() + 60_000,
      ...(actor.authGeneration === undefined ? {} : { authGeneration: actor.authGeneration }),
      ...(actor.sessionId === undefined ? {} : { sessionId: actor.sessionId }),
      ...(actor.authorization ? { authorization: actor.authorization } : {}),
    };
    const response = await this.env.TABLE.getByName(targetPageId).fetch(
      new Request(`https://table.internal/relation-inputs?${params}`, {
        headers: {
          "x-table-actor": JSON.stringify(grant),
          "x-table-signature": await tableActorSignature(this.env.BETTER_AUTH_SECRET, grant),
        },
      }),
    );
    if (!response.ok || !(await sameSpace()))
      return fail("The related table is unavailable.", 403, "relation_target_unavailable");
    return response.json<RelationInput>();
  }
  private async validateReferences(actor: TableActor, command: TableCommand): Promise<void> {
    if (["define_relation", "set_relation", "delete_relation"].includes(command.kind)) {
      if (this.env.TABLE_RELATIONS_ENABLED !== "true")
        return fail("Relation creation is not enabled.", 403, "feature_disabled");
      if (command.expectedRevision === undefined)
        return fail("Reload this table before changing relations.", 409, "table_revision_required");
      if (command.kind === "delete_relation") return;
      const definition =
        command.kind === "define_relation"
          ? relationDefinition(command.payload.definition, 1)
          : this.relations.definition(String(command.payload.relationId));
      const ids = command.kind === "set_relation" ? relationRowIds(command.payload.rowIds, definition.multiple) : [];
      if (command.kind === "set_relation") this.row(command.payload.rowId);
      const targetIds = definition.targetPageId === actor.pageId ? [] : ids;
      const input = await this.relatedInput(actor, definition.targetPageId, targetIds);
      if (targetIds.some((targetRowId) => !input.rows.some((candidate) => candidate.id === targetRowId)))
        return fail("A selected target row is unavailable.", 422, "relation_validation");
      for (const derived of definition.derived ?? []) {
        if (derived.kind === "rollup") {
          if (rollupRelation([], input, derived.columnId, derived.operation).state === "invalid")
            return fail("Choose a compatible rollup property.", 422, "relation_validation");
        } else filterRelatedRows([], input, derived.filter);
      }
      return;
    }
    const items =
      command.kind === "bulk" && Array.isArray(command.payload.commands)
        ? (command.payload.commands as Array<{ kind: string; payload: Record<string, unknown> }>)
        : [command];
    if (items.length > 2250) return fail("Too many bulk actions.");
    const columns = new Map(this.columns().map((column) => [column.id, column.type]));
    for (const item of items)
      if (item?.kind === "create_column" && typeof item.payload?.id === "string")
        columns.set(item.payload.id, item.payload.type as ColumnType);
    for (const item of items) {
      if (!item || !item.payload || typeof item.payload !== "object") return fail("Invalid command payload.");
      const kind =
        item.kind === "create_column"
          ? "column"
          : item.kind === "create_row"
            ? "row"
            : item.kind === "add_option"
              ? "option"
              : null;
      if (kind && item.payload.id) {
        const requested = id(item.payload.id),
          sql =
            kind === "column"
              ? "SELECT page_id FROM table_columns WHERE id=?"
              : kind === "row"
                ? "SELECT page_id FROM table_rows WHERE id=?"
                : "SELECT c.page_id FROM table_select_options o JOIN table_columns c ON c.id=o.column_id WHERE o.id=?";
        const existing = await this.env.DB.prepare(sql).bind(requested).first<{ page_id: string }>();
        if (existing && existing.page_id !== actor.pageId)
          return fail("That ID belongs to another table.", 409, "table_id_collision");
        await this.env.DB.prepare("INSERT OR IGNORE INTO table_id_claims(kind,id,page_id,operation_id) VALUES(?,?,?,?)")
          .bind(kind, requested, actor.pageId, command.operationId)
          .run();
        const claim = await this.env.DB.prepare(
          "SELECT page_id,operation_id FROM table_id_claims WHERE kind=? AND id=?",
        )
          .bind(kind, requested)
          .first<{ page_id: string; operation_id: string | null }>();
        if (claim?.page_id !== actor.pageId || (claim.operation_id !== command.operationId && !existing))
          return fail("That ID has already been used.", 409, "table_id_collision");
      }
      for (const [columnId, value] of Object.entries((item.payload.values as Record<string, unknown>) ?? {})) {
        if (columns.get(columnId) !== "person" || !Array.isArray(value)) continue;
        if (value.length > 100) return fail("Too many people.");
        const rows = await this.env.DB.prepare(
          `SELECT wm.user_id id,u.name FROM workspace_members wm JOIN user u ON u.id=wm.user_id JOIN pages p ON p.workspace_id=wm.workspace_id JOIN spaces s ON s.id=p.space_id LEFT JOIN space_members sm ON sm.user_id=wm.user_id AND sm.space_id=s.id WHERE p.id=? AND wm.user_id IN (SELECT value FROM json_each(?)) AND ${spaceVisibleSql("wm.role")}`,
        )
          .bind(actor.pageId, JSON.stringify(value))
          .all<{ id: string; name: string }>();
        const previous =
          item.kind === "update_cells" ? this.rowValue(this.row(item.payload.rowId)).cells[columnId] : null;
        if (
          value.some(
            (userId) =>
              !rows.results.some((row) => row.id === userId) && !(Array.isArray(previous) && previous.includes(userId)),
          )
        )
          return fail("A selected person no longer has access to this table.");
        for (const person of rows.results)
          this.ctx.storage.sql.exec("INSERT OR REPLACE INTO people VALUES(?,?)", person.id, person.name);
      }
    }
  }
  private async people(actor: TableActor) {
    const current = await this.env.DB.prepare(
      `SELECT u.id,u.name FROM user u JOIN workspace_members wm ON wm.user_id=u.id JOIN pages p ON p.workspace_id=wm.workspace_id JOIN spaces s ON s.id=p.space_id LEFT JOIN space_members sm ON sm.user_id=u.id AND sm.space_id=s.id WHERE p.id=? AND ${spaceVisibleSql("wm.role")} ORDER BY u.name,u.id`,
    )
      .bind(actor.pageId)
      .all<{ id: string; name: string }>();
    const active = new Set(current.results.map((person) => person.id));
    return [
      ...current.results.map((person) => ({ ...person, active: true })),
      ...this.rows<{ id: string; name: string }>("SELECT * FROM people")
        .filter((person) => !active.has(person.id))
        .map((person) => ({ ...person, active: false })),
    ];
  }
  private columnProjection(column: CollaborativeColumn, includeOptions = true): ProjectionStatement[] {
    const pageId = this.meta().pageId;
    return [
      {
        sql: PROJECTION_INSERT_SQL.table_columns,
        binds: [
          column.id,
          pageId,
          column.name,
          column.type,
          column.position,
          JSON.stringify(column.config ?? {}),
          column.revision,
          column.generation ?? 1,
          normalizedColumnName(column.name),
        ],
      },
      ...(includeOptions ? column.options : []).map((option) => ({
        sql: PROJECTION_INSERT_SQL.table_select_options,
        binds: [
          option.id,
          column.id,
          option.label,
          normalizeSearchValue(option.label),
          option.position,
          option.color ?? "gray",
        ],
      })),
    ];
  }
  private viewProjection(view: TableView): ProjectionStatement {
    return {
      sql: PROJECTION_INSERT_SQL.table_views,
      binds: [this.meta().pageId, view.id, view.ownerId, JSON.stringify(view)],
    };
  }
  private computedProjection(rowId: string, revision: number): ProjectionStatement[] {
    return [
      { sql: "DELETE FROM table_computed_cells WHERE row_id=?", binds: [rowId] },
      ...this.rows<{ column_id: string; value: string }>(
        "SELECT column_id,value FROM computed WHERE row_id=?",
        rowId,
      ).map((cell) => {
        const computed = JSON.parse(cell.value) as ComputedValue;
        return {
          sql: PROJECTION_INSERT_SQL.table_computed_cells,
          binds: [rowId, cell.column_id, JSON.stringify(computed.value), JSON.stringify(computed.source), revision],
        };
      }),
    ];
  }
  private rowProjection(
    row: StoredRow,
    meta = this.meta(),
    revision = this.rowRevision(row.id),
  ): ProjectionStatement[] {
    return [
      {
        sql: PROJECTION_INSERT_SQL.table_rows,
        binds: [
          row.id,
          meta.pageId,
          row.position,
          row.created_by,
          row.created_at,
          row.edited_at,
          row.edited_by,
          revision,
        ],
      },
      ...(row.detail_page_id
        ? [
            {
              sql: PROJECTION_INSERT_SQL.table_row_pages,
              binds: [row.id, row.detail_page_id, row.created_at],
            },
          ]
        : []),
    ];
  }
  private cellProjection(
    rowId: string,
    columnId: string,
    value: TableValue,
    revision: number,
    time: number,
    column = this.column(columnId),
  ): ProjectionStatement {
    return {
      sql: PROJECTION_INSERT_SQL.table_cells,
      binds: [
        rowId,
        columnId,
        ["text", "url"].includes(column.type) && typeof value === "string" ? value : null,
        ["text", "url"].includes(column.type) && typeof value === "string" ? normalizeSearchValue(value) : null,
        column.type === "number" && typeof value === "number" ? value : null,
        column.type === "checkbox" && typeof value === "boolean" ? Number(value) : null,
        column.type === "date" && typeof value === "string" ? value : null,
        ["select", "status"].includes(column.type) &&
        typeof value === "string" &&
        column.options.some((option) => option.id === value)
          ? value
          : null,
        JSON.stringify(value),
        revision,
        time,
      ],
    };
  }
  private command(actor: TableActor, command: TableCommand, hash: string, sub?: CommandProjection): TableCommandResult {
    const receipt = this.rows<{ hash: string; result: string }>(
      "SELECT hash,result FROM receipts WHERE actor_id=? AND operation_id=?",
      actor.userId,
      command.operationId,
    )[0];
    if (receipt && !sub) {
      if (receipt.hash !== hash)
        return fail("That operation ID describes a different command.", 409, "idempotency_key_reused");
      return { ...(JSON.parse(receipt.result) as TableCommandResult), replayed: true };
    }
    const meta = this.meta();
    if (command.expectedRevision !== undefined && command.expectedRevision !== meta.revision)
      return fail(`Table changed. Current revision is ${meta.revision}.`, 409, "table_revision_conflict");
    const revision = sub?.revision ?? meta.revision + 1,
      time = sub?.time ?? Date.now(),
      p = command.payload,
      projection: ProjectionStatement[] = sub?.projection ?? [];
    const prerequisites = sub?.prerequisites ?? new Map<string, Prerequisite>(),
      createdRows = sub?.createdRows ?? new Set<string>(),
      deletedRows = sub?.deletedRows ?? new Set<string>(),
      createdColumns = sub?.createdColumns ?? new Set<string>(),
      createdOptions = sub?.createdOptions ?? new Set<string>();
    const remember = (statement: ProjectionStatement) => {
      const record = insertRecords(statement)[0];
      if (!record) return;
      const key = prerequisiteKey(record);
      if (!prerequisites.has(key)) prerequisites.set(key, record);
    };
    const rememberColumn = (column: CollaborativeColumn, selected?: TableValue) => {
      if (createdColumns.has(column.id)) return;
      const selectedId =
        ["select", "status"].includes(column.type) && typeof selected === "string" ? selected : undefined;
      if (!prerequisites.has(`table_columns:${column.id}`)) remember(this.columnProjection(column, false)[0]!);
      if (!selectedId || createdOptions.has(selectedId) || prerequisites.has(`table_select_options:${selectedId}`))
        return;
      const option = column.options.find((item) => item.id === selectedId);
      if (option)
        remember({
          sql: PROJECTION_INSERT_SQL.table_select_options,
          binds: [
            option.id,
            column.id,
            option.label,
            normalizeSearchValue(option.label),
            option.position,
            option.color ?? "gray",
          ],
        });
    };
    const rememberRow = (row: StoredRow) => {
      if (!createdRows.has(row.id) && !prerequisites.has(`table_rows:${row.id}`))
        for (const statement of this.rowProjection(row)) remember(statement);
    };
    const schemaChanged =
      !sub &&
      (["create_column", "update_column", "delete_column", "commit_type"].includes(command.kind) ||
        (command.kind === "bulk" &&
          Array.isArray(p.commands) &&
          p.commands.some((item) => item?.kind === "create_column")));
    const previousColumns = schemaChanged ? this.columns() : [];
    const optionChanged =
      !sub &&
      (["add_option", "delete_option"].includes(command.kind) ||
        (command.kind === "bulk" &&
          Array.isArray(p.commands) &&
          p.commands.some((item) => item?.kind === "add_option")));
    let result: Record<string, unknown> = {};
    const writtenRows = new Set<string>();
    const saveColumn = (column: CollaborativeColumn) => {
      const original = this.rows<{ value: string }>("SELECT value FROM properties WHERE id=?", column.id)[0];
      if (original) rememberColumn(JSON.parse(original.value) as CollaborativeColumn);
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO properties VALUES(?,?)", column.id, JSON.stringify(column));
      projection.push(...this.columnProjection(column));
    };
    const setCells = (
      rowId: string,
      values: Record<string, unknown>,
      expected?: Record<string, unknown>,
      creating = false,
    ): void => {
      const row = this.row(rowId);
      rememberRow(row);
      if (!values || typeof values !== "object" || Array.isArray(values)) return fail("Invalid cell values.");
      for (const [columnId, input] of Object.entries(values)) {
        const column = this.column(columnId);
        rememberColumn(column, input as TableValue);
        if (column.conversion && !creating)
          return fail("This property has a pending type conversion.", 409, "property_conversion_pending");
        const previous =
          this.rows<{ revision: number }>(
            "SELECT revision FROM cells WHERE row_id=? AND column_id=?",
            rowId,
            columnId,
          )[0]?.revision ?? 0;
        if (expected?.[columnId] !== undefined && expected[columnId] !== previous)
          return fail("This cell changed. Reload before retrying.", 409, "cell_revision_conflict");
        let value: TableValue;
        try {
          value = validateTableValue(column, input);
        } catch (error) {
          return fail(
            error instanceof Error ? error.message : "Invalid cell value.",
            422,
            (error as { code?: string }).code ?? "table_validation",
          );
        }
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO cells VALUES(?,?,?,?)",
          rowId,
          columnId,
          JSON.stringify(value),
          revision,
        );
        projection.push(this.cellProjection(rowId, columnId, value, revision, time));
      }
      this.ctx.storage.sql.exec(
        "UPDATE rows SET edited_at=?,edited_by=? WHERE id=?",
        time,
        actor.form ? null : actor.userId,
        rowId,
      );
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO row_revisions VALUES(?,?)", rowId, revision);
      projection.push(...this.rowProjection({ ...row, edited_at: time, edited_by: actor.form ? null : actor.userId }));
      writtenRows.add(rowId);
    };
    if (["define_relation", "set_relation", "delete_relation"].includes(command.kind)) {
      let relationCommand = command;
      if (command.kind === "set_relation") {
        const definition = this.relations.definition(String(p.relationId));
        if (definition.targetPageId === meta.pageId) {
          const rowId = this.row(p.rowId).id;
          const requested = relationRowIds(p.rowIds, definition.multiple);
          const timelineDependency = this.timelineDependencyRelationIds().has(definition.id);
          const previous = new Set(this.relations.cell(definition.id, rowId)?.rowIds);
          const existing = new Set(
            this.rows<{ id: string }>(
              "SELECT id FROM rows WHERE id IN (SELECT value FROM json_each(?))",
              JSON.stringify(requested),
            ).map((row) => row.id),
          );
          if (requested.some((blocker) => !existing.has(blocker) && !previous.has(blocker)))
            return fail("A selected target row is unavailable.", 422, "relation_validation");
          const rowIds = requested.filter((blocker) => existing.has(blocker));
          const additions = rowIds.filter((blocker) => !previous.has(blocker));
          if (
            additions.length &&
            timelineDependency &&
            closesDependencyLoop(rowId, additions, this.dependencyGraph(definition.id))
          )
            return fail(new DependencyLoopError().message, 422, "dependency_loop");
          relationCommand = { ...command, payload: { ...p, rowIds } };
        }
      }
      result = this.relations.apply(relationCommand, revision, meta.pageId, projection);
      if (command.kind === "delete_relation")
        for (const stored of this.rows<{ id: string; value: string }>("SELECT id,value FROM views")) {
          const view = JSON.parse(stored.value) as TableView;
          if (view.timeline?.dependencyRelationId !== p.relationId) continue;
          // Timelines stop following a deleted dependency relation instead of needing repair.
          this.ctx.storage.sql.exec(
            "UPDATE views SET value=? WHERE id=?",
            JSON.stringify({
              ...view,
              timeline: { ...view.timeline, dependencyRelationId: null, dependencyShift: "none" },
              revision: view.revision + 1,
            }),
            stored.id,
          );
        }
    } else if (command.kind === "create_column") {
      const name = title(p.name),
        columnType = type(p.type);
      if (this.columns().length >= 50) return fail("This table has reached its property limit.");
      if (this.columns().some((column) => normalizedColumnName(column.name) === normalizedColumnName(name)))
        return fail("Property names must be unique.");
      const column: CollaborativeColumn = {
        id: typeof p.id === "string" ? id(p.id) : crypto.randomUUID(),
        name,
        type: columnType,
        position: this.columns().length,
        revision: 1,
        generation: 1,
        options: [],
        config: p.config as Record<string, unknown> | undefined,
      };
      if (this.rows("SELECT id FROM properties WHERE id=?", column.id).length)
        return fail("Property ID already exists.", 409);
      createdColumns.add(column.id);
      column.config = this.propertyConfig(column, p);
      saveColumn(column);
      result = { column };
    } else if (command.kind === "update_column") {
      const column = this.column(p.columnId);
      if (column.conversion) return fail("This property has a pending conversion.", 409, "property_conversion_pending");
      if (p.revision !== column.revision) return fail("Property changed.", 409);
      const name = p.name === undefined ? column.name : title(p.name);
      if (
        this.columns().some(
          (other) => other.id !== column.id && normalizedColumnName(other.name) === normalizedColumnName(name),
        )
      )
        return fail("Property names must be unique.");
      saveColumn({
        ...column,
        name,
        config: this.propertyConfig(column, p),
        revision: column.revision + 1,
      });
    } else if (command.kind === "delete_column") {
      const column = this.column(p.columnId);
      this.ctx.storage.sql.exec("DELETE FROM cells WHERE column_id=?", column.id);
      this.ctx.storage.sql.exec("DELETE FROM properties WHERE id=?", column.id);
      this.ctx.storage.sql.exec("DELETE FROM conversions WHERE column_id=?", column.id);
      if (column.conversion)
        this.ctx.storage.sql.exec("DELETE FROM converted_cells WHERE conversion_id=?", column.conversion.id);
      projection.push({ sql: "DELETE FROM table_columns WHERE id=? AND page_id=?", binds: [column.id, meta.pageId] });
      for (const view of this.rows<{ value: string }>("SELECT value FROM views").map(
        (row) => JSON.parse(row.value) as TableView,
      )) {
        const invalid =
          view.columnId === column.id ||
          view.timeline?.endColumnId === column.id ||
          view.sorts.some((sort) => sort.columnId === column.id) ||
          JSON.stringify(view.filters).includes(column.id) ||
          Object.hasOwn(view.calculations ?? {}, column.id);
        if (invalid || view.visibleColumnIds.includes(column.id)) {
          this.ctx.storage.sql.exec(
            "UPDATE views SET value=? WHERE id=?",
            JSON.stringify({
              ...view,
              visibleColumnIds: view.visibleColumnIds.filter((propertyId) => propertyId !== column.id),
              invalid: view.invalid || invalid,
              revision: view.revision + 1,
            }),
            view.id,
          );
        }
      }
    } else if (command.kind === "add_option") {
      const column = this.column(p.columnId);
      if (column.conversion)
        return fail("This property has a pending type conversion.", 409, "property_conversion_pending");
      if (!["select", "status", "multi_select"].includes(column.type)) return fail("This is not an option property.");
      const option = {
        id: typeof p.id === "string" ? id(p.id) : crypto.randomUUID(),
        label: title(p.label),
        position: Math.max(-1, ...column.options.map((item) => item.position)) + 1,
        color: typeof p.color === "string" ? p.color : "gray",
      };
      if (this.columns().some((property) => property.options.some((existing) => existing.id === option.id)))
        return fail("Option ID has already been used.", 409, "table_id_collision");
      if (column.options.some((item) => item.label === option.label)) return fail("Option labels must be unique.");
      createdOptions.add(option.id);
      saveColumn({ ...column, revision: column.revision + 1, options: [...column.options, option] });
      result = { option };
    } else if (command.kind === "delete_option") {
      const column = this.column(p.columnId),
        optionId = id(p.optionId);
      if (column.conversion)
        return fail("This property has a pending type conversion.", 409, "property_conversion_pending");
      if (!column.options.some((option) => option.id === optionId)) return fail("Option not found.", 404);
      saveColumn({
        ...column,
        revision: column.revision + 1,
        options: column.options.filter((option) => option.id !== optionId),
      });
      projection.push({
        sql: "DELETE FROM table_select_options WHERE id=? AND column_id=?",
        binds: [optionId, column.id],
      });
    } else if (command.kind === "create_row") {
      if (this.rows<{ count: number }>("SELECT count(*) count FROM rows")[0]!.count >= TABLE_MAX_ROWS)
        return fail("This table has reached its row limit.");
      const rowId = typeof p.id === "string" ? id(p.id) : crypto.randomUUID();
      if (this.rows("SELECT id FROM rows WHERE id=?", rowId).length) return fail("Row ID already exists.", 409);
      const position = this.rows<{ position: number }>("SELECT coalesce(max(position)+1,0) position FROM rows")[0]!
        .position;
      const row: StoredRow = {
        id: rowId,
        position,
        created_at: time,
        created_by: actor.form ? actor.form.principalId! : actor.userId,
        edited_at: time,
        edited_by: actor.form ? null : actor.userId,
        detail_page_id:
          typeof p.detailPageId === "string" && actor.detailPageId === p.detailPageId ? id(p.detailPageId) : null,
      };
      if (p.detailPageId && actor.detailPageId !== p.detailPageId)
        return fail("Row detail pages must be created through the page service.");
      createdRows.add(rowId);
      this.ctx.storage.sql.exec(
        "INSERT INTO rows VALUES(?,?,?,?,?,?,?)",
        row.id,
        row.position,
        row.created_at,
        row.created_by,
        row.edited_at,
        row.edited_by,
        row.detail_page_id,
      );
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO row_revisions VALUES(?,?)", rowId, revision);
      projection.push(...this.rowProjection(row));
      let values = { ...(p.values as Record<string, unknown>) };
      if (p.viewId) {
        const view = this.view(p.viewId, actor);
        if (view.invalid) return fail("Repair this view before adding rows.");
        values = { ...tableFilterDefaults(view.filters, this.columns()), ...values };
        if (view.kind === "board" && view.columnId && Object.hasOwn(p, "groupId"))
          values[view.columnId] = p.groupId ?? null;
        if (view.kind === "calendar" && view.columnId && p.date !== undefined) values[view.columnId] = p.date;
      }
      setCells(rowId, values, undefined, true);
      for (const column of this.columns())
        if (column.conversion) {
          this.stageConversionRow(column, rowId);
          saveColumn({
            ...column,
            conversion: { ...column.conversion, ...this.conversionCounts(column.conversion.id) },
          });
        }
      result = { rowId, detailPageId: row.detail_page_id };
    } else if (command.kind === "attach_row_page") {
      const row = this.row(p.rowId);
      if (actor.form || !actor.detailPageId || p.detailPageId !== actor.detailPageId)
        return fail("Use the page service.", 403);
      if (row.detail_page_id && row.detail_page_id !== actor.detailPageId)
        return fail("This row already has a page.", 409);
      rememberRow(row);
      row.detail_page_id = actor.detailPageId;
      this.ctx.storage.sql.exec("UPDATE rows SET detail_page_id=? WHERE id=?", row.detail_page_id, row.id);
      projection.push(...this.rowProjection(row));
      result = { rowId: row.id, detailPageId: row.detail_page_id };
    } else if (command.kind === "update_cells") {
      setCells(
        id(p.rowId),
        p.values as Record<string, unknown>,
        p.expectedCellRevisions as Record<string, unknown> | undefined,
      );
      result = { rowId: p.rowId };
    } else if (command.kind === "delete_row") {
      const row = this.row(p.rowId);
      rememberRow(row);
      if (row.detail_page_id && !actor.allowDeleteDetail)
        return fail("Archive the row detail page before deleting its row.", 409, "row_detail_archive_required");
      deletedRows.add(row.id);
      this.ctx.storage.sql.exec("DELETE FROM computed WHERE row_id=?", row.id);
      this.ctx.storage.sql.exec("DELETE FROM cells WHERE row_id=?", row.id);
      this.ctx.storage.sql.exec("DELETE FROM rows WHERE id=?", row.id);
      this.ctx.storage.sql.exec("DELETE FROM row_revisions WHERE id=?", row.id);
      this.ctx.storage.sql.exec("DELETE FROM converted_cells WHERE row_id=?", row.id);
      for (const column of this.columns())
        if (column.conversion)
          saveColumn({
            ...column,
            conversion: { ...column.conversion, ...this.conversionCounts(column.conversion.id) },
          });
      projection.push({ sql: DELETE_PROJECTED_ROW, binds: [row.id, meta.pageId] });
    } else if (command.kind === "save_view") {
      const viewId = typeof p.id === "string" ? id(p.id) : crypto.randomUUID(),
        previous = this.views(actor).find((view) => view.id === viewId);
      if (previous && p.revision !== previous.revision) return fail("View changed.", 409);
      if (!previous && this.rows<{ count: number }>("SELECT count(*) count FROM views")[0]!.count >= 100)
        return fail("This table has reached its saved-view limit.");
      if (this.rows("SELECT id FROM views WHERE id=?", viewId).length && !previous) return fail("View not found.", 404);
      const kind = p.kind === undefined ? (previous?.kind ?? "grid") : p.kind;
      if (typeof kind !== "string" || !["grid", "board", "calendar", "gallery", "timeline"].includes(kind))
        return fail("Unknown view kind.");
      if (
        previous?.kind !== kind &&
        ((kind === "board" && !(actor.creation?.board ?? this.env.TABLE_BOARD_ENABLED === "true")) ||
          (kind === "calendar" && !(actor.creation?.calendar ?? this.env.TABLE_CALENDAR_ENABLED === "true")) ||
          (kind === "gallery" && !(actor.creation?.gallery ?? this.env.TABLE_GALLERY_ENABLED === "true")) ||
          (kind === "timeline" && !(actor.creation?.timeline ?? this.env.TABLE_TIMELINE_ENABLED === "true")))
      )
        return fail("This view layout is awaiting release acceptance.", 503, "table_view_creation_disabled");
      const columnId =
        kind === "gallery" || p.columnId === null
          ? null
          : p.columnId === undefined
            ? (previous?.columnId ?? null)
            : id(p.columnId);
      if (kind === "board" || kind === "calendar" || kind === "timeline") {
        const column = this.column(columnId);
        if (kind === "board" && !["select", "status"].includes(column.type))
          return fail("Boards group by select or status.");
        if (kind === "calendar" && column.type !== "date") return fail("Calendars use a date property.");
        if (kind === "timeline" && column.type !== "date") return fail("Timelines start at a date property.");
      }
      let timeline: TimelineSettings | undefined;
      if (kind === "timeline") {
        const input = (p.timeline ?? previous?.timeline ?? DEFAULT_TIMELINE) as Record<string, unknown>;
        if (!input || typeof input !== "object" || Array.isArray(input) || !isTimelineZoom(input.zoom))
          return fail("Invalid timeline settings.");
        const endColumnId =
          input.endColumnId === null || input.endColumnId === undefined ? null : id(input.endColumnId);
        if (endColumnId !== null) {
          if (endColumnId === columnId) return fail("Choose a different end date property.");
          if (this.column(endColumnId).type !== "date") return fail("Timelines end at a date property.");
        }
        const dependencyRelationId =
          input.dependencyRelationId === null || input.dependencyRelationId === undefined
            ? null
            : String(input.dependencyRelationId);
        if (
          dependencyRelationId !== null &&
          !this.relations
            .definitions()
            .some((definition) => definition.id === dependencyRelationId && definition.targetPageId === meta.pageId)
        )
          return fail("Dependencies use a relation from this table to itself.");
        const dependencyShift = input.dependencyShift ?? "none";
        if (!isDependencyShift(dependencyShift)) return fail("Invalid timeline settings.");
        if (dependencyRelationId && dependencyRelationId !== previous?.timeline?.dependencyRelationId) {
          try {
            waitingOrder(undefined, this.dependencyGraph(dependencyRelationId));
          } catch (error) {
            if (error instanceof DependencyLoopError) return fail(error.message, 422, error.code);
            throw error;
          }
        }
        if (
          dependencyRelationId &&
          dependencyShift !== "none" &&
          actor.taskList &&
          [columnId, endColumnId].includes(taskColumns(meta.pageId).due)
        )
          return fail("Automatic shifting is unavailable for task due dates.", 422, "task_service_required");
        let timeZone: string;
        try {
          timeZone = validateCalendarZone(
            input.timeZone === undefined ? (previous?.timeline?.timeZone ?? "UTC") : input.timeZone,
          );
        } catch {
          return fail("Choose a valid timeline timezone.");
        }
        timeline = { endColumnId, zoom: input.zoom, timeZone, dependencyRelationId, dependencyShift };
      }
      const filters = (p.filters === undefined ? (previous?.filters ?? null) : p.filters) as TableFilter | null;
      this.filterSql(filters);
      const sorts = (p.sorts ?? previous?.sorts ?? []) as TableView["sorts"];
      if (!Array.isArray(sorts) || sorts.length > 10) return fail("Too many sort clauses.");
      for (const sort of sorts) {
        this.column(sort.columnId);
        if (!["asc", "desc"].includes(sort.direction)) return fail("Invalid sort.");
      }
      const visibleColumnIds = (p.visibleColumnIds ??
        previous?.visibleColumnIds.filter((propertyId) => this.columns().some((column) => column.id === propertyId)) ??
        this.columns().map((column) => column.id)) as string[];
      if (
        !Array.isArray(visibleColumnIds) ||
        visibleColumnIds.some(
          (value) => typeof value !== "string" || !this.columns().some((column) => column.id === value),
        )
      )
        return fail("Invalid visible properties.");
      const calculations = (p.calculations ?? previous?.calculations ?? {}) as Record<string, CalculationKind>;
      for (const [calculationColumnId, calculationKind] of Object.entries(calculations)) {
        const property = this.column(calculationColumnId);
        if (!allowedCalculationKinds(property).includes(calculationKind))
          return fail("This calculation is not supported by the property type.");
      }
      const gallery = p.gallery ?? previous?.gallery ?? { preview: "pageCover", cardSize: "medium" };
      if (
        kind === "gallery" &&
        (!gallery ||
          typeof gallery !== "object" ||
          !["pageCover", "none"].includes(String((gallery as Record<string, unknown>).preview)) ||
          !["small", "medium", "large"].includes(String((gallery as Record<string, unknown>).cardSize)))
      )
        return fail("Invalid gallery settings.");
      const view: TableView = {
        id: viewId,
        name: title(p.name ?? previous?.name),
        kind: kind as TableView["kind"],
        revision: (previous?.revision ?? 0) + 1,
        ownerId: p.personal === undefined ? (previous?.ownerId ?? null) : p.personal ? actor.userId : null,
        columnId,
        filters,
        sorts,
        visibleColumnIds,
        calculations,
        ...(kind === "gallery" ? { gallery: gallery as NonNullable<TableView["gallery"]> } : {}),
        ...(timeline ? { timeline } : {}),
      };
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO views VALUES(?,?)", view.id, JSON.stringify(view));
      result = { view };
    } else if (command.kind === "delete_view") {
      const view = this.view(p.viewId, actor);
      this.ctx.storage.sql.exec("DELETE FROM views WHERE id=?", view.id);
      projection.push({ sql: "DELETE FROM table_views WHERE page_id=? AND id=?", binds: [meta.pageId, view.id] });
    } else if (command.kind === "move_row") {
      const view = this.view(p.viewId, actor);
      if (view.invalid || !view.columnId || !["board", "calendar"].includes(view.kind))
        return fail("Repair this view before moving rows.");
      let value = view.kind === "board" ? (p.targetOptionId ?? null) : p.targetDate;
      if (view.kind === "calendar" && value !== null && typeof value !== "string") return fail("Choose a date.");
      if (view.kind === "calendar") {
        try {
          value = moveCalendarDate(
            this.rowValue(this.row(p.rowId)).cells[view.columnId],
            value,
            this.column(view.columnId).config?.timeZone as string | undefined,
            p.timeZone === undefined ? undefined : validateCalendarZone(p.timeZone),
          );
        } catch (error) {
          return fail(error instanceof Error ? error.message : "Invalid calendar move.");
        }
      }
      setCells(id(p.rowId), { [view.columnId]: value }, { [view.columnId]: p.expectedCellRevision });
      result = { rowId: p.rowId };
    } else if (command.kind === "reschedule_rows") {
      result = this.reschedule(actor, p, setCells, revision);
    } else if (command.kind === "prepare_type") {
      const column = this.column(p.columnId),
        nextType = type(p.type),
        conversionId = crypto.randomUUID();
      if (column.conversion) return fail("A conversion is already pending.", 409);
      if (column.type === "formula" || nextType === "formula")
        return fail("Formula configuration uses the formula editor.");
      if (p.revision !== column.revision) return fail("Property changed.", 409);
      const conversion = {
        id: conversionId,
        type: nextType,
        failures: 0,
        revision: meta.revision,
        generation: (column.generation ?? 1) + 1,
        schemaRevision: meta.schemaRevision ?? 0,
        converted: 0,
        empty: 0,
        total: 0,
      };
      const stagedColumn = { ...column, conversion };
      for (const row of this.rows<StoredRow>("SELECT * FROM rows ORDER BY id"))
        this.stageConversionRow(stagedColumn, row.id);
      Object.assign(conversion, this.conversionCounts(conversionId));
      this.ctx.storage.sql.exec(
        "INSERT INTO conversions VALUES(?,?,?,?,?)",
        conversionId,
        column.id,
        nextType,
        revision,
        conversion.failures,
      );
      saveColumn({ ...column, conversion, revision: column.revision + 1 });
      result = { conversion };
    } else if (command.kind === "cancel_type") {
      const column = this.column(p.columnId);
      if (!column.conversion || column.conversion.id !== p.conversionId) return fail("Conversion not found.", 404);
      this.ctx.storage.sql.exec("DELETE FROM converted_cells WHERE conversion_id=?", column.conversion.id);
      delete column.conversion;
      this.ctx.storage.sql.exec("DELETE FROM conversions WHERE column_id=?", column.id);
      saveColumn({ ...column, revision: column.revision + 1 });
    } else if (command.kind === "commit_type") {
      const column = this.column(p.columnId),
        conversion = column.conversion;
      if (!conversion || conversion.id !== p.conversionId) return fail("Conversion not found.", 404);
      if (conversion.schemaRevision !== (meta.schemaRevision ?? 0))
        return fail("The schema changed. Cancel and preview the conversion again.", 409, "conversion_schema_changed");
      if (conversion.failures && p.clearInvalid !== true)
        return fail("Confirm clearing values that cannot be converted.", 409);
      const next = {
        ...column,
        type: conversion.type,
        generation: conversion.generation,
        revision: column.revision + 1,
      };
      delete next.conversion;
      saveColumn(next);
      for (const cell of this.rows<{ row_id: string; value: string; source_revision: number }>(
        "SELECT row_id,value,source_revision FROM converted_cells WHERE conversion_id=?",
        conversion.id,
      )) {
        rememberRow(this.row(cell.row_id));
        const source =
          this.rows<{ revision: number }>(
            "SELECT revision FROM cells WHERE row_id=? AND column_id=?",
            cell.row_id,
            column.id,
          )[0]?.revision ?? 0;
        if (source !== cell.source_revision)
          return fail("A source cell changed. Preview the conversion again.", 409, "conversion_source_changed");
        const value = JSON.parse(cell.value) as TableValue;
        this.ctx.storage.sql.exec(
          "INSERT OR REPLACE INTO cells VALUES(?,?,?,?)",
          cell.row_id,
          column.id,
          JSON.stringify(value),
          revision,
        );
        this.ctx.storage.sql.exec(
          "UPDATE rows SET edited_at=?,edited_by=? WHERE id=?",
          time,
          actor.userId,
          cell.row_id,
        );
        this.ctx.storage.sql.exec("INSERT OR REPLACE INTO row_revisions VALUES(?,?)", cell.row_id, revision);
        projection.push(...this.rowProjection(this.row(cell.row_id)));
        projection.push(this.cellProjection(cell.row_id, column.id, value, revision, time));
      }
      this.ctx.storage.sql.exec("DELETE FROM converted_cells WHERE conversion_id=?", conversion.id);
      this.ctx.storage.sql.exec("DELETE FROM conversions WHERE column_id=?", column.id);
      for (const row of this.rows<{ id: string; value: string }>("SELECT id,value FROM views")) {
        const view = JSON.parse(row.value) as TableView;
        if (
          view.columnId === column.id ||
          view.timeline?.endColumnId === column.id ||
          view.sorts.some((sort) => sort.columnId === column.id) ||
          JSON.stringify(view.filters).includes(column.id) ||
          Object.hasOwn(view.calculations ?? {}, column.id)
        )
          this.ctx.storage.sql.exec(
            "UPDATE views SET value=? WHERE id=?",
            JSON.stringify({ ...view, invalid: true, revision: view.revision + 1 }),
            view.id,
          );
      }
    } else if (command.kind === "bulk") {
      const commands = p.commands;
      if (!Array.isArray(commands) || commands.length > 2250 || !commands.length) return fail("Invalid bulk command.");
      let rowCount = 0,
        cellCount = 0,
        columnCount = 0;
      for (const item of commands) {
        if (
          !item ||
          typeof item !== "object" ||
          !["create_row", "update_cells", "delete_row", "create_column", "add_option"].includes(item.kind)
        )
          return fail("Unsupported bulk action.");
        if (item.kind === "create_row") rowCount++;
        if (item.kind === "create_column") columnCount++;
        cellCount += Object.keys(item.payload?.values ?? {}).length;
      }
      if (rowCount > 200 || cellCount > 2000 || columnCount > 50) return fail("Bulk command exceeds table limits.");
      const results = commands.map(
        (item, index) =>
          this.command(
            { ...actor, effects: [], effectsAfter: [] },
            { operationId: `${command.operationId}:${index}`, kind: item.kind, payload: item.payload },
            hash,
            { revision, time, projection, prerequisites, createdRows, deletedRows, createdColumns, createdOptions },
          ).result,
      );
      result = { results };
    } else return fail("Unsupported command.");
    if (sub)
      return {
        generation: meta.generation,
        revision,
        operationId: command.operationId,
        replayed: false,
        result,
        projectionPending: true,
      };
    // Bulk subcommands cannot modify relations. Clean them once after every row delete succeeds.
    if (deletedRows.size)
      this.relations.removeRows(meta.pageId, deletedRows, revision, projection, this.timelineDependencyRelationIds());
    if (schemaChanged) {
      const original = this.columns();
      const invalidTypes = new Set<string>();
      for (const property of retypeFormulaProperties(original)) {
        const current = original.find((column) => column.id === property.id)!;
        const previous = previousColumns.find((column) => column.id === property.id);
        if (property.type !== "formula") continue;
        if (
          previous?.type === "formula" &&
          ((property.config?.validationError && property.config.validationError !== previous.config?.validationError) ||
            property.config?.resultType !== previous.config?.resultType)
        )
          invalidTypes.add(property.id);
        if (canonicalJson(property.config) === canonicalJson(current.config)) continue;
        saveColumn({
          ...property,
          config: versionedPropertyConfig(property.config),
          revision:
            property.revision + (invalidTypes.has(property.id) && property.revision === previous?.revision ? 1 : 0),
        });
      }
      for (const stored of this.rows<{ id: string; value: string }>("SELECT id,value FROM views")) {
        const view = JSON.parse(stored.value) as TableView;
        const references = [
          view.columnId,
          view.timeline?.endColumnId,
          ...view.sorts.map((sort) => sort.columnId),
          ...Object.keys(view.calculations ?? {}),
        ];
        if (
          references.some((reference) => reference && invalidTypes.has(reference)) ||
          [...invalidTypes].some((propertyId) => JSON.stringify(view.filters).includes(propertyId))
        )
          this.ctx.storage.sql.exec(
            "UPDATE views SET value=? WHERE id=?",
            JSON.stringify({ ...view, invalid: true, revision: view.revision + 1 }),
            stored.id,
          );
      }
    }
    const properties = this.columns(),
      prepared = prepareFormulaEvaluation(properties);
    const labelsChanged = optionChanged && prepared.usesOptionLabels;
    const schemaRevision = (meta.schemaRevision ?? 0) + (schemaChanged || labelsChanged ? 1 : 0);
    // Stage every affected computed value before activating a schema/config revision.
    // The enclosing SQLite transaction publishes properties and the complete cache together.
    const affectedRows =
      schemaChanged || labelsChanged
        ? this.rows<StoredRow>("SELECT * FROM rows ORDER BY id")
        : command.kind === "reschedule_rows"
          ? [...writtenRows].map((rowId) => this.row(rowId))
          : result.rowId
            ? [this.row(result.rowId)]
            : command.kind === "bulk"
              ? this.rows<StoredRow>("SELECT * FROM rows ORDER BY id")
              : [];
    this.ctx.storage.sql.exec("DELETE FROM staged_computed");
    for (const row of affectedRows) {
      const computed = computeRowFormulas({
        tableId: meta.pageId,
        tableRevision: revision,
        schemaRevision,
        rowId: row.id,
        rowRevision: this.rowRevision(row.id),
        cells: this.rowValue(row).cells,
        properties,
        prepared,
      });
      if (Object.keys(computed).length) rememberRow(row);
      for (const [columnId, value] of Object.entries(computed))
        this.ctx.storage.sql.exec("INSERT INTO staged_computed VALUES(?,?,?)", row.id, columnId, JSON.stringify(value));
    }
    if (schemaChanged) this.ctx.storage.sql.exec("DELETE FROM computed");
    for (const row of affectedRows) this.ctx.storage.sql.exec("DELETE FROM computed WHERE row_id=?", row.id);
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO computed SELECT * FROM staged_computed");
    this.ctx.storage.sql.exec("DELETE FROM staged_computed");
    if (command.kind === "create_row" && p.viewId) {
      const view = this.view(p.viewId, actor),
        filter = this.filterSql(view.filters);
      result.visibleInView = Boolean(
        this.rows(
          `SELECT r.id FROM rows r WHERE (${filter.sql}) AND r.id=?${filter.binds.length + 1}`,
          ...filter.binds,
          String(result.rowId),
        ).length,
      );
    }
    for (let start = 0; start < affectedRows.length; start += 100)
      projection.push({
        sql: COMPUTED_DELETE_SQL,
        binds: [JSON.stringify(affectedRows.slice(start, start + 100).map((row) => row.id)), meta.pageId],
      });
    const propertyById = new Map(properties.map((property) => [property.id, property]));
    for (const row of affectedRows) {
      for (const cell of this.rows<{ column_id: string; value: string }>(
        "SELECT column_id,value FROM computed WHERE row_id=?",
        row.id,
      )) {
        const computed = JSON.parse(cell.value) as ComputedValue;
        const property = propertyById.get(cell.column_id);
        if (property) rememberColumn(property);
        projection.push({
          sql: PROJECTION_INSERT_SQL.table_computed_cells,
          binds: [row.id, cell.column_id, JSON.stringify(computed.value), JSON.stringify(computed.source), revision],
        });
      }
    }
    for (const view of this.rows<{ value: string }>("SELECT value FROM views"))
      projection.push(this.viewProjection(JSON.parse(view.value) as TableView));
    for (const person of this.rows<{ id: string; name: string }>("SELECT * FROM people"))
      projection.push({
        sql: PROJECTION_INSERT_SQL.table_people,
        binds: [meta.pageId, person.id, person.name],
      });
    projection.unshift(...(actor.effects ?? []));
    projection.push(...(actor.effectsAfter ?? []));
    if (!actor.deletionJob && !actor.form)
      projection.push({
        sql: "INSERT INTO page_contributors(page_id,user_id,first_edit_at,last_edit_at) VALUES(?,?,?,?) ON CONFLICT(page_id,user_id) DO UPDATE SET last_edit_at=max(last_edit_at,excluded.last_edit_at)",
        binds: [meta.pageId, actor.userId, time, time],
      });
    if (!actor.deletionJob)
      projection.push({
        sql: "UPDATE pages SET updated_by=?,updated_at=? WHERE id=?",
        binds: [actor.form ? null : actor.userId, time, meta.pageId],
      });
    this.putMeta({ ...meta, revision, schemaRevision });
    const answer: TableCommandResult = {
      generation: meta.generation,
      revision,
      operationId: command.operationId,
      replayed: false,
      result,
      projectionPending: true,
    };
    this.ctx.storage.sql.exec(
      "INSERT INTO receipts VALUES(?,?,?,?)",
      actor.userId,
      command.operationId,
      hash,
      JSON.stringify(answer),
    );
    if (this.env.AUDIT_ENABLED === "true")
      appendLocalAudit(this.ctx.storage.sql, {
        id: `table:${meta.pageId}:${meta.generation}:${actor.userId}:${command.operationId}`,
        workspaceId: meta.workspaceId,
        actorType: actor.form ? "public_form" : "user",
        actorId: actor.form ? null : actor.userId,
        action: `table.${command.kind}`,
        targetType: "table",
        targetId: meta.pageId,
        outcome: "success",
        committedAt: time,
        metadata: {
          generation: meta.generation,
          revision,
          operationId: command.operationId,
          ...(actor.form ? { formId: actor.form.id, submissionId: command.operationId } : {}),
        },
      });
    const prerequisiteChunks = chunkPrerequisites([...prerequisites.values()]);
    this.ctx.storage.sql.exec(
      "INSERT INTO events(revision,operation_id,value,cancel_row_id) VALUES(?,?,?,?)",
      revision,
      command.operationId,
      JSON.stringify({ projectionFormat: 2, prerequisiteFormat: 1, prerequisiteChunks: prerequisiteChunks.length }),
      actor.cancelRowOnPublicationFailure ?? null,
    );
    const steps = projectionBatches(compactProjection(projection));
    if (actor.cancelRowOnPublicationFailure && steps.length > 1)
      return fail("Task publication exceeds its atomic projection limit.");
    for (const [index, value] of prerequisiteChunks.entries())
      this.ctx.storage.sql.exec("INSERT INTO projection_steps VALUES(?,?,?)", revision, -index - 1, value);
    for (const [position, statements] of steps.entries())
      this.ctx.storage.sql.exec(
        "INSERT INTO projection_steps VALUES(?,?,?)",
        revision,
        position,
        JSON.stringify(statements),
      );
    this.expireSockets();
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const socketActor = socket.deserializeAttachment() as TableActor | null;
      if (!validSocketGrant(socketActor)) continue;
      try {
        socket.send(
          JSON.stringify({
            type: "table-changed",
            generation: meta.generation,
            revision,
            operationId: command.operationId,
          }),
        );
      } catch {
        socket.close();
      }
    }
    return answer;
  }
  private propertyConfig(column: CollaborativeColumn, payload: Record<string, unknown>): Record<string, unknown> {
    const existing = versionedPropertyConfig(column.config);
    if (payload.config !== undefined) versionedPropertyConfig(payload.config);
    if (column.type === "formula") {
      if (
        payload.source === undefined &&
        payload.formula === undefined &&
        (payload.config as Record<string, unknown> | undefined)?.source === undefined &&
        existing.ast
      )
        return existing;
      const source =
        payload.source ??
        payload.formula ??
        (payload.config as { source?: unknown } | undefined)?.source ??
        column.config?.source;
      if (typeof source !== "string" || source.length > 10000)
        return fail("Enter a formula of up to 10,000 characters.");
      try {
        return versionedPropertyConfig(
          compileFormula(
            source,
            this.columns()
              .filter((item) => item.id !== column.id)
              .concat(column),
            column.id,
          ),
        );
      } catch (error) {
        return fail(error instanceof Error ? error.message : "Invalid formula.");
      }
    }
    if (payload.config === undefined) return existing;
    if (
      !payload.config ||
      typeof payload.config !== "object" ||
      Array.isArray(payload.config) ||
      JSON.stringify(payload.config).length > 10000
    )
      return fail("Invalid property configuration.");
    if (column.type === "date" && (payload.config as Record<string, unknown>).timeZone !== undefined) {
      try {
        validateCalendarZone((payload.config as Record<string, unknown>).timeZone);
      } catch {
        return fail("Choose a valid property timezone.");
      }
    }
    return versionedPropertyConfig(payload.config);
  }
  private convert(column: CollaborativeColumn, next: ColumnType, value: TableValue): TableValue {
    if (value === null) return null;
    let input: unknown = value;
    if (next === "text") {
      if (Array.isArray(value)) return fail("Array values require an explicit conversion mapping.");
      if (["select", "status"].includes(column.type)) {
        const option = column.options.find((item) => item.id === value);
        if (!option) return fail("The selected option is unavailable.");
        input = option.label;
      } else input = String(value);
    }
    if (next === "number" && typeof value === "string") {
      if (!value.trim()) input = null;
      else input = Number(value);
    }
    return validateTableValue({ ...column, type: next }, input);
  }
  private stageConversionRow(column: CollaborativeColumn, rowId: string) {
    const conversion = column.conversion!;
    const cell = this.rows<{ value: string; revision: number }>(
      "SELECT value,revision FROM cells WHERE row_id=? AND column_id=?",
      rowId,
      column.id,
    )[0];
    let value: TableValue = null,
      invalid = 0;
    try {
      value = this.convert(column, conversion.type, cell ? JSON.parse(cell.value) : null);
    } catch {
      invalid = 1;
    }
    this.ctx.storage.sql.exec(
      "INSERT OR REPLACE INTO converted_cells VALUES(?,?,?,?,?)",
      conversion.id,
      rowId,
      JSON.stringify(value),
      invalid,
      cell?.revision ?? 0,
    );
  }
  private conversionCounts(conversionId: string) {
    const counts = this.rows<{ total: number; failures: number; empty: number; converted: number }>(
      "SELECT count(*) total,coalesce(sum(invalid),0) failures,coalesce(sum(invalid=0 AND value='null'),0) empty,coalesce(sum(invalid=0 AND value<>'null'),0) converted FROM converted_cells WHERE conversion_id=?",
      conversionId,
    )[0]!;
    return counts;
  }
  private expression(columnId: string): string {
    const column = this.column(columnId);
    if (column.type === "formula")
      return `(SELECT json_extract(c.value,'$.value') FROM computed c WHERE c.row_id=r.id AND c.column_id='${column.id}')`;
    if (metadataColumns.has(column.type))
      return column.type === "created_time"
        ? "r.created_at"
        : column.type === "last_edited_time"
          ? "r.edited_at"
          : column.type === "created_by"
            ? "r.created_by"
            : "r.edited_by";
    return `(SELECT json_extract(c.value,'$') FROM cells c WHERE c.row_id=r.id AND c.column_id='${column.id.replaceAll("'", "''")}')`;
  }
  private filterSql(filter: TableFilter | null, depth = 0): { sql: string; binds: (string | number | null)[] } {
    if (filter === null) return { sql: "1", binds: [] };
    let clauses = 0;
    const compile = (node: TableFilter, nesting: number): { sql: string; binds: (string | number | null)[] } => {
      if (++clauses > 200) return fail("Too many filter clauses.");
      if (nesting > 8) return fail("Filter nesting is too deep.");
      if (!node || typeof node !== "object" || Array.isArray(node)) return fail("Invalid filter.");
      if (node.kind === "group") {
        if (!["and", "or"].includes(node.operator) || !Array.isArray(node.filters) || node.filters.length > 50)
          return fail("Invalid filter group.");
        const children = node.filters.map((child) => compile(child, nesting + 1));
        return {
          sql: children.length
            ? `(${children.map((child) => child.sql).join(node.operator === "and" ? " AND " : " OR ")})`
            : "1",
          binds: children.flatMap((child) => child.binds),
        };
      }
      if (node.kind !== "condition") return fail("Invalid filter.");
      const column = this.column(node.columnId),
        expression = this.expression(column.id),
        value = node.value ?? null;
      const propertyType = column.type === "formula" ? column.config?.resultType : column.type;
      const collection = propertyType === "person" || propertyType === "multi_select";
      const numeric = ["number", "created_time", "last_edited_time"].includes(String(propertyType));
      const checkbox = propertyType === "checkbox" || propertyType === "boolean";
      const date = propertyType === "date";
      const text = ["text", "string", "url", "select", "status", "created_by", "last_edited_by"].includes(
        String(propertyType),
      );
      if (!collection && !numeric && !checkbox && !date && !text && propertyType !== "null")
        return fail("The property's filter type is unavailable.");
      // Typed guards keep formula error objects and corrupt scalar values out of every normal predicate.
      const scalarTypes =
        numeric || checkbox ? "'null','integer','real'" : propertyType === "null" ? "'null'" : "'null','text'";
      let valid = collection
        ? `(${expression} IS NULL OR CASE WHEN json_valid(${expression}) THEN json_type(${expression})='array' ELSE 0 END)`
        : `(typeof(${expression}) IN (${scalarTypes}))`;
      if (checkbox) valid = `(${expression} IS NULL OR (typeof(${expression})='integer' AND ${expression} IN (0,1)))`;
      if (date)
        valid = `(${expression} IS NULL OR (typeof(${expression})='text' AND julianday(${expression}) IS NOT NULL))`;
      if (column.type === "formula")
        valid = `(${valid} AND COALESCE((SELECT json_type(c.value,'$.value') FROM computed c WHERE c.row_id=r.id AND c.column_id='${column.id}'),'null') NOT IN ('object','array'))`;
      const safeArray = `CASE WHEN json_valid(${expression}) THEN CASE WHEN json_type(${expression})='array' THEN ${expression} ELSE '[]' END ELSE '[]' END`;
      const empty = collection
        ? `json_array_length(${safeArray})=0`
        : `(${expression} IS NULL${text ? ` OR ${expression}=''` : ""})`;
      const result = (sql: string, binds: (string | number | null)[] = []) => ({
        sql: `(${valid} AND (${sql}))`,
        binds,
      });
      const scalar = (input: unknown): string | number | null => {
        if (input === null) return null;
        if (numeric && typeof input === "number" && Number.isFinite(input)) return input;
        if (checkbox && typeof input === "boolean") return Number(input);
        if ((text || date) && typeof input === "string" && input.length <= 10000) {
          if (date && (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(input) || !Number.isFinite(Date.parse(input))))
            return fail("Date filters require an ISO date or timestamp.");
          return input;
        }
        return fail("Filter value does not match the property's type.");
      };
      const ids = (input: unknown): string[] => {
        if (
          !Array.isArray(input) ||
          input.length > 100 ||
          input.some((item) => typeof item !== "string" || !item || item.length > 100)
        )
          return fail("Collection filters require at most 100 IDs.");
        return [...new Set(input as string[])].sort();
      };
      if (node.operator === "empty" || node.operator === "not_empty")
        return result(node.operator === "empty" ? empty : `NOT (${empty})`);
      if (collection) {
        if (node.operator === "contains") {
          const member = ids([value])[0]!;
          return result(`EXISTS(SELECT 1 FROM json_each(${safeArray}) item WHERE item.type='text' AND item.value=?)`, [
            member,
          ]);
        }
        if (node.operator === "in")
          return result(
            `EXISTS(SELECT 1 FROM json_each(${safeArray}) item WHERE item.type='text' AND item.value IN (SELECT value FROM json_each(?)))`,
            [JSON.stringify(ids(value))],
          );
        if (node.operator !== "eq" && node.operator !== "neq")
          return fail("Collections support membership, equality or empty filters.");
        const values = JSON.stringify(value === null ? [] : ids(value));
        const equal = `NOT EXISTS(SELECT value FROM json_each(${safeArray}) EXCEPT SELECT value FROM json_each(?)) AND NOT EXISTS(SELECT value FROM json_each(?) EXCEPT SELECT value FROM json_each(${safeArray}))`;
        return result(node.operator === "eq" ? equal : `NOT (${equal})`, [values, values]);
      }
      if (node.operator === "contains") {
        if (!text || typeof value !== "string") return fail("Contains requires a text property and text value.");
        return result(`instr(lower(${expression}),lower(?))>0`, [scalar(value)]);
      }
      if (node.operator === "in") {
        if (!Array.isArray(value) || value.length > 100) return fail("Membership requires at most 100 scalar values.");
        const values = value.map(scalar);
        return result(`${expression} IN (SELECT value FROM json_each(?))`, [JSON.stringify(values)]);
      }
      const operators = { eq: "IS", neq: "IS NOT", gt: ">", gte: ">=", lt: "<", lte: "<=" } as const;
      const operator = operators[node.operator as keyof typeof operators];
      if (!operator || (!["eq", "neq"].includes(node.operator) && !numeric && !date))
        return fail("Invalid comparison for this property.");
      const comparison = scalar(value);
      return result(
        date && comparison !== null
          ? `julianday(${expression}) ${operator} julianday(?)`
          : `${expression} ${operator} ?`,
        [comparison],
      );
    };
    const compiled = compile(filter, depth);
    if (!compiled.binds.length) return compiled;
    // One packed binding supports the full clause budget within SQLite's variable limit.
    let parameter = 0;
    return {
      sql: compiled.sql.replaceAll("?", () => `json_extract(?1,'$[${parameter++}]')`),
      binds: [JSON.stringify(compiled.binds)],
    };
  }
  private withSnapshotWork<T>(work: () => Promise<T>): Promise<T> {
    const pending = this.snapshotWork.then(work);
    this.snapshotWork = pending.catch(() => {});
    return pending;
  }
  private publicationSnapshot(url: URL): Promise<TableQueryResult> {
    return this.withSnapshotWork(() => this.capturePublicationSnapshot(url));
  }
  /** Binding-only maintenance RPC. No public HTTP route invokes it. */
  async releasePublicationSnapshot(handle: string): Promise<{ released: boolean }> {
    return this.withSnapshotWork(async () => {
      const saved = this.rows<{ publication_id: string; generation: number }>(
        "SELECT publication_id,generation FROM publication_snapshots WHERE id=?",
        handle,
      )[0];
      if (!saved) return { released: true };
      const registration = await this.env.DB.prepare(
        "SELECT access_generation FROM publication_table_snapshots WHERE handle=?",
      )
        .bind(handle)
        .first<{ access_generation: number }>();
      const live = await this.env.DB.prepare(
        "SELECT 1 FROM publications WHERE id=? AND generation=? AND (? IS NULL OR access_generation=?) AND active=1 AND needs_build=1",
      )
        .bind(
          saved.publication_id,
          saved.generation,
          registration?.access_generation ?? null,
          registration?.access_generation ?? null,
        )
        .first();
      if (live) return { released: false };
      return this.ctx.storage.transactionSync(() => {
        this.ctx.storage.sql.exec(
          `DELETE FROM publication_snapshot_rows WHERE snapshot_id=? AND ordinal IN(
          SELECT ordinal FROM publication_snapshot_rows WHERE snapshot_id=? ORDER BY ordinal LIMIT 500)`,
          handle,
          handle,
        );
        if (this.rows("SELECT 1 FROM publication_snapshot_rows WHERE snapshot_id=? LIMIT 1", handle).length)
          return { released: false };
        this.ctx.storage.sql.exec("DELETE FROM publication_snapshots WHERE id=?", handle);
        return { released: true };
      });
    });
  }
  /** Backfill legacy captures from namespace inventory, including objects with no surviving page row. */
  async reconcilePublicationSnapshots(after = ""): Promise<{ next: string | null }> {
    return this.withSnapshotWork(async () => {
      const snapshots = this.rows<{
        id: string;
        publication_id: string;
        generation: number;
        created_at: number;
        metadata: string;
      }>("SELECT * FROM publication_snapshots WHERE id>? ORDER BY id LIMIT 10", after);
      for (const saved of snapshots) {
        const metadata = JSON.parse(saved.metadata) as { pageId: string };
        const access = await this.env.DB.prepare(
          "SELECT access_generation FROM publications WHERE id=? AND generation=?",
        )
          .bind(saved.publication_id, saved.generation)
          .first<number>("access_generation");
        await registerPublicationSnapshot(this.env, {
          handle: saved.id,
          objectId: this.ctx.id.toString(),
          pageId: metadata.pageId,
          publicationId: saved.publication_id,
          generation: saved.generation,
          accessGeneration: access ?? -1,
          createdAt: saved.created_at,
        });
      }
      return { next: snapshots.length === 10 ? snapshots.at(-1)!.id : null };
    });
  }
  /** Internal immutable inputs: later edits cannot invalidate pagination for a build. */
  private async capturePublicationSnapshot(url: URL): Promise<TableQueryResult> {
    const handle = url.searchParams.get("handle") ?? "",
      publicationId = url.searchParams.get("publicationId") ?? "";
    const generation = Number(url.searchParams.get("publicationGeneration")),
      access = Number(url.searchParams.get("accessGeneration"));
    if (
      !/^[a-f0-9]{64}$/.test(handle) ||
      !publicationId ||
      !Number.isSafeInteger(generation) ||
      !Number.isSafeInteger(access)
    )
      return fail("Invalid publication snapshot.", 422, "table_cursor_invalid");
    const meta = this.meta();
    const eligible =
      await this.env.DB.prepare(`SELECT 1 FROM publications p JOIN publication_dependencies d ON d.publication_id=p.id AND d.generation=p.generation
      WHERE p.id=? AND p.generation=? AND p.access_generation=? AND p.active=1 AND p.needs_build=1 AND d.kind='page' AND d.target_id=?`)
        .bind(publicationId, generation, access, meta.pageId)
        .first();
    if (!eligible) return fail("Publication snapshot has retired.", 409, "publication_changed");
    let saved = this.rows<{ metadata: string }>("SELECT metadata FROM publication_snapshots WHERE id=?", handle)[0];
    if (!saved && url.searchParams.has("cursor"))
      return fail("The frozen table capture is unavailable. Restart this build.", 409, "publication_snapshot_missing");
    if (!saved) {
      await registerPublicationSnapshot(this.env, {
        handle,
        objectId: this.ctx.id.toString(),
        pageId: meta.pageId,
        publicationId,
        generation,
        accessGeneration: access,
        createdAt: Date.now(),
      });

      const taskIds = await publicTaskRowIds(this.env, meta.pageId);
      this.ctx.storage.transactionSync(() => {
        this.requireActive();
        const current = this.meta();
        if (!current.seeded || current.projectedRevision !== current.revision || current.repairIntent)
          fail("Table publication is catching up.", 503, "table_projection_pending");
        if (this.rows("SELECT 1 FROM publication_snapshots WHERE id=?", handle).length) return;
        const actor: TableActor = {
          pageId: current.pageId,
          workspaceId: current.workspaceId,
          userId: "public-publication",
          generation: current.generation,
          expiresAt: Date.now() + 1000,
        };
        const { columns, views, view, invalidView, filter } = this.queryInputs(url, actor);
        if (view?.ownerId || invalidView) fail("The public view is unavailable.", 404, "view_not_found");
        if (taskIds !== null) {
          filter.sql += ` AND r.id IN(SELECT value FROM json_each(?${filter.binds.length + 1}))`;
          filter.binds.push(JSON.stringify(taskIds));
        }
        const order =
          view?.sorts.map(
            (sort) => `${this.expression(sort.columnId)} ${sort.direction === "desc" ? "DESC" : "ASC"}`,
          ) ?? [];
        if (!order.length) order.push("r.position");
        order.push("r.id");
        // Materialize in SQLite, keeping JavaScript memory bounded to one output page.
        this.ctx.storage.sql.exec(
          `INSERT INTO publication_snapshot_rows(snapshot_id,ordinal,value)
          SELECT ?${filter.binds.length + 1},row_number() OVER(ORDER BY ${order.join(",")})-1,json_object(
            'id',r.id,'position',r.position,'revision',coalesce((SELECT revision FROM row_revisions WHERE id=r.id),?${filter.binds.length + 2}),
            'cells',json((SELECT json_group_object(column_id,json(value)) FROM cells WHERE row_id=r.id)),
            'cellRevisions',json((SELECT json_group_object(column_id,revision) FROM cells WHERE row_id=r.id)),
            'computedCells',json((SELECT json_group_object(column_id,json(value)) FROM computed WHERE row_id=r.id)),
            'detailPageId',r.detail_page_id,'createdAt',r.created_at,'createdBy',r.created_by,'editedAt',r.edited_at,'editedBy',r.edited_by)
          FROM rows r WHERE ${filter.sql}`,
          ...filter.binds,
          handle,
          current.revision,
        );
        const rowCount = this.rows<{ count: number }>(
          "SELECT count(*) count FROM publication_snapshot_rows WHERE snapshot_id=?",
          handle,
        )[0]!.count;
        const metadata = {
          protocolVersion: TABLE_PROTOCOL_VERSION,
          pageId: current.pageId,
          generation: current.generation,
          revision: current.revision,
          projectedRevision: current.projectedRevision,
          columns,
          views,
          view,
          invalidView: false,
          groupCounts: {},
          rowCount,
        };
        this.ctx.storage.sql.exec(
          "INSERT INTO publication_snapshots VALUES(?,?,?,?,?)",
          handle,
          publicationId,
          generation,
          Date.now(),
          JSON.stringify(metadata),
        );
      });
      saved = this.rows<{ metadata: string }>("SELECT metadata FROM publication_snapshots WHERE id=?", handle)[0]!;
    }
    const metadata = JSON.parse(saved.metadata) as Omit<TableQueryResult, "rows" | "nextCursor">;
    let offset = 0;
    const cursor = url.searchParams.get("cursor");
    if (cursor) {
      const decoded = unbase64(cursor) as { handle?: string; offset?: number };
      if (
        decoded.handle !== handle ||
        !Number.isSafeInteger(decoded.offset) ||
        decoded.offset! < 0 ||
        decoded.offset! > metadata.rowCount
      )
        return fail("Invalid publication cursor.", 422, "table_cursor_invalid");
      offset = decoded.offset!;
    }
    const rows = this.rows<{ value: string }>(
      "SELECT value FROM publication_snapshot_rows WHERE snapshot_id=? AND ordinal>=? ORDER BY ordinal LIMIT 100",
      handle,
      offset,
    ).map((row) => JSON.parse(row.value) as CollaborativeRow);
    for (const row of rows)
      for (const column of metadata.columns)
        if (metadataColumns.has(column.type))
          row.cells[column.id] =
            column.type === "created_time"
              ? new Date(row.createdAt).toISOString()
              : column.type === "last_edited_time"
                ? new Date(row.editedAt).toISOString()
                : column.type === "created_by"
                  ? row.createdBy
                  : row.editedBy;
    return {
      ...metadata,
      rows,
      nextCursor: offset + rows.length < metadata.rowCount ? base64({ handle, offset: offset + rows.length }) : null,
    };
  }
  private timelineDependencyRelationIds(): Set<string> {
    return new Set(
      this.rows<{ relation_id: string }>(
        "SELECT DISTINCT json_extract(value,'$.timeline.dependencyRelationId') relation_id FROM views WHERE relation_id IS NOT NULL",
      ).map((row) => row.relation_id),
    );
  }

  private dependencyGraph(relationId: string) {
    return new Map(
      this.rows<{ row_id: string; value: string }>(
        "SELECT rc.row_id,rc.value FROM relation_cells rc JOIN rows r ON r.id=rc.row_id WHERE rc.relation_id=?",
        relationId,
      ).map((row) => [row.row_id, JSON.parse(row.value) as string[]]),
    );
  }

  /** Apply and validate a timeline date edit or an Undo in the command transaction. */
  private reschedule(
    actor: TableActor,
    p: Record<string, unknown>,
    setCells: (rowId: string, values: Record<string, unknown>, expected?: Record<string, unknown>) => void,
    revision: number,
  ): Record<string, unknown> {
    const meta = this.meta();
    const view = this.view(p.viewId, actor);
    if (view.invalid || view.kind !== "timeline" || !view.columnId)
      return fail("Repair this view before rescheduling rows.");
    if (p.undo === undefined && p.expectedViewRevision !== view.revision)
      return fail(
        p.expectedViewRevision === undefined
          ? "Reload this tab to continue editing the timeline."
          : "The timeline changed. Review its current settings before trying again.",
        409,
        p.expectedViewRevision === undefined ? "timeline_reload_required" : "table_revision_conflict",
      );
    const settings: TimelineSettings = { ...DEFAULT_TIMELINE, ...view.timeline };
    const startId = view.columnId;
    const endId = settings.endColumnId;
    const dateColumns = endId ? [startId, endId] : [startId];
    const zone = settings.timeZone ?? "UTC";
    const startColumn = this.column(startId);
    const endColumn = endId ? this.column(endId) : null;
    if (startColumn.type !== "date" || (endColumn && endColumn.type !== "date"))
      return fail("Repair this view before rescheduling rows.");
    const zones = timelineDateZones(startColumn, endColumn);
    const dueId = actor.taskList && !actor.taskMutation ? taskColumns(meta.pageId).due : null;
    const dates = (input: unknown) => {
      if (
        !input ||
        typeof input !== "object" ||
        Array.isArray(input) ||
        !Object.keys(input).length ||
        Object.keys(input).some((columnId) => !dateColumns.includes(columnId))
      )
        return fail("Reschedule only this timeline's dates.");
      if (dueId && Object.hasOwn(input, dueId))
        return fail("Use the task editor to change task due dates.", 422, "task_service_required");
      return input as Record<string, unknown>;
    };
    const revisions = (input: unknown) => {
      if (!input || typeof input !== "object" || Array.isArray(input))
        return fail("Include both timeline date revisions.");
      const expected = input as Record<string, unknown>;
      if (dateColumns.some((columnId) => !Number.isSafeInteger(expected[columnId]) || Number(expected[columnId]) < 0))
        return fail("Reload the timeline before moving dates.", 409, "cell_revision_conflict");
      return expected;
    };
    const read = (rowId: string) => {
      const records = this.rows<{ column_id: string; value: string; revision: number }>(
        "SELECT column_id,value,revision FROM cells WHERE row_id=? AND column_id IN (?,?)",
        rowId,
        startId,
        endId,
      );
      return {
        cells: Object.fromEntries(records.map((cell) => [cell.column_id, JSON.parse(cell.value) as TableValue])),
        revisions: Object.fromEntries(records.map((cell) => [cell.column_id, cell.revision])),
      };
    };
    const days = (cells: Record<string, unknown>): TaskDates => ({
      start: cells[startId] ?? null,
      end: endId ? (cells[endId] ?? null) : null,
    });
    const rangeError = (cells: Record<string, unknown>): string | null => {
      const { start, end } = days(cells);
      try {
        validateTimelineRange(start, end, zone, zones);
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : "Choose valid timeline dates.";
      }
    };
    const matches = (expected: Record<string, unknown>, actual: Record<string, number>) =>
      dateColumns.every((columnId) => expected[columnId] === (actual[columnId] ?? 0));
    if (p.undo !== undefined) {
      if (p.expectedDateColumns === undefined)
        return fail("Reload this tab to continue editing the timeline.", 409, "timeline_reload_required");
      const axes = p.expectedDateColumns as { start?: string; end?: string | null } | null;
      if (axes?.start !== startId || axes.end !== endId)
        return fail("The timeline uses different date properties now.", 409, "table_revision_conflict");
      if (!Array.isArray(p.undo) || !p.undo.length || p.undo.length > DEPENDENCY_SHIFT_LIMIT + 1)
        return fail("Invalid undo.");
      let restored = 0,
        skipped = 0;
      for (const item of p.undo as unknown[]) {
        if (!item || typeof item !== "object") return fail("Invalid undo.");
        const entry = item as Record<string, unknown>;
        const rowId = id(entry.rowId);
        const values = dates(entry.values);
        const expected = revisions(entry.expectedCellRevisions);
        const current = read(rowId);
        if (
          !this.rows("SELECT id FROM rows WHERE id=?", rowId).length ||
          !matches(expected, current.revisions) ||
          rangeError({ ...current.cells, ...values })
        ) {
          skipped++;
          continue;
        }
        setCells(rowId, values, expected);
        restored++;
      }
      return { restored, skipped };
    }
    const rowId = id(p.rowId);
    this.row(rowId);
    const current = read(rowId);
    const values = dates(p.values);
    const expected = revisions(p.expectedCellRevisions);
    if (!matches(expected, current.revisions))
      return fail("The timeline dates changed. Reload before retrying.", 409, "cell_revision_conflict");
    const invalidRange = rangeError({ ...current.cells, ...values });
    if (invalidRange) return fail(invalidRange);

    const before = days(current.cells);
    const rescheduledDates = days({ ...current.cells, ...values });
    const blockerEndUnchanged =
      settings.dependencyShift === "keepGap" &&
      timelineInterval(before.start, before.end, zone, zones)?.end ===
        timelineInterval(rescheduledDates.start, rescheduledDates.end, zone, zones)?.end;
    const relationId = settings.dependencyRelationId;
    const shifts = new Map<string, Record<string, unknown>>();
    if (
      relationId &&
      settings.dependencyShift !== "none" &&
      !blockerEndUnchanged &&
      !dateColumns.includes(dueId ?? "") &&
      this.relations
        .definitions()
        .some((definition) => definition.id === relationId && definition.targetPageId === meta.pageId)
    ) {
      const blockedBy = this.dependencyGraph(relationId);
      try {
        const waiting = waitingOrder(rowId, blockedBy, DEPENDENCY_SHIFT_LIMIT);
        const needed = new Set([rowId, ...waiting, ...waiting.flatMap((target) => blockedBy.get(target) ?? [])]);
        const tasks = new Map(
          this.rows<{ id: string; start: string | null; end: string | null }>(
            "SELECT r.id,s.value start,e.value end FROM rows r LEFT JOIN cells s ON s.row_id=r.id AND s.column_id=? LEFT JOIN cells e ON e.row_id=r.id AND e.column_id=? WHERE r.id IN (SELECT value FROM json_each(?))",
            startId,
            endId,
            JSON.stringify([...needed]),
          ).map(
            (row) => [row.id, { start: JSON.parse(row.start ?? "null"), end: JSON.parse(row.end ?? "null") }] as const,
          ),
        );
        tasks.set(rowId, rescheduledDates);
        for (const [target, shift] of planDependencyShift({
          movedId: rowId,
          before,
          tasks,
          blockedBy,
          order: waiting,
          mode: settings.dependencyShift ?? "none",
          zones,
          timeZone: zone,
        }))
          shifts.set(target, {
            [startId]: shift.start,
            ...(endId && shift.end !== undefined ? { [endId]: shift.end } : {}),
          });
      } catch (error) {
        if (error instanceof DependencyLoopError) return fail(error.message, 422, error.code);
        if (error instanceof TableRequestError) throw error;
        return fail(error instanceof Error ? error.message : "These rows can't be rescheduled.");
      }
    }
    const write = (target: string, updates: Record<string, unknown>, previous: ReturnType<typeof read>) => {
      setCells(target, updates);
      const after = read(target);
      const keys = Object.keys(updates);
      return {
        rowId: target,
        before: Object.fromEntries(keys.map((columnId) => [columnId, previous.cells[columnId] ?? null])),
        after: Object.fromEntries(keys.map((columnId) => [columnId, after.cells[columnId] ?? null])),
        expectedCellRevisions: Object.fromEntries(
          dateColumns.map((columnId) => [columnId, after.revisions[columnId] ?? 0]),
        ),
      };
    };
    const changes = [write(rowId, values, current)];
    for (const [target, updates] of shifts) changes.push(write(target, updates, read(target)));
    return { rowId, revision, changes };
  }
  private queryInputs(url: URL, actor: TableActor) {
    const meta = this.meta(),
      columns = this.columns(),
      views = this.views(actor);
    const viewId = url.searchParams.get("viewId"),
      view = viewId ? this.view(viewId, actor) : null;
    const validDate = (columnId: string | null | undefined) =>
      columns.some((column) => column.id === columnId && column.type === "date");
    const invalidView = Boolean(
      view?.invalid ||
      (view?.kind === "timeline" &&
        (!validDate(view.columnId) || (view.timeline?.endColumnId && !validDate(view.timeline.endColumnId)))),
    );

    // Compilation validates references; execution belongs exclusively to query().
    const filter = this.filterSql(invalidView ? null : (view?.filters ?? null));
    let calendar: { month: string; zone: string; columnId: string } | null = null;
    if (url.searchParams.has("month") && view?.kind === "calendar" && view.columnId && !invalidView) {
      const month = url.searchParams.get("month")!;
      if (!/^\d{4}-\d{2}$/.test(month)) return fail("Invalid calendar month.");
      let zone: string;
      try {
        zone = validateCalendarZone(url.searchParams.get("timeZone") ?? "UTC");
      } catch {
        return fail("Choose a valid calendar display timezone.");
      }
      calendar = { month, zone, columnId: view.columnId };
    }
    let timeline: {
      start: number;
      end: number;
      zone: string;
      anchor: string;
      zones: TimelineZones;
      columnId: string;
      endColumnId: string | null;
    } | null = null;
    if (url.searchParams.has("anchor") && view?.kind === "timeline" && view.columnId && !invalidView) {
      const requested = url.searchParams.get("anchor");
      const settings = view.timeline ?? DEFAULT_TIMELINE;
      const zone = settings.timeZone ?? "UTC";
      const anchor = parseTimelineDay(requested === "today" ? calendarDay(new Date().toISOString(), zone) : requested);
      if (!anchor) return fail("Invalid timeline day.");
      timeline = {
        ...timelineInstantWindow(timelineWindow(anchor, settings.zoom), zone),
        anchor,
        zone,
        zones: timelineDateZones(
          columns.find((column) => column.id === view.columnId),
          columns.find((column) => column.id === settings.endColumnId),
        ),
        columnId: view.columnId,
        endColumnId: settings.endColumnId,
      };
    }
    const limit = Math.min(TABLE_PAGE_MAX, Math.max(1, Number(url.searchParams.get("limit") ?? 100)));
    if (!Number.isSafeInteger(limit)) return fail("Invalid page size.");
    return { meta, columns, views, viewId, view, invalidView, filter, calendar, timeline, limit };
  }
  private queryCoverage(url: URL, actor: TableActor): TableQueryCoverage {
    const { meta, columns, views, view, invalidView, timeline } = this.queryInputs(url, actor);
    return {
      protocolVersion: TABLE_PROTOCOL_VERSION,
      pageId: meta.pageId,
      generation: meta.generation,
      revision: meta.revision,
      projectedRevision: meta.projectedRevision,
      columns,
      views,
      view,
      invalidView,
      ...(timeline ? { timelineAnchor: timeline.anchor } : {}),
    };
  }
  private query(url: URL, actor: TableActor, publicTaskIds: string[] | null = null): TableQueryResult {
    const { meta, columns, views, viewId, view, invalidView, filter, calendar, timeline, limit } = this.queryInputs(
      url,
      actor,
    );
    if (publicTaskIds !== null) {
      filter.sql += " AND r.id IN (SELECT value FROM json_each(?))";
      filter.binds.push(JSON.stringify(publicTaskIds));
    }
    const q = url.searchParams.get("q")?.trim().slice(0, 200);
    if (q) {
      const matchedOptions = columns.flatMap((column) =>
        column.options
          .filter((option) => normalizeSearchValue(option.label).includes(normalizeSearchValue(q)))
          .map((option) => option.id),
      );
      filter.sql += ` AND EXISTS(SELECT 1 FROM cells search JOIN properties property ON property.id=search.column_id WHERE search.row_id=r.id AND
        CASE WHEN json_extract(property.value,'$.type') IN ('select','status','multi_select') THEN
          EXISTS(SELECT 1 FROM json_each(CASE WHEN json_type(search.value)='array' THEN search.value ELSE json_array(json_extract(search.value,'$')) END) selected WHERE selected.value IN (SELECT value FROM json_each(?)))
        ELSE instr(lower(search.value),lower(?))>0 END)`;
      filter.binds.push(JSON.stringify(matchedOptions), q);
    }
    if (url.searchParams.has("groupId") && view?.columnId) {
      filter.sql += ` AND ${this.expression(view.columnId)} IS ?`;
      filter.binds.push(url.searchParams.get("groupId") || null);
    }
    if (calendar) {
      const matching = this.rows<StoredRow>(`SELECT r.* FROM rows r WHERE ${filter.sql}`, ...filter.binds).filter(
        (row) => {
          const day = calendarDay(this.rowValue(row).cells[calendar.columnId], calendar.zone);
          return day ? day.startsWith(calendar.month) : url.searchParams.get("includeUnscheduled") === "true";
        },
      );
      filter.sql += " AND r.id IN (SELECT value FROM json_each(?))";
      filter.binds.push(JSON.stringify(matching.map((row) => row.id)));
    }
    const cursor = url.searchParams.get("cursor"),
      decoded = cursor
        ? (unbase64(cursor) as {
            revision: number;
            offset: number;
            viewId: string | null;
            query: string;
            timelineAnchor?: string;
          })
        : null;
    if (
      decoded &&
      (decoded.revision !== meta.revision ||
        decoded.viewId !== viewId ||
        decoded.timelineAnchor !== timeline?.anchor ||
        decoded.query !== JSON.stringify([...url.searchParams].filter(([key]) => key !== "cursor")))
    )
      return fail("The table changed. Restart pagination.", 409, "table_cursor_stale");
    const offset = decoded?.offset ?? 0;
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > TABLE_MAX_ROWS) return fail("Invalid cursor.");
    if (timeline) {
      const includeUnscheduled = url.searchParams.get("includeUnscheduled") === "true";
      const matching = this.rows<{ id: string; start: string | null; end: string | null }>(
        `WITH candidates AS (SELECT r.id FROM rows r WHERE ${filter.sql})
         SELECT r.id,s.value start,e.value end FROM candidates r
         LEFT JOIN cells s ON s.row_id=r.id AND s.column_id=?
         LEFT JOIN cells e ON e.row_id=r.id AND e.column_id=?`,
        ...filter.binds,
        timeline.columnId,
        timeline.endColumnId,
      ).filter((row) => {
        const bar = timelineInterval(
          JSON.parse(row.start ?? "null"),
          JSON.parse(row.end ?? "null"),
          timeline.zone,
          timeline.zones,
        );
        return bar ? overlapsWindow(bar, timeline) : includeUnscheduled;
      });
      filter.sql += " AND r.id IN (SELECT value FROM json_each(?))";
      filter.binds.push(JSON.stringify(matching.map((row) => row.id)));
    }
    const count = this.rows<{ count: number }>(
      `SELECT count(*) count FROM rows r WHERE ${filter.sql}`,
      ...filter.binds,
    )[0]!.count;
    const order =
      view && !invalidView
        ? view.sorts.map((sort) => `${this.expression(sort.columnId)} ${sort.direction === "desc" ? "DESC" : "ASC"}`)
        : [];
    if (!order.length) order.push("r.position");
    order.push("r.id");
    const rows = this.rows<StoredRow>(
      `SELECT r.* FROM rows r WHERE ${filter.sql} ORDER BY ${order.join(",")} LIMIT ? OFFSET ?`,
      ...filter.binds,
      limit,
      offset,
    );
    const groupCounts: Record<string, number> = {};
    if (view?.kind === "board" && view.columnId && !invalidView)
      for (const group of this.rows<{ key: string | null; count: number }>(
        `SELECT ${this.expression(view.columnId)} key,count(*) count FROM rows r WHERE ${filter.sql} GROUP BY key`,
        ...filter.binds,
      ))
        groupCounts[group.key ?? ""] = group.count;
    const calculations: Record<string, CalculationResult> = {};
    for (const [columnId, kind] of Object.entries(invalidView ? {} : (view?.calculations ?? {}))) {
      const property = this.column(columnId);
      const inputs = metadataColumns.has(property.type)
        ? this.rows<{ value: string | number | null }>(
            `SELECT ${this.expression(columnId)} value FROM rows r WHERE ${filter.sql}`,
            ...filter.binds,
          ).map(({ value }) => (typeof value === "number" ? new Date(value).toISOString() : value))
        : this.rows<{ value: string | null }>(
            `WITH candidates AS (SELECT r.id FROM rows r WHERE ${filter.sql})
             SELECT c.value FROM candidates r LEFT JOIN ${property.type === "formula" ? "computed" : "cells"} c
             ON c.row_id=r.id AND c.column_id=?`,
            ...filter.binds,
            columnId,
          ).map(({ value }) => {
            const cell = JSON.parse(value ?? "null") as TableValue | ComputedValue;
            return property.type === "formula" ? (cell as ComputedValue | null)?.value : cell;
          });
      calculations[columnId] = calculateColumn(kind, inputs);
    }
    return {
      relations: this.relations.snapshot(rows.map((row) => row.id)),
      calculations,
      protocolVersion: TABLE_PROTOCOL_VERSION,
      pageId: meta.pageId,
      generation: meta.generation,
      revision: meta.revision,
      projectedRevision: meta.projectedRevision,
      columns,
      views,
      view,
      rows: rows.map((row) => this.rowValue(row)),
      rowCount: count,
      groupCounts,
      nextCursor:
        offset + rows.length < count
          ? base64({
              revision: meta.revision,
              offset: offset + rows.length,
              viewId,
              ...(timeline ? { timelineAnchor: timeline.anchor } : {}),
              query: JSON.stringify([...url.searchParams].filter(([key]) => key !== "cursor")),
            })
          : null,
      invalidView,
      ...(timeline ? { timelineAnchor: timeline.anchor } : {}),
    };
  }
  private async verification() {
    const meta = this.meta();
    const views = this.rows<{ value: string }>("SELECT value FROM views ORDER BY id").map(
      (view) => JSON.parse(view.value) as TableView,
    );
    const people = this.rows<{ id: string; name: string }>("SELECT * FROM people ORDER BY id");
    let hash = await sha256Hex(canonicalJson({ columns: this.columns(), views, people }));
    for (const row of this.rows<StoredRow>("SELECT * FROM rows ORDER BY id")) {
      const { computedCells: _computed, ...value } = this.rowValue(row);
      for (const column of this.columns()) if (metadataColumns.has(column.type)) delete value.cells[column.id];
      hash = await sha256Hex(`${hash}:${canonicalJson(value)}`);
    }
    return {
      pageId: meta.pageId,
      generation: meta.generation,
      revision: meta.revision,
      projectedRevision: meta.projectedRevision,
      hash,
      rowCount: this.rows<{ count: number }>("SELECT count(*) count FROM rows")[0]!.count,
    };
  }
  private projectionGuard(repairRevision?: number, verified?: RepairWatermark) {
    const meta = this.meta();
    const comparison = verified ? "=" : "<=";
    const authority =
      repairRevision === undefined
        ? "SELECT 1 FROM table_authority WHERE page_id=? AND generation=?"
        : `SELECT 1 FROM table_authority a JOIN table_state s ON s.page_id=a.page_id
          WHERE a.page_id=? AND a.generation=? AND a.state='repairing'
            AND a.projected_revision${comparison}? AND s.revision${comparison}?`;
    return this.env.DB.prepare(
      `INSERT OR REPLACE INTO table_publication_guards(page_id,ok) SELECT ?,CASE WHEN EXISTS(${authority}) AND NOT ${acceptedPageDeletionSql("?", "?")} THEN 1 ELSE 0 END`,
    ).bind(
      meta.pageId,
      meta.pageId,
      meta.generation,
      ...(repairRevision === undefined
        ? []
        : [verified?.projected_revision ?? repairRevision, verified?.table_revision ?? repairRevision]),
      meta.pageId,
      meta.workspaceId,
    );
  }
  private async classifyProjectionFailure(
    error: unknown,
    repairRevision?: number,
    verified?: RepairWatermark,
  ): Promise<never> {
    this.requireActive();
    const constraint = projectionConstraint(error);
    if (constraint === "table_publication_conflict") {
      const meta = this.meta();
      const deletion = await this.env.DB.prepare(`SELECT 1 WHERE ${acceptedPageDeletionSql("?", "?")}`)
        .bind(meta.pageId, meta.workspaceId)
        .first();
      if (deletion) fail("Permanent deletion has been accepted for this table.", 409, "deletion_pending");
      if (repairRevision !== undefined) {
        const registry = await this.readRepairRegistry(meta.pageId, meta.generation, repairRevision);
        if (registry.state !== "repairing") fail("Repair fence changed.", 409, "table_repair_fence_changed");
        if (verified) {
          if (repairWatermarkBehind(registry, verified))
            fail(REPAIR_PROGRESS_UNCONFIRMED, 503, "table_projection_blocked");
          if (
            registry.projected_revision !== verified.projected_revision ||
            registry.table_revision !== verified.table_revision
          )
            fail("Repair fence changed.", 409, "table_repair_fence_changed");
        }
      }
      const registry = await this.env.DB.prepare("SELECT generation FROM table_authority WHERE page_id=?")
        .bind(meta.pageId)
        .first<{ generation: number }>();
      if (registry?.generation !== meta.generation)
        fail("Projection generation changed.", 409, "table_generation_conflict");
      fail("Projection publication ownership changed.", 409, "table_publication_conflict");
    }
    if (constraint === "missing_parent")
      fail("Projection prerequisite is missing.", 503, "table_projection_missing_parent");
    if (constraint === "ownership") fail("Projection ownership changed.", 503, "table_projection_ownership_conflict");
    throw error;
  }
  private async authorizeDeletion(
    body: { jobId: string; pageId: string; workspaceId?: string; generation?: number | null },
    stage: "stop" | "purge",
  ) {
    id(body.jobId);
    id(body.pageId);
    if (this.ctx.id.name !== body.pageId) fail("Deletion target names another authority.", 403, "table_forbidden");
    const job = await this.env.DB.prepare("SELECT workspace_id,phase FROM deletion_jobs WHERE id=?")
      .bind(body.jobId)
      .first<{ workspace_id: string; phase: string }>();
    if (
      !job ||
      (stage === "stop" ? !["rows", "cleanup"].includes(job.phase) : job.phase !== "cleanup") ||
      (body.workspaceId !== undefined && body.workspaceId !== job.workspace_id)
    )
      fail("Deletion job is unavailable.", 403, "table_forbidden");
    const targets = (
      await this.env.DB.prepare("SELECT target,completed_at FROM deletion_targets WHERE job_id=? AND kind='table_do'")
        .bind(body.jobId)
        .all<{ target: string; completed_at: number | null }>()
    ).results;
    const matches = (target: { target: string; completed_at: number | null }, selectedStage: "stop" | "purge") => {
      try {
        const parsed = JSON.parse(target.target);
        return (
          parsed.version === 1 &&
          parsed.pageId === body.pageId &&
          parsed.workspaceId === job.workspace_id &&
          parsed.generation === body.generation &&
          parsed.stage === selectedStage
        );
      } catch {
        return false;
      }
    };
    const tuple = targets.find((target) => matches(target, stage));
    const legacy =
      stage === "purge" && body.generation === undefined && targets.some((target) => target.target === body.pageId);
    if (!tuple && !legacy) fail("Deletion target is unavailable.", 403, "table_forbidden");
    const page = await this.env.DB.prepare(
      "SELECT p.workspace_id,p.kind,p.archived_at,p.archive_operation_id,locked.archived_at locked_at,locked.archive_operation_id locked_operation FROM deletion_job_pages locked JOIN pages p ON p.id=locked.page_id WHERE locked.job_id=? AND locked.page_id=?",
    )
      .bind(body.jobId, body.pageId)
      .first<{
        workspace_id: string;
        kind: string;
        archived_at: number | null;
        archive_operation_id: string | null;
        locked_at: number;
        locked_operation: string | null;
      }>();
    const registry = await this.env.DB.prepare("SELECT generation,state FROM table_authority WHERE page_id=?")
      .bind(body.pageId)
      .first<{ generation: number; state: string }>();
    if (job.phase === "rows") {
      if (
        !page ||
        page.workspace_id !== job.workspace_id ||
        page.kind !== "table" ||
        page.archived_at === null ||
        page.archived_at !== page.locked_at ||
        page.archive_operation_id !== page.locked_operation
      )
        fail("Deletion table ownership changed.", 403, "table_forbidden");
      if ((registry?.generation ?? null) !== body.generation)
        fail("Deletion generation changed.", 409, "table_generation_conflict");
    } else {
      if (registry || (await this.env.DB.prepare("SELECT id FROM pages WHERE id=?").bind(body.pageId).first()))
        fail("Deletion table identity is still live.", 409, "table_generation_conflict");
      if (
        !(await this.env.DB.prepare("SELECT page_id FROM deletion_job_pages WHERE job_id=? AND page_id=?")
          .bind(body.jobId, body.pageId)
          .first())
      )
        fail("Deletion identity is not reserved.", 403, "table_forbidden");
      if (!legacy && !targets.some((target) => matches(target, "stop") && target.completed_at !== null))
        fail("Deletion stop is incomplete.", 409, "deletion_pending");
    }
    const canonical = this.rows<{ value: string }>("SELECT value FROM meta WHERE id=1")[0];
    if (canonical) {
      const meta = JSON.parse(canonical.value) as Meta;
      if (
        meta.pageId !== body.pageId ||
        meta.workspaceId !== job.workspace_id ||
        (!legacy && meta.generation !== body.generation)
      )
        fail("Deletion canonical ownership changed.", 409, "table_generation_conflict");
    }
    if (
      this.deletionIntent &&
      (this.deletionIntent.jobId !== body.jobId ||
        this.deletionIntent.pageId !== body.pageId ||
        this.deletionIntent.workspaceId !== job.workspace_id ||
        (!legacy && this.deletionIntent.generation !== body.generation))
    )
      fail("Another deletion owns this table.", 403, "table_forbidden");
    return {
      job,
      registry,
      legacy,
      generation: body.generation ?? (canonical ? (JSON.parse(canonical.value) as Meta).generation : null),
    };
  }
  /** Capture linked identities without exporting cells or evaluating formulas. */
  private async deletionEvidence(request: Request) {
    if (request.method !== "GET") fail("Use GET.", 405);
    const url = new URL(request.url),
      jobId = id(url.searchParams.get("deletionJob")),
      target = url.searchParams.get("stopTarget"),
      generationText = url.searchParams.get("generation"),
      generation = generationText === "null" ? null : Number(generationText);
    if (
      !target ||
      generationText === null ||
      (generation !== null && (!Number.isSafeInteger(generation) || generation < 1))
    )
      fail("Deletion evidence target is invalid.", 403, "table_forbidden");
    const authorize = async () => {
      const captured = await this.env.DB.prepare(`SELECT job.workspace_id,job.phase,locked.page_id,
        page.workspace_id page_workspace,page.kind,page.archived_at,page.archive_operation_id,
        locked.archived_at locked_at,locked.archive_operation_id locked_operation,authority.generation
        FROM deletion_jobs job JOIN deletion_targets target ON target.job_id=job.id
        JOIN deletion_job_pages locked ON locked.job_id=job.id AND locked.page_id=?
        LEFT JOIN pages page ON page.id=locked.page_id LEFT JOIN table_authority authority ON authority.page_id=locked.page_id
        WHERE job.id=? AND job.phase IN ('staging','rows','cleanup') AND target.kind='table_do' AND target.target=?
          AND json_valid(target.target) AND json_extract(target.target,'$.version')=1
          AND json_extract(target.target,'$.stage')='stop' AND json_extract(target.target,'$.pageId')=locked.page_id
          AND json_extract(target.target,'$.workspaceId')=job.workspace_id AND json_extract(target.target,'$.generation') IS ?`)
        .bind(this.ctx.id.name, jobId, target, generation)
        .first<{
          workspace_id: string;
          phase: string;
          page_id: string;
          page_workspace: string | null;
          kind: string | null;
          archived_at: number | null;
          archive_operation_id: string | null;
          locked_at: number;
          locked_operation: string | null;
          generation: number | null;
        }>();
      if (!captured) fail("Deletion evidence target is unavailable.", 403, "table_forbidden");
      if (captured.phase === "cleanup") {
        if (captured.kind !== null || captured.generation !== null)
          fail("Deletion table identity is still live.", 409, "table_generation_conflict");
        const stopped = await this.env.DB.prepare(
          "SELECT 1 FROM deletion_targets WHERE job_id=? AND kind='table_do' AND target=? AND completed_at IS NOT NULL",
        )
          .bind(jobId, target)
          .first();
        if (!stopped) fail("Deletion stop is incomplete.", 409, "deletion_pending");
      } else if (captured.generation !== generation) {
        fail("Deletion evidence generation changed.", 409, "table_generation_conflict");
      } else if (
        captured.page_workspace !== captured.workspace_id ||
        captured.kind !== "table" ||
        captured.archived_at === null ||
        captured.archived_at !== captured.locked_at ||
        captured.archive_operation_id !== captured.locked_operation
      )
        fail("Deletion evidence ownership changed.", 403, "table_forbidden");
      if (this.deletionIntent) {
        if (
          captured.phase === "staging" ||
          this.deletionIntent.jobId !== jobId ||
          this.deletionIntent.pageId !== captured.page_id ||
          this.deletionIntent.workspaceId !== captured.workspace_id ||
          this.deletionIntent.generation !== generation
        )
          fail("Another deletion owns this table.", 403, "table_forbidden");
        if (this.deletionIntent.purged) fail("This table was permanently deleted.", 410, "table_purged");
      }
      const meta = this.meta();
      if (
        meta.pageId !== captured.page_id ||
        meta.workspaceId !== captured.workspace_id ||
        meta.generation !== generation
      )
        fail("Deletion evidence generation changed.", 409, "table_generation_conflict");
      return meta;
    };
    let meta = await authorize();
    if (this.deletionIntent && !this.deletionIntent.stopped) {
      await Promise.allSettled(
        [this.projecting, this.repairWork, this.snapshotWork].filter((work): work is Promise<unknown> => work !== null),
      );
      meta = await authorize();
    }
    const after = url.searchParams.has("after") ? id(url.searchParams.get("after"), "Row cursor") : "";
    if (url.searchParams.has("revision") && Number(url.searchParams.get("revision")) !== meta.revision)
      fail("The table changed while its snapshot was captured. Retry.", 409, "table_snapshot_changed");
    const linked = this.rows<{ id: string; detail_page_id: string }>(
      "SELECT id,detail_page_id FROM rows WHERE detail_page_id IS NOT NULL AND id>? ORDER BY id LIMIT 1001",
      after,
    );
    const result = {
      pageId: meta.pageId,
      workspaceId: meta.workspaceId,
      generation: meta.generation,
      revision: meta.revision,
      rows: [] as Array<{ id: string; detailPageId: string }>,
      nextCursor: null as string | null,
    };
    const encoder = new TextEncoder();
    let bytes = encoder.encode(JSON.stringify(result)).byteLength;
    for (const row of linked.slice(0, 1000)) {
      const value = { id: row.id, detailPageId: row.detail_page_id },
        size = encoder.encode(JSON.stringify(value)).byteLength + 1;
      // Include the encoded cursor and framing in the response limit.
      if (bytes + size + 2000 > PROJECTION_MAX_BYTES) break;
      result.rows.push(value);
      bytes += size;
    }
    if (linked.length > result.rows.length) {
      if (!result.rows.length)
        fail("Deletion evidence row exceeds its response limit.", 503, "table_projection_blocked");
      result.nextCursor = result.rows.at(-1)!.id;
    }
    return result;
  }
  /** A durable purge tombstone proves a dependent row's captured generation was removed. */
  private async purgedRowProof(request: Request) {
    if (request.method !== "POST") fail("Use POST.", 405);
    const body = await request.json<{
      jobId: string;
      pageId: string;
      workspaceId: string;
      generation: number;
      rowId: string;
      detailPageId: string;
      target: string;
      leaseUntil: number;
    }>();
    for (const value of [body.jobId, body.pageId, body.workspaceId, body.rowId, body.detailPageId]) id(value);
    if (
      body.pageId !== this.ctx.id.name ||
      !Number.isSafeInteger(body.generation) ||
      body.generation < 1 ||
      !Number.isSafeInteger(body.leaseUntil) ||
      typeof body.target !== "string"
    )
      fail("Deletion proof target is invalid.", 403, "table_forbidden");
    const tombstone = this.deletionIntent;
    if (!tombstone?.purged || tombstone.generation === null)
      fail("The original table purge cannot be verified.", 503, "table_deletion_proof_unavailable");
    if (
      tombstone.pageId !== body.pageId ||
      tombstone.workspaceId !== body.workspaceId ||
      tombstone.generation !== body.generation
    )
      fail("Deletion proof generation changed.", 409, "table_generation_conflict");
    const owned = await deletionCheckpointStatement(this.env, {
      jobId: body.jobId,
      leaseUntil: body.leaseUntil,
      phase: "rows",
      tableId: body.pageId,
      workspaceId: body.workspaceId,
      generation: body.generation,
      rowId: body.rowId,
      detailPageId: body.detailPageId,
      target: body.target,
    }).first<DeletionCheckpointSnapshot>();
    if (
      !owned ||
      !owned.exact_pending ||
      owned.archived_at === null ||
      owned.table_present ||
      owned.row_present ||
      owned.link_present ||
      owned.ownership_changed ||
      owned.generation_changed ||
      !owned.phase_matches ||
      !owned.lease_matches
    ) {
      const failure = deletionCheckpointFailure(owned!, "Deletion proof ownership changed.", body.pageId);
      if (failure instanceof DeletionLeaseLostError)
        fail("Deletion proof checkpoint changed.", 409, "deletion_pending");
      throw failure;
    }
    return {
      purged: true,
      pageId: body.pageId,
      workspaceId: body.workspaceId,
      generation: body.generation,
      purgeJobId: tombstone.jobId,
      archivedAt: owned.archived_at,
      archiveOperationId: owned.archive_operation_id,
    };
  }
  private async stopForDeletion(request: Request) {
    if (request.method !== "POST") fail("Use POST.", 405);
    const body = await request.json<{
      jobId: string;
      pageId: string;
      workspaceId: string;
      generation: number | null;
    }>();
    const proof = await this.authorizeDeletion(body, "stop");
    this.deletionIntent ??= {
      jobId: body.jobId,
      pageId: body.pageId,
      workspaceId: proof.job.workspace_id,
      generation: body.generation,
      stopped: false,
      purged: false,
    };
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES(2,?)", JSON.stringify(this.deletionIntent));
    await this.clearWorkAlarm();
    await Promise.allSettled(
      [this.projecting, this.repairWork, this.snapshotWork].filter((work): work is Promise<unknown> => work !== null),
    );
    await this.authorizeDeletion(body, "stop");
    this.deletionIntent.stopped = true;
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES(2,?)", JSON.stringify(this.deletionIntent));
    await this.clearWorkAlarm();
    return { ok: true, stopped: true, generation: body.generation };
  }
  private async purgeForDeletion(request: Request) {
    if (request.method !== "POST") fail("Use POST.", 405);
    const body = await request.json<{
      jobId: string;
      pageId: string;
      workspaceId?: string;
      generation?: number | null;
    }>();
    const proof = await this.authorizeDeletion(body, "purge");
    if (!proof.legacy && !this.deletionIntent?.stopped) fail("Deletion stop is incomplete.", 409, "deletion_pending");
    this.deletionIntent ??= {
      jobId: body.jobId,
      pageId: body.pageId,
      workspaceId: proof.job.workspace_id,
      generation: proof.generation,
      stopped: true,
      purged: false,
    };
    this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES(2,?)", JSON.stringify(this.deletionIntent));
    await Promise.allSettled(
      [this.projecting, this.repairWork, this.snapshotWork].filter((work): work is Promise<unknown> => work !== null),
    );
    await this.authorizeDeletion(body, "purge");
    await this.clearWorkAlarm();
    for (const socket of this.ctx.getWebSockets()) socket.close(1008, "Table permanently deleted.");
    this.ctx.storage.transactionSync(() => {
      this.deletionIntent!.purged = true;
      for (const table of [
        "publication_snapshot_rows",
        "publication_snapshots",
        "relation_stats",
        "relation_cells",
        "relation_definitions",
        "properties",
        "rows",
        "row_revisions",
        "cells",
        "views",
        "people",
        "conversions",
        "converted_cells",
        "receipts",
        "computed",
        "staged_computed",
        "events",
        "projection_steps",
      ])
        this.ctx.storage.sql.exec(`DELETE FROM ${table}`);
      this.ctx.storage.sql.exec("DELETE FROM meta WHERE id=1");
      this.ctx.storage.sql.exec("INSERT OR REPLACE INTO meta VALUES(2,?)", JSON.stringify(this.deletionIntent));
    });
    this.purged = true;
    return {
      ok: true,
      purged: true,
      jobId: this.deletionIntent.jobId,
      pageId: this.deletionIntent.pageId,
      workspaceId: this.deletionIntent.workspaceId,
      generation: this.deletionIntent.generation,
    };
  }
  private async applyProjection(
    statements: ProjectionStatement[],
    revision: number,
    advance = true,
    repairRevision?: number,
  ) {
    this.requireActive();
    const meta = this.meta();
    const nextRevision = (column: string) => (repairRevision === undefined ? "?" : `max(${column},?)`);
    try {
      const results = await this.env.DB.batch([
        this.projectionGuard(repairRevision),
        this.env.DB.prepare("INSERT OR REPLACE INTO table_projection_context VALUES(?,?)").bind(
          meta.pageId,
          meta.generation,
        ),
        ...compactProjection(statements).map((statement) =>
          this.env.DB.prepare(statement.sql).bind(...statement.binds),
        ),
        ...(advance
          ? [
              this.env.DB.prepare(`UPDATE table_state SET revision=${nextRevision("revision")} WHERE page_id=?`).bind(
                revision,
                meta.pageId,
              ),
              this.env.DB.prepare(
                `UPDATE table_authority SET projected_revision=${nextRevision("projected_revision")} WHERE page_id=? AND generation=?`,
              ).bind(revision, meta.pageId, meta.generation),
            ]
          : []),
        this.env.DB.prepare("DELETE FROM table_publication_guards WHERE page_id=?").bind(meta.pageId),
        this.env.DB.prepare("DELETE FROM table_projection_context WHERE page_id=?").bind(meta.pageId),
        this.env.DB.prepare(OUTDATED_SLACK_TABLE_SQL).bind(meta.pageId),
      ]);
      // The new revision made a table posted in Slack out of date. Nothing else may happen here to send it.
      if (results.at(-1)!.results.length) this.ctx.waitUntil(this.sweepOutbox());
    } catch (error) {
      await this.classifyProjectionFailure(error, repairRevision);
    }
    this.requireActive();
  }
  private async sweepOutbox() {
    try {
      await this.env.DELIVERY_QUEUE.send({ sweep: true });
    } catch (error) {
      // The scheduled sweep picks the work up later.
      logger.warn("table.outbox_sweep.enqueue_failed", "tables", "Could not request an outbox sweep.", {}, error);
    }
  }
  /** Guard recovery upserts and their foreign keys inside the same D1 transaction. */
  private async applyOwnedProjection(
    statements: ProjectionStatement[],
    revision: number,
    advance = false,
    cancellable = false,
    repairRevision?: number,
  ) {
    const pageId = this.meta().pageId,
      references = new Map<string, Map<string, (string | number | null)[]>>();
    const remember = (table: string, values: (string | number | null)[]) => {
      if (!references.has(table)) references.set(table, new Map());
      references.get(table)!.set(JSON.stringify(values), values);
    };
    const guarded = statements.map((statement) => {
      const records = insertRecords(statement);
      for (const record of records) {
        if (["table_columns", "table_rows"].includes(record.table))
          remember(record.table, [recordValue(record, "id")!]);
        if (record.columns.includes("row_id")) remember("table_rows", [recordValue(record, "row_id")!]);
        if (record.columns.includes("column_id")) remember("table_columns", [recordValue(record, "column_id")!]);
        if (record.table === "table_select_options")
          remember("table_select_options", [recordValue(record, "id")!, recordValue(record, "column_id")!]);
        if (record.table === "table_cells" && recordValue(record, "select_value"))
          remember("table_select_options", [recordValue(record, "select_value")!, recordValue(record, "column_id")!]);
      }
      const table = records[0]?.table;
      if (table === "table_rows" || table === "table_columns")
        return { ...statement, sql: `${statement.sql} WHERE ${table}.page_id=excluded.page_id` };
      if (table === "table_select_options")
        return { ...statement, sql: `${statement.sql} WHERE table_select_options.column_id=excluded.column_id` };
      return statement;
    });
    for (const [table, values] of references) {
      const condition =
        table === "table_select_options"
          ? "EXISTS(SELECT 1 FROM table_select_options o JOIN table_columns c ON c.id=o.column_id WHERE o.id=json_extract(value,'$[0]') AND o.column_id=json_extract(value,'$[1]') AND c.page_id=?)"
          : `EXISTS(SELECT 1 FROM ${table} WHERE id=json_extract(value,'$[0]') AND page_id=?)`;
      const kind = table === "table_rows" ? "row" : table === "table_columns" ? "column" : "option";
      const tuples = [...values.values()];
      for (let offset = 0; offset < tuples.length; offset += REPAIR_ENTITY_LIMIT)
        guarded.push({
          sql: `INSERT OR REPLACE INTO table_publication_guards(page_id,ok) SELECT ?,CASE WHEN NOT EXISTS(SELECT 1 FROM json_each(?) WHERE NOT (${condition}) OR EXISTS(SELECT 1 FROM table_id_claims WHERE kind='${kind}' AND id=json_extract(value,'$[0]') AND page_id<>?)) THEN 1 ELSE 0 END`,
          binds: [pageId, JSON.stringify(tuples.slice(offset, offset + REPAIR_ENTITY_LIMIT)), pageId, pageId],
        });
    }
    guarded.push({ sql: "DELETE FROM table_publication_guards WHERE page_id=?", binds: [pageId] });
    try {
      await this.applyProjection(guarded, revision, advance, repairRevision);
    } catch (error) {
      if (
        ["table_publication_conflict", "table_projection_ownership_conflict"].includes(
          (error as { code?: string }).code ?? "",
        )
      ) {
        if (cancellable)
          fail(
            "table_publication_conflict: Projection ownership changed during publication.",
            409,
            "table_publication_conflict",
          );
        fail("Projection ownership changed during recovery.", 503, "table_projection_blocked");
      }
      throw error;
    }
  }
  private normalizeEventProjection(event: { revision: number; value: string; next_step: number }) {
    if (JSON.parse(event.value)?.projectionFormat === 2) return;
    const remaining = this.rows<{ value: string }>(
      "SELECT value FROM projection_steps WHERE revision=? AND position>=? ORDER BY position",
      event.revision,
      event.next_step,
    ).flatMap((step) => {
      const statements = JSON.parse(step.value) as ProjectionStatement[];
      if (
        !Array.isArray(statements) ||
        statements.some((statement) => typeof statement.sql !== "string" || !Array.isArray(statement.binds))
      )
        return fail("Invalid persisted projection artifact.", 503, "table_projection_invalid");
      return statements;
    });
    const steps = projectionBatches(compactProjection(normalizeLegacyProjection(remaining)));
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "DELETE FROM projection_steps WHERE revision=? AND position>=?",
        event.revision,
        event.next_step,
      );
      for (const [position, statements] of steps.entries())
        this.ctx.storage.sql.exec(
          "INSERT INTO projection_steps VALUES(?,?,?)",
          event.revision,
          event.next_step + position,
          JSON.stringify(statements),
        );
      this.ctx.storage.sql.exec(
        "UPDATE events SET value=? WHERE revision=?",
        JSON.stringify({ ...JSON.parse(event.value), projectionFormat: 2 }),
        event.revision,
      );
    });
  }
  private pruneCompletedProjection() {
    const projected = this.meta().projectedRevision;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        "DELETE FROM projection_steps WHERE rowid IN (SELECT rowid FROM projection_steps WHERE revision<=? LIMIT 500)",
        projected,
      );
      this.ctx.storage.sql.exec(
        // nosemgrep: offset-page-without-unique-order -- revision is the events table's integer primary key
        "DELETE FROM events WHERE revision IN (SELECT revision FROM events WHERE revision<=? ORDER BY revision DESC LIMIT 500 OFFSET 100)",
        projected,
      );
    });
    return (
      this.rows("SELECT 1 FROM projection_steps WHERE revision<=? LIMIT 1", projected).length > 0 ||
      // nosemgrep: offset-page-without-unique-order -- revision is the events table's integer primary key
      this.rows("SELECT 1 FROM events WHERE revision<=? ORDER BY revision DESC LIMIT 1 OFFSET 100", projected).length >
        0
    );
  }
  private eventPrerequisites(event: PendingEvent): Prerequisite[] {
    const marker = prerequisiteJson(event.value);
    if (marker.prerequisiteFormat === undefined) return [];
    if (
      marker.prerequisiteFormat !== 1 ||
      !Number.isSafeInteger(marker.prerequisiteChunks) ||
      marker.prerequisiteChunks < 0
    )
      return fail("Invalid prerequisite marker.", 503, "table_projection_blocked");
    const chunks = this.rows<{ position: number; value: string }>(
      "SELECT position,value FROM projection_steps WHERE revision=? AND position<0 ORDER BY position DESC",
      event.revision,
    );
    if (chunks.length !== marker.prerequisiteChunks)
      return fail("Missing prerequisite chunk.", 503, "table_projection_blocked");
    const records: Prerequisite[] = [];
    let fragmented = "",
      nextPart = 0,
      expectedParts = 0,
      entry = -1;
    for (const [index, chunk] of chunks.entries()) {
      if (chunk.position !== -index - 1 || new TextEncoder().encode(chunk.value).byteLength > PROJECTION_MAX_BYTES)
        return fail("Invalid prerequisite chunk.", 503, "table_projection_blocked");
      const packet = prerequisiteJson(chunk.value);
      if (Array.isArray(packet.records)) {
        if (nextPart) return fail("Incomplete prerequisite entry.", 503, "table_projection_blocked");
        records.push(...packet.records);
      } else {
        if (
          typeof packet.data !== "string" ||
          packet.part !== nextPart ||
          !Number.isSafeInteger(packet.parts) ||
          packet.parts < 1 ||
          packet.part >= packet.parts ||
          (nextPart > 0 && packet.parts !== expectedParts) ||
          packet.entry !== (nextPart ? entry : records.length)
        )
          return fail("Invalid prerequisite fragment.", 503, "table_projection_blocked");
        entry = packet.entry;
        expectedParts = packet.parts;
        fragmented += packet.data;
        nextPart++;
        if (nextPart === packet.parts) {
          records.push(prerequisiteJson(fragmented));
          fragmented = "";
          nextPart = 0;
          expectedParts = 0;
        }
      }
    }
    if (nextPart) return fail("Incomplete prerequisite entry.", 503, "table_projection_blocked");
    for (const record of records) {
      if (!record || typeof record !== "object") fail("Invalid prerequisite record.", 503, "table_projection_blocked");
      const template = PROJECTION_INSERT_SQL[record.table as keyof typeof PROJECTION_INSERT_SQL];
      if (
        !template ||
        !["table_columns", "table_select_options", "table_rows", "table_row_pages"].includes(record.table) ||
        !Array.isArray(record.columns) ||
        !Array.isArray(record.binds) ||
        insertRecords({ sql: template, binds: record.binds })[0]?.columns.join(",") !== record.columns.join(",")
      )
        return fail("Invalid prerequisite record.", 503, "table_projection_blocked");
      if (!validProjectionRecord(record)) return fail("Invalid prerequisite bind.", 503, "table_projection_blocked");
    }
    return records;
  }
  private async recoverProjectionParents(
    event: PendingEvent,
    statements: ProjectionStatement[],
    repairRevision?: number,
  ): Promise<false | ProjectionStatement[]> {
    const meta = this.meta(),
      sources = new Map(this.eventPrerequisites(event).map((record) => [prerequisiteKey(record), record]));
    for (const step of this.rows<{ value: string }>(
      "SELECT value FROM projection_steps WHERE revision=? AND position>=0 AND position<? ORDER BY position",
      event.revision,
      event.next_step,
    ))
      for (const statement of JSON.parse(step.value) as ProjectionStatement[])
        for (const record of insertRecords(statement))
          if (["table_columns", "table_select_options", "table_rows", "table_row_pages"].includes(record.table))
            sources.set(prerequisiteKey(record), record);
    const needed = new Set<string>(),
      provided = new Set<string>(),
      optionColumns = new Map<string, string>();
    for (const statement of statements)
      for (const record of insertRecords(statement)) {
        for (const [table, field] of [
          ["table_columns", "column_id"],
          ["table_rows", "row_id"],
          ["table_select_options", "select_value"],
        ] as const) {
          const value = recordValue(record, field);
          if (typeof value === "string" && !provided.has(`${table}:${value}`)) needed.add(`${table}:${value}`);
        }
        if (record.table === "table_cells" && typeof recordValue(record, "select_value") === "string")
          optionColumns.set(String(recordValue(record, "select_value")), String(recordValue(record, "column_id")));
        provided.add(prerequisiteKey(record));
      }
    // A latest ordinary event can use unchanged current metadata. Older queues
    // require their captured preimages; future schema is never installed early.
    if (event.revision === meta.revision && !event.cancel_row_id) {
      const changed = new Set(
        this.rows<{ value: string }>(
          "SELECT value FROM projection_steps WHERE revision=? AND position>=0",
          event.revision,
        )
          .flatMap((step) => (JSON.parse(step.value) as ProjectionStatement[]).flatMap(insertRecords))
          .filter((record) => record.table === "table_columns")
          .map(prerequisiteKey),
      );
      for (const column of this.columns()) {
        if (changed.has(`table_columns:${column.id}`)) continue;
        for (const statement of this.columnProjection(column)) {
          const record = insertRecords(statement)[0]!;
          if (!sources.has(prerequisiteKey(record))) sources.set(prerequisiteKey(record), record);
        }
      }
    }
    // Selected options depend on their owning column, even if no cell references it.
    for (const key of needed) {
      const record = sources.get(key);
      if (record?.table === "table_select_options") needed.add(`table_columns:${recordValue(record, "column_id")}`);
    }
    // A task link is itself a prerequisite for status activity triggers.
    for (const statement of statements)
      for (const record of insertRecords(statement))
        if (record.table === "table_row_pages" && !sources.has(prerequisiteKey(record)))
          sources.set(prerequisiteKey(record), record);
    for (const key of needed)
      if (key.startsWith("table_rows:") && sources.has(`table_row_pages:${key.slice(11)}`))
        needed.add(`table_row_pages:${key.slice(11)}`);
    const marker = prerequisiteJson(event.value);
    const order = ["table_columns", "table_select_options", "table_rows", "table_row_pages"];
    const required = marker.recoveryRequired;
    if (
      required !== undefined &&
      (!required ||
        typeof required !== "object" ||
        required.generation !== meta.generation ||
        required.revision !== event.revision ||
        required.position !== event.next_step)
    )
      fail("Invalid prerequisite recovery retry marker.", 503, "table_projection_blocked");
    const keys = [...needed].sort(
      (left, right) =>
        order.indexOf(left.split(":")[0]!) - order.indexOf(right.split(":")[0]!) ||
        (left < right ? -1 : left > right ? 1 : 0),
    );
    let cursor = marker.recovery as RecoveryCursor | undefined;
    if (cursor !== undefined) {
      if (
        !cursor ||
        typeof cursor !== "object" ||
        cursor.revision !== event.revision ||
        cursor.position !== event.next_step ||
        !order.includes(cursor.table) ||
        !keys.includes(cursor.key) ||
        !cursor.key.startsWith(`${cursor.table}:`)
      )
        fail("Invalid prerequisite recovery cursor.", 503, "table_projection_blocked");
      if (cursor.generation === undefined) {
        this.clearRecovery(event.revision);
        delete marker.recovery;
        marker.recoveryRequired = { generation: meta.generation, revision: event.revision, position: event.next_step };
        cursor = undefined;
      } else if (cursor.generation !== meta.generation)
        fail("Prerequisite recovery generation changed.", 503, "table_projection_blocked");
    }
    const remaining = keys.filter(
      (key) =>
        !cursor ||
        order.indexOf(key.split(":")[0]!) > order.indexOf(cursor.table) ||
        (key.startsWith(`${cursor.table}:`) && key > cursor.key),
    );
    const selected = remaining.slice(0, REPAIR_ENTITY_LIMIT);
    let recovered = false;
    for (const table of order) {
      const restored: ProjectionStatement[] = [];
      const links: LinkTarget[] = [];
      const ids = selected.filter((key) => key.startsWith(`${table}:`)).map((key) => key.slice(table.length + 1));
      if (!ids.length) continue;
      const records = ids.flatMap((targetId) => sources.get(`${table}:${targetId}`) ?? []);
      const state = await this.structuralState(table, ids, records);
      for (const targetId of ids) {
        const key = `${table}:${targetId}`,
          record = sources.get(key),
          current = state.current.get(targetId);
        if (state.claims.get(targetId) && state.claims.get(targetId) !== meta.pageId)
          fail("Prerequisite identity belongs to another table.", 503, "table_projection_blocked");
        if (
          current &&
          (current.page_id !== meta.pageId ||
            (table === "table_select_options" &&
              current.column_id !==
                (optionColumns.get(targetId) ?? (record ? recordValue(record, "column_id") : undefined))))
        )
          fail("Projection parent belongs to another table.", 503, "table_projection_blocked");
        if (table === "table_row_pages") {
          if (!record) fail(`Historical prerequisite ${key} is unavailable.`, 503, "table_projection_blocked");
          this.validateDetailRecord(record, state);
          if (state.links.get(targetId)?.page_id === recordValue(record, "page_id")) continue;
        } else if (current) continue;
        if (!record) fail(`Historical prerequisite ${key} is unavailable.`, 503, "table_projection_blocked");
        if (
          table !== "table_select_options" &&
          table !== "table_row_pages" &&
          recordValue(record, "page_id") !== meta.pageId
        )
          fail("Prerequisite belongs to another table.", 503, "table_projection_blocked");
        if (
          table === "table_select_options" &&
          optionColumns.has(targetId) &&
          recordValue(record, "column_id") !== optionColumns.get(targetId)
        )
          fail("Historical option belongs to another property.", 503, "table_projection_blocked");
        if (table === "table_rows") {
          if (
            this.rows(
              "SELECT 1 FROM receipts WHERE json_extract(result,'$.result.rowId')=? AND json_extract(result,'$.result.publicationFailed')=1 LIMIT 1",
              targetId,
            ).length
          )
            fail("Publication denied this row.", 503, "table_projection_blocked");
          for (const field of ["created_by", "updated_by"]) {
            const user = recordValue(record, field);
            if (user && !state.users.has(String(user)))
              fail("Prerequisite user is unavailable.", 503, "table_projection_blocked");
          }
        }
        if (table === "table_row_pages") {
          links.push([
            targetId,
            String(recordValue(record, "page_id")),
            Number(recordValue(record, "created_at")),
            state.links.get(targetId)?.page_id ?? null,
          ]);
        } else
          restored.push({
            sql: `INSERT INTO ${table}(${record.columns.join(",")}) VALUES(${record.binds.map(() => "?").join(",")}) ON CONFLICT DO NOTHING`,
            binds: record.binds,
          });
      }
      if (links.length) restored.push(...this.reconcileLinks(links, meta));
      if (restored.length) {
        await this.applyOwnedProjection(
          compactProjection(restored),
          event.revision,
          false,
          Boolean(event.cancel_row_id) && event.next_step === 0,
          repairRevision,
        );
        recovered = true;
      }
    }
    if (!recovered && !cursor && !marker.recoveryRequired && remaining.length <= REPAIR_ENTITY_LIMIT)
      fail("Missing foreign-key evidence cannot be recovered.", 503, "table_projection_blocked");
    const last = selected.at(-1);
    if (last && remaining.length > selected.length) {
      this.requireActive();
      this.ctx.storage.sql.exec(
        "UPDATE events SET value=? WHERE revision=?",
        JSON.stringify({
          ...marker,
          recovery: {
            generation: meta.generation,
            revision: event.revision,
            position: event.next_step,
            table: last.split(":")[0],
            key: last,
          },
        }),
        event.revision,
      );
      await this.scheduleAlarm(1000);
      return false;
    }
    const guards: ProjectionStatement[] = [];
    const links = keys.filter((key) => key.startsWith("table_row_pages:")).map((key) => sources.get(key)!);
    for (let offset = 0; offset < links.length; offset += REPAIR_ENTITY_LIMIT) {
      const targets: LinkTarget[] = links
        .slice(offset, offset + REPAIR_ENTITY_LIMIT)
        .map((record) => [
          String(recordValue(record, "row_id")),
          String(recordValue(record, "page_id")),
          Number(recordValue(record, "created_at")),
          String(recordValue(record, "page_id")),
        ]);
      guards.push(this.linkRelationshipGuard(targets, meta));
    }
    return guards;
  }
  private clearRecovery(revision?: number) {
    this.requireActive();
    if (revision === undefined)
      this.ctx.storage.sql.exec(
        "UPDATE events SET value=json_set(json_remove(value,'$.recovery'),'$.recoveryRequired',json_object('generation',?,'revision',revision,'position',next_step)) WHERE revision>? AND (json_type(value,'$.recovery') IS NOT NULL OR json_type(value,'$.recoveryRequired') IS NOT NULL)",
        this.meta().generation,
        this.meta().projectedRevision,
      );
    else
      this.ctx.storage.sql.exec(
        "UPDATE events SET value=json_set(json_remove(value,'$.recovery'),'$.recoveryRequired',json_object('generation',?,'revision',revision,'position',next_step)) WHERE revision=?",
        this.meta().generation,
        revision,
      );
  }
  private async structuralState(table: string, ids: string[], records: Prerequisite[]) {
    const serialized = JSON.stringify(ids),
      byId = new Map<string, { page_id: string; column_id?: string }>();
    const currentSql =
      table === "table_select_options"
        ? "SELECT o.id,o.column_id,c.page_id FROM table_select_options o JOIN table_columns c ON c.id=o.column_id WHERE o.id IN (SELECT value FROM json_each(?))"
        : `SELECT id,page_id FROM ${table === "table_row_pages" ? "table_rows" : table} WHERE id IN (SELECT value FROM json_each(?))`;
    for (const row of (
      await this.env.DB.prepare(currentSql).bind(serialized).all<{ id: string; page_id: string; column_id?: string }>()
    ).results)
      byId.set(row.id, row);
    const kind =
      table === "table_rows" || table === "table_row_pages" ? "row" : table === "table_columns" ? "column" : "option";
    const claims = new Map(
      (
        await this.env.DB.prepare(
          "SELECT id,page_id FROM table_id_claims WHERE kind=? AND id IN (SELECT value FROM json_each(?))",
        )
          .bind(kind, serialized)
          .all<{ id: string; page_id: string }>()
      ).results.map((claim) => [claim.id, claim.page_id]),
    );
    const userIds = [
      ...new Set(
        records
          .flatMap((record) => [recordValue(record, "created_by"), recordValue(record, "updated_by")])
          .filter((value): value is string => typeof value === "string"),
      ),
    ];
    const users = new Set(
      userIds.length
        ? (
            await this.env.DB.prepare("SELECT id FROM user WHERE id IN (SELECT value FROM json_each(?))")
              .bind(JSON.stringify(userIds))
              .all<{ id: string }>()
          ).results.map((user) => user.id)
        : [],
    );
    const links = new Map<string, { row_id: string; page_id: string; workspace_id: string }>(),
      pages = new Map<string, string>();
    if (table === "table_row_pages") {
      const details = records.map((record) => recordValue(record, "page_id"));
      for (const link of (
        await this.env.DB.prepare(
          "SELECT link.row_id,link.page_id,p.workspace_id FROM table_row_pages link JOIN pages p ON p.id=link.page_id WHERE link.row_id IN (SELECT value FROM json_each(?)) OR link.page_id IN (SELECT value FROM json_each(?))",
        )
          .bind(serialized, JSON.stringify(details))
          .all<{ row_id: string; page_id: string; workspace_id: string }>()
      ).results)
        links.set(link.row_id, link);
      for (const page of (
        await this.env.DB.prepare("SELECT id,workspace_id FROM pages WHERE id IN (SELECT value FROM json_each(?))")
          .bind(JSON.stringify(details))
          .all<{ id: string; workspace_id: string }>()
      ).results)
        pages.set(page.id, page.workspace_id);
    }
    return { current: byId, claims, users, links, pages };
  }
  private validateDetailRecord(
    record: Prerequisite,
    state: Awaited<ReturnType<TableAuthority["structuralState"]>>,
    allowMissingRow = false,
  ) {
    const meta = this.meta(),
      rowId = String(recordValue(record, "row_id")),
      detailId = String(recordValue(record, "page_id"));
    if (
      (state.current.has(rowId) ? state.current.get(rowId)!.page_id !== meta.pageId : !allowMissingRow) ||
      (state.claims.has(rowId) && state.claims.get(rowId) !== meta.pageId) ||
      state.pages.get(detailId) !== meta.workspaceId ||
      [...state.links.values()].some(
        (link) =>
          (link.row_id === rowId && link.workspace_id !== meta.workspaceId) ||
          (link.page_id === detailId && link.row_id !== rowId),
      )
    )
      fail("Repair detail ownership is unavailable.", 503, "table_projection_blocked");
  }
  /** This bounded link transaction must never be split by generic projection batching. */
  private reconcileLinks(targets: LinkTarget[], meta: Meta): ProjectionStatement[] {
    if (targets.length > REPAIR_ENTITY_LIMIT) fail("Too many link prerequisites.", 503, "table_projection_blocked");
    const tuples = JSON.stringify(targets);
    return [
      {
        sql: "INSERT OR REPLACE INTO table_publication_guards(page_id,ok) SELECT ?,CASE WHEN NOT EXISTS(SELECT 1 FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM table_rows WHERE id=json_extract(value,'$[0]') AND page_id=?) OR EXISTS(SELECT 1 FROM table_id_claims WHERE kind='row' AND id=json_extract(value,'$[0]') AND page_id<>?) OR (json_extract(value,'$[1]') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM pages WHERE id=json_extract(value,'$[1]') AND workspace_id=?)) OR (json_extract(value,'$[3]') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM pages WHERE id=json_extract(value,'$[3]') AND workspace_id=?)) OR EXISTS(SELECT 1 FROM table_row_pages WHERE row_id=json_extract(value,'$[0]') AND page_id IS NOT json_extract(value,'$[3]')) OR EXISTS(SELECT 1 FROM table_row_pages WHERE page_id=json_extract(value,'$[1]') AND row_id<>json_extract(value,'$[0]'))) THEN 1 ELSE 0 END",
        binds: [meta.pageId, tuples, meta.pageId, meta.pageId, meta.workspaceId, meta.workspaceId],
      },
      {
        sql: "DELETE FROM table_row_pages WHERE EXISTS(SELECT 1 FROM json_each(?) WHERE row_id=json_extract(value,'$[0]') AND page_id=json_extract(value,'$[3]') AND page_id IS NOT json_extract(value,'$[1]'))",
        binds: [tuples],
      },
      ...targets
        .filter((target) => target[1] !== null)
        .map((target) => ({ sql: PROJECTION_INSERT_SQL.table_row_pages, binds: target.slice(0, 3) })),
      this.linkRelationshipGuard(targets, meta),
    ];
  }
  private linkRelationshipGuard(targets: LinkTarget[], meta: Meta): ProjectionStatement {
    return {
      sql: "INSERT OR REPLACE INTO table_publication_guards(page_id,ok) SELECT ?,CASE WHEN NOT EXISTS(SELECT 1 FROM json_each(?) WHERE NOT EXISTS(SELECT 1 FROM table_rows WHERE id=json_extract(value,'$[0]') AND page_id=?) OR EXISTS(SELECT 1 FROM table_id_claims WHERE kind='row' AND id=json_extract(value,'$[0]') AND page_id<>?) OR (json_extract(value,'$[1]') IS NOT NULL AND NOT EXISTS(SELECT 1 FROM table_row_pages link JOIN pages detail ON detail.id=link.page_id WHERE link.row_id=json_extract(value,'$[0]') AND detail.id=json_extract(value,'$[1]') AND detail.workspace_id=?)) OR (json_extract(value,'$[1]') IS NULL AND EXISTS(SELECT 1 FROM table_row_pages WHERE row_id=json_extract(value,'$[0]')))) THEN 1 ELSE 0 END",
      binds: [meta.pageId, JSON.stringify(targets), meta.pageId, meta.pageId, meta.workspaceId],
    };
  }
  private async project(recover = false, repairRevision?: number): Promise<boolean> {
    this.requireActive();
    if (this.projecting) {
      try {
        await this.projecting;
      } catch (error) {
        if (!recover || !missingProjectionParent(error)) throw error;
      }
      return recover ? this.project(true, repairRevision) : true;
    }
    this.projecting = (async () => {
      if (this.env.AUDIT_ENABLED === "true") {
        try {
          if (await flushLocalAudit(this.env, this.ctx.storage.sql)) await this.scheduleAlarm(1000);
        } catch {
          await this.scheduleAlarm(10000);
        }
      }
      while (true) {
        const meta = this.meta(),
          event = this.rows<PendingEvent>(
            "SELECT revision,operation_id,value,cancel_row_id,next_step FROM events WHERE revision>? ORDER BY revision LIMIT 1",
            meta.projectedRevision,
          )[0];
        if (!event) break;
        const artifactSteps = this.rows<{ count: number }>(
          "SELECT count(*) count FROM projection_steps WHERE revision=? AND position>=0",
          event.revision,
        )[0]!.count;
        let atomicCancellation = false;
        try {
          if (event.cancel_row_id && event.next_step === 1 && artifactSteps === 1) {
            const original = this.rows<{ position: number; value: string }>(
              "SELECT position,value FROM projection_steps WHERE revision=? AND position>=0",
              event.revision,
            );
            const publication = await this.env.DB.prepare(
              "SELECT generation,projected_revision FROM table_authority WHERE page_id=?",
            )
              .bind(meta.pageId)
              .first<{ generation: number; projected_revision: number }>();
            this.requireActive();
            const current = this.rows<PendingEvent>(
              "SELECT revision,operation_id,value,cancel_row_id,next_step FROM events WHERE revision=?",
              event.revision,
            )[0];
            const retained = this.rows<{ position: number; value: string }>(
              "SELECT position,value FROM projection_steps WHERE revision=? AND position>=0",
              event.revision,
            );
            let validStep = false;
            try {
              const statements: unknown = JSON.parse(original[0]?.value ?? "null");
              validStep =
                Array.isArray(statements) &&
                statements.every(
                  (statement) => statement && typeof statement.sql === "string" && Array.isArray(statement.binds),
                );
            } catch {
              /* Invalid retained artifacts stay blocked. */
            }
            if (
              original.length !== 1 ||
              original[0]!.position !== 0 ||
              !validStep ||
              retained.length !== 1 ||
              retained[0]!.position !== 0 ||
              retained[0]!.value !== original[0]!.value ||
              this.meta().generation !== meta.generation ||
              current?.next_step !== 1 ||
              current.cancel_row_id !== event.cancel_row_id ||
              current.value !== event.value ||
              publication?.generation !== meta.generation ||
              publication.projected_revision < event.revision
            )
              fail("Completed publication cannot be verified.", 503, "table_projection_blocked");
            await this.finishProjectionEvent(event.revision, meta.workspaceId, meta.pageId);
            continue;
          }
          if (event.cancel_row_id && (artifactSteps !== 1 || event.next_step !== 0))
            fail("Cancellable publication has a non-atomic projection artifact.", 503, "table_projection_blocked");
          this.normalizeEventProjection(event);
          const steps = this.rows<{ position: number; value: string }>(
            "SELECT position,value FROM projection_steps WHERE revision=? AND position>=? ORDER BY position",
            event.revision,
            event.next_step,
          );
          if (event.cancel_row_id && (steps.length !== 1 || steps[0]!.position !== 0))
            fail("Cancellable publication normalized into a non-atomic artifact.", 503, "table_projection_blocked");
          atomicCancellation = Boolean(event.cancel_row_id) && artifactSteps === 1 && steps.length === 1;
          if (!steps.length) await this.applyProjection([], event.revision, true, repairRevision);
          for (const [index, step] of steps.entries()) {
            if (this.purged || this.deletionIntent) return false;
            const statements = JSON.parse(step.value) as ProjectionStatement[];
            const replayRecovered = async () => {
              const prerequisites = await this.recoverProjectionParents(event, statements, repairRevision);
              if (prerequisites === false) return false;
              try {
                await this.applyOwnedProjection(
                  [...prerequisites, ...statements],
                  event.revision,
                  index === steps.length - 1,
                  Boolean(event.cancel_row_id) && event.next_step === 0 && steps.length === 1,
                  repairRevision,
                );
              } catch (retryError) {
                if (
                  !this.purged &&
                  !this.deletionIntent &&
                  (repairRevision === undefined || !repairConflict(retryError))
                )
                  this.clearRecovery(event.revision);
                if (missingProjectionParent(retryError))
                  fail("Projection still lacks a verified prerequisite.", 503, "table_projection_blocked");
                throw retryError;
              }
              return true;
            };
            const marker = prerequisiteJson(event.value);
            if (marker.recovery !== undefined || marker.recoveryRequired !== undefined) {
              if (!(await replayRecovered())) return false;
            } else {
              try {
                await this.applyProjection(statements, event.revision, index === steps.length - 1, repairRevision);
              } catch (error) {
                if (!recover || !missingProjectionParent(error)) throw error;
                if (!(await replayRecovered())) return false;
              }
            }
            if (this.purged || this.deletionIntent) return false;
            this.ctx.storage.sql.exec(
              "UPDATE events SET next_step=?,value=json_remove(value,'$.recovery','$.recoveryRequired') WHERE revision=?",
              step.position + 1,
              event.revision,
            );
            event.next_step = step.position + 1;
            event.value = this.rows<{ value: string }>(
              "SELECT value FROM events WHERE revision=?",
              event.revision,
            )[0]!.value;
          }
        } catch (error) {
          if (!atomicCancellation || (error as { code?: string }).code !== "table_publication_conflict") throw error;
          const publication = await this.env.DB.prepare(
            "SELECT generation,projected_revision FROM table_authority WHERE page_id=?",
          )
            .bind(meta.pageId)
            .first<{ generation: number; projected_revision: number }>();
          this.requireActive();
          const current = this.rows<PendingEvent>(
            "SELECT revision,operation_id,value,cancel_row_id,next_step FROM events WHERE revision=?",
            event.revision,
          )[0];
          if (
            publication?.generation !== meta.generation ||
            publication.projected_revision >= event.revision ||
            this.meta().projectedRevision >= event.revision ||
            !current ||
            current.next_step !== 0 ||
            current.cancel_row_id !== event.cancel_row_id ||
            this.rows<{ count: number }>(
              "SELECT count(*) count FROM projection_steps WHERE revision=? AND position>=0",
              event.revision,
            )[0]!.count !== 1
          )
            throw error;
          this.ctx.storage.transactionSync(() => {
            this.ctx.storage.sql.exec("DELETE FROM computed WHERE row_id=?", event.cancel_row_id!);
            this.ctx.storage.sql.exec("DELETE FROM cells WHERE row_id=?", event.cancel_row_id!);
            this.ctx.storage.sql.exec("DELETE FROM rows WHERE id=?", event.cancel_row_id!);
            this.ctx.storage.sql.exec("DELETE FROM row_revisions WHERE id=?", event.cancel_row_id!);
            this.ctx.storage.sql.exec("DELETE FROM converted_cells WHERE row_id=?", event.cancel_row_id!);
            for (const receipt of this.rows<{ actor_id: string; operation_id: string; result: string }>(
              "SELECT actor_id,operation_id,result FROM receipts",
            )) {
              const answer = JSON.parse(receipt.result) as TableCommandResult;
              if (answer.revision === event.revision) {
                answer.result.publicationFailed = true;
                this.ctx.storage.sql.exec(
                  "UPDATE receipts SET result=? WHERE actor_id=? AND operation_id=?",
                  JSON.stringify(answer),
                  receipt.actor_id,
                  receipt.operation_id,
                );
              }
            }
          });
          await this.applyProjection([], event.revision, true, repairRevision);
        }
        if (this.purged || this.deletionIntent) return false;
        await this.finishProjectionEvent(event.revision, meta.workspaceId, meta.pageId);
      }
      if (this.pruneCompletedProjection() && !this.purged) await this.scheduleAlarm(1000);
      return true;
    })();
    try {
      return await this.projecting;
    } finally {
      this.projecting = null;
    }
  }
  private async finishProjectionEvent(revision: number, workspaceId: string, pageId: string) {
    this.ctx.storage.transactionSync(() => {
      this.putMeta({ ...this.meta(), projectedRevision: Math.max(this.meta().projectedRevision, revision) });
      this.ctx.storage.sql.exec("DELETE FROM projection_steps WHERE revision=?", revision);
    });
    await broadcastWorkspaceEvent(this.env, workspaceId, {
      type: "task-list-invalidated",
      pageId,
      forceRefresh: true,
    });
  }
  private repairHeaders(seedBaseline: boolean): ProjectionStatement[] {
    const meta = this.meta();
    return [
      ...this.relations.headerProjection(meta.pageId),
      ...(!seedBaseline
        ? [
            { sql: "UPDATE table_columns SET name_key=NULL WHERE page_id=?", binds: [meta.pageId] },
            {
              sql: "DELETE FROM table_columns WHERE page_id=? AND id NOT IN(SELECT value FROM json_each(?))",
              binds: [meta.pageId, JSON.stringify(this.columns().map((column) => column.id))],
            },
            {
              sql: "DELETE FROM table_select_options WHERE column_id IN(SELECT id FROM table_columns WHERE page_id=?) AND id NOT IN(SELECT value FROM json_each(?))",
              binds: [
                meta.pageId,
                JSON.stringify(this.columns().flatMap((column) => column.options.map((option) => option.id))),
              ],
            },
            {
              sql: "DELETE FROM table_views WHERE page_id=? AND id NOT IN(SELECT value FROM json_each(?))",
              binds: [
                meta.pageId,
                JSON.stringify(
                  this.rows<{ value: string }>("SELECT value FROM views").map(
                    (row) => (JSON.parse(row.value) as TableView).id,
                  ),
                ),
              ],
            },
            { sql: "DELETE FROM table_people WHERE page_id=?", binds: [meta.pageId] },
          ]
        : []),
      ...this.columns().flatMap((column) => this.columnProjection(column)),
      ...this.rows<{ value: string }>("SELECT value FROM views").map((view) =>
        this.viewProjection(JSON.parse(view.value) as TableView),
      ),
      ...this.rows<{ id: string; name: string }>("SELECT * FROM people").map((person) => ({
        sql: PROJECTION_INSERT_SQL.table_people,
        binds: [meta.pageId, person.id, person.name],
      })),
    ];
  }
  private repairRow(row: StoredRow): ProjectionStatement[] {
    const statements = this.rowProjection(row);
    for (const cell of this.rows<{ column_id: string; value: string; revision: number }>(
      "SELECT * FROM cells WHERE row_id=?",
      row.id,
    ))
      statements.push(
        this.cellProjection(row.id, cell.column_id, JSON.parse(cell.value), cell.revision, row.edited_at),
      );
    statements.push(...this.relations.rowProjection(this.meta().pageId, row.id));
    statements.push(...this.computedProjection(row.id, this.meta().revision));
    return statements;
  }
  private snapshot(): TableSnapshot {
    return {
      revision: this.meta().revision,
      relations: this.relations.snapshot(),
      columns: this.columns(),
      views: this.rows<{ value: string }>("SELECT value FROM views ORDER BY id").map(
        (view) => JSON.parse(view.value) as TableView,
      ),
      people: this.rows<{ id: string; name: string }>("SELECT * FROM people ORDER BY id"),
      rows: this.rows<StoredRow>("SELECT * FROM rows ORDER BY id").map((row) => this.rowValue(row)),
    };
  }
  private normalizeRepairState() {
    this.ctx.storage.transactionSync(() => {
      const meta = this.meta(),
        projection: ProjectionStatement[] = [];
      for (const column of this.columns()) {
        if (
          !column.options.some((option, index) => index > 0 && option.position <= column.options[index - 1]!.position)
        )
          continue;
        const next = {
          ...column,
          revision: column.revision + 1,
          options: column.options.map((option, position) => ({ ...option, position })),
        };
        this.ctx.storage.sql.exec("UPDATE properties SET value=? WHERE id=?", JSON.stringify(next), column.id);
        projection.push(...this.columnProjection(next));
      }
      const ids = new Set(this.columns().map((column) => column.id));
      for (const stored of this.rows<{ id: string; value: string }>("SELECT id,value FROM views")) {
        const view = JSON.parse(stored.value) as TableView;
        const visible = view.visibleColumnIds.filter((propertyId) => ids.has(propertyId));
        if (visible.length === view.visibleColumnIds.length) continue;
        const next = { ...view, visibleColumnIds: visible, revision: view.revision + 1 };
        this.ctx.storage.sql.exec("UPDATE views SET value=? WHERE id=?", JSON.stringify(next), stored.id);
        projection.push(this.viewProjection(next));
      }
      if (!projection.length) return;
      const revision = meta.revision + 1;
      this.putMeta({ ...meta, revision });
      this.ctx.storage.sql.exec(
        "INSERT INTO events(revision,operation_id,value) VALUES(?,?,?)",
        revision,
        `repair-normalize:${meta.generation}:${revision}`,
        JSON.stringify({ projectionFormat: 2 }),
      );
      for (const [position, statements] of projectionBatches(compactProjection(projection)).entries())
        this.ctx.storage.sql.exec(
          "INSERT INTO projection_steps VALUES(?,?,?)",
          revision,
          position,
          JSON.stringify(statements),
        );
    });
  }
  private repair(seedBaseline: true): Promise<void> {
    return this.trackRepair(() => this.repairSeed(seedBaseline));
  }
  private async repairSeed(seedBaseline: true): Promise<void> {
    try {
      if (!seedBaseline || this.rows("SELECT revision FROM events LIMIT 1").length)
        return fail("A seed baseline cannot replace committed table events.", 409, "table_seed_conflict");
      await this.project();
      const meta = this.meta();
      // D1 remains the frozen seed source until successful cutover.
      for (const batch of projectionBatches(compactProjection(this.repairHeaders(true))))
        await this.applyProjection(batch, meta.revision, false);
      for (const row of this.rows<StoredRow>("SELECT * FROM rows ORDER BY id"))
        await this.applyProjection(this.repairRow(row), meta.revision, false);
      await this.applyProjection([], meta.revision);
      this.putMeta({ ...this.meta(), projectedRevision: meta.revision });
    } catch (error) {
      if (!this.purged) await this.scheduleAlarm(1000);
      throw error;
    }
  }
  private remainingPure() {
    const meta = this.meta();
    const events = this.rows<PendingEvent>(
      "SELECT * FROM events WHERE revision>? ORDER BY revision",
      meta.projectedRevision,
    );
    if (!events.length) return null;
    for (const event of events) {
      if (event.cancel_row_id) return null;
      this.normalizeEventProjection(event);
      for (const step of this.rows<{ value: string }>(
        "SELECT value FROM projection_steps WHERE revision=? AND position>=? ORDER BY position",
        event.revision,
        event.next_step,
      )) {
        for (const statement of JSON.parse(step.value) as ProjectionStatement[]) {
          if (!pureProjection(statement, meta.pageId) && !bookkeepingProjection(statement)) return null;
          if (
            bookkeepingProjection(statement) &&
            statement.binds[statement.sql.startsWith("UPDATE") ? 2 : 0] !== meta.pageId
          )
            return null;
          for (const record of insertRecords(statement))
            if (
              ["table_columns", "table_rows", "table_views", "table_people"].includes(record.table) &&
              recordValue(record, "page_id") !== meta.pageId
            )
              return null;
        }
      }
    }
    return events[0]!.revision;
  }
  private async repairRowsStatements(rows: StoredRow[]) {
    const meta = this.meta(),
      ids = rows.map((row) => row.id),
      properties = new Map(this.columns().map((column) => [column.id, column])),
      prepared = rows.map((row) => ({ row, projection: this.rowProjection(row, meta, this.rowRevision(row.id)) }));
    const owners = await this.structuralState(
      "table_rows",
      ids,
      prepared.flatMap((item) => insertRecords(item.projection[0]!)),
    );
    const details = await this.structuralState(
      "table_row_pages",
      ids,
      prepared.flatMap((item) => item.projection.slice(1).flatMap(insertRecords)),
    );
    for (const { row, projection } of prepared) {
      if (
        (owners.current.has(row.id) && owners.current.get(row.id)!.page_id !== meta.pageId) ||
        (owners.claims.has(row.id) && owners.claims.get(row.id) !== meta.pageId)
      )
        fail("Repair row belongs to another table.", 503, "table_projection_blocked");
      for (const user of [row.created_by, row.edited_by])
        if (user && !owners.users.has(user)) fail("Prerequisite user is unavailable.", 503, "table_projection_blocked");
      if (details.links.has(row.id) && details.links.get(row.id)!.workspace_id !== meta.workspaceId)
        fail("Repair detail belongs to another workspace.", 503, "table_projection_blocked");
      if (row.detail_page_id) this.validateDetailRecord(insertRecords(projection[1]!)[0]!, details, true);
    }
    const batches = projectionBatches(
      compactProjection(
        prepared.map(({ projection }) => ({
          ...projection[0]!,
          sql: `${PROJECTION_INSERT_SQL.table_rows.replace("DO UPDATE SET ", "DO UPDATE SET created_by=excluded.created_by,created_at=excluded.created_at,")} WHERE table_rows.page_id=excluded.page_id`,
        })),
      ),
    );
    // Reconcile all links before status-cell triggers, in one guarded transaction.
    batches.push(
      compactProjection(
        this.reconcileLinks(
          rows.map((row) => [row.id, row.detail_page_id, row.created_at, details.links.get(row.id)?.page_id ?? null]),
          meta,
        ),
      ),
    );
    const canonicalCells = this.rows<{ row_id: string; column_id: string; value: string; revision: number }>(
      "SELECT row_id,column_id,value,revision FROM cells WHERE row_id IN(SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    );
    const byRow = new Map<string, typeof canonicalCells>();
    for (const cell of canonicalCells) {
      const group = byRow.get(cell.row_id) ?? [];
      group.push(cell);
      byRow.set(cell.row_id, group);
    }
    const cells: ProjectionStatement[] = rows.map((row) => ({
      sql: "DELETE FROM table_cells WHERE row_id=? AND row_id IN(SELECT id FROM table_rows WHERE page_id=?) AND column_id NOT IN(SELECT value FROM json_each(?))",
      binds: [row.id, meta.pageId, JSON.stringify((byRow.get(row.id) ?? []).map((cell) => cell.column_id))],
    }));
    for (const row of rows)
      for (const cell of byRow.get(row.id) ?? [])
        cells.push(
          this.cellProjection(
            row.id,
            cell.column_id,
            JSON.parse(cell.value),
            cell.revision,
            row.edited_at,
            properties.get(cell.column_id),
          ),
        );
    cells.push({ sql: COMPUTED_DELETE_SQL, binds: [JSON.stringify(ids), meta.pageId] });
    for (const row of rows) {
      cells.push(...this.computedProjection(row.id, meta.revision).slice(1));
      cells.push(...this.relations.rowProjection(meta.pageId, row.id));
    }
    batches.push(...projectionBatches(compactProjection(cells)));
    return batches;
  }
  private resumeRepair(ownerRetry = false) {
    return this.trackRepair(() => this.performRepair(ownerRetry));
  }
  private shouldReplayEntityDeletion(entity: ProjectedEntity) {
    if (entity.kind === "row") return this.rows("SELECT id FROM rows WHERE id=?", entity.id).length > 0;
    // Delete stale columns before validating options, including when an option ID has moved to another column.
    if (entity.kind === "column") return true;
    if (entity.kind === "view") return this.rows("SELECT id FROM views WHERE id=?", entity.id).length > 0;
    // Option IDs are unique across the table, so a reused option may now belong to another column.
    return this.columns().some((column) => column.options.some((option) => option.id === entity.id));
  }
  private *repairStatements(firstRevision: number, after?: RepairStatementCursor) {
    for (const event of this.rows<PendingEvent>(
      "SELECT * FROM events WHERE revision>=? ORDER BY revision",
      Math.max(firstRevision, after?.revision ?? firstRevision),
    )) {
      const sameRevision = event.revision === after?.revision;
      for (const step of this.rows<{ position: number; value: string }>(
        "SELECT position,value FROM projection_steps WHERE revision=? AND position>=? ORDER BY position",
        event.revision,
        Math.max(event.next_step, sameRevision ? after.position : 0),
      )) {
        const statements = JSON.parse(step.value) as ProjectionStatement[];
        const start = sameRevision && step.position === after.position ? after.statement + 1 : 0;
        for (let index = start; index < statements.length; index++)
          yield {
            statement: statements[index]!,
            cursor: { revision: event.revision, position: step.position, statement: index },
          };
      }
    }
  }
  private deleteProjectedRows(rowIds: string[], revision: number) {
    const { pageId, workspaceId } = this.meta();
    const ids = JSON.stringify(rowIds);
    return this.applyOwnedProjection(
      [
        {
          sql: "INSERT OR REPLACE INTO table_publication_guards(page_id,ok) SELECT ?,CASE WHEN NOT EXISTS(SELECT 1 FROM table_row_pages link JOIN pages detail ON detail.id=link.page_id WHERE link.row_id IN (SELECT value FROM json_each(?)) AND detail.workspace_id<>?) THEN 1 ELSE 0 END",
          binds: [pageId, ids, workspaceId],
        },
        {
          sql: "DELETE FROM table_rows WHERE page_id=? AND id IN (SELECT value FROM json_each(?))",
          binds: [pageId, ids],
        },
      ],
      revision,
      false,
      false,
      revision,
    );
  }
  private async readRepairRegistry(pageId: string, generation: number, revision: number) {
    const registry = await this.env.DB.prepare(
      `SELECT a.generation,a.state,a.projected_revision,s.revision AS table_revision FROM table_authority a
       LEFT JOIN table_state s ON s.page_id=a.page_id WHERE a.page_id=?`,
    )
      .bind(pageId)
      .first<Omit<RepairRegistry, "table_revision"> & { table_revision: number | null }>();
    if (registry?.generation !== generation) fail("Repair generation changed.", 409, "table_generation_conflict");
    if (registry.projected_revision > revision || (registry.table_revision ?? 0) > revision)
      fail(
        "D1 is ahead of the table authority. Resolve the revision conflict before retrying repair.",
        409,
        "table_revision_conflict",
      );
    if (registry.table_revision === null || !["do", "repairing"].includes(registry.state))
      fail("Table is not ready for repair.", 503, "table_seed_pending");
    return { ...registry, table_revision: registry.table_revision };
  }
  /**
   * After its first turn, a repair keeps D1 at or above the Durable Object's projected revision, so D1 below it lost
   * work the repair recorded. Returns the revision to fence at when D1 lifted the fence.
   */
  private checkRepairReplayProgress(
    intent: RepairIntent,
    registry: RepairRegistry,
    projectedRevision: number,
    revision: number,
  ): number | undefined {
    if (intent.phase === "fence") return undefined;
    if (registry.projected_revision < projectedRevision || registry.table_revision < projectedRevision)
      fail(REPAIR_PROGRESS_UNCONFIRMED, 503, "table_projection_blocked");
    if (registry.state !== "do") return undefined;
    if (intent.phase !== "drain" && intent.phase !== "bookkeeping") {
      // Past bookkeeping, require both revisions to match the checkpoint before re-fencing.
      if (!repairRegistryAtRevision(registry, revision))
        fail(REPAIR_PROGRESS_UNCONFIRMED, 503, "table_projection_blocked");
      return revision;
    }
    // A new fence does not establish that D1 kept writes made within an earlier fence.
    if (
      !repairRegistryAtRevision(registry, projectedRevision) ||
      intent.bookkeeping ||
      intent.deletionCatchup ||
      this.rows(
        "SELECT 1 FROM events WHERE revision>? AND (next_step>0 OR json_type(value,'$.recovery') IS NOT NULL) LIMIT 1",
        projectedRevision,
      ).length
    )
      fail(REPAIR_PROGRESS_UNCONFIRMED, 503, "table_projection_blocked");
    return projectedRevision;
  }
  private async fenceRepair(pageId: string, generation: number, revision: number, expectedRevision?: number) {
    const comparison = expectedRevision === undefined ? "<=" : "=";
    const fenceRevision = expectedRevision ?? revision;
    const fenced = await this.env.DB.prepare(
      `UPDATE table_authority SET state='repairing' WHERE page_id=? AND generation=? AND state='do'
       AND projected_revision${comparison}? AND EXISTS(SELECT 1 FROM table_state WHERE page_id=? AND revision${comparison}?)`,
    )
      .bind(pageId, generation, fenceRevision, pageId, fenceRevision)
      .run();
    if (!fenced.meta.changes) {
      await this.readRepairRegistry(pageId, generation, revision);
      fail("Repair fence changed.", 409, "table_repair_fence_changed");
    }
  }
  private replayRepairDeletion(entity: ProjectedEntity, statement: ProjectionStatement, revision: number) {
    if (entity.kind === "row") return this.deleteProjectedRows([entity.id], revision);
    if (entity.kind === "option")
      statement = {
        sql: `${statement.sql} AND column_id IN(SELECT id FROM table_columns WHERE page_id=?)`,
        binds: [...statement.binds, this.meta().pageId],
      };
    return this.applyProjection([statement], revision, false, revision);
  }
  private async catchUpLegacyDeletes(intent: RepairIntent, setIntent: (next: RepairIntent) => void) {
    const catchUp = intent.deletionCatchup!;
    let visited = 0;
    for (const { cursor, statement } of this.repairStatements(intent.pureFrom!, catchUp.cursor)) {
      if (catchUp.through && compareRepairCursors(cursor, catchUp.through) > 0) break;
      const entity = projectedDeletion(statement, this.meta().pageId);
      // Catch-up assumes the legacy bookkeeping already replayed reused-row deletes, as builds from 731018d on did.
      // Earlier builds can miss the publication invalidation triggered by a row delete. See docs/OPERATIONS.md.
      const replay = entity && entity.kind !== "row" && this.shouldReplayEntityDeletion(entity);
      if (replay) await this.replayRepairDeletion(entity, statement, intent.revision!);
      if (++visited === REPAIR_ENTITY_LIMIT || replay)
        setIntent({ ...intent, deletionCatchup: { ...catchUp, cursor } });
      if (visited === REPAIR_ENTITY_LIMIT) return false;
    }
    return true;
  }
  private async performRepair(ownerRetry: boolean) {
    const initial = this.meta();
    let intent: RepairIntent = initial.repairIntent ?? {
      generation: initial.generation,
      version: REPAIR_INTENT_VERSION,
      phase: "fence",
    };
    const format = repairFormat(intent.version);
    const legacy = format === "legacy";
    if (format === "unsupported") fail(UNSUPPORTED_REPAIR_FORMAT, 409, "table_repair_format_unsupported");
    if (legacy && !ownerRetry && !intent.legacyRetry)
      fail(LEGACY_REPAIR_FORMAT, 409, "table_repair_format_unsupported");
    if (intent.phase === "blocked" && !ownerRetry) return { pending: true as const };
    try {
      if (!initial.seeded)
        return fail("Pending table publications must complete before repair.", 503, "table_projection_pending");
      if (intent.generation !== initial.generation)
        fail("Repair generation changed.", 409, "table_generation_conflict");
      // Advance the stored checkpoint's wakeup before reading D1.
      if (initial.repairIntent) await this.scheduleAlarm(1000, "repair");
      const revision = initial.revision;
      const registry = await this.readRepairRegistry(initial.pageId, intent.generation, revision);
      this.requireActive();
      const setIntent = (next: RepairIntent) => {
        intent = next;
        this.putMeta({ ...this.meta(), repairIntent: next });
      };
      const { blocked, ...retry } = intent;
      if (intent.phase === "blocked") intent = { ...retry, phase: blocked?.resumePhase ?? "drain" };
      if (ownerRetry) intent = { ...intent, mismatches: 0 };
      if (intent.phase !== "fence" && intent.phase !== "drain" && intent.revision !== revision)
        fail("Repair snapshot changed.", 409, "table_revision_conflict");
      if (intent.publishWatermark && repairWatermarkBehind(registry, intent.publishWatermark))
        fail(REPAIR_PROGRESS_UNCONFIRMED, 503, "table_projection_blocked");
      if (intent.phase === "publish") {
        if (registry.state === "do" && repairRegistryAtRevision(registry, revision)) {
          const content = await compareTableProjectionContent(this.env, initial.pageId, this.snapshot());
          if (content.contentMatches) {
            const current = await this.readRepairRegistry(initial.pageId, intent.generation, revision);
            if (current.state !== "do" || !repairRegistryAtRevision(current, revision))
              fail("Repair fence changed.", 409, "table_repair_fence_changed");
            return await this.finalizeRepair(intent, content);
          }
        }
        // Persist re-verification before D1 can commit a new fence. A fenced publish checkpoint also needs a
        // fresh comparison because D1 can be restored to an earlier fenced snapshot. A legacy publish D1 never
        // committed resumes like the legacy checkpoint's other phases, so its ambiguous deletes stay blocked.
        if (legacy && registry.state === "do" && repairRegistryAtRevision(registry, revision))
          intent = currentRepairIntent(intent, "verify");
        else if (!legacy) intent = { ...intent, phase: "verify", mismatches: 0 };
      }
      if (intent.version !== REPAIR_INTENT_VERSION) intent = resumeLegacyRepair(intent, registry.state === "repairing");
      // Check the converted checkpoint, so every turn of a legacy repair sees the same phase.
      const projectedRevision = this.meta().projectedRevision;
      const expectedFenceRevision = this.checkRepairReplayProgress(intent, registry, projectedRevision, revision);
      if (intent.deletionCatchup) {
        setIntent(intent);
        await this.scheduleAlarm(1000, "repair");
        if (!(await this.catchUpLegacyDeletes(intent, setIntent))) return { pending: true as const };
        intent = currentRepairIntent(intent, intent.deletionCatchup.through ? "bookkeeping" : "headers");
      }
      if (blocked && intent.phase === "drain") this.clearRecovery();
      setIntent(intent);
      await this.scheduleAlarm(1000, "repair");
      if (registry.state === "do") {
        await this.ctx.storage.sync();
        this.requireActive();
        await this.fenceRepair(initial.pageId, intent.generation, revision, expectedFenceRevision);
      }
      if (intent.phase === "fence") {
        // D1 can trail the Durable Object after a restore. The rebuild restores content, so start the repair from the
        // Durable Object's projected revision; later turns then treat a lower D1 revision as lost repair work.
        if (registry.projected_revision < projectedRevision || registry.table_revision < projectedRevision)
          await this.applyProjection([], projectedRevision, true, revision);
        intent = { ...intent, phase: "drain" };
        const refresh = await this.ctx.storage.transaction(async () => {
          const meta = { ...this.meta(), repairIntent: intent };
          this.putMeta(meta);
          return this.queueTaskRefresh(meta, this.deadlines());
        });
        this.startTaskRefresh(refresh);
      }
      if (intent.phase === "drain") {
        try {
          await this.project(true, revision);
        } catch (error) {
          if ((error as { code?: string }).code !== "table_projection_blocked") throw error;
          if (this.remainingPure() === null) throw error;
          this.normalizeRepairState();
          const pureFrom = this.remainingPure()!;
          setIntent({ ...intent, pureFrom, phase: "bookkeeping", revision: this.meta().revision });
        }
        if (intent.phase === "drain" && this.meta().projectedRevision < this.meta().revision)
          return { pending: true as const };
        if (intent.phase === "drain") {
          this.normalizeRepairState();
          if (!(await this.project(true, this.meta().revision))) return { pending: true as const };
          if (this.meta().projectedRevision !== this.meta().revision)
            return fail("Pending table publications must complete before repair.", 503, "table_projection_pending");
          setIntent({ ...intent, phase: "headers", revision: this.meta().revision, headerStep: 0 });
        }
      }
      if (intent.revision !== this.meta().revision)
        return fail("Repair snapshot changed.", 409, "table_revision_conflict");
      if (intent.phase === "bookkeeping") {
        let visited = 0;
        for (const { cursor, statement } of this.repairStatements(intent.pureFrom!, intent.bookkeeping)) {
          const deleted = projectedDeletion(statement, initial.pageId);
          const replay = deleted && this.shouldReplayEntityDeletion(deleted);
          if (replay || bookkeepingProjection(statement)) {
            if (replay) await this.replayRepairDeletion(deleted, statement, intent.revision!);
            else await this.applyProjection([statement], intent.revision!, false, intent.revision!);
            setIntent({ ...intent, bookkeeping: cursor });
          }
          if (++visited === REPAIR_ENTITY_LIMIT) {
            setIntent({ ...intent, bookkeeping: cursor });
            await this.scheduleAlarm(1000, "repair");
            return { pending: true as const };
          }
        }
        setIntent({ ...intent, phase: "headers", headerStep: 0 });
      }
      if (intent.phase === "headers") {
        const headers = this.repairHeaders(false);
        const batches: ProjectionStatement[][] = [];
        for (let offset = 0; offset < headers.length; offset += REPAIR_ENTITY_LIMIT)
          batches.push(...projectionBatches(compactProjection(headers.slice(offset, offset + REPAIR_ENTITY_LIMIT))));
        for (let position = intent.headerStep ?? 0; position < batches.length; position++) {
          const records = batches[position]!.flatMap(insertRecords);
          const staleOptions: [ProjectionStatement["binds"][number], string][] = [];
          for (const table of ["table_columns", "table_select_options"]) {
            const selected = records.filter((record) => record.table === table);
            for (let offset = 0; offset < selected.length; offset += REPAIR_ENTITY_LIMIT) {
              const group = selected.slice(offset, offset + REPAIR_ENTITY_LIMIT),
                state = await this.structuralState(
                  table,
                  group.map((record) => String(recordValue(record, "id"))),
                  group,
                );
              for (const record of group) {
                const owner = state.current.get(String(recordValue(record, "id"))),
                  claim = state.claims.get(String(recordValue(record, "id")));
                if ((owner && owner.page_id !== initial.pageId) || (claim && claim !== initial.pageId))
                  fail("Repair property belongs to another table.", 503, "table_projection_blocked");
                if (
                  table === "table_select_options" &&
                  owner?.column_id &&
                  owner.column_id !== recordValue(record, "column_id")
                )
                  staleOptions.push([recordValue(record, "id")!, owner.column_id]);
              }
            }
          }
          const batch = batches[position]!;
          if (staleOptions.length)
            batch.unshift({
              sql: `DELETE FROM table_select_options WHERE (id,column_id) IN
                    (SELECT json_extract(value,'$[0]'),json_extract(value,'$[1]') FROM json_each(?))
                    AND column_id IN(SELECT id FROM table_columns WHERE page_id=?)`,
              binds: [JSON.stringify(staleOptions), initial.pageId],
            });
          await this.applyOwnedProjection(batch, intent.revision!, false, false, intent.revision);
          setIntent({ ...intent, headerStep: position + 1 });
          if (position + 1 < batches.length) {
            await this.scheduleAlarm(1000, "repair");
            return { pending: true as const };
          }
        }
        setIntent({ ...intent, phase: "rows" });
        await this.scheduleAlarm(1000, "repair");
        return { pending: true as const };
      }
      if (intent.phase === "rows") {
        const rows = this.rows<StoredRow>(
          "SELECT * FROM rows WHERE id>? ORDER BY id LIMIT 100",
          intent.rowCursor ?? "",
        );
        if (rows.length) {
          for (const batch of await this.repairRowsStatements(rows))
            await this.applyOwnedProjection(batch, intent.revision!, false, false, intent.revision);
          setIntent({ ...intent, rowCursor: rows.at(-1)!.id });
        }
        if (rows.length === 100 && this.rows("SELECT id FROM rows WHERE id>? LIMIT 1", intent.rowCursor!).length) {
          await this.scheduleAlarm(1000, "repair");
          return { pending: true as const };
        }
        setIntent({ ...intent, phase: "reconcile" });
      }
      if (intent.phase === "reconcile") {
        const projected = await this.env.DB.prepare(
          "SELECT id FROM table_rows WHERE page_id=? AND id>? ORDER BY id LIMIT 1000",
        )
          .bind(initial.pageId, intent.reconcileCursor ?? "")
          .all<{ id: string }>();
        const stale = projected.results.filter((row) => !this.rows("SELECT id FROM rows WHERE id=?", row.id).length);
        if (stale.length)
          await this.deleteProjectedRows(
            stale.map((row) => row.id),
            intent.revision!,
          );
        if (projected.results.length) setIntent({ ...intent, reconcileCursor: projected.results.at(-1)!.id });
        if (projected.results.length === 1000) {
          await this.scheduleAlarm(1000, "repair");
          return { pending: true as const };
        }
        setIntent({ ...intent, phase: "verify" });
        await this.scheduleAlarm(1000, "repair");
        return { pending: true as const };
      }
      if (intent.phase !== "verify") fail("Invalid repair checkpoint.", 503, "table_projection_blocked");
      const content = await compareTableProjectionContent(this.env, initial.pageId, this.snapshot());
      if (!content.contentMatches) {
        const { rowCursor: _row, reconcileCursor: _reconcile, ...restart } = intent;
        const mismatches = (intent.mismatches ?? 0) + 1;
        setIntent({
          ...restart,
          phase: mismatches < 2 ? "headers" : "blocked",
          headerStep: 0,
          mismatches,
          hashes: { canonicalHash: content.canonicalHash, projectionHash: content.projectionHash },
          ...(mismatches < 2
            ? {}
            : {
                blocked: {
                  revision: intent.revision!,
                  position: 0,
                  reason: "Projection verification failed after its automatic rebuild.",
                  resumePhase: "headers" as const,
                },
              }),
        });
        if (mismatches < 2) {
          await this.scheduleAlarm(1000, "repair");
          return { pending: true as const };
        }
        await this.clearWorkAlarm("repair");
        fail("Projection verification failed. The write fence remains active.", 503, "table_projection_mismatch");
      }
      const publishWatermark = {
        projected_revision: registry.projected_revision,
        table_revision: registry.table_revision,
      };
      setIntent({
        ...intent,
        phase: "publish",
        hashes: { canonicalHash: content.canonicalHash, projectionHash: content.projectionHash },
        publishWatermark,
      });
      this.requireActive();
      const published = await this.env.DB.batch([
        this.projectionGuard(revision, publishWatermark),
        this.env.DB.prepare("INSERT OR REPLACE INTO table_projection_context VALUES(?,?)").bind(
          initial.pageId,
          intent.generation,
        ),
        this.env.DB.prepare(
          "UPDATE table_state SET revision=? WHERE page_id=? AND EXISTS(SELECT 1 FROM table_authority WHERE page_id=? AND generation=? AND state='repairing' AND projected_revision<=?)",
        ).bind(intent.revision!, initial.pageId, initial.pageId, intent.generation, intent.revision!),
        this.env.DB.prepare(
          "UPDATE table_authority SET projected_revision=?,state='do' WHERE page_id=? AND generation=? AND state='repairing' AND projected_revision<=?",
        ).bind(intent.revision!, initial.pageId, intent.generation, intent.revision!),
        this.env.DB.prepare("DELETE FROM table_publication_guards WHERE page_id=?").bind(initial.pageId),
        this.env.DB.prepare("DELETE FROM table_projection_context WHERE page_id=?").bind(initial.pageId),
      ]).catch((error: unknown) => this.classifyProjectionFailure(error, revision, publishWatermark));
      if (!published[3]!.meta.changes || !published[2]!.meta.changes)
        return fail("Repair generation changed.", 409, "table_generation_conflict");
      return await this.finalizeRepair(intent, content);
    } catch (error) {
      if (!this.purged && !this.deletionIntent) {
        const current = this.meta();
        const pendingRepair = current.repairIntent;
        if (!pendingRepair) throw error;
        const code = (error as { code?: string }).code;
        if (
          code === "table_projection_blocked" ||
          (repairConflict(error) && (pendingRepair.version === REPAIR_INTENT_VERSION || pendingRepair.legacyRetry))
        ) {
          const pending = this.rows<PendingEvent>(
            "SELECT * FROM events WHERE revision>? ORDER BY revision LIMIT 1",
            current.projectedRevision,
          )[0];
          this.putMeta({
            ...current,
            repairIntent: {
              ...pendingRepair,
              phase: "blocked",
              ...(pendingRepair.version !== REPAIR_INTENT_VERSION && ownerRetry ? { legacyRetry: true } : {}),
              blocked: {
                revision: pending?.revision ?? current.revision,
                position: pending?.next_step ?? 0,
                reason: (error as Error).message.slice(0, 500),
                resumePhase:
                  pendingRepair.phase === "blocked"
                    ? (pendingRepair.blocked?.resumePhase ?? "drain")
                    : pendingRepair.phase,
              },
            },
          });
          await this.clearWorkAlarm("repair");
        } else if (repairConflict(error)) await this.clearWorkAlarm("repair");
        else if (pendingRepair.phase !== "blocked") await this.scheduleAlarm(10_000, "repair");
      }
      throw error;
    }
  }
  private async finalizeRepair(intent: RepairIntent, hashes: RepairHashes) {
    this.requireActive();
    const refresh = await this.ctx.storage.transaction(async () => {
      const current = this.meta();
      if (current.revision !== intent.revision || current.generation !== intent.generation)
        fail("Repair snapshot changed.", 409, "table_revision_conflict");
      delete current.repairIntent;
      this.putMeta({ ...current, projectedRevision: current.revision });
      this.ctx.storage.sql.exec("DELETE FROM projection_steps WHERE revision<=?", current.revision);
      const deadlines = this.deadlines();
      deadlines.repair = null;
      return this.queueTaskRefresh(current, deadlines);
    });
    this.startTaskRefresh(refresh);
    const { canonicalHash, projectionHash } = hashes;
    return { ...(await this.verification()), canonicalHash, projectionHash, consistent: true, projectionMatches: true };
  }
  private async queueTaskRefresh(
    { pageId, workspaceId }: Meta,
    deadlines: AlarmDeadlines,
  ): Promise<TaskRefreshAttempt> {
    const refreshId = crypto.randomUUID();
    // The immediate send runs after commit. Its retry is durable even if the first send never starts.
    deadlines.taskRefresh = { id: refreshId, nextAttemptAt: Date.now() + TASK_REFRESH_RETRY_MS };
    this.putDeadlines(deadlines);
    await this.armAlarm();
    return { refreshId, pageId, workspaceId };
  }
  private async startDueTaskRefresh() {
    const attempt = await this.ctx.storage.transaction<TaskRefreshAttempt | undefined>(async () => {
      if (this.purged || this.deletionIntent) return undefined;
      const deadlines = this.deadlines();
      const now = Date.now();
      if (!deadlines.taskRefresh || deadlines.taskRefresh.nextAttemptAt > now) return undefined;
      const { id: refreshId } = deadlines.taskRefresh;
      const { pageId, workspaceId } = this.meta();
      // Keep a wakeup for this delivery even if the object resets during the send.
      deadlines.taskRefresh.nextAttemptAt = now + TASK_REFRESH_RETRY_MS;
      this.putDeadlines(deadlines);
      await this.armAlarm();
      return { refreshId, pageId, workspaceId };
    });
    if (attempt) this.startTaskRefresh(attempt);
  }
  private startTaskRefresh(attempt: TaskRefreshAttempt) {
    if (!this.purged && !this.deletionIntent) this.ctx.waitUntil(this.sendTaskRefresh(attempt));
  }
  private async sendTaskRefresh({ refreshId, pageId, workspaceId }: TaskRefreshAttempt) {
    try {
      await broadcastWorkspaceEvent(this.env, workspaceId, {
        type: "task-list-invalidated",
        pageId,
        forceRefresh: true,
      });
      await this.ctx.storage.transaction(async () => {
        if (this.purged || this.deletionIntent) return;
        const deadlines = this.deadlines();
        if (deadlines.taskRefresh?.id !== refreshId) return;
        delete deadlines.taskRefresh;
        this.putDeadlines(deadlines);
        await this.armAlarm();
      });
    } catch (error) {
      logger.warn("table.repair.task_refresh_failed", "table", "Task list refresh failed.", { tableId: pageId }, error);
    }
  }
  private async deleteJobRow(request: Request) {
    if (request.method !== "POST") return fail("Use POST.", 405);
    const body = await request.json<{
      jobId: string;
      tableId: string;
      rowId: string;
      detailPageId: string;
      generation: number;
    }>();
    const meta = this.meta();
    const target = {
      tableId: id(body.tableId),
      rowId: id(body.rowId),
      detailPageId: id(body.detailPageId),
      generation: body.generation,
    };
    id(body.jobId);
    if (target.tableId !== meta.pageId || target.generation !== meta.generation)
      return fail("Deletion target generation changed.", 409, "table_generation_conflict");
    if (!meta.seeded) return fail("The table seed is not yet complete.", 503, "table_seed_pending");
    const userId = `deletion-job:${body.jobId}`;
    const command: TableCommand = {
      kind: "delete_row",
      operationId: `permanent-delete:${body.jobId}:${target.rowId}`,
      payload: { rowId: target.rowId },
    };
    const hash = await sha256Hex(canonicalJson(command));
    const authorize = async () => {
      const accepted = await this.env.DB.prepare(`SELECT job.workspace_id,authority.generation,authority.state
      FROM deletion_jobs job JOIN deletion_targets target ON target.job_id=job.id
      JOIN deletion_job_pages locked ON locked.job_id=job.id AND locked.page_id=?
      JOIN pages detail ON detail.id=locked.page_id AND detail.archived_at IS locked.archived_at AND detail.archive_operation_id IS locked.archive_operation_id
      JOIN pages list ON list.id=? AND list.workspace_id=job.workspace_id AND list.kind='table'
      JOIN table_authority authority ON authority.page_id=list.id
      WHERE job.id=? AND job.phase='rows' AND target.kind='table_row' AND json_extract(target.target,'$.tableId')=? AND json_extract(target.target,'$.rowId')=? AND json_extract(target.target,'$.detailPageId')=? AND json_extract(target.target,'$.generation')=? AND target.completed_at IS NULL`)
        .bind(
          target.detailPageId,
          target.tableId,
          body.jobId,
          target.tableId,
          target.rowId,
          target.detailPageId,
          target.generation,
        )
        .first<{ workspace_id: string; generation: number; state: string }>();
      if (
        !accepted ||
        accepted.workspace_id !== this.meta().workspaceId ||
        accepted.generation !== this.meta().generation
      )
        fail("Deletion target is unavailable.", 403, "table_forbidden");
      if (accepted.state === "repairing" || this.repairWork || this.meta().repairIntent) {
        await this.scheduleAlarm(1000);
        fail("Projection repair is running.", 503, "table_projection_repairing");
      }
      if (accepted.state !== "do") fail("Table is not ready.", 503, "table_seed_pending");
    };
    await authorize();
    const row = this.rows<StoredRow>("SELECT * FROM rows WHERE id=?", target.rowId)[0];
    if (row && row.detail_page_id !== target.detailPageId)
      return fail("Deletion target ownership changed.", 403, "table_forbidden");
    if (!row) {
      const receipt = this.rows<{ hash: string }>(
        "SELECT hash FROM receipts WHERE actor_id=? AND operation_id=?",
        userId,
        command.operationId,
      )[0];
      if (receipt) {
        if (receipt.hash !== hash)
          return fail("That operation ID describes a different command.", 409, "idempotency_key_reused");
      } else {
        const claim = await this.env.DB.prepare("SELECT page_id FROM table_id_claims WHERE kind='row' AND id=?")
          .bind(target.rowId)
          .first<{ page_id: string }>();
        if (claim?.page_id !== meta.pageId) return fail("Deletion target ownership changed.", 403, "table_forbidden");
      }
    }
    await this.scheduleAlarm(1000);
    await this.project();
    if (this.rows<StoredRow>("SELECT * FROM rows WHERE id=?", target.rowId).length) {
      await authorize();
      this.ctx.storage.transactionSync(() => {
        if (this.rows("SELECT id FROM rows WHERE id=?", target.rowId).length)
          this.command(
            {
              ...this.meta(),
              userId,
              deletionJob: body.jobId,
              allowDeleteDetail: true,
              taskMutation: true,
            },
            command,
            hash,
          );
      });
      try {
        await this.project();
      } catch {
        await this.scheduleAlarm(1000);
      }
    }
    const current = this.meta();
    return { ok: true, revision: current.revision, projectionPending: current.projectedRevision < current.revision };
  }
  private async discoverRepair(meta: Meta, attemptDeadline: number) {
    const result = await this.env.DB.prepare("SELECT generation,state FROM table_authority WHERE page_id=?")
      .bind(meta.pageId)
      .first<{ generation: number; state: string }>()
      .then(
        (registry) => ({ registry }),
        (error: unknown) => ({ error }),
      );
    if (this.purged || this.deletionIntent || this.repairWork) return;
    const current = this.meta(),
      deadlines = this.deadlines();
    if (current.repairIntent || current.generation !== meta.generation || deadlines.discovery !== attemptDeadline)
      return;
    if ("error" in result) {
      logger.warn(
        "table.repair.discovery_failed",
        "table",
        "Repair discovery could not read the D1 registry.",
        { tableId: meta.pageId },
        result.error,
      );
      // Back off from the failure, not from the start of a slow read.
      deadlines.discovery = Date.now() + 10_000;
      this.putDeadlines(deadlines);
      return;
    }
    deadlines.discovery = null;
    const { registry } = result;
    if (registry?.state === "repairing" && registry.generation === current.generation) {
      deadlines.repair = Date.now() + 1000;
      this.ctx.storage.transactionSync(() => {
        this.putMeta({
          ...current,
          repairIntent: { generation: current.generation, version: REPAIR_INTENT_VERSION, phase: "fence" },
        });
        this.putDeadlines(deadlines);
      });
      await this.resumeRepair();
      return;
    }
    if ((deadlines.projection ?? Infinity) <= Date.now()) deadlines.projection = null;
    this.putDeadlines(deadlines);
    await this.project();
  }
  override async alarm() {
    await this.initializeDeadlines();
    if ((this.deadlines().taskRefresh?.nextAttemptAt ?? Infinity) <= Date.now()) await this.startDueTaskRefresh();
    if (this.env.AUDIT_ENABLED === "true") {
      try {
        if (await flushLocalAudit(this.env, this.ctx.storage.sql)) await this.scheduleAlarm(1000);
      } catch {
        await this.scheduleAlarm(10000);
      }
    }
    this.expireSockets();
    if (this.purged || this.deletionIntent) {
      await this.armAlarm();
      return;
    }
    const meta = this.meta(),
      deadlines = this.deadlines(),
      now = Date.now();
    const repairDue = deadlines.repair !== null && deadlines.repair <= now;
    const projectionDue = deadlines.projection !== null && deadlines.projection <= now;
    if (meta.repairIntent) {
      if (!repairDue) {
        await this.armAlarm();
        return;
      }
      if (this.repairWork) {
        await this.scheduleAlarm(1000, "repair");
        return;
      }
      const format = repairFormat(meta.repairIntent.version);
      if (
        meta.repairIntent.phase === "blocked" ||
        format === "unsupported" ||
        (format === "legacy" && !meta.repairIntent.legacyRetry)
      ) {
        await this.clearWorkAlarm("repair");
        return;
      }
      // Leave the due checkpoint eligible until performRepair advances or clears its deadline.
      if (projectionDue) deadlines.projection = null;
    } else {
      if (repairDue) deadlines.repair = null;
      const discovery = deadlines.discovery ?? null;
      const workDue = discovery === null ? repairDue || projectionDue : discovery <= now;
      if (!workDue) {
        if (repairDue) this.putDeadlines(deadlines);
        await this.armAlarm();
        return;
      }
      if (projectionDue) deadlines.projection = null;
      // Persist a wakeup before reading D1 so discovery survives a reset.
      deadlines.discovery = meta.seeded ? now + 10_000 : null;
    }
    this.putDeadlines(deadlines);
    try {
      if (meta.repairIntent) await this.resumeRepair();
      else if (typeof deadlines.discovery === "number") {
        await this.armAlarm();
        await this.discoverRepair(meta, deadlines.discovery);
      } else await this.project();
    } catch (error) {
      if (
        !repairConflict(error) &&
        !this.purged &&
        !this.deletionIntent &&
        this.meta().repairIntent?.phase !== "blocked"
      )
        await this.scheduleAlarm(10_000, this.meta().repairIntent ? "repair" : "projection");
    } finally {
      await this.armAlarm();
    }
  }
  private expireSockets() {
    let next = Infinity;
    for (const socket of this.ctx.getWebSockets()) {
      if (socket.readyState !== WebSocket.OPEN) continue;
      const actor = socket.deserializeAttachment() as TableActor | null;
      if (!validSocketGrant(actor)) socket.close(4401, "Authorization expired. Reconnect to continue.");
      else next = Math.min(next, actor.socketExpiresAt);
    }
    return next;
  }
  override async webSocketMessage(socket: WebSocket) {
    if (socket.readyState !== WebSocket.OPEN) return;
    const grant = socket.deserializeAttachment() as TableActor | null;
    if (!validSocketGrant(grant)) {
      socket.close(4401, "Authorization expired. Reconnect to continue.");
      return;
    }
    const actor = { ...grant, expiresAt: Math.min(grant.socketExpiresAt, Date.now() + 60_000) };
    try {
      await this.authorize(
        new Request("https://table.internal/query", {
          headers: {
            "x-table-actor": JSON.stringify(actor),
            "x-table-signature": await tableActorSignature(this.env.BETTER_AUTH_SECRET, actor),
          },
        }),
        false,
      );
      socket.send(this.ready(grant));
    } catch {
      socket.close(1008, "Access expired.");
    }
  }
}

/** Bulk inserts bind JSON pages instead of issuing one D1 query per cell. Keep effects in order. */
function compactProjection(statements: ProjectionStatement[]): ProjectionStatement[] {
  const result: ProjectionStatement[] = [];
  let chunk: ProjectionStatement[] = [];
  let bytes = 0;
  const flush = () => {
    if (!chunk.length) return;
    const first = chunk[0]!;
    const match =
      /^INSERT INTO (table_cells|table_rows|table_row_pages|table_columns|table_select_options|table_computed_cells|table_people)\(([^)]+)\) VALUES\(([^)]+)\)(.*)$/.exec(
        first.sql,
      );
    if (chunk.length === 1 || !match) result.push(...chunk);
    else
      result.push({
        sql: `INSERT INTO ${match[1]}(${match[2]}) SELECT ${first.binds.map((_, index) => `json_extract(value,'$[${index}]')`).join(",")} FROM json_each(?) WHERE 1 ${match[4]}`,
        binds: [JSON.stringify(chunk.map((item) => item.binds))],
      });
    chunk = [];
    bytes = 0;
  };
  for (const statement of statements) {
    const size = JSON.stringify(statement.binds).length;
    if (chunk.length && (chunk[0]!.sql !== statement.sql || chunk.length >= 100 || bytes + size > 500000)) flush();
    if (
      /^INSERT INTO (table_cells|table_rows|table_row_pages|table_columns|table_select_options|table_computed_cells|table_people)\([^)]+\) VALUES\([^)]+\)/.test(
        statement.sql,
      )
    ) {
      chunk.push(statement);
      bytes += size;
    } else {
      flush();
      result.push(statement);
    }
  }
  flush();
  return result;
}

function prerequisiteJson(value: string) {
  try {
    const parsed = JSON.parse(value);
    if (!parsed || typeof parsed !== "object") fail("Invalid prerequisite JSON.", 503, "table_projection_blocked");
    return parsed;
  } catch {
    return fail("Invalid prerequisite JSON.", 503, "table_projection_blocked");
  }
}
const PROJECTION_NUMERIC_FIELDS = new Set([
  "position",
  "created_at",
  "updated_at",
  "property_revision",
  "property_generation",
  "row_revision",
  "cell_revision",
  "revision",
  "number_value",
  "boolean_value",
]);
const PROJECTION_NULLABLE_FIELDS = new Set([
  "created_by",
  "updated_by",
  "owner_id",
  "color",
  "text_value",
  "text_search_value",
  "number_value",
  "boolean_value",
  "date_value",
  "select_value",
]);
function validProjectionRecord(record: Prerequisite) {
  return record.columns.every((field, index) => {
    const value = record.binds[index];
    if (value === null) return PROJECTION_NULLABLE_FIELDS.has(field);
    if (PROJECTION_NUMERIC_FIELDS.has(field)) return typeof value === "number" && Number.isFinite(value);
    if (typeof value !== "string") return false;
    if (
      [
        "id",
        "page_id",
        "row_id",
        "column_id",
        "user_id",
        "owner_id",
        "created_by",
        "updated_by",
        "select_value",
      ].includes(field)
    )
      return TABLE_ID_PATTERN.test(value);
    return true;
  });
}
function insertRecords(statement: ProjectionStatement): Prerequisite[] {
  const match =
    /^INSERT INTO (table_columns|table_select_options|table_rows|table_row_pages|table_cells|table_computed_cells|table_views|table_people)\(([^)]+)\) (VALUES\([^)]+\)|SELECT .* FROM json_each\(\?\) WHERE 1)/.exec(
      statement.sql,
    );
  if (!match) return [];
  const columns = match[2]!.split(",");
  const template = PROJECTION_INSERT_SQL[match[1] as keyof typeof PROJECTION_INSERT_SQL];
  const compacted = template.replace(
    /VALUES\([^)]+\)/,
    `SELECT ${columns.map((_, index) => `json_extract(value,'$[${index}]')`).join(",")} FROM json_each(?) WHERE 1 `,
  );
  if (statement.sql !== template && statement.sql !== compacted) return [];
  const values = match[3]!.startsWith("VALUES") ? [statement.binds] : prerequisiteJson(String(statement.binds[0]));
  if (!Array.isArray(values) || values.some((row) => !Array.isArray(row) || row.length !== columns.length))
    return fail("Invalid persisted projection artifact.", 503, "table_projection_blocked");
  const records = values.map((binds) => ({ table: match[1]!, columns, binds }));
  if (records.some((record) => !validProjectionRecord(record)))
    return fail("Invalid persisted projection bind.", 503, "table_projection_blocked");
  return records;
}
function prerequisiteKey(record: Prerequisite) {
  return `${record.table}:${record.binds[record.columns.indexOf(record.table === "table_row_pages" ? "row_id" : "id")]}`;
}
function recordValue(record: Prerequisite, name: string) {
  return record.binds[record.columns.indexOf(name)];
}
function chunkPrerequisites(records: Prerequisite[]): string[] {
  const chunks: string[] = [];
  let group: Prerequisite[] = [],
    bytes = 16;
  const flush = () => {
    if (group.length) chunks.push(JSON.stringify({ records: group }));
    group = [];
    bytes = 16;
  };
  // Ordinary records share a chunk; only oversized entries are fragmented.
  const length = Math.floor((PROJECTION_MAX_BYTES - 256) / 6);
  for (const [entry, record] of records.entries()) {
    const serialized = JSON.stringify(record),
      size = new TextEncoder().encode(serialized).byteLength;
    if (size + 16 <= PROJECTION_MAX_BYTES) {
      if (bytes + size + 1 > PROJECTION_MAX_BYTES) flush();
      group.push(record);
      bytes += size + 1;
      continue;
    }
    flush();
    const parts = Math.ceil(serialized.length / length);
    for (let part = 0; part < parts; part++) {
      const value = JSON.stringify({ entry, part, parts, data: serialized.slice(part * length, (part + 1) * length) });
      if (new TextEncoder().encode(value).byteLength > PROJECTION_MAX_BYTES)
        return fail("Prerequisite exceeds the projection payload limit.", 422, "table_projection_limit");
      chunks.push(value);
    }
  }
  flush();
  return chunks;
}
type ProjectedEntity = { kind: "row" | "column" | "option" | "view"; id: string };

/** Entity deletions whose D1 triggers invalidate publications and forms; `id` is the bind holding the entity ID. */
const ENTITY_DELETIONS: Record<string, { kind: ProjectedEntity["kind"]; id: number }> = {
  [DELETE_PROJECTED_ROW]: { kind: "row", id: 0 },
  "DELETE FROM table_columns WHERE id=? AND page_id=?": { kind: "column", id: 0 },
  "DELETE FROM table_select_options WHERE id=? AND column_id=?": { kind: "option", id: 0 },
  "DELETE FROM table_views WHERE page_id=? AND id=?": { kind: "view", id: 1 },
};
function projectedDeletion(statement: ProjectionStatement, pageId: string): ProjectedEntity | undefined {
  const entity = ENTITY_DELETIONS[statement.sql];
  if (!entity || !pureProjection(statement, pageId)) return undefined;
  return { kind: entity.kind, id: statement.binds[entity.id] as string };
}
function pureProjection(statement: ProjectionStatement, pageId: string) {
  if (relationProjectionIsPure(statement, pageId)) return true;
  if (insertRecords(statement).length) return true;
  const patterns: Record<string, { count: number; page?: number; json?: number }> = {
    "DELETE FROM table_columns WHERE id=? AND page_id=?": { count: 2, page: 1 },
    "DELETE FROM table_select_options WHERE id=? AND column_id=?": { count: 2 },
    [DELETE_PROJECTED_ROW]: { count: 2, page: 1 },
    "DELETE FROM table_views WHERE page_id=? AND id=?": { count: 2, page: 0 },
    "DELETE FROM table_computed_cells WHERE row_id=?": { count: 1 },
    "DELETE FROM table_computed_cells WHERE row_id IN (SELECT value FROM json_each(?))": { count: 1, json: 0 },
    [COMPUTED_DELETE_SQL]: { count: 2, page: 1, json: 0 },
  };
  const pattern = patterns[statement.sql];
  if (
    !pattern ||
    statement.binds.length !== pattern.count ||
    (pattern.page !== undefined && statement.binds[pattern.page] !== pageId)
  )
    return false;
  return statement.binds.every((value, index) => {
    if (index === pattern.json) return isTableIdList(value);
    return typeof value === "string" && TABLE_ID_PATTERN.test(value);
  });
}
function bookkeepingProjection(statement: ProjectionStatement) {
  if (
    statement.sql ===
    "INSERT INTO page_contributors(page_id,user_id,first_edit_at,last_edit_at) VALUES(?,?,?,?) ON CONFLICT(page_id,user_id) DO UPDATE SET last_edit_at=max(last_edit_at,excluded.last_edit_at)"
  )
    return (
      statement.binds.length === 4 &&
      typeof statement.binds[0] === "string" &&
      typeof statement.binds[1] === "string" &&
      typeof statement.binds[2] === "number" &&
      Number.isFinite(statement.binds[2]) &&
      typeof statement.binds[3] === "number" &&
      Number.isFinite(statement.binds[3])
    );
  return (
    statement.sql === "UPDATE pages SET updated_by=?,updated_at=? WHERE id=?" &&
    statement.binds.length === 3 &&
    (statement.binds[0] === null || typeof statement.binds[0] === "string") &&
    typeof statement.binds[1] === "number" &&
    Number.isFinite(statement.binds[1]) &&
    typeof statement.binds[2] === "string"
  );
}
function projectionConstraint(error: unknown): "table_publication_conflict" | "missing_parent" | "ownership" | null {
  const seen = new Set<unknown>();
  while (error && typeof error === "object" && !seen.has(error)) {
    seen.add(error);
    const candidate = error as { message?: unknown; cause?: unknown };
    const message =
      typeof candidate.message === "string"
        ? candidate.message
            .replace(/^D1_ERROR: /, "")
            .replace(/: SQLITE_CONSTRAINT(?:_[A-Z]+)?(?: \(extended: SQLITE_CONSTRAINT_[A-Z]+\))?$/, "")
        : "";
    if (message === "CHECK constraint failed: table_publication_conflict") return "table_publication_conflict";
    if (message === "FOREIGN KEY constraint failed") return "missing_parent";
    if (
      [
        "table_cell_scope",
        "table_id_collision",
        "UNIQUE constraint failed: table_row_pages.row_id",
        "UNIQUE constraint failed: table_row_pages.page_id",
      ].includes(message)
    )
      return "ownership";
    error = candidate.cause;
  }
  return null;
}
function missingProjectionParent(error: unknown) {
  return (error as { code?: string })?.code === "table_projection_missing_parent";
}

/** Old compaction grouped unlike INSERTs across chunk boundaries. Only reorder
 * recognized INSERT segments; effects and all other statements remain barriers. */
function normalizeLegacyProjection(statements: ProjectionStatement[]): ProjectionStatement[] {
  const order = [
    "table_columns",
    "table_select_options",
    "table_rows",
    "table_cells",
    "table_computed_cells",
    "table_people",
  ];
  const result: ProjectionStatement[] = [];
  let inserts: Array<{ statement: ProjectionStatement; rank: number }> = [];
  const flush = () => {
    result.push(...inserts.sort((a, b) => a.rank - b.rank).map((item) => item.statement));
    inserts = [];
  };
  for (const statement of statements) {
    const table =
      /^INSERT INTO (table_cells|table_rows|table_columns|table_select_options|table_computed_cells|table_people)\([^)]+\) (?:VALUES\(|SELECT .* FROM json_each\(\?\) WHERE 1 )/.exec(
        statement.sql,
      )?.[1];
    if (table) inserts.push({ statement, rank: order.indexOf(table) });
    else {
      flush();
      result.push(statement);
    }
  }
  flush();
  return result;
}

/** A projection may be larger than one D1 request. Progress is durable and every step is replayable. */
function projectionBatches(statements: ProjectionStatement[]): ProjectionStatement[][] {
  const result: ProjectionStatement[][] = [];
  let batch: ProjectionStatement[] = [];
  let bytes = 0;
  for (const statement of statements) {
    const size = JSON.stringify(statement).length;
    if (batch.length && (batch.length >= 200 || bytes + size > PROJECTION_MAX_BYTES)) {
      result.push(batch);
      batch = [];
      bytes = 0;
    }
    batch.push(statement);
    bytes += size;
  }
  if (batch.length) result.push(batch);
  return result;
}
