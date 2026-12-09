/** Internal retrieval witnesses. Enumerable symbol survives row spreads, never JSON/public field projection. */
import type { SearchOpts, SearchResult } from '../types.ts';
import { boundWebsearchQuery, buildOrFallbackWebsearchQuery } from './sql-ranking.ts';

const RETRIEVAL = Symbol('gbrain.retrieval-witnesses.v1');
export interface LexicalWitness { query: string; kind: 'body' | 'title'; opts?: SearchOpts }
export interface RetrievalProvenance { vector?: true; lexical: LexicalWitness[] }
type InternalRow = SearchResult & { [RETRIEVAL]?: RetrievalProvenance };
export const retrievalProvenance = (row: SearchResult): RetrievalProvenance | undefined => (row as InternalRow)[RETRIEVAL];
export const retrievalPageKey = (row: SearchResult): string => JSON.stringify([row.source_id ?? 'default', row.slug]);
export const retrievalRowKey = (row: SearchResult): string => JSON.stringify([row.source_id ?? 'default', row.page_id, row.chunk_id, row.chunk_index, row.fact_id ?? row.fact_row?.id, row.slug]);

export function mergeRetrieval(...values: Array<RetrievalProvenance | undefined>): RetrievalProvenance | undefined {
  if (!values.some(Boolean)) return undefined;
  const lexical = new Map<string, LexicalWitness>();
  for (const value of values) for (const witness of value?.lexical ?? []) lexical.set(JSON.stringify(witness), witness);
  return { ...(values.some(value => value?.vector) ? { vector: true as const } : {}), lexical: [...lexical.values()] };
}
export function setRetrieval(row: SearchResult, value: RetrievalProvenance | undefined): void {
  if (value) (row as InternalRow)[RETRIEVAL] = value;
}
/** Keep only SQL membership options, never callbacks, budgets or ranking knobs. */
function witnessOpts(opts?: SearchOpts): SearchOpts | undefined {
  if (!opts) return undefined;
  const out: Record<string, unknown> = {};
  for (const key of ['language', 'symbolKind', 'type', 'types', 'where', 'detail', 'sourceId', 'sourceIds', 'excludePrivate', 'requireSafeChunks', 'minTrust', 'suppressFlagged', 'takesHoldersAllowList', 'exclude_slugs', 'exclude_slug_prefixes', 'include_slug_prefixes', 'since', 'until', 'afterDate', 'beforeDate'] as const) {
    if (opts[key] !== undefined) out[key] = opts[key];
  }
  return out as SearchOpts;
}
export function markLexicalRetrieval(rows: SearchResult[], query: string, kind: LexicalWitness['kind'], opts?: SearchOpts): SearchResult[] {
  const strict = boundWebsearchQuery(query);
  for (const row of rows) {
    // Engine-level probes already recorded their actual match statement.
    const existing = retrievalProvenance(row);
    if (kind === 'body' && existing?.lexical.length) {
      setRetrieval(row, { ...existing, lexical: existing.lexical.map(witness => ({ ...witness, opts: { ...witnessOpts(opts), ...witness.opts } })) });
      continue;
    }
    const actual = row.keyword_relaxed ? buildOrFallbackWebsearchQuery(strict) ?? strict : strict;
    setRetrieval(row, mergeRetrieval(retrievalProvenance(row), { lexical: [{ query: actual, kind, opts: witnessOpts(opts) }] }));
  }
  return rows;
}
export function markVectorRetrieval(rows: SearchResult[]): void {
  for (const row of rows) setRetrieval(row, mergeRetrieval(retrievalProvenance(row), { vector: true, lexical: [] }));
}
/** Carry page-level independent evidence across different representative chunks and MAX-RRF buckets. */
export function mergePageRetrieval(rows: SearchResult[], inputs: readonly SearchResult[]): void {
  const pages = new Map<string, RetrievalProvenance | undefined>();
  for (const row of inputs) pages.set(retrievalPageKey(row), mergeRetrieval(pages.get(retrievalPageKey(row)), retrievalProvenance(row)));
  for (const row of rows) setRetrieval(row, mergeRetrieval(retrievalProvenance(row), pages.get(retrievalPageKey(row))));
}
/** Cache wire shape is internal only; ordinary JSON.stringify(row) stays byte-identical. */
export function encodeRetrievalRows(rows: SearchResult[]): unknown[] {
  return rows.map(row => ({ row, retrieval: retrievalProvenance(row) ?? null, version: 1 }));
}
export function decodeRetrievalRows(payload: unknown): SearchResult[] | null {
  if (!Array.isArray(payload)) return null;
  const rows: SearchResult[] = [];
  for (const entry of payload) {
    if (!entry || entry.version !== 1 || !entry.row || typeof entry.row.slug !== 'string') return null;
    const value = entry.retrieval;
    if (value !== null && (!value || !Array.isArray(value.lexical) || value.lexical.some((w: LexicalWitness) => !w || typeof w.query !== 'string' || !['body', 'title'].includes(w.kind)))) return null;
    if (value) setRetrieval(entry.row, value);
    rows.push(entry.row);
  }
  return rows;
}
