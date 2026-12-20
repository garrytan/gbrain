/**
 * Privacy-safe per-request search-outcome telemetry (OREGON-281393 PR A).
 *
 * Distinguishes five independent user-visible outcomes so timeout recovery
 * (for example, a 2s speculative indexWalkSql 57014 falling through to a clean
 * pooled vector scan) is never conflated with timeout prevention, partial
 * degradation, legitimately empty queries, or hard errors:
 *   - normal:           non-empty results, zero runtime degradation, zero timeout recovery
 *   - recovered:        non-empty full-quality results after internal timeout recovery
 *   - partial_degraded: completed with at least one degraded/timed-out/underfilled arm
 *                       (including 0-result timeout degradation; never empty_legitimate)
 *   - empty_legitimate: 0 matching results with zero runtime degradation or hard error
 *   - failed:           unhandled runtime/DB error (e.g. uncaught 57014)
 *
 * Strict privacy invariant: records carry ONLY closed enums, booleans, finite
 * counts, integer latencies, and sanitized 5-char SQLSTATE / error classes.
 * Raw queries, slugs, titles, chunk text, and raw error messages never enter
 * this module, search_telemetry rows, or search_stats output.
 */
import type { BrainEngine } from '../engine.ts';
import type { DegradedStageEntry, DegradedStage } from '../types.ts';
import type { OperationContext } from '../ops/contract.ts';
import { RANKING_ONLY_DEGRADED_STAGES } from '../types.ts';
import { isDbAccessFailure } from '../pg-access-classify.ts';
import { isKeywordSkippedAfterTimeout } from '../postgres-engine/keyword-timeout-cache.ts';
import { isTimeoutError } from './hybrid/degraded.ts';
import {
  currentKeywordExecSlot,
  currentSearchOutcomeObserver,
  currentSearchOutcomeSlot,
  currentVectorArmSlot,
  runWithKeywordExecSlot,
  runWithSearchOutcomeObserverSlot,
  runWithSearchOutcomeSlot,
  runWithVectorArmSlot,
} from './search-cost.ts';

export type SearchOutcomeSink = (
  engine: BrainEngine,
  record: SearchOutcomeRecord,
  opts?: { countCall?: boolean },
) => void;

let registeredOutcomeSink: SearchOutcomeSink | null = null;

/** Register the DB-backed search-outcome telemetry writer without a static cycle into search/telemetry.ts. */
export function registerSearchOutcomeSink(sink: SearchOutcomeSink): void {
  registeredOutcomeSink = sink;
}

export const SEARCH_OUTCOME_KINDS = [
  'normal',
  'recovered',
  'partial_degraded',
  'empty_legitimate',
  'failed',
] as const;
export type SearchOutcomeKind = (typeof SEARCH_OUTCOME_KINDS)[number];

export const SEARCH_QUERY_FAMILIES = [
  'broad_unfiltered',
  'broad_source_scoped',
  'narrowed_filtered',
  'keyword_only',
  'recall',
] as const;
export type SearchQueryFamily = (typeof SEARCH_QUERY_FAMILIES)[number];

export const SEARCH_ARM_NAMES = ['vector', 'keyword', 'title', 'relational'] as const;
export type SearchArmName = (typeof SEARCH_ARM_NAMES)[number];

export const SEARCH_ATTEMPT_KINDS = [
  'vector_index_walk',
  'vector_scope_scan',
  'vector_pool',
  'vector_exact',
  'keyword',
  'title',
  'relational',
] as const;
export type SearchAttemptKind = (typeof SEARCH_ATTEMPT_KINDS)[number];

export type SearchArmStatus =
  | 'not_run'
  | 'ok'
  | 'recovered_timeout'
  | 'timeout'
  | 'skipped_after_timeout'
  | 'error';

export const KEYWORD_EXECUTION_PATHS = ['chunk_fts', 'legacy'] as const;
export type KeywordExecutionPath = (typeof KEYWORD_EXECUTION_PATHS)[number];

export const KEYWORD_ROUTING_REASONS = [
  'ready',
  'disabled_by_file_config',
  'disabled_by_db_config',
  'state_not_ready',
  'table_missing',
  'index_invalid',
  'index_not_composite',
  'empty_projection',
  'rls_unreadable',
  'source_rls_mismatch',
  'privilege_denied',
  'probe_timeout',
  'probe_error',
  'other',
] as const;
export type KeywordRoutingReason = (typeof KEYWORD_ROUTING_REASONS)[number];

export const KEYWORD_EXECUTION_OUTCOMES = [
  'ok',
  'timeout',
  'skipped_after_timeout',
  'error',
] as const;
export type KeywordExecutionOutcome = (typeof KEYWORD_EXECUTION_OUTCOMES)[number];

export const OUTCOME_CAUSE_OUTCOMES = [
  'recovered',
  'partial_degraded',
  'failed',
] as const;
export type OutcomeCauseOutcome = (typeof OUTCOME_CAUSE_OUTCOMES)[number];

export const OUTCOME_CAUSE_CONTRIBUTORS = [
  'vector_only',
  'keyword_only',
  'both_arms',
  'title_only',
  'other',
] as const;
export type OutcomeCauseContributor = (typeof OUTCOME_CAUSE_CONTRIBUTORS)[number];

export const OUTCOME_CAUSE_KEYWORD_PATHS = [
  'chunk_fts',
  'legacy',
  'unknown',
  'not_attempted',
] as const;
export type OutcomeCauseKeywordPath = (typeof OUTCOME_CAUSE_KEYWORD_PATHS)[number];

export const VECTOR_FALLBACK_PROGRESSIONS = [
  'none',
  'index_walk_to_pool',
  'scope_scan_to_pool',
  'pool_to_exact',
  'index_walk_to_exact',
  'scope_scan_to_exact',
] as const;
export type VectorFallbackProgression = (typeof VECTOR_FALLBACK_PROGRESSIONS)[number];

export const OUTCOME_CAUSE_ERROR_CLASSES = [
  'none',
  '57014',
  'timeout',
  'db_access',
  'candidate_budget',
  'skipped_after_timeout',
  'error',
] as const;
export type OutcomeCauseErrorClass = (typeof OUTCOME_CAUSE_ERROR_CLASSES)[number];

export interface SearchOutcomeCause {
  contributor: OutcomeCauseContributor;
  kw_path: OutcomeCauseKeywordPath;
  vector_fb: VectorFallbackProgression;
  error_class: OutcomeCauseErrorClass;
}

export interface SearchOutcomeCauseEntry extends SearchOutcomeCause {
  outcome: OutcomeCauseOutcome;
  count: number;
}

export interface SearchOutcomeRecord {
  op: 'search' | 'query' | 'recall';
  outcome: SearchOutcomeKind;
  query_family: SearchQueryFamily;
  latency_ms: number;
  results_count: number;
  speculative_index_walk_timed_out: boolean;
  speculative_scope_scan_timed_out: boolean;
  hard_error: boolean;
  hard_error_code?: string;
  attempts: Record<SearchAttemptKind, number>;
  arm_statuses: Record<SearchArmName, SearchArmStatus>;
  degraded_stages: string[];
  cache_hit: boolean;
  keyword_path?: KeywordExecutionPath;
  keyword_routing_reason?: KeywordRoutingReason;
  keyword_outcome?: KeywordExecutionOutcome;
  outcome_cause?: SearchOutcomeCause;
}

export interface SearchOutcomeFamilyStats {
  total: number;
  avg_latency_ms: number | null;
  by_outcome: Partial<Record<SearchOutcomeKind, number>>;
}

export interface SearchOutcomeStats {
  total_requests: number;
  by_outcome: Record<SearchOutcomeKind, number>;
  by_query_family: Partial<Record<SearchQueryFamily, SearchOutcomeFamilyStats>>;
  speculative_index_walk_timeouts: number;
  speculative_scope_scan_timeouts: number;
  avg_latency_ms: number | null;
  latency_buckets_ms: {
    le_100: number;
    le_500: number;
    le_2000: number;
    le_8000: number;
    gt_8000: number;
  };
  arm_attempts: Partial<Record<SearchAttemptKind, number>>;
  arm_statuses: Partial<Record<SearchArmName, Partial<Record<SearchArmStatus, number>>>>;
  hard_errors_by_code: Record<string, number>;
  keyword_paths: Partial<Record<KeywordExecutionPath, Partial<Record<KeywordRoutingReason, number>>>>;
  keyword_outcomes: Partial<Record<KeywordExecutionPath, Partial<Record<KeywordExecutionOutcome, number>>>>;
  outcome_causes: SearchOutcomeCauseEntry[];
}

export interface SearchOutcomeTelemetryRow {
  intent: string;
  count: number;
  sumMs?: number;
}

const ARM_STATUS_RANK: Record<SearchArmStatus, number> = {
  not_run: 0,
  ok: 1,
  recovered_timeout: 2,
  skipped_after_timeout: 3,
  timeout: 4,
  error: 5,
};

/** Degraded stages that represent an actual runtime arm/retrieval degradation (not routine keyless config). */
const RUNTIME_DEGRADED_STAGES: ReadonlySet<string> = new Set([
  'vector_arm_failed',
  'keyword_arm_failed',
  'title_arm_failed',
  'vector_candidates_incomplete',
  'keyword_candidates_incomplete',
  'embed_timeout',
  'expansion_partial',
  'expansion_failed',
  'supersede_check_failed',
  'rerank_failed',
  'rerank_passthrough',
  'rescore_skipped',
  'entity_lookup_failed',
  'saved_facts_withheld',
  'contested_unavailable',
  'fact_observed_date_unavailable',
  'facts_history_unavailable',
  'projection_status_unknown',
  'budget_dropped_all',
]);

/** Client validation / auth refusals before search execution — excluded from search runtime failure counts. */
const CLIENT_REJECTION_CODES: ReadonlySet<string> = new Set([
  'invalid_params',
  'permission_denied',
  'scope_denied',
  'missing_source_scope',
  'unknown_source',
  'not_found',
  'engine_capability_missing',
  'embedding_column_not_registered',
  'search_mode_local_only',
  'search_offset_over_cap',
  'search_cursor_requires_keyword',
]);

const CLIENT_DATE_REJECTION_CODES: ReadonlySet<string> = new Set([
  '22007',
  '22008',
]);

const SAFE_HARD_ERROR_CODE_RE = /^(?:[0-9A-Z]{5}|timeout|db_access|error)$/;

const VALID_OUTCOMES: ReadonlySet<string> = new Set(SEARCH_OUTCOME_KINDS);
const VALID_FAMILIES: ReadonlySet<string> = new Set(SEARCH_QUERY_FAMILIES);
const VALID_ARMS: ReadonlySet<string> = new Set(SEARCH_ARM_NAMES);
const VALID_ATTEMPTS: ReadonlySet<string> = new Set(SEARCH_ATTEMPT_KINDS);
const VALID_ARM_STATUSES: ReadonlySet<string> = new Set<SearchArmStatus>([
  'not_run',
  'ok',
  'recovered_timeout',
  'timeout',
  'skipped_after_timeout',
  'error',
]);
const VALID_KEYWORD_PATHS: ReadonlySet<string> = new Set(KEYWORD_EXECUTION_PATHS);
const VALID_KEYWORD_ROUTING_REASONS: ReadonlySet<string> = new Set(KEYWORD_ROUTING_REASONS);
const VALID_KEYWORD_OUTCOMES: ReadonlySet<string> = new Set(KEYWORD_EXECUTION_OUTCOMES);
const VALID_OUTCOME_CAUSE_OUTCOMES: ReadonlySet<string> = new Set(OUTCOME_CAUSE_OUTCOMES);
const VALID_OUTCOME_CAUSE_CONTRIBUTORS: ReadonlySet<string> = new Set(OUTCOME_CAUSE_CONTRIBUTORS);
const VALID_OUTCOME_CAUSE_KEYWORD_PATHS: ReadonlySet<string> = new Set(OUTCOME_CAUSE_KEYWORD_PATHS);
const VALID_VECTOR_FALLBACKS: ReadonlySet<string> = new Set(VECTOR_FALLBACK_PROGRESSIONS);
const VALID_OUTCOME_CAUSE_ERROR_CLASSES: ReadonlySet<string> = new Set(OUTCOME_CAUSE_ERROR_CLASSES);

const KEYWORD_OUTCOME_RANK: Record<KeywordExecutionOutcome, number> = {
  ok: 1,
  skipped_after_timeout: 2,
  timeout: 3,
  error: 4,
};

const VECTOR_FALLBACK_RANK: Record<VectorFallbackProgression, number> = {
  none: 0,
  index_walk_to_pool: 1,
  scope_scan_to_pool: 1,
  pool_to_exact: 2,
  index_walk_to_exact: 3,
  scope_scan_to_exact: 3,
};

const ERROR_CLASS_RANK: Record<OutcomeCauseErrorClass, number> = {
  none: 0,
  error: 1,
  candidate_budget: 2,
  skipped_after_timeout: 3,
  timeout: 4,
  '57014': 5,
  db_access: 6,
};

const VECTOR_DEGRADED_STAGES: ReadonlySet<string> = new Set([
  'vector_arm_failed',
  'vector_candidates_incomplete',
  'embed_timeout',
  'embed_unavailable',
]);

const KEYWORD_DEGRADED_STAGES: ReadonlySet<string> = new Set([
  'keyword_arm_failed',
  'keyword_candidates_incomplete',
  'keyword_count_unavailable',
]);

/** Normalize any raw chunk_fts routing reason into the closed privacy-safe enum. */
export function normalizeKeywordRoutingReason(raw: string | null | undefined): KeywordRoutingReason {
  if (!raw || typeof raw !== 'string') return 'other';
  const v = raw.trim();
  if (v === 'ready') return 'ready';
  if (v === 'disabled_by_file_config') return 'disabled_by_file_config';
  if (v === 'disabled_by_config' || v === 'disabled_by_db_config') return 'disabled_by_db_config';
  if (v === 'state_not_ready' || v.startsWith('state_')) return 'state_not_ready';
  if (v === 'table_missing') return 'table_missing';
  if (v === 'index_invalid') return 'index_invalid';
  if (v === 'index_not_composite') return 'index_not_composite';
  if (v === 'projection_empty' || v === 'empty_projection') return 'empty_projection';
  if (v === 'rls_unreadable') return 'rls_unreadable';
  if (v === 'source_rls_mismatch') return 'source_rls_mismatch';
  if (v === 'privilege_denied' || v === 'permission_denied') return 'privilege_denied';
  if (v === 'probe_timeout') return 'probe_timeout';
  if (v === 'probe_error' || v === 'probe_failed' || v === 'probe_empty') return 'probe_error';
  return 'other';
}

function normalizeErrorClassFromCode(code: string | undefined): OutcomeCauseErrorClass {
  if (!code) return 'none';
  if (code === '57014') return '57014';
  if (code === 'timeout') return 'timeout';
  if (code === 'db_access') return 'db_access';
  if (code === 'candidate_budget') return 'candidate_budget';
  if (code === 'skipped_after_timeout') return 'skipped_after_timeout';
  if (code === 'none') return 'none';
  return 'error';
}

/** Extract a closed-enum outcome-cause error class from a thrown runtime error. */
export function classifyOutcomeCauseErrorClass(err: unknown): OutcomeCauseErrorClass {
  if (isKeywordSkippedAfterTimeout(err)) return 'skipped_after_timeout';
  return normalizeErrorClassFromCode(classifyOutcomeErrorCode(err));
}

function pickHigherErrorClass(a: OutcomeCauseErrorClass, b: OutcomeCauseErrorClass): OutcomeCauseErrorClass {
  return ERROR_CLASS_RANK[b] > ERROR_CLASS_RANK[a] ? b : a;
}

function errorClassFromDegradedEntry(entry: DegradedStageEntry): OutcomeCauseErrorClass {
  const reason = typeof entry.reason === 'string' ? entry.reason : '';
  if (reason === 'skipped_after_timeout') return 'skipped_after_timeout';
  if (reason === 'timeout' || entry.stage === 'embed_timeout') return 'timeout';
  if (reason === 'candidate_budget' || reason === 'iterative_scan_unavailable') return 'candidate_budget';
  if (reason === 'provider_error') return 'error';
  return 'none';
}

function isArmDegradedStatus(st: SearchArmStatus): boolean {
  return st === 'timeout' || st === 'skipped_after_timeout' || st === 'error';
}

function keywordOutcomeFromArmStatus(st: SearchArmStatus): KeywordExecutionOutcome | undefined {
  if (st === 'ok' || st === 'recovered_timeout') return 'ok';
  if (st === 'timeout') return 'timeout';
  if (st === 'skipped_after_timeout') return 'skipped_after_timeout';
  if (st === 'error') return 'error';
  return undefined;
}

function hasNonEmptyArrayOrString(v: unknown): boolean {
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === 'string') return v.trim().length > 0;
  return false;
}

/**
 * Deterministic query-family classifier from operation, params, and resolved scope.
 * Never inspects raw query text or customer content.
 */
export function classifyQueryFamily(
  op: 'search' | 'query' | 'recall',
  params: Record<string, unknown>,
  scope?: { sourceId?: string; sourceIds?: string[]; minTrust?: string },
  keywordOnly = false,
): SearchQueryFamily {
  if (op === 'recall') return 'recall';
  if (keywordOnly || params.match === 'keyword') return 'keyword_only';
  const hasNarrowingFilter =
    hasNonEmptyArrayOrString(params.types) ||
    (params.where !== undefined && params.where !== null && typeof params.where === 'object' && Object.keys(params.where as Record<string, unknown>).length > 0) ||
    (typeof params.since === 'string' && params.since.trim().length > 0) ||
    (typeof params.until === 'string' && params.until.trim().length > 0) ||
    (typeof params.lang === 'string' && params.lang.trim().length > 0) ||
    (typeof params.symbol_kind === 'string' && params.symbol_kind.trim().length > 0) ||
    (typeof params.near_symbol === 'string' && params.near_symbol.trim().length > 0) ||
    (typeof params.min_trust === 'string' && params.min_trust.trim().length > 0) ||
    (scope?.minTrust !== undefined);
  if (hasNarrowingFilter) return 'narrowed_filtered';

  const explicitSourceId = typeof params.source_id === 'string' ? params.source_id.trim() : '';
  const hasExplicitSource =
    (explicitSourceId.length > 0 && explicitSourceId !== '__all__') ||
    hasNonEmptyArrayOrString(params.source_ids) ||
    scope?.sourceId !== undefined ||
    (scope?.sourceIds !== undefined && scope.sourceIds.length === 1);
  return hasExplicitSource ? 'broad_source_scoped' : 'broad_unfiltered';
}

export function isRuntimeDegradedStage(entry: DegradedStageEntry): boolean {
  if (!entry || typeof entry.stage !== 'string') return false;
  if (entry.stage === 'keyword_count_unavailable') {
    return entry.reason === 'timeout';
  }
  if (RANKING_ONLY_DEGRADED_STAGES.has(entry.stage as DegradedStage)) return false;
  if (entry.stage === 'embed_unavailable') {
    const r = String(entry.reason ?? '');
    return r !== 'embedding_disabled' && r !== 'no_provider' && r !== 'keyword_only_no_embedding_provider';
  }
  return RUNTIME_DEGRADED_STAGES.has(entry.stage);
}

export interface ClassifySearchOutcomeInput {
  hardError: boolean;
  resultsCount: number;
  speculativeIndexWalkTimedOut: boolean;
  speculativeScopeScanTimedOut: boolean;
  vectorPoolUnderfilled: boolean;
  degraded: DegradedStageEntry[];
  armStatuses: Record<SearchArmName, SearchArmStatus>;
}

/**
 * Pure 5-bucket classifier separating clean execution, timeout recovery,
 * partial degradation, legitimately empty queries, and hard failures.
 */
export function classifySearchOutcome(input: ClassifySearchOutcomeInput): SearchOutcomeKind {
  if (input.hardError) return 'failed';
  const armDegraded = SEARCH_ARM_NAMES.some(arm => {
    const st = input.armStatuses[arm];
    return st === 'timeout' || st === 'skipped_after_timeout' || st === 'error';
  });
  const stageDegraded = input.degraded.some(isRuntimeDegradedStage);
  if (input.vectorPoolUnderfilled || armDegraded || stageDegraded) return 'partial_degraded';
  if (input.resultsCount <= 0) return 'empty_legitimate';
  const recovered =
    input.speculativeIndexWalkTimedOut ||
    input.speculativeScopeScanTimedOut ||
    SEARCH_ARM_NAMES.some(arm => input.armStatuses[arm] === 'recovered_timeout');
  return recovered ? 'recovered' : 'normal';
}

/**
 * Extract a strictly sanitized error class or 5-char SQLSTATE from a thrown error.
 * Never returns raw error messages, queries, URLs, or customer data.
 */
export function classifyOutcomeErrorCode(err: unknown, depth = 0): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code)) return code;
  if (isTimeoutError(err)) return 'timeout';
  if (isDbAccessFailure(err)) return 'db_access';
  if (depth < 2 && err && typeof err === 'object') {
    const cause = (err as { cause?: unknown }).cause;
    if (cause && cause !== err) {
      const inner = classifyOutcomeErrorCode(cause, depth + 1);
      if (inner !== 'error') return inner;
    }
    const why = (err as { why?: unknown }).why;
    if (typeof why === 'string') {
      if (/\b57014\b/.test(why)) return '57014';
      if (/statement timeout|canceling statement|timed out|deadline/i.test(why)) return 'timeout';
    }
  }
  return 'error';
}

function hasCallerDateBounds(params: Record<string, unknown>): boolean {
  return (
    hasNonEmptyArrayOrString(params.since) ||
    hasNonEmptyArrayOrString(params.until) ||
    hasNonEmptyArrayOrString(params.afterDate) ||
    hasNonEmptyArrayOrString(params.beforeDate)
  );
}

function isClientRejectionError(err: unknown, hasDateBounds = false, depth = 0): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = (err as { code?: unknown }).code;
  if (typeof code === 'string' && (CLIENT_REJECTION_CODES.has(code) || (hasDateBounds && CLIENT_DATE_REJECTION_CODES.has(code)))) {
    return true;
  }
  const name = (err as { name?: unknown }).name;
  if (name === 'EmbeddingColumnNotRegisteredError' || name === 'EmbeddingDisabledError') return true;
  if (depth < 2) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause && cause !== err && isClientRejectionError(cause, hasDateBounds, depth + 1)) return true;
  }
  return false;
}

function latencyBucket(ms: number): 'le_100' | 'le_500' | 'le_2000' | 'le_8000' | 'gt_8000' {
  if (ms <= 100) return 'le_100';
  if (ms <= 500) return 'le_500';
  if (ms <= 2000) return 'le_2000';
  if (ms <= 8000) return 'le_8000';
  return 'gt_8000';
}

class SearchOutcomeTracker {
  readonly op: 'search' | 'query' | 'recall';
  readonly params: Record<string, unknown>;
  readonly startedAt: number;
  queryFamily: SearchQueryFamily;
  speculativeIndexWalkTimedOut = false;
  speculativeScopeScanTimedOut = false;
  vectorPoolUnderfilled = false;
  cacheHit = false;
  readonly capturedDegraded: DegradedStageEntry[] = [];
  readonly attempts: Record<SearchAttemptKind, number> = {
    vector_index_walk: 0,
    vector_scope_scan: 0,
    vector_pool: 0,
    vector_exact: 0,
    keyword: 0,
    title: 0,
    relational: 0,
  };
  readonly armStatuses: Record<SearchArmName, SearchArmStatus> = {
    vector: 'not_run',
    keyword: 'not_run',
    title: 'not_run',
    relational: 'not_run',
  };
  keywordPath?: KeywordExecutionPath;
  keywordRoutingReason?: KeywordRoutingReason;
  keywordOutcome?: KeywordExecutionOutcome;
  vectorFallback: VectorFallbackProgression = 'none';
  walkFallthrough?: 'index_walk' | 'scope_scan';
  readonly armErrorClasses: Partial<Record<SearchArmName, OutcomeCauseErrorClass>> = {};

  constructor(op: 'search' | 'query' | 'recall', params: Record<string, unknown>) {
    this.op = op;
    this.params = params;
    this.startedAt = performance.now();
    this.queryFamily = classifyQueryFamily(op, params);
  }

  bumpAttempt(kind: SearchAttemptKind): void {
    this.attempts[kind] += 1;
  }

  setArmStatus(arm: SearchArmName, status: SearchArmStatus): void {
    if (ARM_STATUS_RANK[status] > ARM_STATUS_RANK[this.armStatuses[arm]]) {
      this.armStatuses[arm] = status;
    }
  }

  markArmSuccess(arm: SearchArmName): void {
    if (arm === 'vector' && (this.speculativeIndexWalkTimedOut || this.speculativeScopeScanTimedOut)) {
      this.setArmStatus('vector', 'recovered_timeout');
    } else {
      this.setArmStatus(arm, 'ok');
    }
  }

  markSpeculativeTimeout(kind: 'index_walk' | 'scope_scan'): void {
    if (kind === 'index_walk') this.speculativeIndexWalkTimedOut = true;
    else this.speculativeScopeScanTimedOut = true;
    this.recordArmErrorClass('vector', '57014');
  }

  recordArmErrorClass(arm: SearchArmName, errorClass: OutcomeCauseErrorClass): void {
    if (errorClass === 'none') return;
    const prev = this.armErrorClasses[arm] ?? 'none';
    this.armErrorClasses[arm] = pickHigherErrorClass(prev, errorClass);
  }

  registerKeywordAttempt(path: KeywordExecutionPath, reason: KeywordRoutingReason): void {
    // Only pre-populate when no terminal keyword outcome has been committed yet so
    // an already-recorded timeout/error path cannot be overwritten by a subsequent attempt.
    if (this.keywordOutcome === undefined) {
      this.keywordPath = path;
      this.keywordRoutingReason = reason;
    }
  }

  recordKeywordOutcome(
    path: KeywordExecutionPath,
    reason: KeywordRoutingReason,
    outcome: KeywordExecutionOutcome,
  ): void {
    const prevRank = this.keywordOutcome ? KEYWORD_OUTCOME_RANK[this.keywordOutcome] : 0;
    if (KEYWORD_OUTCOME_RANK[outcome] >= prevRank) {
      this.keywordPath = path;
      this.keywordRoutingReason = reason;
      this.keywordOutcome = outcome;
    }
  }

  recordVectorFallback(progression: VectorFallbackProgression): void {
    if (VECTOR_FALLBACK_RANK[progression] > VECTOR_FALLBACK_RANK[this.vectorFallback]) {
      this.vectorFallback = progression;
    }
  }

  adoptFrom(child: SearchOutcomeTracker): void {
    if (child.speculativeIndexWalkTimedOut) this.speculativeIndexWalkTimedOut = true;
    if (child.speculativeScopeScanTimedOut) this.speculativeScopeScanTimedOut = true;
    if (child.vectorPoolUnderfilled) this.vectorPoolUnderfilled = true;
    if (child.cacheHit) this.cacheHit = true;
    if (child.capturedDegraded.length) this.capturedDegraded.push(...child.capturedDegraded);
    for (const kind of SEARCH_ATTEMPT_KINDS) this.attempts[kind] += child.attempts[kind];
    for (const arm of SEARCH_ARM_NAMES) {
      this.setArmStatus(arm, child.armStatuses[arm]);
      const childErr = child.armErrorClasses[arm];
      if (childErr) this.recordArmErrorClass(arm, childErr);
    }
    this.recordVectorFallback(child.vectorFallback);
    if (child.keywordPath && child.keywordRoutingReason) {
      if (child.keywordOutcome) {
        this.recordKeywordOutcome(child.keywordPath, child.keywordRoutingReason, child.keywordOutcome);
      } else {
        this.registerKeywordAttempt(child.keywordPath, child.keywordRoutingReason);
      }
    }
  }

  private computeOutcomeCause(
    outcome: OutcomeCauseOutcome,
    input: {
      hardError: boolean;
      hardErrorCode?: string;
      hardErrorClass?: OutcomeCauseErrorClass;
      vectorPoolUnderfilled: boolean;
    },
    runtimeDegraded: DegradedStageEntry[],
  ): SearchOutcomeCause {
    let vectorContributed = false;
    let keywordContributed = false;
    let titleContributed = false;

    if (outcome === 'recovered') {
      vectorContributed =
        this.speculativeIndexWalkTimedOut ||
        this.speculativeScopeScanTimedOut ||
        this.armStatuses.vector === 'recovered_timeout';
      keywordContributed = this.armStatuses.keyword === 'recovered_timeout';
      titleContributed = this.armStatuses.title === 'recovered_timeout';
    } else {
      const hasVectorStage = runtimeDegraded.some(d => VECTOR_DEGRADED_STAGES.has(d.stage));
      const hasKeywordStage = runtimeDegraded.some(d => KEYWORD_DEGRADED_STAGES.has(d.stage));
      const hasTitleStage = runtimeDegraded.some(d => d.stage === 'title_arm_failed');
      vectorContributed = isArmDegradedStatus(this.armStatuses.vector) || input.vectorPoolUnderfilled || hasVectorStage;
      keywordContributed =
        isArmDegradedStatus(this.armStatuses.keyword) ||
        (this.keywordOutcome !== undefined && this.keywordOutcome !== 'ok') ||
        hasKeywordStage;
      titleContributed = isArmDegradedStatus(this.armStatuses.title) || hasTitleStage;
    }

    const contributor: OutcomeCauseContributor =
      vectorContributed && keywordContributed
        ? 'both_arms'
        : vectorContributed
          ? 'vector_only'
          : keywordContributed
            ? 'keyword_only'
            : titleContributed
              ? 'title_only'
              : 'other';

    const kw_path: OutcomeCauseKeywordPath = keywordContributed
      ? (this.keywordPath ?? 'unknown')
      : 'not_attempted';

    const vector_fb: VectorFallbackProgression = vectorContributed ? this.vectorFallback : 'none';

    let error_class: OutcomeCauseErrorClass = 'none';
    if (outcome === 'failed') {
      error_class = input.hardErrorClass ?? normalizeErrorClassFromCode(input.hardErrorCode);
    } else if (outcome === 'recovered') {
      if (vectorContributed) {
        error_class = pickHigherErrorClass(
          error_class,
          this.armErrorClasses.vector ?? ((this.speculativeIndexWalkTimedOut || this.speculativeScopeScanTimedOut) ? '57014' : 'timeout'),
        );
      }
      if (keywordContributed) {
        error_class = pickHigherErrorClass(error_class, this.armErrorClasses.keyword ?? 'timeout');
      }
      if (titleContributed) {
        error_class = pickHigherErrorClass(error_class, this.armErrorClasses.title ?? 'timeout');
      }
    } else {
      if (vectorContributed) {
        if (this.armErrorClasses.vector) error_class = pickHigherErrorClass(error_class, this.armErrorClasses.vector);
        else if (this.armStatuses.vector === 'timeout') error_class = pickHigherErrorClass(error_class, 'timeout');
        else if (this.armStatuses.vector === 'error') error_class = pickHigherErrorClass(error_class, 'error');
        for (const d of runtimeDegraded) {
          if (VECTOR_DEGRADED_STAGES.has(d.stage)) {
            error_class = pickHigherErrorClass(error_class, errorClassFromDegradedEntry(d));
          }
        }
      }
      if (keywordContributed) {
        if (this.armErrorClasses.keyword) error_class = pickHigherErrorClass(error_class, this.armErrorClasses.keyword);
        else if (this.armStatuses.keyword === 'skipped_after_timeout' || this.keywordOutcome === 'skipped_after_timeout') {
          error_class = pickHigherErrorClass(error_class, 'skipped_after_timeout');
        } else if (this.armStatuses.keyword === 'timeout' || this.keywordOutcome === 'timeout') {
          error_class = pickHigherErrorClass(error_class, 'timeout');
        } else if (this.armStatuses.keyword === 'error' || this.keywordOutcome === 'error') {
          error_class = pickHigherErrorClass(error_class, 'error');
        }
        for (const d of runtimeDegraded) {
          if (KEYWORD_DEGRADED_STAGES.has(d.stage)) {
            error_class = pickHigherErrorClass(error_class, errorClassFromDegradedEntry(d));
          }
        }
      }
      if (titleContributed && !vectorContributed && !keywordContributed) {
        if (this.armErrorClasses.title) error_class = pickHigherErrorClass(error_class, this.armErrorClasses.title);
        else if (this.armStatuses.title === 'timeout') error_class = pickHigherErrorClass(error_class, 'timeout');
        else if (this.armStatuses.title === 'error') error_class = pickHigherErrorClass(error_class, 'error');
        for (const d of runtimeDegraded) {
          if (d.stage === 'title_arm_failed') {
            error_class = pickHigherErrorClass(error_class, errorClassFromDegradedEntry(d));
          }
        }
      }
      if (contributor === 'other') {
        if (this.armErrorClasses.relational) error_class = pickHigherErrorClass(error_class, this.armErrorClasses.relational);
        else if (this.armStatuses.relational === 'timeout') error_class = pickHigherErrorClass(error_class, 'timeout');
        else if (this.armStatuses.relational === 'error') error_class = pickHigherErrorClass(error_class, 'error');
        for (const d of runtimeDegraded) {
          error_class = pickHigherErrorClass(error_class, errorClassFromDegradedEntry(d));
        }
      }
    }

    return { contributor, kw_path, vector_fb, error_class };
  }

  finalize(input: {
    resultsCount: number;
    hardError: boolean;
    hardErrorCode?: string;
    hardErrorClass?: OutcomeCauseErrorClass;
    degraded: DegradedStageEntry[];
    vectorPoolUnderfilled: boolean;
    cacheHit: boolean;
  }): SearchOutcomeRecord {
    const latency_ms = Math.max(0, Math.round(performance.now() - this.startedAt));
    const outcome = classifySearchOutcome({
      hardError: input.hardError,
      resultsCount: input.resultsCount,
      speculativeIndexWalkTimedOut: this.speculativeIndexWalkTimedOut,
      speculativeScopeScanTimedOut: this.speculativeScopeScanTimedOut,
      vectorPoolUnderfilled: input.vectorPoolUnderfilled,
      degraded: input.degraded,
      armStatuses: this.armStatuses,
    });
    const runtimeDegraded = input.degraded.filter(isRuntimeDegradedStage);
    const degraded_stages = [
      ...new Set(runtimeDegraded.map(d => d.stage)),
    ];
    const effectiveKeywordOutcome =
      this.keywordPath !== undefined
        ? (this.keywordOutcome ?? keywordOutcomeFromArmStatus(this.armStatuses.keyword))
        : undefined;
    const outcome_cause =
      outcome === 'recovered' || outcome === 'partial_degraded' || outcome === 'failed'
        ? this.computeOutcomeCause(outcome, input, runtimeDegraded)
        : undefined;
    return {
      op: this.op,
      outcome,
      query_family: this.queryFamily,
      latency_ms,
      results_count: Math.max(0, Math.floor(input.resultsCount)),
      speculative_index_walk_timed_out: this.speculativeIndexWalkTimedOut,
      speculative_scope_scan_timed_out: this.speculativeScopeScanTimedOut,
      hard_error: input.hardError,
      ...(input.hardError && input.hardErrorCode ? { hard_error_code: input.hardErrorCode } : {}),
      attempts: { ...this.attempts },
      arm_statuses: { ...this.armStatuses },
      degraded_stages,
      cache_hit: input.cacheHit,
      ...(this.keywordPath && this.keywordRoutingReason
        ? { keyword_path: this.keywordPath, keyword_routing_reason: this.keywordRoutingReason }
        : {}),
      ...(this.keywordPath && effectiveKeywordOutcome ? { keyword_outcome: effectiveKeywordOutcome } : {}),
      ...(outcome_cause ? { outcome_cause } : {}),
    };
  }
}

function activeTracker(): SearchOutcomeTracker | undefined {
  return currentSearchOutcomeSlot<SearchOutcomeTracker>();
}

interface VectorArmSlot {
  tracker: SearchOutcomeTracker;
  recorded: boolean;
  walkFallthrough?: 'index_walk' | 'scope_scan';
}

interface KeywordExecSlot {
  tracker: SearchOutcomeTracker;
  path?: KeywordExecutionPath;
  reason?: KeywordRoutingReason;
}

export function recordSearchArmAttempt(kind: SearchAttemptKind): void {
  const tracker = activeTracker();
  if (!tracker) return;
  if (kind.startsWith('vector_')) {
    const slot = currentVectorArmSlot<VectorArmSlot>();
    if (slot && slot.tracker === tracker) slot.recorded = true;
  }
  tracker.bumpAttempt(kind);
}

function totalVectorAttempts(tracker: SearchOutcomeTracker): number {
  return (
    tracker.attempts.vector_index_walk +
    tracker.attempts.vector_scope_scan +
    tracker.attempts.vector_pool +
    tracker.attempts.vector_exact
  );
}

export function recordSearchArmSuccess(arm: SearchArmName): void {
  const tracker = activeTracker();
  if (!tracker) return;
  if (arm === 'vector' && totalVectorAttempts(tracker) === 0) {
    recordSearchArmAttempt('vector_pool');
  }
  tracker.markArmSuccess(arm);
}

export function recordSearchArmStatus(arm: SearchArmName, status: SearchArmStatus): void {
  activeTracker()?.setArmStatus(arm, status);
}

export function recordSpeculativeVectorTimeout(kind: 'index_walk' | 'scope_scan'): void {
  activeTracker()?.markSpeculativeTimeout(kind);
}

/** Record that searchIndexWalk did not return early and fell through toward searchVectorPool. */
export function recordVectorWalkFallthrough(kind: 'index_walk' | 'scope_scan'): void {
  const tracker = activeTracker();
  if (!tracker) return;
  const slot = currentVectorArmSlot<VectorArmSlot>();
  if (slot && slot.tracker === tracker) {
    slot.walkFallthrough ??= kind;
  } else {
    tracker.walkFallthrough ??= kind;
  }
}

/** Record entry into vector_pool or vector_exact and update the request's vector fallback progression. */
export function recordVectorFallbackStage(stage: 'pool' | 'exact'): void {
  const tracker = activeTracker();
  if (!tracker) return;
  const slot = currentVectorArmSlot<VectorArmSlot>();
  const src = slot && slot.tracker === tracker ? slot.walkFallthrough : tracker.walkFallthrough;
  if (stage === 'pool') {
    if (src === 'index_walk') tracker.recordVectorFallback('index_walk_to_pool');
    else if (src === 'scope_scan') tracker.recordVectorFallback('scope_scan_to_pool');
  } else {
    if (src === 'index_walk') tracker.recordVectorFallback('index_walk_to_exact');
    else if (src === 'scope_scan') tracker.recordVectorFallback('scope_scan_to_exact');
    else tracker.recordVectorFallback('pool_to_exact');
  }
}

/** Clear per-invocation walk-fallthrough state once a vector search completes. */
export function clearVectorWalkFallthrough(): void {
  const tracker = activeTracker();
  if (!tracker) return;
  const slot = currentVectorArmSlot<VectorArmSlot>();
  if (slot && slot.tracker === tracker) {
    slot.walkFallthrough = undefined;
  } else {
    tracker.walkFallthrough = undefined;
  }
}

/** Record a sanitized vector-pool error class (e.g. caught Postgres 57014 or rethrown error). */
export function recordVectorPoolError(err: unknown): void {
  const tracker = activeTracker();
  if (!tracker) return;
  tracker.recordArmErrorClass('vector', classifyOutcomeCauseErrorClass(err));
}

export function recordVectorPoolUnderfilled(
  reason?: 'candidate_budget' | 'iterative_scan_unavailable' | 'deadline',
): void {
  const tracker = activeTracker();
  if (!tracker) return;
  tracker.vectorPoolUnderfilled = true;
  if (reason === 'candidate_budget' || reason === 'iterative_scan_unavailable') {
    tracker.recordArmErrorClass('vector', 'candidate_budget');
  } else if (reason === 'deadline') {
    tracker.recordArmErrorClass('vector', 'timeout');
  }
}

/**
 * Step 1 (pre-SQL): Register the attempted Postgres keyword path (chunk_fts vs legacy)
 * and normalized bounded routing reason BEFORE executing tx.unsafe(...).
 * Strictly separated from terminal outcome recording so a 57014 timeout inside SQL
 * always attributes to the exact attempted path.
 */
export function registerKeywordExecutionAttempt(
  path: KeywordExecutionPath,
  rawReason: string | null | undefined,
): void {
  const tracker = activeTracker();
  if (!tracker) return;
  const reason = normalizeKeywordRoutingReason(rawReason);
  const slot = currentKeywordExecSlot<KeywordExecSlot>();
  if (slot && slot.tracker === tracker) {
    slot.path = path;
    slot.reason = reason;
  }
  tracker.registerKeywordAttempt(path, reason);
}

/**
 * Step 2 (post-SQL / catch / skip): Record the terminal Postgres keyword execution outcome
 * against the previously registered attempted path (or explicit fallback when SQL never ran).
 */
export function recordKeywordExecutionOutcome(
  outcome: KeywordExecutionOutcome,
  opts?: {
    path?: KeywordExecutionPath;
    reason?: string | null;
    errorClass?: OutcomeCauseErrorClass;
  },
): void {
  const tracker = activeTracker();
  if (!tracker) return;
  const slot = currentKeywordExecSlot<KeywordExecSlot>();
  const path = opts?.path ?? (slot && slot.tracker === tracker ? slot.path : undefined) ?? tracker.keywordPath;
  if (!path) return;
  const reason =
    opts?.reason !== undefined
      ? normalizeKeywordRoutingReason(opts.reason)
      : (slot && slot.tracker === tracker ? slot.reason : undefined) ?? tracker.keywordRoutingReason ?? 'other';
  tracker.recordKeywordOutcome(path, reason, outcome);
  const errClass =
    opts?.errorClass ??
    (outcome === 'skipped_after_timeout'
      ? 'skipped_after_timeout'
      : outcome === 'timeout'
        ? 'timeout'
        : outcome === 'error'
          ? 'error'
          : 'none');
  if (errClass !== 'none') tracker.recordArmErrorClass('keyword', errClass);
}

/**
 * Scope one Postgres keyword execution so attempted-path registration (before SQL) and
 * terminal outcome recording (after SQL / catch / negative-cache skip) remain isolated
 * across concurrent keyword calls in the same request. Zero-overhead no-op outside a search request.
 */
export async function trackPostgresKeywordExecution<T>(
  peekFallback: () => { active: boolean; reason: string } | undefined,
  run: () => Promise<T>,
): Promise<T> {
  const tracker = activeTracker();
  if (!tracker) return run();
  const slot: KeywordExecSlot = { tracker };
  return runWithKeywordExecSlot(slot, async () => {
    try {
      const res = await run();
      if (slot.path) {
        recordKeywordExecutionOutcome('ok');
      }
      return res;
    } catch (err) {
      if (isKeywordSkippedAfterTimeout(err)) {
        if (!slot.path) {
          const fb = peekFallback();
          registerKeywordExecutionAttempt(fb?.active ? 'chunk_fts' : 'legacy', fb?.reason ?? 'other');
        }
        recordKeywordExecutionOutcome('skipped_after_timeout', { errorClass: 'skipped_after_timeout' });
      } else {
        const errorClass = classifyOutcomeCauseErrorClass(err);
        const isTimeout = errorClass === '57014' || errorClass === 'timeout' || isTimeoutError(err);
        if (!slot.path) {
          registerKeywordExecutionAttempt('legacy', isTimeout ? 'probe_timeout' : 'probe_error');
        }
        recordKeywordExecutionOutcome(isTimeout ? 'timeout' : 'error', { errorClass });
      }
      throw err;
    }
  });
}

export function markSearchOutcomeCacheHit(): void {
  const tracker = activeTracker();
  if (tracker) tracker.cacheHit = true;
}

/** Capture retrieval meta directly on the active tracker even when ctx.emitResponseMeta is absent. */
export function recordSearchOutcomeRetrievalMeta(meta: Record<string, unknown> | undefined): void {
  const tracker = activeTracker();
  if (!tracker || !meta) return;
  if (Array.isArray(meta.degraded)) {
    for (const entry of meta.degraded) {
      if (entry && typeof entry === 'object' && typeof (entry as { stage?: unknown }).stage === 'string') {
        tracker.capturedDegraded.push(entry as DegradedStageEntry);
      }
    }
  }
  if ((meta.vector_pool_underfilled as { incomplete?: unknown } | undefined)?.incomplete === true) {
    tracker.vectorPoolUnderfilled = true;
  }
  if (meta.cache === 'hit') tracker.cacheHit = true;
}

/** Run auxiliary/best-effort work isolated from the parent request's outcome tracker. */
export function withoutSearchOutcomeTracking<T>(run: () => Promise<T>): Promise<T> {
  return runWithSearchOutcomeSlot(undefined, run);
}

/** Run a speculative re-search (e.g. CRAG escalation) in a child tracker; call adopt() only if its results win. */
export async function runIsolatedSearchOutcome<T>(run: () => Promise<T>): Promise<{ value: T; adopt: () => void }> {
  const parent = activeTracker();
  if (!parent) return { value: await run(), adopt: () => {} };
  const child = new SearchOutcomeTracker(parent.op, parent.params);
  child.queryFamily = parent.queryFamily;
  const value = await runWithSearchOutcomeSlot(child, run);
  return { value, adopt: () => parent.adoptFrom(child) };
}

export function setSearchOutcomeQueryFamily(family: SearchQueryFamily): void {
  const tracker = activeTracker();
  if (tracker) tracker.queryFamily = family;
}

export function recordSearchOutcomeScope(scope: { sourceId?: string; sourceIds?: string[]; minTrust?: string }): void {
  const tracker = activeTracker();
  if (!tracker || tracker.queryFamily === 'keyword_only' || tracker.queryFamily === 'recall') return;
  tracker.queryFamily = classifyQueryFamily(tracker.op, tracker.params, scope, false);
}

/** Observe a single arm call without altering its return value or error propagation semantics. */
export async function trackSearchArm<T>(arm: SearchArmName, work: () => Promise<T>): Promise<T> {
  const tracker = activeTracker();
  if (!tracker) return work();
  if (arm !== 'vector') tracker.bumpAttempt(arm);
  const vectorSlot: VectorArmSlot | undefined = arm === 'vector' ? { tracker, recorded: false } : undefined;
  const runWork = () => (vectorSlot ? runWithVectorArmSlot(vectorSlot, work) : work());
  try {
    const res = await runWork();
    if (vectorSlot && !vectorSlot.recorded) {
      tracker.bumpAttempt('vector_pool');
    }
    tracker.markArmSuccess(arm);
    return res;
  } catch (err) {
    if (vectorSlot && !vectorSlot.recorded) {
      tracker.bumpAttempt('vector_pool');
    }
    if (arm === 'keyword' && isKeywordSkippedAfterTimeout(err)) {
      tracker.setArmStatus('keyword', 'skipped_after_timeout');
      tracker.recordArmErrorClass('keyword', 'skipped_after_timeout');
    } else {
      tracker.setArmStatus(arm, isTimeoutError(err) ? 'timeout' : 'error');
      tracker.recordArmErrorClass(arm, classifyOutcomeCauseErrorClass(err));
    }
    throw err;
  }
}

/** Observe every privacy-safe SearchOutcomeRecord produced within `run`. */
export function withSearchOutcomeObserver<T>(
  observer: (record: SearchOutcomeRecord) => void,
  run: () => Promise<T>,
): Promise<T> {
  return runWithSearchOutcomeObserverSlot(r => observer(r as SearchOutcomeRecord), run);
}

function countOpResults(op: 'search' | 'query' | 'recall', result: unknown): number {
  if (Array.isArray(result)) return result.length;
  if (!result || typeof result !== 'object') return 0;
  const obj = result as { facts?: unknown; results?: unknown };
  if (op === 'recall') {
    const factsCount = Array.isArray(obj.facts) ? obj.facts.length : 0;
    const pagesCount = Array.isArray(obj.results) ? obj.results.length : 0;
    return factsCount + pagesCount;
  }
  return Array.isArray(obj.results) ? obj.results.length : 0;
}

function extractDegraded(meta: Record<string, unknown> | undefined, op?: 'search' | 'query' | 'recall', result?: unknown): DegradedStageEntry[] {
  const out: DegradedStageEntry[] = [];
  if (meta && Array.isArray(meta.degraded)) {
    for (const entry of meta.degraded) {
      if (entry && typeof entry === 'object' && typeof (entry as { stage?: unknown }).stage === 'string') {
        out.push(entry as DegradedStageEntry);
      }
    }
  }
  if (op === 'recall' && result && typeof result === 'object') {
    const fd = (result as { facts_degraded?: unknown }).facts_degraded;
    if (fd && typeof fd === 'object') {
      const reason = (fd as { reason?: unknown }).reason;
      if (typeof reason === 'string' && reason !== 'keyword_only_no_embedding_provider') {
        out.push({ stage: reason as DegradedStage, reason: reason as DegradedStageEntry['reason'] });
      }
    }
  }
  return out;
}

/**
 * Wrap one search / query / recall operation execution with per-request
 * privacy-safe outcome tracking, zero-DDL search_telemetry rollup emission,
 * and single-emit _meta.retrieval.outcome attachment.
 */
export async function withSearchOutcome<T>(
  op: 'search' | 'query' | 'recall',
  ctx: OperationContext,
  params: Record<string, unknown>,
  run: (wrappedCtx: OperationContext) => Promise<T>,
): Promise<T> {
  const tracker = new SearchOutcomeTracker(op, params);
  let lastRetrievalMeta: Record<string, unknown> | undefined;
  const origEmit = ctx.emitResponseMeta;
  const wrappedCtx: OperationContext = origEmit
    ? {
        ...ctx,
        emitResponseMeta: (key, value) => {
          if (key === 'retrieval' && value && typeof value === 'object') {
            lastRetrievalMeta = value as Record<string, unknown>;
            return;
          }
          origEmit(key, value);
        },
      }
    : ctx;

  const publish = async (record: SearchOutcomeRecord, countCall: boolean): Promise<void> => {
    if (ctx.engine) {
      let sink = registeredOutcomeSink;
      if (!sink) {
        try {
          const mod = await import('./telemetry.ts');
          sink = registeredOutcomeSink ?? mod.recordSearchOutcomeTelemetry;
        } catch { // silent-read-ok: best-effort search outcome rollup must never disrupt search execution
          sink = null;
        }
      }
      if (sink) sink(ctx.engine, record, countCall ? { countCall: true } : undefined);
    }
    const observer = currentSearchOutcomeObserver();
    if (observer) {
      try {
        observer(record);
      } catch { // silent-read-ok: outcome telemetry observers must never break search execution
        // swallow
      }
    }
  };

  return runWithSearchOutcomeSlot(tracker, async () => {
    try {
      const result = await run(wrappedCtx);
      const degraded = [...tracker.capturedDegraded, ...extractDegraded(lastRetrievalMeta, op, result)];
      const underfilled =
        tracker.vectorPoolUnderfilled ||
        (lastRetrievalMeta?.vector_pool_underfilled as { incomplete?: unknown } | undefined)?.incomplete === true;
      const cacheHit = tracker.cacheHit || lastRetrievalMeta?.cache === 'hit';
      const record = tracker.finalize({
        resultsCount: countOpResults(op, result),
        hardError: false,
        degraded,
        vectorPoolUnderfilled: underfilled,
        cacheHit,
      });
      if (origEmit && (lastRetrievalMeta !== undefined || (op === 'recall' && (ctx.includeMeta === true || params.include_meta === true)))) {
        origEmit('retrieval', { ...(lastRetrievalMeta ?? {}), outcome: record });
      }
      await publish(record, lastRetrievalMeta === undefined && op !== 'recall');
      return result;
    } catch (err) {
      if (origEmit && lastRetrievalMeta !== undefined) {
        origEmit('retrieval', lastRetrievalMeta);
      }
      if (!isClientRejectionError(err, hasCallerDateBounds(params))) {
        const degraded = [...tracker.capturedDegraded, ...extractDegraded(lastRetrievalMeta)];
        const record = tracker.finalize({
          resultsCount: 0,
          hardError: true,
          hardErrorCode: classifyOutcomeErrorCode(err),
          hardErrorClass: classifyOutcomeCauseErrorClass(err),
          degraded,
          vectorPoolUnderfilled: tracker.vectorPoolUnderfilled,
          cacheHit: false,
        });
        await publish(record, true);
      }
      throw err;
    }
  });
}

/**
 * Encode one SearchOutcomeRecord into bounded zero-DDL rows for search_telemetry
 * (mode = SEARCH_OUTCOME_TELEMETRY_MODE). Strictly closed-enum intent keys only.
 */
export function encodeSearchOutcomeTelemetryRows(record: SearchOutcomeRecord): SearchOutcomeTelemetryRow[] {
  const rows: SearchOutcomeTelemetryRow[] = [
    { intent: `outcome:${record.query_family}:${record.outcome}`, count: 1, sumMs: record.latency_ms },
    { intent: `latency_ms:${latencyBucket(record.latency_ms)}`, count: 1 },
  ];
  if (record.speculative_index_walk_timed_out) {
    rows.push({ intent: 'speculative_timeout:index_walk', count: 1 });
  }
  if (record.speculative_scope_scan_timed_out) {
    rows.push({ intent: 'speculative_timeout:scope_scan', count: 1 });
  }
  for (const kind of SEARCH_ATTEMPT_KINDS) {
    const n = record.attempts[kind];
    if (n > 0) rows.push({ intent: `arm_attempts:${kind}`, count: n });
  }
  for (const arm of SEARCH_ARM_NAMES) {
    const st = record.arm_statuses[arm];
    if (st !== 'not_run') rows.push({ intent: `arm_status:${arm}:${st}`, count: 1 });
  }
  if (record.hard_error && record.hard_error_code) {
    rows.push({ intent: `hard_error:${record.hard_error_code}`, count: 1 });
  }
  if (record.keyword_path && record.keyword_routing_reason) {
    rows.push({ intent: `keyword_path:${record.keyword_path}:${record.keyword_routing_reason}`, count: 1 });
  }
  if (record.keyword_path && record.keyword_outcome) {
    rows.push({ intent: `keyword_outcome:${record.keyword_path}:${record.keyword_outcome}`, count: 1 });
  }
  if (
    record.outcome_cause &&
    (record.outcome === 'recovered' || record.outcome === 'partial_degraded' || record.outcome === 'failed')
  ) {
    const c = record.outcome_cause;
    rows.push({
      intent: `outcome_cause:${record.outcome}:${c.contributor}:${c.kw_path}:${c.vector_fb}:${c.error_class}`,
      count: 1,
    });
  }
  return rows;
}

export interface SearchOutcomeStatsAccumulator {
  stats: SearchOutcomeStats;
  totalLatencyMs: number;
  familyLatencyMs: Partial<Record<SearchQueryFamily, number>>;
  outcomeCauseMap: Map<string, SearchOutcomeCauseEntry>;
}

export function emptySearchOutcomeStats(): SearchOutcomeStats {
  return {
    total_requests: 0,
    by_outcome: {
      normal: 0,
      recovered: 0,
      partial_degraded: 0,
      empty_legitimate: 0,
      failed: 0,
    },
    by_query_family: {},
    speculative_index_walk_timeouts: 0,
    speculative_scope_scan_timeouts: 0,
    avg_latency_ms: null,
    latency_buckets_ms: { le_100: 0, le_500: 0, le_2000: 0, le_8000: 0, gt_8000: 0 },
    arm_attempts: {},
    arm_statuses: {},
    hard_errors_by_code: {},
    keyword_paths: {},
    keyword_outcomes: {},
    outcome_causes: [],
  };
}

export function createSearchOutcomeStatsAccumulator(): SearchOutcomeStatsAccumulator {
  return { stats: emptySearchOutcomeStats(), totalLatencyMs: 0, familyLatencyMs: {}, outcomeCauseMap: new Map() };
}

export function addSearchOutcomeTelemetryRow(
  acc: SearchOutcomeStatsAccumulator,
  intent: string,
  count: number,
  sumMs: number,
): void {
  const s = acc.stats;
  if (intent.startsWith('outcome:')) {
    const parts = intent.split(':');
    const family = parts[1];
    const outcome = parts[2];
    if (!family || !outcome || !VALID_FAMILIES.has(family) || !VALID_OUTCOMES.has(outcome)) return;
    const fam = family as SearchQueryFamily;
    const out = outcome as SearchOutcomeKind;
    s.total_requests += count;
    s.by_outcome[out] += count;
    acc.totalLatencyMs += sumMs;
    const entry = s.by_query_family[fam] ?? { total: 0, avg_latency_ms: null, by_outcome: {} };
    entry.total += count;
    entry.by_outcome[out] = (entry.by_outcome[out] ?? 0) + count;
    s.by_query_family[fam] = entry;
    acc.familyLatencyMs[fam] = (acc.familyLatencyMs[fam] ?? 0) + sumMs;
    return;
  }
  if (intent.startsWith('latency_ms:')) {
    const b = intent.slice('latency_ms:'.length) as keyof SearchOutcomeStats['latency_buckets_ms'];
    if (Object.hasOwn(s.latency_buckets_ms, b)) s.latency_buckets_ms[b] += count;
    return;
  }
  if (intent === 'speculative_timeout:index_walk') {
    s.speculative_index_walk_timeouts += count;
    return;
  }
  if (intent === 'speculative_timeout:scope_scan') {
    s.speculative_scope_scan_timeouts += count;
    return;
  }
  if (intent.startsWith('arm_attempts:')) {
    const kind = intent.slice('arm_attempts:'.length);
    if (VALID_ATTEMPTS.has(kind)) {
      const k = kind as SearchAttemptKind;
      s.arm_attempts[k] = (s.arm_attempts[k] ?? 0) + count;
    }
    return;
  }
  if (intent.startsWith('arm_status:')) {
    const parts = intent.split(':');
    const arm = parts[1];
    const st = parts[2];
    if (arm && st && VALID_ARMS.has(arm) && VALID_ARM_STATUSES.has(st)) {
      const a = arm as SearchArmName;
      const status = st as SearchArmStatus;
      const map = s.arm_statuses[a] ?? {};
      map[status] = (map[status] ?? 0) + count;
      s.arm_statuses[a] = map;
    }
    return;
  }
  if (intent.startsWith('hard_error:')) {
    const code = intent.slice('hard_error:'.length);
    if (SAFE_HARD_ERROR_CODE_RE.test(code)) {
      const prev = Object.hasOwn(s.hard_errors_by_code, code) ? s.hard_errors_by_code[code]! : 0;
      s.hard_errors_by_code[code] = prev + count;
    }
    return;
  }
  if (intent.startsWith('keyword_path:')) {
    const parts = intent.split(':');
    const path = parts[1];
    const reason = parts[2];
    if (parts.length === 3 && path && reason && VALID_KEYWORD_PATHS.has(path) && VALID_KEYWORD_ROUTING_REASONS.has(reason)) {
      const p = path as KeywordExecutionPath;
      const r = reason as KeywordRoutingReason;
      const map = Object.hasOwn(s.keyword_paths, p) ? s.keyword_paths[p]! : {};
      const prev = Object.hasOwn(map, r) ? map[r]! : 0;
      map[r] = prev + count;
      s.keyword_paths[p] = map;
    }
    return;
  }
  if (intent.startsWith('keyword_outcome:')) {
    const parts = intent.split(':');
    const path = parts[1];
    const outcome = parts[2];
    if (parts.length === 3 && path && outcome && VALID_KEYWORD_PATHS.has(path) && VALID_KEYWORD_OUTCOMES.has(outcome)) {
      const p = path as KeywordExecutionPath;
      const o = outcome as KeywordExecutionOutcome;
      const map = Object.hasOwn(s.keyword_outcomes, p) ? s.keyword_outcomes[p]! : {};
      const prev = Object.hasOwn(map, o) ? map[o]! : 0;
      map[o] = prev + count;
      s.keyword_outcomes[p] = map;
    }
    return;
  }
  if (intent.startsWith('outcome_cause:')) {
    const parts = intent.split(':');
    if (parts.length !== 6) return;
    const [, outcome, contributor, kwPath, vectorFb, errorClass] = parts;
    if (
      !outcome || !contributor || !kwPath || !vectorFb || !errorClass ||
      !VALID_OUTCOME_CAUSE_OUTCOMES.has(outcome) ||
      !VALID_OUTCOME_CAUSE_CONTRIBUTORS.has(contributor) ||
      !VALID_OUTCOME_CAUSE_KEYWORD_PATHS.has(kwPath) ||
      !VALID_VECTOR_FALLBACKS.has(vectorFb) ||
      !VALID_OUTCOME_CAUSE_ERROR_CLASSES.has(errorClass)
    ) {
      return;
    }
    const existing = acc.outcomeCauseMap.get(intent);
    if (existing) {
      existing.count += count;
    } else {
      acc.outcomeCauseMap.set(intent, {
        outcome: outcome as OutcomeCauseOutcome,
        contributor: contributor as OutcomeCauseContributor,
        kw_path: kwPath as OutcomeCauseKeywordPath,
        vector_fb: vectorFb as VectorFallbackProgression,
        error_class: errorClass as OutcomeCauseErrorClass,
        count,
      });
    }
  }
}

export function finalizeSearchOutcomeStats(acc: SearchOutcomeStatsAccumulator): SearchOutcomeStats {
  const s = acc.stats;
  s.avg_latency_ms = s.total_requests > 0 ? Math.round((acc.totalLatencyMs / s.total_requests) * 10) / 10 : null;
  for (const fam of SEARCH_QUERY_FAMILIES) {
    const entry = s.by_query_family[fam];
    if (entry && entry.total > 0) {
      entry.avg_latency_ms = Math.round(((acc.familyLatencyMs[fam] ?? 0) / entry.total) * 10) / 10;
    }
  }
  s.outcome_causes = [...acc.outcomeCauseMap.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.outcome.localeCompare(b.outcome) ||
      a.contributor.localeCompare(b.contributor) ||
      a.kw_path.localeCompare(b.kw_path) ||
      a.vector_fb.localeCompare(b.vector_fb) ||
      a.error_class.localeCompare(b.error_class),
  );
  return s;
}
