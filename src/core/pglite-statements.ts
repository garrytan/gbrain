import { AsyncLocalStorage } from 'node:async_hooks';
import { protocol, types, type PGlite, type Results, type Transaction } from '@electric-sql/pglite';
import type { ReservedConnection } from './engine.ts';
import { noteQuery } from './call-reach.ts';
import { duringSilentWork } from './forward-progress.ts';
import { eventLoopTurns, sharesEventLoop } from './pglite-event-loop.ts';

type Field = { name: string; dataTypeID: number };
type BackendMessage = { name: string; dataTypeIDs?: number[]; fields?: (Field | string | null)[]; text?: string };
type Parser = (value: string, typeId: number) => unknown;
type ExclusiveDatabase = PGlite & {
  _checkReady(): Promise<void>;
  _runExclusiveQuery<T>(fn: () => Promise<T>): Promise<T>;
  _runExclusiveTransaction<T>(fn: () => Promise<T>): Promise<T>;
  isInTransaction(): boolean;
};
interface Column { name: string; dataTypeID: number; parse: Parser | undefined }
interface Statement { name: string; paramTypes: number[]; columns: Column[] }

const { serialize } = protocol as unknown as {
  serialize: {
    parse(input: { name: string; text: string }): Uint8Array;
    describe(input: { type: 'S'; name: string }): Uint8Array;
    bind(input: { statement: string; values: (string | null)[] }): Uint8Array;
    execute(input: Record<string, never>): Uint8Array;
    close(input: { type: 'S'; name: string }): Uint8Array;
    sync(): Uint8Array;
    query(text: string): Uint8Array;
  };
};
const defaultParsers = types.parsers as unknown as Record<number, Parser>;

/**
 * Statements that can change a cached statement's result shape or drop session statements, and
 * statistics refreshes: PostgreSQL keeps a prepared statement's plan across ANALYZE, so a plan made
 * before a table had statistics (PGLite has no autovacuum) would otherwise outlive the refresh.
 */
const SHAPE_CHANGING = /^\s*(?:ALTER|CREATE|DROP|DO|DISCARD|DEALLOCATE|ANALYZE|VACUUM)\b/i;
/** Of these, the ones that can run for a long time without a write (duringSilentWork). */
const MAY_WORK_SILENTLY = /^\s*(?:VACUUM|ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX)\b/i;
/** The same anywhere in a script that exec() runs. */
const SCRIPT_MAY_WORK_SILENTLY = /\b(?:VACUUM|ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX)\b/i;
const TRANSACTION_CONTROL = /^\s*(?:BEGIN|COMMIT|END|ROLLBACK|SAVEPOINT|RELEASE)\b/i;
/** Plan-cache errors that a fresh Parse resolves: changed result type, missing statement. */
const STALE_STATEMENT = new Set(['0A000', '26000']);

/** Raised when a withReservedConnection callback calls its engine instead of `conn`: that call would wait for the callback itself and never return. */
export class PgliteReservedReentryError extends Error {
  readonly code = 'pglite_reserved_reentry';
  constructor() {
    super('PGLite withReservedConnection: the callback called the engine while it holds the only connection; '
      + 'that call would wait for the callback itself and never return. Run the statement on the `conn` the callback receives.');
    this.name = 'PgliteReservedReentryError';
  }
}

/** Raised when a withReservedConnection `conn` runs a statement after its callback settled: the connection is no longer held, so the statement could land in another caller's transaction. */
export class PgliteReservationClosedError extends Error {
  readonly code = 'pglite_reservation_closed';
  constructor() {
    super('PGLite withReservedConnection: `conn` was used after its callback finished; the connection is no longer reserved. '
      + 'Run every statement on `conn` before the callback returns.');
    this.name = 'PgliteReservationClosedError';
  }
}

/** Raised when a withReservedConnection callback settles with a transaction still open on `conn`: the next caller would run inside it, so it is rolled back. */
export class PgliteReservationOpenTransactionError extends Error {
  readonly code = 'pglite_reservation_open_transaction';
  constructor() {
    super('PGLite withReservedConnection: the callback finished with a transaction still open on `conn`; it was rolled back. '
      + 'End every BEGIN with COMMIT or ROLLBACK before the callback returns.');
    this.name = 'PgliteReservationOpenTransactionError';
  }
}

/** Raised when a reservation could not roll back the transaction its callback left open: the connection still holds those writes, so this engine refuses every later statement until it reconnects. */
export class PgliteReservationCleanupError extends Error {
  readonly code = 'pglite_reservation_cleanup_failed';
  constructor(readonly rollbackError: unknown, readonly callbackError?: unknown) {
    super('PGLite withReservedConnection: the ROLLBACK of the transaction the callback left open failed, so its writes are still open on the connection. '
      + `This engine refuses every statement until it reconnects (disconnect, then connect). ROLLBACK error: ${String(rollbackError)}`, { cause: rollbackError });
    this.name = 'PgliteReservationCleanupError';
  }
}

/** Raised when a callback that holds a reservation on a later-created PGLite engine reserves an earlier one: two callers reserving two engines in opposite orders would wait for each other forever. */
export class PgliteReservationOrderError extends Error {
  readonly code = 'pglite_reservation_order';
  constructor() {
    super('PGLite: this reservation or transaction was started inside a reservation on a PGLite engine created after this one. '
      + 'They nest only from an earlier-created engine to a later one, so two callers can never wait for each other; reserve this engine first.');
    this.name = 'PgliteReservationOrderError';
  }
}

/** Raised when a withReservedConnection callback that runs inside its caller's own transaction (an engine-level BEGIN, or engine.transaction()) sends transaction control on `conn`: a COMMIT or ROLLBACK there would end the caller's transaction, saving writes the caller later rolls back or undoing writes the caller later commits. */
export class PgliteReservationCallerTransactionError extends Error {
  readonly code = 'pglite_reservation_caller_transaction';
  constructor() {
    super('PGLite withReservedConnection: the callback sent transaction control (BEGIN, START TRANSACTION, COMMIT, END, ROLLBACK, ABORT, SAVEPOINT, RELEASE or PREPARE TRANSACTION) on `conn` while its caller\'s own transaction '
      + '(an engine-level BEGIN, or engine.transaction()) is open; it would end or split that transaction. Reads and writes on `conn` run inside the caller\'s transaction: '
      + 'leave transaction control to the caller, or start the reservation outside the caller\'s transaction.');
    this.name = 'PgliteReservationCallerTransactionError';
  }
}

/** Raised when a call leaves a transaction open on the engine `gbrain serve` shares (a bare BEGIN): other clients' statements run between its statements, so they would join, and roll back with, that transaction. */
export class PgliteSharedTransactionError extends Error {
  readonly code = 'pglite_shared_transaction';
  constructor() {
    super('PGLite: this call left a transaction open (a bare BEGIN) on the engine gbrain serve shares between clients, so it was rolled back; another client\'s statement would have run inside it. '
      + 'Use engine.transaction() or withReservedConnection(), which keep other statements out until they end.');
    this.name = 'PgliteSharedTransactionError';
  }
}

/**
 * The PGlite 0.4 private members a reservation depends on. `_runExclusiveTransaction` is the mutex every
 * query, exec, sql and transaction call waits on; a PGlite upgrade that renames any of them must fail at
 * connect, not silently drop the reservation guarantees.
 */
export const PGLITE_PRIVATE_MEMBERS = ['_checkReady', '_runExclusiveQuery', '_runExclusiveTransaction'] as const;

/** Kept on the database itself, so the state dies with it: set when a reservation could not roll back its callback's writes. */
const BROKEN = Symbol('gbrain.pgliteReservationBroken');
/** Marks a database whose transaction mutex already rechecks the broken state. */
const GUARDED = Symbol('gbrain.pgliteBrokenRecheck');
type GuardedDatabase = ExclusiveDatabase & { [BROKEN]?: PgliteReservationCleanupError; [GUARDED]?: true };

/**
 * Makes every caller that waits for the database's transaction mutex recheck the broken state once it
 * holds the mutex: a statement queued behind a reservation before its cleanup ROLLBACK failed would
 * otherwise run inside the writes left open (a queued COMMIT saves them; a queued write is acknowledged,
 * then lost on close). PGlite's query, exec, sql and transaction all take this mutex on the instance.
 * The wrapper holds only the database (and the engine that owns it), never a cache, so it cannot keep a finished cache reachable.
 * Under the same mutex, an engine `gbrain serve` shares gives the event loop its turn (pglite-event-loop.ts), and a
 * transaction the call left open is rolled back before the next caller gets the connection (PgliteSharedTransactionError).
 */
function recheckBrokenUnderMutex(db: GuardedDatabase, owner: object): void {
  for (const member of PGLITE_PRIVATE_MEMBERS) {
    if (typeof db[member] !== 'function') {
      throw new Error(`PGLite: this PGlite build has no ${member}(), which withReservedConnection depends on. `
        + 'The installed @electric-sql/pglite version is not the one gbrain supports; reinstall gbrain\'s pinned version.');
    }
  }
  if (db[GUARDED]) return;
  db[GUARDED] = true;
  const runExclusive = db._runExclusiveTransaction;
  const nextTurn = eventLoopTurns(owner, () => db.isInTransaction());
  db._runExclusiveTransaction = function <T>(this: ExclusiveDatabase, fn: () => Promise<T>): Promise<T> {
    return runExclusive.call(this, () => {
      const broken = db[BROKEN];
      if (broken) return Promise.reject(broken);
      if (!sharesEventLoop(owner) || db.isInTransaction()) return fn();
      return (async () => {
        await nextTurn();
        const rollback = () => db.execProtocol(serialize.query('ROLLBACK'), { syncToFs: false });
        const result = await fn().catch(async (error: unknown) => {
          // A reservation that already broke the engine has reported it; otherwise only a ROLLBACK that left the writes open outranks the call's own error.
          if (!db[BROKEN]) await rollbackLeftOpen(db, rollback, error).catch((cleanup: unknown) => { if (cleanup instanceof PgliteReservationCleanupError) throw cleanup; });
          throw error;
        });
        if (await rollbackLeftOpen(db, rollback)) throw new PgliteSharedTransactionError();
        return result;
      })();
    }) as Promise<T>;
  };
}

/**
 * Under the transaction mutex: rolls back a transaction its holder left open; true when there was one.
 * A ROLLBACK that fails with the transaction still open breaks the engine (every later statement is
 * refused), since releasing the connection would let the next caller run inside, or commit, those writes.
 */
async function rollbackLeftOpen(db: GuardedDatabase, rollback: () => Promise<unknown>, callbackError?: unknown): Promise<boolean> {
  if (!db.isInTransaction()) return false;
  try {
    await db._runExclusiveQuery(async () => { await rollback(); await db.syncToFs(); });
  } catch (error) {
    if (!db.isInTransaction()) throw error;
    throw db[BROKEN] = new PgliteReservationCleanupError(error, callbackError);
  }
  return true;
}

/** The index after whitespace, empty statements (`;`), `--` comments and nested `/* *\/` comments, as PostgreSQL's lexer skips them. */
function skipTrivia(sql: string, from: number): number {
  let i = from;
  for (;;) {
    while (i < sql.length && /[ \t\n\r\f\v;]/.test(sql[i])) i++;
    if (sql.startsWith('--', i)) {
      // PostgreSQL ends a line comment at either newline character.
      const end = sql.slice(i).search(/[\n\r]/);
      i = end < 0 ? sql.length : i + end + 1;
    } else if (sql.startsWith('/*', i)) {
      let depth = 0;
      while (i < sql.length) {
        if (sql.startsWith('/*', i)) { depth++; i += 2; } else if (sql.startsWith('*/', i)) { depth--; i += 2; if (depth === 0) break; } else i++;
      }
    } else return i;
  }
}

/**
 * The whole word (a PostgreSQL identifier or keyword) at `from` after any trivia, upper-cased, and the index after it.
 * PostgreSQL's lexer continues a name with any non-ASCII character, so `transaction` followed by an accent is a name,
 * and it matches keywords after folding ASCII letters only, so `tranſaction` (a long s) is not TRANSACTION.
 */
function keywordAt(sql: string, from: number): [string, number] {
  const start = skipTrivia(sql, from);
  const word = /^[A-Za-z_\u0080-\u{10FFFF}][A-Za-z0-9_$\u0080-\u{10FFFF}]*/u.exec(sql.slice(start))?.[0] ?? '';
  return [word.replace(/[a-z]+/g, (letters) => letters.toUpperCase()), start + word.length];
}

const TRANSACTION_CONTROL_KEYWORDS = new Set(['BEGIN', 'START', 'COMMIT', 'END', 'ROLLBACK', 'ABORT', 'SAVEPOINT', 'RELEASE']);
const TRANSACTION_END_KEYWORDS = new Set(['COMMIT', 'END', 'ROLLBACK', 'ABORT']);

/**
 * PREPARE TRANSACTION, given the index after a leading PREPARE. TRANSACTION is an unreserved keyword, so
 * `PREPARE transaction AS ...` and `PREPARE transaction (int) AS ...` prepare a statement named transaction;
 * anything else after TRANSACTION (a string literal, nothing, something unrecognised) is read as PREPARE TRANSACTION.
 */
function isPrepareTransaction(sql: string, afterPrepare: number): boolean {
  const [second, afterSecond] = keywordAt(sql, afterPrepare);
  if (second !== 'TRANSACTION') return false;
  const [third, afterThird] = keywordAt(sql, afterSecond);
  return third !== 'AS' && !(third === '' && sql[afterThird] === '(');
}

/** Transaction control, after any leading trivia (START only ever starts START TRANSACTION). */
function isTransactionControl(sql: string): boolean {
  const [first, next] = keywordAt(sql, 0);
  return TRANSACTION_CONTROL_KEYWORDS.has(first) || (first === 'PREPARE' && isPrepareTransaction(sql, next));
}

/** A statement that ends a transaction, after any leading trivia: a stale-plan failure here has already ended it, so it is never retried. */
function endsTransaction(sql: string): boolean {
  const [first, next] = keywordAt(sql, 0);
  return TRANSACTION_END_KEYWORDS.has(first) || (first === 'PREPARE' && isPrepareTransaction(sql, next));
}

type Execute = <R>(sql: string, params?: unknown[]) => Promise<R[]>;

/** A reserved `conn` runner for a callback inside its caller's own transaction: reads and writes run in it, transaction control is refused. */
export function inCallerTransaction(execute: Execute): Execute {
  return (sql, params) => isTransactionControl(sql) ? Promise.reject(new PgliteReservationCallerTransactionError()) : execute(sql, params);
}

/**
 * Runs `fn` with a `conn` that lives only while `fn` runs: a statement sent
 * after `fn` settles is refused with PgliteReservationClosedError, and one
 * sent before is awaited here, so none runs after the caller moves on.
 */
export async function untilSettled<T>(lifetime: { held: boolean }, execute: Execute, fn: (conn: ReservedConnection) => Promise<T>): Promise<T> {
  const inflight = new Set<Promise<unknown>>();
  const executeRaw = async <R,>(sql: string, params?: unknown[]) => {
    if (!lifetime.held) throw new PgliteReservationClosedError();
    const statement = execute<R>(sql, params);
    inflight.add(statement);
    try { return await statement; } finally { inflight.delete(statement); }
  };
  try { return await fn({ executeRaw }); }
  finally {
    lifetime.held = false;
    while (inflight.size > 0) await Promise.allSettled([...inflight]);
  }
}

/** `cache` is cleared when the reservation ends, so a timer the callback left behind cannot keep the database reachable. */
type Reservation = { cache: PgliteStatementCache | null; held: boolean };
/** Every reservation whose callback encloses this async context, outermost first; `held` ends with each callback. */
const reservations = new AsyncLocalStorage<readonly Reservation[]>();
/** The handle methods that wait for PGlite's transaction mutex, which a reservation holds. */
const MUTEX_ENTRY = new Set<string | symbol>(['query', 'exec', 'transaction', 'runExclusive']);

/** PGlite's parseResults for one statement, with parsers resolved once per prepared statement. */
function results(columns: Column[], messages: BackendMessage[]): Results {
  const rows: Record<string, unknown>[] = [];
  let affectedRows = 0;
  let completed = false;
  for (const message of messages) {
    if (message.name === 'dataRow') rows.push(Object.fromEntries(message.fields!.map((value, index) => {
      const column = columns[index];
      return [column.name, value === null || !column.parse ? value : column.parse(value as string, column.dataTypeID)];
    })));
    else if (message.name === 'commandComplete') {
      const [command, first, second] = message.text!.split(' ');
      affectedRows += command === 'INSERT' ? parseInt(second, 10)
        : ['UPDATE', 'DELETE', 'COPY', 'MERGE'].includes(command) ? parseInt(first, 10) : 0;
      completed = true;
    }
  }
  const fields = columns.map(({ name, dataTypeID }) => ({ name, dataTypeID }));
  return (completed ? { rows, fields, affectedRows } : { affectedRows: 0, rows: [], fields: [] }) as Results;
}

function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

/**
 * Named server-side statements for PGLite, the plan cache postgres.js already
 * gives the Postgres engine. PGlite's query() parses, plans, and describes
 * every call as an unnamed statement over five protocol round trips; a
 * statement seen twice is prepared once and later runs as one Bind/Execute/Sync
 * batch. PostgreSQL still replans on invalidation and rejects a changed result
 * shape, which drops the entry. Shape-changing SQL, ANALYZE and VACUUM clear the cache.
 */
export class PgliteStatementCache {
  private static created = 0;
  /** Creation order: the lock order reservations nest in. */
  private readonly order = ++PgliteStatementCache.created;
  /** Set when a reservation could not roll back its callback's transaction; every later statement is refused, including ones already queued for the mutex. */
  private get broken(): PgliteReservationCleanupError | undefined { return (this.db as GuardedDatabase)[BROKEN]; }
  private statements = new Map<string, Statement>();
  private seen = new Set<string>();
  private retired: string[] = [];
  private next = 0;

  constructor(private readonly db: PGlite, private readonly capacity = 256, owner: object = db) {
    recheckBrokenUnderMutex(db as GuardedDatabase, owner);
  }

  /** Route a PGlite handle's query/exec through the cache; transaction handles skip the outer mutex. */
  attach<T extends PGlite | Transaction>(handle: T, inTransaction: boolean): T {
    const query = handle.query.bind(handle);
    const exec = handle.exec.bind(handle);
    return new Proxy(handle, {
      get: (target, key) => {
        const value = this.handleMember(target, key, inTransaction, query, exec);
        if (inTransaction || !MUTEX_ENTRY.has(key) || typeof value !== 'function') return value;
        // Checked when called, not when read: a method saved before a reservation must not queue behind it.
        return (...args: unknown[]) => {
          const refusal = this.refusal();
          if (refusal) return Promise.reject(refusal);
          noteQuery()?.();
          return (value as (...a: unknown[]) => unknown)(...args);
        };
      },
    }) as T;
  }

  /** The proxied handle's member: query/exec through the cache, everything else from the handle. */
  private handleMember(target: PGlite | Transaction, key: string | symbol, inTransaction: boolean,
    query: (sql: string, params?: never[], options?: never) => Promise<Results>, exec: (sql: string, options?: never) => Promise<Results[]>): unknown {
    // An instance override (test seams, wrappers) owns the call; the
    // cache still serves whatever it delegates to through this proxy.
    if (!inTransaction && (key === 'query' || key === 'exec') && Object.hasOwn(target, key)) {
      return (Reflect.get(target, key, target) as (...args: unknown[]) => unknown).bind(target);
    }
    if (key === 'query') return (sql: string, params?: unknown[], options?: unknown) =>
      options !== undefined || (inTransaction && (target as Transaction).closed)
        ? this.observe(sql, () => query(sql, params as never[], options as never))
        : this.query(sql, params ?? [], inTransaction, () => query(sql, params as never[]));
    if (key === 'exec') return (sql: string, options?: unknown) => {
      if (!TRANSACTION_CONTROL.test(sql)) this.clear();
      const run = () => exec(sql, options as never);
      return SCRIPT_MAY_WORK_SILENTLY.test(sql) ? duringSilentWork(run) : run();
    };
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  }

  /** Why a call that waits for the transaction mutex must not run now: the engine is broken, or the caller's own reservation holds the mutex. */
  private refusal(): Error | undefined {
    return this.broken ?? (this.reentered() ? new PgliteReservedReentryError() : undefined);
  }

  clear(): void {
    for (const statement of this.statements.values()) this.retired.push(statement.name);
    this.statements.clear();
    this.seen.clear();
  }

  private observe<R>(sql: string, run: () => Promise<R>): Promise<R> {
    return SHAPE_CHANGING.test(sql) ? this.changeShape(sql, run) : run();
  }

  private changeShape<R>(sql: string, run: () => Promise<R>): Promise<R> {
    this.clear();
    return MAY_WORK_SILENTLY.test(sql) ? duringSilentWork(run) : run();
  }

  private async query(sql: string, params: unknown[], inTransaction: boolean, unnamed: () => Promise<Results>): Promise<Results> {
    if (SHAPE_CHANGING.test(sql)) return this.changeShape(sql, unnamed);
    if (!this.statements.has(sql) && !this.seen.has(sql)) {
      if (this.seen.size >= this.capacity * 4) this.seen.clear();
      this.seen.add(sql);
      return unnamed();
    }
    const db = this.db as ExclusiveDatabase;
    const run = () => db._runExclusiveQuery(async () => {
      let result: Results;
      try { result = await this.execute(sql, params); }
      catch (error) {
        if (!STALE_STATEMENT.has(String((error as { code?: unknown }).code))) throw error;
        this.forget(sql);
        if (inTransaction) throw error;
        result = await this.execute(sql, params);
      }
      if (!inTransaction) await db.syncToFs();
      return result;
    });
    if (inTransaction) return run();
    await db._checkReady();
    return db._runExclusiveTransaction(run);
  }

  /**
   * PGLite's withReservedConnection. With one connection, reserving it means
   * holding it: callers send their own BEGIN ... COMMIT on `conn` (the backfill
   * batch writer), so no other caller's statement may run until `fn` settles,
   * or it would land inside that transaction (an error there aborts it, and
   * the caller's COMMIT then reports success after a rollback; a ROLLBACK
   * would undo the other caller's write). `fn` holds PGlite's transaction
   * mutex, the lane every other `query`, `exec` and `transaction` waits on;
   * its statements take only the query mutex. `fn` must use only `conn`: a
   * call into the engine from `fn` (or from another engine's reservation
   * nested in it) would wait for `fn` itself, so it is refused with
   * PgliteReservedReentryError (refuseReentry, attach); `conn` used after
   * `fn` settles is refused (untilSettled), and a transaction `fn` leaves open
   * is rolled back before release (PgliteReservationOpenTransactionError); a
   * transaction already open when `fn` starts (an engine-level BEGIN) belongs
   * to its caller and is left alone: `fn`'s reads and writes run inside it, and
   * transaction control on `conn` is refused (PgliteReservationCallerTransactionError).
   * If that ROLLBACK fails, the engine refuses every later statement, including
   * ones already waiting for the connection (PgliteReservationCleanupError). Reservations nest
   * only in engine creation order (PgliteReservationOrderError), so two
   * callers reserving two engines cannot wait for each other.
   */
  async reserve<T>(fn: (conn: ReservedConnection) => Promise<T>): Promise<T> {
    const db = this.db as ExclusiveDatabase;
    if (this.broken) throw this.broken;
    // Finished ancestors refuse nothing; dropping them keeps a recurring worker from accumulating every past reservation.
    const enclosing = (reservations.getStore() ?? []).filter(ancestor => ancestor.held);
    this.refuseOutOfOrder();
    noteQuery()?.();
    await db._checkReady();
    const reservation: Reservation = { cache: this, held: true };
    const execute = <R,>(sql: string, params?: unknown[]) => db._runExclusiveQuery(async () => {
      const result = await this.reservedStatement(sql, params ?? []);
      await db.syncToFs();
      return result.rows as R[];
    });
    try {
      return await db._runExclusiveTransaction(() => reservations.run([...enclosing, reservation], async () => {
        // A transaction open before fn started is its caller's (an engine-level BEGIN); fn runs inside it, as it always did.
        const ownsTransactions = !db.isInTransaction();
        const rollback = () => this.executeUnnamed('ROLLBACK', []);
        // Its statements run inside that transaction; ending or splitting it is the caller's call (PgliteReservationCallerTransactionError).
        const result = await untilSettled(reservation, ownsTransactions ? execute : inCallerTransaction(execute), fn).catch(async (error: unknown) => {
          // Only a ROLLBACK that left the writes open outranks the callback's own error.
          if (ownsTransactions) await rollbackLeftOpen(db, rollback, error).catch((cleanup: unknown) => { if (cleanup instanceof PgliteReservationCleanupError) throw cleanup; });
          throw error;
        });
        if (ownsTransactions && await rollbackLeftOpen(db, rollback)) throw new PgliteReservationOpenTransactionError();
        return result;
      }));
    } finally { reservation.held = false; reservation.cache = null; }
  }

  /**
   * Throws PgliteReservationOrderError when the caller holds a reservation on a later-created engine:
   * reserving this engine (or opening a transaction on it) there could wait on a caller that holds this
   * engine and waits for that one. Engines check it before their own queues (the checkpoint guard).
   */
  refuseOutOfOrder(): void {
    if (reservations.getStore()?.some(ancestor => ancestor.held && (ancestor.cache?.order ?? 0) > this.order)) throw new PgliteReservationOrderError();
  }

  /** Throws when a call into the engine must not queue: the engine is broken (PgliteReservationCleanupError), or the caller's own reservation holds the connection (PgliteReservedReentryError). */
  refuseReentry(): void {
    const refusal = this.refusal();
    if (refusal) throw refusal;
  }

  private reentered(): boolean {
    return reservations.getStore()?.some(reservation => reservation.held && reservation.cache === this) ?? false;
  }

  /** One statement on the reserved lane: the cached path for SQL seen before, else an unnamed statement (what PGlite's query() sends). */
  private async reservedStatement(sql: string, params: unknown[]): Promise<Results> {
    if (SHAPE_CHANGING.test(sql)) return this.changeShape(sql, () => this.executeUnnamed(sql, params));
    if (!this.statements.has(sql) && !this.seen.has(sql)) {
      if (this.seen.size >= this.capacity * 4) this.seen.clear();
      this.seen.add(sql);
      return this.executeUnnamed(sql, params);
    }
    try { return await this.execute(sql, params); }
    catch (error) {
      if (!STALE_STATEMENT.has(String((error as { code?: unknown }).code))) throw error;
      this.forget(sql);
      // Inside the caller's own transaction the error has already aborted it: report it, as a transaction handle does.
      // In autocommit nothing ran, so a fresh Parse retries it, as the root handle does. A failed COMMIT has already
      // rolled its transaction back, so it is reported, never sent again on the idle connection.
      if (endsTransaction(sql) || (this.db as ExclusiveDatabase).isInTransaction()) throw error;
      return this.execute(sql, params);
    }
  }

  private async executeUnnamed(sql: string, params: unknown[]): Promise<Results> {
    const statement = await this.describe('', sql, []);
    return this.run(statement, sql, params);
  }

  private forget(sql: string): void {
    const statement = this.statements.get(sql);
    if (!statement) return;
    this.statements.delete(sql);
    this.retired.push(statement.name);
  }

  private async prepare(sql: string): Promise<Statement> {
    const cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
      this.statements.set(sql, cached);
      return cached;
    }
    if (this.statements.size >= this.capacity) this.forget(this.statements.keys().next().value!);
    const statement = await this.describe(`gbrain_s${++this.next}`, sql, this.retired.splice(0));
    this.statements.set(sql, statement);
    return statement;
  }

  /** Parses `sql` as statement `name` ('' is the unnamed statement) and reads its parameter and result types; closes `retired` first. */
  private async describe(name: string, sql: string, retired: string[]): Promise<Statement> {
    const parts = retired.map(old => serialize.close({ type: 'S', name: old }));
    parts.push(serialize.parse({ name, text: sql }), serialize.describe({ type: 'S', name }), serialize.sync());
    const { messages } = await this.protocol(concat(parts), sql, []);
    const parsers = this.db.parsers as unknown as Record<number, Parser>;
    const fields = (messages.find(message => message.name === 'rowDescription')?.fields ?? []) as Field[];
    return { name,
      paramTypes: messages.find(message => message.name === 'parameterDescription')?.dataTypeIDs ?? [],
      columns: fields.map(({ name: column, dataTypeID }) => ({ name: column, dataTypeID,
        parse: parsers[dataTypeID] ?? defaultParsers[dataTypeID] })) };
  }

  private async execute(sql: string, params: unknown[]): Promise<Results> {
    return this.run(await this.prepare(sql), sql, params);
  }

  /** Binds and executes a parsed statement. */
  private async run(statement: Statement, sql: string, params: unknown[]): Promise<Results> {
    const serializers = this.db.serializers;
    const values = params.map((param, index) => {
      if (param === null || param === undefined) return null;
      const serializeParam = serializers[statement.paramTypes[index]];
      return serializeParam ? serializeParam(param) : String(param);
    });
    const { messages } = await this.protocol(concat([serialize.bind({ statement: statement.name, values }),
      serialize.execute({}), serialize.sync()]), sql, params);
    return results(statement.columns, messages);
  }

  private async protocol(message: Uint8Array, sql: string, params: unknown[]): Promise<{ messages: BackendMessage[] }> {
    try { return await this.db.execProtocol(message, { syncToFs: false }) as { messages: BackendMessage[] }; }
    catch (error) {
      // Same diagnostic fields PGlite's own query() attaches to a DatabaseError.
      if (error && typeof error === 'object' && 'code' in error) Object.assign(error, { query: sql, params, queryOptions: undefined });
      throw error;
    }
  }
}

/**
 * Codec setup after connect. PGlite copies `db.parsers` into a fresh object for every query result. Its
 * array-type init registers one parser per composite (table row) array type,
 * most of the map in a gbrain schema, and gbrain never selects those arrays;
 * the per-query copy then dominated short statements. Their values would only
 * have been split into unparsed strings, so drop them. Then install the
 * Buffer bytea codec below.
 */
export async function configurePgliteCodecs(db: PGlite): Promise<void> {
  const { rows } = await db.query<{ oid: number }>(`SELECT a.oid::int AS oid FROM pg_type a
    JOIN pg_type e ON e.oid=a.typelem WHERE a.typcategory='A' AND e.typtype='c'`);
  for (const { oid } of rows) delete db.parsers[oid];
  useBufferByteaCodec(db);
  useUtcBareDateTimestamptzCodec(db);
}

const BARE_ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Align PGLite's timestamptz (OID 1184) binding with postgres.js: bare
 * `YYYY-MM-DD` strings bind as UTC midnight instead of midnight in PGLite's
 * session TimeZone (which inherits the host UTC offset). PGLite's
 * `timestamptz[]` serializer (OID 1185) reads `this.serializers[1184]` at
 * call time, so array parameters inherit this automatically. Explicit offsets,
 * microsecond strings, Date objects, epoch numbers, and PostgreSQL keywords
 * pass through PGLite's default serializer unchanged, and impossible calendar
 * dates still reach PostgreSQL for strict rejection without JS Date rollover.
 */
function useUtcBareDateTimestamptzCodec(db: PGlite): void {
  const fallback = types.serializers[types.TIMESTAMPTZ] as (value: unknown) => string;
  db.serializers[types.TIMESTAMPTZ] = (value: unknown) =>
    typeof value === 'string' && BARE_ISO_DATE_RE.test(value) ? `${value}T00:00:00.000Z` : fallback(value);
}

/**
 * PGlite's bytea codec walks every byte through a JS array of two-character
 * strings (serialize) or a substring per byte (parse): a 4 MiB segment-text
 * batch allocated ~250 MB of garbage per statement. Buffer's hex codec writes
 * the same hex text in one pass. A parsed value is a Uint8Array over its own
 * buffer, as before.
 */
function useBufferByteaCodec(db: PGlite): void {
  db.serializers[types.BYTEA] = (value: unknown) => {
    if (!(value instanceof Uint8Array)) throw new Error('Invalid input for bytea type');
    return `\\x${Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('hex')}`;
  };
  (db.parsers as unknown as Record<number, Parser>)[types.BYTEA] = (value: string) => {
    const bytes = Buffer.from(value.slice(2), 'hex');
    return bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength ? new Uint8Array(bytes.buffer) : new Uint8Array(bytes);
  };
}
