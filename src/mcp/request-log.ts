/**
 * The mcp_request_log row of an HTTP MCP call, written behind the reply (#12456).
 *
 * The row is best effort (a failed insert never fails the call), yet every call waited for it: one database round
 * trip, 20 ms over a 20 ms link, for a row the caller never sees. The insert still starts before the reply is sent;
 * the reply no longer waits for it. An engine's disconnect drains the inserts in flight, and past MAX_IN_FLIGHT a call
 * waits for its own, so a stalled database cannot pile up rows in memory.
 */
import { InvalidTokenError } from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type { OAuthTokenVerifier } from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { AuthInfo } from '../core/ops/contract.ts';
import type { BrainEngine } from '../core/engine.ts';
import { registerBackgroundWorkDrainer } from '../core/background-work.ts';
import { findRevokedToken } from '../core/engine-sql/access-credentials.ts';
import { logMcpRequest, type McpRequestLogRow } from '../core/engine-sql/telemetry.ts';
import { REFUSED_CALL } from '../core/mcp-usage.ts';
import { currentCaller } from '../core/request-caller.ts';
import { hashToken } from '../core/utils.ts';
import { RateLimiter } from './rate-limit.ts';

const MAX_IN_FLIGHT = 64;
const inFlight = new Set<Promise<void>>();

/** Starts one mcp_request_log insert. Await it: it waits only past MAX_IN_FLIGHT. */
export async function writeRequestLog(engine: Pick<BrainEngine, 'executeRaw'>, row: McpRequestLogRow): Promise<void> {
  const write: Promise<void> = logMcpRequest(engine, row).then(() => {}, () => {}).finally(() => { inFlight.delete(write); });
  inFlight.add(write);
  if (inFlight.size > MAX_IN_FLIGHT) await write;
}

/** One row a minute for each key, address and reason: a program that keeps trying doesn't fill the log. */
const refusals = new RateLimiter({ limit: 1, windowMs: 60_000, lruCap: 10_000 });
export const isNewRefusal = (...of: (string | null | undefined)[]): boolean => refusals.check(JSON.stringify(of)).allowed;

/** A call of a known key that was turned away before gbrain read what it asks for. */
export async function logRefusedCall(engine: Pick<BrainEngine, 'executeRaw'>, name: string, agent: string, status: 'auth_failed' | 'rate_limited', why: string): Promise<void> {
  const caller = currentCaller();
  if (isNewRefusal(status, name, caller?.tokenId, caller?.address)) await writeRequestLog(engine, { token_name: name, agent_name: agent, operation: REFUSED_CALL, latency_ms: 0, status, error_message: why });
}

/**
 * Notes for the log which key a request uses, and writes down the tries with one that was revoked. Only who has that key
 * can cause such a row. A key that never was one leaves none, and neither do the tokens of a registered client that was
 * revoked: they are deleted.
 */
export function notingKeys(engine: Pick<BrainEngine, 'executeRaw'>, verifier: OAuthTokenVerifier): OAuthTokenVerifier {
  const note = (id: string | null) => { const caller = currentCaller(); if (caller) caller.tokenId = id; };
  return {
    async verifyAccessToken(token) {
      try {
        const auth = await verifier.verifyAccessToken(token), { principal } = auth as unknown as AuthInfo;
        note(principal?.kind === 'legacy_token' ? principal.id : null);
        return auth;
      } catch (error) {
        if (error instanceof InvalidTokenError) {
          try {
            const revoked = await findRevokedToken(engine, hashToken(token));
            if (revoked) { note(revoked.id); await logRefusedCall(engine, revoked.name, revoked.name, 'auth_failed', 'This key was revoked.'); }
          } catch { /* silent-read-ok: the answer is 401 either way, and a row of the log is best effort */ }
        }
        throw error;
      }
    },
  };
}

const PROTOCOL_CALLS = new Set(['initialize', 'resources/list', 'resources/read']);

/** Calls `log` for what an MCP server answers itself, without a handler that logs: the start of a session, and resources. Before `server.connect(transport)`. */
export function logProtocolCalls(transport: Pick<Transport, 'onmessage' | 'send'>, log: (call: { operation: string; ms: number; error?: string }) => void | Promise<void>): void {
  const open = new Map<string | number, { operation: string; began: number }>();
  transport.onmessage = message => { if ('method' in message && 'id' in message && PROTOCOL_CALLS.has(message.method)) open.set(message.id, { operation: message.method, began: Date.now() }); };
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    const id = 'method' in message ? undefined : message.id, call = id === undefined ? undefined : open.get(id);
    if (call) {
      open.delete(id!);
      await log({ operation: call.operation, ms: Date.now() - call.began, ...('error' in message ? { error: message.error.message.slice(0, 1000) } : {}) });
    }
    return send(message, options);
  };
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
