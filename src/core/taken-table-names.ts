/**
 * #13352: a first setup in a database another application already uses. gbrain creates its tables with CREATE TABLE IF
 * NOT EXISTS, so it adopted that application's `config`, `pages` or `files`, wrote gbrain rows and columns into it, or
 * stopped on a raw SQL error. Before `gbrain init` or `initSchema` changes anything, a database without a brain
 * must not already have a relation under one of gbrain's names; otherwise setup refuses with `foreign_table`. The whole
 * search path counts, and `public` always, because setup's unqualified ALTER TABLE and CREATE TRIGGER and some
 * migrations reach them.
 *
 * The names come from the graduation inventory, which test/graduation-inventory.test.ts pins to a freshly built schema on
 * each engine, so a migration that adds a table cannot leave it out. A schema with a recognisable core gbrain table is
 * never refused here, however old or damaged: refusing it would lock its owner out. There a new gbrain table that
 * another application already has is owned-table-shapes.ts's check.
 */
import type { BrainEngine } from './engine.ts';
import { OperationError, opError } from './ops/contract.ts';
import { assertOwnedTableShapes } from './owned-table-shapes.ts';
import { expectedRelations } from './persistence/graduation-inventory.ts';
import type { SqlEngineKind } from './engine-capabilities.ts';

type Query = (sql: string) => Promise<ReadonlyArray<Record<string, unknown>>>;

/**
 * Columns only gbrain's own table of that name has together, all present since gbrain first created it; one full match is
 * a brain. No column the forward-reference bootstrap adds may be listed (older releases added those to foreign tables),
 * nor a set another application could plausibly use: `sources`, `files`, `links` and `raw_data` are left out for that
 * reason, and a wrong match is not harmless (the replay drops `files.storage_url`).
 */
const BRAIN_EVIDENCE: ReadonlyArray<readonly [table: string, ...columns: string[]]> = [
  ['pages', 'slug', 'compiled_truth'],
  ['content_chunks', 'page_id', 'chunk_source'],
  ['page_versions', 'page_id', 'compiled_truth'],
  ['ingest_log', 'source_type', 'source_ref', 'pages_updated'],
  ['facts', 'entity_slug', 'visibility', 'notability', 'consolidated_into'],
  ['takes', 'page_id', 'row_num', 'claim', 'holder'],
  ['minion_jobs', 'queue', 'backoff_type', 'stalled_counter'],
  ['gbrain_cycle_locks', 'holder_pid', 'ttl_expires_at'],
  ['persistence_brain', 'brain_id'],
];

const quoted = (names: readonly string[]) => names.map(name => `'${name}'`).join(', ');

/**
 * Relations setup would reach under this engine's gbrain names: what the search path resolves, and `public` even when it
 * isn't there, because some migrations name it. Each says whether its own schema holds a brain and whether that schema is
 * the one gbrain creates its tables in; a brain in one schema says nothing about the tables in another.
 */
const takenNamesSql = (kind: SqlEngineKind) => `WITH evidence(table_name, columns) AS (VALUES ${
  BRAIN_EVIDENCE.map(([table, ...columns]) => `('${table}', ARRAY[${quoted(columns)}])`).join(', ')})
SELECT quote_ident(n.nspname) || '.' || c.relname AS name, n.nspname IS NOT DISTINCT FROM current_schema() AS home,
  EXISTS (SELECT FROM evidence e JOIN pg_class t ON t.relname = e.table_name AND t.relnamespace = n.oid AND t.relkind IN ('r', 'p')
    WHERE NOT EXISTS (SELECT FROM unnest(e.columns) AS needed(col) WHERE NOT EXISTS (SELECT FROM pg_attribute a
      WHERE a.attrelid = t.oid AND a.attname = needed.col AND a.attnum > 0 AND NOT a.attisdropped))) AS holds_brain
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE (pg_table_is_visible(c.oid) OR n.nspname = 'public') AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND c.relname IN (${quoted(expectedRelations(kind))})
ORDER BY n.nspname, c.relname`;

function takenNamesError(names: readonly string[]): OperationError {
  const one = names.length === 1;
  const shown = names.join(', ');
  const move = `${one ? 'move that table' : 'move each of those tables'} to a schema of its own (not public, and not on gbrain's search_path) with ALTER TABLE ${names[0]} SET SCHEMA <other_schema> ` +
    '(its indexes and constraints move with it) and point that application there';
  return opError('foreign_table',
    `Schema setup stopped before changing anything: ${shown} already exist${one ? 's' : ''} and gbrain doesn't recognise ${one ? 'it' : 'them'} as part of a brain. ` +
    `gbrain creates ${one ? 'a table' : 'tables'} with ${one ? 'that name' : 'those names'}, so ${one ? 'this one is' : 'these are'} probably another application's. ` +
    `If your brain should already be here, move nothing: check the database URL, or restore the tables it lost. Otherwise give gbrain its own database, or ${move}; then run the same gbrain command again.`,
    `Ask the user before changing ${one ? 'that table' : 'those tables'}: ${one ? 'it holds' : 'they hold'} another application's data, and moving ${one ? 'it' : 'them'} affects that application.`,
    { detail: shown, fix: {
      ask_user: true, consent: [], actor: 'user', requires_exclusive: false,
      why: `Once ${one ? 'the name is' : 'the names are'} free, the same command creates gbrain's own ${one ? 'table' : 'tables'}.`,
      user_message: `Your database already has ${shown}, and gbrain doesn't recognise ${one ? 'it' : 'them'} as part of a brain; ${one ? 'it is' : 'they are'} probably another application's. ` +
        `gbrain stopped before changing anything. If your brain should already be in this database, move nothing: check the database URL, or restore the tables it lost. Otherwise either give gbrain its own database, or ${move}. Then run the same gbrain command again.`,
    } });
}

/**
 * Throws `foreign_table` when the schema gbrain creates its tables in holds no brain, and any schema in reach without one
 * already has one of gbrain's names. `holdsBrain` is about that first schema only: without a brain in it, setup is a
 * first setup and asks again once it holds the schema lock.
 */
export async function assertTableNamesFree(kind: SqlEngineKind, query: Query): Promise<{ holdsBrain: boolean }> {
  const reached = await query(takenNamesSql(kind));
  if (reached.some(row => row.home && row.holds_brain)) return { holdsBrain: true };
  const taken = reached.filter(row => !row.holds_brain);
  if (taken.length === 0) return { holdsBrain: false };
  if (taken.length === 1) await assertOwnedTableShapes(async sql => (await query(sql))[0], { firstSetup: true }); // names the column that differs
  throw takenNamesError(taken.map(row => String(row.name)));
}

/** The same check over an engine that is already connected. */
export const assertEngineTableNamesFree = (kind: SqlEngineKind, engine: Pick<BrainEngine, 'executeRaw'>) =>
  assertTableNamesFree(kind, q => engine.executeRaw(q));

/**
 * For a command whose startup could not bring the schema up to date, or read a version no gbrain writes: stop when
 * another application's tables are why, so the command does not write into them. Anything else stays the caller's notice.
 */
export async function refuseForeignTables(engine: Pick<BrainEngine, 'kind' | 'executeRaw'>): Promise<void> {
  if (engine.kind === 'rust') return;
  try {
    await assertEngineTableNamesFree(engine.kind, engine);
  } catch (error) { // capability-refusal-ok: a Rust engine returned above, and the caller prints its own schema notice
    if (error instanceof OperationError && error.code === 'foreign_table') throw error;
  }
}
