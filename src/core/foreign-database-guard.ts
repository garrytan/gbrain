/**
 * Fail-closed foreign-database guard (#12629).
 *
 * When a bare `DATABASE_URL` exported for another application overrides
 * `~/.gbrain/config.json`, gbrain must never install its schema into a
 * Postgres database whose `current_schema()` already holds another
 * application's tables.
 *
 * Scope:
 *   - Runs ONLY when the active database URL came from a bare `DATABASE_URL`
 *     (`source === 'env:DATABASE_URL'`). Explicit `GBRAIN_DATABASE_URL`,
 *     `config.json` `database_url`, and `gbrain init --url` are untouched.
 *   - Inspects `current_schema()` for ordinary/partitioned user tables
 *     (`relkind IN ('r', 'p')`) while excluding extension-owned tables
 *     (`pg_depend.deptype = 'e'`), so empty databases with extensions
 *     (pgvector, pg_trgm, etc.) continue working cleanly.
 *   - Existing gbrain databases (both `config` and `pages`, or a `config`
 *     table with gbrain's `key`/`value` columns and a `version` row) continue
 *     working cleanly.
 *   - Never includes any database URL, host, user, or password in error output.
 */
import type { BrainEngine } from './engine.ts';
import { getDbUrlSource, type DbUrlSource } from './config.ts';
import { opError, OperationError } from './ops/contract.ts';

export const FOREIGN_DATABASE_REASON = 'foreign_database';

const MAX_SHOWN_TABLES = 6;

const USER_TABLES_SQL = `SELECT pg_catalog.current_schema() AS cur_schema, n.nspname AS schemaname, c.relname AS name
FROM pg_catalog.pg_class c
JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
WHERE n.nspname = ANY(pg_catalog.current_schemas(false))
  AND c.relkind IN ('r', 'p')
  AND NOT EXISTS (
    SELECT 1
    FROM pg_catalog.pg_depend d
    WHERE d.classid = 'pg_catalog.pg_class'::regclass
      AND d.objid = c.oid
      AND d.deptype = 'e'
  )
ORDER BY n.nspname, c.relname`;

export interface ForeignDatabaseProbeResult {
  isForeign: boolean;
  tables: string[];
}

export function isForeignDatabaseError(err: unknown): err is OperationError {
  return err instanceof OperationError && err.code === 'config_error' && err.reason === FOREIGN_DATABASE_REASON;
}

/**
 * True when `tableSet` carries gbrain's own schema signature (never solely
 * `config`, which many foreign applications also define).
 */
function hasGbrainSchemaSignature(tableSet: ReadonlySet<string>): boolean {
  return (
    (tableSet.has('config') && tableSet.has('pages') && tableSet.has('content_chunks')) ||
    (tableSet.has('config') && tableSet.has('file_migration_ledger'))
  );
}

/**
 * Inspect `current_schema()` on `engine` to determine whether it holds
 * non-gbrain user tables without a gbrain schema. Read-only.
 */
export async function probeForeignDatabaseTables(
  engine: Pick<BrainEngine, 'executeRaw'>,
): Promise<ForeignDatabaseProbeResult> {
  const rows = await engine.executeRaw<{ cur_schema?: string | null; schemaname?: string; name: string }>(USER_TABLES_SQL);
  const bySchema = new Map<string, string[]>();
  const allTables: string[] = [];
  let curSchema: string | null = null;
  for (const r of rows) {
    if (curSchema === null && typeof r.cur_schema === 'string' && r.cur_schema.length > 0) {
      curSchema = r.cur_schema;
    }
    if (typeof r.name !== 'string' || r.name.length === 0) continue;
    const schema = typeof r.schemaname === 'string' && r.schemaname.length > 0 ? r.schemaname : 'public';
    let list = bySchema.get(schema);
    if (!list) {
      list = [];
      bySchema.set(schema, list);
    }
    list.push(r.name);
    allTables.push(schema === 'public' ? r.name : `${schema}.${r.name}`);
  }
  if (allTables.length === 0) return { isForeign: false, tables: [] };

  // When current_schema() already carries gbrain's own schema signature (e.g.,
  // search_path = 'gbrain, public' where public holds unrelated app tables), allow.
  if (curSchema !== null) {
    const curTables = bySchema.get(curSchema);
    if (curTables && hasGbrainSchemaSignature(new Set(curTables))) {
      return {
        isForeign: false,
        tables: curTables.map((name) => (curSchema === 'public' ? name : `${curSchema}.${name}`)),
      };
    }
  }

  const foreignTables: string[] = [];
  for (const [schema, schemaTables] of bySchema) {
    if (!hasGbrainSchemaSignature(new Set(schemaTables))) {
      for (const name of schemaTables) {
        foreignTables.push(schema === 'public' ? name : `${schema}.${name}`);
      }
    }
  }
  if (foreignTables.length > 0) {
    return { isForeign: true, tables: foreignTables };
  }
  return { isForeign: false, tables: allTables };
}

function formatTableSample(tables: readonly string[]): string {
  const shown = tables.slice(0, MAX_SHOWN_TABLES).join(', ');
  const extra = tables.length - MAX_SHOWN_TABLES;
  return extra > 0 ? `${shown}, and ${extra} more` : shown;
}

export function foreignDatabaseError(tables: readonly string[]): OperationError {
  const sample = formatTableSample(tables);
  return opError(
    'config_error',
    `DATABASE_URL points at a database whose search path already holds non-gbrain tables (${sample}) and no gbrain schema, so gbrain refused to install its schema there.`,
    'If DATABASE_URL belongs to another application, unset it for gbrain or set GBRAIN_DATABASE_URL to your brain database. To use this database for gbrain on purpose, run `gbrain init --url` with it or configure database_url in ~/.gbrain/config.json.',
    {
      reason: FOREIGN_DATABASE_REASON,
      why: 'A bare DATABASE_URL exported for another application overrides ~/.gbrain/config.json; refusing non-empty foreign schemas prevents gbrain from creating its tables alongside another application\'s data.',
      detail: sample,
    },
  );
}

/**
 * Refuse before any schema replay or migration when a bare `DATABASE_URL`
 * points at a database whose `current_schema()` already holds foreign tables.
 */
export async function assertNotForeignDatabase(
  engine: Pick<BrainEngine, 'executeRaw'>,
  opts: { source?: DbUrlSource | null } = {},
): Promise<void> {
  const source = opts.source !== undefined ? opts.source : getDbUrlSource();
  if (source !== 'env:DATABASE_URL') return;
  const probe = await probeForeignDatabaseTables(engine);
  if (probe.isForeign) throw foreignDatabaseError(probe.tables);
}
