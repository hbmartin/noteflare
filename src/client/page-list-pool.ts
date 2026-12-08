import type { PageListConfig, PageListItem } from "../shared/page-lists";
import type { WorkspaceEvent } from "../shared/types";
import { api } from "./api";

export type PageListState = { status: "loading" | "ok" | "unavailable"; items: PageListItem[] };
type Pool = { subscribe: (receive: (state: PageListState) => void) => () => void };
const pools = new Map<string, Pool>();
const EVENT_DELAY_MS = 500;
const POLL_MS = 30_000;

/**
 * Visible lists with the same settings share one access-checked query per account. Any page change can
 * move a page into or out of a list, so workspace events refresh it after a short pause that absorbs
 * bursts, and visible lists also refresh every 30 seconds.
 */
export function subscribePageList(
  account: string,
  hostId: string,
  config: PageListConfig,
  receive: (state: PageListState) => void,
) {
  const key = `${account}:${hostId}:${JSON.stringify(config)}`;
  let pool = pools.get(key);
  if (!pool) {
    const listeners = new Set<(state: PageListState) => void>();
    let state: PageListState = { status: "loading", items: [] };
    let active = true,
      running = false,
      queued = false,
      missedTick = false;
    let controller: AbortController | null = null;
    let delay: number | undefined;
    const publish = (next: PageListState) => {
      state = next;
      for (const listener of listeners) listener(next);
    };
    const refresh = async () => {
      if (!active) return;
      if (running) {
        queued = true;
        return;
      }
      running = true;
      controller = new AbortController();
      try {
        const result = await api<{ items: PageListItem[] }>("/api/page-lists/query", {
          method: "POST",
          body: JSON.stringify({ pageId: hostId, config }),
          signal: controller.signal,
        });
        if (active) publish({ status: "ok", items: result.items });
      } catch {
        if (active) publish({ status: "unavailable", items: [] });
      } finally {
        running = false;
        if (active && queued) {
          queued = false;
          void refresh();
        }
      }
    };
    const soon = () => {
      window.clearTimeout(delay);
      delay = window.setTimeout(() => void refresh(), EVENT_DELAY_MS);
    };
    const workspace = (event: Event) => {
      const change = (event as CustomEvent<WorkspaceEvent>).detail;
      if (
        change?.type === "pages-upserted" ||
        change?.type === "pages-removed" ||
        change?.type === "organization-invalidated" ||
        change?.type === "workspace-invalidated"
      )
        soon();
    };
    // A hidden or offline tab skips the periodic check and makes it up once visible.
    const tick = () => {
      if (document.visibilityState === "hidden" || !navigator.onLine) {
        missedTick = true;
        return;
      }
      void refresh();
    };
    const resume = () => {
      if (document.visibilityState === "hidden" || !navigator.onLine || !missedTick) return;
      missedTick = false;
      void refresh();
    };
    window.addEventListener("notes:workspace-event", workspace);
    window.addEventListener("online", resume);
    document.addEventListener("visibilitychange", resume);
    const timer = window.setInterval(tick, POLL_MS);
    const current: Pool = {
      subscribe(receiveState) {
        // Wrap each subscription so two blocks passing the same function stay distinct.
        const listener = (next: PageListState) => receiveState(next);
        listeners.add(listener);
        listener(state);
        if (state.status === "loading" && !running) void refresh();
        let subscribed = true;
        return () => {
          if (!subscribed) return;
          subscribed = false;
          listeners.delete(listener);
          if (listeners.size) return;
          active = false;
          controller?.abort();
          window.clearTimeout(delay);
          window.clearInterval(timer);
          window.removeEventListener("notes:workspace-event", workspace);
          window.removeEventListener("online", resume);
          document.removeEventListener("visibilitychange", resume);
          // A newer pool may already serve this key; never evict it.
          if (pools.get(key) === current) pools.delete(key);
        };
      },
    };
    pool = current;
    pools.set(key, pool);
  }
  return pool.subscribe(receive);
}
