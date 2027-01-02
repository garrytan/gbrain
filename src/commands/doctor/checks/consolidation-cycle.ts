/**
 * Consolidation / budget / cycle check cluster — verbatim peel from src/commands/doctor.ts (containment
 * sprint). No behavior change; doctor.ts re-exports every exported symbol
 * under its original name (tests and external callers import them from
 * doctor.ts) and buildChecks / doctorReportRemote consume them.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import { resolveHoursEnv } from '../../../core/env-number.ts';
import type { Check } from '../../doctor.ts';
import type { Action } from '../../../core/agent-output.ts';
import { agentFix, checkError, infoCheck } from '../check-fix.ts';
import { isAvailable } from '../../../core/ai/gateway.ts';
import { isSyncDisabledConfig } from '../../../core/sync-policy.ts';

/** Local alias; the shared warn-once memo lives in core so it can't fork per module. */
const _resolveSyncFreshnessHours = resolveHoursEnv;
const CURSOR_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/;


/**
 * v0.41.19.0 (Issue 5 of ops-fix-wave) — surface `sync --all --parallel`
 * to operators with multi-source brains.
 *
 * Background: `gbrain sync --all --parallel N --workers N --skip-failed`
 * has existed since v0.40.3.0 but most operators still maintain separate
 * per-source cron entries with manual deconfliction. One `--all` line
 * replaces N per-source lines AND auto-picks-up future sources without
 * a crontab edit.
 *
 * Surgical scope: we can't reach into the user's crontab (host-specific,
 * portability risk). What we CAN do is surface the paste-ready command
 * inside `gbrain doctor` so the operator sees it whenever they run a
 * health check on a multi-source brain.
 *
 * Posture: never failure-state. Always `ok` with the paste-ready cmd
 * embedded in the message (matches how sync_freshness embeds fix hints).
 * Single-source brains get `ok` with a "not applicable" message.
 * SQL error → `warn` (own try/catch, not relying on the outer doctor
 * dispatcher — codex flagged this).
 *
 * A managed brain refuses that line (`writer_coordinator_required`: managed
 * sync needs `--no-pull` and rejects `--skip-failed`), so it gets the recipe
 * it accepts: `gbrain sync --all --no-pull --hard-deadline 13m` every 15
 * minutes on the owner host, after `gbrain sources refresh <id>` for each
 * checkout that tracks a remote. Managed sync takes no per-source lock, so
 * the deadline stays under the interval to keep ticks from overlapping. A
 * schema without `persistence_brain` reads as unmanaged.
 */
export async function checkSyncConsolidation(engine: BrainEngine, opts: { sourceIds?: string[] } = {}): Promise<Check> {
  try {
    // A remote caller's grant bounds the count: the brain-wide source count
    // would tell a source-bound token how many sources it cannot see.
    const rows = await engine.executeRaw<{ id: string }>(
      `SELECT id FROM sources
        WHERE archived IS NOT TRUE
          AND local_path IS NOT NULL${opts.sourceIds ? '\n          AND id = ANY($1::text[])' : ''}`,
      opts.sourceIds ? [opts.sourceIds] : undefined,
    );
    const sourceCount = rows.length;
    if (sourceCount < 2) {
      return {
        name: 'sync_consolidation',
        status: 'ok',
        message: 'Single-source brain — sync --all consolidation not applicable.',
      };
    }
    const { managedPersistenceEnabled } = await import('../../../core/persistence/ownership.ts');
    if (await managedPersistenceEnabled(engine).catch(() => false)) {
      return {
        name: 'sync_consolidation',
        status: 'ok',
        message:
          `${sourceCount} active sources on a managed brain. Recommended cron on the owner host, every 15 minutes: ` +
          '`gbrain sync --all --no-pull --hard-deadline 13m`. Managed sync never pulls: for each checkout that tracks a remote, ' +
          'chain `gbrain sources refresh <id>;` in front of it to take upstream commits. ' +
          'Keep the deadline under the interval: managed sync takes no per-source lock, so a tick that outlives the interval would overlap the next one.',
      };
    }
    return {
      name: 'sync_consolidation',
      status: 'ok',
      message:
        `${sourceCount} active sources detected. Recommended cron: ` +
        '`gbrain sync --all --parallel 4 --workers 4 --skip-failed`. ' +
        'If your crontab has separate per-source entries, replace them with one --all line — ' +
        'future sources auto-pick-up without a crontab edit.',
    };
  } catch (err) {
    return checkError('sync_consolidation', 'check sync consolidation', err);
  }
}

/**
 * v0.42.x (#1794, 4A) — pure pool-budget check. When `GBRAIN_MAX_CONNECTIONS`
 * is set (the operator opted into the single-source connection clamp), verify
 * the parent pool leaves room for at least one parallel worker. If even the
 * parent pool alone is at/over the budget, sync clamps to serial AND every
 * other gbrain process competes for the same cap — the operator should lower
 * `GBRAIN_POOL_SIZE`. Pure so it's unit-testable without env/engine.
 */
export function computePoolBudgetCheck(
  maxConnections: number | undefined,
  parentPool: number,
  perWorkerPool: number,
): Check {
  if (maxConnections === undefined) {
    return {
      name: 'pool_budget',
      status: 'ok',
      message: 'GBRAIN_MAX_CONNECTIONS not set — connection budget clamp disabled (default behavior).',
    };
  }
  if (parentPool + perWorkerPool > maxConnections) {
    return {
      name: 'pool_budget',
      status: 'warn',
      message:
        `GBRAIN_MAX_CONNECTIONS=${maxConnections} leaves no room for a parallel sync worker ` +
        `(parent pool ${parentPool} + ${perWorkerPool} per-worker > ${maxConnections}). ` +
        `Sync will run serial. If you hit EMAXCONNSESSION, lower the parent pool: ` +
        '`gbrain config` / set GBRAIN_POOL_SIZE=2 (recommended for low-cap poolers like Supabase Supavisor).',
    };
  }
  const maxWorkers = Math.floor((maxConnections - parentPool) / perWorkerPool);
  return {
    name: 'pool_budget',
    status: 'ok',
    message:
      `GBRAIN_MAX_CONNECTIONS=${maxConnections}: room for up to ${maxWorkers} parallel sync ` +
      `worker(s) (parent pool ${parentPool} + ${perWorkerPool} per-worker).`,
  };
}

/** Thin env/engine wrapper over `computePoolBudgetCheck`. */
export async function checkPoolBudget(_engine: BrainEngine): Promise<Check> {
  try {
    const { resolveMaxConnections } = await import('../../../core/sync-concurrency.ts');
    const { resolvePoolSize } = await import('../../../core/db.ts');
    const maxConnections = resolveMaxConnections();
    const parentPool = resolvePoolSize();
    const perWorkerPool = Math.min(2, resolvePoolSize(2));
    return computePoolBudgetCheck(maxConnections, parentPool, perWorkerPool);
  } catch (err) {
    return checkError('pool_budget', 'compute the connection pool budget', err, { details: { health: 'unknown' } });
  }
}

/**
 * v0.38 — per-source `last_full_cycle_at` freshness check.
 *
 * Sibling to `sync_freshness`. Where sync_freshness reads `last_sync_at`
 * (one phase of the cycle), this check reads `sources.config->>'last_full_cycle_at'`
 * which is the canonical "this whole cycle completed" timestamp written
 * by runCycle's exit hook. Autopilot's per-source fan-out gate (the
 * v0.38 fan-out wave) reads the same field — so this check surfaces
 * exactly what autopilot sees when deciding to skip a source. A source
 * walked in bounded windows (cycle/source-window.ts) stamps that field
 * after every window, so a window cursor with live pages after it is
 * reported as a walk in progress (#8577): a note in the message and
 * `details.source_windows`, never a warning on its own.
 *
 * Default thresholds: warn at 6h, fail at 24h. Tighter than sync_freshness
 * because full-cycle staleness compounds (sync stale → extract stale →
 * embed stale → search stale). Env overrides:
 *   - GBRAIN_CYCLE_FRESHNESS_WARN_HOURS (default 6)
 *   - GBRAIN_CYCLE_FRESHNESS_FAIL_HOURS (default 24)
 */
export async function checkCycleFreshness(
  engine: BrainEngine,
  opts?: { nowMs?: number },
): Promise<Check> {
  try {
    const sources = await engine.listAllSources({ localPathOnly: true });
    if (sources.length === 0) {
      return {
        name: 'cycle_freshness',
        status: 'ok',
        message: 'No federated sources to cycle',
      };
    }

    const warnHours = _resolveSyncFreshnessHours('GBRAIN_CYCLE_FRESHNESS_WARN_HOURS', 6);
    const failHours = _resolveSyncFreshnessHours('GBRAIN_CYCLE_FRESHNESS_FAIL_HOURS', 24);
    const warnMs = warnHours * 60 * 60 * 1000;
    const failMs = failHours * 60 * 60 * 1000;
    const now = opts?.nowMs ?? Date.now();

    const issues: string[] = [];
    let hasWarnings = false;
    let hasFailures = false;
    // A cursor in any other shape than the UTC ISO instant the window listing writes is ignored, as the queued handler does.
    const cursors = new Map(sources.flatMap((s) => {
      const at = s.config?.last_source_cycle_window_at, slug = s.config?.last_source_cycle_window_slug;
      return typeof at === 'string' && CURSOR_INSTANT.test(at) && Number.isFinite(Date.parse(at))
        && new Date(Date.parse(at)).toISOString().slice(0, 19) === at.slice(0, 19) && typeof slug === 'string' && slug
        ? [[s.id, { at, slug }] as const] : [];
    }));
    const { young, afterCursor } = await sourcePageCensus(engine, sources.map((s) => s.id), cursors, now);
    const waiting: string[] = [];
    const syncOff: string[] = [];
    const walking: string[] = [];
    const sourceWindows: Array<{ source_id: string; cursor_at: string; cursor_slug: string; remaining_pages: number }> = [];
    let firstStale: string | null = null;

    for (const source of sources) {
      const display = source.name && source.name !== source.id
        ? `'${source.id}' (${source.name})`
        : `'${source.id}'`;
      // #8577: a bounded window stamps the cycle timestamps even when it stopped at its page limit; the cursor it left
      // (a nonempty slug) and the live pages after it say the walk of the source is not finished. The next cycle of the
      // source walks on from the cursor, so this is a note, never a warning or a fix.
      const cursor = cursors.get(source.id);
      const remaining = afterCursor.get(source.id) ?? 0;
      if (cursor && remaining > 0) {
        sourceWindows.push({ source_id: source.id, cursor_at: cursor.at, cursor_slug: cursor.slug, remaining_pages: remaining });
        walking.push(`Source ${display} is partway through a bounded page walk: ${remaining} live page(s) after its cursor, so its recent cycle covered only part of it`);
      }
      // GST-3337: a source with sync off is never stale or failing here, so nothing that acts on freshness (a dream) picks it.
      if (isSyncDisabledConfig(source.config)) { syncOff.push(display); continue; }
      const raw = source.config?.last_full_cycle_at;
      if (typeof raw !== 'string' && young.has(source.id)) {
        waiting.push(display);
        continue;
      }
      if (typeof raw !== 'string') {
        // #2540: WARN, not FAIL. This check iterates EVERY local_path source,
        // so on a multi-source install where only some vaults are cycled
        // (e.g. one nightly `gbrain dream --dir <vault>`), a never-cycled
        // sibling source turned doctor permanently red — which erodes the
        // check's signal until real staleness hides inside the noise (the
        // reporter's install masked genuinely stale sources for weeks this
        // way). "Never cycled" also fires on a source added minutes ago.
        // A source that HAS cycled and then went stale still escalates
        // through the warn/fail age thresholds below — that is the
        // regression signal this check exists for.
        issues.push(`Source ${display} has never completed a full cycle`);
        firstStale ??= source.id;
        hasWarnings = true;
        continue;
      }
      const last = new Date(raw).getTime();
      if (!Number.isFinite(last)) {
        issues.push(`Source ${display} has unparseable last_full_cycle_at: ${raw}`);
        hasWarnings = true;
        continue;
      }
      const ageMs = now - last;
      if (ageMs < 0) {
        issues.push(`Source ${display} has future last_full_cycle_at — clock skew`);
        hasWarnings = true;
        continue;
      }
      const ageHours = Math.floor(ageMs / (1000 * 60 * 60));
      if (ageMs > failMs) {
        issues.push(`Source ${display} last cycled ${ageHours}h ago`);
        firstStale ??= source.id;
        hasFailures = true;
      } else if (ageMs > warnMs) {
        issues.push(`Source ${display} last cycled ${ageHours}h ago`);
        firstStale ??= source.id;
        hasWarnings = true;
      }
    }

    // A cycle whose phase failed stamps last_full_cycle_at too, so the age alone can't show a phase that fails every time.
    const failing = await repeatedPhaseFailures(engine, sources.filter((s) => !isSyncDisabledConfig(s.config)).map((s) => s.id), new Date(now - failMs));
    for (const f of failing) {
      issues.push(`Source '${f.source_id}': phase ${f.phase} failed in each of its last ${PHASE_FAILURE_RUNS} cycles (\`gbrain jobs get ${f.job_id}\` shows the error)`);
      hasWarnings = true;
    }
    const paid = isAvailable('chat') || isAvailable('embedding');
    const fix = firstStale ? cycleFix(firstStale, paid) : failing[0] ? phaseFix(failing[0], paid) : undefined;
    const offNote = (syncOff.length ? ` Sync off (not checked; only an explicit gbrain sync --source <id> syncs ${syncOff.length > 1 ? 'them' : 'it'}): ${syncOff.join(', ')}.` : '')
      + (walking.length ? ` ${walking.join('; ')}.` : '');
    const details = sourceWindows.length || failing.length
      ? { details: { ...(sourceWindows.length ? { source_windows: sourceWindows } : {}), ...(failing.length ? { failing_phases: failing } : {}) } } : {};
    if (hasFailures) {
      return {
        name: 'cycle_freshness',
        status: 'fail',
        message: `${issues.join('; ')}. Run \`gbrain dream --source <id>\` for each stale source, or start \`gbrain autopilot\`.${offNote}`,
        ...(fix ? { fix } : {}),
        ...details,
      };
    }
    if (hasWarnings) {
      return {
        name: 'cycle_freshness',
        status: 'warn',
        message: `${issues.join('; ')}. Run \`gbrain dream --source <id>\` to cycle a source, or start \`gbrain autopilot\`.${offNote}`,
        ...(fix ? { fix } : {}),
        ...details,
      };
    }
    const checked = sources.length - syncOff.length;
    if (checked === 0) return { name: 'cycle_freshness', status: 'ok', message: offNote.trim(), ...details };
    if (waiting.length === checked) {
      return {
        ...infoCheck('cycle_freshness',
          `No full cycle yet for ${waiting.join(', ')}: ${waiting.length > 1 ? 'they hold' : 'it holds'} no pages or only pages from the last 24h, so there is nothing to consolidate yet.${offNote}`,
          'not_applicable'),
        ...details,
      };
    }
    return {
      name: 'cycle_freshness',
      status: 'ok',
      message: `All ${checked} federated source(s) cycled recently${offNote ? `.${offNote}` : ''}`,
      ...details,
    };
  } catch (e) {
    return checkError('cycle_freshness', 'check cycle freshness', e);
  }
}

/**
 * One read of the live pages per source. `young` (E2): sources that hold no
 * live pages, or only pages created in the last 24h; nothing is stale there
 * yet, so doctor reports them as information instead of a warning.
 * `afterCursor` (#8577): the live pages after each source's window cursor, in
 * the walk's (updated_at, slug) order. Cursors bind as text, so the database
 * keeps their microseconds.
 */
async function sourcePageCensus(engine: BrainEngine, ids: string[], cursors: Map<string, { at: string; slug: string }>, now: number)
  : Promise<{ young: Set<string>; afterCursor: Map<string, number> }> {
  const young = new Set(ids);
  const afterCursor = new Map<string, number>();
  const walked = [...cursors];
  const rows = await engine.executeRaw<{ source_id: string; oldest: string | Date | null; after_cursor: number | string }>(
    `SELECT p.source_id, MIN(p.created_at) AS oldest,
            count(*) FILTER (WHERE c.cursor_slug IS NOT NULL AND (p.updated_at, p.slug) > (c.cursor_at::timestamptz, c.cursor_slug)) AS after_cursor
       FROM pages p
       LEFT JOIN unnest($1::text[], $2::text[], $3::text[]) AS c(source_id, cursor_at, cursor_slug) ON c.source_id = p.source_id
      WHERE p.deleted_at IS NULL GROUP BY p.source_id`,
    [walked.map(([id]) => id), walked.map(([, c]) => c.at), walked.map(([, c]) => c.slug)],
  );
  for (const r of rows) {
    const oldest = r.oldest ? new Date(r.oldest).getTime() : NaN;
    if (!Number.isFinite(oldest) || now - oldest >= 24 * 60 * 60 * 1000) young.delete(r.source_id);
    afterCursor.set(r.source_id, Number(r.after_cursor));
  }
  return { young, afterCursor };
}

/** Cycles in a row that must fail at one phase, as many as global_maintenance_stalled and unattended_maintenance wait for. */
const PHASE_FAILURE_RUNS = 3;
interface FailingPhase { source_id: string; phase: string; job_id: number }

/** Sources whose last PHASE_FAILURE_RUNS autopilot cycles all failed at one phase, the newest after `since`; skipped runs don't count. */
async function repeatedPhaseFailures(engine: BrainEngine, ids: string[], since: Date): Promise<FailingPhase[]> {
  if (!ids.length) return [];
  return engine.executeRaw<FailingPhase>(
    `SELECT source_id, max(phase) AS phase, max(id)::int AS job_id
       FROM (SELECT id, finished_at, data->>'source_id' AS source_id,
                    CASE WHEN status <> 'completed' THEN result->>'failed_phase' END AS phase,
                    row_number() OVER (PARTITION BY data->>'source_id' ORDER BY finished_at DESC, id DESC) AS n
               FROM minion_jobs
              WHERE name = 'autopilot-cycle' AND data->>'source_id' = ANY($1::text[]) AND finished_at IS NOT NULL
                AND status IN ('completed', 'failed', 'dead') AND COALESCE(result->>'status', '') <> 'skipped') runs
      WHERE n <= ${PHASE_FAILURE_RUNS}
      GROUP BY source_id
     HAVING count(phase) = ${PHASE_FAILURE_RUNS} AND count(DISTINCT phase) = 1 AND max(finished_at) > $2::timestamptz
      ORDER BY source_id`, [ids, since.toISOString()]);
}

function phaseFix(f: FailingPhase, paid: boolean): Action {
  return agentFix(['gbrain', 'dream', '--source', f.source_id, '--phase', f.phase],
    `Runs phase ${f.phase} for source '${f.source_id}' in the foreground, so its error is visible.`, 'cycle_freshness', { consent: paid ? ['paid'] : [], requires_exclusive: true });
}

/** GBRA-438: a keyless brain has no paid phase to run, so the fix asks no paid consent there. */
function cycleFix(sourceId: string, paid: boolean): Action {
  return agentFix(['gbrain', 'dream', '--source', sourceId], paid
    ? `Runs one full maintenance cycle for source '${sourceId}' (sync, extract, reconcile facts). Phases that call a chat model spend provider credits when keys are configured; \`gbrain autopilot --install\` keeps every source cycled.`
    : `Runs one full maintenance cycle for source '${sourceId}' (sync, extract, reconcile facts). No model key is configured, so no phase spends anything.`, 'cycle_freshness',
    { consent: paid ? ['paid'] : [], requires_exclusive: true });
}

