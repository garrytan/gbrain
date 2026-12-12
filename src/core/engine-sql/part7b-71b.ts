/**
 * Part 7b (7.1 cycle, held, recall and other fact reads): the statements their callers ran through `executeRaw` on master
 * (509054b0be), moved here with the same text and binds. Reads already moved by 7a are imported from facts-purge.ts and
 * facts-trust.ts by the facade, not repeated.
 */
import type { BodyStorage } from '../page-body/types.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { holdingSlugSql } from '../facts-fence.ts';
import { pageReadFilter } from '../search/read-policy-sql.ts';
import { renderFragment, sqlFragment, trustedSql, type SqlFragment } from './fragment.ts';
import type { PageReadScope } from '../types.ts';
import type { UnfencedFactRow } from '../facts/unfenced-facts.ts';
import { FACTS_FENCE_BEGIN } from '../facts-fence.ts';
import { DUE, OWNS_FENCE_ROWS, type FactsReconcileBacklogRows, type HeldFactRow, type StruckHeldRow } from './facts-purge.ts';
import type { EngineRawRead } from './cli-reads-ops.ts';
import { eligibleFactEmbeddingBase, notWithdrawnEmbeddingFactSql, staleFactEmbedding, OVERSIZED_SCAN_CAP } from '../facts/embedding-identity.ts';
import { AUDIT_ROW_SOURCES } from '../facts/audit-sources.ts';
import { factFingerprintsLateralSql } from '../facts/withdrawal-join-sql.ts';

/** How many source tags a bulk day reports, most frequent first. */
export const TOP_SOURCES = 5;
/** The claim's only date token: a YYYY-MM-DD not adjacent to another digit. */
export const DATE_TOKEN = '(^|[^0-9])([0-9]{4}-[0-9]{2}-[0-9]{2})(?![0-9])';
export const ISO_DATE = '[0-9]{4}-[0-9]{2}-[0-9]{2}';
/** A date that dates a referenced document, not the fact (#9886). */
export const DATE_IN_REFERENCE = `\\[\\[[^\\]\\r\\n]*[0-9]{4}-[0-9]{2}-[0-9]{2}|\\]\\((?:[^()\\r\\n]|\\([^()\\r\\n]*\\))*[0-9]{4}-[0-9]{2}-[0-9]{2}|[0-9]{4}-[0-9]{2}-[0-9]{2}[ \\t]*[\\u300C\\u300E\\u300A\\u201C"]`;
export const EARLIEST = '1900-01-01';

export interface ExtractionOutcomeRow { slug: string; source: string; source_session: string | null; context: string | null }
export interface FenceCliRow { row_num: number; fact: string; visibility: string; expired: boolean }
export interface FenceRowGroupRow { source_id: string; source_markdown_slug: string; row_nums: number[]; cli_rows: FenceCliRow[] | string; all_expired: boolean }
export interface LegacyPendingRow { entity_slug: string; n: number | string }
export interface BulkDayRule { min_facts: number; min_share: number; min_entities: number }
export interface BulkDayRow {
  source_id: string; day: string; facts: number | string; entities: number | string; source_facts: number | string;
  top_sources: Array<{ source: string; facts: number | string }> | string | null; dated_claims: number | string;
}
export interface FenceRowSupersession { id: number | string; row_num: number | string; expired_at: Date | string | null; superseded_by: number | string | null }
export interface DeletedPageBodyRow { compiled_truth: string | null; timeline: string | null; body_storage: BodyStorage | null }
/** A held fact row of the facts-home scan: the unfenced columns plus the age cutoff and the holding page. */
export type HomeHeldFactRow = UnfencedFactRow & { held_since: string; old: boolean; from_slug: string };
export interface FactSourcePageRow { id: number; page_id: number; slug: string; title: string | null; type: string | null }
export interface FactHoldingRefRow { id: number; source_id: string; slug: string | null; entity_slug: string | null }
export interface TypedClaimFactRow {
  id: number; source_markdown_slug: string; source_id: string; entity_slug: string; claim_metric: string; claim_period: string | null; valid_from: Date | string | null;
}
export interface FactWrittenDateRow { id: number | string; d: string }

/**
 * Another module's statement text that carries `$n` placeholders (pageReadFilter's, the embedding-identity predicates), as a
 * fragment: each placeholder binds `binds[n - 1]` where it stands, and renderFragment numbers the values in textual order.
 */
function importedSql(text: string, binds: readonly unknown[] = []): SqlFragment {
  const pieces = text.split(/\$(\d+)/);
  const strings: string[] = [];
  const values: unknown[] = [];
  pieces.forEach((piece, i) => {
    if (i % 2 === 0) { strings.push(piece); return; }
    const n = Number(piece);
    if (!Number.isSafeInteger(n) || n < 1 || n > binds.length) throw new Error(`importedSql: placeholder number ${piece} has no bound value`);
    values.push(binds[n - 1]);
  });
  return sqlFragment(Object.assign(strings, { raw: strings }) as unknown as TemplateStringsArray, ...values);
}

/** Runs `fragment` through `raw`: the text is numbered at render, the values are its binds. */
function run<T>(raw: EngineRawRead, fragment: SqlFragment): Promise<T[]> {
  const { text, params } = renderFragment(fragment);
  return raw<T>(text, params);
}

export async function listFreshExtractionOutcomes(raw: EngineRawRead, sourceId: string, slugs: string[], sources: string[], preferredSource: string): Promise<ExtractionOutcomeRow[]> {
  return raw<ExtractionOutcomeRow>(
    `SELECT source_markdown_slug AS slug, source, source_session, context
       FROM facts
      WHERE source_id = $1
        AND source_markdown_slug = ANY($2::text[])
        AND source = ANY($3::text[]) AND expired_at IS NULL
      ORDER BY source_markdown_slug,
        CASE WHEN source = $4 THEN 0 ELSE 1 END`,
    [sourceId, slugs, sources, preferredSource],
  );
}

export async function listFenceRowGroups(raw: EngineRawRead): Promise<FenceRowGroupRow[]> {
  return raw<FenceRowGroupRow>(
    `SELECT source_id,
              source_markdown_slug,
              COALESCE(array_agg(row_num ORDER BY row_num) FILTER (WHERE COALESCE(source, '') NOT LIKE 'cli:extract-conversation-facts%'), ARRAY[]::integer[]) AS row_nums,
              COALESCE(
                json_agg(
                  json_build_object('row_num', row_num, 'fact', fact, 'visibility', visibility, 'expired', expired_at IS NOT NULL)
                  ORDER BY row_num
                ) FILTER (WHERE COALESCE(source, '') LIKE 'cli:extract-conversation-facts%'),
                '[]'::json
              ) AS cli_rows,
              COALESCE(bool_and(expired_at IS NOT NULL) FILTER (WHERE COALESCE(source, '') NOT LIKE 'cli:extract-conversation-facts%'), true) AS all_expired
         FROM facts
        WHERE row_num IS NOT NULL
        GROUP BY source_id, source_markdown_slug
        ORDER BY source_id, source_markdown_slug`,
  );
}

export async function countLegacyFactsPending(raw: EngineRawRead, sourceId: string): Promise<LegacyPendingRow[]> {
  return raw<LegacyPendingRow>(
    `SELECT f.entity_slug, COUNT(*) AS n
       FROM facts f
      WHERE f.source_id = $1
        AND f.row_num IS NULL
        AND f.dimension IS NULL
        AND f.entity_slug IS NOT NULL
        AND f.expired_at IS NULL
        AND EXISTS (
          SELECT 1 FROM pages p
           WHERE p.source_id = f.source_id
             AND p.slug = f.entity_slug
             AND p.deleted_at IS NULL
        )
        AND EXISTS (
          SELECT 1 FROM sources s
           WHERE s.id = f.source_id
             AND s.local_path IS NOT NULL
        )
      GROUP BY f.entity_slug`,
    [sourceId],
  );
}

/** SQL truth of claimDate(claim, day) returning a date, for the claim `a.fact` and the day `b.day` of the bulk-day scan. */
const CLAIM_DATE_SQL = `(SELECT CASE WHEN cardinality(x.dates) = 1 AND a.fact !~ '${DATE_IN_REFERENCE}' AND x.dates[1] >= '${EARLIEST}' AND x.dates[1] < to_char(b.day, 'YYYY-MM-DD')
                          AND substr(x.dates[1], 6, 2) BETWEEN '01' AND '12' AND substr(x.dates[1], 9, 2) BETWEEN '01' AND '31'
                     THEN to_char(make_date(substr(x.dates[1], 1, 4)::int, substr(x.dates[1], 6, 2)::int, 1) + (substr(x.dates[1], 9, 2)::int - 1), 'YYYY-MM-DD') = x.dates[1]
                     ELSE false END
               FROM (SELECT array_agg(m[2]) AS dates FROM regexp_matches(a.fact, '${DATE_TOKEN}', 'g') AS m) x)`;

export async function findBulkFactDays(raw: EngineRawRead, sourceIds: string[] | undefined, rule: BulkDayRule): Promise<BulkDayRow[]> {
  const ids = sourceIds ?? null;
  return run<BulkDayRow>(raw, sqlFragment`
    WITH active AS MATERIALIZED (
      SELECT f.source_id, f.entity_slug, f.source, f.fact, (f.valid_from AT TIME ZONE 'UTC')::date AS day
        FROM facts f
       WHERE f.expired_at IS NULL
         AND f.source_id IN (SELECT id FROM sources WHERE archived IS NOT TRUE AND (${ids}::text[] IS NULL OR id = ANY(${ids}::text[])))
    ), totals AS (
      SELECT source_id, count(*) AS n FROM active GROUP BY source_id
    ), bulk AS (
      SELECT a.source_id, a.day, count(*) AS n, count(DISTINCT a.entity_slug) AS entities, t.n AS source_facts
        FROM active a JOIN totals t ON t.source_id = a.source_id
       WHERE a.day IS NOT NULL
       GROUP BY a.source_id, a.day, t.n
      HAVING count(*) >= ${rule.min_facts}::int AND count(*) >= t.n * ${rule.min_share}::float8 AND count(DISTINCT a.entity_slug) >= ${rule.min_entities}::int
    )
    SELECT b.source_id, to_char(b.day, 'YYYY-MM-DD') AS day, b.n::int AS facts, b.entities::int AS entities, b.source_facts::int AS source_facts,
           (SELECT json_agg(json_build_object('source', s.source, 'facts', s.n) ORDER BY s.n DESC, s.source)
              FROM (SELECT a.source, count(*)::int AS n FROM active a WHERE a.source_id = b.source_id AND a.day = b.day
                     GROUP BY a.source ORDER BY count(*) DESC, a.source LIMIT ${TOP_SOURCES}) s) AS top_sources,
           (SELECT count(*)::int FROM active a WHERE a.source_id = b.source_id AND a.day = b.day AND ${trustedSql(CLAIM_DATE_SQL)}) AS dated_claims
      FROM bulk b
     ORDER BY b.source_id, b.day`);
}

export async function readFenceRowOccupant(raw: EngineRawRead, sourceId: string, slug: string, rowNum: number): Promise<number | null> {
  const [occupant] = await raw<{ id: number | string }>('SELECT id FROM facts WHERE source_id=$1 AND source_markdown_slug=$2 AND row_num=$3', [sourceId, slug, rowNum]);
  return occupant ? Number(occupant.id) : null;
}

export async function readFenceRowNumHint(raw: EngineRawRead, sourceId: string, slug: string): Promise<number> {
  const rows = await raw<{ max_row_num: number | null }>(
    `SELECT MAX(row_num) AS max_row_num FROM facts
            WHERE source_id = $1 AND source_markdown_slug = $2`,
    [sourceId, slug],
  );
  return Number(rows[0]?.max_row_num ?? 0);
}

export async function listFenceRowSupersession(raw: EngineRawRead, sourceId: string, slug: string): Promise<FenceRowSupersession[]> {
  return raw<FenceRowSupersession>(
    `SELECT id, row_num, expired_at, superseded_by FROM facts
      WHERE source_id = $1 AND source_markdown_slug = $2 AND row_num IS NOT NULL`,
    [sourceId, slug],
  );
}

export async function listHeldWideningFactIds(raw: EngineRawRead, sourceId: string, ids: number[]): Promise<Array<{ id: number }>> {
  return raw<{ id: number }>(
    `SELECT related_id AS id FROM trust_proposals WHERE source_id = $1 AND action IN ('supersede_fact', 'confirm') AND related_table = 'facts'
      AND related_id = ANY($2::bigint[]) AND status IN ('pending', 'rejected', 'undone') AND before_state->'visibility' IS NOT NULL`,
    [sourceId, ids]);
}

export async function listExpirableFactIdsOfDeletedPage(raw: EngineRawRead, sourceId: string, slug: string, pageId: number | null): Promise<Array<{ id: number }>> {
  return raw<{ id: number }>(
    `SELECT f.id FROM facts f WHERE f.source_id = $1 AND f.source_markdown_slug = $2 AND f.row_num IS NOT NULL AND f.expired_at IS NULL
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = $1 AND p.slug = $2 AND ($3::integer IS NULL OR p.id = $3::integer) AND p.deleted_at IS NOT NULL)`,
    [sourceId, slug, pageId]);
}

export async function readDeletedPageBody(raw: EngineRawRead, sourceId: string, slug: string): Promise<DeletedPageBodyRow | null> {
  const [stored] = await raw<DeletedPageBodyRow>(
    'SELECT compiled_truth, timeline, body_storage FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NOT NULL ORDER BY id DESC LIMIT 1', [sourceId, slug]);
  return stored ?? null;
}

export async function listOntologyObservationSlugs(raw: EngineRawRead, sourceId: string): Promise<Array<{ slug: string }>> {
  return raw<{ slug: string }>(
    `SELECT DISTINCT source_markdown_slug AS slug FROM facts
        WHERE source_id = $1 AND dimension IS NOT NULL AND expired_at IS NULL AND source_markdown_slug NOT LIKE '%/%'`,
    [sourceId]);
}

export async function listDeletedPageSlugsWithActiveFacts(raw: EngineRawRead, sourceId: string): Promise<Array<{ slug: string }>> {
  return raw<{ slug: string }>(
    `SELECT DISTINCT f.source_markdown_slug AS slug FROM facts f
      WHERE f.source_id = $1 AND f.row_num IS NOT NULL AND f.expired_at IS NULL
        AND EXISTS (SELECT 1 FROM pages p WHERE p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NOT NULL)
      ORDER BY 1`,
    [sourceId],
  );
}

const ROW_COLUMNS = `f.id, f.source_id, f.entity_slug, f.fact, f.kind, f.visibility, f.notability, f.context, f.valid_from, f.valid_until, f.source,
  f.confidence, f.claim_metric, f.claim_value, f.claim_unit, f.claim_period, f.attributed_to`;
const pageLive = 'EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.entity_slug AND p.deleted_at IS NULL)';

/** The source's unexpired fence rows on a holding page that name another entity, by entity slug then id; `days` is the age cutoff as text. */
export async function listHeldFactRows(raw: EngineRawRead, sourceId: string, days: string): Promise<HomeHeldFactRow[]> {
  return run<HomeHeldFactRow>(raw, sqlFragment`SELECT ${trustedSql(ROW_COLUMNS)}, ${trustedSql(pageLive)} AS page_exists, f.source_markdown_slug AS from_slug,
      to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS held_since, f.created_at < now() - (${days} || ' days')::interval AS old
     FROM facts f WHERE f.source_id=${sourceId} AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = ${sourceId} AND ${trustedSql(holdingSlugSql('hp.slug'))}) AND f.row_num IS NOT NULL AND f.expired_at IS NULL AND f.dimension IS NULL
      AND f.entity_slug IS NOT NULL AND NOT ${trustedSql(holdingSlugSql('f.entity_slug'))} ORDER BY f.entity_slug, f.id`);
}

export async function listFencedFactsOfMissingPages(raw: EngineRawRead, sourceId: string): Promise<Array<{ id: number; slug: string }>> {
  return raw<{ id: number; slug: string }>(`SELECT f.id, f.source_markdown_slug AS slug FROM facts f WHERE f.source_id=$1 AND f.row_num IS NOT NULL
      AND f.expired_at IS NULL AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.source_id=f.source_id AND p.slug=f.source_markdown_slug AND p.deleted_at IS NULL) ORDER BY f.id`, [sourceId]);
}

export async function listFactSourcePages(raw: EngineRawRead, ids: readonly number[]): Promise<FactSourcePageRow[]> {
  if (!ids.length) return [];
  const rows = await run<{ id: number | string; page_id: number | string; slug: string; title: string | null; type: string | null }>(raw, sqlFragment`SELECT f.id, p.id AS page_id, p.slug, p.title, p.type FROM facts f
       JOIN pages p ON p.source_id = f.source_id AND p.slug = f.source_markdown_slug AND p.deleted_at IS NULL AND ${trustedSql(rederiveHiddenSql('pages', 'p'))}
       WHERE f.id = ANY(${[...ids]}::bigint[]) AND f.source_markdown_slug IS DISTINCT FROM f.entity_slug`);
  return rows.map(r => ({ id: Number(r.id), page_id: Number(r.page_id), slug: r.slug, title: r.title, type: r.type }));
}

export async function listFactHoldingRefs(raw: EngineRawRead, ids: readonly number[]): Promise<FactHoldingRefRow[]> {
  if (!ids.length) return [];
  const rows = await raw<{ id: number | string; source_id: string; slug: string | null; entity_slug: string | null }>(
    'SELECT id, source_id, source_markdown_slug AS slug, entity_slug FROM facts WHERE id = ANY($1::bigint[])', [[...ids]]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

export async function listTypedClaimFactsAtPages(raw: EngineRawRead, pageSlugs: readonly string[], entitySlugs: readonly string[]): Promise<TypedClaimFactRow[]> {
  const rows = await raw<{ id: number | string; source_markdown_slug: string; source_id: string; entity_slug: string; claim_metric: string; claim_period: string | null; valid_from: Date | string | null }>(
    `SELECT f.id, f.source_markdown_slug, f.source_id, f.entity_slug, f.claim_metric, f.claim_period, f.valid_from FROM facts f
     WHERE f.source_markdown_slug = ANY($1::text[]) AND f.entity_slug = ANY($2::text[]) AND f.claim_metric IS NOT NULL`,
    [[...pageSlugs], [...entitySlugs]]);
  return rows.map(r => ({ ...r, id: Number(r.id) }));
}

export async function readFactWrittenDates(raw: EngineRawRead, ids: readonly number[]): Promise<FactWrittenDateRow[]> {
  return raw<FactWrittenDateRow>(`SELECT id, to_char(COALESCE(valid_from, created_at) AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d FROM facts WHERE id = ANY($1::bigint[])`, [[...ids]]);
}

/** Of `slugs` in `sourceId`, the live pages `scope`'s read policy admits (its source filter is not applied: the source is `sourceId`), at most `limit`. */
export async function listReadablePageSlugs(raw: EngineRawRead, sourceId: string, slugs: readonly string[], scope: PageReadScope, limit: number): Promise<string[]> {
  if (!Number.isSafeInteger(limit)) throw new Error(`listReadablePageSlugs: limit must be an integer, got ${limit}`);
  const binds: unknown[] = [sourceId, [...slugs]];
  const filter = pageReadFilter('p', { ...scope, sourceId: undefined, sourceIds: undefined }, binds, true);
  const rows = await run<{ slug: string }>(raw, sqlFragment`SELECT p.slug FROM pages p WHERE p.source_id = ${sourceId} AND p.slug = ANY(${[...slugs]}::text[]) AND ${importedSql(filter, binds)} LIMIT ${limit}`);
  return rows.map(r => r.slug);
}

export interface OversizedStaleFactRow { id: string; source_id: string; slug: string | null; fact: string }

/** Master's `readOversizedStaleFacts` statement (src/core/facts/embedding-identity.ts at 509054b0be): bytes bound tokens from above, so only facts longer than `maxTokens` bytes are read. */
export async function listOversizedStaleFacts(raw: EngineRawRead, opts: { sourceId?: string; model: string; dims: number; maxTokens: number }): Promise<OversizedStaleFactRow[]> {
  const sourceId = opts.sourceId ?? null;
  const binds = [sourceId, [...AUDIT_ROW_SOURCES], opts.model, opts.dims, opts.maxTokens];
  return run<OversizedStaleFactRow>(raw, sqlFragment`SELECT f.id::text, f.source_id, f.source_markdown_slug AS slug, f.fact FROM facts f
      ${importedSql(factFingerprintsLateralSql('f', 'fp'))}
      WHERE (${sourceId}::text IS NULL OR f.source_id = ${sourceId}) AND ${importedSql(eligibleFactEmbeddingBase, binds)} AND ${importedSql(staleFactEmbedding, binds)}
        AND octet_length(f.fact) > ${opts.maxTokens}::int AND ${importedSql(notWithdrawnEmbeddingFactSql('fp', { sourceParam: '$1' }), binds)} ORDER BY f.id LIMIT ${OVERSIZED_SCAN_CAP}`);
}

/** Master's embed-facts.ts lock (509054b0be): the three config keys a fact vector install depends on, share-locked in key order. */
export async function lockFactEmbeddingConfig(raw: EngineRawRead): Promise<void> {
  await raw("SELECT key FROM config WHERE key IN ('embedding_model','embedding_dimensions','embedding_disabled') ORDER BY key FOR SHARE");
}

/* The five reads below keep their master CALLER text, with no COLLATE "C" (the 7a helpers of the same name add one). */
const heldOnHolding = (sourceId: string): SqlFragment => sqlFragment`f.source_id = ${sourceId} AND f.source_markdown_slug IN (SELECT hp.slug FROM pages hp WHERE hp.source_id = ${sourceId} AND ${trustedSql(holdingSlugSql('hp.slug'))})
    AND f.row_num IS NOT NULL AND f.dimension IS NULL AND f.entity_slug IS NOT NULL AND NOT ${trustedSql(holdingSlugSql('f.entity_slug'))}`;
export async function listHeldMoveRows(raw: EngineRawRead, sourceId: string): Promise<HeldFactRow[]> {
  return run<HeldFactRow>(raw, sqlFragment`SELECT id, source_id, entity_slug, fact, kind, visibility, notability, context, valid_from, valid_until, source, confidence,
            claim_metric, claim_value, claim_unit, claim_period, attributed_to, true AS page_exists, source_markdown_slug AS from_slug
       FROM facts f WHERE ${heldOnHolding(sourceId)} AND f.expired_at IS NULL ORDER BY f.source_markdown_slug, f.entity_slug, f.id`);
}
export async function listStruckHeldRows(raw: EngineRawRead, sourceId: string): Promise<StruckHeldRow[]> {
  return run<StruckHeldRow>(raw, sqlFragment`SELECT DISTINCT ON (f.source_markdown_slug, f.row_num) f.source_markdown_slug AS from_slug, f.entity_slug, f.row_num, f.fact FROM facts f
      WHERE ${heldOnHolding(sourceId)} AND f.expired_at IS NOT NULL AND NOT EXISTS (SELECT 1 FROM facts a WHERE a.source_id = f.source_id
        AND a.source_markdown_slug = f.source_markdown_slug AND a.row_num = f.row_num AND a.expired_at IS NULL)
      ORDER BY f.source_markdown_slug, f.row_num, f.id DESC`);
}
export async function listUnarchivedSourceRows(raw: EngineRawRead): Promise<Array<{ id: string }>> {
  return raw<{ id: string }>('SELECT id FROM sources WHERE NOT archived ORDER BY id');
}
export const listAllUnarchivedSourceIds = listUnarchivedSourceRows;
export async function listFactsReconcileBacklog(raw: EngineRawRead): Promise<FactsReconcileBacklogRows> {
  const pattern = `%${FACTS_FENCE_BEGIN}%`;
  const due = importedSql(DUE);
  const ownsFenceRows = importedSql(OWNS_FENCE_ROWS);
  const rows = await run<{ source_id: string; slug: string; invalid: boolean }>(raw, sqlFragment`WITH due AS MATERIALIZED (
       SELECT p.id, p.source_id, p.slug, p.knowledge_revision, r.outcome, r.attempted_revision
         FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
        WHERE p.deleted_at IS NULL AND ${due}
     )
     SELECT d.source_id, d.slug,
            COALESCE(d.outcome = 'invalid' AND d.attempted_revision IS NOT DISTINCT FROM d.knowledge_revision, false) AS invalid
       FROM due d JOIN pages p ON p.id = d.id
      WHERE p.compiled_truth LIKE ${pattern} OR p.timeline LIKE ${pattern} OR ${ownsFenceRows}
      ORDER BY d.source_id, d.slug`);
  const [segmented] = await run<{ n: number }>(raw, sqlFragment`SELECT COUNT(*)::int AS n FROM pages p LEFT JOIN page_facts_reconcile r ON r.page_id = p.id
      WHERE p.deleted_at IS NULL AND ${due} AND p.body_storage = 'segmented' AND NOT ${ownsFenceRows}`).catch(() => []);
  return { rows, segmented: Number(segmented?.n ?? 0) };
}

/** A fact row of a page coordinate as master's reconcile reads it (src/core/cycle/extract-facts.ts listExistingFactsForPage at 509054b0be). */
export interface ExistingPageFactRow {
  id: number | string; fact: string; source: string | null; row_num: number | string | null; superseded_by: number | string | null;
  expired_at: Date | string | null; kind: string; visibility: string; notability: string; context: string | null;
  valid_from: Date | string | null; valid_until: Date | string | null; confidence: number | string; claim_metric: string | null;
  claim_value: number | string | null; claim_unit: string | null; claim_period: string | null; has_embedding: boolean;
}
export async function listExistingPageFacts(raw: EngineRawRead, sourceId: string, slug: string): Promise<ExistingPageFactRow[]> {
  return raw<ExistingPageFactRow>(
    `SELECT id, fact, source, row_num, superseded_by, expired_at, kind, visibility, notability, context,
            valid_from, valid_until, confidence, claim_metric, claim_value, claim_unit, claim_period,
            embedding IS NOT NULL AS has_embedding
       FROM facts
      WHERE source_id = $1
        AND source_markdown_slug = $2
        AND COALESCE(source, '') NOT LIKE 'cli:%'
        AND NOT (row_num IS NULL AND expired_at IS NOT NULL)
      ORDER BY row_num ASC, id ASC`,
    [sourceId, slug],
  );
}

export interface PageDateFieldRow { id: number; slug: string; frontmatter: unknown; import_filename: string | null }
/** Master's page-date-header read (src/core/search/evidence-date.ts loadPageDateHeaders at 509054b0be): every page row of the ids, deleted ones too. */
export async function listPageDateFields(raw: EngineRawRead, ids: readonly number[]): Promise<PageDateFieldRow[]> {
  return raw<PageDateFieldRow>('SELECT id, slug, frontmatter, import_filename FROM pages WHERE id = ANY($1::int[])', [ids]);
}

export interface AdmittedPageDateFieldRow { source_id: string; slug: string; frontmatter: unknown; import_filename: string | null }
/** Master's fact-observation page read (evidence-date.ts factObservationDates at 509054b0be): the named pages the scope's live read policy admits. */
export async function listAdmittedPageDateFields(raw: EngineRawRead, refs: ReadonlyArray<{ source_id: string; slug: string }>, scope: PageReadScope | undefined): Promise<AdmittedPageDateFieldRow[]> {
  const sourceIds = refs.map(r => r.source_id);
  const slugs = refs.map(r => r.slug);
  const binds: unknown[] = [sourceIds, slugs];
  const policy = pageReadFilter('p', scope, binds, true);
  return run<AdmittedPageDateFieldRow>(raw, sqlFragment`SELECT p.source_id, p.slug, p.frontmatter, p.import_filename FROM pages p
     JOIN unnest(${sourceIds}::text[], ${slugs}::text[]) AS w(source_id, slug) ON p.source_id = w.source_id AND p.slug = w.slug WHERE ${importedSql(policy, binds)}`);
}

export interface ReadableEntityPageRow { slug: string; source_id: string }
/** Master's entity-page read (src/core/search/facts-arm.ts readableEntityPages at 509054b0be): the live pages of any source with these slugs that the scope's read policy admits. */
export async function listReadableEntityPages(raw: EngineRawRead, slugs: readonly string[], scope: PageReadScope | undefined): Promise<ReadableEntityPageRow[]> {
  const binds: unknown[] = [slugs];
  const filter = pageReadFilter('p', scope, binds, true);
  return run<ReadableEntityPageRow>(raw, sqlFragment`SELECT p.slug, p.source_id FROM pages p WHERE p.slug = ANY(${slugs}::text[]) AND ${importedSql(filter, binds)}`);
}

/** Master's --grammar holder read (src/commands/extract-conversation-facts.ts resolveGrammarSource at 509054b0be): no COLLATE, so the order is the database's own (`listLiveSlugSourceIds` orders by COLLATE "C"). */
export async function listSlugHolderSourceIds(raw: EngineRawRead, slug: string): Promise<string[]> {
  const rows = await raw<{ source_id: string }>('SELECT source_id FROM pages WHERE slug = $1 AND deleted_at IS NULL ORDER BY source_id', [slug]);
  return rows.map(r => r.source_id);
}
