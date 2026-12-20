import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientMemberContext, Page } from "../shared/types";
import { api } from "./api";
import { type PageChanged, observePage } from "./page-request-order";

import { newerLock, sessionLock, type LockNotice } from "./page-session";

const LOCK_RECONCILE_REQUEST_TIMEOUT_MS = 15_000;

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

/** Keep one check in flight per account, page and content epoch. The effect
 * schedules a follow-up only if a newer mismatch survived the first read. */
export function useRoomPageLock(page: Page, onPageChanged: PageChanged, accountId = "") {
  const pageId = JSON.stringify([accountId, page.workspaceId, page.id, page.contentEpoch]);
  const pageRevision = page.revision;
  const metadataLocked = Boolean(page.lock);
  const [notice, setNotice] = useState<{ pageId: string; locked: boolean; revision: number } | null>(null);
  const [legacy, setLegacy] = useState<LegacyNotices | null>(null);
  const metadataLockedRef = useRef(metadataLocked);
  useEffect(() => {
    metadataLockedRef.current = metadataLocked;
  }, [metadataLocked]);
  const current = notice?.pageId === pageId ? notice : null;
  const { locked: effectiveLock, target } = sessionLock({ locked: metadataLocked, revision: pageRevision }, current);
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

  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  const key = target === null && legacyCheck === null ? null : JSON.stringify([target, legacyCheck, attempt]);
  const [spent, setSpent] = useState<{ pageId: string; key: string } | null>(null);
  // New evidence gets its own check, but it cannot lift a pause while the mismatch persists.
  const paused = key !== null && spent?.pageId === pageId;
  const retryNeeded = paused && spent.key === key;
  const [running, setRunning] = useState<string | null>(null);
  if (running && running !== pageId) setRunning(null);
  if (spent && !paused) setSpent(null);
  const active = useRef<{ pageId: string; controller: AbortController } | null>(null);
  const latest = useRef({ page, onPageChanged });
  useEffect(() => {
    latest.current = { page, onPageChanged };
  }, [page, onPageChanged]);
  useEffect(() => {
    return () => {
      if (active.current?.pageId !== pageId) return;
      active.current.controller.abort();
      active.current = null;
    };
  }, [pageId]);
  useEffect(() => {
    if (key === null || running || retryNeeded) return undefined;
    const timer = window.setTimeout(() => {
      const controller = new AbortController();
      active.current = { pageId, controller };
      setRunning(pageId);
      const { page: start, onPageChanged: receive } = latest.current;
      const publish = observePage(receive);
      void reloadPage(start.id, controller.signal)
        .then(
          (loaded) => {
            if (controller.signal.aborted || loaded.id !== start.id || loaded.workspaceId !== start.workspaceId) return;
            const latestRevision = latest.current.page.revision;
            if (loaded.contentEpoch !== start.contentEpoch) {
              // Let the page owner retire the old room. Never settle its lock
              // from a different epoch or move an open page backwards.
              if (loaded.contentEpoch > start.contentEpoch && loaded.revision >= latestRevision) publish(loaded);
              return;
            }
            // A newer tree can beat the read. Finish the old check so the
            // current revision can settle it or schedule its own mismatch.
            if (loaded.revision < start.revision && latestRevision === start.revision) return;
            if (legacyCheck !== null)
              setLegacy((previous) =>
                previous?.pageId === pageId
                  ? { ...previous, checked: legacyCheck, settled: [start.revision, loaded.revision] }
                  : previous,
              );
            if (loaded.revision >= latestRevision) publish(loaded);
          },
          () => {
            /* An unavailable read leaves the mismatch unresolved. */
          },
        )
        .finally(() => {
          if (controller.signal.aborted) return;
          active.current = null;
          setSpent({ pageId, key });
          setRunning(null);
        });
    }, 1000);
    return () => window.clearTimeout(timer);
  }, [key, legacyCheck, pageId, running, retryNeeded]);

  /** Follows a room's `page-lock` message; one without a boolean `locked` is ignored. */
  const followRoomLock = useCallback(
    (message: { locked?: unknown; revision?: unknown }) => {
      if (typeof message.locked !== "boolean") return;
      const { locked } = message;
      if (typeof message.revision === "number" && Number.isFinite(message.revision)) {
        const revision = message.revision;
        setNotice((previous) => {
          const next: LockNotice = newerLock(previous?.pageId === pageId ? previous : null, { locked, revision });
          return { pageId, ...next };
        });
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
    [pageId, setNotice, setLegacy],
  );
  return {
    effectiveLock,
    locked: effectiveLock || paused || (legacyCheck !== null && !current),
    followRoomLock,
    retryNeeded,
    retry,
  };
}

/** A locked page's content is read-only for everyone, so the editor treats its member as a viewer while locked. */
export function useContentMember(member: ClientMemberContext, locked: boolean): ClientMemberContext {
  return useMemo(
    () => (locked && member.role !== "viewer" ? { ...member, role: "viewer" as const } : member),
    [locked, member],
  );
}
