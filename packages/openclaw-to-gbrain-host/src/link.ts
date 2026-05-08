/**
 * The connection from this OpenClaw runtime to the GBrain Host.
 *
 * Holds a long-lived Phoenix.Channel WebSocket. While the link is
 * joined, the brain is "present" cluster-wide on the Host
 * (Phoenix.Presence). On a 30s timer we push `update_meta` with
 * timestamps + a `gateway_ok` flag so the Host can compute per-brain
 * latency and surface a "agent hung but transport up" signal.
 *
 * ## Reconnect
 *
 * We manage reconnects ourselves rather than trusting Phoenix.Socket's
 * built-in `reconnectAfterMs` — its retry timer is fragile across
 * runtimes (Bun's WS error events have a different shape than Node's,
 * and we observed it silently giving up after a few errors). Every
 * failure path — socket error, socket close, channel join error,
 * channel join timeout — calls a single `scheduleReconnect`, which:
 *
 *   * Coalesces concurrent triggers (one pending timer at a time).
 *   * Backs off on a configurable schedule with ±jitter.
 *   * Resets the backoff index on every successful join, so a stable
 *     connection that drops once retries quickly.
 *   * Stops dead the moment `stop()` is called — no late callback
 *     from a torn-down socket can resurrect the loop.
 *
 * The `update_meta` heartbeat only pushes when joined; if we're
 * mid-reconnect it's a no-op until the next join lands.
 */

import { Channel, Socket } from "phoenix";
import WebSocket from "ws";
import type { HealthResult } from "./health.js";
import { runOpenclawGatewayHealth } from "./health.js";
import { topic } from "./topic.js";

const TAG = "[openclaw-to-gbrain-host]";

export interface LinkConfig {
  /** WebSocket URL of the GBrain Host (no trailing slash, no path). */
  gbrainHostUrl: string;
  /** Harness id this runtime belongs to. */
  harnessId: number;
  /**
   * Per-brain auth token. Same shared secret as the operator-role
   * WebSocket the Host uses to call methods on this brain — different
   * direction, same secret. The Host validates it against
   * `openclaw_credentials.auth_token` for this brain id.
   */
  authToken: string;
  /** How often to push `update_meta`. Defaults to 30s. */
  heartbeatIntervalMs?: number;
  /**
   * Reconnect-delay schedule in milliseconds, indexed by attempt
   * count. The link clamps to the last entry, so a 4-element schedule
   * caps the inter-retry delay at its tail. Defaults to
   * `[1_000, 2_000, 5_000, 10_000]`.
   */
  reconnectScheduleMs?: number[];
  /**
   * Jitter applied to each reconnect delay, as a fraction of the base
   * delay. `0.2` = ±20%. Spreads reconnects across the fleet so a
   * Host restart doesn't cause a thundering herd.
   */
  reconnectJitter?: number;
  /** Health probe override (test hook). */
  healthProbe?: () => Promise<HealthResult>;
  /**
   * Phoenix Socket constructor override (test hook). When provided,
   * the link calls this instead of the real `Socket` for every
   * connect attempt. Each reconnect builds a fresh Socket via this
   * factory.
   */
  socketFactory?: (url: string, opts: ConstructorParameters<typeof Socket>[1]) => Socket;
  /** Logger override (test hook). */
  logger?: Pick<Console, "log" | "warn" | "error">;
}

export interface Link {
  /** Stop the heartbeat timer, cancel any pending reconnect, and close the socket. */
  stop(): void;
}

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_JITTER = 0.2;
const DEFAULT_SCHEDULE_MS = [1_000, 2_000, 5_000, 10_000];

// Effectively never. Phoenix.Socket needs *some* value; we feed it
// one that won't fire in any realistic process lifetime, and run our
// own reconnect logic instead.
const PHOENIX_NEVER_RECONNECT_MS = 1_000 * 60 * 60 * 24 * 365 * 10;

/**
 * Construct + start the link. Returns a handle whose `stop()` closes
 * the connection and cancels every timer. Idempotent: calling stop()
 * twice is safe.
 */
export function startLink(cfg: LinkConfig): Link {
  const log = cfg.logger ?? console;
  const interval = cfg.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
  const jitter = cfg.reconnectJitter ?? DEFAULT_JITTER;
  const schedule =
    cfg.reconnectScheduleMs && cfg.reconnectScheduleMs.length > 0
      ? cfg.reconnectScheduleMs
      : DEFAULT_SCHEDULE_MS;
  const probe = cfg.healthProbe ?? runOpenclawGatewayHealth;
  const make = cfg.socketFactory ?? ((url, opts) => new Socket(url, opts));
  const socketUrl = `${stripTrailingSlash(cfg.gbrainHostUrl)}/socket/brain-agent`;
  const channelTopic = topic(cfg.harnessId);

  let currentSocket: Socket | null = null;
  let currentChannel: Channel | null = null;
  let joined = false;
  let stopped = false;
  let seq = 0;
  let attempt = 0;
  let pendingReconnect: ReturnType<typeof setTimeout> | null = null;

  const heartbeat = setInterval(() => {
    void pushMeta();
  }, interval);
  unrefMaybe(heartbeat);

  function teardown(): void {
    joined = false;
    if (currentChannel) {
      try {
        currentChannel.leave();
      } catch {
        // ignore — channel may already be torn down
      }
      currentChannel = null;
    }
    if (currentSocket) {
      try {
        currentSocket.disconnect();
      } catch {
        // ignore
      }
      currentSocket = null;
    }
  }

  function scheduleReconnect(reason: string): void {
    if (stopped || pendingReconnect) return;
    const delay = withJitter(scheduleAt(schedule, attempt), jitter);
    log.warn(`${TAG} reconnect in ${delay}ms (${reason}, attempt ${attempt + 1})`);
    attempt += 1;
    pendingReconnect = setTimeout(() => {
      pendingReconnect = null;
      connect();
    }, delay);
    unrefMaybe(pendingReconnect);
  }

  function connect(): void {
    if (stopped) return;
    teardown();

    // Pin the `ws` package as the WebSocket transport. Without this,
    // Phoenix falls through to `globalThis.WebSocket` whose
    // implementation depends on the host runtime — under openclaw's
    // jiti-based plugin loader it routes the upgrade over HTTP/2,
    // which Fly's edge rejects with HTTP/2 400 (the same request over
    // HTTP/1.1 returns 101 Switching Protocols). `ws` is HTTP/1.1-only
    // and is the de-facto standard Node WebSocket client, so we
    // always negotiate the upgrade Fly accepts.
    //
    // Don't drop this on the theory that "the dep is unused now" —
    // it was already dropped once (b958e21) and brain 5 went silent
    // in staging because the heartbeat plugin couldn't reach the
    // mothership.
    const socket = make(socketUrl, {
      params: { token: cfg.authToken, harness_id: cfg.harnessId },
      reconnectAfterMs: () => PHOENIX_NEVER_RECONNECT_MS,
      transport: WebSocket as unknown as new (endpoint: string) => object,
    });
    currentSocket = socket;

    socket.onOpen(() => {
      // Stale callback — a previous, replaced socket firing late.
      if (socket !== currentSocket) return;
      log.log(`${TAG} socket open`);
    });

    socket.onError((err: unknown) => {
      if (socket !== currentSocket) return;
      log.warn(`${TAG} socket error: ${stringify(err)}`);
      joined = false;
      scheduleReconnect("socket error");
    });

    socket.onClose(() => {
      if (socket !== currentSocket) return;
      log.warn(`${TAG} socket closed`);
      joined = false;
      scheduleReconnect("socket closed");
    });

    socket.connect();

    const channel = socket.channel(channelTopic, {});
    currentChannel = channel;

    channel
      .join()
      .receive("ok", () => {
        if (channel !== currentChannel) return;
        joined = true;
        attempt = 0;
        log.log(`${TAG} joined ${channelTopic}`);
        // Push immediately so presence + DB pick up the new state
        // without waiting up to `interval` ms for the next tick.
        void pushMeta();
      })
      .receive("error", (err: unknown) => {
        if (channel !== currentChannel) return;
        log.warn(`${TAG} join failed: ${stringify(err)}`);
        scheduleReconnect("join error");
      })
      .receive("timeout", () => {
        if (channel !== currentChannel) return;
        log.warn(`${TAG} join timed out`);
        scheduleReconnect("join timeout");
      });
  }

  async function pushMeta(): Promise<void> {
    if (stopped || !joined || !currentChannel) return;
    seq += 1;
    const sentAt = Date.now();
    let gatewayOk = false;
    try {
      const result = await probe();
      gatewayOk = result.ok;
    } catch (err) {
      log.warn(`${TAG} health probe threw: ${stringify(err)}`);
    }
    if (stopped || !joined || !currentChannel) return;
    currentChannel.push("update_meta", {
      seq,
      client_sent_at_ms: sentAt,
      last_agent_tick_at: new Date(sentAt).toISOString(),
      gateway_ok: gatewayOk,
    });
  }

  connect();

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      if (pendingReconnect) {
        clearTimeout(pendingReconnect);
        pendingReconnect = null;
      }
      clearInterval(heartbeat);
      teardown();
    },
  };
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function scheduleAt(schedule: number[], tries: number): number {
  // 1-indexed tries; clamp to schedule length. attempt=0 (haven't
  // tried yet) reads index 0; attempt=N reads min(N, len-1).
  const idx = Math.max(0, Math.min(schedule.length - 1, tries));
  return schedule[idx]!;
}

function withJitter(value: number, jitter: number): number {
  if (jitter === 0) return Math.max(1, Math.round(value));
  const delta = value * jitter;
  const offset = Math.random() * delta * 2 - delta;
  return Math.max(1, Math.round(value + offset));
}

function stringify(err: unknown): string {
  if (err instanceof Error) return `${err.constructor.name}: ${err.message}`;
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof e.type === "string") parts.push(`type=${e.type}`);
    if (typeof e.message === "string") parts.push(`msg=${e.message}`);
    if (typeof e.code !== "undefined") parts.push(`code=${e.code}`);
    if (typeof e.reason === "string" && e.reason) parts.push(`reason=${e.reason}`);
    const target = e.target as { url?: string; readyState?: number } | undefined;
    if (target?.url) parts.push(`url=${target.url}`);
    if (typeof target?.readyState === "number") parts.push(`readyState=${target.readyState}`);
    const inner = e.error as Error | undefined;
    if (inner instanceof Error) parts.push(`inner=${inner.constructor.name}:${inner.message}`);
    const ctor = (err as object).constructor?.name;
    if (ctor && ctor !== "Object") parts.push(`class=${ctor}`);
    if (parts.length > 0) return parts.join(" ");
  }
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function unrefMaybe(t: unknown): void {
  if (
    t &&
    typeof t === "object" &&
    "unref" in t &&
    typeof (t as { unref: unknown }).unref === "function"
  ) {
    (t as { unref: () => void }).unref();
  }
}
