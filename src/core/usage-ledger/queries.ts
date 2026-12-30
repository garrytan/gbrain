/**
 * Contract v1 read/aggregation queries for the local usage ledger sidecar.
 *
 * Summary rollup, session aggregation, and cumulative timeseries downsampling
 * shapes are adapted from AlphaClaw (MIT License, Copyright (c) chrysb and
 * contributors) and extended with multi-harness/client breakdowns, honest
 * unknown-model null cost propagation, and measured-only prompt-cache health.
 */
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  createDayKeyFormatter,
  normalizeTimeZone,
  parseAgentAndSource,
  resolveUsageDbPath,
  resolveUsageSpoolRoot,
} from './paths.ts';
import { roundUsd } from './pricing.ts';
import { readSpoolState } from './spool.ts';
import { withUsageLedger } from './store.ts';
import {
  USAGE_CONTRACT_VERSION,
  USAGE_PRICING_VERSION,
  USAGE_SCHEMA_VERSION,
  UsageLedgerError,
  type CacheHealthBucket,
  type PricingStatus,
  type SummaryAgentRow,
  type SummaryClientRow,
  type SummaryDailyRow,
  type SummaryDailySourceRow,
  type SummaryHarnessRow,
  type SummaryModelRow,
  type SummaryTotals,
  type UsageCacheHealthResponse,
  type UsageHarnessStatus,
  type UsageLedgerPathOptions,
  type UsageRunsResponse,
  type UsageRunView,
  type UsageSessionDetailResponse,
  type UsageSessionListItem,
  type UsageSessionsResponse,
  type UsageStatusResponse,
  type UsageSummaryResponse,
  type UsageTimeSeriesPoint,
  type UsageTimeSeriesResponse,
  type UsageToolStatsRow,
} from './types.ts';

const DAY_MS = 24 * 60 * 60 * 1000;

interface UsageEventDbRow {
  timestamp_ms: number;
  harness: string;
  client: string;
  agent_id: string;
  session_id: string;
  session_key: string;
  provider: string;
  model: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens: number | null;
  cache_write_tokens: number | null;
  total_tokens: number;
  cache_status: string;
  pricing_status: PricingStatus;
  input_cost_usd: number | null;
  output_cost_usd: number | null;
  cache_read_cost_usd: number | null;
  cache_write_cost_usd: number | null;
  cost_usd: number | null;
}

function clampOrRejectInt(
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
  name: string,
): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new UsageLedgerError(
      'usage_contract_mismatch',
      `${name} must be an integer between ${min} and ${max}.`,
      false,
    );
  }
  return value;
}

function sessionRefOf(sessionKey: string, sessionId: string): string {
  return sessionKey.trim() || sessionId.trim();
}

function downsamplePoints<T>(points: T[], maxPoints: number): T[] {
  if (points.length <= maxPoints) return points;
  if (maxPoints <= 1) return [points[points.length - 1]];
  const sampled: T[] = [];
  const lastIdx = points.length - 1;
  const slots = maxPoints - 1;
  for (let s = 0; s < slots; s++) {
    const idx = Math.floor((s * lastIdx) / slots);
    sampled.push(points[idx]);
  }
  sampled.push(points[lastIdx]);
  return sampled;
}

function emptyCacheBucket(): CacheHealthBucket {
  return {
    measured_events: 0,
    unknown_legacy_events: 0,
    unavailable_events: 0,
    measured_input_tokens: 0,
    measured_cache_read_tokens: 0,
    measured_cache_write_tokens: 0,
    measured_prompt_tokens: 0,
    measured_cache_hit_rate: null,
  };
}

function addToCacheBucket(bucket: CacheHealthBucket, row: UsageEventDbRow): void {
  if (row.cache_status === 'measured') {
    const cr = row.cache_read_tokens ?? 0;
    const cw = row.cache_write_tokens ?? 0;
    const prompt = row.input_tokens + cr + cw;
    bucket.measured_events += 1;
    bucket.measured_input_tokens += row.input_tokens;
    bucket.measured_cache_read_tokens += cr;
    bucket.measured_cache_write_tokens += cw;
    bucket.measured_prompt_tokens += prompt;
    bucket.measured_cache_hit_rate = bucket.measured_prompt_tokens > 0
      ? bucket.measured_cache_read_tokens / bucket.measured_prompt_tokens
      : null;
  } else if (row.cache_status === 'unknown-legacy') {
    bucket.unknown_legacy_events += 1;
  } else {
    bucket.unavailable_events += 1;
  }
}

export interface QuerySummaryOptions extends UsageLedgerPathOptions {
  days?: number;
  timeZone?: string;
  harness?: string;
  client?: string;
  nowMs?: number;
}

function buildWhereFilter(opts: {
  startMs?: number;
  harness?: string;
  client?: string;
}): { sql: string; params: Record<string, string | number> } {
  const clauses: string[] = [];
  const params: Record<string, string | number> = {};
  if (opts.startMs !== undefined) {
    clauses.push('timestamp_ms >= $start_ms');
    params.$start_ms = opts.startMs;
  }
  if (opts.harness?.trim()) {
    clauses.push('harness = $harness');
    params.$harness = opts.harness.trim().toLowerCase();
  }
  if (opts.client?.trim()) {
    clauses.push('client = $client');
    params.$client = opts.client.trim().toLowerCase();
  }
  return {
    sql: clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '',
    params,
  };
}

function accumulateModelRow(map: Map<string, SummaryModelRow>, row: UsageEventDbRow): void {
  const provider = row.provider || 'unknown';
  const model = row.model || 'unknown';
  const key = `${provider}\u0000${model}`;
  let agg = map.get(key);
  if (!agg) {
    agg = {
      provider,
      model,
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      totalTokens: 0,
      turnCount: 0,
      totalCost: 0,
      knownCostUsd: 0,
      costUsd: 0,
      inputCost: 0,
      outputCost: 0,
      cacheReadCost: 0,
      cacheWriteCost: 0,
      unknownCostEvents: 0,
      pricingFound: false,
    };
    map.set(key, agg);
  }
  agg.inputTokens += row.input_tokens;
  agg.outputTokens += row.output_tokens;
  agg.cacheReadTokens += row.cache_read_tokens ?? 0;
  agg.cacheWriteTokens += row.cache_write_tokens ?? 0;
  agg.totalTokens += row.total_tokens;
  agg.turnCount += 1;
  if (row.pricing_status === 'unknown' || row.cost_usd === null) {
    agg.unknownCostEvents += 1;
    agg.costUsd = null;
  } else {
    agg.pricingFound = true;
    agg.knownCostUsd = roundUsd(agg.knownCostUsd + row.cost_usd);
    agg.totalCost = agg.knownCostUsd;
    agg.inputCost = roundUsd(agg.inputCost + (row.input_cost_usd ?? 0));
    agg.outputCost = roundUsd(agg.outputCost + (row.output_cost_usd ?? 0));
    agg.cacheReadCost = roundUsd(agg.cacheReadCost + (row.cache_read_cost_usd ?? 0));
    agg.cacheWriteCost = roundUsd(agg.cacheWriteCost + (row.cache_write_cost_usd ?? 0));
    agg.costUsd = agg.unknownCostEvents === 0 ? agg.knownCostUsd : null;
  }
}

export function querySummary(opts: QuerySummaryOptions = {}): UsageSummaryResponse {
  const days = clampOrRejectInt(opts.days, 1, 3650, 30, 'days');
  const timeZone = normalizeTimeZone(opts.timeZone);
  const nowMs = opts.nowMs ?? Date.now();
  const startMs = nowMs - days * DAY_MS;
  const formatDayKey = createDayKeyFormatter(timeZone);

  const rows = withUsageLedger(opts, (db) => {
    const filter = buildWhereFilter({ startMs, harness: opts.harness, client: opts.client });
    return db
      .prepare(`
        SELECT timestamp_ms, harness, client, agent_id, session_id, session_key,
               provider, model, input_tokens, output_tokens, cache_read_tokens,
               cache_write_tokens, total_tokens, cache_status, pricing_status,
               input_cost_usd, output_cost_usd, cache_read_cost_usd,
               cache_write_cost_usd, cost_usd
        FROM usage_events
        ${filter.sql}
        ORDER BY timestamp_ms ASC
      `)
      .all(filter.params) as UsageEventDbRow[];
  });

  const totals: SummaryTotals = {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    totalCost: 0,
    knownCostUsd: 0,
    costUsd: 0,
    unknownCostEvents: 0,
    unknownCostTokens: 0,
    hasUnknownPricing: false,
    turnCount: 0,
    modelCount: 0,
    measuredCacheEvents: 0,
    unknownLegacyCacheEvents: 0,
  };

  const harnessMap = new Map<string, SummaryHarnessRow>();
  const clientMap = new Map<string, SummaryClientRow>();
  const modelMap = new Map<string, SummaryModelRow>();
  const agentMap = new Map<string, SummaryAgentRow>();
  const dailyMap = new Map<string, {
    row: SummaryDailyRow;
    models: Map<string, SummaryModelRow>;
    sources: Map<string, SummaryDailySourceRow>;
    agents: Map<string, SummaryAgentRow>;
  }>();

  for (const r of rows) {
    const cr = r.cache_read_tokens ?? 0;
    const cw = r.cache_write_tokens ?? 0;
    const isUnknown = r.pricing_status === 'unknown' || r.cost_usd === null;
    const knownDelta = isUnknown ? 0 : (r.cost_usd ?? 0);

    totals.inputTokens += r.input_tokens;
    totals.outputTokens += r.output_tokens;
    totals.cacheReadTokens += cr;
    totals.cacheWriteTokens += cw;
    totals.totalTokens += r.total_tokens;
    totals.turnCount += 1;
    if (isUnknown) {
      totals.unknownCostEvents += 1;
      totals.unknownCostTokens += r.total_tokens;
      totals.hasUnknownPricing = true;
    } else {
      totals.knownCostUsd = roundUsd(totals.knownCostUsd + knownDelta);
      totals.totalCost = totals.knownCostUsd;
    }
    if (r.cache_status === 'measured') totals.measuredCacheEvents += 1;
    else if (r.cache_status === 'unknown-legacy') totals.unknownLegacyCacheEvents += 1;

    // Harness rollup
    let hRow = harnessMap.get(r.harness);
    if (!hRow) {
      hRow = {
        harness: r.harness,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        knownCostUsd: 0,
        costUsd: 0,
        unknownCostEvents: 0,
        unknownCostTokens: 0,
        hasUnknownPricing: false,
        turnCount: 0,
      };
      harnessMap.set(r.harness, hRow);
    }
    hRow.inputTokens += r.input_tokens;
    hRow.outputTokens += r.output_tokens;
    hRow.cacheReadTokens += cr;
    hRow.cacheWriteTokens += cw;
    hRow.totalTokens += r.total_tokens;
    hRow.turnCount += 1;
    if (isUnknown) {
      hRow.unknownCostEvents += 1;
      hRow.unknownCostTokens += r.total_tokens;
      hRow.hasUnknownPricing = true;
      hRow.costUsd = null;
    } else {
      hRow.knownCostUsd = roundUsd(hRow.knownCostUsd + knownDelta);
      hRow.costUsd = hRow.unknownCostEvents === 0 ? hRow.knownCostUsd : null;
    }

    // Client rollup
    const cKey = `${r.harness}\u0000${r.client}`;
    let cRow = clientMap.get(cKey);
    if (!cRow) {
      cRow = {
        client: r.client,
        harness: r.harness,
        totalTokens: 0,
        knownCostUsd: 0,
        costUsd: 0,
        unknownCostEvents: 0,
        turnCount: 0,
      };
      clientMap.set(cKey, cRow);
    }
    cRow.totalTokens += r.total_tokens;
    cRow.turnCount += 1;
    if (isUnknown) {
      cRow.unknownCostEvents += 1;
      cRow.costUsd = null;
    } else {
      cRow.knownCostUsd = roundUsd(cRow.knownCostUsd + knownDelta);
      cRow.costUsd = cRow.unknownCostEvents === 0 ? cRow.knownCostUsd : null;
    }

    accumulateModelRow(modelMap, r);

    const { agent, source } = parseAgentAndSource(r.session_key, r.agent_id);
    let aRow = agentMap.get(agent);
    if (!aRow) {
      aRow = {
        agent,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        totalTokens: 0,
        turnCount: 0,
        totalCost: 0,
        knownCostUsd: 0,
        costUsd: 0,
        unknownCostEvents: 0,
      };
      agentMap.set(agent, aRow);
    }
    aRow.inputTokens += r.input_tokens;
    aRow.outputTokens += r.output_tokens;
    aRow.cacheReadTokens += cr;
    aRow.cacheWriteTokens += cw;
    aRow.totalTokens += r.total_tokens;
    aRow.turnCount += 1;
    if (isUnknown) {
      aRow.unknownCostEvents += 1;
      aRow.costUsd = null;
    } else {
      aRow.knownCostUsd = roundUsd(aRow.knownCostUsd + knownDelta);
      aRow.totalCost = aRow.knownCostUsd;
      aRow.costUsd = aRow.unknownCostEvents === 0 ? aRow.knownCostUsd : null;
    }

    // Daily bucket
    const date = formatDayKey(r.timestamp_ms);
    let dBucket = dailyMap.get(date);
    if (!dBucket) {
      dBucket = {
        row: {
          date,
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheWriteTokens: 0,
          totalTokens: 0,
          totalCost: 0,
          knownCostUsd: 0,
          costUsd: 0,
          unknownCostEvents: 0,
          turnCount: 0,
          models: [],
          sources: [],
          agents: [],
        },
        models: new Map(),
        sources: new Map(),
        agents: new Map(),
      };
      dailyMap.set(date, dBucket);
    }
    dBucket.row.inputTokens += r.input_tokens;
    dBucket.row.outputTokens += r.output_tokens;
    dBucket.row.cacheReadTokens += cr;
    dBucket.row.cacheWriteTokens += cw;
    dBucket.row.totalTokens += r.total_tokens;
    dBucket.row.turnCount += 1;
    if (isUnknown) {
      dBucket.row.unknownCostEvents += 1;
      dBucket.row.costUsd = null;
    } else {
      dBucket.row.knownCostUsd = roundUsd(dBucket.row.knownCostUsd + knownDelta);
      dBucket.row.totalCost = dBucket.row.knownCostUsd;
      dBucket.row.costUsd = dBucket.row.unknownCostEvents === 0 ? dBucket.row.knownCostUsd : null;
    }
    accumulateModelRow(dBucket.models, r);

    let sRow = dBucket.sources.get(source);
    if (!sRow) {
      sRow = { source, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turnCount: 0, totalCost: 0 };
      dBucket.sources.set(source, sRow);
    }
    sRow.inputTokens += r.input_tokens;
    sRow.outputTokens += r.output_tokens;
    sRow.cacheReadTokens += cr;
    sRow.cacheWriteTokens += cw;
    sRow.totalTokens += r.total_tokens;
    sRow.turnCount += 1;
    if (!isUnknown) sRow.totalCost = roundUsd(sRow.totalCost + knownDelta);

    let daRow = dBucket.agents.get(agent);
    if (!daRow) {
      daRow = { agent, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 0, turnCount: 0, totalCost: 0, knownCostUsd: 0, costUsd: 0, unknownCostEvents: 0 };
      dBucket.agents.set(agent, daRow);
    }
    daRow.inputTokens += r.input_tokens;
    daRow.outputTokens += r.output_tokens;
    daRow.cacheReadTokens += cr;
    daRow.cacheWriteTokens += cw;
    daRow.totalTokens += r.total_tokens;
    daRow.turnCount += 1;
    if (isUnknown) {
      daRow.unknownCostEvents += 1;
      daRow.costUsd = null;
    } else {
      daRow.knownCostUsd = roundUsd(daRow.knownCostUsd + knownDelta);
      daRow.totalCost = daRow.knownCostUsd;
      daRow.costUsd = daRow.unknownCostEvents === 0 ? daRow.knownCostUsd : null;
    }
  }

  totals.costUsd = totals.unknownCostEvents === 0 ? totals.knownCostUsd : null;
  const modelBreakdown = [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens);
  totals.modelCount = modelBreakdown.length;

  const daily: SummaryDailyRow[] = [...dailyMap.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, bucket]) => ({
      ...bucket.row,
      models: [...bucket.models.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      sources: [...bucket.sources.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      agents: [...bucket.agents.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    }));

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    summary: {
      updatedAt: nowMs,
      days,
      timeZone,
      totals,
      harnesses: [...harnessMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      clients: [...clientMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      daily,
      modelBreakdown,
      agentDistribution: [...agentMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
    },
  };
}

export interface QuerySessionsOptions extends UsageLedgerPathOptions {
  limit?: number;
  harness?: string;
  client?: string;
}

export function querySessions(opts: QuerySessionsOptions = {}): UsageSessionsResponse {
  const limit = clampOrRejectInt(opts.limit, 1, 200, 50, 'limit');

  const sessions = withUsageLedger(opts, (db) => {
    const filter = buildWhereFilter({ harness: opts.harness, client: opts.client });
    const rows = db
      .prepare(`
        SELECT timestamp_ms, harness, client, agent_id, session_id, session_key,
               provider, model, input_tokens, output_tokens, cache_read_tokens,
               cache_write_tokens, total_tokens, cache_status, pricing_status,
               input_cost_usd, output_cost_usd, cache_read_cost_usd,
               cache_write_cost_usd, cost_usd
        FROM usage_events
        ${filter.sql}
        ORDER BY timestamp_ms ASC
      `)
      .all(filter.params) as UsageEventDbRow[];

    const byRef = new Map<string, {
      item: UsageSessionListItem;
      modelTokens: Map<string, number>;
    }>();

    for (const r of rows) {
      const ref = sessionRefOf(r.session_key, r.session_id);
      if (!ref) continue;
      const mapKey = `${r.harness}\u0000${ref}`;
      let entry = byRef.get(mapKey);
      if (!entry) {
        entry = {
          item: {
            sessionId: ref,
            sessionKey: r.session_key,
            rawSessionId: r.session_id,
            harness: r.harness,
            client: r.client,
            agentId: r.agent_id,
            firstActivityMs: r.timestamp_ms,
            lastActivityMs: r.timestamp_ms,
            durationMs: 0,
            turnCount: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
            totalCost: 0,
            knownCostUsd: 0,
            costUsd: 0,
            unknownCostEvents: 0,
            unknownCostTokens: 0,
            hasUnknownPricing: false,
            dominantModel: '',
          },
          modelTokens: new Map(),
        };
        byRef.set(mapKey, entry);
      }
      const it = entry.item;
      if (r.timestamp_ms < it.firstActivityMs) it.firstActivityMs = r.timestamp_ms;
      if (r.timestamp_ms > it.lastActivityMs) it.lastActivityMs = r.timestamp_ms;
      it.durationMs = Math.max(0, it.lastActivityMs - it.firstActivityMs);
      it.turnCount += 1;
      it.inputTokens += r.input_tokens;
      it.outputTokens += r.output_tokens;
      it.cacheReadTokens += r.cache_read_tokens ?? 0;
      it.cacheWriteTokens += r.cache_write_tokens ?? 0;
      it.totalTokens += r.total_tokens;
      if (r.pricing_status === 'unknown' || r.cost_usd === null) {
        it.unknownCostEvents += 1;
        it.unknownCostTokens += r.total_tokens;
        it.hasUnknownPricing = true;
        it.costUsd = null;
      } else {
        it.knownCostUsd = roundUsd(it.knownCostUsd + r.cost_usd);
        it.totalCost = it.knownCostUsd;
        it.costUsd = it.unknownCostEvents === 0 ? it.knownCostUsd : null;
      }
      entry.modelTokens.set(r.model, (entry.modelTokens.get(r.model) ?? 0) + r.total_tokens);
    }

    return [...byRef.values()]
      .map(({ item, modelTokens }) => {
        item.dominantModel = [...modelTokens.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? '';
        return item;
      })
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
      .slice(0, limit);
  });

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    sessions,
  };
}

export interface QuerySessionDetailOptions extends UsageLedgerPathOptions {
  harness?: string;
}

// Prefer the listed session key shown by `usage sessions`; only fall back
// to raw session_id when no row in the requested scope matches that key.
function sessionPredicate(db: import('bun:sqlite').Database, ref: string, harness?: string): string {
  const exact = "COALESCE(NULLIF(session_key, ''), NULLIF(session_id, '')) = $ref";
  const scope = harness ? ' AND harness = $harness' : '';
  const params: Record<string, string> = { $ref: ref };
  if (harness) params.$harness = harness;
  return db.prepare(`SELECT 1 FROM usage_events WHERE ${exact}${scope} LIMIT 1`).get(params)
    ? exact
    : 'session_id = $ref';
}

export function querySessionDetail(
  sessionRefRaw: string,
  opts: QuerySessionDetailOptions = {},
): UsageSessionDetailResponse {
  const sessionRef = sessionRefRaw.trim();
  if (!sessionRef) {
    return { ok: true, contract_version: USAGE_CONTRACT_VERSION, pricing_version: USAGE_PRICING_VERSION, session: null };
  }

  const session = withUsageLedger(opts, (db) => {
    const requestedHarness = opts.harness?.trim().toLowerCase();
    const match = sessionPredicate(db, sessionRef, requestedHarness);
    let resolvedHarness = requestedHarness;
    if (!resolvedHarness) {
      const harnessRows = db
        .prepare(`
          SELECT DISTINCT harness
          FROM usage_events
          WHERE ${match}
          LIMIT 2
        `)
        .all({ $ref: sessionRef }) as Array<{ harness: string }>;
      if (harnessRows.length > 1) {
        const names = harnessRows.map((h) => h.harness).sort().join(', ');
        throw new UsageLedgerError(
          'usage_contract_mismatch',
          `Session reference "${sessionRef}" matches multiple harnesses (${names}); pass --harness to disambiguate.`,
          false,
        );
      }
      resolvedHarness = harnessRows[0]?.harness;
    }

    const params: Record<string, string> = { $ref: sessionRef };
    const harnessClause = resolvedHarness ? 'AND harness = $harness' : '';
    if (resolvedHarness) params.$harness = resolvedHarness;

    const rows = db
      .prepare(`
        SELECT timestamp_ms, harness, client, agent_id, session_id, session_key,
               provider, model, input_tokens, output_tokens, cache_read_tokens,
               cache_write_tokens, total_tokens, cache_status, pricing_status,
               input_cost_usd, output_cost_usd, cache_read_cost_usd,
               cache_write_cost_usd, cost_usd
        FROM usage_events
        WHERE ${match}
          ${harnessClause}
        ORDER BY timestamp_ms ASC
      `)
      .all(params) as UsageEventDbRow[];

    if (rows.length === 0) return null;

    const modelMap = new Map<string, SummaryModelRow>();
    let firstActivityMs = rows[0].timestamp_ms;
    let lastActivityMs = rows[0].timestamp_ms;
    let inputTokens = 0;
    let outputTokens = 0;
    let cacheReadTokens = 0;
    let cacheWriteTokens = 0;
    let totalTokens = 0;
    let knownCostUsd = 0;
    let unknownCostEvents = 0;
    let unknownCostTokens = 0;

    for (const r of rows) {
      if (r.timestamp_ms < firstActivityMs) firstActivityMs = r.timestamp_ms;
      if (r.timestamp_ms > lastActivityMs) lastActivityMs = r.timestamp_ms;
      inputTokens += r.input_tokens;
      outputTokens += r.output_tokens;
      cacheReadTokens += r.cache_read_tokens ?? 0;
      cacheWriteTokens += r.cache_write_tokens ?? 0;
      totalTokens += r.total_tokens;
      if (r.pricing_status === 'unknown' || r.cost_usd === null) {
        unknownCostEvents += 1;
        unknownCostTokens += r.total_tokens;
      } else {
        knownCostUsd = roundUsd(knownCostUsd + r.cost_usd);
      }
      accumulateModelRow(modelMap, r);
    }

    const toolRows = db
      .prepare(`
        SELECT tool_name,
               COUNT(*) AS call_count,
               SUM(CASE WHEN success = 1 THEN 1 ELSE 0 END) AS success_count,
               SUM(CASE WHEN success = 0 THEN 1 ELSE 0 END) AS error_count,
               AVG(duration_ms) AS avg_duration_ms,
               MIN(duration_ms) AS min_duration_ms,
               MAX(duration_ms) AS max_duration_ms
        FROM tool_events
        WHERE ${match}
          ${harnessClause}
        GROUP BY tool_name
        ORDER BY call_count DESC, tool_name ASC
      `)
      .all(params) as Array<{
        tool_name: string;
        call_count: number;
        success_count: number;
        error_count: number;
        avg_duration_ms: number | null;
        min_duration_ms: number | null;
        max_duration_ms: number | null;
      }>;

    const toolUsage: UsageToolStatsRow[] = toolRows.map((tr) => ({
      toolName: tr.tool_name,
      callCount: Number(tr.call_count),
      successCount: Number(tr.success_count),
      errorCount: Number(tr.error_count),
      errorRate: Number(tr.call_count) > 0 ? Number(tr.error_count) / Number(tr.call_count) : 0,
      avgDurationMs: Number(tr.avg_duration_ms ?? 0),
      minDurationMs: Number(tr.min_duration_ms ?? 0),
      maxDurationMs: Number(tr.max_duration_ms ?? 0),
    }));

    const first = rows[0];
    return {
      sessionId: sessionRef,
      sessionKey: first.session_key,
      rawSessionId: first.session_id,
      harness: first.harness,
      client: first.client,
      agentId: first.agent_id,
      firstActivityMs,
      lastActivityMs,
      durationMs: Math.max(0, lastActivityMs - firstActivityMs),
      turnCount: rows.length,
      inputTokens,
      outputTokens,
      cacheReadTokens,
      cacheWriteTokens,
      totalTokens,
      totalCost: knownCostUsd,
      knownCostUsd,
      costUsd: unknownCostEvents === 0 ? knownCostUsd : null,
      unknownCostEvents,
      unknownCostTokens,
      hasUnknownPricing: unknownCostEvents > 0,
      modelBreakdown: [...modelMap.values()].sort((a, b) => b.totalTokens - a.totalTokens),
      toolUsage,
    };
  });

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    session,
  };
}

export interface QueryTimeSeriesOptions extends UsageLedgerPathOptions {
  maxPoints?: number;
  harness?: string;
}

export function querySessionTimeSeries(
  sessionRefRaw: string,
  opts: QueryTimeSeriesOptions = {},
): UsageTimeSeriesResponse {
  const sessionRef = sessionRefRaw.trim();
  const maxPoints = clampOrRejectInt(opts.maxPoints, 10, 1000, 100, 'max-points');
  if (!sessionRef) {
    return {
      ok: true,
      contract_version: USAGE_CONTRACT_VERSION,
      pricing_version: USAGE_PRICING_VERSION,
      series: { sessionId: sessionRef, points: [] },
    };
  }

  const points = withUsageLedger(opts, (db) => {
    const requestedHarness = opts.harness?.trim().toLowerCase();
    const match = sessionPredicate(db, sessionRef, requestedHarness);
    let resolvedHarness = requestedHarness;
    if (!resolvedHarness) {
      const harnessRows = db
        .prepare(`
          SELECT DISTINCT harness
          FROM usage_events
          WHERE ${match}
          LIMIT 2
        `)
        .all({ $ref: sessionRef }) as Array<{ harness: string }>;
      if (harnessRows.length > 1) {
        const names = harnessRows.map((h) => h.harness).sort().join(', ');
        throw new UsageLedgerError(
          'usage_contract_mismatch',
          `Session reference "${sessionRef}" matches multiple harnesses (${names}); pass --harness to disambiguate.`,
          false,
        );
      }
      resolvedHarness = harnessRows[0]?.harness;
    }

    const params: Record<string, string> = { $ref: sessionRef };
    const harnessClause = resolvedHarness ? 'AND harness = $harness' : '';
    if (resolvedHarness) params.$harness = resolvedHarness;

    const rows = db
      .prepare(`
        SELECT timestamp_ms, harness, session_key, session_id, provider, model,
               input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
               total_tokens, pricing_status, cost_usd
        FROM usage_events
        WHERE ${match}
          ${harnessClause}
        ORDER BY timestamp_ms ASC
      `)
      .all(params) as UsageEventDbRow[];

    let cumulativeTokens = 0;
    let cumulativeKnownCostUsd = 0;
    let sawUnknown = false;

    const fullPoints: UsageTimeSeriesPoint[] = rows.map((r) => {
      cumulativeTokens += r.total_tokens;
      const isUnknown = r.pricing_status === 'unknown' || r.cost_usd === null;
      if (isUnknown) {
        sawUnknown = true;
      } else {
        cumulativeKnownCostUsd = roundUsd(cumulativeKnownCostUsd + r.cost_usd!);
      }
      return {
        timestamp: r.timestamp_ms,
        harness: r.harness,
        sessionKey: r.session_key,
        rawSessionId: r.session_id,
        provider: r.provider,
        model: r.model,
        pricingStatus: r.pricing_status,
        inputTokens: r.input_tokens,
        outputTokens: r.output_tokens,
        cacheReadTokens: r.cache_read_tokens ?? 0,
        cacheWriteTokens: r.cache_write_tokens ?? 0,
        totalTokens: r.total_tokens,
        cost: isUnknown ? 0 : (r.cost_usd ?? 0),
        costUsd: isUnknown ? null : r.cost_usd,
        cumulativeTokens,
        cumulativeKnownCostUsd,
        cumulativeCost: cumulativeKnownCostUsd,
        cumulativeCostUsd: sawUnknown ? null : cumulativeKnownCostUsd,
      };
    });

    return downsamplePoints(fullPoints, maxPoints);
  });

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    series: { sessionId: sessionRef, points },
  };
}

export interface QueryCacheHealthOptions extends UsageLedgerPathOptions {
  days?: number;
  timeZone?: string;
  harness?: string;
  nowMs?: number;
}

export function queryCacheHealth(opts: QueryCacheHealthOptions = {}): UsageCacheHealthResponse {
  const days = clampOrRejectInt(opts.days, 1, 3650, 30, 'days');
  const timeZone = normalizeTimeZone(opts.timeZone);
  const nowMs = opts.nowMs ?? Date.now();
  const startMs = nowMs - days * DAY_MS;
  const formatDayKey = createDayKeyFormatter(timeZone);

  const rows = withUsageLedger(opts, (db) => {
    const filter = buildWhereFilter({ startMs, harness: opts.harness });
    return db
      .prepare(`
        SELECT timestamp_ms, harness, provider, model, input_tokens,
               cache_read_tokens, cache_write_tokens, cache_status
        FROM usage_events
        ${filter.sql}
        ORDER BY timestamp_ms ASC
      `)
      .all(filter.params) as UsageEventDbRow[];
  });

  const overall = emptyCacheBucket();
  const byHarness = new Map<string, CacheHealthBucket & { harness: string }>();
  const byModel = new Map<string, CacheHealthBucket & { provider: string; model: string }>();
  const daily = new Map<string, CacheHealthBucket & { date: string }>();

  for (const r of rows) {
    addToCacheBucket(overall, r);

    let h = byHarness.get(r.harness);
    if (!h) {
      h = { harness: r.harness, ...emptyCacheBucket() };
      byHarness.set(r.harness, h);
    }
    addToCacheBucket(h, r);

    const mKey = `${r.provider}\u0000${r.model}`;
    let m = byModel.get(mKey);
    if (!m) {
      m = { provider: r.provider, model: r.model, ...emptyCacheBucket() };
      byModel.set(mKey, m);
    }
    addToCacheBucket(m, r);

    const date = formatDayKey(r.timestamp_ms);
    let d = daily.get(date);
    if (!d) {
      d = { date, ...emptyCacheBucket() };
      daily.set(date, d);
    }
    addToCacheBucket(d, r);
  }

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    cache_health: {
      days,
      timeZone,
      ...overall,
      by_harness: [...byHarness.values()].sort((a, b) => b.measured_prompt_tokens - a.measured_prompt_tokens),
      by_model: [...byModel.values()].sort((a, b) => b.measured_prompt_tokens - a.measured_prompt_tokens),
      daily: [...daily.values()].sort((a, b) => a.date.localeCompare(b.date)),
    },
  };
}

export interface QueryRunsOptions extends UsageLedgerPathOptions {
  limit?: number;
  harness?: string;
  status?: string;
}

export function queryRuns(opts: QueryRunsOptions = {}): UsageRunsResponse {
  const limit = clampOrRejectInt(opts.limit, 1, 200, 50, 'limit');

  const runs = withUsageLedger(opts, (db) => {
    const clauses: string[] = [];
    const params: Record<string, string | number> = { $limit: limit };
    if (opts.harness?.trim()) {
      clauses.push('harness = $harness');
      params.$harness = opts.harness.trim().toLowerCase();
    }
    if (opts.status?.trim()) {
      clauses.push('status = $status');
      params.$status = opts.status.trim().toLowerCase();
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return db
      .prepare(`
        SELECT run_key, harness, client, agent_id, session_key, trigger_kind,
               status, started_at_ms, ended_at_ms, duration_ms, error_code,
               input_tokens, output_tokens
        FROM agent_runs
        ${where}
        ORDER BY started_at_ms DESC
        LIMIT $limit
      `)
      .all(params) as UsageRunView[];
  });

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    runs,
  };
}

export function queryStatus(opts: UsageLedgerPathOptions = {}): UsageStatusResponse {
  const dbPath = resolveUsageDbPath(opts);
  const spoolRoot = resolveUsageSpoolRoot(opts);

  const harnesses = withUsageLedger(opts, (db) => {
    const out: Record<string, UsageHarnessStatus> = {};
    const ensure = (h: string): UsageHarnessStatus => {
      if (!out[h]) {
        out[h] = {
          usage_events: 0,
          tool_events: 0,
          agent_runs: 0,
          dropped_events: 0,
          dropped_bytes: 0,
          last_ingest_ms: null,
        };
      }
      return out[h];
    };

    const uRows = db.prepare('SELECT harness, COUNT(*) AS cnt, MAX(timestamp_ms) AS max_ts FROM usage_events GROUP BY harness').all() as Array<{ harness: string; cnt: number; max_ts: number | null }>;
    for (const r of uRows) {
      const h = ensure(r.harness);
      h.usage_events = Number(r.cnt);
      if (r.max_ts !== null) h.last_ingest_ms = Math.max(h.last_ingest_ms ?? 0, Number(r.max_ts));
    }

    const tRows = db.prepare('SELECT harness, COUNT(*) AS cnt, MAX(timestamp_ms) AS max_ts FROM tool_events GROUP BY harness').all() as Array<{ harness: string; cnt: number; max_ts: number | null }>;
    for (const r of tRows) {
      const h = ensure(r.harness);
      h.tool_events = Number(r.cnt);
      if (r.max_ts !== null) h.last_ingest_ms = Math.max(h.last_ingest_ms ?? 0, Number(r.max_ts));
    }

    const rRows = db.prepare('SELECT harness, COUNT(*) AS cnt, MAX(COALESCE(ended_at_ms, started_at_ms)) AS max_ts FROM agent_runs GROUP BY harness').all() as Array<{ harness: string; cnt: number; max_ts: number | null }>;
    for (const r of rRows) {
      const h = ensure(r.harness);
      h.agent_runs = Number(r.cnt);
      if (r.max_ts !== null) h.last_ingest_ms = Math.max(h.last_ingest_ms ?? 0, Number(r.max_ts));
    }

    const sRows = db.prepare('SELECT harness, dropped_events, dropped_bytes, last_ingest_ms FROM spool_stats').all() as Array<{
      harness: string;
      dropped_events: number;
      dropped_bytes: number;
      last_ingest_ms: number | null;
    }>;
    for (const r of sRows) {
      const h = ensure(r.harness);
      h.dropped_events = Math.max(h.dropped_events, Number(r.dropped_events));
      h.dropped_bytes = Math.max(h.dropped_bytes, Number(r.dropped_bytes));
      if (r.last_ingest_ms !== null) {
        h.last_ingest_ms = Math.max(h.last_ingest_ms ?? 0, Number(r.last_ingest_ms));
      }
    }

    if (existsSync(spoolRoot)) {
      for (const entry of readdirSync(spoolRoot, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const state = readSpoolState(join(spoolRoot, entry.name), entry.name);
        if (state.dropped_events > 0 || state.dropped_bytes > 0 || out[entry.name]) {
          const h = ensure(entry.name);
          h.dropped_events = Math.max(h.dropped_events, state.dropped_events);
          h.dropped_bytes = Math.max(h.dropped_bytes, state.dropped_bytes);
        }
      }
    }

    return out;
  });

  return {
    ok: true,
    contract_version: USAGE_CONTRACT_VERSION,
    pricing_version: USAGE_PRICING_VERSION,
    schema_version: USAGE_SCHEMA_VERSION,
    db_path: dbPath,
    harnesses,
  };
}
