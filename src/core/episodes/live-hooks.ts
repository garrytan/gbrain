/**
 * live-hooks.ts — fail-closed, non-blocking live runtime producer hooks that
 * feed high-signal local host turns, CLI failures/timeouts/corrections, and
 * forward live conversation-archive voice_ref linkages into
 * `recordPersonalEpisodeEvents`.
 *
 * Security, privacy, and quota invariants (fail closed):
 * - Strictly local host brain ONLY: requires `remote === false`, resolved
 *   process brain === 'host' (never hardcoded to 'host'), non-thin-client live
 *   config, non-read-only engine, and non-`dryRun`.
 * - Never writes free text, prompts, secrets, raw audio, raw platform IDs, or
 *   hidden reasoning: every identifier is hashed to an opaque `id-<32-hex>`
 *   handle and every tool/runtime/error token comes from a closed allowlist.
 * - Spool/quota protection: CLI hooks capture failures, timeouts, explicit
 *   corrections (`correct`, `remember --replaces`), and `voice_ref`-linked
 *   ops (skipping routine successful read traffic so reads never fill the 2 MiB
 *   spool or 50k retention cap and add zero cold-CLI teardown latency). Turn
 *   delivery hooks coalesce to one session-run marker per unique session (or
 *   10-minute window when sessionless).
 * - Never blocks or fails the caller: warm CLI socket calls defer past response
 *   delivery via `deferUntilResponse`; cold CLI exits drain cleanly via
 *   `registerBackgroundWorkDrainer`; `mode === 'disconnect'` drops unstarted
 *   queued tasks so shutdown never starts new queries against a closing engine.
 * - Zero retroactive capture & zero open-day conflict churn: forward live
 *   archive linkage activates ONLY when a personal-default enrollment is
 *   already active, never during backfill, compares each turn's exact UTC
 *   timestamp against `enrolled_at`, and reuses that deterministic UTC
 *   timestamp as `occurred_at` so open-day re-archives deduplicate cleanly.
 */

import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { HOST_BRAIN_ID } from '../brain-registry.ts';
import { isThinClient, type GBrainConfig } from '../config.ts';
import { withLiveConfigReads } from '../config-snapshot.ts';
import { withoutDelegatedAgentMarker } from '../interaction.ts';
import { withoutVerifiedLocalRegistration } from '../persistence/identity.ts';
import { withoutReadDeadline } from '../read-deadline.ts';
import { withStatementDeadline } from '../statement-deadline.ts';
import { isReadOnlyEngine } from '../read-only-state.ts';
import { withRemoteCaller } from '../remote-caller.ts';
import { withoutRequestSignal } from '../request-signal.ts';
import { withoutCallerAccess } from '../search/private-visibility.ts';
import { deferUntilResponse, registerBackgroundWorkDrainer, type BackgroundWorkDrainMode } from '../background-work.ts';
import { admittedPendingReceipt } from '../persistence/types.ts';
import { pendingReceiptOf } from '../persistence/write-wait.ts';
import { isVoiceRef } from '../voice-ref/identity.ts';
import {
  activePersonalDefaultEnrollmentWatermark,
  recordPersonalEpisodeEvents,
  resolveLiveHookBrainId,
  type PersonalEpisodeEventInput,
} from './personal-default.ts';
import { defaultTerms, timestamp } from './validate.ts';

const MAX_PENDING_LIVE_HOOKS = 64;
const MAX_ARCHIVE_VOICE_EVENTS_PER_PASS = 32;
const MAX_TURN_DEDUP_ENTRIES = 128;
const SESSIONLESS_TURN_COALESCE_MS = 10 * 60 * 1000;

const ALLOWED_CLI_OP_TOOLS = new Set<string>([
  'query',
  'search',
  'get_page',
  'put_page',
  'entity',
  'remember',
  'correct',
  'forget_fact',
  'list_pages',
  'find_pages',
  'get_backlinks',
  'get_timeline',
  'find_conflicts',
  'entity_timeline',
  'recall',
]);

const SKIPPED_CLI_OPS = new Set<string>([
  'episode_query',
]);

const ALLOWED_HARNESS_RUNTIMES = new Set<string>([
  'claude-code',
  'codex',
  'opencode',
  'openclaw',
  'hermes',
]);

const ALLOWED_ERROR_CODES = new Set<string>([
  ...defaultTerms,
]);

interface QueuedLiveHookTask {
  run: () => Promise<void>;
  onDrop?: () => void;
}

const pendingQueue: QueuedLiveHookTask[] = [];
let activeTask: Promise<void> | null = null;
let disconnectingDepth = 0;
const recordedTurnRing: Array<{ key: string; at: number }> = [];
const inFlightTurnKeys: string[] = [];

function opaqueHandle(namespace: string, raw: string): string {
  const hex = createHash('sha256').update(namespace).update('\0').update(raw).digest('hex').slice(0, 32);
  return `id-${hex}`;
}

function clampDurationMs(ms: number | undefined): number | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return undefined;
  return Math.max(0, Math.min(86_400_000, Math.round(ms)));
}

function allowedErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const norm = raw.trim().toLowerCase();
  if (ALLOWED_ERROR_CODES.has(norm)) return norm;
  return undefined;
}

function isTurnMarkerSuppressed(dedupKey: string, ttlMs: number): boolean {
  if (inFlightTurnKeys.includes(dedupKey)) return true;
  const now = Date.now();
  const existingIdx = recordedTurnRing.findIndex((entry) => entry.key === dedupKey);
  if (existingIdx === -1) return false;
  const prev = recordedTurnRing[existingIdx]!;
  if (ttlMs === Infinity || now - prev.at < ttlMs) return true;
  recordedTurnRing.splice(existingIdx, 1);
  return false;
}

function commitTurnMarker(dedupKey: string): void {
  const existingIdx = recordedTurnRing.findIndex((entry) => entry.key === dedupKey);
  if (existingIdx !== -1) recordedTurnRing.splice(existingIdx, 1);
  if (recordedTurnRing.length >= MAX_TURN_DEDUP_ENTRIES) {
    recordedTurnRing.shift();
  }
  recordedTurnRing.push({ key: dedupKey, at: Date.now() });
}

function releaseInFlightTurnKey(dedupKey: string): void {
  const idx = inFlightTurnKeys.indexOf(dedupKey);
  if (idx !== -1) inFlightTurnKeys.splice(idx, 1);
}

/**
 * Isolate every queued background live-hook task from the enqueuing request's
 * AsyncLocalStorage contexts (caller visibility, remote-caller flag, verified
 * local writer grant, delegated agent marker, request config snapshot, abort
 * signal, and read deadline) so neither the triggering request nor an earlier
 * queued task can bleed ALS state into host personal-episode capture.
 */
function runLiveHookIsolated(task: () => Promise<void>): Promise<void> {
  return withoutCallerAccess(() =>
    withRemoteCaller(false, () =>
      withoutVerifiedLocalRegistration(() =>
        withoutDelegatedAgentMarker(() =>
          withoutRequestSignal(() =>
            withoutReadDeadline(() =>
              withStatementDeadline(null, () =>
                withLiveConfigReads(task),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}

function clearPendingQueue(): void {
  const dropped = pendingQueue.splice(0);
  for (const item of dropped) {
    try { item.onDrop?.(); } catch { /* best-effort drop cleanup */ }
  }
}

function pumpQueue(): void {
  if (activeTask !== null || disconnectingDepth > 0) return;
  const next = pendingQueue.shift();
  if (!next) return;
  activeTask = (async () => {
    try {
      await runLiveHookIsolated(next.run);
    } catch { // silent-read-ok: live episode hook telemetry never breaks or surfaces into caller
    } finally {
      activeTask = null;
      if (pendingQueue.length > 0 && disconnectingDepth === 0) pumpQueue();
    }
  })();
}

function enqueueLiveHookWork(task: () => Promise<void>, onDrop?: () => void): boolean {
  if (disconnectingDepth > 0 || pendingQueue.length + (activeTask ? 1 : 0) >= MAX_PENDING_LIVE_HOOKS) {
    try { onDrop?.(); } catch { /* best-effort drop cleanup */ }
    return false;
  }
  pendingQueue.push({ run: task, ...(onDrop ? { onDrop } : {}) });
  pumpQueue();
  return true;
}

export async function drainPersonalEpisodeHooks(
  timeoutMs: number,
  mode: BackgroundWorkDrainMode = 'exit',
): Promise<{ unfinished: number }> {
  const isDisconnect = mode === 'disconnect';
  if (isDisconnect) {
    disconnectingDepth++;
    // Drop unstarted queued work so disconnecting an engine never starts new
    // DB queries or file locks; release any queued turn dedup keys cleanly and
    // wait only for any single currently in-flight task.
    clearPendingQueue();
  }
  try {
    if (!activeTask && pendingQueue.length === 0) return { unfinished: 0 };
    const deadline = Date.now() + Math.max(1, timeoutMs);
    while (activeTask !== null) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timeout = new Promise<'timeout'>((resolve) => {
        timer = setTimeout(() => resolve('timeout'), remaining);
      });
      const outcome = await Promise.race([activeTask.then(() => 'done' as const), timeout]);
      if (timer) clearTimeout(timer);
      if (outcome === 'timeout' || isDisconnect) break;
    }
    if (isDisconnect) {
      clearPendingQueue();
      if (activeTask === null) inFlightTurnKeys.length = 0;
    }
    return { unfinished: (activeTask ? 1 : 0) + pendingQueue.length };
  } finally {
    if (isDisconnect) disconnectingDepth--;
  }
}

registerBackgroundWorkDrainer({
  name: 'personal-episodes',
  order: 6.2,
  drain: (timeoutMs, mode) => drainPersonalEpisodeHooks(timeoutMs, mode),
});

export interface LiveCliOpEpisodeInput {
  engine: BrainEngine;
  remote?: boolean;
  brainId?: string | null;
  config?: GBrainConfig | null;
  dryRun?: boolean;
  opName: string;
  runtime: 'cold-cli' | 'warm-cli';
  ok: boolean;
  timedOut?: boolean;
  durationMs?: number;
  errorCode?: string | null;
  isCorrection?: boolean;
  voiceRef?: string | null;
  sessionId?: string | null;
}

/**
 * Fire-and-forget live capture hook for trusted local host CLI operations
 * (both cold CLI in src/cli/main.ts and warm CLI socket in src/core/cli-socket/execute.ts).
 * Captures high-signal execution evidence only (failures, timeouts, explicit
 * corrections, and voice_ref-linked ops) so routine reads never exhaust quotas
 * or add cold-CLI exit latency.
 */
export function recordLiveCliOpEpisodeFireAndForget(input: LiveCliOpEpisodeInput): void {
  if (input.remote !== false) return;
  if (input.dryRun === true) return;
  if (SKIPPED_CLI_OPS.has(input.opName)) return;
  const resolvedBrainId = resolveLiveHookBrainId(input.brainId);
  if (resolvedBrainId !== HOST_BRAIN_ID) return;
  if (isReadOnlyEngine(input.engine)) return;
  const cfg = input.config ?? undefined;
  if (cfg && isThinClient(cfg)) return;

  const isCorrection = input.isCorrection ?? (input.opName === 'correct');
  const voiceRef = typeof input.voiceRef === 'string' && isVoiceRef(input.voiceRef) ? input.voiceRef : undefined;
  const isFailure = !input.ok || input.timedOut === true;
  if (!isFailure && !isCorrection && !voiceRef) return;

  const tool = ALLOWED_CLI_OP_TOOLS.has(input.opName) ? input.opName : 'gbrain-cli';
  const status = input.ok
    ? (isCorrection ? 'completed' : 'ok')
    : (input.timedOut ? 'timeout' : 'failed');
  const durationMs = clampDurationMs(input.durationMs);
  const errorCode = input.ok ? undefined : (allowedErrorCode(input.errorCode) ?? (input.timedOut ? 'timed_out' : 'tool_failed'));
  const sessionId = typeof input.sessionId === 'string' && input.sessionId.trim().length > 0
    ? opaqueHandle('cli-session', input.sessionId.trim())
    : undefined;
  const runId = sessionId ?? opaqueHandle('cli-run', randomUUID());
  const eventId = opaqueHandle('cli-event', randomUUID());

  const event: PersonalEpisodeEventInput = {
    event_id: eventId,
    kind: isCorrection ? 'correction' : 'tool_result',
    status,
    provenance: 'observed',
    run_id: runId,
    ...(sessionId ? { session_id: sessionId } : {}),
    occurred_at: new Date().toISOString(),
    tool,
    runtime: input.runtime,
    tool_exit_ok: input.ok,
    ...(durationMs !== undefined ? { duration_ms: durationMs } : {}),
    ...(errorCode ? { error_code: errorCode } : {}),
    ...(voiceRef ? { voice_ref: voiceRef } : {}),
    domain: 'personal',
    ...(isCorrection ? { subject: 'correction' } : {}),
  };

  deferUntilResponse(() => {
    enqueueLiveHookWork(async () => {
      if (isReadOnlyEngine(input.engine)) return;
      await recordPersonalEpisodeEvents(input.engine, [event], {
        remote: false,
        ...(cfg ? { config: cfg } : {}),
        brainId: resolvedBrainId,
        sync: false,
      });
    });
  });
}

export interface ColdCliEpisodeOutcomeInput {
  enforced: boolean;
  engine: BrainEngine;
  ctx: { remote?: boolean; brainId?: string | null; config?: GBrainConfig | null; dryRun?: boolean } | undefined;
  opName: string;
  params: Record<string, unknown>;
  startedAtMs: number;
  ok: boolean;
  result?: unknown;
  error?: unknown;
  timedOut?: boolean;
}

/** Single-line cold CLI hook seam for src/cli/main.ts (keeps main.ts minimal). */
export function recordColdCliEpisodeOutcome(input: ColdCliEpisodeOutcomeInput): void {
  if (input.enforced || !input.ctx || input.ctx.remote !== false) return;
  if (input.ctx.config && isThinClient(input.ctx.config)) return;
  if (!input.ok && pendingReceiptOf(input.error)) return;
  if (input.ok && admittedPendingReceipt(input.result)) return;
  const inBandFailed = input.ok
    && typeof input.result === 'object'
    && input.result !== null
    && (input.result as { status?: unknown }).status === 'error';
  const effectiveOk = input.ok && !inBandFailed;
  const timedOut = input.timedOut === true || (input.error as Error | undefined)?.name === 'OperationTimeoutError';
  const rawCode = inBandFailed
    ? (input.result as { code?: unknown; error_code?: unknown }).code
      ?? (input.result as { error_code?: unknown }).error_code
    : (input.error as { code?: unknown } | undefined)?.code;
  recordLiveCliOpEpisodeFireAndForget({
    engine: input.engine,
    remote: input.ctx.remote,
    brainId: input.ctx.brainId,
    dryRun: input.ctx.dryRun,
    opName: input.opName,
    runtime: 'cold-cli',
    ok: effectiveOk,
    timedOut,
    durationMs: Date.now() - input.startedAtMs,
    errorCode: timedOut ? 'timed_out' : (typeof rawCode === 'string' ? rawCode : undefined),
    isCorrection: input.opName === 'correct' || (input.opName === 'remember' && Boolean(input.params.replaces)),
    voiceRef: typeof input.params.voice_ref === 'string' ? input.params.voice_ref : undefined,
  });
}

export interface CorrectCliEpisodeOutcomeInput {
  enforced: boolean;
  engine: BrainEngine;
  startedAtMs: number;
  isStatusRead: boolean;
  ok: boolean;
  result?: unknown;
  error?: unknown;
}

/** Fail-closed live episode hook for CLI-only `gbrain correct` (`src/commands/correct.ts`). */
export function recordCorrectCliEpisodeOutcome(input: CorrectCliEpisodeOutcomeInput): void {
  if (input.enforced) return;
  if (!input.ok && pendingReceiptOf(input.error)) return;
  if (input.ok && admittedPendingReceipt(input.result)) return;
  if (input.ok) {
    if (input.isStatusRead) return;
    const rec = typeof input.result === 'object' && input.result !== null
      ? input.result as { state?: unknown; status?: unknown; code?: unknown; error_code?: unknown; error?: { code?: unknown } }
      : undefined;
    const state = rec?.state;
    if (state === 'pending') return;
    const failedState = state === 'partial' || state === 'conflicted';
    const inBandError = rec?.status === 'error';
    if (!failedState && !inBandError && state !== 'committed' && state !== 'proposed') return;
    const rawCode = failedState
      ? (typeof rec?.error?.code === 'string' ? rec.error.code : 'execution_failed')
      : inBandError
        ? (rec?.code ?? rec?.error_code)
        : undefined;
    recordLiveCliOpEpisodeFireAndForget({
      engine: input.engine,
      remote: false,
      opName: 'correct',
      runtime: 'cold-cli',
      ok: !failedState && !inBandError,
      durationMs: Date.now() - input.startedAtMs,
      errorCode: typeof rawCode === 'string' ? rawCode : undefined,
      isCorrection: true,
    });
    return;
  }
  const timedOut = (input.error as Error | undefined)?.name === 'OperationTimeoutError';
  const rawCode = (input.error as { code?: unknown } | undefined)?.code;
  recordLiveCliOpEpisodeFireAndForget({
    engine: input.engine,
    remote: false,
    opName: 'correct',
    runtime: 'cold-cli',
    ok: false,
    timedOut,
    durationMs: Date.now() - input.startedAtMs,
    errorCode: timedOut ? 'timed_out' : (typeof rawCode === 'string' ? rawCode : undefined),
    isCorrection: !input.isStatusRead,
  });
}

export interface DelegatedLocalCliEpisodeOutcomeInput {
  engine: BrainEngine;
  config: GBrainConfig;
  opName: string;
  params: Record<string, unknown>;
  startedAtMs: number;
  ok: boolean;
  body?: Record<string, unknown>;
  error?: unknown;
  timedOut?: boolean;
}

/**
 * Fail-closed live episode hook seam for delegated local PGLite IPC calls in
 * `src/core/persistence/provider.ts`. Callers MUST already enforce the strict
 * unrestricted owner `local_cli` grant ceiling before invoking this helper.
 * Omits `config` on the write path so live `~/.gbrain/config.json` is always
 * verified fresh (corrupt config or live thin-client flip fails closed).
 */
export function recordDelegatedLocalCliEpisodeOutcome(input: DelegatedLocalCliEpisodeOutcomeInput): void {
  if (isThinClient(input.config)) return;
  if (!input.ok && pendingReceiptOf(input.error)) return;
  if (input.body) {
    if (admittedPendingReceipt(input.body)) return;
    if (!input.ok && (input.body.error === 'write_pending' || input.body.code === 'write_pending' || input.body.write_error === 'write_pending')) {
      return;
    }
  }
  const timedOut = input.timedOut === true || (input.error as Error | undefined)?.name === 'OperationTimeoutError';
  if (input.opName === 'correct') {
    const isStatusRead = typeof input.params.receipt_id === 'string' && input.params.rule === undefined && input.params.resume !== true;
    if (input.ok) {
      if (isStatusRead) return;
      const rec = input.body as { state?: unknown; status?: unknown; code?: unknown; error_code?: unknown; error?: unknown } | undefined;
      const state = rec?.state;
      if (state === 'pending') return;
      const failedState = state === 'partial' || state === 'conflicted';
      const inBandError = rec?.status === 'error';
      if (!failedState && !inBandError && state !== 'committed' && state !== 'proposed') return;
      const nestedErrCode = typeof rec?.error === 'object' && rec.error !== null ? (rec.error as { code?: unknown }).code : rec?.error;
      const rawCode = failedState
        ? (typeof nestedErrCode === 'string' ? nestedErrCode : 'execution_failed')
        : inBandError
          ? (typeof rec?.code === 'string' ? rec.code : typeof rec?.error_code === 'string' ? rec.error_code : typeof nestedErrCode === 'string' ? nestedErrCode : undefined)
          : undefined;
      recordLiveCliOpEpisodeFireAndForget({
        engine: input.engine,
        remote: false,
        brainId: resolveLiveHookBrainId(),
        dryRun: Boolean(input.params.dry_run),
        opName: 'correct',
        runtime: 'warm-cli',
        ok: !failedState && !inBandError,
        durationMs: Date.now() - input.startedAtMs,
        errorCode: rawCode,
        isCorrection: true,
      });
      return;
    }
    const rawCode = typeof input.body?.error === 'string'
      ? input.body.error
      : typeof input.body?.code === 'string'
        ? input.body.code
        : (input.error as { code?: unknown } | undefined)?.code;
    recordLiveCliOpEpisodeFireAndForget({
      engine: input.engine,
      remote: false,
      brainId: resolveLiveHookBrainId(),
      dryRun: Boolean(input.params.dry_run),
      opName: 'correct',
      runtime: 'warm-cli',
      ok: false,
      timedOut,
      durationMs: Date.now() - input.startedAtMs,
      errorCode: timedOut ? 'timed_out' : (typeof rawCode === 'string' ? rawCode : undefined),
      isCorrection: !isStatusRead,
    });
    return;
  }
  const inBandError = input.ok && input.body?.status === 'error';
  const effectiveOk = input.ok && !inBandError;
  const rawCode = !input.ok
    ? (typeof input.body?.error === 'string'
      ? input.body.error
      : typeof input.body?.code === 'string'
        ? input.body.code
        : (input.error as { code?: unknown } | undefined)?.code)
    : inBandError
      ? (typeof input.body?.code === 'string' ? input.body.code : input.body?.error)
      : undefined;
  recordLiveCliOpEpisodeFireAndForget({
    engine: input.engine,
    remote: false,
    brainId: resolveLiveHookBrainId(),
    dryRun: Boolean(input.params.dry_run),
    opName: input.opName,
    runtime: 'warm-cli',
    ok: effectiveOk,
    timedOut,
    durationMs: Date.now() - input.startedAtMs,
    errorCode: timedOut ? 'timed_out' : (typeof rawCode === 'string' ? rawCode : undefined),
    isCorrection: input.opName === 'remember' && Boolean(input.params.replaces),
    voiceRef: typeof input.params.voice_ref === 'string' ? input.params.voice_ref : undefined,
  });
}

export interface LiveTurnContextEpisodeInput {
  engine: BrainEngine;
  remote?: boolean;
  brainId?: string | null;
  config?: GBrainConfig | null;
  kind: 'turn_context' | 'context_pack';
  channel?: string | null;
  sessionId?: string | null;
  deliveredCount: number;
}

/**
 * Fire-and-forget live capture hook for local harness turn delivery
 * (wired on resolve-ipc's onTurnContextDelivered and onContextPackDelivered).
 * Coalesced per session so high-frequency turns emit at most one lightweight
 * session-run marker per session without starving failures or corrections.
 */
export function recordLiveTurnContextEpisodeFireAndForget(input: LiveTurnContextEpisodeInput): void {
  if (input.remote !== false) return;
  const resolvedBrainId = resolveLiveHookBrainId(input.brainId);
  if (resolvedBrainId !== HOST_BRAIN_ID) return;
  if (isReadOnlyEngine(input.engine)) return;
  const cfg = input.config ?? undefined;
  if (cfg && isThinClient(cfg)) return;

  const normChannel = typeof input.channel === 'string' ? input.channel.trim().toLowerCase() : '';
  const runtime = ALLOWED_HARNESS_RUNTIMES.has(normChannel) ? normChannel : 'gbrain-hook';
  const rawSession = typeof input.sessionId === 'string' ? input.sessionId.trim() : '';
  const sessionId = rawSession.length > 0 ? opaqueHandle('turn-session', rawSession) : undefined;
  const dedupKey = sessionId ? `${input.kind}:${sessionId}` : `${input.kind}:anon:${runtime}`;
  if (disconnectingDepth > 0) return;
  if (isTurnMarkerSuppressed(dedupKey, sessionId ? Infinity : SESSIONLESS_TURN_COALESCE_MS)) {
    return;
  }
  if (pendingQueue.length + (activeTask ? 1 : 0) >= MAX_PENDING_LIVE_HOOKS) return;

  const runId = sessionId ?? opaqueHandle('turn-run', randomUUID());
  const eventId = opaqueHandle('turn-event', randomUUID());
  const count = Number.isFinite(input.deliveredCount) ? Math.max(0, Math.min(1000, Math.trunc(input.deliveredCount))) : 0;

  const event: PersonalEpisodeEventInput = {
    event_id: eventId,
    kind: 'run',
    status: 'ok',
    provenance: 'observed',
    run_id: runId,
    ...(sessionId ? { session_id: sessionId } : {}),
    occurred_at: new Date().toISOString(),
    tool: input.kind,
    runtime,
    tool_exit_ok: true,
    result: { count, ok: true },
    domain: 'personal',
  };

  inFlightTurnKeys.push(dedupKey);
  enqueueLiveHookWork(async () => {
    try {
      if (isReadOnlyEngine(input.engine)) return;
      const res = await recordPersonalEpisodeEvents(input.engine, [event], {
        remote: false,
        ...(cfg ? { config: cfg } : {}),
        brainId: resolvedBrainId,
        sync: false,
      });
      if (res.recorded > 0) commitTurnMarker(dedupKey);
    } finally {
      releaseInFlightTurnKey(dedupKey);
    }
  }, () => releaseInFlightTurnKey(dedupKey));
}

export interface LiveArchiveVoiceTurnInput {
  voice_ref: string;
  turn_id: string;
  occurred_at?: string | null;
}

export interface LiveArchiveVoiceEpisodeInput {
  engine: BrainEngine;
  remote?: boolean;
  brainId?: string | null;
  config?: GBrainConfig | null;
  mode: 'run' | 'backfill';
  dryRun?: boolean;
  shared?: boolean;
  sourceId: string;
  slug: string;
  harness: string;
  voiceTurns: readonly LiveArchiveVoiceTurnInput[];
}

/**
 * Forward-only live capture hook for newly archived conversation voice references.
 * Never activates during backfill, never retroactively enrolls a brain that has
 * not yet enrolled, compares each turn's exact UTC timestamp against
 * `enrolled_at` (timezone-independent, zero same-day pre-enrollment capture),
 * and reuses that deterministic UTC timestamp as `occurred_at` so open-day
 * re-archives deduplicate cleanly without creating observation conflicts.
 */
/** Best-effort wrapper for archive.ts call sites (never throws or aborts archive passes). */
export async function emitLiveArchiveVoiceEpisodesBestEffort(input: LiveArchiveVoiceEpisodeInput): Promise<number> {
  try {
    return await recordLiveArchiveVoiceEpisodes(input);
  } catch { // silent-read-ok: best-effort live archive voice episode linkage never aborts archive writes or holds
    return 0;
  }
}

export async function recordLiveArchiveVoiceEpisodes(input: LiveArchiveVoiceEpisodeInput): Promise<number> {
  if (input.remote !== false) return 0;
  if (input.mode !== 'run' || input.dryRun === true || input.shared === true) return 0;
  if (!input.voiceTurns.length) return 0;
  const resolvedBrainId = resolveLiveHookBrainId(input.brainId);
  if (resolvedBrainId !== HOST_BRAIN_ID) return 0;
  if (isReadOnlyEngine(input.engine)) return 0;
  const cfg = input.config ?? undefined;
  if (cfg && isThinClient(cfg)) return 0;

  const active = await activePersonalDefaultEnrollmentWatermark(input.engine, {
    remote: false,
    ...(cfg ? { config: cfg } : {}),
    brainId: resolvedBrainId,
  });
  if (!active) return 0;
  const enrolledMs = Date.parse(active.enrolled_at);
  if (!Number.isFinite(enrolledMs)) return 0;

  const normHarness = input.harness.trim().toLowerCase();
  const runtime = ALLOWED_HARNESS_RUNTIMES.has(normHarness) ? normHarness : 'gbrain-archive';
  const runId = opaqueHandle('archive-run', `${input.sourceId}\0${input.slug}`);
  const eligibleTurns: Array<{ turn: LiveArchiveVoiceTurnInput; iso: string }> = [];
  for (const turn of input.voiceTurns) {
    if (!isVoiceRef(turn.voice_ref)) continue;
    const turnMs = typeof turn.occurred_at === 'string' ? Date.parse(turn.occurred_at) : NaN;
    if (!Number.isFinite(turnMs) || turnMs < enrolledMs) continue;
    const iso = new Date(turnMs).toISOString();
    if (!timestamp(iso)) continue;
    eligibleTurns.push({ turn, iso });
  }
  const boundedTurns = eligibleTurns.length > MAX_ARCHIVE_VOICE_EVENTS_PER_PASS
    ? eligibleTurns.slice(-MAX_ARCHIVE_VOICE_EVENTS_PER_PASS)
    : eligibleTurns;
  const events: PersonalEpisodeEventInput[] = [];
  for (const { turn, iso } of boundedTurns) {
    events.push({
      event_id: opaqueHandle('archive-voice', `${input.sourceId}\0${input.slug}\0${turn.voice_ref}\0${turn.turn_id}`),
      kind: 'artifact',
      status: 'ok',
      provenance: 'observed',
      run_id: runId,
      turn_id: opaqueHandle('archive-turn', turn.turn_id),
      occurred_at: iso,
      tool: 'transcript_archive',
      runtime,
      tool_exit_ok: true,
      voice_ref: turn.voice_ref,
      domain: 'personal',
      subject: 'voice_turn',
    });
  }
  if (events.length === 0) return 0;
  try {
    const res = await recordPersonalEpisodeEvents(input.engine, events, {
      remote: false,
      ...(cfg ? { config: cfg } : {}),
      brainId: resolvedBrainId,
      sync: false,
    });
    return res.recorded;
  } catch { // silent-read-ok: best-effort voice-ref archive linkage never fails transcript archive writes
    return 0;
  }
}
