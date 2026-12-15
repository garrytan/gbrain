/**
 * Rare words in the keyword arm's OR fallback (GBRA-156, after #7471). When
 * no chunk holds every query word, the arm retries with the OR of its words,
 * and ts_rank knows no term rarity: a chunk naming a common word several
 * times outranks the few chunks holding a rare one, so "Acme Quokka" on a
 * brain of Acme notes returned every Acme note before the one Quokka page.
 *
 * For a retry of at most RARITY_MAX_KEYWORD_TERMS words, one statement reads,
 * per word, the pages of up to RARE_TERM_CHUNK_CAP chunks that hold it (index
 * served, read-only, and only compared against rows the retry already
 * authorized). A word whose chunks all fit is rare and weighs 1 / its page
 * count. The engine runs its retry statement once more with the OR of the
 * rarest words whose pages together fit the limit, ranked with the full OR
 * query, so rows the first retry's limit cut come back with comparable
 * scores. Rows sort by the summed weight of the
 * rare words their page holds, then in retry order. With no rare word, or
 * when the read fails, the retry's rows are returned unchanged.
 *
 * #7491: the keyword arm first ranked by rarity only for retries of at most
 * RARITY_MAX_TERMS words, so a question ("What did the team say about the
 * quokka?") ranked long chunks repeating its common words above the page
 * holding its rare one. Each word's read is bounded on its own, so the arm
 * now weighs up to RARITY_MAX_KEYWORD_TERMS words; the title arm, which runs
 * one statement per word, keeps RARITY_MAX_TERMS.
 */
import { chunkVisibleFilter } from './safe-chunks.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { queryIdentifierTokens } from './identifier-query.ts';
import type { OrTokenShareRow } from './keyword-or-narrow.ts';
import { MAX_WEBSEARCH_QUERY_TERMS, orFallbackTokens } from './sql-ranking.ts';

/** Title-arm OR retries of at most this many words rank rare words first (engine-sql/titles.ts rankByRarity); kept at 4 because the title arm runs one statement per word. */
export const RARITY_MAX_TERMS = 4;

/** Maximum informative (non-stopword, non-common) terms weighed per keyword-arm OR retry. */
export const RARITY_MAX_KEYWORD_TERMS = 12;

/** A word matching at most this many chunks is rare; the read stops one past it. */
export const RARE_TERM_CHUNK_CAP = 400;

/** Brain config key for rolling back GST-6937 A1+A2 keyword hygiene (`false|0|off` disables; default on). */
export const KEYWORD_HYGIENE_KEY = 'search.keyword_hygiene';

/** Parse `search.keyword_hygiene` config values (`false|0|off|no` -> false, `true|1|on|yes` -> true, else undefined). */
export function parseKeywordHygieneConfig(raw: string | null | undefined): boolean | undefined {
  const v = raw?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === '0' || v === 'false' || v === 'off' || v === 'no') return false;
  if (v === '1' || v === 'true' || v === 'on' || v === 'yes') return true;
  return undefined;
}

/** Resolve effective A1+A2 keyword hygiene from per-call override over `search.keyword_hygiene` config (default on). */
export function resolveKeywordHygiene(perCall: boolean | undefined, configRaw: string | null | undefined): boolean {
  return perCall !== undefined ? perCall : parseKeywordHygieneConfig(configRaw) !== false;
}

/** Pure runtime gate for GST-6937 A1+A2 keyword hygiene (`SearchOpts.keywordHygiene === false` disables). */
export function isKeywordHygieneEnabled(override?: boolean): boolean {
  return override !== false;
}

/**
 * Exact 127-word PostgreSQL `english.stop` list (matching `rust/crates/gbrain-store/src/keyword/stem.rs`).
 * Used only by the Rust keyword member (which refuses non-English `GBRAIN_FTS_LANGUAGE`) to mirror
 * `rareTermPagesSql('english')`'s `numnode(websearch_to_tsquery('english', term)) > 0` filter before
 * capping at `RARITY_MAX_KEYWORD_TERMS` without adding a new Rust NAPI method. Postgres and PGLite
 * always filter stopwords natively via `ftsLang` in SQL.
 */
export const ENGLISH_FTS_STOPWORDS: ReadonlySet<string> = new Set((
  'i me my myself we our ours ourselves you your yours yourself yourselves he him his himself '
  + 'she her hers herself it its itself they them their theirs themselves what which who whom this that these those am is are '
  + 'was were be been being have has had having do does did doing a an the and but if or because as until while of at by for '
  + 'with about against between into through during before after above below to from up down in out on off over under again '
  + 'further then once here there when where why how all any both each few more most other some such no nor not only own same '
  + 'so than too very s t can will just don should now'
).split(' '));

/**
 * Per informative word (`$1` text[]), the distinct pages of its first `$2` + 1 matching text chunks and that chunk count.
 * Language-native stopwords (`numnode(websearch_to_tsquery(ftsLang, term)) = 0`) are dropped before taking at most
 * `RARITY_MAX_KEYWORD_TERMS` terms in priority order (`u.ord`), so long natural-language queries never disable
 * rarity ranking and stopwords never trigger chunk index scans.
 */
export function rareTermPagesSql(ftsLang: string): string {
  // chunk-visibility-ok: the LATERAL page probe applies deleted_at, rederiveHiddenSql and chunkVisibleFilter to every candidate chunk before LIMIT.
  return `SELECT u.term, m.chunks, COALESCE(m.page_ids, '{}') AS page_ids
    FROM (
      SELECT r.term, r.ord, tq.q
      FROM unnest($1::text[]) WITH ORDINALITY AS r(term, ord)
      CROSS JOIN LATERAL (SELECT websearch_to_tsquery('${ftsLang}', r.term) AS q) tq
      WHERE numnode(tq.q) > 0
      ORDER BY r.ord
      LIMIT ${RARITY_MAX_KEYWORD_TERMS}
    ) u
    CROSS JOIN LATERAL (SELECT count(*)::int AS chunks, array_agg(DISTINCT x.page_id) AS page_ids FROM (
      SELECT cc.page_id FROM (
        SELECT cc.page_id, cc.body_generation FROM content_chunks cc
        WHERE cc.search_vector @@ u.q AND cc.modality = 'text'
        OFFSET 0
      ) cc
      CROSS JOIN LATERAL (
        SELECT p.id FROM pages p
        WHERE p.id = cc.page_id AND p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')} AND ${chunkVisibleFilter('p', 'cc')}
        LIMIT 1
      ) p
      LIMIT $2::int + 1) x) m
    ORDER BY u.ord`;
}

export interface RareTermPages { term: string; chunks: number | string; page_ids: unknown[] }

export interface SelectRarityCandidateOpts {
  /** Tokens already known to exceed `RARE_TERM_CHUNK_CAP` from `pg_stats` (Postgres). */
  common?: ReadonlySet<string>;
  /** Analyzed `orTokenSharesSql` rows (Postgres), carrying language-native `lexemes` and `share`. */
  shares?: readonly OrTokenShareRow[];
  /** Language-native stopword set when filtering in JS (Rust English-only parity). */
  stopwords?: ReadonlySet<string>;
  /** Cap applied after stopword/common filtering; omitted when SQL `rareTermPagesSql` drops stopwords and applies `LIMIT 12`. */
  maxTerms?: number;
  /** Rollback toggle override (defaults to `isKeywordHygieneEnabled()`). */
  hygiene?: boolean;
}

/**
 * Select and prioritize candidate terms for keyword OR-fallback rarity ranking (GST-6937 A1).
 * Drops language-native stopwords (when known in JS) and `common` terms before applying
 * `RARITY_MAX_KEYWORD_TERMS`. Queries with <= `RARITY_MAX_KEYWORD_TERMS` raw tokens keep original
 * query order; longer queries prioritize untracked then lowest-share tokens when `shares` exist,
 * otherwise identifier-derived tokens then longest tokens (preserving query order on ties).
 */
export function selectRarityCandidateTerms(query: string, opts: SelectRarityCandidateOpts = {}): string[] | null {
  const raw = orFallbackTokens(query);
  if (raw.length < 2) return null;
  if (!isKeywordHygieneEnabled(opts.hygiene)) {
    if (raw.length > RARITY_MAX_KEYWORD_TERMS) return null;
    return opts.common ? raw.filter(t => !opts.common!.has(t)) : raw;
  }
  const bounded = raw.length > MAX_WEBSEARCH_QUERY_TERMS ? raw.slice(0, MAX_WEBSEARCH_QUERY_TERMS) : raw;
  const shareByToken = opts.shares?.length ? new Map(opts.shares.map(s => [s.token, s])) : null;
  const filtered: Array<{ term: string; idx: number }> = [];
  for (let idx = 0; idx < bounded.length; idx++) {
    const term = bounded[idx]!;
    if (opts.common?.has(term)) continue;
    const shareRow = shareByToken?.get(term);
    if (shareRow && Number(shareRow.lexemes) === 0) continue;
    if (opts.stopwords && Buffer.byteLength(term, 'utf8') <= 1000 && opts.stopwords.has(term.toLowerCase())) continue;
    filtered.push({ term, idx });
  }
  if (filtered.length === 0) return [];
  if (bounded.length <= RARITY_MAX_KEYWORD_TERMS) {
    const terms = filtered.map(e => e.term);
    return opts.maxTerms !== undefined ? terms.slice(0, opts.maxTerms) : terms;
  }
  const idents = queryIdentifierTokens(query);
  const identTerms = idents.length > 0 ? new Set(orFallbackTokens(idents.join(' ')).map(t => t.toLowerCase())) : null;
  const tieBreak = (a: { term: string; idx: number }, b: { term: string; idx: number }): number => {
    const ai = identTerms?.has(a.term.toLowerCase()) ? 0 : 1;
    const bi = identTerms?.has(b.term.toLowerCase()) ? 0 : 1;
    if (ai !== bi) return ai - bi;
    if (b.term.length !== a.term.length) return b.term.length - a.term.length;
    return a.idx - b.idx;
  };
  if (shareByToken) {
    const cap = opts.maxTerms ?? RARITY_MAX_KEYWORD_TERMS;
    if (filtered.length <= cap) return filtered.map(e => e.term);
    filtered.sort((a, b) => {
      const sa = shareByToken.get(a.term)?.share ?? null;
      const sb = shareByToken.get(b.term)?.share ?? null;
      const aNull = sa === null ? 0 : 1;
      const bNull = sb === null ? 0 : 1;
      if (aNull !== bNull) return aNull - bNull;
      if (sa !== null && sb !== null && Number(sa) !== Number(sb)) return Number(sa) - Number(sb);
      return tieBreak(a, b);
    });
    return filtered.slice(0, cap).map(e => e.term);
  }
  filtered.sort(tieBreak);
  const ordered = filtered.map(e => e.term);
  return opts.maxTerms !== undefined ? ordered.slice(0, opts.maxTerms) : ordered;
}

/** Rare-term candidates eligible for the rarity probe, or null when rarity ranking does not apply. */
export function rareTermsToRead(
  query: string,
  offset: number,
  common: ReadonlySet<string>,
  shares?: readonly OrTokenShareRow[],
  hygiene?: boolean,
): string[] | null {
  if (offset > 0) return null;
  return selectRarityCandidateTerms(query, {
    common,
    shares,
    hygiene,
    ...(shares?.length ? { maxTerms: RARITY_MAX_KEYWORD_TERMS } : {}),
  });
}

export async function rankOrFallbackByRarity<R>(args: {
  query: string;
  rows: R[];
  limit: number;
  offset: number;
  candidateTerms?: readonly string[] | null;
  hygiene?: boolean;
  readTermPages: (terms: string[]) => Promise<RareTermPages[]>;
  runRare: (rareOrQuery: string) => Promise<R[]>;
}): Promise<R[]> {
  if (args.offset > 0) return args.rows;
  const hygiene = isKeywordHygieneEnabled(args.hygiene);
  const terms = args.candidateTerms !== undefined ? args.candidateTerms : selectRarityCandidateTerms(args.query, { hygiene });
  if (!terms || terms.length === 0) return args.rows;
  const read = await args.readTermPages([...terms]).catch(() => null);
  const rare = (read ?? []).filter(t => Number(t.chunks) > 0 && Number(t.chunks) <= RARE_TERM_CHUNK_CAP && t.page_ids.length > 0);
  if (rare.length === 0) return args.rows;
  const weight = new Map<string, number>();
  for (const t of rare) for (const id of t.page_ids) weight.set(String(id), (weight.get(String(id)) ?? 0) + 1 / t.page_ids.length);
  const fetch: string[] = [];
  let pages = 0;
  for (const t of [...rare].sort((a, b) => a.page_ids.length - b.page_ids.length)) {
    if (pages + t.page_ids.length > args.limit) break;
    pages += t.page_ids.length;
    fetch.push(t.term);
  }
  const rareRows = fetch.length ? await args.runRare(fetch.join(' OR ')).catch(() => [] as R[]) : [];
  const ids = (r: R) => r as { page_id?: unknown; chunk_id?: unknown };
  const seen = new Set(args.rows.map(r => `${ids(r).page_id}:${ids(r).chunk_id}`));
  const pool = [...args.rows, ...rareRows.filter(r => !seen.has(`${ids(r).page_id}:${ids(r).chunk_id}`))];
  return pool
    .map((row, i) => ({ row, i, w: weight.get(String(ids(row).page_id)) ?? 0 }))
    .sort((a, b) => b.w - a.w || a.i - b.i)
    .slice(0, args.limit)
    .map(e => (hygiene && e.w > 0 ? { ...e.row, keyword_rarity_ranked: true as const } : e.row));
}

/** Strict keyword hits strictly below this threshold allow bounded rare-term tail admission into the reranker pool (GST-6233). */
export const RARE_LEX_STRICT_THRESHOLD = 5;

/** Maximum rare-term lexical candidates admitted into reserved tail slots of the reranker input pool (GST-6233). */
export const RARE_LEX_MAX_CANDIDATES = 6;

/**
 * Select bounded `keyword_relaxed` candidates (already ordered by
 * `rankOrFallbackByRarity`) for reserved tail slots of the reranker input
 * pool without voting in RRF (preserving #3617's LongMemEval guard).
 */
export function selectRareLexRerankCandidates<R extends { slug: string; source_id?: string; keyword_relaxed?: boolean; keyword_rarity_ranked?: boolean; keyword_probe?: boolean }>(args: {
  relaxedCandidates: readonly R[];
  existingPageKeys: ReadonlySet<string>;
  maxCandidates?: number;
  requireRarityRanked?: boolean;
}): R[] {
  const cap = Math.max(0, args.maxCandidates ?? RARE_LEX_MAX_CANDIDATES);
  if (cap === 0 || args.relaxedCandidates.length === 0) return [];
  const enforceRarity = args.requireRarityRanked ?? args.relaxedCandidates.some((row) => row.keyword_relaxed === true && row.keyword_rarity_ranked === true);
  const picked: R[] = [];
  const seen = new Set(args.existingPageKeys);
  for (const row of args.relaxedCandidates) {
    if (picked.length >= cap) break;
    if (row.keyword_relaxed !== true) continue;
    if (row.keyword_probe === true) continue;
    if (enforceRarity && row.keyword_rarity_ranked !== true) continue;
    const key = `${row.source_id ?? 'default'}:${row.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(row);
  }
  return picked;
}
