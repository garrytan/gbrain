import type { BrainEngine } from './engine.ts';
import { readPostgresLockTimeout, setLocalPostgresLockTimeout } from './engine-sql/derived-link-lock.ts';
import { getCode } from './retry-matcher.ts';

/** Only a bounded page-guard acquisition can produce this deferrable error (#9535). */
export class DerivedLinkLockBusyError extends Error {
  constructor() {
    super('Derived link page guard is busy; leave the page stale for the next extraction.');
    this.name = 'DerivedLinkLockBusyError';
  }
}

/**
 * Bound page-guard acquisition on Postgres without running pg_settings/set_config SQL on PGLite or Rust.
 * Honors an already shorter caller lock_timeout and restores the prior setting after acquisition succeeds.
 */
export async function lockDerivedLinkPages(
  tx: Pick<BrainEngine, 'kind' | 'executeRaw' | 'lockPageKeys'>,
  keys: Parameters<BrainEngine['lockPageKeys']>[0],
  timeoutMs: number,
): Promise<void> {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError('Link lock timeout must be a positive integer');
  }
  switch (tx.kind) {
    case 'pglite':
    case 'rust':
      await tx.lockPageKeys(keys);
      return;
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
  try {
    await tx.lockPageKeys(keys);
  } catch (error) {
    // The failed transaction must roll back before replay; run no queries inside an aborted transaction.
    if (getCode(error) === '55P03') throw new DerivedLinkLockBusyError();
    throw error;
  }
  await setLocalPostgresLockTimeout(tx, prior.value);
}
