/**
 * #5449/#5284: PGLite runs Postgres as one in-process backend with no
 * checkpointer. When WAL since the last redo point reaches the automatic
 * trigger, Postgres runs the checkpoint inline inside whatever WAL write
 * crossed the segment boundary, and on PGLite 0.4.x that nested checkpoint
 * spins forever at 100% CPU. The guard keeps the automatic trigger from ever
 * firing mid-transaction: before an outermost write transaction begins, it
 * runs a top-level CHECKPOINT once WAL since redo passes half of the trigger
 * distance (256 MB with the default 1 GB max_wal_size). A write statement run
 * outside engine.transaction() is its own outermost transaction and takes the
 * same guard (`writesWal`).
 */
import type { PGlite, Results } from '@electric-sql/pglite';
import { GBrainError } from '../types.ts';

export const CHECKPOINT_GUARD_MAX_BYTES = 256 * 1024 * 1024;

/**
 * Reads, transaction control and the statements PostgreSQL runs without a snapshot that write no table data (LOCK,
 * LISTEN, NOTIFY, UNLISTEN) never start a WAL-writing transaction of their own. Inside a transaction, a probe after one
 * of the latter would be the transaction's first snapshot and fail a later SET TRANSACTION ISOLATION LEVEL with 25001.
 * FETCH and MOVE run a cursor's query, which can call a writing function, so they still count as writes, as does EXPLAIN
 * ANALYZE (or ANALYSE), which runs its statement. A statement that is only comments or semicolons is no write. Known limit: a FETCH
 * from a WITH HOLD cursor takes no snapshot, so as a transaction's first statement its probe makes a later SET TRANSACTION
 * ISOLATION LEVEL fail with 25001.
 */
const READ_OR_CONTROL = /^(show|begin|start|commit|end|rollback|abort|savepoint|release|set|reset|checkpoint|lock|listen|notify|unlisten)\b/i;
/**
 * A query statement: a write only when it is SELECT ... INTO (it creates a table), locks rows (FOR UPDATE, FOR NO KEY
 * UPDATE, FOR SHARE, FOR KEY SHARE mark each row it locks, which writes WAL) or is a WITH holding a data-changing statement.
 */
const QUERY = /^(select|values|table|with)\b/i;
/** A row-locking clause, read loosely (FOR and UPDATE or SHARE anywhere) so a comment between its words cannot hide it. */
const rowLock = (statement: string) => /\bfor\b/i.test(statement) && /\b(update|share)\b/i.test(statement);

/** `sql` after its leading whitespace, semicolons and comments (a line comment ends at CR or LF; block comments nest). */
function leadingStatement(sql: string): string {
  let i = 0;
  for (;;) {
    while (i < sql.length && /[\s;]/.test(sql[i]!)) i++;
    if (sql.startsWith('--', i)) { const end = sql.slice(i).search(/[\n\r]/); i = end < 0 ? sql.length : i + end + 1; }
    else if (sql.startsWith('/*', i)) {
      let depth = 0;
      do { if (sql.startsWith('/*', i)) { depth++; i += 2; } else if (sql.startsWith('*/', i)) { depth--; i += 2; } else if (i >= sql.length) return ''; else i++; } while (depth > 0);
    } else return sql.slice(i);
  }
}

/** Whether a statement run on its own (autocommit) may write WAL, so it takes the guard like an outermost transaction. */
export function writesWal(sql: string): boolean {
  const statement = leadingStatement(sql);
  if (statement === '' || READ_OR_CONTROL.test(statement)) return false;
  if (/^explain\b/i.test(statement)) return /\banaly[sz]e\b/i.test(statement);
  return !QUERY.test(statement) || /\binto\b/i.test(statement) || rowLock(statement)
    || (/^with\b/i.test(statement) && /\b(insert|update|delete|merge)\b/i.test(statement));
}

/**
 * Whether a statement sent on the root handle takes the guard's probe after it: an autocommit write (`writesWal`), the
 * COMMIT, END, ROLLBACK or ABORT of a caller's own BEGIN, and NOTIFY. The probe after a write inside that BEGIN runs in it
 * under a savepoint, so a long transaction, COMMIT AND CHAIN or ROLLBACK still checkpoints; the probe after the others runs
 * only when no transaction is open after it (not after AND CHAIN or ROLLBACK TO, nor after a NOTIFY inside a BEGIN). It
 * covers a transaction whose last statement was not a write, such as one that only took an ACCESS EXCLUSIVE lock (a WAL
 * record of its own), and an autocommit NOTIFY, whose transaction commits with a WAL record. Known limit: lock-only work
 * that stays inside one open transaction (LOCK then COMMIT AND CHAIN, or LOCK then ROLLBACK TO SAVEPOINT, repeated) takes
 * no probe until a statement ends with no transaction open; each cycle writes about one lock and one commit or abort record.
 */
export function takesStatementGuard(sql: string): boolean {
  return writesWal(sql) || /^(commit|end|rollback|abort|notify)\b/i.test(leadingStatement(sql));
}

/** Resolves undefined when the statement was skipped because a transaction was open on the connection. */
type Query = (sql: string) => Promise<{ rows: Array<Record<string, unknown>> } | undefined>;

/**
 * Postgres requests a checkpoint when a new WAL segment number reaches
 * redo_segment + CheckPointSegments - 1, where CheckPointSegments is
 * floor(max_wal_size / (segment * (1 + checkpoint_completion_target))), at
 * least 1. Half that distance leaves room for one large transaction.
 */
export function checkpointGuardThreshold(maxWalBytes: number, segmentBytes: number, completionTarget: number): number {
  const segments = Math.max(1, Math.floor(maxWalBytes / (segmentBytes * (1 + completionTarget))));
  return Math.min(CHECKPOINT_GUARD_MAX_BYTES, Math.max(segmentBytes, (segments - 1) * segmentBytes) / 2);
}

/**
 * A probe is reused for this long, so a run of small writes reads
 * pg_control_checkpoint() about once per window instead of once per statement
 * (an effects drain issued four probes per effect).
 */
export const CHECKPOINT_PROBE_REUSE_MS = 50;
/**
 * The WAL rate the reuse window assumes PGLite never exceeds: about 5x the
 * peak measured for bulk chunk and vector inserts (205 MB/s; one 2,000-row
 * vector insert writes 15.7 MB). A probe is reused only while its reading plus
 * a full window at this rate stays under the threshold, so no write can cross
 * the threshold unprobed.
 */
export const PGLITE_WAL_BYTES_PER_SECOND_BOUND = 1024 ** 3;

export class PgliteCheckpointGuard {
  private threshold: number | undefined;
  private warned = false;
  private lastProbe: { at: number; walSinceRedo: number } | undefined;
  private tail: Promise<void> = Promise.resolve();

  /** `wrap` sees each guard statement and its runner, `next` (tests count calls and inject failures here). */
  constructor(private readonly wrap?: (sql: string, next: Query) => ReturnType<Query>, private readonly warn: (message: string) => void = message => console.warn(message)) {}

  /**
   * PGLite already runs one transaction at a time; queuing the probe with its
   * transaction makes each outermost transaction see the WAL its predecessors
   * wrote, so concurrent callers cannot all pass one stale probe. A caller's own
   * BEGIN can be open on the connection when the probe runs; `query` then
   * resolves undefined and the probe is skipped, since inside that transaction
   * it would fail a later SET TRANSACTION ISOLATION LEVEL with 25001, and a
   * failed probe would abort the caller's transaction. The engine's `query`
   * decides this once it holds the connection, never earlier. A reservation
   * inside that BEGIN is probed after its callback instead (`afterStatement`,
   * passed to PgliteStatementCache.reserve).
   */
  async runOutermost<T>(query: Query, transaction: () => Promise<T>): Promise<T> {
    const prior = this.tail;
    const turn = Promise.withResolvers<void>();
    this.tail = turn.promise;
    try {
      await prior;
      await this.beforeOutermostTransaction(this.wrapped(query));
      return await transaction();
    } finally { turn.resolve(); }
  }

  private wrapped(run: Query): Query {
    const wrap = this.wrap;
    return wrap ? sql => wrap(sql, run) : run;
  }

  /**
   * The probe after a root-handle statement (`takesStatementGuard`) or after a reservation callback inside the caller's
   * own BEGIN. The engine runs it in the statement's own turn on the connection (PgliteStatementCache.statementThen,
   * reserve), so nothing queued behind the statement, such as a COMMIT and the next BEGIN, runs between them: `run`
   * runs on its own with no transaction open, and inside the transaction the statement wrote in, under a savepoint, so a
   * long transaction, COMMIT AND CHAIN or a run ending in ROLLBACK still checkpoints and a failed probe cannot abort it.
   * A CHECKPOINT the probe calls for runs before the caller's next statement, so the probe after one statement is the
   * probe before the next, with the same half-distance margin. The statement already ran, so a failed probe or
   * CHECKPOINT warns instead of failing it, and the next probe retries. Never throws.
   */
  readonly afterStatement = async (run: Query): Promise<void> => {
    const query = this.wrapped(run);
    try {
      if (this.probeFresh() || !await this.overThreshold(this.issueProbe(query))) return;
      if (await query('CHECKPOINT')) this.lastProbe = undefined;
    } catch (error) { this.warnOnce(error); }
  };

  private async beforeOutermostTransaction(query: Query): Promise<void> {
    if (this.probeFresh() || !await this.overThreshold(this.issueProbe(query))) return;
    try {
      if (await query('CHECKPOINT')) this.lastProbe = undefined;
    } catch (error) {
      throw new GBrainError('PGLite checkpoint failed',
        `a top-level CHECKPOINT before the next write transaction failed (${error instanceof Error ? error.message : String(error)}); the transaction was not started`,
        'stop other gbrain processes, restart the command, and run `gbrain pglite-repair --dry-run` if it fails again');
    }
  }

  /**
   * Issues the settings read (first time only) and the WAL read immediately, in that order. Every function and type is
   * named with `pg_catalog.`: a probe can run inside the caller's transaction, under the caller's search_path.
   */
  private issueProbe(query: Query): Promise<{ settings: Record<string, unknown> | undefined; since: Record<string, unknown> | undefined } | undefined> {
    const settings = this.threshold === undefined ? query(`SELECT pg_catalog.pg_size_bytes(pg_catalog.current_setting('max_wal_size'))::pg_catalog.float8 AS max_wal,
          pg_catalog.pg_size_bytes(pg_catalog.current_setting('wal_segment_size'))::pg_catalog.float8 AS segment,
          pg_catalog.current_setting('checkpoint_completion_target')::pg_catalog.float8 AS target`) : null;
    const since = query('SELECT pg_catalog.pg_wal_lsn_diff(pg_catalog.pg_current_wal_lsn(), redo_lsn)::pg_catalog.float8 AS since_redo FROM pg_catalog.pg_control_checkpoint()');
    // Both reads settle before the probe does, so a failed one never lets the caller (or shutdown) overtake the other. A
    // reading skipped because a transaction was open is no reading at all.
    return Promise.allSettled([settings, since]).then(([s, w]) => {
      if (s.status === 'rejected') throw s.reason;
      if (w.status === 'rejected') throw w.reason;
      return s.value === undefined || w.value === undefined ? undefined : { settings: s.value?.rows[0], since: w.value.rows[0] };
    });
  }

  /** Whether WAL since redo passed the threshold; false (after one warning) when the probe cannot answer, false and silent when it was skipped. */
  private async overThreshold(probe: ReturnType<PgliteCheckpointGuard['issueProbe']>): Promise<boolean> {
    try {
      const reading = await probe;
      if (!reading) return false;
      const { settings, since } = reading;
      if (this.threshold === undefined) {
        this.threshold = checkpointGuardThreshold(Number(settings!.max_wal), Number(settings!.segment), Number(settings!.target));
      }
      const walSinceRedo = Number(since!.since_redo);
      if (!Number.isFinite(walSinceRedo)) throw new Error('WAL position is unavailable');
      this.lastProbe = { at: Date.now(), walSinceRedo };
      return walSinceRedo >= this.threshold;
    } catch (error) {
      this.warnOnce(error);
      return false;
    }
  }

  /** The last probe is recent and leaves a full window of WAL at the bound under the threshold, so this write needs no new probe. */
  private probeFresh(): boolean {
    const last = this.lastProbe;
    return last !== undefined && this.threshold !== undefined && Date.now() - last.at < CHECKPOINT_PROBE_REUSE_MS
      && last.walSinceRedo + PGLITE_WAL_BYTES_PER_SECOND_BOUND * CHECKPOINT_PROBE_REUSE_MS / 1000 < this.threshold;
  }

  private warnOnce(error: unknown): void {
    if (this.warned) return;
    this.warned = true;
    this.warn(`[pglite] WAL checkpoint guard is unavailable (${error instanceof Error ? error.message : String(error)}); `
      + 'continuing without it. Large imports may stall; restart the command to resume if one does.');
  }
}

/**
 * Runs a root-handle statement, then `after` in the same turn on the connection (PgliteStatementCache.statementThen,
 * admitted into the shutdown drain). `inTransaction` lets `after`'s query run inside the transaction the statement
 * wrote in.
 */
export type GuardedStatement = (sql: string, params: unknown[], inTransaction: boolean, after: (run: Query) => Promise<void>) => Promise<Results<Record<string, unknown>>>;

/**
 * The handle `PGLiteEngine#engineSql` gives engine-sql outside engine.transaction():
 * WAL-writing statements and COMMIT/END take `statement` with the guard's
 * `afterStatement`, and executor transactions take `runOutermost`, like the
 * engine's own executeRaw and transaction(). Without it, engine-sql autocommit
 * writes such as markPagesExtractedBatch never probed WAL and wedged once the
 * automatic trigger was crossed (GBRA-69).
 */
export function guardedHandle(db: PGlite, guard: PgliteCheckpointGuard, enter: () => void = () => {}, idle: Query = sql => db.query(sql),
  statement: GuardedStatement = (sql, params, _inTransaction, after) => db.query<Record<string, unknown>>(sql, params).then(async result => { await after(idle); return result; })): Pick<PGlite, 'query' | 'transaction'> {
  return {
    query: ((sql: string, params?: unknown[]) => takesStatementGuard(sql)
      ? statement(sql, params ?? [], writesWal(sql), guard.afterStatement)
      : db.query(sql, params)) as PGlite['query'],
    // `enter` refuses before the guard queue, which waits behind a held reservation (PGLiteEngine.withReservedConnection).
    transaction: (async fn => { enter(); return guard.runOutermost(idle, () => db.transaction(fn)); }) as PGlite['transaction'],
  };
}
