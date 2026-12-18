import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClientMemberContext, Page } from "../shared/types";
import { api } from "./api";

/** How long a room's lock notice waits for the page tree to agree before the page is reloaded. */
const LOCK_RECONCILE_DELAY_MS = 1_000;
/** The longest wait between reloads while page metadata stays behind the room. */
const LOCK_RECONCILE_MAX_DELAY_MS = 30_000;

type RoomLockNotice = { pageId: string; locked: boolean; revision: number | null; sequence: number };

/**
 * The lock state an open document or diagram follows. Its room announces lock changes as they happen, often ahead
 * of the page tree, and page metadata can also arrive first. Each notice carries the page revision the room read
 * the lock at, and whichever of the two is newer decides.
 *
 * While a notice is newer than page metadata, the page is reloaded until metadata catches up, retrying with
 * backoff, so the lock banner and anything saved against the page revision follow. A notice without a revision
 * comes from a room running older code, as can happen during a deploy. It never decides the lock, but if it
 * disagrees with metadata, the page is reloaded once to check. `metadataCurrent` is false while either reload is
 * pending.
 */
export function useRoomPageLock(page: Page, onPageChanged: (page: Page) => void) {
  const [notice, setNotice] = useState<RoomLockNotice | null>(null);
  const [checkedHint, setCheckedHint] = useState(0);
  const sequence = useRef(0);
  const pageId = page.id;
  const pageRevision = page.revision;
  const metadataLocked = Boolean(page.lock);
  const current = notice?.pageId === pageId ? notice : null;
  const roomRevision = current?.revision ?? null;
  const roomLocked = current !== null && roomRevision !== null && roomRevision >= pageRevision ? current.locked : null;
  const target = roomRevision !== null && roomRevision > pageRevision ? roomRevision : null;
  const hint =
    current !== null &&
    current.revision === null &&
    current.locked !== metadataLocked &&
    current.sequence !== checkedHint
      ? current.sequence
      : null;
  const reload =
    target !== null
      ? `behind:${pageId}:${pageRevision}:${target}`
      : hint !== null
        ? `hint:${pageId}:${pageRevision}:${hint}`
        : null;
  useEffect(() => {
    const controller = new AbortController();
    let timer: number | undefined;
    if (reload !== null) {
      let delay = LOCK_RECONCILE_DELAY_MS;
      const retry = () => {
        timer = window.setTimeout(load, delay);
        delay = Math.min(delay * 2, LOCK_RECONCILE_MAX_DELAY_MS);
      };
      const load = () => {
        api<{ page: Page }>(`/api/pages/${encodeURIComponent(pageId)}`, { signal: controller.signal })
          .then(({ page: loaded }) => {
            if (controller.signal.aborted) return;
            if (loaded.revision >= pageRevision) onPageChanged(loaded);
            if (hint !== null) setCheckedHint(hint);
            // A read that has not caught up with the room yet is tried again.
            else if (target !== null && loaded.revision < target) retry();
          })
          .catch(() => {
            if (!controller.signal.aborted) retry();
          });
      };
      retry();
    }
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [reload, hint, target, pageId, pageRevision, onPageChanged]);
  /** Follows a room's `page-lock` message; one without a boolean `locked` is ignored. */
  const followRoomLock = useCallback(
    (message: { locked?: unknown; revision?: unknown }) => {
      if (typeof message.locked !== "boolean") return;
      const revision =
        typeof message.revision === "number" && Number.isFinite(message.revision) ? message.revision : null;
      sequence.current += 1;
      setNotice({ pageId, locked: message.locked, revision, sequence: sequence.current });
    },
    [pageId],
  );
  return { locked: roomLocked ?? metadataLocked, metadataCurrent: reload === null, followRoomLock };
}

/** A locked page's content is read-only for everyone, so the editor treats its member as a viewer while locked. */
export function useContentMember(member: ClientMemberContext, locked: boolean): ClientMemberContext {
  return useMemo(
    () => (locked && member.role !== "viewer" ? { ...member, role: "viewer" as const } : member),
    [locked, member],
  );
}
