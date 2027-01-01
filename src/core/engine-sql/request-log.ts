/** The owner's two reads of `mcp_request_log`: the calls page by page, and which addresses used one key (src/commands/serve-http-admin-api.ts). */
import { CALLER_COLUMNS } from '../request-caller.ts';
import { isMissingSchemaObject } from '../utils.ts';
import type { SqlExecutor } from './executor.ts';
import { joinFragments, renderFragment, sqlFragment, type SqlFragment } from './fragment.ts';

/** `address` null: the calls without one. `tokenId`: of the keys with one name, the calls of this one. */
export interface RequestLogFilter { agent?: string; operation?: string; status?: string; address?: string | null; tokenId?: string }
export interface RequestAddress {
  client_address: string | null; client_address_kind: string; first_seen: string; last_seen: string;
  calls: number; failed_calls: number; client_apps: string[];
}

/** `token_ids`: the keys that made these calls, the one used last first. More than one: they have the same name. */
export interface RequestAddresses { addresses: RequestAddress[]; total: number; token_ids: string[] }

/** What the owner's two calls need of a log (mountRequestLogApi). The rust-next engine has one of its own, in src/cli/rust-next/request-log.ts. */
export interface RequestLogReads {
  page(filter: RequestLogFilter, limit: number, offset: number): Promise<{ rows: Record<string, unknown>[]; total: number }>;
  addresses(agent: string, tokenId?: string): Promise<RequestAddresses>;
  kept(): Promise<{ retention_days: number | null; pruned_before: string | null }>;
}

export const MAX_REQUEST_ADDRESSES = 200;
export const MAX_KEYS_OF_A_NAME = 50;
const MAX_APPS = 5;
const LOG = sqlFragment`mcp_request_log`;
/** A database from before v370 or v369, where a failed migration left it: what it has no column for is null. */
const OLDER_LOG = sqlFragment`(SELECT id, token_name, agent_name, operation, latency_ms, status, params, error_message, created_at, to_jsonb(r)->>'client_address' AS client_address,
  to_jsonb(r)->>'client_address_kind' AS client_address_kind, to_jsonb(r)->>'client_app' AS client_app, NULL::text AS token_id FROM mcp_request_log r)`;
type Exec = Pick<SqlExecutor, 'executeRaw'>;

async function readLog<T = Record<string, unknown>>(exec: Exec, statement: (log: SqlFragment) => SqlFragment): Promise<T[]> {
  const run = (log: SqlFragment) => { const { text, params } = renderFragment(statement(log)); return exec.executeRaw<T>(text, params); };
  try { return await run(LOG); } catch (error) { // capability-refusal-ok: rethrown, like all but a database from before v370
    if (!isMissingSchemaObject(error, 'column', CALLER_COLUMNS)) throw error;
    return run(OLDER_LOG);
  }
}

export async function readRequestLogPage(exec: Exec, filter: RequestLogFilter, limit: number, offset: number): Promise<{ rows: Record<string, unknown>[]; total: number }> {
  const { agent, operation, status, address, tokenId } = filter;
  const where = joinFragments([
    sqlFragment`TRUE`,
    ...(agent === undefined ? [] : [sqlFragment`token_name = ${agent}`]), ...(operation === undefined ? [] : [sqlFragment`operation = ${operation}`]), ...(status === undefined ? [] : [sqlFragment`status = ${status}`]),
    ...(address === undefined ? [] : [address === null ? sqlFragment`client_address IS NULL` : sqlFragment`client_address = ${address}`]),
    ...(tokenId === undefined ? [] : [sqlFragment`token_id = ${tokenId}`]),
  ], ' AND ');
  const rows = await readLog(exec, log => sqlFragment`
    SELECT id, token_name, COALESCE(agent_name, token_name) AS agent_name, operation, latency_ms, status, params, error_message, created_at,
           client_address, COALESCE(client_address_kind, 'not_recorded') AS client_address_kind, client_app, token_id
      FROM ${log} l WHERE ${where} ORDER BY created_at DESC, id DESC LIMIT ${limit} OFFSET ${offset}`);
  const [count] = await readLog<{ total: number }>(exec, log => sqlFragment`SELECT count(*)::int AS total FROM ${log} l WHERE ${where}`);
  return { rows, total: count!.total };
}

/** Newest first. `failed_calls`: every call that did not go through, refused ones too. */
export async function readRequestAddresses(exec: Exec, agent: string, tokenId?: string): Promise<RequestAddresses> {
  const ofKey = tokenId === undefined ? sqlFragment`token_name = ${agent}` : sqlFragment`token_name = ${agent} AND token_id = ${tokenId}`;
  const rows = await readLog(exec, log => sqlFragment`
    WITH by_app AS (
      SELECT client_address, client_app, max(client_address_kind) AS kind, min(created_at) AS first_seen, max(created_at) AS last_seen, count(*) AS calls,
             count(*) FILTER (WHERE status NOT IN ('success', 'success_with_warnings', 'accepted_pending')) AS failed_calls,
             row_number() OVER (PARTITION BY client_address ORDER BY client_app IS NULL, max(created_at) DESC, client_app) AS place
        FROM ${log} l WHERE ${ofKey} GROUP BY client_address, client_app
    )
    SELECT client_address, COALESCE(max(kind), 'not_recorded') AS client_address_kind, min(first_seen) AS first_seen, max(last_seen) AS last_seen,
           sum(calls)::int AS calls, sum(failed_calls)::int AS failed_calls, count(*) OVER ()::int AS total,
           COALESCE(jsonb_agg(client_app ORDER BY place) FILTER (WHERE place <= ${MAX_APPS} AND client_app IS NOT NULL), '[]'::jsonb) AS client_apps
      FROM by_app GROUP BY client_address ORDER BY max(last_seen) DESC, client_address LIMIT ${MAX_REQUEST_ADDRESSES}`);
  const keys = await readLog<{ token_id: string }>(exec, log => sqlFragment`
    SELECT token_id FROM ${log} l WHERE ${ofKey} AND token_id IS NOT NULL GROUP BY token_id ORDER BY max(created_at) DESC, token_id LIMIT ${MAX_KEYS_OF_A_NAME}`);
  const iso = (value: unknown): string => new Date(value as string | Date).toISOString();
  return {
    addresses: rows.map(row => ({
      client_address: row.client_address as string | null, client_address_kind: row.client_address_kind as string,
      first_seen: iso(row.first_seen), last_seen: iso(row.last_seen), calls: Number(row.calls), failed_calls: Number(row.failed_calls),
      client_apps: row.client_apps as string[],
    })),
    total: Number(rows[0]?.total ?? 0),
    token_ids: keys.map(key => key.token_id),
  };
}
