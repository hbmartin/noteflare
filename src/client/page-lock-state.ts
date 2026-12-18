import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientMemberContext, Page } from "../shared/types";
import { api } from "./api";

/** How long a room's lock notice waits for the page tree to agree before the page is reloaded. */
const LOCK_RECONCILE_DELAY_MS = 1_000;
/** The longest wait between reloads while page metadata stays behind the room. */
const LOCK_RECONCILE_MAX_DELAY_MS = 30_000;
/** Each reload gives up after this long, so a stalled request cannot end the retries. */
const LOCK_RECONCILE_REQUEST_TIMEOUT_MS = 15_000;
/**
 * Reloads that succeed but still return an older revision than the room's before reloading stops. D1 then holds
 * an older page than the room remembers, as after a D1 restore, and reloading again won't change that.
 */
const LOCK_RECONCILE_BEHIND_LIMIT = 3;

/**
 * The lock state an open document or diagram follows. Its room announces lock changes as they happen, often ahead
 * of the page tree, and page metadata can also arrive first. Each notice carries the page revision the room read
 * the lock at, and whichever of the two is newer decides.
 *
 * While the room's latest such notice is newer than page metadata, the page is reloaded, with backoff, until
 * metadata catches up, so the lock banner follows. A notice without a revision comes from a room still running
 * older code, as can happen during a deploy. It never decides the lock or replaces a revisioned notice. If it
 * disagrees with metadata, the page is reloaded once to check, and a later notice that agrees does not cancel that
 * check.
 */
export function useRoomPageLock(page: Page, onPageChanged: (page: Page) => void) {
  const pageId = page.id;
  const pageRevision = page.revision;
  const metadataLocked = Boolean(page.lock);
  const [notice, setNotice] = useState<{ pageId: string; locked: boolean; revision: number } | null>(null);
  // Checks requested by notices without a revision, and the newest one completed.
  const [legacy, setLegacy] = useState<{ pageId: string; requested: number; checked: number } | null>(null);
  const metadataLockedRef = useRef(metadataLocked);
  useEffect(() => {
    metadataLockedRef.current = metadataLocked;
  }, [metadataLocked]);
  const current = notice?.pageId === pageId ? notice : null;
  const roomLocked = current !== null && current.revision >= pageRevision ? current.locked : null;
  const target = current !== null && current.revision > pageRevision ? current.revision : null;
  const legacyCheck = legacy?.pageId === pageId && legacy.requested > legacy.checked ? legacy.requested : null;
  const reload = target === null && legacyCheck === null ? null : `${pageId}:${pageRevision}:${target}:${legacyCheck}`;
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    if (reload !== null) {
      let delay = LOCK_RECONCILE_DELAY_MS;
      let behind = 0;
      const retry = () => {
        timer = window.setTimeout(load, delay);
        delay = Math.min(delay * 2, LOCK_RECONCILE_MAX_DELAY_MS);
      };
      const load = () => {
        const deadline = new AbortController();
        const expiry = window.setTimeout(() => deadline.abort(), LOCK_RECONCILE_REQUEST_TIMEOUT_MS);
        api<{ page: Page }>(`/api/pages/${encodeURIComponent(pageId)}`, {
          signal: AbortSignal.any([controller.signal, deadline.signal]),
        })
          .then(({ page: loaded }) => {
            if (controller.signal.aborted) return;
            if (loaded.revision >= pageRevision) onPageChanged(loaded);
            if (legacyCheck !== null)
              setLegacy((previous) =>
                previous?.pageId === pageId
                  ? { ...previous, checked: Math.max(previous.checked, legacyCheck) }
                  : previous,
              );
            if (target !== null && loaded.revision < target && ++behind < LOCK_RECONCILE_BEHIND_LIMIT) retry();
          })
          .catch(() => {
            if (!controller.signal.aborted) retry();
          })
          .finally(() => window.clearTimeout(expiry));
      };
      retry();
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [reload, target, legacyCheck, pageId, pageRevision, onPageChanged]);
  /** Follows a room's `page-lock` message; one without a boolean `locked` is ignored. */
  const followRoomLock = useCallback(
    (message: { locked?: unknown; revision?: unknown }) => {
      if (typeof message.locked !== "boolean") return;
      const { locked } = message;
      if (typeof message.revision === "number" && Number.isFinite(message.revision)) {
        const revision = message.revision;
        setNotice({ pageId, locked, revision });
      } else if (locked !== metadataLockedRef.current) {
        setLegacy((previous) =>
          previous?.pageId === pageId
            ? { ...previous, requested: previous.requested + 1 }
            : { pageId, requested: 1, checked: 0 },
        );
      }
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
