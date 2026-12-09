/**
 * Read-only SQL helpers for gbrain repair backfill-attended (GST-5469 / GST-5452 Item 1).
 *
 * Uses strict keyset-cursor streaming (p.id > after ORDER BY p.id ASC LIMIT batch),
 * never scans body columns directly (segmented pages stream via extractSegmentedPageLinks),
 * and keeps every write in short per-batch addLinksBatch transactions.
 */
import type { BrainEngine } from '../engine.ts';
import { OperationError } from '../ops/contract.ts';
import type { BodyStorage } from '../page-body/types.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import { renderFragment, sqlFragment, trustedSql } from './fragment.ts';

export interface BackfillPersonRow {
  id: number;
  slug: string;
  title: string;
  email: unknown;
  emails: unknown;
  aliases: unknown;
  page_aliases: unknown;
  canonical?: unknown;
  status?: unknown;
  superseded_by?: unknown;
  merged_into?: unknown;
  knowledge_revision: string | null;
}

export interface BackfillRetiredRedirectRow {
  slug: string;
  type: string;
  canonical?: unknown;
  status?: unknown;
  superseded_by?: unknown;
  merged_into?: unknown;
  knowledge_revision: string | null;
}

export interface BackfillOriginRow {
  id: number;
  source_id: string;
  slug: string;
  type: string;
  frontmatter: Record<string, unknown>;
  body_storage: BodyStorage;
  knowledge_revision: string | null;
}

export interface ExistingAttendedRow {
  from_slug: string;
  to_page_id: number;
}

/** Resolve live, non-archived source IDs for backfill. Throws not_found when an explicit source is missing/archived. */
export async function listBackfillSources(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId?: string,
): Promise<string[]> {
  if (sourceId) {
    const q = renderFragment(sqlFragment`
      SELECT id FROM sources
      WHERE id = ${sourceId}
        AND archived IS NOT TRUE
        AND archived_at IS NULL
    `);
    const rows = await engine.executeRaw<{ id: string }>(q.text, q.params);
    if (rows.length === 0) {
      throw new OperationError(
        'not_found',
        `Source '${sourceId}' was not found or is archived.`,
        'List active sources with: gbrain sources list',
      );
    }
    return [rows[0]!.id];
  }
  const q = renderFragment(sqlFragment`
    SELECT id FROM sources
    WHERE archived IS NOT TRUE
      AND archived_at IS NULL
    ORDER BY id ASC
  `);
  const rows = await engine.executeRaw<{ id: string }>(q.text, q.params);
  return rows.map(r => r.id);
}

/** Load all live person records and page_aliases for one source in one query. */
export async function loadSourcePeopleForBackfill(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
): Promise<BackfillPersonRow[]> {
  const q = renderFragment(sqlFragment`
    SELECT p.id::int AS id,
           p.slug,
           p.title,
           p.frontmatter->>'email' AS email,
           p.frontmatter->'emails' AS emails,
           p.frontmatter->'aliases' AS aliases,
           pa.page_aliases,
           p.frontmatter->'canonical' AS canonical,
           p.frontmatter->'status' AS status,
           p.frontmatter->'superseded_by' AS superseded_by,
           p.frontmatter->'merged_into' AS merged_into,
           p.knowledge_revision::text AS knowledge_revision
    FROM pages p
    LEFT JOIN (
      SELECT source_id, slug, jsonb_agg(COALESCE(alias_text, alias_norm)) AS page_aliases
      FROM page_aliases
      WHERE source_id = ${sourceId}
      GROUP BY source_id, slug
    ) pa ON pa.source_id = p.source_id AND pa.slug = p.slug
    WHERE p.source_id = ${sourceId}
      AND p.deleted_at IS NULL
      AND p.type = 'person'
    ORDER BY p.id ASC
  `);
  return engine.executeRaw<BackfillPersonRow>(q.text, q.params);
}

/** Load retired non-person pages for one source so multi-hop person redirects through intermediate hops resolve and fence cleanly. */
export async function loadSourceRetiredRedirectsForBackfill(
  engine: Pick<BrainEngine, 'executeRaw'>,
  sourceId: string,
): Promise<BackfillRetiredRedirectRow[]> {
  const q = renderFragment(sqlFragment`
    SELECT p.slug,
           p.type,
           p.frontmatter->'canonical' AS canonical,
           p.frontmatter->'status' AS status,
           p.frontmatter->'superseded_by' AS superseded_by,
           p.frontmatter->'merged_into' AS merged_into,
           p.knowledge_revision::text AS knowledge_revision
    FROM pages p
    WHERE p.source_id = ${sourceId}
      AND p.deleted_at IS NULL
      AND p.type <> 'person'
      AND ${trustedSql(retiredPageSql('p'))}
    ORDER BY p.id ASC
  `);
  return engine.executeRaw<BackfillRetiredRedirectRow>(q.text, q.params);
}

/**
 * Fetch one keyset-paginated batch of attendance-origin pages (p.id > afterId).
 * Matches isAttendanceOriginPage in src/core/attendance-extraction.ts.
 * Never projects body columns so segmented pages stay safe and metadata stays light.
 */
export async function loadAttendanceOriginBatch(
  engine: Pick<BrainEngine, 'executeRaw'>,
  opts: { sourceIds: string[]; afterId: number; batchSize: number },
): Promise<BackfillOriginRow[]> {
  if (opts.sourceIds.length === 0 || opts.batchSize <= 0) return [];
  const q = renderFragment(sqlFragment`
    SELECT p.id::int AS id,
           p.source_id,
           p.slug,
           p.type,
           COALESCE(p.frontmatter, '{}'::jsonb) AS frontmatter,
           p.body_storage,
           p.knowledge_revision::text AS knowledge_revision
    FROM pages p
    WHERE p.deleted_at IS NULL
      AND NOT ${trustedSql(retiredPageSql('p'))}
      AND p.source_id = ANY(${opts.sourceIds}::text[])
      AND p.id > ${opts.afterId}
      AND (p.frontmatter IS NULL OR NOT (p.frontmatter ? 'quarantine'))
      AND COALESCE(p.links_extract_failure->>'state', '') <> 'held'
      AND (
        lower(p.type) IN ('meeting', 'transcript', 'conversation', 'call')
        OR (
          lower(p.type) = 'source'
          AND (
            lower(COALESCE(p.frontmatter->>'subtype', '')) IN ('meeting', 'transcript', 'call')
            OR lower(COALESCE(p.frontmatter->>'legacy_type', '')) IN ('meeting', 'transcript', 'call')
            OR lower(p.slug) LIKE 'meetings/%'
            OR lower(p.slug) LIKE 'meeting/%'
            OR lower(p.slug) LIKE 'transcripts/%'
            OR lower(p.slug) LIKE 'transcript/%'
            OR lower(p.slug) LIKE 'calls/%'
          )
        )
        OR (
          lower(p.type) = 'note'
          AND lower(COALESCE(p.frontmatter->>'legacy_type', '')) IN ('meeting', 'transcript', 'call')
        )
      )
    ORDER BY p.id ASC
    LIMIT ${opts.batchSize}
  `);
  const rows = await engine.executeRaw<BackfillOriginRow>(q.text, q.params);
  return rows.map(row => ({
    ...row,
    id: Number(row.id),
    frontmatter: row.frontmatter && typeof row.frontmatter === 'object' ? row.frontmatter : {},
  }));
}

/** Load existing canonical attended (from_slug, to_page_id) pairs for only this batch's origins. */
export async function loadExistingAttendedPairs(
  engine: Pick<BrainEngine, 'executeRaw'>,
  originPageIds: number[],
): Promise<Set<string>> {
  if (originPageIds.length === 0) return new Set();
  const q = renderFragment(sqlFragment`
    SELECT f.slug AS from_slug, l.to_page_id::int AS to_page_id
    FROM links l
    JOIN pages f ON f.id = l.from_page_id
    JOIN pages t ON t.id = l.to_page_id
    WHERE l.to_page_id = ANY(${originPageIds}::bigint[])
      AND f.source_id = t.source_id
      AND l.link_type = 'attended'
  `);
  const rows = await engine.executeRaw<ExistingAttendedRow>(q.text, q.params);
  return new Set(rows.map(row => `${Number(row.to_page_id)}\0${row.from_slug}`));
}

/**
 * Inside the apply transaction, lock (FOR SHARE) and confirm which origins still hold
 * the exact knowledge_revision read before extraction.
 */
export async function loadUnchangedOriginKeys(
  tx: Pick<BrainEngine, 'executeRaw'>,
  origins: ReadonlyArray<{ sourceId: string; slug: string; revision: string | null }>,
): Promise<Set<string>> {
  if (origins.length === 0) return new Set();
  const sourceIds = origins.map(o => o.sourceId);
  const slugs = origins.map(o => o.slug);
  const revisions = origins.map(o => o.revision);
  const q = renderFragment(sqlFragment`
    SELECT p.source_id, p.slug
    FROM unnest(${sourceIds}::text[], ${slugs}::text[], ${revisions}::text[]) AS v(source_id, slug, expected_rev)
    JOIN pages p
      ON p.source_id = v.source_id
     AND p.slug = v.slug
    WHERE p.deleted_at IS NULL
      AND NOT ${trustedSql(retiredPageSql('p'))}
      AND p.knowledge_revision::text IS NOT DISTINCT FROM v.expected_rev
      AND (p.frontmatter IS NULL OR NOT (p.frontmatter ? 'quarantine'))
      AND COALESCE(p.links_extract_failure->>'state', '') <> 'held'
    ORDER BY p.source_id, p.slug
    FOR SHARE OF p
  `);
  const rows = await tx.executeRaw<{ source_id: string; slug: string }>(q.text, q.params);
  return new Set(rows.map(row => `${row.source_id}\0${row.slug}`));
}

/** Inside the apply transaction, lock (FOR SHARE) and confirm person endpoints are still live with unchanged revision. */
export async function loadLivePersonEndpointKeys(
  tx: Pick<BrainEngine, 'executeRaw'>,
  people: ReadonlyArray<{ sourceId: string; slug: string; revision: string | null }>,
): Promise<Set<string>> {
  if (people.length === 0) return new Set();
  const sourceIds = people.map(p => p.sourceId);
  const slugs = people.map(p => p.slug);
  const revisions = people.map(p => p.revision);
  const q = renderFragment(sqlFragment`
    SELECT p.source_id, p.slug
    FROM unnest(${sourceIds}::text[], ${slugs}::text[], ${revisions}::text[]) AS v(source_id, slug, expected_rev)
    JOIN pages p
      ON p.source_id = v.source_id
     AND p.slug = v.slug
    WHERE p.deleted_at IS NULL
      AND p.type = 'person'
      AND NOT ${trustedSql(retiredPageSql('p'))}
      AND p.knowledge_revision::text IS NOT DISTINCT FROM v.expected_rev
    ORDER BY p.source_id, p.slug
    FOR SHARE OF p
  `);
  const rows = await tx.executeRaw<{ source_id: string; slug: string }>(q.text, q.params);
  return new Set(rows.map(row => `${row.source_id}\0${row.slug}`));
}

/** Inside the apply transaction, lock (FOR SHARE) and confirm every traversed retired redirect hop still holds its revision. */
export async function loadUnchangedRetiredPersonKeys(
  tx: Pick<BrainEngine, 'executeRaw'>,
  people: ReadonlyArray<{ sourceId: string; slug: string; revision: string | null }>,
): Promise<Set<string>> {
  if (people.length === 0) return new Set();
  const sourceIds = people.map(p => p.sourceId);
  const slugs = people.map(p => p.slug);
  const revisions = people.map(p => p.revision);
  const q = renderFragment(sqlFragment`
    SELECT p.source_id, p.slug
    FROM unnest(${sourceIds}::text[], ${slugs}::text[], ${revisions}::text[]) AS v(source_id, slug, expected_rev)
    JOIN pages p
      ON p.source_id = v.source_id
     AND p.slug = v.slug
    WHERE p.deleted_at IS NULL
      AND ${trustedSql(retiredPageSql('p'))}
      AND p.knowledge_revision::text IS NOT DISTINCT FROM v.expected_rev
    ORDER BY p.source_id, p.slug
    FOR SHARE OF p
  `);
  const rows = await tx.executeRaw<{ source_id: string; slug: string }>(q.text, q.params);
  return new Set(rows.map(row => `${row.source_id}\0${row.slug}`));
}
