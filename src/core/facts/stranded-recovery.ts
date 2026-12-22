/**
 * GST-6991 Outcome 2: Safe, revision-checked, idempotent recovery for already
 * stranded (dead) `facts-absorb` jobs.
 *
 * Strictly read-only in `dryRun: true` mode (zero DB writes). In `dryRun: false`
 * mode, re-queues ONLY dead jobs positively and unambiguously proven from
 * structured DB state to have failed exclusively due to pre-admission writer
 * or sync contention (`write_deferred_unadmitted` for EVERY claim across the
 * job's lifetime in an isolated same-slug execution window, with ZERO
 * overlapping same-slug `facts-absorb` jobs, ZERO non-deferral `facts:absorb`
 * log entries, ZERO contradictory error/stacktrace records, ZERO operator clear
 * tombstones, and ZERO structured refusals), whose live page revision and write
 * authority STILL pass `readFactsBackstopJobPage`, and that have neither an
 * already-completed nor an in-flight sibling.
 *
 * Fail-closed rule: because `ingest_log` correlates by `(source_id, slug)`
 * rather than `job_id`, any overlapping same-slug job, mixed/prior provider
 * evidence, unaccounted claim, corrupted clear-state config, or expired
 * `ingest_log` evidence stays `unknown` (`eligible: false`) and is NEVER
 * auto-retried.
 */
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { retryMinionJobWithGuard } from '../minions/queue.ts';
import { OperationError } from '../ops/contract.ts';
import { readFactsBackstopJobPage } from '../persistence/effect-facts.ts';
import { ALL_SOURCES } from '../source-id.ts';
import { WRITE_DEFERRED_UNADMITTED } from './absorb-log.ts';
import { FACTS_ABSORB_RETRY_STATE_KEY } from './dead-absorb-retry.ts';
import { hasBlockedDerivedCoverageForStrandedRetrySql, isMissingDerivedCoverageSchemaError } from './durable-coverage.ts';

export type StrandedCategory =
  | 'sync_collision'
  | 'stale_superseded'
  | 'already_completed'
  | 'in_flight'
  | 'unknown';

export type StrandedDisposition =
  | 'writer_lock_contention'
  | 'sync_conflict'
  | 'ambiguous_overlap'
  | 'mixed_or_provider_attempt'
  | 'unaccounted_attempts'
  | 'evidence_expired'
  | 'structured_refusal'
  | 'stale'
  | 'completed'
  | 'in_flight'
  | 'unknown';

export type StrandedAction = 'would_requeue' | 'requeued' | 'skipped' | 'changed_since_plan';

export interface StrandedJobItem {
  job_id: number;
  idempotency_key: string | null;
  source_id: string;
  slug: string | null;
  page_id: number | null;
  revision: string | null;
  category: StrandedCategory;
  disposition: StrandedDisposition;
  eligible: boolean;
  reason: string;
  action: StrandedAction;
}

export interface StrandedRecoveryReport {
  schema_version: 1;
  mode: 'dry_run' | 'apply';
  source_id: string | null;
  counts: {
    total_examined: number;
    sync_collision: number;
    stale_superseded: number;
    already_completed: number;
    in_flight: number;
    unknown: number;
  };
  dispositions: Record<StrandedDisposition, number>;
  actions: {
    requeued: number;
    would_requeue: number;
    skipped: number;
    changed_since_plan: number;
  };
  reconciled: boolean;
  items: StrandedJobItem[];
}

export interface StrandedRecoveryOptions {
  dryRun: boolean;
  sourceId?: string;
}

interface DeadJobRow {
  id: number | string;
  idempotency_key: string | null;
  attempts_made: number | string | null;
  attempts_started: number | string | null;
  claim_generation: number | string | null;
  error_text: string | null;
  stacktrace: unknown;
  data: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  created_at: string | Date;
  started_at: string | Date | null;
  finished_at: string | Date | null;
  updated_at: string | Date;
}

interface SiblingJobRow {
  id: number | string;
  status: string;
  source_id: string;
  slug: string | null;
  page_id: number | string | null;
  revision: string | null;
  usable_completed: boolean;
  created_at: string | Date;
  finished_at: string | Date | null;
  updated_at: string | Date;
}

interface AbsorbLogRow {
  source_id: string;
  slug: string | null;
  reason: string;
  detail_code: string | null;
  created_at: string | Date;
}

interface JobWindow {
  id: number;
  startMs: number;
  endMs: number;
}

interface StrandedContext {
  completedByRev: Set<string>;
  latestCompletionBySlug: Map<string, number>;
  inFlightByRev: Set<string>;
  inFlightBySlug: Set<string>;
  inFlightByPage: Set<string>;
  windowsBySlug: Map<string, JobWindow[]>;
  logsBySlug: Map<string, AbsorbLogRow[]>;
  clearedKeys: Set<string>;
  clearedStateUnreadable: boolean;
}

const LIVE_JOB_STATUSES = new Set(['waiting', 'active', 'delayed', 'paused', 'waiting-children']);
const WINDOW_PAD_MS = 1_000;
const USABLE_COMPLETION_SQL = `COALESCE(result->>'skipped', '') = ''
  AND COALESCE(result->>'skipped_reason', '') = ''
  AND COALESCE(result->>'job_outcome', '') NOT IN ('failed', 'refused')
  AND CASE WHEN jsonb_typeof(result->'refused') = 'array' THEN jsonb_array_length(result->'refused') = 0 ELSE true END
  AND CASE WHEN jsonb_typeof(result->'fence_refused') = 'number' THEN (result->>'fence_refused')::numeric = 0 ELSE true END`;
const CONTRADICTORY_TERMINAL_ERROR_RE = /timeout exceeded|wall-clock timeout exceeded|\bstalled\b|\babort(?:ed)?\b|^\[facts-extract\]|facts_absorb_write_refused/i;

function emptyDispositions(): Record<StrandedDisposition, number> {
  return {
    writer_lock_contention: 0,
    sync_conflict: 0,
    ambiguous_overlap: 0,
    mixed_or_provider_attempt: 0,
    unaccounted_attempts: 0,
    evidence_expired: 0,
    structured_refusal: 0,
    stale: 0,
    completed: 0,
    in_flight: 0,
    unknown: 0,
  };
}

function toMs(ts: string | Date | null | undefined): number {
  if (!ts) return NaN;
  return ts instanceof Date ? ts.getTime() : Date.parse(ts);
}

function revKey(sourceId: string, pageId: number, revision: string): string {
  return `${sourceId}\0${pageId}\0${revision}`;
}

function slugKey(sourceId: string, slug: string): string {
  return `${sourceId}\0${slug}`;
}

function pageKey(sourceId: string, pageId: number): string {
  return `${sourceId}\0p:${pageId}`;
}

function targetKey(sourceId: string, slug: string, pageId: number | null, revision: string | null): string {
  return pageId !== null && revision !== null ? revKey(sourceId, pageId, revision) : slugKey(sourceId, slug);
}

function hasStructuredRefusal(result: Record<string, unknown> | null | undefined): boolean {
  if (!result || typeof result !== 'object') return false;
  if (result.job_outcome === 'refused') return true;
  const refusal = result.refusal as { code?: unknown } | null | undefined;
  return typeof refusal?.code === 'string' && refusal.code.length > 0;
}

function isExpectedRetryRefusal(err: unknown): boolean {
  if (err instanceof OperationError) return true;
  return err instanceof Error && err.name === 'DelegationDeniedError';
}

function stacktraceEntries(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === 'string');
  if (typeof raw === 'string' && raw.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) return parsed.filter((v): v is string => typeof v === 'string');
    } catch {
      return [raw];
    }
  }
  return [];
}

function hasOverlappingSameSlugJob(
  windows: readonly JobWindow[] | undefined,
  jobId: number,
  startMs: number,
  endMs: number,
): boolean {
  if (!windows || windows.length <= 1) return false;
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) return true;
  const lo = Math.min(startMs, endMs) - WINDOW_PAD_MS;
  const hi = Math.max(startMs, endMs) + WINDOW_PAD_MS;
  for (const w of windows) {
    if (w.id === jobId) continue;
    if (!Number.isFinite(w.startMs) || !Number.isFinite(w.endMs)) return true;
    const oLo = Math.min(w.startMs, w.endMs);
    const oHi = Math.max(w.startMs, w.endMs);
    if (oLo <= hi && oHi >= lo) return true;
  }
  return false;
}

function readClearedRetryKeys(rawConfig: string | null | undefined): { cleared: Set<string>; unreadable: boolean } {
  const cleared = new Set<string>();
  if (!rawConfig || rawConfig.trim() === '') return { cleared, unreadable: false };
  try {
    const parsed = JSON.parse(rawConfig) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { cleared, unreadable: true };
    }
    const obj = parsed as Record<string, unknown>;
    let entries: Record<string, { cleared_at?: unknown } | null>;
    if ('keys' in obj || 'version' in obj) {
      if (!obj.keys || typeof obj.keys !== 'object' || Array.isArray(obj.keys)) {
        return { cleared, unreadable: true };
      }
      entries = obj.keys as Record<string, { cleared_at?: unknown } | null>;
    } else {
      entries = obj as Record<string, { cleared_at?: unknown } | null>;
    }
    for (const [k, v] of Object.entries(entries)) {
      if (v && typeof v === 'object' && typeof v.cleared_at === 'string' && v.cleared_at.length > 0) {
        cleared.add(k);
      }
    }
    return { cleared, unreadable: false };
  } catch {
    // Fail closed if facts.absorb_retry.state is corrupt so operator --clear tombstones are never bypassed.
    return { cleared, unreadable: true };
  }
}

function classifyIsolatedAbsorbWindow(
  logs: readonly AbsorbLogRow[] | undefined,
  startMs: number,
  endMs: number,
  attemptsMade: number,
  attemptsStarted: number,
  claimGeneration: number,
  terminalStartedMs: number,
  errorText: string | null,
  stacktrace: unknown,
): { category: 'sync_collision' | 'unknown'; disposition: StrandedDisposition; reason: string } {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs)) {
    return { category: 'unknown', disposition: 'evidence_expired', reason: 'invalid_job_window' };
  }
  const lo = Math.min(startMs, endMs) - WINDOW_PAD_MS;
  const hi = Math.max(startMs, endMs) + WINDOW_PAD_MS;
  const inWindow: AbsorbLogRow[] = [];
  if (logs) {
    for (const row of logs) {
      const ts = toMs(row.created_at);
      if (Number.isFinite(ts) && ts >= lo && ts <= hi) inWindow.push(row);
    }
  }
  if (inWindow.length === 0) {
    return { category: 'unknown', disposition: 'evidence_expired', reason: 'evidence_expired_or_missing' };
  }
  let lastNonDeferral: string | null = null;
  for (const row of inWindow) {
    if (row.reason !== WRITE_DEFERRED_UNADMITTED) lastNonDeferral = row.reason;
  }
  if (lastNonDeferral !== null) {
    return { category: 'unknown', disposition: 'mixed_or_provider_attempt', reason: lastNonDeferral };
  }
  // Check both final error_text and every historical stacktrace entry (preserved across retryJob).
  if (
    (errorText && CONTRADICTORY_TERMINAL_ERROR_RE.test(errorText))
    || stacktraceEntries(stacktrace).some((entry) => CONTRADICTORY_TERMINAL_ERROR_RE.test(entry))
  ) {
    return { category: 'unknown', disposition: 'unaccounted_attempts', reason: 'contradictory_terminal_error' };
  }
  // Every claim across the job's entire lifetime (including prior lives preserved in claim_generation)
  // must be accounted for by a structured write_deferred_unadmitted log row.
  const expectedMin = Math.max(1, attemptsMade, attemptsStarted, claimGeneration);
  if (inWindow.length < expectedMin) {
    return { category: 'unknown', disposition: 'unaccounted_attempts', reason: 'unaccounted_attempts_ambiguous' };
  }
  if (claimGeneration > attemptsStarted && !Number.isFinite(terminalStartedMs)) {
    return { category: 'unknown', disposition: 'unaccounted_attempts', reason: 'unlogged_prior_life_claim' };
  }
  if (Number.isFinite(terminalStartedMs)) {
    const termLo = Math.min(terminalStartedMs, endMs) - WINDOW_PAD_MS;
    const termHi = Math.max(terminalStartedMs, endMs) + WINDOW_PAD_MS;
    const hasTerminalLog = inWindow.some((row) => {
      const ts = toMs(row.created_at);
      return Number.isFinite(ts) && ts >= termLo && ts <= termHi;
    });
    if (!hasTerminalLog) {
      return { category: 'unknown', disposition: 'unaccounted_attempts', reason: 'terminal_attempt_unlogged' };
    }
  }
  // Do NOT filter empty detail codes: a blank/malformed deferral row must fail closed.
  const detailCodes = new Set(inWindow.map((r) => (r.detail_code ?? '').trim()));
  if (detailCodes.size === 1 && detailCodes.has('writer_lock_unavailable')) {
    return {
      category: 'sync_collision',
      disposition: 'writer_lock_contention',
      reason: `${WRITE_DEFERRED_UNADMITTED}:writer_lock_unavailable`,
    };
  }
  if (detailCodes.size === 1 && detailCodes.has('sync_conflict')) {
    return {
      category: 'sync_collision',
      disposition: 'sync_conflict',
      reason: `${WRITE_DEFERRED_UNADMITTED}:sync_conflict`,
    };
  }
  return { category: 'unknown', disposition: 'unknown', reason: 'ambiguous_deferral_code' };
}

async function loadStrandedContext(engine: BrainEngine, deadRows: readonly DeadJobRow[]): Promise<StrandedContext> {
  const deadSources = new Set<string>();
  const deadSlugs = new Set<string>();
  const deadPageIds = new Set<string>();
  for (const row of deadRows) {
    const data = row.data && typeof row.data === 'object' ? row.data : {};
    const sid = typeof data.sourceId === 'string' && data.sourceId ? data.sourceId : 'default';
    deadSources.add(sid);
    if (typeof data.slug === 'string' && data.slug) deadSlugs.add(data.slug);
    if (typeof data.page_id === 'number' && Number.isSafeInteger(data.page_id)) deadPageIds.add(String(data.page_id));
  }
  const sourceList = [...deadSources];
  const slugList = [...deadSlugs];
  const pageIdList = [...deadPageIds];

  const siblingRows = slugList.length > 0 || pageIdList.length > 0
    ? await engine.executeRaw<SiblingJobRow>(
        `SELECT id,
                status,
                COALESCE(data->>'sourceId', 'default') AS source_id,
                data->>'slug' AS slug,
                CASE WHEN (data->>'page_id') ~ '^[0-9]+$' THEN (data->>'page_id')::int ELSE NULL END AS page_id,
                data->>'revision' AS revision,
                (status = 'completed' AND ${USABLE_COMPLETION_SQL}) AS usable_completed,
                created_at,
                finished_at,
                updated_at
           FROM minion_jobs
          WHERE name = 'facts-absorb'
            AND COALESCE(data->>'sourceId', 'default') = ANY($1::text[])
            AND (data->>'slug' = ANY($2::text[]) OR data->>'page_id' = ANY($3::text[]))`,
        [sourceList, slugList, pageIdList],
      )
    : [];

  const completedByRev = new Set<string>();
  const latestCompletionBySlug = new Map<string, number>();
  const inFlightByRev = new Set<string>();
  const inFlightBySlug = new Set<string>();
  const inFlightByPage = new Set<string>();
  const windowsBySlug = new Map<string, JobWindow[]>();

  for (const s of siblingRows) {
    const sid = Number(s.id);
    const pageId = s.page_id !== null && s.page_id !== undefined ? Number(s.page_id) : null;
    if (s.slug) {
      const key = slugKey(s.source_id, s.slug);
      let arr = windowsBySlug.get(key);
      if (!arr) { arr = []; windowsBySlug.set(key, arr); }
      arr.push({ id: sid, startMs: toMs(s.created_at), endMs: toMs(s.finished_at ?? s.updated_at) });
    }
    if (s.usable_completed) {
      if (pageId !== null && s.revision) completedByRev.add(revKey(s.source_id, pageId, s.revision));
      if (s.slug) {
        const key = slugKey(s.source_id, s.slug);
        const fin = toMs(s.finished_at);
        if (Number.isFinite(fin) && fin > (latestCompletionBySlug.get(key) ?? -Infinity)) {
          latestCompletionBySlug.set(key, fin);
        }
      }
    } else if (LIVE_JOB_STATUSES.has(s.status)) {
      if (pageId !== null && s.revision) inFlightByRev.add(revKey(s.source_id, pageId, s.revision));
      if (s.slug) inFlightBySlug.add(slugKey(s.source_id, s.slug));
      if (pageId !== null) inFlightByPage.add(pageKey(s.source_id, pageId));
    }
  }

  const absorbLogs = slugList.length > 0
    ? await engine.executeRaw<AbsorbLogRow>(
        `SELECT source_id,
                source_ref AS slug,
                split_part(summary, ':', 1) AS reason,
                split_part(trim(split_part(summary, ':', 2)), ' ', 1) AS detail_code,
                created_at
           FROM ingest_log
          WHERE source_type = 'facts:absorb'
            AND source_id = ANY($1::text[])
            AND source_ref = ANY($2::text[])
          ORDER BY created_at ASC`,
        [sourceList, slugList],
      )
    : [];

  const logsBySlug = new Map<string, AbsorbLogRow[]>();
  for (const row of absorbLogs) {
    if (!row.slug) continue;
    const key = slugKey(row.source_id, row.slug);
    let arr = logsBySlug.get(key);
    if (!arr) { arr = []; logsBySlug.set(key, arr); }
    arr.push(row);
  }

  const clearedState = readClearedRetryKeys(await engine.getConfig(FACTS_ABSORB_RETRY_STATE_KEY));
  return {
    completedByRev,
    latestCompletionBySlug,
    inFlightByRev,
    inFlightBySlug,
    inFlightByPage,
    windowsBySlug,
    logsBySlug,
    clearedKeys: clearedState.cleared,
    clearedStateUnreadable: clearedState.unreadable,
  };
}

async function classifyDeadJob(
  engine: BrainEngine,
  row: DeadJobRow,
  ctx: StrandedContext,
  plannedTargets: ReadonlySet<string>,
): Promise<{
  jobId: number;
  sourceId: string;
  slug: string | null;
  pageId: number | null;
  revision: string | null;
  data: Record<string, unknown>;
  category: StrandedCategory;
  disposition: StrandedDisposition;
  reason: string;
}> {
  const jobId = Number(row.id);
  const attemptsMade = Number(row.attempts_made ?? 0);
  const attemptsStarted = Number(row.attempts_started ?? 0);
  const claimGeneration = Number(row.claim_generation ?? 0);
  const data = row.data && typeof row.data === 'object' ? row.data : {};
  const sourceId = typeof data.sourceId === 'string' && data.sourceId ? data.sourceId : 'default';
  const slug = typeof data.slug === 'string' && data.slug ? data.slug : null;
  const pageId = typeof data.page_id === 'number' && Number.isSafeInteger(data.page_id) ? data.page_id : null;
  const revision = typeof data.revision === 'string' && data.revision ? data.revision : null;
  const createdMs = toMs(row.created_at);
  const startedMs = toMs(row.started_at);
  const endedMs = toMs(row.finished_at ?? row.updated_at);
  const base = { jobId, sourceId, slug, pageId, revision, data };

  if (!slug) return { ...base, category: 'unknown', disposition: 'unknown', reason: 'missing_slug' };

  const sKey = slugKey(sourceId, slug);
  const tKey = targetKey(sourceId, slug, pageId, revision);
  const rKey = pageId !== null && revision !== null ? revKey(sourceId, pageId, revision) : null;

  if (rKey && ctx.completedByRev.has(rKey)) {
    return { ...base, category: 'already_completed', disposition: 'completed', reason: 'same_revision_completed' };
  }
  if (rKey && (ctx.inFlightByRev.has(rKey) || plannedTargets.has(tKey))) {
    return {
      ...base,
      category: 'in_flight',
      disposition: 'in_flight',
      reason: plannedTargets.has(tKey) ? 'duplicate_dead_target_already_planned' : 'same_revision_in_flight',
    };
  }

  let pageCheck: Awaited<ReturnType<typeof readFactsBackstopJobPage>> | { error: true };
  try {
    pageCheck = await readFactsBackstopJobPage(engine, data);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (!isExpectedRetryRefusal(err)) throw err;
    pageCheck = { error: true };
  }
  if ('error' in pageCheck) return { ...base, category: 'unknown', disposition: 'unknown', reason: 'revision_check_error' };
  if ('skipped' in pageCheck) return { ...base, category: 'stale_superseded', disposition: 'stale', reason: pageCheck.skipped ?? 'stale_superseded' };
  const resolvedPageId = pageId ?? Number(pageCheck.page.id);
  const coverageBlocked = await hasBlockedDerivedCoverageForStrandedRetrySql(engine, resolvedPageId, revision)
    .catch(err => (isMissingDerivedCoverageSchemaError(err) ? false : Promise.reject(err)));
  if (coverageBlocked) {
    return { ...base, pageId: resolvedPageId, category: 'unknown', disposition: 'unknown', reason: 'durable_coverage_blocked' };
  }
  if (revision === null && (ctx.latestCompletionBySlug.get(sKey) ?? -Infinity) >= createdMs) {
    return { ...base, category: 'already_completed', disposition: 'completed', reason: 'later_completion_exists' };
  }
  if (ctx.inFlightBySlug.has(sKey) || (pageId !== null && ctx.inFlightByPage.has(pageKey(sourceId, pageId))) || plannedTargets.has(tKey)) {
    return {
      ...base,
      category: 'in_flight',
      disposition: 'in_flight',
      reason: plannedTargets.has(tKey) ? 'duplicate_dead_target_already_planned' : 'sibling_job_in_flight',
    };
  }
  if (row.idempotency_key && ctx.clearedStateUnreadable) {
    return { ...base, category: 'unknown', disposition: 'unknown', reason: 'cleared_state_unreadable' };
  }
  if (row.idempotency_key && ctx.clearedKeys.has(row.idempotency_key)) {
    return { ...base, category: 'unknown', disposition: 'unknown', reason: 'operator_cleared' };
  }
  if (hasStructuredRefusal(row.result)) {
    return {
      ...base,
      category: 'unknown',
      disposition: 'structured_refusal',
      reason: `write_refused:${String((row.result?.refusal as { code?: unknown } | undefined)?.code ?? 'refused')}`,
    };
  }
  if (hasOverlappingSameSlugJob(ctx.windowsBySlug.get(sKey), jobId, createdMs, endedMs)) {
    return { ...base, category: 'unknown', disposition: 'ambiguous_overlap', reason: 'overlapping_same_slug_job_ambiguous' };
  }

  const classified = classifyIsolatedAbsorbWindow(
    ctx.logsBySlug.get(sKey),
    createdMs,
    endedMs,
    attemptsMade,
    attemptsStarted,
    claimGeneration,
    startedMs,
    row.error_text,
    row.stacktrace,
  );
  return { ...base, ...classified };
}

async function guardStrandedRetryInTx(
  tx: BrainEngine,
  jobId: number,
  sourceId: string,
  slug: string,
  pageId: number | null,
  revision: string | null,
  createdAtIso: string | null,
): Promise<boolean> {
  await tx.executeRaw("SELECT pg_advisory_xact_lock(hashtext('facts-absorb-recovery:' || $1))", [sourceId]);
  const pageIdText = pageId !== null ? String(pageId) : null;
  const blocked = await tx.executeRaw<{ blocked: number }>(
    `SELECT 1 AS blocked
       FROM minion_jobs
      WHERE name = 'facts-absorb'
        AND id <> $2
        AND COALESCE(data->>'sourceId', 'default') = $1
        AND (
          (status IN ('waiting', 'delayed', 'active') AND (
            data->>'slug' = $3
            OR ($4::text IS NOT NULL AND data->>'page_id' = $4::text)
          ))
          OR (status = 'completed' AND (${USABLE_COMPLETION_SQL}) AND (
            ($4::text IS NOT NULL AND $5::text IS NOT NULL
              AND data->>'page_id' = $4::text
              AND data->>'revision' = $5::text)
            OR ($4::text IS NULL AND $5::text IS NOT NULL
              AND data->>'slug' = $3
              AND data->>'revision' = $5::text)
            OR ($5::text IS NULL
              AND data->>'slug' = $3
              AND ($6::timestamptz IS NULL OR COALESCE(finished_at, updated_at) >= $6::timestamptz))
          ))
        )
      LIMIT 1`,
    [sourceId, jobId, slug, pageIdText, revision, createdAtIso],
  );
  if (blocked.length > 0) return false;
  if (pageId !== null) {
    const coverageBlocked = await hasBlockedDerivedCoverageForStrandedRetrySql(tx, pageId, revision)
      .catch(err => (isMissingDerivedCoverageSchemaError(err) ? false : Promise.reject(err)));
    if (coverageBlocked) return false;
  }
  return true;
}

export async function recoverStrandedFactsAbsorb(
  engine: BrainEngine,
  opts: StrandedRecoveryOptions,
): Promise<StrandedRecoveryReport> {
  const sourceFilter = opts.sourceId && opts.sourceId !== '*' && opts.sourceId !== ALL_SOURCES ? opts.sourceId : null;
  const deadRows = await engine.executeRaw<DeadJobRow>(
    `SELECT id, idempotency_key, attempts_made, attempts_started, claim_generation, error_text, stacktrace, data, result, created_at, started_at, finished_at, updated_at
       FROM minion_jobs
      WHERE name = 'facts-absorb'
        AND status = 'dead'
        ${sourceFilter ? "AND COALESCE(data->>'sourceId', 'default') = $1" : ''}
      ORDER BY id ASC`,
    sourceFilter ? [sourceFilter] : undefined,
  );

  const counts = {
    total_examined: deadRows.length,
    sync_collision: 0,
    stale_superseded: 0,
    already_completed: 0,
    in_flight: 0,
    unknown: 0,
  };
  const dispositions = emptyDispositions();
  const actions = { requeued: 0, would_requeue: 0, skipped: 0, changed_since_plan: 0 };
  const items: StrandedJobItem[] = [];

  if (deadRows.length === 0) {
    return { schema_version: 1, mode: opts.dryRun ? 'dry_run' : 'apply', source_id: sourceFilter, counts, dispositions, actions, reconciled: true, items };
  }

  const ctx = await loadStrandedContext(engine, deadRows);
  const plannedTargets = new Set<string>();

  for (const row of deadRows) {
    const info = await classifyDeadJob(engine, row, ctx, plannedTargets);
    counts[info.category]++;
    dispositions[info.disposition]++;
    let action: StrandedAction = 'skipped';
    let reason = info.reason;

    if (info.category === 'sync_collision' && info.slug) {
      const tKey = targetKey(info.sourceId, info.slug, info.pageId, info.revision);
      if (opts.dryRun) {
        plannedTargets.add(tKey);
        action = 'would_requeue';
        actions.would_requeue++;
      } else {
        let recheck: Awaited<ReturnType<typeof readFactsBackstopJobPage>> | { error: true };
        try {
          recheck = await readFactsBackstopJobPage(engine, info.data);
        } catch (err) {
          rethrowCapabilityRefusal(err);
          if (!isExpectedRetryRefusal(err)) throw err;
          recheck = { error: true };
        }
        if ('error' in recheck || 'skipped' in recheck) {
          action = 'changed_since_plan';
          reason = 'skipped' in recheck ? `changed_since_plan:${recheck.skipped ?? 'stale_superseded'}` : 'changed_since_plan:revision_check_error';
          actions.changed_since_plan++;
        } else {
          try {
            const createdMs = toMs(row.created_at);
            const createdAtIso = Number.isFinite(createdMs) ? new Date(createdMs).toISOString() : null;
            const retried = await retryMinionJobWithGuard(
              engine,
              info.jobId,
              tx => guardStrandedRetryInTx(tx, info.jobId, info.sourceId, info.slug!, info.pageId, info.revision, createdAtIso),
            );
            if (retried) {
              plannedTargets.add(tKey);
              action = 'requeued';
              actions.requeued++;
            } else {
              action = 'changed_since_plan';
              reason = 'changed_since_plan:status_changed';
              actions.changed_since_plan++;
            }
          } catch (err) {
            rethrowCapabilityRefusal(err);
            if (!isExpectedRetryRefusal(err)) throw err;
            action = 'changed_since_plan';
            reason = 'changed_since_plan:retry_refused';
            actions.changed_since_plan++;
          }
        }
      }
    } else {
      actions.skipped++;
    }

    items.push({
      job_id: info.jobId,
      idempotency_key: row.idempotency_key,
      source_id: info.sourceId,
      slug: info.slug,
      page_id: info.pageId,
      revision: info.revision,
      category: info.category,
      disposition: info.disposition,
      eligible: info.category === 'sync_collision',
      reason,
      action,
    });
  }

  const categorySum = counts.sync_collision + counts.stale_superseded + counts.already_completed + counts.in_flight + counts.unknown;
  const dispositionSum = Object.values(dispositions).reduce((acc, n) => acc + n, 0);
  const actionSum = actions.requeued + actions.would_requeue + actions.skipped + actions.changed_since_plan;

  return {
    schema_version: 1,
    mode: opts.dryRun ? 'dry_run' : 'apply',
    source_id: sourceFilter,
    counts,
    dispositions,
    actions,
    reconciled:
      categorySum === counts.total_examined &&
      dispositionSum === counts.total_examined &&
      actionSum === counts.total_examined,
    items,
  };
}

export function formatStrandedRecoveryReport(report: StrandedRecoveryReport): string {
  const { counts, dispositions, actions } = report;
  const header = report.mode === 'dry_run'
    ? `Stranded facts-absorb recovery preview (dry-run, read-only${report.source_id ? `, source ${report.source_id}` : ''}):`
    : `Stranded facts-absorb recovery applied (${report.source_id ? `source ${report.source_id}` : 'all sources'}):`;
  const lines = [
    header,
    `  examined=${counts.total_examined} (reconciled=${report.reconciled}): sync_collision=${counts.sync_collision}, stale_superseded=${counts.stale_superseded}, already_completed=${counts.already_completed}, in_flight=${counts.in_flight}, unknown=${counts.unknown}`,
    `  dispositions: writer_lock_contention=${dispositions.writer_lock_contention}, sync_conflict=${dispositions.sync_conflict}, ambiguous_overlap=${dispositions.ambiguous_overlap}, mixed_or_provider_attempt=${dispositions.mixed_or_provider_attempt}, unaccounted_attempts=${dispositions.unaccounted_attempts}, evidence_expired=${dispositions.evidence_expired}, structured_refusal=${dispositions.structured_refusal}`,
    report.mode === 'dry_run'
      ? `  actions: would_requeue=${actions.would_requeue}, skipped=${actions.skipped}`
      : `  actions: requeued=${actions.requeued}, skipped=${actions.skipped}, changed_since_plan=${actions.changed_since_plan}`,
  ];
  for (const item of report.items.slice(0, 50)) {
    lines.push(`  [${item.category}/${item.disposition}] job ${item.job_id} ${item.source_id}:${item.slug ?? '<no-slug>'} (${item.reason}) -> ${item.action}`);
  }
  if (report.items.length > 50) {
    lines.push(`  ... (${report.items.length - 50} more; pass --json for full list)`);
  }
  return lines.join('\n');
}
