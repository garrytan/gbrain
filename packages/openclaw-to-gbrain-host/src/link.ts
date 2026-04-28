/**
 * The connection from this OpenClaw runtime to the GBrain Host.
 *
 * Holds a long-lived Phoenix.Channel WebSocket. While the link is
 * up, the brain is "present" cluster-wide on the Host
 * (Phoenix.Presence). On a 30s timer we push `update_meta` with
 * timestamps + a `gateway_ok` flag so the Host can compute per-brain
 * latency and surface a "agent hung but transport up" signal.
 *
 * Reconnect / channel-heartbeat is handled by Phoenix's own Socket;
 * we add jitter to its `reconnectAfterMs` so a Host deploy doesn't
 * cause a thundering reconnect storm across N brains.
 */

import { Channel, Socket } from "phoenix";
import type { HealthResult } from "./health.js";
import { runOpenclawGatewayHealth } from "./health.js";
import { topic } from "./topic.js";

const TAG = "[openclaw-to-gbrain-host]";

export interface LinkConfig {
  /** WebSocket URL of the GBrain Host (no trailing slash, no path). */
  gbrainHostUrl: string;
  /** Brain id this runtime belongs to. */
  brainId: number;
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
   * Reconnect jitter range. The Phoenix Socket already retries with
   * `reconnectAfterMs(tries)`; we wrap that with a ±20% jitter so a
   * Host restart doesn't trigger a synchronized reconnect storm
   * across the fleet.
   */
  reconnectJitter?: number;
  /** Health probe override (test hook). */
  healthProbe?: () => Promise<HealthResult>;
  /**
   * Phoenix Socket constructor override (test hook). When provided,
   * the link calls this instead of the real `Socket`. Allows tests
   * to inject a fake without spinning up a real WebSocket.
   */
  socketFactory?: (url: string, opts: ConstructorParameters<typeof Socket>[1]) => Socket;
  /** Logger override (test hook). */
  logger?: Pick<Console, "log" | "warn" | "error">;
}

export interface Link {
  /** Stop the heartbeat timer and close the socket. */
  stop(): void;
}

const DEFAULT_HEARTBEAT_MS = 30_000;
const DEFAULT_JITTER = 0.2;
const BASE_BACKOFFS_MS = [1_000, 2_000, 5_000, 10_000];

/**
 * Construct + start the link. Returns a handle whose `stop()`
 * closes the connection. Idempotent: calling stop() twice is fine.
 */
export function startLink(cfg: LinkConfig): Link {
  const log = cfg.logger ?? console;
  const interval = cfg.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_MS;
  const jitter = cfg.reconnectJitter ?? DEFAULT_JITTER;
  const probe = cfg.healthProbe ?? runOpenclawGatewayHealth;
  const make = cfg.socketFactory ?? ((url, opts) => new Socket(url, opts));

  const socketUrl = `${stripTrailingSlash(cfg.gbrainHostUrl)}/socket/brain-agent`;

  const socket = make(socketUrl, {
    params: { token: cfg.authToken, brain_id: cfg.brainId },
    reconnectAfterMs: (tries) => withJitter(backoffMs(tries), jitter),
  });

  socket.onError((err) => log.warn(`${TAG} socket error: ${stringify(err)}`));
  socket.onClose(() => log.warn(`${TAG} socket closed`));
  socket.onOpen(() => log.log(`${TAG} socket open`));

  socket.connect();

  const channel: Channel = socket.channel(topic(cfg.brainId), {});
  channel
    .join()
    .receive("ok", () => log.log(`${TAG} joined ${topic(cfg.brainId)}`))
    .receive("error", (err: unknown) => log.warn(`${TAG} join failed: ${stringify(err)}`))
    .receive("timeout", () => log.warn(`${TAG} join timed out`));

  let seq = 0;
  let stopped = false;
  const tick = setInterval(async () => {
    if (stopped) return;
    seq += 1;
    const sentAt = Date.now();
    let gatewayOk = false;
    try {
      const result = await probe();
      gatewayOk = result.ok;
    } catch (err) {
      log.warn(`${TAG} health probe threw: ${stringify(err)}`);
    }

    channel.push("update_meta", {
      seq,
      client_sent_at_ms: sentAt,
      last_agent_tick_at: new Date(sentAt).toISOString(),
      gateway_ok: gatewayOk,
    });
  }, interval);

  // Allow Node/Bun process to exit even if the timer hasn't fired
  // recently. This matters in tests; in the real plugin the gateway
  // owns the lifetime regardless.
  if (typeof tick === "object" && "unref" in tick && typeof tick.unref === "function") {
    tick.unref();
  }

  return {
    stop() {
      if (stopped) return;
      stopped = true;
      clearInterval(tick);
      try {
        channel.leave();
      } catch {
        // ignore
      }
      try {
        socket.disconnect();
      } catch {
        // ignore
      }
    },
  };
}

function stripTrailingSlash(url: string): string {
  return url.endsWith("/") ? url.slice(0, -1) : url;
}

function backoffMs(tries: number): number {
  // 1-indexed tries; clamp to BASE_BACKOFFS_MS length.
  const idx = Math.max(0, Math.min(BASE_BACKOFFS_MS.length - 1, tries - 1));
  return BASE_BACKOFFS_MS[idx];
}

function withJitter(value: number, jitter: number): number {
  const delta = value * jitter;
  const offset = Math.random() * delta * 2 - delta;
  return Math.max(100, Math.round(value + offset));
}

function stringify(err: unknown): string {
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
