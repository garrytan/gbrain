/**
 * The `gbrain embed --stale` readiness reads that embedding-readiness.ts ran through `executeRaw`, moved here with the
 * same text and parameters: the archived-source work count, and the pending-projection count, list, repair walk and
 * segmented check (EmbedPendingScope). The active vector column is resolved by the caller and spliced as a quoted
 * identifier, as it was. The statements keep their positional placeholders so the text sent stays byte-identical (pinned
 * by test/embed-stale-reads-sql-pin.test.ts); every value is a bound parameter.
 *
 * The Rust engine serves each member from its store (store-members/embed-stale-work.ts); its store keeps one vector
 * column, `embedding`, and refuses any other column with `engine_capability_missing`.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import { QUARANTINE_FILTER_FRAGMENT } from '../quarantine.ts';

/** A segmented page with a body: its projection (`buildSegmentedProjection`) owes chunk rows even when it has none yet. */
const SEGMENTED_BODY = `(p.body_storage = 'segmented' AND p.body_bytes > 0)`;

/**
 * embedding-readiness.ts countArchivedEmbeddingWork: the options with the active vector `column` resolved by the caller
 * (null reads every chunk as missing its vector, as the `NULL::vector` splice did).
 */
export interface ArchivedEmbeddingWorkOpts {
  sourceId?: string;
  signature?: string;
  includeNullSignature?: boolean;
  includeUnsealed?: boolean;
  column: string | null;
}

/** The live, non-embed_skip pages of archived sources with embedding work; the caller checks the count. */
export async function countArchivedEmbeddingWork(raw: EngineRawRead, opts: ArchivedEmbeddingWorkOpts): Promise<number> {
  const vector = opts.column === null ? 'NULL::vector' : `c.${quoteIdentifier(opts.column)}`;
  const [row] = await raw<{ n: number }>(`SELECT count(*)::int AS n FROM pages p
    JOIN sources s ON s.id=p.source_id WHERE s.archived AND p.deleted_at IS NULL
      AND NOT (COALESCE(p.frontmatter,'{}'::jsonb) ? 'embed_skip')
      AND ($1::text IS NULL OR p.source_id=$1)
      AND (($4::boolean AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision)
        OR EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id=p.id AND (${vector} IS NULL
          OR c.embedded_text_hash <> md5(c.chunk_text)
          OR ($2::text IS NOT NULL AND (p.embedding_signature <> $2 OR ($3::boolean AND p.embedding_signature IS NULL)))))
        OR ((p.compiled_truth <> '' OR p.timeline <> '' OR ${SEGMENTED_BODY}) AND ${QUARANTINE_FILTER_FRAGMENT}
          AND NOT EXISTS (SELECT 1 FROM content_chunks c WHERE c.page_id=p.id)))`,
  [opts.sourceId ?? null, opts.signature ?? null, opts.includeNullSignature ?? false, opts.includeUnsealed ?? false]);
  return row?.n as number;
}

/**
 * embedding-readiness.ts ProjectionScope: the pages still waiting for a text projection. `stale.column` is the active
 * vector column, resolved once by the caller.
 */
export interface EmbedPendingScope {
  sourceId?: string;
  existingChunksOnly?: boolean;
  activeSourcesOnly?: boolean;
  stale?: { column: string; signature?: string; includeNullSignature?: boolean };
}

/** The pages still waiting for a text projection under `scope`, as one WHERE clause over `pages p JOIN sources s`. */
export function pendingProjectionWhere(scope: EmbedPendingScope): { where: string; params: unknown[] } {
  const params: unknown[] = [scope.sourceId ?? null, scope.existingChunksOnly ?? false];
  let eligible = '';
  if (scope.stale) {
    const column = quoteIdentifier(scope.stale.column);
    params.push(scope.stale.signature ?? null, scope.stale.includeNullSignature ?? false);
    eligible = `AND (${SEGMENTED_BODY} OR EXISTS(SELECT 1 FROM content_chunks c WHERE c.page_id=p.id AND (
      c.${column} IS NULL OR c.embedded_text_hash <> md5(c.chunk_text)
      OR ($3::text IS NOT NULL AND (p.embedding_signature <> $3 OR ($4::boolean AND p.embedding_signature IS NULL))))))`;
  }
  const where = `p.deleted_at IS NULL
    AND NOT (COALESCE(p.frontmatter,'{}'::jsonb) ? 'embed_skip')
    AND p.text_projection_revision IS DISTINCT FROM p.knowledge_revision
    AND ($1::text IS NULL OR p.source_id=$1)
    ${scope.activeSourcesOnly ? 'AND NOT s.archived' : ''}
    AND (NOT $2::boolean OR ${SEGMENTED_BODY} OR EXISTS(SELECT 1 FROM content_chunks c WHERE c.page_id=p.id)) ${eligible}`;
  return { where, params };
}

/** prepareEmbeddingProjections countBlocked: how many pages `scope` names; the caller checks the count. */
export async function countEmbedPendingProjections(raw: EngineRawRead, scope: EmbedPendingScope): Promise<number> {
  const { where, params } = pendingProjectionWhere(scope);
  const [remaining] = await raw<{ n: number }>(`SELECT count(*)::int AS n FROM pages p
      JOIN sources s ON s.id=p.source_id WHERE ${where}`, params);
  return remaining?.n as number;
}

/** listPendingProjectionPages: the first `limit` pages of `scope` in active sources, by page id. */
export async function listEmbedPendingProjections(raw: EngineRawRead, scope: EmbedPendingScope, limit: number): Promise<Array<{ source_id: string; slug: string; page_kind: string }>> {
  const { where, params } = pendingProjectionWhere(scope);
  return raw<{ source_id: string; slug: string; page_kind: string }>(`SELECT p.source_id,p.slug,p.page_kind FROM pages p
    JOIN sources s ON s.id=p.source_id WHERE ${where} AND NOT s.archived ORDER BY p.id LIMIT $${params.length + 1}`, [...params, limit]);
}

/**
 * prepareEmbeddingProjections repair walk: the next `limit` pages of `scope` after `afterPageId` in active sources that a
 * rebuild can build (markdown, code or segmented), by page id.
 */
export async function listEmbedProjectionRepairPages(raw: EngineRawRead, scope: EmbedPendingScope, afterPageId: number, limit: number): Promise<Array<{ id: number; slug: string; source_id: string }>> {
  const { where, params } = pendingProjectionWhere(scope);
  return raw<{ id: number; slug: string; source_id: string }>(`SELECT p.slug,p.source_id,p.id FROM pages p
      JOIN sources s ON s.id=p.source_id WHERE ${where} AND NOT s.archived AND p.id>$${params.length + 1}
        AND (p.page_kind IN ('markdown','code') OR p.body_storage='segmented')
      ORDER BY p.id LIMIT $${params.length + 2}`, [...params, afterPageId, limit]);
}

/** prepareEmbeddingProjections: whether the page stores its body segmented. */
export async function readPageIsSegmented(raw: EngineRawRead, pageId: number): Promise<boolean> {
  const [segmented] = await raw(`SELECT 1 FROM pages WHERE id=$1 AND body_storage='segmented'`, [pageId]);
  return !!segmented;
}
