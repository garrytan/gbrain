import { NO_USE_CALLS } from '../mcp-usage.ts';
import { CALLER_COLUMNS, currentCaller } from '../request-caller.ts';
import {executeRawJsonb} from '../sql-query.ts';
import { isMissingSchemaObject } from '../utils.ts';
import type { LegacyUnscopedRead } from './brands.ts';
import type { SqlExecutor } from './executor.ts';
export interface SearchTelemetryBucket {
  date: string;
  mode: string;
  intent: string;
  count: number;
  sum_results: number;
  sum_tokens: number;
  sum_budget_dropped: number;
  cache_hit: number;
  cache_miss: number;
  sum_rank1_score: number;
  count_rank1: number;
  rank1_lt_solid: number;
  rank1_solid: number;
  rank1_high: number;
}

export interface SearchTelemetryRow extends Omit<SearchTelemetryBucket, 'date'> {
  first_seen: string;
  last_seen: string;
}

const RECORD_SEARCH_TELEMETRY_SQL = `INSERT INTO search_telemetry
                 (date, mode, intent, count, sum_results, sum_tokens, sum_budget_dropped, cache_hit, cache_miss,
                  sum_rank1_score, count_rank1, rank1_lt_solid, rank1_solid, rank1_high, first_seen, last_seen)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, now(), now())
               ON CONFLICT (date, mode, intent) DO UPDATE SET
                 count = search_telemetry.count + EXCLUDED.count,
                 sum_results = search_telemetry.sum_results + EXCLUDED.sum_results,
                 sum_tokens = search_telemetry.sum_tokens + EXCLUDED.sum_tokens,
                 sum_budget_dropped = search_telemetry.sum_budget_dropped + EXCLUDED.sum_budget_dropped,
                 cache_hit = search_telemetry.cache_hit + EXCLUDED.cache_hit,
                 cache_miss = search_telemetry.cache_miss + EXCLUDED.cache_miss,
                 sum_rank1_score = search_telemetry.sum_rank1_score + EXCLUDED.sum_rank1_score,
                 count_rank1 = search_telemetry.count_rank1 + EXCLUDED.count_rank1,
                 rank1_lt_solid = search_telemetry.rank1_lt_solid + EXCLUDED.rank1_lt_solid,
                 rank1_solid = search_telemetry.rank1_solid + EXCLUDED.rank1_solid,
                 rank1_high = search_telemetry.rank1_high + EXCLUDED.rank1_high,
                 last_seen = now()`;

export async function recordSearchTelemetry(exec: SqlExecutor, b: SearchTelemetryBucket): Promise<void> {
  await exec.executeRaw(RECORD_SEARCH_TELEMETRY_SQL, [
    b.date, b.mode, b.intent, b.count, b.sum_results, b.sum_tokens, b.sum_budget_dropped, b.cache_hit, b.cache_miss,
    b.sum_rank1_score, b.count_rank1, b.rank1_lt_solid, b.rank1_solid, b.rank1_high,
  ]);
}

export function readSearchStats(exec: LegacyUnscopedRead, cutoffDate: string): Promise<SearchTelemetryRow[]> {
  return exec.executeRaw<SearchTelemetryRow>(
    `SELECT mode, intent,
              SUM(count)::int             AS count,
              SUM(sum_results)::int       AS sum_results,
              SUM(sum_tokens)::int        AS sum_tokens,
              SUM(sum_budget_dropped)::int AS sum_budget_dropped,
              SUM(cache_hit)::int         AS cache_hit,
              SUM(cache_miss)::int        AS cache_miss,
              COALESCE(SUM(sum_rank1_score), 0)::float8 AS sum_rank1_score,
              COALESCE(SUM(count_rank1), 0)::int        AS count_rank1,
              COALESCE(SUM(rank1_lt_solid), 0)::int     AS rank1_lt_solid,
              COALESCE(SUM(rank1_solid), 0)::int        AS rank1_solid,
              COALESCE(SUM(rank1_high), 0)::int         AS rank1_high,
              MIN(first_seen)::text       AS first_seen,
              MAX(last_seen)::text        AS last_seen
       FROM search_telemetry
       WHERE date >= $1
       GROUP BY mode, intent`,
    [cutoffDate],
  );
}

export interface McpLifetimeUsageRow { token_name: string; requests: number; last_used_at: unknown }

const LIFETIME_WITH_ROLLUP_SQL = `SELECT token_name, sum(n)::bigint AS requests, max(newest) AS last_used_at FROM (
    SELECT token_name, count(*)::bigint AS n, max(created_at) AS newest
      FROM mcp_request_log WHERE token_name = ANY($1::text[]) AND operation <> ALL($2::text[]) GROUP BY token_name
    UNION ALL
    SELECT token_name, requests, last_used_at FROM mcp_request_log_rollup WHERE token_name = ANY($1::text[])
  ) u GROUP BY token_name ORDER BY token_name COLLATE "C"`;

const LIFETIME_KEPT_ONLY_SQL = `SELECT token_name, count(*)::bigint AS requests, max(created_at) AS last_used_at
    FROM mcp_request_log WHERE token_name = ANY($1::text[]) AND operation <> ALL($2::text[]) GROUP BY token_name ORDER BY token_name COLLATE "C"`;

export async function readMcpLifetimeUsage(exec: LegacyUnscopedRead, tokenNames: readonly string[]): Promise<McpLifetimeUsageRow[]> {
  const [probe] = await exec.executeRaw<{ present: boolean }>("SELECT to_regclass('mcp_request_log_rollup') IS NOT NULL AS present");
  const rows = await exec.executeRaw<{ token_name: string; requests: number | string; last_used_at: unknown }>(
    probe?.present === true ? LIFETIME_WITH_ROLLUP_SQL : LIFETIME_KEPT_ONLY_SQL,
    [[...tokenNames], [...NO_USE_CALLS]],
  );
  return rows.map((r) => ({ token_name: r.token_name, requests: Number(r.requests), last_used_at: r.last_used_at ?? null }));
}

export interface McpRequestLogRow {
  token_name: string | null;
  agent_name: string | null;
  operation: string;
  latency_ms: number | null;
  status: string;
  error_message?: string | null;
  params?: unknown;
  created_at?: Date | string | null;
}

const LOG_MCP_REQUEST_SQL = `INSERT INTO mcp_request_log (token_name, operation, latency_ms, status, agent_name, error_message, created_at, params)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()), $8::jsonb)`;
const LOG_ADDRESS_SQL = `INSERT INTO mcp_request_log (token_name, operation, latency_ms, status, agent_name, error_message, created_at, client_address, client_address_kind, client_app, params)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()), $8, $9, $10, $11::jsonb)`;
const LOG_HTTP_REQUEST_SQL = `INSERT INTO mcp_request_log (token_name, operation, latency_ms, status, agent_name, error_message, created_at, client_address, client_address_kind, client_app, token_id, params)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7::timestamptz, now()), $8, $9, $10, $11, $12::jsonb)`;

/** The one writer of `mcp_request_log`. A row written while an HTTP request is handled says where it came from; a database without those columns (before v370 or v369) gets the row without them. */
export async function logMcpRequest(exec: Pick<SqlExecutor, 'executeRaw'>, row: McpRequestLogRow): Promise<void> {
  const scalars = [row.token_name, row.operation, row.latency_ms, row.status, row.agent_name, row.error_message ?? null, row.created_at ?? null];
  const params = [row.params ?? null];
  const caller = currentCaller();
  const from = caller && [caller.address, caller.kind, caller.app];
  for (const [statement, values] of from ? [[LOG_HTTP_REQUEST_SQL, [...from, caller.tokenId ?? null]], [LOG_ADDRESS_SQL, from]] as const : []) {
    try {
      await executeRawJsonb(exec, statement, [...scalars, ...values], params);
      return;
    } catch (error) {
      if (!isMissingSchemaObject(error, 'column', CALLER_COLUMNS)) throw error;
    }
  }
  await executeRawJsonb(exec, LOG_MCP_REQUEST_SQL, scalars, params);
}
