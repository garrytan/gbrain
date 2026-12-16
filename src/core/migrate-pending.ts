import type { BrainEngine } from './engine.ts';
import { rethrowCapabilityRefusal } from './engine-capability-refusal.ts';
import { engineKey } from './engine-key.ts';
import { LATEST_SCHEMA_VERSION } from './schema-migrations/latest.generated.ts';

const SCHEMA_VERSION_SEEN = Symbol('gbrain.schemaVersionSeen');
const SCHEMA_VERSION_AT_CONNECT = Symbol('gbrain.schemaVersionAtConnect');
type Recorded = { [SCHEMA_VERSION_SEEN]?: number; [SCHEMA_VERSION_AT_CONNECT]?: number };

/** GST-2687: records config `version` on the engine as it just read or wrote it (the connect gate below, migrations); a transaction or view records on its engine. */
export function noteSchemaVersion(engine: object, version: number): void {
  const recorded = engineKey(engine) as Recorded;
  recorded[SCHEMA_VERSION_SEEN] = Number.isInteger(version) ? version : undefined;
  if (recorded[SCHEMA_VERSION_AT_CONNECT] === undefined && Number.isInteger(version)) recorded[SCHEMA_VERSION_AT_CONNECT] = version;
}

/** The first schema version recorded on `engine`, read before this process migrated anything; above 1, the brain's schema existed before this run. */
export function schemaVersionAtConnect(engine: object): number | undefined {
  return (engineKey(engine) as Recorded)[SCHEMA_VERSION_AT_CONNECT];
}

/** The schema version `engine` (or the engine a transaction or view belongs to) last recorded, read with no query; undefined when none was. */
export function schemaVersionSeen(engine: object): number | undefined {
  return (engineKey(engine) as Recorded)[SCHEMA_VERSION_SEEN];
}

/**
 * Cheap probe: does this engine have schema migrations pending?
 *
 * Reads the `version` config row in a single round-trip (no schema replay,
 * no migration apply) and compares it with the generated latest version, so
 * it never loads the migration modules themselves (migrate.ts does; it
 * re-exports this). Used by `connectEngine` to gate `initSchema()` so
 * short-lived CLI invocations on already-migrated brains don't pay the
 * full bootstrap-probe + SCHEMA_SQL replay + ledger-check cost on every
 * `gbrain stats` / `gbrain query` / `gbrain doctor`.
 *
 * Defensive: treats a getConfig failure (config table missing, query error)
 * as "yes pending" so the caller falls through to the full initSchema path.
 * Worst case on a wedged brain is one extra schema replay — same as before.
 *
 * Closes #651 in cooperation with the post-upgrade auto-apply hook (X1)
 * without the perf cost #652 would have introduced on every CLI call.
 */
function isMissingConfigTableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const e = err as Record<string, unknown>;
  const code = e.code === undefined || e.code === null ? '' : String(e.code);
  if (code && code !== '42P01') return false;
  if (code) {
    const tables = ['table_name', 'table'].map(k => e[k]).filter((v): v is string => typeof v === 'string');
    if (tables.length) return tables.every(t => t.split('.').pop() === 'config');
  }
  const msg = typeof e.message === 'string' ? e.message.trim() : '';
  const relMatch = /^relation "([^"]+)" does not exist$/.exec(msg);
  if (relMatch) return relMatch[1]!.split('.').pop() === 'config';
  return !code && /\bconfig\b.*\b(missing|does not exist)\b/i.test(msg);
}

export async function hasPendingMigrations(engine: BrainEngine): Promise<boolean> {
  try {
    const currentStr = await engine.getConfig('version');
    const current = parseInt(currentStr || '1', 10);
    noteSchemaVersion(engine, current);
    return current < LATEST_SCHEMA_VERSION;
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isMissingConfigTableError(err)) return true;
    throw err;
  }
}

/**
 * Read-only schema-version probe for connect paths that skip full startup
 * (`probeOnly` observational connects and mounted/registry engines). Records
 * `config.version` only when a positive integer is readable, leaving
 * uninitialized or unreadable brains undefined so owner-only reads fail closed.
 */
export async function recordSchemaVersionIfKnown(engine: Pick<BrainEngine, 'getConfig'>): Promise<number | undefined> {
  if (typeof engine.getConfig !== 'function') return undefined;
  try {
    const raw = await engine.getConfig('version');
    if (raw == null) return undefined;
    const trimmed = String(raw).trim();
    if (!/^\d+$/.test(trimmed)) return undefined;
    const version = Number.parseInt(trimmed, 10);
    if (!Number.isInteger(version) || version < 1) return undefined;
    noteSchemaVersion(engine, version);
    return version;
  // silent-read-ok: uninitialized or unreadable brain stays undefined so owner-only reads fail closed
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return undefined;
  }
}
