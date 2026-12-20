/**
 * GST-7032 / OREGON-281393 (COO 260531322185945088 + COO 260532349391966208):
 * Bounded, privacy-safe aggregate keyword-path & per-outcome arm attribution telemetry.
 *
 * 100% synthetic test matrix verifying:
 *  1. Closed-enum chunk_fts routing-reason normalization & prototype/leak guards.
 *  2. Strict separation between pre-SQL attempted-path registration and post-SQL
 *     terminal-outcome recording (ok, 57014 timeout, skipped_after_timeout, probe_timeout, error).
 *  3. Mandatory paired identical-marginals / swapped-outcome test (Workload A vs Workload B)
 *     proving outcome_causes distinguishes legacy-vs-chunk_fts outcome swaps unambiguously.
 *  4. Vector fallback progressions (index_walk_to_pool, scope_scan_to_pool, pool_to_exact,
 *     index_walk_to_exact, scope_scan_to_exact) distinguishing recovered vs partial_degraded vs failed.
 *  5. Both-arm failures (partial_degraded & failed), unrelated errors (db_access, title_only,
 *     non-timeout error, other), and client validation exclusions.
 *  6. Non-Postgres (PGLite) clean semantics: zero misleading Postgres legacy counts,
 *     kw_path='unknown' when keyword contributes without Postgres routing, 'not_attempted' otherwise.
 *  7. Double-counting parity guard, read-only engine skip, result-list byte-for-byte parity,
 *     and bounded cardinality / overhead check.
 *  8. 10-search synthetic acceptance scenario proving aggregate readSearchStats().outcomes alone
 *     unambiguously identifies exact counts per degraded execution path and prioritizes fixes.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { createReadOnlyEngine } from '../../src/core/read-only-engine.ts';
import { KeywordSkippedAfterTimeoutError } from '../../src/core/postgres-engine/keyword-timeout-cache.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { runSearch } from '../../src/commands/search.ts';
import { buildValueCard } from '../../src/core/value/card.ts';
import { searchIndexWalk, searchVectorPool } from '../../src/core/search/vector-pool.ts';
import { searchAliasRequired } from '../../src/core/search/alias-fanout.ts';
import { fetchTemporalDateRescue, parseQueryCalendarDate } from '../../src/core/search/temporal-date-boost.ts';
import { structuralExactLookup } from '../../src/core/search/exact-lookup.ts';
import { buildChunkFtsKeywordQuery } from '../../src/core/search/chunk-fts-statement.ts';
import { buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { HybridRequest } from '../../src/core/search/hybrid/request.ts';
import {
  SEARCH_OUTCOME_TELEMETRY_MODE,
  SEARCH_STATS_METRIC_GLOSSARY,
  _resetTelemetryWriterForTest,
  getTelemetryWriter,
  readSearchStats,
} from '../../src/core/search/telemetry.ts';
import {
  addSearchOutcomeTelemetryRow,
  createSearchOutcomeStatsAccumulator,
  encodeSearchOutcomeTelemetryRows,
  finalizeSearchOutcomeStats,
  normalizeKeywordRoutingReason,
  recordKeywordExecutionOutcome,
  recordSearchArmStatus,
  recordSearchOutcomeRetrievalMeta,
  registerKeywordExecutionAttempt,
  runIsolatedSearchOutcome,
  trackPostgresKeywordExecution,
  trackSearchArm,
  withoutSearchOutcomeTracking,
  withSearchOutcome,
  withSearchOutcomeObserver,
  type KeywordRoutingReason,
  type SearchOutcomeRecord,
} from '../../src/core/search/outcome-telemetry.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';

function pg57014(msg = 'canceling statement due to statement timeout'): Error & { code: string } {
  return Object.assign(new Error(msg), { code: '57014' });
}

function dbAccessErr(msg = 'connect ECONNREFUSED 127.0.0.1:5432'): Error & { code: string } {
  return Object.assign(new Error(msg), { code: 'ECONNREFUSED' });
}

function makeCtx(engine: PGLiteEngine | null) {
  return {
    engine: engine as never,
    config: { engine: 'pglite' as const, embedding_disabled: true },
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    dryRun: false,
    remote: true,
    sourceId: 'default',
  };
}

async function captureStdout(fn: () => Promise<void>): Promise<string> {
  const lines: string[] = [];
  const orig = console.log;
  console.log = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  try {
    await fn();
  } finally {
    console.log = orig;
  }
  return lines.join('\n');
}

describe('normalizeKeywordRoutingReason & parser closed-enum guards', () => {
  test('normalizes every chunk-fts-readiness reason into the closed enum and maps unknown/raw strings to other', () => {
    const cases: Array<[string | null | undefined, KeywordRoutingReason]> = [
      ['ready', 'ready'],
      ['disabled_by_file_config', 'disabled_by_file_config'],
      ['disabled_by_config', 'disabled_by_db_config'],
      ['disabled_by_db_config', 'disabled_by_db_config'],
      ['state_pending', 'state_not_ready'],
      ['state_building', 'state_not_ready'],
      ['state_indexing', 'state_not_ready'],
      ['state_not_ready', 'state_not_ready'],
      ['table_missing', 'table_missing'],
      ['index_invalid', 'index_invalid'],
      ['index_not_composite', 'index_not_composite'],
      ['projection_empty', 'empty_projection'],
      ['empty_projection', 'empty_projection'],
      ['rls_unreadable', 'rls_unreadable'],
      ['source_rls_mismatch', 'source_rls_mismatch'],
      ['privilege_denied', 'privilege_denied'],
      ['permission_denied', 'privilege_denied'],
      ['probe_timeout', 'probe_timeout'],
      ['probe_failed', 'probe_error'],
      ['probe_empty', 'probe_error'],
      ['probe_error', 'probe_error'],
      ['not_postgres', 'other'],
      ['SECRET_CANARY_REASON_999', 'other'],
      ['', 'other'],
      [null, 'other'],
      [undefined, 'other'],
    ];
    for (const [raw, expected] of cases) {
      expect(normalizeKeywordRoutingReason(raw)).toBe(expected);
    }
  });

  test('addSearchOutcomeTelemetryRow strictly validates closed enums and blocks prototype pollution and raw leaks', () => {
    const acc = createSearchOutcomeStatsAccumulator();
    addSearchOutcomeTelemetryRow(acc, 'keyword_path:__proto__:ready', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_path:chunk_fts:__proto__', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_path:chunk_fts:constructor', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_path:chunk_fts:raw_secret_leak', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_path:chunk_fts:ready:extra', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_outcome:__proto__:timeout', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_outcome:legacy:toString', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_outcome:legacy:ok:extra', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:normal:keyword_only:legacy:none:57014', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:partial_degraded:keyword_only:legacy:none', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:partial_degraded:keyword_only:SECRET:none:57014', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:partial_degraded:keyword_only:legacy:bad_fb:57014', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:partial_degraded:keyword_only:legacy:none:bad_err', 5, 0);

    addSearchOutcomeTelemetryRow(acc, 'keyword_path:chunk_fts:ready', 3, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_path:legacy:state_not_ready', 2, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_outcome:chunk_fts:ok', 3, 0);
    addSearchOutcomeTelemetryRow(acc, 'keyword_outcome:legacy:timeout', 2, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:partial_degraded:keyword_only:legacy:none:57014', 2, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:partial_degraded:keyword_only:legacy:none:57014', 1, 0);
    addSearchOutcomeTelemetryRow(acc, 'outcome_cause:recovered:vector_only:not_attempted:index_walk_to_pool:57014', 5, 0);

    const stats = finalizeSearchOutcomeStats(acc);
    expect(stats.keyword_paths).toEqual({
      chunk_fts: { ready: 3 },
      legacy: { state_not_ready: 2 },
    });
    expect(stats.keyword_outcomes).toEqual({
      chunk_fts: { ok: 3 },
      legacy: { timeout: 2 },
    });
    expect(stats.outcome_causes).toEqual([
      {
        outcome: 'recovered',
        contributor: 'vector_only',
        kw_path: 'not_attempted',
        vector_fb: 'index_walk_to_pool',
        error_class: '57014',
        count: 5,
      },
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'legacy',
        vector_fb: 'none',
        error_class: '57014',
        count: 3,
      },
    ]);
  });
});

describe('pre-SQL attempted-path registration vs post-SQL terminal-outcome recording', () => {
  test('attributes chunk_fts and legacy ok, 57014 timeout, skipped_after_timeout, and probe_timeout distinctly', async () => {
    const records: SearchOutcomeRecord[] = [];
    const ctx = makeCtx(null);

    await withSearchOutcomeObserver(r => records.push(r), async () => {
      // 1. chunk_fts ok
      await withSearchOutcome('search', ctx, { query: 'q1' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              return [{ page_id: 1 }];
            },
          ),
        );
        return { results: [{ page_id: 1 }] };
      });

      // 2. chunk_fts 57014 timeout inside SQL (path registered BEFORE throw)
      await withSearchOutcome('search', ctx, { query: 'q2' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              throw pg57014();
            },
          ),
        ).catch(() => []);
        return { results: [] };
      });

      // 3. legacy 57014 across explicit routing reasons
      for (const rawReason of ['state_pending', 'disabled_by_config', 'projection_empty', 'source_rls_mismatch']) {
        await withSearchOutcome('search', ctx, { query: 'q3' }, async () => {
          await trackSearchArm('keyword', () =>
            trackPostgresKeywordExecution(
              () => ({ active: false, reason: rawReason }),
              async () => {
                registerKeywordExecutionAttempt('legacy', rawReason);
                throw pg57014();
              },
            ),
          ).catch(() => []);
          return { results: [] };
        });
      }

      // 4. Negative-cache skip (SQL never runs; peekFallback supplies path & reason)
      await withSearchOutcome('search', ctx, { query: 'q4' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: false, reason: 'state_building' }),
            async () => {
              throw new KeywordSkippedAfterTimeoutError(300);
            },
          ),
        ).catch(() => []);
        return { results: [] };
      });

      // 5. Probe timeout before attempted-path registration runs
      await withSearchOutcome('search', ctx, { query: 'q5' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => undefined,
            async () => {
              throw pg57014('chunk_fts routing deadline exceeded');
            },
          ),
        ).catch(() => []);
        return { results: [] };
      });

      // 6. Severity precedence across multiple keyword calls in one request (timeout beats ok, count stays 1)
      await withSearchOutcome('search', ctx, { query: 'q6' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: false, reason: 'state_pending' }),
            async () => {
              registerKeywordExecutionAttempt('legacy', 'state_pending');
              throw pg57014();
            },
          ),
        ).catch(() => []);
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              return [{ page_id: 2 }];
            },
          ),
        );
        return { results: [{ page_id: 2 }] };
      });
    });

    expect(records).toHaveLength(9);

    expect(records[0]!.outcome).toBe('normal');
    expect(records[0]!.keyword_path).toBe('chunk_fts');
    expect(records[0]!.keyword_routing_reason).toBe('ready');
    expect(records[0]!.keyword_outcome).toBe('ok');
    expect(records[0]!.outcome_cause).toBeUndefined();
    expect(encodeSearchOutcomeTelemetryRows(records[0]!).map(r => r.intent)).toContain('keyword_path:chunk_fts:ready');
    expect(encodeSearchOutcomeTelemetryRows(records[0]!).map(r => r.intent)).toContain('keyword_outcome:chunk_fts:ok');
    expect(encodeSearchOutcomeTelemetryRows(records[0]!).some(r => r.intent.startsWith('outcome_cause:'))).toBe(false);

    expect(records[1]!.outcome).toBe('partial_degraded');
    expect(records[1]!.keyword_path).toBe('chunk_fts');
    expect(records[1]!.keyword_routing_reason).toBe('ready');
    expect(records[1]!.keyword_outcome).toBe('timeout');
    expect(records[1]!.outcome_cause).toEqual({
      contributor: 'keyword_only',
      kw_path: 'chunk_fts',
      vector_fb: 'none',
      error_class: '57014',
    });

    expect(records[2]!.keyword_routing_reason).toBe('state_not_ready');
    expect(records[3]!.keyword_routing_reason).toBe('disabled_by_db_config');
    expect(records[4]!.keyword_routing_reason).toBe('empty_projection');
    expect(records[5]!.keyword_routing_reason).toBe('source_rls_mismatch');
    for (const r of records.slice(2, 6)) {
      expect(r.keyword_path).toBe('legacy');
      expect(r.keyword_outcome).toBe('timeout');
      expect(r.outcome_cause).toEqual({
        contributor: 'keyword_only',
        kw_path: 'legacy',
        vector_fb: 'none',
        error_class: '57014',
      });
    }

    expect(records[6]!.keyword_path).toBe('legacy');
    expect(records[6]!.keyword_routing_reason).toBe('state_not_ready');
    expect(records[6]!.keyword_outcome).toBe('skipped_after_timeout');
    expect(records[6]!.outcome_cause).toEqual({
      contributor: 'keyword_only',
      kw_path: 'legacy',
      vector_fb: 'none',
      error_class: 'skipped_after_timeout',
    });

    expect(records[7]!.keyword_path).toBe('legacy');
    expect(records[7]!.keyword_routing_reason).toBe('probe_timeout');
    expect(records[7]!.keyword_outcome).toBe('timeout');

    expect(records[8]!.keyword_path).toBe('legacy');
    expect(records[8]!.keyword_routing_reason).toBe('state_not_ready');
    expect(records[8]!.keyword_outcome).toBe('timeout');
    const encoded6 = encodeSearchOutcomeTelemetryRows(records[8]!);
    expect(encoded6.filter(r => r.intent.startsWith('keyword_path:'))).toHaveLength(1);
    expect(encoded6.filter(r => r.intent.startsWith('keyword_outcome:'))).toHaveLength(1);
    expect(encoded6.filter(r => r.intent.startsWith('outcome_cause:'))).toHaveLength(1);
  });
});

describe('vector fallback progression, both-arm failures, and unrelated errors', () => {
  test('distinguishes index_walk_to_pool, scope_scan_to_pool, pool_to_exact, index_walk_to_exact, and scope_scan_to_exact across recovered/partial_degraded/failed', async () => {
    const records: SearchOutcomeRecord[] = [];
    const ctx = makeCtx(null);

    await withSearchOutcomeObserver(r => records.push(r), async () => {
      // 1. index_walk 57014 -> clean pool => recovered (NEVER partial_degraded or failed)
      await withSearchOutcome('search', ctx, { query: 'v1' }, async () => {
        await trackSearchArm('vector', async () => {
          const walked = await searchIndexWalk(
            { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          expect(walked).toBeNull();
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async () => ({ rows: Array.from({ length: 5 }, (_, i) => ({ page_id: i + 1 })), candidatePool: 100 }),
            async () => false,
            undefined,
            false,
          );
        });
        return { results: Array.from({ length: 5 }, (_, i) => ({ page_id: i + 1 })) };
      });

      // 2. index_walk 57014 -> pool 57014 => partial_degraded
      await withSearchOutcome('search', ctx, { query: 'v2' }, async () => {
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async () => { throw pg57014(); },
            async () => false,
            undefined,
            false,
          );
        });
        return { results: [] };
      });

      // 3. scope_scan 57014 -> clean pool => recovered
      await withSearchOutcome('search', ctx, { query: 'v3' }, async () => {
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { scopeScanSql: 'SELECT 2', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async () => ({ rows: Array.from({ length: 5 }, (_, i) => ({ page_id: i + 1 })), candidatePool: 100 }),
            async () => false,
            undefined,
            false,
          );
        });
        return { results: [{ page_id: 1 }] };
      });

      // 4. pool -> exact (hnswOrdered short pool, exact 57014) => partial_degraded pool_to_exact
      await withSearchOutcome('search', ctx, { query: 'v4' }, async () => {
        await trackSearchArm('vector', async () =>
          searchVectorPool(
            5, 100, true, true, 'postgres',
            async (attempt) => {
              if (attempt.exact) throw pg57014();
              return { rows: [{ page_id: 1 }], candidatePool: 10 };
            },
            async () => true,
            undefined,
            true,
          ),
        );
        return { results: [{ page_id: 1 }] };
      });

      // 5. index_walk 57014 -> pool short -> exact succeeds => recovered index_walk_to_exact
      await withSearchOutcome('search', ctx, { query: 'v5' }, async () => {
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async (attempt) => {
              if (attempt.exact) {
                return { rows: Array.from({ length: 5 }, (_, i) => ({ page_id: i + 1 })), candidatePool: 5, exhausted: true };
              }
              return { rows: [{ page_id: 1 }], candidatePool: 10 };
            },
            async () => true,
            undefined,
            true,
          );
        });
        return { results: Array.from({ length: 5 }, (_, i) => ({ page_id: i + 1 })) };
      });

      // 6. scope_scan short (no 57014) -> pool short -> exact underfills candidate_budget => partial_degraded scope_scan_to_exact
      await withSearchOutcome('search', ctx, { query: 'v6' }, async () => {
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { scopeScanSql: 'SELECT 2', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => ({ rows: [{ page_id: 1 }], candidatePool: 100 }),
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async (attempt) => {
              if (attempt.exact) return { rows: [{ page_id: 1 }], candidatePool: 1, exhausted: false };
              return { rows: [{ page_id: 1 }], candidatePool: 10 };
            },
            async () => true,
            undefined,
            true,
          );
        });
        return { results: [{ page_id: 1 }] };
      });

      // 7. pool -> exact throws db_access => failed pool_to_exact db_access
      await expect(withSearchOutcome('search', ctx, { query: 'v7' }, async () => {
        await trackSearchArm('vector', async () =>
          searchVectorPool(
            5, 100, true, true, 'postgres',
            async (attempt) => {
              if (attempt.exact) throw dbAccessErr();
              return { rows: [{ page_id: 1 }], candidatePool: 10 };
            },
            async () => true,
            undefined,
            true,
          ),
        );
        return { results: [] };
      })).rejects.toThrow('ECONNREFUSED');
    });

    expect(records).toHaveLength(7);
    expect(records[0]!.outcome).toBe('recovered');
    expect(records[0]!.outcome_cause).toEqual({
      contributor: 'vector_only', kw_path: 'not_attempted', vector_fb: 'index_walk_to_pool', error_class: '57014',
    });
    expect(records[1]!.outcome).toBe('partial_degraded');
    expect(records[1]!.outcome_cause).toEqual({
      contributor: 'vector_only', kw_path: 'not_attempted', vector_fb: 'index_walk_to_pool', error_class: '57014',
    });
    expect(records[2]!.outcome).toBe('recovered');
    expect(records[2]!.outcome_cause).toEqual({
      contributor: 'vector_only', kw_path: 'not_attempted', vector_fb: 'scope_scan_to_pool', error_class: '57014',
    });
    expect(records[3]!.outcome).toBe('partial_degraded');
    expect(records[3]!.outcome_cause).toEqual({
      contributor: 'vector_only', kw_path: 'not_attempted', vector_fb: 'pool_to_exact', error_class: '57014',
    });
    expect(records[4]!.outcome).toBe('recovered');
    expect(records[4]!.outcome_cause).toEqual({
      contributor: 'vector_only', kw_path: 'not_attempted', vector_fb: 'index_walk_to_exact', error_class: '57014',
    });
    expect(records[5]!.outcome).toBe('partial_degraded');
    expect(records[5]!.outcome_cause).toEqual({
      contributor: 'vector_only', kw_path: 'not_attempted', vector_fb: 'scope_scan_to_exact', error_class: 'candidate_budget',
    });
    expect(records[6]!.outcome).toBe('failed');
    expect(records[6]!.outcome_cause).toEqual({
      contributor: 'vector_only', kw_path: 'not_attempted', vector_fb: 'pool_to_exact', error_class: 'db_access',
    });
  });

  test('attributes both_arms partial_degraded/failed, title_only, db_access, non-timeout error, and other accurately', async () => {
    const records: SearchOutcomeRecord[] = [];
    const ctx = makeCtx(null);

    await withSearchOutcomeObserver(r => records.push(r), async () => {
      // 1. Both arms degraded (legacy keyword 57014 + vector index_walk_to_pool 57014)
      await withSearchOutcome('search', ctx, { query: 'b1' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: false, reason: 'state_pending' }),
            async () => {
              registerKeywordExecutionAttempt('legacy', 'state_pending');
              throw pg57014();
            },
          ),
        ).catch(() => []);
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async () => { throw pg57014(); },
            async () => false,
            undefined,
            false,
          );
        });
        return { results: [] };
      });

      // 2. Dual-arm hard failure (chunk_fts 57014 + vector pool 57014 rethrown)
      await expect(withSearchOutcome('search', ctx, { query: 'b2' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              throw pg57014();
            },
          ),
        ).catch(() => []);
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async () => { throw pg57014(); },
            async () => false,
            undefined,
            false,
          );
        });
        throw pg57014();
      })).rejects.toThrow('statement timeout');

      // 3. title_only non-timeout error (keyword ran ok on chunk_fts -> kw_path MUST be not_attempted)
      await withSearchOutcome('search', ctx, { query: 't1' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              return [{ page_id: 1 }];
            },
          ),
        );
        await trackSearchArm('title', async () => {
          throw new Error('synthetic title index fault');
        }).catch(() => []);
        return { results: [{ page_id: 1 }] };
      });

      // 4. db_access failure before any arm runs -> contributor='other', kw_path='not_attempted'
      await expect(withSearchOutcome('search', ctx, { query: 'd1' }, async () => {
        throw dbAccessErr();
      })).rejects.toThrow('ECONNREFUSED');

      // 5. Non-arm runtime degraded stage (rerank_failed) -> contributor='other'
      await withSearchOutcome('search', ctx, { query: 'o1' }, async () => {
        recordSearchOutcomeRetrievalMeta({ degraded: [{ stage: 'rerank_failed', reason: 'provider_error' }] });
        return { results: [{ page_id: 1 }] };
      });
    });

    expect(records).toHaveLength(5);
    expect(records[0]!.outcome).toBe('partial_degraded');
    expect(records[0]!.outcome_cause).toEqual({
      contributor: 'both_arms', kw_path: 'legacy', vector_fb: 'index_walk_to_pool', error_class: '57014',
    });
    expect(records[1]!.outcome).toBe('failed');
    expect(records[1]!.outcome_cause).toEqual({
      contributor: 'both_arms', kw_path: 'chunk_fts', vector_fb: 'index_walk_to_pool', error_class: '57014',
    });
    expect(records[2]!.outcome).toBe('partial_degraded');
    expect(records[2]!.outcome_cause).toEqual({
      contributor: 'title_only', kw_path: 'not_attempted', vector_fb: 'none', error_class: 'error',
    });
    expect(records[3]!.outcome).toBe('failed');
    expect(records[3]!.outcome_cause).toEqual({
      contributor: 'other', kw_path: 'not_attempted', vector_fb: 'none', error_class: 'db_access',
    });
    expect(records[4]!.outcome).toBe('partial_degraded');
    expect(records[4]!.outcome_cause).toEqual({
      contributor: 'other', kw_path: 'not_attempted', vector_fb: 'none', error_class: 'error',
    });
  });
});

describe('PGLite end-to-end: paired swap, 10-search acceptance, read-only skip, parity, and privacy', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('embedding_disabled', 'true');
    const slug = 'concepts/synthetic-beacon-telemetry';
    const chunkText = 'Synthetic beacon attribution telemetry verifies bounded counters without leaking PRIVATE_CANARY_BEACON_777.';
    await engine.putPage(slug, {
      title: 'Synthetic Beacon Telemetry',
      type: 'concept',
      compiled_truth: chunkText,
      timeline: '',
      content_hash: 'synthetic-beacon-hash-1',
    });
    await installFixtureChunks(engine, slug, [
      { chunk_index: 0, chunk_text: chunkText, chunk_source: 'compiled_truth' },
    ]);
  });

  beforeEach(async () => {
    _resetTelemetryWriterForTest();
    await engine.executeRaw('DELETE FROM search_telemetry');
    await engine.setConfig('search.mcp_keyword_only', 'false');
  });

  afterAll(async () => {
    _resetTelemetryWriterForTest();
    await engine.disconnect();
  });

  test('MANDATORY PAIRED SWAP TEST (COO 260532349391966208): Workload A vs Workload B have identical marginals while outcome_causes distinguishes them unambiguously', async () => {
    const ctx = makeCtx(engine);

    const runWorkload = async (
      legacyOutcome: 'partial_degraded' | 'recovered',
      chunkFtsOutcome: 'partial_degraded' | 'recovered',
    ) => {
      _resetTelemetryWriterForTest();
      await engine.executeRaw('DELETE FROM search_telemetry');

      // Request 1: legacy keyword path encounters a 57014 timeout
      await withSearchOutcome('search', ctx, { query: 'SECRET_SWAP_CANARY_A' }, async () => {
        registerKeywordExecutionAttempt('legacy', 'state_pending');
        recordKeywordExecutionOutcome('timeout', { errorClass: '57014' });
        recordSearchArmStatus('keyword', legacyOutcome === 'recovered' ? 'recovered_timeout' : 'timeout');
        return { results: legacyOutcome === 'recovered' ? [{ page_id: 1 }] : [] };
      });

      // Request 2: chunk_fts keyword path encounters a 57014 timeout
      await withSearchOutcome('search', ctx, { query: 'SECRET_SWAP_CANARY_B' }, async () => {
        registerKeywordExecutionAttempt('chunk_fts', 'ready');
        recordKeywordExecutionOutcome('timeout', { errorClass: '57014' });
        recordSearchArmStatus('keyword', chunkFtsOutcome === 'recovered' ? 'recovered_timeout' : 'timeout');
        return { results: chunkFtsOutcome === 'recovered' ? [{ page_id: 2 }] : [] };
      });

      await getTelemetryWriter(engine).flush();
      const dbRows = await engine.executeRaw<Record<string, unknown>>(
        'SELECT * FROM search_telemetry WHERE mode = $1',
        [SEARCH_OUTCOME_TELEMETRY_MODE],
      );
      const stats = await readSearchStats(engine, { days: 7 });
      return { stats, dbRows };
    };

    const workloadA = await runWorkload('partial_degraded', 'recovered');
    const workloadB = await runWorkload('recovered', 'partial_degraded');

    expect(workloadA.stats.outcomes.total_requests).toBe(2);
    expect(workloadB.stats.outcomes.total_requests).toBe(2);
    expect(workloadA.stats.outcomes.by_outcome).toEqual(workloadB.stats.outcomes.by_outcome);
    expect(workloadA.stats.outcomes.arm_statuses).toEqual(workloadB.stats.outcomes.arm_statuses);
    expect(workloadA.stats.outcomes.keyword_outcomes).toEqual(workloadB.stats.outcomes.keyword_outcomes);
    expect(workloadA.stats.outcomes.keyword_paths).toEqual(workloadB.stats.outcomes.keyword_paths);
    expect(workloadA.stats.outcomes.by_outcome).toEqual({
      normal: 0,
      recovered: 1,
      partial_degraded: 1,
      empty_legitimate: 0,
      failed: 0,
    });
    expect(workloadA.stats.outcomes.keyword_outcomes).toEqual({
      legacy: { timeout: 1 },
      chunk_fts: { timeout: 1 },
    });

    expect(workloadA.stats.outcomes.outcome_causes).toEqual([
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'legacy',
        vector_fb: 'none',
        error_class: '57014',
        count: 1,
      },
      {
        outcome: 'recovered',
        contributor: 'keyword_only',
        kw_path: 'chunk_fts',
        vector_fb: 'none',
        error_class: '57014',
        count: 1,
      },
    ]);
    expect(workloadB.stats.outcomes.outcome_causes).toEqual([
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'chunk_fts',
        vector_fb: 'none',
        error_class: '57014',
        count: 1,
      },
      {
        outcome: 'recovered',
        contributor: 'keyword_only',
        kw_path: 'legacy',
        vector_fb: 'none',
        error_class: '57014',
        count: 1,
      },
    ]);
    expect(workloadA.stats.outcomes.outcome_causes).not.toEqual(workloadB.stats.outcomes.outcome_causes);

    const serialized = JSON.stringify({ workloadA, workloadB });
    expect(serialized).not.toContain('SECRET_SWAP_CANARY_A');
    expect(serialized).not.toContain('SECRET_SWAP_CANARY_B');
    expect(serialized).not.toContain('PRIVATE_CANARY_BEACON_777');
  });

  test('PGLite non-Postgres searches never emit misleading Postgres legacy counts, use kw_path=unknown when keyword degrades, preserve exact existing counters, skip on read-only engine, and keep search results byte-for-byte identical', async () => {
    const baseOpts = { remote: true, sourceId: 'default', config: { engine: 'pglite' as const, embedding_disabled: true } };

    const trackedRows = await engine.searchKeyword('beacon', { limit: 10 });
    const untrackedRows = await withoutSearchOutcomeTracking(() => engine.searchKeyword('beacon', { limit: 10 }));
    expect(trackedRows).toEqual(untrackedRows);
    expect(trackedRows.length).toBe(1);

    await dispatchToolCall(engine, 'search', { query: 'beacon' }, baseOpts);
    await dispatchToolCall(engine, 'search', { query: 'beacon', match: 'keyword' }, baseOpts);
    await dispatchToolCall(engine, 'recall', { query: 'beacon' }, baseOpts);

    const kwSpy = spyOn(engine, 'searchKeyword').mockRejectedValueOnce(pg57014());
    try {
      await dispatchToolCall(engine, 'search', { query: 'beacon' }, baseOpts);
    } finally {
      kwSpy.mockRestore();
    }

    const roEngine = createReadOnlyEngine(engine, 'test-read-only-telemetry-skip');
    await dispatchToolCall(roEngine, 'search', { query: 'beacon' }, baseOpts);

    await getTelemetryWriter(engine).flush();
    const stats = await readSearchStats(engine, { days: 7 });

    expect(stats.outcomes.keyword_paths).toEqual({});
    expect(stats.outcomes.keyword_outcomes).toEqual({});
    expect(stats.outcomes.total_requests).toBe(4);
    expect(stats.outcomes.by_outcome.normal).toBe(3);
    expect(stats.outcomes.by_outcome.partial_degraded).toBe(1);
    expect(stats.outcomes.by_query_family.keyword_only?.total).toBe(1);
    expect(stats.outcomes.by_query_family.recall?.total).toBe(1);
    expect(stats.total_calls).toBe(2);
    expect(stats.mode_distribution[SEARCH_OUTCOME_TELEMETRY_MODE]).toBeUndefined();

    expect(stats.outcomes.outcome_causes).toEqual([
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'unknown',
        vector_fb: 'none',
        error_class: '57014',
        count: 1,
      },
    ]);

    const card = await buildValueCard(makeCtx(engine));
    const lookups = card.rows.find(r => r.id === 'lookups_served');
    expect(lookups?.value?.total).toBe(4);
  });

  test('ACCEPTANCE SCENARIO: 10 synthetic partial searches mixing legacy-keyword, chunk_fts, and vector-fallback timeouts unambiguously identify exact counts and top priority fix from aggregate readSearchStats().outcomes alone', async () => {
    const ctx = makeCtx(engine);

    for (let i = 0; i < 5; i++) {
      await withSearchOutcome('search', ctx, { query: 'legacy-' + i }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: false, reason: 'state_pending' }),
            async () => {
              registerKeywordExecutionAttempt('legacy', 'state_pending');
              throw pg57014();
            },
          ),
        ).catch(() => []);
        return { results: [] };
      });
    }

    for (let i = 0; i < 2; i++) {
      await withSearchOutcome('search', ctx, { query: 'cf-' + i }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              throw pg57014();
            },
          ),
        ).catch(() => []);
        return { results: [] };
      });
    }

    for (let i = 0; i < 3; i++) {
      await withSearchOutcome('search', ctx, { query: 'vec-deg-' + i }, async () => {
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async () => { throw pg57014(); },
            async () => false,
            undefined,
            false,
          );
        });
        return { results: [] };
      });
    }

    for (let i = 0; i < 2; i++) {
      await withSearchOutcome('search', ctx, { query: 'vec-rec-' + i }, async () => {
        await trackSearchArm('vector', async () => {
          await searchIndexWalk(
            { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
            5,
            async () => { throw pg57014(); },
          );
          return searchVectorPool(
            5, 100, true, true, 'postgres',
            async () => ({ rows: Array.from({ length: 5 }, (_, k) => ({ page_id: k + 1 })), candidatePool: 100 }),
            async () => false,
            undefined,
            false,
          );
        });
        return { results: Array.from({ length: 5 }, (_, k) => ({ page_id: k + 1 })) };
      });
    }

    await getTelemetryWriter(engine).flush();

    const stats = await readSearchStats(engine, { days: 7 });
    const o = stats.outcomes;
    expect(o.total_requests).toBe(12);
    expect(o.by_outcome.partial_degraded).toBe(10);
    expect(o.by_outcome.recovered).toBe(2);
    expect(o.by_outcome.failed).toBe(0);

    expect(o.keyword_paths).toEqual({
      legacy: { state_not_ready: 5 },
      chunk_fts: { ready: 2 },
    });
    expect(o.keyword_outcomes).toEqual({
      legacy: { timeout: 5 },
      chunk_fts: { timeout: 2 },
    });

    expect(o.outcome_causes).toEqual([
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'legacy',
        vector_fb: 'none',
        error_class: '57014',
        count: 5,
      },
      {
        outcome: 'partial_degraded',
        contributor: 'vector_only',
        kw_path: 'not_attempted',
        vector_fb: 'index_walk_to_pool',
        error_class: '57014',
        count: 3,
      },
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'chunk_fts',
        vector_fb: 'none',
        error_class: '57014',
        count: 2,
      },
      {
        outcome: 'recovered',
        contributor: 'vector_only',
        kw_path: 'not_attempted',
        vector_fb: 'index_walk_to_pool',
        error_class: '57014',
        count: 2,
      },
    ]);

    const rawRows = await engine.executeRaw<{ intent: string; count: number }>(
      'SELECT intent, count FROM search_telemetry WHERE mode = $1',
      [SEARCH_OUTCOME_TELEMETRY_MODE],
    );
    expect(rawRows.length).toBeLessThanOrEqual(30);

    expect(SEARCH_STATS_METRIC_GLOSSARY.keyword_paths).toBeDefined();
    expect(SEARCH_STATS_METRIC_GLOSSARY.keyword_outcomes).toBeDefined();
    expect(SEARCH_STATS_METRIC_GLOSSARY.outcome_causes).toBeDefined();

    const statsOpRes = await dispatchToolCall(engine, 'search_stats', { days: 7 }, { remote: true, transport: 'stdio', sourceId: 'default' });
    const statsJson = JSON.parse(statsOpRes.content[0]!.text);
    expect(statsJson.outcomes.outcome_causes).toEqual(o.outcome_causes);
    expect(statsJson._meta.metric_glossary.keyword_paths).toBeDefined();
    expect(statsJson._meta.metric_glossary.keyword_outcomes).toBeDefined();
    expect(statsJson._meta.metric_glossary.outcome_causes).toBeDefined();

    const cliHuman = await captureStdout(() => runSearch(engine, ['stats']));
    expect(cliHuman).toContain('keyword paths:');
    expect(cliHuman).toContain('outcome causes:');
    expect(cliHuman).toContain('partial_degraded/keyword_only/legacy/none/57014=5');
  });

  test('auxiliary searchKeyword probes (alias-fanout, temporal-date-boost, exact-lookup) never pollute parent keyword_path, keyword_outcome, or outcome_cause', async () => {
    const records: SearchOutcomeRecord[] = [];
    const fakeAuxEngine = {
      kind: 'postgres',
      resolveAliases: async () => [],
      getPage: async () => null,
      searchTitles: async () => [],
      searchKeyword: async () =>
        trackPostgresKeywordExecution(
          () => ({ active: false, reason: 'state_pending' }),
          async () => {
            registerKeywordExecutionAttempt('legacy', 'state_pending');
            throw pg57014('auxiliary probe timeout');
          },
        ),
    } as unknown as BrainEngine;

    await withSearchOutcomeObserver(r => records.push(r), async () => {
      // 1. Alias fan-out on a cache-hit search (zero primary SQL): must NOT emit keyword_path/keyword_outcome
      await withSearchOutcome('search', makeCtx(engine), { query: 'acme-example' }, async () => {
        await searchAliasRequired(fakeAuxEngine, 'Acme Corp', ['roadmap'], { limit: 5 }).catch(() => []);
        return { results: [{ page_id: 1 }] };
      });

      // 2. Alias fan-out timeout after a primary chunk_fts 'ok' arm: must NOT overwrite primary outcome
      await withSearchOutcome('search', makeCtx(engine), { query: 'acme-example roadmap' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              return [{ page_id: 1 }];
            },
          ),
        );
        await searchAliasRequired(fakeAuxEngine, 'Acme Corp', ['roadmap'], { limit: 5 }).catch(() => []);
        return { results: [{ page_id: 1 }] };
      });

      // 3. Temporal date-rescue keyword timeout during a vector_only degraded search: must NOT flip contributor or overwrite keyword_outcome
      const parsedDate = parseQueryCalendarDate('roadmap May 2023');
      expect(parsedDate).not.toBeNull();
      await withSearchOutcome('search', makeCtx(engine), { query: 'roadmap May 2023' }, async () => {
        await trackSearchArm('keyword', () =>
          trackPostgresKeywordExecution(
            () => ({ active: true, reason: 'ready' }),
            async () => {
              registerKeywordExecutionAttempt('chunk_fts', 'ready');
              return [{ page_id: 1 }];
            },
          ),
        );
        await trackSearchArm('vector', async () => { throw pg57014(); }).catch(() => []);
        const fakeReq = {
          engine: fakeAuxEngine,
          searchOpts: { limit: 10 },
          operators: null,
          limit: 10,
        } as unknown as HybridRequest;
        await fetchTemporalDateRescue(fakeReq, parsedDate);
        return { results: [{ page_id: 1 }] };
      });

      // 4. Exact-lookup identifier probe inside withSearchOutcome: must NOT leak keyword_path or keyword_outcome
      await withSearchOutcome('search', makeCtx(engine), { query: 'alice@acme-example.test' }, async () => {
        await structuralExactLookup(fakeAuxEngine, 'alice@acme-example.test', { sourceId: 'default' });
        return { results: [{ page_id: 1 }] };
      });
    });

    expect(records).toHaveLength(4);
    expect(records[0]!.outcome).toBe('normal');
    expect(records[0]!.keyword_path).toBeUndefined();
    expect(records[0]!.keyword_outcome).toBeUndefined();

    expect(records[1]!.outcome).toBe('normal');
    expect(records[1]!.keyword_path).toBe('chunk_fts');
    expect(records[1]!.keyword_routing_reason).toBe('ready');
    expect(records[1]!.keyword_outcome).toBe('ok');

    expect(records[2]!.outcome).toBe('partial_degraded');
    expect(records[2]!.keyword_path).toBe('chunk_fts');
    expect(records[2]!.keyword_outcome).toBe('ok');
    expect(records[2]!.outcome_cause).toEqual({
      contributor: 'vector_only',
      kw_path: 'not_attempted',
      vector_fb: 'none',
      error_class: '57014',
    });

    expect(records[3]!.outcome).toBe('normal');
    expect(records[3]!.keyword_path).toBeUndefined();
    expect(records[3]!.keyword_outcome).toBeUndefined();
  });

  test('runIsolatedSearchOutcome isolates unadopted children and adopts keyword_path, keyword_outcome, vector_fb, and error_class when adopted', async () => {
    const records: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => records.push(r), async () => {
      // Unadopted child must not leak attribution fields to parent
      await withSearchOutcome('search', makeCtx(engine), { query: 'parent-unadopted' }, async () => {
        await runIsolatedSearchOutcome(async () => {
          registerKeywordExecutionAttempt('legacy', 'state_pending');
          recordKeywordExecutionOutcome('timeout', { errorClass: '57014' });
          recordSearchArmStatus('keyword', 'timeout');
          return 'discarded';
        });
        return { results: [{ page_id: 1 }] };
      });

      // Adopted child must merge keyword_path, keyword_routing_reason, keyword_outcome, vector_fb, and error_class into parent
      await withSearchOutcome('search', makeCtx(engine), { query: 'parent-adopted' }, async () => {
        const iso = await runIsolatedSearchOutcome(async () => {
          registerKeywordExecutionAttempt('chunk_fts', 'ready');
          recordKeywordExecutionOutcome('timeout', { errorClass: '57014' });
          recordSearchArmStatus('keyword', 'timeout');
          await trackSearchArm('vector', async () => {
            await searchIndexWalk(
              { indexWalkSql: 'SELECT 1', innerLimit: 100, indexWalkOverfetch: 4 },
              5,
              async () => { throw pg57014(); },
            );
            return searchVectorPool(
              5, 100, true, true, 'postgres',
              async () => { throw pg57014(); },
              async () => false,
              undefined,
              false,
            );
          }).catch(() => []);
          return 'adopted';
        });
        iso.adopt();
        return { results: [{ page_id: 1 }] };
      });
    });

    expect(records).toHaveLength(2);
    expect(records[0]!.outcome).toBe('normal');
    expect(records[0]!.keyword_path).toBeUndefined();
    expect(records[0]!.keyword_outcome).toBeUndefined();
    expect(records[0]!.outcome_cause).toBeUndefined();

    expect(records[1]!.outcome).toBe('partial_degraded');
    expect(records[1]!.keyword_path).toBe('chunk_fts');
    expect(records[1]!.keyword_routing_reason).toBe('ready');
    expect(records[1]!.keyword_outcome).toBe('timeout');
    expect(records[1]!.outcome_cause).toEqual({
      contributor: 'both_arms',
      kw_path: 'chunk_fts',
      vector_fb: 'index_walk_to_pool',
      error_class: '57014',
    });
  });

  test('SQL builders report usesChunkFts=false for legacy-plan fallback branches even when chunk_fts is ready', () => {
    const cfCommon = {
      ftsLang: 'english',
      rankIdx: 0,
      keywordPhrase: false,
      sourceFactorCase: '1.0',
      detailLow: false,
      candidateCap: 500,
      innerLimitParam: '$2',
      limitParam: '$3',
      offsetParam: '$4',
      pushdown: { source: null, typeIdx: null, typesIdx: null },
      typeClause: '',
      typesClause: '',
      hasFrontmatterOrDateFilter: false,
      excludeSlugsClause: '',
      languageClause: '',
      symbolKindClause: '',
      afterDateClause: '',
      beforeDateClause: '',
      sourceClause: '',
      hardExcludeClause: '',
    };

    const plainCf = buildChunkFtsKeywordQuery({ ...cfCommon, indexMode: 'btree_gin' });
    expect(plainCf.usesChunkFts).toBe(true);
    expect(plainCf.rawQuery).toContain('FROM chunk_fts cf');

    const dateFilteredCf = buildChunkFtsKeywordQuery({
      ...cfCommon,
      indexMode: 'btree_gin',
      hasFrontmatterOrDateFilter: true,
      afterDateClause: "AND p.effective_date >= $5",
    });
    expect(dateFilteredCf.usesChunkFts).toBe(false);
    expect(dateFilteredCf.rawQuery).not.toContain('FROM chunk_fts cf');

    const ginTypeFilteredCf = buildChunkFtsKeywordQuery({
      ...cfCommon,
      indexMode: 'gin_only',
      typeClause: 'AND p.type = $5',
    });
    expect(ginTypeFilteredCf.usesChunkFts).toBe(false);
    expect(ginTypeFilteredCf.rawQuery).not.toContain('FROM chunk_fts cf');

    const readyDialect = { indexMode: 'btree_gin' as const };
    const plainPages = buildKeywordPagesStatement('beacon telemetry', {}, { limit: 10 }, readyDialect);
    expect(plainPages?.usesChunkFts).toBe(true);
    expect(plainPages?.sql).toContain('FROM chunk_fts cf');

    const datePages = buildKeywordPagesStatement('beacon telemetry', { afterDate: '2025-01-01' }, { limit: 10 }, readyDialect);
    expect(datePages?.usesChunkFts).toBe(false);
    expect(datePages?.sql).not.toContain('FROM chunk_fts cf');

    const fmPages = buildKeywordPagesStatement('beacon telemetry', { where: { status: ['active'] } }, { limit: 10 }, readyDialect);
    expect(fmPages?.usesChunkFts).toBe(false);
    expect(fmPages?.sql).not.toContain('FROM chunk_fts cf');

    const cjkPages = buildKeywordPagesStatement('東京検索テスト', {}, { limit: 10 }, readyDialect);
    expect(cjkPages?.usesChunkFts).toBe(false);
    expect(cjkPages?.sql).not.toContain('FROM chunk_fts cf');

    const handlePages = buildKeywordPagesStatement('alice-example', {}, { limit: 10 }, readyDialect);
    expect(handlePages?.usesChunkFts).toBe(false);
    expect(handlePages?.sql).not.toContain('FROM chunk_fts cf');
  });
});
