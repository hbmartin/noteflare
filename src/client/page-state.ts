import type { Page } from "../shared/types";
import { PAGE_FIELDS } from "../shared/validation";
import { pageRequestOrder } from "./page-request-order";

export class PageLoadEventBuffer {
  private recording = false;
  private readonly upserts = new Map<string, Page>();
  private readonly removals = new Set<string>();

  start() {
    this.recording = true;
  }

  recordUpserts(incoming: Page[]) {
    if (!this.recording) return;
    for (const page of incoming) {
      const previous = this.upserts.get(page.id);
      if (!previous || supersedes(previous, page)) this.upserts.set(page.id, page);
      this.removals.delete(page.id);
    }
  }

  recordRemovals(pageIds: string[]) {
    if (!this.recording) return;
    for (const pageId of pageIds) {
      this.upserts.delete(pageId);
      this.removals.add(pageId);
    }
  }

  consume() {
    const result = {
      upserts: [...this.upserts.values()],
      removals: new Set(this.removals),
    };
    this.upserts.clear();
    this.removals.clear();
    this.recording = false;
    return result;
  }

  cancel() {
    this.upserts.clear();
    this.removals.clear();
    this.recording = false;
  }
}

/**
 * Keeps page removals applied across failed or stale tree loads. A tree load
 * may confirm a removal only when it started after the removal was pinned.
 */
export class PageRemovalTombstones {
  // The HTTP response and workspace event can report the same archive. Keep a
  // bounded history so delayed duplicates cannot restart or resurrect its grace period.
  private static readonly MAX_SEEN_OPERATIONS = 256;
  private latestPinGeneration = 0;
  private lastAppliedLoadGeneration = 0;
  private readonly seenOperations = new Map<string, { pageIds: Set<string>; pinGeneration: number | null }>();
  private readonly seenOperationOrder: string[] = [];
  private readonly entries = new Map<
    string,
    { pinnedDuringLoad: number; pinGeneration: number; firstFreshPresenceGeneration: number | null }
  >();
  // When each page was last removed, in the order shared with page metadata requests. Kept after its tombstone is
  // released, so a response to a request from before the removal can still be recognized.
  private readonly removedAt = new Map<string, number>();

  pin(pageIds: Iterable<string>, currentLoadGeneration: number, operationId?: string) {
    const ids = [...new Set(pageIds)];
    const applied = new Set<string>();
    if (!ids.length) return applied;
    const removedAt = pageRequestOrder();
    let operation = operationId ? this.seenOperations.get(operationId) : undefined;
    if (operationId) {
      if (!operation) {
        operation = { pageIds: new Set(), pinGeneration: null };
        this.seenOperations.set(operationId, operation);
        this.seenOperationOrder.push(operationId);
        if (this.seenOperationOrder.length > PageRemovalTombstones.MAX_SEEN_OPERATIONS) {
          this.seenOperations.delete(this.seenOperationOrder.shift()!);
        }
      }
    }
    let pinGeneration = operation?.pinGeneration ?? null;
    for (const pageId of ids) {
      if (operation?.pageIds.has(pageId)) continue;
      operation?.pageIds.add(pageId);
      const previous = this.entries.get(pageId);
      if (
        previous &&
        (currentLoadGeneration < previous.pinnedDuringLoad ||
          (pinGeneration !== null && pinGeneration < previous.pinGeneration))
      ) {
        continue;
      }
      // A duplicate or older report of a removal leaves the time of the removal it repeats.
      applied.add(pageId);
      this.removedAt.set(pageId, removedAt);
      pinGeneration ??= ++this.latestPinGeneration;
      if (operation) operation.pinGeneration = pinGeneration;
      this.entries.set(pageId, {
        pinnedDuringLoad: currentLoadGeneration,
        pinGeneration,
        firstFreshPresenceGeneration: null,
      });
    }
    return applied;
  }

  /** Captures which removals existed before an operation started. */
  checkpoint() {
    return this.latestPinGeneration;
  }

  pageIdsPinnedAfter(checkpoint: number) {
    const pageIds = new Set<string>();
    for (const [pageId, entry] of this.entries) {
      if (entry.pinGeneration > checkpoint) pageIds.add(pageId);
    }
    return pageIds;
  }

  /** Releases only removals that are no newer than the supplied checkpoint. */
  release(pageIds: Iterable<string>, checkpoint: number) {
    for (const pageId of pageIds) {
      const entry = this.entries.get(pageId);
      if (entry && entry.pinGeneration <= checkpoint) this.entries.delete(pageId);
    }
  }

  has(pageId: string) {
    return this.entries.has(pageId);
  }

  /** Whether the page was removed after a request that started at `requestedAt` in {@link pageRequestOrder}. */
  removedSince(pageId: string, requestedAt: number) {
    return (this.removedAt.get(pageId) ?? 0) > requestedAt;
  }

  hasEntries() {
    return this.entries.size > 0;
  }

  /**
   * Applies one tree-load observation and returns the ids that load must hide.
   * One fresh load may still contain stale pre-removal data; repeated presence
   * is treated as authoritative so an incorrect tombstone cannot live forever.
   * Each strictly increasing load generation must be applied exactly once.
   */
  applyLoad(observedPageIds: ReadonlySet<string>, loadGeneration: number) {
    if (loadGeneration <= this.lastAppliedLoadGeneration) {
      throw new Error("Page removal tombstones require strictly increasing load generations.");
    }
    this.lastAppliedLoadGeneration = loadGeneration;
    const hiddenPageIds = new Set<string>();
    for (const [pageId, entry] of this.entries) {
      if (loadGeneration <= entry.pinnedDuringLoad) {
        hiddenPageIds.add(pageId);
        continue;
      }
      if (!observedPageIds.has(pageId)) {
        hiddenPageIds.add(pageId);
        this.entries.delete(pageId);
        continue;
      }
      if (entry.firstFreshPresenceGeneration === null) {
        entry.firstFreshPresenceGeneration = loadGeneration;
        hiddenPageIds.add(pageId);
      } else {
        this.entries.delete(pageId);
      }
    }
    return hiddenPageIds;
  }
}

// A delayed snapshot can tie a local restore's provisional revision.
// Membership comes from the snapshot, but a retained page cannot go back to a retired room.
function supersedes(previous: Page, next: Page) {
  return next.revision >= previous.revision && next.contentEpoch >= previous.contentEpoch;
}

function samePage(left: Page, right: Page) {
  return PAGE_FIELDS.every((field) => left[field] === right[field]);
}

export function mergePages(current: Page[], incoming: Page[]) {
  const pages = new Map(current.map((page) => [page.id, page]));
  let changed = false;
  for (const page of incoming) {
    const previous = pages.get(page.id);
    if (!previous || (supersedes(previous, page) && !samePage(previous, page))) {
      pages.set(page.id, page);
      changed = true;
    }
  }
  return changed ? [...pages.values()] : current;
}

export function mergePageSnapshot(current: Page[], snapshot: Page[]) {
  const existing = new Map(current.map((page) => [page.id, page]));
  let changed = current.length !== snapshot.length;
  const next = snapshot.map((page, index) => {
    const previous = existing.get(page.id);
    const merged = previous && (!supersedes(previous, page) || samePage(previous, page)) ? previous : page;
    if (current[index] !== merged) changed = true;
    return merged;
  });
  return changed ? next : current;
}

export function authoritativePageSnapshot(
  snapshot: Page[],
  pendingUpserts: Page[],
  pendingRemovals: ReadonlySet<string>,
) {
  const pages = mergePages(snapshot, pendingUpserts).filter((page) => !pendingRemovals.has(page.id));
  return {
    pages,
    ids: new Set(pages.map((page) => page.id)),
  };
}

/** Observations never add a row, switch workspaces, or rewind content to an earlier epoch.
 * An authoritative snapshot can still remove the row during this request. */
export function observeMetadata(current: Page[], page: Page) {
  const existing = current.find((entry) => entry.id === page.id);
  if (
    !existing ||
    existing.workspaceId !== page.workspaceId ||
    page.archivedAt !== null ||
    existing.archivedAt !== null ||
    !supersedes(existing, page) ||
    samePage(existing, page)
  )
    return current;
  return current.map((entry) => (entry === existing ? page : entry));
}

/** The load buffer contains lifecycle changes only. Metadata is retained by
 * mergePageSnapshot when the authoritative read still includes that page. */
export class PageTree {
  readonly removals = new PageRemovalTombstones();
  readonly events = new PageLoadEventBuffer();
  constructor(readonly workspaceId: string) {}
  beginLookup(pageId: string) {
    const started = pageRequestOrder();
    return (page: Page) => page.id === pageId && this.accepts(page, started);
  }
  accepts(page: Page, requestedAt: number) {
    return (
      page.workspaceId === this.workspaceId &&
      !this.removals.has(page.id) &&
      !this.removals.removedSince(page.id, requestedAt)
    );
  }
  remove(ids: Iterable<string>, generation: number, operationId?: string) {
    const applied = this.removals.pin(ids, generation, operationId);
    this.events.recordRemovals([...applied]);
    return applied;
  }
  snapshot(pages: Page[], generation: number) {
    const { upserts, removals } = this.events.consume();
    const serverPageIds = new Set(pages.map((page) => page.id));
    const observed = authoritativePageSnapshot(pages, upserts, removals);
    const tombstones = this.removals.applyLoad(serverPageIds, generation);
    return {
      observed,
      removals,
      serverPageIds,
      tombstones,
      authoritativePages: observed.pages.filter((page) => !tombstones.has(page.id)),
    };
  }
}
