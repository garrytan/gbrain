/**
 * Change tracking for the forward carry of a managed brain during an engine swap (SQL once; PGLite and Postgres run it
 * through `executeRaw`). The swap pre-copies the managed tables into the new store before its write fence and carries
 * only the keys that changed since; this module records those keys while the run is live.
 *
 * Installed at run time only, never by a migration: the evidence lives in its own schema `gbrain_carry` (a run binding
 * table `run`, an evidence table `changes` and two trigger functions) and each carried table gets two triggers, an
 * AFTER ROW trigger for insert, update and delete and an AFTER STATEMENT trigger for truncate. A brain that never starts
 * a managed carry has none of it, so nothing here reaches `src/schema.sql`, the schema blobs, the schema version or
 * doctor. The separate schema is what keeps every check that walks the brain's own schema (graduation relation
 * inventory, the swap's fence and seed table lists, the Postgres RLS doctor check over `public`) from seeing the
 * evidence table during a run.
 *
 * Who may write the evidence: nobody but the trigger function. `gbrain_carry.track()` is SECURITY DEFINER, owned by the
 * installing role, with `search_path = pg_catalog, pg_temp`; the schema, both tables, the identity sequence and both
 * functions grant nothing to PUBLIC or any other role (the install revokes what `ALTER DEFAULT PRIVILEGES` gave a named
 * role, which REVOKE FROM PUBLIC leaves), so a role that may write a carried table records its change through the trigger and can
 * neither insert, read, update nor delete evidence. The function carries its run id in its body and records the key
 * text of the row in one INSERT; a write fails only for the database's own reasons (a full disk, a lock timeout).
 * Triggers are `ENABLE ALWAYS` so a session in `session_replication_role = replica` is tracked too. A second function,
 * `gbrain_carry.guard()`, backs BEFORE triggers on the evidence table that refuse UPDATE, DELETE and TRUNCATE.
 *
 * Each installation has its own id (a random UUID in the run row and in the body of `track()`, so the function hash binds it).
 * `installCarryTracking` returns it, and the fenced read (`readCarryDelta`) trusts the evidence only of the installation it names:
 * a drop and reinstall of the same run between the pre-copy and the read reads as lost, never as an intact empty delta. Row-level
 * security (enabled or forced) or a policy on either evidence table reads as lost, and the delta is read with `row_security`
 * off, so a policy can neither hide evidence nor shrink the delta.
 *
 * What `trackingIntact` compares, all against expectations this file owns (nothing it trusts was read back from a row
 * a writer could edit): the run row and the schema comment (the ownership marker written at install), every catalog
 * field that shapes how each of the 32 carried-table triggers fires (event mask, timing, level, enabled state, WHEN
 * predicate, column list, arguments, transition tables, constraint and deferral), the two functions (md5 of the body
 * with the run id in it, SECURITY DEFINER, `proconfig`, language, owner and ACL), the evidence table (its file node
 * recorded at install, so a TRUNCATE is seen even after the guard is put back; no rules, no defaults, no triggers but
 * the guards, no row security or policy, ACLs of the owner only, the sequence's too) and the layout of the 16 carried relations (ordinary tables, no inheritance
 * children or partitions, the expected primary key columns).
 *
 * Documented losses:
 *  - A trigger (or the evidence guard) disabled and re-enabled by the table owner or a superuser inside one transaction
 *    leaves the catalog as it was, so the check cannot see it, and writes made in between are not recorded. Keep
 *    privileged DDL off the carried tables during the carry; this check is not a defense against such a role.
 *  - Evidence rows deleted or updated while the guard was disabled and then put back are not detected (only a TRUNCATE
 *    is, through the file node); a per-write counter would serialize every writer of the 16 tables on one row and
 *    could deadlock transactions that write them in different orders, so none is kept.
 *  - A lost or tampered run is never repaired in place: the caller drops it and starts the pre-copy over.
 *
 * Ownership: `dropCarryTracking` removes only a schema whose comment names the run and whose run row names it too, holding
 * only the expected objects; it finds the triggers by their dependency on the two functions, drops each object explicitly
 * with RESTRICT, and first lists everything attached to the evidence tables, the sequence and the functions (triggers, rules,
 * policies, extended statistics, constraints, indexes: `DROP TABLE RESTRICT` removes those without complaint) and refuses
 * (`carry_tracking_unexpected_object`), dropping nothing, on anything it did not create. An install whose run row was
 * altered is therefore not droppable through this API; one that is only lost (a disabled trigger, a dropped evidence table) is.
 *
 * The install takes SHARE ROW EXCLUSIVE locks on the 16 carried tables, in name order, before it inspects their layout, so
 * a child or partition cannot be attached between the inspection and the triggers (the same lock CREATE TRIGGER takes).
 *
 * `seq` is assigned when the write runs, not when it commits: a cursor over `seq` read while writers are live can step
 * past a change that commits later with a lower number. `readCarryDelta` reads from `seq` 0 in one transaction under a
 * lock that conflicts with install and drop; the final delta is read with the writers fenced and drained.
 *
 * A truncate is recorded as the marker `{ relation, key: {}, op: 'truncate' }`. It means: replace the whole relation in
 * the destination from the fenced source. The relation's other entries are then not returned (and not counted), because
 * the replacement covers them; an untouched row that was pre-copied before the truncate is removed by that replacement.
 */
import { createHash, randomUUID } from 'node:crypto';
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
export const CARRY_GUARD_FUNCTION = 'gbrain_carry.guard';
export const CARRY_ROW_TRIGGER = 'gbrain_carry_rows';
export const CARRY_TRUNCATE_TRIGGER = 'gbrain_carry_trunc';
export const CARRY_GUARD_ROW_TRIGGER = 'changes_guard_rows';
export const CARRY_GUARD_TRUNCATE_TRIGGER = 'changes_guard_trunc';

/**
 * What a change recorded. A `truncate` names the whole relation (key `{}`): the destination replaces that relation from
 * the fenced source, and the relation's other entries are not returned.
 */
export type CarryOp = 'insert' | 'update' | 'delete' | 'truncate';

/** One changed key of a carried table: the latest event recorded for it. `key` maps each key column to its text; `{}` for a truncate. */
export interface CarryChange { seq: number; relation: string; key: Record<string, string>; op: CarryOp }

export type CarryTrackingErrorCode =
  | 'carry_tracking_other_run' | 'carry_tracking_lost' | 'carry_tracking_foreign_schema' | 'carry_tracking_invalid'
  | 'carry_tracking_unsupported_layout' | 'carry_tracking_unexpected_object';

/** Thrown when the tracking cannot be installed, read or dropped for the run asked about; the caller refuses the swap. */
export class CarryTrackingError extends Error {
  constructor(readonly code: CarryTrackingErrorCode, message: string) {
    super(message);
    this.name = 'CarryTrackingError';
  }
}

const RUN_ID_PATTERN = /^[A-Za-z0-9._:@-]{1,200}$/;
const MARKER_PREFIX = 'gbrain-carry-tracking v1 run ';
const markerFor = (runId: string): string => `${MARKER_PREFIX}${runId}`;
const md5 = (text: string): string => createHash('md5').update(text).digest('hex');
const INSTALL_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SEARCH_PATH_CONFIG = 'search_path=pg_catalog, pg_temp';
const ADVISORY_KEY = 'gbrain_carry_tracking';

const CARRY_RUN_TABLE = `${CARRY_SCHEMA}.run`;
const CARRY_CHANGES_TABLE = `${CARRY_SCHEMA}.changes`;
/** Every relation the install creates in `gbrain_carry`: the two tables, their indexes and the identity sequence. */
const CARRY_OWN_RELATIONS = ['run', 'run_pkey', 'changes', 'changes_pkey', 'changes_key', 'changes_seq_seq'];
const CARRY_SEQUENCE = `${CARRY_SCHEMA}.changes_seq_seq`;
const RELATIONS_SQL = `ARRAY[${MANAGED_CARRY_RELATIONS.map(r => `'${r}'`).join(', ')}]::text[]`;
const PRIMARY_KEYS = MANAGED_CARRY_RELATIONS.map(r => [...MANAGED_CARRY_KEYS[r]].sort().join(','));
const CARRIED_TRIGGER_NAMES = [CARRY_ROW_TRIGGER, CARRY_TRUNCATE_TRIGGER];
const GUARD_TRIGGER_NAMES = [CARRY_GUARD_ROW_TRIGGER, CARRY_GUARD_TRUNCATE_TRIGGER];
const TRUNCATE_KEY_MD5 = md5('{}');

const keyObject = (rel: ManagedCarryRelation, row: 'OLD' | 'NEW'): string =>
  `jsonb_build_object(${MANAGED_CARRY_KEYS[rel].map(c => `'${c}', ${row}.${c}::text`).join(', ')})`;
const insertEvidence = (runId: string, key: string, op: string): string =>
  `INSERT INTO ${CARRY_SCHEMA}.changes (run_id, relation, key, key_md5, op) VALUES ('${runId}', TG_TABLE_NAME, ${key}, md5((${key})::text), ${op});`;

/**
 * The body of `gbrain_carry.track()` for an installation of a run; the run id and the installation id are in the text, so the
 * function reads no table and the check can hash it (a function left by another installation of the same run hashes differently).
 */
function trackBody(runId: string, installId: string): string {
  return `
-- installation ${installId}
DECLARE o jsonb; n jsonb;
BEGIN
  IF TG_OP = 'TRUNCATE' THEN
    ${insertEvidence(runId, `'{}'::jsonb`, `'truncate'`)}
    RETURN NULL;
  END IF;
  ${MANAGED_CARRY_RELATIONS.map((rel, i) => `${i === 0 ? 'IF' : 'ELSIF'} TG_TABLE_NAME = '${rel}' THEN
    IF TG_OP <> 'INSERT' THEN o := ${keyObject(rel, 'OLD')}; END IF;
    IF TG_OP <> 'DELETE' THEN n := ${keyObject(rel, 'NEW')}; END IF;`).join('\n  ')}
  ELSE
    ${insertEvidence(runId, `'{}'::jsonb`, `'truncate'`)}
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN
    ${insertEvidence(runId, `o`, `'delete'`)}
  ELSE
    IF TG_OP = 'UPDATE' AND o IS DISTINCT FROM n THEN
      ${insertEvidence(runId, `o`, `'delete'`)}
    END IF;
    ${insertEvidence(runId, `n`, `CASE WHEN TG_OP = 'INSERT' THEN 'insert' ELSE 'update' END`)}
  END IF;
  RETURN NULL;
END
`;
}

const GUARD_BODY = `
BEGIN
  RAISE EXCEPTION 'carry tracking evidence is append-only' USING ERRCODE = '55000';
END
`;
const GUARD_MD5 = md5(GUARD_BODY);

const createTrackFunctionSql = (runId: string, installId: string): string =>
  `CREATE FUNCTION ${CARRY_FUNCTION}() RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS ` + '$carry$' + trackBody(runId, installId) + '$carry$';
const CREATE_GUARD_FUNCTION_SQL = `CREATE FUNCTION ${CARRY_GUARD_FUNCTION}() RETURNS trigger LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS ` + '$carry$' + GUARD_BODY + '$carry$';

/** Every statement of the install after the schema and its marker exist, one per call (PGLite runs a single statement per query), in dependency order. */
function installSql(runId: string, installId: string): readonly string[] {
  return [
    `CREATE SCHEMA ${CARRY_SCHEMA}`,
    `COMMENT ON SCHEMA ${CARRY_SCHEMA} IS '${markerFor(runId)}'`,
    `CREATE TABLE ${CARRY_SCHEMA}.run (
      singleton smallint PRIMARY KEY DEFAULT 1 CHECK (singleton = 1),
      run_id text NOT NULL,
      install_id text NOT NULL,
      marker text NOT NULL,
      brain_schema text NOT NULL DEFAULT current_schema(),
      evidence_filenode bigint NOT NULL,
      installed_at timestamptz NOT NULL DEFAULT now())`,
    `CREATE TABLE ${CARRY_SCHEMA}.changes (
      seq bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
      run_id text NOT NULL,
      relation text NOT NULL,
      key jsonb NOT NULL,
      key_md5 text NOT NULL,
      op text NOT NULL)`,
    // A fixed-width digest of the key, so a key near the base table's own index limit never makes the evidence insert fail.
    `CREATE INDEX changes_key ON ${CARRY_SCHEMA}.changes (relation, key_md5, seq)`,
    `REVOKE ALL ON SCHEMA ${CARRY_SCHEMA} FROM PUBLIC`,
    `REVOKE ALL ON ${CARRY_SCHEMA}.run, ${CARRY_SCHEMA}.changes FROM PUBLIC`,
    createTrackFunctionSql(runId, installId),
    CREATE_GUARD_FUNCTION_SQL,
    `REVOKE ALL ON FUNCTION ${CARRY_FUNCTION}() FROM PUBLIC`,
    `REVOKE ALL ON FUNCTION ${CARRY_GUARD_FUNCTION}() FROM PUBLIC`,
    `CREATE TRIGGER ${CARRY_GUARD_ROW_TRIGGER} BEFORE UPDATE OR DELETE ON ${CARRY_SCHEMA}.changes FOR EACH ROW EXECUTE FUNCTION ${CARRY_GUARD_FUNCTION}()`,
    `CREATE TRIGGER ${CARRY_GUARD_TRUNCATE_TRIGGER} BEFORE TRUNCATE ON ${CARRY_SCHEMA}.changes FOR EACH STATEMENT EXECUTE FUNCTION ${CARRY_GUARD_FUNCTION}()`,
    `ALTER TABLE ${CARRY_SCHEMA}.changes ENABLE ALWAYS TRIGGER ${CARRY_GUARD_ROW_TRIGGER}`,
    `ALTER TABLE ${CARRY_SCHEMA}.changes ENABLE ALWAYS TRIGGER ${CARRY_GUARD_TRUNCATE_TRIGGER}`,
    `DO $carry_triggers$ DECLARE rel text; BEGIN
      FOREACH rel IN ARRAY ${RELATIONS_SQL} LOOP
        EXECUTE format('CREATE TRIGGER ${CARRY_ROW_TRIGGER} AFTER INSERT OR UPDATE OR DELETE ON %I.%I FOR EACH ROW EXECUTE FUNCTION ${CARRY_FUNCTION}()', current_schema(), rel);
        EXECUTE format('CREATE TRIGGER ${CARRY_TRUNCATE_TRIGGER} AFTER TRUNCATE ON %I.%I FOR EACH STATEMENT EXECUTE FUNCTION ${CARRY_FUNCTION}()', current_schema(), rel);
        EXECUTE format('ALTER TABLE %I.%I ENABLE ALWAYS TRIGGER ${CARRY_ROW_TRIGGER}', current_schema(), rel);
        EXECUTE format('ALTER TABLE %I.%I ENABLE ALWAYS TRIGGER ${CARRY_TRUNCATE_TRIGGER}', current_schema(), rel);
      END LOOP; END $carry_triggers$`,
    REVOKE_FOREIGN_GRANTS_SQL,
  ];
}

/**
 * Takes back every privilege that anyone but the owner holds on what the install created. REVOKE ... FROM PUBLIC leaves the
 * grants that `ALTER DEFAULT PRIVILEGES` gave a named role (on schemas, tables, sequences and functions), so the grantees
 * are read from the catalog: the schema, both tables, the identity sequence and both functions end up owner-only.
 */
const REVOKE_FOREIGN_GRANTS_SQL = `DO $carry_acl$ DECLARE g record; BEGIN
  FOR g IN SELECT DISTINCT x.kind, x.name, CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE quote_ident((SELECT r.rolname FROM pg_roles r WHERE r.oid = a.grantee)) END AS who
      FROM (
        SELECT 'SCHEMA' AS kind, quote_ident(n.nspname) AS name, n.nspacl AS acl, n.nspowner AS own FROM pg_namespace n WHERE n.nspname = '${CARRY_SCHEMA}'
        UNION ALL SELECT CASE WHEN c.relkind = 'S' THEN 'SEQUENCE' ELSE 'TABLE' END, '${CARRY_SCHEMA}.' || quote_ident(c.relname), c.relacl, c.relowner
          FROM pg_class c WHERE c.oid IN (to_regclass('${CARRY_RUN_TABLE}'), to_regclass('${CARRY_CHANGES_TABLE}'), to_regclass('${CARRY_SEQUENCE}'))
        UNION ALL SELECT 'FUNCTION', p.oid::regprocedure::text, p.proacl, p.proowner
          FROM pg_proc p WHERE p.oid IN (to_regprocedure('${CARRY_FUNCTION}()'), to_regprocedure('${CARRY_GUARD_FUNCTION}()'))
      ) x, aclexplode(x.acl) a WHERE a.grantee <> x.own
  LOOP
    EXECUTE format('REVOKE ALL ON %s %s FROM %s CASCADE', g.kind, g.name, g.who);
  END LOOP; END $carry_acl$`;

/** The 16 carried tables, locked in name order: nothing may be created on or attached to them while the install inspects their layout. */
const LOCK_CARRIED = sqlFragment`DO $carry_lock$ DECLARE rel text; BEGIN
  FOREACH rel IN ARRAY ${trustedSql(RELATIONS_SQL)} LOOP
    IF to_regclass(format('%I.%I', current_schema(), rel)) IS NOT NULL THEN
      EXECUTE format('LOCK TABLE %I.%I IN SHARE ROW EXCLUSIVE MODE', current_schema(), rel);
    END IF;
  END LOOP; END $carry_lock$`;

/** An install or drop waits at most this long for a table lock (behind a long write), then fails instead of queuing every writer behind it. */
const LOCK_EXCLUSIVE_SQL = `SELECT set_config('lock_timeout', '10s', true), pg_advisory_xact_lock(hashtext('${ADVISORY_KEY}'))`;
/** A read holds this for its transaction: it conflicts with install and drop and not with another read. */
const LOCK_SHARED_SQL = `SELECT pg_advisory_xact_lock_shared(hashtext('${ADVISORY_KEY}'))`;

/** Runs a fragment: its constant text spliced, its values bound by renderFragment. */
function run<T>(db: Db, fragment: SqlFragment): Promise<T[]> {
  const { text, params } = renderFragment(fragment);
  return db.executeRaw<T>(text, params);
}

function assertRunId(runId: string): void {
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new CarryTrackingError('carry_tracking_invalid', 'a carry tracking run needs a run id of 1 to 200 letters, digits and . _ : @ -');
  }
}

/** The ownership state of the `gbrain_carry` schema: absent, ours for a run (its comment is the marker written at install), or somebody else's. */
type Binding = { state: 'none' } | { state: 'foreign' } | { state: 'owned'; runId: string };

async function readBinding(db: Db): Promise<Binding> {
  const rows = await run<{ comment: string | null }>(db, sqlFragment`
    SELECT obj_description(n.oid, 'pg_namespace') AS comment FROM pg_namespace n WHERE n.nspname = ${CARRY_SCHEMA}`);
  if (rows.length === 0) return { state: 'none' };
  const comment = rows[0]?.comment ?? '';
  if (comment.startsWith(MARKER_PREFIX) && RUN_ID_PATTERN.test(comment.slice(MARKER_PREFIX.length))) return { state: 'owned', runId: comment.slice(MARKER_PREFIX.length) };
  return { state: 'foreign' };
}

/** The carried relations that are not an ordinary table with no inheritance, no partitions and exactly the expected primary key columns. */
export async function carryLayoutProblems(db: Db): Promise<string[]> {
  const rows = await run<{ rel: string }>(db, sqlFragment`
    SELECT e.rel FROM unnest(${[...MANAGED_CARRY_RELATIONS]}::text[], ${PRIMARY_KEYS}::text[]) AS e(rel, pk)
     WHERE NOT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = current_schema() AND c.relname = e.rel AND c.relkind = 'r' AND NOT c.relispartition
          AND NOT EXISTS (SELECT 1 FROM pg_inherits i WHERE i.inhrelid = c.oid OR i.inhparent = c.oid)
          AND (SELECT string_agg(a.attname::text, ',' ORDER BY a.attname::text) FROM pg_constraint k
                JOIN pg_attribute a ON a.attrelid = k.conrelid AND a.attnum = ANY (k.conkey)
               WHERE k.conrelid = c.oid AND k.contype = 'p') = e.pk)
     ORDER BY e.rel`);
  return rows.map(r => r.rel);
}

const FUNCTION_OK = (fn: string, md5Hash: string, definer: boolean): SqlFragment => sqlFragment`
  coalesce((SELECT p.prosecdef = ${definer} AND p.proconfig = ARRAY[${SEARCH_PATH_CONFIG}]::text[] AND md5(p.prosrc) = ${md5Hash}
              AND p.prolang = (SELECT oid FROM pg_language WHERE lanname = 'plpgsql') AND p.prorettype = 'pg_catalog.trigger'::regtype
              AND p.pronargs = 0 AND NOT p.proretset AND p.provolatile = 'v'
              AND NOT EXISTS (SELECT 1 FROM aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee <> p.proowner)
              AND p.proowner = (SELECT c.relowner FROM pg_class c WHERE c.oid = to_regclass(${trustedSql(`'${CARRY_CHANGES_TABLE}'`)}))
         FROM pg_proc p WHERE p.oid = to_regprocedure(${fn}) ), false)`;

/** Neither evidence table has row-level security on (enabled or forced) or a policy: a policy could hide evidence from the reader. */
const NO_ROW_SECURITY = sqlFragment`
  NOT EXISTS (SELECT 1 FROM pg_class c WHERE c.oid IN (to_regclass(${trustedSql(`'${CARRY_CHANGES_TABLE}'`)}), to_regclass(${trustedSql(`'${CARRY_RUN_TABLE}'`)}))
                 AND (c.relrowsecurity OR c.relforcerowsecurity))
  AND NOT EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid IN (to_regclass(${trustedSql(`'${CARRY_CHANGES_TABLE}'`)}), to_regclass(${trustedSql(`'${CARRY_RUN_TABLE}'`)})))`;

/**
 * The installation id of `runId`'s tracking when its evidence is still complete and unaltered (see the module note for what
 * is compared), else null. Fails closed: anything missing or different is null. With `installId` the installation must be
 * that one, so a drop and reinstall of the same run reads as lost. A write that bypassed a trigger while it was dropped is
 * not detectable afterwards, which is why a lost set is never repaired in place (`installCarryTracking` refuses it).
 */
async function intactInstallId(engine: Db, runId: string, installId?: string): Promise<string | null> {
  assertRunId(runId);
  const binding = await readBinding(engine);
  if (binding.state !== 'owned' || binding.runId !== runId) return null;
  // Row security is rejected before the run row is read: a policy on it could show a reader nothing, or another row.
  const present = await run<{ ok: boolean }>(engine, sqlFragment`
    SELECT (to_regclass(${trustedSql(`'${CARRY_RUN_TABLE}'`)}) IS NOT NULL AND to_regclass(${trustedSql(`'${CARRY_CHANGES_TABLE}'`)}) IS NOT NULL
        AND to_regprocedure(${trustedSql(`'${CARRY_FUNCTION}()'`)}) IS NOT NULL AND to_regprocedure(${trustedSql(`'${CARRY_GUARD_FUNCTION}()'`)}) IS NOT NULL
        AND ${NO_ROW_SECURITY}) AS ok`);
  if (present[0]?.ok !== true) return null;
  const [recorded] = await run<{ install_id: string }>(engine, sqlFragment`SELECT r.install_id FROM ${trustedSql(CARRY_RUN_TABLE)} r WHERE r.singleton = 1`);
  const id = recorded?.install_id;
  if (typeof id !== 'string' || !INSTALL_ID_PATTERN.test(id) || (installId !== undefined && installId !== id)) return null;
  return (await installationIntact(engine, runId, id)) ? id : null;
}

/** Whether the evidence of `runId` is intact (see `intactInstallId`); with `installId`, whether it is that installation. */
export async function trackingIntact(engine: Db, runId: string, installId?: string): Promise<boolean> {
  return (await intactInstallId(engine, runId, installId)) !== null;
}

async function installationIntact(engine: Db, runId: string, installId: string): Promise<boolean> {
  const trackFn = trustedSql(`'${CARRY_FUNCTION}()'`);
  const changesTable = trustedSql(`'${CARRY_CHANGES_TABLE}'`);
  const [row] = await run<{ ok: boolean }>(engine, sqlFragment`
    SELECT (
      -- the run row and the evidence table's file node recorded at install (a TRUNCATE gives the table a new one)
      coalesce((SELECT bool_and(r.run_id = ${runId} AND r.install_id = ${installId} AND r.marker = ${markerFor(runId)} AND r.brain_schema = current_schema()
                       AND r.evidence_filenode = pg_relation_filenode(to_regclass(${trustedSql(`'${CARRY_CHANGES_TABLE}'`)}))::bigint)
                  FROM ${trustedSql(CARRY_RUN_TABLE)} r WHERE r.singleton = 1), false)
      AND (SELECT count(*) FROM ${trustedSql(CARRY_RUN_TABLE)}) = 1
      AND ${FUNCTION_OK(CARRY_FUNCTION + '()', md5(trackBody(runId, installId)), true)}
      AND ${FUNCTION_OK(CARRY_GUARD_FUNCTION + '()', GUARD_MD5, false)}
      -- the 32 carried-table triggers: every catalog field that shapes how one fires, and no other trigger on our function or with our names
      AND (SELECT count(*) FROM pg_trigger t WHERE NOT t.tgisinternal AND (t.tgfoid = to_regprocedure(${trackFn}) OR t.tgname = ANY(${CARRIED_TRIGGER_NAMES}::text[]))) = ${MANAGED_CARRY_RELATIONS.length * 2}::int
      AND (SELECT count(*) FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
            WHERE n.nspname = current_schema() AND c.relname = ANY(${[...MANAGED_CARRY_RELATIONS]}::text[]) AND NOT t.tgisinternal
              AND t.tgfoid = to_regprocedure(${trackFn}) AND t.tgenabled = 'A' AND t.tgqual IS NULL AND t.tgnargs = 0 AND t.tgattr::text = ''
              AND t.tgconstraint = 0 AND NOT t.tgdeferrable AND NOT t.tginitdeferred AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
              AND ((t.tgname = ${CARRY_ROW_TRIGGER} AND t.tgtype = 29) OR (t.tgname = ${CARRY_TRUNCATE_TRIGGER} AND t.tgtype = 32))) = ${MANAGED_CARRY_RELATIONS.length * 2}::int
      -- the evidence table: only the two guard triggers, no rules, no column defaults
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = to_regclass(${changesTable}) AND NOT t.tgisinternal) = 2
      AND (SELECT count(*) FROM pg_trigger t WHERE t.tgrelid = to_regclass(${changesTable}) AND NOT t.tgisinternal
              AND t.tgfoid = to_regprocedure(${trustedSql(`'${CARRY_GUARD_FUNCTION}()'`)}) AND t.tgenabled = 'A' AND t.tgqual IS NULL AND t.tgnargs = 0 AND t.tgattr::text = ''
              AND t.tgconstraint = 0 AND NOT t.tgdeferrable AND NOT t.tginitdeferred AND t.tgoldtable IS NULL AND t.tgnewtable IS NULL
              AND ((t.tgname = ${CARRY_GUARD_ROW_TRIGGER} AND t.tgtype = 27) OR (t.tgname = ${CARRY_GUARD_TRUNCATE_TRIGGER} AND t.tgtype = 34))) = 2
      AND NOT EXISTS (SELECT 1 FROM pg_rewrite w WHERE w.ev_class = to_regclass(${changesTable}))
      AND NOT EXISTS (SELECT 1 FROM pg_attrdef d WHERE d.adrelid = to_regclass(${changesTable}))
      -- nobody but the owner holds a privilege on the schema, either table or the identity sequence
      AND NOT EXISTS (SELECT 1 FROM pg_class c, aclexplode(coalesce(c.relacl, acldefault((CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END)::"char", c.relowner))) a
                       WHERE c.oid IN (to_regclass(${changesTable}), to_regclass(${trustedSql(`'${CARRY_RUN_TABLE}'`)}), to_regclass(${trustedSql(`'${CARRY_SEQUENCE}'`)})) AND a.grantee <> c.relowner)
      AND NOT EXISTS (SELECT 1 FROM pg_namespace s, aclexplode(coalesce(s.nspacl, acldefault('n', s.nspowner))) a WHERE s.nspname = ${CARRY_SCHEMA} AND a.grantee <> s.nspowner)
    ) AS ok`);
  if (row?.ok !== true) return false;
  return (await carryLayoutProblems(engine)).length === 0;
}

/** The objects named in a refusal: carried-table triggers or schema members the install did not create. */
async function unexpectedObjects(db: Db): Promise<string[]> {
  const rows = await run<{ what: string }>(db, sqlFragment`
    SELECT 'relation ' || c.relname AS what FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = ${CARRY_SCHEMA} AND c.relname <> ALL(${CARRY_OWN_RELATIONS}::text[])
    UNION ALL SELECT 'function ' || p.proname FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ${CARRY_SCHEMA} AND p.proname NOT IN ('track', 'guard')
    UNION ALL SELECT 'type ' || t.typname FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE n.nspname = ${CARRY_SCHEMA} AND t.typtype <> 'c' AND t.typcategory <> 'A'
    UNION ALL SELECT 'trigger ' || t.tgname || ' on ' || c.relname FROM pg_depend d
      JOIN pg_trigger t ON d.classid = 'pg_trigger'::regclass AND d.objid = t.oid
      JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
      WHERE d.refclassid = 'pg_proc'::regclass AND d.deptype = 'n' AND NOT t.tgisinternal
        AND d.refobjid IN (to_regprocedure(${trustedSql(`'${CARRY_FUNCTION}()'`)}), to_regprocedure(${trustedSql(`'${CARRY_GUARD_FUNCTION}()'`)}))
        AND NOT ((cn.nspname = current_schema() AND c.relname = ANY(${[...MANAGED_CARRY_RELATIONS]}::text[]) AND t.tgname = ANY(${CARRIED_TRIGGER_NAMES}::text[]))
              OR (cn.nspname = ${CARRY_SCHEMA} AND c.relname = 'changes' AND t.tgname = ANY(${GUARD_TRIGGER_NAMES}::text[])))
    ORDER BY 1`);
  return rows.map(r => r.what);
}

/**
 * Objects that hang on the evidence tables, the identity sequence or the two functions and that the install did not create.
 * `DROP TABLE ... RESTRICT` removes triggers, rules, policies, extended statistics and defaults attached to a table without
 * complaint, so each dependent is listed here, by the catalog that owns it, before anything is dropped: the constraints, indexes,
 * sequence, toast table, row types and run-row defaults the install made, and the two guard triggers, are expected; the
 * carried-table triggers are the other expected dependents of the functions (the trigger branch of `unexpectedObjects` names
 * any other trigger). Anything else is returned described by `pg_describe_object`.
 */
async function attachedObjects(db: Db): Promise<string[]> {
  const runName = trustedSql(`'${CARRY_RUN_TABLE}'`);
  const changesName = trustedSql(`'${CARRY_CHANGES_TABLE}'`);
  const rows = await run<{ what: string }>(db, sqlFragment`
    SELECT DISTINCT pg_describe_object(d.classid, d.objid, d.objsubid) AS what FROM pg_depend d
     WHERE d.deptype <> 'p' AND (
       (d.refclassid = 'pg_class'::regclass AND d.refobjid IN (to_regclass(${runName}), to_regclass(${changesName}), to_regclass(${trustedSql(`'${CARRY_SEQUENCE}'`)})) AND NOT (
          (d.classid = 'pg_constraint'::regclass AND EXISTS (SELECT 1 FROM pg_constraint k WHERE k.oid = d.objid AND k.conrelid IN (to_regclass(${runName}), to_regclass(${changesName}))
              AND (k.contype IN ('p', 'n') OR (k.contype = 'c' AND k.conrelid = to_regclass(${runName}) AND k.conname = 'run_singleton_check'))))
          OR (d.classid = 'pg_class'::regclass AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.oid = d.objid
              AND (c.relkind = 't' OR (n.nspname = ${CARRY_SCHEMA} AND ((c.relkind = 'i' AND c.relname IN ('run_pkey', 'changes_pkey', 'changes_key')) OR (c.relkind = 'S' AND c.relname = 'changes_seq_seq'))))))
          OR (d.classid = 'pg_type'::regclass AND EXISTS (SELECT 1 FROM pg_type t WHERE t.oid = d.objid AND t.typrelid = d.refobjid))
          OR (d.classid = 'pg_attrdef'::regclass AND EXISTS (SELECT 1 FROM pg_attrdef a WHERE a.oid = d.objid AND a.adrelid = to_regclass(${runName})))
          OR (d.classid = 'pg_trigger'::regclass AND EXISTS (SELECT 1 FROM pg_trigger t WHERE t.oid = d.objid AND t.tgrelid = to_regclass(${changesName}) AND t.tgname = ANY(${GUARD_TRIGGER_NAMES}::text[])))))
       OR (d.refclassid = 'pg_proc'::regclass AND d.classid <> 'pg_trigger'::regclass
           AND d.refobjid IN (to_regprocedure(${trustedSql(`'${CARRY_FUNCTION}()'`)}), to_regprocedure(${trustedSql(`'${CARRY_GUARD_FUNCTION}()'`)}))))
     ORDER BY 1`);
  return rows.map(r => r.what);
}

/** Whether the `run` table exists and holds exactly one row that names this run and carries its marker: the proof, beyond the schema comment, that the install is ours. */
async function runRowIsOurs(db: Db, runId: string): Promise<boolean> {
  if ((await run(db, sqlFragment`SELECT 1 AS ok WHERE to_regclass(${trustedSql(`'${CARRY_RUN_TABLE}'`)}) IS NOT NULL`)).length === 0) return false;
  const rows = await run<{ run_id: string; marker: string }>(db, sqlFragment`SELECT r.run_id, r.marker FROM ${trustedSql(CARRY_RUN_TABLE)} r`);
  return rows.length === 1 && rows[0]!.run_id === runId && rows[0]!.marker === markerFor(runId);
}

/** Triggers of the carried tables, in the brain's schema, that already carry one of our two names. */
async function nameCollisions(db: Db): Promise<string[]> {
  const rows = await run<{ what: string }>(db, sqlFragment`
    SELECT t.tgname || ' on ' || c.relname AS what FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE NOT t.tgisinternal AND n.nspname = current_schema() AND c.relname = ANY(${[...MANAGED_CARRY_RELATIONS]}::text[])
       AND t.tgname = ANY(${CARRIED_TRIGGER_NAMES}::text[])
     ORDER BY 1`);
  return rows.map(r => r.what);
}

/**
 * Installs the tracking for `runId` in one transaction, or does nothing when the run's tracking is already installed and
 * intact (`installed: false`). Refuses with `carry_tracking_other_run` while another run's tracking is live,
 * `carry_tracking_lost` when this run's tracking is installed but no longer intact (the caller drops it and starts the
 * pre-copy over), `carry_tracking_foreign_schema` when a schema named `gbrain_carry` exists that is not ours,
 * `carry_tracking_unsupported_layout` unless each of the 16 relations is an ordinary table with no inheritance children
 * or partitions and the expected primary key, and `carry_tracking_unexpected_object` when a trigger of the carried
 * tables already has one of our names.
 */
export async function installCarryTracking(engine: TxDb, runId: string): Promise<{ installed: boolean; installId: string }> {
  assertRunId(runId);
  return engine.transaction(async tx => {
    await tx.executeRaw(LOCK_EXCLUSIVE_SQL);
    const binding = await readBinding(tx);
    if (binding.state === 'owned') {
      if (binding.runId !== runId) throw new CarryTrackingError('carry_tracking_other_run', `carry tracking is live for run ${binding.runId}, not ${runId}`);
      const existing = await intactInstallId(tx, runId);
      if (existing !== null) return { installed: false, installId: existing };
      throw new CarryTrackingError('carry_tracking_lost', `carry tracking for run ${runId} is installed but no longer intact; drop it and start the carry over`);
    }
    if (binding.state === 'foreign') throw new CarryTrackingError('carry_tracking_foreign_schema', `a schema named ${CARRY_SCHEMA} exists that carry tracking did not create`);
    // The layout is inspected under these locks, so a child or partition cannot be attached between the inspection and the triggers.
    await run(tx, LOCK_CARRIED);
    const bad = await carryLayoutProblems(tx);
    if (bad.length) throw new CarryTrackingError('carry_tracking_unsupported_layout', `carry tracking needs ordinary tables with no inheritance or partitions and the expected primary key; not met by: ${bad.join(', ')}`);
    const collisions = await nameCollisions(tx);
    if (collisions.length) throw new CarryTrackingError('carry_tracking_unexpected_object', `a trigger that carry tracking did not create already has its name: ${collisions.join(', ')}`);
    const installId = randomUUID();
    for (const sql of installSql(runId, installId)) await tx.executeRaw(sql);
    await run(tx, sqlFragment`
      INSERT INTO ${trustedSql(CARRY_RUN_TABLE)} (run_id, install_id, marker, evidence_filenode)
      SELECT ${runId}, ${installId}, ${markerFor(runId)}, pg_relation_filenode(to_regclass(${trustedSql(`'${CARRY_CHANGES_TABLE}'`)}))::bigint`);
    return { installed: true, installId };
  });
}

async function requireRun(db: Db, runId: string): Promise<void> {
  assertRunId(runId);
  const binding = await readBinding(db);
  if (binding.state !== 'owned' || binding.runId !== runId || (await run(db, sqlFragment`
        SELECT 1 AS ok WHERE to_regclass(${trustedSql(`'${CARRY_CHANGES_TABLE}'`)}) IS NOT NULL AND ${NO_ROW_SECURITY}`)).length === 0) {
    throw new CarryTrackingError('carry_tracking_lost', `no carry tracking is installed for run ${runId}`);
  }
}

/**
 * The changed keys after `afterSeq`, by `seq`, at most `limit`: for each (relation, key) only its latest event, so a row
 * inserted then updated then deleted reads once, as `delete`. A key change reads as a `delete` of the old key and an
 * `update` of the new one. A relation that was truncated reads as one `truncate` entry with the key `{}` and nothing
 * else: replace the whole relation from the fenced source. Page by passing the last returned `seq` as `afterSeq`; see the
 * module note on reading it with writers live, and prefer `readCarryDelta`.
 */
export async function readCarryChanges(engine: Db, runId: string, afterSeq: number, limit: number): Promise<CarryChange[]> {
  await requireRun(engine, runId);
  if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw new CarryTrackingError('carry_tracking_invalid', 'afterSeq must be a non-negative integer');
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 1_000_000) throw new CarryTrackingError('carry_tracking_invalid', 'limit must be an integer from 1 to 1000000');
  const evidence = trustedSql(CARRY_CHANGES_TABLE);
  const rows = await run<{ seq: string; relation: string; key: string; op: CarryOp }>(engine, sqlFragment`
    SELECT c.seq::text AS seq, c.relation, c.key::text AS key, c.op FROM ${evidence} c
      WHERE c.seq > ${String(afterSeq)}::bigint AND c.run_id = ${runId}
        AND NOT EXISTS (SELECT 1 FROM ${evidence} n WHERE n.run_id = c.run_id AND n.relation = c.relation AND n.key_md5 = c.key_md5 AND n.key = c.key AND n.seq > c.seq)
        AND (c.op = 'truncate' OR NOT EXISTS (SELECT 1 FROM ${evidence} t WHERE t.run_id = c.run_id AND t.relation = c.relation AND t.key_md5 = ${TRUNCATE_KEY_MD5} AND t.op = 'truncate'))
      ORDER BY c.seq LIMIT ${limit}::int`);
  return rows.map(r => ({ seq: Number(r.seq), relation: r.relation, key: JSON.parse(r.key) as Record<string, string>, op: r.op }));
}

/** How many entries `readCarryChanges(runId, 0, ...)` would return: one per distinct (relation, key) changed since the install, and one per truncated relation in place of its keys. */
export async function carryChangesCount(engine: Db, runId: string): Promise<number> {
  await requireRun(engine, runId);
  const evidence = trustedSql(CARRY_CHANGES_TABLE);
  const [row] = await run<{ n: string }>(engine, sqlFragment`
    SELECT count(*)::text AS n FROM (
      SELECT 1 FROM ${evidence} c WHERE c.run_id = ${runId}
         AND (c.op = 'truncate' OR NOT EXISTS (SELECT 1 FROM ${evidence} t WHERE t.run_id = c.run_id AND t.relation = c.relation AND t.key_md5 = ${TRUNCATE_KEY_MD5} AND t.op = 'truncate'))
       GROUP BY c.relation, c.key_md5, c.key) s`);
  return Number(row?.n ?? 0);
}

/**
 * The whole delta of a run's installation `installId` for the swap's final read: whether that installation is intact, every entry from `seq` 0 and their
 * count, all read in one transaction under a lock that conflicts with `installCarryTracking` and `dropCarryTracking`, so
 * a drop and reinstall cannot slip between the integrity check and the pages. `changes` and `count` are empty when
 * `intact` is false, which includes an installation other than `installId` (a drop and reinstall of the same run) and a null
 * `installId`. Call it with the writers fenced and drained; each entry of `changes` is the latest event of its key, and a
 * `truncate` entry means replace that whole relation from the fenced source.
 */
export async function readCarryDelta(engine: TxDb, runId: string, installId: string | null, pageSize = 10_000): Promise<{ intact: boolean; changes: CarryChange[]; count: number }> {
  assertRunId(runId);
  if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 1_000_000) throw new CarryTrackingError('carry_tracking_invalid', 'pageSize must be an integer from 1 to 1000000');
  if (installId === null || !INSTALL_ID_PATTERN.test(installId)) return { intact: false, changes: [], count: 0 };
  return engine.transaction(async tx => {
    await tx.executeRaw(LOCK_SHARED_SQL);
    // A policy added after the check below would hide evidence from this reader; with row security off the read fails instead of shrinking.
    await tx.executeRaw(`SELECT set_config('row_security', 'off', true)`);
    if (!(await trackingIntact(tx, runId, installId))) return { intact: false, changes: [], count: 0 };
    const changes: CarryChange[] = [];
    for (let after = 0; ;) {
      const page = await readCarryChanges(tx, runId, after, pageSize);
      // push(...page) throws a RangeError once a page passes the engine's argument limit (about 638000 entries on Bun).
      for (const change of page) changes.push(change);
      if (page.length < pageSize) break;
      after = page[page.length - 1]!.seq;
    }
    return { intact: true, changes, count: await carryChangesCount(tx, runId) };
  });
}

/**
 * Removes the triggers, the functions and the evidence of `runId` in one transaction, leaving the brain's base schema;
 * `dropped: false` when nothing was installed. It acts only on a `gbrain_carry` schema whose comment names this run
 * (`carry_tracking_other_run` for another run's, `carry_tracking_foreign_schema` for anything else), finds the triggers by
 * their dependency on the two functions and drops every object explicitly with RESTRICT. An object it did not create,
 * inside the schema or depending on it, refuses with `carry_tracking_unexpected_object` and nothing is dropped.
 */
export async function dropCarryTracking(engine: TxDb, runId: string): Promise<{ dropped: boolean }> {
  assertRunId(runId);
  return engine.transaction(async tx => {
    await tx.executeRaw(LOCK_EXCLUSIVE_SQL);
    const binding = await readBinding(tx);
    if (binding.state === 'none') return { dropped: false };
    if (binding.state === 'foreign') throw new CarryTrackingError('carry_tracking_foreign_schema', `a schema named ${CARRY_SCHEMA} exists that carry tracking did not create`);
    if (binding.runId !== runId) throw new CarryTrackingError('carry_tracking_other_run', `carry tracking is live for run ${binding.runId}, not ${runId}`);
    const unexpected = [...await unexpectedObjects(tx), ...await attachedObjects(tx)];
    if (unexpected.length) throw new CarryTrackingError('carry_tracking_unexpected_object', `${CARRY_SCHEMA} holds objects carry tracking did not create: ${unexpected.join(', ')}`);
    if (!await runRowIsOurs(tx, runId)) throw new CarryTrackingError('carry_tracking_unexpected_object', `${CARRY_SCHEMA} names run ${runId} but its run row does not; nothing was dropped`);
    const drops = await run<{ stmt: string }>(tx, sqlFragment`
      SELECT format('DROP TRIGGER %I ON %I.%I', t.tgname, cn.nspname, c.relname) AS stmt FROM pg_depend d
        JOIN pg_trigger t ON d.classid = 'pg_trigger'::regclass AND d.objid = t.oid
        JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace cn ON cn.oid = c.relnamespace
       WHERE d.refclassid = 'pg_proc'::regclass AND d.deptype = 'n' AND NOT t.tgisinternal
         AND d.refobjid IN (to_regprocedure(${trustedSql(`'${CARRY_FUNCTION}()'`)}), to_regprocedure(${trustedSql(`'${CARRY_GUARD_FUNCTION}()'`)}))
       ORDER BY 1`);
    try {
      for (const { stmt } of drops) await tx.executeRaw(stmt);
      await tx.executeRaw(`DROP TABLE IF EXISTS ${CARRY_CHANGES_TABLE} RESTRICT`);
      await tx.executeRaw(`DROP TABLE IF EXISTS ${CARRY_RUN_TABLE} RESTRICT`);
      await tx.executeRaw(`DROP FUNCTION IF EXISTS ${CARRY_FUNCTION}() RESTRICT`);
      await tx.executeRaw(`DROP FUNCTION IF EXISTS ${CARRY_GUARD_FUNCTION}() RESTRICT`);
      await tx.executeRaw(`DROP SCHEMA ${CARRY_SCHEMA} RESTRICT`);
    } catch (error) {
      if (/depend|cannot drop|is not empty/i.test(String((error as Error)?.message))) {
        throw new CarryTrackingError('carry_tracking_unexpected_object', `${CARRY_SCHEMA} could not be dropped because something not created by carry tracking depends on it: ${String((error as Error).message)}`);
      }
      throw error;
    }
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
