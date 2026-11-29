/**
 * The own-write count on Postgres: for an outermost transaction the shadow wrapper follows, the tuple inserts, updates
 * and deletes it adds to each sealed relation's write counters (docs/designs/SHADOW_OWN_WRITE_CREDIT.md).
 *
 * The shadow seal (src/shadow/seal.ts) proves nobody else wrote a copied relation since the follower's verified point:
 * the write counters (`pg_stat_user_tables.n_tup_ins/upd/del`) must have moved by exactly the writes the follower
 * applied. A transaction the wrapper follows asks for its count (`OWN_WRITE_COUNT` on its options). Inside the
 * caller's transaction, the count reads the transaction's own counters (`pg_stat_get_xact_tuples_*`) once before the
 * callback runs (START) and once after it resolved (END). END - START is what the transaction adds to the global
 * counters when it commits: earlier unflushed counts of the same backend are in both reads and cancel out, and savepoint
 * rollbacks, upserts, cascades and trigger writes are in both the transaction counters and the global ones.
 *
 * Each read runs in a savepoint of its own (`SAVEPOINT gbrain_owc_<n>`, the read, `RELEASE`), sent with the driver's
 * `aside` (vendor/postgres: a failure that is not the caller's), so a read never holds a savepoint across a caller
 * statement and a failed read (42501 under SET LOCAL ROLE included) is rolled back to its savepoint without touching
 * the caller's work. Names use their own prefix and counter, never the driver's `s<n>` savepoints. END is not sent when
 * the callback rejected or a statement of the transaction failed (`failed()`): the caller's own error and rollback
 * reach the caller unchanged. END asks for the next stats flush to be forced (`pg_stat_force_next_flush`, Postgres
 * 15+), which the backend runs before it answers COMMIT, so a count is booked only once the global counters hold it.
 * The count sends no BEGIN or COMMIT of its own and parses no statement text.
 *
 * A count is handed back (`OwnWriteRequest.counts`) only when both reads succeeded on one backend in one transaction
 * (same pid and `now()`) of the database the count was turned on for, and no difference is negative; anything else
 * leaves it null, and the seal then refuses. The caller (src/shadow/wrapper.ts) books it only once the transaction
 * committed and its follow batch was published, and only for the relations the follower applies.
 *
 * Off by default: `PostgresEngine.countOwnWrites` turns it on for one engine.
 */
import type postgres from '#postgres';
import type { TransactionOptions } from '../engine.ts';

type Sql = ReturnType<typeof postgres>;
export type OwnCounts = [ins: bigint, upd: bigint, del: bigint];

/**
 * Own committed counts in buckets. A bucket is the mark count when its transaction opened (before BEGIN was sent), so
 * `since(k)` holds only transactions that opened after the `mark()` that returned `k`: each of them wrote after
 * whatever the caller read before calling `mark()`.
 */
export class OwnWriteLedger {
  private marks = 0;
  private readonly buckets = new Map<number, Map<string, OwnCounts>>();

  /**
   * `oids`: the relation each name meant when the count started, by name. Counts are read by these oids, so a name
   * renamed away or dropped and created again since still collects the old relation's counts: the seal compares.
   */
  constructor(readonly oids: ReadonlyMap<string, string> = new Map()) {}

  /** The bucket a transaction opening now belongs to. */
  open(): number { return this.marks; }

  /** A new mark; call it right after the read the later counts are measured from returned. */
  mark(): number { return ++this.marks; }

  commit(bucket: number, counts: ReadonlyMap<string, OwnCounts>): void {
    let into = this.buckets.get(bucket);
    for (const [name, c] of counts) {
      if (c[0] === 0n && c[1] === 0n && c[2] === 0n) continue;
      if (!into) this.buckets.set(bucket, into = new Map());
      const was = into.get(name) ?? [0n, 0n, 0n];
      into.set(name, [was[0] + c[0], was[1] + c[1], was[2] + c[2]]);
    }
  }

  /** The own counts of every transaction that opened after mark `k`, by relation name; a relation with none is absent. */
  since(k: number): Map<string, OwnCounts> {
    const out = new Map<string, OwnCounts>();
    for (const [bucket, counts] of this.buckets) {
      if (bucket < k) continue;
      for (const [name, c] of counts) {
        const was = out.get(name) ?? [0n, 0n, 0n];
        out.set(name, [was[0] + c[0], was[1] + c[1], was[2] + c[2]]);
      }
    }
    return out;
  }

  /** Drops the buckets below mark `k`; `since` of an older mark then falls short, which only makes a seal refuse. */
  forget(k: number): void {
    for (const bucket of [...this.buckets.keys()]) if (bucket < k) this.buckets.delete(bucket);
  }
}

/** The transaction option that asks for the count; internal (not part of TransactionOptions' public shape). */
export const OWN_WRITE_COUNT: unique symbol = Symbol('gbrain.ownWriteCount');

/** One transaction's request: the engine sets `counts` (by relation name) before COMMIT, or leaves it null. */
export interface OwnWriteRequest {
  counts: Map<string, OwnCounts> | null;
  /** The backend pid and transaction start (`now()`) the counts were read in, for diagnostics and the census test. */
  backend?: { pid: string; at: string };
}

export type CountedTransactionOptions = TransactionOptions & { [OWN_WRITE_COUNT]?: OwnWriteRequest };

/** The two members the vendored driver adds to a transaction handle (vendor/postgres/src/index.js `scope`). */
interface CountingHandle {
  aside: (strings: TemplateStringsArray, ...args: unknown[]) => Promise<unknown>;
  failed: () => boolean;
}

/**
 * Which database a reading came from: the server's start time and the database's oid. Relation oids are per database,
 * and a database cloned from a template keeps its template's, so a count read on another database (a direct URL that
 * names a clone) could match the seal's relations by oid alone.
 */
// engine-sql-ok: Postgres statistics reads for the own-write count; PGLite keeps no write counters and never counts
const DATABASE_IDENTITY = `pg_catalog.pg_postmaster_start_time()::text || '/' || (SELECT d.oid::text FROM pg_catalog.pg_database d
    WHERE d.datname = pg_catalog.current_database())`;
// engine-sql-ok: Postgres statistics reads for the own-write count; PGLite keeps no write counters and never counts
const COUNTS_SELECT = `SELECT pg_catalog.pg_backend_pid()::text AS pid, pg_catalog.now()::text AS at, ${DATABASE_IDENTITY} AS db,
  pg_catalog.string_agg(pg_catalog.pg_stat_get_xact_tuples_inserted(u.r)::text || ',' || pg_catalog.pg_stat_get_xact_tuples_updated(u.r)::text
    || ',' || pg_catalog.pg_stat_get_xact_tuples_deleted(u.r)::text, ';' ORDER BY u.o) AS c`;
const COUNTS_FROM = ' FROM pg_catalog.unnest(';
const COUNTS_TAIL = '::text::oid[]) WITH ORDINALITY AS u(r, o)';
/**
 * END forces the next stats flush with a plain call: a role that may not make it (SET LOCAL ROLE) fails the read
 * inside its savepoint (42501), which rolls back to the savepoint and leaves the transaction uncounted.
 */
// engine-sql-ok: Postgres statistics reads for the own-write count; PGLite keeps no write counters and never counts
const FORCED_FLUSH = '(SELECT pg_catalog.pg_stat_force_next_flush()) IS NULL AS f';
const START_STRINGS = template([`${COUNTS_SELECT}${COUNTS_FROM}`, COUNTS_TAIL]);
const END_STRINGS = template([`${COUNTS_SELECT}, ${FORCED_FLUSH}${COUNTS_FROM}`, COUNTS_TAIL]);
/** The reserved savepoint prefix; the driver names its own `s<n>`. */
export const OWN_SAVEPOINT_PREFIX = 'gbrain_owc_';
const OWN_CONTROL = new RegExp(`^(?:SAVEPOINT|RELEASE SAVEPOINT) ${OWN_SAVEPOINT_PREFIX}\\d+$`);
const START_TEXT = statementText(START_STRINGS);
/** Process-wide: savepoint names never repeat, whichever engine or transaction reads. */
let savepoints = 0;

function template(strings: string[]): TemplateStringsArray {
  return Object.assign([...strings], { raw: [...strings] }) as unknown as TemplateStringsArray;
}

/** The text postgres.js hands an `early`/`first` test (vendor/postgres/src/index.js: `$n` for each argument). */
function statementText(strings: readonly string[]): string {
  return strings.reduce((a, s, i) => a + '$' + i + s);
}

/** START's statements, which may go behind BEGIN before its answer: none writes, and in autocommit they only fail. */
function ownStart(text: string): boolean {
  return text === START_TEXT || OWN_CONTROL.test(text);
}

interface Reading { pid: string; at: string; db: string; c: string | null; f?: boolean }

function settled(p: Promise<unknown>): Promise<{ ok: true; value: unknown } | { ok: false }> {
  return p.then(value => ({ ok: true as const, value }), () => ({ ok: false as const }));
}

/** Counts one engine's outermost followed transactions. Instance state only: one counter per engine. */
export class OwnWriteCounter {
  readonly ledger: OwnWriteLedger;
  /** Diagnostics: transactions that got a count, and ones that asked and did not. */
  counted = 0;
  dropped = 0;
  private readonly oidList: string;

  /**
   * `relations`: the relations to count, as `[name, oid]`. `database`: the identity of the database they were read on
   * (DATABASE_IDENTITY); a transaction that ran on any other database gets no count.
   */
  constructor(private readonly relations: ReadonlyArray<readonly [name: string, oid: string]>, private readonly database: string) {
    this.oidList = `{${relations.map(([, oid]) => oid).join(',')}}`;
    this.ledger = new OwnWriteLedger(new Map(relations));
  }

  /**
   * The count for one outermost transaction on `pool` with `opts`, or null when it did not ask. `opts` comes back with
   * pipelining tests that also accept START's statements, so START goes behind BEGIN as the caller's first statement
   * would have; `around` runs the callback between START and END. Only a pool's transaction is counted: a reserved
   * connection's (`withReservedConnection`'s `conn.transaction`, a lane the follower is not sent) never is.
   */
  transaction(opts: CountedTransactionOptions | undefined, pool: unknown): { opts: TransactionOptions; around: <T>(handle: unknown, run: () => Promise<T>) => Promise<T> } | null {
    const req = opts?.[OWN_WRITE_COUNT];
    if (!req || typeof (pool as { reserve?: unknown } | null)?.reserve !== 'function') return null;
    const { [OWN_WRITE_COUNT]: _asked, ...rest } = opts;
    return { opts: this.pipelined(rest, pool), around: (handle, run) => this.around(req, handle, run) };
  }

  private async around<T>(req: OwnWriteRequest, handle: unknown, run: () => Promise<T>): Promise<T> {
    const h = handle as Partial<CountingHandle> | null;
    if (typeof h?.aside !== 'function' || typeof h.failed !== 'function') { this.dropped++; return run(); }
    const tx = h as CountingHandle;
    let counts: Map<string, OwnCounts> | null = null;
    try {
      const start = await this.read(tx, START_STRINGS);
      const result = await run();
      // A failed statement leaves the transaction aborted or about to roll back: END sends nothing.
      const end = start && !tx.failed() ? await this.read(tx, END_STRINGS) : null;
      counts = start && end ? this.diff(start, end) : null;
      if (counts) req.backend = { pid: start!.pid, at: start!.at };
      return result;
    } finally {
      // A callback that threw (the transaction rolls back) asked and got no count too.
      req.counts = counts;
      if (counts) this.counted++; else this.dropped++;
    }
  }

  /** One read in its own savepoint; null when anything failed, after the savepoint (if it was made) is rolled back. */
  private async read(tx: CountingHandle, strings: TemplateStringsArray): Promise<Reading | null> {
    const name = `${OWN_SAVEPOINT_PREFIX}${++savepoints}`;
    const [made, rows, released] = await Promise.all([
      settled(tx.aside(template([`SAVEPOINT ${name}`]))),
      settled(tx.aside(strings, this.oidList)),
      settled(tx.aside(template([`RELEASE SAVEPOINT ${name}`]))),
    ]);
    if (made.ok && rows.ok && released.ok) return (rows.value as Reading[] | undefined)?.[0] ?? null;
    // Only a savepoint that exists is rolled back to: ROLLBACK TO an unknown name would abort the caller's transaction.
    if (made.ok) {
      await Promise.all([
        settled(tx.aside(template([`ROLLBACK TO SAVEPOINT ${name}`]))),
        settled(tx.aside(template([`RELEASE SAVEPOINT ${name}`]))),
      ]);
    }
    return null;
  }

  private parse(r: Reading | null): Map<string, OwnCounts> | null {
    if (!r || typeof r.pid !== 'string' || typeof r.at !== 'string' || r.db !== this.database) return null;
    const parts = (r.c ?? '').split(';');
    if (parts.length !== this.relations.length) return null;
    const out = new Map<string, OwnCounts>();
    for (let i = 0; i < parts.length; i++) {
      const n = parts[i]!.split(',');
      if (n.length !== 3 || !n.every(x => /^\d+$/.test(x))) return null;
      out.set(this.relations[i]![0], [BigInt(n[0]!), BigInt(n[1]!), BigInt(n[2]!)]);
    }
    return out;
  }

  /** END - START, when both are readings of one transaction on the counted database and END forced the flush. */
  private diff(start: Reading, end: Reading): Map<string, OwnCounts> | null {
    const from = this.parse(start), to = this.parse(end);
    if (!from || !to || start.pid !== end.pid || start.at !== end.at || end.f !== false) return null;
    const out = new Map<string, OwnCounts>();
    for (const [name, x] of to) {
      const y = from.get(name)!;
      const d: OwnCounts = [x[0] - y[0], x[1] - y[1], x[2] - y[2]];
      if (d.some(n => n < 0n)) return null;
      out.set(name, d);
    }
    return out;
  }

  /**
   * The caller's pipelining options with START's statements accepted too. `first` admits one statement and START would
   * take its place, so where `first` is active (vendor/postgres/src/index.js) it becomes an `early` test that accepts
   * START and then the one statement `first` accepts.
   */
  private pipelined(opts: TransactionOptions, pool: unknown): TransactionOptions {
    if (opts.pipelineEarly) {
      const early = opts.pipelineEarly;
      return { ...opts, pipelineEarly: (text: string) => ownStart(text) || early(text) };
    }
    if (!opts.pipelineFirst) return opts;
    const o = ((pool as Sql | null)?.options ?? {}) as unknown as { transaction_pipeline?: number; max_pipeline?: number };
    if (!((o.transaction_pipeline ?? 0) > (o.max_pipeline ?? 0))) return opts;
    const first = opts.pipelineFirst;
    const rest: TransactionOptions = { ...opts };
    delete rest.pipelineFirst;
    let seen = false;
    return { ...rest, pipelineEarly: (text: string) => {
      if (ownStart(text)) return true;
      if (seen) return false;
      seen = true;
      return first(text);
    } };
  }
}

// engine-sql-ok: Postgres statistics reads for the own-write count; PGLite keeps no write counters and never counts
const ACTIVATION_SQL = `SELECT current_setting('server_version_num')::int AS version,
  pg_catalog.has_function_privilege(pg_catalog.to_regprocedure('pg_catalog.pg_stat_force_next_flush()')::oid, 'EXECUTE') AS flush,
  ${DATABASE_IDENTITY} AS db`;
// engine-sql-ok: Postgres statistics reads for the own-write count; PGLite keeps no write counters and never counts
const RELATIONS_SQL = `SELECT c.relname::text AS name, c.oid::text AS oid
  FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
  WHERE n.nspname = current_schema() AND c.relkind = 'r' AND c.relname::text = ANY($1::text[]) ORDER BY 1`;

/**
 * A counter for the named relations of the current schema (the relations the seal reads, matched as its RELS_SQL
 * does), or null where the count cannot be exact: before Postgres 15 (no `pg_stat_force_next_flush`) or when this role
 * may not call it.
 */
// engine-sql-ok: transaction write counters and forced stats flushes are Postgres-only
export async function ownWriteCounter(pool: Sql, names: readonly string[]): Promise<OwnWriteCounter | null> {
  const [facts] = await pool.unsafe(ACTIVATION_SQL) as unknown as Array<{ version?: unknown; flush?: unknown; db?: unknown }>;
  if (!facts || typeof facts.version !== 'number' || facts.version < 150_000 || facts.flush !== true || typeof facts.db !== 'string') return null;
  const rels = await pool.unsafe(RELATIONS_SQL, [[...names]] as never) as unknown as Array<{ name: string; oid: string }>;
  return new OwnWriteCounter(rels.map(r => [r.name, r.oid] as const), facts.db);
}
