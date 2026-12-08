import { useCallback, useSyncExternalStore } from "react";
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
  listeners: Set<() => void>;
  request: AbortController | null;
};

const loading: PreviewState = { status: "loading", preview: null };
const unavailable: PreviewState = { status: "unavailable", preview: null };
const maxRequests = 4;
const requestTimeoutMs = 15_000;
const entries = new Map<string, Entry>();
let session = realtimeAccessAccount();
let activeRequests = 0;

function publish(entry: Entry, state: PreviewState) {
  entry.state = state;
  for (const notify of entry.listeners) notify();
}

async function load(account: RealtimeAccessAccount, pageId: string, entry: Entry) {
  const request = new AbortController();
  entry.request = request;
  activeRequests++;
  const current = () => !request.signal.aborted && account === realtimeAccessAccount() && entries.get(pageId) === entry;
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
  if (!account || !navigator.onLine) return;
  // The active subscriptions provide demand. Only starting a fetch creates work.
  for (const [pageId, entry] of entries) {
    if (activeRequests >= maxRequests) break;
    if (entry.state === loading && !entry.request) void load(account, pageId, entry);
  }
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

function invalidate(entry: Entry) {
  entry.request?.abort();
  publish(entry, loading);
}

export function invalidatePagePreview(pageId: string) {
  const entry = entries.get(pageId);
  if (!entry) return;
  invalidate(entry);
  pump();
}

export function invalidateAllPagePreviews() {
  for (const entry of entries.values()) invalidate(entry);
  pump();
}

if (typeof window !== "undefined") window.addEventListener("online", invalidateAllPagePreviews);

function subscribe(account: RealtimeAccessAccount, pageId: string, notify: () => void) {
  if (account !== session) return () => {};
  let entry = entries.get(pageId);
  if (!entry) {
    entry = { listeners: new Set(), state: loading, request: null };
    entries.set(pageId, entry);
  }
  const subscribed = entry;
  subscribed.listeners.add(notify);
  pump();
  return () => {
    subscribed.listeners.delete(notify);
    if (subscribed.listeners.size || entries.get(pageId) !== subscribed) return;
    entries.delete(pageId);
    subscribed.request?.abort();
  };
}

export function useMentionPreview(pageId: string, enabled: boolean) {
  const account = useRealtimeAccessAccount();
  const eligible = enabled && ID_PATTERN.test(pageId);
  const listen = useCallback(
    (notify: () => void) => (account && eligible ? subscribe(account, pageId, notify) : () => {}),
    [account, eligible, pageId],
  );
  const snapshot = useCallback(
    () => (eligible && account && account === session ? (entries.get(pageId)?.state ?? loading) : unavailable),
    [account, eligible, pageId],
  );
  const state = useSyncExternalStore(listen, snapshot, () => unavailable);
  const retry = () => {
    if (account === session && entries.get(pageId)?.state === unavailable) invalidatePagePreview(pageId);
  };
  return { ...state, retry };
}
