// @vitest-environment jsdom
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { tableConnection, type TableSocketVerification } from "./table-connection";
import type { TableQueryResult } from "../shared/table-protocol";
class Socket extends EventTarget {
  static OPEN = 1;
  static all: Socket[] = [];
  readyState = 1;
  send = vi.fn();
  constructor() {
    super();
    Socket.all.push(this);
  }
  close() {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
  }
  ready(remaining = 300_000, renewal: number | null = remaining - 30_000, generation = 1) {
    this.dispatchEvent(
      new MessageEvent("message", {
        data: JSON.stringify({
          type: "table-ready",
          generation,
          authorizationRemainingMs: remaining,
          renewalDelayMs: renewal,
        }),
      }),
    );
  }
  closed(code: number) {
    this.readyState = 3;
    this.dispatchEvent(new CloseEvent("close", { code }));
  }
}
let stop: ReturnType<typeof tableConnection>;
let query: ReturnType<typeof vi.fn<() => Promise<TableSocketVerification>>>;
let ready: ReturnType<typeof vi.fn<(value: boolean) => void>>;
const value = { generation: 1, revision: 1, canEdit: true } as TableQueryResult;
const result = { state: "complete", value } as const;
beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, "random").mockReturnValue(1);
  Socket.all = [];
  vi.stubGlobal("WebSocket", Socket);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  query = vi.fn(async () => result);
  ready = vi.fn();
  stop = tableConnection({ url: "ws://example.test/table", query, ready });
});
afterEach(() => {
  stop();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});
const settle = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
describe("table grant handover", () => {
  it("keeps the current grant editable through repeated verified replacements and ignores old closes", async () => {
    Socket.all[0]!.ready();
    await settle();
    for (let iteration = 0; iteration < 3; iteration++) {
      const previous = Socket.all.at(-1)!;
      ready.mockClear();
      await vi.advanceTimersByTimeAsync(270_000);
      expect(Socket.all).toHaveLength(iteration + 2);
      expect(stop.authorized()).toBe(true);
      expect(ready).not.toHaveBeenCalledWith(false);
      const candidate = Socket.all.at(-1)!;
      candidate.ready();
      await settle();
      expect(previous.readyState).toBe(3);
      expect(candidate.readyState).toBe(1);
      expect(stop.authorized()).toBe(true);
      expect(ready).not.toHaveBeenCalledWith(false);
    }
    expect(query).toHaveBeenCalledTimes(4);
  });
  it("waits for matching fresh query generation before promoting a replacement", async () => {
    Socket.all[0]!.ready();
    await settle();
    await vi.advanceTimersByTimeAsync(270_000);
    query.mockResolvedValueOnce({ state: "complete", value: { ...value, generation: 2 } } as const);
    Socket.all[1]!.ready();
    await settle();
    expect(Socket.all[0]!.readyState).toBe(1);
    expect(Socket.all[1]!.readyState).toBe(3);
    expect(stop.authorized()).toBe(true);
    await vi.advanceTimersByTimeAsync(1999);
    expect(Socket.all).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(Socket.all).toHaveLength(3);
  });
  it("does not proactively replace session-capped grants and reconnects immediately at expiry", async () => {
    Socket.all[0]!.ready(60_000, null);
    await settle();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(Socket.all).toHaveLength(1);
    expect(stop.authorized()).toBe(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(Socket.all).toHaveLength(2);
    expect(stop.authorized()).toBe(false);
    expect(ready).toHaveBeenLastCalledWith(false);
  });
  it("rejects late replacement results after fencing both connections", async () => {
    Socket.all[0]!.ready();
    await settle();
    await vi.advanceTimersByTimeAsync(270_000);
    let release!: (value: TableSocketVerification) => void;
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    Socket.all[1]!.ready();
    await settle();
    Socket.all[0]!.closed(4403);
    expect(Socket.all[1]!.readyState).toBe(3);
    expect(stop.authorized()).toBe(false);
    release(result);
    await settle();
    expect(stop.authorized()).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    Socket.all[2]!.ready();
    await settle();
    expect(stop.authorized()).toBe(true);
  });
  it("pauses replacement while hidden/offline and verifies again on return", async () => {
    Socket.all[0]!.ready();
    await settle();
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(280_000);
    expect(Socket.all).toHaveLength(1);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    window.dispatchEvent(new Event("offline"));
    expect(stop.authorized()).toBe(false);
    vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(query).toHaveBeenCalledTimes(2);
    expect(Socket.all).toHaveLength(2);
  });
  it("retirement ignores pending authorization, sockets and timers", async () => {
    let release!: (value: TableSocketVerification) => void;
    query.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    Socket.all[0]!.ready();
    await settle();
    stop();
    ready.mockClear();
    release(result);
    await settle();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(ready).not.toHaveBeenCalled();
    expect(Socket.all).toHaveLength(1);
    expect(stop.authorized()).toBe(false);
  });
  it("legacy ready messages use bounded ordinary reconnect without proactive renewal", async () => {
    Socket.all[0]!.dispatchEvent(new MessageEvent("message", { data: '{"type":"table-ready"}' }));
    await settle();
    await vi.advanceTimersByTimeAsync(270_000);
    expect(Socket.all).toHaveLength(1);
    Socket.all[0]!.closed(4401);
    await vi.advanceTimersByTimeAsync(0);
    expect(Socket.all).toHaveLength(2);
  });
});

it("jitters fenced reconnects and does not bypass the pending delay on visibility changes", async () => {
  vi.spyOn(Math, "random").mockReturnValue(0);
  Socket.all[0]!.ready();
  await settle();
  Socket.all[0]!.closed(4403);
  expect(stop.authorized()).toBe(false);
  expect(Socket.all).toHaveLength(1);
  document.dispatchEvent(new Event("visibilitychange"));
  await vi.advanceTimersByTimeAsync(999);
  expect(Socket.all).toHaveLength(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.all).toHaveLength(2);
  Socket.all[1]!.closed(4403);
  await vi.advanceTimersByTimeAsync(1999);
  expect(Socket.all).toHaveLength(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.all).toHaveLength(3);
});

it.each(["{", "null", "42"])("ignores malformed socket input %s without verifying it", async (data) => {
  Socket.all[0]!.dispatchEvent(new MessageEvent("message", { data }));
  await settle();
  expect(query).not.toHaveBeenCalled();
  expect(stop.authorized()).toBe(false);
});

it("verifies an older ready frame without trusting malformed grant fields", async () => {
  query.mockResolvedValueOnce({ state: "pending" });
  Socket.all[0]!.dispatchEvent(
    new MessageEvent("message", {
      data: '{"type":"table-ready","generation":"1","authorizationRemainingMs":1000}',
    }),
  );
  await settle();
  expect(query).toHaveBeenCalledOnce();
  expect(stop.authorized()).toBe(false);
});

it("records verified generation independently of hidden readiness and never from a failed query", async () => {
  stop();
  const verified = vi.fn();
  let release!: (value: TableSocketVerification) => void;
  query.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  stop = tableConnection({ url: "ws://example.test/table", query, ready, verified });
  Socket.all.at(-1)!.ready();
  vi.spyOn(document, "hidden", "get").mockReturnValue(true);
  release(result);
  await settle();
  expect(verified).toHaveBeenCalledExactlyOnceWith(1);
  expect(ready).toHaveBeenLastCalledWith(false);
  vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  query.mockResolvedValueOnce({ state: "failure" });
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(verified).toHaveBeenCalledTimes(1);
  expect(stop.authorized()).toBe(true);
  expect(ready).toHaveBeenLastCalledWith(false);
});

it("routes table changes through invalidation while heartbeat verification remains joinable", async () => {
  stop();
  const invalidate = vi.fn();
  stop = tableConnection({ url: "ws://example.test/table", query, ready, invalidate });
  const socket = Socket.all.at(-1)!;
  socket.ready();
  await settle();
  expect(query).toHaveBeenCalledTimes(1);
  socket.dispatchEvent(new MessageEvent("message", { data: '{"type":"table-changed"}' }));
  expect(invalidate).toHaveBeenCalledOnce();
  expect(query).toHaveBeenCalledTimes(1);
  socket.ready();
  await settle();
  expect(query).toHaveBeenCalledTimes(2);
  expect(stop.authorized()).toBe(true);
});

it("validates the invalidation result against its socket generation without another query", async () => {
  stop();
  const invalidate = vi.fn(async () => ({ state: "complete", value: { ...value, generation: 2 } }) as const);
  stop = tableConnection({ url: "ws://example.test/table", query, ready, invalidate });
  const socket = Socket.all.at(-1)!;
  socket.ready();
  await settle();
  socket.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify({ type: "table-changed", generation: 1, revision: 4 }) }),
  );
  await settle();
  expect(invalidate).toHaveBeenCalledWith({ generation: 1, revision: 4 });
  expect(query).toHaveBeenCalledOnce();
  expect(socket.readyState).toBe(3);
  expect(stop.authorized()).toBe(false);
});
it("keeps a live grant through pending freshness without extending its deadline", async () => {
  stop();
  const invalidate = vi.fn(async () => ({ state: "pending" as const }));
  stop = tableConnection({ url: "ws://example.test/table", query, ready, invalidate });
  const socket = Socket.all.at(-1)!;
  socket.ready(1000, null);
  await settle();
  socket.dispatchEvent(
    new MessageEvent("message", { data: JSON.stringify({ type: "table-changed", generation: 1, revision: 4 }) }),
  );
  await settle();
  expect(stop.authorized()).toBe(true);
  await vi.advanceTimersByTimeAsync(1000);
  expect(stop.authorized()).toBe(false);
  expect(socket.readyState).toBe(3);
});

it.each([false, true])(
  "pauses pending freshness while hidden and resumes the existing slot; candidate %s",
  async (candidate) => {
    stop();
    let hidden = false;
    vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
    query.mockResolvedValue(candidate ? { state: "pending" } : result);
    const invalidate = vi.fn(async () => ({ state: "pending" as const }));
    stop = tableConnection({ url: "ws://example.test/table", query, ready, invalidate });
    const socket = Socket.all.at(-1)!;
    socket.ready(6000, null);
    await settle();
    if (!candidate) {
      socket.dispatchEvent(
        new MessageEvent("message", { data: JSON.stringify({ type: "table-changed", revision: 3 }) }),
      );
      await settle();
    }
    const before = query.mock.calls.length;
    hidden = true;
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.advanceTimersByTimeAsync(2000);
    expect(query).toHaveBeenCalledTimes(before);
    expect(socket.readyState).toBe(1);
    query.mockResolvedValue(result);
    hidden = false;
    document.dispatchEvent(new Event("visibilitychange"));
    await settle();
    expect(query).toHaveBeenCalledTimes(before + 1);
    expect(stop.authorized()).toBe(true);
    expect(Socket.all.at(-1)).toBe(socket);
    await vi.advanceTimersByTimeAsync(4000);
    expect(socket.readyState).toBe(3);
  },
);

it.each(["failure", "suspended", "retired", "pending"] as const)(
  "preserves a healthy transport through %s and accepts coordinator recovery without polling",
  async (state) => {
    stop();
    const observers = new Set<(receipt: TableSocketVerification) => void>();
    const subscribe = vi.fn((observer: (receipt: TableSocketVerification) => void) => {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    });
    const invalidate = vi.fn(async () => ({ state }));
    stop = tableConnection({ url: "ws://example.test/table", query, ready, invalidate, subscribe });
    const socket = Socket.all.at(-1)!;
    socket.ready(10000, null);
    await settle();
    socket.dispatchEvent(
      new MessageEvent("message", { data: JSON.stringify({ type: "table-changed", generation: 1, revision: 4 }) }),
    );
    await settle();
    expect(socket.readyState).toBe(1);
    expect(stop.authorized()).toBe(true);
    await vi.advanceTimersByTimeAsync(3000);
    expect(query).toHaveBeenCalledOnce();
    for (const observer of observers) observer(result);
    await settle();
    expect(ready).toHaveBeenLastCalledWith(true);
    expect(observers.size).toBe(0);
    await vi.advanceTimersByTimeAsync(7000);
    expect(socket.readyState).toBe(3);
  },
);
it("expires an initial candidate while coordinator verification remains unavailable", async () => {
  query.mockResolvedValue({ state: "failure" });
  const socket = Socket.all[0]!;
  socket.ready(1000, null);
  await settle();
  expect(stop.authorized()).toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  expect(socket.readyState).toBe(3);
  expect(query).toHaveBeenCalledOnce();
});
it("does not assign its socket generation to legacy change revisions", async () => {
  stop();
  const invalidate = vi.fn(async () => result);
  stop = tableConnection({ url: "ws://example.test/table", query, ready, invalidate });
  const socket = Socket.all.at(-1)!;
  socket.ready();
  await settle();
  socket.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "table-changed", revision: 4 }) }));
  await settle();
  expect(invalidate).toHaveBeenCalledExactlyOnceWith(undefined);
  expect(query).toHaveBeenCalledOnce();
});

it("never promotes an initial grant from malformed query coverage", async () => {
  query.mockResolvedValueOnce({ state: "complete", value: { ...value, revision: Number.NaN } });
  const socket = Socket.all[0]!;
  socket.ready(10000, null);
  await settle();
  expect(socket.readyState).toBe(1);
  expect(stop.authorized()).toBe(false);
  expect(ready).not.toHaveBeenCalledWith(true);
  document.dispatchEvent(new Event("visibilitychange"));
  await settle();
  expect(stop.authorized()).toBe(true);
});

it("fences a denial observed after the grant deadline instead of reconnecting immediately", async () => {
  Socket.all[0]!.ready(60_000, null);
  await settle();
  let release!: (receipt: TableSocketVerification) => void;
  query.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  Socket.all[0]!.ready(60_000, null);
  await settle();
  // Model an overdue timer: the result is processed before the expiry callback gets CPU time.
  vi.setSystemTime(Date.now() + 60_001);
  release({ state: "denied" });
  await settle();
  await vi.advanceTimersByTimeAsync(1999);
  expect(Socket.all).toHaveLength(1);
  expect(stop.authorized()).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  expect(Socket.all).toHaveLength(2);
});
