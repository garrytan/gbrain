/**
 * GST-6991 Outcome 2: Safe, revision-checked, idempotent recovery for already
 * stranded (dead) `facts-absorb` jobs.
 *
 * Strictly read-only in `dryRun: true` mode (zero DB writes). In `dryRun: false`
 * mode, re-queues ONLY dead jobs positively proven from structured DB state to
 * be pre-admission writer/sync collisions (`write_deferred_unadmitted` as the
 * latest `facts:absorb` ingest_log reason in the job's execution window, with
 * no structured refusal), whose live page revision and write authority STILL
 * pass `readFactsBackstopJobPage`, and that have neither an already-completed
 * nor an in-flight sibling.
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
import { WRITE_DEFERRED_UNADMITTED } from './absorb-log.ts';

export type StrandedCategory =
  | 'sync_collision'
  | 'stale_superseded'
  | 'already_completed'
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
  data: Record<string, unknown> | null;
  result: Record<string, unknown> | null;
  created_at: string | Date;
  finished_at: string | Date | null;
  updated_at: string | Date;
}

interface SiblingJobRow {
  status: string;
  source_id: string;
  slug: string | null;
  page_id: number | string | null;
  revision: string | null;
  finished_at: string | Date | null;
}

interface AbsorbLogRow {
  source_id: string;
  slug: string | null;
  reason: string;
  created_at: string | Date;
}

const LIVE_JOB_STATUSES = ['waiting', 'active', 'delayed', 'paused', 'waiting-children'] as const;
const USABLE_COMPLETION_SQL = `COALESCE(result->>'skipped', '') = ''
  AND COALESCE(result->>'skipped_reason', '') = ''
  AND COALESCE(result->>'job_outcome', '') NOT IN ('failed', 'refused')
  AND CASE WHEN jsonb_typeof(result->'refused') = 'array' THEN jsonb_array_length(result->'refused') = 0 ELSE true END
  AND CASE WHEN jsonb_typeof(result->'fence_refused') = 'number' THEN (result->>'fence_refused')::numeric = 0 ELSE true END`;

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

function latestAbsorbReasonInWindow(
  logs: readonly AbsorbLogRow[] | undefined,
  startMs: number,
  endMs: number,
): string | null {
  if (!logs || !logs.length || !Number.isFinite(startMs) || !Number.isFinite(endMs)) return null;
  const lo = startMs - 1_000;
  const hi = endMs + 1_000;
  let bestReason: string | null = null;
  let bestTs = -Infinity;
  for (const row of logs) {
    const ts = toMs(row.created_at);
    if (!Number.isFinite(ts) || ts < lo || ts > hi) continue;
    if (ts >= bestTs) {
      bestTs = ts;
      bestReason = row.reason;
    }
  }
  return bestReason;
}

export async function recoverStrandedFactsAbsorb(
  engine: BrainEngine,
  opts: StrandedRecoveryOptions,
): Promise<StrandedRecoveryReport> {
  const sourceFilter = opts.sourceId && opts.sourceId !== '*' ? opts.sourceId : null;
  const deadRows = await engine.executeRaw<DeadJobRow>(
    `SELECT id, idempotency_key, data, result, created_at, finished_at, updated_at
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

  const siblingRows = slugList.length > 0 || pageIdList.length > 0
    ? await engine.executeRaw<SiblingJobRow>(
        `SELECT status,
                COALESCE(data->>'sourceId', 'default') AS source_id,
                data->>'slug' AS slug,
                CASE WHEN (data->>'page_id') ~ '^[0-9]+$' THEN (data->>'page_id')::int ELSE NULL END AS page_id,
                data->>'revision' AS revision,
                finished_at
           FROM minion_jobs
          WHERE name = 'facts-absorb'
            AND COALESCE(data->>'sourceId', 'default') = ANY($1::text[])
            AND (data->>'slug' = ANY($2::text[]) OR data->>'page_id' = ANY($3::text[]))
            AND (
              status = ANY($4::text[])
              OR (status = 'completed' AND ${USABLE_COMPLETION_SQL})
            )`,
        [sourceList, slugList, pageIdList, [...LIVE_JOB_STATUSES]],
      )
    : [];

  const completedByRev = new Set<string>();
  const latestCompletionBySlug = new Map<string, number>();
  const inFlightByRev = new Set<string>();
  const inFlightBySlug = new Set<string>();
  const inFlightByPage = new Set<string>();

  for (const s of siblingRows) {
    const pageId = s.page_id !== null && s.page_id !== undefined ? Number(s.page_id) : null;
    if (s.status === 'completed') {
      if (pageId !== null && s.revision) completedByRev.add(revKey(s.source_id, pageId, s.revision));
      if (s.slug) {
        const key = slugKey(s.source_id, s.slug);
        const fin = toMs(s.finished_at);
        if (Number.isFinite(fin) && fin > (latestCompletionBySlug.get(key) ?? -Infinity)) {
          latestCompletionBySlug.set(key, fin);
        }
      }
    } else {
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

  const plannedTargets = new Set<string>();
  const queue = opts.dryRun ? null : new MinionQueue(engine);

  for (const row of deadRows) {
    const jobId = Number(row.id);
    const data = row.data && typeof row.data === 'object' ? row.data : {};
    const sourceId = typeof data.sourceId === 'string' && data.sourceId ? data.sourceId : 'default';
    const slug = typeof data.slug === 'string' && data.slug ? data.slug : null;
    const pageId = typeof data.page_id === 'number' && Number.isSafeInteger(data.page_id) ? data.page_id : null;
    const revision = typeof data.revision === 'string' && data.revision ? data.revision : null;
    const createdMs = toMs(row.created_at);
    const endedMs = toMs(row.finished_at ?? row.updated_at);

    let category: StrandedCategory;
    let reason: string;

    if (!slug) {
      category = 'unknown';
      reason = 'missing_slug';
    } else {
      const sKey = slugKey(sourceId, slug);
      const tKey = targetKey(sourceId, slug, pageId, revision);
      const rKey = pageId !== null && revision !== null ? revKey(sourceId, pageId, revision) : null;

      if (rKey && completedByRev.has(rKey)) {
        category = 'already_completed';
        reason = 'same_revision_completed';
      } else if (rKey && (inFlightByRev.has(rKey) || plannedTargets.has(tKey))) {
        category = 'in_flight';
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
          reason = 'revision_check_error';
        } else if ('skipped' in pageCheck) {
          category = 'stale_superseded';
          reason = pageCheck.skipped ?? 'stale_superseded';
        } else if ((latestCompletionBySlug.get(sKey) ?? -Infinity) >= createdMs) {
          category = 'already_completed';
          reason = 'later_completion_exists';
        } else if (inFlightBySlug.has(sKey) || (pageId !== null && inFlightByPage.has(pageKey(sourceId, pageId))) || plannedTargets.has(tKey)) {
          category = 'in_flight';
          reason = plannedTargets.has(tKey) ? 'duplicate_dead_target_already_planned' : 'sibling_job_in_flight';
        } else {
          const latestReason = latestAbsorbReasonInWindow(logsBySlug.get(sKey), createdMs, endedMs);
          if (!hasStructuredRefusal(row.result) && latestReason === WRITE_DEFERRED_UNADMITTED) {
            category = 'sync_collision';
            reason = WRITE_DEFERRED_UNADMITTED;
          } else {
            category = 'unknown';
            reason = hasStructuredRefusal(row.result)
              ? `write_refused:${String((row.result?.refusal as { code?: unknown } | undefined)?.code ?? 'refused')}`
              : latestReason ?? 'unclassified_failure';
          }
        }
      }
    }

    counts[category]++;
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
          const retried = await queue!.retryJob(jobId);
          if (retried) {
            plannedTargets.add(tKey);
            action = 'requeued';
            actions.requeued++;
          } else {
            action = 'changed_since_plan';
            reason = 'changed_since_plan:status_changed';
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
    actions,
    reconciled: categorySum === counts.total_examined && actionSum === counts.total_examined,
    items,
  };
}

export function formatStrandedRecoveryReport(report: StrandedRecoveryReport): string {
  const { counts, actions } = report;
  const header = report.mode === 'dry_run'
    ? `Stranded facts-absorb recovery preview (dry-run, read-only${report.source_id ? `, source ${report.source_id}` : ''}):`
    : `Stranded facts-absorb recovery applied (${report.source_id ? `source ${report.source_id}` : 'all sources'}):`;
  const lines = [
    header,
    `  examined=${counts.total_examined} (reconciled=${report.reconciled}): sync_collision=${counts.sync_collision}, stale_superseded=${counts.stale_superseded}, already_completed=${counts.already_completed}, in_flight=${counts.in_flight}, unknown=${counts.unknown}`,
    report.mode === 'dry_run'
      ? `  actions: would_requeue=${actions.would_requeue}, skipped=${actions.skipped}`
      : `  actions: requeued=${actions.requeued}, skipped=${actions.skipped}, changed_since_plan=${actions.changed_since_plan}`,
  ];
  for (const item of report.items.slice(0, 50)) {
    lines.push(`  [${item.category}] job ${item.job_id} ${item.source_id}:${item.slug ?? '<no-slug>'} (${item.reason}) -> ${item.action}`);
  }
  if (report.items.length > 50) {
    lines.push(`  ... (${report.items.length - 50} more; pass --json for full list)`);
  }
  return lines.join('\n');
}
