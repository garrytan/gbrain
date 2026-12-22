/**
 * A write whose answer can get lost. When the connection drops around a commit, the caller sees an error although the
 * write may be saved, so repeating it can save it twice. `settledTransaction` asks Postgres what became of the original
 * transaction (`txid_status`) before it runs anything again: committed returns the value the callback produced,
 * rolled back runs the callback again, and an unreachable database ends as the caller's unknown-outcome error, never
 * as an error that invites a retry. Managed page writes do the same through their request id (persistence/admission-retry.ts).
 */
import { setTimeout as delay } from 'node:timers/promises';
import type { BrainEngine } from './engine.ts';
import { provesNotAdmitted } from './ops/contract.ts';
import { getCode, isConnectionLoss, isServerRefusingConnections, isVanishedSocketError } from './retry-matcher.ts';

/** The pauses between looks at the database, about 45 seconds in all: a restart or failover fits, a lasting outage does not hang a job. */
export const SETTLE_PAUSES_MS: readonly number[] = [100, 300, 900, 2000, 4000, 8000, 10_000, 20_000];

/** The connection dropped, the server refuses new ones, or a managed write gave up re-reading its request. */
export function isLostAnswer(error: unknown): boolean {
  return isConnectionLoss(error) || isServerRefusingConnections(error) || isVanishedSocketError(error) || getCode(error) === 'write_outcome_unknown';
}

/** Only a top-level Postgres transaction can lose its commit's answer; inside another transaction the outer one settles it. */
function settles(engine: BrainEngine): boolean {
  return engine.kind === 'postgres' && (engine as { _pageTransaction?: boolean })._pageTransaction !== true;
}

export interface SettleOptions<T> {
  /** The error for a write whose outcome stayed unknown; `value` is what the callback returned before the commit. */
  unknown: (value: T, error: unknown) => Error;
  pausesMs?: readonly number[];
}

export async function settledTransaction<T>(engine: BrainEngine, write: (tx: BrainEngine) => Promise<T>, opts: SettleOptions<T>): Promise<T> {
  if (!settles(engine)) return engine.transaction(write);
  const pauses = [...(opts.pausesMs ?? SETTLE_PAUSES_MS)];
  for (;;) {
    let sent: { xid: string; value: T } | null = null;
    try {
      return await engine.transaction(async tx => {
        const value = await write(tx);
        const [row] = await tx.executeRaw<{ xid: string | null }>('SELECT txid_current_if_assigned()::text AS xid');
        // Without a transaction id nothing was written, so there is nothing to settle.
        if (row?.xid) sent = { xid: row.xid, value };
        return value;
      });
    } catch (error) {
      if (!isConnectionLoss(error)) throw error;
      const original = sent as { xid: string; value: T } | null;
      if (!original) {
        // COMMIT was never sent: Postgres rolls the transaction back, and a retry is safe.
        const pause = pauses.shift();
        if (pause === undefined) throw error;
        await delay(pause);
        await engine.reconnect({ error }).catch(() => undefined);
        continue;
      }
      const status = await transactionStatus(engine, original.xid, pauses, error);
      if (status === 'committed') return original.value;
      if (status === 'unknown') throw opts.unknown(original.value, error);
    }
  }
}

async function transactionStatus(engine: BrainEngine, xid: string, pauses: number[], error: unknown): Promise<'committed' | 'aborted' | 'unknown'> {
  for (let pause = pauses.shift(); pause !== undefined; pause = pauses.shift()) {
    await delay(pause);
    await engine.reconnect({ error }).catch(() => undefined);
    try {
      const [row] = await engine.executeRaw<{ status: string | null }>('SELECT txid_status($1::text::bigint) AS status', [xid]);
      if (row?.status === 'committed' || row?.status === 'aborted') return row.status;
      if (row?.status !== 'in progress') return 'unknown';
    } catch (readError) {
      if (!isLostAnswer(readError)) return 'unknown';
    }
  }
  return 'unknown';
}

/**
 * Runs an idempotent step again after a lost connection, or a write the database was too busy to admit, until it answers
 * or the pauses are used up. `step` learns whether an earlier try may have landed, so it can look at the stored state first.
 */
export async function throughConnectionLoss<T>(engine: BrainEngine, step: (maybeDone: boolean) => Promise<T>, pausesMs: readonly number[] = SETTLE_PAUSES_MS): Promise<T> {
  if (!settles(engine)) return step(false);
  for (let at = 0; ; at++) {
    try {
      return await step(at > 0);
    } catch (error) {
      if (!(isLostAnswer(error) || provesNotAdmitted(error)) || at >= pausesMs.length) throw error;
      await delay(pausesMs[at]!);
      await engine.reconnect({ error }).catch(() => undefined);
    }
  }
}
