/**
 * Shared CJK keyword-fallback SQL builder (#3986).
 *
 * `websearch_to_tsquery` with an ASCII-stemming FTS config ('english', …)
 * can't tokenize CJK, so FTS keyword recall is zero for Chinese / Japanese /
 * Korean queries. Both engines fall back to a term-by-term LIKE/ILIKE match with
 * term-frequency ranking (v0.32.7 on PGLite; ported to Postgres by #3986).
 * The SQL is built ONCE here with $N positional params so the two engines
 * cannot drift; each engine supplies only its own executor.
 *
 * Ranking: term-frequency count per term via
 * (length(chunk) - length(replace(chunk, term, ''))) / length(term),
 * plus a bonus for contiguous raw-query occurrences when multi-term, and a
 * position() tiebreaker so earlier-in-chunk hits outrank later ones.
 *
 * Parameter bindings:
 *   - LIKE parameters are individually escaped with escapeLikePattern and
 *     wrapped with %.
 *   - Raw terms and raw query are bound unescaped for ranking arithmetic.
 *   - Explicit `ESCAPE '\'` on LIKE/ILIKE clauses; caseless terms use LIKE.
 *   - Empty-query guard returns null without binding SQL.
 */
import type { SearchOpts } from '../types.ts';
import { frontmatterWhereSql } from './frontmatter-where.ts';
import { timelineStaleAtCutoffSql } from './read-policy-sql.ts';
import { chineseQuestionAnchors, escapeLikePattern, cjkMatchAlternatives, cjkMatchTerms } from '../cjk.ts';

/** Query-shape context shared by both engines' CJK fallback call sites. */
export interface CjkKeywordCtx {
  limit: number;
  offset: number;
  sourceFactorCase: string;
  hardExcludeClause: string;
  visibilityClause: string;
  detailFilter: string;
  opts: SearchOpts | undefined;
  /** true = page-grain (best chunk per page); false = chunk-grain. */
  dedup: boolean;
  /** Literal substrings used only for the any-word retry of an unspaced question. */
  questionWords?: string[];
}

export interface CjkKeywordSql {
  sql: string;
  params: unknown[];
}

/**
 * `match: 'all'` (default) is today's strict AND; `'any'` is the OR fallback
 * (#6043): a chunk matching any term qualifies and ranks by how many terms it
 * matches, then by the usual term-frequency score, so all-term chunks always
 * outrank partial ones. `candidateIds` restricts scoring to a candidate set
 * from `buildCJKCandidateSql` (the capped retry, #5989). When questionWords
 * is set, the retry requires co-occurrence for longer questions and reserves
 * the top tier for a literal match of the entire question (#13824).
 */
export interface CjkKeywordVariant {
  match?: 'all' | 'any';
  candidateIds?: number[];
}

/** Bound for the matched-term count inside the OR score, above any realistic per-chunk TF sum. */
export const MATCHED_TERM_WEIGHT = 1000;

/**
 * GST-4141: the match tier of a row a tiered statement returned (the any-term retry, or a strict pass of several
 * alternatives), whose score is `MATCHED_TERM_WEIGHT * tier` plus a term-frequency part below one tier. Kept off the
 * enumerable fields, so it never reaches a response and a copy of the row (a fused row with a fused score) drops it.
 */
const KEYWORD_TIER = Symbol('cjk keyword tier');
type Tiered = { [KEYWORD_TIER]?: number };
export function markKeywordTier<T extends object>(row: T, tier: unknown): T {
  const n = Number(tier);
  if (Number.isInteger(n) && n > 0) Object.defineProperty(row, KEYWORD_TIER, { value: n, enumerable: false });
  return row;
}
export function keywordTier(row: object): number | undefined {
  return (row as Tiered)[KEYWORD_TIER];
}

export function buildCJKKeywordSql(query: string, ctx: CjkKeywordCtx, variant: CjkKeywordVariant = {}): CjkKeywordSql | null {
  const { limit, offset, sourceFactorCase, hardExcludeClause, visibilityClause, detailFilter, opts, dedup } = ctx;
  const qRaw = query;
  if (qRaw.length === 0) return null;
  const words = variant.match === 'any' ? ctx.questionWords : undefined;
  const terms = words ?? cjkMatchTerms(qRaw);
  if (terms.length === 0) return null;
  const any = variant.match === 'any' && terms.length > 1;

  const params: unknown[] = [];

  // For the question retry, strpos and frequency scoring share the raw bindings.
  const matchIndices = bindTerms(params, terms, words !== undefined);
  const rawTermIndices = words ? matchIndices : terms.map(term => params.push(term));

  // Raw full query parameter for contiguous match bonus and tiebreaker.
  params.push(qRaw);
  const qRawIndex = params.length;

  params.push(limit);
  const limitIndex = params.length;
  params.push(offset);
  const offsetIndex = params.length;

  const { extraFilter, beforeDateParam } = shapeFilters(opts, params);
  let fromClause = 'content_chunks cc';
  if (variant.candidateIds) {
    params.push(variant.candidateIds);
    // chunk-visibility-ok: ctx.visibilityClause is buildVisibilityClause(..., { chunkAlias: 'cc' }) (engine searchKeywordCJK)
    fromClause = `unnest($${params.length}::bigint[]) AS cand(id) JOIN content_chunks cc ON cc.id = cand.id`;
  }
  const groups = cjkMatchAlternatives(qRaw);
  const { whereLikeClause, matchedExpr: matched } = words
    ? questionClauses(words, matchIndices)
    : likeClauses(terms, matchIndices, any, groups);
  const matchedExpr = matched();

  const frequency = (idx: number) =>
    `((LENGTH(cc.chunk_text) - LENGTH(REPLACE(cc.chunk_text, $${idx}, ''))) / NULLIF(LENGTH($${idx}), 0)::real)`;
  // Within a partial tier, damp repeated words and give earlier mentions
  // (often the subject) more weight. Every word is a substring of qRaw.
  const termFreqExpr = rawTermIndices.map((idx, i) => words
    ? `(LN(1 + ${frequency(idx)}) / SQRT(${1 + qRaw.indexOf(words[i]!)}))`
    : frequency(idx)).join(' + ');
  const qRawBonusExpr = !words && terms.length > 1 ? ` + ${frequency(qRawIndex)}` : '';
  const positionExpr = `COALESCE(1.0 / NULLIF(POSITION($${qRawIndex} IN cc.chunk_text), 0)::real, 0.0)`;

  // Term-frequency count: count occurrences of each term in chunk_text via
  // (length(chunk) - length(replace(chunk, term, ''))) / length(term),
  // plus bonus for contiguous raw query occurrences when multi-term, and
  // position()-tiebreaker so earlier-in-chunk hits outrank later ones.
  // The OR fallback adds the matched-term count outside the source factor,
  // so a boosted partial match never outscores an all-term chunk.
  // Verbatim questions keep exactly the strict pass's TF and position, even
  // when their component words occur many more times on another page.
  const exact = words && literalMatch(qRaw, qRawIndex);
  const tf = exact
    ? `CASE WHEN ${exact} THEN ${frequency(qRawIndex)} ELSE ${termFreqExpr} END`
    : termFreqExpr + qRawBonusExpr;
  const tfScoreExpr = `((${tf} + ${positionExpr}) * ${sourceFactorCase})`;
  // GST-4037: rows order by the matched-term tier, then by the uncapped term-frequency score, as two keys. A strict pass
  // and its any-term retry share that order, so the strict rows are exactly the retry's leading rows and an OFFSET page
  // means the same rows whichever pass served it (hybrid search runs the retry only when the strict page comes back
  // short). A strict pass of one alternative has a single tier and returns the term-frequency score; a pass with tiers
  // (the retry, or a strict pass of several alternatives) returns #10417's matched-terms score with the term-frequency
  // part held below one tier, so callers that re-sort by score (keyless hybrid search) keep the tier order.
  const tierExpr = exact
    ? `CASE WHEN ${exact} THEN ${words.length + 1} ELSE ${matchedExpr} END`
    : any || (terms.length > 1 && groups.length > 1) ? `(${matchedExpr})` : undefined;
  const scoreOf = tierExpr ? `(${MATCHED_TERM_WEIGHT} * match_tier + LEAST(tf_rank, ${MATCHED_TERM_WEIGHT - 1}))` : 'tf_rank';
  const staleColumn = `${timelineStaleAtCutoffSql('p.id', 'p.updated_at', beforeDateParam, opts?.beforeDateInclusive)} AS stale`;
  return assemble({ dedup, fromClause, tierExpr, tfExpr: tfScoreExpr, scoreOf, whereLikeClause, detailFilter, extraFilter, hardExcludeClause, visibilityClause, staleColumn, limitIndex, offsetIndex, params });
}

/**
 * The capped candidate stage (#5989): up to `cap` chunk ids matching every
 * term (`match: 'all'`) or any term (`'any'`, excluding `excludeIds`), by an
 * unordered LIKE scan with the same shape, source and visibility filters as
 * the scoring query. Ids only, so the scan stops at the cap instead of
 * scoring every match.
 */
export function buildCJKCandidateSql(
  query: string,
  ctx: CjkKeywordCtx,
  stage: { match: 'all' | 'any'; cap: number; excludeIds?: number[] },
): CjkKeywordSql | null {
  // Bind only the words that may admit a candidate. Modifiers still rank it in the scoring query.
  const words = stage.match === 'any' && ctx.questionWords ? chineseQuestionAnchors(ctx.questionWords) : undefined;
  const groups = cjkMatchAlternatives(query);
  const any = stage.match === 'any' && cjkMatchTerms(query).length > 1;
  // Bind only the terms the stage's WHERE names: a relaxed alternative holding a quoted phrase names its phrases alone.
  const terms = words ?? [...new Set(any ? groups.flatMap(group => group.phrases.length ? group.phrases : group.terms) : groups.flatMap(group => group.terms))];
  if (query.length === 0 || terms.length === 0) return null;
  const params: unknown[] = [];
  const matchIndices = bindTerms(params, terms, words !== undefined);
  let { extraFilter } = shapeFilters(ctx.opts, params);
  if (stage.excludeIds?.length) {
    params.push(stage.excludeIds);
    extraFilter += ` AND cc.id != ALL($${params.length}::bigint[])`;
  }
  params.push(stage.cap);
  const capIndex = params.length;
  // #10613: inside candidate narrowing AND-groups, test longer (more selective / trigram-indexable)
  // CJK terms first so short 1-2 character terms don't scan before selective terms short-circuit.
  const orderedGroups = groups.map((group) => ({
    terms: [...group.terms].sort((a, b) => b.length - a.length),
    phrases: [...group.phrases].sort((a, b) => b.length - a.length),
  }));
  const { whereLikeClause } = words
    ? questionClauses(words, matchIndices)
    : likeClauses(terms, matchIndices, any, orderedGroups);
  return {
    // chunk-visibility-ok: ctx.visibilityClause is buildVisibilityClause(..., { chunkAlias: 'cc' }) (engine searchKeywordCJK)
    sql: `SELECT cc.id AS chunk_id
          FROM content_chunks cc
          JOIN pages p ON p.id = cc.page_id
          JOIN sources s ON s.id = p.source_id
          WHERE ${whereLikeClause} ${ctx.detailFilter}${extraFilter} ${ctx.hardExcludeClause} ${ctx.visibilityClause}${ctx.dedup ? `
            AND cc.modality = 'text'` : ''}
          LIMIT $${capIndex}`,
    params,
  };
}

function bindTerms(params: unknown[], terms: string[], literal: boolean): number[] {
  return terms.map(term => params.push(literal ? term : `%${escapeLikePattern(term)}%`));
}

// The generated terms are literals. Use strpos for the scan, folding case
// only for mixed text, just like the strict pass chooses LIKE vs ILIKE.
function literalMatch(term: string, index: number): string {
  return term.toLowerCase() === term.toUpperCase()
    ? `strpos(cc.chunk_text, $${index}) > 0`
    : `strpos(lower(cc.chunk_text), lower($${index})) > 0`;
}

/** Require co-occurrence on longer questions so a common word alone cannot exhaust the cap (#9852). */
function questionClauses(words: string[], indices: number[]) {
  const votes = words.map((word, i) => `(${literalMatch(word, indices[i]!)})::int`);
  const matches = votes.join(' + ');
  const anchors = chineseQuestionAnchors(words);
  const required = anchors.map(word => votes[words.indexOf(word)]).join(' + ');
  const minimum = anchors.length >= 3 ? 2 : 1;
  // Spell out the upper bound too. On a 570k-chunk Postgres 16 fixture, a
  // one-sided estimate picked a serial index scan for rare matches. The same
  // predicate as a closed range let the planner choose a parallel scan.
  return { whereLikeClause: `(${required}) BETWEEN ${minimum} AND ${anchors.length}`, matchedExpr: () => matches };
}

/**
 * #10417: the all-terms stage requires every term of one cjkMatchAlternatives alternative; the any-term stage any term,
 * ranking a chunk that satisfies an alternative above every partial one. GST-4037: a quoted phrase stays required in the
 * any-term stage, so an alternative holding one matches on its phrases alone and its unquoted words only rank.
 */
const anyOf = (alternatives: string[]) => alternatives.length === 1 ? alternatives[0]! : `(${alternatives.map(alt => `(${alt})`).join(' OR ')})`;

function likeClauses(terms: string[], likeParamIndices: number[], any: boolean, groups: Array<{ terms: string[]; phrases: string[] }>): { whereLikeClause: string; matchedExpr: () => string } {
  const likes = likeParamIndices.map((idx, termIndex) => {
    const term = terms[termIndex];
    const operator = term.toLowerCase() === term.toUpperCase() ? 'LIKE' : 'ILIKE';
    return `cc.chunk_text ${operator} $${idx} ESCAPE '\\'`;
  });
  const firstIndex = new Map<string, number>();
  terms.forEach((term, i) => { if (!firstIndex.has(term)) firstIndex.set(term, i); });
  const like = (term: string) => likes[firstIndex.get(term)!]!;
  const strict = () => anyOf(groups.map(group => group.terms.map(like).join(' AND ')));
  const relaxed = () => groups.some(group => group.phrases.length)
    ? anyOf(groups.map(group => group.phrases.length ? group.phrases.map(like).join(' AND ') : `(${group.terms.map(like).join(' OR ')})`))
    : `(${likes.join(' OR ')})`;
  return {
    whereLikeClause: any ? relaxed() : strict(),
    // Read only by the scoring query, which binds every term.
    matchedExpr: () => likes.map(l => `(${l})::int`).join(' + ') + (groups.length > 1 ? ` + (${strict()})::int * ${likes.length + 1}` : ''),
  };
}

function shapeFilters(opts: SearchOpts | undefined, params: unknown[]): { extraFilter: string; beforeDateParam?: string } {
  let extraFilter = '';
  let beforeDateParam: string | undefined;
  // #4480: the CJK arm must honor the SAME shape filters as the main
  // keyword arm. type/types/exclude_slugs were silently dropped here, so a
  // typed query (`gbrain whoknows` → types:['person','company']) or an
  // exclude-scoped query returned out-of-contract rows for CJK text while
  // ASCII text filtered correctly.
  if (opts?.type) {
    params.push(opts.type);
    extraFilter += ` AND p.type = $${params.length}`;
  }
  if (opts?.types && opts.types.length > 0) {
    params.push(opts.types);
    extraFilter += ` AND p.type = ANY($${params.length}::text[])`;
  }
  extraFilter += frontmatterWhereSql('p', opts?.where, json => `$${params.push(json)}`);
  if (opts?.exclude_slugs?.length) {
    params.push(opts.exclude_slugs);
    extraFilter += ` AND p.slug != ALL($${params.length}::text[])`;
  }
  if (opts?.language) {
    params.push(opts.language);
    extraFilter += ` AND cc.language = $${params.length}`;
  }
  if (opts?.symbolKind) {
    params.push(opts.symbolKind);
    extraFilter += ` AND cc.symbol_type = $${params.length}`;
  }
  if (opts?.afterDate) {
    params.push(opts.afterDate);
    extraFilter += ` AND COALESCE(p.effective_date, p.updated_at, p.created_at) ${opts?.afterDateInclusive ? '>=' : '>'} $${params.length}::text::timestamptz`;
  }
  if (opts?.beforeDate) {
    params.push(opts.beforeDate);
    beforeDateParam = `$${params.length}::text::timestamptz`;
    extraFilter += ` AND COALESCE(p.effective_date, p.updated_at, p.created_at) ${opts?.beforeDateInclusive ? '<=' : '<'} ${beforeDateParam}`;
  }
  // v0.34.1 (#861 — P0 leak seal): source-isolation on the CJK fallback path.
  if (opts?.sourceIds && opts.sourceIds.length > 0) {
    params.push(opts.sourceIds);
    extraFilter += ` AND p.source_id = ANY($${params.length}::text[])`;
  } else if (opts?.sourceId) {
    params.push(opts.sourceId);
    extraFilter += ` AND p.source_id = $${params.length}`;
  }
  return { extraFilter, beforeDateParam };
}

const DISPLAY_COLUMNS = `p.slug, p.id as page_id, p.title, p.type, p.source_id,
           p.effective_date, p.effective_date_source,
           CASE WHEN NULLIF(regexp_replace(p.frontmatter->>'message_id', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') IS NOT NULL
             THEN p.frontmatter->>'message_id' END AS message_id, p.frontmatter->>'thread_id' AS thread_id,
           CASE WHEN NULLIF(regexp_replace(p.frontmatter->>'message_id', '^[[:space:]]+|[[:space:]]+$', '', 'g'), '') IS NOT NULL
             THEN NULLIF(p.frontmatter->>'subject', '') END AS source_subject,
           cc.id as chunk_id, cc.chunk_index, cc.chunk_text, cc.chunk_source`;
/**
 * Page grain (GST-4037): every matching chunk is scored with ids only, the best chunk per page is kept, and LIMIT/OFFSET
 * cut that page list, so the window is a slice of one fixed page order: a long page with many matching chunks can no
 * longer fill a chunk pool and push other pages past a later OFFSET. Display columns and `stale` are read for the
 * window's rows alone.
 */
function assemble(a: {
  dedup: boolean; fromClause: string; tierExpr: string | undefined; tfExpr: string; scoreOf: string; whereLikeClause: string; detailFilter: string;
  extraFilter: string; hardExcludeClause: string; visibilityClause: string; staleColumn: string; limitIndex: number; offsetIndex: number; params: unknown[];
}): CjkKeywordSql {
  const { dedup, fromClause, tierExpr, tfExpr, scoreOf, whereLikeClause, detailFilter, extraFilter, hardExcludeClause, visibilityClause, staleColumn, limitIndex, offsetIndex, params } = a;
  const scored = `SELECT ${dedup ? 'p.slug, p.source_id, p.id AS page_id, cc.id AS chunk_id' : `${DISPLAY_COLUMNS}, ${staleColumn}`},
             ${tierExpr ?? '0'} AS match_tier, ${tfExpr} AS tf_rank
           FROM ${fromClause}
           JOIN pages p ON p.id = cc.page_id
           JOIN sources s ON s.id = p.source_id
           WHERE ${whereLikeClause} ${detailFilter}${extraFilter} ${hardExcludeClause} ${visibilityClause}`;
  const order = 'match_tier DESC, tf_rank DESC, page_id ASC, chunk_id ASC';
  if (dedup) {
    return {
      // chunk-visibility-ok: the display join reads only the window's chunk ids, which `ranked` took through ctx.visibilityClause (buildVisibilityClause with chunkAlias 'cc')
      sql: `WITH ranked AS (
           ${scored}
             AND cc.modality = 'text'
         ),
         best_per_page AS (
           SELECT DISTINCT ON (COALESCE(source_id, 'default'), slug) * FROM ranked
           ORDER BY COALESCE(source_id, 'default'), slug, ${order}
         ),
         page_window AS (
           SELECT page_id, chunk_id, match_tier, tf_rank, ${scoreOf} AS score FROM best_per_page
           ORDER BY ${order}
           LIMIT $${limitIndex} OFFSET $${offsetIndex}
         )
         SELECT ${DISPLAY_COLUMNS}, w.score, w.match_tier, ${staleColumn}
         FROM page_window w
         JOIN content_chunks cc ON cc.id = w.chunk_id
         JOIN pages p ON p.id = w.page_id
         ORDER BY w.match_tier DESC, w.tf_rank DESC, w.page_id ASC, w.chunk_id ASC`,
      params,
    };
  }
  return {
    sql: `SELECT *, ${scoreOf} AS score FROM (
           ${scored}
         ) scored
         ORDER BY ${order}
         LIMIT $${limitIndex} OFFSET $${offsetIndex}`,
    params,
  };
}
