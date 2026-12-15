/**
 * #7491: the identifier probe of the keyword arm. A question naming a page by
 * an identifier ("What did the latest weekly digest (#412) say?") carries
 * filler words no chunk holds together with the identifier, so the strict
 * AND of every word misses the one page holding it: no chunk holds every
 * word and the any-word retry's rows are relaxed (hybrid drops them while the
 * vector arm is healthy, and near-identical template pages tie on vectors),
 * the retry ranks long chunks repeating common words above the short chunk
 * holding the identifier, or an unrelated chunk holds every word and strict
 * never reaches the target.
 *
 * An identifier-shaped token is evidence in its own right: a hash number
 * (#412) or what search/identifier-query.ts recognizes in one token (a long
 * digit run, a hex id, a code like INV-2026-00417, an email, a URL, a phone
 * number). When the query has one and other words besides it, the keyword arm
 * runs one more statement, the arm's own statement with the AND of the
 * identifier tokens as its match query and the any-word query as its rank
 * query, so the probe has the same scope, visibility, chunk predicate and
 * filters as strict, pages holding more query words rank first among its
 * rows, and Postgres bounds it by the same candidate cap. Its rows hold every
 * identifier the question names, so they vote like strict rows: after the
 * strict rows when strict matched, and ahead of the relaxed rows when it did
 * not. Queries without such a token, a paged read (offset), precision callers
 * (no orFallback) and queries with a quoted phrase or a negation run exactly
 * as before. A failed probe or handle read adds no rows and reports the keyword
 * candidates incomplete (`onIncomplete`: timeout or provider_error), so a
 * failure is never a silent miss.
 */
import type { SearchResult } from '../types.ts';
import { queryIdentifierTokens } from './identifier-query.ts';
import { KEYWORD_RANK_CANDIDATES } from './keyword-chunk-match.ts';
import { isKeywordHygieneEnabled, RARE_LEX_MAX_CANDIDATES } from './keyword-or-rarity.ts';

/** Minimum distinct visible matching pages before an identifier probe is treated as saturated (GST-6937 A2). */
export const PROBE_SATURATION_MIN_PAGES = 500;

/** Distinct visible matching page count at or above which an identifier probe is saturated. */
export function probeSaturationThreshold(limit: number): number {
  return Math.min(Math.max(limit * 4, PROBE_SATURATION_MIN_PAGES), KEYWORD_RANK_CANDIDATES);
}
import { buildOrFallbackWebsearchQuery, orFallbackTokens } from './sql-ranking.ts';
import { slugHandles } from './keyword-handles.ts';
import { isTimeoutError } from './hybrid/degraded.ts';

/** The query's identifier tokens (a hash number without its `#`), or null when it names none or nothing else. */
export function identifierTokens(query: string): string[] | null {
  const idents = queryIdentifierTokens(query);
  if (idents.length === 0) return null;
  const identTerms = new Set(orFallbackTokens(idents.join(' ')).map(t => t.toLowerCase()));
  if (orFallbackTokens(query).every(t => identTerms.has(t.toLowerCase()))) return null;
  return idents;
}

/** The websearch AND of the query's identifier tokens, or null (identifierTokens). */
export function identifierProbeQuery(query: string): string | null {
  return identifierTokens(query)?.join(' ') ?? null;
}

/** Whether `text` holds every token, each bounded by characters other than letters and digits. */
export function holdsIdentifiers(text: string | null | undefined, tokens: readonly string[]): boolean {
  const hay = (text ?? '').toLowerCase();
  return tokens.every(token => {
    const needle = token.toLowerCase();
    for (let at = hay.indexOf(needle); at >= 0; at = hay.indexOf(needle, at + 1)) {
      if (!/[\p{L}\p{N}]/u.test(hay[at - 1] ?? '') && !/[\p{L}\p{N}]/u.test(hay[at + needle.length] ?? '')) return true;
    }
    return false;
  });
}

/** `rows`, then the rows of `more` on pages `rows` does not hold, up to `limit`. */
function appendPages(rows: SearchResult[], more: SearchResult[], limit: number): SearchResult[] {
  const pages = new Set(rows.map(r => r.page_id));
  return [...rows, ...more.filter(r => !pages.has(r.page_id))].slice(0, limit);
}

/**
 * The keyword arm's rows from its strict rows: with orFallback, the probe's
 * rows (see the module comment) and, when strict found nothing, the any-word
 * retry's rows tagged `keyword_relaxed` (the #3617 follow-up: hybrid drops
 * them while the vector arm is healthy). `runProbe` runs the arm's statement
 * with a match and a rank query; `runRelaxed` runs the engine's retry.
 *
 * GST-2762: with orFill (the keyless any-word fill's own call) only the retry
 * runs, on the first page, and its rows come back tagged `keyword_relaxed` and
 * `keyword_fill`; the caller already holds the strict rows (search/hybrid/keyword-only.ts).
 */
export async function keywordArmRows<R>(a: {
  query: string;
  strict: R[];
  orFallback?: boolean;
  /** #11266: opt in to identifier probe + slug handles independently of `orFallback` (defaults to `orFallback` when unset). */
  recallProbes?: boolean;
  /** GST-2762: run only the retry, for the keyless any-word fill (SearchOpts.orFill). */
  orFill?: boolean;
  limit: number;
  offset: number;
  toResult: (row: R) => SearchResult;
  /** Runs the arm's statement for the identifier probe; Postgres/PGLite return `matched_pages` at normal `limit`, while engines without it read `probeLimit` (`probeSaturationThreshold(limit)`) with zero extra queries. */
  runProbe: (matchQuery: string, rankQuery: string, probeLimit?: number) => Promise<R[]>;
  runRelaxed: (orQuery: string) => Promise<R[]>;
  /** GBRA-108: the pages the query's slug handles name (search/keyword-handles.ts); they lead the rows, untagged. */
  runHandles?: (handles: string[]) => Promise<SearchResult[]>;
  /** Rollback toggle override (defaults to `isKeywordHygieneEnabled()`). */
  keywordHygiene?: boolean;
  /** A probe or handle read failed: its rows are missing (SearchOpts.onKeywordIncomplete). */
  onIncomplete?: (reason: 'timeout' | 'provider_error') => void;
}): Promise<SearchResult[]> {
  const hygiene = isKeywordHygieneEnabled(a.keywordHygiene);
  const failed = <T>(err: unknown): T[] => { a.onIncomplete?.(isTimeoutError(err) ? 'timeout' : 'provider_error'); return []; };
  const toRelaxed = (r: R): SearchResult => {
    const res = a.toResult(r);
    return hygiene && (r as { keyword_rarity_ranked?: unknown }).keyword_rarity_ranked === true
      ? { ...res, keyword_relaxed: true as const, keyword_rarity_ranked: true as const }
      : { ...res, keyword_relaxed: true as const };
  };
  const rankOrQuery = buildOrFallbackWebsearchQuery(a.query);
  const orQuery = a.orFallback ? rankOrQuery : null;
  if (a.orFill) return orQuery && a.offset === 0 ? (await a.runRelaxed(orQuery)).map(r => ({ ...toRelaxed(r), keyword_fill: true as const })) : [];
  const enableProbes = a.recallProbes ?? Boolean(a.orFallback);
  const handles = enableProbes && a.offset === 0 && a.runHandles ? slugHandles(a.query) : null;
  const named = handles ? await a.runHandles!(handles).catch(failed<SearchResult>) : [];
  const strictRows = a.strict.map(a.toResult);
  if (!hygiene) {
    const legacyProbeQuery = enableProbes && rankOrQuery && a.offset === 0 ? identifierProbeQuery(a.query) : null;
    const legacyProbe = legacyProbeQuery ? (await a.runProbe(legacyProbeQuery, rankOrQuery!).catch(failed<R>)).map(a.toResult) : [];
    if (strictRows.length > 0 || !orQuery) return appendPages(named, appendPages(strictRows, legacyProbe, a.limit), a.limit);
    const legacyRelaxed = (await a.runRelaxed(orQuery)).map(toRelaxed);
    return appendPages(named, appendPages(legacyProbe, legacyRelaxed, a.limit), a.limit);
  }
  const saturationThreshold = probeSaturationThreshold(a.limit);
  const probeQuery = enableProbes && rankOrQuery && a.offset === 0 && strictRows.length < a.limit ? identifierProbeQuery(a.query) : null;
  const probeRaw = probeQuery ? await a.runProbe(probeQuery, rankOrQuery!, saturationThreshold).catch(failed<R>) : [];
  const probeMatchedPages = probeRaw.reduce(
    (max, r) => Math.max(max, Number((r as { matched_pages?: unknown }).matched_pages ?? 0)),
    probeRaw.length,
  );
  const probeBudgetExhausted = probeRaw.some(r => Number((r as { bounded_rows?: unknown }).bounded_rows ?? 0) >= KEYWORD_RANK_CANDIDATES);
  const probeSaturated = probeMatchedPages >= saturationThreshold || probeBudgetExhausted;
  if (strictRows.length > 0 || !orQuery) {
    const probe = probeSaturated ? [] : probeRaw.slice(0, a.limit).map(r => ({ ...a.toResult(r), keyword_probe: true as const }));
    return appendPages(named, appendPages(strictRows, probe, a.limit), a.limit);
  }
  const relaxed = (await a.runRelaxed(orQuery)).map(toRelaxed);
  if (probeSaturated) {
    const saturatedProbe = probeRaw.slice(0, a.limit).map(r => ({ ...a.toResult(r), keyword_probe: true as const, keyword_relaxed: true as const }));
    return appendPages(named, appendPages(relaxed, saturatedProbe, a.limit), a.limit);
  }
  const probe = probeRaw.slice(0, a.limit).map(r => ({ ...a.toResult(r), keyword_probe: true as const }));
  const namedKept = appendPages([], named, a.limit);
  const namedPages = new Set(namedKept.map(r => r.page_id));
  const avail = Math.max(0, a.limit - namedKept.length);
  const uniqueProbe = appendPages([], probe.filter(r => !namedPages.has(r.page_id)), avail);
  const probePages = new Set(uniqueProbe.map(r => r.page_id));
  const relaxedWithoutNamed = appendPages([], relaxed.filter(r => !namedPages.has(r.page_id)), avail);
  const extraRelaxed = relaxedWithoutNamed.filter(r => !probePages.has(r.page_id));
  const hasRarityRelaxed = relaxed.some(r => r.keyword_rarity_ranked === true);
  const reserveCandidates = hasRarityRelaxed
    ? extraRelaxed.filter(r => r.keyword_rarity_ranked === true)
    : extraRelaxed;
  const maxReserve = Math.min(RARE_LEX_MAX_CANDIDATES, Math.floor(avail / 2));
  const reservedTail = Math.min(maxReserve, reserveCandidates.length);
  const keptProbeCount = Math.max(0, avail - reservedTail);
  let keptProbe = uniqueProbe;
  if (uniqueProbe.length > keptProbeCount) {
    const rareRelaxedPages = new Set(relaxed.filter(r => r.keyword_rarity_ranked === true).map(r => r.page_id));
    keptProbe = [
      ...uniqueProbe.filter(r => rareRelaxedPages.has(r.page_id)),
      ...uniqueProbe.filter(r => !rareRelaxedPages.has(r.page_id)),
    ].slice(0, keptProbeCount);
  }
  return appendPages(namedKept, appendPages(keptProbe, extraRelaxed, avail), a.limit);
}
