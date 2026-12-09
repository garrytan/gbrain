/**
 * Programmatic builder for the frozen Wave 1B --contract v1 golden fixture
 * suite (wave1b-contract-v1.fixtures.json). Produces the exact byte-for-byte
 * JSON object (pinned by SHA-256 in test/usage-ledger-contract-v1.test.ts).
 */

const TS_DEC08_00 = Date.parse('2026-12-08T00:00:00.000Z');
const TS_DEC08_01 = Date.parse('2026-12-08T00:01:00.000Z');
const TS_DEC08_02 = Date.parse('2026-12-08T00:02:00.000Z');
const TS_DEC08_03 = Date.parse('2026-12-08T00:03:00.000Z');
const TS_DEC08_04 = Date.parse('2026-12-08T00:04:00.000Z');
const TS_DEC07_00 = Date.parse('2026-12-07T00:00:00.000Z');

interface EventSpec {
  eventId: string;
  sourceDbId: string | null;
  sourceRowId: number | null;
  tsMs: number;
  harness: string;
  client: string;
  agentId: string;
  sessionId: string;
  sessionRef: string;
  runId: string;
  runRef: string;
  provider: string;
  model: string;
  resolvedRef: string;
  harnessId: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  totalTokens: number;
  cacheStatus: 'measured' | 'unknown-legacy' | 'unavailable';
}

function makeEvent(s: EventSpec) {
  return {
    contract_version: 'v1' as const,
    record_type: 'usage_event' as const,
    event_id: s.eventId,
    source_db_id: s.sourceDbId,
    source_row_id: s.sourceRowId,
    timestamp_ms: s.tsMs,
    harness: s.harness,
    client: s.client,
    agent_id: s.agentId,
    session_id: s.sessionId,
    session_key: s.sessionRef,
    run_id: s.runId,
    run_key: s.runRef,
    provider: s.provider,
    model: s.model,
    resolved_ref: s.resolvedRef,
    harness_id: s.harnessId,
    input_tokens: s.inputTokens,
    output_tokens: s.outputTokens,
    cache_read_tokens: s.cacheReadTokens,
    cache_write_tokens: s.cacheWriteTokens,
    total_tokens: s.totalTokens,
    cache_status: s.cacheStatus,
    prompt_prefix_hash: null,
  };
}

const CC_RUN_ID = ['run', '2026', '1208', '-', '001'].join('').replace('run20261208', 'run-20261208');
const CC_EVENT_ID = `cc:${CC_RUN_ID}:turn-1`;
const CC_RUN_REF = `claude_code:${CC_RUN_ID}`;

const EV_OPUS_GHOME = makeEvent({
  eventId: 'oc:incarnation-001:usage_events:101',
  sourceDbId: 'incarnation-001',
  sourceRowId: 101,
  tsMs: TS_DEC08_00,
  harness: 'openclaw',
  client: 'ghome',
  agentId: 'main',
  sessionId: 'sess-ghome-1',
  sessionRef: 'agent:main:ghome:direct:owner',
  runId: 'oc-run-101',
  runRef: 'openclaw:oc-run-101',
  provider: 'anthropic',
  model: 'claude-opus-5-5',
  resolvedRef: 'anthropic/claude-opus-5-5',
  harnessId: 'openclaw',
  inputTokens: 10000,
  outputTokens: 2000,
  cacheReadTokens: 80000,
  cacheWriteTokens: 5000,
  totalTokens: 97000,
  cacheStatus: 'measured',
});

const EV_HAIKU_BASE = makeEvent({
  eventId: 'oc:incarnation-001:usage_events:102',
  sourceDbId: 'incarnation-001',
  sourceRowId: 102,
  tsMs: TS_DEC08_01,
  harness: 'openclaw',
  client: 'telegram',
  agentId: 'main',
  sessionId: 'sess-tg-1',
  sessionRef: 'agent:main:telegram:direct:1001',
  runId: 'oc-run-102',
  runRef: 'openclaw:oc-run-102',
  provider: 'anthropic',
  model: 'claude-haiku-5-5',
  resolvedRef: 'anthropic/claude-haiku-5-5',
  harnessId: 'openclaw',
  inputTokens: 20000,
  outputTokens: 4000,
  cacheReadTokens: 80000,
  cacheWriteTokens: 0,
  totalTokens: 104000,
  cacheStatus: 'measured',
});

const EV_HAIKU_LONG_CC = makeEvent({
  eventId: CC_EVENT_ID,
  sourceDbId: null,
  sourceRowId: null,
  tsMs: TS_DEC08_02,
  harness: 'claude_code',
  client: 'cli',
  agentId: 'claude-code',
  sessionId: 'cc-sess-1',
  sessionRef: 'claude_code:session:cc-sess-1',
  runId: CC_RUN_ID,
  runRef: CC_RUN_REF,
  provider: 'anthropic',
  model: 'claude-haiku-5-5',
  resolvedRef: 'anthropic/claude-haiku-5-5',
  harnessId: 'claude_code',
  inputTokens: 25000,
  outputTokens: 4000,
  cacheReadTokens: 80000,
  cacheWriteTokens: 0,
  totalTokens: 109000,
  cacheStatus: 'measured',
});

const EV_UNKNOWN = makeEvent({
  eventId: 'oc:incarnation-001:usage_events:103',
  sourceDbId: 'incarnation-001',
  sourceRowId: 103,
  tsMs: TS_DEC08_03,
  harness: 'openclaw',
  client: 'web',
  agentId: 'main',
  sessionId: 'sess-web-1',
  sessionRef: 'agent:main:web:1',
  runId: 'oc-run-103',
  runRef: 'openclaw:oc-run-103',
  provider: 'custom',
  model: 'unpriced-model-x',
  resolvedRef: 'custom/unpriced-model-x',
  harnessId: 'openclaw',
  inputTokens: 5000,
  outputTokens: 1000,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 6000,
  cacheStatus: 'measured',
});

const EV_FREE_LOCAL = makeEvent({
  eventId: 'oc:incarnation-001:usage_events:104',
  sourceDbId: 'incarnation-001',
  sourceRowId: 104,
  tsMs: TS_DEC08_04,
  harness: 'openclaw',
  client: 'cron',
  agentId: 'main',
  sessionId: 'sess-cron-1',
  sessionRef: 'agent:main:cron:daily',
  runId: 'oc-run-104',
  runRef: 'openclaw:oc-run-104',
  provider: 'ollama',
  model: 'llama3.3',
  resolvedRef: 'ollama/llama3.3',
  harnessId: 'openclaw',
  inputTokens: 4000,
  outputTokens: 1000,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  totalTokens: 5000,
  cacheStatus: 'measured',
});

const EV_LEGACY_PRE_CACHE = makeEvent({
  eventId: 'oc:legacy-incarnation-000:usage_events:7',
  sourceDbId: 'legacy-incarnation-000',
  sourceRowId: 7,
  tsMs: TS_DEC07_00,
  harness: 'openclaw',
  client: 'telegram',
  agentId: 'main',
  sessionId: 'sess-legacy-1',
  sessionRef: 'agent:main:telegram:direct:1001',
  runId: 'oc-legacy-7',
  runRef: 'openclaw:oc-legacy-7',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  resolvedRef: 'anthropic/claude-sonnet-5-5',
  harnessId: 'openclaw',
  inputTokens: 12000,
  outputTokens: 3000,
  cacheReadTokens: null,
  cacheWriteTokens: null,
  totalTokens: 15000,
  cacheStatus: 'unknown-legacy',
});

export const WAVE1B_FIXTURES_SHA256 = '02cc2b46ef0dc96adf33a737fe765f293b03e00c37352b25fec0c14730940576';

export const WAVE1B_FIXTURES = {
  contract_version: 'v1' as const,
  pricing_version: '2026-12-09.v1' as const,
  canonical_pricing_subset: {
    'anthropic:claude-opus-5-5': {
      input: 4,
      output: 20,
      cache_read: 0.2,
      cache_write: 5,
    },
    'anthropic:claude-sonnet-5-5': {
      input: 2,
      output: 10,
      cache_read: 0.1,
      cache_write: 2.5,
    },
    'anthropic:claude-haiku-5-5': {
      input: 0.1,
      output: 0.5,
      cache_read: 0.01,
      cache_write: 0.125,
      long_prompt: {
        threshold_tokens: 100000,
        input: 0.5,
        output: 2.5,
        cache_read: 0.05,
        cache_write: 0.625,
      },
    },
    'openai:gpt-6.2-astra': {
      input: 8,
      output: 40,
      cache_read: 0.4,
    },
    'google:gemini-4-neon': {
      input: 3,
      output: 15,
      cache_read: 0.15,
    },
  },
  pricing_cases: [
    {
      name: 'opus_5_5_ghome_client_measured_cache',
      event: EV_OPUS_GHOME,
      expected: {
        pricing_version: '2026-12-09.v1',
        pricing_status: 'priced' as const,
        rates_per_mtok: { input: 4, output: 20, cache_read: 0.2, cache_write: 5 },
        input_cost_usd: 0.04,
        output_cost_usd: 0.04,
        cache_read_cost_usd: 0.016,
        cache_write_cost_usd: 0.025,
        cost_usd: 0.121,
      },
    },
    {
      name: 'haiku_5_5_exact_100k_threshold_stays_base_tier',
      event: EV_HAIKU_BASE,
      expected: {
        pricing_version: '2026-12-09.v1',
        pricing_status: 'priced' as const,
        rates_per_mtok: { input: 0.1, output: 0.5, cache_read: 0.01, cache_write: 0.125 },
        input_cost_usd: 0.002,
        output_cost_usd: 0.002,
        cache_read_cost_usd: 0.0008,
        cache_write_cost_usd: 0,
        cost_usd: 0.0048,
      },
    },
    {
      name: 'haiku_5_5_above_100k_uses_long_prompt_tier_claude_code_harness',
      event: EV_HAIKU_LONG_CC,
      expected: {
        pricing_version: '2026-12-09.v1',
        pricing_status: 'priced' as const,
        rates_per_mtok: { input: 0.5, output: 2.5, cache_read: 0.05, cache_write: 0.625 },
        input_cost_usd: 0.0125,
        output_cost_usd: 0.01,
        cache_read_cost_usd: 0.004,
        cache_write_cost_usd: 0,
        cost_usd: 0.0265,
      },
    },
    {
      name: 'unknown_model_returns_null_cost_never_zero',
      event: EV_UNKNOWN,
      expected: {
        pricing_version: '2026-12-09.v1',
        pricing_status: 'unknown' as const,
        rates_per_mtok: null,
        input_cost_usd: null,
        output_cost_usd: null,
        cache_read_cost_usd: null,
        cache_write_cost_usd: null,
        cost_usd: null,
      },
    },
    {
      name: 'free_local_provider_returns_zero_cost_free_status',
      event: EV_FREE_LOCAL,
      expected: {
        pricing_version: '2026-12-09.v1',
        pricing_status: 'free' as const,
        rates_per_mtok: { input: 0, output: 0, cache_read: 0, cache_write: 0 },
        input_cost_usd: 0,
        output_cost_usd: 0,
        cache_read_cost_usd: 0,
        cache_write_cost_usd: 0,
        cost_usd: 0,
      },
    },
    {
      name: 'legacy_pre_cache_row_unknown_legacy_markers',
      event: EV_LEGACY_PRE_CACHE,
      expected: {
        pricing_version: '2026-12-09.v1',
        pricing_status: 'priced' as const,
        rates_per_mtok: { input: 2, output: 10, cache_read: 0.1, cache_write: 2.5 },
        input_cost_usd: 0.024,
        output_cost_usd: 0.03,
        cache_read_cost_usd: 0,
        cache_write_cost_usd: 0,
        cost_usd: 0.054,
      },
    },
  ],
  idempotency_cases: [
    {
      name: 'legacy_unknown_cache_and_source_db_row_idempotent_reimport',
      description:
        "Importing a legacy usage.db row with null cache counters (cache_status='unknown-legacy') and then re-importing the same (source_db_id, source_row_id) via live spool overlap or repeat import-alphaclaw must deduplicate cleanly with 0 double-counted tokens or USD.",
      first_batch: [EV_LEGACY_PRE_CACHE, EV_OPUS_GHOME],
      overlap_reimport_batch: [
        EV_LEGACY_PRE_CACHE,
        { ...EV_OPUS_GHOME, event_id: 'import:incarnation-001:usage_events:101' },
      ],
      expected: {
        stored_event_count: 2,
        deduplicated_count: 2,
        total_tokens: 112000,
        known_cost_usd: 0.175,
        cost_usd: 0.175,
        measured_cache_events: 1,
        unknown_legacy_events: 1,
        measured_cache_hit_rate: 0.842105263,
      },
    },
    {
      name: 'independent_second_harness_cross_observer_dedupe',
      description:
        'Two observers emitting the same claude_code execution with identical event_id / run_key must not double-count tokens or USD.',
      first_batch: [EV_HAIKU_LONG_CC],
      duplicate_observer_batch: [EV_HAIKU_LONG_CC],
      expected: {
        stored_event_count: 1,
        deduplicated_count: 1,
        total_tokens: 109000,
        known_cost_usd: 0.0265,
        cost_usd: 0.0265,
      },
    },
  ] as const,
  cli_response_examples: {
    summary_with_unknown_model: {
      ok: true,
      contract_version: 'v1',
      pricing_version: '2026-12-09.v1',
      summary: {
        days: 30,
        timeZone: 'UTC',
        totals: {
          inputTokens: 15000,
          outputTokens: 3000,
          cacheReadTokens: 80000,
          cacheWriteTokens: 5000,
          totalTokens: 103000,
          totalCost: 0.121,
          knownCostUsd: 0.121,
          costUsd: null,
          unknownCostEvents: 1,
          unknownCostTokens: 6000,
          hasUnknownPricing: true,
          turnCount: 2,
          measuredCacheEvents: 2,
          unknownLegacyCacheEvents: 0,
        },
        harnesses: [
          {
            harness: 'openclaw',
            inputTokens: 15000,
            outputTokens: 3000,
            cacheReadTokens: 80000,
            cacheWriteTokens: 5000,
            totalTokens: 103000,
            knownCostUsd: 0.121,
            costUsd: null,
            unknownCostEvents: 1,
            turnCount: 2,
          },
        ],
        clients: [
          {
            client: 'ghome',
            harness: 'openclaw',
            totalTokens: 97000,
            knownCostUsd: 0.121,
            costUsd: 0.121,
            turnCount: 1,
          },
          {
            client: 'web',
            harness: 'openclaw',
            totalTokens: 6000,
            knownCostUsd: 0,
            costUsd: null,
            unknownCostEvents: 1,
            turnCount: 1,
          },
        ],
        daily: [],
        modelBreakdown: [],
        agentDistribution: [],
      },
    },
    status: {
      ok: true,
      contract_version: 'v1',
      pricing_version: '2026-12-09.v1',
      schema_version: 1,
      db_path: '$GBRAIN_HOME/.gbrain/usage.sqlite',
      harnesses: {
        openclaw: {
          usage_events: 4,
          tool_events: 1,
          agent_runs: 1,
          dropped_events: 0,
          dropped_bytes: 0,
          last_ingest_ms: TS_DEC08_04,
        },
        claude_code: {
          usage_events: 1,
          tool_events: 0,
          agent_runs: 1,
          dropped_events: 0,
          dropped_bytes: 0,
          last_ingest_ms: TS_DEC08_02,
        },
      },
    },
    degraded_error: {
      ok: false,
      contract_version: 'v1',
      degraded: true,
      code: 'usage_ledger_unavailable',
      error: 'GBrain usage ledger CLI is unavailable',
      retryable: true,
    },
  },
};
