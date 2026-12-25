/**
 * OREGON-281393 PR D1 (GST-7032 Bucket B + GST-2558): Postgres skinny
 * visibility-free 1-index `chunk_fts` projection E2E & unit proof suite.
 *
 * Covers:
 * - Config validation & PGLite no-op (unit arm, runs without DATABASE_URL).
 * - Empty-brain v354 inline fast-path, schema invariants (STORAGE MAIN,
 *   lz4/pglz compression, ON DELETE CASCADE FK, pinned search_path, zero
 *   sources triggers, composite partial idx_chunk_fts_l8b).
 * - Exact Top-10 score parity (maxAbsScoreDiff === 0) across all 6 Postgres
 *   chunk-FTS read sites + EXPLAIN proof of idx_chunk_fts_l8b scans.
 * - Full SQL EXCEPT = 0 visibility/ACL parity across world, owner,
 *   member:alice-example, labelledOnly, owner_only, needs_rederive,
 *   access_pending_coverage, body_generation, modality='image', soft-delete,
 *   archived source, quarantine, pages_knowledge_revision flip, and
 *   reindex-search-vector.
 * - Planted mis-routed chunk_fts.source_id / page_type cross-source defense
 *   (#861) + two-pass full-column IS DISTINCT FROM reconciliation healing.
 * - Trigger sync, C-level WHEN guard, ON DELETE CASCADE, and forced lock
 *   contention failing fast with 55P03 (lock_timeout) instead of hanging.
 * - Mid-backfill interrupted resume + concurrent writers (insert/update/
 *   slug-move/null-vector/delete) proving 0 deadlocks (40P01) and 0 drift.
 * - Direct-connection CREATE INDEX CONCURRENTLY under tight pool
 *   statement_timeout + INVALID leftover index recovery.
 * - gin_only fallback, <1 ms search.use_chunk_fts='off' kill switch,
 *   non-owner NOBYPASSRLS reader graceful fallback without SELECT on
 *   chunk_fts, unpopulated-replica fallback, doctor keyword_plan, and
 *   gbrain repair chunk-fts preview/apply.
 */
import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import postgres from '#postgres';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PGLiteEngine } from '../../src/core/pglite-engine.ts';
import type { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { runConfig } from '../../src/commands/config.ts';
import { parseRepairArgs } from '../../src/commands/repair.ts';
import { runRepairChunkFtsCommand } from '../../src/commands/repair-chunk-fts.ts';
import { engineKeywordPlanProbe, keywordPlanCheck } from '../../src/commands/doctor/checks/keyword-plan.ts';
import { tryAcquireDbLock } from '../../src/core/db-lock.ts';
import { withRequestConfigSnapshot } from '../../src/core/config-snapshot.ts';
import { verifyPagePurge } from '../../src/core/facts/purge-verify.ts';
import { relationExists as rustRelationExists } from '../../src/core/rust-engine/store-members/purge-receipt.ts';
import { withReadDeadline } from '../../src/core/read-deadline.ts';
import { withRequestSignal } from '../../src/core/request-signal.ts';
import { isGenuineStatementTimeout, KeywordSkippedAfterTimeoutError, KeywordTimeoutNegativeCache, setKeywordTimeoutReruns } from '../../src/core/postgres-engine/keyword-timeout-cache.ts';
import { isKeywordStatementTimeout } from '../../src/core/search/keyword-paging.ts';
import { isTimeoutError } from '../../src/core/search/hybrid/degraded.ts';
import { ConnectionManager } from '../../src/core/connection-manager.ts';
import { runMaintain } from '../../src/commands/maintain.ts';
import { runUnattendedMaintenance } from '../../src/core/maintenance/run.ts';
import { GRADUATION_INVENTORY } from '../../src/core/persistence/graduation-inventory.ts';
import {
  CHUNK_FTS_SEED_CONFIG_KEYS,
  CHUNK_FTS_BACKFILL_CURSOR_KEY,
  CHUNK_FTS_CANDIDATE_CAP_DEFAULT,
  CHUNK_FTS_CANDIDATE_CAP_KEY,
  CHUNK_FTS_RECONCILE_CURSOR_KEY,
  CHUNK_FTS_RECONCILE_DIRTY_KEY,
  CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY,
  CHUNK_FTS_RECONCILE_PASS_KEY,
  CHUNK_FTS_STATE_KEY,
  USE_CHUNK_FTS_KEY,
  chunkFtsCandidateCapValueProblem,
  parseChunkFtsCandidateCap,
  parseUseChunkFts,
  resolveChunkFtsCandidateCap,
  resolveUseChunkFts,
  useChunkFtsValueProblem,
} from '../../src/core/search/chunk-fts-config.ts';
import {
  checkChunkFtsReadability,
  computeChunkFtsAttemptDeadline,
  invalidateChunkFtsReadiness,
  makeBoundedChunkFtsExecutor,
  parseChunkFtsTimeoutMs,
  peekChunkFtsRouting,
  peekChunkFtsRoutingKey,
  remainingChunkFtsTimeout,
  resolveChunkFtsRouting,
} from '../../src/core/postgres-engine/chunk-fts-readiness.ts';
import { CHUNK_FTS_BUILDER_LOCK_ID, buildChunkFtsProjection, inspectChunkFtsStatus } from '../../src/core/postgres-engine/chunk-fts-builder.ts';
import {
  CHUNK_FTS_INDEX_NAME,
  ENSURE_CHUNK_FTS_RLS_AND_GRANTS_SQL,
  recreateChunkFtsTable,
} from '../../src/core/postgres-engine/chunk-fts-schema.ts';
import { buildKeywordCountStatement, buildKeywordPagesStatement } from '../../src/core/search/keyword-statement.ts';
import { RARE_TERM_CHUNK_CAP, rareTermPagesSql } from '../../src/core/search/keyword-or-rarity.ts';
import { orTokenSharesSql, readOrTokenShares } from '../../src/core/search/keyword-or-narrow.ts';
import { PostgresEngine as PostgresEngineClass } from '../../src/core/postgres-engine.ts';
import { __resetPrivateVisibilityCacheForTests, HONOR_ALIASES_KEY, readHonorAliases, withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { noteSchemaVersion } from '../../src/core/migrate-pending.ts';
import { withEngineScope } from '../../src/core/engine-scope.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

interface PlanNode {
  'Node Type'?: string;
  'Relation Name'?: string;
  'Index Name'?: string;
  Plans?: PlanNode[];
}

function flattenPlan(node: PlanNode | undefined): PlanNode[] {
  if (!node) return [];
  return [node, ...(node.Plans ?? []).flatMap(flattenPlan)];
}

describe('chunk_fts config validation & PGLite no-op', () => {
  test('parses and validates search.use_chunk_fts and search.chunk_fts_candidate_cap', () => {
    expect(parseUseChunkFts('on')).toBe('on');
    expect(parseUseChunkFts('OFF')).toBe('off');
    expect(parseUseChunkFts('maybe')).toBeUndefined();
    expect(useChunkFtsValueProblem('on')).toBeNull();
    expect(useChunkFtsValueProblem('off')).toBeNull();
    expect(useChunkFtsValueProblem('shadow')).toContain("must be 'on' or 'off'");

    expect(parseChunkFtsCandidateCap('50000')).toBe(50_000);
    expect(parseChunkFtsCandidateCap('250000')).toBe(250_000);
    expect(parseChunkFtsCandidateCap('500000')).toBe(500_000);
    expect(parseChunkFtsCandidateCap('49999')).toBeUndefined();
    expect(parseChunkFtsCandidateCap('500001')).toBeUndefined();
    expect(chunkFtsCandidateCapValueProblem('50000')).toBeNull();
    expect(chunkFtsCandidateCapValueProblem('1000')).toContain('from 50000 to 500000');

    expect(resolveUseChunkFts(undefined, undefined)).toBe('on');
    expect(resolveUseChunkFts(undefined, 'off')).toBe('off');
    expect(resolveUseChunkFts('on', 'off')).toBe('on');

    expect(resolveChunkFtsCandidateCap('btree_gin', undefined, '150000')).toBe(150_000);
    // gin_only pins candidateCap to 50,000 regardless of configured value
    expect(resolveChunkFtsCandidateCap('gin_only', undefined, '150000')).toBe(CHUNK_FTS_CANDIDATE_CAP_DEFAULT);
    expect(resolveChunkFtsCandidateCap(null, undefined, '150000')).toBe(CHUNK_FTS_CANDIDATE_CAP_DEFAULT);
  });

  test('gbrain config set refuses invalid chunk_fts values and writes valid ones', async () => {
    const runSet = async (key: string, value: string): Promise<{ exit: number | null; written: Array<[string, string]> }> => {
      const written: Array<[string, string]> = [];
      const engine = {
        getConfig: async () => null,
        setConfig: async (k: string, v: string) => { written.push([k, v]); },
        unsetConfig: async () => 1,
      } as unknown as BrainEngine;
      let exit: number | null = null;
      const logSpy = spyOn(console, 'log').mockImplementation(() => {});
      const errSpy = spyOn(console, 'error').mockImplementation(() => {});
      const writeSpy = spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
      const exitSpy = spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw new Error(`EXIT:${code}`); }) as never);
      try {
        await runConfig(engine, ['set', key, value]);
      } catch (e) {
        if (!(e as Error).message.startsWith('EXIT:')) throw e;
      } finally {
        logSpy.mockRestore(); errSpy.mockRestore(); writeSpy.mockRestore(); exitSpy.mockRestore();
      }
      return { exit, written };
    };

    expect(await runSet(USE_CHUNK_FTS_KEY, 'bogus')).toEqual({ exit: 2, written: [] });
    expect(await runSet(USE_CHUNK_FTS_KEY, 'off')).toEqual({ exit: null, written: [[USE_CHUNK_FTS_KEY, 'off']] });
    expect(await runSet(CHUNK_FTS_CANDIDATE_CAP_KEY, '49999')).toEqual({ exit: 2, written: [] });
    expect(await runSet(CHUNK_FTS_CANDIDATE_CAP_KEY, '100000')).toEqual({ exit: null, written: [[CHUNK_FTS_CANDIDATE_CAP_KEY, '100000']] });
  });

  test('keyword-statement keeps PGLite on content_chunks and pushes cf.* hints + authoritative p.* on btree_gin', () => {
    const legacy = buildKeywordCountStatement('alpha', { sourceId: 'src-a', type: 'note', excludePrivate: true })!;
    expect(legacy.sql).not.toContain('chunk_fts');
    expect(legacy.sql).toContain('content_chunks');

    const cfCount = buildKeywordCountStatement('alpha', { sourceId: 'src-a', type: 'note', excludePrivate: true }, { indexMode: 'btree_gin' })!;
    expect(cfCount.chunkDriven).toBe(true);
    expect(cfCount.sql).toContain('FROM chunk_fts cf');
    expect(cfCount.sql).toContain('cf.source_id =');
    expect(cfCount.sql).toContain('cf.page_type =');
    expect(cfCount.sql).toContain('p.source_id =');
    expect(cfCount.sql).toContain('p.type =');

    const cfPages = buildKeywordPagesStatement('alpha', { sourceIds: ['src-a'], types: ['note'], excludePrivate: true }, { limit: 10 }, { indexMode: 'btree_gin' })!;
    expect(cfPages.chunkDriven).toBe(true);
    expect(cfPages.sql).toContain('FROM chunk_fts cf');
    expect(cfPages.sql).toContain('cf.source_id = ANY(');
    expect(cfPages.sql).toContain('cf.page_type = ANY(');
    expect(cfPages.sql).toContain('p.source_id = ANY(');
    expect(cfPages.sql).toContain('p.type = ANY(');

    // keywordPhrase: true on chunk_fts must emit cf.search_vector, never cc.search_vector inside the cf CTE
    const cfPhrase = buildKeywordPagesStatement('alpha beta', { keywordPhrase: true }, { limit: 10 }, { indexMode: 'btree_gin' })!;
    expect(cfPhrase.sql).toContain('cf.search_vector @@ phraseto_tsquery');
    expect(cfPhrase.sql).not.toContain('cc.search_vector @@ phraseto_tsquery');
  });

  test('parseRepairArgs validates chunk-fts --batch-size boundaries and accepts valid values', () => {
    expect(parseRepairArgs(['chunk-fts']).kind).toBe('chunk-fts');
    expect(parseRepairArgs(['chunk-fts', '--apply', '--batch-size', '2000'])).toMatchObject({ kind: 'chunk-fts', apply: true, batchSize: 2000 });
    expect(parseRepairArgs(['chunk-fts', '--batch-size', '100']).batchSize).toBe(100);
    expect(parseRepairArgs(['chunk-fts', '--batch-size', '10000']).batchSize).toBe(10_000);
    for (const bad of ['0', '99', '10001', '-5', 'abc']) {
      expect(() => parseRepairArgs(['chunk-fts', '--batch-size', bad])).toThrow(/between 100 and 10000/);
    }
  });

  test('PGLite stays completely untouched (no chunk_fts table, no-op builder & repair)', async () => {
    const pglite = new PGLiteEngine();
    await pglite.connect({});
    await pglite.initSchema();
    try {
      const [tbl] = await pglite.executeRaw<{ exists: boolean }>(`SELECT to_regclass('chunk_fts') IS NOT NULL AS exists`);
      expect(tbl?.exists).toBe(false);
      expect((await resolveChunkFtsRouting(pglite)).active).toBe(false);
      expect((await buildChunkFtsProjection(pglite)).status).toBe('skipped');
      expect((await inspectChunkFtsStatus(pglite)).state).toBe('not_applicable');
      const logs: string[] = [];
      const spy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
      try {
        await runRepairChunkFtsCommand(pglite, { apply: false, json: true });
      } finally {
        spy.mockRestore();
      }
      expect(JSON.parse(logs.join('\n'))).toMatchObject({ kind: 'chunk-fts', status: 'skipped', reason: 'not_postgres' });
    } finally {
      await pglite.disconnect();
    }
  }, 60_000);

  test('Pass 2 unit regressions: B1 Rust relationExists, B5 in-tx config peek, B6 ReservedSql savepoint, B9 stale-tolerant routingKey', async () => {
    // B1 & Pass 2 C1/Opus#9: Rust relationExists retains all pre-existing relations (incl. file_migration_ledger) and excludes only chunk_fts;
    // GRADUATION_INVENTORY config.rowFilter excludes every CHUNK_FTS_SEED_CONFIG_KEYS entry (incl. reconcile_pass_clean).
    expect(await rustRelationExists({} as never, 'pages')).toBe(true);
    expect(await rustRelationExists({} as never, 'facts')).toBe(true);
    expect(await rustRelationExists({} as never, 'people_promotion_receipts')).toBe(true);
    expect(await rustRelationExists({} as never, 'file_migration_ledger')).toBe(true);
    expect(await rustRelationExists({} as never, 'chunk_fts')).toBe(false);
    const cfgInv = GRADUATION_INVENTORY.entries.find(e => e.relation === 'config');
    for (const k of CHUNK_FTS_SEED_CONFIG_KEYS) {
      expect(cfgInv?.rowFilter).toContain(`'${k}'`);
    }

    // B5 & B6: inside an open transaction + unpopulated withRequestConfigSnapshot, resolveChunkFtsRouting
    // must NOT call engine.getAllConfig() (2nd pool conn deadlock) and must NOT call db.transaction() on ReservedSql.
    let getAllConfigCalls = 0;
    let txCalls = 0;
    const sqls: string[] = [];
    const fakeCatalog = [{
      use_flag: 'on',
      state: 'ready',
      index_mode: 'btree_gin',
      candidate_cap: null,
      table_exists: true,
      selectable: true,
      rls_active: false,
      rls_readable: true,
      index_valid: true,
      index_is_composite: true,
      legacy_fts_index_valid: true,
      has_source_chunks: true,
    }];
    const fakeEngine = {
      kind: 'postgres',
      getConfig: async () => null,
      getAllConfig: async () => { getAllConfigCalls++; return {}; },
      executeRaw: async <T,>() => fakeCatalog as unknown as T[],
    };
    const fakeReservedDb = {
      transaction: () => { txCalls++; throw new TypeError('conn.begin is not a function'); },
      unsafe: async <T,>(s: string): Promise<T[]> => {
        sqls.push(s);
        if (s.includes('FROM chunk_fts')) return [{ ok: true }] as unknown as T[];
        if (s.includes('pg_catalog.to_regclass')) return fakeCatalog as unknown as T[];
        return [] as T[];
      },
    };
    const routing = await withRequestConfigSnapshot(fakeEngine, () =>
      resolveChunkFtsRouting(fakeEngine, fakeReservedDb, undefined, { inTransaction: true }),
    );
    expect(routing.active).toBe(true);
    expect(routing.indexMode).toBe('btree_gin');
    expect(getAllConfigCalls).toBe(0);
    expect(txCalls).toBe(0);
    expect(sqls.some(s => s === 'SAVEPOINT gbrain_cf_probe')).toBe(true);

    // B9: peekChunkFtsRoutingKey stays stale-tolerant past 15s TTL, honors kill switch, and returns 'probe' after invalidation
    expect(peekChunkFtsRoutingKey(fakeEngine)).toBe('btree_gin:50000');
    const origNow = Date.now;
    try {
      Date.now = () => origNow() + 60_000;
      expect(peekChunkFtsRouting(fakeEngine)).toBeUndefined();
      expect(peekChunkFtsRoutingKey(fakeEngine)).toBe('btree_gin:50000');
      expect(peekChunkFtsRoutingKey(fakeEngine, { use_chunk_fts: 'off' })).toBe('legacy');
    } finally {
      Date.now = origNow;
    }
    invalidateChunkFtsReadiness(fakeEngine);
    expect(peekChunkFtsRoutingKey(fakeEngine)).toBe('probe');
  });

  test('startup pool-seed + snapshot-aware cold probe: zero extra round trips, zero FROM config, prototype getter safe', async () => {
    const {
      adoptChunkFtsPoolSeed,
      seedChunkFtsReadinessFromPool,
      resolveChunkFtsRouting,
      peekChunkFtsRouting,
      invalidateChunkFtsReadiness,
      maybeInvalidateChunkFtsForRawSql,
    } = await import('../../src/core/postgres-engine/chunk-fts-readiness.ts');
    const { withRequestConfigSnapshot } = await import('../../src/core/config-snapshot.ts');

    // 1. Prototype getter throwing (mirrors PostgresEngine.prototype.sql when unconnected) must not break invalidation or peek
    class UnconnectedLike {
      kind = 'postgres' as const;
      get sql(): never { throw new Error('connect() has not been called'); }
    }
    const unconnected = new UnconnectedLike();
    expect(() => invalidateChunkFtsReadiness(unconnected)).not.toThrow();
    expect(peekChunkFtsRouting(unconnected)).toBeUndefined();

    // 2. Pool startup seed populates readiness for scopeKey='' with 0 SQL round trips, and invalidation clears it
    const poolToken = {};
    seedChunkFtsReadinessFromPool(poolToken, {
      cf_use_flag: 'on',
      cf_state: 'ready',
      cf_index_mode: 'btree_gin',
      cf_candidate_cap: '50000',
      cf_table_exists: true,
      cf_selectable: true,
      cf_rls_active: false,
      cf_rls_readable: true,
      cf_index_valid: true,
      cf_index_is_composite: true,
      cf_legacy_fts_index_valid: true,
      cf_has_source_chunks: true,
      cf_has_projection_rows: true,
    });
    const seededSqls: string[] = [];
    const seededEngine = {
      kind: 'postgres' as const,
      sql: poolToken,
      async getConfig() { return null; },
      async getAllConfig() { return { 'search.use_chunk_fts': 'on', 'search.chunk_fts_state': 'ready' }; },
      async executeRaw<T>(q: string): Promise<T[]> {
        seededSqls.push(q);
        if (q.includes('FROM chunk_fts')) return [{ ok: true }] as unknown as T[];
        return [{
          use_flag: null, state: null, index_mode: null, candidate_cap: null,
          table_exists: true, selectable: true, rls_active: false, rls_readable: true,
          index_valid: true, index_is_composite: true, legacy_fts_index_valid: true, has_source_chunks: true,
        }] as unknown as T[];
      },
    };
    adoptChunkFtsPoolSeed(seededEngine, poolToken);
    const warm = await withRequestConfigSnapshot(seededEngine, () => resolveChunkFtsRouting(seededEngine));
    expect(warm.active).toBe(true);
    expect(warm.indexMode).toBe('btree_gin');
    expect(seededSqls).toHaveLength(0);

    // 3. Ordinary SELECT / SET jit does not invalidate, while SET ROLE invalidates engine + shared pool seed
    maybeInvalidateChunkFtsForRawSql(seededEngine, 'SET jit = on');
    expect(peekChunkFtsRouting(seededEngine)?.active).toBe(true);
    maybeInvalidateChunkFtsForRawSql(seededEngine, 'SET ROLE query_contract_probe');
    expect(peekChunkFtsRouting(seededEngine)).toBeUndefined();
    const borrowerEngine = { kind: 'postgres' as const };
    adoptChunkFtsPoolSeed(borrowerEngine, poolToken);
    expect(peekChunkFtsRouting(borrowerEngine)).toBeUndefined();

    // 4. After invalidation, cold probe under an active request config snapshot uses NO-CONFIG SQL (zero FROM config)
    const cold = await withRequestConfigSnapshot(seededEngine, () => resolveChunkFtsRouting(seededEngine));
    expect(cold.active).toBe(true);
    expect(seededSqls.length).toBeGreaterThan(0);
    expect(seededSqls.some(s => /\bFROM\s+config\b/i.test(s))).toBe(false);
  });

  test('p12 regressions: bounded preRouting timeout/abort/negative-cache, fresh rerun routing, single-statement btree_gin seqscan', async () => {
    expect(parseChunkFtsTimeoutMs('3000ms')).toBe(3000);
    expect(parseChunkFtsTimeoutMs('5s')).toBe(5000);
    expect(parseChunkFtsTimeoutMs('0')).toBeUndefined();
    expect(parseChunkFtsTimeoutMs('invalid')).toBeUndefined();

    // 1. Total end-to-end deadline (tighter of withReadDeadline & keyword timeout) + pool-wait abort + injected-clock deduction across probes
    let clock = 1_000_000;
    const tightDeadline = clock + 600;
    const attemptDl = withReadDeadline(tightDeadline, () => computeChunkFtsAttemptDeadline('2500ms', clock));
    expect(attemptDl).toBe(tightDeadline);
    expect(remainingChunkFtsTimeout('2500ms', attemptDl, clock + 450)).toBe('150ms');
    let expiredErr: unknown;
    try { remainingChunkFtsTimeout('2500ms', attemptDl, clock + 600); } catch (e) { expiredErr = e; }
    expect(isKeywordStatementTimeout(expiredErr)).toBe(true);
    expect(isTimeoutError(expiredErr)).toBe(true);
    expect(isGenuineStatementTimeout(expiredErr)).toBe(false);

    const observedOpts: Array<Record<string, unknown> | undefined> = [];
    const ac = new AbortController();
    const bounded = makeBoundedChunkFtsExecutor({
      sql: { reserve: () => Promise.resolve({}) },
      executeRaw: async <T>(_sql: string, _params?: unknown[], opts?: Record<string, unknown>) => {
        observedOpts.push(opts);
        return [] as T[];
      },
    }, '2500ms', attemptDl, () => clock);
    await withReadDeadline(tightDeadline, () => withRequestSignal(ac.signal, async () => {
      await bounded.executeRaw('SELECT 1');
      clock += 400; // Probe 1 + pool wait consumed 400ms of the 600ms end-to-end budget
      await bounded.executeRaw('SELECT 2');
    }));
    expect(bounded.probed).toBe(true);
    expect(observedOpts).toHaveLength(2);
    expect(observedOpts[0]?.timeoutMs).toBe(600);
    expect(observedOpts[0]?.deadlineAt).toBe(tightDeadline);
    expect(observedOpts[0]?.jitOff).toBe(true);
    expect(observedOpts[0]?.pipeline).toBe(true);
    expect(observedOpts[1]?.timeoutMs).toBe(200);
    expect(observedOpts[1]?.deadlineAt).toBe(tightDeadline);
    const forwardedSig = observedOpts[1]?.signal as AbortSignal | undefined;
    expect(forwardedSig?.aborted).toBe(false);
    ac.abort();
    expect(forwardedSig?.aborted).toBe(true);
    // Pre-aborted request fails fast BEFORE touching executeRaw/pool
    await expect(withRequestSignal(ac.signal, () => bounded.executeRaw('SELECT 3'))).rejects.toThrow();
    expect(observedOpts).toHaveLength(2);
    // Expired end-to-end deadline fails fast BEFORE touching executeRaw/pool: degrades as timeout in keyword/hybrid without poisoning negative cache or readiness cache
    clock += 250;
    let probeExpiredErr: unknown;
    try { await bounded.executeRaw('SELECT 4'); } catch (e) { probeExpiredErr = e; }
    expect(isKeywordStatementTimeout(probeExpiredErr)).toBe(true);
    expect(isTimeoutError(probeExpiredErr)).toBe(true);
    expect(isGenuineStatementTimeout(probeExpiredErr)).toBe(false);
    expect(observedOpts).toHaveLength(2);

    // Mid-probe deadline expiry between catalog probe and nonempty probe MUST rethrow and NOT poison the 15s readiness cache
    let splitClock = 2_000_000;
    let splitCatalogCalls = 0;
    const splitEngine = {
      kind: 'postgres',
      sql: { reserve: () => Promise.resolve({}) },
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      executeRaw: async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
        if (sql.includes('idx_chunk_fts_l8b')) {
          splitCatalogCalls++;
          splitClock += 700; // exhausts 500ms budget before second probe starts
          return [{
            use_flag: 'on', state: 'ready', index_mode: 'btree_gin', candidate_cap: null,
            table_exists: true, selectable: true, rls_active: false, rls_readable: true,
            index_valid: true, index_is_composite: true, legacy_fts_index_valid: true, has_source_chunks: true,
          }] as unknown as T[];
        }
        return [{ ok: true }] as unknown as T[];
      },
    };
    const splitExec = makeBoundedChunkFtsExecutor(splitEngine, '500ms', splitClock + 500, () => splitClock);
    await expect(resolveChunkFtsRouting(splitEngine, splitExec, undefined, { inTransaction: false, peekConfigOnly: true })).rejects.toThrow(/deadline exceeded/);
    expect(splitCatalogCalls).toBe(1);
    expect(peekChunkFtsRouting(splitEngine)).toBeUndefined();

    // Plain-Error abort reason between catalog and nonempty probe wraps as AbortError and never poisons readiness cache
    const plainAc = new AbortController();
    const plainEngine = {
      kind: 'postgres',
      sql: { reserve: () => Promise.resolve({}) },
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      executeRaw: async <T = Record<string, unknown>>(sql: string): Promise<T[]> => {
        if (sql.includes('idx_chunk_fts_l8b')) {
          plainAc.abort(new Error('scoped_timeout'));
          return [{
            use_flag: 'on', state: 'ready', index_mode: 'btree_gin', candidate_cap: null,
            table_exists: true, selectable: true, rls_active: false, rls_readable: true,
            index_valid: true, index_is_composite: true, legacy_fts_index_valid: true, has_source_chunks: true,
          }] as unknown as T[];
        }
        return [{ ok: true }] as unknown as T[];
      },
    };
    const plainExec = makeBoundedChunkFtsExecutor(plainEngine, '2500ms');
    await expect(withRequestSignal(plainAc.signal, () => resolveChunkFtsRouting(plainEngine, plainExec, undefined, { inTransaction: false, peekConfigOnly: true }))).rejects.toMatchObject({ name: 'AbortError' });
    expect(peekChunkFtsRouting(plainEngine)).toBeUndefined();

    // source_rls_blocks_projection fails closed to content_chunks ('source_rls_mismatch') without touching chunk_fts
    const rlsMismatchEngine = {
      kind: 'postgres',
      getConfig: async () => null,
      getAllConfig: async () => ({}),
      executeRaw: async <T = Record<string, unknown>>(): Promise<T[]> => [{
        use_flag: 'on', state: 'ready', index_mode: 'btree_gin', candidate_cap: null,
        table_exists: true, selectable: true, rls_active: false, rls_readable: true,
        index_valid: true, index_is_composite: true, legacy_fts_index_valid: true,
        has_source_chunks: true, source_rls_blocks_projection: true,
      }] as unknown as T[],
    };
    const rlsMismatch = await resolveChunkFtsRouting(rlsMismatchEngine);
    expect(rlsMismatch.active).toBe(false);
    expect(rlsMismatch.reason).toBe('source_rls_mismatch');

    // Fast catalog probe (<50ms) without ambient withReadDeadline preserves exact base timeout ('1000ms' / '1s'); >=50ms deducts strictly
    expect(remainingChunkFtsTimeout('1000ms', clock + 1000, clock + 12)).toBe('1000ms');
    expect(remainingChunkFtsTimeout('1000ms', clock + 1000, clock + 80)).toBe('920ms');

    // Real runBoundedStatement path: stalled sql.reserve() aborts via AbortSignal when caller cancels (zero hang, zero negative-cache pollution)
    const stallAc = new AbortController();
    const reserveStallEngine = new PostgresEngineClass();
    let reserveCalled = false;
    Object.assign(reserveStallEngine as unknown as Record<string, unknown>, {
      _sql: {
        reserve: () => {
          reserveCalled = true;
          stallAc.abort();
          return new Promise(() => {}); // never resolves unless reserveWithCancellation aborts on signal
        },
      },
      _connectionStyle: 'instance',
      _savedConfig: { keyword_statement_timeout_ms: 2500 },
      registerBeforeDisconnect: () => () => {},
      getAllConfig: async () => { throw new Error('peekConfigOnly must not call unbounded getAllConfig'); },
    });
    await expect(withRequestSignal(stallAc.signal, () => reserveStallEngine.searchKeyword('gamma', { keywordTimeoutCache: true }))).rejects.toThrow(/abort/i);
    expect(reserveCalled).toBe(true);
    // AbortError must NOT enter keywordTimeouts negative cache; a fresh non-aborted request is not skipped
    const freshAc = new AbortController();
    freshAc.abort();
    await expect(withRequestSignal(freshAc.signal, () => reserveStallEngine.searchKeyword('gamma', { keywordTimeoutCache: true }))).rejects.not.toBeInstanceOf(KeywordSkippedAfterTimeoutError);

    // Without sql.reserve, falls back to { jitOff: true } without timeoutMs
    const fallbackOpts: Array<Record<string, unknown> | undefined> = [];
    const fallbackExec = makeBoundedChunkFtsExecutor({
      executeRaw: async <T>(_sql: string, _params?: unknown[], opts?: Record<string, unknown>) => {
        fallbackOpts.push(opts);
        return [] as T[];
      },
    }, '2500ms');
    await (fallbackExec as { executeRaw: (s: string) => Promise<unknown[]> }).executeRaw('SELECT 1');
    expect(fallbackOpts).toEqual([{ jitOff: true }]);

    // 2. Cold preRouting timeout (57014) enters keywordTimeouts negative cache; second call skips without re-probing
    // The clock is held: the probe gets what is left of its 2500 ms, so one millisecond spent on the way there made it 2499, and
    // the stub's failed expectation then read as a failed probe.
    let probeCalls = 0;
    const timeoutEngine = new PostgresEngineClass();
    Object.assign(timeoutEngine as unknown as Record<string, unknown>, {
      _sql: { reserve: () => Promise.resolve({}) },
      _connectionStyle: 'instance',
      _savedConfig: { keyword_statement_timeout_ms: 2500 },
      registerBeforeDisconnect: () => () => {},
      keywordTimeouts: new KeywordTimeoutNegativeCache(Date.now, () => () => {}, () => false),
      getConfig: async (key: string) => (key === 'search.keyword_timeout_negative_cache_seconds' ? '60' : null),
      executeRaw: async (sql: string, _params?: unknown[], opts?: { timeoutMs?: number; jitOff?: boolean }) => {
        if (sql.includes('idx_chunk_fts_l8b')) {
          probeCalls++;
          expect(opts?.timeoutMs).toBe(2500);
          expect(opts?.jitOff).toBe(true);
          throw Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' });
        }
        return [];
      },
    });
    const heldAt = Date.now();
    const heldClock = spyOn(Date, 'now').mockImplementation(() => heldAt);
    try {
      await expect(timeoutEngine.searchKeyword('alpha', { keywordTimeoutCache: true })).rejects.toThrow('statement timeout');
    } finally {
      heldClock.mockRestore();
    }
    expect(probeCalls).toBe(1);
    await expect(timeoutEngine.searchKeyword('alpha', { keywordTimeoutCache: true })).rejects.toBeInstanceOf(KeywordSkippedAfterTimeoutError);
    expect(probeCalls).toBe(1);

    // 3. Background re-run re-resolves routing fresh instead of reusing stale preRouting; btree_gin + type filter sends 1 settings statement
    let readyNow = false;
    let scheduledRerun: (() => Promise<void>) | null = null;
    let resolveRerun!: () => void;
    const rerunCompleted = new Promise<void>(resolve => { resolveRerun = resolve; });
    const txStatements: Array<{ sql: string; params: unknown[] }>[] = [];
    const rerunEngine = new PostgresEngineClass();
    Object.assign(rerunEngine as unknown as Record<string, unknown>, {
      _sql: {
        begin: async (_opts: unknown, cb?: (tx: unknown) => Promise<unknown>) => {
          const fn = typeof _opts === 'function' ? _opts : cb!;
          const stmts: Array<{ sql: string; params: unknown[] }> = [];
          txStatements.push(stmts);
          const tx = {
            unsafe: (sql: string, params: unknown[] = []) => {
              stmts.push({ sql, params });
              if (!readyNow && sql.includes('FROM content_chunks')) {
                return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
              }
              if (readyNow && sql.includes('FROM chunk_fts cf')) resolveRerun();
              return Promise.resolve(sql.includes('set_config') ? [{ set_config: '' }] : []);
            },
          };
          return fn(tx);
        },
      },
      _connectionStyle: 'instance',
      _savedConfig: { keyword_statement_timeout_ms: 2500 },
      registerBeforeDisconnect: () => () => {},
      keywordTimeouts: new KeywordTimeoutNegativeCache(
        Date.now,
        (fn) => { scheduledRerun = fn as () => Promise<void>; return () => {}; },
        () => true,
      ),
      getConfig: async (key: string) => (key === 'search.keyword_timeout_negative_cache_seconds' ? '60' : null),
      executeRaw: async (sql: string) => {
        if (sql.includes('idx_chunk_fts_l8b')) {
          return [{
            use_flag: 'on',
            state: readyNow ? 'ready' : 'building',
            index_mode: readyNow ? 'btree_gin' : null,
            candidate_cap: null,
            table_exists: true,
            selectable: true,
            rls_active: false,
            rls_readable: true,
            index_valid: readyNow,
            index_is_composite: readyNow,
            legacy_fts_index_valid: true,
            has_source_chunks: true,
          }];
        }
        if (sql.includes('FROM chunk_fts')) return [{ ok: true }];
        return [];
      },
    });
    setKeywordTimeoutReruns(true);
    try {
      await expect(rerunEngine.searchKeyword('beta', { type: 'note', keywordTimeoutCache: true })).rejects.toThrow('statement timeout');
      expect(scheduledRerun).not.toBeNull();
      readyNow = true;
      invalidateChunkFtsReadiness(rerunEngine);
      scheduledRerun!();
      await rerunCompleted;
      const rerunTx = txStatements[txStatements.length - 1]!;
      expect(rerunTx).toHaveLength(2);
      expect(rerunTx[0]!.sql).toContain("set_config('enable_seqscan'");
      expect(rerunTx[0]!.params).toContain('off');
      expect(rerunTx[1]!.sql).toContain('FROM chunk_fts cf');
      expect(rerunTx.some(s => s.sql.includes('current_setting'))).toBe(false);
    } finally {
      setKeywordTimeoutReruns(false);
    }
  });

  test('p12 regressions: single-URL dedicated DDL sets/resets session maintenance_work_mem and tolerates 42501; skipLock never skips reconciliation', async () => {
    const ddlSqls: string[] = [];
    const runFakeBuild = async (opts: { startupWorkMem: boolean; denyWorkMem?: boolean; prevState?: string; skipLock?: boolean }) => {
      ddlSqls.length = 0;
      const cfg = new Map<string, string>([
        [CHUNK_FTS_STATE_KEY, opts.prevState ?? 'pending'],
      ]);
      const execSqls: string[] = [];
      let closed = false;
      let indexCreated = false;
      const fakeConn = {
        unsafe: async (sql: string) => {
          ddlSqls.push(sql);
          if (opts.denyWorkMem && sql.includes('SET maintenance_work_mem')) {
            throw Object.assign(new Error('permission denied to set parameter "maintenance_work_mem"'), { code: '42501' });
          }
          if (sql.includes('CREATE INDEX CONCURRENTLY')) indexCreated = true;
          if (sql.includes('pg_backend_pid')) return [{ pid: 999 }];
          return [];
        },
        release: () => {},
        discard: () => {},
      };
      const fakePool = {
        reserve: async () => fakeConn,
        unsafe: async () => [],
        options: { prepare: true },
      };
      const fakeEngine = {
        kind: 'postgres',
        sql: fakePool,
        connectionManager: {
          ddl: async () => fakePool,
          openDedicatedDdlClient: async () => ({ sql: fakePool, close: async () => { closed = true; }, startupWorkMem: opts.startupWorkMem }),
          isDirectRouteConfigured: () => true,
          describeMode: () => ({ mode: 'single' }),
        },
        getConfig: async (key: string) => cfg.get(key) ?? null,
        setConfig: async (key: string, value: string) => { cfg.set(key, value); },
        deleteConfig: async (key: string) => { cfg.delete(key); },
        withTransaction: async <T>(fn: (tx: BrainEngine) => Promise<T>) => fn(fakeEngine),
        executeRaw: async (sql: string) => {
          execSqls.push(sql);
          if (sql.includes("to_regclass('chunk_fts') IS NOT NULL AS exists")) return [{ exists: true }];
          if (sql.includes('pg_extension') || sql.includes('pg_available_extensions')) return [{ installed: true, available: true }];
          if (sql.includes('pg_catalog.pg_index')) return indexCreated ? [{ valid: true, building: false, is_composite: true }] : [];
          if (sql.includes('AS hi')) return [{ hi: 0 }];
          if (sql.includes('AS xmin')) return [{ xmin: '1' }];
          if (sql.includes('AS xmax')) return [{ xmax: '1' }];
          if (sql.includes('AS missing')) return [{ missing: 0, drifted: 0, null_vector: 0 }];
          if (sql.includes('AS exceeds')) return [{ exceeds: false }];
          return [{ n: 0 }];
        },
      } as unknown as BrainEngine;
      const res = await buildChunkFtsProjection(fakeEngine, { skipLock: opts.skipLock });
      return { res, closed, execSqls, ddlSqls: [...ddlSqls], cfg };
    };

    // 1. Single-URL dedicated client (startupWorkMem: false): runs SET + RESET maintenance_work_mem around CREATE INDEX CONCURRENTLY
    const singleUrl = await runFakeBuild({ startupWorkMem: false, prevState: 'pending', skipLock: true });
    expect(singleUrl.res.status).toBe('ready');
    expect(singleUrl.closed).toBe(true);
    const setIdx = singleUrl.ddlSqls.findIndex(s => s.includes("SET maintenance_work_mem = '256MB'"));
    const createIdx = singleUrl.ddlSqls.findIndex(s => s.includes('CREATE INDEX CONCURRENTLY'));
    const resetIdx = singleUrl.ddlSqls.findIndex(s => s.includes('RESET maintenance_work_mem'));
    const resetTimeoutIdx = singleUrl.ddlSqls.findIndex(s => s.includes('RESET statement_timeout'));
    expect(setIdx).toBeGreaterThanOrEqual(0);
    expect(createIdx).toBeGreaterThan(setIdx);
    expect(resetIdx).toBeGreaterThan(createIdx);
    expect(resetTimeoutIdx).toBeGreaterThan(createIdx);

    // 2. Restricted role (42501 on SET maintenance_work_mem): still completes CREATE INDEX CONCURRENTLY without RESET
    const denied = await runFakeBuild({ startupWorkMem: false, denyWorkMem: true, prevState: 'pending', skipLock: true });
    expect(denied.res.status).toBe('ready');
    expect(denied.ddlSqls.some(s => s.includes('CREATE INDEX CONCURRENTLY'))).toBe(true);
    expect(denied.ddlSqls.some(s => s.includes('RESET maintenance_work_mem'))).toBe(false);

    // 3. Explicit directUrl (startupWorkMem: true): startup packet already set maintenance_work_mem, so no redundant session SET
    const directUrl = await runFakeBuild({ startupWorkMem: true, prevState: 'pending', skipLock: true });
    expect(directUrl.res.status).toBe('ready');
    expect(directUrl.ddlSqls.some(s => s.includes('maintenance_work_mem'))).toBe(false);

    // 4. skipLock: true with prevState = 'indexing' MUST NOT skip two-pass reconciliation, AND must demote state to 'building' if reconciliation stops early
    const skipLockIndexing = await runFakeBuild({ startupWorkMem: false, prevState: 'indexing', skipLock: true });
    expect(skipLockIndexing.res.status).toBe('ready');
    expect(skipLockIndexing.res.reconcilePasses).toBeGreaterThanOrEqual(2);
    const abortedAc = new AbortController();
    abortedAc.abort();
    const cfgDemote = new Map<string, string>([[CHUNK_FTS_STATE_KEY, 'indexing']]);
    const demoteEngine = {
      kind: 'postgres',
      getConfig: async (key: string) => cfgDemote.get(key) ?? null,
      setConfig: async (key: string, value: string) => { cfgDemote.set(key, value); },
      deleteConfig: async (key: string) => { cfgDemote.delete(key); },
      executeRaw: async (sql: string) => (sql.includes("to_regclass('chunk_fts') IS NOT NULL AS exists") ? [{ exists: true }] : [{ hi: 100 }]),
    } as unknown as BrainEngine;
    const demoted = await buildChunkFtsProjection(demoteEngine, { skipLock: true, signal: abortedAc.signal });
    expect(demoted.status).toBe('in_progress');
    expect(cfgDemote.get(CHUNK_FTS_STATE_KEY)).toBe('building');

    // 5. Single-URL ConnectionManager reports no separate direct DDL route so openDedicatedDdlClient avoids startup maintenance_work_mem (PgBouncer 08P01 safe)
    const cm = new ConnectionManager({ url: 'postgres://localhost:5432/gbrain', settingsConnection: true });
    expect(cm.hasDirectDdlRoute()).toBe(false);
    await cm.disconnect();
  });
});

(hasDatabase() ? describe : describe.skip)('chunk_fts Postgres 16 projection E2E', () => {
  let engine: PostgresEngine;
  let close: () => Promise<void>;
  let dbUrl: string;
  let admin: ReturnType<typeof postgres>;

  async function seedPage(opts: {
    sourceId: string;
    slug: string;
    type: string;
    title: string;
    chunks: Array<{ text: string; source?: string; modality?: string; language?: string; symbolType?: string; bodyGen?: number | null }>;
    frontmatter?: Record<string, unknown>;
    deletedAt?: string | null;
    chunkerVersion?: number;
    bodyStorage?: 'inline' | 'segmented';
    bodyGeneration?: number;
    sealed?: boolean;
  }): Promise<number> {
    const rev = randomUUID();
    const isSeg = opts.bodyStorage === 'segmented';
    const [page] = await engine.executeRaw<{ id: number }>(
      `INSERT INTO pages (
         source_id, slug, type, title, compiled_truth, timeline, body_bytes, body_flags, frontmatter, deleted_at,
         knowledge_revision, text_projection_revision, chunker_version, body_storage, body_generation
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8::text::jsonb, $9::text::jsonb, $10::timestamptz, $11::uuid, $12::uuid, $13, $14, $15)
       RETURNING id`,
      [
        opts.sourceId,
        opts.slug,
        opts.type,
        opts.title,
        isSeg ? null : (opts.chunks[0]?.text ?? 'body'),
        isSeg ? null : '',
        isSeg ? 128 : null,
        isSeg ? JSON.stringify({ has_protected: false }) : null,
        JSON.stringify(opts.frontmatter ?? {}),
        opts.deletedAt ?? null,
        rev,
        opts.sealed === false ? null : rev,
        opts.chunkerVersion ?? 4,
        opts.bodyStorage ?? 'inline',
        opts.bodyGeneration ?? 0,
      ],
    );
    const pageId = page!.id;
    for (let i = 0; i < opts.chunks.length; i++) {
      const c = opts.chunks[i]!;
      await engine.executeRaw(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality, language, symbol_type, body_generation)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [pageId, i, c.text, c.source ?? 'compiled_truth', c.modality ?? 'text', c.language ?? null, c.symbolType ?? null, c.bodyGen ?? null],
      );
    }
    return pageId;
  }

  async function explainNodes(sql: string, params: unknown[] = []): Promise<PlanNode[]> {
    const [row] = await engine.transaction(async tx => {
      await tx.executeRaw(`SET LOCAL work_mem = '32MB'`);
      await tx.executeRaw(`SET LOCAL enable_seqscan = off`);
      return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (ANALYZE, FORMAT JSON) ${sql}`, params);
    });
    return flattenPlan(row!['QUERY PLAN'][0]!.Plan);
  }

  beforeAll(async () => {
    const pg = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    engine = pg.engine;
    close = pg.close;
    dbUrl = pg.databaseUrl;
    admin = postgres(dbUrl, { max: 4, prepare: false, onnotice: () => {} });
    noteSchemaVersion(engine, Number(await engine.getConfig('version') ?? 354));
    await engine.executeRaw(`INSERT INTO sources (id, name, archived) VALUES ('src-a', 'Source A', false), ('src-b', 'Source B', false), ('src-arch', 'Archived Source', true) ON CONFLICT (id) DO NOTHING`);
  }, 180_000);

  afterAll(async () => {
    await admin?.end({ timeout: 5 }).catch(() => {});
    await close?.();
  });

  test('(a) empty-brain v354 inline fast-path, schema invariants, STORAGE MAIN, compression, FK cascade, pinned search_path, zero sources triggers', async () => {
    const status = await inspectChunkFtsStatus(engine);
    expect(status.tableExists).toBe(true);
    expect(status.state).toBe('ready');
    expect(status.indexExists).toBe(true);
    expect(status.indexValid).toBe(true);
    expect(status.indexIsComposite).toBe(true);
    expect(status.indexMode).toBe('btree_gin');

    // STORAGE MAIN + lz4 or pglz compression on search_vector
    const [colMeta] = await engine.executeRaw<{ attstorage: string; attcompression: string }>(
      `SELECT attstorage::text, attcompression::text FROM pg_attribute
        WHERE attrelid = 'chunk_fts'::regclass AND attname = 'search_vector'`,
    );
    expect(colMeta?.attstorage).toBe('m');
    expect(['l', 'p', '']).toContain(colMeta?.attcompression ?? '');

    // Native ON DELETE CASCADE FK to content_chunks
    const [fk] = await engine.executeRaw<{ def: string }>(
      `SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid = 'chunk_fts'::regclass AND contype = 'f'`,
    );
    expect(fk?.def).toContain('REFERENCES content_chunks(id) ON DELETE CASCADE');

    // Zero triggers on sources table for chunk_fts
    const srcTriggers = await engine.executeRaw<{ tgname: string }>(
      `SELECT tgname FROM pg_trigger WHERE tgrelid = 'sources'::regclass AND tgname LIKE '%chunk_fts%'`,
    );
    expect(srcTriggers).toEqual([]);

    // Pinned search_path = pg_catalog, public, pg_temp on both trigger functions
    const fns = await engine.executeRaw<{ proname: string; proconfig: string[] }>(
      `SELECT proname, proconfig FROM pg_proc
        WHERE pronamespace = current_schema()::regnamespace
          AND proname IN ('gbrain_chunk_fts_sync_chunk', 'gbrain_chunk_fts_sync_page_routing')
        ORDER BY proname`,
    );
    expect(fns.length).toBe(2);
    for (const f of fns) {
      expect(f.proconfig).toContain('search_path=pg_catalog, public, pg_temp');
    }

    // Exactly 2 indexes on chunk_fts: PK + idx_chunk_fts_l8b
    const idxs = await engine.executeRaw<{ indexname: string }>(
      `SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'chunk_fts' ORDER BY indexname`,
    );
    expect(idxs.map(i => i.indexname)).toEqual(['chunk_fts_pkey', CHUNK_FTS_INDEX_NAME]);
  });

  test('(b) frozen-snapshot exact Top-10 parity (maxAbsScoreDiff === 0) across all 6 read sites + idx_chunk_fts_l8b plan proof', async () => {
    const corp = [
      { sourceId: 'src-a', slug: 'originals/acme-alpha', type: 'note', title: 'Acme Alpha', chunks: [
        { text: 'quokka ledger architecture deployment benchmark pipeline alpha', source: 'compiled_truth' },
        { text: 'quokka secondary timeline note alpha details', source: 'timeline' },
      ] },
      { sourceId: 'src-a', slug: 'companies/acme-example', type: 'company', title: 'Acme Example', chunks: [
        { text: 'quokka quokka company roadmap quarterly metrics deployment', source: 'compiled_truth' },
      ] },
      { sourceId: 'src-b', slug: 'people/alice-example', type: 'person', title: 'Alice Example', chunks: [
        { text: 'quokka engineer working on typescript compiler deployment', source: 'compiled_truth', language: 'typescript', symbolType: 'function' },
      ] },
      { sourceId: 'src-b', slug: 'notes/beta-rare', type: 'note', title: 'Beta Rare', chunks: [
        { text: 'zephyrquartz unique rare lexical token for or fallback ranking', source: 'compiled_truth' },
      ] },
      { sourceId: 'src-a', slug: 'notes/gamma-common', type: 'note', title: 'Gamma Common', chunks: [
        { text: 'quokka common word repeated quokka quokka quokka', source: 'compiled_truth' },
      ] },
    ];
    for (const p of corp) await seedPage(p);
    await engine.executeRaw('ANALYZE pages; ANALYZE content_chunks; ANALYZE chunk_fts;');

    const compare = async <T extends { slug: string; chunk_id: number; score: number }>(
      label: string,
      fn: () => Promise<T[]>,
    ) => {
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      const onRows = await fn();
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
      const offRows = await fn();
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      expect(() => JSON.stringify(onRows), `${label} JSON serializable (no BigInt)`).not.toThrow();
      for (const r of onRows) expect(typeof r.chunk_id, `${label} chunk_id number`).toBe('number');
      expect(onRows.map(r => `${r.slug}#${r.chunk_id}`), label).toEqual(offRows.map(r => `${r.slug}#${r.chunk_id}`));
      let maxDiff = 0;
      for (let i = 0; i < onRows.length; i++) {
        maxDiff = Math.max(maxDiff, Math.abs(onRows[i]!.score - offRows[i]!.score));
      }
      expect(maxDiff, `${label} maxAbsScoreDiff`).toBe(0);
      return onRows;
    };

    const strict = await compare('searchKeyword strict', () => engine.searchKeyword('quokka', { limit: 10 }));
    expect(strict.length).toBeGreaterThanOrEqual(4);
    await compare('searchKeyword sourceId', () => engine.searchKeyword('quokka', { sourceId: 'src-a', limit: 10 }));
    await compare('searchKeyword sourceIds', () => engine.searchKeyword('quokka', { sourceIds: ['src-a', 'src-b'], limit: 10 }));
    await compare('searchKeyword type', () => engine.searchKeyword('quokka', { type: 'company', limit: 10 }));
    await compare('searchKeyword types', () => engine.searchKeyword('quokka', { types: ['note', 'person'], limit: 10 }));
    await compare('searchKeyword detail=low', () => engine.searchKeyword('quokka', { detail: 'low', limit: 10 }));
    await compare('searchKeyword detail=high', () => engine.searchKeyword('quokka', { detail: 'high', limit: 10 }));
    await compare('searchKeyword language+symbolKind', () => engine.searchKeyword('quokka', { language: 'typescript', symbolKind: 'function', limit: 10 }));
    await compare('searchKeyword keywordPhrase', () => engine.searchKeyword('quokka benchmark', { keywordPhrase: true, limit: 10 }));
    await compare('searchKeyword OR fallback rarity', () => engine.searchKeyword('quokka zephyrquartz', { orFallback: true, limit: 10 }));
    await compare('searchKeywordChunks', () => engine.searchKeywordChunks('quokka', { limit: 10 }));
    await compare('searchKeywordChunks sourceId', () => engine.searchKeywordChunks('quokka', { sourceId: 'src-a', limit: 10 }));
    await compare('searchKeywordPages', () => engine.searchKeywordPages('quokka', undefined, { limit: 10, offset: 0 }));
    await compare('searchKeywordPages keywordPhrase', () => engine.searchKeywordPages('quokka benchmark', { keywordPhrase: true }, { limit: 10, offset: 0 }));
    await compare('searchKeywordPages sourceId+type', () => engine.searchKeywordPages('quokka', { sourceId: 'src-a', type: 'note' }, { limit: 10, offset: 0 }));

    // countKeywordPages parity
    for (const opts of [undefined, { sourceId: 'src-a' }, { sourceIds: ['src-a', 'src-b'] }, { type: 'note' }, { types: ['note', 'company'] }]) {
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      const onN = await engine.countKeywordPages('quokka', opts);
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
      const offN = await engine.countKeywordPages('quokka', opts);
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      expect(onN).toBe(offN);
    }

    // rareTermPagesSql parity
    const rareCf = await engine.executeRaw(rareTermPagesSql('english', '', true), [['quokka', 'zephyrquartz'], RARE_TERM_CHUNK_CAP]);
    const rareCc = await engine.executeRaw(rareTermPagesSql('english', '', false), [['quokka', 'zephyrquartz'], RARE_TERM_CHUNK_CAP]);
    expect(rareCf).toEqual(rareCc);

    // orTokenSharesSql parity
    const sharesCf = await engine.executeRaw(orTokenSharesSql('english', 'chunk_fts'), [['quokka', 'zephyrquartz']]);
    const sharesCc = await engine.executeRaw(orTokenSharesSql('english', 'content_chunks'), [['quokka', 'zephyrquartz']]);
    expect(sharesCf.length).toBe(sharesCc.length);

    // EXPLAIN proof that idx_chunk_fts_l8b is used for unfiltered, sourceId, sourceIds, type, types, and rareTermPagesSql
    const countPlans = [
      buildKeywordCountStatement('quokka', undefined, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { sourceId: 'src-a' }, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { sourceIds: ['src-a', 'src-b'] }, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { type: 'note' }, { indexMode: 'btree_gin' })!,
      buildKeywordCountStatement('quokka', { types: ['note', 'company'] }, { indexMode: 'btree_gin' })!,
    ];
    for (const st of countPlans) {
      const nodes = await explainNodes(st.sql, st.params);
      expect(nodes.some(n => n['Index Name'] === CHUNK_FTS_INDEX_NAME)).toBe(true);
    }
    const rareNodes = await explainNodes(rareTermPagesSql('english', '', true), [['quokka'], RARE_TERM_CHUNK_CAP]);
    expect(rareNodes.some(n => n['Index Name'] === CHUNK_FTS_INDEX_NAME)).toBe(true);
  }, 60_000);

  test('(c) full SQL EXCEPT = 0 visibility/ACL/live-mutation parity (world, owner, member, owner_only, needs_rederive, body_generation, image, knowledge_revision flip)', async () => {
    const tok = 'visparitytoken';
    // 1. World page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-world', type: 'note', title: 'World', chunks: [{ text: `${tok} public note` }] });
    // 2. Private page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-private', type: 'note', title: 'Private', frontmatter: { visibility: 'private' }, chunks: [{ text: `${tok} secret note` }] });
    // 3. Member-readable page (alice-example)
    await engine.executeRaw(`INSERT INTO access_members (id, display_name, email, kind) VALUES ('alice-example', 'Alice Example', 'alice@example.com', 'person') ON CONFLICT (id) DO NOTHING`);
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-alice', type: 'note', title: 'Alice Note', frontmatter: { readable_by: ['alice-example'] }, chunks: [{ text: `${tok} alice note` }] });
    // 3b. Owner-only source page
    await engine.executeRaw(`INSERT INTO sources (id, name, config) VALUES ('src-owner-only', 'Owner Only', '{"owner_only": true}'::jsonb) ON CONFLICT (id) DO NOTHING`);
    await seedPage({ sourceId: 'src-owner-only', slug: 'notes/vis-owner-only', type: 'note', title: 'Owner Only', chunks: [{ text: `${tok} owner only note` }] });
    // 3c. Privacy alias page (for visibility.honor_aliases true vs false)
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-alias', type: 'note', title: 'Alias Note', frontmatter: { confidentiality: 'secret' }, chunks: [{ text: `${tok} alias note` }] });
    // 4. Soft-deleted page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-deleted', type: 'note', title: 'Deleted', deletedAt: '2026-01-01T00:00:00Z', chunks: [{ text: `${tok} deleted note` }] });
    // 5. Archived source page
    await seedPage({ sourceId: 'src-arch', slug: 'notes/vis-archived', type: 'note', title: 'Archived', chunks: [{ text: `${tok} archived note` }] });
    // 6. Quarantined page
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-quarantine', type: 'note', title: 'Quarantine', frontmatter: { quarantine: true }, chunks: [{ text: `${tok} quarantined` }] });
    // 7. Image modality chunk (must never appear in text search)
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-image', type: 'note', title: 'Image', chunks: [{ text: `${tok} ocr text`, modality: 'image' }] });
    // 8. Staged future body_generation chunk (body_generation > page.body_generation -> hidden)
    await seedPage({ sourceId: 'src-a', slug: 'notes/vis-staged', type: 'note', title: 'Staged', bodyStorage: 'segmented', bodyGeneration: 1, chunks: [{ text: `${tok} staged future`, bodyGen: 2 }] });
    // 9. needs_rederive hidden page
    const rederiveId = await seedPage({ sourceId: 'src-a', slug: 'notes/vis-rederive', type: 'note', title: 'Rederive', chunks: [{ text: `${tok} needs rederive` }] });
    await engine.executeRaw(`INSERT INTO needs_rederive (derived_table, derived_id, source_id, reason) VALUES ('pages', $1, 'src-a', 'test') ON CONFLICT DO NOTHING`, [String(rederiveId)]);
    // 10. Live pages_knowledge_revision flip (unsealed -> hidden immediately without touching chunk_fts)
    const liveFlipId = await seedPage({ sourceId: 'src-a', slug: 'notes/vis-live-flip', type: 'note', title: 'Live Flip', chunks: [{ text: `${tok} live flip` }] });

    const assertExceptZero = async (label: string, fn: () => Promise<string[]>) => {
      return withEngineScope(engine, async () => {
        await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
        const onSlugs = (await fn()).sort();
        await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
        const offSlugs = (await fn()).sort();
        await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
        const onlyOn = onSlugs.filter(s => !offSlugs.includes(s));
        const onlyOff = offSlugs.filter(s => !onSlugs.includes(s));
        expect({ label, onlyOn, onlyOff }).toEqual({ label, onlyOn: [], onlyOff: [] });
        return onSlugs;
      });
    };

    // World / remote untrusted caller (honor_aliases default true + explicit false)
    const worldSlugs = await assertExceptZero('world-searchKeyword', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
    expect(worldSlugs).toContain('notes/vis-world');
    expect(worldSlugs).toContain('notes/vis-live-flip');
    expect(worldSlugs).not.toContain('notes/vis-private');
    expect(worldSlugs).not.toContain('notes/vis-alice');
    expect(worldSlugs).not.toContain('notes/vis-owner-only');
    expect(worldSlugs).not.toContain('notes/vis-deleted');
    expect(worldSlugs).not.toContain('notes/vis-archived');
    expect(worldSlugs).not.toContain('notes/vis-quarantine');
    expect(worldSlugs).not.toContain('notes/vis-image');
    expect(worldSlugs).not.toContain('notes/vis-staged');
    expect(worldSlugs).not.toContain('notes/vis-rederive');
    await withEngineScope(engine, async () => {
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig(HONOR_ALIASES_KEY, 'true');
      await readHonorAliases(engine);
      const honorTrue = await assertExceptZero('world-honor-aliases-true', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
      expect(honorTrue).not.toContain('notes/vis-alias');
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig(HONOR_ALIASES_KEY, 'false');
      await readHonorAliases(engine);
      const honorFalse = await assertExceptZero('world-honor-aliases-false', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
      expect(honorFalse).toContain('notes/vis-alias');
      __resetPrivateVisibilityCacheForTests();
      await engine.setConfig(HONOR_ALIASES_KEY, 'true');
      await readHonorAliases(engine);
    });

    await assertExceptZero('world-searchKeywordPages', async () => (await engine.searchKeywordPages(tok, { excludePrivate: true }, { limit: 50 })).map(r => r.slug));
    await assertExceptZero('world-searchKeywordChunks', async () => (await engine.searchKeywordChunks(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));

    // Trusted local owner (excludePrivate: false)
    const ownerSlugs = await assertExceptZero('owner-local', async () => (await engine.searchKeyword(tok, { excludePrivate: false, limit: 50 })).map(r => r.slug));
    expect(ownerSlugs).toContain('notes/vis-private');
    expect(ownerSlugs).toContain('notes/vis-alice');
    expect(ownerSlugs).not.toContain('notes/vis-deleted');
    expect(ownerSlugs).not.toContain('notes/vis-image');

    // Member caller access (member:alice-example) via withCallerAccess (plain + labelledOnly + folderCoverage)
    await withCallerAccess({ identity: ['member:alice-example'], restricted: true, owner: false, labelledOnly: false }, async () => {
      const aliceSlugs = await assertExceptZero('member-alice', async () => (await engine.searchKeyword(tok, { excludePrivate: true, sourceId: 'src-a', limit: 50 })).map(r => r.slug));
      expect(aliceSlugs).toContain('notes/vis-world');
      expect(aliceSlugs).toContain('notes/vis-alice');
      expect(aliceSlugs).not.toContain('notes/vis-private');
    });
    await withCallerAccess({ identity: ['member:alice-example'], restricted: true, owner: false, labelledOnly: true }, async () => {
      const labelledSlugs = await assertExceptZero('member-alice-labelledOnly', async () => (await engine.searchKeyword(tok, { excludePrivate: true, sourceId: 'src-a', limit: 50 })).map(r => r.slug));
      expect(labelledSlugs).toContain('notes/vis-alice');
      expect(labelledSlugs).not.toContain('notes/vis-world');
    });
    await withCallerAccess({ identity: ['member:alice-example'], restricted: true, owner: false, folderCoverage: [{ source_id: 'src-a', prefix: 'notes/vis-world' }] }, async () => {
      const covSlugs = await assertExceptZero('member-alice-pending-coverage', async () => (await engine.searchKeyword(tok, { excludePrivate: true, sourceId: 'src-a', limit: 50 })).map(r => r.slug));
      expect(covSlugs).not.toContain('notes/vis-world');
    });

    // Live mutation: advance knowledge_revision without re-sealing text_projection_revision -> immediately hidden!
    await engine.executeRaw(`UPDATE pages SET compiled_truth = 'edited body', text_projection_revision = NULL WHERE id = $1`, [liveFlipId]);
    const afterFlip = await assertExceptZero('after-knowledge-revision-flip', async () => (await engine.searchKeyword(tok, { excludePrivate: true, limit: 50 })).map(r => r.slug));
    expect(afterFlip).not.toContain('notes/vis-live-flip');
  }, 60_000);

  test('(d) planted mis-routed chunk_fts.source_id/page_type never leaks past authoritative LATERAL p.* check, and two-pass reconciliation heals drift', async () => {
    const secretTok = 'crosssourceleakguard987';
    const pageId = await seedPage({ sourceId: 'src-b', slug: 'notes/secret-in-b', type: 'person', title: 'Secret B', chunks: [{ text: `${secretTok} confidential b` }] });

    // Plant deliberate drift in chunk_fts (source_id='src-a', page_type='note') while authoritative pages row says ('src-b', 'person')
    await engine.executeRaw(`ALTER TABLE chunk_fts DISABLE TRIGGER USER`);
    await engine.executeRaw(`UPDATE chunk_fts SET source_id = 'src-a', page_type = 'note' WHERE page_id = $1`, [pageId]);
    await engine.executeRaw(`ALTER TABLE chunk_fts ENABLE TRIGGER USER`);

    // Authoritative LATERAL p.source_id & p.type MUST block any leak into src-a or type='note'
    expect(await engine.searchKeyword(secretTok, { sourceId: 'src-a', limit: 10 })).toEqual([]);
    expect(await engine.searchKeywordChunks(secretTok, { sourceId: 'src-a', limit: 10 })).toEqual([]);
    expect(await engine.countKeywordPages(secretTok, { sourceId: 'src-a' })).toBe(0);
    expect(await engine.searchKeywordPages(secretTok, { sourceId: 'src-a' }, { limit: 10 })).toEqual([]);
    expect(await engine.searchKeyword(secretTok, { type: 'note', limit: 10 })).toEqual([]);

    // Status detector reports sampled drift > 0
    const beforeHeal = await inspectChunkFtsStatus(engine);
    expect(beforeHeal.sampledDrift?.drifted ?? 0).toBeGreaterThanOrEqual(1);

    // Two-pass reconciler heals drift back to 0 and src-b finds the page again
    const heal = await buildChunkFtsProjection(engine);
    expect(heal.status).toBe('ready');
    expect(heal.reconcileUpdated).toBeGreaterThanOrEqual(1);
    expect(heal.remainingDrift).toBe(0);
    expect((await engine.searchKeyword(secretTok, { sourceId: 'src-b', type: 'person', limit: 10 })).map(r => r.slug)).toEqual(['notes/secret-in-b']);
  }, 60_000);

  test('(e) trigger sync, C-level WHEN guard, ON DELETE CASCADE, and 55P03 lock_timeout under row lock contention', async () => {
    const tok = 'triggersynctoken44';
    const pageId = await seedPage({ sourceId: 'src-a', slug: 'notes/trig-start', type: 'note', title: 'Trig', chunks: [{ text: `${tok} v1` }] });

    // 1. Page routing update syncs slug/source_id/type to chunk_fts
    await engine.executeRaw(`UPDATE pages SET slug = 'notes/trig-moved', type = 'concept' WHERE id = $1`, [pageId]);
    const [afterMove] = await engine.executeRaw<{ slug: string; page_type: string }>(`SELECT slug, page_type FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(afterMove).toEqual({ slug: 'notes/trig-moved', page_type: 'concept' });

    // 2. C-level WHEN guard: updating non-routing column (title) does NOT rewrite chunk_fts tuple (ctid unchanged)
    const [ctidBefore] = await engine.executeRaw<{ ctid: string }>(`SELECT ctid::text FROM chunk_fts WHERE page_id = $1`, [pageId]);
    await engine.executeRaw(`UPDATE pages SET title = 'Trig Renamed Only' WHERE id = $1`, [pageId]);
    const [ctidAfter] = await engine.executeRaw<{ ctid: string }>(`SELECT ctid::text FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(ctidAfter?.ctid).toBe(ctidBefore?.ctid);

    // 3. Forced lock contention: holding FOR UPDATE on chunk_fts causes pages routing trigger to fail fast with 55P03 (2s lock_timeout)
    const lockHeld = Promise.withResolvers<void>();
    const releaseLock = Promise.withResolvers<void>();
    const holder = admin.begin(async tx => {
      await tx.unsafe(`SET LOCAL search_path TO public`);
      await tx.unsafe(`SELECT chunk_id FROM chunk_fts WHERE page_id = $1 FOR UPDATE`, [pageId]);
      lockHeld.resolve();
      await releaseLock.promise;
    });
    await lockHeld.promise;
    let caughtCode: string | undefined;
    try {
      await engine.executeRaw(`UPDATE pages SET slug = 'notes/trig-blocked' WHERE id = $1`, [pageId]);
    } catch (e: unknown) {
      caughtCode = (e as { code?: string })?.code;
    } finally {
      releaseLock.resolve();
      await holder.catch(() => {});
    }
    expect(caughtCode).toBe('55P03');

    // 4. Nulling search_vector deletes from chunk_fts; deleting page cascades via FK
    await engine.executeRaw(`ALTER TABLE content_chunks DISABLE TRIGGER chunk_search_vector_trigger`);
    await engine.executeRaw(`UPDATE content_chunks SET search_vector = NULL WHERE page_id = $1`, [pageId]);
    await engine.executeRaw(`ALTER TABLE content_chunks ENABLE TRIGGER chunk_search_vector_trigger`);
    const [afterNull] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(afterNull?.n).toBe(0);

    // Re-populate then test ON DELETE CASCADE
    await engine.executeRaw(`UPDATE content_chunks SET chunk_text = '${tok} restored' WHERE page_id = $1`, [pageId]);
    const [restored] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(restored?.n).toBe(1);
    await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [pageId]);
    const [afterDel] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts WHERE page_id = $1`, [pageId]);
    expect(afterDel?.n).toBe(0);
  }, 60_000);

  test('(f) interrupted backfill resume + concurrent writers -> 0 deadlocks (40P01), 0 ghosts, 0 drift', async () => {
    // Seed 240 chunks so backfill spans multiple batches
    const seededIds: number[] = [];
    for (let i = 0; i < 60; i++) {
      seededIds.push(await seedPage({
        sourceId: i % 2 === 0 ? 'src-a' : 'src-b',
        slug: `notes/backfill-${i}`,
        type: 'note',
        title: `Backfill ${i}`,
        chunks: [
          { text: `backfilltoken alpha ${i} c0` },
          { text: `backfilltoken beta ${i} c1` },
          { text: `backfilltoken gamma ${i} c2` },
          { text: `backfilltoken delta ${i} c3` },
        ],
      }));
    }

    // Truncate projection and reset state to simulate interrupted migration backfill
    await engine.executeRaw('TRUNCATE chunk_fts');
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'pending');
    await engine.setConfig('search.chunk_fts_backfill_cursor', '0');

    // Run bounded slice (interrupted early) while concurrent writers mutate pages & chunks
    let stopWriters = false;
    let deadlocks = 0;
    const writerLoop = (async () => {
      let step = 0;
      while (!stopWriters && step < 25) {
        step++;
        try {
          const targetId = seededIds[step % seededIds.length]!;
          await engine.executeRaw(`UPDATE pages SET slug = $2 WHERE id = $1`, [targetId, `notes/backfill-moved-${step}`]);
          await engine.executeRaw(`UPDATE content_chunks SET chunk_text = $2 WHERE page_id = $1 AND chunk_index = 0`, [targetId, `backfilltoken mutated ${step}`]);
          if (step === 10) {
            await engine.executeRaw(`DELETE FROM pages WHERE id = $1`, [seededIds[seededIds.length - 1]!]);
          }
        } catch (err: unknown) {
          if ((err as { code?: string })?.code === '40P01') deadlocks++;
        }
      }
    })();

    const partial = await buildChunkFtsProjection(engine, { batchSize: 100, budgetMs: 5 });
    expect(['in_progress', 'ready']).toContain(partial.status);

    stopWriters = true;
    await writerLoop;
    expect(deadlocks).toBe(0);

    // Resume to completion
    const finalRes = await buildChunkFtsProjection(engine, { batchSize: 100 });
    expect(finalRes.status).toBe('ready');
    expect(finalRes.remainingDrift).toBe(0);

    // Full EXCEPT parity both ways across ALL columns
    const [diffCount] = await engine.executeRaw<{ n: number }>(
      `SELECT count(*)::int AS n FROM (
         (SELECT cc.id AS chunk_id, cc.page_id, p.source_id, p.type AS page_type, p.slug, cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
            FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE cc.search_vector IS NOT NULL
          EXCEPT
          SELECT chunk_id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector FROM chunk_fts)
         UNION ALL
         (SELECT chunk_id, page_id, source_id, page_type, slug, chunk_source, modality, body_generation, search_vector FROM chunk_fts
          EXCEPT
          SELECT cc.id AS chunk_id, cc.page_id, p.source_id, p.type AS page_type, p.slug, cc.chunk_source, cc.modality, cc.body_generation, cc.search_vector
            FROM content_chunks cc JOIN pages p ON p.id = cc.page_id WHERE cc.search_vector IS NOT NULL)
       ) diffs`,
    );
    expect(diffCount?.n).toBe(0);
  }, 60_000);

  test('(g) direct-connection CREATE INDEX CONCURRENTLY + real invalid index recovery + builder_lock_held + preview dry-run + real 42501 gin_only fallback + kill switch + NOBYPASSRLS privilege/rls_unreadable fallbacks', async () => {
    // 1. Rebuild from real invalid (indisvalid = false) leftover index via direct connection
    await engine.executeRaw(`UPDATE pg_index SET indisvalid = false WHERE indexrelid = '${CHUNK_FTS_INDEX_NAME}'::regclass`);
    invalidateChunkFtsReadiness(engine);
    expect((await resolveChunkFtsRouting(engine)).reason).toBe('index_invalid');
    const docInvalid = await keywordPlanCheck(engine, engineKeywordPlanProbe(engine));
    expect(docInvalid.status).toBe('warn');
    expect(docInvalid.message).toContain('missing or invalid');

    // Preview (dry-run) must inspect without mutating index or state
    const previewLogs: string[] = [];
    const previewSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { previewLogs.push(a.join(' ')); });
    try {
      await runRepairChunkFtsCommand(engine, { apply: false, json: true });
    } finally {
      previewSpy.mockRestore();
    }
    const previewOut = JSON.parse(previewLogs.join('\n'));
    expect(previewOut.mode).toBe('preview');
    expect(previewOut.needs_apply).toBe(true);
    expect(previewOut.status.indexValid).toBe(false);

    // Apply drops invalid leftover index and rebuilds online via direct connection
    const rebuilt = await buildChunkFtsProjection(engine);
    expect(rebuilt.status).toBe('ready');
    expect(rebuilt.indexOutcome).toBe('rebuilt');
    expect(rebuilt.directConnectionUsed).toBe(true);

    // 2. builder_lock_held returns status='busy' without blocking
    const heldLock = await tryAcquireDbLock(engine, CHUNK_FTS_BUILDER_LOCK_ID, 5);
    expect(heldLock).not.toBeNull();
    try {
      const busy = await buildChunkFtsProjection(engine);
      expect(busy.status).toBe('busy');
      expect(busy.reason).toBe('builder_lock_held');
    } finally {
      await heldLock!.release();
    }

    // 3. Real 42501 NOSUPERUSER btree_gin fallback -> gin_only routing + doctor warning -> admin upgrade to btree_gin
    await engine.executeRaw(`DROP INDEX IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
    await engine.executeRaw('DROP EXTENSION IF EXISTS btree_gin');
    const noSupRole = `gbrain_cf_nosup_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    const noSupUrl = new URL(dbUrl);
    const noSupDb = noSupUrl.pathname.replace(/^\//, '');
    const noSupAuth = noSupUrl.password ? ` PASSWORD '${noSupUrl.password.replace(/'/g, "''")}'` : '';
    await engine.executeRaw(`CREATE ROLE "${noSupRole}" LOGIN${noSupAuth} NOSUPERUSER NOBYPASSRLS`);
    await engine.executeRaw(`GRANT CONNECT ON DATABASE "${noSupDb}" TO "${noSupRole}"`);
    await engine.executeRaw(`GRANT USAGE, CREATE ON SCHEMA public TO "${noSupRole}"`);
    await engine.executeRaw(`GRANT ALL ON ALL TABLES IN SCHEMA public TO "${noSupRole}"`);
    await engine.executeRaw(`GRANT ALL ON ALL SEQUENCES IN SCHEMA public TO "${noSupRole}"`);
    await engine.executeRaw(`ALTER TABLE chunk_fts OWNER TO "${noSupRole}"`);
    for (const t of ['pages', 'content_chunks', 'sources', 'config', 'chunk_fts', 'gbrain_cycle_locks', 'needs_rederive', 'access_pending_coverage']) {
      await engine.executeRaw(`CREATE POLICY "${noSupRole}_p_${t}" ON ${t} FOR ALL TO "${noSupRole}" USING (true) WITH CHECK (true)`);
    }
    noSupUrl.username = noSupRole;
    const noSupEngine = new PostgresEngineClass();
    try {
      await noSupEngine.connect({ database_url: noSupUrl.toString(), poolSize: 2 });
      await noSupEngine.setConfig(CHUNK_FTS_STATE_KEY, 'pending');
      const ginOnly = await buildChunkFtsProjection(noSupEngine);
      expect(ginOnly.status).toBe('ready');
      expect(ginOnly.indexMode).toBe('gin_only');
      expect(ginOnly.warnings.some(w => w.includes('btree_gin_unavailable (42501)'))).toBe(true);
      expect((await resolveChunkFtsRouting(noSupEngine)).candidateCap).toBe(CHUNK_FTS_CANDIDATE_CAP_DEFAULT);
      // Exercise gin_only routing branches: unscoped, sourceId, type, and types
      expect((await noSupEngine.searchKeyword('quokka', { limit: 5 })).length).toBeGreaterThan(0);
      expect((await noSupEngine.searchKeyword('quokka', { sourceId: 'src-a', limit: 5 })).length).toBeGreaterThan(0);
      expect((await noSupEngine.searchKeyword('quokka', { type: 'company', limit: 5 })).length).toBeGreaterThan(0);
      expect((await noSupEngine.searchKeyword('quokka', { types: ['note', 'company'], limit: 5 })).length).toBeGreaterThan(0);
    } finally {
      await noSupEngine.disconnect().catch(() => {});
      await engine.executeRaw('ALTER TABLE chunk_fts OWNER TO CURRENT_USER').catch(() => {});
      for (const t of ['pages', 'content_chunks', 'sources', 'config', 'chunk_fts', 'gbrain_cycle_locks', 'needs_rederive', 'access_pending_coverage']) {
        await engine.executeRaw(`DROP POLICY IF EXISTS "${noSupRole}_p_${t}" ON ${t}`).catch(() => {});
      }
      await engine.executeRaw(`DROP OWNED BY "${noSupRole}"`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS "${noSupRole}"`).catch(() => {});
    }

    // Doctor warns on gin_only; repair chunk-fts --apply as admin installs btree_gin and upgrades index
    const docGinOnly = await keywordPlanCheck(engine, engineKeywordPlanProbe(engine));
    expect(docGinOnly.status).toBe('warn');
    expect(docGinOnly.message).toContain('gin_only');

    const logs: string[] = [];
    const logSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { logs.push(a.join(' ')); });
    try {
      await runRepairChunkFtsCommand(engine, { apply: true, json: true });
    } finally {
      logSpy.mockRestore();
    }
    const repairOut = JSON.parse(logs.join('\n'));
    expect(repairOut.result.status).toBe('ready');
    expect(repairOut.result.indexMode).toBe('btree_gin');

    // 4. Immediate routing kill switch (including cross-process raw SQL + synchronous peekRequestConfigValue overlay)
    expect((await resolveChunkFtsRouting(engine)).active).toBe(true);
    await withRequestConfigSnapshot(engine, async () => {
      await engine.getConfig(USE_CHUNK_FTS_KEY);
      expect(peekChunkFtsRouting(engine)?.active).toBe(true);
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'off');
      expect(peekChunkFtsRouting(engine)?.active).toBe(false);
      expect((await resolveChunkFtsRouting(engine)).reason).toBe('disabled_by_config');
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
      expect((await resolveChunkFtsRouting(engine)).active).toBe(true);
    });
    // Simulate cross-process kill-switch flip (raw SQL bypassing setConfig invalidation): fresh request snapshot overrides warm 15s cache synchronously
    await engine.executeRaw(`UPDATE config SET value = 'off' WHERE key = $1`, [USE_CHUNK_FTS_KEY]);
    try {
      await withRequestConfigSnapshot(engine, async () => {
        await engine.getConfig(USE_CHUNK_FTS_KEY);
        expect(peekChunkFtsRouting(engine)?.active).toBe(false);
        expect((await resolveChunkFtsRouting(engine)).reason).toBe('disabled_by_config');
      });
    } finally {
      await engine.setConfig(USE_CHUNK_FTS_KEY, 'on');
    }

    // 5. readOrTokenShares routes through chunk_fts when active
    await engine.executeRaw('ANALYZE chunk_fts');
    const shares = await readOrTokenShares((s, p) => engine.executeRaw(s, p), 'quokka benchmark', 'english', { table: 'chunk_fts' });
    expect(shares.map(r => r.token)).toEqual(['quokka', 'benchmark']);

    // 6. searchKeywordChunks never executes a Seq Scan on chunk_fts when idx_chunks_search_vector is valid
    const [kwChunkPlan] = await engine.transaction(async tx => {
      await tx.executeRaw("SET LOCAL enable_seqscan = 'off'");
      const routing = await resolveChunkFtsRouting(engine, tx, undefined, { inTransaction: true });
      expect(routing.active).toBe(true);
      expect(routing.legacyFtsIndexValid).toBe(true);
      const { buildChunkFtsKeywordChunksQuery } = await import('../../src/core/search/chunk-fts-statement.ts');
      const stmt = buildChunkFtsKeywordChunksQuery({
        ftsLang: 'english', sourceFactorCase: '1.0', detailLow: false, indexMode: routing.indexMode!,
        legacyFtsIndexValid: routing.legacyFtsIndexValid, limitParam: '$2', offsetParam: '$3',
        pushdown: { source: null, typeIdx: null, typesIdx: null },
        typeClause: '', typesClause: '', hasFrontmatterOrDateFilter: false,
        excludeSlugsClause: '', languageClause: '', symbolKindClause: '',
        afterDateClause: '', beforeDateClause: '', sourceClause: '', hardExcludeClause: '',
      });
      return tx.executeRaw<{ 'QUERY PLAN': Array<{ Plan: PlanNode }> }>(`EXPLAIN (FORMAT JSON) ${stmt.rawQuery}`, ['quokka', 10, 0]);
    });
    const kwChunkNodes = flattenPlan(kwChunkPlan!['QUERY PLAN'][0]!.Plan);
    expect(kwChunkNodes.some(n => n['Node Type'] === 'Seq Scan' && n['Relation Name'] === 'chunk_fts')).toBe(false);

    // 7. Non-owner NOBYPASSRLS reader: (a) privilege_denied (no SELECT) AND (b) rls_unreadable (SELECT granted, RLS on, no policy)
    const role = `gbrain_cf_nopr_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await engine.executeRaw(`CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    try {
      await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${role}`);
      await engine.executeRaw(`GRANT SELECT ON pages, content_chunks, sources, config, needs_rederive, access_pending_coverage, access_rules, access_policy_state, access_members, access_groups, access_group_members, owner_only_marks, slug_rename_history, page_body_manifest TO ${role}`);
      await engine.executeRaw(`REVOKE ALL ON chunk_fts FROM ${role}`);
      await engine.executeRaw(`CREATE POLICY ${role}_p ON pages FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_cc ON content_chunks FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_s ON sources FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_cfg ON config FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_nr ON needs_rederive FOR SELECT TO ${role} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${role}_apc ON access_pending_coverage FOR SELECT TO ${role} USING (true)`);

      const hitsDenied = await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        invalidateChunkFtsReadiness(tx);
        const r = await resolveChunkFtsRouting(tx, tx, undefined, { inTransaction: true });
        expect(r.active).toBe(false);
        expect(r.reason).toBe('privilege_denied');
        const kw = await tx.searchKeyword('quokka', { limit: 5 });
        const cnt = await tx.countKeywordPages('quokka');
        return { kwCount: kw.length, cnt };
      });
      expect(hitsDenied.kwCount).toBeGreaterThan(0);
      expect(hitsDenied.cnt).toBeGreaterThan(0);

      // Now grant SELECT on chunk_fts while RLS is active with NO policy for role -> rls_unreadable fallback
      await engine.executeRaw(`GRANT SELECT ON chunk_fts TO ${role}`);
      const hitsRls = await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${role}`);
        invalidateChunkFtsReadiness(tx);
        const r = await resolveChunkFtsRouting(tx, tx, undefined, { inTransaction: true });
        expect(r.active).toBe(false);
        expect(r.reason).toBe('rls_unreadable');
        const kw = await tx.searchKeyword('quokka', { limit: 5 });
        return kw.length;
      });
      expect(hitsRls).toBeGreaterThan(0);
    } finally {
      for (const tbl of ['pages', 'content_chunks', 'sources', 'config', 'needs_rederive', 'access_pending_coverage']) {
        await engine.executeRaw(`DROP POLICY IF EXISTS ${role}_${tbl === 'pages' ? 'p' : tbl === 'content_chunks' ? 'cc' : tbl === 'sources' ? 's' : tbl === 'config' ? 'cfg' : tbl === 'needs_rederive' ? 'nr' : 'apc'} ON ${tbl}`).catch(() => {});
      }
      await engine.executeRaw(`DROP OWNED BY ${role}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => {});
    }

    // 8. Concurrent UPDATE pages SET type (uncommitted) + INSERT INTO content_chunks: FOR SHARE prevents page_type drift
    const racePageId = await seedPage({
      sourceId: 'src-a', slug: 'notes/for-share-race', type: 'note', title: 'Race',
      chunks: [{ text: 'initial chunk for share race' }],
    });
    const conn1 = postgres(dbUrl, { max: 1, prepare: false });
    const conn2 = postgres(dbUrl, { max: 1, prepare: false });
    try {
      let updated!: () => void;
      const updatedP = new Promise<void>(r => { updated = r; });
      let commitNow!: () => void;
      const commitP = new Promise<void>(r => { commitNow = r; });
      const tx1 = conn1.begin(async tx => {
        await tx.unsafe(`UPDATE pages SET type = 'person' WHERE id = $1`, [racePageId]);
        updated();
        await commitP;
      });
      await updatedP;
      let insertFinished = false;
      const tx2 = conn2.unsafe(
        `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality) VALUES ($1, 1, 'concurrent insert chunk', 'compiled_truth', 'text')`,
        [racePageId],
      ).then(() => { insertFinished = true; });
      // gstack-timing-ok: bounded 150ms wait confirms FOR SHARE stays blocked behind open FOR NO KEY UPDATE before commit
      await new Promise(r => setTimeout(r, 150));
      // FOR SHARE must block on the uncommitted FOR NO KEY UPDATE of pages.type
      expect(insertFinished).toBe(false);
      commitNow();
      await Promise.all([tx1, tx2]);
      const cfTypes = await engine.executeRaw<{ page_type: string }>(`SELECT DISTINCT page_type FROM chunk_fts WHERE page_id = $1`, [racePageId]);
      expect(cfTypes.map(r => r.page_type)).toEqual(['person']);
    } finally {
      await conn1.end({ timeout: 5 }).catch(() => {});
      await conn2.end({ timeout: 5 }).catch(() => {});
    }

    // 9. ENSURE_CHUNK_FTS_RLS_AND_GRANTS_SQL mirrors FORCE RLS and fails closed on incompatible RESTRICTIVE policies
    const secRole = `gbrain_cf_sec_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await engine.executeRaw(`CREATE ROLE ${secRole} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await engine.executeRaw(`GRANT SELECT ON content_chunks TO ${secRole}`);
    await engine.executeRaw(`GRANT SELECT ON chunk_fts TO ${secRole}`);
    await engine.executeRaw(`ALTER TABLE content_chunks FORCE ROW LEVEL SECURITY`);
    await engine.executeRaw(`CREATE POLICY ${secRole}_allow ON content_chunks AS PERMISSIVE FOR SELECT TO ${secRole} USING (true)`);
    await engine.executeRaw(`CREATE POLICY ${secRole}_restrict ON content_chunks AS RESTRICTIVE FOR SELECT TO ${secRole} USING (length(chunk_text) > 0)`);
    try {
      await engine.executeRaw(ENSURE_CHUNK_FTS_RLS_AND_GRANTS_SQL);
      const [cls] = await engine.executeRaw<{ relforcerowsecurity: boolean }>(
        `SELECT relforcerowsecurity FROM pg_class WHERE oid = 'chunk_fts'::regclass`,
      );
      expect(cls?.relforcerowsecurity).toBe(true);
      const [priv] = await engine.executeRaw<{ can_sel: boolean }>(
        `SELECT has_table_privilege($1, 'chunk_fts', 'SELECT') AS can_sel`,
        [secRole],
      );
      // Incompatible RESTRICTIVE policy referencing chunk_text must fail closed: revoke SELECT from non-owner role
      expect(priv?.can_sel).toBe(false);
    } finally {
      await engine.executeRaw(`DROP POLICY IF EXISTS ${secRole}_restrict ON content_chunks`).catch(() => {});
      await engine.executeRaw(`DROP POLICY IF EXISTS ${secRole}_allow ON content_chunks`).catch(() => {});
      await engine.executeRaw(`ALTER TABLE content_chunks NO FORCE ROW LEVEL SECURITY`).catch(() => {});
      await engine.executeRaw(`ALTER TABLE chunk_fts NO FORCE ROW LEVEL SECURITY`).catch(() => {});
      await engine.executeRaw(`DROP OWNED BY ${secRole}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${secRole}`).catch(() => {});
    }

    // 10. recreateChunkFtsTable resets backfill/reconcile cursors and invalidates in-process readiness cache
    await engine.setConfig(CHUNK_FTS_BACKFILL_CURSOR_KEY, '999999');
    await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, '999999');
    await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, '3');
    await engine.executeRaw('DROP TABLE chunk_fts');
    await recreateChunkFtsTable(engine);
    expect(peekChunkFtsRouting(engine)).toBeUndefined();
    expect(await engine.getConfig(CHUNK_FTS_STATE_KEY)).toBe('pending');
    expect(await engine.getConfig(CHUNK_FTS_BACKFILL_CURSOR_KEY)).toBe('0');
    expect(await engine.getConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY)).toBe('0');
    expect(await engine.getConfig(CHUNK_FTS_RECONCILE_PASS_KEY)).toBe('1');
    expect((await buildChunkFtsProjection(engine)).status).toBe('ready');

    // 11. Unpopulated replica guard (chunk_fts truncated while state='ready') falls back to content_chunks cleanly
    await engine.executeRaw('TRUNCATE chunk_fts');
    invalidateChunkFtsReadiness(engine);
    const emptyReplica = await resolveChunkFtsRouting(engine);
    expect(emptyReplica.active).toBe(false);
    expect(emptyReplica.reason).toBe('projection_empty');
    expect((await engine.searchKeyword('quokka', { limit: 5 })).length).toBeGreaterThan(0);
    // Repair restores projection cleanly
    expect((await buildChunkFtsProjection(engine)).status).toBe('ready');

    // 12. Verbatim cloning of documented correlated content_chunks RLS policies (docs/reference/engines-internals.md)
    const writerRole = `gbrain_cf_writer_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await engine.executeRaw(`CREATE ROLE ${writerRole} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${writerRole}`);
    await engine.executeRaw(`GRANT SELECT, INSERT, UPDATE, DELETE ON pages TO ${writerRole}`);
    await engine.executeRaw(`GRANT SELECT, INSERT, UPDATE, DELETE ON content_chunks TO ${writerRole}`);
    await engine.executeRaw(`GRANT USAGE, SELECT ON SEQUENCE content_chunks_id_seq TO ${writerRole}`);
    await engine.executeRaw(`ALTER TABLE pages ENABLE ROW LEVEL SECURITY`);
    await engine.executeRaw(`CREATE POLICY ${writerRole}_pages ON pages FOR ALL TO ${writerRole} USING (current_setting('app.scopes', true) = '*' OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ','))) WITH CHECK (current_setting('app.scopes', true) = '*' OR source_id = ANY(string_to_array(current_setting('app.scopes', true), ',')))`);
    await engine.executeRaw(`CREATE POLICY ${writerRole}_cc_scope ON content_chunks FOR ALL TO ${writerRole} USING (EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id)) WITH CHECK (EXISTS (SELECT 1 FROM pages p WHERE p.id = page_id))`);
    try {
      await engine.executeRaw(ENSURE_CHUNK_FTS_RLS_AND_GRANTS_SQL);
      const [pol] = await engine.executeRaw<{ polname: string; qual: string }>(
        `SELECT polname, pg_catalog.pg_get_expr(polqual, polrelid) AS qual FROM pg_catalog.pg_policy WHERE polrelid = 'chunk_fts'::regclass AND polname = $1`,
        [`${writerRole}_cc_scope`],
      );
      expect(pol?.polname).toBe(`${writerRole}_cc_scope`);
      expect(pol?.qual).toContain('chunk_fts.page_id');
      // Scoped NOBYPASSRLS writer must succeed on INSERT INTO content_chunks and populate chunk_fts via trigger
      const [pageRow] = await engine.executeRaw<{ id: number; source_id: string }>(`SELECT id, source_id FROM pages WHERE deleted_at IS NULL LIMIT 1`);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL app.scopes = '${pageRow!.source_id}'`);
        await tx.executeRaw(`SET LOCAL ROLE ${writerRole}`);
        const [ins] = await tx.executeRaw<{ id: number }>(
          `INSERT INTO content_chunks (page_id, chunk_index, chunk_text, chunk_source, modality, search_vector) VALUES ($1, 9991, 'scoped writer cloned policy chunk', 'compiled_truth', 'text', to_tsvector('english', 'scoped writer cloned policy chunk')) RETURNING id`,
          [pageRow!.id],
        );
        const [cfRow] = await tx.executeRaw<{ chunk_id: number }>(`SELECT chunk_id FROM chunk_fts WHERE chunk_id = $1`, [ins!.id]);
        expect(Number(cfRow?.chunk_id)).toBe(Number(ins!.id));
        await tx.executeRaw(`DELETE FROM content_chunks WHERE id = $1`, [ins!.id]);
      });
    } finally {
      await engine.executeRaw(`DROP POLICY IF EXISTS ${writerRole}_cc_scope ON chunk_fts`).catch(() => {});
      await engine.executeRaw(`DROP POLICY IF EXISTS ${writerRole}_cc_scope ON content_chunks`).catch(() => {});
      await engine.executeRaw(`DROP POLICY IF EXISTS ${writerRole}_pages ON pages`).catch(() => {});
      await engine.executeRaw(`DROP OWNED BY ${writerRole}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${writerRole}`).catch(() => {});
    }

    // 13. State-machine safety: (a) state='indexing' resumes index build without re-running reconciliation under bounded tick;
    // (b) resumed pass-3 partial scan with dirty flag never promotes state='ready' with remainingDrift=0
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'indexing');
    await engine.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
    const indexedTick = await buildChunkFtsProjection(engine, { budgetMs: 30_000 });
    expect(indexedTick.status).toBe('ready');
    expect(indexedTick.reconcilePasses).toBe(0);
    expect(indexedTick.indexOutcome).toBe('created');

    const [midRow] = await engine.executeRaw<{ mid: number }>(`SELECT COALESCE(max(id), 1)::int AS mid FROM content_chunks`);
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'building');
    await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, '3');
    await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, String(midRow!.mid));
    await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, '1');
    const pass3Resumed = await buildChunkFtsProjection(engine);
    expect(pass3Resumed.status).toBe('in_progress');
    expect(pass3Resumed.reason).toBe('remaining_drift');
    expect(pass3Resumed.remainingDrift).toBeGreaterThan(0);
    expect(await engine.getConfig(CHUNK_FTS_STATE_KEY)).toBe('building');
    // Subsequent full run converges cleanly to ready
    expect((await buildChunkFtsProjection(engine)).status).toBe('ready');

    // 14. verifyPagePurge checks chunk_fts residue across drifted source_id, detects rls_unreadable, and lists chunk_fts in VACUUM hint
    const [pTarget] = await engine.executeRaw<{ id: number; slug: string; source_id: string }>(`SELECT id, slug, source_id FROM pages WHERE deleted_at IS NULL LIMIT 1`);
    const receiptWithResidue = await verifyPagePurge(engine, {
      sourceId: 'other-source-for-drift-check',
      slug: 'nonexistent-slug',
      requestId: randomUUID(),
      removed: { content_chunks: 1 },
      blobsRemaining: [],
      context: { needles: [], factIds: [], pageId: pTarget!.id, paths: [], segmentShas: [] },
    });
    const cfStore = (receiptWithResidue.stores as Array<{ store: string; status: string; remaining?: number }>).find(s => s.store === 'chunk_fts');
    expect(cfStore?.status).toBe('incomplete');
    expect((cfStore?.remaining ?? 0)).toBeGreaterThan(0);
    const vacArgv = (receiptWithResidue.tell_user_to_run as { argv?: string[] } | undefined)?.argv?.join(' ') ?? '';
    expect(vacArgv).toContain('chunk_fts');

    // rls_unreadable check on verifyPagePurge: role with GRANT SELECT but RLS enabled & zero policy must report unverified(rls_unreadable), never deleted
    const rlsBlindRole = `gbrain_cf_blind_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await engine.executeRaw(`CREATE ROLE ${rlsBlindRole} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${rlsBlindRole}`);
    await engine.executeRaw(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${rlsBlindRole}`);
    try {
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${rlsBlindRole}`);
        const blindReceipt = await verifyPagePurge(tx, {
          sourceId: pTarget!.source_id,
          slug: pTarget!.slug,
          requestId: randomUUID(),
          removed: { content_chunks: 1 },
          blobsRemaining: [],
          context: { needles: [], factIds: [], pageId: pTarget!.id, paths: [], segmentShas: [] },
        });
        const blindCf = (blindReceipt.stores as Array<{ store: string; status: string; reason?: string }>).find(s => s.store === 'chunk_fts');
        expect(blindCf?.status).toBe('unverified');
        expect(blindCf?.reason).toBe('rls_unreadable');
      });
    } finally {
      await engine.executeRaw(`DROP OWNED BY ${rlsBlindRole}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${rlsBlindRole}`).catch(() => {});
    }

    // 15. resolveChunkFtsRouting native SAVEPOINT recovery inside open postgres.js tx (no 25P02 or outer uncaughtError),
    // 57014 timeout propagation, and GBRAIN_RLS_SCOPE_BINDING scopeKey isolation
    const pgSql = (engine as unknown as { sql: ReturnType<typeof postgres> }).sql;
    await pgSql.begin(async tx => {
      let failOnce = true;
      const wrappedTx = {
        savepoint: <R>(fn: (sp: { unsafe<T>(s: string): Promise<T[]> }) => Promise<R>) =>
          tx.savepoint(sp =>
            fn({
              unsafe: <T>(s: string) => {
                if (failOnce && s.includes('chunk_fts')) {
                  failOnce = false;
                  return sp.unsafe('SELECT * FROM nonexistent_relation_savepoint_probe_d1') as unknown as Promise<T[]>;
                }
                return sp.unsafe(s) as unknown as Promise<T[]>;
              },
            }),
          ),
        unsafe: <T>(s: string) => tx.unsafe(s) as unknown as Promise<T[]>,
      };
      invalidateChunkFtsReadiness(engine);
      const res = await resolveChunkFtsRouting(engine, wrappedTx, undefined, { inTransaction: true, scopeKey: 'sp-test' });
      expect(res.active).toBe(false);
      expect(res.reason).toBe('probe_failed');
      // Outer postgres.js transaction must remain healthy (not 25P02, and COMMIT must succeed without uncaughtError)
      const [alive] = await tx.unsafe<{ ok: number }[]>('SELECT 1 AS ok');
      expect(alive?.ok).toBe(1);
    });

    await pgSql.begin(async tx => {
      const timeoutTx = {
        savepoint: <R>(fn: (sp: { unsafe<T>(s: string): Promise<T[]> }) => Promise<R>) =>
          tx.savepoint(sp =>
            fn({
              unsafe: <T>(s: string) => {
                if (s.includes('chunk_fts')) {
                  return Promise.reject(Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' }));
                }
                return sp.unsafe(s) as unknown as Promise<T[]>;
              },
            }),
          ),
        unsafe: <T>(s: string) => tx.unsafe(s) as unknown as Promise<T[]>,
      };
      invalidateChunkFtsReadiness(engine);
      await expect(resolveChunkFtsRouting(engine, timeoutTx, undefined, { inTransaction: true, scopeKey: 'timeout-test' })).rejects.toThrow('statement timeout');
    });

    // scopeKey isolation: two distinct scope keys maintain independent readiness cache entries
    invalidateChunkFtsReadiness(engine);
    const scopeA = await resolveChunkFtsRouting(engine, engine, undefined, { scopeKey: 'source-a' });
    const scopeB = await resolveChunkFtsRouting(engine, engine, undefined, { scopeKey: 'source-b' });
    expect(scopeA.active).toBe(true);
    expect(scopeB.active).toBe(true);
    expect(peekChunkFtsRouting(engine, undefined, 'source-a')?.active).toBe(true);
    expect(peekChunkFtsRouting(engine, undefined, 'source-b')?.active).toBe(true);
    expect(peekChunkFtsRouting(engine, undefined, 'unprobed-scope')).toBeUndefined();

    // Doctor keyword_plan no_statistics branch still surfaces chunk_fts degradation warnings
    const noStatsCheck = await keywordPlanCheck(engine, {
      chunkEstimate: async () => 50_000,
      canary: async () => null,
      explain: async () => [],
      count: async () => ({ outcome: 'counted', pages: 0, ms: 1 }),
      chunkFts: async () => ({
        engineKind: 'postgres',
        tableExists: true,
        useChunkFts: 'on',
        state: 'ready',
        version: '1',
        indexMode: 'btree_gin',
        indexExists: true,
        indexValid: false,
        indexBuilding: false,
        indexIsComposite: true,
        btreeGinInstalled: true,
        selectable: true,
        rlsActive: false,
        rlsReadable: true,
        sourceChunksCount: 50_000,
        projectionRowsCount: 50_000,
        backfillCursor: 50_000,
        sampledDrift: null,
        storageBytes: null,
      }),
    });
    expect(noStatsCheck.status).toBe('warn');
    expect(noStatsCheck.message).toContain('chunk_fts:');
    expect(noStatsCheck.details?.outcome).toBe('chunk_fts_degraded');

    // 16. B3: multi-tick clean pass-2 resume (PASS_CLEAN='1', DIRTY='0', cursor>0) converges cleanly to ready without livelock
    const [midChunk] = await engine.executeRaw<{ mid: number }>(`SELECT GREATEST(1, COALESCE(min(id), 1))::int AS mid FROM content_chunks`);
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'building');
    await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, '2');
    await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, String(midChunk!.mid));
    await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, '0');
    await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, '1');
    const cleanResume = await buildChunkFtsProjection(engine, { budgetMs: 30_000 });
    expect(cleanResume.status).toBe('ready');
    expect(cleanResume.remainingDrift).toBe(0);
    expect(await engine.getConfig(CHUNK_FTS_STATE_KEY)).toBe('ready');

    // 17. B4: runUnattendedMaintenance and runMaintain (--safe) resume chunk_fts from state='indexing' -> 'ready'
    // Remove test (c)'s synthetic segmented-body-without-segments fixture so runMaintain's stale-extraction step can scan pages cleanly.
    await engine.executeRaw(`DELETE FROM pages WHERE slug = 'notes/vis-staged'`);
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'indexing');
    await engine.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
    const upkeepOut = await runUnattendedMaintenance(engine, { runner: 'cli', now: () => new Date() });
    expect(await engine.getConfig(CHUNK_FTS_STATE_KEY)).toBe('ready');
    expect(upkeepOut.record?.steps.some(s => s.name === 'chunk_fts' && s.status === 'ok')).toBe(true);

    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'indexing');
    await engine.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
    const maintainLogs: string[] = [];
    const maintainLogSpy = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { maintainLogs.push(a.join(' ')); });
    try {
      await runMaintain(engine, ['--safe', '--json']);
    } finally {
      maintainLogSpy.mockRestore();
    }
    expect(await engine.getConfig(CHUNK_FTS_STATE_KEY)).toBe('ready');

    // 18. B5 & B6: poolSize=1 with unpopulated withRequestConfigSnapshot does not deadlock,
    // and countKeywordPages/searchKeywordPages work under withReadDeadline (ReservedSql)
    const oneConn = new PostgresEngineClass();
    await oneConn.connect({ database_url: dbUrl, poolSize: 1 });
    try {
      invalidateChunkFtsReadiness(oneConn);
      const kwRows = await withRequestConfigSnapshot(oneConn, () => oneConn.searchKeyword('quokka'));
      expect(kwRows.length).toBeGreaterThan(0);
      invalidateChunkFtsReadiness(oneConn);
      const deadlineCount = await withReadDeadline(Date.now() + 10_000, () => oneConn.countKeywordPages('quokka'));
      expect(deadlineCount).toBeGreaterThan(0);
      const deadlinePages = await withReadDeadline(Date.now() + 10_000, () => oneConn.searchKeywordPages('quokka', undefined, { limit: 5 }));
      expect(deadlinePages.length).toBeGreaterThan(0);
    } finally {
      await oneConn.disconnect();
    }

    // 19. B8: checkChunkFtsReadability rejects scoped permissive (non-'true') and RESTRICTIVE policies
    const rlsCheckRole = `gbrain_cf_rlschk_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
    await engine.executeRaw(`CREATE ROLE ${rlsCheckRole} NOLOGIN NOSUPERUSER NOBYPASSRLS`);
    await engine.executeRaw(`GRANT USAGE ON SCHEMA public TO ${rlsCheckRole}`);
    await engine.executeRaw(`GRANT SELECT ON TABLE chunk_fts TO ${rlsCheckRole}`);
    try {
      await engine.executeRaw(`ALTER TABLE chunk_fts ENABLE ROW LEVEL SECURITY`);
      // Case A: scoped permissive policy (qual != 'true') -> must report rls_unreadable
      await engine.executeRaw(`CREATE POLICY ${rlsCheckRole}_scoped ON chunk_fts AS PERMISSIVE FOR SELECT TO ${rlsCheckRole} USING (source_id = 'only-one')`);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${rlsCheckRole}`);
        expect(await checkChunkFtsReadability(tx)).toBe('rls_unreadable');
      });
      await engine.executeRaw(`DROP POLICY ${rlsCheckRole}_scoped ON chunk_fts`);
      // Case B: permissive USING (true) + RESTRICTIVE policy -> must report rls_unreadable
      await engine.executeRaw(`CREATE POLICY ${rlsCheckRole}_all ON chunk_fts AS PERMISSIVE FOR SELECT TO ${rlsCheckRole} USING (true)`);
      await engine.executeRaw(`CREATE POLICY ${rlsCheckRole}_restrict ON chunk_fts AS RESTRICTIVE FOR SELECT TO ${rlsCheckRole} USING (source_id <> 'hidden')`);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${rlsCheckRole}`);
        expect(await checkChunkFtsReadability(tx)).toBe('rls_unreadable');
      });
      // Case C: permissive USING (true) with no RESTRICTIVE policy -> ok
      await engine.executeRaw(`DROP POLICY ${rlsCheckRole}_restrict ON chunk_fts`);
      await engine.transaction(async tx => {
        await tx.executeRaw(`SET LOCAL ROLE ${rlsCheckRole}`);
        expect(await checkChunkFtsReadability(tx)).toBe('ok');
      });
    } finally {
      await engine.executeRaw(`DROP POLICY IF EXISTS ${rlsCheckRole}_scoped ON chunk_fts`).catch(() => {});
      await engine.executeRaw(`DROP POLICY IF EXISTS ${rlsCheckRole}_all ON chunk_fts`).catch(() => {});
      await engine.executeRaw(`DROP POLICY IF EXISTS ${rlsCheckRole}_restrict ON chunk_fts`).catch(() => {});
      await engine.executeRaw(`DROP OWNED BY ${rlsCheckRole}`).catch(() => {});
      await engine.executeRaw(`DROP ROLE IF EXISTS ${rlsCheckRole}`).catch(() => {});
    }

    // 20. B7+M2: dedicated DDL client works cleanly when GBRAIN_DIRECT_POOL_SIZE=1 (non-resident CLI max=1)
    const prevDirectPoolSize = process.env.GBRAIN_DIRECT_POOL_SIZE;
    process.env.GBRAIN_DIRECT_POOL_SIZE = '1';
    const cliEngine = new PostgresEngineClass();
    await cliEngine.connect({ database_url: dbUrl, poolSize: 1 });
    try {
      await cliEngine.setConfig(CHUNK_FTS_STATE_KEY, 'indexing');
      await cliEngine.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
      const built = await buildChunkFtsProjection(cliEngine, { budgetMs: 30_000 });
      expect(built.status).toBe('ready');
      expect(built.directConnectionUsed).toBe(true);
    } finally {
      await cliEngine.disconnect();
      if (prevDirectPoolSize === undefined) delete process.env.GBRAIN_DIRECT_POOL_SIZE;
      else process.env.GBRAIN_DIRECT_POOL_SIZE = prevDirectPoolSize;
    }

    // 21. B10+L1: dropping chunk_fts while state='indexing' resets state/cursors and repopulates all rows
    const [expectedRows] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM content_chunks WHERE search_vector IS NOT NULL`);
    await engine.setConfig(CHUNK_FTS_STATE_KEY, 'indexing');
    await engine.executeRaw(`DROP TABLE IF EXISTS chunk_fts`);
    const rebuiltAfterDrop = await buildChunkFtsProjection(engine, { budgetMs: 30_000 });
    expect(rebuiltAfterDrop.status).toBe('ready');
    const [actualRows] = await engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM chunk_fts`);
    expect(Number(actualRows?.n ?? 0)).toBe(Number(expectedRows?.n ?? 0));

    // 22. Capy R1 #1: open older page-routing tx holds pg_snapshot_xmin back -> reconciliation must NOT publish ready until it commits
    const rawSql = postgres(dbUrl, { max: 2, prepare: false });
    try {
      const [targetPage] = await engine.executeRaw<{ id: number; slug: string; type: string }>(
        `SELECT id, slug, type FROM pages WHERE deleted_at IS NULL AND type <> 'project' LIMIT 1`,
      );
      expect(targetPage).toBeTruthy();
      const origType = targetPage!.type;
      await engine.executeRaw(`TRUNCATE chunk_fts`);
      await engine.setConfig(CHUNK_FTS_STATE_KEY, 'pending');
      await engine.setConfig(CHUNK_FTS_BACKFILL_CURSOR_KEY, '0');
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_KEY, '1');
      await engine.setConfig(CHUNK_FTS_RECONCILE_CURSOR_KEY, '0');
      await engine.setConfig(CHUNK_FTS_RECONCILE_DIRTY_KEY, '0');
      await engine.setConfig(CHUNK_FTS_RECONCILE_PASS_CLEAN_KEY, '0');

      const holder = await rawSql.reserve();
      let txOpen = false;
      try {
        await holder.unsafe('BEGIN');
        txOpen = true;
        // Updates pages.type while chunk_fts is empty (routing trigger sees 0 rows) and stays uncommitted
        await holder.unsafe(`UPDATE pages SET type = 'project' WHERE id = $1`, [targetPage!.id]);

        const blocked = await buildChunkFtsProjection(engine, { budgetMs: 800 });
        expect(blocked.status).toBe('in_progress');
        expect(blocked.reason).toBe('active_tx_horizon');
        expect(await engine.getConfig(CHUNK_FTS_STATE_KEY)).not.toBe('ready');

        await holder.unsafe('COMMIT');
        txOpen = false;
      } finally {
        if (txOpen) await holder.unsafe('ROLLBACK').catch(() => {});
        holder.release();
      }

      // After commit, reconciliation catches the new page_type, repairs chunk_fts, and publishes ready
      const healed = await buildChunkFtsProjection(engine, { budgetMs: 30_000 });
      expect(healed.status).toBe('ready');
      expect(healed.reconcileUpdated).toBeGreaterThanOrEqual(1);
      const [cfUpdated] = await engine.executeRaw<{ page_type: string }>(
        `SELECT page_type FROM chunk_fts WHERE page_id = $1 LIMIT 1`,
        [targetPage!.id],
      );
      expect(cfUpdated?.page_type).toBe('project');
      // Restore original page type for cleanliness
      await engine.executeRaw(`UPDATE pages SET type = $1 WHERE id = $2`, [origType, targetPage!.id]);

      // 23. Capy R1 #2: budgeted buildChunkFtsProjection bounds CREATE INDEX CONCURRENTLY with statement_timeout instead of hanging
      await engine.executeRaw(`DROP INDEX CONCURRENTLY IF EXISTS ${CHUNK_FTS_INDEX_NAME}`);
      await engine.setConfig(CHUNK_FTS_STATE_KEY, 'indexing');
      const lockHolder = await rawSql.reserve();
      let lockOpen = false;
      try {
        await lockHolder.unsafe('BEGIN');
        lockOpen = true;
        await lockHolder.unsafe(`LOCK TABLE chunk_fts IN SHARE UPDATE EXCLUSIVE MODE`);
        const bounded = await buildChunkFtsProjection(engine, { budgetMs: 1_500 });
        expect(bounded.status).toBe('in_progress');
        expect(bounded.reason).toBe('budget_exhausted');
        await lockHolder.unsafe('ROLLBACK');
        lockOpen = false;
      } finally {
        if (lockOpen) await lockHolder.unsafe('ROLLBACK').catch(() => {});
        lockHolder.release();
      }
      // Once lock clears, build completes cleanly
      expect((await buildChunkFtsProjection(engine, { budgetMs: 30_000 })).status).toBe('ready');

      // 24. Opus p5 #1: startup catalog seed in checkPoolAndLoadSharedTypes must be 100% lock-free even when
      //     AccessExclusiveLock is held on both content_chunks and chunk_fts (e.g. runSchemaTransition / ALTER TABLE).
      const { checkPoolAndLoadSharedTypes } = await import('../../src/core/db.ts');
      const ddlLockHolder = await rawSql.reserve();
      const probePool = postgres(dbUrl, { max: 1, connection: { statement_timeout: 2_000 } });
      let ddlLockOpen = false;
      try {
        await ddlLockHolder.unsafe('BEGIN');
        ddlLockOpen = true;
        await ddlLockHolder.unsafe('LOCK TABLE content_chunks, chunk_fts IN ACCESS EXCLUSIVE MODE');
        // probePool has statement_timeout=2000ms; any table lock on content_chunks/chunk_fts throws 57014 instead of completing.
        await expect(checkPoolAndLoadSharedTypes(probePool, dbUrl, { persisted: false })).resolves.toBeUndefined();
        await ddlLockHolder.unsafe('ROLLBACK');
        ddlLockOpen = false;
      } finally {
        if (ddlLockOpen) await ddlLockHolder.unsafe('ROLLBACK').catch(() => {});
        ddlLockHolder.release();
        await probePool.end({ timeout: 5 }).catch(() => {});
      }
    } finally {
      await rawSql.end({ timeout: 5 }).catch(() => {});
    }
  }, 120_000);
});
