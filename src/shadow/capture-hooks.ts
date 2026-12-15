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
 * each capture insert runs in a plpgsql EXCEPTION block and takes its side table's lock with NOWAIT (a held lock is 55P03 at once, and a
 * function-scoped lock_timeout of 50 ms bounds any other wait), and an error becomes a row in engine_shadow_capture_gaps (or a WARNING when that
 * fails too). The side tables have row-level security on with an insert-only policy: writers record, only the owner reads. A block that writes takes a subtransaction, so the function counts its captures per transaction (`gbrain.shadow_capture_n`,
 * a transaction-local setting that a rolled-back savepoint takes back) and stops after CAPTURE_STATEMENT_BUDGET of them: the next one
 * writes a 'C' marker (the transaction is not comparable) and later ones write nothing. The writer's own subtransactions are its own.
 *
 * The function's search_path is the brain's schema (current_schema() at install), so a brain outside `public` captures into its own side
 * tables. A table that only shares a capture table's name (its comment does not start with CAPTURE_COMMENT) is never adopted or dropped:
 * the install refuses (capture_unavailable) and `stop` leaves it. A purge removes the purged pages' images (scrubCapturedPages) and writes a
 * 'purged' gap. After a crash empties the UNLOGGED image table, the reader starts a new generation (renewCaptureMarker).
 *
 * Image rows: `op` is I/U/D for row changes, T for a TRUNCATE, C for the budget marker and M for a generation marker (the install or a
 * repair). `xid` is the writer's top-level transaction id; `key` the row's primary key (parts joined by U+001F); `alt` the other keys the
 * moved check needs (a page's source and slug, a link's page ids); `old` the whole old row as jsonb (pages without search_vector, which
 * the comparison never reads); `n` the few new-row fields that prove which transaction wrote a page.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { CAPTURE_COMMENT, CAPTURE_GAPS, CAPTURE_IMAGES } from '../core/persistence/capture-scrub.ts';
import { takeLifecycleLock } from './lifecycle-lock.ts';

export { CAPTURE_GAPS, CAPTURE_IMAGES, scrubCapturedPages } from '../core/persistence/capture-scrub.ts';
export const CAPTURE_STATE = 'engine_shadow_capture_state';
export const CAPTURE_TABLES: readonly string[] = [CAPTURE_GAPS, CAPTURE_IMAGES, CAPTURE_STATE];
/** Bumped (nextval, never rolled back) by a capture that could record neither an image nor a gap: the reader then breaks every window across the bump (pg-capture.ts windowBroken). */
export const CAPTURE_LOST = 'engine_shadow_capture_lost';
const CAPTURE_OBJECTS: readonly string[] = [...CAPTURE_TABLES, CAPTURE_LOST];
export const CAPTURE_FUNCTION = 'gbrain_shadow_capture';
/** The insert-only policy on the image and gap tables: any role with INSERT may record a capture there, and no role but the owner (or one that bypasses row-level security) reads a row back. */
export const CAPTURE_POLICY = 'gbrain_shadow_capture_insert';
/** The capture's own tables carry this comment (CAPTURE_TABLES_SQL): a table of the same name without it is not the capture's, and is never adopted or dropped. */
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

/** Lock order aligned with persistence consumer probes (page_projection_jobs -> sources -> pages) and FK hierarchy (sources -> pages -> links). */
const RELATION_LOCK_ORDER: readonly string[] = ['page_projection_jobs', 'sources', 'pages', 'links', 'fact_withdrawals', 'fact_purges'];
const CAPTURE_DEADLOCK_ATTEMPTS = 4;
/** Must exceed lifecycle-lock UNREADABLE_GRACE_MS (10s) so a torn lock file ages out and is reaped before timing out. */
const MANIFEST_LOCK_TIMEOUT_MS = 15_000;

function relationLockRank(rel: string): number {
  const idx = RELATION_LOCK_ORDER.indexOf(rel);
  return idx === -1 ? RELATION_LOCK_ORDER.length : idx;
}

function sortByRelationLockOrder<T>(items: readonly T[], relOf: (item: T) => string, secondaryOf?: (item: T) => string): T[] {
  return [...items].sort((a, b) =>
    relationLockRank(relOf(a)) - relationLockRank(relOf(b))
    || relOf(a).localeCompare(relOf(b))
    || (secondaryOf ? secondaryOf(a).localeCompare(secondaryOf(b)) : 0));
}

function isDeadlockError(error: unknown): boolean {
  return (error as { code?: unknown })?.code === '40P01';
}

async function retryCaptureOnDeadlock<T>(run: () => Promise<T>, attempt = 1): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (!isDeadlockError(error) || attempt >= CAPTURE_DEADLOCK_ATTEMPTS) throw error;
    await new Promise((r) => setTimeout(r, 25 * attempt + Math.floor(Math.random() * 25)));
    return retryCaptureOnDeadlock(run, attempt + 1);
  }
}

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
CREATE SEQUENCE IF NOT EXISTS ${CAPTURE_LOST};
GRANT USAGE ON SEQUENCE ${CAPTURE_LOST} TO PUBLIC;
COMMENT ON SEQUENCE ${CAPTURE_LOST} IS '${CAPTURE_COMMENT}, exists only while a shadow runs';
${CAPTURE_TABLES.map((t) => `COMMENT ON TABLE ${t} IS '${CAPTURE_COMMENT}, exists only while a shadow runs; row-level security is always on, with an insert-only policy for writers';`).join('\n')}
DO $rls$ BEGIN
${CAPTURE_TABLES.map((t) => `  IF NOT (SELECT relrowsecurity FROM pg_class WHERE oid = to_regclass('${t}')) THEN ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY; END IF;`).join('\n')}
${[CAPTURE_IMAGES, CAPTURE_GAPS].map((t) => `  IF NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid = to_regclass('${t}') AND polname = '${CAPTURE_POLICY}') THEN
    CREATE POLICY ${CAPTURE_POLICY} ON ${t} FOR INSERT TO PUBLIC WITH CHECK (true);
  END IF;`).join('\n')}
END $rls$;`;

/**
 * The capture function, created in the brain's schema (the installer's current_schema()) with that schema fixed as its search path: its unqualified side
 * tables are the ones installed beside the captured relations, whatever the writer's own search path says.
 */
const captureFunctionSql = (schema: string): string => `
CREATE OR REPLACE FUNCTION ${CAPTURE_FUNCTION}() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, ${quotedSchema(schema)}, pg_temp SET lock_timeout = '50ms' AS $fn$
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
    -- NOWAIT: a lock someone else holds on the side table is 55P03 at once (a gap), never a wait that a statement_timeout turns into a failed save.
    LOCK TABLE ${CAPTURE_IMAGES} IN ROW EXCLUSIVE MODE NOWAIT;
    IF n = ${CAPTURE_STATEMENT_BUDGET} THEN
      INSERT INTO ${CAPTURE_IMAGES} (rel, op, key) VALUES (TG_TABLE_NAME, 'C', '');
    ELSIF TG_OP = 'TRUNCATE' THEN
      INSERT INTO ${CAPTURE_IMAGES} (rel, op, key) VALUES (TG_TABLE_NAME, 'T', '');
    ELSE
      ${Object.entries(RELATIONS).map(([rel, spec]) => relationBranch(rel, spec)).join('\n      ')}
    END IF;
  EXCEPTION WHEN OTHERS THEN
    BEGIN
      LOCK TABLE ${CAPTURE_GAPS} IN ROW EXCLUSIVE MODE NOWAIT;
      INSERT INTO ${CAPTURE_GAPS} (code) VALUES (SQLSTATE);
    EXCEPTION WHEN OTHERS THEN
      BEGIN PERFORM nextval('${CAPTURE_LOST}'); EXCEPTION WHEN OTHERS THEN NULL; END; -- not rolled back with the write: the reader sees the loss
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
/** A schema name as a quoted identifier (any name the server has: quotes doubled). */
const quotedSchema = (schema: string): string => `"${schema.replace(/"/g, '""')}"`;
const schemaOf = async (engine: Pick<BrainEngine, 'executeRaw'>): Promise<string> => {
  const [row] = await engine.executeRaw<{ s: string | null }>(`SELECT current_schema() AS s`);
  if (!row?.s) throw new CaptureUnavailable('no current schema');
  return row.s;
};
const serverVersionNum = async (engine: Pick<BrainEngine, 'executeRaw'>): Promise<number> => {
  const [row] = await engine.executeRaw<{ v?: string }>(`SELECT current_setting('server_version_num') AS v`);
  return Number(row?.v);
};
/** The capture tables in the brain's schema (current_schema(), never another schema on the search path) that are not the capture's own (no CAPTURE_COMMENT). */
const foreignTables = async (engine: Pick<BrainEngine, 'executeRaw'>): Promise<string[]> =>
  (await engine.executeRaw<{ t: string }>(`SELECT t FROM unnest($1::text[]) t WHERE to_regclass(format('%I.%I', current_schema(), t)) IS NOT NULL
    AND coalesce(obj_description(to_regclass(format('%I.%I', current_schema(), t)), 'pg_class'), '') NOT LIKE $2 || '%'`, [[...CAPTURE_OBJECTS], CAPTURE_COMMENT])).map((r) => r.t);
function quoted(name: string): string {
  if (!IDENTIFIER.test(name)) throw Object.assign(new Error(`capture hooks: unexpected table name ${JSON.stringify(name)}`), { code: 'capture_bad_name' });
  return `"${name}"`;
}

const createTriggers = (rel: string, replace = false): string[] => {
  const verb = replace ? 'CREATE OR REPLACE TRIGGER' : 'CREATE TRIGGER';
  return [
    `${verb} ${CAPTURE_TRIGGERS.ins} AFTER INSERT ON ${quoted(rel)} REFERENCING NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
    `${verb} ${CAPTURE_TRIGGERS.upd} AFTER UPDATE ON ${quoted(rel)} REFERENCING OLD TABLE AS gbrain_old NEW TABLE AS gbrain_new FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
    `${verb} ${CAPTURE_TRIGGERS.del} AFTER DELETE ON ${quoted(rel)} REFERENCING OLD TABLE AS gbrain_old FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
    `${verb} ${CAPTURE_TRIGGERS.trunc} AFTER TRUNCATE ON ${quoted(rel)} FOR EACH STATEMENT EXECUTE FUNCTION ${CAPTURE_FUNCTION}()`,
    // ALWAYS: a session in replica mode (session_replication_role) is captured too.
    ...Object.values(CAPTURE_TRIGGERS).map((t) => `ALTER TABLE ${quoted(rel)} ENABLE ALWAYS TRIGGER ${t}`),
  ];
};
const dropTriggers = (rel: string): string[] => Object.values(CAPTURE_TRIGGERS).map((t) => `DROP TRIGGER IF EXISTS ${t} ON ${quoted(rel)}`);

/** The capture's own function in the brain's schema: its name, no arguments, and the capture's body (only it counts captures in gbrain.shadow_capture_n). */
const OUR_FUNCTION_SQL = `SELECT p.oid FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
  WHERE pn.nspname = current_schema() AND p.proname = '${CAPTURE_FUNCTION}' AND p.pronargs = 0 AND p.prosrc LIKE '%gbrain.shadow_capture_n%'`;
/** The capture triggers in the brain's schema that call the capture's own function. */
const OUR_TRIGGERS_SQL = `SELECT c.relname::text AS rel, t.tgname::text AS name FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
  WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal AND t.tgfoid IN (${OUR_FUNCTION_SQL})`;
/** How many triggers and functions here carry a capture name and are not the capture's (an application's own): install refuses, and removal leaves them. */
const foreignNamed = async (engine: Pick<BrainEngine, 'executeRaw'>): Promise<number> => Number((await engine.executeRaw<{ n: number }>(`SELECT
  (SELECT count(*)::int FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
    WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[]) AND NOT t.tgisinternal AND t.tgfoid NOT IN (${OUR_FUNCTION_SQL}))
  + (SELECT count(*)::int FROM pg_proc p JOIN pg_namespace pn ON pn.oid = p.pronamespace
    WHERE pn.nspname = current_schema() AND p.proname = '${CAPTURE_FUNCTION}' AND p.pronargs = 0 AND p.oid NOT IN (${OUR_FUNCTION_SQL})) AS n`, [Object.values(CAPTURE_TRIGGERS)]))[0]?.n ?? 0);

/** The captured relations this schema has. */
const PRESENT_SQL = `SELECT r AS name FROM unnest($1::text[]) AS r WHERE to_regclass(format('%I.%I', current_schema(), r)) IS NOT NULL ORDER BY 1`;
/** Per relation, how many of the four capture triggers are there, enabled ALWAYS and calling the capture function. */
const WORKING_SQL = `SELECT c.relname::text AS name, count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
  JOIN pg_proc p ON p.oid = t.tgfoid
  WHERE ns.nspname = current_schema() AND t.tgname = ANY($1::text[]) AND t.tgenabled = 'A' AND NOT t.tgisinternal AND p.proname = '${CAPTURE_FUNCTION}'
  GROUP BY 1`;

export function captureManifestPath(dir: string): string { return join(dir, 'capture-hooks.json'); }
export interface SettledCaptureManifest { version: 1; state: 'installed'; at: string; relations: string[]; attempt?: string }
export interface CaptureManifest {
  version: 1;
  state: 'installing' | 'installed' | 'removing';
  at: string;
  relations: string[];
  attempt?: string;
  /** Last settled installed manifest carried across transient transitions so failed superseding calls never restore a dead transient token. */
  prior?: SettledCaptureManifest;
}
export function readCaptureManifest(dir: string): CaptureManifest | null {
  // silent-read-ok: a missing or torn manifest only means no install was recorded; removal reads the catalog itself.
  try { const m = JSON.parse(readFileSync(captureManifestPath(dir), 'utf8')) as CaptureManifest; return m?.version === 1 ? m : null; } catch { return null; }
}
function settledInstalled(m: CaptureManifest | null): SettledCaptureManifest | null {
  if (!m) return null;
  if (m.state === 'installed' && typeof m.at === 'string' && Array.isArray(m.relations)) {
    return {
      version: 1,
      state: 'installed',
      at: m.at,
      relations: [...m.relations],
      ...(m.attempt !== undefined ? { attempt: m.attempt } : {}),
    };
  }
  const p = m.prior;
  if (p?.version === 1 && p.state === 'installed' && typeof p.at === 'string' && Array.isArray(p.relations)) {
    return {
      version: 1,
      state: 'installed',
      at: p.at,
      relations: [...p.relations],
      ...(p.attempt !== undefined ? { attempt: p.attempt } : {}),
    };
  }
  return null;
}
function writeManifestUnlocked(dir: string, m: CaptureManifest, opts: { createDir?: boolean } = {}): void {
  if (opts.createDir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = captureManifestPath(dir);
  const tmp = `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(m) + '\n', { mode: 0o600 });
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}
interface ManifestLock { release(): void }
function tryTakeManifestLock(target: string, createDir: boolean): ReturnType<typeof takeLifecycleLock> | 'missing' {
  try {
    return takeLifecycleLock(target, 'capture-manifest', new Date(), undefined, { createDir });
  } catch (err) {
    if (!createDir && (err as NodeJS.ErrnoException)?.code === 'ENOENT') return 'missing';
    throw err;
  }
}
async function acquireManifestLock(dir: string, opts: { createDir: true; timeoutMs?: number }): Promise<ManifestLock>;
async function acquireManifestLock(dir: string, opts?: { createDir?: false; timeoutMs?: number }): Promise<ManifestLock | null>;
async function acquireManifestLock(dir: string, opts: { createDir?: boolean; timeoutMs?: number } = {}): Promise<ManifestLock | null> {
  const createDir = opts.createDir === true;
  if (createDir) mkdirSync(dir, { recursive: true, mode: 0o700 });
  else if (!existsSync(dir)) return null;
  const target = captureManifestPath(dir);
  const timeoutMs = opts.timeoutMs ?? MANIFEST_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const lock = tryTakeManifestLock(target, createDir);
    if (lock === 'missing') return null;
    if (lock.ok) {
      if (!createDir && !existsSync(dir)) {
        lock.release();
        return null;
      }
      return { release: lock.release };
    }
    if (Date.now() >= deadline) throw new CaptureUnavailable('capture manifest lock busy');
    const remaining = deadline - Date.now();
    const waitMs = Math.min(Math.max(1, remaining), 15 + Math.floor(Math.random() * 25));
    await new Promise((r) => setTimeout(r, waitMs));
  }
}
function assertManifestOwnership(dir: string, expectedState: CaptureManifest['state'], attempt: string, message: string): void {
  const cur = readCaptureManifest(dir);
  if (cur?.state !== expectedState || cur.attempt !== attempt) throw new CaptureUnavailable(message);
}
function assertRemovalOwnership(dir: string, wroteManifest: boolean, attempt: string): void {
  if (wroteManifest) assertManifestOwnership(dir, 'removing', attempt, 'capture removal superseded');
  else if (existsSync(captureManifestPath(dir))) throw new CaptureUnavailable('capture removal superseded');
}
function restoreOwnedManifestUnlocked(
  dir: string,
  expectedState: CaptureManifest['state'],
  attempt: string,
  prior: SettledCaptureManifest | null,
): void {
  const cur = readCaptureManifest(dir);
  if (cur?.state !== expectedState || cur.attempt !== attempt) return;
  if (prior) writeManifestUnlocked(dir, prior, { createDir: false });
  else rmSync(captureManifestPath(dir), { force: true });
}
function handoffAttemptLock(
  attemptLock: { current: ManifestLock | null },
  commitLock: { current: ManifestLock | null },
  err: unknown,
): void {
  if (!attemptLock.current) return;
  if (isDeadlockError(err)) attemptLock.current.release();
  else commitLock.current = attemptLock.current;
  attemptLock.current = null;
}
function recordPrimaryError(holder: { current: unknown }, err: unknown): void {
  holder.current = err;
}
function recordCleanupError(primary: unknown, cleanup: unknown): void {
  if (primary && typeof primary === 'object') {
    (primary as { cleanupError?: unknown }).cleanupError = cleanup;
  }
}
async function restoreOwnedManifestBestEffort(
  dir: string,
  expectedState: CaptureManifest['state'],
  attempt: string,
  prior: SettledCaptureManifest | null,
  primaryError: unknown,
  timeoutMs?: number,
): Promise<void> {
  try {
    const pre = readCaptureManifest(dir);
    if (pre?.state !== expectedState || pre.attempt !== attempt) return;
    const lock = await acquireManifestLock(dir, { createDir: false, timeoutMs });
    if (!lock) return;
    try {
      restoreOwnedManifestUnlocked(dir, expectedState, attempt, prior);
    } finally {
      lock.release();
    }
  } catch (cleanupErr) {
    recordCleanupError(primaryError, cleanupErr);
  }
}

async function presentRelations(engine: BrainEngine): Promise<string[]> {
  return (await engine.executeRaw<{ name: string }>(PRESENT_SQL, [[...CAPTURED_RELATIONS]])).map((r) => r.name);
}

/** Whether every present captured relation has all four working capture triggers. */
async function triggersIntact(engine: BrainEngine): Promise<boolean> {
  const present = await presentRelations(engine);
  const working = new Map((await engine.executeRaw<{ name: string; n: number }>(WORKING_SQL, [Object.values(CAPTURE_TRIGGERS)])).map((r) => [r.name, Number(r.n)]));
  return present.length > 0 && present.every((r) => working.get(r) === 4);
}
/** Whether the current generation's marker row is there. A server crash empties the UNLOGGED image table, marker included, while the logged state row keeps the generation. */
export const CAPTURE_MARKED_SQL = `EXISTS (SELECT 1 FROM ${CAPTURE_STATE} s JOIN ${CAPTURE_IMAGES} i ON i.op = 'M' AND i.xid = s.generation)`;
async function marked(engine: BrainEngine): Promise<boolean> {
  try {
    const [r] = await engine.executeRaw<{ ok: boolean }>(`SELECT ${CAPTURE_MARKED_SQL} AS ok`);
    return r?.ok === true;
  } catch (err) { // silent-read-ok: no capture tables reads as not marked, so a repair runs
    rethrowCapabilityRefusal(err);
    return false;
  }
}
/** Whether the capture is whole: every trigger working, and the current generation's marker there. */
export async function captureIntact(engine: BrainEngine): Promise<boolean> {
  return (await triggersIntact(engine)) && (await marked(engine));
}
const tablesPresent = async (engine: BrainEngine): Promise<boolean> =>
  Number((await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM unnest($1::text[]) t WHERE to_regclass(format('%I.%I', current_schema(), t)) IS NOT NULL`, [[...CAPTURE_OBJECTS]]))[0]?.n) === CAPTURE_OBJECTS.length;

/**
 * The login roles (and the roles a non-superuser login can SET ROLE to) that can change a captured relation but cannot record a capture gap: a save of
 * theirs whose capture fails leaves only a WARNING, so no window they may have written in can be compared (`capture_uncovered`). A role is a writer of a
 * relation when it may TRUNCATE it, or may insert, update or delete in it (a column privilege counts) with row-level security letting it in (not enabled,
 * the role bypasses it, owns the table and it is not forced, or a policy applies to it or to PUBLIC). It is covered when it may insert into the gap table
 * and row-level security lets it in there. `$rels` is the parameter holding the captured relation names.
 */
export const captureUncoveredSql = (rels: string): string => `(SELECT count(*)::int FROM pg_roles r
  WHERE (r.rolcanlogin OR EXISTS (SELECT 1 FROM pg_roles l WHERE l.rolcanlogin AND NOT l.rolsuper
      AND CASE WHEN current_setting('server_version_num')::int >= 160000 THEN pg_has_role(l.oid, r.oid, 'SET') ELSE pg_has_role(l.oid, r.oid, 'MEMBER') END))
    AND EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace WHERE ns.nspname = current_schema() AND c.relname::text = ANY(${rels})
      AND (has_table_privilege(r.oid, c.oid, 'TRUNCATE')
        OR ((has_table_privilege(r.oid, c.oid, 'INSERT, UPDATE, DELETE') OR has_any_column_privilege(r.oid, c.oid, 'INSERT') OR has_any_column_privilege(r.oid, c.oid, 'UPDATE'))
          AND ${rlsRoute('c')})))
    AND NOT EXISTS (SELECT 1 FROM pg_class g JOIN pg_namespace gn ON gn.oid = g.relnamespace WHERE gn.nspname = current_schema() AND g.relname = '${CAPTURE_GAPS}'
      AND has_table_privilege(r.oid, g.oid, 'INSERT') AND ${rlsRoute('g')}))`;
const rlsRoute = (c: string): string => `(NOT ${c}.relrowsecurity OR r.rolsuper OR r.rolbypassrls OR (pg_has_role(r.oid, ${c}.relowner, 'USAGE') AND NOT ${c}.relforcerowsecurity)
    OR EXISTS (SELECT 1 FROM pg_policy p WHERE p.polrelid = ${c}.oid AND (0 = ANY(p.polroles) OR EXISTS (SELECT 1 FROM unnest(p.polroles) pr WHERE pr <> 0 AND pg_has_role(r.oid, pr, 'USAGE')))))`;

/** A new generation, in the caller's transaction: a sample whose window began before it is not compared (the capture may have been off). */
const NEW_GENERATION = [
  `INSERT INTO ${CAPTURE_STATE} (one, generation, floor_xid) VALUES (true, pg_current_xact_id(), NULL) ON CONFLICT (one) DO UPDATE SET generation = EXCLUDED.generation`,
  `INSERT INTO ${CAPTURE_IMAGES} (rel, op, key) VALUES ('', 'M', '')`,
];

export class CaptureUnavailable extends Error {
  code = 'capture_unavailable';
  constructor(why: string) { super(`write capture: ${why}`); }
}

/** Roles a hosted Postgres (Supabase) grants every new table and sequence in `public` to by default privileges; `service_role` bypasses row-level security. */
const HOSTED_ROLES = ['anon', 'authenticated', 'service_role'];
/**
 * Takes back what default privileges gave PUBLIC and the hosted roles on the capture's tables and sequences (a forged image, gap or state row, a read of a page
 * body, a setval that hides a loss): PUBLIC keeps only nextval on the lost sequence, which can only break windows. A role that keeps a right (a member of the
 * owner, a grant by another grantor) refuses the install, and nothing is left (lane-owner ruling EMBER-pgcapture-10801:0829-PST).
 */
async function closeCaptureTables(tx: BrainEngine): Promise<void> {
  const roles = (await tx.executeRaw<{ r: string }>(`SELECT rolname::text AS r FROM pg_roles WHERE rolname = ANY($1::text[])`, [HOSTED_ROLES])).map((x) => x.r);
  const from = ['PUBLIC', ...roles.map(quoted)].join(', ');
  const ids = `pg_get_serial_sequence('${CAPTURE_IMAGES}', 'seq'), pg_get_serial_sequence('${CAPTURE_GAPS}', 'id')`;
  await tx.executeRaw(`DO $rv$ BEGIN EXECUTE format('REVOKE ALL ON TABLE ${CAPTURE_TABLES.join(', ')} FROM ${from}; REVOKE ALL ON SEQUENCE %s, %s FROM ${from}; REVOKE SELECT, UPDATE ON SEQUENCE ${CAPTURE_LOST} FROM ${from}', ${ids}); END $rv$`);
  const [row] = await tx.executeRaw<{ open: string | null }>(`SELECT string_agg(r, ', ') AS open FROM unnest($1::text[]) r WHERE EXISTS (SELECT 1 FROM unnest($2::text[]) t WHERE has_table_privilege(r, t, 'SELECT, INSERT, UPDATE, DELETE, TRUNCATE'))
    OR has_sequence_privilege(r, '${CAPTURE_LOST}', 'SELECT, UPDATE') OR EXISTS (SELECT 1 FROM unnest(ARRAY[${ids}]) q WHERE has_sequence_privilege(r, q, 'USAGE, SELECT, UPDATE'))`, [['public', ...roles], [...CAPTURE_TABLES]]);
  if (row?.open) throw new CaptureUnavailable(`role ${row.open} keeps rights on the capture tables`);
}

/**
 * Installs the capture: tables, function and triggers in one transaction with a short lock timeout, under the hooks lock. A failure
 * (a role that may not create a trigger or a table, a busy table, an old server) rolls everything back and throws: nothing is left.
 */
export async function installCaptureHooks(engine: BrainEngine, dir: string, o: { now?: () => Date; manifestLockTimeoutMs?: number } = {}): Promise<string[]> {
  const serverVersion = await serverVersionNum(engine);
  if (!(serverVersion >= CAPTURE_MIN_SERVER)) throw new CaptureUnavailable(`server ${Number.isFinite(serverVersion) ? serverVersion : 'unknown'} is older than PostgreSQL 13`);
  const relations = sortByRelationLockOrder(await presentRelations(engine), (r) => r);
  if (!relations.includes('pages')) throw new CaptureUnavailable('no pages table');
  const attempt = randomUUID();
  const preLock = await acquireManifestLock(dir, { createDir: true, timeoutMs: o.manifestLockTimeoutMs });
  let prior: SettledCaptureManifest | null;
  try {
    prior = settledInstalled(readCaptureManifest(dir));
    writeManifestUnlocked(dir, {
      version: 1,
      state: 'installing',
      at: (o.now?.() ?? new Date()).toISOString(),
      relations,
      attempt,
      ...(prior ? { prior } : {}),
    }, { createDir: true });
  } finally {
    preLock.release();
  }
  const commitLock: { current: ManifestLock | null } = { current: null };
  let committed = false;
  const primaryError: { current: unknown } = { current: undefined };
  try {
    const replaceOk = serverVersion >= 140000;
    await retryCaptureOnDeadlock(async () => {
      const attemptLock: { current: ManifestLock | null } = { current: null };
      try {
        await engine.transaction(async (tx) => {
          await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
          await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
          assertManifestOwnership(dir, 'installing', attempt, 'capture install superseded');
          const foreign = await foreignTables(tx);
          if (foreign.length) throw new CaptureUnavailable(`a table named ${foreign.join(', ')} is here and is not the capture's own`);
          if (await foreignNamed(tx)) throw new CaptureUnavailable(`a trigger or function named like the capture's is here and is not the capture's own`);
          if (!(await tablesPresent(tx))) await tx.executeRaw(CAPTURE_TABLES_SQL); // present tables are left alone: CREATE INDEX and ENABLE ROW LEVEL SECURITY lock them against every writer
          await closeCaptureTables(tx); // also on present tables: a REVOKE takes no lock on the table
          await tx.executeRaw(captureFunctionSql(await schemaOf(tx)));
          for (const rel of relations) {
            const stmts = replaceOk ? createTriggers(rel, true) : [...dropTriggers(rel), ...createTriggers(rel, false)];
            for (const sql of stmts) await tx.executeRaw(sql);
          }
          for (const sql of NEW_GENERATION) await tx.executeRaw(sql);
          // Strict lock order: HOOKS_LOCK -> manifest lock (pre-tx writes release manifest lock before acquiring HOOKS_LOCK).
          // Hold manifest lock across COMMIT and post-commit manifest finalization so no concurrent call can supersede in the gap.
          const lock = await acquireManifestLock(dir, { createDir: false, timeoutMs: o.manifestLockTimeoutMs });
          if (!lock) throw new CaptureUnavailable('capture install superseded');
          try {
            assertManifestOwnership(dir, 'installing', attempt, 'capture install superseded');
          } catch (err) {
            lock.release();
            throw err;
          }
          attemptLock.current = lock;
        });
        commitLock.current = attemptLock.current;
        attemptLock.current = null;
      } catch (err) {
        handoffAttemptLock(attemptLock, commitLock, err);
        throw err;
      }
    });
    committed = true;
    writeManifestUnlocked(dir, { version: 1, state: 'installed', at: (o.now?.() ?? new Date()).toISOString(), relations, attempt }, { createDir: false });
  } catch (err) {
    recordPrimaryError(primaryError, err);
    throw err;
  } finally {
    if (!committed) {
      if (commitLock.current) {
        try {
          restoreOwnedManifestUnlocked(dir, 'installing', attempt, prior);
        } catch (cleanupErr) {
          recordCleanupError(primaryError.current, cleanupErr);
        }
      } else {
        await restoreOwnedManifestBestEffort(dir, 'installing', attempt, prior, primaryError.current, o.manifestLockTimeoutMs);
      }
    }
    commitLock.current?.release();
    commitLock.current = null;
  }
  return relations;
}

/** Drops the capture's own triggers (whatever the manifest says) and function, and the three tables and the sequence (only those that carry the capture's own comment), all in the brain's schema, then the manifest. Idempotent. */
export async function removeCaptureHooks(engine: BrainEngine, dir: string, o: { manifestLockTimeoutMs?: number } = {}): Promise<number> {
  const attempt = randomUUID();
  let wroteManifest = false;
  let priorInstalled: SettledCaptureManifest | null = null;
  const preLock = await acquireManifestLock(dir, { createDir: false, timeoutMs: o.manifestLockTimeoutMs });
  if (preLock) {
    try {
      if (existsSync(captureManifestPath(dir))) {
        const existing = readCaptureManifest(dir);
        priorInstalled = settledInstalled(existing);
        writeManifestUnlocked(dir, {
          version: 1,
          state: 'removing',
          at: new Date().toISOString(),
          relations: existing?.relations ?? [],
          attempt,
          ...(priorInstalled ? { prior: priorInstalled } : {}),
        }, { createDir: false });
        wroteManifest = true;
      }
    } finally {
      preLock.release();
    }
  }
  const commitLock: { current: ManifestLock | null } = { current: null };
  let committed = false;
  const primaryError: { current: unknown } = { current: undefined };
  let removed = 0;
  try {
    removed = await retryCaptureOnDeadlock(async () => {
      const attemptLock: { current: ManifestLock | null } = { current: null };
      try {
        const count = await engine.transaction(async (tx) => {
          await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
          await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
          assertRemovalOwnership(dir, wroteManifest, attempt);
          // Only the brain schema's own capture objects, schema-qualified: another schema on the search path, and an application's trigger or function of the same name, stay.
          const schema = quotedSchema(await schemaOf(tx));
          const ours = sortByRelationLockOrder(
            await tx.executeRaw<{ rel: string; name: string }>(OUR_TRIGGERS_SQL, [Object.values(CAPTURE_TRIGGERS)]),
            (t) => t.rel,
            (t) => t.name,
          );
          for (const t of ours) await tx.executeRaw(`DROP TRIGGER ${quoted(t.name)} ON ${schema}.${quoted(t.rel)}`);
          if ((await tx.executeRaw(OUR_FUNCTION_SQL)).length) await tx.executeRaw(`DROP FUNCTION ${schema}.${CAPTURE_FUNCTION}()`);
          const foreign = new Set(await foreignTables(tx)); // a table of the same name that is not the capture's own stays
          for (const t of CAPTURE_OBJECTS) if (!foreign.has(t)) await tx.executeRaw(`DROP ${t === CAPTURE_LOST ? 'SEQUENCE' : 'TABLE'} IF EXISTS ${schema}.${quoted(t)}`);
          // Strict lock order: HOOKS_LOCK -> manifest lock, held across COMMIT and post-commit manifest removal.
          const lock = await acquireManifestLock(dir, { createDir: false, timeoutMs: o.manifestLockTimeoutMs });
          if (wroteManifest && !lock) throw new CaptureUnavailable('capture removal superseded');
          if (lock) {
            try {
              assertRemovalOwnership(dir, wroteManifest, attempt);
            } catch (err) {
              lock.release();
              throw err;
            }
            attemptLock.current = lock;
          } else {
            assertRemovalOwnership(dir, false, attempt);
          }
          return ours.length;
        });
        commitLock.current = attemptLock.current;
        attemptLock.current = null;
        return count;
      } catch (err) {
        handoffAttemptLock(attemptLock, commitLock, err);
        throw err;
      }
    });
    committed = true;
    if (wroteManifest) rmSync(captureManifestPath(dir), { force: true });
  } catch (err) {
    recordPrimaryError(primaryError, err);
    throw err;
  } finally {
    if (!committed && wroteManifest && !priorInstalled) {
      if (commitLock.current) {
        try {
          restoreOwnedManifestUnlocked(dir, 'removing', attempt, null);
        } catch (cleanupErr) {
          recordCleanupError(primaryError.current, cleanupErr);
        }
      } else {
        await restoreOwnedManifestBestEffort(dir, 'removing', attempt, null, primaryError.current, o.manifestLockTimeoutMs);
      }
    }
    commitLock.current?.release();
    commitLock.current = null;
  }
  return removed;
}

/**
 * Starts a new generation when the triggers are all working but the current generation's marker is gone (a server crash emptied the UNLOGGED image
 * table): one short transaction under the hooks lock that touches no captured relation and no side-table lock but the marker insert. True when it renewed.
 */
export async function renewCaptureMarker(engine: BrainEngine): Promise<boolean> {
  return engine.transaction(async (tx) => {
    await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
    await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
    if (!(await tablesPresent(tx)) || (await marked(tx)) || !(await triggersIntact(tx))) return false;
    for (const sql of NEW_GENERATION) await tx.executeRaw(sql);
    return true;
  });
}

/**
 * Full reconcile pass, capture on: puts back any capture trigger that is missing or does not fire for every write, in one transaction
 * that also starts a new generation, so no sample whose window crossed the repair is compared. A lost marker alone (crash recovery) only
 * starts a new generation (renewCaptureMarker). Side tables that exist are not touched (their locks would stall every writer). Acts only while the manifest says `installed`.
 */
class EnsureSuperseded extends Error {}

export async function ensureCaptureHooks(engine: BrainEngine, dir: string): Promise<boolean> {
  const expected = readCaptureManifest(dir);
  if (expected?.state !== 'installed') return false;
  if (await triggersIntact(engine)) return (await marked(engine)) ? false : renewCaptureMarker(engine);
  try {
    return await retryCaptureOnDeadlock(() => engine.transaction(async (tx) => {
      await tx.executeRaw(`SET LOCAL lock_timeout = '5s'`);
      await tx.executeRaw(`SELECT ${HOOKS_LOCK}`);
      const cur = readCaptureManifest(dir);
      if (cur?.state !== 'installed' || cur.attempt !== expected.attempt) return false;
      const relations = sortByRelationLockOrder(
        (await tx.executeRaw<{ name: string }>(PRESENT_SQL, [[...CAPTURED_RELATIONS]])).map((r) => r.name),
        (r) => r,
      );
      if ((await foreignTables(tx)).length || (await foreignNamed(tx))) return false;
      if (!(await tablesPresent(tx))) await tx.executeRaw(CAPTURE_TABLES_SQL);
      await closeCaptureTables(tx);
      await tx.executeRaw(captureFunctionSql(await schemaOf(tx)));
      const replaceOk = (await serverVersionNum(tx)) >= 140000;
      for (const rel of relations) {
        const stmts = replaceOk ? createTriggers(rel, true) : [...dropTriggers(rel), ...createTriggers(rel, false)];
        for (const sql of stmts) await tx.executeRaw(sql);
      }
      for (const sql of NEW_GENERATION) await tx.executeRaw(sql);
      const after = readCaptureManifest(dir);
      if (after?.state !== 'installed' || after.attempt !== expected.attempt) throw new EnsureSuperseded();
      return true;
    }));
  } catch (err) {
    if (err instanceof EnsureSuperseded) return false;
    throw err;
  }
}
