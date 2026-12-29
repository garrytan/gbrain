/**
 * external_executor doctor check: which executor runs this
 * brain's background work and, under `jobs.executor = external`, whether the
 * executor is reading its outbox, whether captured bodies wait to be written
 * and whether queued jobs wait to run. Read-only.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { checkError } from '../check-fix.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';

const DOCS = 'docs/guides/external-executor.md';
const STALE_MS = 6 * 60 * 60 * 1000;

export async function externalExecutorCheck(engine: BrainEngine): Promise<Check> {
  try {
    const { readConfiguredExecutorKind } = await import('../../../core/executor/config.ts');
    const kind = await readConfiguredExecutorKind(engine);
    if (kind !== 'external') return { name: 'external_executor', status: 'ok', message: `Background work runs on the ${kind} executor.`, details: { executor: kind } };
    const [events] = await engine.executeRaw<{ n: number | string; oldest: Date | string | null }>(
      'SELECT count(*)::int AS n, min(created_at) AS oldest FROM gbrain_events', []);
    const queued = await engine.executeRaw<{ capture: boolean; n: number | string; oldest: Date | string | null }>(
      `SELECT name = 'ingest_capture' AS capture, count(*)::int AS n, min(created_at) AS oldest FROM minion_jobs
        WHERE status IN ('waiting', 'delayed') AND (queue = 'default' OR name = 'ingest_capture') GROUP BY 1`, []);
    const [captures, jobs] = [true, false].map(capture => queued.find(r => r.capture === capture) ?? { n: 0, oldest: null });
    const [{ wake_url }] = await engine.executeRaw<{ wake_url: string | null }>("SELECT (SELECT value FROM config WHERE key = 'executor.wake_url') AS wake_url", []);
    const oldestCapture = captures.oldest ? new Date(captures.oldest).getTime() : null;
    const details = { executor: kind, outbox_events: Number(events.n), queued_captures: Number(captures.n), queued_jobs: Number(jobs.n), wake_push: wake_url ? 'configured' : 'off', docs: DOCS };
    if (oldestCapture !== null && Date.now() - oldestCapture > STALE_MS) {
      return { name: 'external_executor', status: 'warn', details,
        message: `jobs.executor is external, and ${captures.n} captured body(ies) have waited over 6 hours to be written: the external executor is not running the ingest maintenance phase. Check its gbrain workflows. See ${DOCS}.` };
    }
    if (jobs.oldest && Date.now() - new Date(jobs.oldest).getTime() > STALE_MS) {
      return { name: 'external_executor', status: 'warn', details,
        message: `jobs.executor is external, and the oldest of ${jobs.n} queued job(s) has waited over 6 hours: the external executor is not running the jobs_drain maintenance phase, or the job is one it does not run. List them: gbrain jobs list --status waiting. See ${DOCS}.` };
    }
    return { name: 'external_executor', status: 'ok', details,
      message: `jobs.executor is external: no worker, supervisor or autopilot runs here; ${events.n} outbox event(s) retained, ${captures.n} capture(s) and ${jobs.n} job(s) queued, wake push ${details.wake_push}.` };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    return checkError('external_executor', 'read the executor state', error);
  }
}

async function runExternalExecutor(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  checks.push({ ...(await externalExecutorCheck(connectedEngine(ctx))), name: 'external_executor' });
  return checks;
}

export const externalExecutorEntry: DoctorEntry = {
  name: 'external_executor',
  emits: ['external_executor'],
  run: runExternalExecutor,
};
