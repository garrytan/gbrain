/**
 * GST-7031: lock-internal schema replay fast-path state.
 *
 * Inside PostgresEngine.initSchema()'s advisory migration lock (key 42), an
 * already-migrated database whose config.version === newest AND whose persisted
 * SHA-256 fingerprint of the rendered schema SQL matches the current binary's
 * rendered schema SQL needs neither SCHEMA_SQL replay nor migrations/verify
 * when called with `{ ifNeeded: true }` (startup/connect/upgrade/preflight).
 *
 * Explicit repair paths (`initSchema()` without `ifNeeded`, or `forceReplay: true`,
 * e.g. `apply-migrations --force-schema` and `init --migrate-only`), fresh
 * installs, pending migrations, and binaries whose rendered schema SQL changed
 * (different SHA-256) still run the full lock-safe replay.
 */
import { createHash } from 'node:crypto';
import { noteSchemaVersion } from '../migrate-pending.ts';
import { clientBehindError } from '../schema-client-behind.ts';
import { LATEST_SCHEMA_VERSION } from '../schema-migrations/latest.generated.ts';

export const SCHEMA_REPLAY_FINGERPRINT_KEY = 'schema.replay_fingerprint';

type Query = (sql: string, params?: unknown[]) => Promise<ReadonlyArray<Record<string, unknown>>>;

export interface SchemaReplayState {
  present: boolean;
  version: number;
  fingerprint: string | null;
}

/** Deterministic SHA-256 hex fingerprint of the rendered schema SQL blob. */
export function schemaReplayFingerprint(sqlText: string): string {
  return createHash('sha256').update(sqlText).digest('hex');
}

/**
 * Read config presence, schema version, and stored replay fingerprint inside
 * the migration advisory lock. Refuses `client_behind` (#7776) before any DDL
 * when `version > newest`.
 */
// engine-sql-ok: DDL-connection schema version & replay-fingerprint probe inside advisory lock 42
export async function readSchemaReplayState(query: Query, newest = LATEST_SCHEMA_VERSION): Promise<SchemaReplayState> {
  const [probe] = await query(`SELECT to_regclass('config') IS NOT NULL AS present`);
  if (!probe?.present) return { present: false, version: 0, fingerprint: null };
  const rows = await query(
    `SELECT key, value FROM config WHERE key IN ('version', '${SCHEMA_REPLAY_FINGERPRINT_KEY}')`,
  );
  let versionRaw: unknown;
  let fingerprint: string | null = null;
  for (const row of rows) {
    if (row.key === 'version') versionRaw = row.value;
    else if (row.key === SCHEMA_REPLAY_FINGERPRINT_KEY && typeof row.value === 'string' && row.value.length > 0) {
      fingerprint = row.value;
    }
  }
  const version = parseInt(String(versionRaw ?? '0'), 10);
  if (version > newest) throw clientBehindError(version, newest);
  return { present: true, version: Number.isFinite(version) ? version : 0, fingerprint };
}

/** True iff the locked replay can safely skip SCHEMA_SQL + migrations + verify. */
export function shouldSkipSchemaReplay(
  state: SchemaReplayState,
  expectedFingerprint: string,
  newest: number,
  opts: { ifNeeded?: boolean; forceReplay?: boolean } = {},
): boolean {
  if (!opts.ifNeeded || opts.forceReplay) return false;
  return state.present && state.version === newest && state.fingerprint === expectedFingerprint;
}

/** Record seen schema version and return true if the locked replay can skip DDL. */
export function trySkipSchemaReplay(
  engine: object,
  state: SchemaReplayState,
  expectedFingerprint: string,
  newest: number,
  opts: { ifNeeded?: boolean; forceReplay?: boolean } = {},
): boolean {
  if (!shouldSkipSchemaReplay(state, expectedFingerprint, newest, opts)) return false;
  noteSchemaVersion(engine, state.version);
  return true;
}

/** Persist the rendered schema replay fingerprint on the DDL connection once at head. */
// engine-sql-ok: DDL-connection config stamp inside advisory lock 42 after schema replay + migrations reach head
export async function stampSchemaReplayIfAtHead(
  engine: object,
  query: Query,
  fingerprint: string,
  newest = LATEST_SCHEMA_VERSION,
): Promise<void> {
  const state = await readSchemaReplayState(query, newest);
  if (state.present && state.version > 0) noteSchemaVersion(engine, state.version);
  if (!state.present || state.version !== newest || state.fingerprint === fingerprint) return;
  await query(
    `INSERT INTO config (key, value) VALUES ('${SCHEMA_REPLAY_FINGERPRINT_KEY}', $1) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [fingerprint],
  );
}
