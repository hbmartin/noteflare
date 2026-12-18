import { useCallback, useEffect, useMemo, useState } from "react";
import type { ClientMemberContext, Page } from "../shared/types";
import { api } from "./api";

/** How long a room's lock notice waits for the page tree to agree before the page is reloaded. */
const LOCK_RECONCILE_DELAY_MS = 1_000;

/**
 * The lock state an open document or diagram follows. Its room announces lock changes as they happen, often ahead
 * of the page tree, and page metadata can also arrive first. Each notice carries the page revision the room read
 * the lock at, so whichever of the two is newer wins; a notice without one, from an older room, loses. If a newer
 * room notice still disagrees with page metadata a moment later, for example because a page-tree event was missed,
 * the page is reloaded so the lock banner catches up.
 */
export function useRoomPageLock(page: Page, onPageChanged: (page: Page) => void) {
  const [notice, setNotice] = useState<{ pageId: string; locked: boolean; revision: number } | null>(null);
  const metadataLocked = Boolean(page.lock);
  const roomLocked = notice && notice.pageId === page.id && notice.revision >= page.revision ? notice.locked : null;
  useEffect(() => {
    const controller = new AbortController();
    const timer =
      roomLocked === null || roomLocked === metadataLocked
        ? undefined
        : window.setTimeout(() => {
            api<{ page: Page }>(`/api/pages/${encodeURIComponent(page.id)}`, { signal: controller.signal })
              .then(({ page: current }) => {
                if (!controller.signal.aborted) onPageChanged(current);
              })
              .catch(() => undefined);
          }, LOCK_RECONCILE_DELAY_MS);
    return () => {
      if (timer !== undefined) window.clearTimeout(timer);
      controller.abort();
    };
  }, [roomLocked, metadataLocked, page.id, onPageChanged]);
  const pageId = page.id;
  /** Follows a room's `page-lock` message; one without a boolean `locked` is ignored. */
  const followRoomLock = useCallback(
    (message: { locked?: unknown; revision?: unknown }) => {
      if (typeof message.locked !== "boolean") return;
      const revision =
        typeof message.revision === "number" && Number.isFinite(message.revision) ? message.revision : -1;
      setNotice({ pageId, locked: message.locked, revision });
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
