import { useImperativeHandle, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { retainPendingWork } from "../browser/pending-work";
import type { RenameResult } from "../shared/page-rename";
import type { Page } from "../shared/types";
import { isPage } from "../shared/validation";
import { ApiClientError, api, apiErrorMessage, apiRequestEpoch, isPageNotFoundError, json } from "./api";
import { type PageChanged, pageRequestOrder } from "./page-request-order";
import {
  cleanTitle,
  hasUnsentTitle,
  titleTransition,
  type Submission,
  type RefusedTitle,
  type TitleEvent,
} from "./title-state";

export type TitleNavigation = RefObject<(() => boolean) | null>;

export function usePageTitleDraft(
  page: Page,
  onPageChanged: PageChanged,
  owner?: {
    userId: string;
    navigation?: TitleNavigation | undefined;
    onPageUnavailable: (pageId: string) => void;
    onAccessDenied: (pageId: string, error: ApiClientError) => void;
  },
) {
  const account = JSON.stringify([owner?.userId, page.workspaceId]);
  const scope = JSON.stringify([account, page.id, page.contentEpoch]);
  const [view, setView] = useState({ scope, state: cleanTitle });
  if (view.scope !== scope) setView({ scope, state: cleanTitle });
  const state = view.state;
  // Read transitions synchronously for two blur events in the same turn.
  const current = useRef(cleanTitle);
  const lifetime = useRef<{ account: string; scope: string; signal: AbortSignal } | null>(null);
  const path = "/api/pages/" + encodeURIComponent(page.id);
  const navigation = owner?.navigation;
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = { account, scope, signal: controller.signal };
    current.current = cleanTitle;
    return () => controller.abort();
  }, [account, scope]);
  function dispatch(event: TitleEvent) {
    if (lifetime.current?.scope !== scope || lifetime.current.signal.aborted) return;
    current.current = titleTransition(current.current, event);
    setView({ scope, state: current.current });
  }

  const dirty = hasUnsentTitle(state);
  useImperativeHandle(
    navigation ?? null,
    () => () =>
      !hasUnsentTitle(current.current) ||
      window.confirm("Leave this page and discard the unsaved title? A submitted save can still finish."),
    [],
  );
  const protect = dirty || !!state.pending;
  useEffect(() => {
    if (!protect) return undefined;
    const release = retainPendingWork();
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = true;
    };
    window.addEventListener("beforeunload", warn);
    return () => {
      release();
      window.removeEventListener("beforeunload", warn);
    };
  }, [protect]);

  function denied(cause: unknown) {
    if (isPageNotFoundError(cause)) owner?.onPageUnavailable(page.id);
    else if (
      cause instanceof ApiClientError &&
      (cause.status === 401 || (cause.status === 403 && cause.code === "workspace_forbidden"))
    )
      owner?.onAccessDenied(page.id, cause);
    else return false;
    return true;
  }

  // Revalidation may leave this workspace mounted. Reject obsolete responses,
  // but keep the original operation available for a read-only receipt check.
  function canSettle(operationId: string, epoch: number, cause?: unknown) {
    if (epoch === apiRequestEpoch() && !denied(cause)) return true;
    dispatch({ type: "unknown", operationId });
    return false;
  }

  function validPage(result: RenameResult) {
    const latest = result?.page;
    return (
      isPage(latest) &&
      latest.id === page.id &&
      latest.workspaceId === page.workspaceId &&
      latest.archivedAt === null &&
      Number.isSafeInteger(latest.revision)
    );
  }

  async function refreshRefusal(refused: RefusedTitle, signal: AbortSignal, epoch: number) {
    const order = pageRequestOrder();
    try {
      const result = await api<RenameResult>(path, { signal });
      if (signal.aborted || epoch !== apiRequestEpoch() || !validPage(result)) return;
      dispatch({ type: "refreshed", refused, revision: result.page.revision });
      onPageChanged(result.page, order);
    } catch (cause) {
      if (!signal.aborted && epoch === apiRequestEpoch()) denied(cause);
    }
  }

  function matches(result: RenameResult, submission: Submission) {
    const receipt = result?.receipt;
    return (
      validPage(result) &&
      receipt?.operationId === submission.operationId &&
      receipt.pageId === page.id &&
      Number.isSafeInteger(receipt.committedRevision) &&
      receipt.committedRevision > submission.revision &&
      receipt.committedRevision <= result.page.revision
    );
  }

  // Recovery is read-only. Missing receipts (including an older Worker) never authorize a retry.
  async function check(submission: Submission, signal: AbortSignal, epoch: number) {
    const { operationId } = submission;
    dispatch({ type: "checking", operationId });
    const order = pageRequestOrder();
    let result: RenameResult;
    try {
      result = await api<RenameResult>(path + "/renames/" + encodeURIComponent(operationId), { signal });
    } catch (cause) {
      if (signal.aborted || !canSettle(operationId, epoch, cause)) return;
      try {
        result = await api<RenameResult>(path, { signal });
      } catch (failure) {
        if (!signal.aborted && canSettle(operationId, epoch, failure)) dispatch({ type: "unknown", operationId });
        return;
      }
    }
    if (signal.aborted || !canSettle(operationId, epoch)) return;
    if (!validPage(result)) {
      dispatch({ type: "unknown", operationId });
      return;
    }
    dispatch(
      matches(result, submission)
        ? { type: "saved", operationId, currentRevision: result.page.revision }
        : { type: "unknown", operationId, comparedAt: result.page.revision },
    );
    onPageChanged(result.page, order);
  }

  async function submit(value: string, revision: number, retry = false) {
    const signal = lifetime.current?.signal;
    if (lifetime.current?.scope !== scope || !signal || signal.aborted || current.current.pending) return;
    const title = value.trim() || "Untitled";
    if (page.revision >= revision && page.title === title) {
      dispatch({ type: retry ? "discardRefusal" : "discardDraft" });
      return;
    }
    const submission = { operationId: crypto.randomUUID(), value, revision };
    const { operationId } = submission;
    const epoch = apiRequestEpoch();
    dispatch({ type: "submit", submission, retry });
    const order = pageRequestOrder();
    let result: RenameResult;
    try {
      result = await api<RenameResult>(path, {
        method: "PATCH",
        headers: { "x-notes-operation-id": operationId },
        body: json({ title, revision }),
      });
    } catch (cause) {
      if (signal.aborted || !canSettle(operationId, epoch, cause)) return;
      if (cause instanceof ApiClientError && (cause.notSent || (cause.status >= 400 && cause.status < 500))) {
        if (cause.status === 409 && (cause.code === "stale_revision" || cause.code === "page_locked")) {
          dispatch({ type: "refused", operationId, reason: cause.code === "page_locked" ? "locked" : "changed" });
          void refreshRefusal(current.current.refused!, signal, epoch);
        } else {
          dispatch({ type: "failed", operationId, message: apiErrorMessage(cause, "The title could not be saved.") });
        }
        return;
      }
      await check(submission, signal, epoch);
      return;
    }
    if (lifetime.current?.account !== account || !canSettle(operationId, epoch)) return;
    // A successful legacy PATCH still supplies current metadata. Never infer its commit revision.
    if (
      !matches(result, submission) &&
      !(validPage(result) && result.receipt === undefined && result.page.revision > revision)
    ) {
      if (!signal.aborted) await check(submission, signal, epoch);
      return;
    }
    if (!signal.aborted) dispatch({ type: "saved", operationId, currentRevision: result.page.revision });
    // A submitted save can finish after navigation. Its original order fences late tree updates.
    onPageChanged(result.page, order);
  }

  const refused = state.refused;
  const reviewed =
    !refused || (refused.shownAt === null ? page.revision > refused.revision : page.revision >= refused.shownAt);
  const explicit = !!state.draft?.explicit;
  const canSubmit = reviewed && !state.pending && (state.reviewAt === null || page.revision >= state.reviewAt);
  return {
    value: state.draft?.value ?? state.pending?.value ?? page.title,
    savedTitle: page.title,
    error: state.error,
    unsaved: refused,
    unsavedShown: state.draft ? ("draft" as const) : reviewed ? ("saved" as const) : ("loading" as const),
    dirty,
    explicit,
    canSubmit,
    pending: state.pending,
    compared: state.pending?.comparedAt !== undefined && page.revision >= state.pending.comparedAt,
    saving: () => !!current.current.pending && current.current.pending.phase !== "unknown",
    change(value: string) {
      dispatch({ type: "edit", value, revision: page.revision });
    },
    save(canSave = true) {
      const draft = current.current.draft;
      if (!draft || draft.explicit) return;
      if (canSave) void submit(draft.value, draft.revision);
      else dispatch({ type: "defer" });
    },
    saveNewer() {
      const draft = current.current.draft;
      if (canSubmit && draft?.explicit) void submit(draft.value, page.revision);
    },
    retry() {
      if (canSubmit && !state.draft && refused) void submit(refused.value, page.revision, true);
    },
    check() {
      const pending = current.current.pending;
      if (pending?.phase === "unknown" && lifetime.current)
        void check(pending, lifetime.current.signal, apiRequestEpoch());
    },
    keepEditing() {
      dispatch({ type: "keepEditing" });
    },
    discard() {
      dispatch({ type: "discardRefusal" });
    },
    discardDraft() {
      dispatch({ type: "discardDraft" });
    },
    showError(message: string) {
      dispatch({ type: "error", message });
    },
  };
}
