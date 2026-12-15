/**
 * Page-grain keyword reads for `search` (Cat 40 Hard F2): the strict match
 * count and the keyword-mode page query, one implementation for both
 * engines. The statements build in `src/core/search/keyword-statement.ts`
 * from one WHERE builder; this module runs them through the engine's scoped
 * read (Postgres: `withScopedReadTransaction`, so RLS scope binding and
 * `SET LOCAL` settings stay transaction-scoped; PGLite brands its own
 * executor). Neither read retries with OR-of-terms: they report the strict
 * match set only.
 */
import type { SearchOpts, SearchResult } from '../types.ts';
import { rowToSearchResult } from '../utils.ts';
import { buildKeywordCountStatement, buildKeywordHandlePagesStatement, buildKeywordPagesStatement, buildKeywordReadableScoreStatement, type KeywordPageWindow } from '../search/keyword-statement.ts';
import type { ScopedReadRunner } from './cjk-search.ts';
import { buildKeywordTextMatchStatement, buildKeywordWitnessStatement } from '../search/keyword-witness-statement.ts';

/**
 * Engine session settings: Postgres bounds each read with a statement timeout and runs it at the keyword
 * statement's work_mem (KEYWORD_STATEMENT_SETTINGS: at the 4 MB default a common term's bitmap went lossy and
 * its sort spilled to disk); PGLite has neither.
 */
export interface KeywordPagesDialect { statementTimeout?: string; statementSettings?: Readonly<Record<string, string>>; preferIndex?: boolean }

function parseTimeoutMs(raw: string): number {
  const m = /^(\d+)\s*(ms|s)?$/i.exec(raw.trim());
  return m ? Number(m[1]) * (m[2]?.toLowerCase() === 's' ? 1000 : 1) : Infinity;
}

/** Distinct pages matching the strict keyword query, at most KEYWORD_COUNT_CAP + 1. */
export async function countKeywordPages(
  scoped: ScopedReadRunner, query: string, opts: SearchOpts | undefined, dialect: KeywordPagesDialect & { timeoutMs?: number },
): Promise<number> {
  const statement = buildKeywordCountStatement(query, opts);
  if (!statement) return 0;
  // A caller's bound (the wait left for a count) only shortens the configured keyword statement timeout, never lengthens it.
  const timeout = dialect.statementTimeout && dialect.timeoutMs
    ? `${Math.max(1, Math.min(Math.floor(dialect.timeoutMs), parseTimeoutMs(dialect.statementTimeout)))}ms` : dialect.statementTimeout;
  const settings = timeout
    ? { statement_timeout: timeout, ...dialect.statementSettings, ...(dialect.preferIndex && (statement.chunkDriven || statement.preferIndex) ? { enable_seqscan: 'off' } : {}) }
    : undefined;
  const rows = await scoped(async exec => (await exec.unsafe<{ n: number }>(statement.sql, statement.params)).rows, settings);
  return Number(rows[0]?.n ?? 0);
}

/** One window of matching pages (best chunk each) in (score DESC, page_id ASC) order. */
export async function searchKeywordPages(
  scoped: ScopedReadRunner, query: string, opts: SearchOpts | undefined, page: KeywordPageWindow, dialect: KeywordPagesDialect,
): Promise<SearchResult[]> {
  if (page.witness) {
    const statement = buildKeywordWitnessStatement(query, opts, page.witness);
    return statement ? (await scoped(async exec => (await exec.unsafe<{ chunk_id: unknown; chunk_index?: unknown; chunk_source?: unknown; chunk_text?: unknown }>(statement.sql, statement.params)).rows))
      .map(r => ({ chunk_id: Number(r.chunk_id), ...(page.witness!.arm === 'text'
        ? { chunk_index: Number(r.chunk_index), chunk_source: String(r.chunk_source), chunk_text: String(r.chunk_text ?? '') } : {}) }) as SearchResult) : [];
  }
  if (page.matchTexts) {
    if (page.matchTexts.length === 0) return [];
    const statement = buildKeywordTextMatchStatement(query, page.matchTexts);
    return (await scoped(async exec => (await exec.unsafe<{ score: unknown }>(statement.sql, statement.params)).rows)).map(r => ({ score: Number(r.score) }) as SearchResult);
  }
  if (page.readable) {
    const statement = buildKeywordReadableScoreStatement(query, opts, page.readable);
    return statement ? (await scoped(async exec => (await exec.unsafe<{ chunk_id: unknown; score: unknown }>(statement.sql, statement.params)).rows)).map(r => ({ chunk_id: Number(r.chunk_id), score: Number(r.score) }) as SearchResult) : [];
  }
  return readPages(scoped, buildKeywordPagesStatement(query, opts, page), dialect);
}

/** GBRA-108: the pages the query's slug handles name (search/keyword-handles.ts), best chunk each; the keyword arm's rows for them. */
export async function searchHandlePages(
  scoped: ScopedReadRunner, query: string, handles: readonly string[], opts: SearchOpts | undefined, limit: number, dialect: KeywordPagesDialect,
): Promise<SearchResult[]> {
  return readPages(scoped, buildKeywordHandlePagesStatement(query, handles, opts, limit), dialect);
}

async function readPages(scoped: ScopedReadRunner, statement: { sql: string; params: unknown[]; chunkDriven?: boolean; preferIndex?: boolean } | null, dialect: KeywordPagesDialect): Promise<SearchResult[]> {
  if (!statement) return [];
  const settings = dialect.statementTimeout
    ? { statement_timeout: dialect.statementTimeout, ...dialect.statementSettings, ...(dialect.preferIndex && (statement.chunkDriven || statement.preferIndex) ? { enable_seqscan: 'off' } : {}) }
    : undefined;
  const rows = await scoped(async exec => (await exec.unsafe(statement.sql, statement.params)).rows, settings);
  return rows.map(rowToSearchResult);
}
