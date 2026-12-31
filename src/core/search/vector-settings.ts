import { hnswEfSearchFor, HNSW_EF_SEARCH_DEFAULT } from '../vector-index.ts';
import { remainingVectorBudget, type VectorPoolAttempt } from './vector-pool.ts';
import { HNSW_ITERATIVE_SCAN_DEFAULT, type HnswIterativeScanMode } from './hnsw-iterative-scan.ts';
import { BITS_WALK_SETTINGS, DATED_SCAN_SETTINGS, HNSW_ORDERED_POOL_SETTINGS, INDEX_WALK_SETTINGS, JOINED_STATEMENT_SETTINGS, type VectorSearchStatement } from './vector-statement.ts';

/**
 * `walkOverfetch` (the statement's `indexWalkOverfetch`, set only for the
 * index walk) adds INDEX_WALK_SETTINGS and sizes `hnsw.ef_search` for the
 * walk's over-fetched window: a non-iterative scan cannot return past it, and
 * an iterative one past it orders less exactly (recall@50 0.96 against 0.995).
 * `joined` (an attempt that runs the joined statement, `sql`, of a statement
 * with an index walk) adds JOINED_STATEMENT_SETTINGS. `hnswOrdered` (Postgres,
 * on the same attempts) adds HNSW_ORDERED_POOL_SETTINGS. `datedScan` (an attempt
 * that scores every chunk inside the dates) adds DATED_SCAN_SETTINGS. `bitsWalk`
 * (a walk over the sign-bit index) adds BITS_WALK_SETTINGS.
 */

/**
 * Which statement a Postgres attempt runs and which settings it adds: `walk` runs `indexWalkSql` or `filteredWalkSql`; `joined` (the
 * joined statement's ANN attempt behind an index walk) adds HNSW_ORDERED_POOL_SETTINGS; `materialOff` adds
 * JOINED_STATEMENT_SETTINGS on those attempts and on the joined ANN attempts of a statement with
 * `dateFilterMaterialOff`. Scope scans and the exact fallback add neither.
 */
export function vectorAttemptFlags(
  shape: Pick<VectorSearchStatement, 'indexWalkSql' | 'filteredWalkSql' | 'scopeScanSql' | 'dateFilterMaterialOff'>,
  { exact, indexWalk, filteredWalk, scopeScan }: Pick<VectorPoolAttempt, 'exact' | 'indexWalk' | 'filteredWalk' | 'scopeScan'>,
): { walk: boolean; joined: boolean; materialOff: boolean } {
  const walk = (!!indexWalk && !!shape.indexWalkSql) || (!!filteredWalk && !!shape.filteredWalkSql);
  const joinedAnn = !walk && !(scopeScan && shape.scopeScanSql) && !exact;
  const joined = joinedAnn && !!shape.indexWalkSql;
  return { walk, joined, materialOff: joined || (joinedAnn && shape.dateFilterMaterialOff) };
}

/** What each scan setting reads as when nothing set it (pgvector's defaults; NULL before the extension loads). */
export const VECTOR_SETTING_DEFAULTS: Readonly<Record<string, string>> = { 'hnsw.ef_search': String(HNSW_EF_SEARCH_DEFAULT), 'hnsw.iterative_scan': 'off', 'hnsw.max_scan_tuples': '20000' };

/** The transaction-local scan settings for one vector attempt; `statement_timeout` is what remains of `deadline`, read now. */
export function vectorScanSettings(
  iterative: boolean,
  candidateLimit: number,
  maxScanTuples: number,
  deadline?: number,
  iterativeMode: HnswIterativeScanMode = HNSW_ITERATIVE_SCAN_DEFAULT,
  walkOverfetch?: number,
  joined = false,
  hnswOrdered = false,
  datedScan = false,
  bitsWalk = false,
): Record<string, string> {
  const window = walkOverfetch ? candidateLimit * walkOverfetch : candidateLimit;
  const settings: Record<string, string> = { 'hnsw.ef_search': String(hnswEfSearchFor(window)), ...(walkOverfetch ? INDEX_WALK_SETTINGS : {}), ...(joined ? JOINED_STATEMENT_SETTINGS : {}), ...(hnswOrdered ? HNSW_ORDERED_POOL_SETTINGS : {}), ...(datedScan ? DATED_SCAN_SETTINGS : {}) };
  if (iterative) {
    settings['hnsw.iterative_scan'] = iterativeMode;
    settings['hnsw.max_scan_tuples'] = String(maxScanTuples);
  }
  if (bitsWalk) Object.assign(settings, BITS_WALK_SETTINGS);
  if (deadline !== undefined) settings.statement_timeout = String(remainingVectorBudget(deadline));
  return settings;
}

/**
 * Read, set and restore the scan settings around `run` through `query`
 * (PGLite and the fact-relevance read). Postgres search attempts set them in
 * their transaction's one settings statement instead
 * (postgres-engine/search-settings.ts).
 */
export async function withVectorSettings<T>(
  query: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>,
  iterative: boolean,
  candidateLimit: number,
  maxScanTuples: number,
  run: () => Promise<T>,
  deadline?: number,
  iterativeMode: HnswIterativeScanMode = HNSW_ITERATIVE_SCAN_DEFAULT,
  walkOverfetch?: number,
  joined = false,
): Promise<T> {
  const settings = vectorScanSettings(iterative, candidateLimit, maxScanTuples, deadline, iterativeMode, walkOverfetch, joined);
  const names = Object.keys(settings);
  const previous = await query(`SELECT name, current_setting(name, true) AS value FROM unnest($1::text[]) AS settings(name)`, [names]);
  const setSql = `SELECT set_config(name, value, true) FROM unnest($1::text[], $2::text[]) AS settings(name, value)`;
  if (deadline !== undefined) settings.statement_timeout = String(remainingVectorBudget(deadline));
  await query(setSql, [names, names.map(name => settings[name])]);
  const result = await run();
  await query(setSql, [previous.map(row => row.name), previous.map(row => row.value ?? VECTOR_SETTING_DEFAULTS[String(row.name)])]);
  return result;
}
