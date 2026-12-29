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
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { LOST_FROM, REBUILD_MARKER } from './pglite-repair.ts';
import { LOST_TRANSACTIONS } from './pglite-resetwal.ts';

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

/** An expression that reads every value of a row, long ones too, and the columns that name a row. */
const COLUMNS_SQL = `SELECT coalesce(string_agg(CASE WHEN t.typname IN ('vector', 'halfvec') THEN format('count(vector_dims(%I))', a.attname) WHEN t.typname = 'bytea' THEN format('count(md5(%I))', a.attname)
      ELSE format('count(hashtext(%I::text))', a.attname) END, ' + ') FILTER (WHERE a.attlen = -1), 'count(*)') AS read_row,
    string_agg(quote_ident(a.attname), ', ') FILTER (WHERE a.attnum = ANY (SELECT unnest(i.indkey) FROM pg_index i WHERE i.indrelid = a.attrelid AND i.indisprimary)) AS id,
    pg_relation_size($1::regclass) / current_setting('block_size')::int AS blocks
  FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid WHERE a.attrelid = $1::regclass AND a.attnum > 0 AND NOT a.attisdropped`;
/** The most rows a block of 8 KB holds. */
const ROWS_PER_BLOCK = 291;

/** Reads a whole table; when that fails, block by block and row by row, and returns the rows that can't be read. */
async function unreadableRows(db: Database, table: string): Promise<string[]> {
  const reads = async (what: string, where: string) => {
    try { await db.query(`SELECT ${what} FROM ${table} WHERE ${where}`); return true; }
    catch (error) { await db.query('SELECT 1').catch(() => { throw error; }); return false; }
  };
  const { rows: [columns] } = await db.query<{ read_row: string; id: string | null; blocks: string }>(COLUMNS_SQL, [table]);
  const { read_row, id } = columns!;
  if (await reads(read_row, 'true')) return [];
  const found: string[] = [];
  for (let block = 0; block < Number(columns!.blocks); block++) {
    const inBlock = `ctid >= '(${block},0)' AND ctid < '(${block + 1},0)'`;
    if (await reads(read_row, inBlock)) continue;
    if (!await reads('count(*)', inBlock)) { found.push(`the rows of block ${block}`); continue; }
    for (let line = 1; line <= ROWS_PER_BLOCK; line++) {
      const here = `ctid = '(${block},${line})'`;
      if (await reads(read_row, here)) continue;
      const named = id && await reads(id, here) ? (await db.query<{ name: string }>(`SELECT concat_ws(' ', ${id}) AS name FROM ${table} WHERE ${here}`)).rows[0]?.name : null;
      found.push(named ? `${id} ${named}` : `ctid (${block},${line})`);
    }
  }
  return found;
}

/**
 * Counts the new rows and the changed ones in a table's files whose transaction ended in the lost log. They don't count: whether
 * it was finished is not known, and a row it replaced is there as it was. Without this an import that was cut off looks like an empty brain.
 */
function unconfirmedRows(path: string, firstLost: number): { added: number; changed: number } {
  const count = { added: 0, changed: 0 }, blocks = Buffer.alloc(128 * 8192);
  for (let segment = 0; existsSync(segment ? `${path}.${segment}` : path); segment++) {
    const file = openSync(segment ? `${path}.${segment}` : path, 'r');
    try {
      for (let read; (read = readSync(file, blocks, 0, blocks.length, null)) > 0;) for (let block = 0; block + 8192 <= read; block += 8192) {
        for (let line = 24; line < Math.min(blocks.readUInt16LE(block + 12), 8192); line += 4) {
          const pointer = blocks.readUInt32LE(block + line), row = block + (pointer & 0x7fff);
          if ((pointer >>> 15 & 3) !== 1 || row + 24 > block + 8192) continue; // not a row in use
          const flags = blocks.readUInt16LE(row + 20); // 0x300: the row itself says how its transaction ended. 0x2000: it replaced another one
          if (flags & 0x300 || (blocks.readUInt32LE(row) - firstLost >>> 0) >= LOST_TRANSACTIONS) continue;
          if (flags & 0x2000) count.changed++; else count.added++;
        }
      }
    } finally { closeSync(file); }
  }
  return count;
}

const reason = (error: unknown): string => {
  const { message, detail } = error as { message?: string; detail?: string };
  return `${message ?? String(error)}${detail ? ` ${detail}` : ''}`.replace(/[\n\t]+/g, ' ');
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
  // From here on everything is read from the tables: an index that could not be rebuilt is still used otherwise.
  await db.exec('SET enable_indexscan = off; SET enable_indexonlyscan = off; SET enable_bitmapscan = off');
  const { rows: sequences } = await db.query<{ name: string; table_name: string | null; column_name: string | null }>(SEQUENCES_SQL);
  for (const { name, table_name, column_name } of sequences) {
    const top = table_name && column_name ? `(SELECT max(${column_name})::bigint AS id FROM ${table_name})` : `(SELECT last_value + ${LOST_VALUES} AS id FROM ${name})`;
    await step(`id counter ${name}`, async () => { await db.query(`SELECT setval($1::regclass, top.id) FROM ${top} top, ${name} s WHERE top.id > s.last_value OR (top.id = s.last_value AND NOT s.is_called)`, [name]); });
  }
  const lost = [...done].find(([name]) => name.startsWith(LOST_FROM)), unconfirmed: string[] = [];
  const { rows: tables } = await db.query<{ name: string; path: string }>(`SELECT c.oid::regclass::text AS name, pg_relation_filepath(c.oid) AS path FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE c.relkind = 'r' AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg_temp%' ORDER BY c.oid`);
  for (const { name } of tables) await step(`table ${name}`, async () => {
    const found = await unreadableRows(db, name);
    if (found.length) return `can't be read: ${found.slice(0, 50).join('; ')}${found.length > 50 ? `; and ${found.length - 50} more` : ''}`;
  });
  if (lost) for (const { name, path } of tables) {
    const { added, changed } = unconfirmedRows(join(dataDir, path), Number(lost[0].slice(LOST_FROM.length)));
    if (added || changed) unconfirmed.push(`${name} (${[added && `${added} new`, changed && `${changed} changed`].filter(Boolean).join(', ')})`);
  }
  await db.exec('RESET enable_indexscan; RESET enable_indexonlyscan; RESET enable_bitmapscan');
  const problems = [...done].filter(([name, problem]) => problem && !name.startsWith(LOST_FROM)).map(([name, problem]) => `${name}: ${problem}`);
  console.warn(problems.length
    ? `[pglite] WAL repair: these could not be read or put right, and stay as they are. The copy of the old folder has them too:\n  ${problems.join('\n  ')}`
    : '[pglite] WAL repair: every row in the brain can be read.');
  if (unconfirmed.length) console.warn(`[pglite] WAL repair: not in the brain: rows written just before the crash. The log that says whether their save was finished is gone, so they don't count, and a changed row is there as it was before: ${unconfirmed.join(', ')}. Notes that are files come back with \`gbrain import <folder>\` or \`gbrain sync\`. These rows are in the copy of the old folder: ${lost![1]}. Rows that were still in memory at the crash never reached the disk and can't be counted.`);
  rmSync(marker, { force: true });
}
