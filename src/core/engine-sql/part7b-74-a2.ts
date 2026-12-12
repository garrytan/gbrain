/** Part 7b (7.4, group a2): the repair-preview reads the callers ran through `executeRaw` on master, moved with their text and binds. */
import type { EngineRawRead } from './cli-reads-ops.ts';
import type { FactAttribution } from '../engine.ts';
import type { FactPreimage } from '../generations/adapters/fact-rows.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';

/** The source prefix of conversation-extractor facts. */
export const EXTRACTOR_FACTS_SOURCE_PREFIX = 'cli:extract-conversation-facts';
export { PART7B_74_A2_DOCTOR_MEMBERS } from './part7b-74-a2-doctor-members.ts';
/** The withdrawal builders' text for the aliases the unwithdrawn read uses, spelled out so the statement splices no builder call (test/part7b-74-a2-master-sql-pin.test.ts asserts each equals the builder's output). */
export const LATERAL_FINGERPRINTS_SQL = `CROSS JOIN LATERAL (SELECT gbrain_fact_fingerprint(f.fact) AS fp, gbrain_fact_fingerprint_v1(f.fact) AS fp_v1 OFFSET 0) fp`;
export const IS_WITHDRAWN_BY_COVERAGE_SQL = `(EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END) AND w.fact_hash = fp.fp) OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id = f.source_id AND w.visibility = f.visibility AND (CASE WHEN starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') THEN w.subject = f.source_markdown_slug
    ELSE (w.subject = '*' OR w.subject = COALESCE(f.entity_slug, '*') OR (COALESCE(strpos(f.entity_slug, '/') = 0 AND NOT EXISTS (SELECT 1 FROM pages unbacked_page
    WHERE unbacked_page.source_id = f.source_id AND unbacked_page.slug = f.entity_slug AND unbacked_page.deleted_at IS NULL), false) AND NOT (starts_with(w.subject, 'memory/members/') OR w.subject = 'memory/scope')) OR ((starts_with(COALESCE(f.source_markdown_slug, ''), 'memory/members/') OR COALESCE(f.source_markdown_slug, '') = 'memory/scope') AND w.subject = f.source_markdown_slug)) END) AND w.fact_hash = fp.fp_v1))`;
const send = <R>(raw: EngineRawRead, fragment: SqlFragment) => { const { text, params } = renderFragment(fragment); return raw<R>(text, params); };

// duplicate-facts (src/core/repair/duplicate-facts.ts findDuplicateFacts)
export interface DuplicateFactRow {
  id: number | string; source_id: string; visibility: string; fp: string; fact: string; entity_slug: string | null;
  fenced: boolean; row_num: number | string | null; source_markdown_slug: string | null; speaker: string;
}

/** Active, valid, unsuperseded facts of these sources (less `excludedSources`) that share a source, visibility, speaker and fingerprint with another, in group order. */
export async function listDuplicateFactRows(raw: EngineRawRead, sourceIds: string[], excludedSources: string[]): Promise<DuplicateFactRow[]> {
  const rows = await raw<DuplicateFactRow>(`
    SELECT * FROM (
      SELECT f.id, f.source_id, f.visibility, gbrain_fact_fingerprint(f.fact) AS fp, f.fact, f.entity_slug, f.row_num, f.source_markdown_slug, f.created_at,
             COALESCE(f.attributed_to, '') AS speaker,
             (f.row_num IS NOT NULL AND f.source_markdown_slug IS NOT NULL AND COALESCE(f.source, '') NOT LIKE 'cli:%') AS fenced,
             count(*) OVER (PARTITION BY f.source_id, f.visibility, COALESCE(f.attributed_to, ''), gbrain_fact_fingerprint(f.fact)) AS n
        FROM facts f
       WHERE f.source_id = ANY($1::text[]) AND f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())
         AND f.superseded_by IS NULL AND COALESCE(f.source, '') <> ALL($2::text[])
    ) d WHERE d.n > 1
    ORDER BY d.source_id, d.visibility, d.fp, d.speaker, d.fenced DESC, d.created_at, d.id`, [sourceIds, excludedSources]);
  // The statement's `SELECT *` also returns `created_at` (the order) and `n` (the filter); a row keeps the columns its caller reads.
  return rows.map(r => ({ id: r.id, source_id: r.source_id, visibility: r.visibility, fp: r.fp, fact: r.fact, entity_slug: r.entity_slug, fenced: r.fenced,
    row_num: r.row_num, source_markdown_slug: r.source_markdown_slug, speaker: r.speaker }));
}

// extractor-facts (src/core/repair/extractor-facts.ts classifyExtractorFacts, restorePageFacts)
export interface ExtractorFactRow {
  id: number | string; source_id: string; slug: string; fact: string; visibility: string; entity_slug: string | null;
  superseded: boolean; expired_at: string; page_id: number | string | null; page_deleted: boolean | null;
  withdrawn: boolean; active_duplicate: boolean; fence_history: boolean; fingerprint: string;
  receipt: string | null; receipt_consumer: string | null;
}

/** Expired fenceless extractor facts of these sources (or of one page) with their page, withdrawal, duplicate, fence and receipt evidence, in (source, page, id) order. */
export function listExtractorFactsForClassification(raw: EngineRawRead, sourceIds: string[], slug: string | null): Promise<ExtractorFactRow[]> {
  return send<ExtractorFactRow>(raw, sqlFragment`
    WITH cand AS MATERIALIZED (
      SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact, f.visibility, f.entity_slug, f.expired_at AS expired,
             f.superseded_by IS NOT NULL AS superseded, gbrain_fact_fingerprint(f.fact) AS fingerprint,
             gbrain_fact_fingerprint_v1(f.fact) AS fingerprint_v1
        FROM facts f
       WHERE f.source_id=ANY(${sourceIds}::text[]) AND f.source LIKE 'cli:extract-conversation-facts%'
         AND f.expired_at IS NOT NULL AND f.row_num IS NULL AND f.source_markdown_slug IS NOT NULL
         AND COALESCE(f.context, '') NOT LIKE '%retired: conversation-labels%'
         AND (${slug}::text IS NULL OR f.source_markdown_slug=${slug}::text)
    ), receipts AS (
      SELECT DISTINCT ON (r.source_id, r.slug, r.completed_at) r.source_id, r.slug, r.completed_at,
             r.request_id::text AS request_id, r.consumer_version
        FROM persistence_requests r
        JOIN (SELECT DISTINCT source_id, slug, expired FROM cand) k
          ON k.source_id=r.source_id AND k.slug=r.slug AND k.expired=r.completed_at
       WHERE r.state='committed'
       ORDER BY r.source_id, r.slug, r.completed_at, r.sequence
    ), fenced AS (
      SELECT DISTINCT g.source_id, g.source_markdown_slug AS slug FROM facts g
        JOIN (SELECT DISTINCT source_id, slug FROM cand) k ON k.source_id=g.source_id AND k.slug=g.source_markdown_slug
       WHERE COALESCE(g.source,'') NOT LIKE 'cli:extract-conversation-facts%'
    )
    SELECT c.id, c.source_id, c.slug, c.fact, c.visibility, c.entity_slug, c.superseded, c.fingerprint,
           to_char(c.expired AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_at,
           p.id AS page_id, p.deleted_at IS NOT NULL AS page_deleted,
           (EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=c.source_id AND w.visibility=c.visibility
             AND w.fact_hash=c.fingerprint AND (w.subject='*' OR w.subject=c.entity_slug))
            OR EXISTS (SELECT 1 FROM fact_withdrawals w WHERE w.source_id=c.source_id AND w.visibility=c.visibility
             AND w.fact_hash=c.fingerprint_v1 AND (w.subject='*' OR w.subject=c.entity_slug))) AS withdrawn,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id=c.source_id AND a.visibility=c.visibility
             AND gbrain_fact_fingerprint(a.fact)=c.fingerprint AND a.source_markdown_slug=c.slug AND a.expired_at IS NULL
             AND a.entity_slug IS NOT DISTINCT FROM c.entity_slug) AS active_duplicate,
           fenced.slug IS NOT NULL AS fence_history,
           r.request_id AS receipt, r.consumer_version AS receipt_consumer
      FROM cand c
      LEFT JOIN pages p ON p.source_id=c.source_id AND p.slug=c.slug
      LEFT JOIN receipts r ON r.source_id=c.source_id AND r.slug=c.slug AND r.completed_at=c.expired
      LEFT JOIN fenced ON fenced.source_id=c.source_id AND fenced.slug=c.slug
     ORDER BY c.source_id, c.slug, c.id`);
}

/** The live page at the slug, its body (null for a segmented page) and the largest fact row number it holds. */
export interface FactRestorePage { id: number; compiled_truth: string | null; max_row: number | null }

/** The live page of the slug with the largest fact row number it holds; null for none. */
export async function readFactRestorePage(raw: EngineRawRead, sourceId: string, slug: string): Promise<FactRestorePage | null> {
  const [row] = await raw<{ id: number | string; compiled_truth: string | null; max_row: number | string | null }>(
    `SELECT p.id, p.compiled_truth, (SELECT MAX(row_num) FROM facts WHERE source_id=$1 AND source_markdown_slug=$2) AS max_row
       FROM pages p WHERE p.source_id=$1 AND p.slug=$2 AND p.deleted_at IS NULL`, [sourceId, slug]);
  return row ? { id: Number(row.id), compiled_truth: row.compiled_truth, max_row: row.max_row === null ? null : Number(row.max_row) } : null;
}

// fact-claim-dates (src/core/repair/fact-claim-dates.ts buildPlan)
export interface FactClaimDayRow {
  id: number | string; entity_slug: string | null; fact: string; row_num: number | string | null; source_markdown_slug: string | null;
  valid_from: string; valid_until_day: string | null;
}

/** The active facts of a source whose `valid_from` falls on the UTC day `day` (`YYYY-MM-DD`), in id order. */
export function listFactsOnValidDay(raw: EngineRawRead, sourceId: string, day: string): Promise<FactClaimDayRow[]> {
  return raw<FactClaimDayRow>(`SELECT f.id, f.entity_slug, f.fact, f.row_num, f.source_markdown_slug, f.valid_from::text AS valid_from,
        to_char(f.valid_until AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS valid_until_day
      FROM facts f WHERE f.source_id = $1 AND f.expired_at IS NULL AND (f.valid_from AT TIME ZONE 'UTC')::date = $2::date ORDER BY f.id`, [sourceId, day]);
}

// url-clone-fences (src/core/repair/url-clone-fences.ts pageOf)
/** The live page of a source recorded at `path` (the lowest id), or null. */
export async function readLivePageByPath(raw: EngineRawRead, sourceId: string, path: string): Promise<{ id: number | string; slug: string } | null> {
  const [row] = await raw<{ id: number | string; slug: string }>(
    'SELECT id, slug FROM pages WHERE source_id = $1 AND source_path = $2 AND deleted_at IS NULL ORDER BY id LIMIT 1', [sourceId, path]);
  return row ?? null;
}

// unwithdrawn-facts (src/core/repair/unwithdrawn-facts.ts classifyUnwithdrawnFacts)
export interface UnwithdrawnFactRow {
  id: number | string; source_id: string; slug: string; fact: string; visibility: string; entity_slug: string | null; attributed_to: FactAttribution | null; superseded: boolean;
  generation_id: number | string; generation: number | string; retired_at: string; expired_at: string; preimage: FactPreimage;
  page_id: number | string | null; page_deleted: boolean | null; history_gap: boolean | null; withdrawn: boolean; active_duplicate: boolean; fingerprint: string;
}

/** Facts a facts-fence generation (`fenceKind`) retired that no withdrawal covers, in (source, page, id) order. */
export function listUnwithdrawnFacts(raw: EngineRawRead, sourceIds: string[], slug: string | null, fenceKind: string): Promise<UnwithdrawnFactRow[]> {
  return send<UnwithdrawnFactRow>(raw, sqlFragment`
    WITH retired AS (
      SELECT DISTINCT ON ((i.preimage->>'id')::bigint) (i.preimage->>'id')::bigint AS fact_id, g.id AS generation_id, g.generation, g.source_id,
             substr(g.owner_key, 6) AS slug, to_char(g.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS retired_at, i.preimage
        FROM derived_generation_items i JOIN derived_generations g ON g.id = i.generation_id
       WHERE g.kind = ${fenceKind} AND g.source_id = ANY(${sourceIds}::text[]) AND g.state <> 'held' AND i.action = 'retired' AND left(g.owner_key, 5) = 'page:'
         AND jsonb_typeof(i.preimage) = 'object' AND i.preimage ? 'id' AND i.preimage->>'expired_at' IS NULL AND i.preimage->>'row_num' IS NOT NULL
         AND (${slug}::text IS NULL OR g.owner_key = 'page:' || ${slug}::text)
       ORDER BY (i.preimage->>'id')::bigint, g.id DESC
    )
    SELECT f.id, r.source_id, r.slug, f.fact, f.visibility, f.entity_slug, f.attributed_to, f.superseded_by IS NOT NULL AS superseded, r.generation_id, r.generation,
           r.retired_at, to_char(f.expired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS expired_at, r.preimage, fp.fp AS fingerprint,
           p.id AS page_id, p.deleted_at IS NOT NULL AS page_deleted, p.version_history_gap_at IS NOT NULL AS history_gap,
           ${trustedSql(IS_WITHDRAWN_BY_COVERAGE_SQL)} AS withdrawn,
           EXISTS (SELECT 1 FROM facts a WHERE a.source_id = f.source_id AND a.source_markdown_slug = r.slug
             AND a.expired_at IS NULL AND (a.valid_until IS NULL OR a.valid_until > now())
             AND gbrain_fact_fingerprint(a.fact) = fp.fp AND a.entity_slug IS NOT DISTINCT FROM f.entity_slug
             AND (a.attributed_to IS NULL OR f.attributed_to IS NULL OR a.attributed_to = f.attributed_to)) AS active_duplicate
      FROM retired r
      JOIN facts f ON f.id = r.fact_id AND f.source_id = r.source_id
      ${trustedSql(LATERAL_FINGERPRINTS_SQL)}
      LEFT JOIN pages p ON p.source_id = r.source_id AND p.slug = r.slug
     WHERE f.expired_at IS NOT NULL AND f.row_num IS NULL AND f.fact = r.preimage->>'fact' AND f.visibility = r.preimage->>'visibility'
       AND COALESCE(f.source, '') NOT LIKE 'cli:extract-conversation-facts%'
     ORDER BY r.source_id, r.slug, f.id`);
}
