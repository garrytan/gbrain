import type {BrainEngine} from '../engine.ts';
import type {JsonObject} from '../page-body/types.ts';
import {quoteIdentifier} from '../search/embedding-column.ts';
import {chunkGenerationFilter,currentTextProjectionFilter} from '../search/safe-chunks.ts';
import {renderFragment,sqlFragment,trustedSql} from './fragment.ts';
type Raw=Pick<BrainEngine,'executeRaw'>;
export interface SegmentedLivePageRow {
  id: number; body_generation: number | string; body_storage: string; title: string; type: string; body_flags: JsonObject | null;
}

export interface SegmentedRechunkPageRow {
  id: number; slug: string; source_id: string; title: string; type: string; page_kind: string; frontmatter: JsonObject | null;
  body_generation: number | string; body_flags: JsonObject | null; chunker_version: number | null; contextual_retrieval_mode: string | null;
  corpus_generation: string | null; knowledge_revision: string; sealed: boolean; updated_us: string; deleted_at: string | null;
  content_hash: string; body_bytes: number | string; truth_bytes: number | string; body_lines: number | string; segment_count: number;
  segmenter_version: number; truth_lead: string | null; timeline_lead: string | null;
  /** GST-4056: the author the page's text is attributed to, while it is still the text that author wrote (absent from the Rust store, which keeps no authorship). */
  content_author?: string | null;
}

export async function readSegmentedLivePage(tx: Raw, pageId: number): Promise<SegmentedLivePageRow | null> {
  const [row] = await tx.executeRaw<SegmentedLivePageRow>(
    'SELECT id, body_generation, body_storage, title, type, body_flags FROM pages WHERE id=$1', [pageId]);
  return row ?? null;
}

const RECHUNK_PAGE_SQL = `SELECT id, slug, source_id, title, type, page_kind, frontmatter, body_generation, body_flags, chunker_version,
    contextual_retrieval_mode, corpus_generation, knowledge_revision::text AS knowledge_revision,
    (text_projection_revision = knowledge_revision) IS TRUE AS sealed, (extract(epoch FROM updated_at) * 1000000)::bigint::text AS updated_us, deleted_at, content_hash, body_bytes, truth_bytes,
    body_lines, segment_count, segmenter_version, truth_lead, timeline_lead,
    CASE WHEN content_author_hash = content_hash THEN content_author END AS content_author
  FROM pages WHERE id=$1 AND body_storage='segmented'`;

export async function readSegmentedRechunkPage(tx: Raw, pageId: number): Promise<SegmentedRechunkPageRow | null> {
  return (await tx.executeRaw<SegmentedRechunkPageRow>(RECHUNK_PAGE_SQL, [pageId]))[0] ?? null;
}

export interface SegmentedRewritePageRow {
  id: number; slug: string; source_id: string; title: string; type: string; page_kind: string; frontmatter: JsonObject | null;
  body_generation: number | string; body_bytes: number | string; body_flags: JsonObject | null; body_storage: string; deleted_at: string | null;
  contextual_retrieval_mode: string | null; corpus_generation: string | null; tags: string[];
}

export async function readSegmentedRewritePage(tx: Raw, pageId: number): Promise<SegmentedRewritePageRow | null> {
  const [row] = await tx.executeRaw<SegmentedRewritePageRow>(`SELECT p.id,p.slug,p.source_id,p.title,
      p.type,p.page_kind,p.frontmatter,p.body_generation,p.body_bytes,p.body_flags,p.body_storage,p.deleted_at,p.contextual_retrieval_mode,p.corpus_generation,
      COALESCE((SELECT jsonb_agg(t.tag ORDER BY t.tag COLLATE "C") FROM tags t WHERE t.page_id=p.id),'[]'::jsonb) AS tags FROM pages p WHERE p.id=$1`, [pageId]);
  return row ?? null;
}

export interface SegmentedStaleRowRow { chunk_index: number; chunk_text: string; chunk_source: string }

export interface SegmentedStaleRowsOpts { beforeChunkIndex: number | null; limit: number; occurrenceIds?: readonly number[]; includeEmbedded?: boolean }

export interface LiveEmbedSegmentRow { occurrence_id: number | string; sha256: Uint8Array; entry_state: unknown }

export interface SegmentChunkRowRow { chunk_index: number; chunk_text: string; chunk_source: string; embedding_input_hash: string | null }

export async function hasLiveSegmentedPage(tx: Raw, sourceId: string, slug: string): Promise<boolean> {
  return (await tx.executeRaw(`SELECT 1 FROM pages p JOIN sources s ON s.id = p.source_id
    WHERE p.source_id = $1 AND p.slug = $2 AND p.body_storage = 'segmented' AND p.deleted_at IS NULL AND NOT s.archived`, [sourceId, slug])).length > 0;
}

export async function countSegmentedEmbedRows(tx: Raw, pageId: number, column: string): Promise<{ total: number; stale: number }> {
  const col = quoteIdentifier(column);
  const { text, params } = renderFragment(sqlFragment`SELECT count(*)::int AS total, count(*) FILTER (WHERE cc.${trustedSql(col)} IS NULL)::int AS stale
       FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.page_id = ${pageId} AND ${trustedSql(currentTextProjectionFilter('p'))} AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}`);
  const [row] = await tx.executeRaw<{ total: number; stale: number }>(text, params);
  return { total: Number(row?.total ?? 0), stale: Number(row?.stale ?? 0) };
}

export async function listSegmentedStaleRows(tx: Raw, pageId: number, column: string, opts: SegmentedStaleRowsOpts): Promise<SegmentedStaleRowRow[]> {
  const col = quoteIdentifier(column);
  const { text, params } = renderFragment(sqlFragment`SELECT cc.chunk_index, cc.chunk_text, cc.chunk_source
       FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.page_id = ${pageId} AND (${opts.includeEmbedded ?? false}::boolean OR cc.${trustedSql(col)} IS NULL)
        AND (${opts.beforeChunkIndex}::int IS NULL OR cc.chunk_index < ${opts.beforeChunkIndex}::int)
        AND (${opts.occurrenceIds ? [...opts.occurrenceIds] : null}::bigint[] IS NULL OR cc.occurrence_id = ANY(${opts.occurrenceIds ? [...opts.occurrenceIds] : null}::bigint[]))
        AND ${trustedSql(currentTextProjectionFilter('p'))} AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}
      ORDER BY cc.chunk_index DESC LIMIT ${opts.limit}`);
  return tx.executeRaw<SegmentedStaleRowRow>(text, params);
}

export async function readSegmentChunkInputHashes(tx: Raw, pageId: number, chunkIndexes: readonly number[]): Promise<Array<{ chunk_index: number; embedding_input_hash: string | null }>> {
  const { text, params } = renderFragment(sqlFragment`SELECT cc.chunk_index, cc.embedding_input_hash FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.page_id = ${pageId} AND cc.chunk_index = ANY(${[...chunkIndexes]}::int[]) AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}`);
  return tx.executeRaw<{ chunk_index: number; embedding_input_hash: string | null }>(text, params);
}

export async function listLiveEmbedSegments(tx: Raw, pageId: number): Promise<LiveEmbedSegmentRow[]> {
  return tx.executeRaw<LiveEmbedSegmentRow>(`SELECT m.occurrence_id, m.sha256, m.entry_state FROM page_body_manifest m JOIN pages p ON p.id = m.page_id
      WHERE m.page_id = $1 AND m.staging_id IS NULL AND m.gen_from <= p.body_generation AND (m.gen_to IS NULL OR m.gen_to > p.body_generation)
      ORDER BY m.seq DESC`, [pageId]);
}

export async function listSegmentChunkRows(tx: Raw, pageId: number, occurrenceId: number): Promise<SegmentChunkRowRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT cc.chunk_index, cc.chunk_text, cc.chunk_source, cc.embedding_input_hash
       FROM content_chunks cc JOIN pages p ON p.id = cc.page_id
      WHERE cc.page_id = ${pageId} AND cc.occurrence_id = ${occurrenceId} AND ${trustedSql(currentTextProjectionFilter('p'))} AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}
      ORDER BY cc.chunk_index`);
  return tx.executeRaw<SegmentChunkRowRow>(text, params);
}
