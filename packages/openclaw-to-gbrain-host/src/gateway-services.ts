/**
 * In-process refs to OpenClaw's runtime services (cron, sessions,
 * etc.) captured from `gateway:startup` events. Plugin HTTP route
 * handlers use these to read state directly — no local-WS proxy
 * needed, no per-request handshake.
 *
 * Why: the mothership used to call these over WS-RPC (one full
 * gateway handshake per page load — Ed25519 device challenge,
 * scope auth, the works). For read-only endpoints that's wasted
 * latency. Now the mothership talks plain HTTP+JWT to a route
 * registered via `api.registerHttpRoute`, the route reads from
 * the captured service ref, and we land at ~10-15ms warm instead
 * of ~200-400ms.
 *
 * The services come and go with gateway lifecycle — captured on
 * startup, cleared on shutdown. Handlers must guard for nullness
 * (HTTP 503 if the service isn't yet available, e.g. plugin
 * startup ordering).
 */

export interface CronService {
  list(opts?: { includeDisabled?: boolean }): Promise<unknown[]>;
}

export interface SessionService {
  /** List sessions. Real signature TBD — matches what openclaw exposes. */
  list?(opts?: unknown): Promise<unknown>;
  /** Read a session's messages. */
  messages?: { list?(opts: { sessionId: string }): Promise<unknown> };
}

export interface CapturedServices {
  cron: CronService | null;
  session: SessionService | null;
}

/**
 * Mutable singleton — captured on `gateway:startup`, cleared on
 * `gateway:shutdown`. Handlers read from this; tests can write to it.
 */
const captured: CapturedServices = {
  cron: null,
  session: null,
};

/** Read the current snapshot. Handlers call this each request. */
export function getServices(): CapturedServices {
  return captured;
}

/**
 * Reset all captured refs. Called from tests; called by shutdown
 * hook in the live runtime.
 */
export function resetServices(): void {
  captured.cron = null;
  captured.session = null;
}

/**
 * Pull whatever services are present in a `gateway:startup` event
 * and stash them. Quietly ignores anything that doesn't match the
 * expected duck-type (so an openclaw upgrade that renames a method
 * surfaces as `null` + 503 in the route, not a startup crash).
 */
export function captureFromStartupEvent(event: unknown): CapturedServices {
  const ctx = readObject(event, "context");
  const deps = readObject(ctx, "deps");

  captured.cron =
    resolveCronService(readUnknown(ctx, "cron")) ??
    resolveCronService(readUnknown(deps, "cron"));

  captured.session =
    resolveSessionService(readUnknown(ctx, "session")) ??
    resolveSessionService(readUnknown(deps, "session")) ??
    resolveSessionService(readUnknown(ctx, "sessions")) ??
    resolveSessionService(readUnknown(deps, "sessions"));

  return captured;
}

function resolveCronService(candidate: unknown): CronService | null {
  if (!candidate || typeof candidate !== "object") return null;
  const obj = candidate as Record<string, unknown>;
  if (typeof obj.list !== "function") return null;
  return obj as unknown as CronService;
}

function resolveSessionService(candidate: unknown): SessionService | null {
  if (!candidate || typeof candidate !== "object") return null;
  // Sessions API shape isn't pinned yet — accept anything that
  // exposes either `list` or a `messages` namespace; the route
  // handler will surface a clear 501 if the specific method we
  // need isn't there.
  const obj = candidate as Record<string, unknown>;
  if (typeof obj.list !== "function" && typeof obj.messages !== "object") {
    return null;
  }
  return obj as unknown as SessionService;
}

function readObject(parent: unknown, key: string): Record<string, unknown> | null {
  if (!parent || typeof parent !== "object") return null;
  const v = (parent as Record<string, unknown>)[key];
  if (!v || typeof v !== "object") return null;
  return v as Record<string, unknown>;
}

function readUnknown(parent: unknown, key: string): unknown {
  if (!parent || typeof parent !== "object") return undefined;
  return (parent as Record<string, unknown>)[key];
}
