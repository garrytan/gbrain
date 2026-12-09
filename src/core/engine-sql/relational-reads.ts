/**
 * The page reads of the relational recall arm (search/relational-recall.ts) and the evidence date header
 * (search/evidence-date.ts). One SQL implementation for both engines; each statement text is the one those callers
 * sent through `executeRaw`. The decisions (which seeds to resolve, what to hydrate, how to date a row) stay in the
 * callers.
 */
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import type { PageReadPolicy } from '../types.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { buildVisibilityClause } from '../search/sql-ranking.ts';
import { boundedBodyPrefixSql } from '../page-window/bounded-lead.ts';
import { retiredPageSql } from '../entities/resolve.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';

/** A (source_id, slug) page reference. */
export interface PageRefRow { source_id: string; slug: string }

const REFS_JOIN = `JOIN unnest($1::text[], $2::text[]) AS refs(source_id, slug)
       ON p.source_id = refs.source_id AND p.slug = refs.slug`;

const refParams = (refs: readonly PageRefRow[]): unknown[] => [refs.map(ref => ref.source_id), refs.map(ref => ref.slug)];

/**
 * The refs that name a live, unquarantined page of an unarchived source which `policy` admits (its source scope,
 * private-page filter and trust floor; `pageReadFilter` live), in no set order. A ref listed twice answers twice.
 */
export async function readAdmittedPageRefs(raw: EngineRawRead, refs: readonly PageRefRow[], policy: PageReadPolicy): Promise<PageRefRow[]> {
  if (!refs.length) return [];
  const params = refParams(refs);
  const filter = pageReadFilter('p', policy, params, true);
  return raw<PageRefRow>(
    `SELECT p.source_id, p.slug FROM pages p
     ${REFS_JOIN} WHERE ${filter}`, params,
  );
}

const DATE_FIELDS_HEAD = `SELECT p.source_id, p.slug, p.frontmatter, p.import_filename FROM pages p
     JOIN unnest($1::text[], $2::text[]) AS w(source_id, slug) ON p.source_id = w.source_id AND p.slug = w.slug WHERE `;

/** A page's observation-date inputs: its frontmatter (a JSON object or its text) and import filename. */
export interface PageDateFieldsRow { source_id: string; slug: string; frontmatter: unknown; import_filename: string | null }

/**
 * The observation-date inputs of the refs' pages that `policy` admits (as `readAdmittedPageRefs`), in no set order
 * (search/evidence-date.ts `factObservationDates`). A ref listed twice answers twice.
 */
export async function readAdmittedPageDateFields(raw: EngineRawRead, refs: readonly PageRefRow[], policy: PageReadPolicy): Promise<PageDateFieldsRow[]> {
  if (!refs.length) return [];
  const params = refParams(refs);
  const filter = pageReadFilter('p', policy, params, true);
  return raw<PageDateFieldsRow>(`${DATE_FIELDS_HEAD}${filter}`, params);
}

/** A page's observation-date inputs by id (`readPageDateFieldsByIds`). */
export interface PageDateFieldsByIdRow { id: number; slug: string; frontmatter: unknown; import_filename: string | null }

/**
 * The observation-date inputs of each of `ids` that names a page row (a soft-deleted page included: the SQL sets no
 * filter), in no set order (search/evidence-date.ts `loadPageDateHeaders`, for page hits already read under the
 * caller's policy).
 */
export async function readPageDateFieldsByIds(raw: EngineRawRead, ids: readonly number[]): Promise<PageDateFieldsByIdRow[]> {
  if (!ids.length) return [];
  const rows = await raw<{ id: number | string; slug: string; frontmatter: unknown; import_filename: string | null }>(
    'SELECT id, slug, frontmatter, import_filename FROM pages WHERE id = ANY($1::int[])', [[...ids]]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

/** A page the walk reached: its title, type and bounded body prefix (`boundedBodyPrefixSql`). */
export interface RelationalPageRow { page_id: number; slug: string; source_id: string; title: string; type: string; synopsis: string | null }

/**
 * The refs that name a page `policy` admits (its source scope, private-page filter and trust floor; `pageReadFilter`)
 * and the search visibility clause shows (live, served text projection, unarchived source, unquarantined, no pinned
 * question, and the private-page filter when `policy.excludePrivate`), with the first 65536 code points of the body,
 * in no set order. A ref listed twice answers twice. Slug prefixes the caller hard-excludes are its own filter.
 */
export async function readPageSynopses(raw: EngineRawRead, refs: readonly PageRefRow[], policy?: PageReadPolicy): Promise<RelationalPageRow[]> {
  if (!refs.length) return [];
  const params = refParams(refs);
  const filter = pageReadFilter('p', policy, params);
  const rows = await raw<RelationalPageRow & { page_id: number | string }>(
    `SELECT p.id AS page_id, p.slug, p.source_id, p.title, p.type,
            ${boundedBodyPrefixSql('p')} AS synopsis
     FROM pages p
     JOIN sources s ON s.id = p.source_id
     ${REFS_JOIN}
     WHERE ${filter} ${buildVisibilityClause('p', 's', { excludePrivate: policy?.excludePrivate, requireSafeChunks: false })}`,
    params,
  );
  return rows.map(r => ({ ...r, page_id: Number(r.page_id) }));
}

/** The pages a `meeting` title seed also names: meeting-like source pages and legacy meeting notes. */
const ATTENDANCE_META_CLAUSE = " OR (type = 'source' AND (lower(COALESCE(frontmatter->>'subtype','')) IN ('meeting','transcript','call') OR lower(COALESCE(frontmatter->>'legacy_type','')) IN ('meeting','transcript','call') OR lower(slug) LIKE 'meetings/%' OR lower(slug) LIKE 'meeting/%' OR lower(slug) LIKE 'transcripts/%' OR lower(slug) LIKE 'transcript/%' OR lower(slug) LIKE 'calls/%')) OR (type = 'note' AND lower(COALESCE(frontmatter->>'legacy_type','')) IN ('meeting','transcript','call'))";

// The statement's $1 sourceId, $2 types and $3 title, as static text (check:engine-sql-dynamic).
const SEED_HEAD = 'SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND ';
const SEED_TYPES = ' AND (type = ANY($2::text[])';
const SEED_TITLE = `)
           AND lower(title) = lower($3) AND NOT `;

/**
 * At most two slugs of live, unretired (`retiredPageSql`) pages of `sourceId` whose type is one of `types` (or, when
 * `types` names `meeting`, a meeting-like page) and whose title equals `title` case-insensitively (`lower`), in no set
 * order. The relational arm uses a lone match as the seed when entity resolution only slugified the phrase.
 */
export async function readSeedTitleSlugs(raw: EngineRawRead, sourceId: string, types: readonly string[], title: string): Promise<string[]> {
  const attendanceMetaClause = types.includes('meeting') ? ATTENDANCE_META_CLAUSE : '';
  const rows = await raw<{ slug: string }>(
    `${SEED_HEAD}${rederiveHiddenSql('pages', 'pages')}${SEED_TYPES}${attendanceMetaClause}${SEED_TITLE}${retiredPageSql('pages')} LIMIT 2`,
    [sourceId, [...types], title]);
  return rows.map(row => row.slug);
}
