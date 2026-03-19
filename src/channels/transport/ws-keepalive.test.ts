import { describe, expect, it, vi } from "vitest";
import { startWsKeepalive } from "./ws-keepalive.js";
import type { MinimalWebSocket } from "./ws-keepalive.js";

type FakeWsOpts = {
  initialReadyState?: number;
  pingShouldThrow?: boolean;
};

function createFakeWs(opts: FakeWsOpts = {}): MinimalWebSocket & {
  emittedPing: boolean;
  emittedTerminate: boolean;
  pongListeners: (() => void)[];
  simulatePong(): void;
} {
  let pingShouldThrow = opts.pingShouldThrow ?? false;
  const pongListeners: (() => void)[] = [];
  const state = {
    _readyState: opts.initialReadyState ?? 1, // OPEN by default
    emittedPing: false,
    emittedTerminate: false,
  };

  return {
    get readyState() {
      return state._readyState;
    },
    set readyState(v: number) {
      state._readyState = v;
    },
    ping() {
      if (pingShouldThrow) {
        throw new Error("ping failed");
      }
      state.emittedPing = true;
    },
    terminate() {
      state.emittedTerminate = true;
    },
    on(event: string, listener: () => void) {
      if (event === "pong") {
        pongListeners.push(listener);
      }
    },
    removeListener(event: string, listener: () => void) {
      const idx = pongListeners.indexOf(listener);
      if (idx >= 0) {
        pongListeners.splice(idx, 1);
      }
    },
    simulatePong() {
      for (const fn of pongListeners) {
        fn();
      }
    },
    get emittedPing() {
      return state.emittedPing;
    },
    get emittedTerminate() {
      return state.emittedTerminate;
    },
    get pongListeners() {
      return pongListeners;
    },
  };
}

describe("startWsKeepalive", () => {
  it("sends ping immediately on start", () => {
    const ws = createFakeWs();
    startWsKeepalive(ws, { label: "test", pingIntervalMs: 60_000 });
    expect(ws.emittedPing).toBe(true);
  });

  it("terminates when pong is not received before next ping", async () => {
    vi.useFakeTimers();
    try {
      const ws = createFakeWs();
      startWsKeepalive(ws, {
        label: "test",
        pingIntervalMs: 2_000,
        pongTimeoutMs: 5_000,
      });

      // First ping was sent; don't simulate pong
      // Advance past pingIntervalMs + a bit so sendPing fires again
      await vi.advanceTimersByTimeAsync(3_000);
      // At this point, pongReceived=false and pingIntervalMs hasn't elapsed yet,
      // so no terminate. Let's advance past pingIntervalMs.
      await vi.advanceTimersByTimeAsync(2_000);
      expect(ws.emittedTerminate).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not terminate when pong is received each time", async () => {
    vi.useFakeTimers();
    try {
      const ws = createFakeWs();
      startWsKeepalive(ws, {
        label: "test",
        pingIntervalMs: 2_000,
        pongTimeoutMs: 5_000,
      });

      // Simulate pong for the initial ping
      ws.simulatePong();

      // Advance to second ping
      await vi.advanceTimersByTimeAsync(2_000);
      // Simulate pong for second ping
      ws.simulatePong();

      // Advance to third ping
      await vi.advanceTimersByTimeAsync(2_000);
      // Simulate pong for third ping
      ws.simulatePong();

      // Advance a bit more — no terminate expected
      await vi.advanceTimersByTimeAsync(3_000);

      expect(ws.emittedTerminate).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates when pong timeout fires", async () => {
    vi.useFakeTimers();
    try {
      const ws = createFakeWs();
      startWsKeepalive(ws, {
        label: "test",
        pingIntervalMs: 10_000,
        pongTimeoutMs: 2_000,
      });

      // Initial ping sent; simulate pong to clear the first cycle
      ws.simulatePong();

      // Advance to next ping (at 10_000ms)
      await vi.advanceTimersByTimeAsync(10_000);
      // Ping sent, pong not received. Advance past pong timeout
      await vi.advanceTimersByTimeAsync(3_000);

      expect(ws.emittedTerminate).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("terminates when ping() throws", async () => {
    vi.useFakeTimers();
    try {
      const ws = createFakeWs({ pingShouldThrow: true });
      startWsKeepalive(ws, {
        label: "test",
        pingIntervalMs: 10_000,
        pongTimeoutMs: 2_000,
      });

      // Initial ping throws immediately
      expect(ws.emittedTerminate).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stop() cancels all timers", async () => {
    vi.useFakeTimers();
    try {
      const ws = createFakeWs();
      const keepalive = startWsKeepalive(ws, {
        label: "test",
        pingIntervalMs: 2_000,
        pongTimeoutMs: 5_000,
      });

      ws.simulatePong();
      keepalive.stop();

      // Advance well past timeout
      await vi.advanceTimersByTimeAsync(20_000);

      expect(ws.emittedTerminate).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not set up timers when abortSignal is already aborted", () => {
    const ws = createFakeWs();
    const ac = new AbortController();
    ac.abort();

    const keepalive = startWsKeepalive(ws, { label: "test", abortSignal: ac.signal });

    // The keepalive should be stopped — call stop again to verify no error
    expect(() => keepalive.stop()).not.toThrow();
  });

  it("stops when abortSignal fires later", async () => {
    vi.useFakeTimers();
    try {
      const ws = createFakeWs();
      const ac = new AbortController();

      startWsKeepalive(ws, {
        label: "test",
        pingIntervalMs: 2_000,
        pongTimeoutMs: 5_000,
        abortSignal: ac.signal,
      });

      ws.simulatePong();
      await vi.advanceTimersByTimeAsync(1_000);

      ac.abort();
      await vi.advanceTimersByTimeAsync(10_000);

      expect(ws.emittedTerminate).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
