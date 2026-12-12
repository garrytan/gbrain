/**
 * Optimistic explicit transactions on the Rust engine (multi-user mode, rust-engine/multiuser-switch.ts; design
 * docs/designs/rust-engine/multi-user-server.md, interface I-1). Off, RustEngine._openTransaction never calls this.
 *
 * Each attempt opens its own transaction on its own one-thread executor (a single-flight wait blocks that thread, and
 * a shared thread would block the key holder's own calls), runs the callback on a transaction-bound clone, and commits.
 * There is no writer gate: transactions on different keys run at once. A commit the store refuses with
 * `write_conflict` (anything the transaction read changed after its snapshot, or the store doomed it on an earlier
 * conflict) keeps nothing, and the callback runs again from a fresh snapshot, at most OPTIMISTIC_TRANSACTION_RETRIES
 * more times; then the call ends `revision_conflict` with reason `transaction_contention`.
 *
 * Deadline: one absolute `deadlineAt` (the earlier of the call's own deadline, else now + GBRAIN_RUST_TXN_DEADLINE_MS,
 * and a deadline the options carry, `withTransactionDeadline`: the brain server's transaction time limit; else none),
 * never reset by a retry. Every key wait inside the attempt ends with it, and a statement's calls also take that
 * statement's own deadline. While the callback runs, a timer races it: when it fires first, the attempt is closed (its
 * scope ends, so a late call of the callback is refused and cannot commit), rolled back, and the call ends `timeout`
 * reason `transaction_deadline`. Once the callback has resolved the timer is disarmed before the commit is sent; the
 * store makes the last deadline check when the commit runs, and its answer is the result.
 *
 * Rollback only (`withRollbackOnly`, the one-snapshot read of served/remote-member-policy.ts): a read-only attempt that
 * runs its callback once and always rolls back, after the same signal checks; its answer or error is the call's.
 *
 * Signal: checked before the first attempt, after each attempt opens (a run again may have waited for keys), after the
 * callback resolves and after a lost commit. An abort seen at any of these rolls back and ends the call with an
 * `AbortError`, so a cancelled call never commits. An abort that lands while the commit itself runs keeps the commit.
 */
import type { TransactionOptions } from '../engine.ts';
import type { CommitPosition } from '../engine-members/commit-log.ts';
import { opError } from '../ops/contract.ts';
import { transactionAborted } from '../postgres-engine/transaction-abort.ts';
import type { RustEngine, RustTransactionScope } from '../rust-engine.ts';
import { callDeadline } from './owner-ipc/client.ts';
import { setDeadlineTimer } from './owner-ipc/timer.ts';
import { nativeCallDeadline, nativeDeadlineAt, noteNativeDeadlineInstalled } from './native-call-deadline.ts';
import { accessScopeHandle } from './access-self-check.ts';
import { denied } from './session-refusal.ts';
import { mapStoreError, storeErrorCode } from './store-errors.ts';
import { throwIfFailedAtEnd } from './failed-statement.ts';
import { rollbackFailure } from './rollback-failure.ts';
import { carryFoldersUnseeded, readView, type StoreBrain } from './store.ts';

/** What an optimistic engine keeps about its open attempts (`disconnect` ends them). */
export interface OptimisticTransactions {
  /** Each open attempt's scope and the promise that settles when it has fully ended. */
  readonly open: Map<RustTransactionScope, Promise<void>>;
}

interface Executor { Pool: new (threads: number) => { shutdown(waitMs: number): Promise<unknown> }; Brain: new (pool: unknown) => StoreBrain }

type Attempt<T> = { kind: 'done'; value: T } | { kind: 'conflict'; error: unknown };

/**
 * What a rerun of one transaction keeps from the runs before it: the keys they lost on (a rerun queues for them first:
 * the store's write-conflict keys, hex, and the page keys a single-flight wait-die refusal named, `pages`, keyed by
 * `<source>/<slug>`) and the first run's single-flight age (a rerun keeps its place, wait-die). In process the retry loop below keeps it;
 * a transaction over the wire is run again by its client from a fresh server transaction, so the brain server carries
 * it from the lost run to the client's rerun (served/session-calls.ts) in the transaction's options
 * (`withTransactionRerun`).
 */
export interface TransactionRerun {
  readonly keys: Set<string>;
  readonly pages: Map<string, { source_id: string; slug: string }>;
  readonly age: { value?: number };
}

export function newTransactionRerun(): TransactionRerun { return { keys: new Set(), pages: new Map(), age: {} }; }

/** The options key that carries a rerun's state; a symbol, so no caller sets it by accident or over the wire. */
const TRANSACTION_RERUN: unique symbol = Symbol('gbrain.transaction-rerun') as never;

/** `opts` plus the rerun state the optimistic transaction they open starts from and records its runs into. */
export function withTransactionRerun(opts: TransactionOptions | undefined, rerun: TransactionRerun): TransactionOptions {
  return { ...opts, [TRANSACTION_RERUN]: rerun } as TransactionOptions;
}

/** The options key that carries an absolute deadline (ms since the epoch) a server gives a transaction it runs for a client. */
const TRANSACTION_DEADLINE: unique symbol = Symbol('gbrain.transaction-deadline') as never;

/**
 * `opts` plus a deadline for the optimistic transaction they open: it ends `timeout` at the earlier of `deadlineAt` and
 * its call's own deadline, and so does every key wait inside it (the brain server's transaction time limit).
 */
export function withTransactionDeadline(opts: TransactionOptions | undefined, deadlineAt: number): TransactionOptions {
  return { ...opts, [TRANSACTION_DEADLINE]: deadlineAt } as TransactionOptions;
}

/** The options key that marks a read that always rolls back (`withRollbackOnly`). */
const ROLLBACK_ONLY: unique symbol = Symbol('gbrain.transaction-rollback-only') as never;

/**
 * `opts` for a read-only optimistic transaction that never commits (served/remote-member-policy.ts, M11): the callback runs
 * once and its attempt always rolls back. Its answer or error is the call's: a `write_conflict` (a read that met another
 * transaction's key lock) is never run again, the conflict probe and the rerun age are not read, and nothing commits.
 */
export function withRollbackOnly(opts: TransactionOptions | undefined): TransactionOptions {
  return { ...opts, readOnly: true, [ROLLBACK_ONLY]: true } as TransactionOptions;
}

/** True only for the internal rollback-only read; write-lease assertions do not apply to it. */
export function isRollbackOnly(opts: TransactionOptions | undefined): boolean {
  return (opts as { [ROLLBACK_ONLY]?: true } | undefined)?.[ROLLBACK_ONLY] === true;
}

/** The deadline `opts` carry (`withTransactionDeadline`), if any. */
function transactionDeadlineOf(opts: TransactionOptions | undefined): number | undefined {
  return (opts as { [TRANSACTION_DEADLINE]?: number } | undefined)?.[TRANSACTION_DEADLINE];
}

/**
 * Records the key a call inside a transaction lost on (`write_conflict`) into `rerun`, as a lost commit's key is
 * recorded below. True when `error` is a lost conflict: the caller's rerun then keeps its place in line.
 */
export function noteLostConflict(rerun: TransactionRerun, error: unknown): boolean {
  if (!isConflict(error)) return false;
  noteLostKey(rerun, error);
  return true;
}

/** Records the key a lost run names (a write-conflict key, or the page key of a single-flight refusal) into `rerun`. */
function noteLostKey(rerun: TransactionRerun, error: unknown): void {
  const lost = conflictHex(error);
  if (lost) rerun.keys.add(lost);
  const page = flightKey(error);
  if (page) rerun.pages.set(`${page.source_id}/${page.slug}`, page);
}

/** The rerun state `opts` carry (`withTransactionRerun`), or a fresh one. */
export function transactionRerunOf(opts: TransactionOptions | undefined): TransactionRerun {
  return (opts as { [TRANSACTION_RERUN]?: TransactionRerun } | undefined)?.[TRANSACTION_RERUN] ?? newTransactionRerun();
}

/** How many more times an optimistic transaction's callback runs after a lost commit (interface I-1). */
export const OPTIMISTIC_TRANSACTION_RETRIES = 8;

/**
 * `GBRAIN_RUST_TXN_DEADLINE_MS` (a multi-user sub-switch, read only on this path, which runs only in multi-user mode) as
 * a positive number of milliseconds: the deadline of an explicit transaction whose call has none of its own.
 */
export function rustTransactionDeadlineMs(env: Readonly<Record<string, string | undefined>> = process.env): number | undefined {
  const raw = env.GBRAIN_RUST_TXN_DEADLINE_MS;
  if (raw === undefined || raw.trim() === '') return undefined;
  const ms = Number(raw);
  return Number.isFinite(ms) && ms > 0 ? ms : undefined;
}

/**
 * Waits for a cleanup step (rollback, close, executor shutdown) and drops its failure: the attempt already has its
 * answer, and a cleanup that fails leaves nothing the caller could act on.
 */
async function settle(step: Promise<unknown>): Promise<void> {
  await step.catch(() => undefined); // silent-read-ok: cleanup of an ended attempt, not a read
}

/**
 * The failure of the rollback `endOptimisticTransactions` sent for an attempt it ended. The attempt's call ends with it
 * once its callback settles, whatever the callback did (rollback-failure.ts): its caller must not read it as rolled back.
 */
const forcedRollbackFailures = new WeakMap<RustTransactionScope, unknown>();

/** Rolls the attempt back for an abort; the rollback's failure, if any, rides on the abort as its cause (rollback-failure.ts). */
async function rollbackFailed(brain: StoreBrain): Promise<unknown> {
  try { await brain.rollbackTransaction(); } catch (rollback) { return rollbackFailure(rollback, undefined); }
  return undefined;
}

/**
 * An addon built before session-checked transactions reports the same engine_abi and ignores `scopeHandle`, so a session's
 * write would skip its in-transaction recheck. Once per loaded `beginTransaction`: a read-only begin with a handle no
 * session table issues is refused by an addon that checks it and begun by one that does not, whose session writes refuse.
 */
const checksScopeHandle = new WeakMap<object, boolean>();
async function requireScopedTransactions(addon: Executor, pool: unknown, root: StoreBrain, deadlineAt: number | undefined): Promise<void> {
  const begin = (addon.Brain as unknown as { prototype: { beginTransaction: object } }).prototype.beginTransaction;
  let checks = checksScopeHandle.get(begin);
  if (checks === undefined) {
    const probe = new addon.Brain(pool);
    try {
      // Optimistic and bounded by the attempt's deadline, as the attempt's own begin: the probe never waits on a writer past it.
      await probe.beginTransaction(root, true, { mode: 'optimistic', ...(deadlineAt !== undefined ? { deadlineAtMs: deadlineAt } : {}), scopeHandle: 'probe' });
      checks = false;
      await settle(probe.rollbackTransaction());
    } catch (error) {
      const mapped = mapStoreError(error, { member: 'transaction' });
      if (storeErrorCode(mapped) !== 'permission_denied') throw mapped;
      checks = true;
    } finally { await settle(probe.close()); }
    checksScopeHandle.set(begin, checks);
  }
  if (!checks) throw opError('engine_capability_missing', 'The Rust engine addon in use was built before session-checked writes, so a multi-user session cannot write through it; nothing was written.', 'Rebuild the addon from this gbrain\'s source (bun run rust:build), or unset GBRAIN_RUST_ENGINE_ADDON.', { reason: 'scoped_transaction' });
}

/** How long an attempt's executor waits for its last call when the attempt ends (milliseconds). */
const EXECUTOR_SHUTDOWN_WAIT_MS = 5_000;

/**
 * The absolute deadline of a transaction that starts now, or undefined for none: the caller's own deadline, else the
 * configured budget (`GBRAIN_RUST_TXN_DEADLINE_MS`), and then the earlier of that and the deadline the client sent with
 * the call the owner runs it for (native-call-deadline.ts), so a rerun's retry-key wait ends at it too. The client's
 * deadline only ever shortens the budget. Capped at the native binding's horizon (`nativeDeadlineAt`).
 */
export function transactionDeadlineAt(): number | undefined {
  const local = callDeadline().deadlineAt;
  const ms = local === undefined ? rustTransactionDeadlineMs() : undefined;
  const own = local ?? (ms === undefined ? undefined : Date.now() + ms);
  const sent = nativeCallDeadline();
  const deadlineAt = nativeDeadlineAt(own === undefined ? sent : sent === undefined ? own : Math.min(own, sent));
  if (sent !== undefined && deadlineAt !== undefined) noteNativeDeadlineInstalled();
  return deadlineAt;
}

function deadlineError(member: string): Error {
  return opError('timeout', `${member} ran past its transaction deadline, so nothing was committed (ids it took may be skipped).`,
    'Retry the call; if it keeps timing out, give it a longer deadline or retry when fewer writers use the same pages.',
    { reason: 'transaction_deadline', detail: `member=${member} written=nothing` }) as Error;
}

/** The full key (hex) a store `write_conflict` names, or null (a single-flight refusal names a page key instead). */
function conflictHex(error: unknown): string | null {
  return /write conflict on key ([0-9a-f]+)$/.exec(error instanceof Error ? error.message : '')?.[1] ?? null;
}

/**
 * The page key a single-flight wait-die refusal names (gbrain-store transactions.rs `single_flight_conflict`), or null.
 * A source id never holds a `/` (source-id.ts), so the first one ends it; the slug runs to the refusal's fixed tail.
 * The error or a cause under it (at most 5 deep) may carry it: a member can wrap the store's refusal.
 */
function flightKey(error: unknown): { source_id: string; slug: string } | null {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current != null; depth++) {
    const message = current instanceof Error ? current.message : '';
    const hit = /write conflict on single-flight key ([^/\s]+)\/(.+?): an older transaction holds it/.exec(message);
    if (hit) return { source_id: hit[1]!, slug: hit[2]! };
    current = (current as { cause?: unknown }).cause;
  }
  return null;
}

/** The key a store `write_conflict` names (hex), cut to a readable length, or null. */
function conflictKey(error: unknown): string | null {
  const message = error instanceof Error ? error.message : '';
  const hex = /write conflict on key ([0-9a-f]+)/.exec(message)?.[1];
  if (hex) return hex.slice(0, 64);
  const flight = /single-flight key (\S+?):/.exec(message)?.[1];
  return flight ?? null;
}

/**
 * Before a principal session's transaction gives up on contention, read-only or not: a key revoked (or an owner changed)
 * during the last run is a refusal, not contention, so the caller gets `permission_denied` and not a retryable
 * `revision_conflict`. The check only reads. Only a call with no session handle skips it.
 */
export async function refuseIfSessionLost(engine: RustEngine, handle: string | undefined, deadlineAt?: number): Promise<void> {
  if (handle === undefined) return;
  if (deadlineAt !== undefined && deadlineAt <= Date.now()) throw deadlineError('transaction');
  // The store's open and the read are both bounded by what is left of the transaction's time, and past it the
  // transaction's own deadline error. The read view, so the check never queues behind writes. The store's answer is taken
  // out of the race so only a real deadline is the timer's.
  const checked = (async (): Promise<{ error: unknown } | null> => {
    const store = await engine.storeFor('transaction');
    const brain = readView(store) as unknown as { checkScope(handle: string): Promise<unknown> };
    return brain.checkScope(handle).then(() => null, (error: unknown) => ({ error }));
  })();
  const failed = await raceDeadline(checked, deadlineAt, () => undefined);
  if (failed === null) return;
  const mapped = mapStoreError(failed.error, { member: 'transaction' });
  if (storeErrorCode(mapped) === 'permission_denied') throw denied('reason=transaction');
  throw mapped;
}

function contentionExhausted(attempts: number, last: unknown): Error {
  const key = conflictKey(last);
  return opError('revision_conflict',
    `The transaction lost to concurrent writers ${attempts} times in a row, so nothing it wrote was kept.`,
    'Retry the call later; if it keeps failing, fewer writers on the same pages or settings at once will let it through.',
    { reason: 'transaction_contention', detail: `member=transaction attempts=${attempts} written=nothing${key ? ` last_conflict_key=${key}` : ''}`, retryable: true }) as Error;
}

/** True for a store failure (the disk or the records), mapped or not: never run again. */
function isStoreFailure(error: unknown): boolean {
  const code = storeErrorCode(error);
  return code === 'store_io' || code === 'store_corrupt' || code === 'rust_store_unreadable';
}

/** True when `error` (thrown out of the callback or the commit) is a lost conflict. */
function isConflict(error: unknown): boolean {
  return storeErrorCode(error) === 'write_conflict';
}

/** Runs `work` against `deadlineAt`: past it, `onTimeout` runs and the promise rejects with `deadlineError`. */
function raceDeadline<T>(work: Promise<T>, deadlineAt: number | undefined, onTimeout: () => void): Promise<T> {
  if (deadlineAt === undefined) return work;
  // A deadline already passed is the deadline error at once: no timer to lose a race to a read that settled already.
  if (deadlineAt <= Date.now()) {
    work.catch(() => undefined); // silent-read-ok: the deadline error is the answer; a late failure of the work is not
    onTimeout();
    return Promise.reject(deadlineError('transaction'));
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    // setDeadlineTimer, not setTimeout: a deadline more than 2^31 - 1 ms away must not fire at once (owner-ipc/timer.ts).
    const timer = setDeadlineTimer(() => {
      if (settled) return;
      settled = true;
      onTimeout();
      reject(deadlineError('transaction'));
    }, Math.max(0, deadlineAt - Date.now()));
    work.then(
      (value) => { if (settled) return; settled = true; timer.clear(); resolve(value); },
      (error) => { if (settled) return; settled = true; timer.clear(); reject(error); },
    );
  });
}

/** The engine's re-entry context as this file uses it: the transactions the current async context runs inside, innermost first. */
export interface TransactionScopes {
  getStore(): readonly RustTransactionScope[] | undefined;
  run<R>(scopes: RustTransactionScope[], fn: () => R): R;
}

/**
 * `engine.transaction(fn)` in multi-user mode. `run` is the callback wrapper RustEngine passes (it binds the clone);
 * `context` is the engine's re-entry context.
 */
export async function runOptimisticTransaction<T>(
  engine: RustEngine,
  state: OptimisticTransactions,
  context: TransactionScopes,
  opts: TransactionOptions | undefined,
  run: (scope: RustTransactionScope) => Promise<T>,
): Promise<T> {
  const signal = opts?.signal;
  if (signal?.aborted) throw transactionAborted(signal);
  const own = transactionDeadlineAt();
  const given = transactionDeadlineOf(opts);
  const deadlineAt = own === undefined ? given : given === undefined ? own : Math.min(own, given);
  // The keys earlier runs lost on (a rerun queues for them first, as a retried Store::write does) and the first run's
  // single-flight age (a rerun keeps it, so it becomes the oldest and gets through, wait-die); carried in from a lost
  // run over the wire when the brain server runs a client's rerun.
  const rerunState = transactionRerunOf(opts);
  const { keys: retryKeys, pages: retryPages, age } = rerunState;
  for (let attempt = 1; ; attempt++) {
    if (deadlineAt !== undefined && Date.now() >= deadlineAt) throw deadlineError('transaction');
    const pages = [...retryPages.keys()].sort().map(key => retryPages.get(key)!);
    const outcome = await runAttempt(engine, state, context, opts, deadlineAt, { keys: [...retryKeys].sort(), pages, age }, run);
    if (outcome.kind === 'done') return outcome.value;
    noteLostKey(rerunState, outcome.error);
    if (attempt > OPTIMISTIC_TRANSACTION_RETRIES) {
      await refuseIfSessionLost(engine, accessScopeHandle(), deadlineAt);
      throw contentionExhausted(attempt, outcome.error);
    }
    if (signal?.aborted) throw transactionAborted(signal);
  }
}

async function runAttempt<T>(
  engine: RustEngine,
  state: OptimisticTransactions,
  context: TransactionScopes,
  opts: TransactionOptions | undefined,
  deadlineAt: number | undefined,
  rerun: { keys: string[]; pages: Array<{ source_id: string; slug: string }>; age: { value?: number } },
  run: (scope: RustTransactionScope) => Promise<T>,
): Promise<Attempt<T>> {
  const signal = opts?.signal;
  const only = isRollbackOnly(opts);
  const rootBrain = (await engine.storeFor('transaction')).brain;
  const scopeHandle = opts?.readOnly === true ? undefined : accessScopeHandle();
  const { Pool, Brain } = engine.addon as unknown as Executor;
  const pool = new Pool(1);
  // The attempt's handle reads as the root does: a shadow store's mark (store.ts markFoldersUnseeded) rides along.
  const brain = carryFoldersUnseeded(rootBrain, new Brain(pool));
  const scope: RustTransactionScope = { root: engine, brain, live: true, ended: false, pendingChildren: 0, settings: new Map() };
  let finished!: () => void;
  state.open.set(scope, new Promise<void>((resolve) => { finished = resolve; }));
  try {
    try {
      if (scopeHandle !== undefined) await requireScopedTransactions(engine.addon as unknown as Executor, pool, rootBrain, deadlineAt);
      await brain.beginTransaction(rootBrain, opts?.readOnly === true, {
        mode: 'optimistic', ...(deadlineAt !== undefined ? { deadlineAtMs: deadlineAt } : {}),
        ...(rerun.keys.length ? { retryKeys: rerun.keys } : {}),
        // The page keys an earlier run was refused on (wait-die): the store queues for them first, bounded by the
        // deadline, else by its own limit (gbrain-store RETRY_PAGE_KEY_WAIT), and holds them until the attempt ends.
        ...(rerun.pages.length ? { retryPageKeys: rerun.pages.map(page => ({ sourceId: page.source_id, slug: page.slug })) } : {}),
        ...(rerun.age.value !== undefined ? { age: rerun.age.value } : {}),
        // A principal session's write transaction re-reads the session's token, member and owner records inside itself:
        // a change since the gate refuses it `permission_denied` here, or its commit as a conflict (the rerun refuses).
        ...(scopeHandle !== undefined ? { scopeHandle } : {}),
      });
      if (!only) rerun.age.value ??= await brain.transactionAge() as number;
    } catch (error) {
      // A begin that meets another run's key lock (the session recheck reads the token and owner rows) is a lost race like
      // any other: the loop runs it again, queued for that key.
      if (isConflict(error)) return { kind: 'conflict', error };
      const mapped = mapStoreError(error, { member: 'transaction' });
      // A session's refused begin is the session's own refusal, as every other one it gives (principal-session.ts).
      if (scopeHandle !== undefined && storeErrorCode(mapped) === 'permission_denied') throw denied('reason=transaction');
      throw mapped;
    }
    // An abort that landed while this attempt waited (a run again queues for the keys it lost on) ends it before the
    // callback runs: a cancelled call never runs its callback again, and never commits.
    if (signal?.aborted) {
      throw transactionAborted(signal, await rollbackFailed(brain));
    }
    let value: T;
    try {
      const work = context.run([scope, ...(context.getStore() ?? [])], () => run(scope));
      // A callback still running after the deadline closed its attempt fails on its own; nothing waits for it.
      work.catch(() => undefined); // silent-read-ok: the caller gets this attempt's answer from the race below
      value = await raceDeadline(work, deadlineAt, () => { scope.live = false; scope.ended = true; });
      // As the single-writer path (rust-engine.ts _openGatedTransaction): a savepoint that failed and could not be rolled
      // back on its own, or a nested transaction still running, would commit with the rest, so the attempt rolls back.
      if (scope.savepointRollbackFailed !== undefined) {
        throw opError('internal_error', 'A nested transaction failed and its writes could not be rolled back on their own, so the whole transaction was rolled back; nothing was written.',
          'Let every nested transaction(fn) finish before its parent ends, then retry.', { reason: 'savepoint_rollback_failed', detail: 'member=transaction' });
      }
      if (scope.pendingChildren > 0) {
        scope.ended = true;
        throw opError('internal_error', 'The transaction returned while a nested transaction inside it was still running, so the whole transaction was rolled back; nothing was written.',
          'Wait for every nested transaction(fn) to finish (Promise.allSettled, not Promise.all) before the transaction returns, then retry.',
          { reason: 'transaction_child_pending', detail: `member=transaction pending=${scope.pendingChildren}` });
      }
      // A statement refused and caught aborts the transaction (failed-statement.ts): it rolls back, with that error.
      throwIfFailedAtEnd(scope);
    } catch (error) {
      scope.live = false;
      // A forced disconnect already rolled this attempt back (and closed its handle); its failure, if any, ends the call.
      if (forcedRollbackFailures.has(scope)) throw rollbackFailure(forcedRollbackFailures.get(scope), error);
      // A store failure is never a conflict to run again, even when the transaction was doomed before it.
      // A rollback-only read is never run again: its conflict is its answer.
      const conflicted = !only && (isConflict(error) || (!scope.ended && !isStoreFailure(error)
        // silent-read-ok: a failed probe means "not known to be a conflict"; the callback's own error is rethrown
        && await (brain.transactionConflicted() as Promise<boolean>).catch(() => false)));
      // A rollback that fails (its ids could not be written forward) ends the call with that failure, whatever ended the run.
      try { await brain.rollbackTransaction(); } catch (rollback) { throw rollbackFailure(rollback, error); }
      if (conflicted) return { kind: 'conflict', error };
      throw error;
    }
    scope.live = false;
    if (scope.ended) {
      const closed = mapStoreError({ code: 'store_closed' }, { member: 'transaction' });
      throw forcedRollbackFailures.has(scope) ? rollbackFailure(forcedRollbackFailures.get(scope), closed) : closed;
    }
    // An abort while the callback ran rolls the attempt back, as Postgres does: nothing commits after a cancel.
    if (signal?.aborted) {
      throw transactionAborted(signal, await rollbackFailed(brain));
    }
    if (only) {
      try { await brain.rollbackTransaction(); } catch (rollback) { throw mapStoreError(rollback, { member: 'transaction' }); }
      return { kind: 'done', value };
    }
    try {
      // The position it committed at, kept on its scope (`lastCommitPosition` on the transaction's engine).
      scope.committedAt = await brain.commitTransaction() as CommitPosition;
    } catch (error) {
      // A rollback that fails ends the call with that failure, the commit's refusal as its cause, and is never run again
      // (rollback-failure.ts). After a refused commit the store has usually ended the transaction: the rollback is a no-op.
      try { await brain.rollbackTransaction(); } catch (rollback) { throw rollbackFailure(rollback, error); }
      if (isConflict(error)) return { kind: 'conflict', error };
      throw mapStoreError(error, { member: 'transaction' });
    }
    return { kind: 'done', value };
  } finally {
    scope.live = false;
    // The settings end with the transaction, as SET LOCAL does.
    scope.settings.clear();
    await settle(brain.clearWriteTrust());
    await settle(brain.close());
    await settle(pool.shutdown(EXECUTOR_SHUTDOWN_WAIT_MS));
    state.open.delete(scope);
    finished();
  }
}

/**
 * `disconnect`: waits up to `waitMs` for open attempts, then ends the rest (their later calls reject `engine_closed`)
 * and drops them from `state.open`.
 */
export async function endOptimisticTransactions(state: OptimisticTransactions, waitMs: number): Promise<void> {
  if (state.open.size === 0) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), waitMs); });
  const outcome = await Promise.race([Promise.all([...state.open.values()]).then(() => 'done' as const), waited]);
  clearTimeout(timer);
  if (outcome === 'done') return;
  // Every attempt is ended and every rollback sent before any is awaited: an attempt waiting for a key another
  // holds runs its rollback only after the holder's rollback gives the key back.
  const scopes = [...state.open.keys()];
  // An ended attempt leaves the open list now, even if its callback never settles: a later connect starts with none,
  // and its disconnect does not wait for an attempt of the store that closed.
  for (const scope of scopes) { scope.ended = true; scope.live = false; state.open.delete(scope); }
  // A rollback that fails is kept for the attempt's call, which ends with it (`forcedRollbackFailures`).
  await Promise.all(scopes.map((scope) => scope.brain.rollbackTransaction().catch((rollback: unknown) => { forcedRollbackFailures.set(scope, rollback); })));
  await Promise.all(scopes.map((scope) => settle(scope.brain.close())));
}

/**
 * A store handle whose calls run under the caller's deadline (multi-user mode; `brain` itself when there is none): the
 * earlier of this process's own (`callDeadline`) and the `deadline_at` a client sent with the call the owner runs
 * (native-call-deadline.ts), capped at the native binding's horizon (`nativeDeadlineAt`).
 */
export function brainWithCallDeadline(brain: StoreBrain): StoreBrain {
  const own = callDeadline().deadlineAt;
  const sent = nativeCallDeadline();
  const deadlineAt = nativeDeadlineAt(own === undefined ? sent : sent === undefined ? own : Math.min(own, sent));
  if (deadlineAt === undefined || typeof brain.withDeadline !== 'function') return brain;
  if (sent !== undefined) noteNativeDeadlineInstalled();
  return carryFoldersUnseeded(brain, brain.withDeadline(deadlineAt) as StoreBrain);
}
