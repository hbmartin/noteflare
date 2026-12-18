import { useEffect, useMemo, useState } from "react";
import type { ClientMemberContext, Page } from "../shared/types";
import { api } from "./api";

/** How long a room's lock notice waits for the page tree to agree before the page is reloaded. */
const LOCK_RECONCILE_DELAY_MS = 1_000;

/**
 * The lock state an open document or diagram follows. Its room announces lock changes as they happen, ahead of
 * the page tree, so the room's latest notice wins over page metadata. If the two still disagree a moment later,
 * for example because a page-tree event was missed, the page is reloaded so the lock banner catches up.
 */
export function useRoomPageLock(page: Page, onPageChanged: (page: Page) => void) {
  const [roomLocked, setRoomLocked] = useState<boolean | null>(null);
  const metadataLocked = Boolean(page.lock);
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
  return { locked: roomLocked ?? metadataLocked, setRoomLocked };
}

/** A locked page's content is read-only for everyone, so the editor treats its member as a viewer while locked. */
export function useContentMember(member: ClientMemberContext, locked: boolean): ClientMemberContext {
  return useMemo(
    () => (locked && member.role !== "viewer" ? { ...member, role: "viewer" as const } : member),
    [locked, member],
  );
}
