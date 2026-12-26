/**
 * The mcp_request_log row of an HTTP MCP call, written behind the reply (#12456).
 *
 * The row is best effort (a failed insert never fails the call), yet every call waited for it: one database round
 * trip, 20 ms over a 20 ms link, for a row the caller never sees. The insert still starts before the reply is sent;
 * the reply no longer waits for it. An engine's disconnect drains the inserts in flight, and past MAX_IN_FLIGHT a call
 * waits for its own, so a stalled database cannot pile up rows in memory.
 */
import type { BrainEngine } from '../core/engine.ts';
import { registerBackgroundWorkDrainer } from '../core/background-work.ts';
import { executeRawJsonb, type SqlValue } from '../core/sql-query.ts';

const MAX_IN_FLIGHT = 64;
const inFlight = new Set<Promise<void>>();

/** Starts one mcp_request_log insert (`sql` and params as executeRawJsonb takes them). Await it: it waits only past MAX_IN_FLIGHT. */
export async function writeRequestLog(engine: Pick<BrainEngine, 'executeRaw'>, sql: string, scalars: SqlValue[], jsonb: unknown[]): Promise<void> {
  const write: Promise<void> = executeRawJsonb(engine, sql, scalars, jsonb).then(() => {}, () => {}).finally(() => { inFlight.delete(write); });
  inFlight.add(write);
  if (inFlight.size > MAX_IN_FLIGHT) await write;
}

registerBackgroundWorkDrainer({
  name: 'mcp-request-log',
  order: 6,
  drain: async timeoutMs => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...inFlight]), new Promise<void>(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
    clearTimeout(timer);
    return { unfinished: inFlight.size };
  },
});
