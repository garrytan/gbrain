import type { BrainEngine } from '../engine.ts';
import { pageBudgetLimitedFilter } from '../page-size-policy.ts';
import { chunkGenerationFilter } from '../search/safe-chunks.ts';
import { currentSpaceChunkFragment } from './chunks.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export interface RestampPageCandidate {
  id: number;
  source_id: string;
  slug: string;
  revision: string;
  signature: string | null;
  chunks: number;
}

export interface RestampWindowResult {
  /** Rows examined in this primary-key window (0..limit). */
  scanned: number;
  /** Highest pages.id in this window, or null when the window was empty. */
  lastPageId: number | null;
  /** Eligible pages in this window whose every live chunk is in the current space, ordered by id. */
  candidates: RestampPageCandidate[];
}

const BUDGET_LIMITED = trustedSql(pageBudgetLimitedFilter('p'));
const CHUNK_GENERATION = trustedSql(chunkGenerationFilter('p', 'cc'));

/**
 * One bounded keyset window for the free embedding signature restamp:
 *   1. Scans at most `limit` rows of `pages` in primary-key order past
 *      `afterPageId` (optionally capped at `maxPageId` during a wrap-around
 *      pass) and filters page-level eligibility without touching `content_chunks`.
 *   2. Only when eligible pages exist in that window, runs a single grouped
 *      aggregate over `content_chunks WHERE cc.page_id = ANY($ids::int[])` to
 *      select pages whose every live chunk already holds a current-space vector.
 *
 * The keyset bounds and limit are inlined as validated integers so Postgres
 * never switches a prepared statement to a generic full-table scan; the text
 * is then new per window, so it runs unprepared (#12211).
 */
export async function selectRestampWindow(
  engine: Pick<BrainEngine, 'executeRaw'>,
  opts: {
    signature: string;
    model: string;
    dims: number;
    column: string;
    afterPageId: number;
    maxPageId?: number;
    limit: number;
  },
): Promise<RestampWindowResult> {
  const after = Math.trunc(opts.afterPageId);
  const limit = Math.trunc(opts.limit);
  if (!Number.isFinite(after) || !Number.isFinite(limit) || after < 0 || limit < 1) {
    throw new Error(`invalid restamp scan window: after ${opts.afterPageId}, limit ${opts.limit}`);
  }
  let pageWindow = trustedSql(`id > ${after} ORDER BY id LIMIT ${limit}`);
  if (opts.maxPageId !== undefined) {
    const maxId = Math.trunc(opts.maxPageId);
    if (!Number.isFinite(maxId) || maxId < 0) {
      throw new Error(`invalid restamp scan maxPageId: ${opts.maxPageId}`);
    }
    pageWindow = trustedSql(`id > ${after} AND id <= ${maxId} ORDER BY id LIMIT ${limit}`);
  }

  const windowSql = renderFragment(sqlFragment`WITH page_window AS MATERIALIZED (
    SELECT p.id, p.source_id, p.slug, p.knowledge_revision::text AS revision, p.embedding_signature AS signature,
           COALESCE((p.embedding_signature IS NULL OR p.embedding_signature <> ${opts.signature})
             AND p.deleted_at IS NULL
             AND p.text_projection_revision = p.knowledge_revision
             AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip')
             AND NOT ${BUDGET_LIMITED}
             AND EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND NOT s.archived), false) AS eligible
      FROM pages p
     WHERE ${pageWindow}
  ),
  bounds AS (
    SELECT count(*)::int AS scanned, max(id)::int AS last_id FROM page_window
  )
  SELECT b.scanned, b.last_id, pw.id, pw.source_id, pw.slug, pw.revision, pw.signature
    FROM bounds b
    LEFT JOIN page_window pw ON pw.eligible
   ORDER BY pw.id NULLS LAST`);

  const windowRows = await engine.executeRaw<{
    scanned: number | string;
    last_id: number | string | null;
    id: number | string | null;
    source_id: string | null;
    slug: string | null;
    revision: string | null;
    signature: string | null;
  }>(windowSql.text, windowSql.params, { prepare: false });

  const first = windowRows[0];
  const scanned = Number(first?.scanned ?? 0);
  const lastPageId = first?.last_id == null ? null : Number(first.last_id);
  if (scanned === 0 || lastPageId === null) {
    return { scanned: 0, lastPageId: null, candidates: [] };
  }

  const eligibleById = new Map<number, Omit<RestampPageCandidate, 'chunks'>>();
  const eligibleIds: number[] = [];
  for (const row of windowRows) {
    if (row.id == null || row.source_id == null || row.slug == null || row.revision == null) continue;
    const id = Number(row.id);
    eligibleIds.push(id);
    eligibleById.set(id, { id, source_id: row.source_id, slug: row.slug, revision: row.revision, signature: row.signature });
  }
  if (eligibleIds.length === 0) {
    return { scanned, lastPageId, candidates: [] };
  }

  const chunkSql = renderFragment(sqlFragment`SELECT cc.page_id, count(*)::int AS chunks
    FROM content_chunks cc
    JOIN pages p ON p.id = cc.page_id
   WHERE cc.page_id = ANY(${eligibleIds}::int[])
     AND p.id = ANY(${eligibleIds}::int[])
     AND ${CHUNK_GENERATION}
   GROUP BY cc.page_id
  HAVING count(*) > 0
     AND bool_and(${currentSpaceChunkFragment(opts.column, opts.model, opts.dims)})`);

  const readyRows = await engine.executeRaw<{ page_id: number | string; chunks: number | string }>(chunkSql.text, chunkSql.params);
  const candidates: RestampPageCandidate[] = [];
  for (const row of readyRows) {
    const page = eligibleById.get(Number(row.page_id));
    if (page) candidates.push({ ...page, chunks: Number(row.chunks) });
  }
  candidates.sort((a, b) => a.id - b.id);
  return { scanned, lastPageId, candidates };
}
