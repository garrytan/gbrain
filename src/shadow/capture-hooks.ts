/**
 * Order-safe write capture on a Postgres primary (plan pgcapture v2): while a shadow runs, statement-level triggers copy each change to the
 * compared relations into an UNLOGGED side table, in the writer's own transaction, so the sampler can read a write's before and after
 * pictures from the database after the write commits. Nothing is held or read before a write runs: the primary's write order never changes.
 *
 * `gbrain engine shadow start --yes` installs the tables, the function and the triggers in ONE transaction under the writer hooks' lock
 * (a role that may not create them fails the whole install and nothing is left); `stop` drops the triggers, the function and the three
 * tables. There is no schema migration: the capture exists only while a shadow runs.
 *
 * The trigger function runs with the writer's own rights (no SECURITY DEFINER, as gbrain_note_writer, #7659). It never fails the writer:
 * each capture insert runs in a plpgsql EXCEPTION block, and an error becomes a row in engine_shadow_capture_gaps (or a WARNING when that
 * fails too). A block that writes takes a subtransaction, so the function counts its captures per transaction (`gbrain.shadow_capture_n`,
 * a transaction-local setting that a rolled-back savepoint takes back) and stops after CAPTURE_STATEMENT_BUDGET of them: the next one
 * writes a 'C' marker (the transaction is not comparable) and later ones write nothing. The writer's own subtransactions are its own.
 *
 * Image rows: `op` is I/U/D for row changes, T for a TRUNCATE, C for the budget marker and M for a generation marker (the install or a
 * repair). `xid` is the writer's top-level transaction id; `key` the row's primary key (parts joined by U+001F); `alt` the other keys the
 * moved check needs (a page's source and slug, a link's page ids); `old` the whole old row as jsonb (pages without search_vector, which
 * the comparison never reads); `n` the few new-row fields that prove which transaction wrote a page.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';

export const CAPTURE_IMAGES = 'engine_shadow_row_images';
export const CAPTURE_STATE = 'engine_shadow_capture_state';
export const CAPTURE_GAPS = 'engine_shadow_capture_gaps';
export const CAPTURE_TABLES: readonly string[] = [CAPTURE_GAPS, CAPTURE_IMAGES, CAPTURE_STATE];
export const CAPTURE_FUNCTION = 'gbrain_shadow_capture';
/** Captures per transaction before the 'C' marker; with the marker, the capture adds at most this plus one subtransaction to a transaction (Condition C: 64). */
export const CAPTURE_STATEMENT_BUDGET = 32;
/** Oldest server: xid8, pg_current_xact_id, pg_current_snapshot and pg_visible_in_snapshot. */
export const CAPTURE_MIN_SERVER = 130000;
/** One key with the writer hooks (writer-hooks.ts HOOKS_LOCK): an install, repair or removal of either cannot interleave with the other's. */
const HOOKS_LOCK = `pg_advisory_xact_lock(hashtext('gbrain_writer_hooks'))`;
const SEP = 'chr(31)';

export const CAPTURE_TRIGGERS = { ins: 'gbrain_shadow_capture_ins', upd: 'gbrain_shadow_capture_upd', del: 'gbrain_shadow_capture_del', trunc: 'gbrain_shadow_capture_trunc' } as const;

/** How each captured relation keys its rows. `A` stands for the row alias. */
interface RelationSpec { key: string; alt: string; old: string; n: string; join: string }
const RELATIONS: Record<string, RelationSpec> = {
  pages: { key: 'A.id::text', alt: `ARRAY[A.source_id::text || ${SEP} || A.slug::text]`, old: `to_jsonb(A) - 'search_vector'`, n: `jsonb_build_object('id', A.id, 'source_id', A.source_id, 'slug', A.slug, 'knowledge_revision', A.knowledge_revision, 'updated_at', A.updated_at)`, join: 'x.id = o.id' },
  links: { key: 'A.id::text', alt: 'ARRAY[A.from_page_id::text, A.to_page_id::text, A.origin_page_id::text]', old: 'to_jsonb(A)', n: `jsonb_build_object('id', A.id)`, join: 'x.id = o.id' },
  sources: { key: 'A.id::text', alt: 'ARRAY[]::text[]', old: 'to_jsonb(A)', n: `jsonb_build_object('id', A.id)`, join: 'x.id = o.id' },
  page_projection_jobs: { key: `A.source_incarnation::text || ${SEP} || A.slug::text`, alt: 'ARRAY[A.slug::text]', old: 'to_jsonb(A)', n: 'NULL::jsonb', join: 'x.source_incarnation = o.source_incarnation AND x.slug = o.slug' },
  fact_withdrawals: { key: 'A.source_id::text', alt: 'ARRAY[A.subject::text]', old: 'NULL::jsonb', n: 'NULL::jsonb', join: 'x.source_id = o.source_id AND x.visibility = o.visibility AND x.subject = o.subject AND x.fact_hash = o.fact_hash' },
  fact_purges: { key: 'A.source_id::text', alt: 'ARRAY[A.subject::text]', old: 'NULL::jsonb', n: 'NULL::jsonb', join: 'x.source_id = o.source_id AND x.visibility = o.visibility AND x.subject = o.subject AND x.fact_hash = o.fact_hash' },
};
export const CAPTURED_RELATIONS: readonly string[] = Object.keys(RELATIONS);

const as = (expr: string, alias: string): string => expr.replace(/\bA\./g, `${alias}.`).replace(/\(A\)/g, `(${alias})`);
const firstKey = (spec: RelationSpec): string => spec.join.split(' AND ')[0]!.split(' = ')[1]!; // o.<first key column>: NULL only on a FULL JOIN miss

function relationBranch(rel: string, spec: RelationSpec): string {
  const into = `INSERT INTO ${CAPTURE_IMAGES} (rel, op, key, alt, old, n)`;
  const oKey = firstKey(spec); const xKey = oKey.replace(/^o\./, 'x.');
  return `IF TG_TABLE_NAME = '${rel}' THEN
        IF TG_OP = 'INSERT' THEN
          ${into} SELECT '${rel}', 'I', ${as(spec.key, 'x')}, array_remove(${as(spec.alt, 'x')}, NULL), NULL, ${as(spec.n, 'x')} FROM gbrain_new x;
        ELSIF TG_OP = 'UPDATE' THEN
          ${into} SELECT '${rel}', 'U', coalesce(${as(spec.key, 'o')}, ${as(spec.key, 'x')}), array_remove(${as(spec.alt, 'o')} || ${as(spec.alt, 'x')}, NULL),
            CASE WHEN ${oKey} IS NULL THEN NULL ELSE ${as(spec.old, 'o')} END, CASE WHEN ${xKey} IS NULL THEN NULL ELSE ${as(spec.n, 'x')} END
            FROM gbrain_old o FULL JOIN gbrain_new x ON ${spec.join};
        ELSE
          ${into} SELECT '${rel}', 'D', ${as(spec.key, 'o')}, array_remove(${as(spec.alt, 'o')}, NULL), ${as(spec.old, 'o')}, NULL FROM gbrain_old o;
        END IF;
      END IF;`;
}

export const CAPTURE_TABLES_SQL = `
CREATE UNLOGGED TABLE IF NOT EXISTS ${CAPTURE_IMAGES} (
  seq BIGINT GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  rel TEXT NOT NULL,
  op TEXT NOT NULL,
  key TEXT NOT NULL,
  alt TEXT[] NOT NULL DEFAULT '{}',
  old JSONB,
  n JSONB
);
CREATE INDEX IF NOT EXISTS idx_${CAPTURE_IMAGES}_xid ON ${CAPTURE_IMAGES} (xid);
CREATE INDEX IF NOT EXISTS idx_${CAPTURE_IMAGES}_key ON ${CAPTURE_IMAGES} (rel, key);
CREATE INDEX IF NOT EXISTS idx_${CAPTURE_IMAGES}_alt ON ${CAPTURE_IMAGES} USING gin (alt);
CREATE TABLE IF NOT EXISTS ${CAPTURE_STATE} (
  one BOOLEAN PRIMARY KEY DEFAULT true CHECK (one),
  generation xid8 NOT NULL,
  floor_xid xid8
);
CREATE TABLE IF NOT EXISTS ${CAPTURE_GAPS} (
  id BIGINT GENERATED ALWAYS AS IDENTITY,
  xid xid8 NOT NULL DEFAULT pg_current_xact_id(),
  at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  code TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_${CAPTURE_GAPS}_xid ON ${CAPTURE_GAPS} (xid);
${CAPTURE_TABLES.map((t) => `COMMENT ON TABLE ${t} IS 'GBRAIN:RLS_EXEMPT reason=shadow write capture, exists only while a shadow runs; RLS is enabled when the role can';`).join('\n')}
DO $rls$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles pr WHERE pg_has_role(current_user, pr.oid, 'USAGE') AND (pr.rolbypassrls OR pr.rolsuper)) THEN
    ALTER TABLE ${CAPTURE_IMAGES} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CAPTURE_STATE} ENABLE ROW LEVEL SECURITY;
    ALTER TABLE ${CAPTURE_GAPS} ENABLE ROW LEVEL SECURITY;
  END IF;
END $rls$;`;

export const CAPTURE_FUNCTION_SQL = `
CREATE OR REPLACE FUNCTION ${CAPTURE_FUNCTION}() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $fn$
DECLARE
  me text;
  cur text;
  n integer := 0;
BEGIN
  -- A statement that changed no row adds nothing and takes no subtransaction.
  IF TG_OP = 'INSERT' THEN IF NOT EXISTS (SELECT 1 FROM gbrain_new) THEN RETURN NULL; END IF;
  ELSIF TG_OP IN ('UPDATE', 'DELETE') THEN IF NOT EXISTS (SELECT 1 FROM gbrain_old) THEN RETURN NULL; END IF;
  END IF;
  me := pg_current_xact_id()::text;
  cur := coalesce(current_setting('gbrain.shadow_capture_n', true), '');
  IF split_part(cur, ':', 1) = me THEN n := split_part(cur, ':', 2)::integer; END IF;
  IF n > ${CAPTURE_STATEMENT_BUDGET} THEN RETURN NULL; END IF;
  -- Counted outside the block below, transaction-local: a savepoint the writer rolls back takes the count back with its subtransactions.
  PERFORM set_config('gbrain.shadow_capture_n', me || ':' || (n + 1), true);
  BEGIN
    IF n = ${CAPTURE_STATEMENT_BUDGET} THEN
      INSERT INTO ${CAPTURE_IMAGES} (rel, op, key) VALUES (TG_TABLE_NAME, 'C', '');
    ELSIF TG_OP = 'TRUNCATE' THEN
      INSERT INTO ${CAPTURE_IMAGES} (rel, op, key) VALUES (TG_TABLE_NAME, 'T', '');
    ELSE
      ${Object.entries(RELATIONS).map(([rel, spec]) => relationBranch(rel, spec)).join('\n      ')}
    END IF;
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      INSERT INTO ${CAPTURE_GAPS} (code) VALUES (SQLSTATE);
    EXCEPTION WHEN OTHERS THEN
      RAISE WARNING '${CAPTURE_FUNCTION}: could not capture a write or record a gap (%)', SQLSTATE;
    END;
  END;
  RETURN NULL;
END
$fn$;`;

/** The relations a before picture can be read from (capturedFrom); the fact tables keep no old rows (their images only say a fact changed). */
const PICTURED: readonly string[] = ['pages', 'links', 'sources', 'page_projection_jobs'];

/**
 * The FROM item that reads relation `rel` as it was just before transaction `xid` changed it: the rows that transaction did not touch, as they are now, and
 * for each row it touched the old row its first image holds (a row it inserted is left out). Read in a snapshot that sees `xid` committed. Undefined for a
 * relation the capture keeps no old rows of. `xid` is a decimal transaction id (xid8), checked here; nothing else is interpolated.
 */
export function capturedFrom(xid: string): (rel: string) => string | undefined {
  if (!/^\d+$/.test(xid)) throw Object.assign(new Error(`capture: bad transaction id ${JSON.stringify(xid)}`), { code: 'capture_bad_xid' });
  return (rel) => {
    const spec = RELATIONS[rel];
    if (!spec || !PICTURED.includes(rel)) return undefined;
    const images = `${CAPTURE_IMAGES} i WHERE i.xid = '${xid}'::xid8 AND i.rel = '${rel}' AND i.op IN ('I', 'U', 'D')`;
    return `(SELECT r.* FROM ${quoted(rel)} r WHERE NOT EXISTS (SELECT 1 FROM ${images} AND i.key = ${as(spec.key, 'r')})
      UNION ALL SELECT p.* FROM (SELECT DISTINCT ON (i.key) i.old FROM ${images} ORDER BY i.key, i.seq) f, LATERAL jsonb_populate_record(NULL::${quoted(rel)}, f.old) p WHERE f.old IS NOT NULL)`;
  };
}

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
function quoted(name: string): string {
  if (!IDENTIFIER.test(name)) throw Object.assign(new Error(`capture hooks: unexpected table name ${JSON.stringify(name)}`), { code: 'capture_bad_name' });
  return `"${name}"`;
}

const createTriggers = (rel: string): string[] => [
  `CREATE TRIGGER ${CAPTURE_TRIGGERS.ins} AFTER INSERT ON ${quoted(rel)} REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
  `CREATE TRIGGER ${CAPTURE_TRIGGERS.upd} AFTER UPDATE ON ${quoted(rel)} REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
  `CREATE TRIGGER ${CAPTURE_TRIGGERS.del} AFTER DELETE ON ${quoted(rel)} REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
  `CREATE TRIGGER ${CAPTURE_TRIGGERS.trunc} AFTER TRUNCATE ON ${quoted(rel)} FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
  // ALWAYS: a session in replica mode (session_replication_role) is captured too.
  ...Object.values(CAPTURE_TRIGGERS).map((t) => `ALTER TABLE ${quoted(rel)} ENABLE ALWAYS TRIGGER ${t}`),
];
const dropTriggers = (rel: string): string[] => Object.values(CAPTURE_TRIGGERS).map((t) => `DROP TRIGGER IF EXISTS ${t} ON ${quoted(rel)}`);

/** The captured relations this schema has. */
const PRESENT_SQL = `SELECT r AS name FROM unnest($1::text[]) AS r WHERE to_regclass(format('%I.%I', current_schema(), r)) IS NOT NULL ORDER BY 1`;
/** Per relation, how many of the four capture triggers are there, enabled ALWAYS and calling the capture function. */
const WORKING_SQL = `SELECT c.relname::text AS name, count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[]) AND t.tgenabled = 'A' AND NOT t.tgisinternal AND p.proname = '${CAPTURE_FUNCTION}'
  GROUP BY 1`;

export function captureManifestPath(dir: string): string { return join(dir, 'capture-hooks.json'); }
export interface CaptureManifest { version: 1; state: 'installing' | 'installed' | 'removing'; at: string; relations: string[] }
export function readCaptureManifest(dir: string): CaptureManifest | null {
  // silent-read-ok: a missing or torn manifest only means no install was recorded; removal reads the catalog itself.
  try { const m = JSON.parse(readFileSync(captureManifestPath(dir), 'utf8')) as CaptureManifest; return m?.version === 1 ? m : null; } catch { return null; }
}
function writeManifest(dir: string, m: CaptureManifest): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = captureManifestPath(dir);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(m) + '\n', { mode: 0o600 });
  renameSync(tmp, path);
}

async function presentRelations(engine: BrainEngine): Promise<string[]> {
  return (await engine.executeRaw<{ name: string }>(PRESENT_SQL, [[...CAPTURED_RELATIONS]])).map((r) => r.name);
}

/** Whether every present captured relation has all four working capture triggers. */
export async function captureIntact(engine: BrainEngine): Promise<boolean> {
  const present = await presentRelations(engine);
  const working = new Map((await engine.executeRaw<{ name: string; n: number }>(WORKING_SQL, [Object.values(CAPTURE_TRIGGERS)])).map((r) => [r.name, Number(r.n)]));
  return present.length > 0 && present.every((r) => working.get(r) === 4);
}

/** A new generation, in the caller's transaction: a sample whose window began before it is not compared (the capture may have been off). */
const NEW_GENERATION = [
  `INSERT INTO ${CAPTURE_STATE} (one, generation, floor_xid) VALUES (true, pg_current_xact_id(), NULL) ON CONFLICT (one) DO UPDATE SET generation = EXCLUDED.generation`,
  `INSERT INTO ${CAPTURE_IMAGES} (rel, op, key) VALUES ('', 'M', '')`,
];

export class CaptureUnavailable extends Error {
  code = 'capture_unavailable';
  constructor(why: string) { super(`write capture: ${why}`); }
}

/**
 * Installs the capture: tables, function and triggers in one transaction with a short lock timeout, under the hooks lock. A failure
 * (a role that may not create a trigger or a table, a busy table, an old server) rolls everything back and throws: nothing is left.
 */
export async function installCaptureHooks(engine: BrainEngine, dir: string, o: { now?: () => Date } = {}): Promise<string[]> {
  const [{ v }] = await engine.executeRaw<{ v: string }>(`SELECT current_setting('server_version_num') AS v`) as [{ v: string }];
  if (Number(v) < CAPTURE_MIN_SERVER) throw new CaptureUnavailable(`server ${v} is older than PostgreSQL 13`);
  const relations = await presentRelations(engine);
  if (!relations.includes('pages')) throw new CaptureUnavailable('no pages table');
  const prior = readCaptureManifest(dir);
  writeManifest(dir, { version: 1, state: 'installing', at: (o.now?.() ?? new Date()).toISOString(), relations });
  let committed = false;
  try {
    await engine.transaction(async (tx) => {
      await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
      await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
      await tx.executeRaw(CAPTURE_TABLES_SQL);
      await tx.executeRaw(CAPTURE_FUNCTION_SQL);
      for (const rel of relations) for (const sql of [...dropTriggers(rel), ...createTriggers(rel)]) await tx.executeRaw(sql);
      for (const sql of NEW_GENERATION) await tx.executeRaw(sql);
    });
    committed = true;
  } finally {
    if (!committed) { if (prior) writeManifest(dir, prior); else rmSync(captureManifestPath(dir), { force: true }); }
  }
  writeManifest(dir, { version: 1, state: 'installed', at: (o.now?.() ?? new Date()).toISOString(), relations });
  return relations;
}

/** Drops the triggers (whatever the manifest says), the function and the three tables, then the manifest. Idempotent. */
export async function removeCaptureHooks(engine: BrainEngine, dir: string): Promise<number> {
  const prior = readCaptureManifest(dir);
  if (existsSync(captureManifestPath(dir))) writeManifest(dir, { version: 1, state: 'removing', at: new Date().toISOString(), relations: prior?.relations ?? [] });
  const removed = await engine.transaction(async (tx) => {
    await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
    await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
    const relations = (await tx.executeRaw<{ name: string }>(PRESENT_SQL, [[...CAPTURED_RELATIONS]])).map((r) => r.name);
    const [{ n }] = await tx.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
      WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[])`, [Object.values(CAPTURE_TRIGGERS)]) as [{ n: number }];
    for (const rel of relations) for (const sql of dropTriggers(rel)) await tx.executeRaw(sql);
    await tx.executeRaw(`DROP FUNCTION IF EXISTS ${CAPTURE_FUNCTION}()`);
    for (const t of CAPTURE_TABLES) await tx.executeRaw(`DROP TABLE IF EXISTS ${quoted(t)}`);
    return Number(n);
  });
  rmSync(captureManifestPath(dir), { force: true });
  return removed;
}

/**
 * Full reconcile pass, capture on: puts back any capture trigger that is missing or does not fire for every write, in one transaction
 * that also starts a new generation, so no sample whose window crossed the repair is compared. Acts only while the manifest says `installed`.
 */
export async function ensureCaptureHooks(engine: BrainEngine, dir: string): Promise<boolean> {
  if (readCaptureManifest(dir)?.state !== 'installed') return false;
  if (await captureIntact(engine)) return false;
  return engine.transaction(async (tx) => {
    await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
    await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
    if (readCaptureManifest(dir)?.state !== 'installed') return false;
    const relations = (await tx.executeRaw<{ name: string }>(PRESENT_SQL, [[...CAPTURED_RELATIONS]])).map((r) => r.name);
    await tx.executeRaw(CAPTURE_TABLES_SQL);
    await tx.executeRaw(CAPTURE_FUNCTION_SQL);
    for (const rel of relations) for (const sql of [...dropTriggers(rel), ...createTriggers(rel)]) await tx.executeRaw(sql);
    for (const sql of NEW_GENERATION) await tx.executeRaw(sql);
    return true;
  });
}
