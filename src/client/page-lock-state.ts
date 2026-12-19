import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientMemberContext, Page } from "../shared/types";
import { api } from "./api";
import { type PageChanged, pageRequestOrder } from "./page-request-order";

/** How long a room's lock notice waits for the page tree to agree before the page is reloaded. */
const LOCK_RECONCILE_DELAY_MS = 1_000;
/** The longest wait between reloads while page metadata stays behind the room. */
const LOCK_RECONCILE_MAX_DELAY_MS = 30_000;
/** Each reload gives up after this long, so a stalled request cannot end the retries. */
const LOCK_RECONCILE_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Reloads, for one room revision, that succeed but still return an older revision before reloading stops. D1 then
 * holds an older page than the room remembers, and reloading again won't change that. Metadata that creeps closer
 * without reaching the room's revision spends the same budget.
 */
const LOCK_RECONCILE_BEHIND_LIMIT = 3;

/** The wait before the next reload, doubling with each reload already made. */
function reconcileDelay(attempts: number) {
  return Math.min(LOCK_RECONCILE_DELAY_MS * 2 ** attempts, LOCK_RECONCILE_MAX_DELAY_MS);
}

/** Reloads page metadata, giving up at the deadline or when `signal` aborts. */
function reloadPage(pageId: string, signal: AbortSignal) {
  const deadline = new AbortController();
  const expiry = window.setTimeout(() => deadline.abort(), LOCK_RECONCILE_REQUEST_TIMEOUT_MS);
  return api<{ page: Page }>(`/api/pages/${encodeURIComponent(pageId)}`, {
    signal: AbortSignal.any([signal, deadline.signal]),
  })
    .then(({ page }) => page)
    .finally(() => window.clearTimeout(expiry));
}

/**
 * What notices without a revision have said: the latest one's lock, the checks they asked for and how many have
 * finished, and the page revisions the last check settled. A check settles the revision it started from and the
 * one it loaded, so disagreement with either isn't checked again.
 */
type LegacyNotices = {
  pageId: string;
  locked: boolean | null;
  requested: number;
  checked: number;
  settled: readonly number[];
};

/**
 * The lock state an open document or diagram follows. Its room announces lock changes as they happen, often ahead
 * of the page tree, and page metadata can also arrive first. Each notice carries the page revision the room read
 * the lock at, and whichever of the two is newer decides.
 *
 * While the room's latest such notice is newer than page metadata, the page is reloaded, with backoff, until
 * metadata catches up, so the lock banner follows. A notice without a revision comes from a room still running
 * older code, as can happen during a deploy. It never decides the lock or replaces a revisioned notice. If it
 * disagrees with metadata, now or after metadata changes, the page is reloaded to check, and a later notice that
 * agrees does not cancel that check.
 */
export function useRoomPageLock(page: Page, onPageChanged: PageChanged) {
  const pageId = page.id;
  const pageRevision = page.revision;
  const metadataLocked = Boolean(page.lock);
  const [notice, setNotice] = useState<{ pageId: string; locked: boolean; revision: number } | null>(null);
  const [legacy, setLegacy] = useState<LegacyNotices | null>(null);
  const metadataLockedRef = useRef(metadataLocked);
  useEffect(() => {
    metadataLockedRef.current = metadataLocked;
  }, [metadataLocked]);
  const current = notice?.pageId === pageId ? notice : null;
  const roomLocked = current !== null && current.revision >= pageRevision ? current.locked : null;
  const target = current !== null && current.revision > pageRevision ? current.revision : null;
  const notices = legacy?.pageId === pageId ? legacy : null;
  // Metadata that disagrees with an older room's last notice, at a revision no check has settled, records a check
  // as it renders. Once recorded the check stays pending, so a later notice that clears the disagreement cannot
  // cancel it.
  if (
    notices !== null &&
    notices.requested === notices.checked &&
    notices.locked !== null &&
    notices.locked !== metadataLocked &&
    !notices.settled.includes(pageRevision)
  ) {
    setLegacy({ ...notices, requested: notices.requested + 1 });
  }
  const legacyCheck = notices !== null && notices.requested > notices.checked ? notices.requested : null;

  // Reloads made toward the room's latest revision. They outlive the effect, which restarts whenever metadata
  // changes, so metadata that advances without reaching the room cannot restart the backoff or the limit.
  const budget = useRef<{ pageId: string; target: number; attempts: number; behind: number } | null>(null);
  // One reload serves both the room's revision and a pending check, so they never send two requests at once.
  useEffect(() => {
    let spent: { pageId: string; target: number; attempts: number; behind: number } | null = null;
    if (target !== null) {
      if (budget.current?.pageId !== pageId || budget.current.target !== target) {
        budget.current = { pageId, target, attempts: 0, behind: 0 };
      }
      spent = budget.current;
    }
    const chasing = () => spent !== null && spent.behind < LOCK_RECONCILE_BEHIND_LIMIT;
    const check = legacyCheck;
    if (!chasing() && check === null) return undefined;
    const controller = new AbortController();
    let timer: number | undefined;
    let failures = 0;
    let checking = check !== null;
    const schedule = () => {
      timer = window.setTimeout(load, reconcileDelay(spent?.attempts ?? failures));
    };
    const load = () => {
      const requestedAt = pageRequestOrder();
      reloadPage(pageId, controller.signal).then(
        (loaded) => {
          if (controller.signal.aborted) return;
          if (spent) {
            spent.attempts += 1;
            if (loaded.revision < spent.target) spent.behind += 1;
          }
          if (checking && check !== null) {
            checking = false;
            setLegacy((previous) =>
              previous?.pageId === pageId
                ? {
                    ...previous,
                    checked: Math.max(previous.checked, check),
                    settled: [pageRevision, loaded.revision],
                  }
                : previous,
            );
          }
          if (loaded.revision >= pageRevision) onPageChanged(loaded, requestedAt);
          if (!controller.signal.aborted && spent && loaded.revision < spent.target && chasing()) schedule();
        },
        () => {
          if (controller.signal.aborted) return;
          if (spent) spent.attempts += 1;
          else failures += 1;
          schedule();
        },
      );
    };
    schedule();
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [target, legacyCheck, pageId, pageRevision, onPageChanged]);

  /** Follows a room's `page-lock` message; one without a boolean `locked` is ignored. */
  const followRoomLock = useCallback(
    (message: { locked?: unknown; revision?: unknown }) => {
      if (typeof message.locked !== "boolean") return;
      const { locked } = message;
      if (typeof message.revision === "number" && Number.isFinite(message.revision)) {
        const revision = message.revision;
        setNotice({ pageId, locked, revision });
        // A room that sends revisions has replaced the older one, whose last lock no longer applies. A check it
        // asked for still finishes.
        setLegacy((previous) =>
          previous?.pageId === pageId && previous.locked !== null ? { ...previous, locked: null } : previous,
        );
        return;
      }
      const disagrees = locked !== metadataLockedRef.current;
      setLegacy((previous) => {
        const base =
          previous?.pageId === pageId ? previous : { pageId, locked: null, requested: 0, checked: 0, settled: [] };
        return { ...base, locked, requested: base.requested + (disagrees ? 1 : 0) };
      });
    },
    [pageId],
  );
  return { locked: roomLocked ?? metadataLocked, followRoomLock };
}

/** A locked page's content is read-only for everyone, so the editor treats its member as a viewer while locked. */
export function useContentMember(member: ClientMemberContext, locked: boolean): ClientMemberContext {
  return useMemo(
    () => (locked && member.role !== "viewer" ? { ...member, role: "viewer" as const } : member),
    [locked, member],
  );
}
