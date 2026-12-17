/**
 * Pure deterministic helpers for the parameterized multi-process pooled-Postgres
 * topology regression profile and operator workaround-retirement gates.
 *
 * 100% synthetic, generic, and reusable across unit tests, PgBouncer E2E tests,
 * and the standalone isolated Docker PG16 + PgBouncer runner. Reuses core
 * workload/log/rate math from search-outcome-baseline-lib.ts without duplication.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import {
  buildChunkFtsProjection,
  inspectChunkFtsStatus,
  type ChunkFtsStatus,
  type ChunkFtsStorageBytes,
} from '../../src/core/postgres-engine/chunk-fts-builder.ts';
import {
  invalidateChunkFtsReadiness,
  resolveChunkFtsRouting,
  type ChunkFtsProbeReader,
} from '../../src/core/postgres-engine/chunk-fts-readiness.ts';
import { USE_CHUNK_FTS_KEY } from '../../src/core/search/chunk-fts-config.ts';
import {
  DEFAULT_QUERY_MIX,
  type DualDenominatorRates,
  type QueryMixWeights,
  type PgCancellationCounts,
} from './search-outcome-baseline-lib.ts';

export interface PooledPgTopologyProfile {
  seed: number;
  pages: number;
  chunksPerPage: number;
  dims: number;
  sources: number;
  privateRatio: number;
  queries: number;
  searchConcurrency: number;
  txPoolMax: number;
  directPoolMax: number;
  jobWorkers: number;
  workerPauseMs: number;
  schemaColdStarts: number;
  keywordTimeoutMs: number;
  queryMix: QueryMixWeights;
}

export const DEFAULT_E2E_TOPOLOGY_PROFILE: PooledPgTopologyProfile = {
  seed: 424242,
  pages: 96,
  chunksPerPage: 4,
  dims: 1536,
  sources: 3,
  privateRatio: 0.15,
  queries: 36,
  searchConcurrency: 4,
  txPoolMax: 6,
  directPoolMax: 3,
  jobWorkers: 1,
  workerPauseMs: 25,
  schemaColdStarts: 12,
  keywordTimeoutMs: 1000,
  queryMix: { ...DEFAULT_QUERY_MIX },
};

export const DEFAULT_BENCH_TOPOLOGY_PROFILE: PooledPgTopologyProfile = {
  seed: 424242,
  pages: 300,
  chunksPerPage: 5,
  dims: 1536,
  sources: 4,
  privateRatio: 0.15,
  queries: 80,
  searchConcurrency: 6,
  txPoolMax: 10,
  directPoolMax: 3,
  jobWorkers: 2,
  workerPauseMs: 25,
  schemaColdStarts: 24,
  keywordTimeoutMs: 8000,
  queryMix: { ...DEFAULT_QUERY_MIX },
};

function clampInt(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, Math.floor(value)));
}

function clampFloat(value: number, min: number, max: number): number {
  if (!Number.isFinite(value)) return min;
  return Math.max(min, Math.min(max, value));
}

export function resolveTopologyProfile(
  overrides: Partial<PooledPgTopologyProfile> = {},
  base: PooledPgTopologyProfile = DEFAULT_E2E_TOPOLOGY_PROFILE,
): PooledPgTopologyProfile {
  const merged = { ...base, ...overrides };
  return {
    seed: clampInt(merged.seed, 1, 2_147_483_647),
    pages: clampInt(merged.pages, 20, 50_000),
    chunksPerPage: clampInt(merged.chunksPerPage, 1, 32),
    dims: clampInt(merged.dims, 64, 2000),
    sources: clampInt(merged.sources, 2, 32),
    privateRatio: clampFloat(merged.privateRatio, 0.05, 0.5),
    queries: clampInt(merged.queries, 10, 10_000),
    searchConcurrency: clampInt(merged.searchConcurrency, 1, 32),
    txPoolMax: clampInt(merged.txPoolMax, 2, 64),
    directPoolMax: clampInt(merged.directPoolMax, 1, 16),
    jobWorkers: clampInt(merged.jobWorkers, 0, 8),
    workerPauseMs: clampInt(merged.workerPauseMs, 0, 5000),
    schemaColdStarts: clampInt(merged.schemaColdStarts, 2, 200),
    keywordTimeoutMs: clampInt(merged.keywordTimeoutMs, 1000, 60_000),
    queryMix: { ...base.queryMix, ...(overrides.queryMix ?? {}) },
  };
}

export function topologyProfileFromEnv(
  env: Record<string, string | undefined>,
  base: PooledPgTopologyProfile = DEFAULT_E2E_TOPOLOGY_PROFILE,
): PooledPgTopologyProfile {
  const num = (key: string): number | undefined => {
    const raw = env[key];
    if (raw === undefined || raw.trim() === '') return undefined;
    const parsed = Number(raw);
    return Number.isFinite(parsed) ? parsed : undefined;
  };
  const overrides: Partial<PooledPgTopologyProfile> = {};
  const map: Array<[keyof Omit<PooledPgTopologyProfile, 'queryMix'>, string]> = [
    ['seed', 'GBRAIN_TEST_POOLED_PG_SEED'],
    ['pages', 'GBRAIN_TEST_POOLED_PG_PAGES'],
    ['chunksPerPage', 'GBRAIN_TEST_POOLED_PG_CHUNKS_PER_PAGE'],
    ['dims', 'GBRAIN_TEST_POOLED_PG_DIMS'],
    ['sources', 'GBRAIN_TEST_POOLED_PG_SOURCES'],
    ['privateRatio', 'GBRAIN_TEST_POOLED_PG_PRIVATE_RATIO'],
    ['queries', 'GBRAIN_TEST_POOLED_PG_QUERIES'],
    ['searchConcurrency', 'GBRAIN_TEST_POOLED_PG_SEARCH_CONCURRENCY'],
    ['txPoolMax', 'GBRAIN_TEST_POOLED_PG_TX_POOL_MAX'],
    ['directPoolMax', 'GBRAIN_TEST_POOLED_PG_DIRECT_POOL_MAX'],
    ['jobWorkers', 'GBRAIN_TEST_POOLED_PG_JOB_WORKERS'],
    ['workerPauseMs', 'GBRAIN_TEST_POOLED_PG_WORKER_PAUSE_MS'],
    ['schemaColdStarts', 'GBRAIN_TEST_POOLED_PG_SCHEMA_COLD_STARTS'],
    ['keywordTimeoutMs', 'GBRAIN_TEST_POOLED_PG_KEYWORD_TIMEOUT_MS'],
  ];
  for (const [field, envKey] of map) {
    const val = num(envKey);
    if (val !== undefined) overrides[field] = val;
  }
  return resolveTopologyProfile(overrides, base);
}

// ---------------------------------------------------------------------------
// Postgres server-log 40P01 deadlock classifier
// ---------------------------------------------------------------------------

export interface PgDeadlockCounts {
  total_40p01: number;
  pages_or_sources_40p01: number;
  other_40p01: number;
}

/**
 * Parse PostgreSQL server stderr logs for SQLSTATE 40P01 deadlock errors and
 * classify whether the deadlock detail or statement references `pages` or `sources`.
 */
export function parsePgDeadlockLog(logText: string): PgDeadlockCounts {
  const counts: PgDeadlockCounts = {
    total_40p01: 0,
    pages_or_sources_40p01: 0,
    other_40p01: 0,
  };
  const lines = logText.split(/\r?\n/);
  const pendingByPid = new Map<string, { chunks: string[]; linesSeen: number }>();

  const parseLogHeader = (line: string): { pid: string | null; tag: string | null } => {
    if (/^\s/.test(line)) return { pid: null, tag: null };
    const tagMatch = /(?:^|[\s:\]])(ERROR|FATAL|PANIC|LOG|WARNING|NOTICE|DETAIL|HINT|CONTEXT|STATEMENT):/i.exec(line);
    if (!tagMatch) return { pid: null, tag: null };
    const prefix = line.slice(0, tagMatch.index);
    const pidMatch = /\[(\d+)\]/.exec(prefix);
    return {
      pid: pidMatch ? pidMatch[1]! : null,
      tag: tagMatch[1]!.toUpperCase(),
    };
  };

  const flushPid = (pid: string) => {
    const entry = pendingByPid.get(pid);
    if (!entry) return;
    pendingByPid.delete(pid);
    const body = entry.chunks.join('\n');
    counts.total_40p01 += 1;
    if (/\b(?:pages|sources)\b/i.test(body)) {
      counts.pages_or_sources_40p01 += 1;
    } else {
      counts.other_40p01 += 1;
    }
  };

  const CONTINUATION_TAGS = new Set(['DETAIL', 'HINT', 'CONTEXT', 'STATEMENT']);
  const TOP_LEVEL_TAGS = new Set(['ERROR', 'FATAL', 'PANIC', 'LOG', 'WARNING', 'NOTICE']);

  let activePid: string | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const isIndented = /^\s+/.test(line);
    const { pid, tag } = parseLogHeader(line);
    const isDeadlockError = tag === 'ERROR' &&
      /deadlock detected|SQLSTATE\s*40P01|\b40P01\b/i.test(line);

    if (isDeadlockError) {
      const key = pid ?? ('anon-' + i);
      if (pendingByPid.has(key)) flushPid(key);
      if (!pid && activePid && activePid.startsWith('anon-') && pendingByPid.has(activePid)) {
        flushPid(activePid);
      }
      activePid = key;
      pendingByPid.set(key, { chunks: [line], linesSeen: 0 });
      continue;
    }

    const isContinuationHeader = tag !== null && CONTINUATION_TAGS.has(tag);
    const isNewTopLevelRecord = tag !== null && TOP_LEVEL_TAGS.has(tag);

    if (pid) activePid = pid;
    const ownerPid = pid ?? activePid;

    if (ownerPid && pendingByPid.has(ownerPid)) {
      if (isNewTopLevelRecord) {
        flushPid(ownerPid);
        continue;
      }
      const entry = pendingByPid.get(ownerPid)!;
      if (isContinuationHeader || isIndented) {
        entry.chunks.push(line);
        entry.linesSeen += 1;
        if (entry.linesSeen >= 200) {
          flushPid(ownerPid);
        }
      } else if (!isIndented && line.trim().length > 0) {
        flushPid(ownerPid);
      }
    }
  }

  for (const pid of [...pendingByPid.keys()]) {
    flushPid(pid);
  }
  return counts;
}

// ---------------------------------------------------------------------------
// Dual-denominator reduction & per-workaround retirement gate evaluation
// ---------------------------------------------------------------------------

export interface DualDenominatorReductionReport {
  comparable_volume_valid: boolean;
  min_relative_reduction: number;
  targeted_reduction_ratio: number | null;
  all_reduction_ratio: number | null;
  targeted_met: boolean;
  all_met: boolean;
  both_met: boolean;
}

/**
 * Evaluate whether post-upgrade cancellations achieve at least
 * `minRelativeReduction` (default 0.90 = >=90% reduction) on BOTH normalized
 * denominators per 1,000 comparable searches:
 *   1. targeted vector + keyword cancellations per 1,000 comparable searches
 *   2. all search cancellations per 1,000 comparable searches
 */
export function evaluateDualDenominatorReduction(
  baseline: DualDenominatorRates,
  postUpgrade: DualDenominatorRates,
  minRelativeReduction = 0.9,
): DualDenominatorReductionReport {
  const thresholdValid = Number.isFinite(minRelativeReduction) && minRelativeReduction > 0 && minRelativeReduction <= 1;
  const valid =
    Number.isFinite(baseline.comparable_searches) && baseline.comparable_searches > 0 &&
    Number.isFinite(postUpgrade.comparable_searches) && postUpgrade.comparable_searches > 0;
  if (!valid) {
    return {
      comparable_volume_valid: false,
      min_relative_reduction: minRelativeReduction,
      targeted_reduction_ratio: null,
      all_reduction_ratio: null,
      targeted_met: false,
      all_met: false,
      both_met: false,
    };
  }

  const ratio = (before: number, after: number): number | null => {
    if (!Number.isFinite(before) || !Number.isFinite(after) || before <= 0 || after < 0) {
      return null;
    }
    return Math.round(((before - after) / before) * 10_000) / 10_000;
  };

  const targetedRatio = ratio(baseline.targeted_per_1k, postUpgrade.targeted_per_1k);
  const allRatio = ratio(baseline.all_per_1k, postUpgrade.all_per_1k);
  const targetedMet = thresholdValid && targetedRatio !== null && targetedRatio >= minRelativeReduction;
  const allMet = thresholdValid && allRatio !== null && allRatio >= minRelativeReduction;

  return {
    comparable_volume_valid: true,
    min_relative_reduction: minRelativeReduction,
    targeted_reduction_ratio: targetedRatio,
    all_reduction_ratio: allRatio,
    targeted_met: targetedMet,
    all_met: allMet,
    both_met: targetedMet && allMet,
  };
}

export interface WorkaroundRetirementEvidence {
  /** Whether the operator verified the actual running binary version across all processes. */
  installed_version_verified: boolean;
  /** Whether expected release contents were checked (necessary context, never sufficient alone). */
  expected_release_contains_fix: boolean;
  /** Post-upgrade passive telemetry observation window in whole days for search cancellations. */
  search_observation_days: number;
  /** Baseline and post-upgrade dual-denominator rates per 1,000 comparable searches. */
  baseline_rates: DualDenominatorRates;
  post_upgrade_rates: DualDenominatorRates;
  /** Hard search failures (outcome === 'failed') observed post-upgrade. */
  post_upgrade_failed_searches: number;
  /** Post-upgrade speculative 2s index-walk timeouts per 1,000 comparable searches. */
  post_upgrade_speculative_walk_per_1k: number;
  /** Max allowed speculative index-walk timeouts per 1,000 comparable searches (default 5). */
  max_speculative_walk_per_1k?: number;
  /** Number of consecutive releases observed without DDL deadlocks. */
  consecutive_releases_observed: number;
  /** Post-upgrade observation days for DDL deadlocks on pages/sources. */
  ddl_deadlock_observation_days: number;
  /** Count of SQLSTATE 40P01 deadlocks involving pages or sources in the observation window. */
  pages_sources_40p01_count: number;
  /** Minimum relative cancellation reduction required on both denominators (default 0.90). */
  min_relative_reduction?: number;
}

export interface WorkaroundGateVerdict {
  eligible_for_operator_review: boolean;
  unmet_requirements: string[];
}

export interface WorkaroundRetirementEvaluation {
  /** Automated reports never authorize automatic production retirement. */
  automatic_retirement_authorized: false;
  operator_signoff_required: true;
  dual_denominator: DualDenominatorReductionReport;
  search_cancellation_workarounds: WorkaroundGateVerdict;
  ddl_deadlock_workarounds: WorkaroundGateVerdict;
}

/**
 * Evaluate independent per-workaround retirement evidence gates.
 *
 * Invariants enforced:
 *   1. Expected release contents never substitute for verified installed version
 *      and measured post-upgrade telemetry.
 *   2. Search-cancellation workarounds require >=7 days of post-upgrade telemetry
 *      meeting BOTH per-1,000 comparable-search cancellation reduction targets,
 *      zero hard search failures, and bounded speculative index-walk timeouts.
 *   3. DDL deadlock workarounds (pages/sources 40P01) are evaluated independently
 *      and require >=2 consecutive releases AND >=14 days with zero 40P01 deadlocks
 *      on pages/sources. A passing 7-day search check NEVER shortcuts this gate.
 *   4. Automated evaluation NEVER authorizes automatic production retirement.
 */
export function evaluateWorkaroundRetirementGates(
  evidence: WorkaroundRetirementEvidence,
): WorkaroundRetirementEvaluation {
  const minReduction = evidence.min_relative_reduction ?? 0.9;
  const maxSpeculativePer1k = evidence.max_speculative_walk_per_1k ?? 5;
  const dual = evaluateDualDenominatorReduction(
    evidence.baseline_rates,
    evidence.post_upgrade_rates,
    minReduction,
  );

  const searchUnmet: string[] = [];
  if (!evidence.expected_release_contains_fix) searchUnmet.push('expected_release_missing_fix');
  if (!evidence.installed_version_verified) searchUnmet.push('installed_version_unverified');
  if (!(Number.isFinite(evidence.search_observation_days) && evidence.search_observation_days >= 7)) {
    searchUnmet.push('search_observation_window_below_7_days');
  }
  if (!dual.comparable_volume_valid) searchUnmet.push('comparable_search_volume_zero');
  if (!dual.targeted_met) searchUnmet.push('targeted_per_1k_reduction_unmet');
  if (!dual.all_met) searchUnmet.push('all_per_1k_reduction_unmet');
  if (!(Number.isFinite(evidence.post_upgrade_failed_searches) && evidence.post_upgrade_failed_searches === 0)) {
    searchUnmet.push('post_upgrade_hard_search_failures_nonzero');
  }
  if (
    !(
      Number.isFinite(maxSpeculativePer1k) &&
      maxSpeculativePer1k >= 0 &&
      Number.isFinite(evidence.post_upgrade_speculative_walk_per_1k) &&
      evidence.post_upgrade_speculative_walk_per_1k >= 0 &&
      evidence.post_upgrade_speculative_walk_per_1k <= maxSpeculativePer1k
    )
  ) {
    searchUnmet.push('speculative_index_walk_timeouts_above_threshold');
  }

  const ddlUnmet: string[] = [];
  if (!evidence.expected_release_contains_fix) ddlUnmet.push('expected_release_missing_fix');
  if (!evidence.installed_version_verified) ddlUnmet.push('installed_version_unverified');
  if (!(Number.isFinite(evidence.consecutive_releases_observed) && evidence.consecutive_releases_observed >= 2)) {
    ddlUnmet.push('consecutive_releases_below_2');
  }
  if (!(Number.isFinite(evidence.ddl_deadlock_observation_days) && evidence.ddl_deadlock_observation_days >= 14)) {
    ddlUnmet.push('ddl_deadlock_observation_below_14_days');
  }
  if (!(Number.isFinite(evidence.pages_sources_40p01_count) && evidence.pages_sources_40p01_count === 0)) {
    ddlUnmet.push('pages_sources_40p01_deadlocks_nonzero');
  }

  return {
    automatic_retirement_authorized: false,
    operator_signoff_required: true,
    dual_denominator: dual,
    search_cancellation_workarounds: {
      eligible_for_operator_review: searchUnmet.length === 0,
      unmet_requirements: searchUnmet,
    },
    ddl_deadlock_workarounds: {
      eligible_for_operator_review: ddlUnmet.length === 0,
      unmet_requirements: ddlUnmet,
    },
  };
}

// ---------------------------------------------------------------------------
// Skinny keyword projection (chunk_fts) verification leg
// ---------------------------------------------------------------------------

export type KeywordProjectionLegStatus = 'verified' | 'failed';

export interface KeywordProjectionLegCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export interface KeywordProjectionRoutingProbe {
  active: boolean;
  indexMode: string | null;
  reason: string;
  killSwitchOffActive?: boolean;
}

export interface KeywordProjectionLegDetails {
  state: string;
  index_mode: string | null;
  index_valid: boolean;
  source_chunks: number;
  projection_rows: number | null;
  sampled_drift_total: number | null;
  storage_bytes: ChunkFtsStorageBytes | null;
  routing_active: boolean | null;
  routing_reason: string | null;
}

export interface KeywordProjectionLegReport {
  leg: 'chunk_fts_projection';
  status: KeywordProjectionLegStatus;
  table_present: boolean;
  checks: KeywordProjectionLegCheck[];
  details: KeywordProjectionLegDetails;
  note: string;
}

/**
 * Pure evaluator converting a ChunkFtsStatus snapshot (plus optional pooled
 * routing and kill-switch probes) into a structured verification report.
 */
export function evaluateKeywordProjectionStatus(
  status: ChunkFtsStatus,
  routing?: KeywordProjectionRoutingProbe,
): KeywordProjectionLegReport {
  const checks: KeywordProjectionLegCheck[] = [
    {
      name: 'table_exists',
      passed: status.tableExists,
      detail: status.tableExists ? 'public.chunk_fts exists' : 'public.chunk_fts missing',
    },
    {
      name: 'state_ready',
      passed: status.state === 'ready',
      detail: 'state=' + status.state,
    },
    {
      name: 'index_valid',
      passed: status.indexExists && status.indexValid,
      detail: 'index_mode=' + (status.indexMode ?? 'none') + ', exists=' + String(status.indexExists) + ', valid=' + String(status.indexValid),
    },
    {
      name: 'readable',
      passed: status.selectable && (!status.rlsActive || status.rlsReadable),
      detail: 'selectable=' + String(status.selectable) + ', rlsActive=' + String(status.rlsActive) + ', rlsReadable=' + String(status.rlsReadable),
    },
    {
      name: 'row_parity',
      passed: status.projectionRowsCount !== null && status.projectionRowsCount === status.sourceChunksCount,
      detail: 'source_chunks=' + String(status.sourceChunksCount) + ', projection_rows=' + String(status.projectionRowsCount),
    },
    {
      name: 'zero_sampled_drift',
      passed: status.sampledDrift !== null && status.sampledDrift.total === 0,
      detail: status.sampledDrift
        ? 'drift_total=' + String(status.sampledDrift.total) + ' (missing=' + String(status.sampledDrift.missing) + ', drifted=' + String(status.sampledDrift.drifted) + ', null_vector=' + String(status.sampledDrift.nullVector) + ')'
        : 'sampled drift unavailable',
    },
  ];

  if (routing) {
    checks.push({
      name: 'pooled_routing_active',
      passed: routing.active,
      detail: 'active=' + String(routing.active) + ', index_mode=' + (routing.indexMode ?? 'none') + ', reason=' + routing.reason,
    });
    if (routing.killSwitchOffActive !== undefined) {
      checks.push({
        name: 'kill_switch_reversible',
        passed: routing.killSwitchOffActive === false,
        detail: 'use_chunk_fts=off -> active=' + String(routing.killSwitchOffActive),
      });
    }
  }

  const allPassed = checks.every(c => c.passed);
  return {
    leg: 'chunk_fts_projection',
    status: allPassed ? 'verified' : 'failed',
    table_present: status.tableExists,
    checks,
    details: {
      state: status.state,
      index_mode: status.indexMode,
      index_valid: status.indexValid,
      source_chunks: status.sourceChunksCount,
      projection_rows: status.projectionRowsCount,
      sampled_drift_total: status.sampledDrift?.total ?? null,
      storage_bytes: status.storageBytes,
      routing_active: routing ? routing.active : null,
      routing_reason: routing ? routing.reason : null,
    },
    note: allPassed
      ? 'Skinny keyword projection (chunk_fts) ready, indexed, parity-verified, and routing cleanly.'
      : 'Skinny keyword projection check failed: ' + checks.filter(c => !c.passed).map(c => c.name).join(', '),
  };
}

/**
 * End-to-end verification leg for the Postgres skinny keyword projection
 * (`chunk_fts`, migration v354): inspects readiness/drift, optionally completes
 * the online builder/reconciler, verifies pooled search routing, and optionally
 * proves the `search.use_chunk_fts = 'off'` kill switch restores cleanly.
 */
export async function probeKeywordProjectionLeg(
  controlEngine: BrainEngine,
  opts: {
    searchEngine?: BrainEngine;
    ensureBuilt?: boolean;
    verifyKillSwitch?: boolean;
  } = {},
): Promise<KeywordProjectionLegReport> {
  let status = await inspectChunkFtsStatus(controlEngine, { exactCounts: true });
  const needsBuild = !status.tableExists
    || status.state !== 'ready'
    || !status.indexValid
    || status.projectionRowsCount === null
    || status.projectionRowsCount !== status.sourceChunksCount
    || status.sampledDrift === null
    || status.sampledDrift.total > 0;
  if (opts.ensureBuilt && needsBuild) {
    await buildChunkFtsProjection(controlEngine);
    status = await inspectChunkFtsStatus(controlEngine, { exactCounts: true });
  }

  let routingProbe: KeywordProjectionRoutingProbe | undefined;
  const reader = (opts.searchEngine ?? controlEngine) as unknown as ChunkFtsProbeReader;
  if (opts.searchEngine || status.tableExists) {
    invalidateChunkFtsReadiness(reader);
    const activeRouting = await resolveChunkFtsRouting(reader);
    let killSwitchOffActive: boolean | undefined;
    if (opts.verifyKillSwitch) {
      const prev = await controlEngine.getConfig(USE_CHUNK_FTS_KEY);
      try {
        await controlEngine.setConfig(USE_CHUNK_FTS_KEY, 'off');
        invalidateChunkFtsReadiness(reader);
        const offRouting = await resolveChunkFtsRouting(reader);
        killSwitchOffActive = offRouting.active;
      } finally {
        if (prev === null || prev === undefined) {
          await controlEngine.setConfig(USE_CHUNK_FTS_KEY, 'on');
        } else {
          await controlEngine.setConfig(USE_CHUNK_FTS_KEY, prev);
        }
        invalidateChunkFtsReadiness(reader);
      }
    }
    routingProbe = {
      active: activeRouting.active,
      indexMode: activeRouting.indexMode,
      reason: activeRouting.reason,
      ...(killSwitchOffActive !== undefined ? { killSwitchOffActive } : {}),
    };
  }

  return evaluateKeywordProjectionStatus(status, routingProbe);
}

export function normalizePgEndpoint(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  const queryHost = parsed.searchParams.get('host')?.trim();
  const rawHost = (queryHost && queryHost.length > 0 ? queryHost : parsed.hostname).toLowerCase();
  const host = rawHost === 'localhost' || rawHost === '::1' || rawHost === '[::1]' ? '127.0.0.1' : rawHost;
  const port = parsed.port || '5432';
  return host + ':' + port;
}

export function assertDistinctPgBouncerEndpoints(
  pooledUrl: string | undefined,
  directUrl: string | undefined,
): void {
  if (!pooledUrl || !directUrl) {
    throw new Error('Pooled-PG topology regression requires the configured CI PgBouncer fixture.');
  }
  if (normalizePgEndpoint(pooledUrl) === normalizePgEndpoint(directUrl)) {
    throw new Error('Pooled-PG topology regression requires distinct pooled and direct endpoints when GBRAIN_CI_REQUIRE_PGBOUNCER=1.');
  }
}

export function buildIsolatedBenchE2eEnv(
  baseEnv: NodeJS.ProcessEnv,
  directAdminUrl: string,
  pooledBaseUrl: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    DATABASE_URL: directAdminUrl,
    GBRAIN_TEST_ALLOW_DATABASE_URL: '1',
    GBRAIN_PGBOUNCER_URL: pooledBaseUrl,
    GBRAIN_PGBOUNCER_DIRECT_URL: directAdminUrl,
    GBRAIN_CI_REQUIRE_PGBOUNCER: '1',
  };
  delete env.GBRAIN_HOME;
  delete env.GBRAIN_DATABASE_URL;
  delete env.GBRAIN_DIRECT_DATABASE_URL;
  delete env.GBRAIN_DISABLE_DIRECT_POOL;
  delete env.GBRAIN_PREPARE;
  delete env.PGMAX_PIPELINE;
  delete env.GBRAIN_AUDIT_DIR;
  delete env.GBRAIN_SYNC_FAILURES_DIR;
  return env;
}

export function buildIsolatedBenchWorkerEnv(
  baseEnv: NodeJS.ProcessEnv,
  tempDir: string,
  pooledDbUrl: string,
  directDbUrl: string,
  directPoolMax: number,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    GBRAIN_HOME: tempDir,
    GBRAIN_BENCH_WORKER_DB_URL: pooledDbUrl,
    GBRAIN_DIRECT_DATABASE_URL: directDbUrl,
    GBRAIN_DIRECT_POOL_SIZE: String(directPoolMax),
  };
  delete env.DATABASE_URL;
  delete env.GBRAIN_DATABASE_URL;
  delete env.GBRAIN_DISABLE_DIRECT_POOL;
  delete env.GBRAIN_PREPARE;
  delete env.PGMAX_PIPELINE;
  delete env.GBRAIN_AUDIT_DIR;
  delete env.GBRAIN_SYNC_FAILURES_DIR;
  return env;
}

export interface PooledTopologyRunSummary {
  profile: PooledPgTopologyProfile;
  pg_cancellations: PgCancellationCounts | null;
  pg_deadlocks: PgDeadlockCounts | null;
  dual_denominator_rates: DualDenominatorRates | null;
  keyword_projection_leg: KeywordProjectionLegReport;
}
