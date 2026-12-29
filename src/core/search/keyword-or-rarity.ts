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
 * authorized). A word whose chunks all fit is rare. The engine runs its retry
 * statement once more with the OR of the rarest words whose pages together fit
 * the limit, ranked with the full OR query, so rows the first retry's limit
 * cut come back with comparable scores.
 *
 * Every word weighs more the fewer chunks hold it, and rows sort by the
 * weight of the question's words in their text, then in retry order (titles
 * have an arm of their own). The share of the question a row holds, its title
 * included, decides whether it counts beside a healthy vector arm
 * (anyWordVote): most of the question, in words too rare to meet by chance.
 */
import { chunkVisibleFilter } from './safe-chunks.ts';
import { rederiveHiddenSql } from '../eligibility/sql.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { privatePagesFilterForCaller } from './private-visibility.ts';
import type { OrTokenShareRow } from './keyword-or-narrow.ts';
import { orFallbackTokens } from './sql-ranking.ts';
import { WORD_VOTE } from './word-vote.ts';

/** Title-arm OR retries of at most this many words rank rare words first (engine-sql/titles.ts rankByRarity). */
export const RARITY_MAX_TERMS = 4;

/** Keyword-arm OR retries of at most this many distinct words rank rare words first; longer ones keep the retry's order. */
export const RARITY_MAX_KEYWORD_TERMS = 32;

/** A word matching at most this many chunks is rare; the read stops one past it. */
export const RARE_TERM_CHUNK_CAP = 400;

/**
 * Per word (`$1` text[]), the distinct pages of its first `$2` + 1 matching text chunks and that chunk count.
 * One bounded read per word, its tsquery built once; a word with no lexemes (a stopword) reads nothing: its
 * empty query matches no row, but the scan visited every chunk (about 55 ms per stopword on a 3,200-chunk PGLite).
 */
export interface RareTermScope {
  afterDate?: string;
  afterDateInclusive?: boolean;
  beforeDate?: string;
  beforeDateInclusive?: boolean;
  sourceId?: string;
  sourceIds?: string[];
  excludePrivate?: boolean;
}

/**
 * Date/source/privacy scope of the rare-word read when date bounds are active, or when the caller may not read every
 * page: the counts weigh a vote whose score the caller sees. Undefined otherwise.
 */
export function rareTermScopeOf(opts?: RareTermScope): RareTermScope | undefined {
  if (!opts?.beforeDate && !opts?.afterDate && !opts?.excludePrivate) return undefined;
  return {
    afterDate: opts.afterDate,
    afterDateInclusive: opts.afterDateInclusive,
    beforeDate: opts.beforeDate,
    beforeDateInclusive: opts.beforeDateInclusive,
    sourceId: opts.sourceId,
    sourceIds: opts.sourceIds,
    excludePrivate: opts.excludePrivate,
  };
}

/**
 * A word on more than COMMON_CHUNKS chunks of the brain is looked up in the dated pages' own chunks when the dates keep
 * at most DATED_PAGES pages with DATED_CHUNKS chunks. It otherwise walks every chunk that holds it, page by page, without
 * ever meeting enough inside the dates to stop. A rarer word, or a wider range, is cheaper through the index.
 */
const DATED_PAGES = 10_000;
const DATED_CHUNKS = 20_000;
const COMMON_CHUNKS = 2_000;

export function rareTermPagesSql(ftsLang: string, extraPagePredicate = '', useChunkFts = false, countChunks = false, datedPredicate = ''): string {
  const table = useChunkFts ? 'chunk_fts' : 'content_chunks';
  // chunk-visibility-ok: only page ids and unread chunk rows; the LATERAL page probe below decides what counts.
  const dated = datedPredicate && `WITH dated AS MATERIALIZED (SELECT p.id FROM pages p WHERE p.deleted_at IS NULL${datedPredicate} LIMIT ${DATED_PAGES + 1}),
    dated_chunks AS MATERIALIZED (SELECT c.page_id, c.body_generation, c.search_vector FROM dated CROSS JOIN LATERAL (
      SELECT c.page_id, c.body_generation, c.search_vector FROM content_chunks c WHERE c.page_id = dated.id AND c.modality = 'text' OFFSET 0) c
      WHERE (SELECT count(*) FROM dated) <= ${DATED_PAGES} LIMIT ${DATED_CHUNKS + 1}),
    few AS MATERIALIZED (SELECT (SELECT count(*) FROM dated) <= ${DATED_PAGES} AND (SELECT count(*) FROM dated_chunks) <= ${DATED_CHUNKS} AS yes)
    `;
  // chunk-visibility-ok: the LATERAL page probe applies deleted_at, rederiveHiddenSql and chunkVisibleFilter to every candidate chunk before LIMIT.
  return `${dated}SELECT u.term, m.chunks, COALESCE(m.page_ids, '{}') AS page_ids, numnode(t.q) > 0 AS is_word${countChunks ? `,
      (SELECT count(*)::int FROM (SELECT 1 FROM ${table} LIMIT ${COUNTED_CHUNKS}) held) AS total` : ''}
    FROM unnest($1::text[]) WITH ORDINALITY AS u(term, ord)
    CROSS JOIN LATERAL (SELECT websearch_to_tsquery('${ftsLang}', u.term) AS q) ${dated ? `w
    CROSS JOIN LATERAL (SELECT w.q, CASE WHEN numnode(w.q) > 0 AND (SELECT yes FROM few) THEN (SELECT count(*) FROM (SELECT 1 FROM ${table} cc
      WHERE cc.search_vector @@ w.q AND cc.modality = 'text' LIMIT ${COMMON_CHUNKS + 1}) held) > ${COMMON_CHUNKS} ELSE FALSE END AS common OFFSET 0) t` : 't'}
    CROSS JOIN LATERAL (SELECT count(*)::int AS chunks, array_agg(DISTINCT x.page_id) AS page_ids FROM (
      SELECT cc.page_id FROM (
        SELECT cc.page_id, cc.body_generation FROM ${table} cc
        WHERE numnode(t.q) > 0 AND cc.search_vector @@ t.q AND cc.modality = 'text'${dated && ` AND NOT t.common
        UNION ALL
        SELECT cc.page_id, cc.body_generation FROM dated_chunks cc WHERE t.common AND cc.search_vector @@ t.q`}
        OFFSET 0
      ) cc
      CROSS JOIN LATERAL (
        SELECT p.id FROM pages p
        WHERE p.id = cc.page_id AND p.deleted_at IS NULL AND ${rederiveHiddenSql('pages', 'p')} AND ${chunkVisibleFilter('p', 'cc')}${extraPagePredicate}
        LIMIT 1
      ) p
      LIMIT $2::int + 1) x) m
    ORDER BY u.ord`;
}

/** Build a date/source/privacy-scoped rare-term probe (defaults to unscoped `rareTermPagesSql` when no scope bounds apply). */
export function buildRareTermPagesQuery(
  ftsLang: string,
  terms: string[],
  cap: number,
  scope?: RareTermScope,
  useChunkFts = false,
  countChunks = false,
): { sql: string; params: unknown[] } {
  const params: unknown[] = [terms, cap];
  const clauses: string[] = [];
  if (scope?.beforeDate) {
    params.push(scope.beforeDate);
    clauses.push(`COALESCE(p.effective_date, p.updated_at) ${scope.beforeDateInclusive ? '<=' : '<'} $${params.length}::text::timestamptz`);
  }
  if (scope?.afterDate) {
    params.push(scope.afterDate);
    clauses.push(`COALESCE(p.effective_date, p.updated_at) ${scope.afterDateInclusive ? '>=' : '>'} $${params.length}::text::timestamptz`);
  }
  const dates = clauses.length > 0;
  if (scope?.sourceIds?.length) {
    params.push(scope.sourceIds);
    clauses.push(`p.source_id = ANY($${params.length}::text[])`);
  } else if (scope?.sourceId) {
    params.push(scope.sourceId);
    clauses.push(`p.source_id = $${params.length}`);
  }
  const datedPredicate = dates ? ` AND ${clauses.join(' AND ')}` : '';
  if (scope?.excludePrivate) {
    clauses.push(privatePagesFilterForCaller('p'));
  }
  const extra = clauses.length ? ` AND ${clauses.join(' AND ')}` : '';
  return { sql: rareTermPagesSql(ftsLang, extra, useChunkFts, countChunks, datedPredicate), params };
}

export interface RareTermPages { term: string; chunks: number | string; page_ids: unknown[]; /** False for a word the text index drops (a stopword). */ is_word?: boolean; total?: number | string }

/** Past this many words a dated question reads no rare words: within dates every match of every word has to be looked up. Its rows still rank by the words they hold. */
const DATED_MAX_TERMS = 12;

/** Rare-term candidates eligible for the rarity probe, or null when rarity ranking does not apply. */
export function rareTermsToRead(query: string, offset: number, common: ReadonlySet<string>, dated = false): string[] | null {
  const terms = orFallbackTokens(query);
  if (terms.length < 2 || terms.length > RARITY_MAX_KEYWORD_TERMS || offset > 0) return null;
  if (dated && terms.length > DATED_MAX_TERMS) return [];
  return terms.filter(t => !common.has(t));
}

/** Where no statistics give the number of chunks, the rare-word read counts them up to this many; past it a word on more than RARE_TERM_CHUNK_CAP of them weighs little either way. */
const COUNTED_CHUNKS = 10_000;

/** Each word's weight, `ln(1 + chunks / chunks holding it)`. A stopword has none; a word found nowhere weighs most, since every row misses it. Words weighing `chance` or less together may well meet in a chunk that has nothing to do with the question. */
function wordWeights(terms: string[], read: RareTermPages[], shares: readonly OrTokenShareRow[]): { weights: Map<string, number>; chance: number } {
  const statistics = new Map(shares.map(s => [s.token, s]));
  const counted = new Map(read.map(r => [r.term, r]));
  const total = Math.max(Number(shares[0]?.rows ?? read[0]?.total) || COUNTED_CHUNKS, 1);
  const weights = new Map<string, number>();
  for (const term of terms) {
    const known = statistics.get(term), count = counted.get(term);
    if (known && Number(known.lexemes) === 0 || count?.is_word === false) continue;
    const estimate = known?.share == null ? RARE_TERM_CHUNK_CAP + 1 : Number(known.share) * total;
    const held = count && Number(count.chunks) <= RARE_TERM_CHUNK_CAP ? Number(count.chunks) : Math.max(estimate, RARE_TERM_CHUNK_CAP + 1);
    weights.set(term, Math.log(1 + total / Math.max(held, 1)));
  }
  return { weights, chance: 2 * Math.log(Math.max(total, 3)) };
}

/**
 * Order the retry's rows by the question's words in their text, then in retry order, after bringing back
 * the pages of the rarest words the limit cut. The rows' own words come from `words_held` (keyword-chunk-match.ts
 * wordsHeldSql); a rare word counts wherever on the page it stands.
 */
export async function rankOrFallbackByRarity<R>(args: {
  query: string;
  rows: R[];
  limit: number;
  offset: number;
  /** The words' statistics when the engine keeps them (keyword-or-narrow.ts). */
  shares?: readonly OrTokenShareRow[];
  readTermPages: (terms: string[]) => Promise<RareTermPages[]>;
  runRare: (rareOrQuery: string) => Promise<R[]>;
}): Promise<R[]> {
  const terms = orFallbackTokens(args.query);
  if (terms.length < 2 || terms.length > RARITY_MAX_KEYWORD_TERMS || args.offset > 0) return args.rows;
  const read = await args.readTermPages(terms).catch(err => { rethrowCapabilityRefusal(err); return null; }) ?? [];
  const rare = read.filter(t => Number(t.chunks) > 0 && Number(t.chunks) <= RARE_TERM_CHUNK_CAP && t.page_ids.length > 0);
  const fetch: string[] = [];
  let pages = 0;
  for (const t of [...rare].sort((a, b) => a.page_ids.length - b.page_ids.length)) {
    if (pages + t.page_ids.length > args.limit) break;
    pages += t.page_ids.length;
    fetch.push(t.term);
  }
  const rareRows = fetch.length ? await args.runRare(fetch.join(' OR ')).catch(err => { rethrowCapabilityRefusal(err); return [] as R[]; }) : [];
  const { weights, chance } = wordWeights(terms, read, args.shares ?? []);
  const whole = [...weights.values()].reduce((sum, w) => sum + w, 0);
  const ids = (r: R) => r as { page_id?: unknown; chunk_id?: unknown; words_held?: string[]; title_words?: string[] };
  const onPage = new Map<string, string[]>();
  for (const t of rare) for (const id of t.page_ids) onPage.set(String(id), [...onPage.get(String(id)) ?? [], t.term]);
  const weigh = (words: Iterable<string>) => [...new Set(words)].reduce((sum, word) => sum + (weights.get(word) ?? 0), 0);
  const shareOf = (row: R) => {
    const inText = [...onPage.get(String(ids(row).page_id)) ?? [], ...ids(row).words_held ?? []];
    const held = weigh([...inText, ...ids(row).title_words ?? []]), share = whole > 0 ? held / whole : 0;
    return { inText: weigh(inText), vote: share > 0.5 && held > chance ? share : 0 };
  };
  const seen = new Set(args.rows.map(r => `${ids(r).page_id}:${ids(r).chunk_id}`));
  const pool = [...args.rows, ...rareRows.filter(r => !seen.has(`${ids(r).page_id}:${ids(r).chunk_id}`))];
  return pool
    .map((row, i) => ({ row, i, ...shareOf(row) }))
    .sort((a, b) => b.inText - a.inText || a.i - b.i)
    .slice(0, args.limit)
    .map(e => ({ ...e.row, [WORD_VOTE]: e.vote }));
}

/** The weight of an any-word row's vote beside a healthy vector arm; every other row votes in full. */
export function anyWordVote(row: { keyword_relaxed?: boolean; [WORD_VOTE]?: number }): number {
  return row.keyword_relaxed === true ? row[WORD_VOTE] ?? 0 : 1;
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
export function selectRareLexRerankCandidates<R extends { slug: string; source_id?: string; keyword_relaxed?: boolean }>(args: {
  relaxedCandidates: readonly R[];
  existingPageKeys: ReadonlySet<string>;
  maxCandidates?: number;
}): R[] {
  const cap = Math.max(0, args.maxCandidates ?? RARE_LEX_MAX_CANDIDATES);
  if (cap === 0 || args.relaxedCandidates.length === 0) return [];
  const picked: R[] = [];
  const seen = new Set(args.existingPageKeys);
  for (const row of args.relaxedCandidates) {
    if (picked.length >= cap) break;
    if (row.keyword_relaxed !== true) continue;
    const key = `${row.source_id ?? 'default'}:${row.slug}`;
    if (seen.has(key)) continue;
    seen.add(key);
    picked.push(row);
  }
  return picked;
}
