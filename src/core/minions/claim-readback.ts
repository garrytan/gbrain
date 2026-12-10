import type { BrainEngine } from '../engine.ts';
import { isRetryableConnError, isServerRefusingConnections, isVanishedSocketError } from '../retry-matcher.ts';
import { rowToMinionJob, type MinionJob } from './types.ts';

function watchdogClosedSocket(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === 'CONNECTION_STUCK';
}

function isClaimConnectionError(error: unknown): boolean {
  return watchdogClosedSocket(error) || isRetryableConnError(error) ||
    isVanishedSocketError(error) || isServerRefusingConnections(error);
}

/** UPDATE ... RETURNING can commit before the acknowledgement is lost. Never retry the UPDATE here. */
export async function recoverClaim(
  engine: Pick<BrainEngine, 'executeRawDirect'>,
  queue: string,
  lockToken: string,
  error: unknown,
  reconnect: () => Promise<void>,
): Promise<MinionJob | null> {
  if (!isClaimConnectionError(error)) throw error;
  // The watchdog already retired its socket; the direct pool can open a new one.
  if (!watchdogClosedSocket(error)) await reconnect();
  // A failed connect never sent this statement. Keep the existing poll behavior.
  if (isVanishedSocketError(error) || isServerRefusingConnections(error)) return null;
  try {
    const [row] = await engine.executeRawDirect<Record<string, unknown>>(
      `SELECT * FROM minion_jobs
       WHERE queue = $1 AND status = 'active' AND lock_token = $2 AND lock_until > now()
       LIMIT 1`,
      [queue, lockToken],
    );
    return row ? rowToMinionJob(row) : null;
  } catch (readError) {
    if (!isClaimConnectionError(readError)) throw readError;
    // A second connection loss cannot tell us whether the claim landed.
    return null;
  }
}
