/**
 * `search.remote_page_cap`: an operator's ceiling on pages of a remote `search` or `query` that names no `limit`.
 *
 * Off unless set. Its first default (3 pages) kept an agent on a small brain from reading most of it on every call, but
 * it also hid the page ranked fourth or fifth, which on larger brains was often the right one (#14354). How much an
 * agent reads is now bounded by the size of the answer, best ranked first, with the call for the rest
 * (`src/mcp/answer-fit.ts`), so the count is the operator's choice.
 *
 * A set cap keeps every page with lexical evidence for the whole query (a keyword or title hit, an alias or exact
 * identity match, a pinned relational answer) and lets the other pages fill the result, in rank order, only up to the
 * cap in distinct pages. A row that matched only some of the query's words (`keyword_relaxed`, the any-word retry) is
 * no such evidence: counting it kept pages with one common word and dropped the page ranked first (#14686). An explicit
 * `limit`, a paged call (offset > 0), every trusted local caller and a host subagent tool call (`viaSubagent`) that no
 * remote client delegated are never capped.
 */
import type { OperationContext } from '../ops/contract.ts';
import type { SearchResult } from '../types.ts';

export const REMOTE_PAGE_CAP_KEY = 'search.remote_page_cap';

/** `_meta.retrieval.page_cap` when the cap left pages out; `kept_pages` counts the pages the cap kept, before later stages (alias fan-out, query arms) add or drop rows. */
export interface RemotePageCapMeta {
  cap: number;
  kept_pages: number;
  dropped_pages: number;
}

/** The cap for one call, or null when it does not apply. */
export async function remotePageCap(ctx: OperationContext, p: Record<string, unknown>): Promise<number | null> {
  if (ctx.remote === false || (ctx.viaSubagent === true && !ctx.auth) || p.limit || p.offset) return null;
  const raw = await ctx.engine.getConfig(REMOTE_PAGE_CAP_KEY).catch(() => null);
  const cap = Number(raw?.trim() || Number.NaN);
  return Number.isInteger(cap) && cap > 0 ? cap : null;
}

/** The model-visible line when the cap left pages out (hosts that show only `content[]` never see `_meta`); `how` names the parameter the reader passes. */
export function pageCapLine(retrieval: unknown, how = 'limit'): string | null {
  const m = (retrieval as { page_cap?: RemotePageCapMeta } | null)?.page_cap;
  if (!m) return null;
  return `[gbrain search] ${m.dropped_pages} more pages were left out by search.remote_page_cap (${m.cap}). Pass ${how} to read them.`;
}

function hasLexicalEvidence(r: SearchResult): boolean {
  return (r.keyword_hit === true && r.keyword_relaxed !== true) || r.alias_hit === true || r.qualified_alias_hit === true || r.exact_lookup !== undefined || r.relational_pinned === true;
}

/** Keeps every page that matched the whole query and the top other pages up to `cap` distinct pages. */
export function capVectorOnlyPages(rows: SearchResult[], cap: number | null): { rows: SearchResult[]; meta?: RemotePageCapMeta } {
  if (cap === null) return { rows };
  const pageOf = (r: SearchResult) => `${r.source_id ?? ''}\u0000${r.slug}`;
  const pages = new Set(rows.filter(hasLexicalEvidence).map(pageOf));
  const dropped = new Set<string>();
  const kept = rows.filter((r) => {
    const page = pageOf(r);
    if (pages.has(page)) return true;
    if (pages.size < cap) { pages.add(page); return true; }
    dropped.add(page);
    return false;
  });
  return dropped.size === 0 ? { rows } : { rows: kept, meta: { cap, kept_pages: pages.size, dropped_pages: dropped.size } };
}
