import { PoolStallWatch } from '../core/postgres-engine/pool-stall-watch.ts';
import { installRestartRequiredExit, recordServeTransport, resolveRestartRequiredExitSeconds, SERVE_RESTART_REQUIRED_EXIT_ENV } from './serve-health.ts';
import { SERVE_UNHEALTHY_EXIT_CODE } from '../core/exit-codes.ts';
import type { BrainEngine } from '../core/engine.ts';
import type { IdleUpkeep } from '../core/maintenance/idle.ts';
// C10: `--fail-fast` / GBRAIN_SERVE_FAIL_FAST=1 — exit with the classified envelope instead of status-only/degraded mode (decided in src/cli.ts's connect path; F4's status mode consults it too).
export { serveFailFastRequested, writeServeFailFastEnvelope } from '../core/serve-fail-fast.ts';
import { isEngineDegraded as isEngineDegradedForServe, onEngineRecovered } from '../core/degraded-marker.ts';
import { diagnoseInvalidGbrainHome } from '../core/gbrain-home-guard.ts';
import { statusModeOf } from '../mcp/status-mode.ts';
import { startMcpServer, stdioRpcsInFlightCount, resolveMcpStdioSourceScope, type StdioMcpLifecycle } from '../mcp/server.ts';
import { exitAfterStdoutDrains, installStdioShutdownTriggers, probeWatchdogAvailable, readLiveParentPid, resolveEofDrainMs, type StdioLifecycleDeps } from '../mcp/stdio-lifecycle.ts';
import { markPgliteClosing } from '../core/pglite-lifecycle.ts';
import { drainRegisteredCleanups, registerSignalOwner } from '../core/process-cleanup.ts';
import { PROCESS_LAUNCH_PPID } from '../core/serve-invocation.ts';
// The parent-liveness readers moved to the engine-free stdio lifecycle the thin-client bridge shares.
export { isPidAlive, probeWatchdogAvailable, readLiveParentPid } from '../mcp/stdio-lifecycle.ts';
import { VERB_NAMES } from '../core/verbs.ts';
import { parseStdioMemberFlag } from '../core/stdio-member-flag.ts';
import { RESIDENT_POOL_FLOOR } from '../core/pg-access-classify.ts';
import { redirectStdoutLoggingToStderr } from '../core/console-prefix.ts';
import { startFactsDrainScheduler, type FactsDrainScheduler, type FactsDrainSchedulerOpts } from '../core/facts/drain-scheduler.ts';
import { startMovementWatch, type MovementWatch } from '../core/persistence/sync-movement.ts';
import { startOnePasswordSchedule } from '../core/creds/onepassword-schedule.ts';
import { startServeHeadWatcher } from '../core/serve-head-watcher.ts';
import { startMcpLogPruneTicker, type McpLogPruneTicker, type McpLogPruneTickerOpts } from '../core/mcp-request-log-retention.ts';
import { isReadOnlyServeArgs, readOnlyServeSkipsResidentDuties } from '../core/direct-pool-profile.ts';
import { onForwardProgress } from '../core/forward-progress.ts';
import { foregroundWindow, onForegroundRequest } from '../core/foreground-activity.ts';
import { graduationHandoffRequested, writeServeGraduationEnvelope } from '../core/persistence/graduation-serve-guard.ts';
import { withLocalScope } from '../core/engine-scope-store.ts';
import {
  installLoopStallWatchdog,
  resolveServeStallWatchdogMs,
  SERVE_STALL_WATCHDOG_ENV,
  STALL_DEFAULT_GRACE_MS,
  type LoopStallWatchdogOpts,
  type WatchdogHandle,
} from '../core/process-watchdog.ts';
// #4409: serve-sync-runner is deliberately NOT imported statically. The #4362
// static import put its 370-line module (plus dependency graph) on EVERY serve
// boot — heavy enough for a one-shot client's stdin EOF to win the race against
// the first tool-call response on the plugin path — and it defeated the
// GBRAIN_SERVE_SYNC_IPC=0 kill switch (mcp/server.ts guards only ITS dynamic
// import). The three consumers below (shutdown chain, idle sweep) load it
// lazily; a never-loaded runner trivially has no delegated sync running.
// Guarded by test/serve-stdin-eof-drain.test.ts's source-text check.
type ServeSyncRunnerModule = typeof import('../core/serve-sync-runner.ts');
const loadSyncRunner = (): Promise<ServeSyncRunnerModule> => import('../core/serve-sync-runner.ts');

// Maximum time the stdio path will wait for engine.disconnect() (PGLite
// close + advisory lock release) before forcing exit. Keeps a wedged
// disconnect from trapping the process forever; the abandoned lock dir is
// already covered by the in-process stale-lock check (acquireLock walks
// the dir, sees a dead PID, and removes it).
const CLEANUP_DEADLINE_MS = 5_000;

// Boot-readiness deadline (#3273). A serve process that wedges mid-boot
// (e.g. an MCP boot step that never completes because a configured
// upstream is unreachable) holds the PGLite write lock indefinitely: the
// post-#2348 lock discipline never steals from a live holder, so every
// CLI consumer times out until someone hunts down and kills the PID. If
// the boot makes no progress (no new boot phase, no forward-progress
// note) for this window, we release the engine (dropping the lock) and
// exit non-zero so a supervisor can restart with backoff. A slow boot that
// keeps advancing is never killed: a large brain legitimately boots past
// one window. Env-tunable via GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS; 0 disables.
const DEFAULT_BOOT_TIMEOUT_SECONDS = 60;

// Idle maintenance sweep [ENG-5]: cadence of the stdin-inactivity check.
// Each tick that saw NO stdin data since the previous tick runs a bounded
// sweep (fence reconcile / link+timeline extraction / corpus ingest — see
// src/core/sweep.ts). A tick that saw data just resets the flag, so the
// sweep fires after 10–20 min of true inactivity — the armIdle re-arm
// semantics expressed through the injectable deps.setInterval seam.
const IDLE_SWEEP_INTERVAL_MS = 10 * 60_000;
/** GBRA-156: GBRAIN_SWEEP_IDLE_INTERVAL_MS shortens the cadence for benchmarks that force a sweep beside searches (scripts/bench/production-soak/socket-probe.ts); at least 1 s. */
function idleSweepIntervalMs(): number {
  const n = Number(process.env.GBRAIN_SWEEP_IDLE_INTERVAL_MS);
  return Number.isFinite(n) && n >= 1_000 ? Math.floor(n) : IDLE_SWEEP_INTERVAL_MS;
}

/** GBRA-438: idle upkeep, skipped while a delegated sync owns the event loop (the sweep's rule); loaded lazily, off the boot path. */
function defaultIdleUpkeep(log: (line: string) => void): IdleUpkeep {
  return async (engine, signal, retryParked) => {
    if ((await loadSyncRunner()).isDelegatedSyncRunning()) return;
    const { runIdleUpkeep } = await import('../core/maintenance/idle.ts');
    await runIdleUpkeep(engine, { runner: 'serve', signal, retryParked, log });
  };
}

/**
 * GBRA-438: the stdio serve's idle upkeep, one run at a time. abort() (stdin data), a foreground request or stop()
 * (shutdown) aborts the run in flight. run() never throws.
 */
function idleUpkeepSlot(upkeep: IdleUpkeep): { run(engine: BrainEngine): Promise<void>; abort(): void; stop(): Promise<void> } {
  let running: AbortController | null = null;
  let inflight: Promise<void> | null = null;
  let first = true;
  const abort = (): void => { running?.abort(); };
  const unsubscribe = onForegroundRequest(abort);
  return {
    async run(engine) {
      if (running) return;
      const controller = new AbortController();
      running = controller;
      const retryParked = first;
      first = false;
      let p: Promise<void> | null = null;
      p = (async () => {
        try { await upkeep(engine, controller.signal, retryParked); } catch { /* idle upkeep is best-effort; never kill serve */ }
        finally { running = null; if (inflight === p) inflight = null; }
      })();
      inflight = p;
      await p;
    },
    abort,
    stop() { unsubscribe(); abort(); return inflight ?? Promise.resolve(); },
  };
}

/** GBRA-156: each idle sweep names its start and its duration on stderr, so slow requests can be lined up with it. */
async function loggedIdleSweep(log: (line: string) => void, run: () => Promise<unknown>): Promise<void> {
  const startedAt = Date.now();
  log('[gbrain serve] idle sweep: started');
  try { await run(); } finally { log(`[gbrain serve] idle sweep: finished in ${Date.now() - startedAt} ms`); }
}

// Small per-run budget for idle sweeps: the serve must snap back to
// serving tool calls the moment the client wakes up.
const IDLE_SWEEP_BUDGET_MS = 3_000;
/** How often a PGLite stdio serve checks for a graduation run's intent marker (a stat; plan: at most every 2 s). */
const GRADUATION_HANDOFF_POLL_MS = 2_000;

export interface ServeOptions {
  // Test seam — defaults to the live process. The lifecycle plumbing reads
  // these for stdin EOF detection, signal handlers, and exit, so unit
  // tests can drive end-to-end shutdown via mocked streams without
  // spawning a real Bun process. `exit` is typed as `void` (not `never`)
  // so test stubs that record + return are accepted without casts;
  // `process.exit`'s `never` return is assignable to `void`.
  stdin?: NodeJS.ReadableStream & { isTTY?: boolean };
  signals?: Pick<NodeJS.Process, 'on'>;
  exit?: (code?: number) => void;
  /** Immediate exit used when cleanup deadline fires or disconnect fails (never waits for stdout drain while lock is held). */
  forceExit?: (code?: number) => void;
  /** Test seam for CLEANUP_DEADLINE_MS (defaults to 5_000). */
  cleanupDeadlineMs?: number;
  log?: (msg: string) => void;
  /** Receives the stdio lifecycle's drain-then-shutdown (the graduation hand-off uses it). */
  onShutdownReady?: (shutdown: (reason: string) => void) => void;
  // Test seam: replace startMcpServer to avoid booting the real MCP SDK
  // (which unconditionally attaches a 'data' listener to real
  // process.stdin and would pollute the test runner's stdin handle).
  // Defaults to the real implementation when omitted.
  startMcpServer?: (engine: BrainEngine, opts?: { surface?: 'verbs' | 'core' | 'starter' | 'full'; surfaceSource?: 'env' | 'flag' | 'config' | 'default'; invalidSurfaceEnv?: string; sourceGuard?: boolean; onBootPhase?: (phase: string) => void; access?: 'full' | 'read-only'; advertise?: 'verbs' | 'core' | 'starter' | 'full'; lifecycle?: StdioMcpLifecycle }) => Promise<void>;
  // Test seam for the parent-process watchdog. The default
  // (`readLiveParentPid`) reads the live kernel PPID via `ps` on POSIX
  // because `process.ppid` is captured at process creation and does not
  // refresh on re-parent (Node/Bun parity). On Windows — where the
  // kernel never re-parents, so the cached ppid stays correct — it
  // probes the original parent's liveness with signal-0 instead and
  // reports 0 once the parent is gone. Tests inject a stub so they can
  // simulate the parent dying without spawning ps or re-parenting any
  // real process.
  getParentPid?: () => number;
  // Test seam: replace setInterval/clearInterval so the watchdog can
  // fire deterministically in tests instead of waiting 5s. Defaults to
  // the global timer functions.
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (handle: unknown) => void;
  // Test seam for the one-shot watchdog readiness probe. The default
  // runs `spawnSync('ps', ['-o','ppid=','-p',PID])` on POSIX (signal-0
  // against our own PID on Windows) and returns true on success. Tests
  // inject a stub to simulate ps unavailability (e.g.
  // stripped containers, busybox without procps) without modifying PATH.
  // When the probe returns false, `installStdioLifecycle` skips the
  // watchdog interval entirely and emits a loud stderr line. Without
  // the probe, the original PR's behavior was a silent no-op: every
  // tick fell through to the cached `process.ppid` and the watchdog
  // never fired, while still claiming to be installed.
  probeWatchdog?: () => boolean;
  // v0.34.1 (#870): test seam for the MCP_STDIO=1 piped-stdin guard.
  // When true, runServe skips the stdin 'end'/'close' shutdown hooks
  // because the wrapping gateway (OpenClaw bundle-mcp, others) pipes the
  // JSON-RPC handshake and closes stdin immediately. Signal handlers and
  // transport.onclose still cover legitimate shutdown.
  // Defaults to `process.env.MCP_STDIO === '1'` when omitted.
  mcpStdio?: boolean;
  // Test seam for the boot-readiness deadline (#3273). Milliseconds.
  // Defaults to GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS (seconds; 60 when
  // unset, 0 disables) when omitted.
  bootTimeoutMs?: number;
  // Test seam for the boot-readiness deadline's clock and timers, so tests
  // drive the no-progress window without real time. Defaults to Date.now and
  // unref'd global timers.
  bootClock?: { now: () => number; setTimeout: (fn: () => void, ms: number) => unknown; clearTimeout: (handle: unknown) => void };
  // Test seam for the idle maintenance sweep [ENG-5]. Replaces the sweep
  // body so unit tests can assert timer wiring without importing the real
  // sweep core (which opens engine work). Defaults to a lazy-imported
  // runMaintenanceSweep with a small budget.
  sweep?: (engine: BrainEngine) => Promise<unknown>;
  // Test seam for idle upkeep (GBRA-438): one run with the abort signal stdin
  // data or a foreground request trips. Defaults to runIdleUpkeep as runner
  // 'serve' (on and due only, small budget, never at boot); retryParked is true on the process's first run.
  upkeep?: IdleUpkeep;
  // Kill switch seam for the idle sweep. Defaults to
  // `process.env.GBRAIN_SWEEP !== '0'` when omitted.
  sweepEnabled?: boolean;
  // Test seam for the --http lane (#4281): replaces the dynamically imported
  // runServeHttp so the stall-watchdog arm/dispose ordering can be asserted
  // without booting the real OAuth server. Type-only reference to
  // serve-http.ts — erased at compile time, so the lazy runtime import stays.
  runServeHttp?: (typeof import('./serve-http.ts'))['runServeHttp'];
  /** `--http` recovery from status-only mode: the listener the status server already bound (serve-http-status.ts). */
  adoptServer?: import('./serve-http-listen.ts').AdoptableServer;
  // Test seam (X8): replaces armCorpusDrain on the --http lane.
  armCorpusDrain?: (typeof import('../core/sweep.ts'))['armCorpusDrain'];
  // Test seam (#4281): replaces installLoopStallWatchdog.
  installStallWatchdog?: (o: LoopStallWatchdogOpts) => WatchdogHandle;
  // Test seam (#4281) for the loop-stall threshold in ms; 0 = off. Defaults
  // to resolveServeStallWatchdogMs(GBRAIN_SERVE_STALL_WATCHDOG_MS) — opt-in,
  // 15s floor, garbage values warn and stay off.
  stallWatchdogMs?: number;
  // Test seam (#4409): live in-flight stdio RPC count consulted by the
  // stdin-EOF drain and the --stdio-idle-timeout watch. Defaults to
  // mcp/server.ts's stdioRpcsInFlightCount.
  pendingRpcs?: () => number;
  // Test seam (#4409): stdin-EOF drain bound in ms; 0 = immediate shutdown
  // (pre-#4409 behavior). Defaults to GBRAIN_SERVE_EOF_DRAIN_MS (30s when
  // unset; lenient parse).
  eofDrainMs?: number;
  // Test seam for the automatic facts drain (src/core/facts/drain-scheduler.ts):
  // false disables it; an object overrides its timer and run body.
  factsDrain?: false | Pick<FactsDrainSchedulerOpts, 'run' | 'tickMs' | 'maxGapMs' | 'now'>;
  // Test seam for the request-log retention ticker (src/core/mcp-request-log-retention.ts): false disables it; an object overrides its timer.
  mcpLogPrune?: false | Pick<McpLogPruneTickerOpts, 'setInterval' | 'clearInterval' | 'tickMs'>;
}

/**
 * Teardown for the HTTP serve path, reached once the server lifecycle resolves.
 *
 * `serve` deliberately skips both `finishCliTeardown` and the force-exit seam,
 * so simply returning here leaves the never-disconnected engine's handles
 * keeping an orphaned process alive — port released, but the PID still owning
 * the PGLite write lock, which blocks every later CLI write. Disconnect first
 * (checkpoint / pool drain) so the store is not left needing recovery, raced
 * against the same deadline the stdio path uses in case a wedged WASM close
 * would otherwise trap us.
 *
 * Extracted and seam-injected because this — not the socket severing in
 * serve-http.ts — is the half that actually closes the orphan, and it was
 * previously unreachable from a test.
 *
 * ponytail: on SIGTERM this races process-cleanup's own exit(143) and loses,
 * because that path does not await a disconnect. That is the outcome we want.
 * Plumb a settle-reason through `runServeHttp` if it ever needs to be
 * guaranteed rather than merely reliable.
 */
export async function finishHttpServe(
  engine: Pick<BrainEngine, 'disconnect'>,
  opts: Pick<ServeOptions, 'exit' | 'log'> & { deadlineMs?: number } = {},
): Promise<void> {
  const exit = opts.exit ?? ((code?: number) => process.exit(code));
  const log = opts.log ?? ((msg: string) => console.error(msg));
  const deadlineMs = opts.deadlineMs ?? CLEANUP_DEADLINE_MS;

  let exited = false;
  const exitOnce = (code: number) => {
    if (exited) return;
    exited = true;
    exit(code);
  };

  const deadline = setTimeout(() => {
    log(`GBrain MCP server: cleanup deadline (${deadlineMs}ms) exceeded — forcing exit`);
    exitOnce(0);
  }, deadlineMs);
  deadline.unref?.();

  try {
    await (await import('../core/facts/queue.ts')).stopFactsQueueForExit();
    await engine.disconnect();
  } catch (err: unknown) {
    log(`GBrain MCP server: cleanup error: ${err instanceof Error ? err.message : String(err)}`);
  }
  clearTimeout(deadline);
  // `process.exit` never returns, so the guard is inert in production. It
  // matters for the injected seam: a disconnect that outlives the deadline
  // must not exit a second time.
  exitOnce(0);
}

const SERVE_DIRECT_ROUTE_CHECK_TIMEOUT_MS = 2500;

/** #13130: verify an active Postgres direct route reaches the same database before starting resident consumers. */
async function verifyServeDirectRoute(engine: BrainEngine, args: string[]): Promise<void> {
  if (readOnlyServeSkipsResidentDuties(isReadOnlyServeArgs(args), engine.kind)) return;
  const cm = (engine as unknown as {
    connectionManager?: {
      isDualPoolActive?: () => boolean;
      verifyDirectRoute?: (opts?: { timeoutMs?: number }) => Promise<void>;
    } | null;
  }).connectionManager;
  if (!cm?.isDualPoolActive?.() || !cm.verifyDirectRoute) return;
  try {
    await cm.verifyDirectRoute({ timeoutMs: SERVE_DIRECT_ROUTE_CHECK_TIMEOUT_MS });
  } catch (err: unknown) {
    if (err && typeof err === 'object' && (err as { code?: unknown }).code === 'direct_database_mismatch') {
      throw err;
    }
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`GBrain MCP server: direct-route startup check deferred (${msg}); continuing on database_url.`);
  }
}

/** gbrain serve (stdio and --http) runs in a local scope, so its own AI calls use the process gateway (engine-scope.ts). */
export function runServe(engine: BrainEngine, args: string[] = [], opts: ServeOptions = {}) {
  return withLocalScope(async () => {
    await verifyServeDirectRoute(engine, args);
    return serveBrain(engine, args, opts);
  });
}

async function serveBrain(
  engine: BrainEngine,
  args: string[],
  opts: ServeOptions,
) {
  // v0.26+: --http dispatches to the full OAuth 2.1 server (serve-http.ts)
  // with admin dashboard, scope enforcement, SSE feed, and the requireBearerAuth
  // middleware. Master's simpler startHttpTransport from v0.22.7 is superseded
  // — the OAuth provider in serve-http.ts handles bearer auth via verifyAccessToken with legacy access_tokens fallback (so v0.22.7 callers
  // that used `gbrain auth create` keep working unchanged).
  const isHttp = args.includes('--http');
  (await import('../core/pglite-event-loop.ts')).shareEventLoop(engine);
  // Wakeshift (docs/guides/wakeshift.md): the 5 s wake drainer for stdio and HTTP alike; a no-op tick while reporting back is off.
  const wakeDrain = (await import('../core/wakeshift/drain.ts')).startWakeDrain(engine);
  // #7082: a keyword statement that timed out is re-run in the background so its skip ends once the cache is warm.
  (await import('../core/postgres-engine/keyword-timeout-cache.ts')).setKeywordTimeoutReruns(true);

  // MEMORY_VERBS v1: tool-surface mode. stdio: GBRAIN_SURFACE > --surface >
  // config `mcp_surface` > 'full'; --http ignores GBRAIN_SURFACE (an HTTP
  // ceiling never widens without an explicit --surface restart).
  // 'verbs' exposes exactly the seven protocol verbs (the quickstart surface);
  // 'starter' the ~20-op daily-driver set; 'full' keeps every operation.
  const { CORE_OPS, defaultFullSurfaceWarning, parseSurfaceFlag, parseAdvertiseFlag, resolveSurfaceWithSource, resolveStdioSurface, parseAccessFlag, SURFACE_SOURCE_LABEL } = await import('../mcp/surface.ts');
  const { MERGED_CONFIG_BY_ENGINE } = await import('../core/config.ts'); const { tryLoadConfig } = await import('../cli/safe-config.ts');
  const surfaceFlag = parseSurfaceFlag(args);
  const advertise = parseAdvertiseFlag(args);
  const resolved = isHttp ? resolveSurfaceWithSource(surfaceFlag, tryLoadConfig()) : resolveStdioSurface(surfaceFlag, tryLoadConfig());
  const surface = resolved.surface;
  if (isHttp && process.env.GBRAIN_SURFACE) {
    console.error('[gbrain serve] GBRAIN_SURFACE is ignored with --http: the HTTP surface ceiling is set by --surface (or config mcp_surface); GBRAIN_MCP_FORCE_SURFACE narrows it.');
  }
  if (resolved.invalidEnv !== undefined) {
    console.error(`[gbrain serve] ignoring GBRAIN_SURFACE="${resolved.invalidEnv}" (use verbs | core | starter | full)`);
  }
  console.error(`[gbrain serve] surface=${surface} (source: ${SURFACE_SOURCE_LABEL[resolved.source]})${advertise ? ` advertise=${advertise}` : ''}`);
  if (resolved.source === 'default' && surface === 'full') {
    console.error(defaultFullSurfaceWarning({ isHttp, advertise }));
  }
  void (await import('../core/serve-behavior-notice.ts')).logServeBehaviorNotice(engine, tryLoadConfig());
  // brain_ref for `gbrain engine status --probe`, which cannot open a PGLite brain this serve holds (serve-brain-ref.ts).
  void import('./serve-brain-ref.ts').then(m => m.recordServeBrainRefAtStart(engine)).catch(() => undefined);
  // #6543 (A6): serve's stuck, desync and recovery events go to the pool-recovery audit `doctor --only pool_reap_health` reads.
  if (engine.kind === 'postgres') {
    const { logPoolRecovery } = await import('../core/audit/pool-recovery-audit.ts');
    (await import('../core/pool-gauge.ts')).setPoolIncidentAudit((kind, detail) => logPoolRecovery(kind, undefined, detail));
  }
  // #6383: the pool stall line (Postgres only; the watch reports nothing for an engine without pool numbers).
  if (engine.kind === 'postgres') new PoolStallWatch(engine, (line) => console.error(line)).start();
  // #6543: the read pool's transport facts, logged once and kept for /health?deep=1; the opt-in unhealthy exit.
  if (engine.kind === 'postgres') void recordServeTransport(engine, (line) => console.error(line));
  const restartRequiredExitSeconds = resolveRestartRequiredExitSeconds(process.env[SERVE_RESTART_REQUIRED_EXIT_ENV]);
  if (restartRequiredExitSeconds !== null) {
    installRestartRequiredExit(engine, restartRequiredExitSeconds, { log: (line) => console.error(line), exit: opts.exit ?? ((code: number) => { process.exit(code); }) });
    console.error(`[gbrain serve] ${SERVE_RESTART_REQUIRED_EXIT_ENV}=${restartRequiredExitSeconds}: exits ${SERVE_UNHEALTHY_EXIT_CODE} after persistence_restart_required holds that long (at most 3 self-exits per hour)`);
  }
  // #4768: stdio read-only access ceiling. HTTP refuses it: per-token grants
  // (auth rescope-token --operations / rescope-client) are its operation control.
  const access = parseAccessFlag(args);
  if (access === 'read-only' && isHttp) {
    throw new Error('--access read-only applies to stdio serve only; for HTTP narrow each token with ' +
      'gbrain auth rescope-token <name> --operations <op,...> (see docs/mcp/ADMIN.md#read-only-stdio-serve)');
  }
  if (args.some(a => a.split('=')[0] === '--save-to')) throw new Error('--save-to works on a rust-next brain only; on this one GBRAIN_SOURCE names the source that a stdio serve reads and saves to');
  // GST-363: --stdio-member binds this one stdio server (the harness entry that starts it) to one member.
  const stdioMember = parseStdioMemberFlag(args);
  if (stdioMember !== undefined && isHttp) {
    throw new Error('--stdio-member binds a stdio serve only; over HTTP bind each key to its person with ' +
      'gbrain auth create <name> --member <id> (or gbrain auth rescope --token <name> --member <id>)');
  }
  const sharedHarness = stdioMember !== undefined ? (await import('./setup-serves.ts')).sharedStdioHarness() : null;
  if (sharedHarness) {
    throw new Error(`--stdio-member refused: ${sharedHarness} is installed on this host, and its sessions serve several people, so serve does not start a stdio server bound to one member here; remove the flag from this harness entry (gbrain setup claude-code|codex --no-stdio-member) and give each person their own key over HTTP (gbrain serve --http with gbrain auth create <name> --member <id>)`);
  }

  // --source-guard (plugin lanes, EV1): fail-closed write routing for
  // user-global serves whose cwd is meaningless (plugin snapshots). Write/
  // admin ops error actionably unless the source resolution tier proves the
  // binding is deliberate or unambiguous — sole-source brains are a pure
  // no-op. Stdio-only: the OAuth HTTP path scopes writes per token instead.
  const sourceGuard = args.includes('--source-guard');
  // Opt-in warm CLI socket (core/cli-socket/server.ts): off, the serve loads nothing and reads nothing for it.
  const cliSocketOn = args.includes('--cli-socket') || MERGED_CONFIG_BY_ENGINE.get(engine)?.serve_cli_socket === true;
  // Opt-in Google token socket (core/google-socket/server.ts, file-plane google.mint_socket): off, the serve loads none of it.
  const googleSocketOn = (await import('../core/config.ts')).loadConfigFileOnly()?.google?.mint_socket === true;
  // Opt-in vector index prewarm (core/vector-prewarm.ts): off, the serve loads nothing and reads nothing for it.
  if (MERGED_CONFIG_BY_ENGINE.get(engine)?.serve_vector_prewarm === true) {
    void import('../core/vector-prewarm.ts').then(m => m.prewarmAtServeStart(engine, opts.log ?? ((msg: string) => console.error(msg))));
  }
  if (sourceGuard && isHttp) {
    // Loud posture warning (the --log-full-params precedent): the guard is a
    // stdio-lane mechanism; HTTP writes are scoped per token instead. An
    // operator who passed the flag believing fail-closed routing is active
    // must not discover otherwise silently.
    console.error(
      '[gbrain serve] WARNING: --source-guard applies to the stdio lane only and is IGNORED with --http — ' +
        'HTTP writes are scoped by per-token grants (access_tokens.permissions), not the tier guard.',
    );
  }

  if (isHttp) {
    const ttlIdx = args.indexOf('--token-ttl');
    // auth.ts reaches the whole operations graph; only --http needs it.
    const { parseTokenTtl } = await import('./auth.ts');
    const tokenTtl = ttlIdx >= 0 ? parseTokenTtl(args[ttlIdx + 1] ?? '', 'Omit the flag for the 3600-second default.') : 3600;
    const port = (await import('./serve-http-listen.ts')).parseServePort(args);

    // #1353: --enable-dcr-insecure opts into the consent-bypassing
    // client_credentials grant on the DCR path. It implies --enable-dcr (you
    // can't allow insecure DCR clients without DCR). Plain --enable-dcr keeps
    // the secure default: DCR clients are authorization_code (consent-bearing).
    const enableDcrInsecure = args.includes('--enable-dcr-insecure');
    const enableDcr = args.includes('--enable-dcr') || enableDcrInsecure;

    const publicUrlIdx = args.indexOf('--public-url');
    const publicUrl = publicUrlIdx >= 0 ? args[publicUrlIdx + 1] : undefined;

    // F8 escape hatch: --log-full-params writes raw payloads to mcp_request_log
    // and the admin SSE feed instead of redacted summaries. Off by default
    // (privacy-first); operators running gbrain on their own laptop can flip
    // it on for debug visibility. Loud startup warning fires in serve-http.ts
    // when set so the posture change is visible in stderr.
    const logFullParams = args.includes('--log-full-params');

    // v0.34.1 (#864, D11): `--bind HOST` lets operators choose the network
    // interface to listen on. When unset, runServeHttp defaults to 127.0.0.1
    // (loopback) — server operators who need remote access pass
    // `--bind 0.0.0.0` (or a specific interface IP). `bind` is intentionally
    // left undefined here when the flag is absent so the WARN-on-public-url
    // path in serve-http can distinguish "operator chose loopback explicitly"
    // from "operator didn't set the flag at all."
    const bindIdx = args.indexOf('--bind');
    const bind = bindIdx >= 0 ? args[bindIdx + 1] : undefined;

    // v0.36.x #1024: suppress the printed admin bootstrap token. Pair with
    // GBRAIN_ADMIN_BOOTSTRAP_TOKEN for production deployments that don't
    // want the value leaking into log aggregators on every supervisor
    // restart.
    const suppressBootstrapToken = args.includes('--suppress-bootstrap-token');

    // #2624: by default the generated token only prints on an interactive
    // TTY (never into container log storage). --print-admin-token forces the
    // raw value even on a non-TTY start.
    const printAdminToken = args.includes('--print-admin-token');

    // `??` short-circuits, so the real module only loads when no seam is injected.
    const runHttp = opts.runServeHttp ?? (await import('./serve-http.ts')).runServeHttp;

    // Loop-stall watchdog (#4281): opt-in via GBRAIN_SERVE_STALL_WATCHDOG_MS.
    // A serve wedged in a synchronous spin can't answer requests OR run its
    // own SIGTERM cleanup (process-cleanup.ts needs a live loop), so it holds
    // the PGLite write lock hostage — the serve-shaped twin of the #1633 sync
    // incident. The watchdog worker (own OS thread) is petted by the main
    // loop; sustained lag ≥ stall latches one SIGTERM (graceful chance),
    // lag ≥ stall+grace SIGKILLs. Armed around runServeHttp ONLY: the stdio
    // lane has its own lifecycle above, and finishHttpServe below carries its
    // own cleanup deadline.
    const httpLog = opts.log ?? ((msg: string) => console.error(msg));
    const stallMs = opts.stallWatchdogMs ?? resolveServeStallWatchdogMs(process.env[SERVE_STALL_WATCHDOG_ENV], httpLog);
    let stallWatchdog: WatchdogHandle | null = null;
    if (stallMs > 0) {
      const installStall = opts.installStallWatchdog ?? installLoopStallWatchdog;
      stallWatchdog = installStall({ stallMs, graceMs: STALL_DEFAULT_GRACE_MS, label: 'serve-http-stall', onWarn: httpLog });
      if (stallWatchdog.active) {
        httpLog(
          `[serve-http-stall] loop-stall watchdog armed: SIGTERM after ${stallMs}ms of main-loop stall, ` +
          `SIGKILL ${STALL_DEFAULT_GRACE_MS}ms later (${SERVE_STALL_WATCHDOG_ENV}; 0 disables)`,
        );
      }
    }

    // X8 (D18): the HTTP serve's corpus drain — a stdio serve sweeps on idle,
    // `--http` never did, so refused harvests and session-end corpus files
    // waited for a hand-run sweep and then for retention GC.
    const { armCorpusDrain } = await import('../core/sweep.ts');
    const corpusDrain = (opts.armCorpusDrain ?? armCorpusDrain)(engine, { sourceId: process.env.GBRAIN_SOURCE || undefined });
    // GBRA-438: the HTTP serve's idle tick (it had none): free upkeep when due, keyed on /mcp request activity.
    // Same kill switch as the stdio serve's idle tick (GBRAIN_SWEEP=0); HTTP refuses --access read-only, so it is never lean.
    const idleUpkeep = (opts.sweepEnabled ?? (process.env.GBRAIN_SWEEP !== '0')) ? (await import('../core/maintenance/idle.ts')).armIdleUpkeep(engine, {
      intervalMs: idleSweepIntervalMs(),
      setInterval: opts.setInterval ?? ((fn, ms) => setInterval(fn, ms)),
      clearInterval: opts.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>)),
      upkeep: opts.upkeep ?? defaultIdleUpkeep(httpLog),
    }) : null;
    const mcpLogPrune = installMcpLogPrune(engine, opts, httpLog, () => false);

    const cliSocket = cliSocketOn ? await (await import('../core/cli-socket/server.ts')).startCliSocket(engine, httpLog) : null;
    const googleSocket = googleSocketOn ? await (await import('../core/google-socket/server.ts')).startGoogleSocketForServe(httpLog) : null;
    try {
      await runHttp(engine, { port, tokenTtl, enableDcr, enableDcrInsecure, publicUrl, logFullParams, bind, suppressBootstrapToken, printAdminToken, surface, ...(advertise ? { advertise } : {}), adoptServer: opts.adoptServer });
    } finally {
      stallWatchdog?.dispose();
      corpusDrain?.cancel();
      idleUpkeep?.stop();
      mcpLogPrune?.stop();
      wakeDrain.stop();
      cliSocket?.close();
      googleSocket?.close();
    }

    await finishHttpServe(engine, opts);
    return;
  }

  // stdio path — install lifecycle handlers BEFORE startMcpServer so that
  // an early stdin EOF (parent died before our first read) can still
  // trigger graceful release of the PGLite write lock held by `engine`.
  // The HTTP / OAuth path above has its own lifecycle in serve-http.ts
  // and is intentionally NOT wired into this stdio plumbing.
  console.error(
    surface === 'verbs'
      // v0.45.7: count derives from VERB_NAMES (7 with context_pack + delta)
      // so the banner can't drift from the frozen set again.
      ? `Starting GBrain MCP server (stdio) — serving ${VERB_NAMES.length} memory verbs (MEMORY_VERBS v1)...`
      : surface === 'core'
        ? `Starting GBrain MCP server (stdio${access === 'read-only' ? ', read-only' : ''}) — serving ${CORE_OPS.size} core memory tools...`
        : `Starting GBrain MCP server (stdio${access === 'read-only' ? ', read-only' : ''})...`,
  );

  // stdout is reserved for JSON-RPC frames from here on. Ops that run
  // in-process (sync_brain -> performSync -> embed --stale) emit progress
  // via slog/console.log, which would otherwise land on stdout and make
  // the MCP client log "Failed to parse JSONRPC message" for every line.
  redirectStdoutLoggingToStderr();

  const stdioLifecycle = installStdioLifecycle(engine, args, installGraduationHandoff(engine, opts), wakeDrain);
  if (stdioLifecycle.lifecycle.isShuttingDown()) return stdioLifecycle.waitForShutdown();
  const start = opts.startMcpServer ?? startMcpServer;

  // Boot-readiness deadline (#3273): never sit on the PGLite write lock
  // forever with a boot that never completes. On expiry: log, release the
  // engine (drops the lock), exit non-zero so supervisors restart with
  // backoff. The disconnect itself is raced against CLEANUP_DEADLINE_MS,
  // same as the graceful-shutdown path, so a wedged WASM close can't trap
  // us either.
  const bootTimeoutMs = opts.bootTimeoutMs ?? resolveBootTimeoutMs();
  const clock = opts.bootClock ?? {
    now: () => Date.now(),
    setTimeout: (fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; },
    clearTimeout: (h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>),
  };
  let bootDeadline: unknown = null;
  let bootPhase = 'starting';
  let bootProgressAt = clock.now();
  const bootStartedAt = bootProgressAt;
  const stopProgressWatch = bootTimeoutMs > 0 ? onForwardProgress(() => { bootProgressAt = clock.now(); }) : () => {};
  if (bootTimeoutMs > 0) {
    const log = opts.log ?? ((msg: string) => console.error(msg));
    const exit = opts.exit ?? ((code?: number) => { process.exit(code); });
    const fire = () => {
      log(formatBootTimeout(bootTimeoutMs, bootPhase, engine, clock.now() - bootStartedAt));
      const cleanup = setTimeout(() => { exit(1); }, CLEANUP_DEADLINE_MS);
      cleanup.unref?.();
      Promise.resolve()
        .then(() => engine.disconnect())
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          log(`GBrain MCP server: boot-deadline cleanup error: ${msg}`);
        })
        .finally(() => {
          clearTimeout(cleanup);
          exit(1);
        });
    };
    // The window measures time WITHOUT progress: each check re-arms for
    // whatever remains of the window since the last phase change or
    // progress note, and fires only once a full window passed without one.
    const check = () => {
      const idle = clock.now() - bootProgressAt;
      if (idle >= bootTimeoutMs) { fire(); return; }
      bootDeadline = clock.setTimeout(check, bootTimeoutMs - idle);
    };
    bootDeadline = clock.setTimeout(check, bootTimeoutMs);
  }

  try {
    await start(engine, { surface, surfaceSource: resolved.source, ...(resolved.invalidEnv !== undefined ? { invalidSurfaceEnv: resolved.invalidEnv } : {}), ...(sourceGuard ? { sourceGuard } : {}), onBootPhase: phase => { bootPhase = phase; bootProgressAt = clock.now(); }, ...(access === 'read-only' ? { access } : {}), ...(advertise ? { advertise } : {}), ...(stdioMember !== undefined ? { stdioMember } : {}), lifecycle: stdioLifecycle.lifecycle });
    // `--stdio-idle-timeout` arms its timer during lifecycle installation,
    // but its stdin activity listener must wait until startMcpServer has
    // attached the MCP SDK transport listener. Attaching any `data` listener
    // earlier flips stdin into flowing mode and can consume a fast client's
    // initialize frame before the SDK sees it.
    stdioLifecycle.activateIdleActivityTracking();
    // Opt-in warm CLI socket; bound after the stdout redirect so a request's captured console output keeps its stream.
    if (cliSocketOn) void import('../core/cli-socket/server.ts')
      .then(m => m.startCliSocket(engine, opts.log ?? ((msg: string) => console.error(msg))))
      .then(sock => { if (sock) stdioLifecycle.setCliSocket(sock); });
  } catch (err) {
    if (stdioLifecycle.lifecycle.isShuttingDown()) return stdioLifecycle.waitForShutdown();
    stdioLifecycle.disposeOnBootFailure();
    wakeDrain.stop();
    throw err;
  } finally {
    if (bootDeadline) clock.clearTimeout(bootDeadline);
    stopProgressWatch();
  }
  // startMcpServer returns after the SDK has wired up its stdin 'data'
  // listener (and completed its engine-dependent boot); that listener keeps
  // the event loop alive. We deliberately do NOT add `await new Promise(()
  // => {})` here — it would block this async frame and stop the lifecycle
  // hooks from being able to call process.exit() cleanly.
}

/**
 * #5205: the boot-deadline line names the boot phase that never finished and
 * the engine's pool pressure, so a pool below the resident floor reads as a
 * pool problem instead of a provider-endpoint one.
 */
function formatBootTimeout(timeoutMs: number, phase: string, engine: BrainEngine, elapsedMs: number): string {
  let pool: { tracked: Record<string, number>; poolMax: number | null } | null = null;
  try { pool = (engine as { getPoolDiagnostics?: () => typeof pool }).getPoolDiagnostics?.() ?? null; } catch { /* diagnostic only */ }
  const inFlight = pool ? Object.values(pool.tracked).reduce((sum, n) => sum + n, 0) : 0;
  const max = pool?.poolMax ?? null;
  const starved = max !== null && (max < RESIDENT_POOL_FLOOR || inFlight >= max);
  const poolText = max === null ? '' : ` pool=${inFlight}/${max} tracked checkouts${max < RESIDENT_POOL_FLOOR ? ` (below the resident floor of ${RESIDENT_POOL_FLOOR})` : ''}`;
  const fix = starved
    ? `export GBRAIN_POOL_SIZE=${RESIDENT_POOL_FLOOR} (and size the pooler for every resident process)`
    : 'check configured provider endpoints, or export GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS=<seconds> (0 disables)';
  return `GBrain MCP server: boot did not complete — no boot progress for ${timeoutMs}ms (${Math.round(elapsedMs / 1000)}s since boot started); releasing DB lock and exiting so other consumers unblock. `
    + `code=serve_boot_timeout phase=${phase}${poolText}; cause: ${starved ? 'the connection pool is too small or saturated for a resident serve' : `boot stalled in ${phase}`}; `
    + `fix: ${fix}; docs: docs/ENGINES.md#serve-boot-timeout`;
}

// Env resolution for the boot deadline. Lenient (warn + default) rather
// than throw: this is an incident-time escape hatch, and a typo'd env var
// must not turn a boot-safety net into a boot failure of its own.
function resolveBootTimeoutMs(): number {
  const raw = process.env.GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS;
  if (raw === undefined || raw.trim() === '') return DEFAULT_BOOT_TIMEOUT_SECONDS * 1000;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) {
    console.error(
      `[gbrain serve] ignoring invalid GBRAIN_SERVE_BOOT_TIMEOUT_SECONDS=${JSON.stringify(raw)} — using default ${DEFAULT_BOOT_TIMEOUT_SECONDS}s`,
    );
    return DEFAULT_BOOT_TIMEOUT_SECONDS * 1000;
  }
  return n * 1000;
}

/**
 * Engine graduation hand-off (§13): a PGLite stdio serve polls (a stat every
 * 2 s) for another live run's intent marker. On one it writes the
 * graduation_in_progress envelope and takes the lifecycle's drain-then-shutdown
 * (in-flight requests finish, bounded; the engine closes and releases the
 * brain); the process exits 75 so a supervisor relaunch (which exits the same
 * way while the marker stands) is distinguishable from a clean stop.
 */
function installGraduationHandoff(engine: BrainEngine, opts: ServeOptions): ServeOptions {
  if (engine.kind !== 'pglite') return opts;
  const exit = opts.exit ?? exitAfterStdoutDrains();
  const rawForceExit = opts.forceExit ?? opts.exit ?? ((code?: number) => { process.exit(code); });
  const log = opts.log ?? ((msg: string) => console.error(msg));
  let handoffExit: number | null = null;
  let shutdown: ((reason: string) => void) | null = null;
  const timer = setInterval(() => {
    if (handoffExit !== null || !shutdown || isEngineDegradedForServe(engine)) return;
    const request = graduationHandoffRequested();
    if (!request) return;
    clearInterval(timer);
    log('GBrain MCP server: an engine graduation run asked for this brain; handing it over.');
    handoffExit = writeServeGraduationEnvelope(request, (s) => log(s.trimEnd()));
    shutdown('graduation-handoff');
  }, GRADUATION_HANDOFF_POLL_MS);
  timer.unref?.();
  return {
    ...opts,
    exit: (code?: number) => exit(handoffExit ?? code),
    forceExit: (code?: number) => rawForceExit(handoffExit ?? code),
    onShutdownReady: (fn) => { shutdown = fn; opts.onShutdownReady?.(fn); },
  };
}

/**
 * Automatic facts drain (Foundations 2, Lane D): PGLite has no job worker, so
 * the resident serve runs queued facts-absorb jobs on its own unref'd timer,
 * bounded per run and per day. Activity is read from stdin 'data' chunks
 * through a listener attached on the first tick (same reason as the idle
 * sweep: never before the SDK transport attaches). Opt out with
 * `gbrain config set facts.extraction_enabled false` or `GBRAIN_SWEEP=0`.
 */
function installFactsDrain(engine: BrainEngine, opts: ServeOptions, deps: StdioLifecycleDeps, shuttingDown: () => boolean): FactsDrainScheduler | null {
  if (opts.factsDrain === false || engine.kind !== 'pglite') return null;
  let lastStdinDataAt = 0;
  let listenerAttached = false;
  return startFactsDrainScheduler(engine, {
    owner: 'serve',
    env: process.env,
    ...(opts.factsDrain ?? {}),
    setInterval: deps.setInterval,
    clearInterval: deps.clearInterval,
    log: (line) => deps.log(line),
    lastActivityAt: () => {
      if (listenerAttached) return lastStdinDataAt;
      listenerAttached = true;
      deps.stdin.on('data', () => { lastStdinDataAt = Date.now(); });
      return Number.MAX_SAFE_INTEGER;
    },
    canRun: async () => !shuttingDown() && !isEngineDegradedForServe(engine) && !(await loadSyncRunner()).isDelegatedSyncRunning(),
  });
}

/**
 * #6317 (B4): the facts drain plus the movement watch (one `[gbrain notice]`
 * when a managed source's sync data stops moving; reader in
 * persistence/sync-movement.ts), stopped together at shutdown. #6858 ask 6:
 * the on-commit HEAD watcher (`sync.on_commit`, core/serve-head-watcher.ts)
 * stops with them, before shutdownDelegatedSync aborts the sync it started.
 */
/** #6770: the PGLite lock owner's request-log retention prune, hourly (a no-op on Postgres or while retention is off). */
function installMcpLogPrune(engine: BrainEngine, opts: ServeOptions, log: (line: string) => void, shuttingDown: () => boolean): McpLogPruneTicker | null {
  if (opts.mcpLogPrune === false) return null;
  return startMcpLogPruneTicker(engine, { log, ...(opts.mcpLogPrune ?? {}),
    canRun: async () => !shuttingDown() && !isEngineDegradedForServe(engine) && !(await loadSyncRunner()).isDelegatedSyncRunning() });
}

function installResidentTickers(engine: BrainEngine, opts: ServeOptions, deps: StdioLifecycleDeps, shuttingDown: () => boolean): { stop(): Promise<void> } {
  const factsDrain = installFactsDrain(engine, opts, deps, shuttingDown);
  const mcpLogPrune = installMcpLogPrune(engine, opts, deps.log, shuttingDown);
  // The watch keeps its own unref'd timer: the injected lifecycle timers are the parent watchdog's and the idle sweep's, which tests count.
  const movementWatch: MovementWatch = startMovementWatch(engine, { log: deps.log });
  const headWatcher = startServeHeadWatcher(engine, { log: deps.log });
  const onePassword = startOnePasswordSchedule({ log: deps.log });
  return { stop: async () => { onePassword.stop(); const settledHead = headWatcher.stop(); const settledFacts = factsDrain?.stop(); movementWatch.stop(); mcpLogPrune?.stop(); await Promise.allSettled([settledHead, settledFacts]); } };
}

function armResidentTickers(
  engine: BrainEngine,
  opts: ServeOptions,
  deps: StdioLifecycleDeps,
  lean: boolean,
  isClosing: () => boolean,
  assign: (handle: { stop(): Promise<void> } | null) => void,
): void {
  if (isClosing() || lean || diagnoseInvalidGbrainHome() !== null) {
    assign(null);
    return;
  }
  if (statusModeOf(engine) !== null && isEngineDegradedForServe(engine)) {
    assign(null);
    let armed = false;
    onEngineRecovered(engine, () => {
      if (!armed && !isClosing() && diagnoseInvalidGbrainHome() === null) {
        armed = true;
        assign(installResidentTickers(engine, opts, deps, isClosing));
      }
    });
    return;
  }
  assign(installResidentTickers(engine, opts, deps, isClosing));
}

function installStdioLifecycle(
  engine: BrainEngine,
  args: string[],
  opts: ServeOptions,
  wakeDrain: { stop(): void },
): {
  activateIdleActivityTracking: () => void;
  lifecycle: StdioMcpLifecycle;
  setCliSocket: (sock: { close(): void }) => void;
  disposeOnBootFailure: () => void;
  waitForShutdown: () => Promise<void>;
} {
  const deps: StdioLifecycleDeps = {
    stdin: opts.stdin ?? process.stdin,
    signals: opts.signals ?? process,
    exit: opts.exit ?? exitAfterStdoutDrains(),
    log: opts.log ?? ((msg: string) => console.error(msg)),
    getParentPid: opts.getParentPid ?? readLiveParentPid,
    setInterval: opts.setInterval ?? ((fn, ms) => setInterval(fn, ms)),
    clearInterval: opts.clearInterval ?? ((h) => clearInterval(h as ReturnType<typeof setInterval>)),
    probeWatchdog: opts.probeWatchdog ?? probeWatchdogAvailable,
  };
  const forceExit = opts.forceExit ?? opts.exit ?? ((code?: number) => { process.exit(code); });
  const cleanupDeadlineMs = opts.cleanupDeadlineMs ?? CLEANUP_DEADLINE_MS;

  let shuttingDown = false;
  let sawSigpipe = false;
  let gracefulExitStarted = false;
  let forceExited = false;
  const runForceExit = (code: number): void => {
    if (forceExited) return;
    forceExited = true;
    forceExit(code);
  };
  const runGracefulExit = (code: number): void => {
    if (forceExited || gracefulExitStarted) return;
    gracefulExitStarted = true;
    deps.exit(code);
  };
  let stopWatchdog = (): void => {};
  let idleSweepTimer: unknown = null;
  let idleSweepAbort: AbortController | null = null;
  let idleTimer: (() => void) | null = null;
  const idleUpkeep = idleUpkeepSlot(opts.upkeep ?? defaultIdleUpkeep(deps.log)); // GBRA-438
  let activateIdleActivityTracking = (): void => {};
  let factsDrain: { stop(): Promise<void> } | null = null;
  let stdioCliSocket: { close(): void } | null = null;
  const mcpCleanups: Array<() => Promise<void> | void> = [];
  let releaseSignalOwner: (() => void) | null = null;
  let disconnectDone = false;
  let shutdownPromise: Promise<void> = Promise.resolve();
  let resolveShutdownDone!: () => void;
  const shutdownDone = new Promise<void>((r) => { resolveShutdownDone = r; });

  const beginShutdown = (reason: string): void => {
    if (shuttingDown) {
      if (reason === 'SIGPIPE') {
        sawSigpipe = true;
        if (disconnectDone) runForceExit(0);
      }
      return;
    }
    shuttingDown = true;
    if (reason === 'SIGPIPE') sawSigpipe = true;
    markPgliteClosing(engine);
    void import('../core/postgres-engine/keyword-timeout-cache.ts').then(m => m.setKeywordTimeoutReruns(false));

    // Stop the parent-watchdog interval as soon as a shutdown begins so
    // it cannot fire a redundant 'parent-died' shutdown while the first
    // one is still draining the cleanup chain.
    stopWatchdog();

    // Stop the idle-sweep and idle-timeout timers too [ENG-5] — a sweep must
    // never start while the engine is being disconnected underneath it.
    if (idleSweepTimer !== null) {
      deps.clearInterval(idleSweepTimer);
      idleSweepTimer = null;
    }
    idleTimer?.(); idleTimer = null;
    idleSweepAbort?.abort();
    const settledUpkeep = idleUpkeep.stop();
    wakeDrain.stop();
    stdioCliSocket?.close();
    stdioCliSocket = null;

    deps.log(`GBrain MCP server: graceful exit (${reason})`);

    // Race the cleanup against a deadline. engine.disconnect() does a
    // PGLite WASM close + lock release; if the deadline expires we force-exit
    // directly (bypassing stdout drain) so the OS kernel releases the flock
    // immediately rather than stacking an extra 5s stdout-drain window.
    // Keep the signal owner registered until process exit finishes so a late
    // SIGTERM/SIGHUP/SIGPIPE during stdout drain never falls through to
    // process-cleanup's exit(143/141).
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const armDeadline = (ms: number): void => {
      deadline = setTimeout(() => {
        deps.log(
          `GBrain MCP server: cleanup deadline (${ms}ms) exceeded — forcing exit`,
        );
        runForceExit(0);
      }, ms);
      deadline.unref?.();
    };
    armDeadline(cleanupDeadlineMs);

    let disconnectOk = false;
    const preDisconnectBudgetMs = Math.max(50, Math.min(2_000, Math.floor(cleanupDeadlineMs / 2)));
    shutdownPromise = Promise.resolve()
      // Run resident ticker stop (headWatcher + factsDrain) and MCP cleanup
      // (startupSweep cancel + IPC close + checkpoint-harvest abort) together
      // under a sub-budget so a hung harvest transport cannot starve engine.disconnect().
      .then(() => {
        let subTimer: ReturnType<typeof setTimeout> | undefined;
        const all = Promise.allSettled([
          factsDrain?.stop(),
          settledUpkeep,
          ...mcpCleanups.splice(0).map((fn) => Promise.resolve().then(fn)),
        ]).finally(() => { if (subTimer) clearTimeout(subTimer); });
        return Promise.race([
          all,
          new Promise<void>((resolve) => {
            subTimer = setTimeout(resolve, preDisconnectBudgetMs);
            subTimer.unref?.();
          }),
        ]);
      })
      .then(() => loadSyncRunner())
      .then((runner) => {
        if (runner.isDelegatedSyncRunning()) {
          if (deadline) clearTimeout(deadline);
          armDeadline(cleanupDeadlineMs + runner.delegatedSyncSettleMs());
          markPgliteClosing(engine);
        }
        return runner.shutdownDelegatedSync();
      })
      .then(() => drainRegisteredCleanups())
      .then(async () => {
        await (await import('../core/facts/queue.ts')).stopFactsQueueForExit();
        await engine.disconnect();
        disconnectOk = true;
      })
      .catch((err: unknown) => {
        const msg = err instanceof Error ? err.message : String(err);
        deps.log(`GBrain MCP server: cleanup error: ${msg}`);
      })
      .finally(() => {
        if (deadline) clearTimeout(deadline);
        disconnectDone = true;
        resolveShutdownDone();
        if (forceExited) return;
        // Once disconnect succeeded the PGLite kernel lock is already released,
        // so stdout can drain cleanly (GST-2760). If disconnect failed (lock
        // still held) or stdout is broken (SIGPIPE), force-exit immediately.
        if (disconnectOk && !sawSigpipe) runGracefulExit(0);
        else runForceExit(0);
      });
  };

  // Claim SIGTERM/SIGHUP/SIGPIPE from process-cleanup.ts on real processes so
  // termination signals run graceful checkpoint + disconnect + lock release
  // instead of process-cleanup exiting 143 mid-disconnect.
  if (!opts.signals) {
    releaseSignalOwner = registerSignalOwner('serve-stdio', (signal) => beginShutdown(signal), ['SIGTERM', 'SIGHUP', 'SIGPIPE']);
  }

  // Signals, the bounded stdin-EOF drain (#4409; skipped under MCP_STDIO=1, #870, and on a TTY) and the parent-pid
  // watchdog: the engine-free triggers in src/mcp/stdio-lifecycle.ts, shared with the thin-client bridge.
  const triggers = installStdioShutdownTriggers(deps, {
    beginShutdown, isShuttingDown: () => shuttingDown,
    pendingRpcs: opts.pendingRpcs ?? stdioRpcsInFlightCount,
    eofDrainMs: opts.eofDrainMs ?? resolveEofDrainMs(),
    mcpStdio: opts.mcpStdio ?? (process.env.MCP_STDIO === '1'),
    ...(opts.getParentPid ? {} : { launchParentPid: PROCESS_LAUNCH_PPID }),
  });
  stopWatchdog = triggers.stopWatchdog;
  opts.onShutdownReady?.(triggers.drainThenShutdown);

  // Idle maintenance sweep [ENG-5]: every IDLE_SWEEP_INTERVAL_MS tick that
  // saw no stdin data since the previous tick runs one bounded sweep (small
  // budget). SEPARATE timer from the parent watchdog, through the same
  // injectable deps.setInterval seam, unref'd per the serve convention so
  // it can never hold the process open. Cleared in beginShutdown. Kill
  // switch: GBRAIN_SWEEP=0 (seam: opts.sweepEnabled). Chunk-level stdin 'data' granularity is sufficient (see armIdle).
  const isClosing = (): boolean => shuttingDown || triggers.alreadyClosing;
  const lean = readOnlyServeSkipsResidentDuties(isReadOnlyServeArgs(args), engine.kind); // #7599: a read-only Postgres serve
  const sweepEnabled = !isClosing() && !lean && (opts.sweepEnabled ?? (process.env.GBRAIN_SWEEP !== '0')); // runs no sweep
  if (sweepEnabled) {
    const runIdleSweep = opts.sweep ?? (async (e: BrainEngine) => {
      // #4409: the runner loads lazily here too — the sweep fires after
      // 10-20 min of idle, well off the boot path this fix protects.
      const runner = await loadSyncRunner();
      // A delegated sync owns the event loop right now — sweeping under it
      // is pointless contention; the next idle tick catches up.
      if (runner.isDelegatedSyncRunning()) return;
      // Lazy import keeps the sweep core off the serve boot path.
      const { runMaintenanceSweep } = await import('../core/sweep.ts');
      // #4679: same source ladder as stdio dispatch and the startup sweep
      // (GBRAIN_SOURCE > .gbrain-source dotfile > local_path > sources.default
      // > …). Pre-fix `GBRAIN_SOURCE || 'default'` swept the wrong source on
      // dotfile/local_path-scoped serves, so in-session MCP writes never got
      // their links reconciled until a restart. Never throws (falls back to
      // 'default'); degraded engines short-circuit without a DB touch.
      if (shuttingDown) return;
      const { sourceId } = await resolveMcpStdioSourceScope(e);
      if (shuttingDown) return;
      const sweepAbort = new AbortController();
      idleSweepAbort = sweepAbort;
      try {
        await runMaintenanceSweep(e, {
          sourceId,
          budgetMs: IDLE_SWEEP_BUDGET_MS,
          signal: sweepAbort.signal,
        });
      } finally {
        if (idleSweepAbort === sweepAbort) idleSweepAbort = null;
      }
      if (shuttingDown) return;
      // Deferred-embed drain: delegated syncs always run noEmbed (the #2139
      // cost gate lives in runSync); the lock owner closes that loop here.
      await runner.maybeDrainDeferredEmbeds(e);
    });
    let stdinSawData = false;
    let sweepInFlight = false;
    const sawForeground = foregroundWindow();
    let dataListenerAttached = false;
    idleSweepTimer = deps.setInterval(() => {
      if (shuttingDown) return;
      if (!dataListenerAttached) {
        // Attach the activity listener LAZILY on the first tick. Attaching
        // a 'data' listener at install time would flip stdin into flowing
        // mode before the MCP SDK's transport attaches its own listener,
        // racing the JSON-RPC handshake bytes (this timer is default-ON,
        // unlike the opt-in --stdio-idle-timeout listener below). By the
        // first tick the transport is long live. No activity signal exists
        // for this first window yet, so treat it as active and re-arm.
        deps.stdin.on('data', () => { stdinSawData = true; idleUpkeep.abort(); });
        dataListenerAttached = true;
        return;
      }
      if (sawForeground() || stdinSawData) { stdinSawData = false; return; } // active (stdin, or a warm CLI socket request: GBRA-156) — re-arm
      // Never overlap sweeps. Degraded mode (db-availability 4c): background sweeps must not burn
      // the min-interval reconnect budget — tool calls own recovery.
      if (sweepInFlight || isEngineDegradedForServe(engine)) return;
      sweepInFlight = true;
      Promise.resolve()
        .then(() => loggedIdleSweep(deps.log, () => runIdleSweep(engine)))
        .catch(() => { /* idle sweep is best-effort; never kill serve */ })
        .then(() => shuttingDown || stdinSawData || sawForeground() ? undefined : idleUpkeep.run(engine)) // GBRA-438: after the sweep, never beside it
        .finally(() => { sweepInFlight = false; });
    }, idleSweepIntervalMs());
    (idleSweepTimer as { unref?: () => void } | null)?.unref?.();
  }

  // Automatic facts drain (Lane D) and the #6317 movement watch: see installResidentTickers.
  armResidentTickers(engine, opts, deps, lean, isClosing, (h) => { if (!factsDrain) factsDrain = h; });

  if (!isClosing()) {
    const idleWatch = installStdioIdleTimeoutWatch(args, deps, isClosing, beginShutdown, opts.pendingRpcs ?? stdioRpcsInFlightCount);
    activateIdleActivityTracking = idleWatch.activate;
    idleTimer = idleWatch.clear;
  }

  return {
    activateIdleActivityTracking,
    lifecycle: {
      onShutdown: (cleanup) => {
        if (isClosing()) { void Promise.resolve().then(cleanup); return; }
        mcpCleanups.push(cleanup);
      },
      triggerShutdown: (reason) => triggers.drainThenShutdown(reason),
      isShuttingDown: isClosing,
    },
    setCliSocket: (sock) => {
      if (isClosing()) { sock.close(); return; }
      stdioCliSocket = sock;
    },
    disposeOnBootFailure: () => {
      shuttingDown = true;
      resolveShutdownDone();
      void import('../core/postgres-engine/keyword-timeout-cache.ts').then(m => m.setKeywordTimeoutReruns(false));
      releaseSignalOwner?.();
      releaseSignalOwner = null;
      stopWatchdog();
      if (idleSweepTimer !== null) { deps.clearInterval(idleSweepTimer); idleSweepTimer = null; }
      idleTimer?.(); idleTimer = null;
      idleSweepAbort?.abort();
      void idleUpkeep.stop();
      void factsDrain?.stop();
      for (const fn of mcpCleanups.splice(0)) void Promise.resolve().then(fn);
      stdioCliSocket?.close();
      stdioCliSocket = null;
    },
    waitForShutdown: () => (shuttingDown ? shutdownPromise : triggers.alreadyClosing ? shutdownDone : shutdownPromise),
  };
}

/** How often an expired idle timer looks again while a request is still in flight. */
const IDLE_BUSY_RECHECK_MS = 1_000;

function installStdioIdleTimeoutWatch(
  args: string[],
  deps: Pick<StdioLifecycleDeps, 'stdin' | 'log'>,
  isShuttingDown: () => boolean,
  beginShutdown: (reason: string) => void,
  pendingRpcs: () => number,
): { activate: () => void; clear: () => void } {
  const idleTimeoutSec = parseStdioIdleTimeout(args);
  if (idleTimeoutSec <= 0) return { activate: () => {}, clear: () => {} };
  let timer: ReturnType<typeof setTimeout> | null = null;
  let activityListenerAttached = false;
  let waitedOnRequest = false;
  const schedule = (ms: number): void => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(onExpiry, ms);
    timer.unref?.();
  };
  // #12693: a request still in flight is not idleness (a long tool call sends nothing on stdin). Look again until it
  // has settled, then give the client the whole window from there, as the stdin-EOF drain (#4409) waits for requests.
  const onExpiry = (): void => {
    if (isShuttingDown()) return;
    if (pendingRpcs() > 0) { waitedOnRequest = true; schedule(IDLE_BUSY_RECHECK_MS); return; }
    if (waitedOnRequest) { waitedOnRequest = false; schedule(idleTimeoutSec * 1000); return; }
    beginShutdown(`stdio-idle-timeout (${idleTimeoutSec}s)`);
  };
  const armIdle = (): void => {
    waitedOnRequest = false;
    schedule(idleTimeoutSec * 1000);
  };
  armIdle();
  deps.log(`GBrain MCP server: stdio idle timeout = ${idleTimeoutSec}s`);
  return {
    activate: () => {
      if (activityListenerAttached || isShuttingDown()) return;
      activityListenerAttached = true;
      deps.stdin.on('data', armIdle);
      armIdle();
    },
    clear: () => {
      if (timer) { clearTimeout(timer); timer = null; }
    },
  };
}

function parseStdioIdleTimeout(args: string[]): number {
  const idx = args.indexOf('--stdio-idle-timeout');
  if (idx < 0) return 0;
  const raw = args[idx + 1];
  // Strict parsing — silent fallback to 0 turns an opt-in safety net into
  // a no-op when an operator typos the value (e.g. `--stdio-idle-timeout
  // 30s`). `Number()` rejects partial parses like `30junk` (returns NaN),
  // unlike `parseInt` which would silently accept it. A missing value
  // (`--stdio-idle-timeout` at end of args) and any non-integer / negative
  // value are surfaced as a CLI error before we install the timer.
  if (raw === undefined) {
    throw new Error(
      '--stdio-idle-timeout requires a non-negative integer (seconds). Got: (missing value)',
    );
  }
  // Reject empty / whitespace-only explicitly: `Number('')` is 0 in JS,
  // which would silently turn `--stdio-idle-timeout ""` into the
  // documented opt-out — the exact silent-fallback failure mode this
  // strict parser exists to prevent.
  if (raw.trim() === '') {
    throw new Error(
      '--stdio-idle-timeout requires a non-negative integer (seconds). Got: (blank value)',
    );
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(
      `--stdio-idle-timeout requires a non-negative integer (seconds). Got: ${JSON.stringify(raw)}`,
    );
  }
  return n;
}
