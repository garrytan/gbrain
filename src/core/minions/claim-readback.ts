import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isRetryableConnError, isServerRefusingConnections, isVanishedSocketError } from '../retry-matcher.ts';
import { isLocalConfigurationError } from './configuration-error.ts';
import { rowToMinionJob, type MinionJob } from './types.ts';

function isWatchdogStuckError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'CONNECTION_STUCK';
}

/**
 * A name lookup that failed for now (`getaddrinfo EAI_AGAIN`), as Docker's resolver answers for a database container
 * while it restarts: no connection was opened, so no statement was sent. pg-access-classify calls it transient
 * (`dns_failed`); ENOTFOUND, a name that does not resolve, stays a configuration error.
 */
function isTemporaryLookupFailure(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'EAI_AGAIN';
}

export function isClaimConnectionError(error: unknown): boolean {
  return isWatchdogStuckError(error) || isRetryableConnError(error)
    || isVanishedSocketError(error) || isServerRefusingConnections(error) || isTemporaryLookupFailure(error);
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
  if (isVanishedSocketError(error) || isServerRefusingConnections(error) || isTemporaryLookupFailure(error)) return null;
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
