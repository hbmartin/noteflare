import { ApprovalObserver, onReviewReturn } from "./approval-observer";
import { useCallback, useEffect, useEffectEvent, useId, useLayoutEffect, useRef, useState } from "react";
import { PREPARE_SIDEBAR_SAVE } from "../shared/plugin-contracts";
import type { PluginDocument, PluginSearch, PluginSource, PluginSpaces } from "../shared/plugin-contracts";
import { PAGE_TITLE_MAX } from "../shared/validation";
import { PluginToolError, requestFits, type CreateInput, type PluginApi, type SaveInput } from "./api";
import {
  keyboardScrollDirection,
  keyboardScrollEnded,
  keyboardScrollPolicy,
  keyReleasesScroll,
  sidebarNavigationKeys,
  type FrameTime,
  type KeyboardScroll,
  type KeyboardScrollPolicy,
  type ScrollDirection,
} from "./keyboard-scroll";
import { MarkdownPreview } from "./MarkdownPreview";
import { LiveEditorLauncher } from "./LiveEditorLauncher";
import { SourcePreview } from "./SourcePreview";
import type { ContextStatus } from "./model-context";
import { usePageListing } from "./use-page-listing";

type Destination = { id: string; title: string };
type Message = { text: string; clearOnPaging?: boolean };
type SaveResult = { page: PluginDocument | null; saveNotice?: Message };
type SavedView = SaveResult & { source: PluginSource | null };
type SaveMode = "standalone" | "navigation";
type Navigation = {
  token: number;
  pageId?: string | undefined;
  noticeTrigger?: HTMLButtonElement | undefined;
  run: (view: SavedView, discardSelection?: boolean) => Promise<void>;
};
type CreationOutcome = { operationId: string; title: string } & (
  | { kind: "created"; pageId: string }
  | { kind: "saved_unavailable" | "rejected" | "unconfirmed" }
);
type NoticeFocus = { token: number; trigger: HTMLElement } & (
  | { target: "heading" | "trigger" }
  | { target: "next"; index: number; outcomeId?: string | undefined }
);
type SidebarFocus = { trigger: HTMLElement; waitForReturn: boolean; ownedFocusWhenQueued: boolean };
type FocusAttempt = "layout" | "return" | "keyboard";
type ScrollPosition = { left: number; top: number; horizontalRange: number; verticalRange: number };
type ScrollAxisEvidence = {
  pressCoordinate: number;
  lastCoordinate: number;
  moved: boolean;
  // The pointer coordinate when the offset changed without enough evidence of a drag.
  pendingFrom: number | null;
};
type SidebarPointer = {
  id: number;
  pointerType: string;
  button: number;
  buttons: number;
  trigger: HTMLElement | null;
  startedOnTrigger: boolean;
  scroll: {
    element: Element;
    position: ScrollPosition;
    onScrollbar: boolean;
    horizontal: ScrollAxisEvidence;
    vertical: ScrollAxisEvidence;
  } | null;
  targetListeners: AbortController | null;
  travelSettled: boolean;
  scrolled: boolean;
  choseContent: boolean;
  released: boolean;
};
// Pen contact can jitter by a pixel or so without the user moving a scrollbar thumb.
const penTravelSlop = 2;
export type PluginTarget = { id: string; kind: "document" | "resolve" } | PluginSource;
type MutationReceipt = Awaited<ReturnType<PluginApi["save"]>>;
type SidebarApproval = Awaited<ReturnType<PluginApi["prepareSidebarSave"]>> & {
  kind: "waiting" | "unverifiable" | "saved_without_receipt";
};
type SidebarSaveStatus = Awaited<ReturnType<PluginApi["sidebarSaveStatus"]>>;
type DocumentVersion = Pick<PluginDocument, "revision" | "contentEpoch">;
type UpdateRecovery = {
  contentEpoch: number;
  revision: number | null;
  kind: "unconfirmed" | "saved" | "saved_without_receipt";
};
function needsFreshRead(update: UpdateRecovery) {
  return update.kind === "saved_without_receipt" || update.revision === null;
}
type DocumentRead = { document: PluginDocument; confirmations: ReadonlySet<UpdateRecovery> };
type DiscardedSaveResult = { kind: "rejected" } | { kind: "unconfirmed"; baseline: DocumentVersion };
type ReadStatus = { refreshRequired: boolean; uncertain: boolean; savedWithoutReceipt: boolean } | null;
type PendingMutation = {
  session: number;
  markdown: string;
  expectedEpoch: number;
  approvalRequired: boolean;
  navigationToken?: number;
  acknowledgement?: MutationReceipt;
  approval?: SidebarApproval;
} & ({ kind: "create"; input: CreateInput } | { kind: "update"; input: SaveInput });
type UpdateIdentity = Pick<SaveInput, "operation_id" | "page_id" | "expected_content_epoch"> & {
  expected_revision: number | null;
};
type PreviousReview = { id: string; reviewUrl: string | undefined; restoredCreate: boolean };
type DiscardedApproval = {
  reviewUrl?: string | undefined;
  checking?: Promise<boolean>;
  recoveryDeadline?: number;
  reconciled?: boolean;
} & (
  | {
      kind: "create";
      input: Pick<CreateInput, "operation_id" | "title"> & Partial<Pick<CreateInput, "space_id" | "parent_id">>;
    }
  | { kind: "update"; input: UpdateIdentity }
);
const APPROVAL_RECOVERY_MS = 120_000;
const UNVERIFIABLE_APPROVAL = { state: "failed", errorCode: "operation_receipt_unverifiable" } as const;
const SAVED_UNAVAILABLE = "Saved in NoteFlare. This connection can no longer open the saved document.";

function isUnverifiableApproval(code: string | undefined) {
  return code === "operation_receipt_unverifiable" || code === "save_expired";
}

function approvalRecoveryExpired(entry: DiscardedApproval) {
  return entry.recoveryDeadline !== undefined && performance.now() >= entry.recoveryDeadline;
}

function discardBlocked(mode: SaveMode | null | undefined, staysOnPage: boolean) {
  return mode === "navigation" || (mode === "standalone" && staysOnPage);
}

function compareVersion(page: DocumentVersion, version: DocumentVersion | UpdateRecovery) {
  return page.contentEpoch - version.contentEpoch || (version.revision === null ? 0 : page.revision - version.revision);
}

function creationMessage(creation: CreationOutcome) {
  if (creation.kind === "created") return `Created ${creation.title}.`;
  if (creation.kind === "saved_unavailable")
    return `Created “${creation.title}”. This connection can no longer open the document.`;
  if (creation.kind === "unconfirmed")
    return `Couldn’t confirm whether “${creation.title}” was created. Check the wiki before creating it again.`;
  return `Couldn’t create “${creation.title}”.`;
}

function creationOutcomeRows(container: HTMLElement | null) {
  return Array.from(container?.querySelectorAll<HTMLElement>("[data-creation-outcome]") ?? []);
}

function moveFocus(destination: HTMLElement | null | undefined) {
  if (!destination?.isConnected || document.activeElement === destination) return false;
  destination.focus();
  return document.activeElement === destination;
}

function readScrollPosition(element: Element): ScrollPosition {
  return {
    left: element.scrollLeft,
    top: element.scrollTop,
    horizontalRange: element.scrollWidth - element.clientWidth,
    verticalRange: element.scrollHeight - element.clientHeight,
  };
}

function keyboardScrollTarget(target: Element, { axis, sign }: ScrollDirection) {
  const viewport = document.scrollingElement;
  const horizontal = axis === "left";
  for (let element: Element | null = target; element; element = element.parentElement) {
    const style = getComputedStyle(element);
    const overflow = horizontal ? style.overflowX : style.overflowY;
    const canScroll =
      element === viewport
        ? overflow !== "hidden" && overflow !== "clip"
        : overflow === "auto" || overflow === "scroll" || overflow === "overlay";
    if (!canScroll) continue;

    const position = readScrollPosition(element);
    const range = horizontal ? position.horizontalRange : position.verticalRange;
    if (range <= 0) continue;
    const rtl = horizontal && style.direction === "rtl";
    const minimum = rtl ? -range : 0;
    const maximum = rtl ? 0 : range;
    const distanceToBoundary = sign < 0 ? position[axis] - minimum : maximum - position[axis];
    // Scroll ranges are rounded to whole CSS pixels.
    if (distanceToBoundary > 0.5) return { element, offset: position[axis] };

    const overscroll = horizontal ? style.overscrollBehaviorX : style.overscrollBehaviorY;
    if (overscroll === "contain" || overscroll === "none") break;
  }
  return null;
}

// A press inside the scroller's box but outside its client area landed on a scrollbar or border.
function pressedScrollbar(scroller: Element, { clientX, clientY }: PointerEvent) {
  const viewport = scroller === document.scrollingElement;
  const box = scroller.getBoundingClientRect();
  const inBox = viewport
    ? clientX >= 0 && clientX < window.innerWidth && clientY >= 0 && clientY < window.innerHeight
    : clientX >= box.left && clientX < box.right && clientY >= box.top && clientY < box.bottom;
  // The root box moves with the page, but the viewport's scrollbars do not.
  const x = clientX - box.left - (viewport ? window.scrollX : 0) - scroller.clientLeft;
  const y = clientY - box.top - (viewport ? window.scrollY : 0) - scroller.clientTop;
  return inBox && (x < 0 || x >= scroller.clientWidth || y < 0 || y >= scroller.clientHeight);
}

function observeScrollAxis(
  axis: ScrollAxisEvidence,
  previousOffset: number,
  offset: number,
  previousRange: number,
  range: number,
  requiresTravel: boolean,
) {
  // The range is rounded to whole CSS pixels, while the offset can be fractional or negative.
  const clamped =
    range < previousRange &&
    Math.abs(previousOffset) > range &&
    Math.abs(offset - Math.sign(previousOffset) * range) <= 1;
  if (offset === previousOffset || clamped) return false;
  if (axis.moved || (!requiresTravel && range === previousRange)) return true;
  // Scrolling can have another cause even at the same range. Wait for travel along this axis.
  axis.pendingFrom ??= axis.lastCoordinate;
  return false;
}

function travelTest(pointerType: string, event: MouseEvent) {
  if (pointerType === "pen") return (distance: number) => distance > penTravelSlop;
  if (event instanceof PointerEvent) return (distance: number) => distance > 0;
  // MouseEvent coordinates are whole pixels, so they can sit up to a pixel from a still press.
  return (distance: number) => distance >= 1;
}

function recordAxisTravel(axis: ScrollAxisEvidence, coordinate: number, travelled: (distance: number) => boolean) {
  axis.lastCoordinate = coordinate;
  if (axis.pendingFrom !== null) return travelled(Math.abs(coordinate - axis.pendingFrom));
  axis.moved ||= travelled(Math.abs(coordinate - axis.pressCoordinate));
  return false;
}

function scrollAxisAt(coordinate: number): ScrollAxisEvidence {
  return { pressCoordinate: coordinate, lastCoordinate: coordinate, moved: false, pendingFrom: null };
}

// Only a mouse or pen can drag a native scrollbar, and Chromium can withhold pointerup afterwards.
function dragsScrollbar({ pointerType }: SidebarPointer) {
  return pointerType === "mouse" || pointerType === "pen";
}

function hasPendingScroll({ scroll }: SidebarPointer) {
  return !!scroll && (scroll.horizontal.pendingFrom !== null || scroll.vertical.pendingFrom !== null);
}

function rejectedMutation(cause: unknown, kind: PendingMutation["kind"]) {
  return cause instanceof PluginToolError &&
    (["page_changed", "invalid_markdown", "request_too_large", "too_many_blocks", "document_limit"].includes(
      cause.code,
    ) ||
      (kind === "create" && cause.code === "page_creation_expired"))
    ? cause
    : null;
}

export function PluginApp({
  api,
  initialPageId,
  target,
  navigationRequest = 0,
}: {
  api: PluginApi;
  initialPageId?: string | undefined;
  target?: PluginTarget;
  navigationRequest?: number;
}) {
  const pageList = useRef<HTMLUListElement>(null);
  const pager = useRef<HTMLButtonElement>(null);
  const keepPagerFocus = useCallback((jump: HTMLButtonElement | null) => {
    if (!jump) return undefined;
    // React detaches this ref before removing the focused jump button on refresh.
    return () => {
      if (document.hasFocus() && document.activeElement === jump) moveFocus(pager.current);
    };
  }, []);
  const {
    listingSnapshot,
    listingNotice,
    loadingMore,
    paginationError,
    refreshStatus,
    recent,
    replaceListing,
    refreshNavigation,
    showCreated,
    loadMore,
    resetListing,
    invalidateListing,
  } = usePageListing(api);
  const recentHeading = useId();
  const creationNoticeId = useId();
  const pagingPauseId = useId();
  const [spaces, setSpaces] = useState<PluginSpaces | null>(null);
  const [spaceId, setSpaceId] = useState("");
  const [parents, setParents] = useState<Destination[]>([]);
  const [search, setSearch] = useState<PluginSearch | null>(null);
  const [query, setQuery] = useState("");
  const [page, setPageState] = useState<PluginDocument | null>(null);
  const shownPage = useRef<PluginDocument | null>(null);
  const setPage = useCallback((document: PluginDocument | null) => {
    shownPage.current = document;
    setPageState(document);
  }, []);
  const [source, setSource] = useState<PluginSource | null>(null);
  const [draft, setDraft] = useState("");
  const [title, setTitle] = useState("");
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(true);
  const [saveMode, setSaveMode] = useState<SaveMode | null>(null);
  const [recovery, setRecovery] = useState<"uncertain" | "acknowledged" | SidebarApproval | null>(null);
  const [error, setError] = useState<Message | null>(null);
  const [notice, setNotice] = useState<Message | null>(null);
  const [readStatus, setReadStatus] = useState<ReadStatus>(null);
  const [leavingDocument, setLeavingDocument] = useState(false);
  const [creationWarnings, setCreationWarnings] = useState<ReadonlySet<string>>(new Set());
  const [creationOutcomes, setCreationOutcomes] = useState<(CreationOutcome & { announce?: boolean })[]>([]);
  const [discardedSaveNotice, setDiscardedSaveNotice] = useState<DiscardedSaveResult["kind"] | null>(null);
  const [contextNotice, setContextNotice] = useState("");
  const [conflict, setConflict] = useState(false);
  const [latest, setLatest] = useState<DocumentRead | null>(null);
  const [navigation, setNavigation] = useState<Navigation | null>(null);
  const preview = useRef<HTMLElement>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const keepEditingButton = useRef<HTMLButtonElement>(null);
  const documentHeading = useRef<HTMLHeadingElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const creationNotices = useRef<HTMLDivElement>(null);
  const warningDismiss = useRef<HTMLButtonElement>(null);
  const noticeFocus = useRef<(NoticeFocus & SidebarFocus) | null>(null);
  const lastSidebarFocus = useRef<HTMLElement | null>(null);
  const returningToFrame = useRef(false);
  const pointerFocus = useRef<"gesture" | "keyboard" | null>(null);
  const deferredCreationOutcomes = useRef<CreationOutcome[]>([]);
  const pending = useRef<PendingMutation | null>(null);
  const inFlight = useRef<{ mode: SaveMode } | null>(null);
  const updateWrites = useRef(new Map<string, Promise<MutationReceipt>>());
  const unconfirmedUpdates = useRef(new Map<string, Map<string, UpdateRecovery>>());
  const discardedCreates = useRef(new Set<string>());
  const discardedSaveResults = useRef(new Map<string, DiscardedSaveResult>());
  // Approval links stay valid after their draft is discarded, so their outcome is followed until it settles.
  const discardedApprovals = useRef(new Map<string, DiscardedApproval>());
  const approvalChecks = useRef(new ApprovalObserver());
  const [previousReviews, setPreviousReviews] = useState<PreviousReview[]>([]);
  const [distinctCreation, setDistinctCreation] = useState(false);
  const draftEdits = useRef(0);
  const syncPreviousReviews = useCallback(() => {
    setPreviousReviews(
      Array.from(discardedApprovals.current, ([id, entry]) => ({
        id,
        reviewUrl: entry.reviewUrl,
        restoredCreate: entry.kind === "create" && !entry.input.space_id,
      })),
    );
  }, []);
  const [previousMessage, setPreviousMessage] = useState("");
  const connection = useRef(Symbol());
  const draftSession = useRef(0);
  const contextRequest = useRef<symbol | null>(null);
  const draftValue = useRef("");
  const initialHandled = useRef<string | undefined>(undefined);
  const initializing = useRef(true);
  const loadedApi = useRef<PluginApi | null>(null);
  const mounted = useRef(false);
  const navigationToken = useRef(0);
  const searchGeneration = useRef(0);
  const dirty = creating ? !!draft || !!title : editing && draft !== page?.markdown;
  const saving = saveMode !== null;

  const listing = listingSnapshot?.listing ?? null;
  const writable = spaces?.spaces.find((space) => space.id === spaceId)?.canEdit === true;
  const sidebarWrites = spaces?.scopes.includes("pages:write:sidebar") && !spaces.scopes.includes("pages:write");
  const waitingForApproval = typeof recovery === "object" ? recovery : null;
  const canOpenApproval = waitingForApproval && waitingForApproval.kind !== "saved_without_receipt";
  const refreshRequired = readStatus?.refreshRequired === true;
  const shownNotice = !leavingDocument && readStatus?.savedWithoutReceipt ? SAVED_UNAVAILABLE : notice?.text;
  const needsReconciliation = conflict || (!creating && editing && refreshRequired);
  const versionBlocksSave = (conflict || refreshRequired) && !waitingForApproval && recovery !== "acknowledged";
  const parentId = parents.at(-1)?.id;
  const hasRestoredCreate = creating && previousReviews.some((review) => review.restoredCreate);
  const needsCreateConfirmation = hasRestoredCreate && !distinctCreation;
  const recentInFolder = recent.filter((item) => item.spaceId === spaceId && item.parentId === (parentId ?? null));
  const refreshingListing = refreshStatus === "rebuild" || (loadingMore && refreshStatus === "tail");
  const listingProgress = refreshingListing ? "Refreshing navigation…" : loadingMore ? "Loading more pages…" : "";
  const listingCount =
    listingSnapshot?.showPager && listing
      ? `${listing.pages.length} ${listing.pages.length === 1 ? "page" : "pages"} loaded.`
      : "";
  const listingStatus = !search && listing ? listingProgress || listingNotice || listingCount : "";
  const pagingStatus = !search && listing ? paginationError : "";
  const refreshDisabled = busy || loadingMore || refreshStatus === "rebuild";
  const morePagesDisabled = !listing?.nextCursor || busy || loadingMore || refreshStatus !== null;
  const pagingPausedForCheck = refreshStatus === "tail" && !loadingMore;

  function report(
    cause: unknown,
    { hasDraft = editing, clearOnPaging = false }: { hasDraft?: boolean; clearOnPaging?: boolean } = {},
  ) {
    setError({ text: cause instanceof Error ? cause.message : "NoteFlare is temporarily unavailable.", clearOnPaging });
    if (
      cause instanceof PluginToolError &&
      hasDraft &&
      (cause.code === "page_changed" ||
        (!creating && ["operation_receipt_unverifiable", "operation_id_reused"].includes(cause.code)))
    )
      setConflict(true);
  }
  const current = useCallback((token: number) => mounted.current && token === navigationToken.current, []);
  const currentSession = useCallback((session: number) => mounted.current && session === draftSession.current, []);
  const nextToken = useCallback(() => ++navigationToken.current, []);
  const nextSession = useCallback(() => ++draftSession.current, []);
  function changeDraft(value: string) {
    draftEdits.current++;
    draftValue.current = value;
    setDraft(value);
  }
  const abandonDraft = useCallback(() => {
    nextSession();
    setDistinctCreation(false);
    pending.current = null;
    inFlight.current = null;
    setSaveMode(null);
    setRecovery(null);
  }, [nextSession]);
  const share = useCallback(
    async (
      next: Pick<PluginDocument, "id" | "title" | "url"> | null,
      selection = "",
      token = navigationToken.current,
      session = draftSession.current,
    ) => {
      if (!current(token) || !currentSession(session)) return;
      const request = Symbol();
      contextRequest.current = request;
      const reportContext = (status: ContextStatus) => {
        if (contextRequest.current !== request || !currentSession(session)) return;
        setContextNotice(
          status === "over-budget"
            ? "Remove attachments in the composer to share the current page and selection."
            : status === "failed"
              ? "Chat context could not be updated. You can still use the document tools."
              : "",
        );
      };
      try {
        await api.context(next, selection, reportContext);
      } catch {
        reportContext("failed");
      }
    },
    [api, current, currentSession],
  );
  async function task(
    action: (token: number) => Promise<void>,
    token = navigationToken.current,
    onError: (cause: unknown) => void = report,
    saveNotice: Message | null = null,
  ) {
    if (!current(token)) return;
    setBusy(true);
    setError(null);
    setNotice(saveNotice);
    try {
      await action(token);
    } catch (cause) {
      if (current(token)) onError(cause);
    } finally {
      if (current(token)) setBusy(false);
    }
  }
  async function fetchDocument(id: string): Promise<DocumentRead> {
    // A read started before a receiptless result or unknown baseline cannot resolve it.
    const operations = unconfirmedUpdates.current.get(id);
    const confirmations = new Set([...(operations?.values() ?? [])].filter(needsFreshRead));
    return { document: await api.document(id), confirmations };
  }

  async function readDocument(id: string, token: number) {
    const write = updateWrites.current.get(id);
    if (write) await write.catch(() => {});
    if (!current(token)) return null;
    const read = await fetchDocument(id);
    if (!current(token)) return null;
    if (hasNewerUpdate(read.document)) {
      throw new Error("The latest document version is not available yet. Try Refresh again.");
    }
    return read;
  }
  function hasNewerUpdate(document: PluginDocument) {
    const operations = unconfirmedUpdates.current.get(document.id);
    return operations && [...operations.values()].some((update) => compareVersion(document, update) < 0);
  }
  function canUseComparison({ document, confirmations }: DocumentRead) {
    if (document.id !== shownPage.current?.id || hasNewerUpdate(document)) return false;
    const operations = unconfirmedUpdates.current.get(document.id);
    return (
      !operations || [...operations.values()].every((update) => !needsFreshRead(update) || confirmations.has(update))
    );
  }
  function reconcileUpdates(document: PluginDocument, confirmations?: DocumentRead["confirmations"]): ReadStatus {
    const operations = unconfirmedUpdates.current.get(document.id);
    if (!operations) return null;
    for (const [id, update] of operations) {
      const order = compareVersion(document, update);
      const resolved = needsFreshRead(update)
        ? order >= 0 && confirmations?.has(update)
        : order > 0 || (order === 0 && update.kind === "saved");
      if (resolved) operations.delete(id);
    }
    if (operations.size === 0) {
      unconfirmedUpdates.current.delete(document.id);
      return null;
    }
    const remaining = [...operations.values()];
    const savedWithoutReceipt = remaining.some((update) => update.kind === "saved_without_receipt");
    return {
      refreshRequired: remaining.some((update) => needsFreshRead(update) || compareVersion(document, update) < 0),
      uncertain: remaining.some((update) => update.kind === "unconfirmed"),
      savedWithoutReceipt,
    };
  }
  function showDocument({ document, confirmations }: DocumentRead, token: number) {
    setSource(null);
    setPage(document);
    setReadStatus(reconcileUpdates(document, confirmations));
    const result = discardedSaveResults.current.get(document.id);
    if (result && (result.kind === "rejected" || compareVersion(document, result.baseline) > 0)) {
      setDiscardedSaveNotice(result.kind);
      discardedSaveResults.current.delete(document.id);
    } else {
      setDiscardedSaveNotice(null);
    }
    dismissCreatedNotice(document.id);
    changeDraft(document.markdown);
    void share(document, "", token);
  }

  function clearSupersededSaveNotice(document: PluginDocument) {
    const result = discardedSaveResults.current.get(document.id);
    if (result?.kind === "unconfirmed" && compareVersion(document, result.baseline) > 0) {
      discardedSaveResults.current.delete(document.id);
    }
  }

  function followApproval(mutation: PendingMutation, reconciled = false) {
    const approval = mutation.approval;
    const tracked = discardedApprovals.current;
    if (
      !approval ||
      approval.kind === "saved_without_receipt" ||
      mutation.acknowledgement ||
      tracked.has(approval.approvalId)
    )
      return;
    const entry: DiscardedApproval =
      mutation.kind === "create"
        ? {
            kind: "create",
            input: {
              operation_id: mutation.input.operation_id,
              title: mutation.input.title,
              space_id: mutation.input.space_id,
              ...(mutation.input.parent_id ? { parent_id: mutation.input.parent_id } : {}),
            },
          }
        : {
            kind: "update",
            input: {
              operation_id: mutation.input.operation_id,
              page_id: mutation.input.page_id,
              expected_revision: mutation.input.expected_revision,
              expected_content_epoch: mutation.input.expected_content_epoch,
            },
          };
    entry.reviewUrl = approval.reviewUrl;
    entry.reconciled = reconciled;
    tracked.set(approval.approvalId, entry);
    if (approval.kind === "unverifiable") entry.recoveryDeadline = performance.now() + APPROVAL_RECOVERY_MS;
    syncPreviousReviews();
    setPreviousMessage("");
  }

  function navigate(
    load?: "new-document" | ((token: number) => Promise<void>),
    targetPageId?: string,
    noticeTrigger?: HTMLButtonElement,
  ) {
    if (!load && discardBlocked(inFlight.current?.mode, page !== null)) return;
    const pageId = load ? targetPageId : page?.id;
    const token = nextToken();
    const leave = async (view: SavedView, discardSelection = false) => {
      const creatingNew = load === "new-document";
      const discarded = pending.current;
      const discardedCreate = discarded?.kind === "create" ? discarded : null;
      const savedUpdateNotice =
        discarded?.kind === "update" && discarded.approval?.kind === "saved_without_receipt"
          ? { text: SAVED_UNAVAILABLE }
          : null;
      const saveNotice =
        view.saveNotice ??
        (discardedCreate?.approval?.kind === "saved_without_receipt"
          ? { text: "Document created. This connection can no longer open it." }
          : discardedCreate?.acknowledgement
            ? { text: "Document created.", clearOnPaging: true }
            : null);
      // A create whose approval request never reached NoteFlare cannot complete, so it needs no warning.
      if (
        discardedCreate &&
        !discardedCreate.acknowledgement &&
        discardedCreate.approval?.kind !== "saved_without_receipt" &&
        (!discardedCreate.approvalRequired || discardedCreate.approval)
      ) {
        const operation = discardedCreate.input.operation_id;
        discardedCreates.current.add(operation);
        setCreationWarnings((previous) => new Set(previous).add(operation));
      }
      if (discarded) followApproval(discarded);
      abandonDraft();
      changeDraft(creatingNew ? "" : (view.page?.markdown ?? ""));
      setCreating(creatingNew);
      setEditing(creatingNew);
      setTitle("");
      setConflict(false);
      setLatest(null);
      contextRequest.current = null;
      setContextNotice("");
      const shareRetained = () => void share(view.page ?? view.source, "", token);
      const retainedId = view.page?.id;
      const changingDocument = typeof load === "function" && retainedId !== targetPageId;
      setLeavingDocument(changingDocument);
      const needsRefresh =
        retainedId && (updateWrites.current.has(retainedId) || unconfirmedUpdates.current.has(retainedId));
      const requireRefresh = () => {
        if (needsRefresh && current(token)) {
          const operations = unconfirmedUpdates.current.get(retainedId);
          const remaining = [...(operations?.values() ?? [])];
          setReadStatus({
            refreshRequired: true,
            uncertain: remaining.some((update) => update.kind === "unconfirmed"),
            savedWithoutReceipt: remaining.some((update) => update.kind === "saved_without_receipt"),
          });
        }
      };
      requireRefresh();
      const refreshRetained = async () => {
        if (!needsRefresh) return;
        try {
          const read = await readDocument(retainedId, token);
          if (read) showDocument(read, token);
        } catch (cause) {
          requireRefresh();
          throw cause;
        }
      };
      if (typeof load === "function") {
        // An attachment change can retry the old selection while the destination loads.
        if (discardSelection) shareRetained();
        await task(
          load,
          token,
          (cause) => {
            report(cause, { hasDraft: false, clearOnPaging: true });
            if (!discardSelection) shareRetained();
            if (retainedId !== targetPageId) {
              // Retained-document recovery must not hold the sidebar's navigation lock.
              void refreshRetained().catch(() => {});
            } else requireRefresh();
          },
          saveNotice,
        );
        if (current(token)) {
          if (savedUpdateNotice && !saveNotice && shownPage.current?.id !== retainedId) setNotice(savedUpdateNotice);
          setLeavingDocument(false);
        }
        return;
      }
      setError(null);
      setNotice(saveNotice ?? (creatingNew ? savedUpdateNotice : null));
      if (creatingNew) {
        setPage(null);
        setSource(null);
        setReadStatus(null);
        setDiscardedSaveNotice(null);
        void share(null, "", token);
        return;
      }
      shareRetained();
      if (needsRefresh) await task(refreshRetained, token, (cause) => report(cause, { hasDraft: false }), saveNotice);
    };
    if (dirty || pending.current) {
      setBusy(false);
      setNavigation({ token, pageId, noticeTrigger, run: leave });
    } else {
      setNavigation(null);
      void leave({ page, source });
    }
  }
  function keepEditing() {
    const token = nextToken();
    if (navigation?.noticeTrigger) queueNoticeFocus({ token, trigger: navigation.noticeTrigger, target: "trigger" });
    setBusy(false);
    setNavigation(null);
  }
  async function openTarget(destination: PluginTarget, token: number) {
    let next = destination;
    if (destination.kind === "resolve") {
      const resolved = await api.resolve(destination.id);
      if (!current(token)) return;
      if (resolved.linkedPage?.id === destination.id) next = resolved.linkedPage;
      else if (resolved.initialPageId === destination.id) next = { id: destination.id, kind: "document" };
      else throw new Error("The linked page could not be opened.");
    }
    if ("url" in next) {
      if (!next.spaceId && destination.kind !== "resolve") {
        const resolved = await api.resolve(next.id);
        if (!current(token)) return;
        if (resolved.linkedPage?.id !== next.id || resolved.linkedPage.kind !== next.kind)
          throw new Error("The linked page could not be opened.");
        next = resolved.linkedPage;
      }
      if (!listing || spaceId !== next.spaceId) {
        const sourcePages = next.spaceId ? await api.pages(next.spaceId) : null;
        if (!current(token)) return;
        setSpaceId(next.spaceId ?? "");
        setParents([]);
        replaceListing(next.spaceId ?? "", undefined, sourcePages);
      }
      setSource(next);
      setPage(null);
      setReadStatus(null);
      setDiscardedSaveNotice(null);
      changeDraft("");
      void share(next, "", token);
      return;
    }
    const read = await readDocument(next.id, token);
    if (!read || !current(token)) return;
    const { document } = read;
    if (!listing || spaceId !== document.spaceId) {
      const nextPages = await api.pages(document.spaceId);
      if (!current(token)) return;
      setSpaceId(document.spaceId);
      setParents([]);
      replaceListing(document.spaceId, undefined, nextPages);
    }
    showDocument(read, token);
  }
  const navigateTo = (destination: PluginTarget) => navigate((token) => openTarget(destination, token), destination.id);
  const openPage = (id: string) => navigateTo({ id, kind: "document" });

  function openCreatedNotice(id: string, trigger: HTMLButtonElement) {
    navigate(
      async (token) => {
        try {
          await openTarget({ id, kind: "document" }, token);
          if (current(token)) queueNoticeFocus({ token, trigger, target: "heading" });
        } catch (cause) {
          if (current(token)) queueNoticeFocus({ token, trigger, target: "trigger" });
          throw cause;
        }
      },
      id,
      trigger,
    );
  }
  async function browse(nextSpace: string, nextParents: Destination[], token: number) {
    const parent = nextParents.at(-1)?.id;
    const next = nextSpace ? await api.pages(nextSpace, parent) : null;
    if (!current(token)) return;
    setSpaceId(nextSpace);
    setParents(nextParents);
    replaceListing(nextSpace, parent, next);
    setSearch(null);
    setPage(null);
    setSource(null);
    setReadStatus(null);
    setDiscardedSaveNotice(null);
    changeDraft("");
    void share(null, "", token);
  }

  useEffect(() => {
    mounted.current = true;
    initializing.current = true;
    loadedApi.current = null;
    initialHandled.current = undefined;
    const token = nextToken();
    // oxlint-disable-next-line react/set-state-in-effect -- Changing hosts clears the previous host draft before the new bootstrap request.
    abandonDraft();
    setPage(null);
    setSource(null);
    changeDraft("");
    setTitle("");
    setCreating(false);
    setEditing(false);
    setConflict(false);
    setLatest(null);
    setNavigation(null);
    setError(null);
    setNotice(null);
    setReadStatus(null);
    setLeavingDocument(false);
    setCreationWarnings(new Set());
    setCreationOutcomes([]);
    setDiscardedSaveNotice(null);
    contextRequest.current = null;
    setContextNotice("");
    setSpaces(null);
    setSpaceId("");
    setParents([]);
    resetListing();
    setSearch(null);
    setQuery("");
    setBusy(true);
    async function initialize() {
      try {
        const nextSpaces = await api.spaces();
        if (!current(token)) return;
        for (const review of nextSpaces.openReviews ?? []) {
          if (review.pageId === null) {
            discardedCreates.current.add(review.id);
            discardedApprovals.current.set(review.id, {
              kind: "create",
              reviewUrl: review.reviewUrl,
              input: { operation_id: review.id, title: "Previous document" },
            });
          } else if (review.epoch !== null) {
            discardedApprovals.current.set(review.id, {
              kind: "update",
              reviewUrl: review.reviewUrl,
              input: {
                operation_id: review.id,
                page_id: review.pageId,
                expected_content_epoch: review.epoch,
                expected_revision: null,
              },
            });
          }
        }
        syncPreviousReviews();
        setCreationWarnings(new Set(discardedCreates.current));
        loadedApi.current = api;
        setSpaces(nextSpaces);
      } catch (cause) {
        if (current(token)) {
          setError({ text: cause instanceof Error ? cause.message : "NoteFlare could not be loaded." });
          setBusy(false);
        }
      }
    }
    void initialize();
    return () => {
      mounted.current = false;
      nextToken();
      nextSession();
      pending.current = null;
      inFlight.current = null;
      updateWrites.current = new Map();
      unconfirmedUpdates.current = new Map();
      discardedCreates.current = new Set();
      discardedSaveResults.current = new Map();
      discardedApprovals.current = new Map();
      approvalChecks.current = new ApprovalObserver();
      setPreviousReviews([]);
      setPreviousMessage("");
      noticeFocus.current = null;
      lastSidebarFocus.current = null;
      deferredCreationOutcomes.current = [];
      connection.current = Symbol();
      invalidateListing();
    };
    // Load spaces once; the navigation effect uses the latest host page after bootstrap.
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Reset helpers are scoped to the host connection lifetime.
  }, [
    api,
    current,
    nextToken,
    nextSession,
    abandonDraft,
    resetListing,
    invalidateListing,
    setPage,
    syncPreviousReviews,
  ]);

  const checkOnReturn = useEffectEvent(async () => {
    settleDiscardedApprovals();
    const mutation = pending.current;
    if (
      waitingForApproval?.kind !== "waiting" ||
      mutation?.approval?.approvalId !== waitingForApproval.approvalId ||
      inFlight.current ||
      (navigation && mutation.navigationToken !== navigation.token)
    )
      return;
    // Focus can precede the click that brought the user back. Keep controls available during the shared read.
    const token = navigationToken.current;
    let status: SidebarSaveStatus;
    try {
      status = await readApprovalStatus(waitingForApproval.approvalId);
    } catch (cause) {
      if (current(token) && ownsMutation(mutation) && !inFlight.current) report(cause);
      return;
    }
    if (!current(token) || !ownsMutation(mutation) || inFlight.current) return;
    if (navigation) await runNavigation(false, status);
    else await save(token, "standalone", status);
  });
  useEffect(() => onReviewReturn(() => void checkOnReturn()), []);

  useEffect(() => {
    if (!spaces || loadedApi.current !== api) return;
    const intent = target ?? initialPageId;
    const intentKey = intent
      ? JSON.stringify([
          navigationRequest,
          typeof intent === "string" ? "document" : intent.kind,
          typeof intent === "string" ? intent : intent.id,
        ])
      : undefined;
    const open = () => {
      if (typeof intent === "string") openPage(intent);
      else if (intent) navigateTo(intent);
      // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Choose the initial browse destination only when host intent changes.
      else navigate((token) => browse(spaces.spaces[0]?.id ?? "", [], token));
    };
    if (initializing.current) {
      initializing.current = false;
      initialHandled.current = intentKey;
      open();
      return;
    }
    if (!intentKey || initialHandled.current === intentKey) return;
    initialHandled.current = intentKey;
    open();
    // Host intent and the draft guard trigger navigation; helpers use this render's state.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, initialPageId, target, navigationRequest, spaces, dirty]);

  useEffect(() => {
    if (!navigation || !dialog.current) return;
    if (typeof dialog.current.showModal === "function") dialog.current.showModal();
    else dialog.current.setAttribute("open", "");
  }, [navigation]);

  useEffect(() => {
    if (navigation || deferredCreationOutcomes.current.length === 0) return;
    const outcomes = deferredCreationOutcomes.current;
    deferredCreationOutcomes.current = [];
    setCreationOutcomes((previous) => [...previous, ...outcomes]);
  }, [navigation]);

  function sidebarFocusIsDeferred() {
    return !document.hasFocus() || returningToFrame.current;
  }

  function focusedSidebarTrigger() {
    if (!document.hasFocus() || (returningToFrame.current && document.activeElement === document.body)) {
      const remembered = lastSidebarFocus.current;
      return remembered?.isConnected ? remembered : null;
    }
    return document.activeElement;
  }

  function queueNoticeFocus(focus: NoticeFocus) {
    noticeFocus.current = {
      ...focus,
      waitForReturn: sidebarFocusIsDeferred(),
      ownedFocusWhenQueued: document.hasFocus() && document.activeElement === focus.trigger,
    };
  }

  function canRestoreSidebarFocus(focus: SidebarFocus, attempt: FocusAttempt) {
    if (sidebarFocusIsDeferred()) {
      focus.waitForReturn = true;
      return false;
    }
    if (focus.waitForReturn && attempt === "layout") return false;
    focus.waitForReturn = false;
    return attempt === "keyboard" || pointerFocus.current === null;
  }

  function applyNoticeFocus(attempt: FocusAttempt = "layout") {
    const focus = noticeFocus.current;
    if (!focus) return false;
    if (!current(focus.token) || (focus.target === "next" && focus.trigger.isConnected)) {
      noticeFocus.current = null;
      return false;
    }
    if (!canRestoreSidebarFocus(focus, attempt)) return false;
    if (navigation) {
      if (attempt !== "layout") noticeFocus.current = null;
      return false;
    }
    if (busy && focus.target !== "next") return false;
    if (document.activeElement !== focus.trigger && document.activeElement !== document.body) {
      noticeFocus.current = null;
      return false;
    }
    let destination: HTMLElement | null;
    if (focus.target === "next") {
      const rows = creationOutcomeRows(creationNotices.current);
      const replacement = rows.find((row) => row.dataset.creationOutcome === focus.outcomeId);
      destination = replacement ?? rows[focus.index] ?? searchField.current;
    } else {
      const noticeDestination = focus.target === "heading" ? documentHeading.current : focus.trigger;
      destination = noticeDestination?.isConnected ? noticeDestination : searchField.current;
    }
    if (destination?.matches(":disabled")) return false;
    noticeFocus.current = null;
    return moveFocus(destination);
  }

  function jumpToNewPages() {
    if (busy || loadingMore) return;
    const buttons = pageList.current?.querySelectorAll<HTMLButtonElement>("[data-page-id]");
    moveFocus(Array.from(buttons ?? []).find((button) => button.dataset.pageId === listingSnapshot?.firstNewPageId));
  }

  useLayoutEffect(() => {
    applyNoticeFocus();
  });

  const restoreSidebarFocus = useEffectEvent((attempt: "return" | "keyboard") => {
    return applyNoticeFocus(attempt);
  });

  useEffect(() => {
    let blurFrame = 0;
    let returnFrame = 0;
    let pointerFrame = 0;
    let pointer: SidebarPointer | null = null;
    let selectionAtPress: Range | null | undefined;
    let lastPress: Element | null = null;
    const keyboardPolicy: KeyboardScrollPolicy = keyboardScrollPolicy(navigator);
    const keyboardScrolls = new Map<Element, KeyboardScroll[]>();
    let keyboardFrame = 0;
    let renderedFrames = 0;

    function hasHandoff() {
      return noticeFocus.current !== null;
    }

    function rememberSidebarFocus(element: EventTarget | null) {
      lastSidebarFocus.current =
        element instanceof HTMLElement && creationNotices.current?.contains(element) ? element : null;
    }
    function onFocusIn(event: FocusEvent) {
      const element = event.target;
      if (element === document.body) return;
      rememberSidebarFocus(element);
      if (noticeFocus.current && element !== noticeFocus.current.trigger) noticeFocus.current = null;
      if (pointerFocus.current === "keyboard") clearPointer();
    }
    function forgetOnBlur(event: FocusEvent) {
      const trigger = lastSidebarFocus.current;
      if (!trigger || trigger !== event.target) return;
      window.cancelAnimationFrame(blurFrame);
      // The old control blurs before the browser reports that the iframe itself lost focus.
      blurFrame = window.requestAnimationFrame(() => {
        if (
          document.hasFocus() &&
          !returningToFrame.current &&
          lastSidebarFocus.current === trigger &&
          document.activeElement !== trigger
        ) {
          lastSidebarFocus.current = null;
        }
      });
    }
    function scheduleRestore() {
      returningToFrame.current = true;
      window.cancelAnimationFrame(returnFrame);
      // The frame receives focus before the control the user may have chosen.
      returnFrame = window.requestAnimationFrame(() => {
        returningToFrame.current = false;
        if (!document.hasFocus() || cancelForSelection()) return;
        rememberSidebarFocus(document.activeElement);
        restoreSidebarFocus("return");
        if (pointer?.released && !hasHandoff()) clearPointer();
      });
    }

    // Firefox can target the frame's focus and blur at the document instead of the window.
    function targetsFrame(event: FocusEvent) {
      return event.target === window || event.target === document;
    }

    function restoreOnReturn(event: FocusEvent) {
      if (!targetsFrame(event)) return;
      // A native scrollbar drag can scroll the iframe without focusing it or delivering pointerup.
      if (pointer && dragsScrollbar(pointer) && pointer.scrolled && !pointer.released && !cancelForSelection()) {
        clearPointer();
      }
      scheduleRestore();
    }

    function leaveOnBlur(event: FocusEvent) {
      if (targetsFrame(event)) leaveFrame();
    }

    function leaveFrame() {
      window.cancelAnimationFrame(returnFrame);
      returningToFrame.current = false;
      window.cancelAnimationFrame(keyboardFrame);
      keyboardFrame = 0;
      keyboardScrolls.clear();
      if (pointer?.choseContent) discardHandoffs();
      if (pointer?.released && selectionAtPress !== undefined && hasHandoff()) {
        window.cancelAnimationFrame(pointerFrame);
        pointerFocus.current = null;
      } else {
        clearPointer();
      }
    }

    function clearPointer(keepSelection = false) {
      window.cancelAnimationFrame(pointerFrame);
      pointer?.targetListeners?.abort();
      pointer = null;
      if (!keepSelection) selectionAtPress = undefined;
      pointerFocus.current = null;
    }

    function discardHandoffs() {
      noticeFocus.current = null;
      rememberSidebarFocus(document.hasFocus() ? document.activeElement : null);
    }

    function choosePreviewContent() {
      discardHandoffs();
      if (pointerFocus.current === "gesture" && pointer) {
        pointer.choseContent = true;
      } else {
        clearPointer();
      }
    }
    function previewSelection() {
      const selection = window.getSelection();
      const container = preview.current;
      if (!container || !selection || selection.isCollapsed || !selection.rangeCount) return null;
      const range = selection.getRangeAt(0);
      return range.intersectsNode(container) ? range : null;
    }

    function cancelForSelection() {
      if (pointer?.choseContent) return true;
      const previous = selectionAtPress;
      if (previous === undefined || (!pointer && !hasHandoff())) return false;
      const selection = previewSelection();
      const changed =
        selection !== null &&
        (!previous ||
          selection.compareBoundaryPoints(Range.START_TO_START, previous) !== 0 ||
          selection.compareBoundaryPoints(Range.END_TO_END, previous) !== 0);
      if (changed) choosePreviewContent();
      return changed;
    }

    function startPointer(event: PointerEvent) {
      if (!event.isPrimary) return;
      clearPointer();
      const trigger =
        document.hasFocus() && document.activeElement === lastSidebarFocus.current ? lastSidebarFocus.current : null;
      const element = event.target instanceof Element ? event.target : null;
      lastPress = element;
      const pressed = event.button === 0 ? element : null;
      const scroller = pressed === document.documentElement ? document.scrollingElement : pressed;
      if (pressed) selectionAtPress = previewSelection()?.cloneRange() ?? null;
      pointer = {
        id: event.pointerId,
        pointerType: event.pointerType,
        button: event.button,
        buttons: event.buttons,
        trigger,
        startedOnTrigger: !!trigger && event.target instanceof Node && trigger.contains(event.target),
        scroll: scroller
          ? {
              element: scroller,
              position: readScrollPosition(scroller),
              onScrollbar: pressedScrollbar(scroller, event),
              horizontal: scrollAxisAt(event.clientX),
              vertical: scrollAxisAt(event.clientY),
            }
          : null,
        // A non-mouse pointer can be captured by the pressed element, which the listing can remove.
        targetListeners:
          element && event.pointerType !== "mouse" ? listenOnPressTarget(element, event.pointerType) : null,
        travelSettled: false,
        scrolled: false,
        choseContent: false,
        released: false,
      };
      pointerFocus.current = "gesture";
    }

    function scrollEventElement(event: Event) {
      if (event.target === document) return document.scrollingElement;
      return event.target instanceof Element ? event.target : null;
    }

    function frameTime(): FrameTime {
      return { frame: renderedFrames, time: performance.now() };
    }

    function trackKeyboardScrolls(element: Element, scrolls: KeyboardScroll[]) {
      if (scrolls.length) keyboardScrolls.set(element, scrolls);
      else keyboardScrolls.delete(element);
    }

    function liveKeyboardScrolls(element: Element, now: FrameTime) {
      const scrolls =
        keyboardScrolls.get(element)?.filter((scroll) => !keyboardScrollEnded(scroll, now, keyboardPolicy.browser)) ??
        [];
      trackKeyboardScrolls(element, scrolls);
      return scrolls;
    }

    // Frames are counted only while a key's scroll is tracked.
    function countKeyboardFrames() {
      if (keyboardFrame) return;
      const countFrame = () => {
        renderedFrames++;
        const now = frameTime();
        for (const element of keyboardScrolls.keys()) liveKeyboardScrolls(element, now);
        keyboardFrame = keyboardScrolls.size ? window.requestAnimationFrame(countFrame) : 0;
      };
      keyboardFrame = window.requestAnimationFrame(countFrame);
    }

    function observeKeyboardScroll(scrolls: KeyboardScroll[], position: ScrollPosition, now: FrameTime) {
      const keyboardMovement = { left: false, top: false };
      for (const scroll of scrolls) {
        const offset = position[scroll.axis];
        const direction = Math.sign(offset - scroll.offset);
        scroll.offset = offset;
        if (direction !== scroll.sign) continue;
        keyboardMovement[scroll.axis] = true;
        scroll.lastMovement = now;
      }
      return keyboardMovement;
    }

    function onKeyboardScrollEnd(event: Event) {
      if (!event.isTrusted) return;
      const element = scrollEventElement(event);
      if (!element) return;
      // An intent from a newer key can be waiting for its first offset change.
      const scrolls = liveKeyboardScrolls(element, frameTime());
      trackKeyboardScrolls(
        element,
        scrolls.filter((scroll) => !scroll.lastMovement),
      );
    }

    function onScroll(event: Event) {
      const element = scrollEventElement(event);
      if (!element) return;
      const scroll = pointer && !pointer.released && pointer.scroll?.element === element ? pointer.scroll : null;
      if (!scroll && !keyboardScrolls.has(element)) return;
      const now = frameTime();
      const keyboardScroll = keyboardScrolls.has(element) ? liveKeyboardScrolls(element, now) : [];
      if (!scroll && !keyboardScroll.length) return;
      const position = readScrollPosition(element);
      const keyboardMovement = observeKeyboardScroll(keyboardScroll, position, now);
      if (!pointer || !scroll) return;
      const previous = scroll.position;
      scroll.position = position;
      // A pen can rest on content during scroll anchoring, but its press on a scrollbar scrolls like a mouse's.
      const requiresTravel = pointer.pointerType === "pen" && !scroll.onScrollbar;
      if (
        (!keyboardMovement.left &&
          observeScrollAxis(
            scroll.horizontal,
            previous.left,
            position.left,
            previous.horizontalRange,
            position.horizontalRange,
            requiresTravel,
          )) ||
        (!keyboardMovement.top &&
          observeScrollAxis(
            scroll.vertical,
            previous.top,
            position.top,
            previous.verticalRange,
            position.verticalRange,
            requiresTravel,
          ))
      ) {
        pointer.scrolled = true;
      }
    }

    function recordPointerTravel(event: MouseEvent) {
      const scroll = pointer?.scroll;
      if (!pointer || pointer.released || pointer.scrolled || pointer.travelSettled || !scroll) return;
      const travelled = travelTest(pointer.pointerType, event);
      const horizontal = recordAxisTravel(scroll.horizontal, event.clientX, travelled);
      const vertical = recordAxisTravel(scroll.vertical, event.clientY, travelled);
      pointer.scrolled = horizontal || vertical;
    }

    function releasePointer(unresolvedScroll = false) {
      const released = pointer;
      if (!released || released.released) return;
      cancelForSelection();
      released.released = true;
      released.targetListeners?.abort();
      // Click and native selection handling can follow the terminal pointer event.
      pointerFrame = window.requestAnimationFrame(() => {
        if (cancelForSelection()) discardHandoffs();
        const focused = document.hasFocus();
        const onBody = document.activeElement === document.body;
        if (focused && onBody) lastSidebarFocus.current = null;
        const noticeHandoff = noticeFocus.current;
        const keptFocus =
          noticeHandoff?.target === "next" &&
          noticeHandoff.trigger === released.trigger &&
          noticeHandoff.ownedFocusWhenQueued;
        const draggedScrollbar = released.scrolled && dragsScrollbar(released);
        // An unresolved scroll may have been scroll anchoring under a still thumb. Wait for a key even if the
        // frame is unfocused, as when the release is never seen.
        const waitForKey =
          onBody &&
          hasHandoff() &&
          (unresolvedScroll || (focused && !released.startedOnTrigger && !(draggedScrollbar && keptFocus)));
        pointerFocus.current = waitForKey ? "keyboard" : null;
        // Keep comparing the selection if touch selection handles are still settling.
        if (released.choseContent || selectionAtPress === undefined || (!waitForKey && focused)) {
          pointer = null;
          selectionAtPress = undefined;
        }
        restoreSidebarFocus("return");
      });
    }

    function finishPointer(event: PointerEvent) {
      if (pointer?.id !== event.pointerId || pointer.pointerType !== event.pointerType) return;
      if (event.type === "pointerup") recordPointerTravel(event);
      releasePointer();
    }

    function onPointerMove(event: PointerEvent) {
      if (pointer?.id !== event.pointerId || pointer.pointerType !== event.pointerType) return;
      pointer.buttons = event.buttons;
      if (event.buttons & 1) recordPointerTravel(event);
      else if (event.buttons === 0) {
        // Hover establishes that the press ended, but its position may have changed after release.
        // So it cannot show whether a pending scroll was a drag.
        releasePointer(!pointer.scrolled && hasPendingScroll(pointer));
      }
    }

    function recordMouseRelease(event: MouseEvent) {
      // Chrome can send mouseup for a scrollbar drag even when it eats pointerup.
      if (pointer?.pointerType !== "mouse" || event.button !== pointer.button || event.buttons !== 0) return;
      recordPointerTravel(event);
      // Later moves happen after the release, so they are not evidence of a drag.
      pointer.travelSettled = true;
    }

    function finishTouch(event: TouchEvent) {
      if (pointer?.pointerType === "touch" && event.touches.length === 0) releasePointer();
    }

    function listenOnPressTarget(element: Element, pointerType: string) {
      const listeners = new AbortController();
      const options = { signal: listeners.signal, passive: true };
      // A detached target can receive the release without it reaching the document.
      element.addEventListener("pointerup", finishPointer as EventListener, options);
      element.addEventListener("pointercancel", finishPointer as EventListener, options);
      if (pointerType === "touch") {
        element.addEventListener("touchend", finishTouch as EventListener, options);
        element.addEventListener("touchcancel", finishTouch as EventListener, options);
      }
      return listeners;
    }

    function onContextMenu(event: MouseEvent) {
      if (!pointer) return;
      // The tip can touch down after a barrel press, so check the buttons held now.
      const barrelPress = pointer.pointerType === "pen" && pointer.button === 2 && !(pointer.buttons & 1);
      if (pointer.pointerType !== "mouse" && !barrelPress) return;
      // A plain MouseEvent has no pointer ID or type, so its button is the only evidence.
      const matches =
        event instanceof PointerEvent
          ? event.pointerId === pointer.id && event.pointerType === pointer.pointerType
          : event.button === 2;
      if (matches) releasePointer();
    }

    function onPreviewDrag(event: DragEvent) {
      if (event.target instanceof Node && preview.current?.contains(event.target)) choosePreviewContent();
    }

    function onContentClick(event: MouseEvent) {
      if (event.button !== 0) return;
      if (event.detail === 0) {
        if (event.target === document.activeElement && event.target === lastSidebarFocus.current) clearPointer();
        return;
      }
      if (event.target === document.documentElement || event.target === document.body) return;
      discardHandoffs();
      clearPointer();
    }

    function resumeOnKeyboard(event: KeyboardEvent) {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Tab") {
        // A fresh keyboard action can follow a pointer release that never reached the iframe.
        if (pointerFocus.current) clearPointer();
        return;
      }
      if (event.shiftKey || document.activeElement !== document.body || !hasHandoff()) return;
      if (!sidebarNavigationKeys.has(event.key)) return;
      // A scrollbar release can be lost, so a navigation key can take over once scrolling was observed.
      // A pen or finger can rest on the page while scroll anchoring moves it, so only a mouse yields to that.
      if (
        pointer &&
        !pointer.released &&
        !(dragsScrollbar(pointer) && pointer.scrolled) &&
        !(pointer.pointerType === "mouse" && hasPendingScroll(pointer))
      ) {
        return;
      }
      if (cancelForSelection()) return;
      const moved = restoreSidebarFocus("keyboard");
      const waitForKey = !moved && hasHandoff();
      // A late release cannot move focus, but a new preview selection can still cancel the handoff.
      clearPointer(waitForKey);
      if (moved) event.preventDefault();
      else if (waitForKey) pointerFocus.current = "keyboard";
    }

    // The key scroll can start before both pointer contact and the notice handoff.
    function noteKeyboardScroll(event: KeyboardEvent) {
      if (!event.isTrusted || event.defaultPrevented || event.isComposing) return;
      const keyTarget = event.target;
      if (!(keyTarget instanceof Element) || keyTarget.closest("input, textarea, select")) return;
      if (keyTarget instanceof HTMLElement && keyTarget.isContentEditable) return;
      const direction = keyboardScrollDirection(event, keyboardPolicy);
      // Space activates a button or summary instead.
      if (!direction || (event.key === " " && keyTarget.closest("button, summary"))) return;

      // With nothing focused, Chromium scrolls from the last press, which can be in a nested scroller.
      const start =
        (keyTarget === document.body || keyTarget === document.documentElement) && lastPress?.isConnected
          ? lastPress
          : keyTarget;
      const destination = keyboardScrollTarget(start, direction);
      if (!destination) return;
      const { element, offset } = destination;
      const pressed = frameTime();
      trackKeyboardScrolls(element, [
        ...liveKeyboardScrolls(element, pressed).filter(
          (scroll) => scroll.axis !== direction.axis || scroll.sign !== direction.sign,
        ),
        { ...direction, key: event.code || event.key, commandHeld: event.metaKey, offset, pressed },
      ]);
      countKeyboardFrames();
    }

    function releaseKeyboardScroll(event: KeyboardEvent) {
      if (!event.isTrusted || !keyboardScrolls.size) return;
      const now = frameTime();
      for (const scrolls of keyboardScrolls.values()) {
        for (const scroll of scrolls) {
          if (keyReleasesScroll(scroll, event)) scroll.released ??= now;
        }
      }
    }

    document.addEventListener("focusin", onFocusIn);
    document.addEventListener("focusout", forgetOnBlur);
    document.addEventListener("pointerdown", startPointer, true);
    document.addEventListener("pointerup", finishPointer, true);
    document.addEventListener("pointercancel", finishPointer, true);
    document.addEventListener("pointermove", onPointerMove, true);
    document.addEventListener("mouseup", recordMouseRelease, true);
    document.addEventListener("touchend", finishTouch, { capture: true, passive: true });
    document.addEventListener("touchcancel", finishTouch, { capture: true, passive: true });
    document.addEventListener("scroll", onScroll, true);
    if (keyboardPolicy.browser === "webkit") {
      // WebKit can report scrollend during the keyboard animation. Use inactivity or the keyup limit.
      window.addEventListener("keyup", releaseKeyboardScroll, { capture: true, passive: true });
    } else {
      document.addEventListener("scrollend", onKeyboardScrollEnd, true);
    }
    document.addEventListener("contextmenu", onContextMenu, true);
    document.addEventListener("selectionchange", cancelForSelection);
    document.addEventListener("dragstart", onPreviewDrag, true);
    document.addEventListener("click", onContentClick, true);
    document.addEventListener("keydown", resumeOnKeyboard, true);
    window.addEventListener("keydown", noteKeyboardScroll, { passive: true });
    window.addEventListener("focus", restoreOnReturn, true);
    window.addEventListener("blur", leaveOnBlur, true);
    return () => {
      document.removeEventListener("focusin", onFocusIn);
      document.removeEventListener("focusout", forgetOnBlur);
      document.removeEventListener("pointerdown", startPointer, true);
      document.removeEventListener("pointerup", finishPointer, true);
      document.removeEventListener("pointercancel", finishPointer, true);
      document.removeEventListener("pointermove", onPointerMove, true);
      document.removeEventListener("mouseup", recordMouseRelease, true);
      document.removeEventListener("touchend", finishTouch, true);
      document.removeEventListener("touchcancel", finishTouch, true);
      document.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("scrollend", onKeyboardScrollEnd, true);
      window.removeEventListener("keyup", releaseKeyboardScroll, true);
      document.removeEventListener("contextmenu", onContextMenu, true);
      document.removeEventListener("selectionchange", cancelForSelection);
      document.removeEventListener("dragstart", onPreviewDrag, true);
      document.removeEventListener("click", onContentClick, true);
      document.removeEventListener("keydown", resumeOnKeyboard, true);
      window.removeEventListener("keydown", noteKeyboardScroll);
      window.removeEventListener("focus", restoreOnReturn, true);
      window.removeEventListener("blur", leaveOnBlur, true);
      window.cancelAnimationFrame(blurFrame);
      leaveFrame();
      clearPointer();
    };
  }, [creationNotices, returningToFrame]);

  useLayoutEffect(() => {
    if (navigation) return;
    const pendingAnnouncements = new Set(
      creationOutcomes.filter((outcome) => outcome.announce === undefined).map((outcome) => outcome.operationId),
    );
    if (pendingAnnouncements.size === 0) return;
    // Focus restoration runs first. Let the focused row's name announce its result.
    const focused = document.hasFocus() ? document.activeElement?.getAttribute("data-creation-outcome") : null;
    // oxlint-disable-next-line react/set-state-in-effect -- Record the focus-dependent announcement before the first paint of these outcomes.
    setCreationOutcomes((previous) =>
      previous.map((outcome) =>
        pendingAnnouncements.has(outcome.operationId) && outcome.announce === undefined
          ? { ...outcome, announce: outcome.operationId !== focused }
          : outcome,
      ),
    );
  }, [creationOutcomes, navigation]);

  useEffect(() => {
    function selected(event: MouseEvent | KeyboardEvent) {
      if (event instanceof KeyboardEvent && !event.shiftKey) return;
      const selection = window.getSelection();
      if (
        !page ||
        !selection?.anchorNode ||
        !selection.focusNode ||
        !preview.current?.contains(selection.anchorNode) ||
        !preview.current.contains(selection.focusNode)
      )
        return;
      void share(page, selection.toString());
    }
    document.addEventListener("mouseup", selected);
    document.addEventListener("keyup", selected);
    return () => {
      document.removeEventListener("mouseup", selected);
      document.removeEventListener("keyup", selected);
    };
  }, [share, page]);

  const openLink = (url: string) => {
    const token = navigationToken.current;
    void api.link(url).catch((cause) => {
      if (current(token)) report(cause);
    });
  };
  function saveInput(operation_id: string, markdown = draft): SaveInput | null {
    return page
      ? {
          page_id: page.id,
          expected_revision: page.revision,
          expected_content_epoch: page.contentEpoch,
          operation_id,
          command: { type: "replace_content", replace_content: { new_str: markdown } },
        }
      : null;
  }
  const previewInput = creating
    ? {
        space_id: spaceId,
        parent_id: parentId,
        title,
        markdown: draft,
        operation_id: "00000000-0000-0000-0000-000000000000",
      }
    : saveInput("00000000-0000-0000-0000-000000000000");
  const fits =
    !previewInput ||
    (sidebarWrites
      ? requestFits(PREPARE_SIDEBAR_SAVE, { change: { kind: creating ? "create" : "update", input: previewInput } })
      : requestFits(creating ? "create_page" : "update_page", previewInput));

  function submitUpdate(input: SaveInput, session: number, approvedReceipt?: MutationReceipt) {
    // A standalone write can outlive its draft. Reopening its page must wait for the write before reading.
    const activeWrites = updateWrites.current;
    const unresolved = unconfirmedUpdates.current;
    const discardedResults = discardedSaveResults.current;
    const id = input.page_id;
    const operation = input.operation_id;
    const baseline = { revision: input.expected_revision, contentEpoch: input.expected_content_epoch };
    const retryingUnconfirmed = unresolved.get(id)?.get(operation)?.kind === "unconfirmed";
    function record(update: UpdateRecovery) {
      const operations = unresolved.get(id) ?? new Map();
      operations.set(operation, update);
      unresolved.set(id, operations);
    }
    const write = (approvedReceipt ? Promise.resolve(approvedReceipt) : api.save(input))
      .then(
        (receipt) => {
          record({ ...baseline, kind: "saved", revision: receipt.revision });
          return receipt;
        },
        (cause: unknown) => {
          const rejection = rejectedMutation(cause, "update");
          if (rejection) {
            const ambiguousRetry = rejection.code === "page_changed" && retryingUnconfirmed;
            if (!currentSession(session)) {
              discardedResults.set(id, ambiguousRetry ? { kind: "unconfirmed", baseline } : { kind: "rejected" });
            }
            // A conflict on retry can race the earlier request. Let a fresh read resolve that operation.
            if (rejection.code !== "page_changed") {
              const operations = unresolved.get(id);
              operations?.delete(operation);
              if (operations?.size === 0) unresolved.delete(id);
            }
            if (ambiguousRetry) {
              throw new PluginToolError(
                "The document changed. The previous save could not be confirmed.",
                rejection.code,
                rejection.retryable,
                { cause: rejection },
              );
            }
          } else {
            record({ ...baseline, kind: "unconfirmed" });
          }
          throw cause;
        },
      )
      .finally(() => activeWrites.delete(id));
    activeWrites.set(id, write);
    return write;
  }

  function restoreFocusAfterDismiss(trigger: HTMLElement | null, outcomeId?: string) {
    if (!trigger || focusedSidebarTrigger() !== trigger) return;
    const index = creationOutcomeRows(creationNotices.current).findIndex((row) => row.contains(trigger));
    queueNoticeFocus({
      token: navigationToken.current,
      trigger,
      target: "next",
      index: Math.max(index, 0),
      outcomeId,
    });
  }

  function dismissCreatedNotice(id: string) {
    const active = focusedSidebarTrigger();
    if (
      active instanceof HTMLElement &&
      active.closest<HTMLElement>("[data-created-page]")?.dataset.createdPage === id
    ) {
      restoreFocusAfterDismiss(active);
    }
    const matches = (creation: CreationOutcome) => creation.kind === "created" && creation.pageId === id;
    deferredCreationOutcomes.current = deferredCreationOutcomes.current.filter((creation) => !matches(creation));
    setCreationOutcomes((previous) =>
      previous.some(matches) ? previous.filter((creation) => !matches(creation)) : previous,
    );
  }

  function announceCreation(creation: CreationOutcome) {
    // The native draft dialog makes the surrounding notice region inert until it closes.
    if (dialog.current?.open) deferredCreationOutcomes.current.push(creation);
    else setCreationOutcomes((previous) => [...previous, creation]);
  }

  function settleCreationWarning(operation: string) {
    if (!discardedCreates.current.delete(operation)) return false;
    restoreFocusAfterDismiss(warningDismiss.current, operation);
    setCreationWarnings((previous) => {
      if (!previous.has(operation)) return previous;
      const next = new Set(previous);
      next.delete(operation);
      return next;
    });
    return true;
  }

  function readApprovalStatus(approvalId: string) {
    return approvalChecks.current.read(api, approvalId);
  }

  function recordSidebarUpdate(
    input: UpdateIdentity,
    outcome: { kind: "saved"; receipt: MutationReceipt } | { kind: "saved_without_receipt" | "unconfirmed" },
  ) {
    const update = {
      revision: outcome.kind === "saved" ? outcome.receipt.revision : input.expected_revision,
      contentEpoch: input.expected_content_epoch,
      kind: outcome.kind,
    };
    const operations = unconfirmedUpdates.current.get(input.page_id) ?? new Map<string, UpdateRecovery>();
    operations.set(input.operation_id, update);
    unconfirmedUpdates.current.set(input.page_id, operations);
    const displayed = shownPage.current;
    if (displayed?.id !== input.page_id) return;
    setLatest((read) =>
      read?.document.id === input.page_id && (needsFreshRead(update) || compareVersion(read.document, update) < 0)
        ? null
        : read,
    );
    setReadStatus(reconcileUpdates(displayed));
  }

  function settleDiscardedApprovals() {
    for (const [id, entry] of discardedApprovals.current) {
      void settleDiscardedApproval(id, entry);
    }
  }

  function settleDiscardedApproval(approvalId: string, entry: DiscardedApproval) {
    // Save and status buttons must share settlement too, including its decision about a dependent write.
    entry.checking ??= checkDiscardedApproval(approvalId, entry).finally(() => {
      delete entry.checking;
    });
    return entry.checking;
  }

  async function checkDiscardedApproval(approvalId: string, entry: DiscardedApproval) {
    setPreviousMessage("Checking previous save…");
    const checkedOn = connection.current;
    // Retryable and transport errors leave the status open.
    let status: SidebarSaveStatus | undefined;
    let recoverable = true;
    try {
      status = await readApprovalStatus(approvalId);
    } catch (cause) {
      if (cause instanceof PluginToolError && !cause.retryable) {
        recoverable = isUnverifiableApproval(cause.code);
        status = UNVERIFIABLE_APPROVAL;
      }
    }
    const tracked = discardedApprovals.current;
    if (connection.current !== checkedOn || tracked.get(approvalId) !== entry) return false;
    const unverifiable = recoverable && status?.state === "failed" && isUnverifiableApproval(status.errorCode);
    if (status && status.state !== "pending" && status.state !== "approved" && !unverifiable) {
      finishDiscardedApproval(approvalId, entry, status);
      return (
        status.state === "declined" ||
        status.state === "expired" ||
        (status.state === "failed" && !isUnverifiableApproval(status.errorCode))
      );
    } else if (approvalRecoveryExpired(entry)) {
      // The window ended during this check, and its result is still inconclusive.
      finishDiscardedApproval(approvalId, entry, UNVERIFIABLE_APPROVAL);
    } else {
      if (unverifiable) entry.recoveryDeadline ??= performance.now() + APPROVAL_RECOVERY_MS;
      setPreviousMessage(
        status?.state === "pending"
          ? "Still waiting for approval in NoteFlare."
          : "Previous save unconfirmed. Check again before saving.",
      );
      return Boolean(entry.reconciled && unverifiable);
    }
    return false;
  }

  function finishDiscardedApproval(approvalId: string, entry: DiscardedApproval, status: SidebarSaveStatus) {
    const tracked = discardedApprovals.current;
    tracked.delete(approvalId);
    const active = focusedSidebarTrigger();
    if (
      active instanceof HTMLElement &&
      (active.dataset.previousReview === approvalId ||
        (tracked.size === 0 && active.hasAttribute("data-check-previous")))
    ) {
      // The background notice region is inert until the draft dialog closes.
      if (dialog.current?.contains(active)) moveFocus(keepEditingButton.current);
      else restoreFocusAfterDismiss(active, entry.input.operation_id);
    }
    syncPreviousReviews();
    setPreviousMessage("");
    const receipt = status.state === "saved" ? status.receipt : undefined;
    const unconfirmed = isUnverifiableApproval(status.errorCode);
    if (entry.kind === "create") {
      const { operation_id: operation, title: discardedTitle } = entry.input;
      if (receipt) {
        recordCreation(entry.input, receipt);
      } else if (settleCreationWarning(operation)) {
        const kind = status.state === "saved" ? "saved_unavailable" : unconfirmed ? "unconfirmed" : "rejected";
        announceCreation({ kind, title: discardedTitle, operationId: operation });
      }
      return;
    }
    if (receipt) recordSidebarUpdate(entry.input, { kind: "saved", receipt });
    else if (status.state === "saved") recordSidebarUpdate(entry.input, { kind: "saved_without_receipt" });
    else if (unconfirmed) recordSidebarUpdate(entry.input, { kind: "unconfirmed" });
  }

  function recordCreation(input: Extract<DiscardedApproval, { kind: "create" }>["input"], receipt: MutationReceipt) {
    if (settleCreationWarning(input.operation_id)) {
      announceCreation({ kind: "created", pageId: receipt.id, title: receipt.title, operationId: input.operation_id });
    }
    if (input.space_id) {
      showCreated({ id: receipt.id, title: receipt.title, spaceId: input.space_id, parentId: input.parent_id ?? null });
    } else {
      // A restored approval carries no destination. Rebuild the current listing without opening the old page.
      refreshNavigation();
    }
  }

  async function submitCreate(input: CreateInput, approvedReceipt?: MutationReceipt) {
    const submittedOn = connection.current;
    try {
      const receipt = approvedReceipt ?? (await api.create(input));
      if (connection.current === submittedOn) recordCreation(input, receipt);
      return receipt;
    } catch (cause) {
      if (
        connection.current === submittedOn &&
        rejectedMutation(cause, "create") &&
        settleCreationWarning(input.operation_id)
      ) {
        announceCreation({ kind: "rejected", title: input.title, operationId: input.operation_id });
      }
      throw cause;
    }
  }

  function ownsMutation(mutation: PendingMutation) {
    return currentSession(mutation.session) && pending.current === mutation;
  }

  async function checkSidebarSave(mutation: PendingMutation, observed?: SidebarSaveStatus) {
    const approval = mutation.approval;
    if (!approval) {
      let prepared: Awaited<ReturnType<PluginApi["prepareSidebarSave"]>>;
      try {
        prepared = await (mutation.kind === "create"
          ? api.prepareSidebarSave({ kind: "create", input: mutation.input })
          : api.prepareSidebarSave({ kind: "update", input: mutation.input }));
      } catch (cause) {
        if (!ownsMutation(mutation)) return null;
        // A lost prepare response can leave a live approval. Retry the original request to recover its link.
        if (
          cause instanceof PluginToolError &&
          cause.code !== "tool_failed" &&
          (!cause.retryable || cause.code === "too_many_pending_saves")
        ) {
          pending.current = null;
          setRecovery(null);
        }
        throw cause;
      }
      if (!ownsMutation(mutation)) return null;
      mutation.approval = { ...prepared, kind: "waiting" };
      setRecovery(mutation.approval);
      setNotice({ text: "Open NoteFlare to review and approve this save." });
      return null;
    }
    let status: SidebarSaveStatus;
    try {
      status = observed ?? (await readApprovalStatus(approval.approvalId));
    } catch (cause) {
      if (!ownsMutation(mutation)) return null;
      throw cause;
    }
    if (!ownsMutation(mutation)) return null;
    if (status.state === "saved" && status.receipt) return status.receipt;
    if (status.state === "saved" || approval.kind === "saved_without_receipt") {
      if (approval.kind !== "saved_without_receipt") {
        mutation.approval = { ...approval, kind: "saved_without_receipt" };
        setRecovery(mutation.approval);
        if (mutation.kind === "update") recordSidebarUpdate(mutation.input, { kind: "saved_without_receipt" });
      }
      if (mutation.kind === "create") setNotice({ text: SAVED_UNAVAILABLE });
      return null;
    }
    if (status.state === "pending" || status.state === "approved") {
      if (approval.kind !== "waiting") {
        mutation.approval = { ...approval, kind: "waiting" };
        setRecovery(mutation.approval);
      }
      setNotice({
        text:
          status.errorCode === "page_unavailable"
            ? "The document is currently unavailable. Open the review in NoteFlare to check the request."
            : status.state === "pending"
              ? "Waiting for your approval in NoteFlare."
              : "NoteFlare is confirming the save.",
      });
      return null;
    }
    const code = isUnverifiableApproval(status.errorCode)
      ? UNVERIFIABLE_APPROVAL.errorCode
      : (status.errorCode ?? status.state);
    if (code === "operation_receipt_unverifiable") {
      mutation.approval = { ...approval, kind: "unverifiable" };
      setRecovery(mutation.approval);
    } else {
      pending.current = null;
      setRecovery(null);
    }
    const messages: Record<string, string> = {
      declined: "Save declined. Your draft is still here.",
      expired: "The approval expired. Save again to request a new approval.",
      page_unavailable: "NoteFlare can no longer open this page for this connection.",
      page_changed: "The document changed before approval. Review the current document and reconcile your draft.",
      operation_receipt_unverifiable:
        "NoteFlare could not confirm the prior save. Check save status again before submitting another save.",
    };
    throw new PluginToolError(
      messages[code] ?? "NoteFlare could not save this draft. Review the draft and try again.",
      code,
      false,
    );
  }

  async function save(
    token = navigationToken.current,
    mode: SaveMode = "standalone",
    observed?: SidebarSaveStatus,
  ): Promise<SaveResult | null> {
    if (!current(token) || inFlight.current || versionBlocksSave || (!pending.current && !fits)) return null;
    if (waitingForApproval && waitingForApproval.approvalId !== pending.current?.approval?.approvalId) return null;
    if (!pending.current && !dirty) return { page };
    if (!pending.current) {
      if (needsCreateConfirmation || observed) return null;
      const related = [...discardedApprovals.current].filter(([, entry]) =>
        creating
          ? entry.kind === "create" &&
            entry.input.space_id === spaceId &&
            entry.input.parent_id === parentId &&
            entry.input.title === title.trim()
          : entry.kind === "update" && entry.input.page_id === page?.id,
      );
      if (related.length) {
        const original = draftSession.current;
        const edits = draftEdits.current;
        const results = await Promise.all(related.map(([id, entry]) => settleDiscardedApproval(id, entry)));
        if (!current(token) || draftSession.current !== original || pending.current || inFlight.current) return null;
        if (!results.every(Boolean) || draftEdits.current !== edits) {
          setNotice({
            text:
              draftEdits.current !== edits
                ? "Your draft changed during the check. Save again when ready."
                : "Review the previous save before saving this draft again.",
          });
          return null;
        }
      }
    }
    const session = pending.current?.session ?? draftSession.current;
    let mutation = pending.current;
    if (!mutation) {
      const operationId = crypto.randomUUID();
      const draftState = { session, markdown: draftValue.current, approvalRequired: sidebarWrites === true };
      if (creating) {
        if (!title.trim() || !writable) return null;
        mutation = {
          ...draftState,
          kind: "create",
          // create_page inserts a fresh page with the schema's initial content_epoch of 1.
          expectedEpoch: 1,
          input: {
            space_id: spaceId,
            ...(parentId ? { parent_id: parentId } : {}),
            title: title.trim(),
            markdown: draftValue.current,
            operation_id: operationId,
          },
        };
      } else {
        const input = saveInput(operationId, draftValue.current);
        if (!input || !page?.canEdit || page.truncated) return null;
        mutation = { ...draftState, kind: "update", expectedEpoch: input.expected_content_epoch, input };
      }
      pending.current = mutation;
      setRecovery("uncertain");
    }
    if (mode === "navigation" && pending.current) pending.current.navigationToken = token;
    const activeSave = { mode };
    inFlight.current = activeSave;
    if (!observed || observed.receipt) setSaveMode(mode);
    setError(null);
    setNotice(null);
    setDiscardedSaveNotice(null);
    try {
      if (!mutation.acknowledgement) {
        const approvedReceipt = mutation.approvalRequired
          ? ((await checkSidebarSave(mutation, observed)) ?? undefined)
          : undefined;
        if (mutation.approvalRequired && (!approvedReceipt || !ownsMutation(mutation))) return null;
        // oxlint-disable-next-line react/immutability -- This pending mutation belongs to a ref; store its receipt to prevent repeating the write on refresh retries.
        mutation.acknowledgement =
          mutation.kind === "create"
            ? await submitCreate(mutation.input, approvedReceipt)
            : await submitUpdate(mutation.input, session, approvedReceipt);
        if (!currentSession(session)) return null;
        setRecovery("acknowledged");
      }
      const read = await fetchDocument(mutation.acknowledgement.id);
      if (!currentSession(session)) return null;
      const { document: refreshed, confirmations } = read;
      const order = compareVersion(refreshed, {
        revision: mutation.acknowledgement.revision,
        contentEpoch: mutation.expectedEpoch,
      });
      if (order < 0) throw new Error("The saved version is not available yet. Try refreshing the saved document.");
      const newerDraft = draftValue.current !== mutation.markdown;
      clearSupersededSaveNotice(refreshed);
      setPage(refreshed);
      setReadStatus(reconcileUpdates(refreshed, confirmations));
      setCreating(false);
      pending.current = null;
      setRecovery(null);
      if (order > 0) {
        setEditing(true);
        setConflict(true);
        setLatest(read);
        setNotice({
          text: "The save completed, but the document changed again. Reconcile your preserved draft before saving.",
        });
        return null;
      }
      if (!newerDraft) changeDraft(refreshed.markdown);
      setEditing(newerDraft);
      setConflict(false);
      setLatest(null);
      const saveNotice = newerDraft
        ? { text: "Previous save confirmed. Your newer changes are still unsaved." }
        : { text: "Document saved.", clearOnPaging: true };
      setNotice(saveNotice);
      void share(refreshed, "", navigationToken.current, session);
      return draftValue.current === refreshed.markdown ? { page: refreshed, saveNotice } : null;
    } catch (cause) {
      if (currentSession(session)) {
        // Access and page_create_unknown errors can follow a committed write, even when not retryable.
        if (
          !mutation.acknowledgement &&
          mutation.approval?.kind !== "saved_without_receipt" &&
          rejectedMutation(cause, mutation.kind)
        ) {
          pending.current = null;
          setRecovery(null);
        }
        if (mutation.kind === "update" && !unconfirmedUpdates.current.has(mutation.input.page_id)) setReadStatus(null);
        report(cause);
      }
      return null;
    } finally {
      if (inFlight.current === activeSave) {
        inFlight.current = null;
        setSaveMode(null);
      }
    }
  }
  async function runNavigation(discard: boolean, observed?: SidebarSaveStatus) {
    const next = navigation;
    if (!next || !current(next.token)) return;
    if (discard && discardBlocked(inFlight.current?.mode, !!page && next.pageId === page.id)) return;
    const saved = discard ? { page } : await save(next.token, "navigation", observed);
    if (!saved || !current(next.token)) return;
    setNavigation(null);
    await next.run({ ...saved, source }, discard && editing && !!page);
  }
  async function find(more = false) {
    if (!more) searchGeneration.current++;
    await task(
      async (token) => {
        const result = await api.search(query.trim(), more ? (search?.nextCursor ?? undefined) : undefined);
        if (current(token))
          setSearch(more && search ? { ...result, pages: [...search.pages, ...result.pages] } : result);
      },
      navigationToken.current,
      (cause) => report(cause, { clearOnPaging: true }),
    );
  }
  function morePages() {
    if (morePagesDisabled) return;
    const generation = searchGeneration.current;
    setError((message) => (message?.clearOnPaging ? null : message));
    setNotice((message) => (message?.clearOnPaging ? null : message));
    void loadMore(() => searchGeneration.current === generation);
  }
  const shareSelection = (selection: string) => {
    if (page) void share(page, selection);
  };
  const previousActions = previousReviews.length > 0 && (
    <div className="message">
      <button data-check-previous="" type="button" onClick={settleDiscardedApprovals}>
        Check previous save
      </button>
      {previousReviews.map(
        ({ id, reviewUrl }, index) =>
          reviewUrl && (
            <button key={id} type="button" data-previous-review={id} onClick={() => openLink(reviewUrl)}>
              Review previous save{previousReviews.length > 1 ? " " + (index + 1) : ""} in NoteFlare
            </button>
          ),
      )}
      <output>{previousMessage}</output>
      {hasRestoredCreate && (
        <label>
          <input
            type="checkbox"
            checked={distinctCreation}
            onChange={(event) => setDistinctCreation(event.target.checked)}
          />
          This is a different document from my previous creation request.
        </label>
      )}
    </div>
  );

  return (
    <div className="plugin-shell">
      <header>
        <div className="brand">
          <span aria-hidden="true">✦</span>
          <strong>NoteFlare</strong>
          <span>{spaces?.workspace.name ?? "Your wiki"}</span>
        </div>
        <button type="button" disabled={busy || !writable} onClick={() => navigate("new-document")}>
          New document
        </button>
      </header>
      {error?.text && !navigation ? (
        <div role="alert" className="message error">
          {error.text}
        </div>
      ) : null}
      {shownNotice && !navigation ? <output className="message">{shownNotice}</output> : null}
      <div ref={creationNotices}>
        <div className={creationWarnings.size ? "message creation-notice" : undefined}>
          <output>
            {creationWarnings.size
              ? "The submitted creation may still complete. Check the wiki before creating it again."
              : null}
          </output>
          {creationWarnings.size ? (
            <button
              ref={warningDismiss}
              type="button"
              aria-label="Dismiss creation warning"
              onClick={(event) => {
                restoreFocusAfterDismiss(event.currentTarget);
                setCreationWarnings(new Set());
              }}
            >
              Dismiss
            </button>
          ) : null}
        </div>
        <output className="visually-hidden" aria-atomic="false">
          {creationOutcomes
            .filter((creation) => creation.announce)
            .map((creation) => (
              <span key={creation.operationId}>{creationMessage(creation)} </span>
            ))}
        </output>
        {creationOutcomes.map((creation) => (
          <fieldset
            className="message creation-notice"
            key={creation.operationId}
            aria-labelledby={`${creationNoticeId}-${creation.operationId}`}
            tabIndex={-1}
            data-creation-outcome={creation.operationId}
            data-created-page={creation.kind === "created" ? creation.pageId : undefined}
          >
            <span id={`${creationNoticeId}-${creation.operationId}`} aria-hidden="true">
              {creationMessage(creation)}
            </span>
            {creation.kind === "created" ? (
              <button
                type="button"
                disabled={busy}
                aria-label={`Open document ${creation.title}`}
                onClick={(event) => openCreatedNotice(creation.pageId, event.currentTarget)}
              >
                Open document
              </button>
            ) : null}
            <button
              type="button"
              aria-label={`Dismiss creation ${creation.kind === "rejected" ? "failure" : creation.kind === "unconfirmed" ? "status" : "confirmation"} for ${creation.title}`}
              onClick={(event) => {
                restoreFocusAfterDismiss(event.currentTarget);
                setCreationOutcomes((previous) =>
                  previous.filter((outcome) => outcome.operationId !== creation.operationId),
                );
              }}
            >
              Dismiss
            </button>
          </fieldset>
        ))}
        {!navigation && previousActions}
      </div>
      <output className={!leavingDocument && discardedSaveNotice ? "message" : undefined}>
        {!leavingDocument && discardedSaveNotice === "rejected"
          ? "A discarded save attempt was rejected. Showing the current document."
          : !leavingDocument && discardedSaveNotice === "unconfirmed"
            ? "The previous save could not be confirmed. Showing the current document."
            : null}
      </output>
      {!leavingDocument && !editing && refreshRequired ? (
        <output className="message">Refresh the document before editing. This preview may be out of date.</output>
      ) : null}
      {!leavingDocument && readStatus?.uncertain ? (
        <output className="message">The submitted save may still complete. Refresh to check for changes.</output>
      ) : null}
      {contextNotice ? <output className="message">{contextNotice}</output> : null}
      {busy || saving ? <output className="loading">Loading NoteFlare…</output> : null}
      <div className="workspace">
        <aside aria-label="Wiki navigation">
          <label htmlFor="space">Space</label>
          <select
            id="space"
            value={spaceId}
            disabled={busy || creating}
            onChange={(event) => {
              const destination = event.target.value;
              navigate((token) => browse(destination, [], token));
            }}
          >
            {!spaceId && (
              <option value="" disabled>
                Select a space
              </option>
            )}
            {spaces?.spaces.map((space) => (
              <option key={space.id} value={space.id}>
                {space.name}
                {space.canEdit ? "" : " (read only)"}
              </option>
            ))}
          </select>
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (query.trim()) void find();
            }}
          >
            <label htmlFor="search">Search wiki</label>
            <div className="search">
              <input
                ref={searchField}
                id="search"
                type="search"
                maxLength={200}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
              />
              <button type="submit" disabled={busy || !query.trim()}>
                Search
              </button>
            </div>
          </form>
          {search ? (
            <button type="button" disabled={busy} onClick={() => setSearch(null)}>
              Back to pages
            </button>
          ) : (
            <nav className="page-location" aria-label="Page location">
              <button type="button" disabled={busy} onClick={() => navigate((token) => browse(spaceId, [], token))}>
                Space roots
              </button>
              {parents.map((parent, index) => (
                <button
                  key={parent.id}
                  type="button"
                  disabled={busy}
                  onClick={() => navigate((token) => browse(spaceId, parents.slice(0, index + 1), token))}
                >
                  {parent.title}
                </button>
              ))}
              {listing ? (
                <button
                  type="button"
                  aria-disabled={refreshDisabled}
                  onClick={() => {
                    if (!refreshDisabled) refreshNavigation();
                  }}
                >
                  Refresh navigation
                </button>
              ) : null}
            </nav>
          )}
          <output className={listingStatus ? "listing-status" : undefined}>{listingStatus}</output>
          <output className={pagingStatus ? "listing-status" : undefined}>{pagingStatus}</output>
          {!search && recentInFolder.length ? (
            <nav className="recent-pages" aria-labelledby={recentHeading}>
              <h2 id={recentHeading}>Recently created</h2>
              <ul className="page-list">
                {recentInFolder.map((item) => (
                  <li key={item.id}>
                    <button
                      type="button"
                      disabled={busy}
                      aria-current={page?.id === item.id ? "page" : undefined}
                      onClick={() => openPage(item.id)}
                    >
                      {item.title}
                    </button>
                  </li>
                ))}
              </ul>
            </nav>
          ) : null}
          <ul ref={pageList} className="page-list">
            {(search?.pages ?? listing?.pages ?? []).map((item) => (
              <li key={item.id}>
                <button
                  type="button"
                  data-page-id={item.id}
                  disabled={busy}
                  aria-current={(page?.id ?? source?.id) === item.id ? "page" : undefined}
                  onClick={() => {
                    if (item.kind === "document") openPage(item.id);
                    else navigateTo({ ...item, kind: item.kind });
                  }}
                >
                  {item.title || "Untitled"}
                  {item.kind !== "document" && <small>{item.kind === "table" ? "Table" : "Diagram"}</small>}
                </button>
                {!search ? (
                  <button
                    type="button"
                    disabled={busy}
                    className="children"
                    aria-label={`Browse children of ${item.title}`}
                    onClick={() =>
                      navigate((token) => browse(spaceId, [...parents, { id: item.id, title: item.title }], token))
                    }
                  >
                    ›
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
          {search?.nextCursor ? (
            <button type="button" disabled={busy} onClick={() => void find(true)}>
              More search results
            </button>
          ) : null}
          {!search && listingSnapshot?.showPager && listing ? (
            <>
              <button
                type="button"
                ref={pager}
                aria-disabled={morePagesDisabled}
                aria-describedby={pagingPausedForCheck ? pagingPauseId : undefined}
                onClick={morePages}
              >
                {listing.nextCursor ? "More pages" : "All pages loaded"}
              </button>
              {listingSnapshot.firstNewPageId ? (
                <button type="button" ref={keepPagerFocus} aria-disabled={busy || loadingMore} onClick={jumpToNewPages}>
                  Jump to new pages
                </button>
              ) : null}
              {pagingPausedForCheck ? (
                <p id={pagingPauseId} className="listing-status">
                  Checking for new pages…
                </p>
              ) : null}
            </>
          ) : null}
          {spaces && spaces.spaces.length === 0 ? <p>You have no accessible spaces.</p> : null}
        </aside>
        <main>
          {page || creating ? (
            <>
              <div className="document-heading">
                <h1 ref={documentHeading} tabIndex={-1}>
                  {creating ? "New document" : page?.title}
                </h1>
                {page?.liveEditor && !editing && !creating && (
                  <LiveEditorLauncher
                    page={page}
                    api={api}
                    disabled={busy || saving}
                    onClose={() => openPage(page.id)}
                  />
                )}
                {page ? (
                  <button type="button" onClick={() => openLink(page.url)}>
                    Open in NoteFlare ↗
                  </button>
                ) : null}
              </div>
              {page?.truncated ? (
                <p className="message">This preview is incomplete. Open the document in NoteFlare to edit it.</p>
              ) : null}
              {page?.unknownBlockIds.length ? (
                <p className="message">
                  Some blocks appear as placeholders. NoteFlare protects those blocks when saving.
                </p>
              ) : null}
              {!fits ? (
                <p className="message">This document is too large to save here. Open it in NoteFlare to edit it.</p>
              ) : null}
              {creating ? (
                <div className="new-document">
                  <label htmlFor="title">Title</label>
                  <input
                    id="title"
                    maxLength={PAGE_TITLE_MAX}
                    value={title}
                    disabled={busy || recovery !== null}
                    onChange={(event) => {
                      draftEdits.current++;
                      setTitle(event.target.value);
                    }}
                  />
                  <p>
                    Saving in {spaces?.spaces.find((space) => space.id === spaceId)?.name}
                    {parents.length ? ` / ${parents.at(-1)?.title}` : ""}.
                  </p>
                </div>
              ) : null}
              {editing ? (
                <>
                  <label htmlFor="draft">Markdown draft</label>
                  <textarea
                    id="draft"
                    value={draft}
                    disabled={busy}
                    spellCheck
                    onChange={(event) => changeDraft(event.target.value)}
                    onSelect={(event) =>
                      shareSelection(draft.slice(event.currentTarget.selectionStart, event.currentTarget.selectionEnd))
                    }
                  />
                  <div className="actions">
                    {canOpenApproval ? (
                      <button type="button" disabled={saving} onClick={() => openLink(waitingForApproval.reviewUrl)}>
                        Review in NoteFlare
                      </button>
                    ) : null}
                    <button
                      type="button"
                      className="primary"
                      disabled={
                        busy ||
                        saving ||
                        versionBlocksSave ||
                        (!recovery &&
                          (!fits ||
                            needsCreateConfirmation ||
                            (creating ? !title.trim() || !writable : !page?.canEdit || page.truncated || !dirty)))
                      }
                      onClick={() => void save()}
                    >
                      {recovery === "acknowledged"
                        ? "Refresh saved document"
                        : waitingForApproval
                          ? "Check save status"
                          : recovery === "uncertain"
                            ? "Retry previous save"
                            : "Save"}
                    </button>
                    <button
                      type="button"
                      disabled={busy || discardBlocked(saveMode, page !== null)}
                      onClick={() => navigate()}
                    >
                      Cancel
                    </button>
                  </div>
                  {needsReconciliation ? (
                    <div className="conflict">
                      <p>
                        The document changed. Your draft is preserved. Compare the current version and reconcile your
                        edits before saving.
                      </p>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() =>
                          void task(async (token) => {
                            if (page) {
                              const next = await readDocument(page.id, token);
                              if (!next || !current(token)) return;
                              if (!canUseComparison(next)) {
                                throw new Error(
                                  "The document changed while it was loading. Review the current version again.",
                                );
                              }
                              setLatest(next);
                            }
                          })
                        }
                      >
                        Review current version
                      </button>
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (page) openPage(page.id);
                        }}
                      >
                        Reload document
                      </button>
                      {latest ? (
                        <>
                          <details open>
                            <summary>Current document</summary>
                            <MarkdownPreview markdown={latest.document.markdown} openLink={openLink} />
                          </details>
                          <button
                            type="button"
                            disabled={busy || saving || !latest.document.canEdit || latest.document.truncated}
                            onClick={() => {
                              if (inFlight.current) return;
                              if (!canUseComparison(latest)) {
                                setLatest(null);
                                return;
                              }
                              const { document, confirmations } = latest;
                              clearSupersededSaveNotice(document);
                              setReadStatus(reconcileUpdates(document, confirmations));
                              setPage(document);
                              setLatest(null);
                              setConflict(false);
                              setError(null);
                              const waiting = pending.current;
                              if (waiting?.approval?.kind !== "waiting") {
                                if (waiting) followApproval(waiting, true);
                                pending.current = null;
                                setRecovery(null);
                              }
                            }}
                          >
                            I’ve reconciled my draft
                          </button>
                        </>
                      ) : null}
                    </div>
                  ) : null}
                  <h2>Draft preview</h2>
                </>
              ) : (
                <div className="actions">
                  <button
                    type="button"
                    disabled={
                      busy || saving || readStatus?.refreshRequired || !page?.canEdit || page.truncated || !fits
                    }
                    onClick={() => {
                      changeDraft(page?.markdown ?? "");
                      setEditing(true);
                    }}
                  >
                    Edit Markdown
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => {
                      if (page) openPage(page.id);
                    }}
                  >
                    Refresh
                  </button>
                </div>
              )}
              <section ref={preview} aria-label="Document preview">
                <MarkdownPreview markdown={editing ? draft : (page?.markdown ?? "")} openLink={openLink} />
              </section>
            </>
          ) : source ? (
            <SourcePreview key={source.id} source={source} api={api} openLink={openLink} />
          ) : (
            <div className="empty">
              <h1>Your wiki, beside your chat</h1>
              <p>Choose a document, table, or diagram, or search your workspace.</p>
            </div>
          )}
        </main>
      </div>
      {navigation ? (
        <div className="dialog-backdrop">
          <dialog ref={dialog} aria-labelledby="draft-dialog-title" className="dialog" onCancel={keepEditing}>
            <h2 id="draft-dialog-title">Keep your draft?</h2>
            <p>You have unsaved changes.</p>
            {canOpenApproval ? (
              <p>Decline the request in NoteFlare if it is still waiting for your approval.</p>
            ) : recovery ? (
              <p>Discarding this draft cannot undo a save that has already been submitted.</p>
            ) : null}
            {needsReconciliation ? <p>Keep editing to review the current document and reconcile your draft.</p> : null}
            {previousActions}
            {error || shownNotice ? <output>{error?.text ?? shownNotice}</output> : null}
            <div className="actions">
              {canOpenApproval ? (
                <button type="button" disabled={saving} onClick={() => openLink(waitingForApproval.reviewUrl)}>
                  Review in NoteFlare
                </button>
              ) : null}
              <button
                type="button"
                disabled={
                  busy ||
                  saving ||
                  versionBlocksSave ||
                  (!recovery && (!fits || needsCreateConfirmation || (creating && !title.trim())))
                }
                onClick={() => void runNavigation(false)}
              >
                {waitingForApproval ? "Check save status" : "Save and continue"}
              </button>
              <button
                type="button"
                disabled={busy || discardBlocked(saveMode, !!page && navigation.pageId === page.id)}
                onClick={() => void runNavigation(true)}
              >
                Discard and continue
              </button>
              <button ref={keepEditingButton} type="button" disabled={busy} onClick={keepEditing}>
                Keep editing
              </button>
            </div>
          </dialog>
        </div>
      ) : null}
    </div>
  );
}
