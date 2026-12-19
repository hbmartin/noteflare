export type Submission = { operationId: string; value: string; revision: number };
export type RefusedTitle = { value: string; reason: "changed" | "locked"; revision: number; shownAt: number | null };

export type TitleState = {
  draft: { value: string; revision: number; explicit: boolean } | null;
  pending: (Submission & { phase: "saving" | "checking" | "unknown"; comparedAt?: number }) | null;
  refused: RefusedTitle | null;
  error: string;
  // An explicit save must use metadata the editor has actually displayed.
  reviewAt: number | null;
};

export const cleanTitle: TitleState = { draft: null, pending: null, refused: null, error: "", reviewAt: null };

export type TitleEvent =
  | { type: "edit"; value: string; revision: number }
  | { type: "defer" }
  | { type: "submit"; submission: Submission; retry: boolean }
  | { type: "discardDraft" }
  | { type: "discardRefusal" }
  | { type: "keepEditing" }
  | { type: "error"; message: string }
  | { type: "refreshed"; refused: RefusedTitle; revision: number }
  | { type: "checking"; operationId: string }
  | { type: "unknown"; operationId: string; comparedAt?: number }
  | { type: "saved"; operationId: string; currentRevision: number }
  | { type: "refused"; operationId: string; reason: RefusedTitle["reason"] }
  | { type: "failed"; operationId: string; message: string };

export function titleTransition(state: TitleState, event: TitleEvent): TitleState {
  const { pending, draft } = state;
  if ("operationId" in event) return settleTitle(state, event);
  switch (event.type) {
    case "edit":
      return {
        ...state,
        error: "",
        draft: {
          value: event.value,
          revision: draft?.revision ?? event.revision,
          explicit: !!pending || !!state.refused || !!draft?.explicit,
        },
      };
    case "defer":
      return draft ? { ...state, draft: { ...draft, explicit: true } } : state;
    case "submit":
      if (pending) return state;
      return {
        ...state,
        draft: null,
        pending: { ...event.submission, phase: "saving" },
        refused: event.retry ? null : state.refused,
        error: "",
        reviewAt: null,
      };
    case "discardDraft":
      return { ...state, draft: null, error: "", reviewAt: null };
    case "discardRefusal":
      return { ...state, refused: null };
    case "error":
      return { ...state, error: event.message };
    case "refreshed":
      return state.refused === event.refused
        ? { ...state, refused: { ...event.refused, shownAt: event.revision } }
        : state;
    case "keepEditing":
      if (pending?.phase !== "unknown" || pending.comparedAt === undefined) return state;
      return {
        ...state,
        pending: null,
        reviewAt: pending.comparedAt,
        draft: draft ?? { value: pending.value, revision: pending.revision, explicit: true },
      };
    default:
      throw new Error("Unexpected title transition");
  }
}

function settleTitle(state: TitleState, event: Extract<TitleEvent, { operationId: string }>): TitleState {
  const { pending, draft } = state;
  if (!pending || event.operationId !== pending.operationId) return state;
  switch (event.type) {
    case "checking":
      return { ...state, pending: { ...pending, phase: "checking" } };
    case "unknown":
      return {
        ...state,
        pending: {
          value: pending.value,
          revision: pending.revision,
          operationId: pending.operationId,
          phase: "unknown",
          ...(event.comparedAt === undefined ? {} : { comparedAt: event.comparedAt }),
        },
      };
    case "saved":
      return { ...state, pending: null, error: "", reviewAt: draft ? event.currentRevision : null };
    case "refused":
      return {
        ...state,
        pending: null,
        refused: { value: pending.value, reason: event.reason, revision: pending.revision, shownAt: null },
        error: "",
      };
    case "failed":
      return {
        ...state,
        pending: null,
        error: event.message,
        draft: draft ?? { value: pending.value, revision: pending.revision, explicit: true },
      };
    default:
      throw new Error("Unexpected title transition");
  }
}

export function hasUnsentTitle(state: TitleState) {
  return !!state.draft || !!state.refused || (!!state.pending && state.pending.phase !== "saving");
}
