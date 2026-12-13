/**
 * The optional Rust engine shell (docs/designs/RUST_ENGINE.md, plan PR 8).
 *
 * `openRustEngine` is the one seam: `constructEngine` calls it after the addon loader has loaded and verified the
 * native addon, and gets back the engine. It has every BrainEngine member; its `kind` is `'rust'`, which
 * `BrainEngine.kind` admits. Selecting the engine, loading the addon and refusing a missing or mismatched addon live in
 * the loader, not here. The members the store answers exactly are served from it (rust-engine/store-members/). Every
 * other BrainEngine member rejects with a typed `engine_capability_missing` naming the capability it needs
 * (rust-engine/members.ts), before any work. The engine reports a capability only when it serves every member of it
 * (rust-engine/store-capabilities.ts).
 *
 * One process owns a Rust brain at a time (rust-engine/owner-ipc/). `connect` takes the brain's owner lock, opens the
 * brain store (rust-engine/store.ts) and serves this engine on the owner socket, or, when another process holds the
 * lock, makes this engine a client of that owner: its data members then run on the owner, and the members that need a
 * transaction refuse (owner-ipc/routes.ts). A client never opens the store. When the owner goes away, the calls it
 * had not answered end with `owner_unavailable` (`outcome_unknown`, never sent again), and the next call runs the
 * election again: this process becomes the owner or a client of the new one, and the call runs there.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BrainEngine, TransactionOptions } from './engine.ts';
import type { Capability, EngineCapabilities } from './engine-capabilities.ts';
import type { EngineConfig } from './types.ts';
import type { GBrainConfig } from './config.ts';
import { capabilityMissing } from './rust-engine/errors.ts';
import { opError } from './ops/contract.ts';
import { transactionAborted } from './postgres-engine/transaction-abort.ts';
import { RUST_ENGINE_MEMBERS } from './rust-engine/members.ts';
import { markFoldersUnseeded, openRustStore, readView, seedEmbeddingIdentity, storedSeedIdAt, type RustStore, type StoreBrain } from './rust-engine/store.ts';
import { withManagedPersistencePaused as withManagedPersistencePausedOver, type ManagedPauseOutcome } from './engine-sql/eval-harness-reads.ts';
import { isReadMember, SELF_ADMITTED_MEMBERS as SELF_ADMITTED } from './rust-engine/member-access.ts';
import { isAbortedTransaction, mapStoreError, storeErrorCode } from './rust-engine/store-errors.ts';
import { orderedStore, runServedCall } from './rust-engine/clone-calls.ts';
import { failedByStatement, refusedOnceFailed, throwIfFailedAtEnd } from './rust-engine/failed-statement.ts';
import { rollbackFailure } from './rust-engine/rollback-failure.ts';
import { STORE_MEMBERS } from './rust-engine/store-members/index.ts';
import { withSeededStore } from './rust-engine/seeded-store.ts';
import { brainForSwapRun } from './rust-engine/swap-run.ts';
import { brainWithCallDeadline, endOptimisticTransactions, runOptimisticTransaction, type OptimisticTransactions, type TransactionScopes } from './rust-engine/optimistic-transaction.ts';
import { servedCapabilities, storeCapabilities } from './rust-engine/store-capabilities.ts';
import { ownerStoreMultiuserOf, rustMultiuserFromEnv, rustMultiuserOfOwner, rustMultiuserSubSwitch } from './rust-engine/multiuser-switch.ts';
import { refuseUnfencedLeaseCall } from './rust-engine/fence-dispatch.ts';
import { existingHostIdFor, hostIdFor } from './persistence/identity.ts';
import { noteRustEngine } from './persistence/managed-operations.ts';
import { RECEIPT_STOP_OWNERS } from './rust-engine/receipt-stops.ts';
import { QUESTION_STOP_OWNERS } from './rust-engine/question-stops.ts';
import { electOwner, type OwnerRole } from './rust-engine/owner-ipc/election.ts';
import { callEndCheck, installOwnerClient, untilCallEnds } from './rust-engine/owner-ipc/client.ts';
import { ownerMemberOnlyReads } from './rust-engine/owner-ipc/routes.ts';
import { snapshotArrayArgs } from './rust-engine/call-snapshot.ts';
import { ownerWholeOperations } from './rust-engine/owner-ipc/owner-ops.ts';
import type { OwnerEngineServer, OwnerServerStats } from './rust-engine/owner-ipc/server.ts';
import { ownerRunOperations } from './rust-engine/owner-ipc/forwarded-names.ts';
import { withAccessStore } from './rust-engine/access-self-check.ts';
import { provenUnderMultiuser } from './rust-engine/lock-skip-guarantees.ts';
import { servedServerOptionsFor } from './rust-engine/served/serve-listen.ts';
import type { ServedServerOptions } from './rust-engine/served/session.ts';
import { connectServedEngine, type ServedTarget } from './rust-engine/served/engine.ts';
import { STORE_RETURNING_MEMBERS } from './rust-engine/served/store-returning.ts';
import type { CommitLogPage, CommitPosition, EntityFactCommitPosition } from './engine-members/commit-log.ts';
import * as commitLog from './rust-engine/store-members/commit-log.ts';

/**
 * The empty async context: no request, job, deadline, signal or caller mark. The engine runs its election, and the
 * owner server and store open that follow it, inside it, so the owner never runs with the authority, deadline or
 * signal of the caller whose call happened to start the election, wherever this module was first loaded.
 *
 * A context is only reachable from inside itself, so the empty one is taken where no caller's context reaches: a
 * MessagePort listener, which Bun runs at the root of the async context. A private probe store checks that on every
 * take: when the listener sees the probe (a runtime that carries the context into it), the take refuses rather than
 * hand back the caller's context.
 *
 * Runtime assumption: this relies on Bun (checked on 1.4.4) running MessagePort listeners with no caller context. A
 * runtime or Bun release that carries the context into the listener makes every take refuse, so every connect() of a
 * Rust brain fails closed with this refusal until the runtime changes; nothing runs in a caller's context.
 * test/rust-engine-owner-context.test.ts pins both the assumption and the refusal.
 */
const contextProbe = new AsyncLocalStorage<true>();
let emptyContextTaken: Promise<<R>(fn: () => R) => R> | undefined;

/** The empty async context's runner (see above), taken once. */
export function emptyAsyncContext(): Promise<<R>(fn: () => R) => R> {
  if (emptyContextTaken) return emptyContextTaken;
  const taking = contextProbe.run(true, () => new Promise<<R>(fn: () => R) => R>((resolve, reject) => {
    const channel = new MessageChannel();
    channel.port1.onmessage = () => {
      channel.port1.close();
      channel.port2.close();
      if (contextProbe.getStore() !== undefined) {
        reject(new Error('The Rust engine could not take an empty async context: this runtime carries the caller\'s context into a MessagePort listener.'));
        return;
      }
      resolve(AsyncLocalStorage.snapshot());
    };
    channel.port2.postMessage(null);
  }));
  // A refusal is not kept: the next take tries again. The memo is cleared after the take settles, never inside the
  // listener, which a runtime may call before this function has stored the take.
  emptyContextTaken = taking;
  taking.catch(() => { if (emptyContextTaken === taking) emptyContextTaken = undefined; });
  return taking;
}

/** The loaded, verified addon exports. Opaque to the shell: the typed methods later PRs add call into it. */
export type RustEngineAddonHandle = object;

export interface OpenRustEngineOptions {
  /** The addon exports, already loaded and checked (target, ABI, build) by the loader. */
  addon: RustEngineAddonHandle;
  /** Absolute path of the brain's store directory (the config's database_path). */
  databasePath: string;
  /** How long `connect` waits to become the owner or reach it (owner-ipc/election.ts); tests shorten it. */
  ownerWaitMs?: number;
  /**
   * Test seam (groundwork G1): open the store so it promises no `serialized_transactions`; the engine then withholds the
   * capability and every lock skip refuses `engine_capability_missing`. Nothing in production sets it.
   */
  withholdSerializedTransactions?: boolean;
  /** Multi-user Rust: the brain server this engine is a client of; it then never opens a store (rust-engine/served/). */
  served?: ServedTarget;
  /** Multi-user Rust, as an owner: protocol v3 options merged over the defaults (tests inject the bearer check). */
  servedOptions?: Partial<ServedServerOptions>;
  /**
   * False: the store must already be there (the CLI's connect to an existing brain). Owner election makes no folder,
   * the store is checked again under the owner lock, and the store's own open creates nothing; a missing store is refused
   * with `brain_missing`. Unset or true creates a missing store, as an embedded open or a seed does.
   */
  createStore?: boolean;
  /**
   * The store is a shadow's: seeded from a primary, it holds none of the primary's folder rules, pending coverage or grants
   * (the seed copies none of them). The store's brain handles then carry `foldersUnseeded`, which makes the page reads that
   * judge a caller by folder rules or a private-readable grant refuse (`folder_rules_unseeded`, `private_grant`,
   * `suppress_flagged_unseeded`; store-members/private-provenance.ts `storeFoldersUnseeded`). Every shadow open sets it; a
   * served or multi-user brain leaves it unset and judges those callers from its own rules. `seeded` and `foldersUnseeded`
   * are one flag: either sets both the brain mark and the seeded-store scope below.
   */
  foldersUnseeded?: boolean;
  /**
   * True: the store is a shadow seed's copy of a primary brain, which lacks the tables the seed leaves behind
   * (rust/docs/store/seed.md), so the members that would read them refuse by name (rust-engine/seeded-store.ts). The
   * shadow child and the shadow replay set it. Unset for a store that holds its brain.
   */
  seeded?: boolean;
  /**
   * Runs before EVERY election this engine starts: the first `connect` and each takeover after the owner went away. It
   * returns the release the engine calls once that election and the store open it led to have ended. A throw refuses the
   * open: nothing is elected, created or opened, and the call that started the election fails with that error. The shadow
   * child uses it to keep its opens inside the store admission lock (shadow/store-admission.ts).
   */
  admit?: () => Promise<() => void>;
  /**
   * Runs once an election has decided this engine's role, while `admit`'s release is still held. As the owner it is handed the open
   * store; as a client of another process's owner it is handed `null`, since the store is that process's and this engine cannot
   * read it. A throw refuses the open the same way a refused `admit` does: an owner's store is closed, a client's connection is
   * dropped, and the engine is left with no store and no owner. The shadow child uses it to hold a store to the seed its `seed.json`
   * names, and to refuse an owner it cannot verify (shadow/store-admission.ts `storeGuard`).
   */
  verifyStore?: (store: Pick<RustStore, 'storedSeedId'> | null) => Promise<void>;
}

/**
 * One open transaction (store-members/transactions.ts). `live` is true while its callback runs; `ended` once the
 * disconnect rolled it back, so a later call on its engine rejects `engine_closed`.
 */
export interface RustTransactionScope {
  /** Raw saved-row readback is allowed only in an explicitly opened write transaction. */
  writeTransaction?: boolean;
  readonly root: RustEngine;
  readonly brain: StoreBrain;
  live: boolean;
  ended: boolean;
  /**
   * Set when a savepoint inside the transaction failed and could not be rolled back, or could not be released
   * (store-members/transactions.ts):
   * the transaction then rolls back instead of committing, so the failed savepoint's writes are never kept.
   */
  savepointRollbackFailed?: unknown;
  /**
   * Nested transactions opened in it and not yet finished, waiting for their turn included
   * (store-members/transactions.ts). The transaction never commits while one is pending: it rolls back instead.
   */
  pendingChildren: number;
  /** The attribution and source-scope settings applied in it (store-members/transactions.ts); trust ones live in the store. */
  readonly settings: Map<string, string>;
  /** The position its commit got (`lastCommitPosition` on its engine), set once it committed. */
  committedAt?: CommitPosition;
  /** Settles once every settings call made on it so far has (store-members/transactions.ts), so they take effect in order. */
  settingsTail?: Promise<unknown>;
  /** A statement refused in TypeScript that aborted the transaction at savepoint `depth` (rust-engine/failed-statement.ts). */
  failure?: { depth: number; error: unknown };
  /** The depth of the innermost open savepoint: 0 at the transaction's own level (rust-engine/failed-statement.ts). */
  savepointDepth?: number;
}

/** An open transaction as the writer gate holds it (RustEngine `_writer`). */
interface OpenWriter {
  scope: RustTransactionScope;
  /** The number `transaction()` was called as (`RustEngine._transactionsCalled`), counted before its first await. */
  called: number;
  done: Promise<void>;
  release: () => void;
  forceEnd: (error: unknown) => void;
}

/** `promise`'s value, or `'timeout'` when it has not settled within `ms`. */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | 'timeout'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((resolve) => { timer = setTimeout(() => resolve('timeout'), ms); });
  try { return await Promise.race([promise, timeout]); } finally { clearTimeout(timer); }
}

/**
 * One admitted root write. It is counted in its engine's `_writesInFlight` while `counted`, and `live` until its served
 * call settles. A transaction an adapter opens from inside its own live write (retryJob, a delegated admitJob) takes
 * that write's count off while the transaction waits and runs, then counts it again: otherwise the transaction would
 * wait for its own write, and two such adapters would wait for each other. `loans` counts the transactions borrowing
 * the count now: sibling transactions the same write opens share one loan, and the count comes back only when the last
 * of them settles.
 */
interface AdmittedWrite { readonly engine: RustEngine; live: boolean; counted: boolean; loans: number }

/**
 * What the current async context runs inside: the transactions whose callback it runs in (innermost first), and the
 * admitted root writes whose served call it runs in.
 */
interface EngineContext { readonly transactions: readonly RustTransactionScope[]; readonly writes: readonly AdmittedWrite[] }
const engineContext = new AsyncLocalStorage<EngineContext>();
/** `engineContext` as the optimistic transaction path (multi-user mode, optimistic-transaction.ts) sees it: the transactions only. */
const transactionScopes: TransactionScopes = {
  getStore: () => engineContext.getStore()?.transactions,
  run: (transactions, fn) => engineContext.run({ transactions, writes: engineContext.getStore()?.writes ?? [] }, fn),
};
/**
 * The number a root `transaction()` call was counted as, from the served call before its first await to where its
 * writer opens (`_openTransaction`); the transaction's callback runs outside it.
 */
const transactionCallNumber = new AsyncLocalStorage<number>();
/** How long `disconnect` waits for an open transaction to finish before it rolls it back (milliseconds). */
const TRANSACTION_SHUTDOWN_WAIT_MS = 5_000;

function transactionCancelledWhileWaiting(): Error {
  return opError('cancelled', 'The transaction was cancelled while it waited for the open transaction to finish; nothing was written.',
    'Retry the transaction, or give it a signal that allows a longer wait.', { detail: 'member=transaction' });
}
/** Threads of the transaction executor: one, so the calls of the transaction that holds the writer never wait for the pool. */
const TRANSACTION_POOL_THREADS = 1;
/** Builds the Rust engine around an addon the loader has already verified. Nothing is opened or written yet. */
/** Throws the `brain_missing` refusal when the Rust store at `databasePath` is not there (src/commands/doctor/missing-brain.ts). */
async function refuseMissingStore(databasePath: string): Promise<void> {
  const { rustStoreGuard } = await import('../commands/doctor/missing-brain.ts');
  const { configPath } = await import('./config.ts');
  const verdict = rustStoreGuard(databasePath, configPath(), 'serve', false);
  if (typeof verdict !== 'string') throw verdict;
}
/** Capabilities withheld with `serialized_transactions`: every write-journal transaction asserts it (declarePersistence). */
const NEEDS_SERIALIZED_TRANSACTIONS: readonly Capability[] = ['persistence_journal', 'managed_persistence'];

export function openRustEngine(opts: OpenRustEngineOptions): RustEngine {
  return new RustEngine(opts);
}

// The class implements the lifecycle members; the members it does not implement yet are installed on its prototype
// below from RUST_ENGINE_MEMBERS, so the interface half of this merge is honest about the full BrainEngine surface.
export interface RustEngine extends Omit<BrainEngine, 'kind'> {}
export class RustEngine implements BrainEngine {
  readonly kind = 'rust' as const;
  /**
   * The capabilities whose every member the store serves (rust-engine/store-capabilities.ts), plus the guarantees this
   * engine's open store promised (`serialized_transactions`, applyStoreGuarantees) and `multi_writer` while its store runs
   * in multi-user mode. A client reports its owner's set.
   */
  readonly capabilities: EngineCapabilities = servedCapabilities();
  /** The open optimistic transactions (multi-user mode only). */
  readonly _optimistic: OptimisticTransactions = { open: new Map() };

  readonly addon: RustEngineAddonHandle;
  readonly databasePath: string;
  private _savedConfig: EngineConfig | null = null;
  private _connected = false;
  private _store: RustStore | null = null;
  /** The election in progress (the first connect, or a takeover after the owner went away). */
  private _opening: Promise<void> | null = null;
  /**
   * Settles as soon as the store open under the owner lock ends. A served member waits on this, never on `_opening`:
   * giving up the role drains the running members, so a member waiting on the whole election would wait for itself.
   */
  private _storeReady: Promise<void> | null = null;
  /** True from the moment this process holds the owner lock until its socket serves: the store opens in that time. */
  private _claiming = false;
  /** Bumped by every `disconnect`, so an election that started before it knows it was abandoned. */
  private _generation = 0;
  /** Above zero while a `disconnect` runs: no election may start then, so none can outlive the disconnect. */
  private _disconnecting = 0;
  private readonly _beforeDisconnect = new Set<() => Promise<void>>();
  /** True from the first synchronous step of `disconnect()`, which also captures the stop hooks: no work that needs a hook may start after it. */
  get disconnecting(): boolean { return this._disconnecting > 0; }
  private readonly _ownerWaitMs: number | undefined;
  private readonly _served: ServedTarget | undefined;
  private readonly _servedOptions: Partial<ServedServerOptions> | undefined;
  private readonly _openAdmission: (() => Promise<() => void>) | undefined;
  private readonly _verifyStore: ((store: Pick<RustStore, 'storedSeedId'> | null) => Promise<void>) | undefined;
  private _owner: OwnerRole | null = null;
  private _leaveOwner: (() => void) | null = null;
  /** Set on a transaction-bound clone (store-members/transactions.ts); null on the engine itself. */
  _txScope: RustTransactionScope | null = null;
  /** Transaction setting names set on this engine's connection so far (store-members/transactions.ts). */
  readonly _seenSettings = new Set<string>();
  /**
   * The open transaction, if any: the writer gate. `done` settles when it ends. `release` frees the gate; it is
   * idempotent, so a forced shutdown and the transaction's own end can both call it. `forceEnd` rejects the pending
   * `transaction()` call when a forced shutdown rolled it back, even when its callback never returns.
   */
  private _writer: OpenWriter | null = null;
  /** Settles when the next transaction takes the writer; made on demand by `_nextWriter`. */
  private _writerOpened: { promise: Promise<void>; resolve: () => void } | null = null;
  /** Root `transaction()` calls so far, counted at the call (`served`): `disconnect` bounds the ones made before it began. */
  _transactionsCalled = 0;
  /** Root writes and transactions now waiting at the gate for an open transaction to end, or behind one waiting to open. */
  private _gateWaiters = 0;
  /** The transaction executor's pool, made on the first transaction and shut down by `disconnect`. */
  private _txPool: { shutdown(waitMs: number): Promise<unknown> } | null = null;
  /**
   * Set by `disconnect` before it waits for the open transaction, cleared by the next connect: a transaction or write
   * still waiting at the gate then rejects `engine_closed` and writes nothing, instead of taking the writer when the
   * open transaction ends and running on a store that `disconnect` is about to close.
   */
  private _gateClosed = false;
  /**
   * Root writes admitted at the gate and not yet finished. A transaction waits for them to finish before it takes the
   * writer: a write admitted before it, but dispatched after it opened, would otherwise wait in the store for the
   * writer on one of the root store's worker threads, and enough of them would leave no thread for any read.
   */
  private _writesInFlight = 0;
  private _writesDrained: { promise: Promise<void>; resolve: () => void } | null = null;
  /**
   * Root transactions waiting for the admitted writes to drain before they take the writer. While one waits, a new root
   * write waits behind it (`_admit`, `_writeWouldWait`): otherwise a steady stream of overlapping writes keeps
   * `_writesInFlight` above zero and the transaction waits forever. A write made inside a write that is still counted is
   * not held back, since the waiting transaction waits for that outer write to end.
   */
  private _reservations = 0;
  private _reservationChanged: { promise: Promise<void>; resolve: () => void } | null = null;

  constructor(opts: OpenRustEngineOptions) {
    this.addon = opts.addon;
    this.databasePath = opts.databasePath;
    this._ownerWaitMs = opts.ownerWaitMs;
    this._withholdSerializedTransactions = opts.withholdSerializedTransactions === true;
    this._served = opts.served;
    this._servedOptions = opts.servedOptions;
    this._createStore = opts.createStore !== false;
    this.seeded = opts.seeded === true || opts.foldersUnseeded === true;
    this._foldersUnseeded = this.seeded;
    this._openAdmission = opts.admit;
    this._verifyStore = opts.verifyStore;
  }

  /** The store is a shadow's seeded copy (`OpenRustEngineOptions.foldersUnseeded`): its brain handles are marked at open and in each transaction. */
  private readonly _foldersUnseeded: boolean;

  private readonly _withholdSerializedTransactions: boolean;

  /**
   * Reports `serialized_transactions` exactly when this engine's own open store promised it at open
   * (store.ts `storePromisesSerializedTransactions`), and withholds it with no store or a store that did not. Runs on
   * every open, reopen and takeover, after the static set is restored; a client takes its owner's answer from the hello
   * instead (owner-ipc/client.ts), and a transaction clone shares this set.
   */
  private _applyStoreGuarantees(): void {
    const caps = this.capabilities as Set<Capability>;
    if (this._store?.serializedTransactions === true) {
      caps.add('serialized_transactions');
      for (const c of NEEDS_SERIALIZED_TRANSACTIONS) if (servedCapabilities().has(c)) caps.add(c);
    } else {
      caps.delete('serialized_transactions');
      // An open store that promises none cannot run the write journal: its transactions assert the capability
      // (declarePersistence), so an owner must not advertise the journal it would refuse. In multi-user mode the
      // journal's transaction skip passes once it is proven there (lock-skip-guarantees.ts), and the journal stays.
      const journalProven = this._store?.multiuser === true && provenUnderMultiuser('declarePersistence');
      if (this._store && !journalProven) for (const c of NEEDS_SERIALIZED_TRANSACTIONS) caps.delete(c);
    }
  }

  /**
   * Multi-user mode (I-0, rust-engine/multiuser-switch.ts): what the store this process opened decided (the environment
   * switch or the brain's config row). Explicit transactions then run optimistically with no writer gate. False while no
   * store is open here (a client forwards to the owner).
   */
  get multiuser(): boolean { return this._store?.multiuser === true; }

  /**
   * The multi-user answer of the brain this engine reaches, in any role (I-0): the store's own answer when this process
   * owns the brain (`multiuser`); the owner's answer when it is the owner's client (its hello lists the remote check
   * exactly when its store is multi-user: rustMultiuserOfOwner); on for a client of a brain server, which exists only in
   * multi-user mode (served/engine.ts). Callers that act for the brain read this, never the environment switch alone.
   */
  get brainMultiuser(): boolean {
    if (this._served) return true;
    const owner = this._owner;
    if (!this._claiming && owner?.role === 'client') return rustMultiuserOfOwner(owner.connection.hello.capabilities);
    return this.multiuser;
  }

  /** For a client of its owner, the owner's store mode from its hello alone (the client's environment does not count); else false. */
  get ownerStoreMultiuser(): boolean {
    const owner = this._owner;
    return !this._claiming && owner?.role === 'client' && ownerStoreMultiuserOf(owner.connection.hello.capabilities);
  }

  /** What this engine's own store serves: the served set, plus `multi_writer` in multi-user mode. */
  private _ownCapabilities(): Capability[] {
    // A multi-user store reports the served set less what it withholds (store-capabilities.ts MULTIUSER_WITHHELD).
    return this.multiuser ? [...storeCapabilities({ multiuser: true }), 'multi_writer'] : [...servedCapabilities()];
  }

  /** `OpenRustEngineOptions.seeded` (or `foldersUnseeded`): every served call runs in the seeded-store scope. */
  readonly seeded: boolean;

  /** `OpenRustEngineOptions.createStore`. */
  private readonly _createStore: boolean;

  /** True between `connect()` and `disconnect()`. */
  get connected(): boolean { return this._connected; }

  /**
   * `owner` when this process owns the brain (also while it holds the lock and opens the store), `client` when it
   * reaches the owner, null before connect or when a takeover failed.
   */
  get ownerRole(): 'owner' | 'client' | null { return this._claiming ? 'owner' : this._owner?.role ?? null; }

  /**
   * True for a client of a brain server (`OpenRustEngineOptions.served`, rust-engine/served/engine.ts): it runs no owner
   * election and has no owner socket, so `ownerRole` stays null, and its transactions cross protocol v3 (`txn`), so it
   * can publish what it admits (persistence/consumer-election.ts `ownerSocketRole`).
   */
  get servedClient(): boolean { return this._served !== undefined; }

  /** The owner's call pool, when this process owns the brain. */
  ownerStats(): OwnerServerStats | null { return this._owner?.role === 'owner' ? this._owner.server.stats() : null; }

  /** The owner socket server, when this process owns the brain (the brain server listener attaches to it). */
  ownerServer(): OwnerEngineServer | null { return this._owner?.role === 'owner' ? this._owner.server : null; }

  /**
   * Becomes the brain's owner (opens the store, serves the owner socket) or a client of the process that owns it. A
   * second `connect` while connected changes nothing, and connects that overlap share one election. A `disconnect`
   * that comes while the election is still running wins: what the election produced is closed, the engine stays
   * disconnected, and that `connect` rejects `engine_closed`.
   */
  async connect(config: EngineConfig): Promise<void> {
    this._savedConfig = config;
    if (this._connected) return;
    if (this._served) { await this._connectServed(this._served); return; }
    await this._electOnce();
  }

  /**
   * A client of a brain server (rust-engine/served/engine.ts): no election, no store, no fallback to one. A disconnect
   * that wins against the connect closes what it made.
   */
  private async _connectServed(target: ServedTarget): Promise<void> {
    const generation = this._generation;
    const leave = await connectServedEngine(this, target);
    if (generation !== this._generation || this._disconnecting) { leave(); throw mapStoreError({ code: 'store_closed' }, { member: 'connect' }); }
    this._leaveOwner = leave;
    this._connected = true;
  }

  /** The one open in progress, started if there is none: connects that overlap, and takeovers, share it. */
  private _electOnce(): Promise<void> {
    if (!this._opening) {
      const generation = this._generation;
      // The election and the owner server it starts run in the empty async context, not the caller's: a takeover a
      // remote job's call starts must not hand that job's authority, deadline or signal to the owner every later caller
      // reaches.
      const opening: Promise<void> = emptyAsyncContext().then(run => run(() => this._open(generation)))
        .finally(() => { if (this._opening === opening) this._opening = null; });
      this._opening = opening;
    }
    return this._opening;
  }

  /**
   * A client whose owner has gone runs the election again on its next call (client.ts `rejoin`): it becomes the owner
   * and opens the store, or a client of the process that did. A disconnected engine does nothing.
   */
  private _takeOver(from: object): Promise<void> {
    // Only the connection this engine is a client of now may start the election. A member kept from an earlier
    // connection (a bound method) finds the engine already elected, and does nothing: a second election would make the
    // owner a client of its own socket and drop the owner lock it holds.
    const current = this._owner?.role === 'client' && this._owner.connection === from;
    if (current && this._connected && !this._disconnecting) return this._electOnce();
    // A takeover another call of this engine already started: wait for it, so this call runs on what it elects.
    return this._opening ?? Promise.resolve();
  }

  /** Every election goes through the admission hook first (`OpenRustEngineOptions.admit`), and lets it go when the open has ended. */
  private async _open(generation: number): Promise<void> {
    const release = await this._openAdmission?.();
    try { await this._openAdmitted(generation); } finally { release?.(); }
  }

  private async _openAdmitted(generation: number): Promise<void> {
    const abandoned = () => mapStoreError({ code: 'store_closed' }, { member: 'connect' });
    let opened: RustStore | null = null;
    // Set when the store open under the owner lock failed or was abandoned: the election then ends with that error and
    // this engine no longer reaches the owner it had.
    let storeFailure: { error: unknown } | null = null;
    let role: OwnerRole;
    try {
      // Once the store is open and its multi-user mode resolved, a brain in multi-user mode also speaks protocol v3
      // (rust-engine/served/): the election reads `served` after onLock. Off, it stays undefined.
      let servedOpts: ServedServerOptions | undefined;
      role = await electOwner(this as unknown as BrainEngine, this.databasePath, {
        get served() { return servedOpts; },
        wholeOperations: ownerWholeOperations({ config: (this._savedConfig ?? undefined) as GBrainConfig | undefined }),
        writerGate: { waitFor: (member) => this._writeWouldWait(member) },
        // Read after onLock, like `served`: an owner whose store is in multi-user mode also lists the multi-user writes its
        // clients send whole (forwarded-names.ts), or a client refuses them (`owner_operations`) and sends nothing.
        get forwardedOperations() { return ownerRunOperations(opened?.multiuser === true); },
        ...(this._ownerWaitMs !== undefined ? { waitMs: this._ownerWaitMs } : {}),
        ...(this._createStore ? {} : { createStore: false }),
        // Holding the owner lock: open the store before the socket serves, so no client call reaches this engine
        // without it. A call this process makes meanwhile waits for the open (`storeFor`), and ends at once when its
        // caller cancels or its deadline passes.
        onLock: async () => {
          let storeSettled!: () => void;
          const storeReady = new Promise<void>(resolve => { storeSettled = resolve; });
          this._storeReady = storeReady;
          this._claiming = true;
          let store: RustStore;
          try {
            // Holding the owner lock: a store that must be there is checked again, so one moved during the election is
            // refused, not recreated (the store's open refuses too, `createMissing`).
            if (!this._createStore) await refuseMissingStore(this.databasePath);
            store = await this._openVerified(await seedEmbeddingIdentity(this), this._createStore);
            if (generation !== this._generation) {
              await store.close().catch(() => undefined);
              throw abandoned();
            }
            opened = store;
            this._store = store;
            noteRustEngine(this);
            if (store.multiuser) (this.capabilities as Set<Capability>).add('multi_writer');
            // Before the owner socket serves: the hello carries this store's promise.
            this._applyStoreGuarantees();
            if (store.commitLog) (this.capabilities as Set<Capability>).add('commit_log');
            const served = servedServerOptionsFor(this, store);
            if (served) servedOpts = { ...served, ...this._servedOptions };
          } catch (error) {
            storeFailure = { error };
            throw error;
          } finally {
            storeSettled();
            if (this._storeReady === storeReady) this._storeReady = null;
          }
          return async () => {
            opened = null;
            this._claiming = false;
            if (this._store === store) { this._store = null; this._applyStoreGuarantees(); }
            await store.close().catch(() => undefined);
          };
        },
      });
    } catch (error) {
      this._claiming = false;
      const failure = storeFailure as { error: unknown } | null;
      if (failure && this._owner?.role === 'client') {
        // A takeover whose store would not open: the engine ends disconnected, as an open that fails does, and its calls
        // see the store's own error.
        this._owner = null;
        this._connected = false;
        this._leaveClient();
      }
      throw error;
    }
    this._claiming = false;
    if (generation !== this._generation) {
      if (role.role === 'owner') {
        await role.server.close().catch(() => undefined);
        const store = opened as RustStore | null;
        if (store && this._store === store) { this._store = null; this._applyStoreGuarantees(); }
        await store?.close().catch(() => undefined);
        await role.lock.release().catch(() => undefined);
      } else role.connection.close();
      throw abandoned();
    }
    if (role.role === 'client' && this._verifyStore) {
      // The owner's store is not this engine's to read, so nothing here shows it is the right one: the join is refused before
      // the engine takes the connection, and a takeover that is refused keeps the members it had.
      try { await this._verifyStore(null); } catch (refusal) {
        role.connection.close();
        throw refusal;
      }
    }
    // A takeover keeps the members of the owner that went away until this election is decided, then replaces them.
    const prior = this._leaveOwner;
    this._leaveOwner = null;
    if (role.role === 'client') {
      this._owner = role;
      prior?.();
      this._leaveOwner = installOwnerClient(this, role.connection, { rejoin: () => this._takeOver(role.connection) });
      this._gateClosed = false;
      this._connected = true;
      return;
    }
    this._owner = role;
    if (prior) {
      // The members of the owner that went away give way to this engine's own, which run on the store opened above.
      prior();
      for (const capability of this._ownCapabilities()) (this.capabilities as Set<Capability>).add(capability);
      this._applyStoreGuarantees();
      if (this._store?.commitLog) (this.capabilities as Set<Capability>).add('commit_log');
    }
    this._gateClosed = false;
    this._connected = true;
  }

  /** Stops forwarding to an owner; this engine reports what its own store serves again. */
  private _leaveClient(): void {
    const leave = this._leaveOwner;
    this._leaveOwner = null;
    if (!leave) return;
    leave();
    // Leaving the owner empties the capability set; this engine reports what its own store serves again.
    for (const capability of this._ownCapabilities()) (this.capabilities as Set<Capability>).add(capability);
    this._applyStoreGuarantees();
    if (this._store?.commitLog) (this.capabilities as Set<Capability>).add('commit_log');
  }

  /**
   * The host id the multi-user write origin stamps, read only when a sub-switch asks for it. With the switch itself on
   * the identity may be minted (`hostIdFor`); otherwise (a brain that may be on through its config row) only an
   * existing identity is sent, and `mint` names this machine only after the store answered that the brain is on and
   * needs it (`HOST_ID_REQUIRED`), so a brain that is off never mints an identity.
   */
  private _multiuserOrigin(): { hostId?: string; mint: () => string } | undefined {
    const wanted = rustMultiuserSubSwitch('GBRAIN_RUST_WRITE_ORIGIN', { multiuser: true })
      || rustMultiuserSubSwitch('GBRAIN_RUST_COMMIT_LOG', { multiuser: true });
    if (!wanted) return undefined;
    const mint = () => hostIdFor(this);
    if (rustMultiuserFromEnv()) return { hostId: mint(), mint };
    let existing: string | null = null;
    try {
      existing = existingHostIdFor(this);
    } catch (error) {
      // silent-read-ok: an unreadable identity is sent as none; the store refuses the open if it needs one, and the
      // retry mints it through hostIdFor, whose own error then surfaces
      void error;
    }
    return existing ? { hostId: existing, mint } : { mint };
  }

  /**
   * Opens the store, and with a store hook shows it is the right one BEFORE anything is written to it: a store that holds a seed
   * record is moved to the seeded-store number by a writable open. The hook first asks a read-only open which seed the store
   * holds (`storedSeedIdAt`, which writes no record; a record file a crash left open gets redb's own recovery first), so a
   * refused store keeps every record and its format. Only when that read-only open cannot run (an addon without it, a store
   * another handle holds, a short I/O error) does the first ask go through a writable open that keeps the format number
   * (`keepSeedFormat`): it is `rust_store_locked` while the other handle holds the store, and it refuses a store of an older build
   * (`format_upgrade_refused`) rather than upgrade it. When the read-only open failed for a reason that may pass (the store was
   * held, or a short I/O error), that refusal becomes `rust_store_locked`: the store is not shown to be the wrong one, and the next
   * ask reads the seed read-only. A read-only open that failed on the store itself (damaged, an unknown format) and an addon
   * without the read-only open leave `format_upgrade_refused` a refusal, so a damaged store is not retried on every heartbeat. A store that is accepted is opened the usual way
   * (which makes the move) and asked once more, since the same admission still holds the lock and the store directory.
   */
  private async _openVerified(embedding: { model: string; dimensions: number }, createMissing: boolean): Promise<RustStore> {
    const usual = {
      embedding, createMissing, origin: this._multiuserOrigin(),
      withholdSerializedTransactions: this._withholdSerializedTransactions, foldersUnseeded: this._foldersUnseeded,
    };
    const verify = this._verifyStore;
    if (!verify) return openRustStore(this.addon, this.databasePath, usual);
    const opened = (store: RustStore): Promise<RustStore> => verify(store).then(() => store, async (refusal) => {
      // silent-read-ok: a failed close of the refused store must not hide the refusal that is rethrown next
      await store.close().catch(() => undefined);
      throw refusal;
    });
    const held = await storedSeedIdAt(this.addon, this.databasePath);
    if (held.read) await verify({ storedSeedId: async () => held.seedId });
    else {
      const kept = await openRustStore(this.addon, this.databasePath, { ...usual, keepSeedFormat: true }).catch((error: unknown) => {
        throw held.transient && storeErrorCode(error) === 'format_upgrade_refused'
          ? mapStoreError(Object.assign(new Error('the read-only ask of the store seed failed, so this refusal is not final'), { code: 'store_locked' }), { member: 'connect' })
          : error;
      });
      await (await opened(kept)).close();
    }
    return opened(await openRustStore(this.addon, this.databasePath, usual));
  }

  async disconnect(): Promise<void> {
    // Counted before any await: a call that finds the owner gone while this runs must not start an election that
    // publishes a store after `disconnect` has resolved.
    this._disconnecting++;
    try { await this._disconnect(); } finally { this._disconnecting--; }
  }

  private async _disconnect(): Promise<void> {
    // Abandon a pending open first, before any await: an open that finishes while a stop hook is still running must see
    // the new generation, close the store it made, and reject its `connect` (it would otherwise publish the store and
    // resolve `connected`). The store that is already open stays reachable until the hooks have run, since a hook may
    // still need it.
    this._generation++;
    const opening = this._opening;
    this._opening = null;
    // Multi-user mode (the owner speaks protocol v3): a handoff, first. The owner answers what it has not started as
    // handed over and finishes what it started while everything it runs on is still up: the store, and this process's
    // persistence consumer, which a stop hook below ends (a forwarded write admitted here is applied before it does).
    if (this._owner?.role === 'owner' && this._owner.server.attachServed) await this._owner.server.close();
    const stops = [...this._beforeDisconnect];
    this._beforeDisconnect.clear();
    // Taken before a hook runs: a transaction called before this point is bounded even when its writer opens later.
    const calledBefore = this._transactionsCalled;
    const hooks = (async () => {
      for (const stop of stops) {
        try { await stop(); } catch { /* a stop barrier never blocks shutdown */ }
      }
    })();
    await this._endStuckWritersDuring(hooks, calledBefore);
    // An open still in flight owns its role until it settles: it sees the new generation, closes the store it made and
    // leaves the role itself. Reading `_owner` before that would release the owner lock while the store is still
    // opening, and another process could then open the same brain.
    await opening?.catch(() => undefined);
    await this._endOpenTransaction();
    await endOptimisticTransactions(this._optimistic, TRANSACTION_SHUTDOWN_WAIT_MS);
    const owner = this._owner;
    this._owner = null;
    this._connected = false;
    this._leaveClient();
    const store = this._store;
    this._store = null;
    (this.capabilities as Set<Capability>).delete('multi_writer');
    this._applyStoreGuarantees();
    const txPool = this._txPool;
    this._txPool = null;
    // The owner stops taking calls (and drains them) before its store closes, and gives up the lock last. The lock is
    // released even when a close fails, and the close error is rethrown after it, so a failed close never strands the
    // brain: the next owner opens the store as soon as it holds the lock.
    try {
      try {
        if (owner?.role === 'owner') await owner.server.close();
      } finally {
        await txPool?.shutdown(TRANSACTION_SHUTDOWN_WAIT_MS).catch(() => undefined);
        await store?.close();
      }
    } finally {
      if (owner?.role === 'owner') await owner.lock.release();
    }
  }

  /**
   * The open store a served member runs on, waiting for the open of a store this process is taking over; rejects
   * `engine_closed` otherwise.
   */
  async storeFor(member: string, args: unknown[] = []): Promise<RustStore> {
    if (!this._store && this._storeReady) {
      // A call that waited for the open is checked again before it runs: nothing else ends one that was cancelled or
      // went past its deadline while the store opened, and it may be a write.
      // A call cancelled or past its deadline while the open still runs ends at once; the open goes on.
      const stillWanted = callEndCheck(member, args);
      await untilCallEnds(member, args, this._storeReady);
      stillWanted();
    }
    return this.openStore(member);
  }

  /**
   * The open store a served member runs on, or null when none is open. It goes through `openStore`, so a
   * transaction-bound clone (store-members/transactions.ts) answers with its transaction's handle, never the root
   * store: a member run on the root store inside an open transaction waits for the writer that transaction holds.
   */
  /** The engine this object stands for: a transaction-bound clone answers its root, any other call (through a wrapper too) answers the engine itself. */
  _engineRoot(): RustEngine { return this._txScope?.root ?? this; }

  openStoreIfOpen(member: string): RustStore | null { return this._store ? this.openStore(member) : null; }

  /** The open store a served member runs on; rejects `engine_closed` when the engine is not connected. */
  openStore(member: string): RustStore {
    if (!this._store) throw mapStoreError({ code: 'store_closed' }, { member });
    return this._store;
  }

  /**
   * Admits one served call. On the engine itself (not a transaction-bound clone) a call made from inside one of its own
   * open transactions throws `internal_error` with reason `transaction_reentry` (it would wait for the writer that
   * transaction holds), and a write waits while a transaction is open or waiting to open. Reads never wait.
   */
  async _admit(member: string): Promise<AdmittedWrite | null> {
    if (this._txScope) return null;
    // Multi-user mode: a callback that resumes after its transaction ended (a deadline) is refused too, so it
    // cannot write through the outer engine after its caller was told nothing committed.
    if (this.multiuser && engineContext.getStore()?.transactions.some((scope) => scope.root === this && scope.ended)) {
      throw mapStoreError({ code: 'store_closed' }, { member });
    }
    if (engineContext.getStore()?.transactions.some((scope) => scope.root === this && scope.live)) {
      throw opError('internal_error', `${member} was called on the engine from inside its own transaction(fn), and would wait forever for the writer that transaction holds.`,
        'Make every call inside transaction(fn) on the engine passed to fn, not on the outer engine.', { reason: 'transaction_reentry', detail: `member=${member}` });
    }
    // Multi-user mode has no writer gate (transactions run optimistically), so no write waits or is counted.
    if (SELF_ADMITTED.has(member) || isReadMember(member) || this.multiuser) return null;
    if (this._writeHeld()) {
      this._gateWaiters++;
      try {
        while (this._writeHeld()) {
          await (this._writer ? this._writer.done : this._whenReservationChanges());
          this._throwIfGateClosed(member);
        }
      } finally {
        this._gateWaiters--;
      }
    }
    this._throwIfGateClosed(member);
    // Counted with no await after the check above, so a transaction cannot take the writer between them.
    this._writesInFlight++;
    return { engine: this, live: true, counted: true, loans: 0 };
  }

  /**
   * Runs `run` as one served call of `member`: admitted at the writer gate, and for a write counted until `run`
   * settles. Every caller that admits a write goes through here, so no admission is left counted.
   */
  async _runAdmitted<T>(member: string, run: () => Promise<T>): Promise<T> {
    const admitted = await this._admit(member);
    if (!admitted) return run();
    try {
      const context = engineContext.getStore();
      return await engineContext.run({ transactions: context?.transactions ?? [], writes: [...(context?.writes ?? []), admitted] }, run);
    } finally {
      admitted.live = false;
      this._uncount(admitted);
    }
  }

  /** Whether a new root write in this context waits now: for the open transaction, or behind a waiting one. */
  private _writeHeld(): boolean {
    if (this._writer) return true;
    if (this._reservations <= 0) return false;
    return !(engineContext.getStore()?.writes ?? []).some((admitted) => admitted.engine === this && admitted.counted);
  }

  /** Settles when a waiting transaction takes the writer or stops waiting, or `disconnect` closes the gate. */
  private _whenReservationChanges(): Promise<void> {
    if (!this._reservationChanged) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      this._reservationChanged = { promise, resolve };
    }
    return this._reservationChanged.promise;
  }

  private _wakeReservationWaiters(): void {
    const changed = this._reservationChanged;
    this._reservationChanged = null;
    changed?.resolve();
  }

  /** Takes one admitted write's count off (once) and wakes a transaction waiting for the writes to drain. */
  private _uncount(admitted: AdmittedWrite): void {
    if (!admitted.counted) return;
    admitted.counted = false;
    this._writesInFlight--;
    if (this._writesInFlight > 0) return;
    const drained = this._writesDrained;
    this._writesDrained = null;
    drained?.resolve();
  }

  /**
   * Counts again a live write whose count a transaction it opened took off: after waiting, like any write, for a
   * transaction that holds the writer now. A write whose call has settled, a write another transaction borrows again,
   * or an engine shutting down, is not counted. The wait ignores the transaction's abort signal on purpose: the write
   * resumes only once it is counted with no writer open, so a cancelled transaction rejects when an unrelated
   * transaction that took the writer meanwhile ends (or `disconnect` closes the gate), not before.
   */
  private async _recount(admitted: AdmittedWrite): Promise<void> {
    if (admitted.counted || admitted.loans > 0) return;
    if (this._writer) {
      this._gateWaiters++;
      try {
        while (this._writer && !this._gateClosed) await this._writer.done;
      } finally {
        this._gateWaiters--;
      }
    }
    if (this._writer || this._gateClosed || !admitted.live || admitted.counted || admitted.loans > 0) return;
    admitted.counted = true;
    this._writesInFlight++;
  }

  /** Settles when no admitted root write is running. */
  private _whenWritesDrained(): Promise<void> {
    if (this._writesInFlight <= 0) return Promise.resolve();
    if (!this._writesDrained) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      this._writesDrained = { promise, resolve };
    }
    return this._writesDrained.promise;
  }

  /** A call that waited at the gate while `disconnect` ran rejects `engine_closed`; nothing has run. */
  private _throwIfGateClosed(member: string): void {
    if (this._gateClosed) throw mapStoreError({ code: 'store_closed' }, { member });
  }

  /**
   * Waits until no transaction holds the writer and no admitted root write is still running, bounded by `signal`: an
   * abort while waiting rejects `cancelled`.
   */
  private async _awaitWriter(signal: AbortSignal | undefined): Promise<void> {
    if (!this._writer && this._writesInFlight <= 0) return;
    this._gateWaiters++;
    try { await this._awaitWriterCounted(signal); } finally { this._gateWaiters--; }
  }

  private async _awaitWriterCounted(signal: AbortSignal | undefined): Promise<void> {
    while (this._writer || this._writesInFlight > 0) {
      const open = this._writer ? this._writer.done : this._whenWritesDrained();
      if (!signal) { await open; continue; }
      // An abort that came before the listener was added fired no event, so the signal itself is read after adding it.
      if (signal.aborted) throw transactionCancelledWhileWaiting();
      let onAbort: (() => void) | undefined;
      const aborted = new Promise<'aborted'>((resolve) => { onAbort = () => resolve('aborted'); signal.addEventListener('abort', onAbort, { once: true }); });
      if (signal.aborted) onAbort!();
      const outcome = await Promise.race([open.then(() => 'open' as const), aborted]);
      signal.removeEventListener('abort', onAbort!);
      if (outcome === 'aborted' || signal.aborted) throw transactionCancelledWhileWaiting();
    }
  }

  /**
   * Opens the engine's write transaction and runs `run` on the bound store handle, inside the re-entry context: commits
   * when `run` resolves, rolls back and rethrows the original error when it throws. Waits for an open transaction
   * first (the writer gate), bounded by `opts.signal`: an abort while waiting rejects `cancelled`, and an already-aborted
   * signal rejects before anything opens, as PGLite does.
   */
  async _openTransaction<T>(opts: TransactionOptions | undefined, run: (scope: RustTransactionScope) => Promise<T>): Promise<T> {
    // The mode is the open store's: a transaction that starts while the store opens waits for it to decide.
    if (!this._store && this._storeReady) await this._storeReady.catch(() => undefined);
    if (this.multiuser) {
      await this._admit('transaction');
      // The callback runs outside the call number, as the gated path's does (`transactionCallNumber`).
      return runOptimisticTransaction(this, this._optimistic, transactionScopes, opts, (scope) => transactionCallNumber.exit(() => run(scope)));
    }
    if (opts?.signal?.aborted) throw transactionAborted(opts.signal);
    const called = transactionCallNumber.getStore() ?? ++this._transactionsCalled;
    await this._admit('transaction');
    // The live writes this call runs inside (an adapter that opens its own transaction) lend their count to it; a write
    // whose call has already settled (a timer it started) lends nothing, so its transaction waits for every running write.
    // Sibling transactions of one write share the loan; the last one to settle counts the write again.
    const lent = (engineContext.getStore()?.writes ?? []).filter((admitted) => admitted.engine === this && admitted.live);
    for (const admitted of lent) {
      admitted.loans++;
      this._uncount(admitted);
    }
    try {
      return await this._openGatedTransaction(opts, run, called);
    } finally {
      for (const admitted of lent) admitted.loans--;
      for (const admitted of lent) await this._recount(admitted);
    }
  }

  private async _openGatedTransaction<T>(opts: TransactionOptions | undefined, run: (scope: RustTransactionScope) => Promise<T>, called: number): Promise<T> {
    const signal = opts?.signal;
    // Every await can let another transaction take the writer, so the check that the writer is free and the claim of
    // it run with no await between them. Otherwise two transactions pass the gate together, and the second one's
    // begin blocks the one-thread transaction pool that the first one needs to commit: both wait forever.
    // The reservation holds new root writes back while this waits; it ends with no await before the writer is taken.
    let rootBrain: StoreBrain;
    this._reservations++;
    try {
      for (;;) {
        await this._awaitWriter(signal);
        this._throwIfGateClosed('transaction');
        rootBrain = (await this.storeFor('transaction')).brain;
        this._throwIfGateClosed('transaction');
        if (!this._writer && this._writesInFlight <= 0) break;
      }
      // The waits above can end after an abort with no writer left to wait for; nothing has opened yet, so it rejects here.
      if (signal?.aborted) throw transactionCancelledWhileWaiting();
    } finally {
      this._reservations--;
      this._wakeReservationWaiters();
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((resolve) => { resolveDone = resolve; });
    const { Pool, Brain } = this.addon as { Pool: new (threads: number) => { shutdown(waitMs: number): Promise<unknown> }; Brain: new (pool: unknown) => StoreBrain };
    this._txPool ??= new Pool(TRANSACTION_POOL_THREADS);
    const brain = new Brain(this._txPool);
    if (this._foldersUnseeded) markFoldersUnseeded(brain);
    const scope: RustTransactionScope = { root: this, brain, live: true, ended: false, pendingChildren: 0, settings: new Map() };
    const release = (): void => {
      if (this._writer?.scope === scope) this._writer = null;
      resolveDone();
    };
    let forceEnd!: (error: unknown) => void;
    const forced = new Promise<never>((_, reject) => { forceEnd = reject; });
    forced.catch(() => undefined);
    this._writer = { scope, called, done, release, forceEnd };
    const opened = this._writerOpened;
    this._writerOpened = null;
    opened?.resolve();
    try {
      try {
        await brain.beginTransaction(rootBrain, opts?.readOnly === true);
      } catch (error) {
        throw mapStoreError(error, { member: 'transaction' });
      }
      let value: T;
      try {
        // A forced shutdown rejects here even when the callback never returns, so transaction() always settles.
        const context = engineContext.getStore();
        const inside = { transactions: [scope, ...(context?.transactions ?? [])], writes: context?.writes ?? [] };
        value = await Promise.race([transactionCallNumber.exit(() => engineContext.run(inside, () => run(scope))), forced]);
        // A nested transaction that failed and could not be rolled back alone, or whose release was refused, leaves its
        // writes in this one: it rolls back (the catch below) instead of committing them.
        if (scope.savepointRollbackFailed !== undefined) {
          // A panic inside the nested transaction left the whole transaction rollback-only, so its savepoint could not
          // be rolled back alone: the caller gets the aborted error every later call gets, not this one.
          await Promise.resolve().then(() => brain.checkTransaction()).catch((error: unknown) => { if (isAbortedTransaction(error)) throw mapStoreError(error, { member: 'transaction' }); });
          throw opError('internal_error', 'A nested transaction failed and its writes could not be rolled back on their own, so the whole transaction was rolled back; nothing was written.',
            'Let every nested transaction(fn) finish before its parent ends, then retry.', { reason: 'savepoint_rollback_failed', detail: 'member=transaction' });
        }
        // A nested transaction still running (a Promise.all rejection the callback caught, for one) would have its writes
        // committed with the rest, and then fail: the whole transaction rolls back instead. Its later calls reject
        // `engine_closed`, so it writes nothing more.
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
        // A rollback that fails ends the call with that failure, not the callback's own error alone (rollback-failure.ts).
        // A transaction `disconnect` ended (it freed the writer) was rolled back there: a second rollback has nothing to undo.
        await brain.rollbackTransaction().catch((rollback: unknown) => { if (this._writer?.scope === scope) throw rollbackFailure(rollback, error); });
        throw error;
      }
      scope.live = false;
      if (scope.ended) throw mapStoreError({ code: 'store_closed' }, { member: 'transaction' });
      try {
        scope.committedAt = await brain.commitTransaction() as CommitPosition;
      } catch (error) {
        // A rollback that fails ends the call with that failure, the commit's refusal as its cause (rollback-failure.ts); a
        // transaction `disconnect` ended was rolled back there already.
        await brain.rollbackTransaction().catch((rollback: unknown) => { if (this._writer?.scope === scope) throw rollbackFailure(rollback, error); });
        throw mapStoreError(error, { member: 'transaction' });
      }
      return value;
    } finally {
      scope.live = false;
      // The settings end with the transaction, as SET LOCAL does.
      scope.settings.clear();
      await brain.clearWriteTrust().catch(() => undefined);
      await brain.close().catch(() => undefined);
      release();
    }
  }

  /** `disconnect`: waits a bounded time for the open transaction, then rolls it back; its later calls reject `engine_closed`. */
  private async _endOpenTransaction(): Promise<void> {
    // Closed before the wait: a transaction queued behind the open one must not take the writer when the open one ends
    // during the wait, since nothing would then end it before the pool and the store shut down.
    this._gateClosed = true;
    this._wakeReservationWaiters();
    const open = this._writer;
    if (!open) return;
    if (await settleWithin(open.done, TRANSACTION_SHUTDOWN_WAIT_MS) !== 'timeout') return;
    await this._forceEnd(open);
  }

  /**
   * Rolls back the open transaction `open` without waiting for its callback, and rejects its `transaction()` call
   * `engine_closed`.
   */
  private async _forceEnd(open: OpenWriter): Promise<void> {
    open.scope.ended = true;
    // A rollback that fails ends the call with that failure, `engine_closed` as its cause (rollback-failure.ts).
    let rollbackFailed: { error: unknown } | undefined;
    await open.scope.brain.rollbackTransaction().catch((error: unknown) => { rollbackFailed = { error }; });
    await open.scope.brain.close().catch(() => undefined);
    // The callback may never return, so the gate is freed here: the writes that wait on it settle, and a reconnected
    // engine starts with no writer. `ended` keeps the old callback from doing any more work in the closed transaction.
    open.release();
    const closed = mapStoreError({ code: 'store_closed' }, { member: 'transaction' });
    open.forceEnd(rollbackFailed ? rollbackFailure((rollbackFailed as { error: unknown }).error, closed) : closed);
  }

  /** Writes and transactions waiting for the open transaction: this process's own, and the owner socket's queued ones. */
  private _waitersOnWriter(): number {
    return this._gateWaiters + (this._owner?.role === 'owner' ? this._owner.server.writerHeld() : 0);
  }

  /** Settles when a transaction next takes the writer. */
  private _nextWriter(): Promise<void> {
    if (!this._writerOpened) {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      this._writerOpened = { promise, resolve };
    }
    return this._writerOpened.promise;
  }

  /**
   * Runs while `disconnect`'s stop hooks run, with the gate still open, so a hook may still write. A hook that waits on
   * a write queued behind an open transaction would wait as long as that transaction does, and `disconnect` would never
   * reach the forced rollback that ends it (nor release the owner lock). So while the hooks run, a transaction that is
   * still open after the shutdown wait, with a write or transaction queued behind it (here or on the owner socket), is
   * rolled back as `disconnect` would roll it back after the hooks; the queued writes then run. A transaction called
   * before `disconnect` began (`calledBefore`), open then or opened later, gets the same bound with nothing queued,
   * since a hook may wait for it itself; a transaction a hook opens is bounded only by the writes queued behind it.
   * Hooks that wait on nothing a transaction holds are not bounded, as on PGLite and Postgres.
   */
  private async _endStuckWritersDuring(hooks: Promise<void>, calledBefore: number): Promise<void> {
    let finished = false;
    const hooksDone = hooks.then(() => { finished = true; return 'hooks' as const; });
    while (!finished) {
      const open = this._writer;
      if (!open) {
        await Promise.race([hooksDone, this._nextWriter()]);
        continue;
      }
      const outcome = await settleWithin(Promise.race([hooksDone, open.done.then(() => 'done' as const)]), TRANSACTION_SHUTDOWN_WAIT_MS);
      if (outcome === 'timeout' && this._writer === open && (open.called <= calledBefore || this._waitersOnWriter() > 0)) await this._forceEnd(open);
    }
  }

  /**
   * For the owner socket (owner-ipc/server.ts `writerGate`): null when a call of `member` (null: a whole operation)
   * would run now, or a promise that settles when the open transaction it would wait for ends (or, with none open, when
   * a transaction waiting to open takes the writer or stops waiting). The owner then keeps the call queued instead of
   * giving it a permit to wait with.
   */
  _writeWouldWait(member: string | null): Promise<void> | null {
    if (member !== null && (SELF_ADMITTED.has(member) || isReadMember(member))) return null;
    if (this._writer) return this._writer.done;
    return this._reservations > 0 ? this._whenReservationChanges() : null;
  }
  async reconnect(_ctx?: { error?: unknown }): Promise<void> {
    if (!this._savedConfig) return; // never connected; nothing to restore
    const config = this._savedConfig;
    await this.disconnect();
    await this.connect(config);
  }

  /** engine-members/commit-log.ts; refused naming commit_log unless the store keeps a commit log. */
  readCommitLog(after: CommitPosition | null, limit: number): Promise<CommitLogPage> { return commitLog.readCommitLog(this as never, after, limit); }
  lastCommitPosition(): Promise<CommitPosition | null> { return commitLog.lastCommitPosition(this as never); }
  listEntityFactsInCommitOrder(sourceId: string, entitySlug: string, opts: { afterSequence?: number; limit: number }): Promise<EntityFactCommitPosition[]> {
    return commitLog.listEntityFactsInCommitOrder(this as never, sourceId, entitySlug, opts);
  }

  /** The evals' harness pause around fn, over the two typed store members (engine-sql/eval-harness-reads.ts). */
  withManagedPersistencePaused<T>(fn: () => Promise<T>): Promise<ManagedPauseOutcome<T>> {
    return withManagedPersistencePausedOver(this, fn);
  }

  registerBeforeDisconnect(stop: () => Promise<void>): () => void {
    this._beforeDisconnect.add(stop);
    return () => { this._beforeDisconnect.delete(stop); };
  }
}

/** The capability a BrainEngine member needs on Rust, or null when the shell implements it. */
export function rustMemberCapability(member: string): Capability | null {
  const cls = (RUST_ENGINE_MEMBERS as Record<string, string>)[member];
  return cls === undefined || cls === 'implemented' || member in STORE_MEMBERS ? null : (cls as Capability);
}

for (const [member, impl] of Object.entries(STORE_MEMBERS)) {
  Object.defineProperty(RustEngine.prototype, member, {
    configurable: true,
    writable: true,
    enumerable: false,
    value: function served(this: RustEngine, ...callArgs: unknown[]): Promise<unknown> {
      // A settings call keeps the names and values it was given: the caller may reuse its arrays while the call waits
      // for admission or its turn, so they are copied here, before the first await. A copy that fails (an array the
      // caller revoked) ends the call as a rejection, as every other failure of a served member does, not as a throw.
      let args: unknown[];
      try {
        args = snapshotArrayArgs(member, callArgs);
      } catch (error) {
        return Promise.reject(error);
      }
      // On a transaction-bound clone the call keeps its order with the clone's nested transactions (clone-calls.ts).
      const run = () => runServedCall(this, member, async () => {
        const store = this.openStoreIfOpen(member) ?? await this.storeFor(member, args);
        refuseUnfencedLeaseCall(this, member, args); // decision A: a registered process must send its host fence
        return this._runAdmitted(member, () => {
          // A member that only reads waits in the pool's read lane, not behind queued writes (store.ts, readView). The
          // audited list decides (routes.ts ownerMemberOnlyReads), not the name: an unlisted member stays general. A
          // transaction scope keeps its own handle: its reads must see its uncommitted writes. Its calls take the caller's
          // deadline too: a counter admission inside a multi-user transaction can wait for a key a retried write holds.
          const base = !this._txScope && ownerMemberOnlyReads(member) ? readView(store) : store.brain;
          // A call the engine swap run makes as itself (swap-run.ts) passes that run's store fence and no other.
          const brain = brainForSwapRun(this.multiuser ? brainWithCallDeadline(base) : base);
          // Multi-user lane L4: a store in multi-user mode runs the member with its answer in context (access-self-check.ts).
          const call = () => withAccessStore(store, this.addon, () =>
            (impl as (this: RustEngine, brain: unknown, ...rest: unknown[]) => Promise<unknown>).call(this, brain, ...args));
          // A seeded store (the shadow's) runs each call in the seeded-store scope, which the members that read tables the seed leaves behind consult.
          return this.seeded ? withSeededStore(call) : call();
        });
      }, args);
      // A store returned on a transaction refuses its method calls once the transaction is failed (failed-statement.ts), and
      // keeps its method calls in order with the transaction's nested transactions (clone-calls.ts).
      const scope = this._txScope;
      // A statement the database refuses for its input fails the transaction, as a failed statement does on PGLite and Postgres:
      // the member's own error, and a method of the store it returns (failed-statement.ts `isStatementInputError`).
      if (scope && STORE_RETURNING_MEMBERS.has(member)) return run().then((store) => refusedOnceFailed(scope, member, orderedStore(this, member, store)), (error: unknown) => failedByStatement(scope, member, error));
      // A transaction member's error is its callback's, which its own savepoint handles: it is never a statement of this one.
      if (scope && member !== 'transaction' && member !== 'transactionDirect') return run().catch((error: unknown) => failedByStatement(scope, member, error));
      // A root transaction is counted here, before any await: `disconnect` bounds the ones called before it began.
      return !this._txScope && (member === 'transaction' || member === 'transactionDirect')
        ? transactionCallNumber.run(++this._transactionsCalled, run) : run();
    },
  });
}

for (const [member, cls] of Object.entries(RUST_ENGINE_MEMBERS)) {
  if (cls === 'implemented' || member in STORE_MEMBERS) continue;
  const capability = cls as Capability;
  Object.defineProperty(RustEngine.prototype, member, {
    configurable: true,
    writable: true,
    enumerable: false,
    value: function refuse(this: RustEngine): Promise<never> {
      return Promise.reject(capabilityMissing(capability, member, 'none', RECEIPT_STOP_OWNERS[member] ?? QUESTION_STOP_OWNERS[member]));
    },
  });
}
