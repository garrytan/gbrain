/**
 * GST-7032 / OREGON-281393 Real Postgres 16 E2E proof suite for bounded
 * aggregate keyword-path & per-outcome arm attribution telemetry.
 *
 * Verifies on live Postgres 16:
 *  1. Indexed chunk_fts path: ok, 57014 timeout inside PostgresEngine.searchKeyword
 *     (pre-SQL registration survives tx.unsafe timeout), and subsequent negative-cache
 *     skipped_after_timeout attribution.
 *  2. Legacy content_chunks path: ok and 57014 timeout across explicit real Postgres
 *     routing reasons (disabled_by_db_config, state_not_ready, empty_projection,
 *     source_rls_mismatch).
 *  3. Keyword-only pagination (match: 'keyword' -> PostgresEngine.searchKeywordPages)
 *     on both chunk_fts and legacy paths.
 *  4. Byte-for-byte result-list parity (zero ranking/SQL/behavior change).
 *  5. End-to-end search_telemetry flush + readSearchStats().outcomes rollup parity
 *     with zero DDL and zero double-counting.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { dispatchToolCall } from '../../src/mcp/dispatch.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { buildChunkFtsProjection } from '../../src/core/postgres-engine/chunk-fts-builder.ts';
import { invalidateChunkFtsReadiness } from '../../src/core/postgres-engine/chunk-fts-readiness.ts';
import { CHUNK_FTS_STATE_KEY, USE_CHUNK_FTS_KEY } from '../../src/core/search/chunk-fts-config.ts';
import {
  SEARCH_OUTCOME_TELEMETRY_MODE,
  _resetTelemetryWriterForTest,
  getTelemetryWriter,
  readSearchStats,
} from '../../src/core/search/telemetry.ts';
import {
  withoutSearchOutcomeTracking,
  withSearchOutcomeObserver,
  type SearchOutcomeRecord,
} from '../../src/core/search/outcome-telemetry.ts';
import { installFixtureChunks } from '../helpers/page-projection.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

function pgStatementTimeout57014(): Error & { code: string } {
  return Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
}

type ScopedReadTxFn = (
  sourceIds: unknown,
  sourceId: unknown,
  cb: (tx: { unsafe: (sql: string, bound?: unknown[]) => Promise<unknown> }) => Promise<unknown>,
  txOpts: unknown,
) => Promise<unknown>;

async function withForcedSqlTimeoutOnce(
  eng: PostgresEngine,
  matchesSql: (sql: string) => boolean,
  run: () => Promise<void>,
): Promise<void> {
  const host = eng as unknown as { withScopedReadTransaction: ScopedReadTxFn };
  const origWithTx = host.withScopedReadTransaction.bind(eng);
  let pending = true;
  host.withScopedReadTransaction = (sourceIds, sourceId, cb, txOpts) =>
    origWithTx(sourceIds, sourceId, async (tx) => {
      const origUnsafe = tx.unsafe.bind(tx);
      const wrappedTx = Object.create(tx, {
        unsafe: {
          value: async (sql: string, bound?: unknown[]) => {
            if (pending && matchesSql(sql)) {
              pending = false;
              throw pgStatementTimeout57014();
            }
            return origUnsafe(sql, bound);
          },
        },
      });
      return cb(wrappedTx);
    }, txOpts);
  try {
    await run();
  } finally {
    host.withScopedReadTransaction = origWithTx;
  }
}

(hasDatabase() ? describe : describe.skip)('GST-7032 real Postgres 16 keyword-path & outcome-cause attribution E2E', () => {
  let engine: PostgresEngine;
  let dbUrl: string;
  let close: () => Promise<void>;

  beforeAll(async () => {
    const isolated = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = isolated.engine;
    dbUrl = isolated.databaseUrl;
    close = isolated.close;
    await engine.setConfig('embedding_disabled', 'true');

    const slug = 'concepts/synthetic-pg16-attribution';
    const text = 'Synthetic postgres sixteen meridian beacon attribution fixture document for keyword path telemetry.';
    await engine.putPage(slug, {
      title: 'Synthetic PG16 Attribution',
      type: 'concept',
      compiled_truth: text,
      timeline: '',
      content_hash: 'synthetic-pg16-hash-1',
    });
    await installFixtureChunks(engine, slug, [
      { chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth' },
    ]);
    await buildChunkFtsProjection(engine);
    invalidateChunkFtsReadiness(engine);
  });

  beforeEach(async () => {
    _resetTelemetryWriterForTest();
    await engine.executeRaw('DELETE FROM search_telemetry');
    await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'ready');
    await engine.setConfig('search.mcp_keyword_only', 'false');
    invalidateChunkFtsReadiness(engine);
  });

  afterAll(async () => {
    _resetTelemetryWriterForTest();
    await close();
  });

  test('chunk_fts ok, 57014 timeout inside SQL, negative-cache skipped_after_timeout, match:keyword, and result parity on real Postgres 16', async () => {
    const baseOpts = { remote: true, sourceId: 'default', config: { engine: 'postgres' as const, embedding_disabled: true } };

    // 1. Byte-for-byte result parity with vs without outcome tracking
    const trackedRows = await engine.searchKeyword('meridian beacon', { limit: 10 });
    const untrackedRows = await withoutSearchOutcomeTracking(() => engine.searchKeyword('meridian beacon', { limit: 10 }));
    expect(trackedRows).toEqual(untrackedRows);
    expect(trackedRows.length).toBe(1);

    const observed: SearchOutcomeRecord[] = [];
    await withSearchOutcomeObserver(r => observed.push(r), async () => {
      // 2. Hybrid search on ready chunk_fts -> ok
      const res1 = await dispatchToolCall(engine, 'search', { query: 'meridian beacon', include_meta: true }, baseOpts);
      expect(res1.isError ?? false).toBe(false);

      // 3. Keyword-only pagination (searchKeywordPages) on ready chunk_fts -> ok
      const res2 = await dispatchToolCall(engine, 'search', { query: 'meridian', match: 'keyword', include_meta: true }, baseOpts);
      expect(res2.isError ?? false).toBe(false);

      // 4. Simulated Postgres 57014 statement timeout inside tx.unsafe AFTER real resolveChunkFtsRouting ran
      await withForcedSqlTimeoutOnce(engine, sql => sql.includes('ranked_chunks') && sql.includes('chunk_fts'), async () => {
        // First request hits 57014 inside chunk_fts SQL -> recorded in keywordTimeouts negative cache
        await dispatchToolCall(engine, 'search', { query: 'meridian timeout probe', include_meta: true }, baseOpts);
        // Second identical request hits KeywordSkippedAfterTimeoutError without running SQL!
        await dispatchToolCall(engine, 'search', { query: 'meridian timeout probe', include_meta: true }, baseOpts);
      });
    });

    expect(observed).toHaveLength(4);
    expect(observed[0]!.outcome).toBe('normal');
    expect(observed[0]!.keyword_path).toBe('chunk_fts');
    expect(observed[0]!.keyword_routing_reason).toBe('ready');
    expect(observed[0]!.keyword_outcome).toBe('ok');

    expect(observed[1]!.outcome).toBe('normal');
    expect(observed[1]!.query_family).toBe('keyword_only');
    expect(observed[1]!.keyword_path).toBe('chunk_fts');
    expect(observed[1]!.keyword_routing_reason).toBe('ready');
    expect(observed[1]!.keyword_outcome).toBe('ok');

    expect(observed[2]!.outcome).toBe('partial_degraded');
    expect(observed[2]!.keyword_path).toBe('chunk_fts');
    expect(observed[2]!.keyword_routing_reason).toBe('ready');
    expect(observed[2]!.keyword_outcome).toBe('timeout');
    expect(observed[2]!.outcome_cause).toEqual({
      contributor: 'keyword_only',
      kw_path: 'chunk_fts',
      vector_fb: 'none',
      error_class: '57014',
    });

    expect(observed[3]!.outcome).toBe('partial_degraded');
    expect(observed[3]!.keyword_path).toBe('chunk_fts');
    expect(observed[3]!.keyword_routing_reason).toBe('ready');
    expect(observed[3]!.keyword_outcome).toBe('skipped_after_timeout');
    expect(observed[3]!.outcome_cause).toEqual({
      contributor: 'keyword_only',
      kw_path: 'chunk_fts',
      vector_fb: 'none',
      error_class: 'skipped_after_timeout',
    });

    await getTelemetryWriter(engine).flush();
    const stats = await readSearchStats(engine, { days: 7 });
    expect(stats.outcomes.total_requests).toBe(4);
    expect(stats.outcomes.by_outcome.normal).toBe(2);
    expect(stats.outcomes.by_outcome.partial_degraded).toBe(2);
    expect(stats.outcomes.keyword_paths).toEqual({ chunk_fts: { ready: 4 } });
    expect(stats.outcomes.keyword_outcomes).toEqual({
      chunk_fts: { ok: 2, timeout: 1, skipped_after_timeout: 1 },
    });
    expect(stats.outcomes.outcome_causes).toEqual([
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'chunk_fts',
        vector_fb: 'none',
        error_class: '57014',
        count: 1,
      },
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'chunk_fts',
        vector_fb: 'none',
        error_class: 'skipped_after_timeout',
        count: 1,
      },
    ]);
    expect(stats.mode_distribution[SEARCH_OUTCOME_TELEMETRY_MODE]).toBeUndefined();
  });

  test('legacy content_chunks path ok and 57014 timeout across disabled_by_db_config, state_not_ready, empty_projection, and source_rls_mismatch on real Postgres 16', async () => {
    const baseOpts = { remote: true, sourceId: 'default', config: { engine: 'postgres' as const, embedding_disabled: true } };
    const observed: SearchOutcomeRecord[] = [];

    const runWithForcedLegacyTimeout = (query: string) =>
      withForcedSqlTimeoutOnce(engine, sql => sql.includes('ranked_chunks') && sql.includes('content_chunks'), async () => {
        await dispatchToolCall(engine, 'search', { query, use_cache: false, include_meta: true }, baseOpts);
      });

    await withSearchOutcomeObserver(r => observed.push(r), async () => {
      // 1. disabled_by_db_config: ok + 57014 timeout + match:keyword ok
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
      invalidateChunkFtsReadiness(engine);
      await dispatchToolCall(engine, 'search', { query: 'meridian', use_cache: false }, baseOpts);
      await runWithForcedLegacyTimeout('meridian legacy disabled timeout');
      await dispatchToolCall(engine, 'search', { query: 'meridian', match: 'keyword' }, baseOpts);

      // 2. state_not_ready (state='building'): 57014 timeout
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      await engine.setConfig(CHUNK_FTS_STATE_KEY, 'building');
      invalidateChunkFtsReadiness(engine);
      await runWithForcedLegacyTimeout('meridian legacy state timeout');

      // 3. empty_projection (chunk_fts emptied while content_chunks has rows): 57014 timeout
      await engine.setConfig(CHUNK_FTS_STATE_KEY, 'ready');
      await engine.executeRaw('DELETE FROM chunk_fts');
      invalidateChunkFtsReadiness(engine);
      await runWithForcedLegacyTimeout('meridian legacy empty timeout');

      // Restore chunk_fts rows for subsequent tests
      await buildChunkFtsProjection(engine);
      invalidateChunkFtsReadiness(engine);

      // 4. source_rls_mismatch: real NOSUPERUSER NOBYPASSRLS role with RLS on content_chunks and no RLS on chunk_fts
      const rlsRole = 'gbrain_rls_attr_' + randomUUID().replaceAll('-', '').slice(0, 10);
      await engine.executeRaw(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${rlsRole}') THEN CREATE ROLE ${rlsRole} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD 'testpass'; END IF; END $$`);
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${rlsRole}`);
      await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${rlsRole}`);
      await engine.executeRaw(`GRANT INSERT, UPDATE ON search_telemetry TO ${rlsRole}`);
      for (const tbl of ['pages', 'content_chunks', 'sources', 'config', 'chunk_fts', 'needs_rederive', 'access_pending_coverage', 'search_telemetry']) {
        await engine.executeRaw(`CREATE POLICY "${rlsRole}_allow_${tbl}" ON ${tbl} FOR ALL TO ${rlsRole} USING (true) WITH CHECK (true)`);
      }
      await engine.executeRaw(`CREATE POLICY gbrain_test_cc_restrict ON content_chunks AS RESTRICTIVE FOR SELECT TO ${rlsRole} USING (true)`);
      const rlsUrl = new URL(dbUrl);
      rlsUrl.username = rlsRole;
      rlsUrl.password = 'testpass';
      const rlsEngine = new PostgresEngine();
      await rlsEngine.connect({ database_url: rlsUrl.toString(), poolSize: 2 });
      try {
        await withForcedSqlTimeoutOnce(rlsEngine, sql => sql.includes('ranked_chunks') && sql.includes('content_chunks'), async () => {
          await dispatchToolCall(rlsEngine, 'search', { query: 'meridian legacy rls timeout', use_cache: false, include_meta: true }, baseOpts);
        });
        await getTelemetryWriter(rlsEngine).flush();
      } finally {
        await rlsEngine.disconnect();
        await engine.executeRaw('DROP POLICY IF EXISTS gbrain_test_cc_restrict ON content_chunks');
        for (const tbl of ['pages', 'content_chunks', 'sources', 'config', 'chunk_fts', 'needs_rederive', 'access_pending_coverage', 'search_telemetry']) {
          await engine.executeRaw(`DROP POLICY IF EXISTS "${rlsRole}_allow_${tbl}" ON ${tbl}`);
        }
        await engine.executeRaw(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${rlsRole}`);
        await engine.executeRaw(`REVOKE USAGE ON SCHEMA public FROM ${rlsRole}`);
        await engine.executeRaw(`DROP ROLE IF EXISTS ${rlsRole}`);
        invalidateChunkFtsReadiness(engine);
      }
    });

    expect(observed).toHaveLength(6);
    expect(observed[0]!.keyword_path).toBe('legacy');
    expect(observed[0]!.keyword_routing_reason).toBe('disabled_by_db_config');
    expect(observed[0]!.keyword_outcome).toBe('ok');

    expect(observed[1]!.keyword_path).toBe('legacy');
    expect(observed[1]!.keyword_routing_reason).toBe('disabled_by_db_config');
    expect(observed[1]!.keyword_outcome).toBe('timeout');

    expect(observed[2]!.keyword_path).toBe('legacy');
    expect(observed[2]!.keyword_routing_reason).toBe('disabled_by_db_config');
    expect(observed[2]!.keyword_outcome).toBe('ok');

    expect(observed[3]!.keyword_path).toBe('legacy');
    expect(observed[3]!.keyword_routing_reason).toBe('state_not_ready');
    expect(observed[3]!.keyword_outcome).toBe('timeout');

    expect(observed[4]!.keyword_path).toBe('legacy');
    expect(observed[4]!.keyword_routing_reason).toBe('empty_projection');
    expect(observed[4]!.keyword_outcome).toBe('timeout');

    expect(observed[5]!.keyword_path).toBe('legacy');
    expect(observed[5]!.keyword_routing_reason).toBe('source_rls_mismatch');
    expect(observed[5]!.keyword_outcome).toBe('timeout');

    await getTelemetryWriter(engine).flush();
    const stats = await readSearchStats(engine, { days: 7 });
    expect(stats.outcomes.total_requests).toBe(6);
    expect(stats.outcomes.by_outcome.normal).toBe(2);
    expect(stats.outcomes.by_outcome.partial_degraded).toBe(4);
    expect(stats.outcomes.keyword_paths).toEqual({
      legacy: {
        disabled_by_db_config: 3,
        state_not_ready: 1,
        empty_projection: 1,
        source_rls_mismatch: 1,
      },
    });
    expect(stats.outcomes.keyword_outcomes).toEqual({
      legacy: { ok: 2, timeout: 4 },
    });
    expect(stats.outcomes.outcome_causes).toEqual([
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'legacy',
        vector_fb: 'none',
        error_class: '57014',
        count: 4,
      },
    ]);
  });

  test('attributes legacy-plan fallbacks (date/frontmatter/CJK/slug-handle) to legacy even when chunk_fts is ready', async () => {
    const baseOpts = { remote: true, sourceId: 'default', config: { engine: 'postgres' as const, embedding_disabled: true } };
    const observed: SearchOutcomeRecord[] = [];

    await withSearchOutcomeObserver(r => observed.push(r), async () => {
      // 1. searchKeyword with since (afterDate) filter falls back to legacy pageJoin SQL despite ready chunk_fts — forced 57014 must attribute to legacy
      await withForcedSqlTimeoutOnce(engine, sql => sql.includes('ranked_chunks') && sql.includes('content_chunks'), async () => {
        await dispatchToolCall(engine, 'search', { query: 'meridian', since: '2025-01-01', use_cache: false, include_meta: true }, baseOpts);
      });

      // 2. searchKeywordPages with since (afterDate) filter falls back to legacy SQL despite ready chunk_fts — forced 57014 must attribute to legacy
      await withForcedSqlTimeoutOnce(engine, sql => sql.includes('FROM content_chunks cc') && !sql.includes('FROM chunk_fts cf'), async () => {
        await dispatchToolCall(engine, 'search', { query: 'meridian', match: 'keyword', since: '2025-01-01', use_cache: false, include_meta: true }, baseOpts);
      });

      // 3. searchKeywordPages with CJK query runs legacy SQL despite ready chunk_fts
      await dispatchToolCall(engine, 'search', { query: '東京検索', match: 'keyword', use_cache: false, include_meta: true }, baseOpts);

      // 4. searchKeywordPages with slug-handle query runs legacy SQL despite ready chunk_fts
      await dispatchToolCall(engine, 'search', { query: 'meridian-note-1', match: 'keyword', use_cache: false, include_meta: true }, baseOpts);

      // 5. Plain searchKeywordPages uses chunk_fts when ready
      await dispatchToolCall(engine, 'search', { query: 'meridian', match: 'keyword', use_cache: false, include_meta: true }, baseOpts);
    });

    expect(observed).toHaveLength(5);
    expect(observed[0]!.keyword_path).toBe('legacy');
    expect(observed[0]!.keyword_routing_reason).toBe('other');
    expect(observed[0]!.keyword_outcome).toBe('timeout');
    expect(observed[0]!.outcome_cause).toEqual({
      contributor: 'keyword_only',
      kw_path: 'legacy',
      vector_fb: 'none',
      error_class: '57014',
    });

    expect(observed[1]!.keyword_path).toBe('legacy');
    expect(observed[1]!.keyword_routing_reason).toBe('other');
    expect(observed[1]!.keyword_outcome).toBe('timeout');
    expect(observed[1]!.outcome_cause).toEqual({
      contributor: 'keyword_only',
      kw_path: 'legacy',
      vector_fb: 'none',
      error_class: '57014',
    });

    expect(observed[2]!.keyword_path).toBe('legacy');
    expect(observed[2]!.keyword_routing_reason).toBe('other');
    expect(observed[2]!.keyword_outcome).toBe('ok');

    expect(observed[3]!.keyword_path).toBe('legacy');
    expect(observed[3]!.keyword_routing_reason).toBe('other');
    expect(observed[3]!.keyword_outcome).toBe('ok');

    expect(observed[4]!.keyword_path).toBe('chunk_fts');
    expect(observed[4]!.keyword_routing_reason).toBe('ready');
    expect(observed[4]!.keyword_outcome).toBe('ok');

    await getTelemetryWriter(engine).flush();
    const stats = await readSearchStats(engine, { days: 7 });
    expect(stats.outcomes.keyword_paths).toEqual({
      legacy: { other: 4 },
      chunk_fts: { ready: 1 },
    });
    expect(stats.outcomes.keyword_outcomes).toEqual({
      legacy: { ok: 2, timeout: 2 },
      chunk_fts: { ok: 1 },
    });
    expect(stats.outcomes.outcome_causes).toEqual([
      {
        outcome: 'partial_degraded',
        contributor: 'keyword_only',
        kw_path: 'legacy',
        vector_fb: 'none',
        error_class: '57014',
        count: 2,
      },
    ]);
  });

  test('attributes negative-cache skipped_after_timeout on legacy fallback to legacy/other and isolates runRare 57014 timeouts', async () => {
    const baseOpts = { remote: true, sourceId: 'default', config: { engine: 'postgres' as const, embedding_disabled: true } };
    const observed: SearchOutcomeRecord[] = [];

    // 1. Two-call default-cache since-filter search: call 1 times out on legacy SQL, call 2 hits negative-cache skip -> BOTH must attribute to legacy/other (not chunk_fts/ready)
    await withSearchOutcomeObserver(r => observed.push(r), async () => {
      await withForcedSqlTimeoutOnce(engine, sql => sql.includes('ranked_chunks') && sql.includes('content_chunks'), async () => {
        await dispatchToolCall(engine, 'search', { query: 'meridian legacy skip', since: '2025-01-01', use_cache: false, include_meta: true }, baseOpts);
        await dispatchToolCall(engine, 'search', { query: 'meridian legacy skip', since: '2025-01-01', use_cache: false, include_meta: true }, baseOpts);
      });
    });

    expect(observed).toHaveLength(2);
    expect(observed[0]!.keyword_path).toBe('legacy');
    expect(observed[0]!.keyword_routing_reason).toBe('other');
    expect(observed[0]!.keyword_outcome).toBe('timeout');
    expect(observed[0]!.outcome_cause?.kw_path).toBe('legacy');

    expect(observed[1]!.keyword_path).toBe('legacy');
    expect(observed[1]!.keyword_routing_reason).toBe('other');
    expect(observed[1]!.keyword_outcome).toBe('skipped_after_timeout');
    expect(observed[1]!.outcome_cause).toEqual({
      contributor: 'keyword_only',
      kw_path: 'legacy',
      vector_fb: 'none',
      error_class: 'skipped_after_timeout',
    });

    // 2. runRare 57014 during OR rarity rerank must NOT pollute keyword_outcome or outcome
    const runRareObserved: SearchOutcomeRecord[] = [];
    let rankedCalls = 0;
    let runRareTimedOut = false;
    await withSearchOutcomeObserver(r => runRareObserved.push(r), async () => {
      await withForcedSqlTimeoutOnce(
        engine,
        sql => {
          if (!sql.includes('ranked_chunks')) return false;
          rankedCalls++;
          if (rankedCalls === 3) {
            runRareTimedOut = true;
            return true;
          }
          return false;
        },
        async () => {
          await dispatchToolCall(engine, 'search', { query: 'meridian zzzzznonexistent', use_cache: false, include_meta: true }, baseOpts);
        },
      );
    });

    expect(runRareTimedOut).toBe(true);
    expect(runRareObserved).toHaveLength(1);
    expect(runRareObserved[0]!.outcome).toBe('normal');
    expect(runRareObserved[0]!.keyword_path).toBe('chunk_fts');
    expect(runRareObserved[0]!.keyword_outcome).toBe('ok');
  });
});
