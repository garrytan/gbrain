/**
 * The storage-mode share lock of a swap run. Activating managed storage (`persistence/activation.ts`) takes the
 * `persistence_brain` row `FOR UPDATE`; the swap reads that row `FOR SHARE` in the same transaction as the step it
 * guards, so the two cannot interleave: either activation commits first (the step sees managed storage and refuses
 * `managed_storage`) or the step commits first (activation then waits for it, and the write fence refuses its writes).
 *
 * The lock lasts one transaction. Inside it use only the transaction handle: PGLite has one connection, so a query on
 * the outer engine would wait for the transaction forever.
 */
import type { BrainEngine } from '../engine.ts';
import { readManagedMode, type ManagedModeRefusalContext } from '../persistence/managed-mode.ts';
import { managedStorageError, swapRefusal } from './refusals.ts';

/** How long the share lock may wait for an activation that holds the row (a constant, not a setting). */
export const STORAGE_LOCK_TIMEOUT_MS = 5_000;

const isLockTimeout = (error: unknown): boolean => {
  const e = error as { code?: unknown; message?: unknown } | null;
  return e?.code === '55P03' || /lock timeout|lock_not_available/i.test(String(e?.message ?? ''));
};

/** Throws `managed_storage` when the brain is managed, from a `FOR SHARE` read inside the open transaction `tx` (which gets a 5 s lock timeout). */
export async function assertNotManagedLocked(tx: BrainEngine, refusal?: ManagedModeRefusalContext): Promise<void> {
  let managed: boolean;
  try {
    // A Rust brain has no SQL dialect and no row lock (readManagedMode answers it through a typed member).
    if ((tx as { kind?: unknown }).kind !== 'rust') await tx.executeRaw(`SELECT set_config('lock_timeout','${STORAGE_LOCK_TIMEOUT_MS}ms',true)`);
    managed = await readManagedMode(tx, { lock: 'share', refusal });
  } catch (error) { // capability-refusal-ok: only a lock timeout becomes a refusal; every other error, a capability refusal included, is rethrown
    if (!isLockTimeout(error)) throw error;
    throw swapRefusal('brain_in_use', 'the brain\'s storage mode is being changed right now (another process holds the persistence_brain row).',
      'Managed-storage activation holds the row; wait for it to finish, then run the swap again. Nothing was written.');
  }
  if (managed) throw managedStorageError();
}

/**
 * Runs `fn` in a transaction that holds the storage-mode row `FOR SHARE`, after reading that the brain is not managed.
 * A wait longer than STORAGE_LOCK_TIMEOUT_MS is a retryable refusal, never a read made without the lock.
 */
export async function withStorageModeShareLock<T>(engine: BrainEngine, fn: (tx: BrainEngine) => Promise<T>, refusal?: ManagedModeRefusalContext): Promise<T> {
  return engine.transaction(async tx => {
    await assertNotManagedLocked(tx, refusal);
    return fn(tx);
  });
}
