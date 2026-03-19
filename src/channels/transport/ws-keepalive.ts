/**
 * Generic WebSocket ping/pong keepalive utility.
 *
 * Sends periodic pings on an open WebSocket and monitors for timely pong
 * responses. If a pong is not received within the configured timeout, the
 * WebSocket is terminated — which emits a `close` event that reconnect
 * loops can act on.
 *
 * Designed to sit alongside `stall-watchdog.ts` as a lightweight transport
 * health primitive.
 */

import type { RuntimeEnv } from "../../runtime.js";

export type WsKeepaliveOpts = {
  /** Label for log messages. */
  label?: string;
  /** Milliseconds between pings. Default: 30_000 (30s). */
  pingIntervalMs?: number;
  /** Milliseconds to wait for a pong before terminating. Default: 10_000 (10s). */
  pongTimeoutMs?: number;
  /** AbortSignal to tear down the keepalive. */
  abortSignal?: AbortSignal;
  /** Optional runtime logger. */
  runtime?: Pick<RuntimeEnv, "log" | "error">;
};

export type WsKeepaliveCleanup = {
  /** Immediately tear down timers and listeners. */
  stop: () => void;
};

export type MinimalWebSocket = {
  readonly readyState: number;
  ping(data?: unknown): void;
  terminate(): void;
  on(event: "pong", listener: () => void): void;
  removeListener(event: "pong", listener: () => void): void;
};

const PING_INTERVAL_MS = 30_000;
const PONG_TIMEOUT_MS = 10_000;

/**
 * Attach periodic ping/pong keepalive to a WebSocket.
 *
 * Call this **after** the WebSocket `'open'` event fires.
 * Returns a cleanup handle — call `.stop()` when done (e.g. on `'close'`).
 *
 * @param ws - A `ws`-compatible WebSocket instance.
 * @param opts - Configuration options.
 * @returns Cleanup handle.
 */
export function startWsKeepalive(
  ws: MinimalWebSocket,
  opts: WsKeepaliveOpts = {},
): WsKeepaliveCleanup {
  const pingIntervalMs = Math.max(1_000, Math.floor(opts.pingIntervalMs ?? PING_INTERVAL_MS));
  const pongTimeoutMs = Math.max(1_000, Math.floor(opts.pongTimeoutMs ?? PONG_TIMEOUT_MS));
  const label = opts.label ?? "ws-keepalive";

  let stopped = false;
  let pongReceived = true;
  let pingTimer: ReturnType<typeof setInterval> | null = null;
  let pongTimer: ReturnType<typeof setTimeout> | null = null;

  const clearPongTimer = () => {
    if (pongTimer !== null) {
      clearTimeout(pongTimer);
      pongTimer = null;
    }
  };

  const onPong = () => {
    if (stopped) {
      return;
    }
    pongReceived = true;
    clearPongTimer();
  };

  const sendPing = () => {
    if (stopped) {
      return;
    }
    if (ws.readyState !== 1 /* OPEN */) {
      opts.runtime?.log?.(`[${label}] skipping ping: socket not open (state=${ws.readyState})`);
      return;
    }

    if (!pongReceived) {
      // Previous pong never arrived — connection is likely dead
      opts.runtime?.error?.(
        `[${label}] pong timeout (${Math.round(pongTimeoutMs / 1000)}s): no response to last ping, terminating`,
      );
      cleanup();
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
      return;
    }

    pongReceived = false;
    try {
      ws.ping();
    } catch {
      // If ping throws, socket is likely dead
      opts.runtime?.error?.(`[${label}] ping() threw, terminating`);
      cleanup();
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
      return;
    }

    // Arm pong timeout
    clearPongTimer();
    pongTimer = setTimeout(() => {
      if (stopped) {
        return;
      }
      // pongTimer fired without receiving pong
      opts.runtime?.error?.(
        `[${label}] pong timeout (${Math.round(pongTimeoutMs / 1000)}s): no response, terminating`,
      );
      cleanup();
      try {
        ws.terminate();
      } catch {
        /* already closed */
      }
    }, pongTimeoutMs);
    pongTimer.unref?.();
  };

  const cleanup = () => {
    if (stopped) {
      return;
    }
    stopped = true;
    if (pingTimer !== null) {
      clearInterval(pingTimer);
      pingTimer = null;
    }
    clearPongTimer();
    ws.removeListener("pong", onPong);
    opts.abortSignal?.removeEventListener("abort", cleanup);
  };

  // Listen for pongs
  ws.on("pong", onPong);

  // Respect abort
  if (opts.abortSignal?.aborted) {
    cleanup();
    return { stop: cleanup };
  }
  opts.abortSignal?.addEventListener("abort", cleanup, { once: true });

  // Start ping interval
  pingTimer = setInterval(sendPing, pingIntervalMs);
  pingTimer.unref?.();

  // Send first ping immediately so we detect dead sockets sooner
  sendPing();

  return { stop: cleanup };
}
