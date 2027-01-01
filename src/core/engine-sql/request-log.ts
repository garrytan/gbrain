/** The owner's two reads of `mcp_request_log`: the calls page by page, and which addresses used one key (src/commands/serve-http-admin-api.ts). */
import { isUndefinedColumnError } from '../utils.ts';
import type { SqlExecutor } from './executor.ts';

/** `address` null: the calls without one. */
export interface RequestLogFilter { agent?: string; operation?: string; status?: string; address?: string | null }
export interface RequestAddress {
  client_address: string | null; client_address_kind: string; first_seen: string; last_seen: string;
  calls: number; failed_calls: number; client_apps: string[];
}

export const MAX_REQUEST_ADDRESSES = 200;
const MAX_APPS = 5;
const LOG = 'mcp_request_log';
/** A database from before v369, where a failed migration left it: no row has an address. */
const LOG_BEFORE_V369 = `(SELECT *, NULL::text AS client_address, NULL::text AS client_address_kind, NULL::text AS client_app FROM ${LOG})`;

async function readLog<T>(run: (table: string) => Promise<T>): Promise<T> {
  try { return await run(LOG); } catch (error) {
    if (!isUndefinedColumnError(error, 'client_a')) throw error;
    return run(LOG_BEFORE_V369);
  }
}

export async function readRequestLogPage(exec: Pick<SqlExecutor, 'executeRaw'>, filter: RequestLogFilter, limit: number, offset: number): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const params: (string | number)[] = [];
  const where = ([['token_name', filter.agent], ['operation', filter.operation], ['status', filter.status], ['client_address', filter.address]] as const)
    .flatMap(([column, value]) => value === undefined ? [] : [value === null ? `${column} IS NULL` : `${column} = $${params.push(value)}`]);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  return readLog(async table => {
    const rows = await exec.executeRaw(
      `SELECT id, token_name, COALESCE(agent_name, token_name) AS agent_name, operation, latency_ms, status, params, error_message, created_at,
              client_address, COALESCE(client_address_kind, 'not_recorded') AS client_address_kind, client_app
         FROM ${table} l ${whereSql}
        ORDER BY created_at DESC, id DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`, [...params, limit, offset]);
    const [count] = await exec.executeRaw<{ total: number }>(`SELECT count(*)::int AS total FROM ${table} l ${whereSql}`, params);
    return { rows, total: count!.total };
  });
}

/** Newest first. `failed_calls`: every call that did not go through, refused ones too. */
export async function readRequestAddresses(exec: Pick<SqlExecutor, 'executeRaw'>, agent: string): Promise<{ addresses: RequestAddress[]; total: number }> {
  const rows = await readLog(table => exec.executeRaw<Record<string, unknown>>(
    `WITH by_app AS (
       SELECT client_address, client_app, max(client_address_kind) AS kind, min(created_at) AS first_seen, max(created_at) AS last_seen, count(*) AS calls,
              count(*) FILTER (WHERE status NOT IN ('success', 'success_with_warnings', 'accepted_pending')) AS failed_calls,
              row_number() OVER (PARTITION BY client_address ORDER BY client_app IS NULL, max(created_at) DESC, client_app) AS place
         FROM ${table} l WHERE token_name = $1 GROUP BY client_address, client_app
     )
     SELECT client_address, COALESCE(max(kind), 'not_recorded') AS client_address_kind, min(first_seen) AS first_seen, max(last_seen) AS last_seen,
            sum(calls)::int AS calls, sum(failed_calls)::int AS failed_calls, count(*) OVER ()::int AS total,
            COALESCE(jsonb_agg(client_app ORDER BY place) FILTER (WHERE place <= ${MAX_APPS} AND client_app IS NOT NULL), '[]'::jsonb) AS client_apps
       FROM by_app GROUP BY client_address ORDER BY max(last_seen) DESC, client_address LIMIT ${MAX_REQUEST_ADDRESSES}`, [agent]));
  const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
  return {
    addresses: rows.map(row => ({
      client_address: row.client_address as string | null, client_address_kind: row.client_address_kind as string,
      first_seen: iso(row.first_seen), last_seen: iso(row.last_seen), calls: Number(row.calls), failed_calls: Number(row.failed_calls),
      client_apps: row.client_apps as string[],
    })),
    total: Number(rows[0]?.total ?? 0),
  };
}
