/**
 * A Rust engine served by a brain server (docs/designs/rust-engine/multi-user-server.md, "M1 as built"). The engine
 * never opens a store: `connect` reaches the server over protocol v3 (client.ts) and the owner client installs the
 * forwarded members (owner-ipc/client.ts `installOwnerClient`), exactly as for a local second process. It reports the
 * server's capabilities plus `served` (I-8). With the server's `txn` capability, `transaction(fn)` runs over the wire
 * (a transaction the server holds; calls on its handle carry its id); without it, `transaction` refuses as on a local
 * second process (decision N: whole operations first).
 *
 * A served engine has no election to fall back on: when the server is gone its calls end `owner_unavailable`, never
 * in a local store (review finding F5 of the L3 plan).
 */
import { readFileSync } from 'node:fs';
import type { BrainEngine, TransactionOptions } from '../../engine.ts';
import type { EngineConfig } from '../../types.ts';
import { opError } from '../../ops/contract.ts';
import { transactionAborted } from '../../postgres-engine/transaction-abort.ts';
import { installOwnerClient, missingOnRustOwner } from '../owner-ipc/client.ts';
import { innermostNestedChild, insideNestedCallback, refusedNestedCall, runInNestedCallback, type NestedScope } from '../nested-callback.ts';
import { opensNestedTransaction } from '../clone-calls.ts';
import { throughEnclosingError } from '../../page-state/transactions.ts';
import { capabilityMissing } from '../errors.ts';
import { RECEIPT_STOP_OWNERS } from '../receipt-stops.ts';
import { OWNER_IPC_ROUTES, ownerIpcRefusal } from '../owner-ipc/routes.ts';
import { rustMultiuserFromEnv } from '../multiuser-switch.ts';
import { connectServed, type ServedConnection } from './client.ts';
import { SERVED_TXN_CONFLICT_REASON, servedTransactionContention } from './errors.ts';
import { recordHeldPageKeys, type HeldPageKeys } from '../../page-state/guards.ts';
import type { PageKey } from '../../page-state/types.ts';
import { SERVED_BRAIN_CALL, SERVED_STORE_CALL, SERVED_STORE_KEYS, STORE_RETURNING_MEMBERS, registerServedBrain, registerServedConnection, unregisterServedBrain, unregisterServedConnection } from './store-returning.ts';
import { rollbackFailure } from '../rollback-failure.ts';

export const RUST_SERVER_URL_ENV = 'GBRAIN_RUST_SERVER_URL';
export const RUST_SERVER_TOKEN_ENV = 'GBRAIN_RUST_SERVER_TOKEN';

/** Where a served engine connects; the token is read from the environment variable the config names, never stored. */
export interface ServedTarget { url: string; token?: string; ca?: Buffer }

export interface RustServerConfig { url?: string; token_env?: string; ca_file?: string }

/**
 * The brain server this config names, or null when the engine should open its own store: multi-user Rust off, or no
 * server configured. Off, a configured `rust_server` is ignored and nothing changes.
 */
export function servedTargetFor(config: EngineConfig & { rust_server?: RustServerConfig }, env: Record<string, string | undefined> = process.env): ServedTarget | null {
  // A client has no store of its own, so only the environment half of the switch can turn it on (multiuser-switch.ts).
  if (!rustMultiuserFromEnv(env)) return null;
  const url = env[RUST_SERVER_URL_ENV] || config.rust_server?.url;
  if (!url) return null;
  const tokenVar = config.rust_server?.token_env || RUST_SERVER_TOKEN_ENV;
  const token = env[tokenVar];
  let ca: Buffer | undefined;
  if (config.rust_server?.ca_file) {
    try { ca = readFileSync(config.rust_server.ca_file); } catch {
      throw opError('config_error', 'The certificate authority file rust_server.ca_file names cannot be read.', 'Point rust_server.ca_file at a readable PEM file.');
    }
  }
  return { url, ...(token ? { token } : {}), ...(ca ? { ca } : {}) };
}

type EngineRecord = Record<string, unknown>;


/**
 * Sends one call made through the transaction `ref` (the handle of a nested transaction when `scope` is its scope): refused
 * when that handle has ended or the call continues a rolled-back nested callback (nested-callback.ts `refusedNestedCall`),
 * else to the innermost open nested transaction the caller is inside the callback of, as every forwarded member does.
 */
function sentThrough(ref: string, scope: NestedScope | undefined, send: (txn: string) => Promise<unknown>): Promise<unknown> {
  const refusal = refusedNestedCall(ref, scope);
  return refusal ? Promise.reject(refusal) : send(String(innermostNestedChild(ref) ?? ref));
}

/** The stand-in for the store of a served engine (ref undefined) or transaction (served/store-returning.ts); routed as servedStore is. */
function brainProxy(connection: ServedConnection, ref: string | undefined, scope?: NestedScope): object {
  return new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop !== 'string' || prop === 'then') return undefined;
      return (...args: unknown[]) => ref
        ? sentThrough(ref, scope, (txn) => connection.request('call', `brain.${prop}`, args, { txn }))
        : connection.request('fn', SERVED_BRAIN_CALL, [prop, args]);
    },
  });
}

/** The method names of each store-returning member, kept on its connection (they do not change while it lives). */
const STORE_KEYS: unique symbol = Symbol('gbrain.served-store-keys') as never;

/**
 * The store a member returns, on a served client: an object with the owner store's method names as its own keys (so a
 * spread or a wrapper keeps every method), each crossing as `<member>.<method>` inside a transaction, or as the whole
 * operation `servedStoreCall` on the engine itself. From inside a nested callback each call goes to the innermost open
 * nested transaction, as every forwarded member does (a call on the enclosing one waits for that nested transaction).
 */
async function servedStore(connection: ServedConnection, member: string, ref: string | undefined, scope?: NestedScope): Promise<object> {
  const holder = connection as unknown as { [STORE_KEYS]?: Map<string, Promise<string[]>> };
  const perMember = holder[STORE_KEYS] ??= new Map();
  let keys = perMember.get(member);
  if (!keys) {
    keys = connection.request('fn', SERVED_STORE_KEYS, [member]) as Promise<string[]>;
    perMember.set(member, keys);
    keys.catch(() => perMember.delete(member));
  }
  const store: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  for (const prop of await keys) {
    store[prop] = (...args: unknown[]) => (ref
      ? sentThrough(ref, scope, (txn) => connection.request('call', `${member}.${prop}`, args, { txn }))
      : connection.request('fn', SERVED_STORE_CALL, [member, prop, args])) as Promise<unknown>;
  }
  return store;
}

/**
 * The engine-shaped handle of a transaction the server holds: every forwarded member runs inside it, and a nested
 * `transaction(fn)` opens a savepoint there. `own` is true for a transaction this client opened (it commits it);
 * a handle the server lent to a callback is ended by the server.
 */
function transactionHandle(engine: object, connection: ServedConnection, ref: string, parentHeld: HeldPageKeys | null = null, scope?: NestedScope): BrainEngine {
  const handle = Object.create(engine) as EngineRecord;
  // The page keys the transaction holds: taken on the server's transaction, recorded here as a local transaction
  // records them, so a caller's held-key check (page-state/guards.ts assertHeldPageKeys) answers the same.
  const held: HeldPageKeys = { keys: new Set(), parent: parentHeld };
  for (const [member, route] of Object.entries(OWNER_IPC_ROUTES)) {
    if (route === 'local') continue;
    const missing = missingOnRustOwner(connection.hello, member);
    const value = missing !== null
      ? () => Promise.reject(capabilityMissing(missing, member, 'none', RECEIPT_STOP_OWNERS[member]))
      : member === 'transaction' || member === 'transactionDirect'
        ? (fn: (tx: BrainEngine) => Promise<unknown>, opts?: TransactionOptions) => sentThrough(ref, scope, () => runTransaction(engine, connection, fn, opts, ref, held)) as Promise<unknown>
        : member === 'lockPageKeys'
          ? async (...args: unknown[]) => {
            const refusal = refusedNestedCall(ref, scope);
            if (refusal) throw refusal;
            // As PGLite and Postgres refuse it (page-state/transactions.ts `refuseThroughEnclosing`): the server would hold
            // this call until the nested transaction ends, and that one is waiting for its callback, which is this call's caller.
            if (insideNestedCallback(ref)) throw throughEnclosingError('Taking a page lock');
            const value = await connection.request('call', member, args, { txn: ref });
            recordHeldPageKeys(held, (Array.isArray(args[0]) ? args[0] : []) as PageKey[]);
            return value;
          }
        : STORE_RETURNING_MEMBERS.has(member)
          ? () => servedStore(connection, member, ref, scope)
        : route === 'refuse'
          ? () => Promise.reject(ownerIpcRefusal(member, 'reserved connections and engine callbacks do not cross the connection to the brain server'))
          // From inside a nested callback the call runs inside the innermost open nested transaction, as on one connection;
          // the server holds a call made on the enclosing one until that nested transaction ends, which waits for this call.
          : (...args: unknown[]) => {
            // A call that opens a nested transaction on PGLite and Postgres (by member and arguments) refuses through an enclosing
            // handle (clone-calls.ts).
            if (!refusedNestedCall(ref, scope) && opensNestedTransaction(member, args) && insideNestedCallback(ref)) return Promise.reject(throughEnclosingError('Opening a nested transaction'));
            return sentThrough(ref, scope, (txn) => connection.request('call', member, args, { txn }));
          };
    Object.defineProperty(handle, member, { value, writable: true, configurable: true, enumerable: false });
  }
  Object.defineProperty(handle, '__servedTxRef', { value: ref, enumerable: false });
  registerServedBrain(handle, brainProxy(connection, ref, scope));
  Object.defineProperty(handle, '_heldPageKeys', { value: held, enumerable: false });
  return handle as unknown as BrainEngine;
}

/** How many more times a top-level transaction's callback runs after a lost commit (the in-process engine's limit, I-1). */
export const SERVED_TRANSACTION_RETRIES = 8;

async function runTransaction<T>(engine: object, connection: ServedConnection, fn: (tx: BrainEngine) => Promise<T>,
  opts: TransactionOptions | undefined, parent?: string, parentHeld: HeldPageKeys | null = null): Promise<T> {
  // A savepoint's lost commit is its top-level transaction's: only the top level runs the callback again.
  if (parent !== undefined) return runTransactionOnce(engine, connection, fn, opts, parent, parentHeld);
  // One transaction, not a list of items: only a lost commit runs it again; every other failure is the answer. A rerun
  // names the run it repeats, so the server starts it with that run's lost keys and age and it keeps its place in line,
  // as a rerun in process does (optimistic-transaction.ts); a fresh age each time would lose to every younger writer.
  const runRef: { begun?: string } = {};
  for (let attempt = 1; ; attempt++) {
    const rerunOf = runRef.begun;
    runRef.begun = undefined;
    // What this attempt came to is read from this attempt's own record (`lost`), never from the error it ended with: a callback may throw
    // the same Error object in every attempt, or a value that is not an object, and a mark kept on the error would follow it.
    const attemptRun: AttemptRun = { rerunOf, begun: runRef, lost: false };
    const outcome = await runTransactionOnce(engine, connection, fn, opts, parent, parentHeld, attemptRun)
      .then(value => ({ value }), (error: unknown) => ({ error }));
    if (!('error' in outcome)) return outcome.value;
    if (!(lostCommit(outcome.error) || attemptRun.lost) || rollbackFailures.has(outcome.error as object)) throw outcome.error;
    if (attempt > SERVED_TRANSACTION_RETRIES) throw servedTransactionContention(attempt);
    // A run over the wire holds its snapshot for round trips, so writers that lost together would meet again at once:
    // wait a random, growing pause first (up to 5, 10, 20 ... 160 ms), so the next run starts after the winner's commit.
    await new Promise(resolve => setTimeout(resolve, Math.random() * Math.min(5 * 2 ** (attempt - 1), 160)));
  }
}

/**
 * The transaction lost to another writer: the server ended it because its commit lost (served/session-calls.ts), or a
 * call inside it came back `write_conflict` (the optimistic store doomed it), which the in-process engine also runs
 * again (optimistic-transaction.ts). Either way nothing of the run was kept.
 */
function lostCommit(error: unknown): boolean {
  return rolledBackLost(error) || (error as { code?: unknown } | null)?.code === 'write_conflict';
}

/** A rollback's known outcome: only the server's lost commit (session-calls.ts never answers a rollback write_conflict). */
function rolledBackLost(error: unknown): boolean {
  const e = error as { code?: unknown; reason?: unknown } | null;
  return e?.code === 'revision_conflict' && e.reason === SERVED_TXN_CONFLICT_REASON;
}
/** Rollback failures this client raised: never run again, whatever their code. */
const rollbackFailures = new WeakSet<object>();
/**
 * One attempt of a top-level transaction. `rerunOf` names the run it repeats, `begun` receives the server transaction it opened, and
 * `lost` is set when the callback failed and the server answered that attempt's rollback as a lost commit: the run kept nothing,
 * whatever the callback made of the doomed call's error (it may have wrapped it, or thrown something that is not an object), so
 * the call runs again as in process, where the store is asked whether the transaction was doomed (optimistic-transaction.ts).
 */
interface AttemptRun { rerunOf?: string; begun: { begun?: string }; lost: boolean }

async function runTransactionOnce<T>(engine: object, connection: ServedConnection, fn: (tx: BrainEngine) => Promise<T>,
  opts: TransactionOptions | undefined, parent?: string, parentHeld: HeldPageKeys | null = null,
  rerun?: AttemptRun): Promise<T> {
  // As PGLite and Postgres end it (postgres-engine/transaction-abort.ts): an AbortError, before anything begins.
  if (opts?.signal?.aborted) throw transactionAborted(opts.signal);
  // As PGLite and Postgres refuse it (page-state/transactions.ts `openNested`): a nested transaction opened through an
  // enclosing handle from inside a nested callback would be held by the server until that nested transaction ends, which
  // waits for this callback (a deadlock); routed to the innermost one instead, its keys would be recorded on this handle.
  if (parent !== undefined && insideNestedCallback(parent)) throw throughEnclosingError('Opening a nested transaction');
  const ref = String(await connection.txn('begin', { ...(parent ? { txn: parent } : {}), ...(opts?.readOnly ? { readOnly: true } : {}),
    ...(rerun?.rerunOf ? { rerunOf: rerun.rerunOf } : {}) }));
  if (rerun) rerun.begun.begun = ref;
  // A nested transaction's handle sends nothing once its callback has ended, and a continuation of a callback that threw
  // writes nothing into its parent (nested-callback.ts); a top-level transaction has no such scope.
  const scope: NestedScope | undefined = parent !== undefined ? { ended: false, rolledBack: false } : undefined;
  const tx = transactionHandle(engine, connection, ref, parentHeld, scope);
  let value: T;
  try { value = await (parent !== undefined ? runInNestedCallback(parent, () => fn(tx), ref, scope) : fn(tx)); }
  catch (error) {
    if (scope) scope.ended = scope.rolledBack = true;
    // A rollback the server could not finish leaves the outcome unknown, so the call ends with it (as in process, M13).
    // A lost commit is a known outcome (nothing was kept), so the callback's error stands and a doomed run runs again.
    try { await connection.txn('rollback', { txn: ref }); } catch (rollback) {
      if (!rolledBackLost(rollback)) { const failure = rollbackFailure(rollback, error); if (failure && typeof failure === 'object') rollbackFailures.add(failure); throw failure; }
      if (rerun) rerun.lost = true;
    }
    throw error;
  }
  // An abort while the callback ran rolls the transaction back, as Postgres does: nothing commits after a cancel. A rollback
  // the server could not finish rides on the abort as its cause (an AbortError is never run again).
  if (opts?.signal?.aborted) {
    if (scope) scope.ended = scope.rolledBack = true;
    let failure: unknown;
    try { await connection.txn('rollback', { txn: ref }); } catch (rollback) {
      if (!rolledBackLost(rollback)) failure = rollbackFailure(rollback, undefined);
    }
    throw transactionAborted(opts.signal, failure);
  }
  if (scope) scope.ended = true;
  // A savepoint the server could not release (a statement inside it failed, so it is aborted) rolled back: mark it before the
  // error reaches any caller, so a continuation of its callback writes nothing into the parent (as PGLite and Postgres refuse it).
  let committedAt: unknown;
  try { committedAt = await connection.txn('commit', { txn: ref }); } catch (error) { if (scope) scope.rolledBack = true; throw error; }
  // A committed transaction's own handle answers the position it committed at, also after it ended, as in process; the
  // server sends it with the commit reply (null when the brain keeps no commit log or nothing was written).
  if (missingOnRustOwner(connection.hello, 'lastCommitPosition') === null) {
    Object.defineProperty(tx, 'lastCommitPosition', { value: async () => committedAt ?? null, writable: true, configurable: true, enumerable: false });
  }
  // A released savepoint's keys stay held by its parent; a rolled-back one's do not (page-state/guards.ts).
  if (parentHeld) for (const key of (tx as unknown as { _heldPageKeys: HeldPageKeys })._heldPageKeys.keys) parentHeld.keys.add(key);
  return value;
}

/**
 * Connects `engine` to its brain server and installs the forwarded members. Returns what undoes it (disconnect).
 */
export async function connectServedEngine(engine: object, target: ServedTarget): Promise<() => void> {
  const connection = await connectServed(target.url, { ...(target.token ? { token: target.token } : {}), ...(target.ca ? { ca: target.ca } : {}) });
  const undo = installOwnerClient(engine, connection);
  const record = engine as EngineRecord;
  const capabilities = record.capabilities as Set<string> | undefined;
  capabilities?.add('served');
  connection.txProxy = ref => transactionHandle(engine, connection, ref);
  const refusals: string[] = [];
  registerServedBrain(engine, brainProxy(connection, undefined));
  registerServedConnection(engine, connection);
  // A member the server's engine lacks refuses as the Rust engine in process does, its known stop included.
  for (const member of Object.keys(RECEIPT_STOP_OWNERS)) {
    const missing = missingOnRustOwner(connection.hello, member);
    if (missing === null) continue;
    Object.defineProperty(record, member, { value: () => Promise.reject(capabilityMissing(missing, member, 'none', RECEIPT_STOP_OWNERS[member])), writable: true, configurable: true, enumerable: false });
    refusals.push(member);
  }
  for (const member of STORE_RETURNING_MEMBERS) {
    if (missingOnRustOwner(connection.hello, member) !== null) continue;
    Object.defineProperty(record, member, { value: () => servedStore(connection, member, undefined), writable: true, configurable: true, enumerable: false });
  }
  if (connection.caps.has('txn')) {
    for (const member of ['transaction', 'transactionDirect'] as const) {
      Object.defineProperty(record, member, {
        value: (fn: (tx: BrainEngine) => Promise<unknown>, opts?: TransactionOptions) => runTransaction(engine, connection, fn, opts),
        writable: true, configurable: true, enumerable: false,
      });
    }
  }
  return () => {
    for (const member of ['transaction', 'transactionDirect', ...STORE_RETURNING_MEMBERS, ...refusals]) delete record[member];
    unregisterServedBrain(engine);
    unregisterServedConnection(engine);
    undo();
  };
}
