/**
 * Bounded keyword OR fallback (GBRA-156). When a keyword query's strict AND
 * finds nothing, the arm retries with the OR of its terms. ts_rank then runs
 * on every chunk holding any term: on a 2M-chunk brain a question with one
 * common word matched 100k-850k chunks and took 1-3.8 s, and the worst ran
 * into the 8 s keyword statement timeout, which drops the arm's rows.
 *
 * Postgres keeps per-lexeme row shares for `content_chunks.search_vector`
 * (`pg_stats.most_common_elems`, the statistics the planner prices a
 * tsquery with). The retry keeps every term the statistics do not track
 * (rare, so cheap to match, or absent), then adds the tracked terms rarest
 * first while their estimated matches stay within OR_FALLBACK_MATCH_CAP, and
 * always the rarest tracked one, so a retry never rests on terms that may
 * match nothing. It still ranks with the full OR query (searchKeyword binds
 * the rank query as its own parameter whenever it may relax), so a retained chunk
 * scores exactly as before; a chunk that holds only the dropped, most common
 * terms is no longer a candidate. Without statistics (never analyzed), or
 * when every term fits, the retry is unchanged.
 */

import { orFallbackTokens } from './sql-ranking.ts';

/**
 * Where an OR retry reads its per-lexeme shares: the chunk tables' `search_vector`, or, for the title arm, the
 * expression index `idx_pages_title_search` (`ts_filter(search_vector, '{a}')`, the weight-A title lexemes that arm
 * matches), whose statistics are the exact title shares.
 */
export const TITLE_STATS_INDEX = 'idx_pages_title_search';
export type OrStatsTable = 'content_chunks' | 'chunk_fts' | 'pages' | typeof TITLE_STATS_INDEX;

/**
 * Estimated page matches the tracked terms of the title arm's OR retry may add. The title statement does ~50 us of
 * work per matching page (rank, visibility, representative chunk), so 10k pages is about 0.5 s; an unbounded
 * retry matched 214k titles and took 11 s on the 1.2M-page Smriti brain.
 */
export const TITLE_OR_MATCH_CAP = 10_000;

/** Estimated chunk matches the tracked terms of an OR retry may add: about 0.2 s of ts_rank on the 2M-chunk bench. */
export const OR_FALLBACK_MATCH_CAP = 20_000;

/**
 * A token's statistics: `lexemes` its lexeme count (0 for a stopword),
 * `share` the largest tracked row share among them, null when none is
 * tracked.
 */
export interface OrTokenShare { token: string; lexemes: number; share: number | null }

/** The smallest share the statistics track: an untracked term matches at most this share of the rows. */
export type OrShareFloor = number | null | undefined;

/**
 * Per-token statistics over `content_chunks.search_vector`, in token order,
 * plus the table's row estimate and whether the column has element
 * statistics at all. `$1` is the token array.
 */
export function orTokenSharesSql(ftsLang: string, table: OrStatsTable = 'content_chunks'): string {
  return `WITH s AS (
      SELECT most_common_elems::text::text[] AS elems, most_common_elem_freqs AS freqs
      FROM pg_stats WHERE schemaname = current_schema() AND tablename = '${table}' AND attname = '${table === TITLE_STATS_INDEX ? 'ts_filter' : 'search_vector'}'
    )
    SELECT u.token,
      (SELECT count(*) FROM unnest(to_tsvector('${ftsLang}', u.token)))::int AS lexemes,
      (SELECT max(s.freqs[array_position(s.elems, l.lexeme)]) FROM s, unnest(to_tsvector('${ftsLang}', u.token)) AS l) AS share,
      (SELECT reltuples FROM pg_class WHERE oid = '${table}'::regclass)::float8 AS rows,
      EXISTS (SELECT 1 FROM s WHERE s.freqs IS NOT NULL) AS analyzed,
      (SELECT min(f) FROM s, unnest(s.freqs[1:cardinality(s.elems)]) AS f) AS floor
    FROM unnest($1::text[]) WITH ORDINALITY AS u(token, ord)
    ORDER BY u.ord`;
}

/**
 * The tokens an OR retry should match, or null to keep every token: the
 * untracked ones, then tracked ones rarest first within `cap` estimated
 * rows (the rarest tracked one always), stopwords dropped. Null when no word
 * would be dropped.
 */
export function narrowOrFallbackTokens(tokens: OrTokenShare[], rows: number, cap = OR_FALLBACK_MATCH_CAP, floor?: OrShareFloor): string[] | null {
  if (!(rows > 0)) return null;
  const words = tokens.filter(t => t.lexemes > 0);
  // Untracked terms are rare but not free: each can match up to `floor` of the rows (#7899: 81 long-tail words ran at
  // full width). They are charged at that bound, in query order, and the ones past the cap are dropped (the first is
  // always kept). Without a floor they are all kept, as before.
  const untracked = words.filter(t => t.share === null);
  const perTerm = floor && floor > 0 ? floor * rows : 0;
  const room = perTerm > 0 ? Math.max(1, Math.floor(cap / perTerm)) : untracked.length;
  const kept = untracked.slice(0, room).map(t => t.token);
  const tracked = words.filter(t => t.share !== null).sort((a, b) => a.share! - b.share!);
  let estimate = kept.length * perTerm;
  for (const [i, t] of tracked.entries()) {
    estimate += t.share! * rows;
    if (i > 0 && estimate > cap) break;
    kept.push(t.token);
  }
  if (kept.length === 0 || kept.length === words.length) return null;
  return kept;
}

export interface OrTokenShareRow { token: string; lexemes: number; share: number | null; rows: number; analyzed: boolean; floor?: number | null }

/** The statistics of an OR retry's tokens (orTokenSharesSql, one statement); [] when the read fails or the column was never analyzed. */
export async function readOrTokenShares(
  read: (sql: string, params: unknown[]) => Promise<OrTokenShareRow[]>,
  query: string,
  ftsLang: string,
  opts?: { table?: OrStatsTable },
): Promise<OrTokenShareRow[]> {
  const table = opts?.table ?? 'content_chunks';
  const tokens = orFallbackTokens(query);
  const shares = await read(orTokenSharesSql(ftsLang, table), [tokens]).catch(() => [] as OrTokenShareRow[]);
  if (shares[0]?.analyzed) return shares;
  const fallbackTable = table === 'chunk_fts' ? 'content_chunks' : table === TITLE_STATS_INDEX ? 'pages' : null;
  if (fallbackTable) {
    const fallback = await read(orTokenSharesSql(ftsLang, fallbackTable), [tokens]).catch(() => [] as OrTokenShareRow[]);
    return fallback[0]?.analyzed ? fallback : [];
  }
  return [];
}

/** The websearch text an OR retry should match, or null to match the full OR query (no statistics: every term). */
export function narrowedOrFallbackText(shares: OrTokenShareRow[], cap = OR_FALLBACK_MATCH_CAP): string | null {
  if (!shares.length) return null;
  const kept = narrowOrFallbackTokens(shares.map(r => ({ token: r.token, lexemes: Number(r.lexemes), share: r.share === null ? null : Number(r.share) })), Number(shares[0]!.rows), cap, shares[0]!.floor === null || shares[0]!.floor === undefined ? null : Number(shares[0]!.floor));
  return kept ? kept.join(' OR ') : null;
}

/**
 * #7491: the tokens the statistics estimate to match more than `cap` chunks. The keyword
 * arm's rare-word read skips them (it would read up to cap + 1 chunks only to find them
 * common), so its cost on a large brain follows the rare words, not the question's length.
 */
export function commonOrTokens(shares: OrTokenShareRow[], cap: number): Set<string> {
  const rows = Number(shares[0]?.rows);
  return new Set(shares.filter(s => s.share !== null && Number(s.share) * rows > cap).map(s => s.token));
}

/** The websearch text an OR retry of `query` should match, or null to match the full OR query. */
export async function narrowedOrFallbackQuery(
  read: (sql: string, params: unknown[]) => Promise<OrTokenShareRow[]>,
  query: string,
  ftsLang: string,
): Promise<string | null> {
  return narrowedOrFallbackText(await readOrTokenShares(read, query, ftsLang));
}
