import { FormsControl } from "./FormsControl";
import { SlackTableControl } from "./SlackTableControl";
import {
  captureTableViewSubmission,
  acknowledgeTableViewSubmission,
  acknowledgeTableViewGroup,
  tableViewSubmissionCurrent,
  type TableViewSubmission,
  createTableViewCache,
  TableViewStateContext,
  useTableViewState,
} from "./table-view-state";
import { CellDraftPersistenceRetry } from "./CellDraftPersistenceRetry";
import { useOnlineStatus } from "./online-status";
import { useTableSearch } from "./use-table-search";
import { settleTableMutation, connectedMutationReads } from "./table-mutation-lifecycle";
import { isTablePermissionCode } from "./table-access";
import { tableMutationNotice } from "./table-mutation-notice";
import { RelationPanel } from "./RelationPanel";
import { useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ClientMemberContext, Page } from "../shared/types";
import {
  TABLE_COLUMN_TYPES,
  metadataColumns,
  allowedCalculationKinds,
  type CollaborativeColumn,
  type CollaborativeRow,
  type TableCommand,
  type TableCommandResult,
  type TableQueryResult,
  type TableValue,
  type TableView,
  type TableFilter,
} from "../shared/table-protocol";
import { type CalculationKind } from "../shared/table-computed";
import { isErrorCell, format, type FormulaTypeOptions } from "../shared/formula";
import { api, apiErrorMessage, ApiClientError, isPageNotFoundError, json } from "./api";
import { taskColumns } from "../shared/tasks";
import { tableWorkspaceChange } from "./table-workspace-change";
import { calendarDay } from "../shared/table-calendar";
import {
  addDays,
  DEFAULT_TIMELINE,
  timelineDateZones,
  validateTimelineRange,
  DEPENDENCY_SHIFTS,
  TIMELINE_ZOOMS,
  type DependencyShift,
  type TimelineSettings,
  type TimelineZoom,
} from "../shared/table-timeline";
import type { RelationDefinition } from "../shared/table-relations";
import { TableTimeline } from "./TableTimeline";
import "./collaborative-table.css";

import {
  CellDraftMap,
  cellDraftKey as draftKey,
  useMissingCellDraftRowIds,
  useCellDraft,
  type CellDraft,
  type StoredCellDraft,
} from "./cell-drafts";
import { CellDraftRecovery } from "./CellDraftRecovery";
import {
  linkedTableReads,
  type LinkedTableContinuation,
  type CanonicalTableContinuation,
  type TableReadContext,
  type TableReadIntent,
  type LinkedTableReadOutcome,
} from "./linked-table-reads";
import { isTableReadConflict, readLinkedTable, type TableReadWindow } from "./linked-table-query";
import { readTableCoverage, type TableCoverage } from "../shared/table-coverage";
import { tableConnection } from "./table-connection";
import { useRealtimeAccessAccount } from "./realtime-access-status";
import type { TableDraftRows } from "../shared/table-protocol";
export type CollaborativeTableProps = {
  page: Pick<Page, "id" | "title" | "taskList">;
  member: ClientMemberContext;
  metadata?: ReactNode;
  onSelectPage: (id: string) => void;
  queryBase?: string | undefined;
  initialViewId?: string;
  onViewChanged?: (id: string) => void;
  embedded?: boolean;
};
type TableFetchOptions = {
  signal?: AbortSignal;
  intent?: TableReadIntent;
  context?: TableReadContext;
};
type TableOwner = { account: string; incarnation: unknown; host: string; tableId: string };
const sameTableOwner = (left: TableOwner, right: TableOwner) =>
  left.account === right.account &&
  left.incarnation === right.incarnation &&
  left.host === right.host &&
  left.tableId === right.tableId;
type AppliedTableRead = {
  coverage: TableCoverage;
  owner: TableOwner;
  queryIdentity: string;
  verification: number;
  request: number;
};
type CommitVerification = { operation: MutationNotice; coverage?: TableCoverage | undefined; afterRequest: number };
type MutationNotice = {
  sequence: number;
  owner: TableOwner;
  operationId: string;
  target: string;
  message: string;
  submission?: CellDraftSubmission | undefined;
};
type MutationOutcome =
  | {
      kind: "success";
      coverage?: TableCoverage | undefined;
      message?: string | undefined;
      result?: Record<string, unknown>;
    }
  | { kind: "failure"; error?: { status: number; code: string; message: string; fallback: boolean; notSent: boolean } };
type MutationResult = "committed" | "rejected" | "uncertain" | "suspended" | "retired";
type MutationSuccessIntent = {
  acknowledgements?: Array<TableViewSubmission | undefined>;
  acknowledgementGroup?: Array<TableViewSubmission | undefined>;
  deletedViewId?: string;
  /** Receives a committed command's result, for follow-ups such as undo. */
  onResult?: (result: Record<string, unknown>) => void;
};
type TableMutationCommand = (
  kind: TableCommand["kind"],
  payload: Record<string, unknown>,
  globalRevision?: boolean,
  success?: MutationSuccessIntent,
) => Promise<boolean>;
type MutationRun = {
  operation: MutationNotice;
  phase: "network" | "handling" | "settled";
  request: SavedRetry;
  outcome?: MutationOutcome;
};
function mutationFailure(cause: unknown): MutationOutcome {
  return {
    kind: "failure",
    ...(cause instanceof ApiClientError
      ? {
          error: {
            status: cause.status,
            code: cause.code,
            message: apiErrorMessage(cause, ""),
            fallback: cause.messageFromFallback,
            notSent: cause.notSent,
          },
        }
      : {}),
  };
}
type SavedRetry = {
  owner: TableOwner;
  submission?: CellDraftSubmission | undefined;
  success: MutationSuccessIntent;
  message: string;
} & (
  | { kind: "command"; command: TableCommand }
  | { kind: "task"; body: Record<string, unknown>; rowId?: string | undefined }
);
const busyMessage = "A save is already in progress. Wait for it to finish.";
const readinessMessage =
  "Editing is temporarily unavailable. Your changes are preserved. Wait for verification or refresh the table.";
function accessFailure(cause: unknown, fromRead: boolean): "denied" | "verify" | "other" {
  if (isPageNotFoundError(cause)) return "denied";
  if (!(cause instanceof ApiClientError)) return "other";
  if (cause.status === 401) return "denied";
  if (cause.status !== 403) return "other";
  if (["table_forbidden", "forbidden"].includes(cause.code)) return "denied";
  if (isTablePermissionCode(cause.code)) return "verify";
  return fromRead ? "denied" : "verify";
}
type CellDraftSubmission = {
  kind: "draft";
  map: CellDraftMap;
  key: string;
  version: string;
  operationId: string;
  submissionRevision?: number | undefined;
};
type CellSaveContext = CellDraftSubmission | { kind: "independent"; operationId: string };
function captureSubmission(map: CellDraftMap, key: string, draft?: CellDraft): CellDraftSubmission | undefined {
  return draft?.changed && draft.version && draft.operationId
    ? {
        kind: "draft",
        map,
        key,
        version: draft.version,
        operationId: draft.operationId,
        submissionRevision: draft.submissionRevision,
      }
    : undefined;
}

/** Shared host/source renderer. A linked host uses its permission-checking endpoint for every read/write. */
export function CollaborativeTablePage({
  page,
  member,
  metadata,
  onSelectPage,
  queryBase,
  initialViewId,
  onViewChanged,
  embedded = false,
}: CollaborativeTableProps) {
  const base = queryBase ?? `/api/tables/${page.id}/query`;
  const commandsPath = queryBase ? `${queryBase}/commands` : `/api/tables/${page.id}/commands`;
  const online = useOnlineStatus();
  const account = `${member.user.id}\0${member.workspace?.id ?? "workspace"}`;
  const incarnation = useRealtimeAccessAccount();
  const host = queryBase ?? page.id;
  const [viewId, setViewId] = useState(initialViewId ?? "");
  const previousInitialView = useRef(initialViewId);
  useLayoutEffect(() => {
    if (previousInitialView.current === initialViewId) return;
    previousInitialView.current = initialViewId;
    setViewId(initialViewId ?? "");
  }, [initialViewId]);
  const currentOwner = useMemo(
    () => ({ account, incarnation, host, tableId: page.id }),
    [account, incarnation, host, page.id],
  );
  const [cacheLifetime, setCacheLifetime] = useState(() => ({ owner: currentOwner, cache: createTableViewCache() }));
  let viewCache = cacheLifetime.cache;
  if (!sameTableOwner(cacheLifetime.owner, currentOwner)) {
    viewCache = createTableViewCache();
    setCacheLifetime({ owner: currentOwner, cache: viewCache });
  }
  const previousViewCache = useRef(viewCache);
  const viewState = viewCache.view(viewId);

  const ownership = useRef({
    request: 0,
    verification: 0,
    ready: false,
    verifiedQuery: false,
    generation: 0,
    minimumGeneration: 0,
    applied: null as AppliedTableRead | null,
    authorizedGeneration: null as number | null,
    canEdit: false,
    role: member.role,
  });
  useLayoutEffect(() => {
    ownership.current.role = member.role;
  }, [member.role]);
  const canonicalPrefix = useRef({ id: 0, window: null as TableReadWindow | null });
  const connectionPermit = useRef<() => boolean>(() => true);
  const mutationRun = useRef<MutationRun | null>(null);
  const mutationHandlers = useRef({
    connect: () => {},
    replay: () => {},
    apply: async (_run: MutationRun): Promise<MutationResult> => "suspended",
  });
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  const noticeSequence = useRef(0);
  const dismissedNotice = useRef(0);
  const [mutationNotice, setMutationNotice] = useState<MutationNotice | null>(null);
  const [saveExplanation, setSaveExplanation] = useState<MutationNotice | null>(null);
  const [saveRefreshStatus, setSaveRefreshStatus] = useState("");
  const [freshnessStatus, setFreshnessStatus] = useState("");
  const [blocked, setBlocked] = useState("");
  const commitRequirement = useRef<CommitVerification | null>(null);
  const [commitNeedsCoverage, setCommitNeedsCoverage] = useState(false);
  const [connectionReady, setConnectionReady] = useState(false);
  const [authorizedGeneration, setAuthorizedGeneration] = useState<number | null>(null);
  const [data, setData] = useState<TableQueryResult | null>(null);
  /** After a reschedule moves waiting rows, offers to put them all back. */
  const [timelineNotice, setTimelineNotice] = useState<{
    viewId: string;
    generation: number;
    message: string;
    undo?: {
      operationId: string;
      dateColumns: { start: string; end: string | null };
      rows: Array<{ rowId: string; values: Record<string, TableValue>; expectedCellRevisions: Record<string, number> }>;
    };
  } | null>(null);
  const [panel, setPanel] = useTableViewState<"view" | "properties" | null>("panel", null, viewState);
  const [savedRetry, setRetry] = useState<SavedRetry | null>(null);
  const linkedWindow = useRef<TableReadWindow | null>(null);
  const [readSnapshot, setReadSnapshot] = useState<TableReadWindow | null>(null);
  const linkedReads = useRef<ReturnType<typeof linkedTableReads<TableQueryResult>> | null>(null);
  const mutationCoordinator = useRef<{
    owner: TableOwner;
    reads: NonNullable<typeof linkedReads.current>;
  } | null>(null);
  const publishLinkedWindow = useCallback((value: TableReadWindow | null) => {
    linkedWindow.current = value;
    setReadSnapshot(value);
  }, []);
  const publishReadiness = useCallback((value: boolean) => {
    const ready = value && ownership.current.verifiedQuery;
    ownership.current.ready = ready;
    setConnectionReady(ready);
  }, []);
  const recordAuthorization = useCallback((generation: number) => {
    ownership.current.authorizedGeneration = generation;
    setAuthorizedGeneration(generation);
  }, []);
  const advanceGeneration = useCallback((coverage?: TableCoverage) => {
    if (!coverage || coverage.generation <= ownership.current.minimumGeneration) return false;
    ownership.current.minimumGeneration = coverage.generation;
    setTimelineNotice((notice) => (notice && notice.generation < coverage.generation ? null : notice));
    return coverage.generation !== ownership.current.generation;
  }, []);
  const retireVerification = useCallback(
    (mode: "invalidate" | "suspend" | "denied" | "retire") => {
      if (mode !== "suspend") {
        ownership.current.verification++;
        ownership.current.verifiedQuery = false;
      }
      publishReadiness(false);
      if (mode === "denied" || mode === "retire") {
        ownership.current.request++;
        canonicalPrefix.current = { id: canonicalPrefix.current.id + 1, window: null };
        publishLinkedWindow(null);
        if (mode === "denied") {
          ownership.current.canEdit = false;
          setData(null);
          setTimelineNotice(null);
          setRetry(null);
        }
      } else {
        if (linkedWindow.current?.verified) publishLinkedWindow({ ...linkedWindow.current, verified: false });
        const prefix = canonicalPrefix.current;
        if (prefix.window?.verified) prefix.window = { ...prefix.window, verified: false };
      }
    },
    [publishLinkedWindow, publishReadiness],
  );
  const retryLifetime = useRef({ account, incarnation, host, tableId: page.id });
  useLayoutEffect(() => {
    const previous = retryLifetime.current;
    if (sameTableOwner(previous, currentOwner)) return;
    retryLifetime.current = currentOwner;
    ownership.current.minimumGeneration = 0;
    commitRequirement.current = null;
    setCommitNeedsCoverage(false);
    setMutationNotice((value) => (value === null ? value : null));
    setSaveExplanation(null);
    setTimelineNotice(null);
    setSaveRefreshStatus("");
    setFreshnessStatus("");
    setBlocked("");
    mutationRun.current = null;
    busyRef.current = false;
    setBusy(false);
    setRetry((value) => (value === null ? value : null));
  }, [currentOwner]);
  const retry = savedRetry && sameTableOwner(savedRetry.owner, currentOwner) ? savedRetry : null;
  const drafts = useMemo(
    () => new CellDraftMap({ account, host, tableId: page.id, generation: data?.generation ?? 0 }),
    [account, host, page.id, data?.generation],
  );
  const [verifiedDraftRows, setVerifiedDraftRows] = useState<TableDraftRows | null>(null);
  const loadedRowIds = useMemo(() => new Set(data?.rows.map((row) => row.id)), [data?.rows]);
  const missingDraftIds = useMissingCellDraftRowIds(drafts.scope, loadedRowIds);
  const draftGeneration = data?.generation,
    draftRevision = data?.revision;
  useEffect(() => {
    if (draftGeneration === undefined || missingDraftIds === "[]" || !online) return undefined;
    const controller = new AbortController();
    const ids = JSON.parse(missingDraftIds) as string[];
    void (async () => {
      const results: TableDraftRows[] = [];
      for (let offset = 0; offset < ids.length; offset += 100)
        results.push(
          await api<TableDraftRows>(queryBase ? `${queryBase}/draft-rows` : `/api/tables/${page.id}/draft-rows`, {
            method: "POST",
            readOnly: true,
            body: json({ rowIds: ids.slice(offset, offset + 100) }),
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
          }),
        );
      const first = results[0];
      if (
        !controller.signal.aborted &&
        first &&
        results.every((value) => value.generation === draftGeneration && value.revision === draftRevision)
      )
        setVerifiedDraftRows({
          ...first,
          rows: results.flatMap((value) => value.rows),
          missingRowIds: results.flatMap((value) => value.missingRowIds),
        });
    })().catch(() => {
      /* Failed reads never establish deletion. */
    });
    return () => controller.abort();
  }, [draftGeneration, draftRevision, missingDraftIds, online, page.id, queryBase]);

  const [searchDraft, setSearchDraft] = useTableViewState("query", "", viewState);
  const [month, setMonth] = useTableViewState("month", () => new Date().toISOString().slice(0, 7), viewState);
  const [timelineOpenedAt] = useState(Date.now);
  const [timelineAnchor, setTimelineAnchor] = useTableViewState("timelineAnchor", "today", viewState);
  const searchContext = useMemo(
    () => ({ base, viewId, month, timelineAnchor, owner: currentOwner }),
    [base, viewId, month, timelineAnchor, currentOwner],
  );
  const search = useTableSearch(searchDraft, setSearchDraft, searchContext);
  const query = search.query;
  const pendingSearch = search.pendingNow;
  const detachSearch = search.detach;
  // React runs this cleanup when the actual input is detached.
  const searchInput = useCallback(() => detachSearch, [detachSearch]);
  const queryIdentity = JSON.stringify([base, viewId, query, month, timelineAnchor]);
  const queryOwner = useRef({ queryIdentity, account, incarnation, host, tableId: page.id });
  const [error, setError] = useState("");
  const reportMutation = (notice: MutationNotice, message: string) => {
    if (!sameTableOwner(notice.owner, retryLifetime.current) || notice.sequence <= dismissedNotice.current) return;
    setMutationNotice((current) => (current && current.sequence > notice.sequence ? current : { ...notice, message }));
  };
  const resolveMutation = (notice: MutationNotice) => {
    if (!sameTableOwner(notice.owner, retryLifetime.current)) return;
    setMutationNotice((current) =>
      current && current.sequence <= notice.sequence && current.target === notice.target ? null : current,
    );
  };
  const [newTitle, setNewTitle] = useTableViewState("title", "", viewState);
  const active = useRef(false);
  const editable = Boolean(
    online &&
    !search.pending &&
    !commitNeedsCoverage &&
    connectionReady &&
    (queryBase || authorizedGeneration === data?.generation) &&
    member.role !== "viewer" &&
    data?.canEdit !== false,
  );
  const canCommit = useCallback(
    () =>
      active.current &&
      navigator.onLine &&
      !document.hidden &&
      !pendingSearch() &&
      ownership.current.ready &&
      ownership.current.canEdit &&
      ownership.current.role !== "viewer" &&
      !busyRef.current &&
      !commitRequirement.current &&
      connectionPermit.current() &&
      sameTableOwner(queryOwner.current, currentOwner) &&
      queryOwner.current.queryIdentity === queryIdentity &&
      (Boolean(queryBase) || ownership.current.authorizedGeneration === ownership.current.generation),
    [currentOwner, queryBase, queryIdentity, pendingSearch],
  );
  const taskList = Boolean(page.taskList || data?.taskList);
  const tasksPath = queryBase ? `${queryBase}/tasks` : `/api/task-lists/${page.id}/tasks`;
  const discardDenied = useCallback(
    (cause: unknown, fromRead = false) => {
      if (accessFailure(cause, fromRead) !== "denied") return false;
      retireVerification("denied");
      if (!fromRead) linkedReads.current?.recoverDenied();
      return true;
    },
    [retireVerification],
  );
  const settleVerification = useCallback((applied: AppliedTableRead | null, verified = false) => {
    if (
      !applied ||
      !sameTableOwner(applied.owner, retryLifetime.current) ||
      applied.queryIdentity !== queryOwner.current.queryIdentity ||
      applied.verification !== ownership.current.verification
    )
      return;
    const commit = commitRequirement.current;
    if (
      commit &&
      sameTableOwner(commit.operation.owner, applied.owner) &&
      (commit.coverage
        ? (commit.coverage.generation === applied.coverage.generation &&
            applied.coverage.revision >= commit.coverage.revision) ||
          (verified && applied.coverage.generation > commit.coverage.generation)
        : applied.request > commit.afterRequest)
    ) {
      commitRequirement.current = null;
      if (noticeSequence.current === commit.operation.sequence) setSaveRefreshStatus("");
    }
    setCommitNeedsCoverage(Boolean(commitRequirement.current));
  }, []);
  const reportRefreshFailure = useCallback((commit: CommitVerification | null, denied: boolean) => {
    if (
      commit &&
      commitRequirement.current === commit &&
      active.current &&
      sameTableOwner(commit.operation.owner, retryLifetime.current) &&
      noticeSequence.current === commit.operation.sequence
    )
      setSaveRefreshStatus(
        denied
          ? "Saved. Access to the table could not be confirmed."
          : "Saved. The latest table data could not be refreshed. Retrying…",
      );
  }, []);
  const fetchTable = useCallback(
    async function fetchTable({ signal, intent, context }: TableFetchOptions = {}): Promise<
      LinkedTableReadOutcome<TableQueryResult>
    > {
      const prefixProof = canonicalPrefix.current;
      const ownsPrefix = () =>
        intent?.kind !== "page" ||
        (intent.queryIdentity === queryIdentity &&
          prefixProof.id === canonicalPrefix.current.id &&
          intent.generation === canonicalPrefix.current.window?.data.generation &&
          prefixProof.window?.data.revision === canonicalPrefix.current.window?.data.revision);
      if (!ownsPrefix()) return { state: "superseded" };
      const owner = ++ownership.current.request;
      const verification = ownership.current.verification;
      const params = new URLSearchParams({ limit: "100" });
      if (viewId) params.set("viewId", viewId);
      if (query) params.set("q", query);
      // Grid queries are reusable in a linked host; month is applied only to the selected Calendar,
      // and anchor only to the selected Timeline.
      params.set("month", month);
      params.set("anchor", timelineAnchor);
      params.set("includeUnscheduled", "true");
      params.set("timeZone", viewerTimeZone());
      try {
        const readPage = (nextCursor?: string, limit = 100) => {
          const pageParams = new URLSearchParams(params);
          pageParams.set("limit", String(limit));
          if (nextCursor) pageParams.set("cursor", nextCursor);
          return api<TableQueryResult>(`${base}?${pageParams}`, {
            signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
          });
        };
        const verifying = intent?.kind === "verify";
        const previous = queryBase ? linkedWindow.current : canonicalPrefix.current.window;
        const checked = await readLinkedTable(
          intent?.kind === "page"
            ? {
                kind: "append",
                queryIdentity: intent.queryIdentity,
                generation: intent.generation,
                target: intent.target,
              }
            : intent?.kind === "verify"
              ? { kind: "refresh" }
              : (intent ?? { kind: "refresh" }),
          previous,
          readPage,
          signal,
          queryIdentity,
          {
            networkRequired: context?.networkRequired,
            verify: verifying,
            refresh: queryBase || context?.preserveExtent ? "visible" : "first-page",
            verifyCoverage: () =>
              api(`${queryBase ? `${base}/coverage` : base.replace(/\/query$/, "/coverage")}?${params}`, {
                signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15000)]) : AbortSignal.timeout(15000),
              }),
          },
        );
        const linked = queryBase ? checked : null;
        const result = checked.window.data;
        const network = checked.verification === "network";
        if (!active.current || signal?.aborted || !ownsPrefix()) return { state: "superseded" };
        if (
          owner !== ownership.current.request ||
          verification !== ownership.current.verification ||
          queryOwner.current.queryIdentity !== queryIdentity
        )
          return { state: "superseded" };
        if (!navigator.onLine || document.hidden) return { state: "suspended" };
        if ((context && !context.acceptsGeneration(result)) || result.generation < ownership.current.minimumGeneration)
          return { state: "stale" };
        // Query/access evidence belongs to this verification lifetime. Later content watermarks
        // remain the coordinator's background freshness obligation, not an authorization latch.
        if (linked) {
          const available = network || linkedWindow.current?.verified === true;
          publishLinkedWindow(
            linked.window.verified === available ? linked.window : { ...linked.window, verified: available },
          );
        }
        ownership.current.generation = result.generation;
        ownership.current.canEdit = result.canEdit !== false;
        if (network) {
          ownership.current.verifiedQuery = true;
        }
        if (!queryBase) {
          const prefix = canonicalPrefix.current;
          const current = prefix.window?.data;
          const sameCoverage =
            current?.revision === result.revision &&
            current.generation === result.generation &&
            current.timelineAnchor === result.timelineAnchor;
          const retainPrefix = sameCoverage && (verifying || intent?.kind === "page");
          canonicalPrefix.current = { id: retainPrefix ? prefix.id : prefix.id + 1, window: checked.window };
          if (!retainPrefix)
            linkedReads.current?.retirePages(
              (pending) => pending.queryIdentity === queryIdentity && pending.generation === result.generation,
            );
        }
        if (!queryBase) setReadSnapshot(checked.window);
        setData(result);
        const coverage = network ? readTableCoverage(result) : undefined;
        if (coverage) {
          advanceGeneration(coverage);
          const applied = {
            coverage,
            owner: currentOwner,
            queryIdentity,
            verification,
            request: owner,
          };
          ownership.current.applied = applied;
          settleVerification(applied, network);
        }
        if (network) {
          setError("");
          setBlocked("");
        }
        if (network)
          publishReadiness(
            Boolean(
              queryBase || (connectionPermit.current() && ownership.current.authorizedGeneration === result.generation),
            ),
          );
        return {
          state: "success",
          value: result,
          verification: network ? "network" : "buffer",
        };
      } catch (cause) {
        if (
          signal?.aborted ||
          owner !== ownership.current.request ||
          !active.current ||
          verification !== ownership.current.verification
        )
          return { state: "superseded" };
        const commit = commitRequirement.current;
        const currentCommit = commit && owner > commit.afterRequest ? commit : null;
        if (discardDenied(cause, true)) {
          reportRefreshFailure(currentCommit, true);
          setError(apiErrorMessage(cause, "The table is unavailable."));
          return { state: "denied" };
        }
        if (!navigator.onLine && !(cause instanceof ApiClientError)) {
          return { state: "suspended" };
        }
        if (isTableReadConflict(cause)) return { state: "stale" };
        reportRefreshFailure(currentCommit, false);
        setError(apiErrorMessage(cause, "The table could not be loaded."));
        return { state: "failure" };
      }
    },
    [
      base,
      viewId,
      query,
      month,
      timelineAnchor,
      queryIdentity,
      discardDenied,
      queryBase,
      publishLinkedWindow,
      publishReadiness,
      currentOwner,
      settleVerification,
      advanceGeneration,
      reportRefreshFailure,
    ],
  );
  const fetchRef = useRef(fetchTable);
  useLayoutEffect(() => {
    fetchRef.current = fetchTable;
  }, [fetchTable]);
  useLayoutEffect(() => {
    const previous = queryOwner.current;
    const next = { ...currentOwner, queryIdentity };
    const sameOwner = sameTableOwner(previous, next);
    if (previous.queryIdentity === queryIdentity && sameOwner) return;
    queryOwner.current = next;
    retireVerification(sameOwner ? "retire" : "denied");
    linkedReads.current?.reset();
  }, [queryIdentity, currentOwner, retireVerification]);
  useEffect(() => {
    if (!page.id || (incarnation && incarnation.key !== account)) return undefined;
    const owns = () => active.current && sameTableOwner(currentOwner, retryLifetime.current);
    const reads = linkedTableReads({
      // Canonical polling is driven by its authorized socket heartbeat.
      poll: Boolean(queryBase),
      coverage: (value: TableQueryResult) => ({ generation: value.generation, revision: value.revision }),
      scope: () => ownership.current.verification,
      read: (intent, signal, context) =>
        owns() ? fetchRef.current({ signal, intent, context }) : Promise.resolve({ state: "superseded" }),
      unavailable: (reason) => {
        if (!owns()) return;
        retireVerification(reason === "suspended" ? "suspend" : "invalidate");
        if (reason === "stale") setFreshnessStatus("The table is changing. Refreshing the latest data…");
      },
    });
    linkedReads.current = reads;
    const unsubscribe = reads.subscribe((receipt) => {
      if (owns() && (receipt.state === "complete" || receipt.state === "generation-changed")) setFreshnessStatus("");
    });
    let connection: ReturnType<typeof tableConnection> | undefined;
    if (!queryBase) {
      const url = new URL(`/api/tables/${page.id}/socket`, location.href);
      url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
      connection = tableConnection({
        url: url.href,
        query: reads.verifyReceipt,
        ready: (value) => {
          if (owns()) publishReadiness(value);
        },
        invalidate: (coverage) => {
          if (!owns()) return Promise.resolve({ state: "retired" });
          if (advanceGeneration(coverage)) retireVerification("invalidate");
          return reads.refresh(coverage);
        },
        subscribe: reads.subscribe,
        verified: (generation) => {
          if (owns()) recordAuthorization(generation);
        },
      });
    }
    const permit = connection?.authorized ?? (() => linkedWindow.current?.verified === true);
    connectionPermit.current = permit;
    const coordinator = { owner: currentOwner, reads };
    mutationCoordinator.current = coordinator;
    mutationHandlers.current.replay();
    return () => {
      if (mutationCoordinator.current === coordinator) mutationCoordinator.current = null;
      connection?.();
      if (connectionPermit.current === permit) connectionPermit.current = () => false;
      if (linkedReads.current === reads) linkedReads.current = null;
      retireVerification("retire");
      unsubscribe();
      reads.dispose();
    };
  }, [
    queryBase,
    page.id,
    account,
    incarnation,
    currentOwner,
    retireVerification,
    publishReadiness,
    recordAuthorization,
    advanceGeneration,
  ]);
  const load = useCallback(
    (continuation?: CanonicalTableContinuation | LinkedTableContinuation) => {
      const reads = linkedReads.current;
      if (!reads || (continuation && pendingSearch())) return Promise.resolve(null);
      return continuation && "kind" in continuation ? reads.page(continuation) : reads.request(continuation);
    },
    [pendingSearch],
  );
  const refresh = () => {
    if (!queryBase) linkedReads.current?.retirePages(undefined, { active: true });
    if (search.flush()) return Promise.resolve(null);
    return load();
  };
  useEffect(() => {
    if (!retry?.submission) return undefined;
    const { map, key, version, operationId } = retry.submission;
    const retire = () => {
      if (map.owns(key, version, operationId)) return;
      setRetry((value) => (value === retry ? null : value));
      setError((value) => (value === retry.message ? "" : value));
    };
    const unsubscribe = map.subscribe(key, retire);
    retire();
    return unsubscribe;
  }, [retry]);
  useEffect(() => {
    if ((incarnation && incarnation.key !== account) || queryOwner.current.queryIdentity !== queryIdentity)
      return undefined;
    const expected = queryOwner.current;
    void Promise.resolve().then(() => {
      if (active.current && queryOwner.current === expected) void load();
    });
    const requestOwnership = ownership;
    return () => {
      requestOwnership.current.request++;
    };
  }, [load, queryIdentity, account, incarnation]);
  useEffect(() => {
    const invalidate = (event: Event) => {
      const hostId = queryBase?.match(/^\/api\/pages\/([^/]+)\/linked-tables\//)?.[1];
      const change = tableWorkspaceChange((event as CustomEvent).detail, page.id, hostId && decodeURIComponent(hostId));
      if (change.kind === "ignore") return;
      const coverage = change.kind === "content" ? change.coverage : undefined;
      if (change.kind === "verification" || advanceGeneration(coverage)) {
        retireVerification("invalidate");
      }
      void linkedReads.current?.invalidate(change.kind === "content" && !change.force ? coverage : undefined);
    };
    window.addEventListener("notes:workspace-event", invalidate);
    return () => window.removeEventListener("notes:workspace-event", invalidate);
  }, [page.id, queryBase, retireVerification, advanceGeneration]);
  const notice = mutationNotice && sameTableOwner(mutationNotice.owner, currentOwner) ? mutationNotice : null;
  useEffect(() => {
    if (!notice?.submission) return undefined;
    const { map, key } = notice.submission;
    const settled = () => {
      if (map.get(key)?.changed) return;
      setMutationNotice((current) => (current === notice ? null : current));
    };
    const unsubscribe = map.subscribe(key, settled);
    settled();
    return unsubscribe;
  }, [notice]);
  const retryOwner = currentOwner;
  const beginMutation = (request: SavedRetry, operationId: string, target: string): MutationRun => {
    const run: MutationRun = {
      phase: "network",
      request,
      operation: {
        sequence: ++noticeSequence.current,
        owner: retryOwner,
        operationId,
        target: request.submission ? `cell:${request.submission.key}` : target,
        submission: request.submission,
        message: "",
      },
    };
    mutationRun.current = run;
    return run;
  };
  const ownsMutation = (run: MutationRun) =>
    mutationRun.current === run && sameTableOwner(run.operation.owner, retryLifetime.current);
  const finishMutation = (run: MutationRun) => {
    if (!ownsMutation(run)) return;
    run.phase = "settled";
    busyRef.current = false;
    if (active.current) {
      setBusy(false);
      setBlocked((message) => (message === busyMessage ? "" : message));
      mutationRun.current = null;
    }
  };
  const completeMutation = (
    operation: MutationNotice,
    result: unknown,
    reads: NonNullable<typeof linkedReads.current>,
    message?: string,
  ) => {
    resolveMutation(operation);
    setSaveExplanation(message ? { ...operation, message } : null);
    setSaveRefreshStatus("Saved. Refreshing the latest table data…");
    const coverage = readTableCoverage(result);
    const commit = { operation, coverage, afterRequest: ownership.current.request };
    commitRequirement.current = commit;
    setCommitNeedsCoverage(true);
    settleVerification(ownership.current.applied);
    const changedGeneration = Boolean(coverage && coverage.generation !== ownership.current.generation);
    advanceGeneration(coverage);
    if (changedGeneration) retireVerification("invalidate");
    // The save may adopt an execution that predates its request watermark. Its
    // receipt belongs to this exact commit; later retries still report via read outcomes.
    void reads.refresh(coverage, { fresh: changedGeneration }).then((receipt) => {
      if (receipt.state === "failure" || receipt.state === "denied")
        reportRefreshFailure(commit, receipt.state === "denied");
    });
  };
  const applyMutation = async (run: MutationRun): Promise<MutationResult> => {
    if (!ownsMutation(run)) return "retired";
    const reads = connectedMutationReads(
      active.current,
      viewState.lifetime.active,
      run.operation.owner,
      mutationCoordinator.current,
      linkedReads.current,
      sameTableOwner,
    );
    if (!reads) return "suspended";
    const outcome = run.outcome!;
    delete run.outcome;
    run.phase = "handling";
    try {
      const { operation, request } = run;
      if (outcome.kind === "success") {
        const { success } = request;
        for (const acknowledgement of success.acknowledgements ?? []) acknowledgeTableViewSubmission(acknowledgement);
        const newerSettings =
          !!success.acknowledgementGroup && !tableViewSubmissionCurrent(success.acknowledgementGroup[0]);
        if (success.acknowledgementGroup) acknowledgeTableViewGroup(success.acknowledgementGroup);
        if (outcome.result) success.onResult?.(outcome.result);
        completeMutation(
          operation,
          outcome.coverage,
          reads,
          newerSettings ? "Saved the earlier submission. Newer settings are still unsaved." : outcome.message,
        );
        if (success.deletedViewId !== undefined && viewId === success.deletedViewId) {
          setViewId("");
          onViewChanged?.("");
        }
        return "committed";
      }
      const cause = outcome.error
        ? new ApiClientError(outcome.error.status, outcome.error.code, outcome.error.message, outcome.error.fallback, {
            notSent: outcome.error.notSent,
          })
        : new TypeError("Mutation response unavailable");
      const task = request.kind === "task";
      const message = apiErrorMessage(
        cause,
        task ? "The task could not be saved." : "The table update could not be saved.",
      );
      setError(message);
      if (discardDenied(cause)) return "rejected";
      if (!(cause instanceof ApiClientError) || (cause.status >= 500 && (!task || !cause.notSent))) {
        setRetry({ ...request, message });
        return "uncertain";
      }
      if (cause.status === 409 || cause.status === 404 || accessFailure(cause, false) === "verify") {
        setError("");
        if (!task || cause.code === "table_revision_conflict" || cause.status === 404 || cause.status === 403) {
          if (task && request.submission) {
            const submission = request.submission;
            submission.map.resetRejectedSubmission(submission.key, submission.version, submission.operationId);
          }
          retireVerification("invalidate");
        }
        reportMutation(operation, tableMutationNotice(cause, task));
        await reads.recover();
      }
      return "rejected";
    } finally {
      finishMutation(run);
    }
  };
  const settleMutation = (run: MutationRun, outcome: MutationOutcome): Promise<MutationResult> => {
    return settleTableMutation(run, outcome, ownsMutation(run), active.current, () =>
      mutationHandlers.current.apply(run),
    );
  };
  useLayoutEffect(() => {
    mutationHandlers.current = {
      apply: applyMutation,
      connect: () => {
        const run = mutationRun.current;
        if (!run || !ownsMutation(run)) return;
        if (run.phase === "settled") finishMutation(run);
        else {
          busyRef.current = true;
          setBusy(true);
          if (run.outcome) void applyMutation(run);
        }
      },
      replay: () => {
        const run = mutationRun.current;
        if (active.current && run?.outcome) void applyMutation(run);
      },
    };
  });
  useLayoutEffect(() => {
    if (previousViewCache.current !== viewCache) previousViewCache.current.retire();
    previousViewCache.current = viewCache;
    viewCache.activate();
    active.current = true;
    mutationHandlers.current.connect();
    return () => {
      active.current = false;
      viewCache.suspend();
    };
  }, [viewCache, previousViewCache, mutationHandlers]);
  const executeMutation = async (request: SavedRetry) => {
    const { submission } = request;
    if (submission && !submission.map.owns(submission.key, submission.version, submission.operationId))
      return { result: "rejected" as const };
    if (!sameTableOwner(request.owner, retryLifetime.current) || !canCommit()) {
      setBlocked(busyRef.current ? busyMessage : readinessMessage);
      return { result: "rejected" as const };
    }
    busyRef.current = true;
    setBusy(true);
    setBlocked("");
    setError("");
    setSaveRefreshStatus("");
    setRetry(null);
    const task = request.kind === "task";
    const payload = task ? request.body : (request.command.payload as Record<string, unknown>);
    const fields = () =>
      Object.keys(payload)
        .filter((key) => !["operationId", "expectedRevision", "columnId", "revision"].includes(key))
        .sort();
    const target = task
      ? `task:${request.rowId ?? `new:${viewId}`}:${JSON.stringify(fields())}`
      : request.command.kind === "update_cells" && Object.keys(payload.values as object).length === 1
        ? `cell:${draftKey(String(payload.rowId), Object.keys(payload.values as object)[0]!)}`
        : payload.columnId
          ? `column:${String(payload.columnId)}:${request.command.kind}:${JSON.stringify(fields())}`
          : ["save_view", "delete_view"].includes(request.command.kind)
            ? `view:${String(payload.id ?? payload.viewId ?? viewId)}`
            : `${request.command.kind}:${String(payload.rowId ?? `view:${viewId}`)}`;
    const run = beginMutation(request, task ? String(request.body.operationId) : request.command.operationId, target);
    let outcome: MutationOutcome;
    try {
      const path = task ? (request.rowId ? `${tasksPath}/${request.rowId}` : tasksPath) : commandsPath;
      const result = await api<TableCommandResult & { visibleInView?: boolean }>(path, {
        method: task && request.rowId ? "PATCH" : "POST",
        body: json(task ? request.body : request.command),
        signal: AbortSignal.timeout(30000),
      });
      submission?.map.acknowledge(submission.key, submission.version, submission.operationId);
      const hidden = task ? result.visibleInView === false : result.result.visibleInView === false;
      outcome = {
        kind: "success",
        coverage: readTableCoverage(result),
        ...(task || !result.result ? {} : { result: result.result }),
        message: hidden
          ? task
            ? "Saved. Current filters hide this task. Choose All rows to see it."
            : "Saved. The new row is hidden by this view's filters. Open All rows to see it."
          : !task && result.projectionPending
            ? "Saved. Search and task lists are catching up."
            : undefined,
      };
    } catch (cause) {
      outcome = mutationFailure(cause);
    }
    return { result: await settleMutation(run, outcome) };
  };
  const send = async (command: TableCommand, submission?: CellDraftSubmission, success: MutationSuccessIntent = {}) =>
    (await executeMutation({ kind: "command", command, owner: retryOwner, submission, success, message: "" }))
      .result === "committed";
  const command = (
    kind: TableCommand["kind"],
    payload: Record<string, unknown>,
    globalRevision = false,
    success: MutationSuccessIntent = {},
  ) =>
    send(
      {
        operationId: crypto.randomUUID(),
        ...(globalRevision && data ? { expectedRevision: data.revision } : {}),
        kind,
        payload,
      },
      undefined,
      success,
    );
  const saveTask = async (
    body: Record<string, unknown>,
    rowId?: string,
    submission?: CellDraftSubmission,
    form?: TableViewSubmission,
  ): Promise<boolean> => {
    const { result } = await executeMutation({
      kind: "task",
      body,
      rowId,
      owner: retryOwner,
      submission,
      success: { acknowledgements: [form] },
      message: "",
    });
    return result === "committed";
  };
  const changeCell = async (
    row: CollaborativeRow,
    column: CollaborativeColumn,
    value: TableValue,
    baseRevision?: number,
    context: CellSaveContext = { kind: "independent", operationId: crypto.randomUUID() },
  ) => {
    if (!canCommit()) return false;
    const submission = context.kind === "draft" ? context : undefined;
    if (taskList) {
      const columns = taskColumns(page.id),
        field = Object.entries(columns).find(([, id]) => id === column.id)?.[0];
      const fields: Record<string, unknown> = {
        title: "title",
        assignee: "assigneeId",
        status: "status",
        due: "dueDate",
      };
      if (field) {
        const result = await saveTask(
          {
            operationId: context.operationId,
            expectedRevision: submission?.submissionRevision ?? data?.revision,
            [String(fields[field])]:
              field === "status" && typeof value === "string"
                ? value.slice(page.id.length + 1)
                : field === "assignee" && Array.isArray(value)
                  ? (value[0] ?? null)
                  : value,
          },
          row.id,
          submission,
        );
        return result;
      }
    }
    return send(
      {
        operationId: context.operationId,
        kind: "update_cells",
        payload: {
          rowId: row.id,
          values: { [column.id]: value },
          expectedCellRevisions: { [column.id]: baseRevision ?? row.cellRevisions[column.id] ?? 0 },
        },
      },
      submission,
    );
  };
  const add = async (groupId?: string, date?: string) => {
    const titleColumn = data?.columns.find((column) => column.type === "text");
    const form = captureTableViewSubmission(viewState, "title");
    if (taskList) {
      await saveTask(
        {
          operationId: crypto.randomUUID(),
          expectedRevision: data?.revision,
          title: newTitle || "Untitled task",
          ...(viewId ? { viewId } : {}),
          ...(groupId !== undefined ? { groupId } : {}),
          ...(date ? { date } : {}),
        },
        undefined,
        undefined,
        form,
      );
      return;
    }
    await command(
      "create_row",
      {
        ...(viewId ? { viewId } : {}),
        ...(groupId !== undefined ? { groupId } : {}),
        ...(date ? { date } : {}),
        values: titleColumn ? { [titleColumn.id]: newTitle } : {},
      },
      false,
      { acknowledgements: [form] },
    );
  };
  const draftRow = (draft: StoredCellDraft) =>
    data?.rows.find((row) => row.id === draft.rowId) ??
    (verifiedDraftRows?.generation === data?.generation && verifiedDraftRows?.revision === data?.revision
      ? verifiedDraftRows?.rows.find((row) => row.id === draft.rowId)
      : undefined);
  const recovery = (
    <CellDraftRecovery
      disabled={busy || !editable}
      account={account}
      scope={{ host, tableId: page.id }}
      classify={(draft) => {
        if (!data) return "Access could not be verified. Only your locally authored text is available.";
        if (draft.scope.generation !== data.generation) return "Retired table generation. Text recovery only.";
        if (!editable) return "Editing is unavailable. Your text is preserved.";
        const column = data.columns.find((property) => property.id === draft.columnId);
        if (!column || column.type !== draft.type || column.conversion)
          return "Incompatible column. Text recovery only.";
        const row = draftRow(draft);
        if (!row)
          return verifiedDraftRows?.generation === data.generation &&
            verifiedDraftRows?.revision === data.revision &&
            verifiedDraftRows.missingRowIds.includes(draft.rowId)
            ? "Confirmed deleted row. Text recovery only."
            : "Verification unavailable. Your row may be outside the loaded view.";
        if (draft.baseRevision !== (row.cellRevisions[draft.columnId] ?? 0))
          return `${data.rows.some((item) => item.id === draft.rowId) ? "Review this cell" : "Server value changed"}: ${String(row.cells[draft.columnId] ?? "Empty")}. Review before replacing it.`;
        return data.rows.some((item) => item.id === draft.rowId) ? "Ready to save" : "Outside the loaded view";
      }}
      save={async (draft, reviewed) => {
        const row = draftRow(draft),
          column = data?.columns.find((property) => property.id === draft.columnId);
        if (
          !canCommit() ||
          busy ||
          !row ||
          !column ||
          draft.scope.generation !== data?.generation ||
          column.type !== draft.type
        )
          return false;
        const key = draftKey(draft.rowId, draft.columnId);
        if (drafts.get(key)?.version !== draft.version) return false;
        if (reviewed) drafts.set(key, { ...draft, baseRevision: row.cellRevisions[column.id] ?? 0 });
        const pending = drafts.submission(key, data.revision);
        const submission = captureSubmission(drafts, key, pending);
        if (!pending || !submission) return false;
        const value =
          column.type === "number" ? (pending.text === "" ? null : Number(pending.text)) : pending.text || null;
        const saved = await changeCell(row, column, value, pending.baseRevision, submission);
        return saved;
      }}
    />
  );
  if (!data)
    return (
      <output className="table-live">
        {saveRefreshStatus && <p>{saveRefreshStatus}</p>}
        {error || "Loading table…"}
        {blocked && <p>{blocked}</p>}
        {recovery}
        <button onClick={() => void load()}>Reload</button>
      </output>
    );
  const view = data.invalidView ? null : data.view;
  const columns = view
    ? view.visibleColumnIds.flatMap((id) => data.columns.filter((column) => column.id === id))
    : data.columns;
  const groupColumn = data.columns.find((column) => column.id === view?.columnId);
  const textColumn = data.columns.find((column) => column.type === "text");
  const rowLabel = (row: CollaborativeRow) =>
    String(textColumn ? (row.cells[textColumn.id] ?? "Untitled") : "Untitled");
  const submitCell =
    (row: CollaborativeRow, column: CollaborativeColumn) =>
    (value: TableValue, revision?: number, version?: string) => {
      const key = draftKey(row.id, column.id);
      const submission = captureSubmission(drafts, key, drafts.submission(key, data.revision, version));
      if (version && !submission) return Promise.resolve(false);
      return changeCell(row, column, value, revision, submission);
    };
  const openRow = (row: CollaborativeRow) => {
    if (row.detailPageId) onSelectPage(row.detailPageId);
    else if (editable)
      void api<{ pageId: string }>(
        `/api/tables/${encodeURIComponent(page.id)}/rows/${encodeURIComponent(row.id)}/page`,
        { method: "POST", body: JSON.stringify({}) },
      )
        .then((result) => onSelectPage(result.pageId))
        .catch((cause) => setError(apiErrorMessage(cause, "The row page could not be opened.")));
  };
  /** Timeline moves change the start and end together, guarded by both cells' revisions. */
  const reschedule = async (row: CollaborativeRow, values: Record<string, string>) => {
    const entries = Object.entries(values);
    if (!canCommit() || !entries.length) return false;
    if (view?.kind !== "timeline" || !view.columnId) return false;
    const startId = view.columnId;
    const endId = view.timeline?.endColumnId ?? null;

    if (taskList) {
      const reserved = new Set(Object.values(taskColumns(page.id)));
      if (entries.some(([columnId]) => reserved.has(columnId))) {
        if (entries.length > 1) {
          setError("Task due dates change one edge at a time. Drag the bar's edge instead.");
          return false;
        }
        try {
          validateTimelineRange(
            values[startId] ?? row.cells[startId],
            endId ? (values[endId] ?? row.cells[endId]) : null,
            view.timeline?.timeZone ?? "UTC",
            timelineDateZones(
              data.columns.find((candidate) => candidate.id === startId),
              data.columns.find((candidate) => candidate.id === endId),
            ),
          );
        } catch (cause) {
          setError(cause instanceof Error ? cause.message : "Choose valid timeline dates.");
          return false;
        }
        const column = data.columns.find((candidate) => candidate.id === entries[0]![0]);
        return column ? changeCell(row, column, entries[0]![1]) : false;
      }
    }
    const expectedCellRevisions = Object.fromEntries(
      [startId, endId]
        .filter((columnId): columnId is string => Boolean(columnId))
        .map((columnId) => [columnId, row.cellRevisions[columnId] ?? 0]),
    );
    // The server moves waiting rows in the same change and reports every row's earlier dates.
    const timelineViewId = view.id;
    return send(
      {
        operationId: crypto.randomUUID(),
        kind: "reschedule_rows",
        payload: {
          viewId: timelineViewId,
          expectedViewRevision: view.revision,
          rowId: row.id,
          values,
          expectedCellRevisions,
        },
      },
      undefined,
      {
        onResult: (result) => {
          const changes = (result.changes ?? []) as Array<{
            rowId: string;
            before: Record<string, TableValue>;
            expectedCellRevisions: Record<string, number>;
          }>;
          setTimelineNotice(
            changes.length > 1
              ? {
                  viewId: timelineViewId,
                  generation: data.generation,
                  message: `Moved ${changes.length - 1} waiting ${changes.length === 2 ? "row" : "rows"} too.`,
                  ...(changes.every((change) => change.expectedCellRevisions)
                    ? {
                        undo: {
                          operationId: crypto.randomUUID(),
                          dateColumns: { start: startId, end: endId },
                          rows: changes.map((change) => ({
                            rowId: change.rowId,
                            values: change.before,
                            expectedCellRevisions: change.expectedCellRevisions,
                          })),
                        },
                      }
                    : {}),
                }
              : null,
          );
        },
      },
    );
  };
  const visibleTimelineNotice =
    timelineNotice && timelineNotice.viewId === view?.id && timelineNotice.generation === data.generation
      ? timelineNotice
      : null;
  const undoColumns = visibleTimelineNotice?.undo?.dateColumns;
  const undoAxisChanged =
    undoColumns && (undoColumns.start !== groupColumn?.id || undoColumns.end !== (view?.timeline?.endColumnId ?? null));
  const undoReschedule = () => {
    const pendingUndo = visibleTimelineNotice;
    if (!pendingUndo?.undo || undoAxisChanged || !canCommit()) return;
    void send(
      {
        operationId: pendingUndo.undo.operationId,
        kind: "reschedule_rows",
        payload: {
          viewId: pendingUndo.viewId,
          expectedDateColumns: pendingUndo.undo.dateColumns,
          undo: pendingUndo.undo.rows,
        },
      },
      undefined,
      {
        onResult: (result) => {
          const restored = Number(result.restored),
            skipped = Number(result.skipped);
          setTimelineNotice((current) =>
            current === pendingUndo
              ? {
                  viewId: pendingUndo.viewId,
                  generation: pendingUndo.generation,
                  message: skipped
                    ? `Put back ${restored} ${restored === 1 ? "row" : "rows"}. Skipped ${skipped} ${skipped === 1 ? "row" : "rows"} that changed or could not be restored.`
                    : `Put back ${restored} ${restored === 1 ? "row" : "rows"}.`,
                }
              : current,
          );
        },
      },
    );
  };
  /** The day the drawn window is built around; the server resolves "today" when it answers. */
  const shownTimelineAnchor =
    data.timelineAnchor ??
    (view?.kind === "timeline" && timelineAnchor === "today"
      ? calendarDay(new Date(timelineOpenedAt).toISOString(), view.timeline?.timeZone ?? "UTC")!
      : timelineAnchor);
  const timelineNavigationDisabled = view?.id !== viewId;
  const navigateTimeline = (step: number | "today") => {
    if (timelineNavigationDisabled) return;
    if (step === "today") {
      const today = calendarDay(new Date().toISOString(), view?.timeline?.timeZone ?? "UTC")!;
      if (timelineAnchor === today) void refresh();
      else setTimelineAnchor(today);
      return;
    }
    // Step from the window on screen, not the current day, which may have changed since it loaded.
    setTimelineAnchor((requested) => addDays(requested === "today" ? shownTimelineAnchor : requested, step));
  };
  /** Adds or removes one "waits on" link in the view's dependency relation. */
  const link = (relationId: string) => (waiting: CollaborativeRow, blockerId: string, linked: boolean) => {
    const cell = data.relations?.cells.find((item) => item.relationId === relationId && item.rowId === waiting.id);
    const current = cell?.rowIds ?? [];
    void command(
      "set_relation",
      {
        relationId,
        rowId: waiting.id,
        rowIds: linked ? [...new Set([...current, blockerId])] : current.filter((rowId) => rowId !== blockerId),
        revision: cell?.revision ?? 0,
      },
      true,
    );
  };
  const card = (row: CollaborativeRow) => (
    <div
      className="table-card"
      key={row.id}
      draggable={view?.kind !== "gallery" && editable && !busy}
      onDragStart={(event) => event.dataTransfer.setData("application/noteflare-row", row.id)}
    >
      {member.features?.images &&
        view?.kind === "gallery" &&
        view.gallery?.preview !== "none" &&
        row.detailCover &&
        row.detailPageId && (
          <img
            loading="lazy"
            alt=""
            src={`/api/pages/${encodeURIComponent(row.detailPageId)}/cover`}
            style={{ width: "100%", aspectRatio: "8/5", objectFit: "cover" }}
          />
        )}
      <button className="quiet-button" disabled={!row.detailPageId && !editable} onClick={() => openRow(row)}>
        {rowLabel(row)}
      </button>
      {columns
        .filter((column) => column.id !== textColumn?.id)
        .map((column) => (
          <label key={column.id}>
            {column.name}
            <Cell
              column={column}
              row={row}
              people={data.people ?? []}
              taskAssignee={Boolean(taskList && column.id === taskColumns(page.id).assignee)}
              disabled={!editable || busy}
              drafts={drafts}
              canCommit={canCommit}
              onChange={submitCell(row, column)}
            />
          </label>
        ))}
    </div>
  );
  const drop = (event: React.DragEvent, target: string | null) => {
    event.preventDefault();
    const row = data.rows.find((candidate) => candidate.id === event.dataTransfer.getData("application/noteflare-row"));
    if (!row || !view?.columnId || busy) return;
    if (taskList) {
      const column = data.columns.find((candidate) => candidate.id === view.columnId);
      if (column) void changeCell(row, column, target);
      return;
    }
    void command("move_row", {
      rowId: row.id,
      viewId: view.id,
      expectedCellRevision: row.cellRevisions[view.columnId] ?? 0,
      ...(view.kind === "board"
        ? { targetOptionId: target || null }
        : { targetDate: target, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone }),
    });
  };
  return (
    <TableViewStateContext.Provider value={viewState}>
      <section className={`table-live ${embedded ? "table-live-embedded" : "page-canvas"}`}>
        {saveRefreshStatus && <output>{saveRefreshStatus}</output>}
        {freshnessStatus && <output>{freshnessStatus}</output>}
        {saveExplanation && sameTableOwner(saveExplanation.owner, currentOwner) && (
          <output>
            {saveExplanation.message}
            <button
              type="button"
              onClick={() => setSaveExplanation((current) => (current === saveExplanation ? null : current))}
            >
              Dismiss saved notice
            </button>
          </output>
        )}
        {!embedded && (
          <>
            <h1>{page.title}</h1>
            {metadata}
          </>
        )}
        {member.role === "owner" && !page.taskList && !embedded && (
          <FormsControl pageId={page.id} title={page.title} columns={data.columns} />
        )}
        {member.features?.slack && !embedded && !queryBase && (
          <SlackTableControl pageId={page.id} canPost={data.canEdit !== false} view={data.view} views={data.views} />
        )}
        <div className="table-toolbar">
          <select
            aria-label="Saved table view"
            value={viewId}
            onChange={(event) => {
              setViewId(event.target.value);
              onViewChanged?.(event.target.value);
            }}
          >
            <option value="">All rows · Grid</option>
            {data.views.map((savedView) => (
              <option key={savedView.id} value={savedView.id}>
                {savedView.name}
                {savedView.ownerId ? " · Personal" : ""}
                {savedView.invalid ? " · Needs repair" : ""}
              </option>
            ))}
          </select>
          <input
            aria-label="Search table"
            placeholder="Search rows"
            ref={searchInput}
            value={searchDraft}
            onChange={(event) => search.change(event.target.value)}
            onBlur={search.detach}
            onCompositionStart={search.compositionStart}
            onCompositionEnd={(event) => search.compositionEnd(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !search.isConfirmation(event.nativeEvent) && search.flush()) {
                event.preventDefault();
              }
            }}
          />
          {view?.kind === "calendar" && (
            <input
              aria-label="Calendar month"
              type="month"
              value={month}
              onChange={(event) => setMonth(event.target.value)}
            />
          )}
          <span>{data.rowCount} rows</span>
          {member.role !== "viewer" && data.canEdit !== false && (
            <>
              <button disabled={busy || !editable} onClick={() => setPanel(panel === "view" ? null : "view")}>
                Views
              </button>
              <button
                disabled={busy || !editable}
                onClick={() => setPanel(panel === "properties" ? null : "properties")}
              >
                Properties
              </button>
            </>
          )}
          <button disabled={busy} onClick={() => void refresh()}>
            Refresh
          </button>
        </div>
        {recovery}
        {notice && (
          <div role="alert">
            <span>{notice.message}</span>
            <button
              type="button"
              onClick={() => {
                dismissedNotice.current = Math.max(dismissedNotice.current, notice.sequence);
                setMutationNotice((current) => (current === notice ? null : current));
              }}
            >
              Dismiss notice
            </button>
          </div>
        )}
        {blocked && <output>{blocked}</output>}
        {(error || retry) && (
          <div role="alert">
            {error || "The table update could not be confirmed. Review your pending edit or retry the saved operation."}
            {retry && !editable && <p>{readinessMessage}</p>}
            {retry && (
              <button disabled={busy || !editable} onClick={() => void executeMutation(retry)}>
                Retry saved operation
              </button>
            )}
          </div>
        )}
        {data.invalidView && (
          <p role="alert">
            This view uses a removed or changed property. Showing all rows in Grid. Open Views to repair it.
          </p>
        )}
        {panel && (
          <button type="button" onClick={() => setPanel(null)}>
            Close settings
          </button>
        )}
        {panel && !editable && <output>{readinessMessage}</output>}
        {panel === "view" && (
          <fieldset disabled={busy || !editable} style={{ border: 0, padding: 0, margin: 0 }}>
            <ViewEditor
              key={data.view?.id ?? "new"}
              view={data.view}
              columns={data.columns}
              taskDueId={taskList ? taskColumns(page.id).due : null}
              people={data.people ?? []}
              enabledKinds={[
                "grid",
                ...(member.features?.tableBoard ? ["board" as const] : []),
                ...(member.features?.tableCalendar ? ["calendar" as const] : []),
                ...(member.features?.tableGallery ? ["gallery" as const] : []),
                ...(member.features?.tableTimeline ? ["timeline" as const] : []),
              ]}
              dependencyRelations={(data.relations?.definitions ?? []).filter(
                (definition) => definition.targetPageId === page.id,
              )}
              {...(member.features?.tableRelations && !queryBase
                ? {
                    createDependencyRelation: () =>
                      void command(
                        "define_relation",
                        {
                          definition: {
                            version: 1,
                            id: crypto.randomUUID(),
                            name: "Blocked by",
                            targetPageId: page.id,
                            multiple: true,
                          },
                        },
                        true,
                      ),
                  }
                : {})}
              busy={busy || !editable}
              save={async (payload, form) => {
                return command("save_view", payload, false, {
                  acknowledgementGroup: [form, captureTableViewSubmission(viewState, "panel", null)],
                });
              }}
              remove={() =>
                data.view &&
                void command("delete_view", { viewId: data.view.id }, false, { deletedViewId: data.view.id })
              }
            />
          </fieldset>
        )}
        {panel === "properties" && (
          <fieldset disabled={busy || !editable} style={{ border: 0, padding: 0, margin: 0 }}>
            <PropertyEditor
              columns={data.columns}
              fixedColumnIds={taskList ? Object.values(taskColumns(page.id)) : []}
              busy={busy || !editable}
              command={command}
            />
          </fieldset>
        )}
        {!embedded &&
          !queryBase &&
          (member.features?.tableRelations || Boolean(data.relations?.definitions.length)) && (
            <RelationPanel
              data={data}
              enabled={member.features?.tableRelations ?? false}
              editable={editable && !busy}
              command={command}
            />
          )}
        {view?.kind === "gallery" ? (
          <div
            className="table-gallery"
            style={{
              display: "grid",
              gap: 16,
              gridTemplateColumns: `repeat(auto-fill,minmax(${view.gallery?.cardSize === "small" ? 180 : view.gallery?.cardSize === "large" ? 360 : 260}px,1fr))`,
            }}
          >
            {data.rows.map(card)}
          </div>
        ) : view?.kind === "board" && groupColumn ? (
          <div className="table-board">
            {[
              { id: "", label: "Unassigned" },
              ...groupColumn.options,
              ...Object.keys(data.groupCounts)
                .filter((groupId) => groupId && !groupColumn.options.some((option) => option.id === groupId))
                .map((groupId) => ({ id: groupId, label: "Deleted option", deleted: true })),
            ].map((group) => (
              <section
                className="table-board-group"
                key={group.id}
                onDragOver={(event) => event.preventDefault()}
                onDrop={(event) => drop(event, group.id)}
              >
                <h3>
                  {group.label} · {data.groupCounts[group.id] ?? 0}
                </h3>
                {data.rows.filter((row) => (row.cells[groupColumn.id] ?? "") === group.id).map(card)}
                {editable &&
                  !("deleted" in group) &&
                  !(taskList && groupColumn.id === taskColumns(page.id).status && !group.id) && (
                    <button disabled={busy} onClick={() => void add(group.id)}>
                      Add in {group.label}
                    </button>
                  )}
              </section>
            ))}
          </div>
        ) : view?.kind === "timeline" && groupColumn ? (
          <>
            {visibleTimelineNotice && (
              <output className="table-timeline-notice">
                {visibleTimelineNotice.message}
                {undoAxisChanged && " The timeline uses different date properties now."}
                {visibleTimelineNotice.undo && (
                  <button type="button" disabled={busy || !editable || undoAxisChanged} onClick={undoReschedule}>
                    Undo
                  </button>
                )}
                <button type="button" onClick={() => setTimelineNotice(null)}>
                  Dismiss
                </button>
              </output>
            )}
            <TableTimeline
              interactionKey={JSON.stringify([view.id, view.revision, groupColumn.revision, data.generation])}
              rows={data.rows}
              startColumn={groupColumn}
              endColumn={
                data.columns.find((column) => column.id === view.timeline?.endColumnId && column.type === "date") ??
                null
              }
              settings={view.timeline ?? DEFAULT_TIMELINE}
              anchor={shownTimelineAnchor}
              timeZone={view.timeline?.timeZone ?? "UTC"}
              editable={editable && !busy}
              navigationDisabled={timelineNavigationDisabled}
              label={rowLabel}
              onAnchorChange={navigateTimeline}
              onOpen={openRow}
              onChange={reschedule}
              onError={setError}
              dependencies={(() => {
                const relationId = view.timeline?.dependencyRelationId;
                if (!relationId || !data.relations?.definitions.some((definition) => definition.id === relationId))
                  return null;
                return {
                  blockedBy: new Map(
                    data.relations.cells
                      .filter((cell) => cell.relationId === relationId)
                      .map((cell) => [cell.rowId, cell.rowIds] as const),
                  ),
                  editable:
                    member.role !== "viewer" && data.canEdit !== false && Boolean(member.features?.tableRelations),
                  onLink: link(relationId),
                };
              })()}
            />
          </>
        ) : view?.kind === "calendar" && groupColumn ? (
          <>
            <div className="table-calendar">
              {Array.from({ length: new Date(`${month}-01T12:00:00`).getDay() }, (_, index) => (
                <div key={`blank-${index}`} aria-hidden="true" />
              ))}
              {Array.from(
                { length: new Date(Number(month.slice(0, 4)), Number(month.slice(5, 7)), 0).getDate() },
                (_, index) => `${month}-${String(index + 1).padStart(2, "0")}`,
              ).map((date) => (
                <section
                  key={date}
                  onDragOver={(event) => event.preventDefault()}
                  onDrop={(event) => drop(event, date)}
                >
                  <h3>{date.slice(-2)}</h3>
                  {data.rows
                    .filter(
                      (row) =>
                        calendarDay(row.cells[groupColumn.id], Intl.DateTimeFormat().resolvedOptions().timeZone) ===
                        date,
                    )
                    .map(card)}
                  {editable && (
                    <button disabled={busy} onClick={() => void add(undefined, date)}>
                      Add
                    </button>
                  )}
                </section>
              ))}
            </div>
            <section
              className="table-unscheduled"
              onDragOver={(event) => event.preventDefault()}
              onDrop={(event) => drop(event, null)}
            >
              <h3>Unscheduled</h3>
              {data.rows.filter((row) => !row.cells[groupColumn.id]).map(card)}
              {editable && (
                <button disabled={busy} onClick={() => void add()}>
                  Add unscheduled
                </button>
              )}
            </section>
          </>
        ) : (
          <div className="table-grid-scroll">
            <table>
              <thead>
                <tr>
                  {columns.map((column) => (
                    <th key={column.id}>
                      {column.name}
                      <small>{column.type.replaceAll("_", " ")}</small>
                    </th>
                  ))}
                  <th>Row</th>
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row) => (
                  <tr key={row.id}>
                    {columns.map((column) => (
                      <td key={column.id}>
                        <Cell
                          column={column}
                          row={row}
                          people={data.people ?? []}
                          taskAssignee={Boolean(taskList && column.id === taskColumns(page.id).assignee)}
                          disabled={!editable || busy}
                          drafts={drafts}
                          canCommit={canCommit}
                          onChange={submitCell(row, column)}
                        />
                      </td>
                    ))}
                    <td>
                      {row.detailPageId ? (
                        <button onClick={() => onSelectPage(row.detailPageId!)}>Open</button>
                      ) : (
                        editable && (
                          <button disabled={busy} onClick={() => void command("delete_row", { rowId: row.id })}>
                            Delete row
                          </button>
                        )
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
              {Object.keys(data.calculations ?? {}).length > 0 && (
                <tfoot>
                  <tr>
                    {columns.map((column) => (
                      <td key={column.id}>
                        {data.calculations?.[column.id]
                          ? `${data.calculations[column.id]!.kind.replaceAll("_", " ")}: ${data.calculations[column.id]!.value ?? "—"}`
                          : ""}
                      </td>
                    ))}
                    <td>
                      All {data.rowCount} matching rows · revision {data.revision}
                    </td>
                  </tr>
                </tfoot>
              )}
            </table>
          </div>
        )}
        {readSnapshot?.queryIdentity === queryIdentity && readSnapshot.continuation && (
          <button
            disabled={busy || search.pending}
            onClick={() => {
              if (!queryBase)
                void load({
                  kind: "page",
                  queryIdentity,
                  generation: data.generation,
                  target: data.rows.length + 100,
                });
              else if (linkedWindow.current?.queryIdentity === queryIdentity && linkedWindow.current.continuation)
                void load(linkedWindow.current.continuation);
            }}
          >
            Load more rows
          </button>
        )}
        {editable && (
          <form
            className="table-toolbar"
            onSubmit={(event) => {
              event.preventDefault();
              void add();
            }}
          >
            <input
              aria-label="New row title"
              placeholder="Add a row…"
              value={newTitle}
              onChange={(event) => setNewTitle(event.target.value)}
            />
            <button disabled={busy}>Add row</button>
          </form>
        )}
      </section>
    </TableViewStateContext.Provider>
  );
}

function Cell({
  column,
  row,
  people,
  taskAssignee = false,
  disabled,
  drafts,
  canCommit,
  onChange,
}: {
  column: CollaborativeColumn;
  row: CollaborativeRow;
  people: NonNullable<TableQueryResult["people"]>;
  taskAssignee?: boolean;
  disabled: boolean;
  drafts: CellDraftMap;
  canCommit: () => boolean;
  onChange: (value: TableValue, revision?: number, version?: string) => Promise<boolean>;
}) {
  const key = draftKey(row.id, column.id);
  const value = row.cells[column.id] ?? null;
  const [localDraft, setDraft] = useState(() =>
    drafts.get(key)?.changed ? drafts.get(key)!.text : String(value ?? ""),
  );
  const [, invalidateDraft] = useState(0);
  const [focused, setFocused] = useState(false);
  const pendingDraft = useCellDraft(drafts, key);
  const [displayedVersion, setDisplayedVersion] = useState(pendingDraft?.version);
  const draft = focused && pendingDraft ? localDraft : pendingDraft?.changed ? pendingDraft.text : String(value ?? "");
  useEffect(
    () => () => {
      drafts.focus(key, false);
      if (!drafts.get(key)?.changed) drafts.delete(key);
    },
    [drafts, key],
  );
  useLayoutEffect(() => {
    if (
      disabled ||
      metadataColumns.has(column.type) ||
      column.type === "formula" ||
      (pendingDraft?.changed && pendingDraft.type !== column.type)
    ) {
      drafts.focus(key, false);
      // eslint-disable-next-line react/set-state-in-effect -- Input removal must retire local focus without submitting a blur save.
      setFocused(false);
    }
  }, [disabled, drafts, key, pendingDraft?.changed, pendingDraft?.type, column.type]);
  if (pendingDraft?.changed && pendingDraft.type !== column.type) return <output>{String(value ?? "—")}</output>;
  if (column.type === "formula") {
    const computedValue = row.computedCells?.[column.id]?.value;
    return (
      <output title={isErrorCell(computedValue) ? computedValue.msg : undefined}>
        {isErrorCell(computedValue)
          ? `#${computedValue["__err"]}`
          : computedValue === null || computedValue === undefined
            ? "—"
            : String(computedValue)}
      </output>
    );
  }
  if (metadataColumns.has(column.type))
    return (
      <output>
        {["created_by", "last_edited_by"].includes(column.type) && typeof value === "string"
          ? (people.find((person) => person.id === value)?.name ?? "Former member")
          : String(value ?? "—")}
      </output>
    );
  if (taskAssignee) {
    const selected = Array.isArray(value) ? (value[0] ?? "") : String(value ?? "");
    return (
      <select
        aria-label={column.name}
        disabled={disabled}
        value={selected}
        onChange={(event) => onChange(event.target.value || null)}
      >
        <option value="">Unassigned</option>
        {people.map((person) => (
          <option key={person.id} value={person.id} disabled={!person.active && person.id !== selected}>
            {person.name}
            {person.active ? "" : " (former member)"}
          </option>
        ))}
        {selected && !people.some((person) => person.id === selected) && (
          <option value={selected}>Former member</option>
        )}
      </select>
    );
  }
  if (column.type === "person") {
    const selected = Array.isArray(value) ? value : [];
    return (
      <select
        aria-label={column.name}
        multiple
        disabled={disabled || Boolean(column.conversion)}
        value={selected}
        onChange={(event) => onChange([...event.target.selectedOptions].map((option) => option.value))}
      >
        {people.map((person) => (
          <option key={person.id} value={person.id} disabled={!person.active && !selected.includes(person.id)}>
            {person.name}
            {person.active ? "" : " (former member)"}
          </option>
        ))}
        {selected
          .filter((personId) => !people.some((person) => person.id === personId))
          .map((personId) => (
            <option key={personId} value={personId}>
              Former member
            </option>
          ))}
      </select>
    );
  }
  if (column.type === "checkbox")
    return (
      <input
        aria-label={column.name}
        type="checkbox"
        checked={value === true}
        disabled={disabled || Boolean(column.conversion)}
        onChange={(event) => onChange(event.target.checked)}
      />
    );
  if (["select", "status", "multi_select"].includes(column.type))
    return (
      <select
        aria-label={column.name}
        multiple={column.type === "multi_select"}
        disabled={disabled || Boolean(column.conversion)}
        value={column.type === "multi_select" ? (Array.isArray(value) ? value : []) : String(value ?? "")}
        onChange={(event) =>
          onChange(
            column.type === "multi_select"
              ? [...event.target.selectedOptions].map((option) => option.value)
              : event.target.value || null,
          )
        }
      >
        {column.type !== "multi_select" && <option value="">Unassigned</option>}
        {column.options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.label}
          </option>
        ))}
        {typeof value === "string" && !column.options.some((option) => option.id === value) && (
          <option value={value}>Deleted option</option>
        )}
      </select>
    );
  return (
    <>
      <input
        aria-label={column.name}
        type={
          column.type === "number"
            ? "number"
            : column.type === "date" && !(String(value).includes("T") || column.config?.timeZone)
              ? "date"
              : column.type === "url"
                ? "url"
                : "text"
        }
        value={draft}
        disabled={disabled || Boolean(column.conversion)}
        onFocus={(event) => {
          setDraft(event.currentTarget.value);
          setFocused(true);
          drafts.focus(key, true);
          setDisplayedVersion(drafts.get(key)?.version);
          if (!drafts.has(key))
            drafts.set(key, {
              rowId: row.id,
              columnId: column.id,
              type: column.type,
              text: draft,
              baseRevision: row.cellRevisions[column.id] ?? 0,
              changed: false,
            });
        }}
        onChange={(event) => {
          const text = event.target.value;
          setDraft(text);
          const previous = drafts.get(key);
          drafts.set(key, {
            rowId: row.id,
            columnId: column.id,
            type: column.type,
            changed: true,
            text,
            baseRevision: previous?.baseRevision ?? row.cellRevisions[column.id] ?? 0,
          });
          setDisplayedVersion(drafts.get(key)?.version);
        }}
        onBlur={() => {
          setFocused(false);
          drafts.focus(key, false);
          const next = column.type === "number" ? (draft === "" ? null : Number(draft)) : draft || null;
          const pending = drafts.get(key);
          if (!pending?.changed) {
            drafts.delete(key);
            setDraft(String(value ?? ""));
            return;
          }
          if (!drafts.current(key, displayedVersion)) return;
          if (!canCommit() || disabled || pending.baseRevision !== (row.cellRevisions[column.id] ?? 0)) return;
          if (JSON.stringify(next) !== JSON.stringify(value)) {
            void onChange(next, pending?.baseRevision, pending.version).then((saved) => {
              if (saved) invalidateDraft((version) => version + 1);
            });
          } else drafts.delete(key);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
        }}
      />
      {focused && !disabled && pendingDraft?.changed && <small aria-live="polite">Unsaved edit</small>}
      {pendingDraft?.changed && !pendingDraft.durable && (
        <small role="alert">
          Draft storage is unavailable. Keep this tab open; this edit exists only in memory.{" "}
          <CellDraftPersistenceRetry draft={pendingDraft as StoredCellDraft} />
        </small>
      )}
      {focused && pendingDraft?.changed && displayedVersion !== pendingDraft.version && (
        <output>Draft updated in another tab. Review it before saving.</output>
      )}
      {drafts.get(key)?.changed && drafts.get(key)!.baseRevision !== (row.cellRevisions[column.id] ?? 0) && (
        <div aria-live="polite">
          <p>The server value changed: {String(value ?? "Empty")}. Your edit is preserved.</p>
          <button
            disabled={disabled}
            onClick={() => {
              const pending = drafts.get(key);
              if (!pending || !canCommit()) return;
              drafts.set(key, { ...pending, baseRevision: row.cellRevisions[column.id] ?? 0 });
              const reviewed = drafts.get(key)!;
              const next =
                column.type === "number" ? (pending.text === "" ? null : Number(pending.text)) : pending.text || null;
              void onChange(next, row.cellRevisions[column.id] ?? 0, reviewed.version).then(() => {
                invalidateDraft((version) => version + 1);
              });
            }}
          >
            Keep my edit
          </button>
          <button
            onClick={() => {
              drafts.delete(key);
              setDraft(String(value ?? ""));
            }}
          >
            Use server value
          </button>
        </div>
      )}
      {column.type === "url" && typeof value === "string" && /^https?:\/\//i.test(value) && (
        <a href={value} target="_blank" rel="noopener noreferrer">
          Open link
        </a>
      )}
    </>
  );
}

function viewDraft(view: TableView | null, columns: CollaborativeColumn[]) {
  return {
    revision: view?.revision,
    name: view?.name ?? "New view",
    kind: view?.kind ?? ("grid" as const),
    columnId: view?.columnId ?? "",
    personal: Boolean(view?.ownerId),
    filters: view?.filters?.kind === "group" ? view.filters.filters : view?.filters ? [view.filters] : [],
    join: view?.filters?.kind === "group" ? view.filters.operator : ("and" as const),
    sorts: view?.sorts ?? [],
    visible:
      view?.visibleColumnIds.filter((id) => columns.some((column) => column.id === id)) ??
      columns.map((column) => column.id),
    calculations: view?.calculations ?? {},
    gallery: view?.gallery ?? { preview: "pageCover" as const, cardSize: "medium" as const },
    timeline: {
      ...DEFAULT_TIMELINE,
      timeZone: view?.kind === "timeline" ? "UTC" : viewerTimeZone(),
      ...view?.timeline,
    } as TimelineSettings,
  };
}

const DEPENDENCY_SHIFT_LABELS: Record<DependencyShift, string> = {
  none: "Leave waiting rows where they are",
  keepGap: "Keep gaps between waiting rows",
  overlap: "Push waiting rows only when they would overlap",
};

function viewerTimeZone() {
  return new Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

function ViewEditor({
  view,
  columns,
  taskDueId,
  people,
  enabledKinds,
  dependencyRelations = [],
  createDependencyRelation,
  busy,
  save,
  remove,
}: {
  view: TableView | null;
  columns: CollaborativeColumn[];
  taskDueId: string | null;
  people: NonNullable<TableQueryResult["people"]>;
  enabledKinds: TableView["kind"][];
  /** Relations from this table to itself, which timelines can follow as dependencies. */
  dependencyRelations?: RelationDefinition[];
  createDependencyRelation?: () => void;
  busy: boolean;
  save: (payload: Record<string, unknown>, form?: TableViewSubmission) => Promise<boolean>;
  remove: () => void;
}) {
  const [editedDraft, setDraft] = useTableViewState<ReturnType<typeof viewDraft> | null>("view:edited", null);
  const formState = useContext(TableViewStateContext)!;
  const saveDraft = (payload: Record<string, unknown>) =>
    save(payload, captureTableViewSubmission(formState, "view:edited", null));
  const draft = editedDraft ?? viewDraft(view, columns);
  const updateDraft = (change: Partial<typeof draft>) => {
    setDraft((current) => ({ ...(current ?? viewDraft(view, columns)), ...change }));
  };
  const { name, kind, columnId, personal, filters, join, sorts, visible, calculations } = draft;
  const hasTaskDue = taskDueId !== null && [columnId, draft.timeline.endColumnId].includes(taskDueId);
  const endColumnMissing = Boolean(
    draft.timeline.endColumnId &&
    !columns.some(
      (column) => column.id === draft.timeline.endColumnId && column.type === "date" && column.id !== columnId,
    ),
  );
  const payload = {
    name,
    kind,
    columnId: kind === "grid" || kind === "gallery" ? null : columnId,
    personal,
    filters: { kind: "group", operator: join, filters },
    sorts,
    visibleColumnIds: visible.filter((id) => columns.some((column) => column.id === id)),
    calculations,
    gallery: draft.gallery,
    ...(kind === "timeline"
      ? {
          timeline: {
            ...draft.timeline,
            dependencyShift:
              hasTaskDue || !draft.timeline.dependencyRelationId ? "none" : draft.timeline.dependencyShift,
            dependencyRelationId: dependencyRelations.some(
              (definition) => definition.id === draft.timeline.dependencyRelationId,
            )
              ? (draft.timeline.dependencyRelationId ?? null)
              : null,
            endColumnId:
              draft.timeline.endColumnId &&
              draft.timeline.endColumnId !== columnId &&
              columns.some((column) => column.id === draft.timeline.endColumnId && column.type === "date")
                ? draft.timeline.endColumnId
                : null,
          },
        }
      : {}),
  };
  const [filterColumn, setFilterColumn] = useTableViewState("view:filter-column", ""),
    [filterValue, setFilterValue] = useTableViewState("view:filter-value", ""),
    [filterIds, setFilterIds] = useTableViewState<string[]>("view:filter-ids", []),
    [filterOperator, setFilterOperator] = useTableViewState<Extract<TableFilter, { kind: "condition" }>["operator"]>(
      "view:filter-operator",
      "eq",
    ),
    [filterError, setFilterError] = useTableViewState("view:filter-error", "");
  const filterProperty = columns.find((column) => column.id === filterColumn),
    filterType = filterProperty?.type === "formula" ? filterProperty.config?.resultType : filterProperty?.type,
    collection = filterType === "person" || filterType === "multi_select",
    numeric = filterType === "number",
    timestamp = filterType === "created_time" || filterType === "last_edited_time",
    boolean = filterType === "checkbox" || filterType === "boolean",
    noValue = filterOperator === "empty" || filterOperator === "not_empty";
  const filterOperators = [
    ...(filterType === "null" ? [] : ["eq", "neq"]),
    ...([
      "text",
      "string",
      "url",
      "select",
      "status",
      "created_by",
      "last_edited_by",
      "person",
      "multi_select",
    ].includes(String(filterType))
      ? ["contains"]
      : []),
    "empty",
    "not_empty",
    ...(numeric || timestamp || filterType === "date" ? ["gt", "gte", "lt", "lte"] : []),
  ];
  const filterOptions =
    filterType === "person" || ["created_by", "last_edited_by"].includes(String(filterType))
      ? people.map((person) => ({ id: person.id, label: `${person.name}${person.active ? "" : " (former member)"}` }))
      : (filterProperty?.options ?? []);
  return (
    <form
      className="table-settings"
      onSubmit={(event) => {
        event.preventDefault();
        if (busy || (kind === "timeline" && endColumnMissing)) return;
        void saveDraft({
          ...payload,
          ...(view ? { id: view.id, revision: draft.revision } : {}),
        });
      }}
    >
      {editedDraft && view && draft.revision !== view.revision && (
        <p role="alert">
          These settings changed while you were editing.
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setDraft(null);
            }}
          >
            Reload latest settings
          </button>
        </p>
      )}
      <label>
        View name
        <input
          value={name}
          disabled={busy}
          onChange={(event) => updateDraft({ name: event.target.value })}
          required
          maxLength={200}
        />
      </label>
      <label>
        Layout
        <select
          value={kind}
          disabled={busy}
          onChange={(event) => updateDraft({ kind: event.target.value as TableView["kind"] })}
        >
          {[...new Set([...enabledKinds, ...(view ? [view.kind] : [])])].map((layoutKind) => (
            <option key={layoutKind}>{layoutKind}</option>
          ))}
        </select>
      </label>
      {(kind === "board" || kind === "calendar" || kind === "timeline") && (
        <label>
          {kind === "board" ? "Group property" : kind === "timeline" ? "Start date property" : "Date property"}
          <select
            required
            value={columnId}
            disabled={busy}
            onChange={(event) => updateDraft({ columnId: event.target.value })}
          >
            <option value="">Choose property</option>
            {columns
              .filter((column) =>
                kind === "board" ? ["select", "status"].includes(column.type) : column.type === "date",
              )
              .map((column) => (
                <option key={column.id} value={column.id}>
                  {column.name}
                </option>
              ))}
          </select>
        </label>
      )}
      {kind === "timeline" && (
        <>
          <label>
            End date property
            <select
              value={draft.timeline.endColumnId ?? ""}
              disabled={busy}
              onChange={(event) =>
                updateDraft({ timeline: { ...draft.timeline, endColumnId: event.target.value || null } })
              }
            >
              <option value="">None (one day or one hour)</option>
              {endColumnMissing && <option value={draft.timeline.endColumnId ?? ""}>Missing date property</option>}
              {columns
                .filter((column) => column.type === "date" && column.id !== columnId)
                .map((column) => (
                  <option key={column.id} value={column.id}>
                    {column.name}
                  </option>
                ))}
            </select>
          </label>
          <label>
            Zoom
            <select
              value={draft.timeline.zoom}
              disabled={busy}
              onChange={(event) =>
                updateDraft({ timeline: { ...draft.timeline, zoom: event.target.value as TimelineZoom } })
              }
            >
              {TIMELINE_ZOOMS.map((zoom) => (
                <option key={zoom}>{zoom}</option>
              ))}
            </select>
          </label>
          <label>
            Timeline timezone
            <input
              value={draft.timeline.timeZone ?? "UTC"}
              disabled={busy}
              placeholder="America/Los_Angeles"
              onChange={(event) => updateDraft({ timeline: { ...draft.timeline, timeZone: event.target.value } })}
              maxLength={100}
              required
            />
          </label>
          <label>
            Dependencies
            <select
              value={draft.timeline.dependencyRelationId ?? ""}
              disabled={busy}
              onChange={(event) =>
                updateDraft({ timeline: { ...draft.timeline, dependencyRelationId: event.target.value || null } })
              }
            >
              <option value="">None</option>
              {dependencyRelations.map((definition) => (
                <option key={definition.id} value={definition.id}>
                  {definition.name}
                </option>
              ))}
            </select>
          </label>
          {!dependencyRelations.length && createDependencyRelation && (
            <button type="button" disabled={busy} onClick={createDependencyRelation}>
              Add a “Blocked by” relation
            </button>
          )}
          <label>
            When a row moves
            <select
              value={hasTaskDue ? "none" : (draft.timeline.dependencyShift ?? "none")}
              disabled={busy || !draft.timeline.dependencyRelationId || hasTaskDue}
              onChange={(event) =>
                updateDraft({
                  timeline: { ...draft.timeline, dependencyShift: event.target.value as DependencyShift },
                })
              }
            >
              {DEPENDENCY_SHIFTS.map((shift) => (
                <option key={shift} value={shift}>
                  {DEPENDENCY_SHIFT_LABELS[shift]}
                </option>
              ))}
            </select>
          </label>
        </>
      )}
      {kind === "timeline" && hasTaskDue && <p>Automatic shifting is unavailable for task due dates.</p>}
      {kind === "timeline" && endColumnMissing && (
        <p>Choose an end date property or select None to repair this view.</p>
      )}
      {kind === "gallery" && (
        <>
          <label>
            Card preview
            <select
              value={draft.gallery.preview}
              onChange={(event) =>
                updateDraft({ gallery: { ...draft.gallery, preview: event.target.value as "pageCover" | "none" } })
              }
            >
              <option value="pageCover">Page cover</option>
              <option value="none">None</option>
            </select>
          </label>
          <label>
            Card size
            <select
              value={draft.gallery.cardSize}
              onChange={(event) =>
                updateDraft({
                  gallery: { ...draft.gallery, cardSize: event.target.value as "small" | "medium" | "large" },
                })
              }
            >
              <option>small</option>
              <option>medium</option>
              <option>large</option>
            </select>
          </label>
        </>
      )}
      <label>
        <input
          type="checkbox"
          checked={personal}
          disabled={busy}
          onChange={(event) => updateDraft({ personal: event.target.checked })}
        />
        Personal view
      </label>
      <fieldset disabled={busy}>
        <legend>Filters</legend>
        <select
          aria-label="Filter combination"
          value={join}
          onChange={(event) => updateDraft({ join: event.target.value as "and" | "or" })}
        >
          <option value="and">Match all</option>
          <option value="or">Match any</option>
        </select>
        {filters.map((filter, index) => (
          <p key={index}>
            {filter.kind === "condition"
              ? `${columns.find((column) => column.id === filter.columnId)?.name ?? "Removed property"} ${filter.operator} ${JSON.stringify(filter.value ?? "")}`
              : "Filter group"}
            <button type="button" onClick={() => updateDraft({ filters: filters.filter((_, i) => i !== index) })}>
              Remove
            </button>
          </p>
        ))}
        <select
          aria-label="Filter property"
          value={filterColumn}
          onChange={(event) => {
            const next = columns.find((column) => column.id === event.target.value);
            setFilterColumn(event.target.value);
            setFilterOperator(next?.type === "formula" && next.config?.resultType === "null" ? "empty" : "eq");
            setFilterValue("");
            setFilterIds([]);
            setFilterError("");
          }}
        >
          <option value="">Choose property</option>
          {columns.map((column) => (
            <option key={column.id} value={column.id}>
              {column.name}
            </option>
          ))}
        </select>
        <select
          aria-label="Filter operator"
          value={filterOperator}
          onChange={(event) => {
            setFilterOperator(event.target.value as typeof filterOperator);
            setFilterValue("");
            setFilterIds([]);
            setFilterError("");
          }}
        >
          {filterOperators.map((operator) => (
            <option key={operator}>{operator}</option>
          ))}
        </select>
        {!noValue &&
          (boolean ||
          collection ||
          ["select", "status", "created_by", "last_edited_by"].includes(String(filterType)) ? (
            <select
              key={`${filterColumn}:${filterOperator}`}
              aria-label="Filter value"
              multiple={collection && filterOperator !== "contains"}
              value={collection && filterOperator !== "contains" ? filterIds : filterValue}
              onChange={(event) => {
                if (collection && filterOperator !== "contains")
                  setFilterIds([...event.target.selectedOptions].map((option) => option.value));
                else setFilterValue(event.target.value);
              }}
            >
              {(!collection || filterOperator === "contains") && <option value="">Choose value</option>}
              {boolean
                ? ["true", "false"].map((value) => <option key={value}>{value}</option>)
                : filterOptions.map((option) => (
                    <option key={option.id} value={option.id}>
                      {option.label}
                    </option>
                  ))}
            </select>
          ) : (
            <input
              aria-label="Filter value"
              type={numeric ? "number" : "text"}
              step={numeric ? "any" : undefined}
              value={filterValue}
              onChange={(event) => setFilterValue(event.target.value)}
              maxLength={10_000}
              placeholder={timestamp || filterType === "date" ? "ISO date or timestamp" : "Value"}
            />
          ))}
        {filterError && <p role="alert">{filterError}</p>}
        <button
          type="button"
          disabled={!filterColumn || filterType === undefined}
          onClick={() => {
            let value: TableValue | undefined;
            if (!noValue) {
              if (numeric) {
                value = Number(filterValue);
                if (!filterValue.trim() || !Number.isFinite(value)) {
                  setFilterError("Enter a finite number.");
                  return;
                }
              } else if (timestamp || filterType === "date") {
                if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(filterValue) || !Number.isFinite(Date.parse(filterValue))) {
                  setFilterError("Enter an ISO date or timestamp.");
                  return;
                }
                value = timestamp ? Date.parse(filterValue) : filterValue;
              } else if (boolean) {
                if (!filterValue) {
                  setFilterError("Choose true or false.");
                  return;
                }
                value = filterValue === "true";
              } else if (collection && filterOperator !== "contains") {
                if (filterIds.length > 100) {
                  setFilterError("Choose at most 100 values.");
                  return;
                }
                value = [...new Set(filterIds)].sort();
              } else value = filterValue;
              if (
                !filterValue &&
                ((collection && filterOperator === "contains") ||
                  ["select", "status", "created_by", "last_edited_by"].includes(String(filterType)))
              ) {
                setFilterError("Choose a value.");
                return;
              }
            }
            setFilterError("");
            updateDraft({
              filters: [
                ...filters,
                {
                  kind: "condition",
                  columnId: filterColumn,
                  operator: filterOperator,
                  ...(value === undefined ? {} : { value }),
                },
              ],
            });
          }}
        >
          Add filter
        </button>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Sort order</legend>
        {sorts.map((sort, index) => (
          <label key={index}>
            {columns.find((column) => column.id === sort.columnId)?.name}
            <select
              value={sort.direction}
              onChange={(event) =>
                updateDraft({
                  sorts: sorts.map((s, i) =>
                    i === index ? { ...s, direction: event.target.value as "asc" | "desc" } : s,
                  ),
                })
              }
            >
              <option value="asc">Ascending</option>
              <option value="desc">Descending</option>
            </select>
            <button type="button" onClick={() => updateDraft({ sorts: sorts.filter((_, i) => i !== index) })}>
              Remove
            </button>
          </label>
        ))}
        <select
          aria-label="Add sort property"
          value=""
          onChange={(event) => updateDraft({ sorts: [...sorts, { columnId: event.target.value, direction: "asc" }] })}
        >
          <option value="">Add sort…</option>
          {columns.map((column) => (
            <option key={column.id} value={column.id}>
              {column.name}
            </option>
          ))}
        </select>
      </fieldset>
      <fieldset disabled={busy}>
        <legend>Visible properties and calculations</legend>
        {columns.map((column) => (
          <label key={column.id}>
            <input
              type="checkbox"
              checked={visible.includes(column.id)}
              onChange={(event) =>
                updateDraft({
                  visible: event.target.checked ? [...visible, column.id] : visible.filter((id) => id !== column.id),
                })
              }
            />
            {column.name}
            <select
              aria-label={`Calculation for ${column.name}`}
              value={calculations[column.id] ?? ""}
              onChange={(event) => {
                const next = { ...calculations };
                if (event.target.value) next[column.id] = event.target.value as CalculationKind;
                else delete next[column.id];
                updateDraft({ calculations: next });
              }}
            >
              <option value="">No calculation</option>
              {allowedCalculationKinds(column).map((calculationKind) => (
                <option key={calculationKind}>{calculationKind}</option>
              ))}
            </select>
          </label>
        ))}
      </fieldset>
      <button disabled={busy || (kind === "timeline" && endColumnMissing)}>Save view</button>
      {view && (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() =>
              void saveDraft({
                ...payload,
                name: `${name} copy`,
              })
            }
          >
            Save as new view
          </button>
          <button type="button" disabled={busy} onClick={remove}>
            Delete view
          </button>
        </>
      )}
    </form>
  );
}

function PropertyEditor({
  columns,
  fixedColumnIds,
  busy,
  command,
}: {
  columns: CollaborativeColumn[];
  fixedColumnIds: string[];
  busy: boolean;
  command: TableMutationCommand;
}) {
  const state = useContext(TableViewStateContext)!;
  const [name, setName] = useTableViewState("property:new-name", ""),
    [type, setType] = useTableViewState("property:new-type", "text"),
    [source, setSource] = useTableViewState("property:new-source", "");
  return (
    <section className="table-settings">
      <h3>Properties</h3>
      {columns.map((column) =>
        fixedColumnIds.includes(column.id) ? (
          <p key={column.id}>{column.name} · Fixed task property</p>
        ) : (
          <Property key={column.id} column={column} columns={columns} busy={busy} command={command} />
        ),
      )}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (busy) return;
          void command("create_column", { name, type, ...(type === "formula" ? { source } : {}) }, false, {
            acknowledgements: [
              captureTableViewSubmission(state, "property:new-name"),
              captureTableViewSubmission(state, "property:new-source"),
            ],
          });
        }}
      >
        <input
          aria-label="New property name"
          required
          value={name}
          disabled={busy}
          maxLength={200}
          onChange={(event) => setName(event.target.value)}
        />
        <select
          aria-label="New property type"
          value={type}
          disabled={busy}
          onChange={(event) => setType(event.target.value)}
        >
          {TABLE_COLUMN_TYPES.map((columnType) => (
            <option key={columnType}>{columnType}</option>
          ))}
        </select>
        {type === "formula" && (
          <input
            aria-label="New formula"
            value={source}
            disabled={busy}
            required
            placeholder='prop("Amount") * 2'
            onChange={(event) => setSource(event.target.value)}
          />
        )}
        <button disabled={busy}>Add property</button>
      </form>
    </section>
  );
}
function Property({
  column,
  columns,
  busy,
  command,
}: {
  column: CollaborativeColumn;
  columns: CollaborativeColumn[];
  busy: boolean;
  command: TableMutationCommand;
}) {
  const state = useContext(TableViewStateContext)!;
  const currentSource = column.config?.ast
    ? format(
        (column.config as unknown as FormulaTypeOptions).ast,
        new Map(columns.map((property) => [property.id, property.name])),
      )
    : String(column.config?.source ?? "");
  const [editedName, setNameDraft, acceptName] = useTableViewState<ReturnType<typeof propertyDraft> | null>(
      `property:${column.id}:name`,
      null,
    ),
    [editedSource, setSourceDraft, acceptSource] = useTableViewState<ReturnType<typeof propertyDraft> | null>(
      `property:${column.id}:source`,
      null,
    ),
    [option, setOption] = useTableViewState(`property:${column.id}:option`, ""),
    [clearInvalid, setClearInvalid] = useTableViewState(
      `property:${column.id}:clear-invalid:${column.conversion?.id ?? ""}`,
      false,
    );
  useEffect(() => {
    if (editedName?.value === column.name) acceptName(null);
    if (editedSource?.value === currentSource) acceptSource(null);
  }, [editedName, editedSource, column.name, currentSource, acceptName, acceptSource]);
  const nameDraft = editedName ?? propertyDraft(column.name, column.revision),
    sourceDraft = editedSource ?? propertyDraft(currentSource, column.revision);
  const conflict =
    (editedName && nameDraft.revision !== column.revision) ||
    (editedSource && sourceDraft.revision !== column.revision);
  return (
    <div className="table-property">
      {conflict && (
        <p role="alert">
          These settings changed while you were editing.
          <button
            disabled={busy}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => {
              setNameDraft(null);
              setSourceDraft(null);
            }}
          >
            Reload latest settings
          </button>
        </p>
      )}
      <input
        aria-label={`Name for ${column.name}`}
        value={nameDraft.value}
        disabled={busy}
        onChange={(event) => setNameDraft((current) => ({ ...(current ?? nameDraft), value: event.target.value }))}
        onBlur={() => {
          if (nameDraft.value !== nameDraft.original)
            void command(
              "update_column",
              {
                columnId: column.id,
                name: nameDraft.value,
                revision: nameDraft.revision,
              },
              false,
              { acknowledgements: [captureTableViewSubmission(state, `property:${column.id}:name`, null)] },
            );
        }}
      />
      <select
        aria-label={`Type for ${column.name}`}
        value={column.conversion?.type ?? column.type}
        disabled={busy || Boolean(column.conversion) || column.type === "formula"}
        onChange={(event) => {
          void command("prepare_type", { columnId: column.id, type: event.target.value, revision: column.revision });
        }}
      >
        {TABLE_COLUMN_TYPES.filter((columnType) => columnType !== "formula").map((columnType) => (
          <option key={columnType}>{columnType}</option>
        ))}
      </select>
      {column.type === "formula" && (
        <>
          <input
            aria-label={`Formula for ${column.name}`}
            value={sourceDraft.value}
            disabled={busy}
            onChange={(event) =>
              setSourceDraft((current) => ({ ...(current ?? sourceDraft), value: event.target.value }))
            }
          />
          <button
            disabled={busy}
            onClick={() =>
              void command(
                "update_column",
                {
                  columnId: column.id,
                  revision: sourceDraft.revision,
                  source: sourceDraft.value,
                },
                false,
                { acknowledgements: [captureTableViewSubmission(state, `property:${column.id}:source`, null)] },
              )
            }
          >
            Update formula
          </button>
        </>
      )}
      {column.conversion && (
        <output>
          Preview: {column.conversion.converted} converted, {column.conversion.empty} empty,{" "}
          {column.conversion.failures} invalid of {column.conversion.total} rows. Generation{" "}
          {column.conversion.generation}, schema {column.conversion.schemaRevision}.
          {column.conversion.failures > 0 && (
            <label>
              <input
                type="checkbox"
                checked={clearInvalid}
                disabled={busy}
                onChange={(event) => setClearInvalid(event.target.checked)}
              />
              Clear these values
            </label>
          )}
          <button
            disabled={busy || (column.conversion.failures > 0 && !clearInvalid)}
            onClick={() =>
              void command("commit_type", { columnId: column.id, conversionId: column.conversion!.id, clearInvalid })
            }
          >
            Commit type change
          </button>
          <button
            disabled={busy}
            onClick={() => {
              void command("cancel_type", { columnId: column.id, conversionId: column.conversion!.id });
            }}
          >
            Cancel
          </button>
        </output>
      )}
      {["select", "multi_select", "status"].includes(column.type) && (
        <>
          <span>
            {column.options.map((existingOption) => (
              <button
                key={existingOption.id}
                disabled={busy}
                title="Delete option; existing cells keep a deleted-option marker"
                onClick={() => void command("delete_option", { columnId: column.id, optionId: existingOption.id })}
              >
                {existingOption.label} ×
              </button>
            ))}
          </span>
          <input
            aria-label={`New option for ${column.name}`}
            value={option}
            disabled={busy}
            onChange={(event) => setOption(event.target.value)}
          />
          <button
            disabled={busy || !option}
            onClick={() => {
              void command("add_option", { columnId: column.id, label: option }, false, {
                acknowledgements: [captureTableViewSubmission(state, `property:${column.id}:option`)],
              });
            }}
          >
            Add option
          </button>
        </>
      )}
      <button disabled={busy} onClick={() => void command("delete_column", { columnId: column.id }, true)}>
        Delete property
      </button>
    </div>
  );
}

function propertyDraft(value: string, revision: number) {
  return { value, original: value, revision };
}
