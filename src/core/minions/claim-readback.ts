import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isRetryableConnError, isServerRefusingConnections, isVanishedSocketError } from '../retry-matcher.ts';
import { isLocalConfigurationError } from './configuration-error.ts';
import { rowToMinionJob, type MinionJob } from './types.ts';
import { clampLockDurationMs } from './handler-timeouts.ts';

function isWatchdogStuckError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'CONNECTION_STUCK';
}

export function isClaimConnectionError(error: unknown): boolean {
  return isWatchdogStuckError(error) || isRetryableConnError(error)
    || isVanishedSocketError(error) || isServerRefusingConnections(error);
}

/**
 * When a job claim loses its database reply after UPDATE ... RETURNING may have
 * committed, recover only the original claim by (queue, lock_token) while its
 * lease is still live, atomically extending lock_until for a full lockDurationMs
 * before dispatch so the handler's first renewal cannot lose the race. Never
 * claims a different job.
 */
export async function recoverCommittedClaim(
  engine: Pick<BrainEngine, 'executeRawDirect'>,
  queue: string,
  lockToken: string,
  lockDurationMs: number,
  error: unknown,
  reconnect: () => Promise<void>,
): Promise<MinionJob | null> {
  if (!isClaimConnectionError(error)) throw error;
  if (!isWatchdogStuckError(error)) await reconnect();
  if (isVanishedSocketError(error) || isServerRefusingConnections(error)) return null;
  try {
    const [row] = await engine.executeRawDirect<Record<string, unknown>>(
      `UPDATE minion_jobs
       SET lock_until = now() + (COALESCE(lock_duration_ms, $1)::double precision * interval '1 millisecond'), updated_at = now()
       WHERE queue = $2 AND status = 'active' AND lock_token = $3 AND lock_until > now()
       RETURNING *`,
      [lockDurationMs, queue, lockToken],
    );
    return row ? rowToMinionJob(row) : null;
  } catch (readError) {
    rethrowCapabilityRefusal(readError);
    if (!isClaimConnectionError(readError)) throw readError;
    return null;
  }
}

export async function recoverClaimAfterError(
  engine: Pick<BrainEngine, 'executeRawDirect'>,
  queue: string,
  lockToken: string,
  lockDurationMs: number,
  error: unknown,
  reconnect: () => Promise<void>,
  onRecovered: () => void,
): Promise<MinionJob | null> {
  if (isLocalConfigurationError(error)) throw error;
  const recovered = await recoverCommittedClaim(engine, queue, lockToken, lockDurationMs, error, reconnect);
  onRecovered();
  const msg = error instanceof Error ? error.message : String(error);
  console.error(recovered
    ? `[worker] claim hit a connection error; recovered committed job ${recovered.id} (${recovered.name}): ${msg}`
    : `[worker] claim hit a connection error; no committed claim found, retry on next tick: ${msg}`);
  return recovered;
}

/**
 * Records a finished job's outcome (completeJob, or failJob for a failed verdict) across a lost connection. The handler
 * has finished, so a connection lost on this write is not the handler's failure: the worker's catch would charge the job
 * an attempt (dead-lettering it on its last one) and run it again. The write is token-fenced, so it is sent again after
 * a reconnect until it lands or the job's lock would have lapsed (undefined: the stall detector requeues it). A write
 * that committed before its reply was lost matches no active row and returns null, as a reclaimed job's does.
 */
export async function recordFinishedOutcome(
  job: Pick<MinionJob, 'id' | 'name' | 'lock_duration_ms'>, defaultLockMs: number, reconnect: (error: unknown) => Promise<void>,
  record: () => Promise<MinionJob | null>, sleep: (ms: number) => Promise<void> = ms => new Promise<void>(resolve => setTimeout(resolve, ms)),
): Promise<MinionJob | null | undefined> {
  const until = Date.now() + (job.lock_duration_ms != null ? clampLockDurationMs(job.lock_duration_ms) : defaultLockMs);
  for (let attempt = 1; ; attempt++) {
    try {
      return await record();
    } catch (error) {
      if (!isClaimConnectionError(error)) throw error;
      if (Date.now() >= until) {
        console.error(`Job ${job.id} (${job.name}) finished, but recording its outcome kept losing the connection ` +
          `(${error instanceof Error ? error.message : String(error)}); the stall detector requeues it after lock expiry`);
        return undefined;
      }
      await reconnect(error);
      await sleep(Math.min(250 * attempt, 2_000));
    }
  }
}
