/**
 * `run_maintenance`: one bounded, resumable slice of an inline maintenance
 * phase, for an external executor.
 *
 * - A cycle phase runs through runPhase (runCycle owns the gbrain_cycle_locks
 *   leases). A lease held elsewhere is `maintenance_busy` with
 *   `retry_after_ms` (the holder's remaining lease, clamped to 5 s..5 min).
 * - `sync` of a named source runs that source's own sync (source-sync.ts), not
 *   the cycle's one-checkout sync phase.
 * - A file phase (lint, backlinks, extract, ...) runs on the named source's own
 *   checkout; see sourceCheckout().
 * - `ingest` is not a cycle phase: it runs queued `ingest_capture` work items
 *   (POST /ingest bodies) inline, claim by claim, under the same lease.
 * - `jobs_drain` is not a cycle phase either: it runs the queued jobs no other
 *   phase covers (jobs-drain.ts). On Postgres `facts_drain` runs its
 *   facts-absorb jobs the same way, since the cycle phase leaves them to a worker.
 * - `propose_takes` skips below a two-minute budget inside a full cycle. Here it
 *   is the only phase, so it gets a budget of its own (PROPOSE_TAKES_SLICE).
 * - Bounded: a phase may start new work for MAINTENANCE_SLICE_MS. Cycle
 *   phases stop starting work CYCLE_DEADLINE_RESERVE_MS before the deadline
 *   they are given, so they get MAINTENANCE_SLICE_MS + that reserve (with a
 *   deadline of only MAINTENANCE_SLICE_MS every reserve-aware phase saw no
 *   time left and skipped); the abort signal fires a few seconds after it.
 *   One call therefore takes at most MAINTENANCE_CALL_MAX_MS. A phase that had to stop early reports
 *   `done: false` with a next_cursor; the work position lives in the brain
 *   (each phase resumes where its own state says), so the cursor is a slice
 *   counter that makes the call idempotent, not a position.
 * - Idempotent: the result of (idempotency_key, cursor) is kept 7 days in
 *   gbrain_maintenance_runs; a repeat returns it without running again.
 */
import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { BrainEngine } from '../../engine.ts';
import { rethrowCapabilityRefusal } from '../../engine-capability-refusal.ts';
import { opError } from '../../ops/contract.ts';
import { executeRawJsonb } from '../../sql-query.ts';
import { fetchSource } from '../../sources-load.ts';
import type { PhaseResult } from '../../cycle.ts';
import { isKnownPhase, phaseInfo, runPhase } from '../phases.ts';
import { MAINTENANCE_LOCK_BUSY } from '../../cycle/lock-set.ts';
import { CYCLE_DEADLINE_RESERVE_MS } from '../../cycle/base-phase.ts';
import { AGENTIC_PHASES } from './agentic-phases.ts';

export const MAINTENANCE_SLICE_MS = 20_000;
const ABORT_GRACE_MS = 5_000;
/** Longest one run_maintenance call can take; an executor's call timeout must exceed it. */
export const MAINTENANCE_CALL_MAX_MS = MAINTENANCE_SLICE_MS + CYCLE_DEADLINE_RESERVE_MS + ABORT_GRACE_MS;

/** The deadline a cycle phase is given: MAINTENANCE_SLICE_MS of work after its reserve. */
export function cyclePhaseDeadlineAt(nowMs: number): number {
  return nowMs + MAINTENANCE_SLICE_MS + CYCLE_DEADLINE_RESERVE_MS;
}
/** propose_takes in a slice: its budget ends before the abort, and no model call starts with less than minCallMs left. */
export const PROPOSE_TAKES_SLICE = { budgetMs: MAINTENANCE_CALL_MAX_MS - 10_000, minCallMs: 25_000 };
const INGEST_PHASE = 'ingest';
const JOBS_DRAIN_PHASE = 'jobs_drain';
const FACTS_DRAIN_PHASE = 'facts_drain';
const SYNC_PHASE = 'sync';
/** A source's sync lock says nothing about its remaining time; ask again soon. */
const SYNC_BUSY_RETRY_MS = 30_000;

export interface MaintenancePhaseInfo {
  phase: string;
  description: string;
  kind: 'inline' | 'agentic';
  needs_source: boolean;
  spends_llm: boolean;
  default_max_items: number;
}

export interface RunMaintenanceInput {
  phase: string;
  source_id?: string;
  cursor?: string | null;
  max_items?: number;
  max_usd?: number;
  dry_run?: boolean;
  idempotency_key?: string;
}

export interface RunMaintenanceOutput {
  phase: string;
  done: boolean;
  next_cursor: string | null;
  stats: { processed: number; written: number; skipped: number; errors: number };
  spent_usd: number;
  status?: string;
  summary?: string;
}

export async function listMaintenancePhases(): Promise<MaintenancePhaseInfo[]> {
  const { ALL_PHASES } = await import('../../cycle.ts');
  const phases: MaintenancePhaseInfo[] = ALL_PHASES.map(name => {
    const info = phaseInfo(name);
    const agentic = AGENTIC_PHASES.has(name);
    return {
      phase: name,
      description: info.description,
      kind: agentic ? 'agentic' as const : 'inline' as const,
      needs_source: info.scope === 'source',
      spends_llm: info.spends_llm,
      default_max_items: agentic ? 5 : 100,
    };
  });
  phases.push({ phase: INGEST_PHASE, description: 'Write captured POST /ingest bodies (queued ingest_capture work items) as pages', kind: 'inline',
    needs_source: false, spends_llm: false, default_max_items: 50 });
  phases.push({ phase: JOBS_DRAIN_PHASE, description: 'Run queued jobs no other phase covers: facts-absorb, sync and deferred link extraction', kind: 'inline',
    needs_source: false, spends_llm: true, default_max_items: 50 });
  return phases;
}

export function maintenanceBusy(retryAfterMs: number, holder?: string) {
  const e = opError('maintenance_busy', `Another maintenance run holds the brain's cycle lock${holder ? ` (${holder})` : ''}; nothing ran.`,
    'Call run_maintenance again with the same arguments after retry_after_ms.', { retryable: true });
  e.retryAfterMs = Math.max(5_000, Math.min(300_000, Math.round(retryAfterMs)));
  return e;
}

function invalid(message: string) {
  return opError('invalid_params', message, 'Fix the argument and call again; list_maintenance_phases lists the phases and their kinds.');
}

function sliceNumber(cursor: string | null | undefined): number {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  const m = /^s(\d{1,9})$/.exec(cursor);
  if (!m) throw invalid('cursor must be a next_cursor value returned by run_maintenance');
  return Number(m[1]);
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
function pick(details: Record<string, unknown>, keys: string[]): number {
  for (const k of keys) if (num(details[k])) return num(details[k]);
  const totals = details.totals as Record<string, unknown> | undefined;
  if (totals && typeof totals === 'object') for (const k of keys) if (num(totals[k])) return num(totals[k]);
  return 0;
}

/**
 * Whether a phase stopped because its time slice ran out, so the executor
 * should call again with next_cursor. Only a deadline counts: a phase that
 * spent its cost budget is done for now (calling again would only repeat the
 * refusal). Reads the phases' stop flags by value, never key names: results
 * carry `deadline_hit: false`, `budget_exhausted: false` or `time_budget_ms`
 * on every run, and matching those names made such phases (grade_takes,
 * calibration_profile, content_repair) look unfinished forever.
 */
export function phaseHitDeadline(result: PhaseResult | null): boolean {
  const d = (result?.details ?? {}) as Record<string, unknown>;
  if (d.deadline_hit === true || d.skipped_by_brain_wide_walltime === true || d.reason === 'deadline') return true;
  const reason = typeof d.stopped_reason === 'string' ? d.stopped_reason : '';
  return /deadline|time_budget|walltime/i.test(reason);
}

/** Best-effort stats from a phase's free-form details. */
export function statsFromPhase(result: PhaseResult | null): RunMaintenanceOutput['stats'] & { spent_usd: number } {
  const d = (result?.details ?? {}) as Record<string, unknown>;
  return {
    processed: pick(d, ['processed', 'pages_processed', 'checked', 'scanned', 'candidates', 'pages', 'files', 'completed']),
    written: pick(d, ['written', 'pages_written', 'fixed', 'inserted', 'imported', 'updated', 'created', 'embedded']),
    skipped: pick(d, ['skipped', 'pages_skipped', 'unchanged']),
    errors: pick(d, ['errors', 'failed', 'error_count']) + (result?.status === 'fail' ? 1 : 0),
    spent_usd: pick(d, ['spent_usd', 'cost_usd', 'total_cost_usd', 'spent']),
  };
}

async function lockRetryAfter(engine: BrainEngine): Promise<{ ms: number; holder?: string }> {
  try {
    const rows = await engine.executeRaw<{ id: string; holder_host: string | null; holder_pid: number; ms: number | string }>(
      `SELECT id, holder_host, holder_pid, GREATEST(0, EXTRACT(EPOCH FROM (ttl_expires_at - now())) * 1000) AS ms
         FROM gbrain_cycle_locks WHERE ttl_expires_at > now() ORDER BY ttl_expires_at LIMIT 1`, []);
    if (!rows[0]) return { ms: 15_000 };
    return { ms: Math.min(Number(rows[0].ms), 60_000), holder: `${rows[0].id} on ${rows[0].holder_host ?? 'unknown host'}` };
  } catch (e) {
    rethrowCapabilityRefusal(e);
    return { ms: 15_000 }; // silent-read-ok: the lock row is advisory for retry_after_ms; the busy answer itself already stands
  }
}

async function storedRun(engine: BrainEngine, key: string, cursor: string): Promise<RunMaintenanceOutput | null> {
  const rows = await engine.executeRaw<{ result: RunMaintenanceOutput | string }>(
    'SELECT result FROM gbrain_maintenance_runs WHERE idempotency_key = $1 AND cursor = $2', [key, cursor]);
  if (!rows[0]) return null;
  return typeof rows[0].result === 'string' ? JSON.parse(rows[0].result) as RunMaintenanceOutput : rows[0].result;
}

async function storeRun(engine: BrainEngine, key: string, cursor: string, phase: string, out: RunMaintenanceOutput): Promise<void> {
  await executeRawJsonb(engine,
    `INSERT INTO gbrain_maintenance_runs (idempotency_key, cursor, phase, result) VALUES ($1, $2, $3, $4::jsonb)
     ON CONFLICT (idempotency_key, cursor) DO NOTHING`, [key, cursor, phase], [out]);
}

export async function runMaintenance(engine: BrainEngine, input: RunMaintenanceInput, opts: { remote: boolean; nowMs?: number }): Promise<RunMaintenanceOutput> {
  const phase = String(input.phase ?? '');
  if (AGENTIC_PHASES.has(phase)) throw invalid(`${phase} is an agentic phase: use plan_maintenance and submit_maintenance_result`);
  if (phase !== INGEST_PHASE && phase !== JOBS_DRAIN_PHASE && !isKnownPhase(phase)) throw invalid(`unknown maintenance phase "${phase}"`);
  const slice = sliceNumber(input.cursor);
  const cursorKey = input.cursor ?? '';
  // A preview is never stored: the real run under the same key must still run.
  const key = input.idempotency_key && !input.dry_run ? String(input.idempotency_key).slice(0, 512) : null;
  if (key) {
    const prior = await storedRun(engine, key, cursorKey);
    if (prior) return prior;
  }
  const nowMs = opts.nowMs ?? Date.now();
  const signal = AbortSignal.timeout(MAINTENANCE_CALL_MAX_MS - (Date.now() - nowMs));
  const out = phase === SYNC_PHASE && input.source_id
    ? await syncSource(engine, input.source_id, { dryRun: !!input.dry_run, signal })
    : phase === INGEST_PHASE
    ? await runIngestSlice(engine, { deadlineAtMs: nowMs + MAINTENANCE_SLICE_MS, signal, maxItems: input.max_items, dryRun: !!input.dry_run })
    : phase === JOBS_DRAIN_PHASE || (phase === FACTS_DRAIN_PHASE && await factsLeftToWorker(engine))
    ? await drainJobs(engine, phase, { deadlineAtMs: nowMs + MAINTENANCE_SLICE_MS, signal, maxItems: input.max_items, dryRun: !!input.dry_run })
    : await runCyclePhaseSlice(engine, phase, { sourceId: input.source_id, deadlineAtMs: cyclePhaseDeadlineAt(nowMs), signal, dryRun: !!input.dry_run, remote: opts.remote });
  const result: RunMaintenanceOutput = { ...out, phase, next_cursor: out.done ? null : `s${slice + 1}` };
  if (key) await storeRun(engine, key, cursorKey, phase, result);
  return result;
}

/** Whether this brain's facts_drain phase does nothing because a job worker is expected to run the facts-absorb jobs. */
async function factsLeftToWorker(engine: BrainEngine): Promise<boolean> {
  const { readFactsDrainStatus } = await import('../../facts/drain.ts');
  return (await readFactsDrainStatus(engine)).health === 'not_applicable';
}

async function drainJobs(engine: BrainEngine, phase: string, ctx: { deadlineAtMs: number; signal: AbortSignal; maxItems?: number; dryRun: boolean }) {
  const { DRAINED_JOBS, FACTS_ABSORB_JOBS, runQueuedJobsSlice } = await import('./jobs-drain.ts');
  return runQueuedJobsSlice(engine, phase === FACTS_DRAIN_PHASE ? FACTS_ABSORB_JOBS : DRAINED_JOBS, ctx);
}

async function syncSource(engine: BrainEngine, sourceId: string, opts: { dryRun: boolean; signal: AbortSignal }) {
  const { runSourceSyncSlice, SourceSyncBusy } = await import('./source-sync.ts');
  try {
    return await runSourceSyncSlice(engine, sourceId, opts);
  } catch (e) {
    if (e instanceof SourceSyncBusy) throw maintenanceBusy(SYNC_BUSY_RETRY_MS, `a sync of source ${sourceId}`);
    throw e;
  }
}

/**
 * The checkout a phase of `sourceId` works on: the source's own local_path, as in `gbrain dream --source`.
 * Without one, the default source falls back to `sync.repo_path` (undefined); any other source has none ('' = no
 * checkout), so its phases never run on the default source's files. A recorded path that is gone fails the phase.
 */
async function sourceCheckout(engine: BrainEngine, sourceId = 'default'): Promise<string | undefined> {
  const path = (await fetchSource(engine, sourceId))?.local_path;
  if (path && isAbsolute(path)) return path;
  return sourceId === 'default' ? undefined : '';
}

async function runCyclePhaseSlice(engine: BrainEngine, phase: string,
  ctx: { sourceId?: string; deadlineAtMs: number; signal: AbortSignal; dryRun: boolean; remote: boolean }): Promise<Omit<RunMaintenanceOutput, 'phase' | 'next_cursor'>> {
  const outcome = await runPhase(engine, phase, { ...ctx, remote: ctx.remote, repoPath: await sourceCheckout(engine, ctx.sourceId), proposeTakesSlice: PROPOSE_TAKES_SLICE });
  // A brain-wide phase that finds the lease held reports itself skipped; stored as done, it would wait for the next schedule.
  const phaseReason = (outcome.result?.details as Record<string, unknown> | undefined)?.reason;
  if ((outcome.status === 'skipped' && outcome.report.reason === 'cycle_already_running') || phaseReason === MAINTENANCE_LOCK_BUSY) {
    const { ms, holder } = await lockRetryAfter(engine);
    throw maintenanceBusy(ms, holder);
  }
  const { spent_usd, ...stats } = statsFromPhase(outcome.result);
  const stoppedEarly = ctx.signal.aborted || Date.now() >= ctx.deadlineAtMs || phaseHitDeadline(outcome.result);
  return {
    done: !stoppedEarly || outcome.status === 'clean',
    stats,
    spent_usd,
    status: outcome.result?.status ?? outcome.status,
    summary: outcome.result?.summary ?? outcome.report.reason ?? '',
  };
}

/** Runs queued ingest_capture work items inline until the deadline, max_items, or the queue is empty. */
async function runIngestSlice(engine: BrainEngine, ctx: { deadlineAtMs: number; signal: AbortSignal; maxItems?: number; dryRun: boolean }): Promise<Omit<RunMaintenanceOutput, 'phase' | 'next_cursor'>> {
  const stats = { processed: 0, written: 0, skipped: 0, errors: 0 };
  const [{ n }] = await engine.executeRaw<{ n: number | string }>(
    "SELECT count(*)::int AS n FROM minion_jobs WHERE name = 'ingest_capture' AND status IN ('waiting', 'delayed')", []);
  if (ctx.dryRun || Number(n) === 0) return { done: true, stats: { ...stats, skipped: Number(n) }, spent_usd: 0, status: ctx.dryRun ? 'skipped' : 'clean', summary: `${n} queued capture(s)` };
  const { tryAcquireDbLock } = await import('../../db-lock.ts');
  const { MAINTENANCE_LEASE_ID } = await import('../../cycle/lock-set.ts');
  const lock = await tryAcquireDbLock(engine, MAINTENANCE_LEASE_ID, 5);
  if (!lock) {
    const { ms, holder } = await lockRetryAfter(engine);
    throw maintenanceBusy(ms, holder);
  }
  const maxItems = Math.max(1, Math.min(500, Math.floor(ctx.maxItems ?? 50)));
  let drained = false;
  try {
    const { MinionQueue } = await import('../../minions/queue.ts');
    const { buildJobContext } = await import('../../minions/job-context.ts');
    const { authorizeJobExecution, withSubmissionAuthority } = await import('../../minions/submission-authority.ts');
    const { makeIngestCaptureHandler } = await import('../../minions/handlers/ingest-capture.ts');
    const { UnrecoverableError } = await import('../../minions/errors.ts');
    const { calculateBackoff } = await import('../../minions/backoff.ts');
    const queue = new MinionQueue(engine);
    const handler = makeIngestCaptureHandler(engine);
    while (stats.processed < maxItems && Date.now() < ctx.deadlineAtMs && !ctx.signal.aborted) {
      const token = randomUUID();
      const job = await queue.claim(token, 120_000, 'default', ['ingest_capture']);
      if (!job) { drained = true; break; }
      stats.processed++;
      try {
        const authority = await authorizeJobExecution(engine, job);
        const jobCtx = buildJobContext(engine, queue, job, token, ctx.signal, ctx.signal);
        const value = await withSubmissionAuthority(authority, () => handler(jobCtx), ctx.signal);
        await queue.completeJob(job.id, token, value as unknown as Record<string, unknown>);
        stats.written++;
      } catch (e) {
        stats.errors++;
        const dead = e instanceof UnrecoverableError || job.attempts_made + 1 >= job.max_attempts;
        await queue.failJob(job.id, token, e instanceof Error ? e.message : String(e), dead ? 'dead' : 'delayed',
          dead ? 0 : calculateBackoff({ ...job, attempts_made: job.attempts_made + 1 }));
      }
    }
  } finally {
    await lock.release().catch(() => {});
  }
  return { done: drained, stats, spent_usd: 0, status: stats.errors ? 'warn' : 'ok', summary: `wrote ${stats.written} capture(s)` };
}
