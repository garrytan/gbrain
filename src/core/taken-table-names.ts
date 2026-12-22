/**
 * #13352: a first setup in a database another application already uses. gbrain creates its tables with CREATE TABLE IF
 * NOT EXISTS, so it adopted that application's `config`, `pages` or `files`, wrote gbrain rows and columns into it, or
 * stopped on a raw SQL error. Before `gbrain init` or `initSchema` reads or changes anything, a schema that holds no
 * brain must not already hold a relation under one of gbrain's names; otherwise setup refuses with `foreign_table`.
 *
 * The names come from the graduation inventory, which test/graduation-inventory.test.ts pins to a freshly built schema on
 * each engine, so a migration that adds a table cannot leave it out. A schema with any sign of a brain is never refused
 * here, however old or damaged: refusing it would lock its owner out. There a new gbrain table that another application
 * already has is owned-table-shapes.ts's check.
 */
import { opError, type OperationError } from './ops/contract.ts';
import { assertOwnedTableShapes } from './owned-table-shapes.ts';
import { GRADUATION_INVENTORY } from './persistence/graduation-inventory.ts';

type Query = (sql: string) => Promise<ReadonlyArray<Record<string, unknown>>>;

/**
 * Columns only gbrain's own table of that name has together, all present since gbrain first created it; one full match is
 * a brain. No column the forward-reference bootstrap adds may be listed: older releases added those to foreign tables.
 */
const BRAIN_EVIDENCE: ReadonlyArray<readonly [table: string, ...columns: string[]]> = [
  ['pages', 'slug', 'compiled_truth'],
  ['content_chunks', 'page_id', 'chunk_source'],
  ['page_versions', 'page_id', 'compiled_truth'],
  ['sources', 'local_path', 'last_commit', 'last_sync_at'],
  ['links', 'from_page_id', 'to_page_id', 'link_type'],
  ['timeline_entries', 'page_id', 'date', 'summary', 'detail'],
  ['raw_data', 'page_id', 'source', 'data', 'fetched_at'],
  ['ingest_log', 'source_type', 'source_ref', 'pages_updated'],
  ['files', 'page_slug', 'storage_path', 'content_hash'],
  ['minion_jobs', 'queue', 'backoff_type', 'stalled_counter'],
  ['gbrain_cycle_locks', 'holder_pid', 'ttl_expires_at'],
  ['persistence_brain', 'brain_id'],
];

const quoted = (names: readonly string[]) => names.map(name => `'${name}'`).join(', ');

/** Relations in the current schema under gbrain's names, each saying whether the schema shows a brain. */
const TAKEN_NAMES_SQL = `WITH evidence(table_name, columns) AS (VALUES ${
  BRAIN_EVIDENCE.map(([table, ...columns]) => `('${table}', ARRAY[${quoted(columns)}])`).join(', ')})
SELECT n.nspname AS schema_name, c.relname AS name,
  EXISTS (SELECT FROM evidence e JOIN pg_class t ON t.relname = e.table_name AND t.relnamespace = n.oid
    WHERE NOT EXISTS (SELECT FROM unnest(e.columns) AS needed(col) WHERE NOT EXISTS (SELECT FROM pg_attribute a
      WHERE a.attrelid = t.oid AND a.attname = needed.col AND a.attnum > 0 AND NOT a.attisdropped))) AS holds_brain
FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = current_schema() AND c.relkind IN ('r', 'p', 'v', 'm', 'f')
  AND c.relname IN (${quoted(GRADUATION_INVENTORY.entries.map(e => e.relation))})
ORDER BY c.relname`;

const MAX_SHOWN = 6;

function takenNamesError(schema: string, names: readonly string[]): OperationError {
  const one = names.length === 1;
  const shown = names.slice(0, MAX_SHOWN).map(name => `${schema}.${name}`).join(', ') + (names.length > MAX_SHOWN ? `, and ${names.length - MAX_SHOWN} more` : '');
  const move = `${one ? 'move that table' : 'move each of those tables'} to a schema of its own with ALTER TABLE ${schema}.${names[0]} SET SCHEMA <other_schema> ` +
    '(its indexes and constraints move with it) and point that application there';
  return opError('foreign_table',
    `Schema setup stopped before changing anything: ${shown} already exist${one ? 's' : ''} and this database holds no gbrain brain. ` +
    `gbrain creates ${one ? 'a table' : 'tables'} with ${one ? 'that name' : 'those names'}, so ${one ? 'this one is' : 'these are'} probably another application's. ` +
    `Give gbrain its own database, or ${move}; then run the same gbrain command again.`,
    `Ask the user before changing ${one ? 'that table' : 'those tables'}: ${one ? 'it holds' : 'they hold'} another application's data, and moving ${one ? 'it' : 'them'} affects that application.`,
    { detail: names.map(name => `${schema}.${name}`).join(', '), fix: {
      ask_user: true, consent: [], actor: 'user', requires_exclusive: false,
      why: `Once ${one ? 'the name is' : 'the names are'} free, the same command creates gbrain's own ${one ? 'table' : 'tables'}.`,
      user_message: `Your database already has ${shown}, which gbrain did not create; ${one ? 'it is' : 'they are'} probably another application's. ` +
        `gbrain stopped before changing anything. Either give gbrain its own database, or ${move}. Then run the same gbrain command again.`,
    } });
}

/** Throws `foreign_table` when the current schema holds no brain and something in it already has one of gbrain's names. */
export async function assertTableNamesFree(query: Query): Promise<void> {
  const taken = await query(TAKEN_NAMES_SQL);
  if (taken.length === 0 || taken[0]!.holds_brain) return;
  if (taken.length === 1) await assertOwnedTableShapes(async sql => (await query(sql))[0]); // names the column that differs
  throw takenNamesError(String(taken[0]!.schema_name), taken.map(row => String(row.name)));
}
