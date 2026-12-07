/**
 * Change tracking for the forward carry of a managed brain during an engine swap (SQL once; PGLite and Postgres run it
 * through `executeRaw`). The swap pre-copies the managed tables into the new store before its write fence and carries
 * only the keys that changed since; this module records those keys while the run is live.
 *
 * Installed at run time only, never by a migration: the evidence lives in its own schema `gbrain_carry` (one run
 * binding table, one evidence table and one trigger function) and each carried table gets two triggers, an AFTER ROW
 * trigger for insert, update and delete and an AFTER STATEMENT trigger for truncate. A brain that never starts a
 * managed carry has none of it, so nothing here reaches `src/schema.sql`, the schema blobs, the schema version or
 * doctor. The separate schema is what keeps every check that walks the brain's own schema (graduation relation
 * inventory, the swap's fence and seed table lists, the Postgres RLS doctor check over `public`) from seeing the
 * evidence table during a run; `dropCarryTracking` drops the schema and the triggers and leaves the base catalog.
 *
 * The trigger function takes the writer's own rights (no SECURITY DEFINER): the evidence table grants INSERT to PUBLIC
 * and nothing else, so any role that may write a carried table may record its key and none may read one back. It
 * records the key text of the row in one INSERT and has no other statement, so a write fails only for the database's
 * own reasons (a full disk, a lock timeout), never for a reason of the tracking's. Triggers are `ENABLE ALWAYS` so a
 * session in `session_replication_role = replica` is tracked too.
 *
 * `seq` is assigned when the write runs, not when it commits: a cursor over `seq` read while writers are live can step
 * past a change that commits later with a lower number. Read the final delta from `afterSeq` 0 with the writers
 * fenced and drained, where the set is complete.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

type Db = Pick<BrainEngine, 'executeRaw'>;
type TxDb = Pick<BrainEngine, 'executeRaw' | 'transaction'>;

/** The 16 carried tables with the primary key columns that identify a row of each (pinned to the schema by test/engine-sql-managed-carry-tracking.test.ts). */
export const MANAGED_CARRY_KEYS = {
  git_canonical_brain: ['singleton'],
  op_checkpoint_paths: ['op', 'fingerprint', 'path'],
  op_checkpoints: ['op', 'fingerprint'],
  persistence_brain: ['singleton'],
  persistence_consumers: ['host_id', 'pid', 'nonce'],
  persistence_counters: ['key'],
  persistence_effects: ['id'],
  persistence_host_bindings: ['worktree_id', 'host_id'],
  persistence_local_writers: ['id'],
  persistence_requests: ['id'],
  persistence_source_bindings: ['source_id'],
  persistence_topology_changes: ['id'],
  persistence_worktree_refreshes: ['id'],
  persistence_worktrees: ['id'],
  persistence_writer_protocols: ['worktree_id', 'host_id'],
  sync_wanted_markers: ['source_id', 'intent'],
} as const satisfies Record<string, readonly string[]>;

export type ManagedCarryRelation = keyof typeof MANAGED_CARRY_KEYS;

/** The relations the managed carry tracks, in name order. */
export const MANAGED_CARRY_RELATIONS = Object.keys(MANAGED_CARRY_KEYS) as readonly ManagedCarryRelation[];

export const CARRY_SCHEMA = 'gbrain_carry';
export const CARRY_FUNCTION = 'gbrain_carry.track';
export const CARRY_ROW_TRIGGER = 'gbrain_carry_rows';
export const CARRY_TRUNCATE_TRIGGER = 'gbrain_carry_trunc';

/** What a change recorded: a `truncate` names the whole relation and has the empty object for its key. */
export type CarryOp = 'insert' | 'update' | 'delete' | 'truncate';

/** One changed key of a carried table: the latest event recorded for it. `key` maps each key column to its text; `{}` for a truncate. */
export interface CarryChange { seq: number; relation: string; key: Record<string, string>; op: CarryOp }

export type CarryTrackingErrorCode = 'carry_tracking_other_run' | 'carry_tracking_lost' | 'carry_tracking_foreign_schema' | 'carry_tracking_invalid';

/** Thrown when the tracking cannot be installed, read or dropped for the run asked about; the caller refuses the swap. */
export class CarryTrackingError extends Error {
  constructor(readonly code: CarryTrackingErrorCode, message: string) {
    super(message);
    this.name = 'CarryTrackingError';
  }
}

const CARRY_RUN_TABLE = `${CARRY_SCHEMA}.run`;
const CARRY_CHANGES_TABLE = `${CARRY_SCHEMA}.changes`;
const RELATIONS_SQL = `ARRAY[${MANAGED_CARRY_RELATIONS.map(r => `'${r}'`).join(', ')}]::text[]`;
const keyObject = (rel: ManagedCarryRelation, row: 'OLD' | 'NEW'): string =>
  `jsonb_build_object(${MANAGED_CARRY_KEYS[rel].map(c => `'${c}', ${row}.${c}::text`).join(', ')})`;
const insertEvidence = (key: string, op: string): string =>
  `INSERT INTO ${CARRY_SCHEMA}.changes (relation, key, op) VALUES (TG_TABLE_NAME, ${key}, ${op});`;

const FUNCTION_BODY = `
DECLARE o jsonb; n jsonb;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    ${insertEvidence(`'{}'::jsonb`, `'truncate'`)}
    RETURN NULL;
  END IF;
  ${MANAGED_CARRY_RELATIONS.map((rel, i) => `${i === 0 ? 'IF' : 'ELSIF'} TG_TABLE_NAME = '${rel}' THEN
    IF TG_OP <> 'INSERT' THEN o := ${keyObject(rel, 'OLD')}; END IF;
    IF TG_OP <> 'DELETE' THEN n := ${keyObject(rel, 'NEW')}; END IF;`).join('\n  ')}
  END IF;
  IF TG_OP = 'DELETE' THEN
    ${insertEvidence(`coalesce(o, '{}'::jsonb)`, `'delete'`)}
  ELSE
    IF TG_OP = 'UPDATE' AND o IS DISTINCT FROM n THEN
      ${insertEvidence(`coalesce(o, '{}'::jsonb)`, `'delete'`)}
    END IF;
    ${insertEvidence(`coalesce(n, '{}'::jsonb)`, `CASE WHEN TG_OP = 'INSERT' THEN 'insert' ELSE 'update' END`)}
  END IF;
  RETURN NULL;
END
`;
const FUNCTION_MD5 = createHash('md5').update(FUNCTION_BODY).digest('hex');

const CREATE_FUNCTION_SQL = `CREATE OR REPLACE FUNCTION ${CARRY_FUNCTION}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS ` + '$carry$' + FUNCTION_BODY + '$carry$';

/** Every statement of the install, one per call (PGLite runs a single statement per query), in dependency order. */
const INSTALL_SQL: readonly string[] = [
  `CREATE SCHEMA ${CARRY_SCHEMA}`,
  `CREATE TABLE ${CARRY_SCHEMA}.run (
    singleton smallint PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
    run_id text NOT NULL,
    brain_schema text NOT NULL DEFAULT current_schema(),
    function_md5 text NOT NULL,
    installed_at timestamptz NOT NULL DEFAULT now())`,
  `CREATE TABLE ${CARRY_SCHEMA}.changes (
    seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    run_id text NOT NULL,
    relation text NOT NULL,
    key jsonb NOT NULL,
    op text NOT NULL)`,
  `CREATE INDEX changes_key ON ${CARRY_SCHEMA}.changes (relation, key, seq)`,
  // The run id is the evidence column's default, set once from a bound value, so a trigger reads no other table.
  `DO $carry_run$ BEGIN EXECUTE format('ALTER TABLE ${CARRY_SCHEMA}.changes ALTER COLUMN run_id SET DEFAULT %L', current_setting('gbrain.carry_run')); END $carry_run$`,
  `GRANT USAGE ON SCHEMA ${CARRY_SCHEMA} TO PUBLIC`,
  `GRANT INSERT ON ${CARRY_SCHEMA}.changes TO PUBLIC`,
  CREATE_FUNCTION_SQL,
  `DO $carry_triggers$ DECLARE rel text; BEGIN
    FOREACH rel IN ARRAY ${RELATIONS_SQL} LOOP
      EXECUTE format('CREATE TRIGGER ${CARRY_ROW_TRIGGER} AFTER INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION ${CARRY_FUNCTION}()', current_schema(), rel);
      EXECUTE format('CREATE TRIGGER ${CARRY_TRUNCATE_TRIGGER} AFTER TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION ${CARRY_FUNCTION}()', current_schema(), rel);
      EXECUTE format('ALTER TABLE %I.%I ENABLE ALWAYS TRIGGER ${CARRY_ROW_TRIGGER}', current_schema(), rel);
      EXECUTE format('ALTER TABLE %I.%I ENABLE ALWAYS TRIGGER ${CARRY_TRUNCATE_TRIGGER}', current_schema(), rel);
    END LOOP; END $carry_triggers$`,
];

/** An install or drop waits at most this long for a table lock (behind a long write), then fails instead of queuing every writer behind it. */
const LOCK_AND_SERIALIZE_SQL = `SELECT set_config('lock_timeout', '10s', true), pg_advisory_xact_lock(hashtext('gbrain_carry_tracking'))`;

const DROP_SQL: readonly string[] = [
  `DO $carry_drop$ DECLARE rel text; BEGIN
    FOREACH rel IN ARRAY ${RELATIONS_SQL} LOOP
      IF to_regclass(format('%I.%I', current_schema(), rel)) IS NOT NULL THEN
        EXECUTE format('DROP TRIGGER IF EXISTS ${CARRY_ROW_TRIGGER} ON %I.%I', current_schema(), rel);
        EXECUTE format('DROP TRIGGER IF EXISTS ${CARRY_TRUNCATE_TRIGGER} ON %I.%I', current_schema(), rel);
      END IF;
    END LOOP; END $carry_drop$`,
  `DROP SCHEMA IF EXISTS ${CARRY_SCHEMA} CASCADE`,
];

interface Binding { schemaExists: boolean; bound: boolean; runId: string | null }

/** Runs a fragment: its constant text spliced, its values bound by renderFragment. */
function run<T>(db: Db, fragment: SqlFragment): Promise<T[]> {
  const { text, params } = renderFragment(fragment);
  return db.executeRaw<T>(text, params);
}

async function readBinding(db: Db): Promise<Binding> {
  const [row] = await db.executeRaw<{ schema_exists: boolean; bound: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = '${CARRY_SCHEMA}') AS schema_exists,
            to_regclass('${CARRY_SCHEMA}.run') IS NOT NULL AS bound`);
  if (!row?.bound) return { schemaExists: row?.schema_exists === true, bound: false, runId: null };
  const [run] = await db.executeRaw<{ run_id: string }>(`SELECT run_id FROM ${CARRY_SCHEMA}.run WHERE singleton = 1`);
  return { schemaExists: true, bound: true, runId: run?.run_id ?? null };
}

function assertRunId(runId: string): void {
  if (typeof runId !== 'string' || runId.length === 0) throw new CarryTrackingError('carry_tracking_invalid', 'a carry tracking run needs a non-empty run id');
}

/**
 * Whether the evidence of `runId` is still complete: the run binding names it, the evidence table and the trigger
 * function exist with the body that was installed, and all 32 triggers (an AFTER ROW and an AFTER STATEMENT TRUNCATE
 * trigger on each of the 16 tables) exist, call that function and are enabled always. Fails closed: anything missing or
 * different is `false`. A write that bypassed a trigger while it was dropped is not detectable afterwards, which is why
 * a lost set is never repaired in place (`installCarryTracking` refuses it).
 */
export async function trackingIntact(engine: Db, runId: string): Promise<boolean> {
  assertRunId(runId);
  const binding = await readBinding(engine);
  if (!binding.bound || binding.runId !== runId) return false;
  const [row] = await run<{ changes: boolean; schema_ok: boolean; body_ok: boolean | null; triggers: string }>(engine, sqlFragment`
    SELECT to_regclass(${trustedSql(`'${CARRY_SCHEMA}.changes'`)}) IS NOT NULL AS changes,
            r.brain_schema = current_schema() AS schema_ok,
            (SELECT md5(p.prosrc) = r.function_md5 FROM pg_proc p WHERE p.oid = to_regprocedure(${trustedSql(`'${CARRY_FUNCTION}()'`)})) AS body_ok,
            (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = current_schema() AND c.relname = ANY(${[...MANAGED_CARRY_RELATIONS]}::text[]) AND NOT t.tgisinternal
                AND t.tgfoid = to_regprocedure(${trustedSql(`'${CARRY_FUNCTION}()'`)}) AND t.tgenabled = 'A'
                AND ((t.tgname = ${CARRY_ROW_TRIGGER} AND t.tgtype = 29) OR (t.tgname = ${CARRY_TRUNCATE_TRIGGER} AND t.tgtype = 32)))::text AS triggers
       FROM ${trustedSql(CARRY_RUN_TABLE)} r WHERE r.singleton = 1`);
  return row !== undefined && row.changes === true && row.schema_ok === true && row.body_ok === true && Number(row.triggers) === MANAGED_CARRY_RELATIONS.length * 2;
}

/**
 * Installs the tracking for `runId` in one transaction, or does nothing when the run's tracking is already installed and
 * intact (`installed: false`). Refuses with `carry_tracking_other_run` while another run's tracking is live,
 * `carry_tracking_lost` when this run's tracking is installed but no longer intact (the caller drops it and starts the
 * pre-copy over), and `carry_tracking_foreign_schema` when a schema named `gbrain_carry` exists that is not ours.
 */
export async function installCarryTracking(engine: TxDb, runId: string): Promise<{ installed: boolean }> {
  assertRunId(runId);
  return engine.transaction(async tx => {
    await tx.executeRaw(LOCK_AND_SERIALIZE_SQL);
    const binding = await readBinding(tx);
    if (binding.bound) {
      if (binding.runId !== null && binding.runId !== runId) throw new CarryTrackingError('carry_tracking_other_run', `carry tracking is live for run ${binding.runId}, not ${runId}`);
      if (await trackingIntact(tx, runId)) return { installed: false };
      throw new CarryTrackingError('carry_tracking_lost', `carry tracking for run ${runId} is installed but no longer intact; drop it and start the carry over`);
    }
    if (binding.schemaExists) throw new CarryTrackingError('carry_tracking_foreign_schema', `a schema named ${CARRY_SCHEMA} exists that carry tracking did not create`);
    await run(tx, sqlFragment`SELECT set_config('gbrain.carry_run', ${runId}, true)`);
    for (const sql of INSTALL_SQL) await tx.executeRaw(sql);
    await run(tx, sqlFragment`INSERT INTO ${trustedSql(CARRY_RUN_TABLE)} (run_id, function_md5) VALUES (${runId}, ${FUNCTION_MD5})`);
    return { installed: true };
  });
}

async function requireRun(db: Db, runId: string): Promise<void> {
  assertRunId(runId);
  const binding = await readBinding(db);
  if (!binding.bound || binding.runId !== runId) throw new CarryTrackingError('carry_tracking_lost', `no carry tracking is installed for run ${runId}`);
}

/**
 * The changed keys after `afterSeq`, by `seq`, at most `limit`: for each (relation, key) only its latest event, so a row
 * inserted then updated then deleted reads once, as `delete`. A key change reads as a `delete` of the old key and an
 * `update` of the new one; a truncate reads as one `truncate` of the relation with the key `{}` (every key recorded before
 * it is moot). Page by passing the last returned `seq` as `afterSeq`; see the module note on reading it with writers live.
 */
export async function readCarryChanges(engine: Db, runId: string, afterSeq: number, limit: number): Promise<CarryChange[]> {
  await requireRun(engine, runId);
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new CarryTrackingError('carry_tracking_invalid', 'afterSeq must be a non-negative integer');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000_000) throw new CarryTrackingError('carry_tracking_invalid', 'limit must be an integer from 1 to 1000000');
  const rows = await run<{ seq: string; relation: string; key: string; op: CarryOp }>(engine, sqlFragment`
    SELECT c.seq::text AS seq, c.relation, c.key::text AS key, c.op FROM ${trustedSql(CARRY_CHANGES_TABLE)} c
      WHERE c.seq > ${String(afterSeq)}::bigint AND c.run_id = ${runId}
        AND NOT EXISTS (SELECT 1 FROM ${trustedSql(CARRY_CHANGES_TABLE)} n WHERE n.relation = c.relation AND n.key = c.key AND n.seq > c.seq)
      ORDER BY c.seq LIMIT ${limit}::int`);
  return rows.map(r => ({ seq: Number(r.seq), relation: r.relation, key: JSON.parse(r.key) as Record<string, string>, op: r.op }));
}

/** How many entries `readCarryChanges(runId, 0, ...)` would return: the distinct (relation, key) pairs changed since the install. */
export async function carryChangesCount(engine: Db, runId: string): Promise<number> {
  await requireRun(engine, runId);
  const [row] = await run<{ n: string }>(engine, sqlFragment`
    SELECT count(*)::text AS n FROM (SELECT 1 FROM ${trustedSql(CARRY_CHANGES_TABLE)} WHERE run_id = ${runId} GROUP BY relation, key) s`);
  return Number(row?.n ?? 0);
}

/**
 * Removes the triggers, the function and the evidence of `runId` in one transaction, leaving the brain's base schema;
 * `dropped: false` when nothing was installed. Refuses another run's tracking (`carry_tracking_other_run`) and a
 * `gbrain_carry` schema that is not ours (`carry_tracking_foreign_schema`).
 */
export async function dropCarryTracking(engine: TxDb, runId: string): Promise<{ dropped: boolean }> {
  assertRunId(runId);
  return engine.transaction(async tx => {
    await tx.executeRaw(LOCK_AND_SERIALIZE_SQL);
    const binding = await readBinding(tx);
    if (binding.runId !== null && binding.runId !== runId) throw new CarryTrackingError('carry_tracking_other_run', `carry tracking is live for run ${binding.runId}, not ${runId}`);
    if (!binding.bound && binding.schemaExists) throw new CarryTrackingError('carry_tracking_foreign_schema', `a schema named ${CARRY_SCHEMA} exists that carry tracking did not create`);
    const triggers = await tx.executeRaw<{ n: string }>(
      `SELECT count(*)::text AS n FROM pg_trigger t WHERE NOT t.tgisinternal AND t.tgname IN ('${CARRY_ROW_TRIGGER}', '${CARRY_TRUNCATE_TRIGGER}')`);
    if (!binding.bound && Number(triggers[0]?.n ?? 0) === 0) return { dropped: false };
    for (const sql of DROP_SQL) await tx.executeRaw(sql);
    return { dropped: true };
  });
}

/** What of the tracking is present in the brain, by name; empty when nothing is. For the swap tests that prove a non-managed or fresh brain never got any. */
export async function carryTrackingResidue(engine: Db): Promise<string[]> {
  const rows = await engine.executeRaw<{ what: string }>(
    `SELECT 'schema ' || nspname AS what FROM pg_namespace WHERE nspname = '${CARRY_SCHEMA}'
     UNION ALL SELECT 'relation ' || c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = '${CARRY_SCHEMA}'
     UNION ALL SELECT 'function ' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = '${CARRY_SCHEMA}'
     UNION ALL SELECT 'trigger ' || t.tgname || ' on ' || c.relname FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
       WHERE NOT t.tgisinternal AND t.tgname IN ('${CARRY_ROW_TRIGGER}', '${CARRY_TRUNCATE_TRIGGER}')
     ORDER BY 1`);
  return rows.map(r => r.what);
}
