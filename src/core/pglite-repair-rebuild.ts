/**
 * What a WAL reset leaves out of step, put right before the brain is used again (#14037).
 *
 * After a crash the files on disk are not all of one age, and the log that would have caught the older ones up is gone. A row
 * can be in its table and in none of its indexes: `gbrain get` doesn't find the page, and the next save stores a second one
 * under the same slug. An id counter can be behind its table. So every index but the vector ones is rebuilt from its table,
 * the counters move past the stored ids, and every row is read once, to name the ones that can't be read.
 *
 * `REBUILD_MARKER` is in the data dir from the reset until this is done, with a line for each finished step and what was wrong
 * there: after a kill or after `gbrain pglite-repair`, which works on the files alone, the next open goes on where it stopped.
 * No row is changed or removed. The vector indexes are left to `gbrain reindex --vectors`: they take far longer, and a stale one costs recall only.
 */
import { appendFileSync, existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { REBUILD_MARKER } from './pglite-repair.ts';

interface Database { query<T>(sql: string, params?: unknown[]): Promise<{ rows: T[] }>; exec(sql: string): Promise<unknown> }

/** The pg_toast ones come first: long values are found through them, also by the rebuilds that follow. */
const INDEXES_SQL = `SELECT quote_ident(n.nspname) || '.' || quote_ident(c.relname) AS name
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_am am ON am.oid = c.relam
   WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND am.amname NOT IN ('hnsw', 'ivfflat') ORDER BY (n.nspname = 'pg_toast') DESC, i.indrelid, i.indexrelid`;

/** Every sequence, with the column it fills when it fills one. */
const SEQUENCES_SQL = `SELECT s.oid::regclass::text AS name, t.oid::regclass::text AS table_name, quote_ident(a.attname) AS column_name
    FROM pg_class s LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = s.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
    LEFT JOIN pg_class t ON t.oid = d.refobjid LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = d.refobjsubid
   WHERE s.relkind = 'S'`;
/** How far a sequence that fills no column moves: one that went back would make old cached answers look fresh. */
const LOST_VALUES = 1024 * 1024;

/** Reads every value of a table, long ones too; when that fails, block by block and row by row, and returns what can't be read. */
const UNREADABLE_SQL = `CREATE OR REPLACE FUNCTION pg_temp.gbrain_unreadable(tab regclass) RETURNS text[] LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
DECLARE found text[] := '{}'; read_row text; ident text; label text; block bigint; line int; here tid;
BEGIN
  SELECT 'count(' || coalesce(string_agg(CASE WHEN t.typname IN ('vector', 'halfvec') THEN format('vector_dims(%I)', a.attname) WHEN t.typname = 'bytea' THEN format('md5(%I)', a.attname) ELSE format('hashtext(%I::text)', a.attname) END, ') + count('), '*') || ')'
    INTO read_row FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid WHERE a.attrelid = tab AND a.attnum > 0 AND NOT a.attisdropped AND a.attlen = -1;
  BEGIN EXECUTE format('SELECT %s FROM %s', read_row, tab); RETURN found; EXCEPTION WHEN OTHERS THEN NULL; END;
  SELECT string_agg(quote_ident(a.attname), ', ') INTO ident FROM pg_index i JOIN pg_attribute a ON a.attrelid = i.indrelid AND a.attnum = ANY (i.indkey) WHERE i.indrelid = tab AND i.indisprimary;
  FOR block IN 0 .. pg_relation_size(tab) / current_setting('block_size')::int - 1 LOOP
    CONTINUE WHEN pg_temp.gbrain_reads(format('SELECT %s FROM %s WHERE ctid >= ''(%s,0)'' AND ctid < ''(%s,0)''', read_row, tab, block, block + 1));
    IF NOT pg_temp.gbrain_reads(format('SELECT count(*) FROM %s WHERE ctid >= ''(%s,0)'' AND ctid < ''(%s,0)''', tab, block, block + 1)) THEN
      found := found || format('the rows of block %s', block); CONTINUE;
    END IF;
    FOR line IN 1 .. 291 LOOP
      here := format('(%s,%s)', block, line)::tid;
      CONTINUE WHEN pg_temp.gbrain_reads(format('SELECT %s FROM %s WHERE ctid = %L', read_row, tab, here));
      label := NULL;
      BEGIN EXECUTE format('SELECT concat_ws('' '', %s) FROM %s WHERE ctid = %L', coalesce(ident, 'NULL'), tab, here) INTO label; EXCEPTION WHEN OTHERS THEN NULL; END;
      found := found || format('%s %s', coalesce(ident, 'ctid'), coalesce(nullif(label, ''), here::text));
    END LOOP;
  END LOOP;
  RETURN found;
END $$`;
const READS_SQL = `CREATE OR REPLACE FUNCTION pg_temp.gbrain_reads(query text) RETURNS boolean LANGUAGE plpgsql SET search_path = pg_catalog, public, pg_temp AS $$
BEGIN EXECUTE query; RETURN true; EXCEPTION WHEN OTHERS THEN RETURN false; END $$`;

const reason = (error: unknown): string => {
  const { message, detail } = error as { message?: string; detail?: string };
  return `${message ?? String(error)}${detail ? ` ${detail}` : ''}`.replaceAll('\n', ' ');
};

/** What could not be put right or read is named on stderr and stays as it was, and the brain opens. Throws only when PGLite itself stops: the next open goes on after that step. */
export async function finishWalRepair(dataDir: string, db: Database): Promise<void> {
  const marker = join(dataDir, REBUILD_MARKER);
  if (!existsSync(marker)) return;
  const done = new Map(readFileSync(marker, 'utf-8').split('\n').slice(0, -1).map(line => line.split('\t') as [string, string]));
  const step = async (name: string, run: () => Promise<string | void>) => {
    if (done.has(name)) return;
    let problem = '', stopped: unknown;
    try { problem = await run() || ''; }
    catch (error) {
      problem = reason(error);
      try { await db.query('SELECT 1'); } catch (dead) { stopped = dead; }
    }
    done.set(name, problem);
    appendFileSync(marker, `${name}\t${problem}\n`);
    if (stopped) throw new Error(`PGLite stopped while gbrain was putting the repaired brain in order (${name}: ${problem}). Run the command again: it goes on after this step.`, { cause: stopped });
  };
  const { rows: [database] } = await db.query<{ name: string }>('SELECT quote_ident(current_database()) AS name');
  await step('system indexes', async () => { await db.exec(`REINDEX SYSTEM ${database!.name}`); });
  const { rows: indexes } = await db.query<{ name: string }>(INDEXES_SQL);
  console.warn(`[pglite] WAL repair: rebuilding ${indexes.length} indexes from their tables and reading every row once. If this is interrupted, the next command goes on from here.`);
  for (const { name } of indexes) await step(`index ${name}`, async () => { await db.exec(`REINDEX INDEX ${name}`); });
  const { rows: sequences } = await db.query<{ name: string; table_name: string | null; column_name: string | null }>(SEQUENCES_SQL);
  for (const { name, table_name, column_name } of sequences) {
    const top = table_name && column_name ? `(SELECT max(${column_name})::bigint AS id FROM ${table_name})` : `(SELECT last_value + ${LOST_VALUES} AS id FROM ${name})`;
    await step(`id counter ${name}`, async () => { await db.query(`SELECT setval($1::regclass, top.id) FROM ${top} top, ${name} s WHERE top.id > s.last_value OR (top.id = s.last_value AND NOT s.is_called)`, [name]); });
  }
  await db.exec(READS_SQL);
  await db.exec(UNREADABLE_SQL);
  const { rows: tables } = await db.query<{ name: string }>(`SELECT c.oid::regclass::text AS name FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_temp%' ORDER BY c.oid`);
  for (const { name } of tables) await step(`table ${name}`, async () => {
    const { rows: [row] } = await db.query<{ found: string[] }>('SELECT pg_temp.gbrain_unreadable($1::regclass) AS found', [name]);
    const found = row!.found;
    if (found.length) return `can't be read: ${found.slice(0, 50).join('; ')}${found.length > 50 ? `; and ${found.length - 50} more` : ''}`;
  });
  await db.exec('DROP FUNCTION pg_temp.gbrain_unreadable(regclass); DROP FUNCTION pg_temp.gbrain_reads(text)');
  const problems = [...done].filter(([, problem]) => problem).map(([name, problem]) => `${name}: ${problem}`);
  console.warn(problems.length
    ? `[pglite] WAL repair: these could not be read or put right, and stay as they are. The copy of the old folder has them too:\n  ${problems.join('\n  ')}`
    : '[pglite] WAL repair: every row in the brain can be read.');
  rmSync(marker, { force: true });
}
