/**
 * The PostgreSQL schema a shadow run reads (`current_schema()` and the effective `search_path`), read through a query function
 * the caller supplies, so no raw SQL call site is added outside the engines.
 */
import { primaryTakesWriterHooks } from './writer-hooks.ts';
import type { MarksQuery } from './marks-probe.ts';
import type { SchemaIdentity } from './reseed-state.ts';

/** Whether a brain of this engine kind has a PostgreSQL schema to bind: only a server database does (the seam the writer hooks use). */
export const hasSchemaIdentity = (engineKind: string | undefined): boolean => primaryTakesWriterHooks(engineKind);

/** The schema the connection `run` resolves to now, with the effective `search_path` setting (read-only; a role or database setting shows up here, not in the URL). */
export async function readSchemaIdentity(run: MarksQuery): Promise<SchemaIdentity> {
  const [row] = await run(`SELECT current_schema()::text AS schema, current_setting('search_path') AS search_path`);
  if (!row) throw Object.assign(new Error('the brain did not report its PostgreSQL schema'), { code: 'schema_unreadable' });
  return { schema: row.schema == null ? '' : String(row.schema), search_path: row.search_path == null ? '' : String(row.search_path) };
}
