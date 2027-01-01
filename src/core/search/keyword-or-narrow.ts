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

/** Estimated chunk matches the tracked terms of an OR retry may add: about 0.2 s of ts_rank on the 2M-chunk bench. */
export const OR_FALLBACK_MATCH_CAP = 20_000;

/**
 * A token's statistics: `lexemes` its lexeme count (0 for a stopword),
 * `share` the largest tracked row share among them, null when none is
 * tracked.
 */
export interface OrTokenShare { token: string; lexemes: number; share: number | null }

/**
 * Per-token statistics over `content_chunks.search_vector`, in token order,
 * plus the table's row estimate and whether the column has element
 * statistics at all. `$1` is the token array. The facts document is an index
 * expression, so its statistics are the index's (one column, `expr`).
 */
export function orTokenSharesSql(ftsLang: string, table: 'content_chunks' | 'chunk_fts' | 'idx_facts_fts' = 'content_chunks'): string {
  return `WITH s AS (
      SELECT most_common_elems::text::text[] AS elems, most_common_elem_freqs AS freqs
      FROM pg_stats WHERE schemaname = current_schema() AND tablename = '${table}' AND attname = '${table === 'idx_facts_fts' ? 'expr' : 'search_vector'}'
    )
    SELECT u.token,
      (SELECT count(*) FROM unnest(to_tsvector('${ftsLang}', u.token)))::int AS lexemes,
      tsvector_to_array(to_tsvector('${ftsLang}', u.token))::text[] AS lexeme_list,
      (SELECT max(s.freqs[array_position(s.elems, l.lexeme)]) FROM s, unnest(to_tsvector('${ftsLang}', u.token)) AS l) AS share,
      (SELECT reltuples FROM pg_class WHERE oid = to_regclass('${table}'))::float8 AS rows,
      EXISTS (SELECT 1 FROM s WHERE s.freqs IS NOT NULL) AS analyzed
    FROM unnest($1::text[]) WITH ORDINALITY AS u(token, ord)
    ORDER BY u.ord`;
}

/**
 * The tokens an OR retry should match, or null to keep every token: the
 * untracked ones, then tracked ones rarest first within `cap` estimated
 * rows (the rarest tracked one always), stopwords dropped. Null when no word
 * would be dropped.
 */
export function narrowOrFallbackTokens(tokens: OrTokenShare[], rows: number, cap = OR_FALLBACK_MATCH_CAP): string[] | null {
  if (!(rows > 0)) return null;
  const words = tokens.filter(t => t.lexemes > 0);
  const kept = words.filter(t => t.share === null).map(t => t.token);
  const tracked = words.filter(t => t.share !== null).sort((a, b) => a.share! - b.share!);
  let estimate = 0;
  for (const [i, t] of tracked.entries()) {
    estimate += t.share! * rows;
    if (i > 0 && estimate > cap) break;
    kept.push(t.token);
  }
  if (kept.length === 0 || kept.length === words.length) return null;
  return kept;
}

export interface OrTokenShareRow { token: string; lexemes: number; lexeme_list?: string[]; share: number | null; rows: number; analyzed: boolean }

/** The statistics of an OR retry's tokens (orTokenSharesSql, one statement); [] when the read fails or the column was never analyzed. */
export async function readOrTokenShares(
  read: (sql: string, params: unknown[]) => Promise<OrTokenShareRow[]>,
  query: string,
  ftsLang: string,
  opts?: { table?: 'content_chunks' | 'chunk_fts' },
): Promise<OrTokenShareRow[]> {
  const table = opts?.table ?? 'content_chunks';
  const tokens = orFallbackTokens(query);
  const shares = await read(orTokenSharesSql(ftsLang, table), [tokens]).catch(() => [] as OrTokenShareRow[]);
  if (shares[0]?.analyzed) return shares;
  if (table === 'chunk_fts') {
    const fallback = await read(orTokenSharesSql(ftsLang, 'content_chunks'), [tokens]).catch(() => [] as OrTokenShareRow[]);
    return fallback[0]?.analyzed ? fallback : [];
  }
  return [];
}

/**
 * #14993: a question's words split for the facts keyword arm: `rarer` choose the facts, `common` ones only where a fact
 * holds two of them. Null when every word may choose (all of them fit within `cap`, or there are no statistics).
 */
export async function splitFactWords(read: (sql: string, params: unknown[]) => Promise<OrTokenShareRow[]>, words: string[], ftsLang: string, cap = OR_FALLBACK_MATCH_CAP): Promise<{ rarer: string[]; common: string[] } | null> {
  if (words.length < 2) return null;
  const rows = await read(orTokenSharesSql(ftsLang, 'idx_facts_fts'), [words]).catch(() => [] as OrTokenShareRow[]);
  const rarer = rows[0]?.analyzed ? narrowOrFallbackTokens(rows.map(tokenShare), Number(rows[0].rows), cap) : null;
  return rarer && { rarer, common: rows.filter(r => Number(r.lexemes) > 0 && !rarer.includes(r.token)).map(r => r.token) };
}

const tokenShare = (r: OrTokenShareRow): OrTokenShare => ({ token: r.token, lexemes: Number(r.lexemes), share: r.share === null ? null : Number(r.share) });

/** The websearch text an OR retry should match, or null to match the full OR query (no statistics: every term). */
export function narrowedOrFallbackText(shares: OrTokenShareRow[]): string | null {
  if (!shares.length) return null;
  const kept = narrowOrFallbackTokens(shares.map(tokenShare), Number(shares[0]!.rows));
  return kept ? kept.join(' OR ') : null;
}

/** An OR retry's words, rarest first and at most `max`. Words that share a lexeme count once. */
export function rarestWords(shares: OrTokenShareRow[], max: number): OrTokenShare[] {
  const seen = new Set<string>();
  return shares.filter(r => {
    const lexemes = r.lexeme_list ?? [];
    if (!lexemes.length || lexemes.some(l => seen.has(l))) return false;
    for (const l of lexemes) seen.add(l);
    return true;
  }).map(tokenShare).sort((a, b) => (a.share ?? 0) - (b.share ?? 0)).slice(0, max);
}

/** The most words `severalWordsTexts` combines: every choice of 5 of 8 is 56 groups for the index to check. */
const SEVERAL_WORDS_MAX = 8;

/** The chunks a text of severalWordsTexts may be expected to match beside those with the question's rarest word: about 0.3 s from disk. */
const SEVERAL_WORDS_CHEAP_MATCHES = 1_000;

/**
 * The websearch texts that match only chunks holding several of an OR retry's words at once, most words first and two
 * words last; [] for fewer than three words. On a large brain any one word matches so many chunks that reading them
 * takes seconds from disk, while the index alone finds the few hundred that hold several. ts_rank gives a word at one
 * weight 0.61 to 1 times that weight however often it repeats, so a chunk with two words always ranks ahead of a chunk
 * with one: a full page of rows from these texts leaves nothing better behind. Of a longer question the rarest words
 * are combined. Words that share a lexeme count once.
 *
 * Common words alone still meet in thousands of chunks ("learn" and "start" of a question about witchcraft). A text keeps
 * every group with the question's rarest word, and the others, rarest first, while the statistics expect few matches.
 */
export function severalWordsTexts(shares: OrTokenShareRow[]): string[] {
  const words = rarestWords(shares, SEVERAL_WORDS_MAX);
  const choose = (from: OrTokenShare[], count: number): OrTokenShare[][] => count === 0 ? [[]]
    : from.flatMap((word, i) => choose(from.slice(i + 1), count - 1).map(rest => [word, ...rest]));
  const text = (groups: OrTokenShare[][]) => groups.map(group => group.map(t => t.token).join(' ')).join(' OR ');
  const texts: string[] = [];
  for (let count = Math.min(words.length - 1, Math.ceil(words.length / 2) + 1); count >= 2; count--) {
    let matches = 0;
    texts.push(text(choose(words, count).filter(group => group[0] === words[0]
      || (matches += group.reduce((product, t) => product * (t.share ?? 0), Number(shares[0]!.rows))) <= SEVERAL_WORDS_CHEAP_MATCHES)));
  }
  return texts;
}

/** The websearch text of only the words the statistics do not track, or null when they track none or all of them. */
export function untrackedWordsText(shares: OrTokenShareRow[]): string | null {
  const words = shares.map(tokenShare).filter(t => t.lexemes > 0), rare = words.filter(t => t.share === null);
  return rare.length && rare.length < words.length ? rare.map(t => t.token).join(' OR ') : null;
}

/** Of `limit` rows, the share after which a page holding only the question's most common word is not worth its reads. */
const ENOUGH_ROWS_SHARE = 0.2;

/**
 * The rows of an OR retry, from the cheapest text that fills `limit`: chunks with several of the words
 * (severalWordsTexts), then the untracked words alone, then `any`. Every text ranks by the whole question, so the rows
 * of two texts sort together. `narrowed` says the rows rest on the untracked words alone, `matched` how many chunks the
 * last text matched. Once `stopped`, the rows at hand are the answer.
 */
export async function anyWordRows<R extends Record<string, unknown>>(a: {
  several: string[]; untracked: string | null; any: string; limit: number;
  run: (text: string) => Promise<R[]>; stopped: () => boolean;
}): Promise<{ rows: R[]; narrowed: boolean; matched: number }> {
  let rows: R[] = [];
  const read = async (text: string, narrowed = false) => {
    const found = await a.run(text), pages = new Set(found.map(r => r.page_id));
    rows = [...found, ...rows.filter(r => !pages.has(r.page_id))]
      .sort((x, y) => Number(y.score) - Number(x.score) || Number(x.page_id) - Number(y.page_id)).slice(0, a.limit);
    return { rows, narrowed, matched: Number(found[0]?.bounded_rows ?? 0) };
  };
  for (const text of a.several) {
    const answer = await read(text);
    if (rows.length >= a.limit || rows.length && a.stopped()) return answer;
  }
  if (a.untracked) {
    const answer = await read(a.untracked, true);
    if (rows.length >= a.limit * ENOUGH_ROWS_SHARE || rows.length && a.stopped()) return answer;
  }
  return a.several.length || a.untracked ? read(a.any) : a.run(a.any).then(found => ({ rows: found, narrowed: false, matched: Number(found[0]?.bounded_rows ?? 0) }));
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
