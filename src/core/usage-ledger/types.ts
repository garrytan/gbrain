/**
 * Wave 1B (--contract v1) types for the standalone box-local usage, spend,
 * prompt-cache, and run-status ledger sidecar ($GBRAIN_HOME/.gbrain/usage.sqlite).
 *
 * Strictly isolated from BrainEngine, schema.sql, migrations, remote MCP,
 * and src/core/telemetry/*.
 */
import { CANONICAL_PRICING_VERSION } from '../model-pricing.ts';

export const USAGE_CONTRACT_VERSION = 'v1' as const;
export const USAGE_SCHEMA_VERSION = 1 as const;
export const USAGE_PRICING_VERSION = CANONICAL_PRICING_VERSION;

export type CacheStatus = 'measured' | 'unknown-legacy' | 'unavailable';
export type PricingStatus = 'priced' | 'free' | 'unknown';
export type UsageErrorCode =
  | 'usage_ledger_unavailable'
  | 'usage_ledger_timeout'
  | 'usage_contract_mismatch'
  | 'usage_schema_too_new';

export const USAGE_ERROR_SUGGESTIONS: Readonly<Record<UsageErrorCode, string>> = {
  usage_ledger_unavailable: 'Check permissions and integrity of ~/.gbrain/usage.sqlite and inspect gbrain usage status.',
  usage_ledger_timeout: 'Retry the usage command after the active writer finishes.',
  usage_contract_mismatch: 'Use contract v1 and valid options for the requested usage subcommand.',
  usage_schema_too_new: 'Upgrade gbrain to a version that supports the usage.sqlite schema version.',
};

export interface UsageDegradedErrorEnvelope {
  ok: false;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  degraded: true;
  code: UsageErrorCode;
  error: string;
  suggestion?: string;
  retryable: boolean;
}

export class UsageLedgerError extends Error {
  readonly code: UsageErrorCode;
  readonly retryable: boolean;

  constructor(code: UsageErrorCode, message: string, retryable = false) {
    super(message);
    this.name = 'UsageLedgerError';
    this.code = code;
    this.retryable = retryable;
  }

  toEnvelope(): UsageDegradedErrorEnvelope {
    return {
      ok: false,
      contract_version: USAGE_CONTRACT_VERSION,
      degraded: true,
      code: this.code,
      error: this.message,
      suggestion: USAGE_ERROR_SUGGESTIONS[this.code],
      retryable: this.retryable,
    };
  }
}

export interface UsageLedgerPathOptions {
  gbrainHome?: string;
  env?: Record<string, string | undefined>;
}

export interface RatesPerMtok {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface UsageEventPricingInput {
  provider?: string | null;
  model: string;
  resolved_ref?: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
}

export interface UsageEventPricingResult {
  pricing_version: string;
  pricing_status: PricingStatus;
  rates_per_mtok: RatesPerMtok | null;
  input_cost_usd: number | null;
  output_cost_usd: number | null;
  cache_read_cost_usd: number | null;
  cache_write_cost_usd: number | null;
  cost_usd: number | null;
}

export interface UsageEventRecord {
  contract_version: 'v1';
  record_type: 'usage_event';
  event_id: string;
  source_db_id?: string | null;
  source_row_id?: number | null;
  timestamp_ms: number;
  harness: string;
  client?: string | null;
  agent_id?: string | null;
  session_id?: string | null;
  session_key?: string | null;
  run_id?: string | null;
  run_key?: string | null;
  provider?: string | null;
  model: string;
  resolved_ref?: string | null;
  harness_id?: string | null;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number | null;
  cache_write_tokens?: number | null;
  total_tokens?: number | null;
  cache_status?: CacheStatus | null;
  prompt_prefix_hash?: string | null;
}

export interface ToolEventRecord {
  contract_version: 'v1';
  record_type: 'tool_event';
  event_id: string;
  source_db_id?: string | null;
  source_row_id?: number | null;
  timestamp_ms: number;
  harness: string;
  client?: string | null;
  agent_id?: string | null;
  session_id?: string | null;
  session_key?: string | null;
  run_id?: string | null;
  run_key?: string | null;
  tool_name: string;
  success: boolean;
  duration_ms?: number | null;
}

export interface AgentRunRecord {
  contract_version: 'v1';
  record_type: 'agent_run';
  run_key: string;
  harness: string;
  client?: string | null;
  agent_id?: string | null;
  session_key?: string | null;
  trigger_kind?: string | null;
  status: string;
  started_at_ms: number;
  ended_at_ms?: number | null;
  duration_ms?: number | null;
  error_code?: string | null;
  input_tokens?: number | null;
  output_tokens?: number | null;
}

export type UsageLedgerRecord = UsageEventRecord | ToolEventRecord | AgentRunRecord;

export interface IngestCounts {
  usage_events: { inserted: number; deduplicated: number };
  tool_events: { inserted: number; deduplicated: number };
  agent_runs: { upserted: number };
  inserted: number;
  deduplicated: number;
  dropped_events: number;
  dropped_bytes: number;
}

export interface SpoolState {
  harness: string;
  dropped_events: number;
  dropped_bytes: number;
  updated_at_ms: number;
}

export interface SummaryTotals {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  totalCost: number;
  knownCostUsd: number;
  costUsd: number | null;
  unknownCostEvents: number;
  unknownCostTokens: number;
  hasUnknownPricing: boolean;
  turnCount: number;
  modelCount: number;
  measuredCacheEvents: number;
  unknownLegacyCacheEvents: number;
}

export interface SummaryHarnessRow {
  harness: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  knownCostUsd: number;
  costUsd: number | null;
  unknownCostEvents: number;
  unknownCostTokens: number;
  hasUnknownPricing: boolean;
  turnCount: number;
}

export interface SummaryClientRow {
  client: string;
  harness: string;
  totalTokens: number;
  knownCostUsd: number;
  costUsd: number | null;
  unknownCostEvents: number;
  turnCount: number;
}

export interface SummaryModelRow {
  provider: string;
  model: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  turnCount: number;
  totalCost: number;
  knownCostUsd: number;
  costUsd: number | null;
  inputCost: number;
  outputCost: number;
  cacheReadCost: number;
  cacheWriteCost: number;
  unknownCostEvents: number;
  pricingFound: boolean;
}

export interface SummaryAgentRow {
  agent: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  turnCount: number;
  totalCost: number;
  knownCostUsd: number;
  costUsd: number | null;
  unknownCostEvents: number;
}

export interface SummaryDailySourceRow {
  source: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  turnCount: number;
  totalCost: number;
}

export interface SummaryDailyRow {
  date: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  totalCost: number;
  knownCostUsd: number;
  costUsd: number | null;
  unknownCostEvents: number;
  turnCount: number;
  models: SummaryModelRow[];
  sources: SummaryDailySourceRow[];
  agents: SummaryAgentRow[];
}

export interface UsageSummaryResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  summary: {
    updatedAt: number;
    days: number;
    timeZone: string;
    totals: SummaryTotals;
    harnesses: SummaryHarnessRow[];
    clients: SummaryClientRow[];
    daily: SummaryDailyRow[];
    modelBreakdown: SummaryModelRow[];
    agentDistribution: SummaryAgentRow[];
  };
}

export interface UsageSessionListItem {
  sessionId: string;
  sessionKey: string;
  rawSessionId: string;
  harness: string;
  client: string;
  agentId: string;
  firstActivityMs: number;
  lastActivityMs: number;
  durationMs: number;
  turnCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  totalCost: number;
  knownCostUsd: number;
  costUsd: number | null;
  unknownCostEvents: number;
  unknownCostTokens: number;
  hasUnknownPricing: boolean;
  dominantModel: string;
}

export interface UsageSessionsResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  sessions: UsageSessionListItem[];
}

export interface UsageToolStatsRow {
  toolName: string;
  callCount: number;
  successCount: number;
  errorCount: number;
  errorRate: number;
  avgDurationMs: number;
  minDurationMs: number;
  maxDurationMs: number;
}

export interface UsageSessionDetail extends Omit<UsageSessionListItem, 'dominantModel'> {
  modelBreakdown: SummaryModelRow[];
  toolUsage: UsageToolStatsRow[];
}

export interface UsageSessionDetailResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  session: UsageSessionDetail | null;
}

export interface UsageTimeSeriesPoint {
  timestamp: number;
  harness: string;
  sessionKey: string;
  rawSessionId: string;
  provider: string;
  model: string;
  pricingStatus: PricingStatus;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  cost: number;
  costUsd: number | null;
  cumulativeTokens: number;
  cumulativeKnownCostUsd: number;
  cumulativeCost: number;
  cumulativeCostUsd: number | null;
}

export interface UsageTimeSeriesResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  series: {
    sessionId: string;
    points: UsageTimeSeriesPoint[];
  };
}

export interface CacheHealthBucket {
  measured_events: number;
  unknown_legacy_events: number;
  unavailable_events: number;
  measured_input_tokens: number;
  measured_cache_read_tokens: number;
  measured_cache_write_tokens: number;
  measured_prompt_tokens: number;
  measured_cache_hit_rate: number | null;
}

export interface UsageCacheHealthResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  cache_health: CacheHealthBucket & {
    days: number;
    timeZone: string;
    by_harness: Array<CacheHealthBucket & { harness: string }>;
    by_model: Array<CacheHealthBucket & { provider: string; model: string }>;
    daily: Array<CacheHealthBucket & { date: string }>;
  };
}

export interface UsageRunView {
  run_key: string;
  harness: string;
  client: string;
  agent_id: string;
  session_key: string;
  trigger_kind: string;
  status: string;
  started_at_ms: number;
  ended_at_ms: number | null;
  duration_ms: number | null;
  error_code: string | null;
  input_tokens: number;
  output_tokens: number;
}

export interface UsageRunsResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  runs: UsageRunView[];
}

export interface UsageHarnessStatus {
  usage_events: number;
  tool_events: number;
  agent_runs: number;
  dropped_events: number;
  dropped_bytes: number;
  last_ingest_ms: number | null;
}

export interface UsageStatusResponse {
  ok: true;
  contract_version: typeof USAGE_CONTRACT_VERSION;
  pricing_version: string;
  schema_version: number;
  db_path: string;
  harnesses: Record<string, UsageHarnessStatus>;
}
