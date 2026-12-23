import { FACT_FROM_MARKED_PAGE_SQL, MARKED_PAGE_SQL } from '../embed-skip.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

/** What a fact that isn't stored yet records about where it came from. `page_ids`: the pages it was derived from. */
export interface UnstoredFactOrigin {
  source_markdown_slug: string | null; source?: string | null; source_session?: string | null; context?: string | null; page_ids?: readonly number[];
}

/** #13533: the indexes of `rows` that FACT_FROM_MARKED_PAGE_SQL says were taken from a marked page, before they are stored. */
export async function factsFromMarkedPages(db: { executeRaw<T>(sql: string, params?: unknown[]): Promise<T[]> }, sourceId: string, rows: readonly UnstoredFactOrigin[]): Promise<Set<number>> {
  if (!rows.length) return new Set();
  const origins = JSON.stringify(rows.map((r, n) => ({ n, source_markdown_slug: r.source_markdown_slug, source: r.source ?? null,
    source_session: r.source_session ?? null, context: r.context ?? null, page_ids: r.page_ids ?? [] })));
  const query = renderFragment(sqlFragment`SELECT f.n
     FROM (SELECT r.*, ${sourceId}::text AS source_id, NULL::bigint AS id
             FROM jsonb_to_recordset(${origins}::text::jsonb) AS r(n int, source_markdown_slug text, source text, source_session text, context text, page_ids bigint[])) f
    WHERE ${trustedSql(FACT_FROM_MARKED_PAGE_SQL)} OR EXISTS (SELECT 1 FROM pages op WHERE op.id = ANY(f.page_ids) AND ${trustedSql(MARKED_PAGE_SQL)})`);
  const marked = await db.executeRaw<{ n: number | string }>(query.text, query.params);
  return new Set(marked.map(row => Number(row.n)));
}
