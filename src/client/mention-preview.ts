import { useCallback, useLayoutEffect, useRef, useSyncExternalStore } from "react";
import type { PagePreview } from "../shared/types";
import { ID_PATTERN } from "../shared/validation";
import { api } from "./api";
import {
  realtimeAccessAccount,
  subscribeRealtimeAccess,
  useRealtimeAccessAccount,
  type RealtimeAccessAccount,
} from "./realtime-access-status";

type PreviewState = { status: "loading" | "unavailable"; preview: null } | { status: "ready"; preview: PagePreview };
type Entry = {
  state: PreviewState;
  listeners: Map<() => void, { readonly current: boolean }>;
  request: AbortController | null;
  needsLoad: boolean;
  idleSince: number | null;
};

const loading: PreviewState = { status: "loading", preview: null };
const unavailable: PreviewState = { status: "unavailable", preview: null };
const maxRequests = 4;
const requestTimeoutMs = 15_000;
const idleLifetimeMs = 30_000;
const maxIdleEntries = 64;
const entries = new Map<string, Entry>();
let session = realtimeAccessAccount();
let activeRequests = 0;

function publish(entry: Entry, state: PreviewState) {
  entry.state = state;
  for (const notify of entry.listeners.keys()) notify();
}

async function load(account: RealtimeAccessAccount, pageId: string, entry: Entry) {
  const request = new AbortController();
  entry.request = request;
  entry.needsLoad = false;
  activeRequests++;
  const current = () =>
    !entry.needsLoad && !request.signal.aborted && account === realtimeAccessAccount() && entries.get(pageId) === entry;
  if (entry.state === unavailable) publish(entry, loading);
  try {
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(requestTimeoutMs)]);
    const result = await api<{ preview: PagePreview }>("/api/pages/" + encodeURIComponent(pageId) + "/preview", {
      cache: "no-store",
      signal,
    });
    if (current()) publish(entry, signal.aborted ? unavailable : { status: "ready", preview: result.preview });
  } catch {
    if (current()) publish(entry, unavailable);
  } finally {
    entry.request = null;
    activeRequests--;
    pump();
  }
}

function pump() {
  const account = session;
  if (!account) return;
  if (!navigator.onLine) {
    for (const entry of entries.values()) if (entry.state === loading) publish(entry, unavailable);
    return;
  }
  // Interactive demand takes the next slot without interrupting requests already in flight.
  for (const interactive of [true, false]) {
    for (const [pageId, entry] of entries) {
      if (activeRequests >= maxRequests) return;
      if (entry.request || !entry.needsLoad || !entry.listeners.size) continue;
      if (interactive && ![...entry.listeners.values()].some((intent) => intent.current)) continue;
      void load(account, pageId, entry);
    }
  }
}

function expired(entry: Entry) {
  return entry.idleSince !== null && Date.now() - entry.idleSince >= idleLifetimeMs;
}

function pruneIdle() {
  const retained = [];
  for (const [pageId, entry] of entries) {
    if (expired(entry)) entries.delete(pageId);
    else if (entry.idleSince !== null) retained.push({ pageId, idleSince: entry.idleSince });
  }
  if (retained.length <= maxIdleEntries) return;
  retained.sort((a, b) => a.idleSince - b.idleSince);
  for (const { pageId } of retained.slice(0, retained.length - maxIdleEntries)) entries.delete(pageId);
}

subscribeRealtimeAccess(() => {
  const account = realtimeAccessAccount();
  if (account === session) return;
  session = account;
  const previous = [...entries.values()];
  entries.clear();
  for (const entry of previous) {
    entry.request?.abort();
    publish(entry, unavailable);
  }
});

function invalidate(pageId: string, clear: boolean) {
  const entry = entries.get(pageId);
  if (!entry) return;
  if (!entry.listeners.size) {
    entries.delete(pageId);
    return;
  }
  entry.needsLoad = true;
  if (clear) {
    entry.request?.abort();
    publish(entry, navigator.onLine ? loading : unavailable);
  }
}

export function invalidatePagePreview(pageId: string) {
  invalidate(pageId, false);
  pump();
}

export function clearPagePreview(pageId: string) {
  invalidate(pageId, true);
  pump();
}

function revalidateAll(clear: boolean) {
  for (const pageId of entries.keys()) invalidate(pageId, clear);
  pump();
}

export function invalidateAllPagePreviews() {
  revalidateAll(true);
}

if (typeof window !== "undefined") {
  window.addEventListener("online", () => revalidateAll(false));
  window.addEventListener("offline", pump);
}

function subscribe(
  account: RealtimeAccessAccount,
  pageId: string,
  notify: () => void,
  intent: { readonly current: boolean },
) {
  if (account !== session) return () => {};
  pruneIdle();
  let entry = entries.get(pageId);
  if (!entry) {
    entry = { listeners: new Map(), state: loading, request: null, needsLoad: true, idleSince: null };
    entries.set(pageId, entry);
  }
  const subscribed = entry;
  entry.idleSince = null;
  subscribed.listeners.set(notify, intent);
  pump();
  return () => {
    subscribed.listeners.delete(notify);
    if (subscribed.listeners.size || entries.get(pageId) !== subscribed) return;
    if (subscribed.state.status === "ready" && !subscribed.needsLoad && !subscribed.request) {
      subscribed.idleSince = Date.now();
      pruneIdle();
    } else {
      entries.delete(pageId);
      subscribed.request?.abort();
    }
  };
}

export function useMentionPreview(pageId: string, enabled: boolean, interactive: boolean) {
  const account = useRealtimeAccessAccount();
  const eligible = enabled && ID_PATTERN.test(pageId);
  const intent = useRef(interactive);
  useLayoutEffect(() => {
    intent.current = interactive;
    if (interactive) pump();
  }, [interactive]);
  const listen = useCallback(
    (notify: () => void) => (account && eligible ? subscribe(account, pageId, notify, intent) : () => {}),
    [account, eligible, pageId],
  );
  const snapshot = useCallback(() => {
    if (!eligible || !account || account !== session) return unavailable;
    const entry = entries.get(pageId);
    return entry && !expired(entry) ? entry.state : loading;
  }, [account, eligible, pageId]);
  const state = useSyncExternalStore(listen, snapshot, () => unavailable);
  const retry = () => {
    if (account === session && entries.get(pageId)?.state === unavailable) invalidatePagePreview(pageId);
  };
  return { ...state, retry };
}
