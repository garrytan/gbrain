import { AsyncLocalStorage } from 'node:async_hooks';
import { protocol, types, type PGlite, type Results, type Transaction } from '@electric-sql/pglite';
import type { ReservedConnection } from './engine.ts';

type Field = { name: string; dataTypeID: number };
type BackendMessage = { name: string; dataTypeIDs?: number[]; fields?: (Field | string | null)[]; text?: string };
type Parser = (value: string, typeId: number) => unknown;
type ExclusiveDatabase = PGlite & {
  _checkReady(): Promise<void>;
  _runExclusiveQuery<T>(fn: () => Promise<T>): Promise<T>;
  _runExclusiveTransaction<T>(fn: () => Promise<T>): Promise<T>;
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
  };
};
const defaultParsers = types.parsers as unknown as Record<number, Parser>;

/**
 * Statements that can change a cached statement's result shape or drop session statements, and
 * statistics refreshes: PostgreSQL keeps a prepared statement's plan across ANALYZE, so a plan made
 * before a table had statistics (PGLite has no autovacuum) would otherwise outlive the refresh.
 */
const SHAPE_CHANGING = /^\s*(?:ALTER|CREATE|DROP|DO|DISCARD|DEALLOCATE|ANALYZE|VACUUM)\b/i;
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

type Execute = <R>(sql: string, params?: unknown[]) => Promise<R[]>;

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

type Reservation = { cache: PgliteStatementCache; held: boolean };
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
  private statements = new Map<string, Statement>();
  private seen = new Set<string>();
  private retired: string[] = [];
  private next = 0;

  constructor(private readonly db: PGlite, private readonly capacity = 256) {}

  /** Route a PGlite handle's query/exec through the cache; transaction handles skip the outer mutex. */
  attach<T extends PGlite | Transaction>(handle: T, inTransaction: boolean): T {
    const query = handle.query.bind(handle);
    const exec = handle.exec.bind(handle);
    return new Proxy(handle, {
      get: (target, key) => {
        if (!inTransaction && MUTEX_ENTRY.has(key) && this.reentered()) return () => Promise.reject(new PgliteReservedReentryError());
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
          return exec(sql, options as never);
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as T;
  }

  clear(): void {
    for (const statement of this.statements.values()) this.retired.push(statement.name);
    this.statements.clear();
    this.seen.clear();
  }

  private observe<R>(sql: string, run: () => Promise<R>): Promise<R> {
    if (SHAPE_CHANGING.test(sql)) this.clear();
    return run();
  }

  private async query(sql: string, params: unknown[], inTransaction: boolean, unnamed: () => Promise<Results>): Promise<Results> {
    if (SHAPE_CHANGING.test(sql)) { this.clear(); return unnamed(); }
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
   * is rolled back before release (PgliteReservationOpenTransactionError).
   */
  async reserve<T>(fn: (conn: ReservedConnection) => Promise<T>): Promise<T> {
    const db = this.db as ExclusiveDatabase;
    await db._checkReady();
    const reservation: Reservation = { cache: this, held: true };
    const execute = <R,>(sql: string, params?: unknown[]) => db._runExclusiveQuery(async () => {
      const result = await this.reservedStatement(sql, params ?? []);
      await db.syncToFs();
      return result.rows as R[];
    });
    // Finished ancestors refuse nothing; dropping them keeps a recurring worker from accumulating every past reservation.
    const enclosing = (reservations.getStore() ?? []).filter(ancestor => ancestor.held);
    try {
      return await db._runExclusiveTransaction(() => reservations.run([...enclosing, reservation], async () => {
        const result = await untilSettled(reservation, execute, fn).catch(async (error: unknown) => {
          await this.rollbackLeftOpen().catch(() => {});
          throw error;
        });
        if (await this.rollbackLeftOpen()) throw new PgliteReservationOpenTransactionError();
        return result;
      }));
    } finally { reservation.held = false; }
  }

  /** Under a held reservation: rolls back a transaction its callback left open; true when there was one. */
  private async rollbackLeftOpen(): Promise<boolean> {
    const db = this.db as ExclusiveDatabase;
    if (!db.isInTransaction()) return false;
    await db._runExclusiveQuery(async () => { await this.executeUnnamed('ROLLBACK', []); await db.syncToFs(); });
    return true;
  }

  /** Throws PgliteReservedReentryError when called from a running reservation's callback (callers that queue before reaching the handle). */
  refuseReentry(): void {
    if (this.reentered()) throw new PgliteReservedReentryError();
  }

  private reentered(): boolean {
    return reservations.getStore()?.some(reservation => reservation.held && reservation.cache === this) ?? false;
  }

  /** One statement on the reserved lane: the cached path for SQL seen before, else an unnamed statement (what PGlite's query() sends). */
  private async reservedStatement(sql: string, params: unknown[]): Promise<Results> {
    if (SHAPE_CHANGING.test(sql)) { this.clear(); return this.executeUnnamed(sql, params); }
    if (!this.statements.has(sql) && !this.seen.has(sql)) {
      if (this.seen.size >= this.capacity * 4) this.seen.clear();
      this.seen.add(sql);
      return this.executeUnnamed(sql, params);
    }
    try { return await this.execute(sql, params); }
    catch (error) {
      if (!STALE_STATEMENT.has(String((error as { code?: unknown }).code))) throw error;
      // Inside the caller's own transaction the error has already aborted it: report it, as a transaction handle does.
      this.forget(sql);
      throw error;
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
