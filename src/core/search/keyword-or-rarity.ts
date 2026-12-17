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
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { privatePagesFilterForCaller } from './private-visibility.ts';
import { orFallbackTokens } from './sql-ranking.ts';

/** Title-arm OR retries of at most this many words rank rare words first (engine-sql/titles.ts rankByRarity). */
export const RARITY_MAX_TERMS = 4;

/** Keyword-arm OR retries of at most this many distinct words rank rare words first; longer ones keep the retry's order. */
export const RARITY_MAX_KEYWORD_TERMS = 12;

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

/** Extract date/source/privacy scope for rare-term rarity probes when date bounds are active; undefined otherwise. */
export function rareTermScopeOf(opts?: RareTermScope): RareTermScope | undefined {
  if (!opts?.beforeDate && !opts?.afterDate) return undefined;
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

export function rareTermPagesSql(ftsLang: string, extraPagePredicate = '', useChunkFts = false): string {
  const table = useChunkFts ? 'chunk_fts' : 'content_chunks';
  // chunk-visibility-ok: the LATERAL page probe applies deleted_at, rederiveHiddenSql and chunkVisibleFilter to every candidate chunk before LIMIT.
  return `SELECT u.term, m.chunks, COALESCE(m.page_ids, '{}') AS page_ids
    FROM unnest($1::text[]) WITH ORDINALITY AS u(term, ord)
    CROSS JOIN LATERAL (SELECT websearch_to_tsquery('${ftsLang}', u.term) AS q) t
    CROSS JOIN LATERAL (SELECT count(*)::int AS chunks, array_agg(DISTINCT x.page_id) AS page_ids FROM (
      SELECT cc.page_id FROM (
        SELECT cc.page_id, cc.body_generation FROM ${table} cc
        WHERE numnode(t.q) > 0 AND cc.search_vector @@ t.q AND cc.modality = 'text'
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
): { sql: string; params: unknown[] } {
  const params: unknown[] = [terms, cap];
  const clauses: string[] = [];
  if (scope?.beforeDate) {
    params.push(scope.beforeDate);
    clauses.push(`COALESCE(p.effective_date, p.updated_at, p.created_at) ${scope.beforeDateInclusive ? '<=' : '<'} $${params.length}::text::timestamptz`);
  }
  if (scope?.afterDate) {
    params.push(scope.afterDate);
    clauses.push(`COALESCE(p.effective_date, p.updated_at, p.created_at) ${scope.afterDateInclusive ? '>=' : '>'} $${params.length}::text::timestamptz`);
  }
  if (scope?.sourceIds?.length) {
    params.push(scope.sourceIds);
    clauses.push(`p.source_id = ANY($${params.length}::text[])`);
  } else if (scope?.sourceId) {
    params.push(scope.sourceId);
    clauses.push(`p.source_id = $${params.length}`);
  }
  if (scope?.excludePrivate) {
    clauses.push(privatePagesFilterForCaller('p'));
  }
  const extra = clauses.length ? ` AND ${clauses.join(' AND ')}` : '';
  return { sql: rareTermPagesSql(ftsLang, extra, useChunkFts), params };
}

export interface RareTermPages { term: string; chunks: number | string; page_ids: unknown[] }

/** Rare-term candidates eligible for the rarity probe, or null when rarity ranking does not apply. */
export function rareTermsToRead(query: string, offset: number, common: ReadonlySet<string>): string[] | null {
  const terms = orFallbackTokens(query);
  if (terms.length < 2 || terms.length > RARITY_MAX_KEYWORD_TERMS || offset > 0) return null;
  return terms.filter(t => !common.has(t));
}

export async function rankOrFallbackByRarity<R>(args: {
  query: string;
  rows: R[];
  limit: number;
  offset: number;
  readTermPages: (terms: string[]) => Promise<RareTermPages[]>;
  runRare: (rareOrQuery: string) => Promise<R[]>;
}): Promise<R[]> {
  const terms = orFallbackTokens(args.query);
  if (terms.length < 2 || terms.length > RARITY_MAX_KEYWORD_TERMS || args.offset > 0) return args.rows;
  const read = await args.readTermPages(terms).catch(err => { rethrowCapabilityRefusal(err); return null; });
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
  const rareRows = fetch.length ? await args.runRare(fetch.join(' OR ')).catch(err => { rethrowCapabilityRefusal(err); return [] as R[]; }) : [];
  const ids = (r: R) => r as { page_id?: unknown; chunk_id?: unknown };
  const seen = new Set(args.rows.map(r => `${ids(r).page_id}:${ids(r).chunk_id}`));
  const pool = [...args.rows, ...rareRows.filter(r => !seen.has(`${ids(r).page_id}:${ids(r).chunk_id}`))];
  return pool
    .map((row, i) => ({ row, i, w: weight.get(String(ids(row).page_id)) ?? 0 }))
    .sort((a, b) => b.w - a.w || a.i - b.i)
    .slice(0, args.limit)
    .map(e => e.row);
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
