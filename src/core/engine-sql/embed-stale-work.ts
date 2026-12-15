/**
 * The `gbrain embed --stale` reads that embedding-invalidation.ts, embed-stale.ts and embed-consent.ts ran through
 * `executeRaw`, moved here with the same text and parameters: the signature-drift probe, the unembedded chunk indexes of
 * a page and the backfill character sums. The active embedding column is spliced as a quoted identifier, as it was. The
 * provenance check of embed-stale.ts is readPageProvenanceComplete (engine-sql/embedding-provenance.ts).
 *
 * The Rust engine serves each member from its store (rust/docs/store/embed-stale-work.md). Its store keeps one vector
 * column, `embedding`; a member asked about any other column refuses `engine_capability_missing` there.
 */
import type { CRMode } from '../types.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import { pageBudgetLimitedFilter } from '../page-size-policy.ts';
import { chunkGenerationFilter } from '../search/safe-chunks.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export type { EngineRawRead } from './cli-reads-ops.ts';

/** Held or capped large pages (page-embedding-budget.ts) leave the embedding queue while the hold applies. */
const budgetLimited = trustedSql(pageBudgetLimitedFilter('p'));

/** embedding-invalidation.ts hasSignatureDrift: the signature rule and the active `column`. */
export interface SignatureDriftOpts {
  column: string;
  signature: string;
  sourceId: string | null;
  includeNullSignature: boolean;
  nullSignatureOnly: boolean;
}

export async function hasEmbeddingSignatureDrift(raw: EngineRawRead, opts: SignatureDriftOpts): Promise<boolean> {
  const colId = trustedSql(quoteIdentifier(opts.column));
  const sigClause = opts.nullSignatureOnly ? sqlFragment`p.embedding_signature IS NULL`
    : opts.includeNullSignature ? sqlFragment`(p.embedding_signature IS NULL OR p.embedding_signature <> ${opts.signature})`
    : sqlFragment`p.embedding_signature IS NOT NULL AND p.embedding_signature <> ${opts.signature}`;
  const liveBody = trustedSql(chunkGenerationFilter('p', 'cc'));
  const { text, params } = renderFragment(sqlFragment`SELECT EXISTS (
       SELECT 1 FROM pages p
        WHERE ${sigClause}
          AND p.deleted_at IS NULL
          AND NOT (COALESCE(p.frontmatter, '{}'::jsonb) ? 'embed_skip')
          AND NOT ${budgetLimited}
          AND (${opts.sourceId}::text IS NULL OR p.source_id = ${opts.sourceId})
          AND EXISTS (SELECT 1 FROM sources s WHERE s.id = p.source_id AND NOT s.archived)
          AND EXISTS (SELECT 1 FROM content_chunks cc WHERE cc.page_id = p.id AND cc.${colId} IS NOT NULL AND ${liveBody})
     ) AS drift`);
  const [row] = await raw<{ drift: boolean }>(text, params);
  return row?.drift === true;
}

/** embed-stale.ts embedStaleForSource: the chunk indexes of the page's live body with no vector in `column`, ascending. */
export async function listUnembeddedChunkIndexes(raw: EngineRawRead, slug: string, sourceId: string, column: string): Promise<number[]> {
  const colId = trustedSql(quoteIdentifier(column));
  const liveBody = trustedSql(chunkGenerationFilter('p', 'cc'));
  const { text, params } = renderFragment(sqlFragment`SELECT cc.chunk_index
             FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
            WHERE p.slug = ${slug} AND p.source_id = ${sourceId} AND cc.${colId} IS NULL AND ${liveBody}
            ORDER BY cc.chunk_index`);
  return (await raw<{ chunk_index: number | string }>(text, params)).map(r => Number(r.chunk_index));
}

/** What a backfill would embed, in characters (embed-consent.ts estimateEmbedBackfillUsd). */
export interface EmbedBackfillChars {
  chunk_chars: number;
  chunkless_chars: number;
  /** How many chunks the sum above counts. */
  chunks: number;
  /** How many live chunkless pages the backfill would embed from their inline body (0 under `all`). */
  chunkless_pages: number;
  /** Per page with a contextual-retrieval mode: how many counted chunks (not `fenced_code`) are embedded with a context wrapper. */
  wrapper_pages: Array<{ title: string | null; mode: CRMode; wrappable: number }>;
}

/**
 * embed-consent.ts estimateEmbedBackfillUsd: the characters of live pages' chunks (only chunks with no `embedding`
 * vector unless `all`) and, unless `all`, of live chunkless pages' inline bodies; `sourceId` narrows both to one source.
 * With `all` the chunkless sum is not read and answers 0. `wrapper_pages` carries the per-page title, mode and count of
 * wrappable (non-`fenced_code`) counted chunks, so the estimate can add the context wrapper those chunks are embedded with.
 */
export async function sumEmbedBackfillChars(raw: EngineRawRead, sourceId: string | null, all: boolean): Promise<EmbedBackfillChars> {
  const bySource = sourceId === null ? trustedSql('') : sqlFragment` AND p.source_id = ${sourceId}`;
  const unembedded = trustedSql(all ? '' : ' AND c.embedding IS NULL');
  const chunks = renderFragment(sqlFragment`-- chunk-visibility-ok: a cost estimate moved from embed-consent.ts; it sums every chunk row of a live page, as before.
     SELECT COALESCE(SUM(length(c.chunk_text)), 0)::bigint AS chars, COUNT(*)::bigint AS n FROM content_chunks c JOIN pages p ON p.id = c.page_id
        WHERE p.deleted_at IS NULL${unembedded}${bySource}`);
  const [chunkRow] = await raw<{ chars: number | string; n: number | string }>(chunks.text, chunks.params);
  const wrapped = renderFragment(sqlFragment`-- chunk-visibility-ok: the same chunk set as the sum above, grouped per page for the context wrapper.
     SELECT p.title, p.contextual_retrieval_mode AS mode,
          COALESCE(SUM(CASE WHEN c.chunk_source IS DISTINCT FROM 'fenced_code' THEN 1 ELSE 0 END), 0)::bigint AS wrappable
        FROM content_chunks c JOIN pages p ON p.id = c.page_id
        WHERE p.deleted_at IS NULL AND p.contextual_retrieval_mode IS NOT NULL${unembedded}${bySource}
        GROUP BY p.id, p.title, p.contextual_retrieval_mode ORDER BY p.id`);
  const wrapperRows = await raw<{ title: string | null; mode: CRMode; wrappable: number | string }>(wrapped.text, wrapped.params);
  const wrapper_pages = wrapperRows.map((r) => ({ title: r.title, mode: r.mode, wrappable: Number(r.wrappable) })).filter((r) => r.wrappable > 0);
  const counted = { chunk_chars: Number(chunkRow?.chars ?? 0), chunks: Number(chunkRow?.n ?? 0) };
  if (all) return { ...counted, chunkless_chars: 0, chunkless_pages: 0, wrapper_pages };
  const chunkless = renderFragment(sqlFragment`-- chunk-visibility-ok: moved from embed-consent.ts; a page with any chunk row is not chunkless, as before.
     SELECT COALESCE(SUM(length(p.compiled_truth) + length(p.timeline)), 0)::bigint AS chars, COUNT(*)::bigint AS n FROM pages p
        WHERE p.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id = p.id)${bySource}`);
  const [chunklessRow] = await raw<{ chars: number | string; n: number | string }>(chunkless.text, chunkless.params);
  return { ...counted, chunkless_chars: Number(chunklessRow?.chars ?? 0), chunkless_pages: Number(chunklessRow?.n ?? 0), wrapper_pages };
}
