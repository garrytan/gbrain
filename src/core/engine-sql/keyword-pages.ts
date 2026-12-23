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
import { buildTitlePrefixMatchSql, titlePrefixes } from '../search/keyword-title-prefix.ts';
import { buildKeywordCountStatement, buildKeywordHandlePagesStatement, buildKeywordPagesStatement, type KeywordChunkFtsDialect, type KeywordPageWindow } from '../search/keyword-statement.ts';
import type { ScopedRead } from './brands.ts';
import type { ScopedReadRunner } from './cjk-search.ts';

/**
 * Engine session settings: Postgres bounds each read with a statement timeout and runs it at the keyword
 * statement's work_mem (KEYWORD_STATEMENT_SETTINGS: at the 4 MB default a common term's bitmap went lossy and
 * its sort spilled to disk); PGLite has neither.
 * `chunkFts` probes Postgres `chunk_fts` readiness inside the bounded transaction (matching `titles.ts`
 * `chunkManifest` so no statement ever runs before `statement_timeout` is bound); PGLite leaves it unset.
 * `titleProbe` (PGLite, #7338): first ask whether any title starts with the query. Planning the title arm's second
 * copy of the page filters takes longer than the search, and every other statement waits for it on PGLite's one
 * connection. Postgres leaves it unset: there the extra round trip can cost more than it saves.
 */
export interface KeywordPagesDialect {
  statementTimeout?: string;
  statementSettings?: Readonly<Record<string, string>>;
  preferIndex?: boolean;
  chunkFts?: (exec: ScopedRead) => Promise<KeywordChunkFtsDialect | undefined>;
  peekChunkFts?: KeywordChunkFtsDialect;
  titleProbe?: boolean;
}

/** `opts` without the title arm when no page title starts with `query`: that arm would add no row. */
async function withoutIdleTitleArm(scoped: ScopedReadRunner, query: string, opts: SearchOpts | undefined, dialect: KeywordPagesDialect): Promise<SearchOpts | undefined> {
  if (!dialect.titleProbe || !opts?.titlePrefix) return opts;
  const prefixes = titlePrefixes(query);
  if (!prefixes) return opts;
  const params: unknown[] = [];
  const { where } = buildTitlePrefixMatchSql('p', prefixes, params);
  const { rows } = await scoped(exec => exec.unsafe<{ hit: boolean }>(`SELECT EXISTS (SELECT 1 FROM pages p WHERE ${where}) AS hit`, params));
  return rows[0]?.hit ? opts : { ...opts, titlePrefix: false };
}

function parseTimeoutMs(raw: string): number {
  const m = /^(\d+)\s*(ms|s)?$/i.exec(raw.trim());
  return m ? Number(m[1]) * (m[2]?.toLowerCase() === 's' ? 1000 : 1) : Infinity;
}

/** Toggle transaction-local `enable_seqscan` around `fn` and restore its previous value (safe inside caller transactions). */
async function runWithSeqscanAdjustment<T>(
  exec: ScopedRead,
  adjust: boolean,
  target: 'on' | 'off',
  fn: () => Promise<T>,
): Promise<T> {
  if (!adjust) return fn();
  const prevRow = (await exec.unsafe<{ v: string | null }>(`SELECT current_setting('enable_seqscan', true) AS v`, [])).rows[0];
  const prev = prevRow?.v ?? 'on';
  await exec.unsafe(`SELECT set_config('enable_seqscan', $1, true)`, [target]);
  try {
    return await fn();
  } finally {
    // silent-read-ok: best-effort restore on exit; no-op when the transaction already aborted
    await exec.unsafe(`SELECT set_config('enable_seqscan', $1, true)`, [prev]).catch(() => {});
  }
}

/** Distinct pages matching the strict keyword query, at most KEYWORD_COUNT_CAP + 1. */
export async function countKeywordPages(
  scoped: ScopedReadRunner, query: string, opts: SearchOpts | undefined, dialect: KeywordPagesDialect & { timeoutMs?: number },
): Promise<number> {
  opts = await withoutIdleTitleArm(scoped, query, opts, dialect);
  const initial = buildKeywordCountStatement(query, opts, dialect.peekChunkFts);
  if (!initial) return 0;
  // A caller's bound (the wait left for a count) only shortens the configured keyword statement timeout, never lengthens it.
  const timeout = dialect.statementTimeout && dialect.timeoutMs
    ? `${Math.max(1, Math.min(Math.floor(dialect.timeoutMs), parseTimeoutMs(dialect.statementTimeout)))}ms` : dialect.statementTimeout;
  const wantSeqscanOff = Boolean(dialect.preferIndex && (initial.chunkDriven || initial.preferIndex));
  const settings = timeout
    ? { statement_timeout: timeout, ...dialect.statementSettings, ...(wantSeqscanOff ? { enable_seqscan: 'off' } : {}) }
    : undefined;
  const rows = await scoped(async exec => {
    const cf = dialect.chunkFts ? await dialect.chunkFts(exec) : dialect.peekChunkFts;
    const statement = cf?.indexMode === dialect.peekChunkFts?.indexMode ? initial : buildKeywordCountStatement(query, opts, cf);
    if (!statement) return [];
    const actualSeqscanOff = Boolean(dialect.preferIndex && (statement.chunkDriven || statement.preferIndex));
    return runWithSeqscanAdjustment(
      exec,
      Boolean(timeout) && actualSeqscanOff !== wantSeqscanOff,
      actualSeqscanOff ? 'off' : 'on',
      async () => (await exec.unsafe<{ n: number }>(statement.sql, statement.params)).rows,
    );
  }, settings);
  return Number(rows[0]?.n ?? 0);
}

/** One window of matching pages (best chunk each) in (score DESC, page_id ASC) order. */
export async function searchKeywordPages(
  scoped: ScopedReadRunner, query: string, opts: SearchOpts | undefined, page: KeywordPageWindow, dialect: KeywordPagesDialect,
): Promise<SearchResult[]> {
  const read = await withoutIdleTitleArm(scoped, query, opts, dialect);
  return readPages(scoped, cf => buildKeywordPagesStatement(query, read, page, cf), dialect);
}

/** GBRA-108: the pages the query's slug handles name (search/keyword-handles.ts), best chunk each; the keyword arm's rows for them. */
export async function searchHandlePages(
  scoped: ScopedReadRunner, query: string, handles: readonly string[], opts: SearchOpts | undefined, limit: number, dialect: KeywordPagesDialect,
): Promise<SearchResult[]> {
  return readPages(scoped, cf => buildKeywordHandlePagesStatement(query, handles, opts, limit, cf), dialect);
}

async function readPages(
  scoped: ScopedReadRunner,
  build: (cf: KeywordChunkFtsDialect | undefined) => { sql: string; params: unknown[]; chunkDriven?: boolean; preferIndex?: boolean } | null,
  dialect: KeywordPagesDialect,
): Promise<SearchResult[]> {
  const initial = build(dialect.peekChunkFts);
  if (!initial) return [];
  const wantSeqscanOff = Boolean(dialect.preferIndex && (initial.chunkDriven || initial.preferIndex));
  const settings = dialect.statementTimeout
    ? { statement_timeout: dialect.statementTimeout, ...dialect.statementSettings, ...(wantSeqscanOff ? { enable_seqscan: 'off' } : {}) }
    : undefined;
  const rows = await scoped(async exec => {
    const cf = dialect.chunkFts ? await dialect.chunkFts(exec) : dialect.peekChunkFts;
    const statement = cf?.indexMode === dialect.peekChunkFts?.indexMode ? initial : build(cf);
    if (!statement) return [];
    const actualSeqscanOff = Boolean(dialect.preferIndex && (statement.chunkDriven || statement.preferIndex));
    return runWithSeqscanAdjustment(
      exec,
      Boolean(dialect.statementTimeout) && actualSeqscanOff !== wantSeqscanOff,
      actualSeqscanOff ? 'off' : 'on',
      async () => (await exec.unsafe(statement.sql, statement.params)).rows,
    );
  }, settings);
  return rows.map(rowToSearchResult);
}
