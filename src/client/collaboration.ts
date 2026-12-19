import { IndexeddbPersistence } from "y-indexeddb";
import YProvider from "y-partyserver/provider";
import * as Y from "yjs";
import type {
  WorkspaceConnectKind,
  WorkspaceEvent,
  WorkspaceStreamHello,
  WorkspaceStreamPosition,
} from "../shared/types";
import { parseWorkspaceEvent, parseWorkspaceStreamHello, workspaceEventPosition } from "../shared/validation";
import { CollaborationDurability } from "./collaboration-durability";
import { connectionRetryDelay } from "./retry";
import { reportClientError } from "../browser/telemetry";
import {
  hasOfflineDocument,
  offlineDocumentKey,
  registerOfflineDocumentKey,
  registerOfflineDocumentKeyFromKey,
  withOfflineDocumentLock,
} from "./offline-catalog";

const EDITOR_CAPABILITIES =
  "native-tables-v1,tabs-v1,footnotes-v1,status-badges-v1,linked-table-views-v1,diagram-links-v1,mention-cards-v1,page-lists-v1";

export const OFFLINE_COPY_MISSING_MESSAGE = "This offline document copy is no longer on this device.";
const OFFLINE_STORAGE_TIMEOUT_MESSAGE = "Offline document storage did not finish loading.";
export class OfflineStorageTimeoutError extends Error {
  override name = "OfflineStorageTimeoutError";
  constructor() {
    super(OFFLINE_STORAGE_TIMEOUT_MESSAGE);
  }
}

export type CollaborationBundle = {
  doc: Y.Doc;
  indexeddb: IndexeddbPersistence;
  provider: YProvider;
  /**
   * Resolves after offline state loads and, unless destroyed, connection
   * startup begins. Rejects if offline storage fails while the bundle is
   * active; failures after destroy are suppressed.
   */
  ready: Promise<void>;
  /** Settles if an initially slow store finishes after the readiness deadline. */
  lateReady: Promise<void>;
  readonly hasUnsyncedChanges: boolean;
  suspend: () => void;
  resume: () => void;
  stop: () => void;
  destroy: () => void;
};

export type WorkspaceEventsBundle = {
  provider: YProvider;
  destroy: () => void;
};

export type NetworkCollaborationBundle = {
  doc: Y.Doc;
  provider: YProvider;
  ready: Promise<void>;
  readonly synced: boolean;
  readonly hasUnsyncedChanges: boolean;
  suspend: () => void;
  resume: () => Promise<void>;
  destroy: () => void;
};

function createDurabilityBarrier(
  provider: Pick<YProvider, "synced" | "sendMessage">,
  durability: CollaborationDurability,
  timerClampMs: number,
) {
  let timer: number | undefined;
  let deadline: number | undefined;
  const send = () => {
    if (timer !== undefined) window.clearTimeout(timer);
    timer = undefined;
    const generation = durability.barrierGeneration();
    if (generation === null) {
      deadline = undefined;
      return;
    }
    if (!provider.synced) {
      if (deadline !== undefined && deadline <= Date.now()) deadline = undefined;
      return;
    }
    deadline = undefined;
    provider.sendMessage(JSON.stringify({ type: "document-update-barrier", generation }));
  };
  return {
    send,
    schedule() {
      const now = Date.now();
      if (deadline !== undefined && deadline <= now && !provider.synced) deadline = undefined;
      deadline ??= now + 5_000;
      if (timer !== undefined) window.clearTimeout(timer);
      timer = window.setTimeout(send, Math.max(0, Math.min(timerClampMs, deadline - now)));
    },
    destroy() {
      if (timer !== undefined) window.clearTimeout(timer);
    },
  };
}

/**
 * Development builds keep weak references to every collaborative page document
 * so browser tests can check that closed pages are garbage collected.
 */
function trackPageDocument(doc: Y.Doc) {
  if (!import.meta.env.DEV) return;
  const host = window as Window & { noteflarePageDocuments?: Array<WeakRef<Y.Doc>> };
  (host.noteflarePageDocuments ??= []).push(new WeakRef(doc));
}

export function createCollaboration(
  workspaceId: string,
  pageId: string,
  epoch: number,
  onStatus: (status: "offline" | "connecting" | "connected") => void,
  userId: string,
  beforeConnect?: () => Promise<boolean>,
): CollaborationBundle {
  const doc = new Y.Doc();
  trackPageDocument(doc);
  const key = offlineDocumentKey(userId, workspaceId, pageId, epoch);
  registerOfflineDocumentKey(userId, workspaceId, key);
  const indexeddb = new IndexeddbPersistence(key, doc);
  const provider = new YProvider(window.location.host, `${pageId}~${epoch}`, doc, {
    party: "document",
    params: { editorCapabilities: EDITOR_CAPABILITIES },
    connect: false,
  });
  let hiddenTimer: number | undefined;
  let connectionTimer: number | undefined;
  let connectionAttempt = 0;
  let connecting = false;
  let destroyed = false;
  let suspended = false;
  let connectionGeneration = 0;
  let closed = false;
  let indexeddbSynced = false;
  const durability = new CollaborationDurability();
  const barrier = createDurabilityBarrier(provider, durability, 1_000);
  const reconnectWebSocket = provider["_reconnectWS"].bind(provider);
  const connect = (socketOnly = false) => {
    if (destroyed || suspended) return;
    const generation = connectionGeneration;
    if (provider.wsconnected && provider.shouldConnect) {
      onStatus("connected");
      return;
    }
    if (connecting || (provider.wsconnecting && provider.shouldConnect)) return;
    connecting = true;
    if (connectionTimer !== undefined) window.clearTimeout(connectionTimer);
    connectionTimer = undefined;
    onStatus("connecting");
    void (async () => {
      try {
        if (beforeConnect && !(await beforeConnect())) {
          if (destroyed || suspended || generation !== connectionGeneration) return;
          provider.disconnect();
          onStatus("offline");
          return;
        }
        if (destroyed || suspended || generation !== connectionGeneration) return;
        if (socketOnly && provider.shouldConnect) {
          if (!provider.bcconnected) provider.connectBc();
          await reconnectWebSocket();
        } else await provider.connect();
        if (destroyed || suspended || generation !== connectionGeneration) {
          provider.disconnect();
          return;
        }
        connectionAttempt = 0;
      } catch (error) {
        if (destroyed || suspended || generation !== connectionGeneration) return;
        onStatus("offline");
        console.error("Failed to connect document collaboration", error);
        void reportClientError("client.realtime_connection_failed", error);
        if (document.visibilityState !== "hidden") {
          connectionTimer = window.setTimeout(connect, connectionRetryDelay(connectionAttempt++));
        }
      } finally {
        connecting = false;
        if (!destroyed && !suspended && generation !== connectionGeneration) connect();
      }
    })();
  };
  // The provider reconnects internally after a socket closes. Route that
  // path through the same access check as an explicit connection attempt.
  provider["_reconnectWS"] = async () => {
    connect(true);
  };

  const handleStatus = ({ status }: { status: "connecting" | "connected" | "disconnected" }) => {
    onStatus(status === "disconnected" ? "offline" : status);
  };
  provider.on("status", handleStatus);
  const handleSync = (synced: boolean) => {
    if (synced) barrier.send();
  };
  const handleCustomMessage = (message: string) => {
    try {
      const value = JSON.parse(message) as { type?: unknown; generation?: unknown };
      if (value.type !== "document-update-ack" || !Number.isInteger(value.generation)) return;
      durability.acknowledge(Number(value.generation));
    } catch {
      // Ignore custom messages from future server versions.
    }
  };
  provider.on("sync", handleSync);
  provider.on("custom-message", handleCustomMessage);
  doc.on("update", (_update: Uint8Array, origin: unknown) => {
    if (origin === provider || origin === indexeddb) return;
    durability.markChanged();
    barrier.schedule();
  });
  const synced = indexeddb.whenSynced.then(() => {
    if (!destroyed) {
      // Until the server sync completes, conservatively treat a persisted copy
      // as recoverable offline work. An epoch rejection happens before sync.
      if (Y.encodeStateVector(doc).byteLength > 1) durability.markChanged();
      indexeddbSynced = true;
      connect();
    }
  });
  void synced.catch(() => undefined);
  const lateReady = indexeddb["_db"].then(() => synced);
  void lateReady.catch(() => undefined);
  const readyAbort = new AbortController();
  const ready = waitForOfflinePersistence(indexeddb, readyAbort.signal)
    .then(() => synced)
    .catch((error) => {
      if (destroyed) return;
      if (error instanceof OfflineStorageTimeoutError) {
        console.warn("Offline document storage is still loading", error);
        void reportClientError("client.offline_storage_slow", error);
        onStatus("offline");
        throw error;
      }
      console.error("Failed to load offline document state", error);
      void reportClientError("client.offline_storage_failed", error);
      onStatus("offline");
      throw error;
    });

  const visibility = () => {
    if (destroyed || suspended) return;
    if (document.visibilityState === "hidden") {
      if (connectionTimer !== undefined) window.clearTimeout(connectionTimer);
      connectionTimer = undefined;
      barrier.send();
      hiddenTimer = window.setTimeout(() => {
        hiddenTimer = undefined;
        provider.disconnect();
      }, 30_000);
    } else {
      if (hiddenTimer !== undefined) window.clearTimeout(hiddenTimer);
      hiddenTimer = undefined;
      if (indexeddbSynced) connect();
    }
  };
  document.addEventListener("visibilitychange", visibility);

  const stop = () => {
    if (destroyed) return;
    destroyed = true;
    readyAbort.abort();
    if (hiddenTimer !== undefined) window.clearTimeout(hiddenTimer);
    barrier.destroy();
    if (connectionTimer !== undefined) window.clearTimeout(connectionTimer);
    document.removeEventListener("visibilitychange", visibility);
    provider.off("status", handleStatus);
    provider.off("sync", handleSync);
    provider.off("custom-message", handleCustomMessage);
    provider.awareness.setLocalState(null);
    provider.destroy();
  };

  return {
    doc,
    indexeddb,
    provider,
    ready,
    lateReady,
    suspend() {
      suspended = true;
      connectionGeneration++;
      if (connectionTimer !== undefined) window.clearTimeout(connectionTimer);
      if (hiddenTimer !== undefined) window.clearTimeout(hiddenTimer);
      connectionTimer = hiddenTimer = undefined;
      provider.disconnect();
      onStatus("offline");
    },
    resume() {
      if (destroyed) return;
      suspended = false;
      if (indexeddbSynced) connect();
    },
    get hasUnsyncedChanges() {
      return durability.hasUnsyncedChanges;
    },
    stop,
    destroy() {
      stop();
      if (closed) return;
      closed = true;
      // lib0's version-change listener retains the persistence through its
      // database-open closure. The connection is closing even if IDB is blocked.
      if (indexeddb.db) indexeddb.db.onversionchange = null;
      void indexeddb.destroy().catch((error) => {
        console.error("Failed to close offline document storage", error);
        void reportClientError("client.offline_storage_failed", error);
      });
      doc.destroy();
    },
  };
}

/** A reconnecting Yjs room with no browser persistence. Used by diagrams, which
 * deliberately become read-only whenever the authoritative server is absent. */
export function createNetworkCollaboration(
  pageId: string,
  epoch: number,
  onStatus: (status: "offline" | "connecting" | "connected") => void,
  readOnly = false,
  liveSession?: string,
): NetworkCollaborationBundle {
  const doc = new Y.Doc();
  const provider = new YProvider(window.location.host, `${pageId}~${epoch}`, doc, {
    party: "document",
    connect: false,
    disableBc: Boolean(liveSession),
    params: {
      ...(readOnly ? { mode: "read" } : {}),
      ...(liveSession ? { live: liveSession } : {}),
      editorCapabilities: EDITOR_CAPABILITIES,
    },
  });
  const durability = new CollaborationDurability();
  let destroyed = false;
  let suspended = false;
  let synced = false;
  let readyResolved = false;
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  let hiddenTimer: number | undefined;
  let retryTimer: number | undefined;
  let retryAttempt = 0;
  const barrier = createDurabilityBarrier(provider, durability, 500);

  const connect = () => {
    if (destroyed || suspended) return;
    if (retryTimer !== undefined) window.clearTimeout(retryTimer);
    retryTimer = undefined;
    onStatus("connecting");
    void provider.connect().then(
      () => {
        retryAttempt = 0;
      },
      (error) => {
        if (destroyed || suspended) return;
        onStatus("offline");
        console.error("Failed to connect diagram collaboration", error);
        void reportClientError("client.realtime_connection_failed", error);
        if (document.visibilityState !== "hidden") {
          retryTimer = window.setTimeout(connect, connectionRetryDelay(retryAttempt++));
        }
      },
    );
  };

  const handleStatus = ({ status }: { status: "connecting" | "connected" | "disconnected" }) => {
    if (status === "disconnected") {
      synced = false;
      if (!destroyed && !suspended && document.visibilityState !== "hidden" && retryTimer === undefined) {
        retryTimer = window.setTimeout(connect, connectionRetryDelay(retryAttempt++));
      }
    } else if (retryTimer !== undefined) {
      window.clearTimeout(retryTimer);
      retryTimer = undefined;
    }
    onStatus(status === "disconnected" ? "offline" : status === "connected" && !synced ? "connecting" : status);
  };
  const handleSync = (next: boolean) => {
    synced = next;
    if (next) {
      onStatus("connected");
      barrier.send();
      if (!readyResolved) {
        readyResolved = true;
        resolveReady();
      }
    } else onStatus("connecting");
  };
  const handleCustomMessage = (message: string) => {
    try {
      const value = JSON.parse(message) as { type?: unknown; generation?: unknown };
      if (value.type === "document-update-ack" && Number.isInteger(value.generation)) {
        durability.acknowledge(Number(value.generation));
      }
    } catch {
      // Ignore custom messages from future server versions.
    }
  };
  const handleUpdate = (_update: Uint8Array, origin: unknown) => {
    if (readOnly || origin === provider) return;
    durability.markChanged();
    barrier.schedule();
  };
  const visibility = () => {
    if (destroyed || suspended) return;
    if (document.visibilityState === "hidden") {
      barrier.send();
      hiddenTimer = window.setTimeout(() => {
        hiddenTimer = undefined;
        synced = false;
        provider.disconnect();
      }, 30_000);
    } else {
      if (hiddenTimer !== undefined) window.clearTimeout(hiddenTimer);
      hiddenTimer = undefined;
      connect();
    }
  };

  provider.on("status", handleStatus);
  provider.on("sync", handleSync);
  provider.on("custom-message", handleCustomMessage);
  doc.on("update", handleUpdate);
  document.addEventListener("visibilitychange", visibility);
  connect();

  return {
    doc,
    provider,
    ready,
    suspend() {
      suspended = true;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      retryTimer = undefined;
      if (hiddenTimer !== undefined) window.clearTimeout(hiddenTimer);
      hiddenTimer = undefined;
      provider.disconnect();
    },
    async resume() {
      if (destroyed) return;
      suspended = false;
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      retryTimer = undefined;
      onStatus("connecting");
      await provider.connect();
    },
    get synced() {
      return synced;
    },
    get hasUnsyncedChanges() {
      return durability.hasUnsyncedChanges;
    },
    destroy() {
      destroyed = true;
      if (hiddenTimer !== undefined) window.clearTimeout(hiddenTimer);
      barrier.destroy();
      if (retryTimer !== undefined) window.clearTimeout(retryTimer);
      document.removeEventListener("visibilitychange", visibility);
      provider.off("status", handleStatus);
      provider.off("sync", handleSync);
      provider.off("custom-message", handleCustomMessage);
      doc.off("update", handleUpdate);
      provider.awareness.setLocalState(null);
      provider.destroy();
      doc.destroy();
    },
  };
}

export async function loadOfflineCopy(key: string) {
  registerOfflineDocumentKeyFromKey(key);
  return withOfflineDocumentLock(key, async () => {
    registerOfflineDocumentKeyFromKey(key);
    if (!(await hasOfflineDocument(key))) throw new Error(OFFLINE_COPY_MISSING_MESSAGE);
    const doc = new Y.Doc();
    const persistence = new IndexeddbPersistence(key, doc);
    let loaded = false;
    try {
      await waitForOfflinePersistence(persistence);
      loaded = true;
      return doc;
    } finally {
      const closing = persistence.destroy().catch(() => undefined);
      if (loaded) await closing;
      if (!loaded) doc.destroy();
    }
  });
}

export async function waitForOfflinePersistence(persistence: IndexeddbPersistence, signal?: AbortSignal) {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let rejectAbort: ((reason: unknown) => void) | undefined;
  const abort = () => rejectAbort?.(new DOMException("Offline storage load canceled.", "AbortError"));
  try {
    await Promise.race([
      persistence["_db"].then(() => persistence.whenSynced),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new OfflineStorageTimeoutError()), 30_000);
      }),
      ...(signal
        ? [
            new Promise<never>((_, reject) => {
              rejectAbort = reject;
              signal.addEventListener("abort", abort, { once: true });
              if (signal.aborted) abort();
            }),
          ]
        : []),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

/** How long a connection waits for the server's stream hello before reloading everything. */
const WORKSPACE_HELLO_TIMEOUT_MS = 10_000;
/**
 * Event delivery from Workers and Durable Objects is fire-and-forget, so a
 * broadcast that never reaches the stream cannot advance it. Reconnecting does
 * a full reload at least this often, as it did on every reconnect before
 * streams existed.
 */
const WORKSPACE_AUTHORITATIVE_RELOAD_MS = 15 * 60_000;
/**
 * Grant renewals reconnect within seconds. A longer outage (offline, or the
 * Worker or Durable Object unavailable) may have dropped broadcasts before they
 * were numbered, so it always catches up.
 */
const WORKSPACE_OUTAGE_MS = 15_000;

/**
 * Subscribe to workspace events.
 *
 * `onConnected` reports what each connection must reload once the server's
 * position is known. It also reports `catch-up` mid-connection when a skipped
 * position shows that this connection missed an event.
 */
export function createWorkspaceEvents(
  workspaceId: string,
  onEvent: (event: WorkspaceEvent) => void,
  onConnected: (kind: WorkspaceConnectKind) => void,
): WorkspaceEventsBundle {
  const doc = new Y.Doc();
  const provider = new YProvider(window.location.host, workspaceId, doc, {
    party: "workspace-events",
  });
  let stream: WorkspaceStreamHello | null = null;
  let previouslyConnected = false;
  let authoritativeAt = 0;
  let disconnectedAt: number | null = null;
  let socketAttempt = 0;
  let awaitingHello = false;
  let helloTimer: ReturnType<typeof setTimeout> | undefined;

  const stopWaiting = () => {
    awaitingHello = false;
    clearTimeout(helloTimer);
    helloTimer = undefined;
  };
  const report = (kind: WorkspaceConnectKind) => {
    stopWaiting();
    if (kind !== "current") authoritativeAt = Date.now();
    previouslyConnected = true;
    onConnected(kind);
  };
  const legacy = () => {
    stream = null;
    disconnectedAt = null;
    report(previouslyConnected ? "catch-up" : "legacy");
  };
  const advance = ({ scope, seq }: WorkspaceStreamPosition) => {
    if (!stream || awaitingHello || disconnectedAt !== null || seq <= stream[scope]) return false;
    const missed = seq > stream[scope] + 1;
    stream[scope] = seq;
    return missed;
  };
  const hello = (position: WorkspaceStreamHello) => {
    const now = Date.now();
    const kind: WorkspaceConnectKind = !previouslyConnected
      ? "initial"
      : stream?.streamId === position.streamId &&
          stream.publicSeq === position.publicSeq &&
          stream.privateSeq === position.privateSeq &&
          (disconnectedAt === null || now - disconnectedAt < WORKSPACE_OUTAGE_MS) &&
          now - authoritativeAt < WORKSPACE_AUTHORITATIVE_RELOAD_MS
        ? "current"
        : "catch-up";
    stream = position;
    disconnectedAt = null;
    report(kind);
  };
  const customMessage = (message: string) => {
    let value: unknown;
    try {
      value = JSON.parse(message);
    } catch {
      return;
    }
    const position = parseWorkspaceStreamHello(value);
    if (position) {
      if (awaitingHello) hello(position);
      return;
    }
    const event = parseWorkspaceEvent(value);
    if (event) onEvent(event);
    const stamp = workspaceEventPosition(value);
    if (stamp && advance(stamp)) {
      // The authoritative event already requests the same refresh.
      if (event?.type === "workspace-invalidated") authoritativeAt = Date.now();
      else report("catch-up");
    }
  };
  const status = ({ status: next }: { status: string }) => {
    if (next === "disconnected") {
      disconnectedAt ??= Date.now();
      stopWaiting();
      return;
    }
    if (next !== "connected") return;
    stopWaiting();
    const attempt = ++socketAttempt;
    awaitingHello = true;
    helloTimer = setTimeout(() => {
      if (awaitingHello && socketAttempt === attempt) legacy();
    }, WORKSPACE_HELLO_TIMEOUT_MS);
  };
  const sync = (synced: boolean) => {
    // The server sends its hello before its sync reply.
    if (synced && awaitingHello) legacy();
  };
  provider.on("custom-message", customMessage);
  provider.on("status", status);
  provider.on("sync", sync);
  return {
    provider,
    destroy() {
      stopWaiting();
      provider.off("custom-message", customMessage);
      provider.off("status", status);
      provider.off("sync", sync);
      provider.awareness.setLocalState(null);
      provider.destroy();
      doc.destroy();
    },
  };
}

export function userColor(id: string): string {
  const palette = ["#2563eb", "#7c3aed", "#db2777", "#dc2626", "#d97706", "#059669", "#0891b2"];
  let hash = 0;
  for (const char of id) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return palette[Math.abs(hash) % palette.length]!;
}
