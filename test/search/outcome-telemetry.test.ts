/**
 * OREGON-281393 PR A — Privacy-safe per-request search-outcome telemetry.
 *
 * Pins:
 *  - All 5 independent outcome buckets (normal, recovered, partial_degraded,
 *    empty_legitimate, failed) preserving timeout recovery vs prevention.
 *  - All 5 query families (broad_unfiltered, broad_source_scoped,
 *    narrowed_filtered, keyword_only, recall).
 *  - Speculative 2s indexWalkSql / scopeScanSql 57014 timeout recovery tracking
 *    and per-arm attempt + status counters across searchIndexWalk / searchVectorPool.
 *  - End-to-end dispatchToolCall (search, query, recall, search_stats) on real
 *    PGLite with both remote=true (lean default + include_meta=true) and remote=false.
 *  - Zero-DDL search_telemetry rollup via SEARCH_OUTCOME_TELEMETRY_MODE,
 *    diverted out of StatsWindow.total_calls and excluded from Value Card lookups.
 *  - Strict privacy: zero raw query text, slugs, page content, or raw error
 *    messages in outcome records, _meta.retrieval.outcome, search_telemetry rows,
 *    or search_stats output.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { runSearch } from '../../src/commands/search.ts';
import { buildValueCard } from '../../src/core/value/card.ts';
import { searchIndexWalk, searchVectorPool } from '../../src/core/search/vector-pool.ts';
import {
  SEARCH_OUTCOME_TELEMETRY_MODE,
  _resetTelemetryWriterForTest,
  getTelemetryWriter,
  readSearchStats,
} from '../../src/core/search/telemetry.ts';
import { operations } from '../../src/core/operations.ts';
import { withRequestSignal } from '../../src/core/request-signal.ts';
import { __resetProjectionReadinessCacheForTests } from '../../src/core/search/projection-readiness.ts';
import {
  addSearchOutcomeTelemetryRow,
  classifyOutcomeErrorCode,
  classifyQueryFamily,
  classifySearchOutcome,
  createSearchOutcomeStatsAccumulator,
  finalizeSearchOutcomeStats,
  isRuntimeDegradedStage,
  recordVectorPoolUnderfilled,
  runIsolatedSearchOutcome,
  trackSearchArm,
  withoutSearchOutcomeTracking,
  withSearchOutcome,
  withSearchOutcomeObserver,
  type SearchOutcomeRecord,
} from '../../src/core/search/outcome-telemetry.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';

function pgTimeoutError(msg = 'canceling statement due to statement timeout'): Error & { code: string } {
  return Object.assign(new Error(msg), { code: '57014' });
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

describe('classifyQueryFamily', () => {
  test('classifies all 5 query families deterministically without inspecting query text', () => {
    expect(classifyQueryFamily('recall', { query: 'anything' })).toBe('recall');
    expect(classifyQueryFamily('search', { query: 'anything', match: 'keyword' })).toBe('keyword_only');
    expect(classifyQueryFamily('search', { query: 'anything' }, undefined, true)).toBe('keyword_only');
    expect(classifyQueryFamily('query', { query: 'anything', types: ['decision'] })).toBe('narrowed_filtered');
    expect(classifyQueryFamily('search', { query: 'anything', where: { status: 'open' } })).toBe('narrowed_filtered');
    expect(classifyQueryFamily('query', { query: 'anything', since: '2026-01-01' })).toBe('narrowed_filtered');
    expect(classifyQueryFamily('search', { query: 'anything', source_id: 'alpha' })).toBe('broad_source_scoped');
    expect(classifyQueryFamily('query', { query: 'anything', source_ids: ['alpha', 'beta'] })).toBe('broad_source_scoped');
    expect(classifyQueryFamily('search', { query: 'anything' }, { sourceId: 'alpha' })).toBe('broad_source_scoped');
    expect(classifyQueryFamily('search', { query: 'anything' })).toBe('broad_unfiltered');
    expect(classifyQueryFamily('search', { query: 'anything' }, { sourceIds: ['alpha', 'beta', 'gamma'] })).toBe('broad_unfiltered');
    expect(classifyQueryFamily('search', { query: 'anything' }, { sourceIds: ['alpha'] })).toBe('broad_source_scoped');
    expect(classifyQueryFamily('query', { query: 'anything', source_id: '__all__' })).toBe('broad_unfiltered');
  });
});

describe('classifySearchOutcome — 5 independent buckets', () => {
  const cleanArms = { vector: 'ok', keyword: 'ok', title: 'ok', relational: 'not_run' } as const;

  test('normal: non-empty clean result', () => {
    expect(classifySearchOutcome({
      hardError: false,
      resultsCount: 4,
      speculativeIndexWalkTimedOut: false,
      speculativeScopeScanTimedOut: false,
      vectorPoolUnderfilled: false,
      degraded: [],
      armStatuses: { ...cleanArms },
    })).toBe('normal');
  });

  test('recovered: non-empty full-quality result after speculative 2s indexWalkSql timeout', () => {
    expect(classifySearchOutcome({
      hardError: false,
      resultsCount: 5,
      speculativeIndexWalkTimedOut: true,
      speculativeScopeScanTimedOut: false,
      vectorPoolUnderfilled: false,
      degraded: [],
      armStatuses: { vector: 'recovered_timeout', keyword: 'ok', title: 'ok', relational: 'not_run' },
    })).toBe('recovered');
  });

  test('partial_degraded: arm timeout/failure or underfill — even when resultsCount === 0 (never empty_legitimate)', () => {
    expect(classifySearchOutcome({
      hardError: false,
      resultsCount: 0,
      speculativeIndexWalkTimedOut: false,
      speculativeScopeScanTimedOut: false,
      vectorPoolUnderfilled: false,
      degraded: [{ stage: 'keyword_arm_failed', reason: 'timeout' }],
      armStatuses: { vector: 'not_run', keyword: 'timeout', title: 'ok', relational: 'not_run' },
    })).toBe('partial_degraded');

    expect(classifySearchOutcome({
      hardError: false,
      resultsCount: 3,
      speculativeIndexWalkTimedOut: true,
      speculativeScopeScanTimedOut: false,
      vectorPoolUnderfilled: true,
      degraded: [{ stage: 'vector_candidates_incomplete', reason: 'timeout' }],
      armStatuses: { vector: 'timeout', keyword: 'ok', title: 'ok', relational: 'not_run' },
    })).toBe('partial_degraded');
  });

  test('empty_legitimate: zero matches with no runtime degradation (routine keyless config stages stay non-degraded)', () => {
    expect(classifySearchOutcome({
      hardError: false,
      resultsCount: 0,
      speculativeIndexWalkTimedOut: false,
      speculativeScopeScanTimedOut: false,
      vectorPoolUnderfilled: false,
      degraded: [
        { stage: 'embed_unavailable', reason: 'embedding_disabled' },
        { stage: 'reranker_skipped', reason: 'no_key' },
      ],
      armStatuses: { vector: 'not_run', keyword: 'ok', title: 'ok', relational: 'not_run' },
    })).toBe('empty_legitimate');
  });

  test('failed: hard error takes top precedence', () => {
    expect(classifySearchOutcome({
      hardError: true,
      resultsCount: 0,
      speculativeIndexWalkTimedOut: true,
      speculativeScopeScanTimedOut: false,
      vectorPoolUnderfilled: false,
      degraded: [],
      armStatuses: { vector: 'timeout', keyword: 'timeout', title: 'not_run', relational: 'not_run' },
    })).toBe('failed');
  });
});

describe('searchIndexWalk + searchVectorPool attempt and speculative-timeout tracking', () => {
  test('2s speculative indexWalkSql 57014 falling through to clean vector pool records recovered + exact attempts', async () => {
    const records: SearchOutcomeRecord[] = [];
    const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const dummyCtx = { engine: null as never, config: { engine: 'pglite' as const }, logger: noopLogger, dryRun: false, remote: true, sourceId: 'default' };
    await withSearchOutcomeObserver(r => records.push(r), async () => {
      await withSearchOutcome('search', dummyCtx, { query: 'alpha' }, async () => {
        const stmt = { indexWalkSql: 'SELECT 1', scopeScanSql: undefined, innerLimit: 250, indexWalkOverfetch: 4 };
        const walked = await searchIndexWalk(stmt, 10, async () => {
          throw pgTimeoutError();
        });
        expect(walked).toBeNull();
        const pooled = await searchVectorPool(
          10, 250, true, true, 'postgres',
          async () => ({
            rows: Array.from({ length: 10 }, (_, i) => ({ page_id: i + 1 })),
            candidatePool: 250,
          }),
          async () => false,
          undefined,
          false,
        );
        return pooled;
      });
    });

    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.outcome).toBe('recovered');
    expect(rec.speculative_index_walk_timed_out).toBe(true);
    expect(rec.speculative_scope_scan_timed_out).toBe(false);
    expect(rec.attempts.vector_index_walk).toBe(1);
    expect(rec.attempts.vector_pool).toBe(1);
    expect(rec.attempts.vector_exact).toBe(0);
    expect(rec.arm_statuses.vector).toBe('recovered_timeout');
  });

  test('speculative indexWalkSql + scopeScanSql + vectorPool 57014 deadline records partial_degraded with both flags', async () => {
    const records: SearchOutcomeRecord[] = [];
    const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const dummyCtx = { engine: null as never, config: { engine: 'pglite' as const }, logger: noopLogger, dryRun: false, remote: true, sourceId: 'default' };
    await withSearchOutcomeObserver(r => records.push(r), async () => {
      await withSearchOutcome('query', dummyCtx, { query: 'alpha', source_id: 'src-a' }, async () => {
        const stmt = { indexWalkSql: 'SELECT 1', scopeScanSql: 'SELECT 2', innerLimit: 250, indexWalkOverfetch: 4 };
        await searchIndexWalk(stmt, 10, async () => {
          throw pgTimeoutError();
        });
        const pooled = await searchVectorPool(
          10, 250, true, true, 'postgres',
          async () => { throw pgTimeoutError(); },
          async () => false,
          undefined,
          false,
        );
        return pooled;
      });
    });

    expect(records).toHaveLength(1);
    const rec = records[0]!;
    expect(rec.outcome).toBe('partial_degraded');
    expect(rec.query_family).toBe('broad_source_scoped');
    expect(rec.speculative_index_walk_timed_out).toBe(true);
    expect(rec.speculative_scope_scan_timed_out).toBe(true);
    expect(rec.attempts.vector_index_walk).toBe(1);
    expect(rec.attempts.vector_scope_scan).toBe(1);
    expect(rec.attempts.vector_pool).toBe(1);
    expect(rec.arm_statuses.vector).toBe('timeout');
  });
});

describe('end-to-end dispatchToolCall, zero-DDL search_telemetry rollup, value card exclusion, and privacy', () => {
  let engine: PGLiteEngine;

  beforeAll(async () => {
    engine = new PGLiteEngine();
    await engine.connect({});
    await engine.initSchema();
    await engine.setConfig('embedding_disabled', 'true');
    const slug = 'decisions/synthetic-aurora-plan';
    const chunkText = 'Synthetic Aurora architecture uses deterministic telemetry counters for PRIVATE_CANARY_DOC_CONTENT_54321.';
    await engine.putPage(slug, {
      title: 'Synthetic Aurora Plan',
      type: 'decision',
      compiled_truth: chunkText,
      timeline: '',
      content_hash: 'synthetic-aurora-hash-1',
    });
    await installFixtureChunks(engine, slug, [
      {
        chunk_index: 0,
        chunk_text: chunkText,
        chunk_source: 'compiled_truth',
      },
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

  test('normal, empty_legitimate, keyword_only, narrowed_filtered, recall, lean vs include_meta, and search_stats', async () => {
    const observed: SearchOutcomeRecord[] = [];
    const baseOpts = { remote: true, sourceId: 'default', config: { engine: 'pglite' as const, embedding_disabled: true } };

    await withSearchOutcomeObserver(r => observed.push(r), async () => {
      // 1. Normal broad search (lean remote omits outcome; include_meta exposes it)
      const leanRes = await dispatchToolCall(engine, 'search', { query: 'aurora' }, baseOpts);
      expect(leanRes.isError ?? false).toBe(false);
      expect((leanRes._meta?.retrieval as Record<string, unknown> | undefined)?.outcome).toBeUndefined();

      const fullRes = await dispatchToolCall(engine, 'search', { query: 'aurora', include_meta: true }, baseOpts);
      const outcomeMeta = (fullRes._meta?.retrieval as { outcome?: SearchOutcomeRecord } | undefined)?.outcome;
      expect(outcomeMeta?.outcome).toBe('normal');
      expect(outcomeMeta?.query_family).toBe('broad_source_scoped');
      expect(outcomeMeta?.attempts.keyword).toBeGreaterThanOrEqual(1);
      expect(outcomeMeta?.arm_statuses.keyword).toBe('ok');

      // 2. Legitimately empty search
      const emptyRes = await dispatchToolCall(engine, 'search', { query: 'nonexistent_xylophone_token', include_meta: true }, baseOpts);
      const emptyMeta = (emptyRes._meta?.retrieval as { outcome?: SearchOutcomeRecord } | undefined)?.outcome;
      expect(emptyMeta?.outcome).toBe('empty_legitimate');
      expect(emptyMeta?.results_count).toBe(0);

      // 3. Explicit keyword_only search
      const kwRes = await dispatchToolCall(engine, 'search', { query: 'aurora', match: 'keyword', include_meta: true }, baseOpts);
      const kwMeta = (kwRes._meta?.retrieval as { outcome?: SearchOutcomeRecord } | undefined)?.outcome;
      expect(kwMeta?.query_family).toBe('keyword_only');
      expect(kwMeta?.outcome).toBe('normal');

      // 4. Narrowed filtered query
      const qRes = await dispatchToolCall(engine, 'query', { query: 'aurora', types: ['decision'], include_meta: true }, baseOpts);
      const qMeta = (qRes._meta?.retrieval as { outcome?: SearchOutcomeRecord } | undefined)?.outcome;
      expect(qMeta?.query_family).toBe('narrowed_filtered');
      expect(qMeta?.outcome).toBe('normal');

      // 5. Recall (lean remote keeps _meta undefined on clean recall; include_meta gets outcome)
      const recallLean = await dispatchToolCall(engine, 'recall', { query: 'aurora' }, baseOpts);
      expect(recallLean._meta).toBeUndefined();
      const recallFull = await dispatchToolCall(engine, 'recall', { query: 'aurora', include_meta: true }, baseOpts);
      const recallOutcome = (recallFull._meta?.retrieval as { outcome?: SearchOutcomeRecord } | undefined)?.outcome;
      expect(recallOutcome?.query_family).toBe('recall');
      expect(recallOutcome?.outcome).toBe('normal');
    });

    expect(observed).toHaveLength(7);

    // Flush zero-DDL rollups into search_telemetry
    await getTelemetryWriter(engine).flush();

    const rawOutcomeRows = await engine.executeRaw<{ mode: string; intent: string; count: number }>(
      'SELECT mode, intent, count FROM search_telemetry WHERE mode = $1',
      [SEARCH_OUTCOME_TELEMETRY_MODE],
    );
    expect(rawOutcomeRows.length).toBeGreaterThan(0);

    const stats = await readSearchStats(engine, { days: 7 });
    // Outcome rows are diverted out of total_calls / mode_distribution
    expect(stats.mode_distribution[SEARCH_OUTCOME_TELEMETRY_MODE]).toBeUndefined();
    expect(stats.outcomes.total_requests).toBe(7);
    expect(stats.outcomes.by_outcome.normal).toBe(6);
    expect(stats.outcomes.by_outcome.empty_legitimate).toBe(1);
    expect(stats.outcomes.by_outcome.failed).toBe(0);
    expect(stats.outcomes.by_query_family.keyword_only?.total).toBe(1);
    expect(stats.outcomes.by_query_family.narrowed_filtered?.total).toBe(1);
    expect(stats.outcomes.by_query_family.recall?.total).toBe(2);
    expect(stats.outcomes.avg_latency_ms).not.toBeNull();

    // search_stats MCP op and CLI surface the outcomes section
    const statsOpRes = await dispatchToolCall(engine, 'search_stats', { days: 7 }, { remote: true, transport: 'stdio', sourceId: 'default' });
    const statsOpJson = JSON.parse(statsOpRes.content[0]!.text);
    expect(statsOpJson.outcomes.total_requests).toBe(7);
    expect(statsOpJson._meta.metric_glossary.outcomes).toBeDefined();

    const cliJson = JSON.parse(await captureStdout(() => runSearch(engine, ['stats', '--json'])));
    expect(cliJson.outcomes.total_requests).toBe(7);

    const cliHuman = await captureStdout(() => runSearch(engine, ['stats']));
    expect(cliHuman).toContain('Search outcomes:');
    expect(cliHuman).toContain('normal');

    // Value card lookupsRow MUST NOT double-count SEARCH_OUTCOME_TELEMETRY_MODE rows
    const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const card = await buildValueCard({ engine, config: { engine: 'pglite' as const }, logger: noopLogger, dryRun: false, remote: false, sourceId: 'default' });
    const lookups = card.rows.find(r => r.id === 'lookups_served');
    expect(lookups?.status).toBe('measured');
    // 4 hybrid searches (2 search + 1 empty + 1 query) + 1 keyword search + 2 keyless recalls = 7 lookups, NOT 14+
    expect(lookups?.value?.total).toBe(7);
  });

  test('hybrid and keyword_only statement timeouts record partial_degraded; non-timeout keyword_only cancellation records failed; strict privacy holds', async () => {
    const observed: SearchOutcomeRecord[] = [];
    const baseOpts = { remote: true, sourceId: 'default', config: { engine: 'pglite' as const, embedding_disabled: true } };
    const secretQuery = 'SECRET_CANARY_QUERY_TOKEN_98765';
    const secretErrMsg = 'canceling statement due to statement timeout on PRIVATE_ERR_CANARY_11111';
    const userCancelErr = Object.assign(new Error('canceling statement due to user request on PRIVATE_ERR_CANARY_11111'), { code: '57014' });

    let mode: 'statement_timeout' | 'user_cancel' = 'statement_timeout';
    const spy = spyOn(engine, 'searchKeyword').mockImplementation(async () => {
      throw mode === 'statement_timeout' ? pgTimeoutError(secretErrMsg) : userCancelErr;
    });
    try {
      await withSearchOutcomeObserver(r => observed.push(r), async () => {
        // Hybrid search: searchKeyword fails open -> partial_degraded (even with 0 results!)
        const hybridRes = await dispatchToolCall(engine, 'search', { query: secretQuery, include_meta: true }, baseOpts);
        expect(hybridRes.isError ?? false).toBe(false);
        const hybridOutcome = (hybridRes._meta?.retrieval as { outcome?: SearchOutcomeRecord } | undefined)?.outcome;
        expect(hybridOutcome?.outcome).toBe('partial_degraded');
        expect(hybridOutcome?.arm_statuses.keyword).toBe('timeout');
        expect(hybridOutcome?.hard_error).toBe(false);

        // keyword_only statement timeout (landed #12010): fails open -> partial_degraded with keyword_arm_failed
        await engine.setConfig('search.mcp_keyword_only', 'true');
        const kwTimeoutRes = await dispatchToolCall(engine, 'search', { query: secretQuery, include_meta: true }, baseOpts);
        expect(kwTimeoutRes.isError ?? false).toBe(false);

        // keyword_only non-timeout user cancellation (57014): rethrown -> isError: true, recorded as failed + 57014
        mode = 'user_cancel';
        const failedRes = await dispatchToolCall(engine, 'search', { query: secretQuery, include_meta: true }, baseOpts);
        expect(failedRes.isError).toBe(true);
      });
    } finally {
      spy.mockRestore();
    }

    expect(observed).toHaveLength(3);
    expect(observed[0]!.outcome).toBe('partial_degraded');
    expect(observed[1]!.outcome).toBe('partial_degraded');
    expect(observed[1]!.query_family).toBe('keyword_only');
    expect(observed[1]!.arm_statuses.keyword).toBe('timeout');
    expect(observed[1]!.degraded_stages).toContain('keyword_arm_failed');
    expect(observed[2]!.outcome).toBe('failed');
    expect(observed[2]!.query_family).toBe('keyword_only');
    expect(observed[2]!.hard_error).toBe(true);
    expect(observed[2]!.hard_error_code).toBe('57014');

    await getTelemetryWriter(engine).flush();
    const stats = await readSearchStats(engine, { days: 7 });
    expect(stats.outcomes.by_outcome.partial_degraded).toBe(2);
    expect(stats.outcomes.by_outcome.failed).toBe(1);
    expect(stats.outcomes.hard_errors_by_code['57014']).toBe(1);

    // STRICT PRIVACY CHECK: zero canary strings in records, telemetry DB rows, or search_stats output
    const dbRows = await engine.executeRaw<Record<string, unknown>>(
      'SELECT * FROM search_telemetry WHERE mode = $1',
      [SEARCH_OUTCOME_TELEMETRY_MODE],
    );
    const serialized = JSON.stringify({ observed, dbRows, stats });
    expect(serialized).not.toContain(secretQuery);
    expect(serialized).not.toContain('PRIVATE_ERR_CANARY_11111');
    expect(serialized).not.toContain('PRIVATE_CANARY_DOC_CONTENT_54321');
    expect(serialized).not.toContain('synthetic-aurora-plan');
  });

  test('client validation/paging/scope refusals do not pollute search outcome counts', async () => {
    const observed: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => observed.push(r), async () => {
      const badSource = await dispatchToolCall(engine, 'search', { query: 'aurora', source_id: 'INVALID SOURCE ID!!' }, {
        remote: true, sourceId: 'default',
      });
      expect(badSource.isError).toBe(true);

      const badOffset = await dispatchToolCall(engine, 'search', { query: 'aurora', offset: 1_000_000 }, {
        remote: false, sourceId: 'default',
      });
      expect(badOffset.isError).toBe(true);

      const badCursor = await dispatchToolCall(engine, 'search', { query: 'aurora', cursor: 'opaque-cursor' }, {
        remote: false, sourceId: 'default',
      });
      expect(badCursor.isError).toBe(true);
    });
    expect(observed).toHaveLength(0);
  });

  test('single retrieval emit per search, zero spurious empty_retrieval on disjoint scope, and non-relational queries skip relational arm', async () => {
    const searchOp = operations.find(o => o.name === 'search')!;
    const queryOp = operations.find(o => o.name === 'query')!;
    const retrievalEmits: unknown[] = [];
    const observed: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => observed.push(r), async () => {
      await queryOp.handler({
        engine: engine as never,
        config: {} as never,
        logger: console as never,
        dryRun: false,
        remote: false,
        sourceId: 'default',
        emitResponseMeta: (key: string, value: unknown) => {
          if (key === 'retrieval') retrievalEmits.push(value);
        },
      } as never, { query: 'aurora migration roadmap', expand: false });

      // Disjoint registered source_id vs source_ids early-returns [] without retrieval meta or empty_retrieval notice
      await engine.executeRaw("INSERT INTO sources (id, name, local_path) VALUES ('alpha', 'Alpha', '/tmp/a'), ('beta', 'Beta', '/tmp/b') ON CONFLICT (id) DO NOTHING");
      const disjoint = await dispatchToolCall(engine, 'search', {
        query: 'aurora',
        source_id: 'alpha',
        source_ids: ['beta'],
      }, { remote: false, sourceId: 'default' });
      expect(disjoint.isError).toBeUndefined();
      expect((disjoint._meta as { retrieval?: unknown } | undefined)?.retrieval).toBeUndefined();
      const notices = (disjoint._meta as { gbrain_notices?: Array<{ code: string; why?: string }> } | undefined)?.gbrain_notices ?? [];
      expect(notices.filter(n => n.code === 'empty_retrieval').every(n => n.why?.includes('source_ids does not include'))).toBe(true);

      // Search with emitResponseMeta omitted still captures runtime degradation via tracker without running discarded saved-facts queries
      const kwSpy = spyOn(engine, 'searchKeyword').mockRejectedValueOnce(pgTimeoutError());
      try {
        await searchOp.handler({
          engine: engine as never,
          config: {} as never,
          logger: console as never,
          dryRun: false,
          remote: false,
          sourceId: 'default',
        } as never, { query: 'aurora migration roadmap' });
      } finally {
        kwSpy.mockRestore();
      }
    });

    expect(retrievalEmits).toHaveLength(1);
    expect(observed[0]!.attempts.relational).toBe(0);
    expect(observed[0]!.arm_statuses.relational).toBe('not_run');
    expect(observed[2]!.outcome).toBe('partial_degraded');
    expect(observed[2]!.arm_statuses.keyword).toBe('timeout');
  });

  test('withoutSearchOutcomeTracking isolates auxiliary vector queries, nested/throwing observers stay isolated, and cause/stage classifiers handle runtime faults', async () => {
    const seen: SearchOutcomeRecord[] = [];
    const baseCtx = {
      engine: engine as never,
      config: {} as never,
      logger: console as never,
      dryRun: false,
      remote: false,
      sourceId: 'default',
    } as never;

    await withSearchOutcomeObserver(() => { throw new Error('observer boom'); }, async () => {
      await withSearchOutcomeObserver(r => seen.push(r), async () => {
        await withSearchOutcome('search', baseCtx, { query: 'isolated' }, async () => {
          await withoutSearchOutcomeTracking(async () => {
            await searchIndexWalk(
              { innerLimit: 10, indexWalkSql: 'SELECT 1', indexWalkOverfetch: 4 },
              10,
              async () => { throw pgTimeoutError(); },
            );
          });
          return [{ slug: 'notes/a' }];
        });
      });
    });

    expect(seen).toHaveLength(1);
    expect(seen[0]!.outcome).toBe('normal');
    expect(seen[0]!.speculative_index_walk_timed_out).toBe(false);
    expect(seen[0]!.attempts.vector_index_walk).toBe(0);

    // Cause + why inspection for wrapped 57014 recall errors
    const pg57014 = Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
    const wrapped = Object.assign(new Error('recall could not rank facts'), { code: 'unavailable', cause: pg57014 });
    expect(classifyOutcomeErrorCode(wrapped)).toBe('57014');
    const whyTimeout = Object.assign(new Error('recall unavailable'), { code: 'unavailable', why: 'canceling statement due to statement timeout' });
    expect(classifyOutcomeErrorCode(whyTimeout)).toBe('timeout');

    // Runtime degraded stages include expansion_failed, supersede_check_failed, rerank_failed, and timeout keyword_count_unavailable
    expect(isRuntimeDegradedStage({ stage: 'expansion_failed', reason: 'timeout' })).toBe(true);
    expect(isRuntimeDegradedStage({ stage: 'supersede_check_failed', reason: 'provider_error' })).toBe(true);
    expect(isRuntimeDegradedStage({ stage: 'rerank_failed', reason: 'timeout' })).toBe(true);
    expect(isRuntimeDegradedStage({ stage: 'keyword_count_unavailable', reason: 'timeout' })).toBe(true);
    expect(isRuntimeDegradedStage({ stage: 'keyword_count_unavailable', reason: 'no_provider' })).toBe(false);
    expect(isRuntimeDegradedStage({ stage: 'facts_history_unavailable', reason: 'provider_error' })).toBe(true);
    expect(isRuntimeDegradedStage({ stage: 'projection_status_unknown' })).toBe(true);

    // Isolated speculative re-search (CRAG escalation) adopts only on adopt(), plus non-deadline underfill & recall ctx.includeMeta
    const cragSeen: SearchOutcomeRecord[] = [];
    const recallEmits: unknown[] = [];
    await withSearchOutcomeObserver(r => cragSeen.push(r), async () => {
      await withSearchOutcome('query', baseCtx, { query: 'crag-reject' }, async () => {
        await runIsolatedSearchOutcome(async () => { recordVectorPoolUnderfilled(); return []; });
        return [{ slug: 'notes/a' }];
      });
      await withSearchOutcome('query', baseCtx, { query: 'crag-adopt' }, async () => {
        const { adopt } = await runIsolatedSearchOutcome(async () => { recordVectorPoolUnderfilled(); return []; });
        adopt();
        return [{ slug: 'notes/a' }];
      });
      await withSearchOutcome('recall', {
        ...(baseCtx as Record<string, unknown>),
        includeMeta: true,
        emitResponseMeta: (key: string, value: unknown) => { if (key === 'retrieval') recallEmits.push(value); },
      } as never, { query: 'clean-recall' }, async () => ({
        facts: [{ id: 1 }],
        facts_degraded: { reason: 'contested_unavailable' },
      }));
    });
    expect(cragSeen[0]!.outcome).toBe('normal');
    expect(cragSeen[1]!.outcome).toBe('partial_degraded');
    expect(cragSeen[2]!.outcome).toBe('partial_degraded');
    expect(cragSeen[2]!.degraded_stages).toContain('contested_unavailable');
    expect(recallEmits).toHaveLength(1);
  });

  test('TelemetryWriter.flush sorts deterministically, uses fixed-shape unnest, isolates row errors, short-circuits wide DB errors, ignores request abort, and drains residual buckets', async () => {
    const w = getTelemetryWriter(engine);
    const execSpy = spyOn(engine, 'executeRaw');
    try {
      await dispatchToolCall(engine, 'search', { query: 'aurora' }, { remote: false, sourceId: 'default' });
      const beforeCalls = execSpy.mock.calls.filter(c => String(c[0]).includes('INSERT INTO search_telemetry')).length;
      const ac = new AbortController();
      ac.abort(new Error('client disconnected'));
      await withRequestSignal(ac.signal, () => w.drain());
      const insertCalls = execSpy.mock.calls.filter(c => String(c[0]).includes('INSERT INTO search_telemetry'));
      expect(insertCalls.length - beforeCalls).toBe(1);
      expect(String(insertCalls[insertCalls.length - 1]![0])).toContain('FROM unnest(');
      const args = insertCalls[insertCalls.length - 1]![1] as string[][];
      const tuples = args[0]!.map((d, i) => `${d}::${args[1]![i]}::${args[2]![i]}`);
      expect(tuples).toEqual([...tuples].sort((a, b) => a.localeCompare(b)));
      expect(w.hasBuffered()).toBe(false);
    } finally {
      execSpy.mockRestore();
    }

    // Wide DB error (57014) short-circuits batch fallback immediately (1 call, never N sequential retries)
    w.recordOutcome([{ intent: 'outcome:broad_unfiltered:normal', count: 1 }, { intent: 'latency_ms:le_100', count: 1 }]);
    let wideAttempts = 0;
    const wideSpy = spyOn(engine, 'executeRaw').mockImplementation(async () => {
      wideAttempts += 1;
      throw pgTimeoutError();
    });
    try {
      await w.flush();
    } finally {
      wideSpy.mockRestore();
    }
    expect(wideAttempts).toBe(1);

    // Row-level batch error falls back to per-bucket upsert so valid rows still persist
    w.recordOutcome([{ intent: 'outcome:broad_unfiltered:normal', count: 1 }, { intent: 'latency_ms:le_500', count: 1 }]);
    const origExec = engine.executeRaw.bind(engine);
    let firstBatch = true;
    const rowSpy = spyOn(engine, 'executeRaw').mockImplementation(async (sql: string, params?: unknown[]) => {
      if (firstBatch && sql.includes('INSERT INTO search_telemetry')) {
        firstBatch = false;
        throw new Error('synthetic row constraint failure');
      }
      return origExec(sql, params);
    });
    try {
      await w.flush();
    } finally {
      rowSpy.mockRestore();
    }
    const stats = await readSearchStats(engine, { days: 1 });
    expect(stats.outcomes.latency_buckets_ms.le_500).toBeGreaterThanOrEqual(1);
  });

  test('failed projection readiness probe classifies as partial_degraded with projection_status_unknown', async () => {
    __resetProjectionReadinessCacheForTests();
    const observed: SearchOutcomeRecord[] = [];
    const readinessSpy = spyOn(engine, 'readProjectionReadiness').mockImplementation(async () => {
      throw pgTimeoutError();
    });
    try {
      await withSearchOutcomeObserver(r => observed.push(r), async () => {
        await dispatchToolCall(engine, 'search', { query: 'aurora', include_meta: true }, { remote: true, sourceId: 'default' });
      });
    } finally {
      readinessSpy.mockRestore();
      __resetProjectionReadinessCacheForTests();
    }
    expect(observed).toHaveLength(1);
    expect(observed[0]!.degraded_stages).toContain('projection_status_unknown');
    expect(observed[0]!.outcome).toBe('partial_degraded');
  });

  test('PR A follow-ups (GST-7032): non-57014 vector AbortError timeout, multi-call non-pool vector attempts, invalid-date 22007/22008 client rejection, and safe row decoding', async () => {
    const noopLogger = { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
    const dummyCtx = { engine: null as never, config: { engine: 'pglite' as const }, logger: noopLogger, dryRun: false, remote: true, sourceId: 'default' };

    // 1. Non-57014 AbortError/TimeoutError in searchVectorPool records arm_statuses.vector = 'timeout' (not 'error')
    const abortRecords: SearchOutcomeRecord[] = [];
    const abortErr = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'AbortError' });
    await withSearchOutcomeObserver(r => abortRecords.push(r), async () => {
      await expect(withSearchOutcome('search', dummyCtx, { query: 'alpha' }, async () => {
        await searchVectorPool(
          10, 100, true, true, 'postgres',
          async () => { throw abortErr; },
          async () => false,
          undefined,
          false,
        );
        return { results: [] };
      })).rejects.toThrow('aborted');
    });
    expect(abortRecords).toHaveLength(1);
    expect(abortRecords[0]!.arm_statuses.vector).toBe('timeout');
    expect(abortRecords[0]!.hard_error_code).toBe('timeout');

    // 2. Non-pool sequential, concurrent Promise.all, and throwing vector calls each track attempts independently
    const multiVecRecords: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => multiVecRecords.push(r), async () => {
      await withSearchOutcome('query', dummyCtx, { query: 'beta' }, async () => {
        await Promise.all([
          trackSearchArm('vector', async () => {
            await Bun.sleep(5);
            return [{ page_id: 1 }];
          }),
          trackSearchArm('vector', async () => {
            await Bun.sleep(10);
            return [{ page_id: 2 }];
          }),
          trackSearchArm('vector', async () => [{ page_id: 3 }]),
        ]);
        return { results: [{ page_id: 1 }, { page_id: 2 }, { page_id: 3 }] };
      });
      await expect(withSearchOutcome('query', dummyCtx, { query: 'beta-fail' }, async () => {
        await trackSearchArm('vector', async () => { throw new Error('non-pool vector error'); });
        return { results: [] };
      })).rejects.toThrow('non-pool vector error');
      await expect(withSearchOutcome('query', dummyCtx, { query: 'beta-timeout' }, async () => {
        await trackSearchArm('vector', async () => {
          throw Object.assign(new Error('non-pool vector timeout'), { name: 'TimeoutError' });
        });
        return { results: [] };
      })).rejects.toThrow('non-pool vector timeout');
    });
    expect(multiVecRecords).toHaveLength(3);
    expect(multiVecRecords[0]!.attempts.vector_pool).toBe(3);
    expect(multiVecRecords[0]!.arm_statuses.vector).toBe('ok');
    expect(multiVecRecords[1]!.attempts.vector_pool).toBe(1);
    expect(multiVecRecords[1]!.arm_statuses.vector).toBe('error');
    expect(multiVecRecords[2]!.attempts.vector_pool).toBe(1);
    expect(multiVecRecords[2]!.arm_statuses.vector).toBe('timeout');

    // 2b. Mixed real searchVectorPool + concurrent non-pool trackSearchArm counts each once without double-counting or untracked bleed
    const mixedVecRecords: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => mixedVecRecords.push(r), async () => {
      await withSearchOutcome('query', dummyCtx, { query: 'beta-mixed' }, async () => {
        await Promise.all([
          trackSearchArm('vector', async () =>
            searchVectorPool(
              1, 10, true, true, 'pglite',
              async () => ({ rows: [{ page_id: 1 }], candidatePool: 1 }),
              async () => false,
              undefined,
              false,
            ),
          ),
          trackSearchArm('vector', async () => {
            await withoutSearchOutcomeTracking(async () => {
              await searchVectorPool(
                1, 10, true, true, 'pglite',
                async () => ({ rows: [{ page_id: 99 }], candidatePool: 1 }),
                async () => false,
                undefined,
                false,
              );
            });
            return [{ page_id: 2 }];
          }),
        ]);
        return { results: [{ page_id: 1 }, { page_id: 2 }] };
      });
    });
    expect(mixedVecRecords).toHaveLength(1);
    expect(mixedVecRecords[0]!.attempts.vector_pool).toBe(2);

    // 3. Invalid-date 22007/22008 errors are excluded ONLY when caller passed date bounds; server-side 22007 without date params still records failed
    const dateRecords: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => dateRecords.push(r), async () => {
      const err22007 = Object.assign(new Error('invalid input syntax for type timestamp with time zone'), { code: '22007' });
      const err22008Wrapped = Object.assign(new Error('search failed'), {
        cause: Object.assign(new Error('date/time field value out of range'), { code: '22008' }),
      });
      await expect(withSearchOutcome('search', dummyCtx, { query: 'gamma', since: 'not-a-date' }, async () => { throw err22007; })).rejects.toThrow();
      await expect(withSearchOutcome('search', dummyCtx, { query: 'gamma', until: '2026-99-99' }, async () => { throw err22008Wrapped; })).rejects.toThrow();
      await expect(withSearchOutcome('search', dummyCtx, { query: 'gamma-no-date-param' }, async () => { throw err22007; })).rejects.toThrow();
    });
    expect(dateRecords).toHaveLength(1);
    expect(dateRecords[0]!.outcome).toBe('failed');
    expect(dateRecords[0]!.hard_error_code).toBe('22007');

    // 4. addSearchOutcomeTelemetryRow guards prototype keys via Object.hasOwn and validates hard_error codes via regex
    const acc = createSearchOutcomeStatsAccumulator();
    addSearchOutcomeTelemetryRow(acc, 'latency_ms:toString', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'latency_ms:__proto__', 5, 0);
    addSearchOutcomeTelemetryRow(acc, 'latency_ms:le_500', 3, 0);
    addSearchOutcomeTelemetryRow(acc, 'hard_error:__proto__', 4, 0);
    addSearchOutcomeTelemetryRow(acc, 'hard_error:constructor', 4, 0);
    addSearchOutcomeTelemetryRow(acc, 'hard_error:raw secret leak', 4, 0);
    addSearchOutcomeTelemetryRow(acc, 'hard_error:57014', 2, 0);
    addSearchOutcomeTelemetryRow(acc, 'hard_error:timeout', 1, 0);
    const stats = finalizeSearchOutcomeStats(acc);
    expect(stats.latency_buckets_ms).toEqual({ le_100: 0, le_500: 3, le_2000: 0, le_8000: 0, gt_8000: 0 });
    expect(stats.hard_errors_by_code).toEqual({ '57014': 2, timeout: 1 });
  });
});
