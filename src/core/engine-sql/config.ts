/**
 * Config table reads that fetch several keys in one statement: one SQL implementation for both engines.
 * Single keys stay on `getConfig` / `getAllConfig`, which honor the request config snapshot.
 */
import type { LegacyUnscopedRead } from './brands.ts';
/**
 * Config table reads that fetch several keys in one statement: one SQL implementation for both engines.
 * Single keys stay on `getConfig` / `getAllConfig`, which honor the request config snapshot.
 */
import type { BrainEngine } from '../engine.ts';
import { isEngineCapabilityRefusal } from '../engine-capability-refusal.ts';

/** The stored `{ key, value }` rows for the named keys, ordered by key; a key with no row is absent. Reads the table, never a request snapshot. */
export async function getConfigValues(exec: LegacyUnscopedRead, keys: readonly string[]): Promise<Array<{ key: string; value: string }>> {
  return exec.executeRaw<{ key: string; value: string }>('SELECT key, value FROM config WHERE key = ANY($1::text[]) ORDER BY key COLLATE "C"', [[...keys]]);
}

/**
 * One key's stored value, null without a row, on the engine's own `executeRaw` (inside `transaction()` the transaction's
 * connection). The text is the statement persistence/sync-admission.ts readSyncAdmission ran, byte for byte, which
 * page-mutations.ts batchSharedReads and config-snapshot.ts preparationConfigView also recognize.
 */
export async function readStoredConfigValue(raw: Pick<BrainEngine, 'executeRaw'>, key: string): Promise<string | null> {
  const [row] = await raw.executeRaw<{ value: string | null }>('SELECT value FROM config WHERE key=$1', [key]);
  return row?.value ?? null;
}

/**
 * Atomically update a JSON config row only while its stored `field` still equals `expectedValue`.
 * Serializes against concurrent updates/clears via `SELECT ... FOR UPDATE` inside a transaction on
 * SQL engines, with a transactional `getConfig` fallback on non-SQL engines.
 */
export async function updateConfigIfFieldMatches(
  engine: BrainEngine,
  key: string,
  field: string,
  expectedValue: string,
  nextValue: string,
): Promise<boolean> {
  return engine.transaction(async (tx) => {
    let current: string | null = null;
    try {
      const [row] = await tx.executeRaw<{ value: string | null }>('SELECT value FROM config WHERE key=$1 FOR UPDATE', [key]);
      current = row?.value ?? null;
    } catch (err) {
      if (!isEngineCapabilityRefusal(err)) throw err;
      current = await tx.getConfig(key);
    }
    if (!current) return false;
    let parsed: Record<string, unknown> | null = null;
    try { parsed = JSON.parse(current) as Record<string, unknown>; } catch { parsed = null; }
    if (!parsed || parsed[field] !== expectedValue) return false;
    await tx.setConfig(key, nextValue);
    return true;
  });
}

/** Atomically clear a non-empty config key inside a transaction, returning whether a value existed. */
export async function clearConfigKeyAtomically(engine: BrainEngine, key: string): Promise<boolean> {
  return engine.transaction(async (tx) => {
    let current: string | null = null;
    try {
      const [row] = await tx.executeRaw<{ value: string | null }>('SELECT value FROM config WHERE key=$1 FOR UPDATE', [key]);
      current = row?.value ?? null;
    } catch (err) {
      if (!isEngineCapabilityRefusal(err)) throw err;
      current = await tx.getConfig(key);
    }
    if (!current) return false;
    await tx.setConfig(key, '');
    return true;
  });
}
