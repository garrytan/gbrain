/** Exact pinned-master facts/conversation SQL leaves. Do not compose statements here: positional text and bind vectors are parity inputs. */
import type { SqlExecutor } from './executor.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import type { ClearConversationWindows, ConversationFactLink, ConversationSourceWindow, EmbeddingBatchQuery, FactEmbeddingInstall, FenceFactCells, RelinkPlacement, RowTrustTable, UnfencedFactScanRow } from '../engine-members/part7-facts.ts';

const TRUST_TABLE_SQL: Record<RowTrustTable, string> = { facts: 'facts', takes: 'takes', pages: 'pages' };

export async function moveConversationSourceWindows(exec: SqlExecutor, sourceId: string, slug: string, moves: readonly { from: string; to: ConversationSourceWindow }[]): Promise<void> {
  await exec.executeRaw(`UPDATE facts f SET source_window = r.w FROM jsonb_to_recordset($3::text::jsonb) AS r(k text, w jsonb)
    WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.source LIKE 'cli:extract-conversation-facts%' AND (f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') = r.k`, [sourceId, slug, JSON.stringify(moves.map(m => ({ k: m.from, w: m.to })))]);
}
export async function stampConversationSourceWindows(exec: SqlExecutor, pairs: readonly { id: number; w: ConversationSourceWindow | null }[]): Promise<void> {
  await exec.executeRaw(`UPDATE facts f SET source_window = r.w FROM jsonb_to_recordset($1::text::jsonb) AS r(id bigint, w jsonb) WHERE f.id = r.id`, [JSON.stringify(pairs)]);
}
export async function deleteConversationOutcomeRows(exec: SqlExecutor, sourceId: string, slug: string): Promise<Array<{ id: number }>> {
  return exec.executeRaw(`DELETE FROM facts
      WHERE source_id=$1 AND source_markdown_slug=$2 AND source = ANY($3::text[]) RETURNING id`, [sourceId, slug, [...AUDIT_ROW_SOURCES]]);
}
export async function maxConversationRowNum(exec: SqlExecutor, sourceId: string, slug: string): Promise<number | string | null> {
  const [row] = await exec.executeRaw<{ n: number | string | null }>('SELECT max(row_num) AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2', [sourceId, slug]);
  return row?.n ?? null;
}
export async function narrowConversationExpiredCopies(exec: SqlExecutor, sourceId: string, slug: string, facts: readonly string[]): Promise<void> {
  await exec.executeRaw(`UPDATE facts SET visibility='private' WHERE source_id=$1 AND source_markdown_slug=$2
    AND source LIKE 'cli:extract-conversation-facts%' AND visibility <> 'private'
    AND gbrain_fact_fingerprint(fact) IN (SELECT gbrain_fact_fingerprint(n) FROM unnest($3::text[]) AS n)`, [sourceId, slug, [...facts]]);
}
export async function clearConversationPageFacts(exec: SqlExecutor, sourceId: string, slug: string, windows?: ClearConversationWindows): Promise<number> {
  if (windows) {
    const params = [sourceId, slug, [...AUDIT_ROW_SOURCES], windows.unanchored, [...windows.keys], windows.keep];
    await exec.executeRaw(`UPDATE facts f SET dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND NOT (f.source = ANY($3::text[])) AND (CASE WHEN f.source_window IS NULL THEN $4::boolean ELSE ((f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') = ANY($5::text[])) <> $6::boolean END) AND f.expired_at IS NOT NULL AND f.dimension IS NOT NULL`, params);
    const [expired] = await exec.executeRaw<{ count: string }>(`WITH up AS (UPDATE facts f SET expired_at=now(), dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL
      WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND NOT (f.source = ANY($3::text[])) AND (CASE WHEN f.source_window IS NULL THEN $4::boolean ELSE ((f.source_window->>'occurrence_id') || ':' || (f.source_window->>'window_ordinal') || ':' || (f.source_window->>'window_text_sha') = ANY($5::text[])) <> $6::boolean END) AND f.expired_at IS NULL RETURNING 1) SELECT COUNT(*)::text AS count FROM up`, params);
    return Number(expired?.count ?? 0);
  }
  const params = [sourceId, slug, [...AUDIT_ROW_SOURCES]];
  await exec.executeRaw(`UPDATE facts f SET dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND NOT (f.source = ANY($3::text[])) AND f.expired_at IS NOT NULL AND f.dimension IS NOT NULL`, params);
  const [audit] = await exec.executeRaw<{ count: string }>(`WITH del AS (DELETE FROM facts f WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source = ANY($3::text[]) RETURNING 1)
    SELECT COUNT(*)::text AS count FROM del`, params);
  const [expired] = await exec.executeRaw<{ count: string }>(`WITH up AS (UPDATE facts f SET expired_at=now(), dimension=NULL, value=NULL, value_hash=NULL, dim_status=NULL
    WHERE f.source_id=$1 AND f.source_markdown_slug=$2 AND f.source LIKE 'cli:extract-conversation-facts%' AND f.expired_at IS NULL AND NOT (f.source = ANY($3::text[])) RETURNING 1)
    SELECT COUNT(*)::text AS count FROM up`, params);
  return Number(audit?.count ?? 0) + Number(expired?.count ?? 0);
}
export async function lockPageById(exec: SqlExecutor, pageId: number): Promise<void> { await exec.executeRaw('SELECT id FROM pages WHERE id = $1 FOR UPDATE', [pageId]); }
export async function factsOrAliasesMayMatch(exec: SqlExecutor, sourceId: string, slugTokens: readonly string[], aliasNorms: readonly string[]): Promise<boolean> {
  if (!slugTokens.length) return false;
  const rows = await exec.executeRaw(`SELECT 1 FROM facts WHERE source_id = $1 AND entity_slug ~ ANY($2::text[])
       UNION ALL SELECT 1 FROM page_aliases WHERE source_id = $1 AND alias_norm = ANY($3::text[])
       LIMIT 1`, [sourceId, slugTokens.map(t => `(^|/)${t}(-|$)`), [...aliasNorms]]);
  return rows.length > 0;
}
export async function expireFactInPlace(exec: SqlExecutor, sourceId: string, id: number | string): Promise<void> { await exec.executeRaw('UPDATE facts SET expired_at = COALESCE(expired_at, now()) WHERE id = $1 AND source_id = $2', [id, sourceId]); }
export async function expireAndDetachFact(exec: SqlExecutor, sourceId: string, id: number | string): Promise<void> { await exec.executeRaw(`UPDATE facts SET expired_at = COALESCE(expired_at, now()), row_num = NULL
        WHERE id = $1 AND source_id = $2`, [id, sourceId]); }
export async function expireFactsByIds(exec: SqlExecutor, sourceId: string, ids: readonly number[]): Promise<Array<{ id: number }>> { return exec.executeRaw('UPDATE facts SET expired_at = now() WHERE source_id = $1 AND id = ANY($2::bigint[]) AND expired_at IS NULL RETURNING id', [sourceId, [...ids]]); }
export async function setFactSupersededBy(exec: SqlExecutor, sourceId: string, id: number | string, supersededBy: number | null): Promise<void> { await exec.executeRaw('UPDATE facts SET superseded_by = $1 WHERE id = $2 AND source_id = $3', [supersededBy, id, sourceId]); }
export async function updateFenceFactCells(exec: SqlExecutor, sourceId: string, id: number | string, cells: FenceFactCells): Promise<void> {
  await exec.executeRaw(`UPDATE facts SET kind = $3, visibility = $4, notability = $5, context = $6,
          valid_from = CASE WHEN $7::timestamptz IS NULL OR valid_from = $7::timestamptz OR date_trunc('second', valid_from) = $7::timestamptz THEN valid_from ELSE $7::timestamptz END,
          valid_until = CASE WHEN $8::boolean THEN $9::timestamptz ELSE valid_until END,
          expired_at = CASE WHEN $10::timestamptz IS NULL THEN NULL ELSE COALESCE(expired_at, $10::timestamptz) END,
          source = $11, confidence = $12,
          claim_metric = $13, claim_value = $14, claim_unit = $15, claim_period = $16
        WHERE id = $1 AND source_id = $2`, [id, sourceId, cells.kind, cells.visibility, cells.notability, cells.context, cells.validFrom, cells.setValidUntil, cells.validUntil, cells.expiredAt, cells.source, cells.confidence, cells.claimMetric, cells.claimValue, cells.claimUnit, cells.claimPeriod]);
}
export async function adoptFactIntoFence(exec: SqlExecutor, sourceId: string, id: string, rowNum: number, slug: string, fact: string): Promise<void> { await exec.executeRaw(`UPDATE facts SET row_num = $1, source_markdown_slug = $2, fact = $5
            WHERE id = $3 AND source_id = $4 AND row_num IS NULL`, [rowNum, slug, id, sourceId, fact]); }
export async function moveKeptFactRows(exec: SqlExecutor, sourceId: string, slug: string, ids: readonly number[], claimed: readonly number[]): Promise<void> { if (ids.length && claimed.length) await exec.executeRaw(`UPDATE facts f SET row_num = m.next FROM (
      SELECT k.id, b.top + row_number() OVER (ORDER BY k.row_num, k.id) AS next FROM facts k,
        (SELECT GREATEST(COALESCE((SELECT max(row_num) FROM facts WHERE source_id = $1 AND source_markdown_slug = $2), 0),
          COALESCE((SELECT max(c) FROM unnest($4::integer[]) AS c), 0)) AS top) b
       WHERE k.source_id = $1 AND k.id = ANY($3::bigint[]) AND k.row_num = ANY($4::integer[])) m
    WHERE f.id = m.id`, [sourceId, slug, [...ids], [...claimed]]); }
export async function clearFenceHoldRows(exec: SqlExecutor, key: { sourceId: string; kind: string; ownerKey: string }): Promise<void> { await exec.executeRaw(`DELETE FROM derived_generations WHERE source_id=$1 AND kind=$2 AND owner_key=$3 AND state='held' AND held_reason IN ('fence_absent','no_proof')`, [key.sourceId, key.kind, key.ownerKey]); }
export async function scanUnfencedFactRows(exec: SqlExecutor, sourceId: string): Promise<UnfencedFactScanRow[]> { return exec.executeRaw(`SELECT f.id, f.source_id, f.entity_slug, f.fact, f.kind, f.visibility, f.notability, f.context, f.valid_from, f.valid_until, f.source,
  f.confidence, f.claim_metric, f.claim_value, f.claim_unit, f.claim_period, f.attributed_to, f.dimension, EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.entity_slug AND p.deleted_at IS NULL) AS page_exists,
    EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.entity_slug AND p.deleted_at IS NOT NULL) AS page_deleted FROM facts f
    WHERE f.source_id=$1 AND f.row_num IS NULL AND f.expired_at IS NULL ORDER BY f.entity_slug NULLS FIRST, f.id`, [sourceId]); }
export async function placeRelinkedFact(exec: SqlExecutor, sourceId: string, placement: RelinkPlacement): Promise<boolean> {
  const rows = placement.action === 'link' ? await exec.executeRaw(`UPDATE facts SET entity_slug=$3, source_markdown_slug=$3, row_num=$4::integer, context=$5 WHERE source_id=$1 AND id=$2 AND entity_slug IS NULL AND row_num IS NULL AND source_markdown_slug IS NULL AND expired_at IS NULL RETURNING id`, [sourceId, placement.factId, placement.slug, placement.rowNum, placement.context]) : await exec.executeRaw(`UPDATE facts SET entity_slug=$3, expired_at=now(), context=$4 WHERE source_id=$1 AND id=$2 AND entity_slug IS NULL AND row_num IS NULL AND source_markdown_slug IS NULL AND expired_at IS NULL RETURNING id`, [sourceId, placement.factId, placement.slug, placement.context]);
  return rows.length === 1;
}
export async function linkConversationFact(exec: SqlExecutor, sourceId: string, link: ConversationFactLink): Promise<boolean> {
  const rows = link.from ? await exec.executeRaw(`UPDATE facts f SET entity_slug = $4, context = $5 WHERE f.source_id = $1 AND f.id = $2 AND f.source_markdown_slug = $3 AND f.fact = $6
          AND f.entity_slug = $8 AND COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now()) AND (f.attributed_to IS NULL OR f.attributed_to = 'user') AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source <> ALL($7::text[])
          AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $4 AND p.deleted_at IS NULL) RETURNING f.id`, [sourceId, link.factId, link.pageSlug, link.entitySlug, link.context, link.fact, [...AUDIT_ROW_SOURCES], link.from]) : await exec.executeRaw(`UPDATE facts f SET entity_slug = $4, context = $5 WHERE f.source_id = $1 AND f.id = $2 AND f.source_markdown_slug = $3 AND f.fact = $6
          AND f.entity_slug IS NULL AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now()) AND COALESCE(f.context, '') NOT LIKE '%speaker unknown%' AND (f.attributed_to IS NULL OR f.attributed_to='user') AND f.source LIKE 'cli:extract-conversation-facts%' AND f.source <> ALL($7::text[])
          AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $4 AND p.deleted_at IS NULL) RETURNING f.id`, [sourceId, link.factId, link.pageSlug, link.entitySlug, link.context, link.fact, [...AUDIT_ROW_SOURCES]]);
  return rows.length > 0;
}
const SET_ROW_TRUST_TIER_SQL: Record<RowTrustTable, string> = {'facts': "UPDATE facts SET trust_tier = $2,\n            write_origin = COALESCE(write_origin, '{}'::jsonb) || jsonb_build_object('owner_decision', $3::text::jsonb)\n          WHERE id = $1 RETURNING id", 'takes': "UPDATE takes SET trust_tier = $2,\n            write_origin = COALESCE(write_origin, '{}'::jsonb) || jsonb_build_object('owner_decision', $3::text::jsonb)\n          WHERE id = $1 RETURNING id", 'pages': "UPDATE pages SET trust_tier = $2,\n            write_origin = COALESCE(write_origin, '{}'::jsonb) || jsonb_build_object('owner_decision', $3::text::jsonb)\n          WHERE id = $1 RETURNING id"};
export async function setRowTrustTier(exec: SqlExecutor, table: RowTrustTable, id: number, tier: string, decision: string): Promise<number[]> {
  const rows = await exec.executeRaw<{ id: number }>(SET_ROW_TRUST_TIER_SQL[table], [id, tier, decision]);
  return rows.map(row => Number(row.id));
}

const STALE_FACT_EMBEDDING_CENSUS_SQL = "SELECT count(*)::text AS count, COALESCE(max(f.id),0)::text AS last_id FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until>now())\n  AND NOT (f.source = ANY($2::text[])) AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)\n  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NOT NULL)\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint(f.fact))\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint_v1(f.fact))\n  AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3 OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int)";
const STALE_FACT_EMBEDDING_BATCH_SQL = "SELECT f.id::text, f.fact, f.xmin::text AS version FROM facts f\n       WHERE f.source_id = $1 AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until>now())\n  AND NOT (f.source = ANY($2::text[])) AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)\n  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NOT NULL)\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint(f.fact))\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint_v1(f.fact))\n  AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3 OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int) AND f.id > $5::bigint AND f.id <= $6::bigint\n       ORDER BY f.id LIMIT $7";
const INSTALL_FACT_EMBEDDINGS_SQL: Record<FactEmbeddingInstall['columnType'], string> = {
  halfvec: "UPDATE facts f SET embedding=$7::halfvec, embedded_at=now(),\n             embedding_model=$3,embedded_text_hash=md5(f.fact)\n             WHERE f.source_id = $1 AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until>now())\n  AND NOT (f.source = ANY($2::text[])) AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)\n  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NOT NULL)\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint(f.fact))\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint_v1(f.fact))\n  AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3 OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int) AND f.id=$5::bigint AND f.xmin::text=$6 RETURNING f.id::text",
  vector: "UPDATE facts f SET embedding=$7::vector, embedded_at=now(),\n             embedding_model=$3,embedded_text_hash=md5(f.fact)\n             WHERE f.source_id = $1 AND f.expired_at IS NULL AND f.superseded_by IS NULL AND (f.valid_until IS NULL OR f.valid_until>now())\n  AND NOT (f.source = ANY($2::text[])) AND EXISTS (SELECT 1 FROM sources s WHERE s.id=f.source_id AND NOT s.archived)\n  AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NOT NULL)\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint(f.fact))\n  AND NOT EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=f.source_id AND w.visibility=f.visibility AND w.subject = ANY(CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN ARRAY[f.source_markdown_slug] ELSE ARRAY['*', f.entity_slug] END) AND w.fact_hash = gbrain_fact_fingerprint_v1(f.fact))\n  AND (f.embedding IS NULL OR f.embedding_model IS DISTINCT FROM $3 OR f.embedded_text_hash IS DISTINCT FROM md5(f.fact) OR vector_dims(f.embedding)<>$4::int) AND f.id=$5::bigint AND f.xmin::text=$6 RETURNING f.id::text",
};
export async function readStaleFactEmbeddingCensus(exec: SqlExecutor, q: EmbeddingBatchQuery): Promise<{ count: number; lastId: string }> {
  const [row] = await exec.executeRaw<{ count: string; last_id: string }>(STALE_FACT_EMBEDDING_CENSUS_SQL, [q.sourceId, [...AUDIT_ROW_SOURCES], q.model, q.dims]);
  return { count: Number(row?.count ?? 0), lastId: row?.last_id ?? '0' };
}
export async function listStaleFactEmbeddingBatch(exec: SqlExecutor, q: EmbeddingBatchQuery): Promise<Array<{ id: string; fact: string; version: string }>> {
  return exec.executeRaw(STALE_FACT_EMBEDDING_BATCH_SQL, [q.sourceId, [...AUDIT_ROW_SOURCES], q.model, q.dims, q.afterId, q.lastId, q.limit]);
}
export async function installFactEmbeddings(exec: SqlExecutor, q: FactEmbeddingInstall): Promise<{ installed: number }> {
  let installed = 0;
  for (const row of q.rows) {
    const rows = await exec.executeRaw(INSTALL_FACT_EMBEDDINGS_SQL[q.columnType], [q.sourceId, [...AUDIT_ROW_SOURCES], q.model, q.dims, row.id, row.version, row.embedding]);
    installed += rows.length;
  }
  return { installed };
}
