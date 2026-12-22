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

/** The stored `{ key, value }` rows for the named keys, ordered by key; a key with no row is absent. Reads the table, never a request snapshot. */
export async function getConfigValues(exec: LegacyUnscopedRead, keys: readonly string[]): Promise<Array<{ key: string; value: string }>> {
  return exec.executeRaw<{ key: string; value: string }>('SELECT key, value FROM config WHERE key = ANY($1::text[]) ORDER BY key COLLATE "C"', [[...keys]]);
}

/** The rest of every key under `prefix` whose value starts with `start`. */
export async function listConfigKeysHolding(raw: BrainEngine['executeRaw'], prefix: string, start: string): Promise<string[]> {
  return (await raw<{ rest: string }>('SELECT substr(key, length($1::text)+1) AS rest FROM config WHERE starts_with(key, $1) AND starts_with(value, $2) ORDER BY 1', [prefix, start])).map(r => r.rest);
}

/** Every key with `prefix`, with its value. */
export const readConfigWithPrefix = (raw: BrainEngine['executeRaw'], prefix: string): Promise<Array<{ key: string; value: string }>> =>
  raw<{ key: string; value: string }>('SELECT key, value FROM config WHERE starts_with(key, $1) ORDER BY key', [prefix]);

/**
 * One key's stored value, null without a row, on the engine's own `executeRaw` (inside `transaction()` the transaction's
 * connection). The text is the statement persistence/sync-admission.ts readSyncAdmission ran, byte for byte, which
 * page-mutations.ts batchSharedReads and config-snapshot.ts preparationConfigView also recognize.
 */
export async function readStoredConfigValue(raw: Pick<BrainEngine, 'executeRaw'>, key: string): Promise<string | null> {
  const [row] = await raw.executeRaw<{ value: string | null }>('SELECT value FROM config WHERE key=$1', [key]);
  return row?.value ?? null;
}
