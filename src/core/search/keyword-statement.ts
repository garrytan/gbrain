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
import { handleMatchSql, slugHandles } from './keyword-handles.ts';
import { KEYWORD_COUNT_CAP } from './keyword-count-text.ts';

export { KEYWORD_COUNT_CAP };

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

interface KeywordFilterParts {
  full: string;
  chunkFilters: string;
  pageFilters: string;
  pageFiltered: boolean;
  scope: { idx: number; many: boolean } | null;
}

interface KeywordMatch {
  where: string;
  score: string;
  predicate: string;
  rawRank: string;
  factor: string;
  allPositiveBoosts: boolean;
  chunkFilters: string;
  pageFilters: string;
  chunkDriven: boolean;
  scope: { idx: number; many: boolean } | null;
  handleWhere?: string;
  handleScore?: string;
  params: unknown[];
  whereParamCount: number;
}

const FROM = `content_chunks cc JOIN pages p ON p.id = cc.page_id JOIN sources s ON s.id = p.source_id`;

function allSourcesSql(scope: { idx: number; many: boolean }): string {
  return `NOT EXISTS (SELECT 1 FROM sources ls WHERE NOT ls.archived AND (ls.id <> ${scope.many ? `ALL($${scope.idx}::text[])` : `$${scope.idx}`}) IS NOT FALSE)`;
}

/** The shared match: WHERE text (with leading predicate) and the chunk score, or null when nothing can match. */
export function buildKeywordMatch(query: string, opts: SearchOpts | undefined, handles: readonly string[] | null = slugHandles(query, true), handlesOnly = false): KeywordMatch | null {
  const params: unknown[] = [];
  let predicate: string;
  let rank: () => string;
  const cjk = hasCJK(query);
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
    const textParam = `$${params.length}`;
    rank = () => `ts_rank(cc.search_vector, ${tsq}) * ${keywordPhraseFactorSql(getFtsLanguage(), textParam, opts?.keywordPhrase === true)}`;
  }
  const textParts = handlesOnly ? null : keywordFilterParts(opts, params);
  const where = textParts ? predicate + textParts.full : '';
  let handleWhere: string | undefined;
  if (handles?.length && !cjk) handleWhere = `${handleMatchSql('p', `$${params.push(handles)}`)}${keywordFilterParts(opts, params).full}`;
  const whereParamCount = params.length;
  const boostMap = opts?.source_boosts ?? resolveBoostMap();
  const factor = buildSourceFactorCase('p.slug', boostMap, opts?.detail);
  const allPositiveBoosts = opts?.detail?.trim().toLowerCase() === 'high'
    || Object.values(boostMap).every(f => !Number.isFinite(f) || f > 0);
  const rawRank = rank();
  return {
    where,
    score: `((${rawRank}) * ${factor})::float8`,
    predicate,
    rawRank,
    factor,
    allPositiveBoosts,
    chunkFilters: textParts?.chunkFilters ?? '',
    pageFilters: textParts?.pageFilters ?? '',
    chunkDriven: !cjk && !handlesOnly && !textParts?.pageFiltered,
    scope: textParts?.scope ?? null,
    params,
    whereParamCount,
    ...(handleWhere ? { handleWhere, handleScore: `((1 + ${rank()}) * ${factor})::float8` } : {}),
  };
}

/** The page filters, hard excludes and visibility every keyword match applies after its predicate. */
function keywordFilterParts(opts: SearchOpts | undefined, params: unknown[]): KeywordFilterParts {
  const add = (value: unknown, clause: (n: string) => string): string => { params.push(value); return ` AND ${clause(`$${params.length}`)}`; };
  let chunkFilters = '';
  if (opts?.detail === 'low') chunkFilters += ` AND cc.chunk_source = 'compiled_truth'`;
  if (opts?.language) chunkFilters += add(opts.language, n => `cc.language = ${n}`);
  if (opts?.symbolKind) chunkFilters += add(opts.symbolKind, n => `cc.symbol_type = ${n}`);

  let selectivePageFilters = '';
  if (opts?.type) selectivePageFilters += add(opts.type, n => `p.type = ${n}`);
  if (opts?.types?.length) selectivePageFilters += add(opts.types, n => `p.type = ANY(${n}::text[])`);
  selectivePageFilters += frontmatterWhereSql('p', opts?.where, json => `$${params.push(json)}`);
  const dated = `COALESCE(p.effective_date, p.updated_at, p.created_at)`;

  let extraPageFilters = '';
  if (opts?.exclude_slugs?.length) extraPageFilters += add(opts.exclude_slugs, n => `p.slug != ALL(${n}::text[])`);
  if (opts?.afterDate) selectivePageFilters += add(opts.afterDate, n => `${dated} ${opts.afterDateInclusive ? '>=' : '>'} ${n}::text::timestamptz`);
  if (opts?.beforeDate) selectivePageFilters += add(opts.beforeDate, n => `${dated} ${opts.beforeDateInclusive ? '<=' : '<'} ${n}::text::timestamptz`);

  let sourceFilter = '';
  let scope: { idx: number; many: boolean } | null = null;
  if (opts?.sourceIds?.length) {
    sourceFilter = add(opts.sourceIds, n => `p.source_id = ANY(${n}::text[])`);
    scope = { idx: params.length, many: true };
  } else if (opts?.sourceId) {
    sourceFilter = add(opts.sourceId, n => `p.source_id = ${n}`);
    scope = { idx: params.length, many: false };
  }
  const hardExclude = buildHardExcludeClause('p.slug', resolveHardExcludes(opts?.exclude_slug_prefixes, opts?.include_slug_prefixes));
  const visibility = buildVisibilityClause('p', 's', { ...opts, chunkAlias: 'cc' });
  const pageFilters = `${selectivePageFilters}${extraPageFilters}${sourceFilter} ${hardExclude} ${visibility}`;
  return {
    full: `${chunkFilters}${pageFilters} AND cc.modality = 'text'`,
    chunkFilters,
    pageFilters,
    pageFiltered: selectivePageFilters.length > 0,
    scope,
  };
}

/** Distinct matching pages, capped at KEYWORD_COUNT_CAP + 1. */
export function buildKeywordCountStatement(query: string, opts: SearchOpts | undefined): { sql: string; params: unknown[]; chunkDriven?: boolean } | null {
  const m = buildKeywordMatch(query, opts);
  if (!m) return null;
  const params = m.params.slice(0, m.whereParamCount);
  const pageJoinSql = `SELECT count(*)::int AS n FROM (SELECT DISTINCT cc.page_id FROM ${FROM} WHERE ${m.where}${m.handleWhere ? ` UNION SELECT cc.page_id FROM ${FROM} WHERE ${m.handleWhere}` : ''} LIMIT ${KEYWORD_COUNT_CAP + 1}) matched`;
  if (!m.chunkDriven || m.handleWhere) return { sql: pageJoinSql, params };
  // chunk-visibility-ok: pageFilters carries buildVisibilityClause(..., { chunkAlias: 'cc' }), applied to every candidate in the page probe;
  // DISTINCT ON (page_id) ORDER BY body_generation ASC NULLS FIRST preserves (body_generation IS NULL OR body_generation <= p.body_generation) while emitting at most one row per page so LIMIT stops immediately.
  const chunkDrivenCount = `(
    WITH sample_chunks AS MATERIALIZED (
      SELECT cc.page_id, cc.body_generation
      FROM content_chunks cc
      WHERE ${m.predicate} AND cc.modality = 'text' ${m.chunkFilters}
      LIMIT ${KEYWORD_COUNT_CHUNK_SAMPLE}
    ),
    sample_pages AS MATERIALIZED (
      SELECT p.id
      FROM (
        SELECT DISTINCT ON (page_id) page_id, body_generation
        FROM sample_chunks
        ORDER BY page_id, body_generation ASC NULLS FIRST
      ) cc
      CROSS JOIN LATERAL (
        SELECT p.id FROM pages p JOIN sources s ON s.id = p.source_id
        WHERE p.id = cc.page_id ${m.pageFilters}
        LIMIT 1
      ) p
      LIMIT ${KEYWORD_COUNT_CAP + 1}
    )
    SELECT CASE WHEN (SELECT count(*) FROM sample_chunks) = ${KEYWORD_COUNT_CHUNK_SAMPLE} AND (SELECT count(*) FROM sample_pages) < ${KEYWORD_COUNT_CAP + 1} THEN (
      SELECT count(*)::int FROM (
        SELECT p.id FROM (
          SELECT DISTINCT ON (cc.page_id) cc.page_id, cc.body_generation
          FROM content_chunks cc
          WHERE ${m.predicate} AND cc.modality = 'text' ${m.chunkFilters}
          ORDER BY cc.page_id, cc.body_generation ASC NULLS FIRST
        ) cc
        CROSS JOIN LATERAL (
          SELECT p.id FROM pages p JOIN sources s ON s.id = p.source_id
          WHERE p.id = cc.page_id ${m.pageFilters}
          LIMIT 1
        ) p
        LIMIT ${KEYWORD_COUNT_CAP + 1}
      ) full_matched
    ) ELSE (SELECT count(*)::int FROM sample_pages) END
  )`;
  if (!m.scope) return { sql: `SELECT ${chunkDrivenCount}::int AS n`, params, chunkDriven: true };
  const allSources = allSourcesSql(m.scope);
  return {
    sql: `SELECT CASE WHEN ${allSources} THEN ${chunkDrivenCount} ELSE (${pageJoinSql}) END::int AS n`,
    params,
    chunkDriven: false,
  };
}

/** One page of matching pages, best chunk each, in keyset order. */
export function buildKeywordPagesStatement(query: string, opts: SearchOpts | undefined, page: KeywordPageWindow): { sql: string; params: unknown[]; chunkDriven?: boolean } | null {
  return pagesStatement(buildKeywordMatch(query, opts), page, false);
}

/**
 * GBRA-108: only the pages the query's slug handles name (best chunk each, the keyword arm's rows for them), or null
 * when it names none. One statement served by idx_pages_slug_basename; the same filters and visibility as the match.
 */
export function buildKeywordHandlePagesStatement(query: string, handles: readonly string[], opts: SearchOpts | undefined, limit: number): { sql: string; params: unknown[]; chunkDriven?: boolean } | null {
  const m = buildKeywordMatch(query, opts, handles, true);
  return m?.handleWhere ? pagesStatement(m, { limit }, true) : null;
}

function pagesStatement(m: KeywordMatch | null, page: KeywordPageWindow, handlesOnly: boolean): { sql: string; params: unknown[]; chunkDriven?: boolean } | null {
  if (!m) return null;
  const useChunkDriven = m.chunkDriven && !handlesOnly && !m.handleWhere;
  let arms: string[];
  if (useChunkDriven) {
    // OFFSET 0 (no LIMIT 1) prevents join pull-up without adding a second Limit node (test/search/keyword-pages-limit-first.test.ts).
    const chunkArm = m.allPositiveBoosts
      ? `-- chunk-visibility-ok: pageFilters carries buildVisibilityClause(..., { chunkAlias: 'cc' }), applied in the LATERAL page probe
        SELECT p.id AS page_id, cc.chunk_id, (cc.raw_score * ${m.factor})::float8 AS score
        FROM (
          SELECT DISTINCT ON (cc.page_id, cc.body_generation)
            cc.page_id, cc.id AS chunk_id, cc.body_generation,
            (${m.rawRank})::float8 AS raw_score
          FROM content_chunks cc
          WHERE ${m.predicate} AND cc.modality = 'text' ${m.chunkFilters}
          ORDER BY cc.page_id, cc.body_generation, raw_score DESC, cc.id ASC
        ) cc
        CROSS JOIN LATERAL (
          SELECT p.id, p.slug, p.frontmatter FROM pages p JOIN sources s ON s.id = p.source_id
          WHERE p.id = cc.page_id ${m.pageFilters}
          OFFSET 0
        ) p`
      : `-- chunk-visibility-ok: pageFilters carries buildVisibilityClause(..., { chunkAlias: 'cc' }), applied in the LATERAL page probe
        SELECT p.id AS page_id, cc.id AS chunk_id, ${m.score} AS score
        FROM (
          SELECT cc.id, cc.page_id, cc.search_vector, cc.body_generation
          FROM content_chunks cc
          WHERE ${m.predicate} AND cc.modality = 'text' ${m.chunkFilters}
          OFFSET 0
        ) cc
        CROSS JOIN LATERAL (
          SELECT p.id, p.slug, p.frontmatter FROM pages p JOIN sources s ON s.id = p.source_id
          WHERE p.id = cc.page_id ${m.pageFilters}
          OFFSET 0
        ) p`;
    if (m.scope) {
      const allSources = allSourcesSql(m.scope);
      arms = [
        `${chunkArm} WHERE ${allSources}`,
        `SELECT cc.page_id, cc.id AS chunk_id, ${m.score} AS score FROM ${FROM} WHERE ${m.where} AND NOT ${allSources}`,
      ];
    } else {
      arms = [chunkArm];
    }
  } else {
    arms = [
      ...(handlesOnly ? [] : [`SELECT cc.page_id, cc.id AS chunk_id, ${m.score} AS score FROM ${FROM} WHERE ${m.where}`]),
      ...(m.handleWhere ? [`SELECT cc.page_id, cc.id AS chunk_id, ${m.handleScore} AS score FROM ${FROM} WHERE ${m.handleWhere}`] : []),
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
  return {
    sql: `WITH matched AS (
        ${arms.join('\n        UNION ALL\n        ')}
      ), best AS (
        SELECT DISTINCT ON (page_id) page_id, chunk_id, score FROM matched ORDER BY page_id, score DESC, chunk_id ASC
      ), kept AS (
        SELECT b.page_id, b.chunk_id, b.score FROM best b
        ${after}
        ORDER BY b.score DESC, b.page_id ASC
        LIMIT $${params.length - 1} OFFSET $${params.length}
      )
      SELECT p.slug, p.id AS page_id, p.title, p.type, p.source_id, p.effective_date, p.effective_date_source,
        CASE WHEN ${messageId} THEN p.frontmatter->>'message_id' END AS message_id, p.frontmatter->>'thread_id' AS thread_id,
        CASE WHEN ${messageId} THEN NULLIF(p.frontmatter->>'subject', '') END AS source_subject,
        cc.id AS chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source, k.score, false AS stale
      FROM kept k JOIN pages p ON p.id = k.page_id JOIN content_chunks cc ON cc.id = k.chunk_id -- chunk-visibility-ok: kept holds only chunks the matched arms passed through keywordFilters (buildVisibilityClause with the chunk alias)
      ORDER BY k.score DESC, k.page_id ASC`,
    params,
    chunkDriven: useChunkDriven && !m.scope,
  };
}
