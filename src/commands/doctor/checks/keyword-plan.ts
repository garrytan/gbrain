/**
 * keyword_plan (#6495): a read-only canary for the Postgres keyword arm's
 * statement bound. The strict keyword statement ranks every matching chunk
 * before its LIMIT, so its cost grows with how common the query's terms are;
 * on a large brain the commonest terms cannot finish inside
 * `search.keyword_statement_timeout_ms` and the arm fails open to the vector
 * arm (`keyword_arm_failed`). This check takes the commonest lexeme the
 * planner knows for `content_chunks.search_vector` (`pg_stats`), EXPLAINs
 * (no ANALYZE) the strict page-count statement for it and times the engine's
 * own bounded count (`countKeywordPages`, 2 s), then warns when that count
 * times out or already spends more than half the configured bound.
 *
 * It names the knob and its range, says that one canary term is not workload
 * coverage, and never reports a timed-out count as "no matches". It also
 * reads the keyword timeout counter the engine writes once per statement
 * timeout (`search.keyword_timeout_stats`, postgres-engine/keyword-timeout-cache.ts)
 * into `details.negative_cache` and, when timeouts were recorded, names them
 * and the skip TTL in the message. Skipped on
 * PGLite (no statement timeout), below 10,000 chunks (`pg_class.reltuples`)
 * and when the planner has no statistics for the column.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { loadConfigWithEngine } from '../../../core/config.ts';
import { tryLoadConfig } from '../../../cli/safe-config.ts';
import {
  KEYWORD_STATEMENT_TIMEOUT_KEY,
  KEYWORD_STATEMENT_TIMEOUT_MAX_MS,
  KEYWORD_STATEMENT_TIMEOUT_MIN_MS,
  resolveKeywordStatementTimeoutMs,
} from '../../../core/postgres-engine/keyword-statement-timeout.ts';
import {
  KEYWORD_TIMEOUT_NEGATIVE_CACHE_DEFAULT_S,
  KEYWORD_TIMEOUT_NEGATIVE_CACHE_KEY,
  KEYWORD_TIMEOUT_STATS_KEY,
  keywordTimeoutNegativeCacheSeconds,
  parseKeywordTimeoutStats,
} from '../../../core/postgres-engine/keyword-timeout-cache.ts';
import { isStatementTimeoutError } from '../../../core/retry-matcher.ts';
import { searchSettingsStatement } from '../../../core/postgres-engine/search-settings.ts';
import { KEYWORD_STATEMENT_SETTINGS } from '../../../core/search/keyword-chunk-match.ts';
import { buildKeywordCountStatement } from '../../../core/search/keyword-statement.ts';
import { resolveChunkFtsDialect } from '../../../core/postgres-engine/chunk-fts-readiness.ts';
import { CHUNK_FTS_INLINE_THRESHOLD } from '../../../core/postgres-engine/chunk-fts-schema.ts';
import { inspectChunkFtsStatus, type ChunkFtsStatus } from '../../../core/postgres-engine/chunk-fts-builder.ts';

const name = 'keyword_plan';
const DOCS = 'docs/guides/troubleshooting.md#keyword-search-times-out-on-a-large-postgres-brain';
export const KEYWORD_PLAN_MIN_CHUNKS = 10_000;
export const KEYWORD_PLAN_CANARY_TIMEOUT_MS = 2_000;
/**
 * #10605: below this many chunks a slow or timed-out canary usually waited on disk reads, because other statements
 * (the write bookkeeping's maintenance reads, for example) pushed the search data out of the database cache, not because
 * the term matches too many chunks. The warning then points at cache pressure first.
 */
export const KEYWORD_PLAN_CACHE_CONTENTION_MAX_CHUNKS = 500_000;
const CACHE_DOCS = 'docs/guides/troubleshooting.md#keyword-search-times-out-on-a-small-postgres-brain';

export type KeywordPlanCount = { outcome: 'counted'; pages: number; ms: number } | { outcome: 'timed_out'; ms: number };

/** The database reads behind the check; tests inject a fake to drive each outcome. */
export interface KeywordPlanProbe {
  /** Planner row estimate for content_chunks (-1 when never analyzed). */
  chunkEstimate(): Promise<number>;
  /** The commonest lexeme in chunk_fts/content_chunks.search_vector and its estimated share of chunks, or null without statistics. */
  canary(): Promise<{ term: string; share: number } | null>;
  /** Scan nodes over chunk_fts/content_chunks in the plan of the strict page-count statement for the term. */
  explain(term: string): Promise<string[]>;
  /** The engine's bounded strict page count for the term, timed. */
  count(term: string, timeoutMs: number): Promise<KeywordPlanCount>;
  /** Optional Postgres chunk_fts projection inspection (read-only). */
  chunkFts?(): Promise<ChunkFtsStatus | null>;
}

interface PlanNode { 'Node Type'?: string; 'Index Name'?: string; 'Relation Name'?: string; Plans?: PlanNode[]; Plan?: PlanNode }

function chunkScans(node: PlanNode | undefined, out: string[] = []): string[] {
  if (!node) return out;
  if (node['Relation Name'] === 'content_chunks' || node['Relation Name'] === 'chunk_fts') {
    out.push(node['Index Name'] ? `${node['Node Type']} using ${node['Index Name']}` : String(node['Node Type']));
  }
  for (const child of node.Plans ?? []) chunkScans(child, out);
  return out;
}

export function engineKeywordPlanProbe(engine: BrainEngine): KeywordPlanProbe {
  return {
    async chunkEstimate() {
      const [row] = await engine.executeRaw<{ reltuples: number }>(`SELECT reltuples::float8 AS reltuples FROM pg_class WHERE oid = to_regclass('content_chunks')`);
      return Number(row?.reltuples ?? -1);
    },
    async canary() {
      const cf = await resolveChunkFtsDialect(engine);
      const tables = cf ? ['chunk_fts', 'content_chunks'] : ['content_chunks'];
      for (const tablename of tables) {
        const [row] = await engine.executeRaw<{ term: string | null; share: number | null }>(
          `SELECT e.term, f.share
             FROM pg_stats s,
                  LATERAL unnest(s.most_common_elems::text::text[]) WITH ORDINALITY AS e(term, i),
                  LATERAL unnest(s.most_common_elem_freqs) WITH ORDINALITY AS f(share, j)
            WHERE s.schemaname = current_schema() AND s.tablename = $1 AND s.attname = 'search_vector' AND e.i = f.j
            ORDER BY f.share DESC
            LIMIT 1`,
          [tablename],
        );
        if (row?.term) return { term: row.term, share: Number(row.share ?? 0) };
      }
      return null;
    },
    async explain(term) {
      const cf = await resolveChunkFtsDialect(engine);
      const statement = buildKeywordCountStatement(term, undefined, cf);
      if (!statement) return [];
      const settings = searchSettingsStatement({ ...KEYWORD_STATEMENT_SETTINGS, ...(statement.chunkDriven ? { enable_seqscan: 'off' } : {}) });
      const rows = await engine.transaction(async tx => {
        await tx.executeRaw(settings.sql, settings.params);
        return tx.executeRaw<Record<string, unknown>>(`EXPLAIN (FORMAT JSON) ${statement.sql}`, statement.params);
      });
      const plan = rows[0] ? (Object.values(rows[0])[0] as PlanNode[] | string) : undefined;
      const parsed = typeof plan === 'string' ? (JSON.parse(plan) as PlanNode[]) : plan;
      return chunkScans(parsed?.[0]?.Plan);
    },
    async chunkFts() {
      return inspectChunkFtsStatus(engine);
    },
    async count(term, timeoutMs) {
      const started = performance.now();
      try {
        const pages = await engine.countKeywordPages(term, { timeoutMs });
        return { outcome: 'counted', pages, ms: Math.round(performance.now() - started) };
      } catch (error) {
        if (isStatementTimeoutError(error)) return { outcome: 'timed_out', ms: Math.round(performance.now() - started) };
        throw error;
      }
    },
  };
}

export async function keywordPlanCheck(engine: BrainEngine, probe: KeywordPlanProbe = engineKeywordPlanProbe(engine)): Promise<Check> {
  if (engine.kind !== 'postgres') {
    return { name, status: 'ok', message: 'Skipped: PGLite runs keyword search with no statement timeout; the canary applies to Postgres brains.',
      details: { outcome: 'skipped', reason: 'pglite' } };
  }
  try {
    const cfg = await loadConfigWithEngine(engine, tryLoadConfig()).catch(() => tryLoadConfig());
    const timeoutMs = resolveKeywordStatementTimeoutMs(cfg?.search?.keyword_statement_timeout_ms, undefined);
    const knob = `${KEYWORD_STATEMENT_TIMEOUT_KEY} = ${timeoutMs} ms (range ${KEYWORD_STATEMENT_TIMEOUT_MIN_MS}-${KEYWORD_STATEMENT_TIMEOUT_MAX_MS})`;
    const read = async (key: string) => { try { return await engine.getConfig(key); } catch { return null; } };
    const stats = parseKeywordTimeoutStats(await read(KEYWORD_TIMEOUT_STATS_KEY));
    const ttlSeconds = keywordTimeoutNegativeCacheSeconds(await read(KEYWORD_TIMEOUT_NEGATIVE_CACHE_KEY)) ?? KEYWORD_TIMEOUT_NEGATIVE_CACHE_DEFAULT_S;
    const negativeCache = { ttl_seconds: ttlSeconds, timeouts: stats?.timeouts ?? 0, skips: stats?.skips ?? 0, last_timeout_at: stats?.last_timeout_at ?? null };
    const recorded = negativeCache.timeouts > 0
      ? ` Hybrid search's keyword arm hit this bound ${negativeCache.timeouts} time(s) (last ${negativeCache.last_timeout_at ?? 'unknown'}); ${negativeCache.skips} later search(es) skipped the timed-out statement (counted at each timeout write). `
        + (ttlSeconds > 0 ? `A serving process skips the exact statement that timed out for at most ${ttlSeconds} s (${KEYWORD_TIMEOUT_NEGATIVE_CACHE_KEY}; 0 turns it off), reporting keyword_arm_failed: skipped_after_timeout, and ends the skip once a background re-run of the statement answers.` : `The skip is off (${KEYWORD_TIMEOUT_NEGATIVE_CACHE_KEY} = 0).`)
      : '';
    const inspectCf = async () => {
      let cfStatus: Awaited<ReturnType<NonNullable<KeywordPlanProbe['chunkFts']>>> = null;
      let cfError: string | null = null;
      const cfWarnings: string[] = [];
      if (probe.chunkFts) {
        try {
          cfStatus = await probe.chunkFts();
        } catch (error) {
          cfError = error instanceof Error ? error.message : String(error);
          cfWarnings.push(`chunk_fts status inspection failed (${cfError}); run \`gbrain repair chunk-fts\` to verify.`);
        }
      }
      if (cfStatus?.tableExists && cfStatus.useChunkFts === 'on') {
        if (!cfStatus.selectable || (cfStatus.rlsActive && !cfStatus.rlsReadable)) {
          cfWarnings.push('chunk_fts is unreadable to this database role (missing GRANT SELECT or RLS policy); keyword search falls back to content_chunks.');
        } else if ((cfStatus.state === 'pending' || cfStatus.state === 'building') && !cfStatus.indexBuilding && cfStatus.sourceChunksCount > CHUNK_FTS_INLINE_THRESHOLD) {
          cfWarnings.push('chunk_fts is not built, so keyword search reads the larger content_chunks table; this brain is too large for automatic upkeep to build it. Run `gbrain repair chunk-fts` to preview and `gbrain repair chunk-fts --apply` to build it.');
        } else if (cfStatus.state === 'indexing' && !cfStatus.indexValid && !cfStatus.indexBuilding) {
          cfWarnings.push('chunk_fts is waiting for idx_chunk_fts_l8b creation; run `gbrain repair chunk-fts --apply` to finish indexing.');
        } else if (cfStatus.state === 'ready' && !cfStatus.indexValid) {
          cfWarnings.push('chunk_fts index idx_chunk_fts_l8b is missing or invalid; run `gbrain repair chunk-fts --apply`.');
        } else if (cfStatus.state === 'ready' && cfStatus.sampledDrift === null) {
          cfWarnings.push('chunk_fts drift sampling did not complete; run `gbrain repair chunk-fts` to inspect.');
        } else if (cfStatus.state === 'ready' && (cfStatus.sampledDrift?.total ?? 0) > 0) {
          cfWarnings.push(`chunk_fts has ${cfStatus.sampledDrift!.total} drifted row(s) in the latest sample; run \`gbrain repair chunk-fts --apply\`.`);
        } else if (cfStatus.state === 'ready' && cfStatus.indexMode === 'gin_only') {
          cfWarnings.push(cfStatus.btreeGinInstalled
            ? 'chunk_fts uses gin_only index while btree_gin is installed; run `gbrain repair chunk-fts --apply` to upgrade idx_chunk_fts_l8b.'
            : 'chunk_fts uses gin_only fallback (btree_gin extension unavailable); install btree_gin then run `gbrain repair chunk-fts --apply` for composite source/type pruning.');
        }
      }
      return { cfStatus, cfError, cfWarnings, cfNote: cfWarnings.length ? ` chunk_fts: ${cfWarnings.join(' ')}` : '' };
    };
    const baseMeta = { timeout_ms: timeoutMs, canary_timeout_ms: KEYWORD_PLAN_CANARY_TIMEOUT_MS, docs: DOCS, negative_cache: negativeCache };
    const chunks = await probe.chunkEstimate();
    if (chunks < KEYWORD_PLAN_MIN_CHUNKS) {
      const { cfStatus, cfError, cfWarnings, cfNote } = await inspectCf();
      return {
        name,
        status: cfWarnings.length > 0 ? 'warn' : 'ok',
        message: `Skipped: fewer than ${KEYWORD_PLAN_MIN_CHUNKS} chunks by the planner's estimate; the keyword statements finish well inside ${knob}.${recorded}${cfNote}`,
        details: { ...baseMeta, ...(cfStatus?.tableExists ? { chunk_fts: cfStatus } : {}), ...(cfError ? { chunk_fts_error: cfError } : {}), outcome: cfWarnings.length > 0 ? 'chunk_fts_degraded' : 'skipped', reason: 'small_brain' },
      };
    }
    const canary = await probe.canary();
    if (!canary) {
      const { cfStatus, cfError, cfWarnings, cfNote } = await inspectCf();
      return { name, status: cfWarnings.length > 0 ? 'warn' : 'ok', message: `Skipped: the planner has no statistics for content_chunks.search_vector yet (autovacuum's analyze collects them; to do it now, run ANALYZE content_chunks(search_vector) on the brain host while no vacuum is running on the table: an ANALYZE that waits on an autovacuum cancels it); the keyword bound is ${knob}.${recorded}${cfNote}`,
        details: { ...baseMeta, ...(cfStatus?.tableExists ? { chunk_fts: cfStatus } : {}), ...(cfError ? { chunk_fts_error: cfError } : {}), outcome: cfWarnings.length > 0 ? 'chunk_fts_degraded' : 'skipped', reason: 'no_statistics' } };
    }
    const percent = `${(canary.share * 100).toFixed(1)}%`;
    const scans = await probe.explain(canary.term);
    const count = await probe.count(canary.term, Math.min(KEYWORD_PLAN_CANARY_TIMEOUT_MS, timeoutMs));
    const { cfStatus, cfError, cfWarnings, cfNote } = await inspectCf();
    const details = { ...baseMeta, ...(cfStatus?.tableExists ? { chunk_fts: cfStatus } : {}), ...(cfError ? { chunk_fts_error: cfError } : {}), chunks_estimate: chunks, canary_term: canary.term, canary_share: canary.share, plan_scans: scans, count };
    const coverage = `One canary term is not workload coverage: other common terms, source scopes and OR fallbacks are not measured here. See ${DOCS}.`;
    const contention = chunks < KEYWORD_PLAN_CACHE_CONTENTION_MAX_CHUNKS;
    const cacheHint = contention ? ` On a brain under ${KEYWORD_PLAN_CACHE_CONTENTION_MAX_CHUNKS.toLocaleString('en-US')} chunks a slow keyword statement is more often waiting on disk reads than ranking matches: other statements can push the search data out of the database cache. On the brain host, list pg_stat_statements by shared_blks_read to see which statements read the most; see ${CACHE_DOCS}.` : '';
    if (count.outcome === 'timed_out') {
      return { name, status: 'warn', details: { ...details, outcome: 'canary_timed_out', cache_contention_suspected: contention },
        message: `Keyword search's commonest term "${canary.term}" (about ${percent} of chunks) did not finish a strict page count within ${count.ms} ms, so broad keyword queries on this brain are likely to hit ${knob} and fail open to the vector arm (keyword_arm_failed). `
          + `A timed-out count is never "no matches". Raising the knob (gbrain config set ${KEYWORD_STATEMENT_TIMEOUT_KEY} <ms>, then restart the serving process) buys time, not a cheaper statement: ranking cost grows with the number of matching chunks (#6495); narrow queries to one source (gbrain search --source-id <id>, MCP source_id).${cacheHint} Plan: ${scans.join(', ') || 'unavailable'}. ${coverage}${recorded}` };
    }
    if (count.ms > timeoutMs / 2) {
      return { name, status: 'warn', details: { ...details, outcome: 'canary_slow', cache_contention_suspected: contention },
        message: `Keyword search's commonest term "${canary.term}" (about ${percent} of chunks) took ${count.ms} ms for a strict page count, more than half of ${knob}; a slightly broader query or a busier host will hit the bound and fail open to the vector arm (keyword_arm_failed). `
          + `A timed-out count is never "no matches". Raising the knob (gbrain config set ${KEYWORD_STATEMENT_TIMEOUT_KEY} <ms>, then restart the serving process) buys time, not a cheaper statement (#6495); narrow queries to one source (gbrain search --source-id <id>, MCP source_id).${cacheHint} Plan: ${scans.join(', ') || 'unavailable'}. ${coverage}${recorded}` };
    }
    return { name, status: cfWarnings.length > 0 ? 'warn' : 'ok', details: { ...details, outcome: cfWarnings.length > 0 ? 'chunk_fts_degraded' : 'ok' },
      message: `Keyword search's commonest term "${canary.term}" (about ${percent} of chunks) counted ${count.pages} page(s) in ${count.ms} ms, inside half of ${knob}. Plan: ${scans.join(', ') || 'unavailable'}. ${coverage}${recorded}${cfNote}` };
  } catch (error) {
    return { name, status: 'warn', message: `Keyword plan could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { health: 'unknown', docs: DOCS } };
  }
}
