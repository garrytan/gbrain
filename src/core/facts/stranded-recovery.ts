/**
 * GST-6991 Outcome 2: Safe, revision-checked, idempotent recovery for already
 * stranded (dead) `facts-absorb` jobs.
 *
 * Strictly read-only in `dryRun: true` mode (zero DB writes). In `dryRun: false`
 * mode, re-queues ONLY dead jobs positively and unambiguously proven from
 * structured DB state to have failed exclusively due to pre-admission writer
 * or sync contention (`write_deferred_unadmitted` for EVERY failed attempt in
 * an isolated same-slug execution window, with ZERO overlapping same-slug
 * `facts-absorb` jobs, ZERO non-deferral `facts:absorb` log entries, and ZERO
 * structured refusals), whose live page revision and write authority STILL
 * pass `readFactsBackstopJobPage`, and that have neither an already-completed
 * nor an in-flight sibling.
 *
 * Fail-closed rule: because `ingest_log` correlates by `(source_id, slug)`
 * rather than `job_id`, any overlapping same-slug job, mixed/prior provider
 * evidence, unaccounted failed attempt, or expired `ingest_log` evidence stays
 * `unknown` (`eligible: false`) and is NEVER auto-retried.
 *
 * Every examined dead job lands in exactly one of 5 disjoint categories so
 * aggregate counts reconcile 100% with zero silent drops:
 *   - `sync_collision`
 *   - `stale_superseded`
 *   - `already_completed`
 *   - `in_flight`
 *   - `unknown`
 */
import type { BrainEngine } from '../engine.ts';
import { MinionQueue } from '../minions/queue.ts';
import { readFactsBackstopJobPage } from '../persistence/effect-facts.ts';
import { ALL_SOURCES } from '../source-id.ts';
import { WRITE_DEFERRED_UNADMITTED } from './absorb-log.ts';
import { FACTS_ABSORB_RETRY_STATE_KEY } from './dead-absorb-retry.ts';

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
  error_text: string | null;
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

const LIVE_JOB_STATUSES = new Set(['waiting', 'active', 'delayed', 'paused', 'waiting-children']);
const WINDOW_PAD_MS = 1_000;
const USABLE_COMPLETION_SQL = `COALESCE(result->>'skipped', '') = ''
  AND COALESCE(result->>'skipped_reason', '') = ''
  AND COALESCE(result->>'job_outcome', '') NOT IN ('failed', 'refused')
  AND CASE WHEN jsonb_typeof(result->'refused') = 'array' THEN jsonb_array_length(result->'refused') = 0 ELSE true END
  AND CASE WHEN jsonb_typeof(result->'fence_refused') = 'number' THEN (result->>'fence_refused')::numeric = 0 ELSE true END`;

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

const CONTRADICTORY_TERMINAL_ERROR_RE = /timeout exceeded|wall-clock timeout exceeded|\bstalled\b|\babort(?:ed)?\b|^\[facts-extract\]|facts_absorb_write_refused/i;

function readClearedRetryKeys(rawConfig: string | null | undefined): Set<string> {
  const cleared = new Set<string>();
  if (!rawConfig) return cleared;
  try {
    const parsed = JSON.parse(rawConfig) as Record<string, unknown> | null;
    const entries = parsed && typeof parsed === 'object' && parsed.keys && typeof parsed.keys === 'object'
      ? parsed.keys as Record<string, { cleared_at?: unknown } | null>
      : parsed as Record<string, { cleared_at?: unknown } | null>;
    if (!entries || typeof entries !== 'object') return cleared;
    for (const [k, v] of Object.entries(entries)) {
      if (v && typeof v === 'object' && typeof v.cleared_at === 'string' && v.cleared_at.length > 0) {
        cleared.add(k);
      }
    }
  } catch {
    // Malformed config JSON must not crash recovery inspection.
  }
  return cleared;
}

function classifyIsolatedAbsorbWindow(
  logs: readonly AbsorbLogRow[] | undefined,
  startMs: number,
  endMs: number,
  attemptsMade: number,
  attemptsStarted: number,
  terminalStartedMs: number,
  errorText: string | null,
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
  // Fail closed if ANY row in the job's execution window is not write_deferred_unadmitted.
  // Checking every row (not just the latest) ensures a prior paid/provider failure can never
  // be masked by a later transient writer-busy attempt.
  let lastNonDeferral: string | null = null;
  for (const row of inWindow) {
    if (row.reason !== WRITE_DEFERRED_UNADMITTED) lastNonDeferral = row.reason;
  }
  if (lastNonDeferral !== null) {
    return { category: 'unknown', disposition: 'mixed_or_provider_attempt', reason: lastNonDeferral };
  }
  if (errorText && CONTRADICTORY_TERMINAL_ERROR_RE.test(errorText)) {
    return { category: 'unknown', disposition: 'unaccounted_attempts', reason: 'contradictory_terminal_error' };
  }
  // Every started/failed claim recorded on the dead job must be accounted for by a structured
  // write_deferred_unadmitted row (prevents unlogged paid/timeout/abort claims from being retried).
  const expectedMin = Math.max(1, attemptsMade, attemptsStarted);
  if (inWindow.length < expectedMin) {
    return { category: 'unknown', disposition: 'unaccounted_attempts', reason: 'unaccounted_attempts_ambiguous' };
  }
  // Life-2 guard: MinionQueue.retryJob preserves created_at across retries while clearing
  // started_at. When started_at is present on the dead row, require at least one deferral log
  // inside the terminal attempt's own window [started_at - 1s, endMs + 1s] so stale Life-1
  // logs can never re-classify a Life-2 unlogged timeout/crash as sync_collision.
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
  // Separate writer-lock contention vs sync conflict disposition where provable.
  const detailCodes = new Set(inWindow.map((r) => (r.detail_code ?? '').trim()).filter(Boolean));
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

export async function recoverStrandedFactsAbsorb(
  engine: BrainEngine,
  opts: StrandedRecoveryOptions,
): Promise<StrandedRecoveryReport> {
  const sourceFilter = opts.sourceId && opts.sourceId !== '*' && opts.sourceId !== ALL_SOURCES ? opts.sourceId : null;
  const deadRows = await engine.executeRaw<DeadJobRow>(
    `SELECT id, idempotency_key, attempts_made, attempts_started, error_text, data, result, created_at, started_at, finished_at, updated_at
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
  const actions = {
    requeued: 0,
    would_requeue: 0,
    skipped: 0,
    changed_since_plan: 0,
  };
  const items: StrandedJobItem[] = [];

  if (deadRows.length === 0) {
    return {
      schema_version: 1,
      mode: opts.dryRun ? 'dry_run' : 'apply',
      source_id: sourceFilter,
      counts,
      dispositions,
      actions,
      reconciled: true,
      items,
    };
  }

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

  // Fetch all facts-absorb jobs touching the dead targets (every status) so we detect
  // both usable completions / live siblings AND any overlapping same-slug execution window.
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
      arr.push({
        id: sid,
        startMs: toMs(s.created_at),
        endMs: toMs(s.finished_at ?? s.updated_at),
      });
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

  const clearedKeys = readClearedRetryKeys(await engine.getConfig(FACTS_ABSORB_RETRY_STATE_KEY));
  const plannedTargets = new Set<string>();
  const queue = opts.dryRun ? null : new MinionQueue(engine);

  for (const row of deadRows) {
    const jobId = Number(row.id);
    const attemptsMade = Number(row.attempts_made ?? 0);
    const attemptsStarted = Number(row.attempts_started ?? 0);
    const data = row.data && typeof row.data === 'object' ? row.data : {};
    const sourceId = typeof data.sourceId === 'string' && data.sourceId ? data.sourceId : 'default';
    const slug = typeof data.slug === 'string' && data.slug ? data.slug : null;
    const pageId = typeof data.page_id === 'number' && Number.isSafeInteger(data.page_id) ? data.page_id : null;
    const revision = typeof data.revision === 'string' && data.revision ? data.revision : null;
    const createdMs = toMs(row.created_at);
    const startedMs = toMs(row.started_at);
    const endedMs = toMs(row.finished_at ?? row.updated_at);

    let category: StrandedCategory;
    let disposition: StrandedDisposition;
    let reason: string;

    if (!slug) {
      category = 'unknown';
      disposition = 'unknown';
      reason = 'missing_slug';
    } else {
      const sKey = slugKey(sourceId, slug);
      const tKey = targetKey(sourceId, slug, pageId, revision);
      const rKey = pageId !== null && revision !== null ? revKey(sourceId, pageId, revision) : null;

      if (rKey && completedByRev.has(rKey)) {
        category = 'already_completed';
        disposition = 'completed';
        reason = 'same_revision_completed';
      } else if (rKey && (inFlightByRev.has(rKey) || plannedTargets.has(tKey))) {
        category = 'in_flight';
        disposition = 'in_flight';
        reason = plannedTargets.has(tKey) ? 'duplicate_dead_target_already_planned' : 'same_revision_in_flight';
      } else {
        let pageCheck: Awaited<ReturnType<typeof readFactsBackstopJobPage>> | { error: true };
        try {
          pageCheck = await readFactsBackstopJobPage(engine, data);
        } catch {
          pageCheck = { error: true };
        }
        if ('error' in pageCheck) {
          category = 'unknown';
          disposition = 'unknown';
          reason = 'revision_check_error';
        } else if ('skipped' in pageCheck) {
          category = 'stale_superseded';
          disposition = 'stale';
          reason = pageCheck.skipped ?? 'stale_superseded';
        } else if (revision === null && (latestCompletionBySlug.get(sKey) ?? -Infinity) >= createdMs) {
          category = 'already_completed';
          disposition = 'completed';
          reason = 'later_completion_exists';
        } else if (inFlightBySlug.has(sKey) || (pageId !== null && inFlightByPage.has(pageKey(sourceId, pageId))) || plannedTargets.has(tKey)) {
          category = 'in_flight';
          disposition = 'in_flight';
          reason = plannedTargets.has(tKey) ? 'duplicate_dead_target_already_planned' : 'sibling_job_in_flight';
        } else if (row.idempotency_key && clearedKeys.has(row.idempotency_key)) {
          category = 'unknown';
          disposition = 'unknown';
          reason = 'operator_cleared';
        } else if (hasStructuredRefusal(row.result)) {
          category = 'unknown';
          disposition = 'structured_refusal';
          reason = `write_refused:${String((row.result?.refusal as { code?: unknown } | undefined)?.code ?? 'refused')}`;
        } else if (hasOverlappingSameSlugJob(windowsBySlug.get(sKey), jobId, createdMs, endedMs)) {
          category = 'unknown';
          disposition = 'ambiguous_overlap';
          reason = 'overlapping_same_slug_job_ambiguous';
        } else {
          const classified = classifyIsolatedAbsorbWindow(
            logsBySlug.get(sKey),
            createdMs,
            endedMs,
            attemptsMade,
            attemptsStarted,
            startedMs,
            row.error_text,
          );
          category = classified.category;
          disposition = classified.disposition;
          reason = classified.reason;
        }
      }
    }

    counts[category]++;
    dispositions[disposition]++;
    let action: StrandedAction = 'skipped';

    if (category === 'sync_collision' && slug) {
      const tKey = targetKey(sourceId, slug, pageId, revision);
      if (opts.dryRun) {
        plannedTargets.add(tKey);
        action = 'would_requeue';
        actions.would_requeue++;
      } else {
        // Re-verify live page revision/authority immediately before CAS requeue (TOCTOU guard).
        let recheck: Awaited<ReturnType<typeof readFactsBackstopJobPage>> | { error: true };
        try {
          recheck = await readFactsBackstopJobPage(engine, data);
        } catch {
          recheck = { error: true };
        }
        if ('error' in recheck || 'skipped' in recheck) {
          action = 'changed_since_plan';
          reason = 'skipped' in recheck ? `changed_since_plan:${recheck.skipped ?? 'stale_superseded'}` : 'changed_since_plan:revision_check_error';
          actions.changed_since_plan++;
        } else {
          // Record tKey before/regardless of CAS outcome so a concurrent status change never
          // allows a second duplicate dead row for the same target to be requeued in this pass.
          plannedTargets.add(tKey);
          try {
            const retried = await queue!.retryJob(jobId);
            if (retried) {
              action = 'requeued';
              actions.requeued++;
            } else {
              action = 'changed_since_plan';
              reason = 'changed_since_plan:status_changed';
              actions.changed_since_plan++;
            }
          } catch {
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
      job_id: jobId,
      idempotency_key: row.idempotency_key,
      source_id: sourceId,
      slug,
      page_id: pageId,
      revision,
      category,
      disposition,
      eligible: category === 'sync_collision',
      reason,
      action,
    });
  }

  const categorySum =
    counts.sync_collision +
    counts.stale_superseded +
    counts.already_completed +
    counts.in_flight +
    counts.unknown;
  const dispositionSum = Object.values(dispositions).reduce((acc, n) => acc + n, 0);
  const actionSum =
    actions.requeued +
    actions.would_requeue +
    actions.skipped +
    actions.changed_since_plan;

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
