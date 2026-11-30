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
import type { PGlite } from '@electric-sql/pglite';
import { GBrainError } from '../types.ts';

export const CHECKPOINT_GUARD_MAX_BYTES = 256 * 1024 * 1024;

/** Reads and transaction control never start a WAL-writing transaction of their own. */
const READ_OR_CONTROL = /^\s*(select|show|explain|values|table|begin|start|commit|end|rollback|savepoint|release|set|reset|checkpoint)\b/i;

/** Whether a statement run on its own (autocommit) may write WAL, so it takes the guard like an outermost transaction. */
export function writesWal(sql: string): boolean {
  if (READ_OR_CONTROL.test(sql)) return false;
  return !/^\s*with\b/i.test(sql) || /\b(insert|update|delete|merge)\b/i.test(sql);
}

/**
 * Whether a statement sent on the root handle takes the guard's probe after it: an autocommit write (`writesWal`), and
 * the COMMIT or END of a caller's own BEGIN. The probe after a write inside that BEGIN runs in it under a savepoint, so a
 * long transaction, COMMIT AND CHAIN or ROLLBACK still checkpoints; the probe after COMMIT or END runs once the
 * connection is idle and covers a transaction whose last statement was not a write.
 */
export function takesStatementGuard(sql: string): boolean {
  return writesWal(sql) || /^\s*(commit|end)\b/i.test(sql);
}

/**
 * Resolves undefined when the statement was not run because a transaction was open on the connection. `inTransaction` (a
 * flag, or a check called when it runs) asks it to run inside that transaction instead, under a savepoint (see
 * `PgliteStatementCache.idleQuery`).
 */
type Query = (sql: string, inTransaction?: boolean | (() => boolean)) => Promise<{ rows: Array<Record<string, unknown>> } | undefined>;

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

/** Leading whitespace and comments, skipped before reading a statement's first keywords. */
const LEADING_TRIVIA = /^(?:\s+|--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/)*/;

/**
 * How a root-handle statement changes the caller's own BEGIN, read from its text in issue order: `open` for BEGIN and
 * START TRANSACTION, `closed` for COMMIT, END, ROLLBACK, ABORT and PREPARE TRANSACTION (not AND CHAIN, which keeps a
 * transaction open, nor ROLLBACK TO a savepoint), else undefined.
 */
export function callerTransactionChange(sql: string): 'open' | 'closed' | undefined {
  const text = sql.replace(LEADING_TRIVIA, '');
  if (/^(begin|start\s+transaction)\b/i.test(text)) return 'open';
  if (/^prepare\s+transaction\b/i.test(text)) return 'closed';
  if (!/^(commit|end|rollback|abort)\b/i.test(text) || /\band\s+chain\b/i.test(text)) return undefined;
  return /^rollback(\s+(work|transaction))?\s+to\b/i.test(text) ? undefined : 'closed';
}

export class PgliteCheckpointGuard {
  private threshold: number | undefined;
  /**
   * Whether the caller's own BEGIN is open, in the order statements were issued on the root handle (`issue`). A probe
   * runs inside an open transaction only for a write or reservation issued inside it; one issued in autocommit skips
   * if a transaction opened later got the connection first, since probing there could fail its SET TRANSACTION.
   */
  private callerOpen = false;
  /** Counts the opens and closes `callerOpen` recorded, so a probe can tell, when it runs, whether one was issued after its write. */
  private callerEpoch = 0;
  private warned = false;
  private lastProbe: { at: number; walSinceRedo: number } | undefined;
  private tail: Promise<void> = Promise.resolve();

  /** `query` replaces the admitted database's query function (tests inject failures here). */
  constructor(private readonly override?: Query, private readonly warn: (message: string) => void = message => console.warn(message)) {}

  /**
   * PGLite already runs one transaction at a time; queuing the probe with its
   * transaction makes each outermost transaction see the WAL its predecessors
   * wrote, so concurrent callers cannot all pass one stale probe. A caller's own
   * BEGIN can be open on the connection when the probe runs; `query` then
   * resolves undefined and the probe is skipped, since inside that transaction
   * it would fail a later SET TRANSACTION ISOLATION LEVEL with 25001, and a
   * failed probe would abort the caller's transaction. The engine's `query`
   * decides this once it holds the connection, never earlier. `inCaller`
   * (from `sameCallerTransaction`, for a reservation issued inside the caller's
   * BEGIN) adds a probe after `transaction`, inside that BEGIN.
   */
  async runOutermost<T>(query: Query, transaction: () => Promise<T>, inCaller?: () => boolean): Promise<T> {
    const prior = this.tail;
    const turn = Promise.withResolvers<void>();
    this.tail = turn.promise;
    try {
      await prior;
      await this.beforeOutermostTransaction(this.override ?? query);
      if (!inCaller) return await transaction();
      // A reservation issued inside the caller's own BEGIN: the probe above skipped, so its writes are probed after it,
      // inside that transaction under a savepoint, or a run of them could write past the automatic trigger.
      // It skips, like the probe after a write, once a COMMIT, ROLLBACK or BEGIN was issued after the reservation.
      const run: Query = this.override ?? (text => query(text, inCaller));
      const value = await transaction();
      if (!this.probeFresh() && await this.overThreshold(this.issueProbe(run))) {
        try { if (await run('CHECKPOINT')) this.lastProbe = undefined; } catch (error) { this.warnOnce(error); }
      }
      return value;
    } finally { turn.resolve(); }
  }

  /**
   * Records a root-handle statement in issue order (see `callerOpen`) and says whether it takes `runStatement`
   * (`takesStatementGuard`). Call it for every root statement, synchronously when it is issued.
   */
  issue(sql: string): boolean {
    const change = callerTransactionChange(sql);
    if (change) { this.callerOpen = change === 'open'; this.callerEpoch++; }
    return takesStatementGuard(sql);
  }

  /**
   * Undefined when the caller's own BEGIN is closed as of the statements issued so far; else a check that stays true
   * while no statement issued since has opened or closed one. A write or reservation reads it when issued, and its
   * probe calls the check when it runs: probes wait behind statements issued after them, such as a COMMIT and the next
   * BEGIN, and must not run inside that next transaction.
   */
  sameCallerTransaction(): (() => boolean) | undefined {
    if (!this.callerOpen) return undefined;
    const epoch = this.callerEpoch;
    return () => this.callerEpoch === epoch;
  }

  /** An engine.transaction() issued now commits the caller's own BEGIN, if one is open, when it runs. */
  transactionIssued(): void { this.callerOpen = false; this.callerEpoch++; }

  /**
   * An autocommit write statement is its own outermost transaction. Its WAL
   * probe is issued right behind it, so statements keep their issue order (a
   * read issued after an unawaited write still sees it), and a CHECKPOINT the
   * probe calls for is queued before the caller can issue its next statement:
   * the probe after one statement is the probe before the next, with the same
   * half-distance margin. A statement queued behind a guarded transaction or a
   * reservation is probed like one outside: the open transaction's probe ran
   * before it began, so it says nothing of the WAL this statement writes.
   */
  async runStatement<T>(query: Query, sql: string, statement: () => Promise<T>): Promise<T> {
    const result = statement();
    if (this.probeFresh()) return result;
    // After a write issued inside the caller's own BEGIN the probe runs in it (under a savepoint): a long transaction,
    // COMMIT AND CHAIN or a ROLLBACK must not let WAL pass the automatic trigger unprobed. After an autocommit write,
    // COMMIT or END it runs only once no transaction is open, so a transaction issued next can still set its isolation level.
    // The check skips the probe if a COMMIT, ROLLBACK or BEGIN issued after the write reached the connection first.
    const inCaller = writesWal(sql) ? this.sameCallerTransaction() : undefined;
    const run: Query = this.override ?? (text => query(text, inCaller));
    const probe = this.issueProbe(run);
    let value: T;
    try { value = await result; } catch (error) { void probe.catch(() => undefined); throw error; }
    if (await this.overThreshold(probe)) {
      // The write committed; a failed CHECKPOINT here warns instead of failing it, and the next probe retries.
      try { if (await run('CHECKPOINT')) this.lastProbe = undefined; } catch (error) { this.warnOnce(error); }
    }
    return value;
  }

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

  /** Issues the settings read (first time only) and the WAL read immediately, in that order. */
  private issueProbe(query: Query): Promise<{ settings: Record<string, unknown> | undefined; since: Record<string, unknown> | undefined } | undefined> {
    const settings = this.threshold === undefined ? query(`SELECT pg_size_bytes(current_setting('max_wal_size'))::float8 AS max_wal,
          pg_size_bytes(current_setting('wal_segment_size'))::float8 AS segment,
          current_setting('checkpoint_completion_target')::float8 AS target`) : null;
    const since = query('SELECT pg_wal_lsn_diff(pg_current_wal_lsn(), redo_lsn)::float8 AS since_redo FROM pg_control_checkpoint()');
    // A reading skipped because a transaction was open is no reading at all.
    return Promise.all([settings, since]).then(([s, w]) => s === undefined || w === undefined ? undefined : ({ settings: s?.rows[0], since: w.rows[0] }));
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
 * The handle `PGLiteEngine#engineSql` gives engine-sql outside engine.transaction():
 * WAL-writing statements take `runStatement` and executor transactions take
 * `runOutermost`, like the engine's own executeRaw and transaction(). Without it,
 * engine-sql autocommit writes such as markPagesExtractedBatch never probed WAL and
 * wedged once the automatic trigger was crossed (GBRA-69).
 */
export function guardedHandle(db: PGlite, guard: PgliteCheckpointGuard, enter: () => void = () => {}, idle: Query = sql => db.query(sql)): Pick<PGlite, 'query' | 'transaction'> {
  return {
    query: ((sql: string, params?: unknown[]) => guard.issue(sql)
      ? guard.runStatement(idle, sql, () => db.query(sql, params))
      : db.query(sql, params)) as PGlite['query'],
    // `enter` refuses before the guard queue, which waits behind a held reservation (PGLiteEngine.withReservedConnection).
    transaction: (async fn => { enter(); guard.transactionIssued(); return guard.runOutermost(idle, () => db.transaction(fn)); }) as PGlite['transaction'],
  };
}
