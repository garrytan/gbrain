import type { BrainEngine } from './engine.ts';
import { readPostgresLockTimeout, setLocalPostgresLockTimeout } from './engine-sql/derived-link-lock.ts';
import { settleAtCommit } from './page-state/transactions.ts';
import { getCode } from './retry-matcher.ts';

/** Only a bounded lock acquisition can produce this deferrable error (#9535). */
export class DerivedLinkLockBusyError extends Error {
  constructor() {
    super('Derived link page guard is busy; leave the page stale for the next extraction.');
    this.name = 'DerivedLinkLockBusyError';
  }
}

/**
 * Run lock acquisitions inside a bounded Postgres `SET LOCAL lock_timeout` window without
 * running pg_settings/set_config SQL on PGLite or Rust. Honors an already shorter caller
 * lock_timeout, maps SQLSTATE 55P03 to DerivedLinkLockBusyError, and restores the prior
 * lock_timeout on success.
 */
export async function withDerivedLinkLockTimeout<T>(
  tx: Pick<BrainEngine, 'kind' | 'executeRaw'>,
  timeoutMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('Link lock timeout must be a positive integer');
  }
  switch (tx.kind) {
    case 'pglite':
    case 'rust':
      return fn();
    case 'postgres':
      break;
    default: {
      const unreachable: never = tx.kind;
      throw new Error(`Unsupported engine kind: ${String(unreachable)}`);
    }
  }
  const prior = await readPostgresLockTimeout(tx);
  const effective = prior.ms > 0 ? Math.min(prior.ms, timeoutMs) : timeoutMs;
  await setLocalPostgresLockTimeout(tx, `${effective}ms`);
  let result: T;
  try {
    result = await fn();
  } catch (error) {
    // The failed transaction must roll back before replay; run no queries inside an aborted transaction.
    if (getCode(error) === '55P03') throw new DerivedLinkLockBusyError();
    throw error;
  }
  // Sent ahead of whatever the transaction sends next; its answer is checked at COMMIT, so it costs no round trip of its own.
  await settleAtCommit(tx, setLocalPostgresLockTimeout(tx, prior.value));
  return result;
}

/** Return `{ lockTimeoutMs }` only on engines that honor a Postgres lock_timeout so Rust/PGLite never receive an unsupported option (#9535). */
export function derivedLinkLockTimeoutOpt(kind: BrainEngine['kind'], timeoutMs: number): { lockTimeoutMs?: number } {
  switch (kind) {
    case 'postgres':
      return { lockTimeoutMs: timeoutMs };
    case 'pglite':
    case 'rust':
      return {};
    default: {
      const unreachable: never = kind;
      throw new Error(`Unsupported engine kind: ${String(unreachable)}`);
    }
  }
}

/** Bound page-guard acquisition on Postgres without running pg_settings/set_config SQL on PGLite or Rust. */
export async function lockDerivedLinkPages(
  tx: Pick<BrainEngine, 'kind' | 'executeRaw' | 'lockPageKeys'>,
  keys: Parameters<BrainEngine['lockPageKeys']>[0],
  timeoutMs: number,
): Promise<void> {
  await withDerivedLinkLockTimeout(tx, timeoutMs, () => tx.lockPageKeys(keys));
}
