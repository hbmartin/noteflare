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

  const pageRevisionRef = useRef(pageRevision);
  const onPageChangedRef = useRef(onPageChanged);
  useEffect(() => {
    pageRevisionRef.current = pageRevision;
    onPageChangedRef.current = onPageChanged;
  }, [pageRevision, onPageChanged]);
  // Reloads toward the room's latest revision: how many were made, how many came back behind it, whether one reached
  // it, and when the next is due. Kept across effect runs, so metadata that advances without reaching the room
  // cannot restart the backoff or the limit.
  const budget = useRef<{
    pageId: string;
    target: number;
    attempts: number;
    behind: number;
    reached: boolean;
    dueAt: number;
  } | null>(null);
  // The latest check an older room asked for, when it is due, and the latest a finished reload served.
  const checks = useRef<{ pageId: string; check: number; served: number; failures: number; dueAt: number } | null>(
    null,
  );
  // The reload in flight. A new reason to reload never aborts it; only leaving the page does.
  const reloading = useRef<{ pageId: string; controller: AbortController } | null>(null);
  useEffect(
    () => () => {
      if (reloading.current?.pageId !== pageId) return;
      reloading.current.controller.abort();
      reloading.current = null;
    },
    [pageId],
  );
  const plan = useRef<() => void>(() => {});
  // One reload at a time serves every reason pending when it starts, at the earliest time one is due. A reason that
  // arrives during a reload waits for the next one, at its own time.
  useEffect(() => {
    let timer: number | undefined;
    const load = (chase: boolean, check: number | null) => {
      const controller = new AbortController();
      reloading.current = { pageId, controller };
      const startedAt = pageRevisionRef.current;
      const requestedAt = pageRequestOrder();
      const spent = (succeeded: boolean, loaded?: Page) => {
        const chased = budget.current;
        if (!chase || chased?.pageId !== pageId) return;
        chased.attempts += 1;
        if (loaded && loaded.revision >= chased.target) chased.reached = true;
        else if (succeeded) chased.behind += 1;
        chased.dueAt = Date.now() + reconcileDelay(chased.attempts);
      };
      reloadPage(pageId, controller.signal).then(
        (loaded) => {
          if (controller.signal.aborted) return;
          reloading.current = null;
          spent(true, loaded);
          if (check !== null && checks.current?.pageId === pageId) {
            checks.current.served = Math.max(checks.current.served, check);
            setLegacy((previous) =>
              previous?.pageId === pageId
                ? { ...previous, checked: Math.max(previous.checked, check), settled: [startedAt, loaded.revision] }
                : previous,
            );
          }
          if (loaded.revision >= pageRevisionRef.current) onPageChangedRef.current(loaded, requestedAt);
          plan.current();
        },
        () => {
          if (controller.signal.aborted) return;
          reloading.current = null;
          spent(false);
          const pending = checks.current;
          if (check !== null && pending?.pageId === pageId && pending.check === check) {
            pending.failures += 1;
            pending.dueAt = Date.now() + reconcileDelay(pending.failures);
          }
          plan.current();
        },
      );
    };
    const run = () => {
      window.clearTimeout(timer);
      if (reloading.current?.pageId === pageId) return;
      const now = Date.now();
      if (target !== null && (budget.current?.pageId !== pageId || budget.current.target !== target)) {
        budget.current = { pageId, target, attempts: 0, behind: 0, reached: false, dueAt: now + reconcileDelay(0) };
      }
      const chase =
        target !== null && budget.current !== null && !budget.current.reached
          ? budget.current.behind < LOCK_RECONCILE_BEHIND_LIMIT
          : false;
      let pending = checks.current?.pageId === pageId ? checks.current : null;
      if (legacyCheck !== null && (pending === null || legacyCheck > pending.check)) {
        // A new check starts at the base delay, whatever the room's reloads have spent.
        pending = {
          pageId,
          check: legacyCheck,
          served: pending?.served ?? 0,
          failures: 0,
          dueAt: now + reconcileDelay(0),
        };
        checks.current = pending;
      }
      const check = legacyCheck !== null && pending !== null && pending.served < legacyCheck ? legacyCheck : null;
      if (!chase && check === null) return;
      const dueAt = Math.min(
        chase ? budget.current!.dueAt : Number.POSITIVE_INFINITY,
        check !== null ? pending!.dueAt : Number.POSITIVE_INFINITY,
      );
      timer = window.setTimeout(() => load(chase, check), Math.max(0, dueAt - now));
    };
    plan.current = run;
    run();
    return () => {
      window.clearTimeout(timer);
      plan.current = () => {};
    };
  }, [target, legacyCheck, pageId]);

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
