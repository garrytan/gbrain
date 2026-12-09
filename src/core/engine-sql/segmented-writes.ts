import type {ResolvedColumn} from '../types.ts';
import {jsonRowBatches} from '../batch-rows.ts';
import {vectorCastSuffix} from '../search/embedding-column.ts';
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

export async function setMaterializingRevision(tx: Raw, revision: string): Promise<void> {
  await tx.executeRaw("SELECT set_config('gbrain.materializing_revision', $1, true)", [revision]);
}

export async function restorePageUpdatedAt(tx: Raw, pageId: number, updatedUs: string): Promise<void> {
  await tx.executeRaw(`UPDATE pages SET updated_at = 'epoch'::timestamptz + $2::bigint * interval '1 microsecond' WHERE id=$1`, [pageId, updatedUs]);
}

export async function restorePageDeletedAt(tx: Raw, pageId: number, deletedAt: string): Promise<void> {
  await tx.executeRaw('UPDATE pages SET deleted_at=$2 WHERE id=$1', [pageId, deletedAt]);
}

export async function splitManifestGeneration(tx: Raw, pageId: number, generation: number, stagingId: string): Promise<void> {
  const next = generation + 1;
  await tx.executeRaw(`INSERT INTO page_body_manifest (page_id,occurrence_id,seq,region,source_id,sha256,byte_start,byte_len,line_start,line_count,cut_kind,entry_state,
  protected_regions,facts_slots,static_proj_bytes,static_proj_lines,outline,date_min,date_max,hash_state,gen_from,gen_to,staging_id) SELECT page_id,occurrence_id,seq,region,source_id,sha256,byte_start,byte_len,line_start,line_count,cut_kind,entry_state,
  protected_regions,facts_slots,static_proj_bytes,static_proj_lines,outline,date_min,date_max,hash_state,$3::bigint,gen_to,$4::uuid
    FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL AND gen_from<=$2 AND (gen_to IS NULL OR gen_to>$3)`, [pageId, generation, next, stagingId]);
  await tx.executeRaw('UPDATE page_body_manifest SET gen_to=$2 WHERE page_id=$1 AND staging_id IS NULL AND gen_from<$2 AND (gen_to IS NULL OR gen_to>$2)', [pageId, generation]);
  await tx.executeRaw('DELETE FROM page_body_manifest WHERE page_id=$1 AND staging_id IS NULL AND gen_from=$2', [pageId, generation]);
}

export async function setSegmentedVersionHash(tx: Raw, pageId: number, generation: number, contentHash: string, bodyBytes: number): Promise<void> {
  await tx.executeRaw(`UPDATE page_versions SET content_hash=$3,body_bytes=$4 WHERE page_id=$1 AND body_generation=$2 AND body_storage='segmented'`,
    [pageId, generation, contentHash, bodyBytes]);
}

export interface SegmentedVectorInstall { chunk_index: number; chunk_text: string; vector: Float32Array; hash: string; expected: string | null }

export async function installSegmentedVectors(tx: Raw, pageId: number, column: ResolvedColumn, model: string | null,
  vectors: readonly SegmentedVectorInstall[]): Promise<number> {
  const col = quoteIdentifier(column.name);
  const cast = vectorCastSuffix(column);
  const updates = vectors.map(v => ({ chunk_index: v.chunk_index, chunk_text: v.chunk_text, embedding: `[${Array.from(v.vector).join(',')}]`, hash: v.hash, expected: v.expected }));
  let installed = 0;
  for (const batch of jsonRowBatches(updates, update => update)) {
    const { text, params } = renderFragment(sqlFragment`UPDATE content_chunks cc SET ${trustedSql(col)} = v.embedding${trustedSql(cast)},
          embedding_input_hash = v.hash, embedded_at = now(), embedded_text_hash = md5(cc.chunk_text), model = COALESCE(${model}, cc.model),
          embedding_pending_since = NULL
        FROM jsonb_to_recordset(${batch}::text::jsonb) AS v(chunk_index int, chunk_text text, embedding text, hash text, expected text), pages p
        WHERE cc.page_id = ${pageId} AND p.id = cc.page_id AND cc.chunk_index = v.chunk_index AND cc.chunk_text = v.chunk_text
          AND cc.embedding_input_hash IS NOT DISTINCT FROM v.expected AND ${trustedSql(chunkGenerationFilter('p', 'cc'))}
        RETURNING cc.id`);
    installed += (await tx.executeRaw(text, params)).length;
  }
  return installed;
}

/** A live segmented page as the projector reads it (page-body/projection.ts): revisions as text. */
export interface SegmentedProjectionPage {
  id: number; body_generation: number | string; body_bytes: number | string; knowledge_revision: string; text_projection_revision: string | null;
  title: string; frontmatter: JsonObject | null; body_flags: JsonObject | null; timeline_lead: string | null;
}

/** The live segmented page `slug` of `sourceId`; null when it is missing, deleted or inline. */
export async function readSegmentedProjectionPage(tx: Raw, sourceId: string, slug: string): Promise<SegmentedProjectionPage | null> {
  const [page] = await tx.executeRaw<SegmentedProjectionPage>(`SELECT id, body_generation, body_bytes, knowledge_revision::text AS knowledge_revision,
      text_projection_revision::text AS text_projection_revision, title, frontmatter, body_flags, timeline_lead
    FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL AND body_storage='segmented'`, [sourceId, slug]);
  return page ?? null;
}

/**
 * Deletes up to $4 chunk rows of page $1 that generation $2 (live occurrences $3) does not hold. The inner select is
 * page-body/projection.ts STALE_CHUNKS_SQL, written out (test/engine-parity/segmented-projection-claims.test.ts checks it).
 */
export const RETIRE_STALE_CHUNKS_SQL = `DELETE FROM content_chunks c WHERE c.id=ANY(ARRAY(WITH RECURSIVE occ(o) AS (
    SELECT (SELECT c.occurrence_id FROM content_chunks c WHERE c.page_id=$1 AND c.occurrence_id IS NOT NULL ORDER BY c.occurrence_id LIMIT 1)
    UNION ALL
    SELECT (SELECT c.occurrence_id FROM content_chunks c WHERE c.page_id=$1 AND c.occurrence_id>occ.o ORDER BY c.occurrence_id LIMIT 1)
    FROM occ WHERE occ.o IS NOT NULL)
  SELECT s.id FROM occ CROSS JOIN LATERAL (SELECT CASE WHEN occ.o=ANY($3::bigint[])
      THEN (SELECT max(n.body_generation) FROM content_chunks n WHERE n.page_id=$1 AND n.occurrence_id=occ.o AND n.body_generation<=$2::bigint)
      ELSE $2::bigint+1 END AS bound) b
    CROSS JOIN LATERAL (SELECT c.id FROM content_chunks c WHERE c.page_id=$1 AND c.occurrence_id=occ.o AND c.body_generation<b.bound
      UNION ALL SELECT c.id FROM content_chunks c WHERE c.page_id=$1 AND c.occurrence_id=occ.o AND c.body_generation IS NULL) s
  WHERE occ.o IS NOT NULL
  UNION ALL
  SELECT c.id FROM content_chunks c -- chunk-visibility-ok: retirement selects the rows the live generation does not hold
  WHERE c.page_id=$1 AND c.occurrence_id IS NULL AND (c.body_generation IS NULL OR (cardinality($3::bigint[])=0 AND c.body_generation<=$2::bigint)) LIMIT $4)) RETURNING c.id`;

/**
 * Deletes up to `maxRows` chunk rows of page `pageId` that `generation` (live occurrences `live`) does not hold: inline rows,
 * rows of other occurrences, older duplicates of a live occurrence. Checks neither the page's storage nor its generation; the
 * caller does, under the page lock. Returns how many it deleted.
 */
export async function retireStaleSegmentChunks(tx: Raw, pageId: number, generation: number, live: readonly number[], maxRows: number): Promise<number> {
  return (await tx.executeRaw<{ id: number }>(RETIRE_STALE_CHUNKS_SQL, [pageId, generation, live, maxRows])).length;
}
