/**
 * Unit tests for scripts/bench/pooled-pg-topology-lib.ts.
 *
 * Pure deterministic tests (zero DB, zero Docker, zero network) verifying:
 *   - Parameterized pooled-PG topology profile bounds and env parsing
 *   - PostgreSQL 40P01 server-log deadlock classification (pages/sources vs other)
 *   - Dual-denominator per-1,000 comparable-search cancellation reduction math
 *   - Per-workaround independent retirement evidence gates (7-day search check
 *     never shortcuts 2-release + 14-day zero-40P01 DDL deadlock observation;
 *     expected release contents never substitute for verified installed version;
 *     never authorizes automatic production retirement)
 *   - Skinny keyword projection (chunk_fts) verification leg hook contract
 */
import { describe, expect, test } from 'bun:test';
import {
  DEFAULT_E2E_TOPOLOGY_PROFILE,
  assertDistinctPgBouncerEndpoints,
  buildIsolatedBenchE2eEnv,
  buildIsolatedBenchWorkerEnv,
  evaluateDualDenominatorReduction,
  evaluateKeywordProjectionStatus,
  evaluateWorkaroundRetirementGates,
  normalizePgEndpoint,
  parsePgDeadlockLog,
  resolveTopologyProfile,
  topologyProfileFromEnv,
  type WorkaroundRetirementEvidence,
} from '../../scripts/bench/pooled-pg-topology-lib.ts';

describe('pooled-pg-topology-lib', () => {
  test('resolveTopologyProfile and topologyProfileFromEnv clamp bounds cleanly', () => {
    const clamped = resolveTopologyProfile({
      pages: 5,
      sources: 1,
      privateRatio: 0.9,
      txPoolMax: 1,
      directPoolMax: 0,
      jobWorkers: 99,
      keywordTimeoutMs: 100,
    });
    expect(clamped.pages).toBe(20);
    expect(clamped.sources).toBe(2);
    expect(clamped.privateRatio).toBe(0.5);
    expect(clamped.txPoolMax).toBe(2);
    expect(clamped.directPoolMax).toBe(1);
    expect(clamped.jobWorkers).toBe(8);
    expect(clamped.keywordTimeoutMs).toBe(1000);

    const fromEnv = topologyProfileFromEnv({
      GBRAIN_TEST_POOLED_PG_PAGES: '140',
      GBRAIN_TEST_POOLED_PG_TX_POOL_MAX: '8',
      GBRAIN_TEST_POOLED_PG_DIRECT_POOL_MAX: '2',
      GBRAIN_TEST_POOLED_PG_JOB_WORKERS: '2',
      GBRAIN_TEST_POOLED_PG_SCHEMA_COLD_STARTS: '20',
    }, DEFAULT_E2E_TOPOLOGY_PROFILE);
    expect(fromEnv.pages).toBe(140);
    expect(fromEnv.txPoolMax).toBe(8);
    expect(fromEnv.directPoolMax).toBe(2);
    expect(fromEnv.jobWorkers).toBe(2);
    expect(fromEnv.schemaColdStarts).toBe(20);
  });

  test('parsePgDeadlockLog distinguishes pages/sources 40P01 deadlocks from other tables and ignores 57014 timeouts', () => {
    const sampleLog = [
      '2026-12-16 05:00:01.000 UTC [42] [psql] ERROR:  canceling statement due to statement timeout',
      '2026-12-16 05:00:01.001 UTC [42] [psql] STATEMENT:  SELECT * FROM pages',
      '2026-12-16 05:00:02.000 UTC [51] [gbrain] ERROR:  deadlock detected',
      '2026-12-16 05:00:02.001 UTC [51] [gbrain] DETAIL:  Process 51 waits for ShareLock on relation pages; blocked by process 52.',
      '2026-12-16 05:00:02.002 UTC [51] [gbrain] STATEMENT:  ALTER TABLE pages ENABLE ROW LEVEL SECURITY',
      '2026-12-16 05:00:03.000 UTC [60] [gbrain] ERROR:  deadlock detected',
      '2026-12-16 05:00:03.001 UTC [60] [gbrain] DETAIL:  Process 60 waits for AccessExclusiveLock on relation sources.',
      '2026-12-16 05:00:03.002 UTC [60] [gbrain] STATEMENT:  DROP TRIGGER IF EXISTS trg_sources ON sources',
      '2026-12-16 05:00:04.000 UTC [70] [gbrain] ERROR:  deadlock detected',
      '2026-12-16 05:00:04.001 UTC [70] [gbrain] DETAIL:  Process 70 waits for ShareLock on relation facts.',
      '2026-12-16 05:00:04.002 UTC [70] [gbrain] STATEMENT:  UPDATE facts SET confidence = 0.5',
    ].join('\n');

    expect(parsePgDeadlockLog(sampleLog)).toEqual({
      total_40p01: 3,
      pages_or_sources_40p01: 2,
      other_40p01: 1,
    });

    // Multi-line STATEMENT (>15 lines) with SQL array subscript [1], interleaved PID,
    // and anonymous (no [pid]) deadlock log must still classify pages/sources accurately.
    const multiLineLog = [
      '2026-12-16 06:00:01.000 UTC [91] [gbrain] ERROR:  deadlock detected',
      '2026-12-16 06:00:01.001 UTC [91] [gbrain] DETAIL:  Process 91 waits for ShareLock on relation 16389; blocked by process 92.',
      '2026-12-16 06:00:01.002 UTC [91] [gbrain] STATEMENT:  WITH ranked AS (',
      '        SELECT c.id,',
      '               c.page_id,',
      '               arr[1] AS first_tag,',
      '               c.chunk_index,',
      '               c.chunk_text,',
      '               c.model,',
      '               c.embedded_at,',
      '               c.chunk_source,',
      '               c.embedded_text_hash,',
      '               c.created_at,',
      '               c.updated_at,',
      '               c.id AS ref_id,',
      '               arr[2] AS second_tag',
      '        FROM content_chunks c',
      '        JOIN pages p ON p.id = c.page_id',
      '        WHERE p.source_id = $1',
      '      ) SELECT * FROM ranked',
      '2026-12-16 06:00:01.050 UTC [91] [gbrain] LOG:  duration: 12.4 ms',
      'ERROR:  deadlock detected',
      'DETAIL:  Process 101 waits for AccessExclusiveLock on relation 16400.',
      'STATEMENT:  ALTER TABLE',
      '        sources',
      '        ADD COLUMN IF NOT EXISTS note text',
      'LOG:  next statement',
    ].join('\n');

    expect(parsePgDeadlockLog(multiLineLog)).toEqual({
      total_40p01: 2,
      pages_or_sources_40p01: 2,
      other_40p01: 0,
    });

    // Standard Debian/Ubuntu (%m [%p] %u@%d), AWS RDS (%t:%r:%u@%d:[%p]:), and anonymous
    // STATEMENT lines containing SQL array subscripts arr[1] must classify accurately.
    const prefixVariantsLog = [
      '2026-12-16 07:00:01.000 UTC [210] postgres@gbrain ERROR:  deadlock detected',
      '2026-12-16 07:00:01.001 UTC [210] postgres@gbrain DETAIL:  Process 210 waits for ShareLock on relation 16389.',
      '2026-12-16 07:00:01.002 UTC [210] postgres@gbrain STATEMENT:  UPDATE pages SET title = $1',
      '2026-12-16 07:00:02 UTC:10.0.0.5(54321):app@gbrain:[220]:ERROR:  deadlock detected',
      '2026-12-16 07:00:02 UTC:10.0.0.5(54321):app@gbrain:[220]:DETAIL:  Process 220 waits for AccessExclusiveLock on relation 16400.',
      '2026-12-16 07:00:02 UTC:10.0.0.5(54321):app@gbrain:[220]:STATEMENT:  ALTER TABLE sources ADD COLUMN tag text',
      'ERROR:  deadlock detected',
      'DETAIL:  Process 230 waits for ShareLock on relation 16389.',
      'STATEMENT:  SELECT arr[1] FROM pages WHERE id = $1',
    ].join('\n');

    expect(parsePgDeadlockLog(prefixVariantsLog)).toEqual({
      total_40p01: 3,
      pages_or_sources_40p01: 3,
      other_40p01: 0,
    });
  });

  test('evaluateDualDenominatorReduction enforces >=90% reduction on BOTH per-1,000 comparable-search denominators', () => {
    const baseline = {
      comparable_searches: 1000,
      targeted_vector_keyword_57014: 100,
      all_search_57014: 120,
      targeted_per_1k: 100,
      all_per_1k: 120,
    };

    // Both denominators reduced by >=90%
    const bothPass = evaluateDualDenominatorReduction(baseline, {
      comparable_searches: 2000,
      targeted_vector_keyword_57014: 10,
      all_search_57014: 20,
      targeted_per_1k: 5,
      all_per_1k: 10,
    });
    expect(bothPass.comparable_volume_valid).toBe(true);
    expect(bothPass.targeted_met).toBe(true);
    expect(bothPass.all_met).toBe(true);
    expect(bothPass.both_met).toBe(true);

    // Targeted reduced >=90%, but all-search cancellations stayed too high -> must fail both_met
    const onlyTargetedPass = evaluateDualDenominatorReduction(baseline, {
      comparable_searches: 1000,
      targeted_vector_keyword_57014: 5,
      all_search_57014: 40,
      targeted_per_1k: 5,
      all_per_1k: 40,
    });
    expect(onlyTargetedPass.targeted_met).toBe(true);
    expect(onlyTargetedPass.all_met).toBe(false);
    expect(onlyTargetedPass.both_met).toBe(false);

    // Zero comparable searches invalidates the reduction check
    const zeroVol = evaluateDualDenominatorReduction(baseline, {
      comparable_searches: 0,
      targeted_vector_keyword_57014: 0,
      all_search_57014: 0,
      targeted_per_1k: 0,
      all_per_1k: 0,
    });
    expect(zeroVol.comparable_volume_valid).toBe(false);
    expect(zeroVol.both_met).toBe(false);

    // Zero baseline or negative/NaN rates never count as a >=90% reduction
    const zeroBaseline = evaluateDualDenominatorReduction(
      { comparable_searches: 1000, targeted_vector_keyword_57014: 0, all_search_57014: 0, targeted_per_1k: 0, all_per_1k: 0 },
      { comparable_searches: 1000, targeted_vector_keyword_57014: 0, all_search_57014: 0, targeted_per_1k: 0, all_per_1k: 0 },
    );
    expect(zeroBaseline.targeted_reduction_ratio).toBeNull();
    expect(zeroBaseline.all_reduction_ratio).toBeNull();
    expect(zeroBaseline.both_met).toBe(false);

    const nanRates = evaluateDualDenominatorReduction(
      { ...baseline, targeted_per_1k: Number.NaN },
      { comparable_searches: 1000, targeted_vector_keyword_57014: 0, all_search_57014: 0, targeted_per_1k: -1, all_per_1k: 0 },
    );
    expect(nanRates.targeted_met).toBe(false);
    expect(nanRates.both_met).toBe(false);
  });

  test('evaluateWorkaroundRetirementGates keeps search-cancellation and DDL-deadlock gates strictly independent and never auto-authorizes retirement', () => {
    const baseEvidence: WorkaroundRetirementEvidence = {
      installed_version_verified: true,
      expected_release_contains_fix: true,
      search_observation_days: 7,
      baseline_rates: {
        comparable_searches: 1000,
        targeted_vector_keyword_57014: 100,
        all_search_57014: 120,
        targeted_per_1k: 100,
        all_per_1k: 120,
      },
      post_upgrade_rates: {
        comparable_searches: 1500,
        targeted_vector_keyword_57014: 6,
        all_search_57014: 9,
        targeted_per_1k: 4,
        all_per_1k: 6,
      },
      post_upgrade_failed_searches: 0,
      post_upgrade_speculative_walk_per_1k: 1,
      consecutive_releases_observed: 1,
      ddl_deadlock_observation_days: 7,
      pages_sources_40p01_count: 0,
    };

    // 7-day passing search check NEVER shortcuts 2-release + 14-day DDL deadlock gate
    const sevenDayOnly = evaluateWorkaroundRetirementGates(baseEvidence);
    expect(sevenDayOnly.automatic_retirement_authorized).toBe(false);
    expect(sevenDayOnly.operator_signoff_required).toBe(true);
    expect(sevenDayOnly.search_cancellation_workarounds.eligible_for_operator_review).toBe(true);
    expect(sevenDayOnly.ddl_deadlock_workarounds.eligible_for_operator_review).toBe(false);
    expect(sevenDayOnly.ddl_deadlock_workarounds.unmet_requirements).toEqual([
      'consecutive_releases_below_2',
      'ddl_deadlock_observation_below_14_days',
    ]);

    // Unverified installed version fails BOTH gates even if expected release contains the fix
    const unverifiedInstall = evaluateWorkaroundRetirementGates({
      ...baseEvidence,
      installed_version_verified: false,
      consecutive_releases_observed: 2,
      ddl_deadlock_observation_days: 14,
    });
    expect(unverifiedInstall.search_cancellation_workarounds.eligible_for_operator_review).toBe(false);
    expect(unverifiedInstall.search_cancellation_workarounds.unmet_requirements).toContain('installed_version_unverified');
    expect(unverifiedInstall.ddl_deadlock_workarounds.eligible_for_operator_review).toBe(false);
    expect(unverifiedInstall.ddl_deadlock_workarounds.unmet_requirements).toContain('installed_version_unverified');

    // Any 40P01 on pages/sources blocks DDL retirement even across 2 releases + 14 days
    const deadlockObserved = evaluateWorkaroundRetirementGates({
      ...baseEvidence,
      consecutive_releases_observed: 2,
      ddl_deadlock_observation_days: 14,
      pages_sources_40p01_count: 1,
    });
    expect(deadlockObserved.ddl_deadlock_workarounds.eligible_for_operator_review).toBe(false);
    expect(deadlockObserved.ddl_deadlock_workarounds.unmet_requirements).toEqual(['pages_sources_40p01_deadlocks_nonzero']);

    // Both gates satisfied still requires explicit operator sign-off (never automatic)
    const bothMet = evaluateWorkaroundRetirementGates({
      ...baseEvidence,
      consecutive_releases_observed: 2,
      ddl_deadlock_observation_days: 14,
      pages_sources_40p01_count: 0,
    });
    expect(bothMet.search_cancellation_workarounds.eligible_for_operator_review).toBe(true);
    expect(bothMet.ddl_deadlock_workarounds.eligible_for_operator_review).toBe(true);
    expect(bothMet.automatic_retirement_authorized).toBe(false);
    expect(bothMet.operator_signoff_required).toBe(true);

    // NaN / negative / under-window / hard-failure / high-walk inputs MUST fail closed
    const nanEvidence = evaluateWorkaroundRetirementGates({
      ...baseEvidence,
      search_observation_days: Number.NaN,
      post_upgrade_failed_searches: Number.NaN,
      post_upgrade_speculative_walk_per_1k: Number.NaN,
      consecutive_releases_observed: Number.NaN,
      ddl_deadlock_observation_days: Number.NaN,
      pages_sources_40p01_count: Number.NaN,
    });
    expect(nanEvidence.search_cancellation_workarounds.eligible_for_operator_review).toBe(false);
    expect(nanEvidence.search_cancellation_workarounds.unmet_requirements).toEqual([
      'search_observation_window_below_7_days',
      'post_upgrade_hard_search_failures_nonzero',
      'speculative_index_walk_timeouts_above_threshold',
    ]);
    expect(nanEvidence.ddl_deadlock_workarounds.eligible_for_operator_review).toBe(false);
    expect(nanEvidence.ddl_deadlock_workarounds.unmet_requirements).toEqual([
      'consecutive_releases_below_2',
      'ddl_deadlock_observation_below_14_days',
      'pages_sources_40p01_deadlocks_nonzero',
    ]);

    const negativeAndBrokenSearch = evaluateWorkaroundRetirementGates({
      ...baseEvidence,
      search_observation_days: 6,
      post_upgrade_failed_searches: -1,
      post_upgrade_speculative_walk_per_1k: 8,
      consecutive_releases_observed: 2,
      ddl_deadlock_observation_days: 14,
      pages_sources_40p01_count: -2,
    });
    expect(negativeAndBrokenSearch.search_cancellation_workarounds.eligible_for_operator_review).toBe(false);
    expect(negativeAndBrokenSearch.search_cancellation_workarounds.unmet_requirements).toEqual([
      'search_observation_window_below_7_days',
      'post_upgrade_hard_search_failures_nonzero',
      'speculative_index_walk_timeouts_above_threshold',
    ]);
    expect(negativeAndBrokenSearch.ddl_deadlock_workarounds.eligible_for_operator_review).toBe(false);
    expect(negativeAndBrokenSearch.ddl_deadlock_workarounds.unmet_requirements).toEqual([
      'pages_sources_40p01_deadlocks_nonzero',
    ]);
  });

  test('evaluateKeywordProjectionStatus verifies healthy chunk_fts snapshots and fails on drift or broken routing', () => {
    const healthyStatus = {
      engineKind: 'postgres',
      tableExists: true,
      useChunkFts: 'on' as const,
      state: 'ready',
      version: '1',
      indexMode: 'btree_gin' as const,
      indexExists: true,
      indexValid: true,
      indexBuilding: false,
      indexIsComposite: true,
      btreeGinInstalled: true,
      selectable: true,
      rlsActive: false,
      rlsReadable: true,
      sourceChunksCount: 384,
      projectionRowsCount: 384,
      backfillCursor: 384,
      sampledDrift: { missing: 0, drifted: 0, nullVector: 0, total: 0 },
      storageBytes: { heapBytes: 65536, toastBytes: 0, indexBytes: 131072, totalBytes: 196608 },
    };

    const verified = evaluateKeywordProjectionStatus(healthyStatus, {
      active: true,
      indexMode: 'btree_gin',
      reason: 'ready',
      killSwitchOffActive: false,
    });
    expect(verified.leg).toBe('chunk_fts_projection');
    expect(verified.status).toBe('verified');
    expect(verified.table_present).toBe(true);
    expect(verified.checks).toHaveLength(8);
    expect(verified.checks.every(c => c.passed)).toBe(true);
    expect(verified.details.sampled_drift_total).toBe(0);
    expect(verified.details.routing_active).toBe(true);

    const drifted = evaluateKeywordProjectionStatus(
      {
        ...healthyStatus,
        projectionRowsCount: 380,
        sampledDrift: { missing: 4, drifted: 0, nullVector: 0, total: 4 },
      },
      {
        active: false,
        indexMode: 'btree_gin',
        reason: 'not_ready',
        killSwitchOffActive: true,
      },
    );
    expect(drifted.status).toBe('failed');
    const failedNames = drifted.checks.filter(c => !c.passed).map(c => c.name);
    expect(failedNames).toEqual([
      'row_parity',
      'zero_sampled_drift',
      'pooled_routing_active',
      'kill_switch_reversible',
    ]);
  });

  test('assertDistinctPgBouncerEndpoints rejects missing URLs and implicit-vs-explicit default port collisions', () => {
    expect(normalizePgEndpoint('postgres://u@127.0.0.1/db')).toBe('127.0.0.1:5432');
    expect(normalizePgEndpoint('postgres://u@LOCALHOST:55433/db')).toBe('127.0.0.1:55433');
    expect(normalizePgEndpoint('postgres://u@[::1]:5432/db')).toBe('127.0.0.1:5432');
    expect(normalizePgEndpoint('postgres:///db?host=/var/run/pgbouncer')).toBe('/var/run/pgbouncer:5432');
    expect(() => assertDistinctPgBouncerEndpoints(undefined, 'postgres://u@127.0.0.1:5432/db')).toThrow(/configured CI PgBouncer fixture/);
    expect(() => assertDistinctPgBouncerEndpoints('postgres://u@127.0.0.1:55433/db', undefined)).toThrow(/configured CI PgBouncer fixture/);
    expect(() => assertDistinctPgBouncerEndpoints('postgres://u@127.0.0.1/db', 'postgres://u@127.0.0.1:5432/db')).toThrow(/distinct pooled and direct endpoints/);
    expect(() => assertDistinctPgBouncerEndpoints('postgres://u@localhost:5432/db', 'postgres://u@127.0.0.1:5432/db')).toThrow(/distinct pooled and direct endpoints/);
    expect(() => assertDistinctPgBouncerEndpoints('postgres://u@[::1]:5432/db', 'postgres://u@127.0.0.1:5432/db')).toThrow(/distinct pooled and direct endpoints/);
    expect(() => assertDistinctPgBouncerEndpoints('postgres:///db?host=/var/run/pgbouncer', 'postgres:///db?host=/var/run/postgresql')).not.toThrow();
    expect(() => assertDistinctPgBouncerEndpoints('postgres://u@127.0.0.1:55433/db', 'postgres://u@127.0.0.1:5432/db')).not.toThrow();
  });

  test('buildIsolatedBenchE2eEnv and buildIsolatedBenchWorkerEnv scrub ambient home and database overrides', () => {
    const ambient: NodeJS.ProcessEnv = {
      PATH: '/usr/bin',
      GBRAIN_HOME: '/operator/real-home',
      DATABASE_URL: 'postgres://ambient/prod',
      GBRAIN_DATABASE_URL: 'postgres://ambient/prod',
      GBRAIN_DIRECT_DATABASE_URL: 'postgres://ambient/prod-direct',
      GBRAIN_DISABLE_DIRECT_POOL: '1',
      GBRAIN_PREPARE: '1',
      PGMAX_PIPELINE: '4',
      GBRAIN_AUDIT_DIR: '/operator/audit',
      GBRAIN_SYNC_FAILURES_DIR: '/operator/failures',
    };

    const e2eEnv = buildIsolatedBenchE2eEnv(
      ambient,
      'postgres://gbrain_test@127.0.0.1:5432/gbrain_test',
      'postgres://gbrain_test@127.0.0.1:55433/gbrain_test',
    );
    expect(e2eEnv.GBRAIN_HOME).toBeUndefined();
    expect(e2eEnv.GBRAIN_DATABASE_URL).toBeUndefined();
    expect(e2eEnv.GBRAIN_DIRECT_DATABASE_URL).toBeUndefined();
    expect(e2eEnv.GBRAIN_DISABLE_DIRECT_POOL).toBeUndefined();
    expect(e2eEnv.GBRAIN_PREPARE).toBeUndefined();
    expect(e2eEnv.PGMAX_PIPELINE).toBeUndefined();
    expect(e2eEnv.GBRAIN_AUDIT_DIR).toBeUndefined();
    expect(e2eEnv.GBRAIN_SYNC_FAILURES_DIR).toBeUndefined();
    expect(e2eEnv.DATABASE_URL).toBe('postgres://gbrain_test@127.0.0.1:5432/gbrain_test');
    expect(e2eEnv.GBRAIN_PGBOUNCER_URL).toBe('postgres://gbrain_test@127.0.0.1:55433/gbrain_test');
    expect(e2eEnv.GBRAIN_PGBOUNCER_DIRECT_URL).toBe('postgres://gbrain_test@127.0.0.1:5432/gbrain_test');
    expect(e2eEnv.GBRAIN_CI_REQUIRE_PGBOUNCER).toBe('1');
    expect(e2eEnv.GBRAIN_TEST_ALLOW_DATABASE_URL).toBe('1');

    const workerEnv = buildIsolatedBenchWorkerEnv(
      ambient,
      '/tmp/isolated-bench',
      'postgres://gbrain_test@127.0.0.1:55433/bench_db?prepare=false',
      'postgres://gbrain_test@127.0.0.1:5432/bench_db',
      3,
    );
    expect(workerEnv.GBRAIN_HOME).toBe('/tmp/isolated-bench');
    expect(workerEnv.DATABASE_URL).toBeUndefined();
    expect(workerEnv.GBRAIN_DATABASE_URL).toBeUndefined();
    expect(workerEnv.GBRAIN_DISABLE_DIRECT_POOL).toBeUndefined();
    expect(workerEnv.GBRAIN_PREPARE).toBeUndefined();
    expect(workerEnv.PGMAX_PIPELINE).toBeUndefined();
    expect(workerEnv.GBRAIN_AUDIT_DIR).toBeUndefined();
    expect(workerEnv.GBRAIN_SYNC_FAILURES_DIR).toBeUndefined();
    expect(workerEnv.GBRAIN_BENCH_WORKER_DB_URL).toBe('postgres://gbrain_test@127.0.0.1:55433/bench_db?prepare=false');
    expect(workerEnv.GBRAIN_DIRECT_DATABASE_URL).toBe('postgres://gbrain_test@127.0.0.1:5432/bench_db');
    expect(workerEnv.GBRAIN_DIRECT_POOL_SIZE).toBe('3');
  });
});
