/**
 * Knowledge-layer health: eval capture, contradictions, facts extraction, effective dates and salience.
 *
 * Doctor registry entry module (refactor wave 1, W4 doctor). Each run*(ctx)
 * function holds one block of the former `buildChecks` body, moved
 * verbatim; the check order and the check-name categories are owned by
 * src/commands/doctor/registry.ts and src/core/doctor-categories.ts.
 */

import { parseFrontmatter } from '../../../core/backfill-effective-date.ts';
import { loadDateReading } from '../../../core/date-reading.ts';
import { scanWrittenDates, writtenDateSentences, WRITTEN_DATE_DOCS } from '../../../core/written-date-report.ts';
import { computeEffectiveDate } from '../../../core/effective-date.ts';
import { zeroTotalContradictionsCheck } from '../../../core/eval-contradictions/run-health.ts';
import type { Check } from '../../doctor.ts';
import { connectedEngine, doctorSourceIds, type DoctorContext, type DoctorEntry } from '../context.ts';
import { inspectManagedFactsBatchRefusals, type ManagedFactsDestinationRefusal } from '../../../core/persistence/facts-maintenance.ts';
import { agentFix, checkError, doctorVerify } from '../check-fix.ts';
import { untakenWaitingJobs } from '../../../core/minions/no-worker.ts';
import { isMissingSchemaObject } from '../../../core/utils.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';

async function runEvalCapture(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // 11a-bis. Eval-capture health (v0.25.0). Capture is a fire-and-forget
  // side-effect that logs failures to a persistent table so this check
  // can see drops cross-process (the MCP server captures; `gbrain doctor`
  // runs in a separate process). Counts failures in the last 24h and
  // warns when non-zero. Pre-v31 brains: the table doesn't exist yet;
  // swallow the error and report skipped.
  progress.heartbeat('eval_capture');
  try {
    const since = new Date(Date.now() - 24 * 3600 * 1000);
    const failures = await engine.listEvalCaptureFailures({ since });
    if (failures.length === 0) {
      checks.push({ name: 'eval_capture', status: 'ok', message: 'No capture failures in the last 24h' });
    } else {
      const byReason = new Map<string, number>();
      for (const f of failures) {
        byReason.set(f.reason, (byReason.get(f.reason) ?? 0) + 1);
      }
      const breakdown = [...byReason.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([r, n]) => `${n} ${r}`)
        .join(', ');
      checks.push({
        name: 'eval_capture',
        status: 'warn',
        message: `${failures.length} capture failure(s) in the last 24h (${breakdown}). ` +
          'Captured queries feed retrieval evals; if the user does not use them, capture can be turned off.',
        fix: {
          argv: ['gbrain', 'config', 'set', 'eval.capture', 'false'], consent: [], actor: 'user', requires_exclusive: false,
          why: 'Query capture only feeds retrieval evals (gbrain eval export/replay). Turning it off stops these failures; it is the user\'s preference, so ask first.',
          user_message: 'gbrain failed to record some queries for its retrieval evals. If you don\'t run gbrain evals, I can turn query capture off. Should I?',
          verify: doctorVerify('eval_capture'),
        },
      });
    }
  } catch (err) {
    // Distinguish "table doesn't exist yet" (pre-v31, ok skip) from real
    // problems like RLS denying SELECT — the latter masks the very condition
    // this check is supposed to surface (capture INSERTs almost certainly
    // also fail).
    const code = (err as { code?: string } | null)?.code;
    if (code === '42P01') {
      checks.push({ name: 'eval_capture', status: 'ok', message: 'Skipped (eval_capture_failures table unavailable — apply migrations or upgrade)' });
    } else if (code === '42501') {
      checks.push({
        name: 'eval_capture',
        status: 'warn',
        message: 'RLS denies SELECT on eval_capture_failures. Capture INSERTs are almost certainly failing too. Run as a role with BYPASSRLS or grant SELECT on this table.',
      });
    } else {
      checks.push(checkError('eval_capture', 'read eval_capture_failures', err));
    }
  }
  return checks;
}

export const evalCaptureEntry: DoctorEntry = {
  name: 'eval_capture',
  emits: ['eval_capture'],
  run: runEvalCapture,
};

async function runContradictions(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // 11a-bis-3. contradictions probe summary (v0.32.6 — M1).
  //
  // Reads the most recent eval_contradictions_runs row and surfaces:
  //   - headline count + severity breakdown
  //   - paste-ready resolution commands per HIGH-severity finding
  //   - Wilson CI band so the user knows whether the headline is trustworthy
  // Skipped (status: 'ok') when the table is empty — the probe simply hasn't
  // run yet, which is normal on a fresh install.
  progress.heartbeat('contradictions');
  try {
    const recent = await engine.loadContradictionsTrend(7);
    if (recent.length === 0) {
      checks.push({
        name: 'contradictions',
        status: 'ok',
        message: 'No probe runs in the last 7 days. Run `gbrain eval suspected-contradictions --query "..." --top-k 5` to populate.',
      });
    } else {
      const latest = recent[0];
      const report = latest.report_json as Record<string, unknown> | null;
      const perQuery = (report?.per_query as Array<{
        contradictions: Array<{
          severity: 'low' | 'medium' | 'high';
          axis: string;
          a: { slug: string };
          b: { slug: string };
          resolution_command: string;
        }>;
      }> | undefined) ?? [];
      let high = 0, medium = 0, low = 0;
      const highFindings: Array<{ a: string; b: string; axis: string; cmd: string }> = [];
      for (const q of perQuery) {
        for (const c of q.contradictions) {
          if (c.severity === 'high') {
            high++;
            highFindings.push({ a: c.a.slug, b: c.b.slug, axis: c.axis, cmd: c.resolution_command });
          } else if (c.severity === 'medium') medium++;
          else low++;
        }
      }
      const total = high + medium + low;
      if (total === 0) {
        // #3889: warn (not ok) when the latest run judged zero pairs but
        // errored — "0 contradictions" from an all-error run is a lie.
        checks.push({ name: 'contradictions', ...zeroTotalContradictionsCheck(latest) });
      } else {
        const ciLow = (latest.wilson_ci_lower * 100).toFixed(0);
        const ciHigh = (latest.wilson_ci_upper * 100).toFixed(0);
        const lines = [
          `${total} suspected contradictions (high=${high} medium=${medium} low=${low}) detected by latest probe — Wilson CI 95%: ${ciLow}-${ciHigh}%.`,
        ];
        for (const f of highFindings.slice(0, 3)) {
          lines.push(`  HIGH: ${f.a} vs ${f.b}${f.axis ? ' — ' + f.axis : ''}`);
          lines.push(`    → ${f.cmd}`);
        }
        if (highFindings.length > 3) {
          lines.push(`  …and ${highFindings.length - 3} more — see \`gbrain eval suspected-contradictions review\``);
        }
        checks.push({
          name: 'contradictions',
          status: high > 0 ? 'warn' : 'ok',
          message: lines.join('\n  '),
        });
      }
    }
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code === '42P01') {
      checks.push({ name: 'contradictions', status: 'ok', message: 'Skipped (eval_contradictions_runs table unavailable — apply migrations to enable)' });
    } else {
      checks.push(checkError('contradictions', 'read contradictions trend', err));
    }
  }
  return checks;
}

export const contradictionsEntry: DoctorEntry = {
  name: 'contradictions',
  emits: ['contradictions'],
  run: runContradictions,
};

async function runFactsExtraction(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // 11a-bis-2. facts_extraction_health (v0.31.2 — codex P1 #3).
  //
  // Mirrors the eval_capture check shape but reads facts:absorb rows
  // (written by writeFactsAbsorbLog from src/core/facts/absorb-log.ts).
  // Iterates over EVERY source so multi-source brains see per-source
  // failure rates instead of only 'default'. Threshold configurable via
  // `facts.absorb_warn_threshold` (default 10 over the last 24h, per
  // source, per reason). When the threshold is exceeded for any
  // (source, reason) pair, status flips to warn and the message names
  // the breakdown.
  progress.heartbeat('facts_extraction_health');
  try {
    const thresholdRaw = await engine.getConfig('facts.absorb_warn_threshold');
    const parsed = parseInt(thresholdRaw ?? '', 10);
    const threshold = Number.isFinite(parsed) && parsed > 0 ? parsed : 10;

    // Single SQL grouping by (source_id, reason) over the last 24h. The
    // composite index v50 added (idx_ingest_log_source_type_created on
    // source_id, source_type, created_at DESC) covers this query's
    // filter + sort path.
    const remote = ctx.remote === true;
    const sourceIds = doctorSourceIds(ctx) ?? null;
    const rows = sourceIds !== null && sourceIds.length === 0 ? [] : await engine.executeRaw<{
      source_id: string;
      reason: string;
      n: string | number;
      newest: string | Date;
    }>(
      `SELECT
         source_id,
         split_part(summary, ':', 1) AS reason,
         COUNT(*)::text AS n,
         MAX(created_at) AS newest
       FROM ingest_log
       WHERE source_type = 'facts:absorb'
         AND created_at >= now() - INTERVAL '24 hours'
         ${sourceIds !== null ? 'AND source_id = ANY($1::text[])' : ''}
       GROUP BY source_id, split_part(summary, ':', 1)
       ORDER BY source_id, COUNT(*) DESC`,
      sourceIds !== null ? [sourceIds] : undefined,
    );
    // #6778: an accepted write still committing and a retry after writer contention before admission are not
    // failures, so they never count toward the threshold; contention that persists warns on its own.
    const { WRITE_PENDING_ACCEPTED, WRITE_DEFERRED_UNADMITTED } = await import('../../../core/facts/absorb-log.ts');
    const notFailures = [WRITE_PENDING_ACCEPTED, WRITE_DEFERRED_UNADMITTED];
    // #6761 / GST-6991: the incident count is history (a rolling window); unresolved dead facts-absorb jobs are current state.
    const failures = rows.filter(r => !notFailures.includes(r.reason));
    const incidents = failures.reduce((sum, r) => sum + (Number(r.n) || 0), 0);
    const agesOutAt = incidents ? new Date(Math.max(...failures.map(r => new Date(r.newest).getTime())) + 24 * 3600_000).toISOString() : null;
    const { SCAN_REPORT_RESERVE_MS } = await import('../budget.ts');
    const deadReserveMs = Math.max(SCAN_REPORT_RESERVE_MS, 1_000);
    const deadDeadlineAt = ctx.entryDeadlineAt !== undefined ? ctx.entryDeadlineAt - deadReserveMs : undefined;
    const dead = await factsAbsorbJobsStillDead(engine, sourceIds, deadDeadlineAt);
    const deadSentence = dead.total > 0
      ? formatDeadFactsAbsorbSentence(dead, remote) + (dead.truncated ? ' (scan cap reached; older dead jobs may remain unresolved).' : '')
      : dead.truncated
        ? 'Dead facts-absorb scan hit its cap before inspecting older rows; older dead facts-absorb jobs may remain unresolved.'
        : '';

    let check: Check;
    const { getFactsExtractionModel } = await import('../../../core/facts/extract.ts');
    const { isAvailable } = await import('../../../core/ai/gateway.ts');
    const resolvedExtractionModel = await getFactsExtractionModel(engine);
    const extractionAvailable = isAvailable('chat', resolvedExtractionModel);
    let isKeylessExtraction = false;
    let misconfiguredKeyedModel = false;
    if (!extractionAvailable) {
      const { classifyUnavailable } = await import('../../../core/facts/backstop.ts');
      if ((await classifyUnavailable(resolvedExtractionModel)) === 'keyed') misconfiguredKeyedModel = true;
      else isKeylessExtraction = true;
    }
    if (rows.length === 0) {
      if (misconfiguredKeyedModel) {
        check = {
          name: 'facts_extraction_health',
          status: 'warn',
          message:
            `Automatic fact extraction is misconfigured: resolved model ${resolvedExtractionModel} has no usable ` +
            `provider key. Fix: set the provider's API key, or \`gbrain config set facts.extraction_model <provider:model>\`.`,
        };
      } else if (isKeylessExtraction) {
        const { KEYLESS_EXTRACTION_GUIDANCE } = await import('../../../core/facts/backstop.ts');
        check = {
          name: 'facts_extraction_health',
          status: 'ok',
          message: `Automatic fact extraction not configured (keyless) — ${KEYLESS_EXTRACTION_GUIDANCE}`,
        };
      } else {
        check = {
          name: 'facts_extraction_health',
          status: 'ok',
          message: 'No facts:absorb failures in the last 24h.',
        };
      }
    } else {
      // Group per source so the breakdown is operator-friendly.
      const bySource = new Map<string, Array<{ reason: string; n: number }>>();
      let anyOverThreshold = false;
      for (const r of rows) {
        const n = typeof r.n === 'number' ? r.n : parseInt(r.n, 10);
        if (!Number.isFinite(n)) continue;
        if (n >= threshold && !notFailures.includes(r.reason)) anyOverThreshold = true;
        if (!bySource.has(r.source_id)) bySource.set(r.source_id, []);
        bySource.get(r.source_id)!.push({ reason: r.reason, n });
      }
      const summary = [...bySource.entries()]
        .map(([sid, reasons]) =>
          `${sid}: ${reasons.map(x => `${x.n} ${x.reason}`).join(', ')}`,
        )
        .join(' | ');
      const reasons = new Set(rows.map(r => r.reason));
      const notes = [
        reasons.has(WRITE_PENDING_ACCEPTED) ? `${WRITE_PENDING_ACCEPTED} rows are accepted facts writes still committing when the job stopped waiting; they are not failures.` : '',
        reasons.has(WRITE_DEFERRED_UNADMITTED) ? `${WRITE_DEFERRED_UNADMITTED} rows found the canonical writer busy before anything was admitted, or its checkout refreshing; the job retries.` : '',
      ].filter(Boolean).join(' ');
      check = {
        name: 'facts_extraction_health',
        status: anyOverThreshold || dead.total > 0 ? 'warn' : 'ok',
        message: [
          anyOverThreshold
            ? `Facts:absorb failures over the threshold (${threshold}) in the last 24h: ${summary}. ` +
              `${incidents} incident${incidents === 1 ? '' : 's'} in 24 h (rolling, ages out at ${agesOutAt})` +
              ((dead.total || dead.truncated) ? '.' : '; 0 jobs still dead. No facts-absorb job is unresolved, so these are past attempts: nothing needs retrying, and the warning clears as they age out.')
            : `Facts:absorb activity in last 24h (under threshold ${threshold}): ${summary}.`,
          notes,
        ].filter(Boolean).join(' '),
      };
    }
    const hasDeferredLog = rows.some(r => r.reason === WRITE_DEFERRED_UNADMITTED);
    const contention = mergeWriterContention(
      hasDeferredLog ? await persistentWriterContention(engine, WRITE_DEFERRED_UNADMITTED, sourceIds) : [],
      await staleDeferredWriterJobs(engine, sourceIds),
    );
    if (check && contention.length) applyPersistentWriterContention(check, contention);
    if (check && sourceIds === null && extractionAvailable && engine.capabilities?.has('postgres_admin')) await applyNoFactsWorker(check, engine);
    if (check && (rows.length > 0 || dead.total > 0 || dead.truncated)) {
      if (dead.total > 0 || dead.truncated) check.status = 'warn';
      if (deadSentence) check.message = `${check.message} ${deadSentence}`;
      check.details = { ...(check.details ?? {}),
        facts_absorb: {
          incidents_24h: incidents,
          ages_out_at: agesOutAt,
          jobs_still_dead: dead.total,
          ...(dead.truncated ? { truncated: true } : {}),
          dead_jobs: serializeDeadJobs(dead.jobs, remote),
        } };
      const newestDead = dead.jobs[0];
      if (newestDead && !check.fix) {
        check.fix = buildDeadFactsAbsorbFix(newestDead, remote);
      } else if (dead.truncated && !check.fix) {
        check.fix = remote
          ? agentFix(
              ['gbrain', 'doctor', '--only', 'facts_extraction_health', '--json'],
              'Read-only: run on the brain host to inspect dead facts-absorb jobs beyond the scan cap.',
              'facts_extraction_health',
              { actor: 'user' },
            )
          : agentFix(
              ['gbrain', 'jobs', 'list', '--status', 'dead', '--name', 'facts-absorb', '--json'],
              'Read-only: lists dead facts-absorb jobs beyond the doctor scan cap so older unresolved failures can be inspected.',
              'facts_extraction_health',
            );
      }
    }
    // C-9: the dead page-write facts-absorb retry set, whatever the 24 h window holds.
    const nearDeadline = ctx.entryDeadlineAt !== undefined && Date.now() >= ctx.entryDeadlineAt - SCAN_REPORT_RESERVE_MS;
    const { readDeadFactsAbsorbRetry, factsRetryDeadCommand } = await import('../../../core/facts/dead-absorb-retry.ts');
    const rawRetry = (sourceIds !== null || nearDeadline) ? null : await readDeadFactsAbsorbRetry(engine).catch(() => null);
    const retry = rawRetry ? {
      ...rawRetry,
      not_retryable: dead.truncated ? rawRetry.not_retryable : rawRetry.not_retryable.filter(n => dead.unresolvedIds.has(n.job_id)),
      exhausted: dead.truncated ? rawRetry.exhausted : rawRetry.exhausted.filter(e => dead.unresolvedIds.has(e.job_id)),
    } : null;
    if (check && retry && (retry.pending || retry.exhausted.length || retry.not_retryable.length)) {
      const retryDetails = remote ? {
        ...retry,
        exhausted: retry.exhausted.map(({ slug: _slug, ...rest }) => rest),
        not_retryable: retry.not_retryable.map(({ slug: _slug, ...rest }) => rest),
      } : retry;
      check.message = `${check.message} Dead facts-absorb retry set: ${retry.pending} pending (the next maintenance pass re-submits them once extraction is servable), ` +
        `${retry.exhausted.length} exhausted after ${retry.max_resubmits} re-submit(s), ${retry.not_retryable.length} not retryable (a deterministic failure; fix its cause, then gbrain jobs retry <id>). ` +
        `See ${factsRetryDeadCommand('--list')}${!remote && retry.exhausted[0] ? `; re-enable one with ${factsRetryDeadCommand('--reset', retry.exhausted[0].key)}` : ''}.`;
      check.details = { ...(check.details ?? {}), facts_absorb_retry: retryDetails };
      if (retry.exhausted.length) {
        check.status = 'warn';
        check.fix ??= agentFix(['gbrain', 'facts', 'retry-dead', '--list', '--json'],
          'Read-only: lists the dead facts-absorb jobs the maintenance pass stopped re-submitting, each with its reset command.', 'facts_extraction_health');
      }
    }
    if (!nearDeadline && check && (sourceIds === null || sourceIds.length > 0)) {
      const { readFactsCoverageHealth, isMissingDerivedCoverageSchemaError } = await import('../../../core/facts/durable-coverage.ts');
      let coverageIssues: Awaited<ReturnType<typeof readFactsCoverageHealth>> = [];
      try {
        coverageIssues = await readFactsCoverageHealth(engine, sourceIds);
      } catch (covErr) {
        const covCode = (covErr as { code?: string } | null)?.code;
        if (covCode === '42501') {
          check.status = 'warn';
          check.message = `${check.message} RLS denies SELECT on page_extraction_state; durable facts coverage was skipped.`;
        } else if (!isMissingDerivedCoverageSchemaError(covErr)) {
          throw covErr;
        }
      }
      const actionableCoverageIssues = isKeylessExtraction
        ? coverageIssues.filter(c => c.uncertain_reconciling > 0 || c.budget_exhausted > 0 || c.ambiguous_held > 0)
        : coverageIssues;
      if (actionableCoverageIssues.length > 0) {
        check.status = 'warn';
        const parts = actionableCoverageIssues.map(c => {
          const items: string[] = [];
          if (!isKeylessExtraction && c.pending_stalled > 0) items.push(`${c.pending_stalled} pending >1h`);
          if (!isKeylessExtraction && c.deferred_stalled > 0) items.push(`${c.deferred_stalled} deferred >1h`);
          if (!isKeylessExtraction && c.failed_stalled > 0) items.push(`${c.failed_stalled} failed >1h`);
          if (c.uncertain_reconciling > 0) items.push(`${c.uncertain_reconciling} uncertain reconciling`);
          if (c.budget_exhausted > 0) items.push(`${c.budget_exhausted} failure-budget exhausted`);
          if (c.ambiguous_held > 0) items.push(`${c.ambiguous_held} ambiguous provider held`);
          return `source ${c.source_id}: ${items.join(', ')}`;
        });
        check.message = `${check.message} Durable facts coverage attention needed (${parts.join('; ')}).`;
        check.details = { ...(check.details ?? {}), durable_facts_coverage: actionableCoverageIssues };
      }
    }
    const note = nearDeadline ? null : await conversationPipelineNote(engine, sourceIds);
    if (note) {
      check.message = `${check.message} ${note.message}`;
      check.details = { ...(check.details ?? {}), conversation_pipeline: note.details };
      if (!check.fix) check.fix = note.fix;
    }
    checks.push(check);
  } catch (err) {
    rethrowCapabilityRefusal(err);
    const code = (err as { code?: string } | null)?.code;
    if (isMissingSchemaObject(err, 'table', 'ingest_log') || isMissingSchemaObject(err, 'column', 'source_id')) {
      // ingest_log missing entirely (extreme legacy) or source_id column
      // missing (pre-v50 brain that hasn't run apply-migrations yet).
      checks.push({
        name: 'facts_extraction_health',
        status: 'ok',
        message: 'Skipped (ingest_log.source_id unavailable — run `gbrain apply-migrations --yes`).',
      });
    } else if (code === '42501') {
      const deniedMinionJobs = /minion_jobs/i.test(String((err as { message?: unknown } | null)?.message ?? ''));
      checks.push({
        name: 'facts_extraction_health',
        status: 'warn',
        message: deniedMinionJobs
          ? "RLS denies SELECT on minion_jobs. The check can't see facts:absorb rows. Run as a BYPASSRLS role or grant SELECT on this table."
          : "RLS denies SELECT on ingest_log. The check can't see facts:absorb rows. Run as a BYPASSRLS role or grant SELECT on this table.",
      });
    } else {
      checks.push(checkError('facts_extraction_health', 'read ingest_log for facts:absorb', err));
    }
  }
  return checks;
}

interface DeadFactsAbsorbJob {
  id: number;
  slug: string | null;
  source_id: string;
  status: string;
  original_request_id?: string;
  destinations?: ManagedFactsDestinationRefusal[];
}

interface DeadFactsAbsorbSummary {
  total: number;
  jobs: DeadFactsAbsorbJob[];
  unresolvedIds: Set<number>;
  truncated?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEAD_FACTS_ABSORB_SCAN_LIMIT = 100;

function destinationsFromJobResult(rawResult: unknown, sourceId: string, originSlug: string | null, originalRequestId: string | null): ManagedFactsDestinationRefusal[] {
  const refusal = (rawResult as { refusal?: Record<string, unknown> } | null | undefined)?.refusal;
  if (!refusal || typeof refusal !== 'object') return [];
  const list = Array.isArray(refusal.destinations) ? refusal.destinations as Array<Record<string, unknown>> : null;
  if (list?.length) {
    return list.filter(d => typeof d?.target_slug === 'string' && typeof d?.target_request_id === 'string').map(d => ({
      source_id: sourceId,
      origin_slug: typeof refusal.origin_slug === 'string' ? refusal.origin_slug : originSlug,
      original_request_id: typeof refusal.original_request_id === 'string' ? refusal.original_request_id : originalRequestId,
      target_slug: d.target_slug as string,
      target_request_id: d.target_request_id as string,
      state: 'failed',
      error_code: typeof d.error_code === 'string' ? d.error_code : (typeof refusal.code === 'string' ? refusal.code : null),
      reason: typeof d.reason === 'string' ? d.reason : (typeof refusal.reason === 'string' ? refusal.reason : null),
      error_message: typeof refusal.message === 'string' ? refusal.message : null,
    }));
  }
  if (typeof refusal.target_slug === 'string' && typeof refusal.target_request_id === 'string') {
    return [{
      source_id: sourceId,
      origin_slug: typeof refusal.origin_slug === 'string' ? refusal.origin_slug : originSlug,
      original_request_id: typeof refusal.original_request_id === 'string' ? refusal.original_request_id : originalRequestId,
      target_slug: refusal.target_slug,
      target_request_id: refusal.target_request_id,
      state: 'failed',
      error_code: typeof refusal.code === 'string' ? refusal.code : null,
      reason: typeof refusal.reason === 'string' ? refusal.reason : (typeof refusal.detail === 'string' ? refusal.detail : null),
      error_message: typeof refusal.message === 'string' ? refusal.message : null,
    }];
  }
  return [];
}

function formatDeadFactsAbsorbSentence(dead: DeadFactsAbsorbSummary, remote: boolean): string {
  if (dead.total === 0) return '';
  if (remote) {
    const list = dead.jobs.map(j => {
      const reasons = [...new Set((j.destinations ?? []).map(d => d.reason ?? d.error_code).filter((r): r is string => !!r))];
      return `job ${j.id} in source ${j.source_id}${reasons.length ? ` (${reasons.join(', ')})` : ''}`;
    }).join(', ');
    return `${dead.total} job${dead.total === 1 ? '' : 's'} still dead (${list}): run \`gbrain doctor --only facts_extraction_health --json\` on the brain host to inspect destination targets and refusal details.`;
  }
  const list = dead.jobs.map(j => {
    const dests = j.destinations?.length
      ? ` -> target ${j.destinations.map(d => `${d.target_slug} (${d.reason ?? d.error_code ?? 'refused'}${d.original_request_id ? `, original_request_id ${d.original_request_id}` : ''})`).join('; ')}`
      : '';
    return `job ${j.id} for ${j.slug ?? 'an unknown page'}${dests}`;
  }).join(', ');
  return `${dead.total} job${dead.total === 1 ? '' : 's'} still dead (${list}): fix the cause in its error (\`gbrain jobs get <id>\`), then ${dead.jobs.map(j => `\`gbrain jobs retry ${j.id}\``).join(', ')}.`;
}

function serializeDeadJobs(jobs: DeadFactsAbsorbJob[], remote: boolean) {
  if (!remote) return jobs;
  return jobs.map(({ slug: _slug, destinations, ...rest }) => ({
    ...rest,
    ...(destinations?.length ? {
      destinations: destinations.map(({ origin_slug: _o, target_slug: _t, error_message: _m, ...safe }) => safe),
    } : {}),
  }));
}

function buildDeadFactsAbsorbFix(newestDead: DeadFactsAbsorbJob, remote: boolean) {
  if (remote) {
    return agentFix(
      ['gbrain', 'doctor', '--only', 'facts_extraction_health', '--json'],
      'Read-only: run on the brain host to inspect destination targets, refusal details, and retry commands for dead facts-absorb jobs.',
      'facts_extraction_health',
      { actor: 'user' },
    );
  }
  const targetNote = newestDead.destinations?.length
    ? ` (destination ${newestDead.destinations.map(d => `${d.target_slug}: ${d.reason ?? d.error_code ?? 'refused'}`).join(', ')})`
    : '';
  return agentFix(['gbrain', 'jobs', 'retry', String(newestDead.id)],
    `Re-queues dead facts-absorb job ${newestDead.id}, which extracts ${newestDead.slug ?? 'its page'} again with a paid model call${targetNote}. Fix the cause in the job's error first (gbrain jobs get ${newestDead.id}).`,
    'facts_extraction_health', { consent: ['paid'], mcp: { tool: 'retry_job', arguments: { id: newestDead.id } },
      user_message: `Facts extraction for ${newestDead.slug ?? 'a page'} failed${targetNote} and its job is dead. Retrying job ${newestDead.id} makes one paid model call. Should I retry it?` });
}

/**
 * Usable completed facts-absorb predicate shared by `factsAbsorbJobsStillDead` and `persistentWriterContention`
 * (alias `k`): skipped, partially refused, and fence-refused completions never supersede a dead job or cover a deferral.
 */
const USABLE_FACTS_ABSORB_COMPLETION_SQL = `COALESCE(k.result->>'skipped', '') = ''
               AND COALESCE(k.result->>'skipped_reason', '') = ''
               AND CASE WHEN jsonb_typeof(k.result->'refused') = 'array' THEN jsonb_array_length(k.result->'refused') = 0 ELSE true END
               AND CASE WHEN jsonb_typeof(k.result->'fence_refused') = 'number' THEN (k.result->>'fence_refused')::numeric = 0 ELSE true END`;

/**
 * #6761 / GST-6991 / #12131: unresolved dead or failed facts-absorb jobs across all ages, newest first (at most 5 listed).
 * A job is superseded only by a later non-skipped, non-partially-refused completed facts-absorb job for the same
 * page, or when its managed-facts batch and follow-ups in persistence_requests have committed every destination.
 * Uses a bounded single-pass UNION ALL + window scan so Postgres never plans a quadratic dead x completed nested loop.
 */
async function factsAbsorbJobsStillDead(engine: ReturnType<typeof connectedEngine>, sourceIds: string[] | null, deadlineAt?: number): Promise<DeadFactsAbsorbSummary> {
  if (sourceIds !== null && sourceIds.length === 0) return { total: 0, jobs: [], unresolvedIds: new Set() };
  try {
    const rows = await engine.executeRaw<{
      id: number;
      slug: string | null;
      source_id: string;
      status: string;
      persistence_request_id: string | null;
      result: unknown;
    }>(
      `WITH dead AS MATERIALIZED (
        SELECT j.id,
               j.data->>'slug' AS slug,
               COALESCE(j.data->>'sourceId', 'default') AS source_id
          FROM minion_jobs j
         WHERE j.name = 'facts-absorb' AND j.status IN ('dead', 'failed')
           ${sourceIds !== null ? "AND COALESCE(j.data->>'sourceId', 'default') = ANY($1::text[])" : ''}
      ),
      combined AS (
        SELECT id, slug, source_id, true AS is_dead
          FROM dead
        UNION ALL
        SELECT k.id,
               k.data->>'slug' AS slug,
               COALESCE(k.data->>'sourceId', 'default') AS source_id,
               false AS is_dead
          FROM minion_jobs k
         WHERE EXISTS (SELECT 1 FROM dead WHERE slug IS NOT NULL)
           AND k.id > (SELECT MIN(id) FROM dead WHERE slug IS NOT NULL)
           AND k.name = 'facts-absorb' AND k.status = 'completed'
           AND k.data->>'slug' IS NOT NULL
           ${sourceIds !== null ? "AND COALESCE(k.data->>'sourceId', 'default') = ANY($1::text[])" : ''}
           AND ${USABLE_FACTS_ABSORB_COMPLETION_SQL}
      ),
      ranked AS (
        SELECT id, is_dead,
               MAX(CASE WHEN NOT is_dead THEN id END) OVER (
                 PARTITION BY slug COLLATE "C", source_id COLLATE "C"
               ) AS max_completed_id
          FROM combined
      ),
      unresolved AS (
        SELECT id
          FROM ranked
         WHERE is_dead
           AND (max_completed_id IS NULL OR max_completed_id <= id)
         ORDER BY id DESC
         LIMIT ${DEAD_FACTS_ABSORB_SCAN_LIMIT + 1}
      )
      SELECT j.id,
             j.data->>'slug' AS slug,
             COALESCE(j.data->>'sourceId', 'default') AS source_id,
             j.status,
             j.data->>'persistence_request_id' AS persistence_request_id,
             j.result
        FROM unresolved u
        JOIN minion_jobs j ON j.id = u.id
       ORDER BY j.id DESC`,
      sourceIds !== null ? [sourceIds] : undefined,
    );
    const unresolved: DeadFactsAbsorbJob[] = [];
    let truncated = rows.length > DEAD_FACTS_ABSORB_SCAN_LIMIT;
    const candidates = truncated ? rows.slice(0, DEAD_FACTS_ABSORB_SCAN_LIMIT) : rows;
    let persistenceRequestsMissing = false;
    for (const row of candidates) {
      if (deadlineAt !== undefined && Date.now() >= deadlineAt) {
        truncated = true;
        break;
      }
      const originalRequestId = row.persistence_request_id && UUID_RE.test(row.persistence_request_id) ? row.persistence_request_id : null;
      let destinations: ManagedFactsDestinationRefusal[] = [];
      if (originalRequestId && !persistenceRequestsMissing) {
        try {
          const batch = await inspectManagedFactsBatchRefusals(engine, originalRequestId);
          if (batch?.resolved) continue;
          if (batch?.destinations.length) destinations = batch.destinations;
        } catch (err) {
          rethrowCapabilityRefusal(err);
          if (isMissingSchemaObject(err, 'table', 'persistence_requests')) {
            persistenceRequestsMissing = true;
          } else {
            throw err;
          }
        }
      }
      if (destinations.length === 0) {
        destinations = destinationsFromJobResult(row.result, row.source_id, row.slug, originalRequestId);
      }
      unresolved.push({
        id: Number(row.id),
        slug: row.slug,
        source_id: row.source_id,
        status: row.status,
        ...(originalRequestId ? { original_request_id: originalRequestId } : {}),
        ...(destinations.length ? { destinations } : {}),
      });
    }
    return {
      total: unresolved.length,
      jobs: unresolved.slice(0, 5),
      unresolvedIds: new Set(unresolved.map(j => j.id)),
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (err) {
    if (isMissingSchemaObject(err, 'table', 'minion_jobs')) return { total: 0, jobs: [], unresolvedIds: new Set() };
    throw err;
  }
}

/**
 * #6778 / #12131: per source, the facts writes deferred before admission (writer_lock_unavailable) in the last 24 h that no
 * facts-absorb job for the same page completed after, when they persist: more than 10, or the oldest over an hour old.
 * Uses a bounded single-pass UNION ALL + window scan so Postgres never scans historical completions or degenerates on hot pages.
 */
async function persistentWriterContention(engine: ReturnType<typeof connectedEngine>, reason: string, sourceIds: string[] | null) {
  if (sourceIds !== null && sourceIds.length === 0) return [];
  try {
    return await engine.executeRaw<{ source_id: string; n: number; oldest: string | Date }>(
      `WITH deferred AS MATERIALIZED (
        SELECT l.source_id, l.source_ref, l.created_at
          FROM ingest_log l
         WHERE l.source_type = 'facts:absorb'
           AND l.created_at >= now() - INTERVAL '24 hours'
           AND split_part(l.summary, ':', 1) = $1
           ${sourceIds !== null ? 'AND l.source_id = ANY($2::text[])' : ''}
      ),
      combined AS (
        SELECT source_id, source_ref AS slug, created_at AS ts, true AS is_deferred
          FROM deferred
        UNION ALL
        SELECT COALESCE(k.data->>'sourceId', 'default') AS source_id,
               k.data->>'slug' AS slug,
               k.finished_at AS ts,
               false AS is_deferred
          FROM minion_jobs k
         WHERE EXISTS (SELECT 1 FROM deferred WHERE source_ref IS NOT NULL)
           AND k.finished_at >= (SELECT MIN(created_at) FROM deferred WHERE source_ref IS NOT NULL)
           AND k.name = 'facts-absorb' AND k.status = 'completed'
           AND k.data->>'slug' IS NOT NULL
           ${sourceIds !== null ? "AND COALESCE(k.data->>'sourceId', 'default') = ANY($2::text[])" : ''}
           AND ${USABLE_FACTS_ABSORB_COMPLETION_SQL}
      ),
      ranked AS (
        SELECT source_id, ts, is_deferred,
               MAX(CASE WHEN NOT is_deferred THEN ts END) OVER (
                 PARTITION BY source_id COLLATE "C", slug COLLATE "C"
               ) AS max_finished_at
          FROM combined
      )
      SELECT source_id, COUNT(*)::int AS n, MIN(ts) AS oldest
        FROM ranked
       WHERE is_deferred
         AND (max_finished_at IS NULL OR max_finished_at < ts)
       GROUP BY source_id
      HAVING COUNT(*) > 10 OR MIN(ts) < now() - INTERVAL '1 hour'
       ORDER BY source_id`,
      sourceIds !== null ? [reason, sourceIds] : [reason],
    );
  } catch (err) {
    if (isMissingSchemaObject(err, 'table', 'minion_jobs')) return [];
    throw err;
  }
}

interface WriterContentionRow { source_id: string; n: number; oldest: string | Date }

/**
 * GST-6991: live facts-absorb jobs still delayed before extraction for >1h, on a busy writer or a checkout refresh.
 * Keeps stale deferred waits visible even after ingest_log's 24h window ages out.
 */
async function staleDeferredWriterJobs(engine: ReturnType<typeof connectedEngine>, sourceIds: string[] | null): Promise<WriterContentionRow[]> {
  if (sourceIds !== null && sourceIds.length === 0) return [];
  try {
    return await engine.executeRaw<WriterContentionRow>(
      `SELECT COALESCE(data->>'sourceId', 'default') AS source_id,
              COUNT(*)::int AS n,
              MIN(created_at) AS oldest
         FROM minion_jobs
        WHERE name = 'facts-absorb'
          AND status IN ('delayed', 'waiting', 'active')
          AND (error_text LIKE 'deferred (writer_lock_unavailable):%' OR error_text LIKE 'deferred (worktree_refreshing):%')
          AND created_at < now() - INTERVAL '1 hour'
          ${sourceIds !== null ? "AND COALESCE(data->>'sourceId', 'default') = ANY($1::text[])" : ''}
        GROUP BY COALESCE(data->>'sourceId', 'default')
        ORDER BY source_id`,
      sourceIds !== null ? [sourceIds] : undefined,
    );
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'minion_jobs')) return [];
    throw err;
  }
}

function mergeWriterContention(fromLog: WriterContentionRow[], fromJobs: WriterContentionRow[]): WriterContentionRow[] {
  if (!fromJobs.length) return fromLog;
  if (!fromLog.length) return fromJobs;
  const merged = new Map<string, WriterContentionRow>();
  for (const row of fromLog) merged.set(row.source_id, { ...row, n: Number(row.n) });
  for (const row of fromJobs) {
    const prev = merged.get(row.source_id);
    if (!prev) merged.set(row.source_id, { ...row, n: Number(row.n) });
    else {
      const prevMs = new Date(prev.oldest).getTime();
      const rowMs = new Date(row.oldest).getTime();
      merged.set(row.source_id, {
        source_id: row.source_id,
        n: Math.max(prev.n, Number(row.n)),
        oldest: Number.isFinite(rowMs) && (!Number.isFinite(prevMs) || rowMs < prevMs) ? row.oldest : prev.oldest,
      });
    }
  }
  return [...merged.values()].sort((a, b) => a.source_id.localeCompare(b.source_id));
}

function applyPersistentWriterContention(check: Check, contention: WriterContentionRow[]): void {
  const contended = contention.map(c =>
    `source ${c.source_id}: ${c.n} facts write(s) deferred before admission with no later completed facts-absorb job, oldest ${new Date(c.oldest).toISOString()}`).join('; ');
  check.status = 'warn';
  check.message = [
    check.message,
    `Writer contention persists (${contended}). Check the canonical writer with \`gbrain sources writer status --source ${contention[0]!.source_id} --json\`.`,
  ].filter(Boolean).join(' ');
  check.details = {
    ...(check.details ?? {}),
    persistent_writer_contention: contention.map(c => ({ source_id: c.source_id, deferred: c.n, oldest: new Date(c.oldest).toISOString() })),
  };
  check.fix ??= agentFix(
    ['gbrain', 'sources', 'writer', 'status', '--source', contention[0]!.source_id, '--json'],
    `Read-only: names source ${contention[0]!.source_id}'s canonical owner, the write holding it and every write waiting behind it, so the contention can be traced to its holder.`,
    'facts_extraction_health',
  );
}

/** GST-6991: queued facts-absorb jobs on Postgres that no worker, on any host, has taken for over an hour. PGLite's are queue_health's. */
async function applyNoFactsWorker(check: Check, engine: ReturnType<typeof connectedEngine>): Promise<void> {
  const { isFactsExtractionEnabled } = await import('../../../core/facts/extract.ts');
  if (!await isFactsExtractionEnabled(engine)) return;
  const untaken = await untakenWaitingJobs(engine, 'facts-absorb').catch((err: unknown) => {
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'minion_jobs') || isMissingSchemaObject(err, 'column', 'submission_authority')) return null;
    throw err;
  });
  if (!untaken) return;
  const { fix, ...facts_no_worker } = untaken;
  check.status = 'warn';
  check.message = `${check.message} ${untaken.waiting} facts-absorb job(s) have waited up to ${Math.floor(untaken.oldest_age_seconds / 3600)} h on queue '${untaken.queue}' and no job worker ` +
    `has run a job there in ${untaken.threshold_hours} h, so their facts are not being extracted. Start one: \`${fix.argv!.join(' ')}\`.`;
  check.details = { ...(check.details ?? {}), facts_no_worker };
  // Without a worker nothing else helps: a job that deferred on a refresh stays put after the refresh ends.
  check.fix = { ...fix, verify: doctorVerify('facts_extraction_health') };
}

/**
 * #6557: conversation-shaped pages skip the page-write backstop
 * (`conversation_pipeline`); their facts come from the opt-in conversation
 * facts backfill. When such pages exist and the backfill is off, name the
 * opt-in and its spend caps; enabling it is the user's call.
 */
async function conversationPipelineNote(engine: ReturnType<typeof connectedEngine>, sourceIds: string[] | null) {
  if (sourceIds !== null && sourceIds.length === 0) return null;
  const { CONVERSATION_PIPELINE_TYPES, CONVERSATION_PIPELINE_ENABLE_KEY, BACKSTOP_RESCUE_SLUG_PREFIXES } =
    await import('../../../core/facts/eligibility.ts');
  const { loadCfg } = await import('../../../core/cycle/conversation-facts-backfill.ts');
  const cfg = await loadCfg(engine);
  if (cfg.enabled) return null;
  const [row] = await engine.executeRaw<{ n: number }>(
    `SELECT count(*)::int AS n FROM pages
      WHERE deleted_at IS NULL AND type = ANY($1::text[]) AND NOT (slug LIKE ANY($2::text[]))
        ${sourceIds !== null ? 'AND source_id = ANY($3::text[])' : ''}`,
    sourceIds !== null
      ? [CONVERSATION_PIPELINE_TYPES, BACKSTOP_RESCUE_SLUG_PREFIXES.map(p => `${p}%`), sourceIds]
      : [CONVERSATION_PIPELINE_TYPES, BACKSTOP_RESCUE_SLUG_PREFIXES.map(p => `${p}%`)]);
  const pages = Number(row?.n ?? 0);
  if (pages === 0) return null;
  const caps = `$${cfg.maxCostUsd.toFixed(2)} per source and $${cfg.maxTotalCostUsd.toFixed(2)} per cycle, ` +
    `${cfg.maxWalltimeMin} min per source and ${cfg.maxTotalWalltimeMin} min per cycle`;
  return {
    message: `${pages} conversation page(s) are not read by the page-write facts backstop (conversation_pipeline); ` +
      `their facts come from the conversation facts backfill, which is off. Enabling it makes paid model calls, capped at ${caps}: ` +
      `gbrain config set ${CONVERSATION_PIPELINE_ENABLE_KEY} true.`,
    details: { reason: 'conversation_pipeline', pages, enable_key: CONVERSATION_PIPELINE_ENABLE_KEY,
      caps: { max_cost_usd: cfg.maxCostUsd, max_total_cost_usd: cfg.maxTotalCostUsd,
        max_walltime_min: cfg.maxWalltimeMin, max_total_walltime_min: cfg.maxTotalWalltimeMin } },
    fix: agentFix(['gbrain', 'config', 'set', CONVERSATION_PIPELINE_ENABLE_KEY, 'true'],
      `Turns on the conversation facts backfill, which extracts facts from imported conversation pages with paid model calls capped at ${caps}; the spend is the user's call.`,
      'facts_extraction_health', { ask_user: true, consent: ['paid'] }),
  };
}

export const factsExtractionEntry: DoctorEntry = {
  name: 'facts_extraction_health',
  emits: ['facts_extraction_health'],
  run: runFactsExtraction,
};

async function runEffectiveDate(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // 11a-2. effective_date_health (v0.29.1).
  //
  // Detects pages where computeEffectiveDate fell back to updated_at even
  // though parseable frontmatter dates are present (codex pass-1 #5
  // resolution: the sentinel column lets us catch "wrong but populated"
  // rows that look healthy at first glance).
  //
  // Sample 1000 random rows by default to keep the check fast on 200K-page
  // brains. The expression index pages_coalesce_date_idx makes the future-
  // date and pre-1990 scans cheap. Explicit frontmatter dates may be
  // historical (#5742), so only an inferred pre-1990 date is an anomaly. The "fell back despite parseable date"
  // arm can't be a pure SQL COUNT(*) — JSONB `?` only proves a key exists,
  // not that its value parses — so it fetches the candidate rows and
  // re-runs computeEffectiveDate() in JS (same function `gbrain
  // reindex-frontmatter` uses) to confirm a real date was missed.
  progress.heartbeat('effective_date_health');
  try {
    const result = await engine.executeRaw<{ kind: string; count: string }>(
      `WITH sample AS (
         SELECT effective_date, effective_date_source
           FROM pages
          ORDER BY id DESC
          LIMIT 1000
       )
       SELECT 'future_dated' AS kind, COUNT(*)::text AS count FROM sample
        WHERE effective_date IS NOT NULL AND effective_date > NOW() + INTERVAL '1 year'
       UNION ALL
       SELECT 'pre_1990', COUNT(*)::text FROM sample
        WHERE effective_date IS NOT NULL AND effective_date < TIMESTAMPTZ '1990-01-01'
          AND COALESCE(effective_date_source, '') NOT IN ('event_date', 'date', 'published', 'created')`,
    );
    const counts = new Map(result.map(r => [r.kind, Number(r.count)]));
    const future = counts.get('future_dated') ?? 0;
    const pre1990 = counts.get('pre_1990') ?? 0;

    // `frontmatter ? 'date'` (JSONB key-existence) only proves the key is
    // present — an empty string, null, or unparseable value still passes
    // it, so a naive COUNT(*) on that predicate over-reports "fell back
    // despite a parseable date". Fetch the candidate rows instead and run
    // them through the SAME parse/range rules `gbrain reindex-frontmatter`
    // uses (computeEffectiveDate) to confirm the frontmatter value itself
    // is parseable. This is a ONE-DIRECTIONAL guarantee, not equivalence:
    // every row counted here is a row reindex-frontmatter's dry run would
    // also flag, but reindex-frontmatter's dry run additionally flags rows
    // this arm intentionally excludes (filename-derived dates only, no
    // parseable frontmatter — that's a different message). Two queries
    // against the "last 1000 pages" window means this and the counts above
    // can drift by a row or two under concurrent writes — acceptable for a
    // sampled health check that already says "sample of last 1000 pages"
    // in its message.
    const candidates = await engine.executeRaw<{
      slug: string;
      frontmatter: unknown;
      created_at: string;
      updated_at: string;
    }>(
      `WITH sample AS (
         SELECT slug, frontmatter, effective_date_source, created_at, updated_at
           FROM pages
          ORDER BY id DESC
          LIMIT 1000
       )
       SELECT slug, frontmatter, created_at, updated_at
         FROM sample
        WHERE effective_date_source = 'fallback'
          AND (frontmatter ? 'event_date' OR frontmatter ? 'date' OR frontmatter ? 'published')`,
    );
    let fallbackWithFm = 0;
    const dates = await loadDateReading(engine);
    for (const row of candidates) {
      // filename: null — this arm asks "does the frontmatter ALONE have a
      // parseable date", independent of whichever source wins the full
      // precedence chain. Passing the row's real filename would let a
      // daily/meetings-prefixed slug's filename-first precedence (see
      // effective-date.ts) resolve to source='filename' whenever the slug
      // also carries a YYYY-MM-DD prefix — silently hiding a genuinely
      // parseable frontmatter date (Codex review: reproduced with
      // `daily/2024-03-15-standup` + `{ date: '2024-04-01' }`, which
      // reindex-frontmatter WOULD still act on). filename=null makes
      // computeEffectiveDate fall straight through to the frontmatter
      // fields regardless of slug prefix.
      const recomputed = computeEffectiveDate({
        slug: row.slug,
        frontmatter: parseFrontmatter(row.frontmatter),
        filename: null,
        ...dates,
        updatedAt: new Date(row.updated_at),
        createdAt: new Date(row.created_at),
      });
      if (recomputed.source === 'event_date' || recomputed.source === 'date' || recomputed.source === 'published') {
        fallbackWithFm++;
      }
    }

    // #13158: dates read by a guess, not read at all, or stored under another day than their text says.
    const written = await scanWrittenDates(engine);
    const { pages_moved: pagesMoved, facts_moved: factsMoved } = written;
    const sentences = [
      ...writtenDateSentences(written),
      ...(pagesMoved.count ? [`${pagesMoved.count} page(s) are stored under another day than they say: ${pagesMoved.examples.join('; ')}. `
        + 'Preview the correction with `gbrain reindex-frontmatter --dry-run`; no stored page date changes until you approve it'] : []),
      ...(factsMoved.count ? [`${factsMoved.count} stored fact date(s) differ from their facts table: ${factsMoved.examples.join('; ')}. `
        + 'Each is corrected when its page\'s facts table is next read'] : []),
    ];
    if (fallbackWithFm > 0 || future > 0 || pre1990 > 0 || sentences.length) {
      const parts: string[] = [];
      if (fallbackWithFm > 0) parts.push(`${fallbackWithFm} fell back to updated_at despite parseable frontmatter date`);
      if (future > 0) parts.push(`${future} dated > NOW() + 1y`);
      if (pre1990 > 0) parts.push(`${pre1990} pre-1990`);
      checks.push({
        name: 'effective_date_health',
        status: 'warn',
        message: [...(parts.length ? [`${parts.join('; ')} (sample of last 1000 pages). Run \`gbrain reindex-frontmatter\` to recompute`] : []), ...sentences].join('. ') + '.',
        ...(sentences.length ? { details: { written_dates: written, docs: WRITTEN_DATE_DOCS } } : {}),
      });
    } else {
      checks.push({
        name: 'effective_date_health',
        status: 'ok',
        message: 'Sample of last 1000 pages clean (no fallback-with-parseable-fm-date, no future-dated, no pre-1990)',
      });
    }
  } catch (err) {
    if (isMissingSchemaObject(err, 'column', ['effective_date', 'effective_date_source'])) {
      // column doesn't exist — pre-v0.29.1 brain
      checks.push({ name: 'effective_date_health', status: 'ok', message: 'Skipped (effective_date column unavailable — run gbrain apply-migrations)' });
    } else {
      checks.push(checkError('effective_date_health', 'read pages', err));
    }
  }
  return checks;
}

export const effectiveDateEntry: DoctorEntry = {
  name: 'effective_date_health',
  emits: ['effective_date_health'],
  run: runEffectiveDate,
};

async function runSalience(ctx: DoctorContext): Promise<Check[]> {
  const { progress } = ctx;
  const engine = connectedEngine(ctx);
  const checks: Check[] = [];

  // 11a-3. salience_health (v0.29.1).
  //
  // Detects pages with active takes (so emotional_weight should be > 0)
  // whose recompute_emotional_weight phase hasn't yet run, plus the
  // brain-average emotional_weight as an informational signal.
  progress.heartbeat('salience_health');
  try {
    const result = await engine.executeRaw<{ kind: string; n: string }>(
      `SELECT 'zero_weight_with_takes' AS kind, COUNT(DISTINCT p.id)::text AS n
         FROM pages p
         JOIN takes t ON t.page_id = p.id AND t.active = TRUE
        WHERE COALESCE(p.emotional_weight, 0) = 0
       UNION ALL
       SELECT 'nonzero_weight', COUNT(*)::text FROM pages WHERE COALESCE(emotional_weight, 0) > 0`,
    );
    const counts = new Map(result.map(r => [r.kind, Number(r.n)]));
    const zeroWithTakes = counts.get('zero_weight_with_takes') ?? 0;
    const nonzero = counts.get('nonzero_weight') ?? 0;
    if (zeroWithTakes > 0) {
      checks.push({
        name: 'salience_health',
        status: 'warn',
        message: `${zeroWithTakes} pages with active takes have emotional_weight=0. Run \`gbrain dream --phase recompute_emotional_weight\` to populate. Brain has ${nonzero} pages with non-zero emotional_weight.`,
      });
    } else if (nonzero === 0) {
      checks.push({
        name: 'salience_health',
        status: 'ok',
        message: 'Skipped (no pages have emotional_weight > 0; either fresh install or recompute hasn\'t run yet)',
      });
    } else {
      checks.push({
        name: 'salience_health',
        status: 'ok',
        message: `${nonzero} pages have non-zero emotional_weight; no take/weight mismatches detected`,
      });
    }
  } catch (err) {
    if (isMissingSchemaObject(err, 'column', 'emotional_weight') || isMissingSchemaObject(err, 'table', 'takes')) {
      checks.push({ name: 'salience_health', status: 'ok', message: 'Skipped (emotional_weight or takes table unavailable — pre-v0.29 brain)' });
    } else {
      checks.push(checkError('salience_health', 'read pages', err));
    }
  }
  return checks;
}

export const salienceEntry: DoctorEntry = {
  name: 'salience_health',
  emits: ['salience_health'],
  run: runSalience,
};
