/**
 * The statements the hidden citation witness (search/evidence.ts) reads through `searchKeywordPages`, so every engine
 * serves it as a typed member instead of raw SQL (the Rust store refuses `executeRaw`).
 *
 * - `witness` (KeywordPageWindow.witness): one page's chunks the strict keyword statement admits. The `text` arm
 *   returns `{ chunk_id, chunk_index, chunk_source, chunk_text }` for each chunk of the page that matches the statement as written, under its
 *   filters, visibility and the served-chunk rule (ORDER BY chunk id). The `handle` arm returns at most one
 *   `{ chunk_id }` when the query's slug handles name the page and one of its chunks passes the same filters.
 * - `matchTexts` (KeywordPageWindow.matchTexts): whether each given text satisfies the query, one `{ score }` row per
 *   text in order, 1 for a match and 0 otherwise: `to_tsvector @@ websearch_to_tsquery` over `gbrain_fts_input`, or on a
 *   CJK query the CJK fallback's OR of AND groups of ILIKE substrings.
 */
import type { SearchOpts } from '../types.ts';
import { cjkMatchGroups, escapeLikePattern, hasCJK } from '../cjk.ts';
import { getFtsLanguage } from '../fts-language.ts';
import { buildKeywordMatch } from './keyword-statement.ts';
import { chunkVisibleFilter } from './safe-chunks.ts';

/** Which arm of the strict statement the witness reads for one page. */
export interface KeywordWitness { pageId: number; arm: 'text' | 'handle' }

const FROM = `content_chunks cc JOIN pages p ON p.id = cc.page_id JOIN sources s ON s.id = p.source_id`;

/** The witness rows of one page under the strict statement for `query`; null when the arm cannot match. */
export function buildKeywordWitnessStatement(query: string, opts: SearchOpts | undefined, witness: KeywordWitness): { sql: string; params: unknown[] } | null {
  if (witness.arm === 'text') {
    // The text arm must not carry a handle-only bind: PostgreSQL rejects an unused untyped bind.
    const match = buildKeywordMatch(query, opts, null);
    if (!match) return null;
    const params = match.params.slice(0, match.whereParamCount);
    const page = `$${params.push(witness.pageId)}`;
    return {
      sql: `SELECT cc.id AS chunk_id, cc.chunk_index, cc.chunk_source, cc.chunk_text FROM ${FROM}
      WHERE cc.page_id = ${page} AND ${match.where} AND ${chunkVisibleFilter('p', 'cc')} ORDER BY cc.id`,
      params,
    };
  }
  const match = buildKeywordMatch(query, opts, undefined, true);
  if (!match?.handleWhere) return null;
  const params = match.params.slice(0, match.whereParamCount);
  const page = `$${params.push(witness.pageId)}`;
  return {
    sql: `SELECT cc.id AS chunk_id FROM ${FROM}
      WHERE $1::text IS NOT NULL AND cc.page_id = ${page} AND ${match.handleWhere} AND ${chunkVisibleFilter('p', 'cc')} ORDER BY cc.id LIMIT 1`,
    params,
  };
}

/** One `{ score }` row per text, in order: 1 when the text satisfies `query`, else 0. */
export function buildKeywordTextMatchStatement(query: string, texts: readonly string[]): { sql: string; params: unknown[] } {
  const params: unknown[] = [[...texts]];
  let match: string;
  if (hasCJK(query)) {
    // The keyword engines use the CJK fallback instead of FTS: keep its OR of AND groups.
    const groups = cjkMatchGroups(query).map(group =>
      `NOT EXISTS (SELECT 1 FROM unnest($${params.push(group.map(term => `%${escapeLikePattern(term)}%`))}::text[]) term WHERE t.t NOT ILIKE term ESCAPE '\\')`);
    match = groups.length ? groups.map(g => `(${g})`).join(' OR ') : 'false';
  } else {
    const lang = getFtsLanguage();
    match = `to_tsvector('${lang}', gbrain_fts_input(t.t)) @@ websearch_to_tsquery('${lang}', gbrain_fts_input($${params.push(query)}))`;
  }
  return {
    sql: `SELECT (CASE WHEN ${match} THEN 1 ELSE 0 END)::int AS score FROM unnest($1::text[]) WITH ORDINALITY AS t(t, n) ORDER BY t.n`,
    params,
  };
}
