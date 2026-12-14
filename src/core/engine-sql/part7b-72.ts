/**
 * Part 7b (7.2): the fence, trust-tier and fact-text reads. Each statement is the one its caller ran through `executeRaw` on
 * master (509054b0be), with the same binds. Provenance: 4163032dd5 src/core/engine-sql/{lost-fence-reads,fact-text-repair}.ts
 * and the donor's fence-holds.ts, row-tier.ts and generation-fence-evidence.ts, re-cut from the master callers.
 */
import type { EngineRawRead } from './cli-reads-ops.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';
import type { GenerationRowKey } from './derived-generations.ts';
import type { RowTrustTable } from '../engine-members/part7-facts.ts';
import { holdingSlugSql } from '../facts-fence.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { privatePagesFilterFragment, withoutCallerAccess } from '../search/private-visibility.ts';
import type { PageKind } from '../types.ts';
import type { UnfencedFactRow } from '../facts/unfenced-facts.ts';
import type { PageVersion } from '../page-state/version-types.ts';

export interface RetiredFenceItem { kind: 'fact_fence' | 'take_fence'; source_id: string; slug: string; retired_at: string; preimage: Record<string, unknown> }
export interface FenceRowClaim { row_num: number; fact: string; source: string | null }
export interface PageStateRow {
  compiled_truth: string | null; timeline: string | null; frontmatter: Record<string, unknown> | null; title: string | null; type: string | null; tags: unknown;
}
export interface LiveEntityPageRow { slug: string; title: string | null; type: string | null; world_readable: boolean }
export interface FenceVersionBodyRow { id: number; compiled_truth: string; timeline: string | null }
export type HeldHomeRow = UnfencedFactRow & { held_since: string; old: boolean; from_slug: string };
export interface FenceHoldFileRow { source_id: string; slug: string; database_only: boolean }
export interface FactCacheWatermarkRow { n: number; at: string | null; rules: string | null }
/** A `page_versions` row as `SELECT *` returns it. */
export type PageVersionRow = PageVersion & {
  trust_tier: string | null;
  write_request_id: string | null; write_principal_kind: string | null; write_principal_id: string | null;
  archived_write_request_id: string | null; archived_principal_kind: string | null; archived_principal_id: string | null;
  write_origin: Record<string, unknown> | null;
  change_reason: string | null; successor_pruned: boolean | null;
};
export interface TierRow { id: number; trust_tier: string | null }

const ROW_COLUMNS = `f.id, f.source_id, f.entity_slug, f.fact, f.kind, f.visibility, f.notability, f.context, f.valid_from, f.valid_until, f.source,
  f.confidence, f.claim_metric, f.claim_value, f.claim_unit, f.claim_period, f.attributed_to`;
const PAGE_LIVE = 'EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.entity_slug AND p.deleted_at IS NULL)';
const ROW_TIER_SQL = { facts: 'facts', takes: 'takes', pages: 'pages' } as const satisfies Record<RowTrustTable, string>;

export async function listRetiredFenceItems(raw: EngineRawRead, sourceIds: readonly string[], only: { source_id: string; slug: string } | null): Promise<RetiredFenceItem[]> {
  return raw<RetiredFenceItem>(`SELECT g.kind, g.source_id, substr(g.owner_key, 6) AS slug, g.created_at::text AS retired_at, i.preimage
      FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
     WHERE g.source_id = ANY($1::text[]) AND g.kind IN ('fact_fence','take_fence') AND g.state <> 'held' AND left(g.owner_key, 5) = 'page:'
       AND i.action = 'retired' AND i.preimage IS NOT NULL AND COALESCE(g.completeness->>'proof', '') = ''
       AND ($2::text IS NULL OR (g.source_id = $2 AND g.owner_key = 'page:' || $3))
     ORDER BY g.source_id, g.owner_key, g.id, i.item_key`, [[...sourceIds], only?.source_id ?? null, only?.slug ?? null]);
}

export async function listInlineVersionTexts(raw: EngineRawRead, pageId: number): Promise<FenceVersionBodyRow[]> {
  const rows = await raw<FenceVersionBodyRow>(`SELECT id::int AS id, compiled_truth, timeline
          FROM page_versions WHERE page_id=$1 AND compiled_truth IS NOT NULL ORDER BY id`, [pageId]);
  return rows.map(row => ({ ...row, id: Number(row.id) }));
}

export async function hasActiveFactText(raw: EngineRawRead, sourceId: string, slug: string, fact: string, visibility: string): Promise<boolean> {
  return (await raw(`SELECT 1 FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND expired_at IS NULL AND fact=$3 AND visibility=$4`, [sourceId, slug, fact, visibility])).length > 0;
}

export async function hasTakeClaim(raw: EngineRawRead, pageId: number, claim: string): Promise<boolean> {
  return (await raw('SELECT 1 FROM takes WHERE page_id=$1 AND claim=$2', [pageId, claim])).length > 0;
}

export async function readFactTrustTier(raw: EngineRawRead, id: number): Promise<string | null> {
  const [row] = await raw<{ trust_tier: string | null }>('SELECT trust_tier FROM facts WHERE id=$1', [id]);
  return row?.trust_tier ?? null;
}

export async function listFenceFactRowNums(raw: EngineRawRead, sourceId: string, slug: string): Promise<number[]> {
  const rows = await raw<{ n: number }>('SELECT row_num AS n FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num IS NOT NULL', [sourceId, slug]);
  return rows.map(r => Number(r.n)).sort((a, b) => a - b);
}

export async function listTakeRowNums(raw: EngineRawRead, pageId: number): Promise<number[]> {
  const rows = await raw<{ n: number }>('SELECT row_num AS n FROM takes WHERE page_id=$1', [pageId]);
  return rows.map(r => Number(r.n)).sort((a, b) => a - b);
}

export async function readLiveFactRowTier(raw: EngineRawRead, sourceId: string, slug: string, rowNum: number, fact: string): Promise<TierRow | null> {
  const [row] = await raw<TierRow>(`SELECT id::int AS id, trust_tier FROM facts
        WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num=$3 AND fact=$4 AND expired_at IS NULL`, [sourceId, slug, rowNum, fact]);
  return row ? { ...row, id: Number(row.id) } : null;
}

export async function readTakeRowTierByClaim(raw: EngineRawRead, pageId: number, rowNum: number, claim: string): Promise<TierRow | null> {
  const [row] = await raw<TierRow>('SELECT id::int AS id, trust_tier FROM takes WHERE page_id=$1 AND row_num=$2 AND claim=$3', [pageId, rowNum, claim]);
  return row ? { ...row, id: Number(row.id) } : null;
}

export async function listFenceRowClaims(raw: EngineRawRead, sourceId: string, slug: string): Promise<FenceRowClaim[]> {
  return raw<FenceRowClaim>(`SELECT row_num, fact, source FROM facts
      WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL`, [sourceId, slug]);
}

export async function countSegmentedVersionsOfPage(raw: EngineRawRead, sourceId: string, slug: string): Promise<number> {
  const [row] = await raw<{ n: number }>(`SELECT count(*)::int AS n FROM page_versions v JOIN pages p ON p.id = v.page_id
    WHERE p.source_id = $1 AND p.slug = $2 AND v.body_storage = 'segmented'`, [sourceId, slug]);
  return Number(row?.n ?? 0);
}

export async function listPageStates(raw: EngineRawRead, sourceId: string, slug: string): Promise<PageStateRow[]> {
  return raw<PageStateRow>(`(SELECT p.compiled_truth, p.timeline, p.frontmatter, p.title, p.type,
             to_jsonb(ARRAY(SELECT t.tag FROM tags t WHERE t.page_id = p.id)) AS tags
        FROM pages p WHERE p.source_id = $1 AND p.slug = $2)
     UNION ALL
     (SELECT v.compiled_truth, v.timeline, v.frontmatter, v.title, v.type, v.tags FROM page_versions v JOIN pages p ON p.id = v.page_id
       WHERE p.source_id = $1 AND p.slug = $2 AND v.compiled_truth IS NOT NULL ORDER BY v.id DESC LIMIT 20)`, [sourceId, slug]);
}

export async function listLiveEntityPages(raw: EngineRawRead, sourceId: string, slugs: readonly string[]): Promise<LiveEntityPageRow[]> {
  const { text, params } = renderFragment(withoutCallerAccess(() => sqlFragment`SELECT p.slug, p.title, p.type, (${trustedSql(privatePagesFilterFragment('p'))}) AS world_readable FROM pages p
        WHERE p.source_id = ${sourceId} AND p.deleted_at IS NULL AND p.slug = ANY(${[...slugs]}::text[]) AND NOT ${trustedSql(retiredPageSql('p'))}`));
  return raw<LiveEntityPageRow>(text, params);
}

export async function listRecordedFenceItemKeys(raw: EngineRawRead, key: GenerationRowKey, itemKeys: readonly string[]): Promise<Array<{ item_key: string }>> {
  return raw<{ item_key: string }>(`SELECT DISTINCT i.item_key FROM derived_generation_items i
      JOIN derived_generations g ON g.id = i.generation_id
     WHERE g.source_id = $1 AND g.kind = $2 AND g.owner_key = $3 AND g.state <> 'held' AND i.action <> 'retired' AND i.item_key = ANY($4::text[])`,
  [key.sourceId, key.kind, key.ownerKey, [...itemKeys]]);
}

export async function hasBodylessPageVersion(raw: EngineRawRead, sourceId: string, slug: string): Promise<boolean> {
  return (await raw(`SELECT 1 FROM page_versions v JOIN pages p ON p.id = v.page_id
      WHERE p.source_id = $1 AND p.slug = $2 AND v.compiled_truth IS NULL LIMIT 1`, [sourceId, slug])).length > 0;
}

export async function listFenceVersionBodies(raw: EngineRawRead, sourceId: string, slug: string, before: number | null, limit: number): Promise<FenceVersionBodyRow[]> {
  return raw<FenceVersionBodyRow>(`SELECT v.id, v.compiled_truth, v.timeline FROM page_versions v
        JOIN pages p ON p.id = v.page_id
       WHERE p.source_id = $1 AND p.slug = $2 AND v.compiled_truth IS NOT NULL AND ($3::bigint IS NULL OR v.id < $3::bigint)
         AND (strpos(v.compiled_truth, 'gbrain:facts:') > 0 OR strpos(COALESCE(v.timeline, ''), 'gbrain:facts:') > 0)
       ORDER BY v.id DESC LIMIT $4`, [sourceId, slug, before, limit]);
}

/** The text and bind numbering differ from master's (it reused `$1` for the source; a fragment binds each use), the statement sent is the same once binds are inlined (test/part7b-72-master-sql-pin.test.ts). */
export async function listHeldHomeRows(raw: EngineRawRead, sourceId: string, days: number): Promise<HeldHomeRow[]> {
  const { text, params } = renderFragment(sqlFragment`SELECT ${trustedSql(ROW_COLUMNS)}, ${trustedSql(PAGE_LIVE)} AS page_exists, f.source_markdown_slug AS from_slug,
      to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS held_since, f.created_at < now() - (${String(days)} || ' days')::interval AS old
     FROM facts f WHERE f.source_id=${sourceId} AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = ${sourceId} AND ${trustedSql(holdingSlugSql('hp.slug'))}) AND f.row_num IS NOT NULL AND f.expired_at IS NULL AND f.dimension IS NULL
      AND f.entity_slug IS NOT NULL AND NOT ${trustedSql(holdingSlugSql('f.entity_slug'))} ORDER BY f.entity_slug, f.id`);
  return raw<HeldHomeRow>(text, params);
}

export async function listOrphanedFenceRows(raw: EngineRawRead, sourceId: string): Promise<Array<{ id: number | string; slug: string }>> {
  return raw<{ id: number | string; slug: string }>(`SELECT f.id, f.source_markdown_slug AS slug FROM facts f WHERE f.source_id=$1 AND f.row_num IS NOT NULL
      AND f.expired_at IS NULL AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL) ORDER BY f.id`, [sourceId]);
}

/** The stored page kind of page `pageId`, live or a tombstone; null when no page has the id (unfenced-facts.ts's segmented fence write). */
export async function readPageKind(raw: EngineRawRead, pageId: number): Promise<PageKind | null> {
  const [row] = await raw<{ page_kind: PageKind | null }>('SELECT page_kind FROM pages WHERE id = $1', [pageId]);
  return row?.page_kind ?? null;
}

export async function readFenceOriginGone(raw: EngineRawRead, sourceId: string, slug: string): Promise<boolean> {
  const rows = await raw<{ deleted: boolean }>('SELECT deleted_at IS NOT NULL AS deleted FROM pages WHERE source_id=$1 AND slug=$2', [sourceId, slug]);
  return !rows.length || rows.every(row => row.deleted);
}

export async function readFenceHoldFiles(raw: EngineRawRead, sourceIds: readonly string[], slugs: readonly string[]): Promise<FenceHoldFileRow[]> {
  return raw<FenceHoldFileRow>(`SELECT source_id, slug, NULLIF(btrim(source_path), '') IS NULL AS database_only FROM pages
      WHERE source_id = ANY($1::text[]) AND slug = ANY($2::text[]) AND deleted_at IS NULL`, [[...sourceIds], [...slugs]]);
}

export async function readRowTrustTier(raw: EngineRawRead, table: RowTrustTable, id: number): Promise<{ trust_tier: string } | null> {
  if (!Object.hasOwn(ROW_TIER_SQL, table)) throw new Error(`readRowTrustTier: unknown table ${String(table)}`);
  const { text, params } = renderFragment(sqlFragment`SELECT trust_tier FROM ${trustedSql(ROW_TIER_SQL[table])} WHERE id = ${id}`);
  const [row] = await raw<{ trust_tier: string }>(text, params);
  return row ?? null;
}

export async function readFactCacheWatermark(raw: EngineRawRead, sourceId: string): Promise<FactCacheWatermarkRow> {
  const [row] = await raw<FactCacheWatermarkRow>(`SELECT count(*)::int AS n, max(withdrawn_at)::text AS at,
       (SELECT md5(coalesce(string_agg(source_id || '/' || rule_id || '/' || prefix || '/' || array_to_string(readable_by, ',') || '/' || revision::text, '|' ORDER BY source_id, rule_id), '')) FROM access_rules)
         || ':' || (SELECT md5(coalesce(string_agg(source_id || '/' || prefix || '/' || reason || '/' || coalesce(revision::text, ''), '|' ORDER BY source_id, prefix, reason), '')) FROM access_pending_coverage) AS rules
     FROM fact_withdrawals WHERE source_id = $1`, [sourceId]);
  return row ?? { n: 0, at: null, rules: null };
}

export async function readTrustGeneration(raw: EngineRawRead): Promise<string> {
  const [row] = await raw<{ generation: string | number | bigint }>('SELECT generation::text AS generation FROM trust_policy_state WHERE id = 1');
  if (row?.generation === undefined || row.generation === null) throw new Error('trust generation unreadable: trust_policy_state has no row');
  return String(row.generation);
}

/** `closeProposal`'s read: the revision of the page a trust proposal targets, null when it targets no page. */
export async function readProposalTargetRevision(raw: EngineRawRead, proposalId: number): Promise<string | null> {
  const [row] = await raw<{ revision: string }>(`SELECT p.knowledge_revision::text AS revision
    FROM trust_proposals t JOIN pages p ON p.id = t.target_id WHERE t.id = $1 AND t.target_table = 'pages'`, [proposalId]);
  return row?.revision ?? null;
}

/** The page-handlers' version read: the whole `page_versions` row of a version of the page, null when there is none. */
export async function readPageVersion(raw: EngineRawRead, versionId: number, pageId: number): Promise<PageVersionRow | null> {
  const [version] = await raw<PageVersionRow>('SELECT * FROM page_versions WHERE id = $1 AND page_id = $2', [versionId, pageId]);
  return version ?? null;
}
