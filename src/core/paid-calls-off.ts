/**
 * The owner's switch for one connection's paid model calls: config `mcp.paid_calls_off`, a comma-separated list of MCP
 * client ids (an OAuth client id or an access token's id, as `gbrain auth list` prints them), or `all` for every client,
 * the stdio connections on this machine (which have no id) included. Unset or empty means nobody. It carries no amount.
 *
 * `dispatchToolCall` (src/mcp/dispatch.ts) runs a listed client's tool call inside `withPaidCallsOff`. In there every
 * paid provider reads as unavailable (gateway.ts `isAvailable`, `probeChatModel`; decide `hasTypesafeKey`; the reranker
 * readiness check), so an op takes the path it takes on a brain with no provider key: search matches words, `think`
 * returns the pages it found. `invokeAI` (ai/invocation-guard.ts) refuses any call that still reaches a provider. A model
 * on this machine (priced at $0) keeps working.
 *
 * What the call leaves behind follows the same rule. A page write stamps `paidCallsOff` on its stored authority, so its
 * publication queues no fact or event extraction and holds the page's embedding (`PAID_CALLS_OFF_HOLD`) until someone
 * who may use paid calls writes the page or the owner approves it (`gbrain embed --held`). A job the client submitted
 * that would pay is refused when it is submitted and again when it is claimed (minions/submission-authority.ts). What was
 * queued before the owner listed the client is looked up again before it pays: a saved page's embedding and fact
 * extraction (`writerPaidCallsOffNow`), a `run_onboard` step (`PAID_CALLS_CLIENT_FIELD`), a POST /ingest capture.
 *
 * Work the owner's own maintenance does over the whole brain is the owner's, and has its own switches.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { priceFor, type BudgetKind } from './budget/reservation-cost.ts';
import type { TouchpointKind } from './ai/types.ts';
import { opError, type OperationError } from './ops/contract.ts';
import type { Notice } from './agent-output.ts';
import { PAID_CALLS_OFF_KEY } from './config-values.ts';

export { PAID_CALLS_OFF_KEY };
/** The `page_embedding_budget` hold reason of a page a listed client wrote. */
export const PAID_CALLS_OFF_HOLD = 'paid_calls_off';

/** The `minion_jobs.data` field that names the client whose `run_onboard` queued the job. */
export const PAID_CALLS_CLIENT_FIELD = 'paid_calls_client';
/** `paidCallerId` of a stdio connection, which has no client id: only `all` covers it. */
const STDIO_CALLER = 'stdio';

export interface PaidCallsOffScope { /** A paid call was avoided or refused in this scope. */ touched: boolean }
const store = new AsyncLocalStorage<PaidCallsOffScope>();

/** The client ids a stored value names; `all` for everyone. A JSON array of strings reads like the comma list. */
export function parsePaidCallsOff(raw: string | null | undefined): 'all' | ReadonlySet<string> {
  const text = raw?.trim() ?? '';
  let parts: unknown[] = text.split(',');
  if (text.startsWith('[')) {
    try { parts = JSON.parse(text) as unknown[]; } catch { return 'all'; } // silent-read-ok: a value nobody can read stops paid calls for everyone, never for nobody
  }
  if (!parts.every(part => typeof part === 'string')) return 'all';
  const ids = (parts as string[]).map(part => part.trim()).filter(Boolean);
  return ids.some(id => id.toLowerCase() === 'all') ? 'all' : new Set(ids);
}

/** The id the switch and stored job authority name a caller by: its OAuth client id, or its access token's row id (never the token's name). */
export function paidCallerId(auth: { clientId: string; principal?: { id: string } } | undefined): string {
  return auth?.principal?.id ?? auth?.clientId ?? STDIO_CALLER;
}

/**
 * The switch as a tool call starts: `held` is the value the request's read policy already read (null when unset,
 * undefined when it read none). An unreadable switch counts as off.
 */
export async function paidCallsOffAtStart(engine: { getConfig(key: string): Promise<string | null | undefined> }, clientId: string, held: string | null | undefined): Promise<boolean> {
  try {
    const listed = parsePaidCallsOff(held !== undefined ? held : await engine.getConfig(PAID_CALLS_OFF_KEY));
    return listed === 'all' || listed.has(clientId);
  } catch {
    return true;
  }
}

/** Whether the owner turned paid calls off for `clientId` (`paidCallerId`). A failed config read throws. */
export async function paidCallsOffFor(engine: { getConfig(key: string): Promise<string | null | undefined> }, clientId: string): Promise<boolean> {
  const listed = parsePaidCallsOff(await engine.getConfig(PAID_CALLS_OFF_KEY));
  return listed === 'all' || listed.has(clientId);
}

/** Whether paid calls are off now for the remote client whose stored write `read` gives, also when they weren't yet when it was accepted. */
export async function writerPaidCallsOffNow(engine: { getConfig(key: string): Promise<string | null | undefined> },
  read: () => Promise<{ principal_id: string; authority: { remote: boolean } | null } | null | undefined>): Promise<boolean> {
  const listed = parsePaidCallsOff(await engine.getConfig(PAID_CALLS_OFF_KEY));
  if (listed !== 'all' && !listed.size) return false;
  const write = await read();
  return write?.authority?.remote === true && (listed === 'all' || listed.has(write.principal_id));
}

/** Runs `fn` with paid model calls off; `scope` records whether that changed anything. */
export function withPaidCallsOff<T>(scope: PaidCallsOffScope | null, fn: () => T): T {
  return scope ? store.run(scope, fn) : fn();
}

/** Runs `fn` outside any such scope, for shared background work a listed client's call merely woke up. */
export function withoutPaidCallsOff<T>(fn: () => T): T {
  return store.exit(fn);
}

/** True inside a `withPaidCallsOff` scope, without marking it. */
export function paidCallsAreOff(): boolean {
  return store.getStore() !== undefined;
}

/** `paidCallsAreOff`, for a caller about to skip work it would have paid for: the scope is marked, so the result says so. */
export function paidCallsOffHere(): boolean {
  const scope = store.getStore();
  if (scope) scope.touched = true;
  return scope !== undefined;
}

const PRICED_AS: Readonly<Record<string, BudgetKind>> = { embedding: 'embed', multimodal: 'embed', rerank: 'rerank', reranker: 'rerank', decide: 'decide' };

/** Whether `model` must not be called here: paid calls are off and it isn't known to be free. */
export function paidModelBlocked(model: string | null | undefined, kind: 'transcription' | 'decide' | 'rerank' | 'multimodal' | TouchpointKind): boolean {
  if (!store.getStore()) return false;
  const priced = model ? priceFor(model, PRICED_AS[kind] ?? 'chat')?.pricing : undefined;
  if (priced && priced.input === 0 && priced.output === 0) return false;
  return paidCallsOffHere();
}

const WHY = "The brain's owner turned off paid model calls for this connection (mcp.paid_calls_off).";

/** The refusal for a call or job that can't run without paying. */
export function paidCallsOffError(what: string): OperationError {
  return opError('paid_calls_off', `${what} needs a paid model call, and those are off for this connection.`,
    'Do without it: reads, word search and saving pages still work here. Only the owner can turn paid calls back on for this connection; tell the user if the task needs it.',
    { why: WHY, retryable: false });
}

/** Refuses an op that exists to do paid work. */
export function refusePaidWorkHere(what: string): void {
  if (paidCallsOffHere()) throw paidCallsOffError(what);
}

/** The one notice on a call that did less because paid calls are off. */
export function paidCallsOffNotice(): Notice {
  return { code: 'paid_calls_off', kind: 'degraded', why: `${WHY} This call used none: search matched words only, no model wrote an answer, and a saved page has no embedding and no extracted facts yet. A thin result here isn't proof the brain has nothing.` };
}
