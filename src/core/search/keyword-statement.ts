/**
 * Page-grain keyword statements for `search` (Cat 40 Hard F2): the strict
 * keyword match count (`keyword_total` on hybrid calls, `total` with
 * `match: "keyword"`) and the keyword-mode page query. Both read ONE WHERE
 * builder, so a count can never include a page the rows could not return.
 *
 * The match is `engine.searchKeyword`'s strict match, never its OR-of-terms
 * retry: `websearch_to_tsquery` over `content_chunks.search_vector` (the CJK
 * branch: every term as a LIKE/ILIKE substring), text chunks only, with the
 * same page filters (type/types, exclude_slugs, language/symbol kind, dates,
 * source scope, hard-excluded prefixes) and the same visibility predicate
 * (soft delete, archived source, quarantine, current projection, private
 * pages, safe chunks). Safe-chunk pages hold no private takes/facts fence
 * text, so an untrusted caller's count never counts fence text.
 *
 * The page query takes the best chunk of every matching page BEFORE paging
 * (no global chunk cap: one page with hundreds of matching chunks cannot
 * crowd the others out) and orders pages by (score DESC, page_id ASC), the
 * keyset the cursor resumes from. Scores are float8 so a cursor's score
 * round-trips through JSON exactly. It pages those (page_id, chunk_id, score)
 * rows first and only then reads the page and chunk rows it returns (#7082):
 * the joins are inner primary-key lookups with no filter of their own, so the
 * rows are the same, and a broad term no longer fetches a chunk row for every
 * matching page.
 */
import type { SearchOpts } from '../types.ts';
import { escapeLikePattern, hasCJK, cjkMatchGroups } from '../cjk.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { frontmatterWhereSql } from './frontmatter-where.ts';
import { resolveBoostMap, resolveHardExcludes } from './source-boost.ts';
import { buildHardExcludeClause, buildSourceFactorCase, buildVisibilityClause, keywordPhraseFactorSql } from './sql-ranking.ts';
import { chunkVisibleFilter } from './safe-chunks.ts';
import { handleMatchSql, slugHandles } from './keyword-handles.ts';
import { TITLE_EXACT_SCORE, TITLE_PREFIX_SCORE, buildTitlePrefixMatchSql, titlePrefixes } from './keyword-title-prefix.ts';
import { KEYWORD_COUNT_CAP } from './keyword-count-text.ts';
import type { ChunkFtsIndexMode } from './chunk-fts-config.ts';

export { KEYWORD_COUNT_CAP };

/** Postgres-only chunk_fts routing hint (undefined on PGLite and when kill-switched off). */
export interface KeywordChunkFtsDialect { indexMode: ChunkFtsIndexMode }

/** Where the keyword-mode page query resumes: after this (score, page_id). */
export interface KeywordPageAfter { score: number; page_id: number }

export interface KeywordPageWindow { limit: number; offset?: number; after?: KeywordPageAfter }

/**
 * `params[0..whereParamCount)` are the ones `where` and `handleWhere` read; the rank params follow, read only by
 * the scores. `handleWhere` (GBRA-108): the chunks of pages a slug handle in the query names (search/keyword-handles.ts),
 * under the same filters and visibility; its pages score 1 + their best chunk's rank, ahead of every text match.
 */
/** First-phase chunk sample for chunk-driven `countKeywordPages`: large enough to reach KEYWORD_COUNT_CAP + 1 distinct pages on broad terms in one bounded GIN scan, with exact fallback when the sample fills before the page cap. */
const KEYWORD_COUNT_CHUNK_SAMPLE = 60_000;
/**
 * Minimum live pages and minimum corpus share (25%) for a single-index source or type scope to use
 * the GIN-fenced chunk-driven plan over a page-driven join. Small scopes and small shares of a larger
 * corpus stay on pageJoin so growing an unrelated source never triggers a whole-corpus chunk scan.
 */
const BROAD_SCOPE_PAGE_THRESHOLD = 1_000;
const BROAD_SCOPE_SAMPLE_POINTS = 64;

function broadScopeShareSql(scopeEq: string, sampleEq: string): string {
  // Estimate live corpus share via 64 evenly-spaced primary-key probes across live [min(id), max(id)]:
  // O(log N) regardless of table size, zero pg_stats / reltuples queries (preserving single-statement
  // statistics startup budgets), RLS-aware, works before ANALYZE, and skips deleted spans cleanly by
  // filtering deleted_at after the LIMIT 1 PK seek and deduplicating landed page ids.
  const maxStep = BROAD_SCOPE_SAMPLE_POINTS - 1;
  return `(EXISTS (SELECT 1 FROM pages ps WHERE ${scopeEq} AND ps.deleted_at IS NULL OFFSET ${BROAD_SCOPE_PAGE_THRESHOLD} LIMIT 1) AND (SELECT count(*) FILTER (WHERE sp.deleted_at IS NULL) > 0 AND count(*) FILTER (WHERE sp.deleted_at IS NULL AND ${sampleEq}) * 4 >= count(*) FILTER (WHERE sp.deleted_at IS NULL) FROM (SELECT DISTINCT ON (p2.id) p2.id, p2.source_id, p2.type, p2.deleted_at FROM (SELECT (SELECT id FROM pages WHERE deleted_at IS NULL ORDER BY id ASC LIMIT 1) AS lo, (SELECT id FROM pages WHERE deleted_at IS NULL ORDER BY id DESC LIMIT 1) AS hi OFFSET 0) bounds CROSS JOIN generate_series(0, ${maxStep}) AS gs(k) CROSS JOIN LATERAL (SELECT p3.id, p3.source_id, p3.type, p3.deleted_at FROM pages p3 WHERE p3.id >= (bounds.lo + ((bounds.hi::bigint - bounds.lo::bigint) * gs.k) / ${maxStep})::integer ORDER BY p3.id ASC LIMIT 1) p2 WHERE bounds.lo IS NOT NULL AND bounds.hi IS NOT NULL ORDER BY p2.id) sp))`;
}

interface KeywordFilterParts {
  full: string;
  chunkFilters: string;
  codeFilters: string;
  cfPushdown: string;
  pageFilters: string;
  cfPageFilters: string;
  pageFiltered: boolean;
  sourceFiltered: boolean;
  hasFrontmatterOrDateFilter: boolean;
  broadScopeCheck?: string;
}

interface KeywordMatch {
  where: string;
  score: string;
  predicate: string;
  rawRank: string;
  factor: string;
  allPositiveBoosts: boolean;
  chunkFilters: string;
  codeFilters: string;
  pageFilters: string;
  useChunkFts: boolean;
  cfPredicate: string;
  cfRawRank: string;
  cfScore: string;
  cfPushdown: string;
  cfPageFilters: string;
  chunkDriven: boolean;
  broadScopeCheck?: string;
  handleWhere?: string;
  handleScore?: string;
  titlePrefixWhere?: string;
  titleScore?: string;
  detailLow: boolean;
  params: unknown[];
  whereParamCount: number;
}

const FROM = `content_chunks cc JOIN pages p ON p.id = cc.page_id JOIN sources s ON s.id = p.source_id`;

/** The shared match: WHERE text (with leading predicate) and the chunk score, or null when nothing can match. */
export function buildKeywordMatch(
  query: string,
  opts: SearchOpts | undefined,
  handles: readonly string[] | null = slugHandles(query, true),
  handlesOnly = false,
  chunkFts?: KeywordChunkFtsDialect,
): KeywordMatch | null {
  const params: unknown[] = [];
  let predicate: string;
  let cfPredicate = '';
  let rank: () => string;
  let cfRank: (() => string) | null = null;
  const cjk = hasCJK(query);
  const useChunkFts = Boolean(chunkFts) && !cjk && !handlesOnly;
  if (cjk) {
    const groups = cjkMatchGroups(query);
    const terms = [...new Set(groups.flat())];
    if (terms.length === 0) return null;
    // GST-4037: each term binds once however many OR alternatives name it, so a long OR query stays far from the bind limit.
    const likeParam = new Map<string, number>();
    const alternatives = groups.map(group => group.map(term => {
      let n = likeParam.get(term);
      if (n === undefined) likeParam.set(term, n = params.push(`%${escapeLikePattern(term)}%`));
      return `cc.chunk_text ${term.toLowerCase() === term.toUpperCase() ? 'LIKE' : 'ILIKE'} $${n} ESCAPE '\\'`;
    }).join(' AND '));
    predicate = alternatives.length === 1 ? alternatives[0]! : `(${alternatives.map(alt => `(${alt})`).join(' OR ')})`;
    rank = () => terms.map(term => {
      params.push(term);
      return `((LENGTH(cc.chunk_text) - LENGTH(REPLACE(cc.chunk_text, $${params.length}, ''))) / NULLIF(LENGTH($${params.length}), 0)::real)`;
    }).join(' + ');
  } else {
    if (query.trim() === '') return null;
    params.push(query);
    const tsq = `websearch_to_tsquery('${getFtsLanguage()}', $${params.length})`;
    predicate = `cc.search_vector @@ ${tsq}`;
    cfPredicate = `cf.search_vector @@ ${tsq}`;
    const textParam = `$${params.length}`;
    const phraseFactor = keywordPhraseFactorSql(getFtsLanguage(), textParam, opts?.keywordPhrase === true);
    const cfPhraseFactor = keywordPhraseFactorSql(getFtsLanguage(), textParam, opts?.keywordPhrase === true, 'cf.search_vector');
    rank = () => `ts_rank(cc.search_vector, ${tsq}) * ${phraseFactor}`;
    cfRank = () => `ts_rank(cf.search_vector, ${tsq}) * ${cfPhraseFactor}`;
  }
  const textParts = handlesOnly ? null : keywordFilterParts(opts, params);
  const where = textParts ? predicate + textParts.full : '';
  let handleWhere: string | undefined;
  if (handles?.length && !cjk) handleWhere = `${handleMatchSql('p', `$${params.push(handles)}`)}${keywordFilterParts(opts, params).full}`;
  let titlePrefixWhere: string | undefined;
  let titleExactSql: string | undefined;
  const wantTitlePrefix = opts?.titlePrefix === true && !cjk && !handlesOnly && !opts?.language && !opts?.symbolKind;
  const prefixes = wantTitlePrefix ? titlePrefixes(query) : null;
  if (prefixes?.length) {
    const tp = buildTitlePrefixMatchSql('p', prefixes, params);
    titlePrefixWhere = `${tp.where}${keywordFilterParts(opts, params, { pageOnly: true }).pageFilters}`;
    titleExactSql = tp.exactSql;
  }
  const whereParamCount = params.length;
  const boostMap = opts?.source_boosts ?? resolveBoostMap();
  const factor = buildSourceFactorCase('p.slug', boostMap, opts?.detail);
  const allPositiveBoosts = opts?.detail?.trim().toLowerCase() === 'high'
    || Object.values(boostMap).every(f => !Number.isFinite(f) || f > 0);
  const rawRank = rank();
  const cfRawRank = cfRank ? cfRank() : rawRank;
  const chunkDriven = useChunkFts && chunkFts?.indexMode === 'btree_gin'
    ? !textParts?.hasFrontmatterOrDateFilter
    : !cjk && !handlesOnly && !textParts?.pageFiltered && !textParts?.sourceFiltered;
  return {
    where,
    score: `((${rawRank}) * ${factor})::float8`,
    predicate,
    rawRank,
    factor,
    allPositiveBoosts,
    chunkFilters: textParts?.chunkFilters ?? '',
    codeFilters: textParts?.codeFilters ?? '',
    pageFilters: textParts?.pageFilters ?? '',
    useChunkFts,
    cfPredicate,
    cfRawRank,
    cfScore: `((${cfRawRank}) * ${factor})::float8`,
    cfPushdown: textParts?.cfPushdown ?? '',
    cfPageFilters: textParts?.cfPageFilters ?? '',
    chunkDriven,
    ...(!cjk && !handlesOnly && !chunkDriven && textParts?.broadScopeCheck ? { broadScopeCheck: textParts.broadScopeCheck } : {}),
    detailLow: opts?.detail === 'low',
    params,
    whereParamCount,
    ...(handleWhere ? { handleWhere, handleScore: `((1 + ${rank()}) * ${factor})::float8` } : {}),
    ...(titlePrefixWhere && titleExactSql
      ? { titlePrefixWhere, titleScore: `((CASE WHEN ${titleExactSql} THEN ${TITLE_EXACT_SCORE} ELSE ${TITLE_PREFIX_SCORE} END) * ${factor})::float8` }
      : {}),
  };
}

/** The page filters, hard excludes and visibility every keyword match applies after its predicate. */
function keywordFilterParts(opts: SearchOpts | undefined, params: unknown[], mode?: { pageOnly?: boolean }): KeywordFilterParts {
  const add = (value: unknown, clause: (n: string) => string): string => { params.push(value); return ` AND ${clause(`$${params.length}`)}`; };
  const pageOnly = mode?.pageOnly === true;
  let chunkFilters = '';
  let codeFilters = '';
  let cfPushdown = '';
  if (!pageOnly) {
    if (opts?.detail === 'low') {
      chunkFilters += ` AND cc.chunk_source = 'compiled_truth'`;
      cfPushdown += ` AND cf.chunk_source = 'compiled_truth'`;
    }
    if (opts?.language) {
      const clause = add(opts.language, n => `cc.language = ${n}`);
      chunkFilters += clause;
      codeFilters += clause;
    }
    if (opts?.symbolKind) {
      const clause = add(opts.symbolKind, n => `cc.symbol_type = ${n}`);
      chunkFilters += clause;
      codeFilters += clause;
    }
  }

  let selectivePageFilters = '';
  let typeScope: { eq: string; sampleEq: string } | null = null;
  let otherSelective = false;
  let hasFrontmatterOrDateFilter = false;
  if (opts?.type) {
    selectivePageFilters += add(opts.type, n => `p.type = ${n}`);
    cfPushdown += ` AND cf.page_type = $${params.length}`;
    typeScope = { eq: `ps.type = $${params.length}`, sampleEq: `sp.type = $${params.length}` };
  }
  if (opts?.types?.length) {
    selectivePageFilters += add(opts.types, n => `p.type = ANY(${n}::text[])`);
    cfPushdown += ` AND cf.page_type = ANY($${params.length}::text[])`;
    if (typeScope) otherSelective = true;
    else typeScope = { eq: `ps.type = ANY($${params.length}::text[])`, sampleEq: `sp.type = ANY($${params.length}::text[])` };
  }
  const fmSql = frontmatterWhereSql('p', opts?.where, json => `$${params.push(json)}`);
  if (fmSql) { selectivePageFilters += fmSql; otherSelective = true; hasFrontmatterOrDateFilter = true; }
  const dated = `COALESCE(p.effective_date, p.updated_at, p.created_at)`;

  let extraPageFilters = '';
  if (opts?.exclude_slugs?.length) extraPageFilters += add(opts.exclude_slugs, n => `p.slug != ALL(${n}::text[])`);
  if (opts?.afterDate) { selectivePageFilters += add(opts.afterDate, n => `${dated} ${opts.afterDateInclusive ? '>=' : '>'} ${n}::text::timestamptz`); otherSelective = true; hasFrontmatterOrDateFilter = true; }
  if (opts?.beforeDate) { selectivePageFilters += add(opts.beforeDate, n => `${dated} ${opts.beforeDateInclusive ? '<=' : '<'} ${n}::text::timestamptz`); otherSelective = true; hasFrontmatterOrDateFilter = true; }

  let sourceFilter = '';
  let sourceScope: { eq: string; notEq: string; sampleEq: string } | null = null;
  if (opts?.sourceIds?.length) {
    sourceFilter = add(opts.sourceIds, n => `p.source_id = ANY(${n}::text[])`);
    cfPushdown += ` AND cf.source_id = ANY($${params.length}::text[])`;
    sourceScope = { eq: `ps.source_id = ANY($${params.length}::text[])`, notEq: `(ls.id <> ALL($${params.length}::text[])) IS NOT FALSE`, sampleEq: `sp.source_id = ANY($${params.length}::text[])` };
  } else if (opts?.sourceId) {
    sourceFilter = add(opts.sourceId, n => `p.source_id = ${n}`);
    cfPushdown += ` AND cf.source_id = $${params.length}`;
    sourceScope = { eq: `ps.source_id = $${params.length}`, notEq: `(ls.id <> $${params.length}) IS NOT FALSE`, sampleEq: `sp.source_id = $${params.length}` };
  }
  const hardExclude = buildHardExcludeClause('p.slug', resolveHardExcludes(opts?.exclude_slug_prefixes, opts?.include_slug_prefixes));
  const visibility = buildVisibilityClause('p', 's', { ...opts, chunkAlias: pageOnly ? undefined : 'cc' });
  const cfVisibility = pageOnly ? '' : buildVisibilityClause('p', 's', { ...opts, chunkAlias: 'cf' });
  const pageFilters = `${selectivePageFilters}${extraPageFilters}${sourceFilter} ${hardExclude} ${visibility}`;
  const cfPageFilters = `${selectivePageFilters}${extraPageFilters}${sourceFilter} ${hardExclude} ${cfVisibility}`;
  const pageFiltered = selectivePageFilters.length > 0;
  const sourceFiltered = sourceFilter.length > 0;
  let broadScopeCheck: string | undefined;
  if (!pageFiltered && sourceScope) {
    broadScopeCheck = `NOT EXISTS (SELECT 1 FROM sources ls WHERE ${sourceScope.notEq}) OR ${broadScopeShareSql(sourceScope.eq, sourceScope.sampleEq)}`;
  } else if (!otherSelective && typeScope) {
    const typeBroad = broadScopeShareSql(typeScope.eq, typeScope.sampleEq);
    broadScopeCheck = sourceScope
      ? `NOT EXISTS (SELECT 1 FROM sources ls WHERE ${sourceScope.notEq}) AND ${typeBroad}`
      : typeBroad;
  }
  return {
    full: `${chunkFilters}${pageFilters} AND cc.modality = 'text'`,
    chunkFilters,
    codeFilters,
    cfPushdown,
    pageFilters,
    cfPageFilters,
    pageFiltered,
    sourceFiltered,
    hasFrontmatterOrDateFilter,
    ...(broadScopeCheck ? { broadScopeCheck } : {}),
  };
}

/** GIN-fenced chunk candidate scan: OFFSET 0 prevents LIMIT / DISTINCT ON from flipping Postgres onto idx_chunks_page (#11266). */
function fencedChunkCountScan(m: KeywordMatch): string {
  if (m.useChunkFts) {
    // chunk-visibility-ok: joined by PK to cf.chunk_id; outer LATERAL probe applies buildVisibilityClause (chunkAlias: 'cf')
    const codeJoin = m.codeFilters ? ' JOIN content_chunks cc ON cc.id = cf.chunk_id' : '';
    // chunk-visibility-ok: outer LATERAL page probe applies m.cfPageFilters (carrying buildVisibilityClause with chunkAlias: 'cf')
    return `SELECT cf.page_id, cf.body_generation
      FROM chunk_fts cf${codeJoin}
      WHERE ${m.cfPredicate} AND cf.modality = 'text' ${m.cfPushdown} ${m.codeFilters}
      OFFSET 0`;
  }
  // chunk-visibility-ok: outer LATERAL page probe applies m.pageFilters (carrying buildVisibilityClause with chunkAlias: 'cc')
  return `SELECT cc.page_id, cc.body_generation
      FROM content_chunks cc
      WHERE ${m.predicate} AND cc.modality = 'text' ${m.chunkFilters}
      OFFSET 0`;
}

function buildChunkDrivenCountExpr(m: KeywordMatch): string {
  const fenced = fencedChunkCountScan(m);
  const alias = m.useChunkFts ? 'cf' : 'cc';
  const pf = m.useChunkFts ? m.cfPageFilters : m.pageFilters;
  // chunk-visibility-ok: pf carries buildVisibilityClause(..., { chunkAlias: alias }), applied to every candidate in the page probe;
  // DISTINCT ON (page_id) ORDER BY body_generation ASC NULLS FIRST preserves (body_generation IS NULL OR body_generation <= p.body_generation) while emitting at most one row per page so LIMIT stops immediately.
  return `(
    WITH sample_chunks AS MATERIALIZED (
      SELECT ${alias}.page_id, ${alias}.body_generation
      FROM (${fenced}) ${alias}
      LIMIT ${KEYWORD_COUNT_CHUNK_SAMPLE}
    ),
    sample_pages AS MATERIALIZED (
      SELECT p.id
      FROM (
        SELECT DISTINCT ON (page_id) page_id, body_generation
        FROM sample_chunks
        ORDER BY page_id, body_generation ASC NULLS FIRST
      ) ${alias}
      CROSS JOIN LATERAL (
        SELECT p.id FROM pages p JOIN sources s ON s.id = p.source_id
        WHERE p.id = ${alias}.page_id ${pf}
        LIMIT 1
      ) p
      LIMIT ${KEYWORD_COUNT_CAP + 1}
    )
    SELECT CASE WHEN (SELECT count(*) FROM sample_chunks) = ${KEYWORD_COUNT_CHUNK_SAMPLE} AND (SELECT count(*) FROM sample_pages) < ${KEYWORD_COUNT_CAP + 1} THEN (
      SELECT count(*)::int FROM (
        SELECT p.id FROM (
          SELECT DISTINCT ON (${alias}.page_id) ${alias}.page_id, ${alias}.body_generation
          FROM (${fenced}) ${alias}
          ORDER BY ${alias}.page_id, ${alias}.body_generation ASC NULLS FIRST
        ) ${alias}
        CROSS JOIN LATERAL (
          SELECT p.id FROM pages p JOIN sources s ON s.id = p.source_id
          WHERE p.id = ${alias}.page_id ${pf}
          LIMIT 1
        ) p
        LIMIT ${KEYWORD_COUNT_CAP + 1}
      ) full_matched
    ) ELSE (SELECT count(*)::int FROM sample_pages) END
  )`;
}

function buildFencedUnionCountSql(m: KeywordMatch, extraUnionSql: string): string {
  const fenced = fencedChunkCountScan(m);
  const alias = m.useChunkFts ? 'cf' : 'cc';
  const pf = m.useChunkFts ? m.cfPageFilters : m.pageFilters;
  // chunk-visibility-ok: pf carries buildVisibilityClause(..., { chunkAlias: alias }), applied in the LATERAL probe; extraUnionSql arms include visibility
  return `SELECT count(*)::int AS n FROM (
    SELECT p.id AS page_id FROM (
      SELECT DISTINCT ON (${alias}.page_id) ${alias}.page_id, ${alias}.body_generation
      FROM (${fenced}) ${alias}
      ORDER BY ${alias}.page_id, ${alias}.body_generation ASC NULLS FIRST
    ) ${alias}
    CROSS JOIN LATERAL (
      SELECT p.id FROM pages p JOIN sources s ON s.id = p.source_id
      WHERE p.id = ${alias}.page_id ${pf}
      LIMIT 1
    ) p${extraUnionSql}
    LIMIT ${KEYWORD_COUNT_CAP + 1}
  ) matched`;
}

/** Distinct matching pages, capped at KEYWORD_COUNT_CAP + 1. */
export function buildKeywordCountStatement(query: string, opts: SearchOpts | undefined, chunkFts?: KeywordChunkFtsDialect): { sql: string; params: unknown[]; chunkDriven?: boolean; preferIndex?: boolean } | null {
  const m = buildKeywordMatch(query, opts, slugHandles(query, true), false, chunkFts);
  if (!m) return null;
  const params = m.params.slice(0, m.whereParamCount);
  const extraUnions = [
    ...(m.handleWhere ? [`SELECT cc.page_id FROM ${FROM} WHERE ${m.handleWhere}`] : []),
    ...(m.titlePrefixWhere ? [`SELECT p.id AS page_id FROM pages p JOIN sources s ON s.id = p.source_id WHERE ${m.titlePrefixWhere}`] : []),
  ];
  const extraUnionSql = extraUnions.map(u => ` UNION ${u}`).join('');
  const pageJoinSql = `SELECT count(*)::int AS n FROM (SELECT DISTINCT cc.page_id FROM ${FROM} WHERE ${m.where}${extraUnionSql} LIMIT ${KEYWORD_COUNT_CAP + 1}) matched`;
  if (extraUnions.length > 0) {
    if (m.chunkDriven) return { sql: buildFencedUnionCountSql(m, extraUnionSql), params, preferIndex: true };
    if (m.broadScopeCheck) {
      return { sql: `SELECT CASE WHEN (${m.broadScopeCheck}) THEN (${buildFencedUnionCountSql(m, extraUnionSql)}) ELSE (${pageJoinSql}) END::int AS n`, params, preferIndex: true };
    }
    return { sql: pageJoinSql, params };
  }
  if (m.chunkDriven) return { sql: `SELECT ${buildChunkDrivenCountExpr(m)}::int AS n`, params, chunkDriven: true, preferIndex: true };
  if (m.broadScopeCheck) {
    return { sql: `SELECT CASE WHEN (${m.broadScopeCheck}) THEN ${buildChunkDrivenCountExpr(m)} ELSE (${pageJoinSql}) END::int AS n`, params, preferIndex: true };
  }
  return { sql: pageJoinSql, params };
}

/** One page of matching pages, best chunk each, in keyset order. */
export function buildKeywordPagesStatement(query: string, opts: SearchOpts | undefined, page: KeywordPageWindow, chunkFts?: KeywordChunkFtsDialect): { sql: string; params: unknown[]; chunkDriven?: boolean; preferIndex?: boolean } | null {
  return pagesStatement(buildKeywordMatch(query, opts, slugHandles(query, true), false, chunkFts), page, false);
}

/**
 * GBRA-108: only the pages the query's slug handles name (best chunk each, the keyword arm's rows for them), or null
 * when it names none. One statement served by idx_pages_slug_basename; the same filters and visibility as the match.
 */
export function buildKeywordHandlePagesStatement(query: string, handles: readonly string[], opts: SearchOpts | undefined, limit: number, chunkFts?: KeywordChunkFtsDialect): { sql: string; params: unknown[]; chunkDriven?: boolean; preferIndex?: boolean } | null {
  const m = buildKeywordMatch(query, opts, handles, true, chunkFts);
  return m?.handleWhere ? pagesStatement(m, { limit }, true) : null;
}

function pagesStatement(m: KeywordMatch | null, page: KeywordPageWindow, handlesOnly: boolean): { sql: string; params: unknown[]; chunkDriven?: boolean; preferIndex?: boolean } | null {
  if (!m) return null;
  const useChunkDriven = m.chunkDriven && !handlesOnly && !m.handleWhere;
  const buildChunkArm = () => {
    const alias = m.useChunkFts ? 'cf' : 'cc';
    const pf = m.useChunkFts ? m.cfPageFilters : m.pageFilters;
    const rawRank = m.useChunkFts ? m.cfRawRank : m.rawRank;
    const score = m.useChunkFts ? m.cfScore : m.score;
    // chunk-visibility-ok: joined by PK to cf.chunk_id; outer LATERAL probe applies buildVisibilityClause (chunkAlias: 'cf')
    const codeJoin = m.useChunkFts && m.codeFilters ? ' JOIN content_chunks cc ON cc.id = cf.chunk_id' : '';
    // OFFSET 0 (no LIMIT 1) prevents join pull-up and idx_chunks_page Incremental Sort without adding a second Limit node (test/search/keyword-pages-limit-first.test.ts, #11266).
    const fencedChunks = m.useChunkFts
      ? `-- chunk-visibility-ok: outer LATERAL page probe applies m.cfPageFilters (carrying buildVisibilityClause with chunkAlias: 'cf')
          SELECT cf.chunk_id AS id, cf.page_id, cf.search_vector, cf.body_generation
          FROM chunk_fts cf${codeJoin}
          WHERE ${m.cfPredicate} AND cf.modality = 'text' ${m.cfPushdown} ${m.codeFilters}
          OFFSET 0`
      : `-- chunk-visibility-ok: outer LATERAL page probe applies m.pageFilters (carrying buildVisibilityClause with chunkAlias: 'cc')
          SELECT cc.id, cc.page_id, cc.search_vector, cc.body_generation
          FROM content_chunks cc
          WHERE ${m.predicate} AND cc.modality = 'text' ${m.chunkFilters}
          OFFSET 0`;
    return m.allPositiveBoosts
      ? `-- chunk-visibility-ok: pf carries buildVisibilityClause(..., { chunkAlias: alias }), applied in the LATERAL page probe
        SELECT p.id AS page_id, ${alias}.chunk_id, (${alias}.raw_score * ${m.factor})::float8 AS score
        FROM (
          SELECT DISTINCT ON (${alias}.page_id, ${alias}.body_generation)
            ${alias}.page_id, ${alias}.id AS chunk_id, ${alias}.body_generation,
            (${rawRank})::float8 AS raw_score
          FROM (${fencedChunks}) ${alias}
          ORDER BY ${alias}.page_id, ${alias}.body_generation, raw_score DESC, ${alias}.id ASC
        ) ${alias}
        CROSS JOIN LATERAL (
          SELECT p.id, p.slug, p.frontmatter FROM pages p JOIN sources s ON s.id = p.source_id
          WHERE p.id = ${alias}.page_id ${pf}
          OFFSET 0
        ) p`
      : `-- chunk-visibility-ok: pf carries buildVisibilityClause(..., { chunkAlias: alias }), applied in the LATERAL page probe
        SELECT p.id AS page_id, ${alias}.id AS chunk_id, ${score} AS score
        FROM (${fencedChunks}) ${alias}
        CROSS JOIN LATERAL (
          SELECT p.id, p.slug, p.frontmatter FROM pages p JOIN sources s ON s.id = p.source_id
          WHERE p.id = ${alias}.page_id ${pf}
          OFFSET 0
        ) p`;
  };
  const hasTitleArm = Boolean(m.titlePrefixWhere && m.titleScore && !handlesOnly);
  const titleArm = hasTitleArm
    ? `SELECT p.id AS page_id, NULL::integer AS chunk_id, ${m.titleScore} AS score FROM pages p JOIN sources s ON s.id = p.source_id WHERE ${m.titlePrefixWhere}`
    : null;
  let arms: string[];
  if (useChunkDriven) {
    arms = [buildChunkArm(), ...(titleArm ? [titleArm] : [])];
  } else if (!handlesOnly && !m.handleWhere && m.broadScopeCheck) {
    arms = [
      `SELECT * FROM (${buildChunkArm()}) cd WHERE (${m.broadScopeCheck})`,
      `SELECT cc.page_id, cc.id AS chunk_id, ${m.score} AS score FROM ${FROM} WHERE ${m.where} AND NOT (${m.broadScopeCheck})`,
      ...(titleArm ? [titleArm] : []),
    ];
  } else {
    arms = [
      ...(handlesOnly ? [] : [`SELECT cc.page_id, cc.id AS chunk_id, ${m.score} AS score FROM ${FROM} WHERE ${m.where}`]),
      ...(m.handleWhere ? [`SELECT cc.page_id, cc.id AS chunk_id, ${m.handleScore} AS score FROM ${FROM} WHERE ${m.handleWhere}`] : []),
      ...(titleArm ? [titleArm] : []),
    ];
  }
  const params = [...m.params];
  let after = '';
  if (page.after) {
    params.push(page.after.score, page.after.page_id);
    const s = `$${params.length - 1}::float8`;
    after = `WHERE b.score < ${s} OR (b.score = ${s} AND b.page_id > $${params.length}::bigint)`;
  }
  params.push(page.limit, page.offset ?? 0);
  const messageId = `NULLIF(regexp_replace(p.frontmatter->>'message_id', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') IS NOT NULL`;
  const bestCte = hasTitleArm
    ? `SELECT page_id,
          (array_agg(chunk_id ORDER BY score DESC, chunk_id ASC) FILTER (WHERE chunk_id IS NOT NULL))[1] AS chunk_id,
          MAX(score)::float8 AS score
        FROM matched
        GROUP BY page_id`
    : `SELECT DISTINCT ON (page_id) page_id, chunk_id, score FROM matched ORDER BY page_id, score DESC, chunk_id ASC`;
  const outerChunkSelect = hasTitleArm
    ? `COALESCE(cc.id, rep.id, 0) AS chunk_id, COALESCE(cc.chunk_index, rep.chunk_index, 0) AS chunk_index, COALESCE(cc.chunk_text, rep.chunk_text, '') AS chunk_text, COALESCE(cc.chunk_source, rep.chunk_source, 'compiled_truth') AS chunk_source, k.score, false AS stale
      FROM kept k JOIN pages p ON p.id = k.page_id
      LEFT JOIN content_chunks cc ON cc.id = k.chunk_id -- chunk-visibility-ok: kept holds only chunks the matched arms passed through keywordFilters (buildVisibilityClause with the chunk alias)
      LEFT JOIN LATERAL (
        SELECT rc.id, rc.chunk_index, rc.chunk_text, rc.chunk_source
        FROM content_chunks rc
        WHERE k.chunk_id IS NULL
          AND rc.page_id = p.id
          AND ${chunkVisibleFilter('p', 'rc')}
          AND rc.modality = 'text'
          ${m.detailLow ? `AND rc.chunk_source = 'compiled_truth'` : ''}
        ORDER BY (rc.chunk_source = 'compiled_truth') DESC, rc.chunk_index ASC
        LIMIT 1
      ) rep ON true`
    : `cc.id AS chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source, k.score, false AS stale
      FROM kept k JOIN pages p ON p.id = k.page_id JOIN content_chunks cc ON cc.id = k.chunk_id -- chunk-visibility-ok: kept holds only chunks the matched arms passed through keywordFilters (buildVisibilityClause with the chunk alias)`;
  return {
    sql: `WITH matched AS (
        ${arms.join('\n        UNION ALL\n        ')}
      ), best AS (
        ${bestCte}
      ), kept AS (
        SELECT b.page_id, b.chunk_id, b.score FROM best b
        ${after}
        ORDER BY b.score DESC, b.page_id ASC
        LIMIT $${params.length - 1} OFFSET $${params.length}
      )
      SELECT p.slug, p.id AS page_id, p.title, p.type, p.source_id, p.effective_date, p.effective_date_source,
        CASE WHEN ${messageId} THEN p.frontmatter->>'message_id' END AS message_id, p.frontmatter->>'thread_id' AS thread_id,
        CASE WHEN ${messageId} THEN NULLIF(p.frontmatter->>'subject', '') END AS source_subject,
        ${outerChunkSelect}
      ORDER BY k.score DESC, k.page_id ASC`,
    params,
    chunkDriven: useChunkDriven,
    ...(useChunkDriven || (!handlesOnly && !m.handleWhere && Boolean(m.broadScopeCheck)) ? { preferIndex: true } : {}),
  };
}
