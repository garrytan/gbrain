/**
 * Shared resolve-IPC listener wiring for BOTH serve transports (#4474).
 *
 * Retrieval Reflex (#1981, D9=C): on a PGLite brain, serve owns the single
 * connection, so the context engine (and the per-prompt hook command)
 * resolve salient entities THROUGH the serve over a local unix socket
 * rather than opening a second (impossible) connection. Engine-uniform
 * since #4245: Postgres brains listen too (the hook lane is engine-free by
 * design, so IPC through a serve is its only DB path there) — socket +
 * secret are named after the database under ~/.gbrain/run via
 * resolveSocketPathForConfig.
 *
 * Pre-#4474 this block lived inline in the STDIO path (src/mcp/server.ts)
 * only, so `gbrain serve --http` — the exact posture `gbrain bootstrap
 * harness` targets — never bound the socket and every wired lifecycle hook
 * degraded to `no_serve` forever (with serve-delegated sync losing its
 * rung too). Both transports now bind through this helper.
 *
 * Best-effort by contract: failure to bind never blocks the serve.
 */
import { readPressureGate } from '../core/context/pressure.ts';
import type { Server } from 'node:net';
import type { BrainEngine } from '../core/engine.ts';
import { withRequestConfigSnapshot } from '../core/config-snapshot.ts';
import { withEngineScope } from '../core/engine-scope.ts';
import { tryLoadConfig } from '../cli/safe-config.ts';
import { withoutEventLoopTurns } from '../core/pglite-event-loop.ts';
import {
  CONTEXT_PACK_CLIENT_TIMEOUT_MS,
  CONTEXT_PACK_SERVER_BUDGET_MS,
  REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS,
  REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS,
  TURN_CONTEXT_CLIENT_TIMEOUT_MS,
  TURN_CONTEXT_SERVER_BUDGET_MS,
  isRemotePostgresConfig,
  isRemotePostgresUrl,
  resolveSocketPathForConfig,
  startResolveIpcServer,
  ensureIpcSecretForConfig,
  IPC_NAMINGS,
  type IpcNaming,
  type IpcHandlers,
  type IpcServerOpts,
  type TurnContextRequest,
} from '../core/context/resolve-ipc.ts';
import { resolveEntitiesToPointers, logDeliveredReflexPointers, resolveKnownPages } from '../core/context/retrieval-reflex.ts';
import { lexicalArmsEnabled } from '../core/context/reflex.ts';
import { VOLUNTEER_MAX_PAGES_CAP } from '../core/context/volunteer.ts';
import { assembleTurnContext, TURN_CONTEXT_DEFAULT_MAX_BYTES, type TurnContextResult } from '../core/context/turn-context.ts';
import { recordLiveTurnContextEpisodeFireAndForget } from '../core/episodes/live-hooks.ts';
import { getCorrectionMode } from '../core/memory-moment/correction-mode.ts';
import { withHookSession } from '../core/context/own-session.ts';
import { markPrivate } from '../core/context/own-notes.ts';
import { PRIVATE_NOTES_MARK } from '../core/context/turn-context-envelope.ts';
import { classifyOpenClawSessionKeyClass } from '../core/context/session-scope.ts';
import { observeCorrectionShadow } from '../core/memory-moment/shadow-observer.ts';

interface TrackedShadowFlight {
  engine: BrainEngine;
  controller: AbortController;
  settled: Promise<void>;
}

const pendingShadowFlights = new Set<TrackedShadowFlight>();
const inFlightShadowByEngine = new WeakMap<BrainEngine, Set<string>>();
const shuttingDownShadowEngines = new WeakSet<BrainEngine>();

function tryAcquireShadowFlight(engine: BrainEngine, sourceId: string): AbortController | null {
  if (shuttingDownShadowEngines.has(engine)) return null;
  let active = inFlightShadowByEngine.get(engine);
  if (!active) {
    active = new Set<string>();
    inFlightShadowByEngine.set(engine, active);
  }
  if (active.has(sourceId)) return null;
  active.add(sourceId);
  return new AbortController();
}

function trackShadowObservation(
  engine: BrainEngine,
  sourceId: string,
  controller: AbortController,
  run: (registerUnderlying: (p: Promise<unknown>) => void) => Promise<unknown>,
): void {
  const underlying: Promise<unknown>[] = [];
  const registerUnderlying = (p: Promise<unknown>) => {
    underlying.push(
      p.then(
        () => undefined,
        () => undefined, // silent-read-ok: shadow DB settlement tracker never throws
      ),
    );
  };
  const settled = (async () => {
    try {
      await run(registerUnderlying);
    } catch { // silent-read-ok: shadow observation is non-blocking best-effort telemetry
    } finally {
      if (underlying.length > 0) {
        await Promise.allSettled(underlying);
      }
    }
  })();
  const flight: TrackedShadowFlight = { engine, controller, settled };
  pendingShadowFlights.add(flight);
  void settled.finally(() => {
    pendingShadowFlights.delete(flight);
    inFlightShadowByEngine.get(engine)?.delete(sourceId);
  });
}

/** Await all currently tracked fire-and-forget shadow observations (and underlying DB scans) from turnContextWithBrief. */
export async function drainPendingShadowObservations(engine?: BrainEngine): Promise<void> {
  while (true) {
    const matching = [...pendingShadowFlights].filter((f) => !engine || f.engine === engine);
    if (matching.length === 0) break;
    await Promise.allSettled(matching.map((f) => f.settled));
  }
}

/**
 * Fail-close new shadow launches for `engine` (or all engines when omitted), abort all
 * matching in-flight observations, and wait (bounded) for both observation and underlying
 * DB queries to settle before `engine.disconnect()`.
 */
export async function shutdownShadowObservations(timeoutMs = 500, engine?: BrainEngine): Promise<void> {
  if (engine) shuttingDownShadowEngines.add(engine);
  const matching = [...pendingShadowFlights].filter((f) => !engine || f.engine === engine);
  for (const f of matching) {
    f.controller.abort();
  }
  if (matching.length === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      drainPendingShadowObservations(engine),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}
import { attachBrief, briefEnabled, BRIEF_MAX_BYTES, recordBriefDelivered, turnBrief, TURN_BRIEF_CUTOFF_MS, withBriefDeadline, type BriefClock } from '../core/context/proactive-brief.ts';

const turnBriefClock = (now = Date.now()): BriefClock => ({ now, stopAt: now + TURN_BRIEF_CUTOFF_MS });
import { proactiveEligibility } from '../core/eligibility/registry.ts';
import { makeContextPackIpcHandler } from './context-pack-handler.ts';
import { logBriefDeliveryFireAndForget, logTurnContextDeliveryFireAndForget } from '../core/context/volunteer-events.ts';
import { persistenceSocketPathForConfig, startPersistenceIpcServer, type PersistenceIpcProvider, type PersistenceIpcBinding } from '../core/persistence/ipc.ts';
import { residentPersistenceConfig } from '../core/persistence/local-client.ts';
import { findIpcPathTooLong, ipcPathTooLongMessage } from '../core/context/ipc-path-too-long.ts';

/** The resolve hook's client timeout (resolve-ipc.ts CLIENT_TIMEOUT_MS). */
const RESOLVE_CLIENT_TIMEOUT_MS = 250;

export interface ResolveIpcBinding {
  /** The bound listener for this serve's own resolve socket, or null while it is not bound (best-effort). */
  readonly server: Server | null;
  /** The socket path the listener bound (null while not bound). */
  readonly socketPath: string | null;
  /** Dedicated persistence listener; its larger frames never enter hook handlers. */
  persistence?: PersistenceIpcBinding;
  /** Idempotent teardown: close the listener + reap the socket file. */
  close(): void;
}

const NULL_BINDING: ResolveIpcBinding = { server: null, socketPath: null, close: () => {} };

function isRemotePostgresEngine(
  engine: Pick<BrainEngine, 'kind'> & { connectedDatabaseUrl?: string },
  cfg?: { engine?: 'postgres' | 'pglite' | 'rust'; database_url?: string } | null,
): boolean {
  switch (engine.kind) {
    case 'postgres':
      // When the serve bound its socket via host cfg, match hook.ts's budget decision on that same cfg
      // so a mounted remote engine never outlasts a local-host hook's client timeout.
      return cfg?.engine ? isRemotePostgresConfig(cfg) : isRemotePostgresUrl(engine.connectedDatabaseUrl ?? cfg?.database_url);
    case 'pglite':
      return false;
    default: {
      const unreachable: never = engine.kind;
      void unreachable;
      return false;
    }
  }
}

export function resolveServeIpcBudgets(
  engine: Pick<BrainEngine, 'kind'> & { connectedDatabaseUrl?: string },
  cfg?: { engine?: 'postgres' | 'pglite' | 'rust'; database_url?: string } | null,
): { turnContextBudgetMs: number; contextPackBudgetMs: number } {
  const remotePg = isRemotePostgresEngine(engine, cfg);
  return {
    turnContextBudgetMs: remotePg ? REMOTE_TURN_CONTEXT_SERVER_BUDGET_MS : TURN_CONTEXT_SERVER_BUDGET_MS,
    contextPackBudgetMs: remotePg ? REMOTE_CONTEXT_PACK_SERVER_BUDGET_MS : CONTEXT_PACK_SERVER_BUDGET_MS,
  };
}

/** #6647: a serve that could not bind a resolve socket retries it this often (plus jitter). */
export const RESOLVE_IPC_REBIND_INTERVAL_MS = 30_000;
const RESOLVE_IPC_REBIND_JITTER_MS = 5_000;

function defaultRebindDelayMs(): number {
  return RESOLVE_IPC_REBIND_INTERVAL_MS + Math.floor(Math.random() * RESOLVE_IPC_REBIND_JITTER_MS);
}

/**
 * The turn_context assembly the serve answers with (minus the pressure gate).
 * Wave 5 D5 proactive brief (default off): the legacy block is assembled
 * first and stands on its own; when `context.proactive_brief` is on, the
 * brief runs in what is left of a request-start cutoff (its queries stop once
 * it passes; `clock` defaults to that cutoff from now), inside a byte reservation taken from the legacy block, and
 * leads the text. Off, this is the legacy assembly exactly. Always assembles
 * against the serve's OWN registered source [CX2-10].
 */
export function turnContextWithBrief(engine: BrainEngine, sourceId: string, req: TurnContextRequest, clock: BriefClock = turnBriefClock(), turnBudgetMs?: number, startedAtMs?: number, lane?: import('../core/onboard/first-session.ts').FirstSessionLane): Promise<TurnContextResult> {
  const reqStartedAt = startedAtMs ?? Date.now();
  return withEngineScope(engine, () => withHookSession(engine, req.ownSession, lane, (own, _unsure, worldTools) => assembleScopedTurn(engine, sourceId, req, clock, own, turnBudgetMs, reqStartedAt, worldTools)));
}

function structuredSessionKeyFromId(sessionId: string | undefined): string | null {
  const trimmed = typeof sessionId === 'string' ? sessionId.trim() : '';
  if (!trimmed) return null;
  if (trimmed.includes(':') || classifyOpenClawSessionKeyClass(trimmed) !== 'unknown') {
    return trimmed;
  }
  return null;
}

async function assembleScopedTurn(engine: BrainEngine, sourceId: string, req: TurnContextRequest, clock: BriefClock, own: boolean, turnBudgetMs?: number, reqStartedAt: number = Date.now(), worldTools = false): Promise<TurnContextResult> {
  const briefOn = await briefEnabled(engine);
  const innerDeadlineAt = typeof turnBudgetMs === 'number' && turnBudgetMs > 0
    ? reqStartedAt + Math.max(50, turnBudgetMs - 100)
    : undefined;
  const structuredKey = structuredSessionKeyFromId(req.sessionId);
  const base = await assembleTurnContext(engine, {
    sourceId,
    window: req.window ?? [],
    priorContextText: req.priorContextText,
    sessionId: req.sessionId,
    ownSession: own,
    toolsReadWorldOnly: worldTools,
    ownerSession: { remote: false, ...(structuredKey ? { sessionKey: structuredKey } : {}) },
    maxBytes: briefOn ? Math.max(1024, (req.maxBytes ?? TURN_CONTEXT_DEFAULT_MAX_BYTES) - BRIEF_MAX_BYTES - 2) : req.maxBytes,
    // Per-request config read: `gbrain serve` is long-running, and the
    // lexical-arms switch reverts a false-fire regression on the NEXT turn
    // (adversarial F3).
    lexicalArms: lexicalArmsEnabled(tryLoadConfig()),
    ...(typeof req.project === 'string' && req.project.trim() ? { project: req.project.trim() } : {}),
    ...(innerDeadlineAt !== undefined ? { deadlineAt: innerDeadlineAt } : {}),
  });
  if (base.bounded_memory?.outcome === 'opaque_unknown') return base;
  const last = req.window?.at(-1);
  const prompt = last?.role === 'user' ? last.text : '';
  const result = (!briefOn || !prompt.trim())
    ? base
    : attachBrief(
        base,
        await withBriefDeadline(
          proactiveEligibility({ engine }, 'hook.user_prompt').then((eligibility) =>
            turnBrief(engine, {
              sourceId,
              prompt,
              sessionId: req.sessionId,
              priorContextText: req.priorContextText,
              eligibility,
              clock,
            }),
          ),
          clock,
        ),
      );
  // The brief isn't checked note by note, so in the owner's own session it counts as private (own-notes.ts).
  if (own && result.brief && !result.text.startsWith(PRIVATE_NOTES_MARK)) result.text = markPrivate(result.text);
  if (!shuttingDownShadowEngines.has(engine) && prompt.trim().length > 0) {
    const isRemote = isRemotePostgresEngine(engine as BrainEngine & { connectedDatabaseUrl?: string });
    const baseModeTimeout = isRemote ? 150 : 20;
    const remainingMs = innerDeadlineAt !== undefined ? innerDeadlineAt - Date.now() : baseModeTimeout;
    if (remainingMs > 5) {
      const correctionMode = await getCorrectionMode(engine, { timeoutMs: Math.min(baseModeTimeout, remainingMs) });
      if (correctionMode === 'shadow') {
        const controller = tryAcquireShadowFlight(engine, sourceId);
        if (controller) {
          trackShadowObservation(engine, sourceId, controller, (onUnderlyingPromise) =>
            withRequestConfigSnapshot(engine, () =>
              observeCorrectionShadow(engine, {
                sourceId,
                prompt,
                sessionId: req.sessionId,
                ...(structuredKey ? { sessionKey: structuredKey } : {}),
                project_id: typeof req.project === 'string' && req.project.trim() ? req.project.trim() : null,
                remote: false,
                preResolvedMode: 'shadow',
                isRemoteEngine: isRemote,
                signal: controller.signal,
                onUnderlyingPromise,
              }),
            ),
          );
        }
      }
    }
  }
  return result;
}

/** A delivered block's brief: record its ids for the session, then log them. No-op without a brief. */
export function briefDelivered(engine: BrainEngine, sourceId: string, result: TurnContextResult, sessionId: string | undefined): void {
  if (!result.brief) return;
  recordBriefDelivered(sourceId, sessionId, result.brief.items.map((i) => i.id));
  logBriefDeliveryFireAndForget(engine, result.brief, sessionId);
}

/**
 * Bind the resolve/turn_context/context_pack (+ delegated sync/sweep) IPC
 * listener for a running serve. `defaultSource` is the serve's bound source
 * (resolveMcpStdioSourceScope) — the IPC layer rejects requests naming any
 * other source ([CX2-10]).
 */
/**
 * 2026-08 fix wave (ship security review): the volunteer probe claim is a
 * WIRE FIELD, so it is honored only when the request is volunteer-SHAPED —
 * slug-only suppression + the wide ungated pool cap volunteerStage always
 * sends. A normal pointer resolve stamping probe:'volunteer' to evade
 * delivery telemetry keeps logging. Exported for direct unit testing.
 *
 * ADVISORY, not a control (adversarial review, 2026-09): the shape is
 * publicly reproducible, so a client that deliberately sends the full
 * volunteer shape receives up to the wide pool with no delivery log line.
 * Delivery logging is precision/recall telemetry — the caller already holds
 * read access to the same pages via ordinary ops — but treat the audit
 * trail as best-effort until the server-side volunteer-report IPC kind
 * (filed) closes it.
 */
export function isVolunteerProbeShaped(req: {
  probe?: string;
  suppression?: string;
  maxPointers?: number;
} | undefined): boolean {
  return (
    req?.probe === 'volunteer' &&
    req.suppression === 'slug-only' &&
    req.maxPointers === VOLUNTEER_MAX_PAGES_CAP * 2
  );
}

export async function bindResolveIpcForServe(
  engine: BrainEngine,
  defaultSource: string,
  persistenceProvider?: PersistenceIpcProvider,
  opts: {
    rememberCallable?: boolean | (() => boolean);
    /** #7599: a lean serve (a read-only stdio serve on Postgres, `readOnlyServeSkipsResidentDuties`) registers no delegated sync, nudge or sweep kind (clients get the polite refusal); PGLite keeps them. #7612: it binds only its read socket, never the source or legacy socket a read-write serve answers delegation on. */
    lean?: boolean;
    /** Onboarding PR 2: the hook lane this serve answers for. Only 'owner' (a stdio serve bound to no member or to the owner) gets the first-session section; unset (HTTP) gets none. */
    firstSessionLane?: import('../core/onboard/first-session.ts').FirstSessionLane;
    /** The member this serve is bound to (--stdio-member), for the library access answer. */
    stdioMember?: string;
    /** Delay before each re-bind attempt of a socket this serve does not hold; tests inject a short one. */
    rebindDelayMs?: () => number;
  } = {},
): Promise<ResolveIpcBinding> {
  let persistence: PersistenceIpcBinding | null = null;
  try {
    const cfg = tryLoadConfig();
    // The owner socket follows the brain the engine opened, which may be a mount (#5237).
    const owner = residentPersistenceConfig(cfg);
    const socketCfg = cfg ?? owner;
    // #5042: this serve's own source-keyed socket, plus the legacy URL-only
    // socket when it is free (older hooks and hooks naming no source).
    // #7612: a lean serve on Postgres binds its read socket alone, so it can
    // never hold either delegation-capable socket ahead of a read-write serve.
    const readSocket = opts.lean ? resolveSocketPathForConfig(socketCfg, 'read', defaultSource) : null;
    const resolveSocket = readSocket ?? resolveSocketPathForConfig(socketCfg, 'resolve', defaultSource);
    if (!resolveSocket) return NULL_BINDING;

    // #6573: a socket path the OS cannot bind (even after the per-user
    // run-dir fallback) is reported once, typed, and never retried.
    const tooLong = (path: string | null) => {
      const problem = findIpcPathTooLong([path]);
      if (problem) process.stderr.write(`[resolve-ipc] ${ipcPathTooLongMessage(problem)}\n`);
      return problem !== null;
    };
    if (persistenceProvider && owner?.engine === 'pglite') {
      const persistenceSocket = persistenceSocketPathForConfig(owner);
      if (persistenceSocket && !tooLong(persistenceSocket)) {
        try { persistence = await startPersistenceIpcServer(persistenceSocket, persistenceProvider); }
        catch {
          process.stderr.write('[persistence-ipc] listener unavailable; local callers will receive owner_unavailable.\n');
        }
      }
    }

    // [S3#6] turn_context requires the shared secret from the config-keyed
    // path (created 0600 here if absent). If the secret can't be
    // provisioned, turn_context stays fail-closed ('unauthorized') while
    // the secret-free resolve kind keeps working. Each naming has its own
    // secret, and a socket accepts only the one kept under its own name.
    const secretFor = (naming: IpcNaming): string | undefined => {
      try { return ensureIpcSecretForConfig(socketCfg, naming) ?? undefined; }
      catch { return undefined; /* turn_context disabled; resolve unaffected */ }
    };

    // Serve-delegated sync kinds — built in their OWN try/catch so a
    // runner import/registration failure can never take resolve /
    // turn_context / context_pack down with it (this whole block's shared
    // catch would otherwise swallow the error and start NO listener).
    // Kill switch: GBRAIN_SERVE_SYNC_IPC=0 → the kinds are simply not
    // registered and clients get 'unsupported_kind' (the polite refusal).
    const delegation = process.env.GBRAIN_SERVE_SYNC_IPC !== '0' && !opts.lean;
    let syncHandlers: Pick<IpcHandlers, 'sync_start' | 'sync_status' | 'sync_abort' | 'sync_nudge'> = {};
    if (delegation) {
      try {
        const runner = await import('../core/serve-sync-runner.ts');
        syncHandlers = {
          sync_start: (req) =>
            runner.startDelegatedSync(engine, req.options, req.clientToken, {
              boundSourceId: defaultSource,
              // #6317: the CLI's writer registration for a managed drain (verified by the runner, never here).
              registration: req.registration,
            }),
          sync_status: (req) => runner.getDelegatedSyncStatus(req.jobId, typeof req.afterLine === 'number' ? req.afterLine : 0),
          sync_abort: (req) => runner.abortDelegatedSync(req.jobId),
          // GBRA-133 PR 2a: a wanted marker recorded through this serve, acknowledged, and a nudge to its notifier.
          sync_nudge: async (req) => (await import('../core/notifier/nudge.ts')).recordSyncNudge(engine, req),
        };
      } catch (e) {
        process.stderr.write(
          `[serve-sync] handlers unavailable: ${e instanceof Error ? e.message : String(e)}\n`,
        );
      }
    }
    // Serve-delegated maintenance sweep (#677) — same posture, own
    // try/catch so a runner failure never takes the other kinds down.
    // Shares the GBRAIN_SERVE_SYNC_IPC kill switch (one delegation family).
    let sweepHandlers: Pick<IpcHandlers, 'sweep_start' | 'sweep_status'> = {};
    if (delegation) {
      try {
        const sweepRunner = await import('../core/serve-sweep-runner.ts');
        sweepHandlers = {
          sweep_start: (req) =>
            sweepRunner.startDelegatedSweep(engine, req.options, req.clientToken, {
              boundSourceId: defaultSource,
            }),
          sweep_status: (req) => sweepRunner.getDelegatedSweepStatus(req.jobId),
        };
      } catch (e) {
        process.stderr.write(
          `[serve-sweep] handlers unavailable: ${e instanceof Error ? e.message : String(e)}\n`,
        );
      }
    }

    const { turnContextBudgetMs, contextPackBudgetMs } = resolveServeIpcBudgets(engine, socketCfg);

    const handlers: IpcHandlers = {
      // [CX2-10] Bound-source posture for BOTH kinds: the IPC layer
      // rejects any resolve/turn_context request naming a source other
      // than boundSourceId ('source_mismatch'), so the only sourceId that
      // reaches this handler is the bound one or absent — and the handler
      // resolves against the server's OWN registered source regardless.
      resolve: (req) =>
        withoutEventLoopTurns(engine, RESOLVE_CLIENT_TIMEOUT_MS, () => withRequestConfigSnapshot(engine, () =>
          withEngineScope(engine, () =>
            Array.isArray(req.slugs) ? resolveKnownPages(engine, defaultSource, req.slugs.filter((s) => typeof s === 'string')) : resolveEntitiesToPointers(
              engine,
              defaultSource,
              req.candidates ?? [],
              {
                priorContextText: req.priorContextText,
                maxPointers: req.maxPointers,
                suppression: req.suppression,
                // v0.46.15 kill switch: either side may disable — a client
                // `false` wins, else the server's own file-config gate.
                // Config is re-read PER REQUEST (adversarial F3): `gbrain
                // serve` is long-running, and the switch's whole value is
                // reverting a false-fire regression on the NEXT TURN with a
                // config edit — a startup snapshot would freeze it until a
                // serve restart. loadConfig is a file read (~1ms) inside the
                // 400ms IPC budget.
                lexicalArms: req.lexicalArms === false ? false : lexicalArmsEnabled(tryLoadConfig()),
              },
            ),
          ),
        )),
      // IPC v2 [ENG-3]: per-turn context assembly for the hook command.
      // [CX2-10] Always assembles against the server's OWN registered
      // source — cross-source requests are rejected in the IPC layer via
      // boundSourceId below, and the handler never honors a caller source.
      turn_context: (req) => {
        const reqStartedAt = Date.now();
        return withoutEventLoopTurns(engine, TURN_CONTEXT_CLIENT_TIMEOUT_MS, () => withRequestConfigSnapshot(engine, async () => {
          const rememberCallable = typeof opts.rememberCallable === 'function' ? opts.rememberCallable() : opts.rememberCallable ?? true;
          const pressurePromise = readPressureGate(engine, rememberCallable);
          const context = await turnContextWithBrief(engine, defaultSource, req, turnBriefClock(), turnContextBudgetMs, reqStartedAt, opts.firstSessionLane);
          if (context.bounded_memory?.outcome === 'opaque_unknown') {
            // silent-read-ok: discard in-flight pressure probe after opaque_unknown short-circuit
            pressurePromise.catch(() => undefined);
            return context;
          }
          const pressure = await pressurePromise;
          return { ...context, pressure };
        }));
      },
      // v0.45.7 ambient recall: boundary context pack. Extracted to
      // context-pack-handler.ts (directly testable against a real engine);
      // the runtime owns entity merge, banking, the since-cursor, and the
      // complete-pack-only monotonic cursor advance.
      context_pack: (() => {
        const inner = makeContextPackIpcHandler(engine, defaultSource, {
          ...(opts.firstSessionLane ? { firstSessionLane: opts.firstSessionLane } : {}),
          ...(opts.stdioMember ? { stdioMember: opts.stdioMember } : {}),
          deadlineMs: contextPackBudgetMs,
        });
        return (req, progress) => withoutEventLoopTurns(engine, CONTEXT_PACK_CLIENT_TIMEOUT_MS, () => withRequestConfigSnapshot(engine, () => inner(req, progress)));
      })(),
      ...syncHandlers,
      ...sweepHandlers,
      // GST-4183 3c-B: the harness policy hook's authoritative answer; a lean (read-only) serve cannot hold budgets.
      ...(opts.lean ? {} : { policy_hook: async (req: Parameters<NonNullable<IpcHandlers['policy_hook']>>[0]) => (await import('../core/policy/hook-serve.ts')).policyHookOnServe(engine, cfg, req, new Date(), defaultSource) }),
    };
    const publisher = opts.lean ? null : (await import('../core/policy/served.ts')).startServedPublisher(engine, { config: cfg });
    const serverOpts: Omit<IpcServerOpts, 'secret'> = {
      // The IPC resolve path IS the ambient reflex channel. Logging happens
      // at DELIVERY (post-write), not inside the resolver — a block the
      // client's 250ms budget abandoned was never injected, and counting it
      // would corrupt the volunteered-vs-used precision stats (red-team).
      // Volunteer-stage PROBE resolves (wide ungated pool) are skipped for
      // the same reason: the pool is not injected pointers. NOTE (ship
      // security review): on the PGLite/IPC rung the gated survivors are
      // NOT re-logged anywhere (the client has no engine handle) — openclaw
      // volunteer events cover the direct-Postgres rung only, see
      // reflex.ts. The probe claim is a WIRE FIELD, so it is honored only
      // when the request is volunteer-SHAPED (slug-only suppression + the
      // wide volunteer pool cap): a normal pointer resolve stamping
      // probe:'volunteer' to evade delivery telemetry still logs.
      onDelivered: (block, req) => {
        if (isVolunteerProbeShaped(req)) return;
        logDeliveredReflexPointers(engine, block.pointers);
      },
      // The hook lane's feedback loop (#2095 closed over turn_context):
      // the delivered block's post-trim volunteered pages + pointers land
      // in context_volunteer_events under the request's channel. Body
      // lives in volunteer-events.ts (logTurnContextDeliveryFireAndForget)
      // so the shipped wiring is unit-testable.
      // Wave 5 D5: a delivered brief (UserPromptSubmit or SessionStart) is
      // ledgered for repeat suppression and logged under channel 'brief'.
      onTurnContextDelivered: (result, req) => {
        logTurnContextDeliveryFireAndForget(engine, result, req);
        briefDelivered(engine, defaultSource, result, req.sessionId);
        if (!opts.lean) {
          recordLiveTurnContextEpisodeFireAndForget({
            engine,
            remote: false,
            kind: 'turn_context',
            channel: req.channel,
            sessionId: req.sessionId,
            deliveredCount: (result.volunteered?.length ?? 0) + (result.pointers?.length ?? 0),
          });
        }
      },
      onContextPackDelivered: (result, req) => {
        briefDelivered(engine, defaultSource, result, req.sessionId);
        if (!opts.lean) {
          recordLiveTurnContextEpisodeFireAndForget({
            engine,
            remote: false,
            kind: 'context_pack',
            channel: 'gbrain-hook',
            sessionId: req.sessionId,
            deliveredCount: result.brief?.items.length ?? 0,
          });
        }
      },
      boundSourceId: defaultSource,
      turnContextBudgetMs,
      contextPackBudgetMs,
    };
    // #6647: every socket this serve could not bind (its source socket, the
    // legacy socket) is retried on its own unref'd timer through the same
    // startResolveIpcServer, which still defers to a live or unknown owner
    // (#4896), so a surviving serve takes over only once the owner probes
    // dead. Bind attempts and close() run one at a time per serve; a bind
    // that completes after close() is closed at once. Persistence is never
    // re-set-up here.
    // The sockets under the names earlier releases use (`url-text`) come last, for a hook or plugin not upgraded yet.
    const kinds: Array<(naming: IpcNaming) => string | null> = readSocket
      ? [naming => resolveSocketPathForConfig(socketCfg, 'read', defaultSource, naming)]
      : [naming => resolveSocketPathForConfig(socketCfg, 'resolve', defaultSource, naming), naming => resolveSocketPathForConfig(socketCfg, 'resolve', undefined, naming)];
    const namingOf = new Map<string, IpcNaming>();
    for (const naming of IPC_NAMINGS) for (const kind of kinds) {
      const path = kind(naming);
      if (path && !namingOf.has(path)) namingOf.set(path, naming);
    }
    const slots = [...namingOf]
      .filter(([path]) => !tooLong(path))
      .map(([path, naming]) => ({ path, secret: secretFor(naming), server: null as Server | null, timer: undefined as ReturnType<typeof setTimeout> | undefined }));
    const rebindDelayMs = opts.rebindDelayMs ?? defaultRebindDelayMs;
    let closed = false;
    let lifecycle: Promise<void> = Promise.resolve();
    const serialized = (step: () => Promise<void>): Promise<void> => (lifecycle = lifecycle.then(step, step));
    const bind = async (slot: (typeof slots)[number], retry: boolean): Promise<void> => {
      if (closed || slot.server) return;
      const server = await startResolveIpcServer(slot.path, handlers, { ...serverOpts, secret: slot.secret }).catch(() => null);
      if (closed) { try { server?.close(); } catch { /* noop */ } return; }
      if (!server) { schedule(slot); return; }
      slot.server = server;
      if (retry) process.stderr.write(`[resolve-ipc] took over ${slot.path} after its previous owner exited\n`);
    };
    const schedule = (slot: (typeof slots)[number]): void => {
      if (closed) return;
      slot.timer = setTimeout(() => {
        slot.timer = undefined;
        void serialized(() => bind(slot, true));
      }, rebindDelayMs());
      slot.timer.unref?.();
    };
    await serialized(async () => { for (const slot of slots) await bind(slot, false); });

    const own = slots.find(slot => slot.path === resolveSocket);
    return {
      get server() { return own?.server ?? null; },
      get socketPath() { return own?.server ? resolveSocket : null; },
      ...(persistence ? { persistence } : {}),
      close: () => {
        if (closed) return;
        closed = true;
        for (const slot of slots) clearTimeout(slot.timer);
        // server.close() unlinks the pathname THIS listener bound; never
        // blind-unlink the path — it may belong to a newer live serve (#4896).
        for (const slot of slots) { try { slot.server?.close(); } catch { /* noop */ } }
        publisher?.stop();
        persistence?.close();
      },
    };
  } catch {
    if (persistence) {
      return { server: null, socketPath: null, persistence, close: () => persistence?.close() };
    }
    /* resolve IPC is best-effort; never block serve */
    return NULL_BINDING;
  }
}
