/**
 * Postgres-only `chunk_fts` keyword search SQL builders (OREGON-281393 PR D1 /
 * GST-7032 Bucket B + GST-2558).
 *
 * Isolates the `chunk_fts` projection query shapes from `postgres-engine.ts`
 * so `searchKeyword` and `searchKeywordChunks` stay small and conflict-free.
 *
 * Security & visibility contract:
 * - `cf.source_id` and `cf.page_type` predicates pushed into the inner
 *   `chunk_fts` scan are strictly GIN pruning hints for `idx_chunk_fts_l8b`.
 * - Authoritative `p.source_id`, `p.type`, `p.slug`, hard-exclude prefixes,
 *   and canonical `buildVisibilityClause('p', 's', { ...opts, chunkAlias: 'cf' })`
 *   ALWAYS execute live against `pages` and `sources` BEFORE `ORDER BY ... LIMIT`,
 *   sealing cross-source (#861) and privacy/ACL boundaries even if a projection
 *   row were ever mis-routed.
 */
import type { SearchOpts } from '../types.ts';
import type { ChunkFtsIndexMode } from './chunk-fts-config.ts';
import {
  buildBestPerPagePoolCte,
  buildVisibilityClause,
  keywordPhraseFactorSql,
} from './sql-ranking.ts';
import {
  KEYWORD_RANKED_ROWS_CTE,
  buildKeywordChunkMatch,
  wordsHeldSql,
  keywordChunksQuerySql,
} from './keyword-chunk-match.ts';

export interface ChunkFtsPushdownParams {
  source: { idx: number; many: boolean } | null;
  typeIdx: number | null;
  typesIdx: number | null;
}

export interface ChunkFtsKeywordQueryInput {
  ftsLang: string;
  rankIdx: number;
  keywordPhrase: boolean;
  sourceFactorCase: string;
  detailLow: boolean;
  indexMode: ChunkFtsIndexMode;
  candidateCap: number;
  innerLimitParam: string;
  /** Report the words of the rank query each row holds (`words_held`); set for calls that may retry with any word. */
  wordsHeld?: boolean;
  limitParam: string;
  offsetParam: string;
  pushdown: ChunkFtsPushdownParams;
  typeClause: string;
  typesClause: string;
  hasFrontmatterOrDateFilter: boolean;
  excludeSlugsClause: string;
  languageClause: string;
  symbolKindClause: string;
  afterDateClause: string;
  beforeDateClause: string;
  sourceClause: string;
  hardExcludeClause: string;
  opts?: SearchOpts;
}

function buildCfPushdownSql(detailLow: boolean, pushdown: ChunkFtsPushdownParams): string {
  const parts: string[] = [];
  if (detailLow) parts.push(`AND cf.chunk_source = 'compiled_truth'`);
  if (pushdown.source) {
    parts.push(
      pushdown.source.many
        ? `AND cf.source_id = ANY($${pushdown.source.idx}::text[])`
        : `AND cf.source_id = $${pushdown.source.idx}`,
    );
  }
  if (pushdown.typeIdx !== null) parts.push(`AND cf.page_type = $${pushdown.typeIdx}`);
  if (pushdown.typesIdx !== null) parts.push(`AND cf.page_type = ANY($${pushdown.typesIdx}::text[])`);
  return parts.join(' ');
}

/**
 * Build the Postgres `searchKeyword` statement targeting `chunk_fts`
 * (`idx_chunk_fts_l8b`), preserving exact `ts_rank * phraseFactor * sourceFactor`,
 * `bounded_rows`, `best_per_page`, and canonical live visibility semantics.
 */
export function buildChunkFtsKeywordQuery(input: ChunkFtsKeywordQueryInput): {
  rawQuery: string;
  preferIndex: boolean;
} {
  const visibilityClause = buildVisibilityClause('p', 's', { ...input.opts, chunkAlias: 'cf' });
  const cfPushdown = buildCfPushdownSql(input.detailLow, input.pushdown);
  const hasCodeFilter = Boolean(input.languageClause || input.symbolKindClause);
  // chunk-visibility-ok: joined by primary key to cf.chunk_id and filtered by visibilityClause (chunkAlias: 'cf')
  const codeJoin = hasCodeFilter ? ' JOIN content_chunks cc ON cc.id = cf.chunk_id' : '';
  const codeFilters = `${input.languageClause} ${input.symbolKindClause}`;
  const score = `ts_rank(cf.search_vector, websearch_to_tsquery('${input.ftsLang}', $${input.rankIdx + 1})) * ${keywordPhraseFactorSql(input.ftsLang, `$${input.rankIdx + 1}`, input.keywordPhrase, 'cf.search_vector')} * ${input.sourceFactorCase}`;

  const authoritativePageFilters = [
    input.typeClause,
    input.typesClause,
    input.excludeSlugsClause,
    input.afterDateClause,
    input.beforeDateClause,
    input.sourceClause,
    input.hardExcludeClause,
    visibilityClause,
  ].filter(Boolean).join('\n          ');

  const legacyVisibility = buildVisibilityClause('p', 's', { ...input.opts, chunkAlias: 'cc' });
  const legacyScore = `ts_rank(cc.search_vector, websearch_to_tsquery('${input.ftsLang}', $${input.rankIdx + 1})) * ${keywordPhraseFactorSql(input.ftsLang, `$${input.rankIdx + 1}`, input.keywordPhrase)} * ${input.sourceFactorCase}`;
  const legacyChunk = buildKeywordChunkMatch(input.ftsLang, input.opts?.excludePrivate, `${input.afterDateClause} ${input.beforeDateClause}`);
  // Page-driven fallback uses content_chunks (preserving #7082 remote OFFSET 0 fence) because chunk_fts has no page_id index (1-index skinny design).
  const pageJoin = `SELECT p.id AS page_id, cc.id AS chunk_id, ${legacyScore} AS score
        FROM ${legacyChunk.from}
        JOIN pages p ON p.id = cc.page_id
        JOIN sources s ON s.id = p.source_id
        WHERE ${legacyChunk.match}
          ${input.detailLow ? `AND cc.chunk_source = 'compiled_truth'` : ''}
          ${codeFilters}
          ${input.typeClause}
          ${input.typesClause}
          ${input.excludeSlugsClause}
          ${input.afterDateClause}
          ${input.beforeDateClause}
          ${input.sourceClause}
          ${input.hardExcludeClause}
          ${legacyVisibility}
          ${legacyChunk.modality}`;

  // chunk-visibility-ok: outer LATERAL page probe applies visibilityClause (buildVisibilityClause with chunkAlias: 'cf') and authoritative p.source_id/p.type/p.slug before LIMIT
  const chunkDriven = `SELECT p.id AS page_id, cf.chunk_id AS chunk_id, ${score} AS score
        FROM (
          SELECT cf.chunk_id, cf.page_id, cf.search_vector, cf.body_generation
          FROM chunk_fts cf${codeJoin}
          WHERE cf.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1)
            AND cf.modality = 'text'
            ${cfPushdown}
            ${codeFilters}
          OFFSET 0
        ) cf
        CROSS JOIN LATERAL (
          SELECT p.id, p.slug, p.frontmatter
          FROM pages p JOIN sources s ON s.id = p.source_id
          WHERE p.id = cf.page_id
            ${authoritativePageFilters}
          LIMIT 1
        ) p`;

  let candidates: string;
  let preferIndex: boolean;
  if (input.hasFrontmatterOrDateFilter) {
    candidates = pageJoin;
    preferIndex = false;
  } else if (input.indexMode === 'btree_gin') {
    candidates = chunkDriven;
    preferIndex = true;
  } else if (input.typeClause || input.typesClause) {
    candidates = pageJoin;
    preferIndex = false;
  } else if (input.pushdown.source) {
    const allSources = `NOT EXISTS (SELECT 1 FROM sources ls WHERE NOT ls.archived AND (ls.id <> ${input.pushdown.source.many ? `ALL($${input.pushdown.source.idx}::text[])` : `$${input.pushdown.source.idx}`}) IS NOT FALSE)`;
    candidates = `SELECT * FROM (${chunkDriven} WHERE ${allSources}
        UNION ALL
        ${pageJoin} AND NOT ${allSources}) arms`;
    preferIndex = true;
  } else {
    candidates = chunkDriven;
    preferIndex = true;
  }

  const held = wordsHeldSql(input.ftsLang, input.wordsHeld ? `$${input.rankIdx + 1}` : null, 'best_per_page');
  const rawQuery = `
      WITH ranked_chunks AS (
        SELECT page_id, chunk_id, score, bounded_rows FROM (SELECT *, count(*) OVER () AS bounded_rows, row_number() OVER (PARTITION BY page_id ORDER BY score DESC, chunk_id ASC) AS page_rank FROM (${candidates}
        LIMIT ${input.candidateCap}) bounded) per_page WHERE page_rank = 1
        ORDER BY score DESC, page_id ASC, chunk_id ASC
        LIMIT ${input.innerLimitParam}
      ),
      ${KEYWORD_RANKED_ROWS_CTE},
      ${buildBestPerPagePoolCte('ranked_rows')}${held.cte}
      SELECT slug, page_id, title, type, source_id,
        effective_date, effective_date_source,
        message_id, thread_id, source_subject,
        chunk_id, chunk_index, chunk_text, chunk_source, score, bounded_rows,
        false AS stale${held.column}
      FROM best_per_page
      ORDER BY score DESC, page_id ASC, chunk_id ASC
      LIMIT ${input.limitParam}
      OFFSET ${input.offsetParam}
    `;

  return { rawQuery, preferIndex };
}

export interface ChunkFtsKeywordChunksQueryInput {
  ftsLang: string;
  sourceFactorCase: string;
  detailLow: boolean;
  indexMode: ChunkFtsIndexMode;
  legacyFtsIndexValid?: boolean;
  limitParam: string;
  offsetParam: string;
  pushdown: ChunkFtsPushdownParams;
  typeClause: string;
  typesClause: string;
  hasFrontmatterOrDateFilter: boolean;
  excludeSlugsClause: string;
  languageClause: string;
  symbolKindClause: string;
  afterDateClause: string;
  beforeDateClause: string;
  sourceClause: string;
  hardExcludeClause: string;
  opts?: SearchOpts;
}

/**
 * Build the Postgres `searchKeywordChunks` statement targeting `chunk_fts`,
 * ranking chunk-grain matches without page deduplication while enforcing
 * authoritative `p.*` filters and live canonical visibility before LIMIT.
 */
export function buildChunkFtsKeywordChunksQuery(input: ChunkFtsKeywordChunksQueryInput): {
  rawQuery: string;
  preferIndex: boolean;
} {
  const visibilityClause = buildVisibilityClause('p', 's', { ...input.opts, chunkAlias: 'cf' });
  const cfPushdown = buildCfPushdownSql(input.detailLow, input.pushdown);
  const hasCodeFilter = Boolean(input.languageClause || input.symbolKindClause);
  // chunk-visibility-ok: joined by primary key to cf.chunk_id and filtered by visibilityClause (chunkAlias: 'cf')
  const codeJoin = hasCodeFilter ? ' JOIN content_chunks cc ON cc.id = cf.chunk_id' : '';
  const codeFilters = `${input.languageClause} ${input.symbolKindClause}`;
  const score = `ts_rank(cf.search_vector, websearch_to_tsquery('${input.ftsLang}', $1)) * ${input.sourceFactorCase}`;

  const authoritativePageFilters = [
    input.typeClause,
    input.typesClause,
    input.excludeSlugsClause,
    input.afterDateClause,
    input.beforeDateClause,
    input.sourceClause,
    input.hardExcludeClause,
    visibilityClause,
  ].filter(Boolean).join('\n        ');

  const useChunkDriven = !input.hasFrontmatterOrDateFilter
    && (input.indexMode === 'btree_gin' || (!input.typeClause && !input.typesClause && !input.sourceClause));
  const fenceUnscoped = Boolean(input.opts?.excludePrivate && !input.sourceClause && !input.typeClause && !input.typesClause);
  const lateralProbe = `CROSS JOIN LATERAL (
        SELECT p.id, p.slug, p.frontmatter
        FROM pages p JOIN sources s ON s.id = p.source_id
        WHERE p.id = cf.page_id
          ${authoritativePageFilters}
        LIMIT 1
      ) p`;
  // Text chunks use idx_chunk_fts_l8b (WHERE modality = 'text'). Non-text chunks
  // (e.g. modality = 'image') route through content_chunks (backed by the
  // unpredicated idx_chunks_search_vector GIN index) so searchKeywordChunks
  // never executes an unindexed Seq Scan over chunk_fts.
  const textArm = fenceUnscoped
    ? `SELECT p.id AS page_id, cf.chunk_id AS chunk_id, ${score} AS score
      FROM (
        SELECT cf.chunk_id, cf.page_id, cf.search_vector, cf.body_generation
        FROM chunk_fts cf${codeJoin}
        WHERE cf.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1)
          AND cf.modality = 'text'
          ${cfPushdown}
          ${codeFilters}
        OFFSET 0
      ) cf
      ${lateralProbe}`
    : `SELECT p.id AS page_id, cf.chunk_id AS chunk_id, ${score} AS score
      FROM chunk_fts cf${codeJoin}
      ${lateralProbe}
      WHERE cf.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1)
        AND cf.modality = 'text'
        ${cfPushdown}
        ${codeFilters}`;
  const ccVisibility = buildVisibilityClause('p', 's', { ...input.opts, chunkAlias: 'cc' });
  const ccDetail = input.detailLow ? `AND cc.chunk_source = 'compiled_truth'` : '';
  const ccNonTextFrom = fenceUnscoped
    ? `(-- chunk-visibility-ok: joined to pages p under visibilityClause (chunkAlias: 'cc') immediately below
        SELECT cc.id, cc.page_id, cc.search_vector, cc.body_generation FROM content_chunks cc
        WHERE cc.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1)
          AND cc.modality <> 'text' ${ccDetail} ${codeFilters} OFFSET 0) cc`
    : `content_chunks cc`;
  const nonTextArm = input.legacyFtsIndexValid === false
    ? `SELECT p.id AS page_id, cf.chunk_id AS chunk_id, ${score} AS score
      FROM chunk_fts cf${codeJoin}
      ${lateralProbe}
      WHERE cf.modality <> 'text'
        AND cf.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1)
        ${cfPushdown}
        ${codeFilters}`
    : `SELECT p.id AS page_id, cc.id AS chunk_id, ts_rank(cc.search_vector, websearch_to_tsquery('${input.ftsLang}', $1)) * ${input.sourceFactorCase} AS score
      FROM ${ccNonTextFrom}
      JOIN pages p ON p.id = cc.page_id
      JOIN sources s ON s.id = p.source_id
      WHERE ${fenceUnscoped ? '1=1' : `cc.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1) AND cc.modality <> 'text' ${ccDetail} ${codeFilters}`}
        ${input.typeClause}
        ${input.typesClause}
        ${input.excludeSlugsClause}
        ${input.afterDateClause}
        ${input.beforeDateClause}
        ${input.sourceClause}
        ${input.hardExcludeClause}
        ${ccVisibility}`;

  // chunk-visibility-ok: outer LATERAL page probe applies visibilityClause (buildVisibilityClause with chunkAlias: 'cf') and authoritative p.* filters before LIMIT
  const candidates = useChunkDriven
    ? `${textArm}
      UNION ALL
      ${nonTextArm}`
    : `SELECT p.id AS page_id, cc.id AS chunk_id, ts_rank(cc.search_vector, websearch_to_tsquery('${input.ftsLang}', $1)) * ${input.sourceFactorCase} AS score
      FROM content_chunks cc
      JOIN pages p ON p.id = cc.page_id
      JOIN sources s ON s.id = p.source_id
      WHERE cc.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1)
        ${input.detailLow ? `AND cc.chunk_source = 'compiled_truth'` : ''}
        ${codeFilters}
        ${input.typeClause}
        ${input.typesClause}
        ${input.excludeSlugsClause}
        ${input.afterDateClause}
        ${input.beforeDateClause}
        ${input.sourceClause}
        ${input.hardExcludeClause}
        ${buildVisibilityClause('p', 's', { ...input.opts, chunkAlias: 'cc' })}`;

  return {
    rawQuery: keywordChunksQuerySql(candidates, input.limitParam, input.offsetParam),
    // Keep enable_seqscan default (matches legacy searchKeywordChunks) so the
    // non-text arm does not degrade to a PK index scan on chunk_fts.
    preferIndex: false,
  };
}

/** The leading statement first looks up the pages of the best matches, this many per wanted page. */
const FIRST_ROWS_PER_PAGE = 2;
/** The most pages it looks up. */
const LEADING_ROWS_MAX = 10_000;

/**
 * The same answer as `buildChunkFtsKeywordQuery`, from fewer blocks. That statement looks up the page of every match
 * (tens of thousands of single reads on a large brain) before it ranks. This one scores the matches from `chunk_fts`
 * alone, then looks up only the pages of the best ones, under the same visibility and page filters: first a few per
 * wanted page, whose last kept score is the floor, then every match that `maxSourceFactor` could lift to that floor.
 * (A match's own source factor needs its slug, which `chunk_fts` keeps out of line, one more read per match.)
 *
 * `settled` says the rows are exactly the full statement's: every match was scored, and the best one left out would
 * still sort behind the last kept page. Rows that are not settled are still visible rows in rank order, but some better
 * ones may be missing. `partial` stops after the first lookups. Returns null where the full statement is page-driven.
 */
export function buildLeadingKeywordQuery(
  input: ChunkFtsKeywordQueryInput & { maxSourceFactor: number; partial?: boolean },
): string | null {
  if (input.hasFrontmatterOrDateFilter || input.indexMode !== 'btree_gin') return null;
  const hasCodeFilter = Boolean(input.languageClause || input.symbolKindClause);
  // chunk-visibility-ok: joined by primary key to cf.chunk_id and filtered by the visibility clause below (chunkAlias: 'cf')
  const codeJoin = hasCodeFilter ? ' JOIN content_chunks cc ON cc.id = cf.chunk_id' : '';
  const query = `websearch_to_tsquery('${input.ftsLang}', $${input.rankIdx + 1})`;
  // After a timeout every page may be a disk read, so a partial answer keeps no spare pages.
  const kept = input.partial ? `LEAST(${input.innerLimitParam}::int, ${input.limitParam}::int + ${input.offsetParam}::int)` : `${input.innerLimitParam}::int`;
  const pageFilters = [
    input.typeClause, input.typesClause, input.excludeSlugsClause, input.afterDateClause, input.beforeDateClause,
    input.sourceClause, input.hardExcludeClause, buildVisibilityClause('p', 's', { ...input.opts, chunkAlias: 'cf' }),
  ].filter(Boolean).join('\n            ');
  // chunk-visibility-ok: every row passes the LATERAL page probe's visibility clause before it is ranked or returned
  const bestVisible = (matches: string) => `
        SELECT page_id, chunk_id, score
        FROM (
          SELECT p.id AS page_id, cf.chunk_id, cf.raw * ${input.sourceFactorCase} AS score,
            row_number() OVER (PARTITION BY p.id ORDER BY cf.raw * ${input.sourceFactorCase} DESC, cf.chunk_id ASC) AS page_rank
          FROM ${matches} cf
          CROSS JOIN LATERAL (
            SELECT p.id, p.slug, p.frontmatter
            FROM pages p JOIN sources s ON s.id = p.source_id
            WHERE p.id = cf.page_id
            ${pageFilters}
            LIMIT 1
          ) p
        ) per_page WHERE page_rank = 1
        ORDER BY score DESC, page_id ASC, chunk_id ASC
        LIMIT ${kept}`;
  const first = `SELECT * FROM matched
        ORDER BY raw DESC, page_id, chunk_id
        LIMIT ${kept} * ${FIRST_ROWS_PER_PAGE}`;
  const foremost = input.partial ? `
      foremost AS MATERIALIZED (
        ${first}
      ),` : `
      first_matches AS MATERIALIZED (
        ${first}
      ),
      first_pages AS MATERIALIZED (${bestVisible('first_matches')}
      ),
      foremost AS MATERIALIZED (
        SELECT * FROM matched
        WHERE raw * ${input.maxSourceFactor} >= COALESCE((SELECT score FROM first_pages ORDER BY score DESC OFFSET ${kept} - 1 LIMIT 1), 0)
        ORDER BY raw DESC, page_id, chunk_id
        LIMIT ${LEADING_ROWS_MAX}
      ),`;
  const held = wordsHeldSql(input.ftsLang, input.wordsHeld ? `$${input.rankIdx + 1}` : null, 'best_per_page');
  return `
      WITH matched AS MATERIALIZED (
        SELECT cf.chunk_id, cf.page_id, cf.body_generation,
          (ts_rank(cf.search_vector, ${query}) * ${keywordPhraseFactorSql(input.ftsLang, `$${input.rankIdx + 1}`, input.keywordPhrase, 'cf.search_vector')})::float8 AS raw
        FROM chunk_fts cf${codeJoin}
        WHERE cf.search_vector @@ websearch_to_tsquery('${input.ftsLang}', $1)
          AND cf.modality = 'text'
          ${buildCfPushdownSql(input.detailLow, input.pushdown)}
          ${input.languageClause} ${input.symbolKindClause}
        LIMIT ${input.candidateCap}
      ),${foremost}
      ranked_chunks AS MATERIALIZED (
        SELECT best.*, (SELECT count(*) FROM matched) AS bounded_rows
        FROM (${bestVisible('foremost')}
        ) best
      ),
      verdict AS (
        SELECT (SELECT count(*) FROM matched) < ${input.candidateCap} AND (
          (SELECT count(*) FROM matched) = (SELECT count(*) FROM foremost)
          OR (SELECT score FROM ranked_chunks ORDER BY score DESC OFFSET ${kept} - 1 LIMIT 1)
            > (SELECT raw FROM matched ORDER BY raw DESC OFFSET (SELECT count(*) FROM foremost) LIMIT 1) * ${input.maxSourceFactor}
        ) AS settled
      ),
      ${KEYWORD_RANKED_ROWS_CTE},
      ${buildBestPerPagePoolCte('ranked_rows')}${held.cte},
      answer AS (
        SELECT slug, page_id, title, type, source_id,
          effective_date, effective_date_source,
          message_id, thread_id, source_subject,
          chunk_id, chunk_index, chunk_text, chunk_source, score, bounded_rows,
          false AS stale${held.column}
        FROM best_per_page
        ORDER BY score DESC, page_id ASC, chunk_id ASC
        LIMIT ${input.limitParam}
        OFFSET ${input.offsetParam}
      )
      SELECT answer.*, verdict.settled
      FROM verdict LEFT JOIN answer ON true
      ORDER BY answer.score DESC, answer.page_id ASC, answer.chunk_id ASC
    `;
}

/**
 * Whether the planner expects the leading statement's matches to reach the candidate cap, from `EXPLAIN (FORMAT JSON)`
 * of it (no table is read). Such an answer is never settled, so a very common word goes straight to the full statement.
 */
export function leadingMatchesReachCap(explained: unknown, candidateCap: number): boolean {
  const visit = (node: any): boolean => !!node && (node['Subplan Name'] === 'CTE matched'
    ? Number(node['Plan Rows']) >= candidateCap
    : Array.isArray(node.Plans) && node.Plans.some(visit));
  const plan = typeof explained === 'string' ? JSON.parse(explained) : explained;
  return visit((plan as any)?.[0]?.Plan);
}
