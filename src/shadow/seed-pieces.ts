/**
 * The piece mode of the shadow seed (`gbrain engine shadow seed`): the brain is copied in short keyset pieces, each read in
 * its own read-only transaction that is capped under a minute, and every import call is recorded in
 * `<shadow dir>/seed-progress.json` (src/shadow/seed-progress.ts), so a budget stop, a crash or Ctrl-C resumes where it
 * stopped. `runSeed` (src/shadow/seed.ts) keeps the one-snapshot mode for the nightly replay.
 *
 * The cap. Each piece is BEGIN READ ONLY, the digest session settings, `statement_timeout` (what is left of the client
 * deadline), `idle_in_transaction_session_timeout` and, on a PostgreSQL 17 or newer server, `transaction_timeout`, then ONE
 * keyset read bounded by the cursor, the relation's finish line and a row limit, then COMMIT. On Postgres the client
 * deadline (`SEED_PIECE_DEADLINE_MS`) aborts the transaction through the engine's fenced cancel-and-discard (the running
 * statement is cancelled and the socket closed; the server, directly or behind a transaction-mode pooler, rolls back). On
 * PostgreSQL 16 only that client deadline and the per-statement timeout apply. PGLite runs in this process: its read cannot
 * be interrupted, so it gets no hard cap; its pieces are sized to `SEED_PIECE_TARGET_MS` and the deadline is checked between
 * statements. The store import runs after COMMIT, outside every primary transaction.
 *
 * Convergence. Pieces are not one snapshot: a row written behind the cursor, or above the finish line recorded when the
 * seed first touched its relation, is not copied by the seed. Shadow mode's follower and its first full reconcile after
 * `start --yes` read the brain directly and repair that; `seed.json` names, as `convergence.not_caught_up`, every family
 * of change that catch-up cannot repair.
 */
import { createHash, randomUUID } from 'node:crypto';
import type { BrainEngine } from '../core/engine.ts';
import { rethrowCapabilityRefusal } from '../core/engine-capability-refusal.ts';
import { hasCapability } from '../core/engine-capabilities.ts';
import type { ColumnMeta } from '../core/persistence/engine-graduation.types.ts';
import { DIGEST_SESSION_SETTINGS, digestQuery, primaryKey, quoteIdent, type DigestPlan, type KeysetRow } from '../core/persistence/graduation-digest.ts';
import type { SeedDigest, SeedEntry, SeedFollowResult, SeedImportResult, SeedIntervalDigest, SeedPlan, SeedRow } from '../core/rust-engine/store.ts';
import { rowDigest, sortKey, sortKeyUnsupported } from './follow-digest.ts';
import type { ManagedStorageRecord } from './managed-gate.ts';
import { checkMarksInSnapshot, lockTables, MARKS_TABLE, probeOwnerOnlyMarks, retryOnce, type MarksState } from './marks-probe.ts';
import { outsideQuery } from './read-pool.ts';
import { primaryTables } from './seed-gaps.ts';
import {
  DEFAULT_SEED_LOCK_TIMEOUT_MS, SeedReadsLimitedError, checkTablesInSnapshot, discoverSeedTables, lockNames, readFinishLine, readsCompleteExpr, readsLimitedError, refuseLimitedReads,
  relationTables, unselectable, type SeedTables,
} from './seed-reads.ts';
import { nextGeneration } from './follower.ts';
import { probeSeedFingerprintContext, type SeedFingerprintContext } from './seed-fingerprint-context.ts';
import { intervalBounds } from './seed-piece-interval.ts';
import { budgetMinutes, capMechanism, fencedTx } from './seed-piece-limits.ts';
import {
  newRelationProgress, readSeedIncomplete, readSeedProgress, removeSeedIncomplete, removeSeedProgress, storeIdentity, summarizeProgress,
  writeDurable, writeSeedIncomplete, writeSeedProgress, SEED_PROGRESS_VERSION, type SeedPrimaryIdentity, type SeedProgress, type SeedProgressIntent,
  type SeedProgressRelation, type SeedProgressSummary,
} from './seed-progress.ts';
import {
  DEFAULT_SEED_BATCH_ROWS, DEFAULT_SEED_BUDGET_MS, SEED_RECORD_VERSION, marksReadableExpr, marksUnreadableInSnapshot, ownerOnlyMarksUnreadable, primaryOwnerOnlyHeld, relationRead, seedRecordPath,
  type SeedRecord, type SeedRelationRecord, type SeedTarget,
} from './seed.ts';

/** The hard bound on one piece transaction, BEGIN to its end, that the seed promises on PostgreSQL 17 and newer. */
export const SEED_PIECE_MAX_MS = 60_000;
/** The client deadline of one piece: past it the seed cancels the read and closes the connection. */
export const SEED_PIECE_DEADLINE_MS = 55_000;
/** The server-side `transaction_timeout` the seed sets on PostgreSQL 17 and newer. */
export const SEED_PIECE_SERVER_TIMEOUT_MS = 58_000;
/** The time one piece read aims for; the row limit adapts to it. */
export const SEED_PIECE_TARGET_MS = 15_000;
/** The row limit pieces start at and never grow below; a timeout drops below it, down to one row. */
export const SEED_PIECE_MIN_ROWS = 100;
export const SEED_PIECE_MAX_ROWS = 10_000;
export const SEED_PIECE_START_ROWS = 2_000;
/** The text one piece may hold in memory (read, digests and import together are about twice this). */
export const SEED_PIECE_MAX_BYTES = 64 * 1024 * 1024;
/**
 * One store import call: at most this many rows and this many bytes of text. Every call costs the store a fixed amount
 * (measured about 130 ms, 2026-11-28, on the synthetic bench) and a durable receipt, so bigger calls copy faster; the byte
 * cap keeps one call's JSON (and the memory it needs) small whatever the row width, and the crash receipt, the split of a
 * race and the checkpoint all work per call, whatever its size. Used when `batchRows` is not given.
 */
export const SEED_IMPORT_CALL_ROWS = 10_000;
export const SEED_IMPORT_CALL_MAX_BYTES = 16 * 1024 * 1024;
/** The rows one count range covers before it checkpoints. */
export const SEED_COUNT_RANGE_ROWS = 1_000_000;
/** Timeouts one piece may take while it shrinks (to 100 rows, then halving to one); past it the seed stops. */
export const SEED_PIECE_MAX_TIMEOUTS = 8;
/** How long the seed waits, after a deadline, for the server to show the piece's transaction gone. */
export const SEED_CANCEL_CONFIRM_MS = 5_000;
/**
 * The piece transaction's start, as the release check matches it (`SEED_RELEASE_POLL_SQL` `$2`): whole microseconds since
 * the epoch, as text. Never a timestamptz parameter: the driver sends a value bound to a timestamptz as a JavaScript Date,
 * which drops the microseconds, so the check never matched an open transaction.
 */
export const SEED_XACT_START_SQL = '(extract(epoch FROM now()) * 1000000)::bigint::text';
/** One row while the server still shows the piece's transaction: its backend pid `$1`, its start `$2`. */
export const SEED_RELEASE_POLL_SQL = 'SELECT 1 AS x FROM pg_stat_activity WHERE pid = $1 AND (extract(epoch FROM xact_start) * 1000000)::bigint::text = $2';
/** Above this many estimated rows a PGLite seed warns: PGLite has no hard piece cap. */
export const PGLITE_WARN_ROWS = 1_000_000;
export const PGLITE_NO_CAP_WARNING = 'PGLite has no hard 60 s piece cap; run large brains on Postgres';
/** When the split effort of a call runs out, a failing rest this small goes row by row; a larger one stops the seed. */
const ROW_BY_ROW_MAX = 64;
const SEED_IDLE_TIMEOUT_MS = 5_000;
const CONNECTION_RETRIES = 3;
const TERMINAL_JOB_STATUSES = ['completed', 'failed', 'dead', 'cancelled'];
/** A code edge naming a chunk the store never received (rust/crates/gbrain-store/src/seed/history.rs `require_chunk`). */
const MISSING_CHUNK = /violates foreign key constraint "code_edges_(chunk|symbol)_(from|to)_chunk_id_fkey"/;

/**
 * The deferral reason of a store error a live brain can cause for single rows (the seed splits the call and defers those
 * rows to catch-up), or null for any other error: a child of a page created after the pages piece, a natural-key
 * collision, a code edge of a chunk created after the chunks piece.
 */
function raceReason(code: string, message: string): string | null {
  if (code === 'page_not_found') return 'missing_parent_page';
  if (code !== 'constraint_violation') return null;
  if (/duplicate key/.test(message)) return 'natural_key_collision';
  return MISSING_CHUNK.test(message) ? 'missing_parent_chunk' : null;
}
/**
 * Relations a new store already holds rows of (its default source and config): an import call there skips the rows equal
 * to those defaults. A committed crashed call in one of them is recounted on a new scratch store, which holds the same
 * defaults, instead of replayed (`sources` rows cannot be removed, and a replay cannot tell a skipped row from a written one).
 */
const BOOTSTRAP_RELATIONS = new Set(['sources', 'config']);
/** The relations whose digest entries a removed row takes with it (rust/crates/gbrain-store/src/seed/follow.rs `CARRIED`): a displaced page takes its tags. */
const DISPLACE_CARRIES: Readonly<Record<string, readonly string[]>> = { pages: ['tags'] };

/** The store calls the piece seed makes: `RustStore`'s seed methods. */
export interface PieceTarget extends SeedTarget {
  relationEntries(seedId: string, relation: string, lo: string | null, hi: string | null, limit: number): Promise<SeedEntry[]>;
  relationDigest(seedId: string, relation: string, lo: string | null, hi: string | null): Promise<SeedIntervalDigest>;
  replaceInterval(seedId: string, relation: string, generation: number, lo: string | null, hi: string | null, rows: SeedRow[], digests: SeedDigest[]): Promise<SeedFollowResult>;
}

export type SeedStopCode =
  | 'seed_budget' | 'seed_interrupted' | 'seed_connection_lost' | 'seed_piece_timeout' | 'seed_import_failed'
  | 'seed_progress_corrupt' | 'seed_progress_mismatch' | 'seed_progress_orphan' | 'seed_count_unknown'
  | 'seed_disk_short' | 'seed_disk_unknown' | 'seed_checkpoint_failed' | 'seed_partial' | 'seed_busy' | 'seed_marks_unreadable';

/** A typed stop of the piece seed. `detail` holds only safe values (names, counts, codes, times); never row values. */
export class SeedStop extends Error {
  constructor(
    readonly code: SeedStopCode, message: string, readonly fix: string,
    readonly detail: Record<string, string | number | boolean | null> = {}, readonly reason?: string,
    readonly progress?: SeedProgressSummary,
  ) {
    super(message);
  }
}

export interface PieceEvent {
  kind: 'piece' | 'resume' | 'settled' | 'gap_probe' | 'count';
  relation?: string;
  rows?: number;
  ms?: number;
  limit?: number;
  detail?: string;
  /** `gap_probe`: the gap tables whose probe failed, so their presence is unknown. */
  unknown?: string[];
}

/** Test seams: called around each import call, with the relation and the call number. */
export interface PieceFaults {
  beforeImport?(relation: string, call: number): void | Promise<void>;
  afterImport?(relation: string, call: number): void | Promise<void>;
  /** Runs after a replay of an interrupted call committed and before its progress is saved (a test throws to simulate a second crash). */
  afterReplay?(relation: string): void | Promise<void>;
  /** Runs inside each piece transaction before its read (a test stalls it to prove the cap). */
  inPiece?(relation: string, tx: BrainEngine): void | Promise<void>;
  /** Runs before each progress write; a test throws to simulate a failed write. */
  beforeWrite?(reason: 'checkpoint' | 'intent'): void;
}

export interface PieceSeedOptions {
  /** The shadow directory: `seed-progress.json` and `seed.json` live here. */
  dir: string;
  /** The Rust store directory (its device and inode bind the progress). */
  storePath: string;
  brain: string;
  primaryEngine: string;
  storage?: ManagedStorageRecord;
  /** The addon's engine build: part of the compatibility descriptor. */
  addonBuild: string;
  /** Rows per import call (`--batch-rows`). Left out, calls hold up to `importCallRows` rows and `importCallBytes` bytes. */
  batchRows?: number;
  /** Bench and test seams for the default call size (used only when `batchRows` is not given). */
  importCallRows?: number;
  importCallBytes?: number;
  /** The wall-clock budget of this invocation; null means no limit. */
  budgetMs?: number | null;
  /** Milliseconds of that budget already spent before the runner started (the command's sizing); counted against it. */
  budgetSpentMs?: number;
  now?: () => Date;
  /** Monotonic milliseconds. */
  clock?: () => number;
  /** Ctrl-C: the seed stops after the import call in flight and checkpoints. */
  signal?: AbortSignal;
  /** Per-piece client deadline; tests lower it. */
  pieceDeadlineMs?: number;
  /** How long a piece waits for its table locks (seed-reads.ts); defaults to `DEFAULT_SEED_LOCK_TIMEOUT_MS`. */
  lockTimeoutMs?: number;
  onEvent?: (e: PieceEvent) => void;
  faults?: PieceFaults;
  /** The keyset range of a count, in rows (a test shrinks it); defaults to `SEED_COUNT_RANGE_ROWS`. */
  countRangeRows?: number;
  /** Checked between pieces with the share of rows left; throws `SeedStop('seed_disk_short')` to stop. */
  diskFloor?: () => void;
  seedId?: string;
  /** Byte budget of one piece read (enforced in SQL); tests lower it. */
  pieceMaxBytes?: number;
  /** The largest single row the copy reads, in bytes of its columns (a test lowers it); defaults to `SEED_PIECE_MAX_BYTES`. */
  rowCapBytes?: number;
  /** Test and bench seams: the row limit a relation's pieces start at, and the highest they grow to (default `SEED_PIECE_MAX_ROWS`). */
  pieceStartRows?: number;
  pieceMaxRows?: number;
  /** Opens a new, empty scratch store (deleted on close): recounts a crashed call in `sources` or `config`. */
  scratchStore?: () => Promise<Pick<SeedTarget, 'configureSeedFingerprintContext' | 'importRelation'> & { close(): Promise<void> }>;
}

/** `seed.json` of a piece seed: the snapshot record's fields plus how it was copied and what catch-up must repair. */
export interface PieceSeedRecord extends SeedRecord {
  copy: {
    mode: 'pieces';
    pieces: number;
    longest_piece_ms: number;
    piece_cap_ms: number;
    cap_mechanism: string;
    runs: SeedProgress['copy']['runs'];
    /** Import calls a hard crash interrupted after they committed: their rows are in the store, their counters are not. */
    uncertain: SeedProgress['uncertain'];
  };
  /** Rows of a live brain the seed split out of an import call and left to catch-up, per relation and reason. */
  deferred: Record<string, Record<string, number>>;
  /** Gap tables that held rows at the preflight probe, before the copy started. */
  preflight_gap_tables: string[];
  /** Whether a restored or replaced database can be told apart (system_identifier and timeline were readable). */
  restore_detection: boolean;
  convergence: {
    point: 'coverage_valid_no_obligations';
    catch_up: 'required';
    not_caught_up: NotCaughtUp[];
  };
}

export interface NotCaughtUp {
  relation: string;
  kind: 'not_copied' | 'gap_table' | 'gap_rows' | 'gap_column' | 'source_delete' | 'dropped' | 'value_loss'
    | 'unmapped_column' | 'deferred' | 'unverified' | 'segmented' | 'jobs';
  rows: number | null;
  observed_at: string | null;
  reason: string;
}

export const SEED_RESUME_STEP = 'run gbrain engine shadow seed again: it resumes from the last checkpoint';

// ---------------------------------------------------------------------------------------------------------------------
// Error classification

/** The store's named refusal of a row whose array column holds a NULL element (rust seed/chronicle.rs): the table, the
 *  column, the row's whole key, and a mark when the array is multidimensional or explicitly bounded (no SQL repair). */
const NULL_ELEMENT = /seed refused: NULL element in array column: ([a-z_]{1,64})\.([a-z_]{1,64}) of source_id "([a-z0-9_-]{1,64})", page_id (-?\d{1,20}), content_hash "([^"\\']{1,256})", extractor_version (-?\d{1,10})( \(a multidimensional or explicitly bounded array: edit the row by hand\))?/;
/** The same refusal when its content_hash is not one the seed quotes (a quote, backslash or apostrophe, or over 256
 *  characters): the stop keeps its name and asks for a hand edit, with no SQL. */
const NULL_ELEMENT_UNQUOTED = /seed refused: NULL element in array column: ([a-z_]{1,64})\.([a-z_]{1,64}) of source_id "([a-z0-9_-]{1,64})", page_id (-?\d{1,20}), content_hash /;
const UNQUOTED_TAIL = /, extractor_version (-?\d{1,10})( \(a multidimensional or explicitly bounded array: edit the row by hand\))?$/;
const FLAT_REPLACEMENT = 'a flat array (one dimension, no [lo:hi]= bounds) with no NULL element';

/** The repair of one refused ledger revision, keyed by its whole primary key (source_id, page_id, content_hash,
 *  extractor_version). A multidimensional or explicitly bounded array, or a content_hash the seed does not quote, gets
 *  a hand edit with no SQL. */
function nullElementFix(detail: Record<string, unknown>): string {
  const [table, column] = [String(detail.table), String(detail.column)];
  const lead = `No gbrain writer puts a NULL element in ${table}.${column}, and the Rust store cannot keep one.`;
  if (detail.content_hash === null) {
    return `${lead} Its content_hash holds characters the seed does not quote, so no SQL repair is given: ask the owner to find the one revision of page_id ${String(detail.page_id)}${detail.extractor_version === null ? '' : `, extractor_version ${String(detail.extractor_version)},`} in source_id '${String(detail.source_id)}' whose ${column} holds a NULL element and edit that row by hand on the brain database so ${column} is ${FLAT_REPLACEMENT}, then ${SEED_RESUME_STEP}.`;
  }
  const hash = String(detail.content_hash).replace(/'/g, "''");
  if (detail.shaped === true) {
    return `${lead} The array is multidimensional or explicitly bounded, so no one-line SQL repair fits it: ask the owner to edit that one row by hand on the brain database (source_id '${String(detail.source_id)}', page_id ${String(detail.page_id)}, content_hash '${hash}', extractor_version ${String(detail.extractor_version)}) so ${column} is ${FLAT_REPLACEMENT}, then ${SEED_RESUME_STEP}.`;
  }
  return `${lead} Ask the owner to remove it from that one revision on the brain database: UPDATE ${table} SET ${column} = array_remove(${column}, NULL) WHERE source_id = '${String(detail.source_id)}' AND page_id = ${String(detail.page_id)} AND content_hash = '${hash}' AND extractor_version = ${String(detail.extractor_version)}; then ${SEED_RESUME_STEP}.`;
}

function errCode(e: unknown): string {
  const c = (e as { code?: unknown } | null)?.code;
  return typeof c === 'string' ? c : '';
}

function causeOf(e: unknown): unknown {
  return (e as { cause?: unknown } | null)?.cause;
}

const CONNECTION_CODES = new Set(['CONNECTION_CLOSED', 'CONNECTION_ENDED', 'CONNECTION_DESTROYED', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', '57P01', '57P02', '57P03']);
const TIMEOUT_CODES = new Set(['57014', '25P03', '25P04']);

/** A safe SQLSTATE, errno or driver code (never text). */
function safeCode(e: unknown): string | null {
  for (const x of [e, causeOf(e)]) {
    const c = errCode(x);
    if (/^[A-Z0-9_]{2,40}$/i.test(c)) return c;
  }
  return null;
}

function isConnectionLoss(e: unknown): boolean {
  return [e, causeOf(e)].some(x => { const c = errCode(x); return CONNECTION_CODES.has(c) || /^08[0-9A-Z]{3}$/.test(c); });
}

function isServerTimeout(e: unknown): boolean {
  return [e, causeOf(e)].some(x => TIMEOUT_CODES.has(errCode(x)));
}

function isAbort(e: unknown): boolean {
  return (e as { name?: unknown } | null)?.name === 'AbortError';
}

// ---------------------------------------------------------------------------------------------------------------------
// Preflight

interface RelationRead {
  relation: string;
  read: DigestPlan;
  digested: boolean;
}

interface Preflight {
  serverVersion: number;
  tables: Set<string>;
  reads: Map<string, RelationRead>;
  compat: string;
  identity: SeedPrimaryIdentity;
  gapTables: string[];
  /** The primary's owner-only held flag (a catalog comment no row shows) when the preflight read it. */
  held: boolean;
  fingerprintContext: SeedFingerprintContext;
}

function compatDescriptor(addonBuild: string, plan: SeedPlan, reads: Map<string, RelationRead>): string {
  const relations = plan.relations.map(({ relation, key }) => {
    const r = reads.get(relation);
    return [relation, key, r ? r.read.columns.map(c => [c.name, c.type]) : null];
  });
  const text = JSON.stringify({ progress: SEED_PROGRESS_VERSION, record: SEED_RECORD_VERSION, addonBuild, relations });
  return createHash('sha256').update(text).digest('hex');
}

const collate = (c: ColumnMeta, expr: string) => c.collatable ? `${expr} COLLATE "C"` : expr;
const keyOrder = (key: readonly ColumnMeta[]) => key.map(k => collate(k, `t.${quoteIdent(k.name)}`)).join(', ');
const keyParams = (key: readonly ColumnMeta[], from: number) => key.map((k, i) => collate(k, `$${from + i}::${k.type}`)).join(', ');

// ---------------------------------------------------------------------------------------------------------------------
// The runner

class PieceRunner {
  private readonly now: () => Date;
  private readonly clock: () => number;
  private readonly startedMs: number;
  private readonly budgetMs: number | null;
  private readonly batchRows: number;
  /** The rows of one import call; with an explicit `batchRows` that is exact, otherwise a byte cap also applies. */
  private readonly importRows: number;
  private readonly importBytes: number;
  private readonly deadlineMs: number;
  private plan!: SeedPlan;
  private pre!: Preflight;
  private progress!: SeedProgress;
  private runRows = 0;
  /** Count ranges finished in this run: finalization advances without copying a row. */
  private runCounted = 0;
  private limits = new Map<string, number>();
  /** The tables the current piece found and locked (seed-reads.ts); null for a preflight piece. */
  private found: SeedTables | null = null;
  private avgRowBytes = new Map<string, number>();

  constructor(private readonly primary: BrainEngine, private readonly target: PieceTarget, private readonly opts: PieceSeedOptions) {
    this.now = opts.now ?? (() => new Date());
    this.clock = opts.clock ?? (() => performance.now());
    this.startedMs = this.clock();
    this.budgetMs = opts.budgetMs === undefined ? DEFAULT_SEED_BUDGET_MS : opts.budgetMs;
    this.batchRows = opts.batchRows ?? DEFAULT_SEED_BATCH_ROWS;
    this.importRows = Math.max(1, opts.batchRows ?? opts.importCallRows ?? SEED_IMPORT_CALL_ROWS);
    this.importBytes = opts.batchRows === undefined ? Math.max(1, opts.importCallBytes ?? SEED_IMPORT_CALL_MAX_BYTES) : Infinity;
    this.deadlineMs = opts.pieceDeadlineMs ?? SEED_PIECE_DEADLINE_MS;
  }

  private remainingMs(): number {
    return this.budgetMs === null ? Infinity : this.budgetMs - (this.opts.budgetSpentMs ?? 0) - (this.clock() - this.startedMs);
  }

  private stopIfDue(phase: string, relation: string | null): void {
    if (this.opts.signal?.aborted) throw this.stop('seed_interrupted', `the seed stopped on Ctrl-C while ${phase}${relation ? ` ${relation}` : ''}`, { phase, relation });
    if (this.remainingMs() <= 0) {
      // No progress across two runs, read from the durable run records: the budget cannot cover one piece, or one step repeats.
      const runs = this.progress?.copy.runs ?? [];
      const prev = runs.length >= 2 ? runs[runs.length - 2] : undefined;
      const twice = this.runRows === 0 && this.runCounted === 0 && prev !== undefined && prev.rows === 0 && !prev.counted && prev.stop === 'seed_budget';
      // Every run checks the preflight first, so a budget that ends inside it can never copy a row: no second run is needed to say so.
      const beforeAny = !this.progress && relation === 'preflight';
      const stuck = twice || beforeAny;
      const why = twice ? '; this run and the one before copied no rows' : beforeAny ? '; every run checks this first, so no run with this budget can copy a row' : '';
      throw this.stop('seed_budget', `the seed reached its ${budgetMinutes(this.budgetMs!)} budget while ${phase}${relation ? ` ${relation}` : ''}${why}`,
        { phase, relation, budget_ms: this.budgetMs }, stuck ? 'no_progress' : undefined);
    }
  }

  private stop(code: SeedStopCode, message: string, detail: Record<string, string | number | boolean | null> = {}, reason?: string): SeedStop {
    const rel = String(detail.relation ?? 'a relation');
    const fix = code === 'seed_budget' && reason === 'no_progress'
      ? `${detail.relation === 'preflight' ? 'The budget ended before the preflight check finished' : `Two runs in a row stopped at the budget without copying a row while ${String(detail.phase ?? 'seeding')}`}. Raise the budget (--budget-minutes <n>), then ${SEED_RESUME_STEP}.`
      : code === 'seed_interrupted' || code === 'seed_budget' || code === 'seed_connection_lost'
      ? `Nothing is lost: ${SEED_RESUME_STEP}.`
      : code === 'seed_piece_timeout' && reason === 'cancel_unconfirmed'
        ? `Ask the database owner to check that the seed's last backend for ${rel} has ended (pg_stat_activity), then ${SEED_RESUME_STEP}.`
        : code === 'seed_piece_timeout'
          ? `A read of ${rel} did not finish inside the piece cap. Ask the database owner to check that table's key index and load (the read is an index range scan on its primary key), then ${SEED_RESUME_STEP}. Raising the cap is not an option.`
          : code === 'seed_count_unknown'
            ? `Ask the database owner to check the query plan of the count on ${rel} (an index range scan on its primary key), then ${SEED_RESUME_STEP}: the counts already taken are kept. A larger transaction limit is not an option.`
            : code === 'seed_import_failed' && reason === 'null_array_element'
              ? nullElementFix(detail)
            : code === 'seed_import_failed' && reason === 'row_too_large'
        ? `The seed cannot copy a row this large. Ask the owner to shrink or remove the oversized ${rel} row (the seed reads it without sending it), then ${SEED_RESUME_STEP}.`
        : code === 'seed_import_failed' && reason === 'missing_parent_source'
              ? 'A source was added while the seed ran. Ask the owner whether to start over with gbrain engine shadow seed --restart (it deletes only the partial store; nothing in the brain changes).'
              : code === 'seed_import_failed'
                ? `Check the shadow store's disk and health (gbrain engine shadow status), then ${SEED_RESUME_STEP}.`
                : code === 'seed_marks_unreadable'
                  ? `Use a brain database login that reads every owner-only mark (one row-level security does not limit), then ${SEED_RESUME_STEP}.`
                  : `${SEED_RESUME_STEP}.`;
    return new SeedStop(code, message, fix, detail, reason, this.progress ? summarizeProgress(this.progress) : undefined);
  }

  private checkpoint(reason: 'checkpoint' | 'intent' = 'checkpoint'): void {
    this.progress.updated_at = this.now().toISOString();
    try {
      this.opts.faults?.beforeWrite?.(reason);
      writeSeedProgress(this.opts.dir, this.progress);
    } catch (e) {
      throw this.checkpointFailure(reason, e);
    }
  }

  /**
   * Runs `fn` in one capped read-only piece transaction. A deadline abort or a server timeout returns 'timeout'; a lost
   * connection is retried with backoff, then stops with `seed_connection_lost`; Ctrl-C stops with `seed_interrupted`.
   * On Postgres the piece notes its backend and transaction start; after a deadline the next piece waits until the server
   * no longer shows that transaction (`SEED_CANCEL_CONFIRM_MS`), or stops with `seed_piece_timeout` / `cancel_unconfirmed`.
   * That wait also covers a deadline the driver could not confirm (it landed on an unfenced statement); without a known
   * backend such a deadline stops at once.
   */
  private async piece<T>(relation: string, phase: string, fn: (tx: BrainEngine) => Promise<T>): Promise<{ ok: true; value: T; ms: number } | { ok: false; ms: number; code: string | null }> {
    for (let attempt = 0; ; attempt++) {
      this.stopIfDue(phase, relation);
      const left = this.remainingMs();
      const deadline = Math.max(1_000, Math.min(this.deadlineMs, left === Infinity ? this.deadlineMs : left + 1_000));
      const timer = new AbortController();
      const handle = setTimeout(() => timer.abort(new Error('piece deadline')), deadline);
      const signal = this.opts.signal ? AbortSignal.any([timer.signal, this.opts.signal]) : timer.signal;
      const t0 = this.clock();
      const pg = hasCapability(this.primary, 'postgres_admin');
      const seen: { backend: { pid: number; xs: string } | null } = { backend: null };
      try {
        const marks = relation === 'owner_only_marks' && this.pre?.tables.has('owner_only_marks');
        // A piece of the marks probes them outside its transaction and locks them as its first statement (marks-probe.ts):
        // under a repeatable read login default the first read fixes the snapshot, and a policy committed after it filters
        // the marks read while the check below still reads the old policy. The probe is asked again inside the snapshot, and
        // a change it finds ends the attempt before any row is read (`retryOnce`). The lock waits under the deadline signal.
        // Every piece but the preflight's catalog reads also asks the v328 reads-complete test of each table of the schema
        // (seed-reads.ts): tables found outside the transaction, locked ACCESS SHARE with the marks as its first
        // statements (a policy change needs ACCESS EXCLUSIVE, so it waits for the piece), found again in the snapshot, and
        // refused when any is not read in full. A table the login cannot select is refused without a lock attempt.
        const guarded = relation !== 'preflight';
        const attempt = async (): Promise<T> => {
          const before: MarksState | null = marks ? await probeOwnerOnlyMarks(outsideQuery(this.primary)) : null;
          const found = guarded ? await discoverSeedTables(outsideQuery(this.primary)) : null;
          if (found && unselectable(found).length) throw new SeedReadsLimitedError(unselectable(found), found.role, found.schema, this.reachedStore() ? 'partial' : 'none');
          return this.primary.transaction(async tx => {
          const names = found ? lockNames(found, before === 'present_lockable') : before === 'present_lockable' ? [MARKS_TABLE] : [];
          if (names.length) {
            const first = digestQuery(pg ? fencedTx(tx, signal) : tx);
            if (found) await first(`SET LOCAL lock_timeout = '${Math.max(1, Math.round(this.opts.lockTimeoutMs ?? DEFAULT_SEED_LOCK_TIMEOUT_MS))}ms'`);
            await lockTables(first, names);
          }
          const settings = [`set_config('statement_timeout', '${deadline}', true)`, `set_config('idle_in_transaction_session_timeout', '${SEED_IDLE_TIMEOUT_MS}', true)`];
          if (pg && this.pre?.serverVersion >= 170000) settings.push(`set_config('transaction_timeout', '${SEED_PIECE_SERVER_TIMEOUT_MS}', true)`);
          const [row] = await tx.executeRaw<{ pid?: number | string; xs?: string }>(`SELECT ${settings.join(', ')}${pg ? `, pg_backend_pid() AS pid, ${SEED_XACT_START_SQL} AS xs` : ''}`);
          if (pg && row?.pid !== undefined && row.xs) seen.backend = { pid: Number(row.pid), xs: row.xs };
          await tx.executeRaw(DIGEST_SESSION_SETTINGS);
          // A piece of the marks refuses a login that cannot read every mark.
          if (before !== null && await marksUnreadableInSnapshot(digestQuery(tx), await checkMarksInSnapshot(digestQuery(tx), before))) throw this.marksUnreadable(phase);
          this.found = found;
          if (found) {
            await checkTablesInSnapshot(digestQuery(tx), found);
            await refuseLimitedReads(digestQuery(tx), found, this.reachedStore() ? 'partial' : 'none');
          }
          // On Postgres every statement of the piece carries the deadline signal, so the driver fences it and a deadline
          // cancel is confirmed (the shrink path) instead of ending as an unconfirmed cancel.
          const piece = pg ? fencedTx(tx, signal) : tx;
          await this.opts.faults?.inPiece?.(relation, piece);
          return fn(piece);
          }, { readOnly: true, signal });
        };
        const value = marks || guarded ? await retryOnce(attempt) : await attempt();
        const ms = this.clock() - t0;
        this.notePiece(ms);
        return { ok: true, value, ms };
      } catch (e) {
        rethrowCapabilityRefusal(e);
        if (e instanceof RowTooLarge) {
          throw this.stop('seed_import_failed', `a row of ${relation} is ${e.bytes} bytes, over the ${e.cap} byte cap on one row, so it was not read; nothing was changed`,
            { phase, relation, row_bytes: e.bytes, byte_cap: e.cap }, 'row_too_large');
        }
        const ms = this.clock() - t0;
        if (this.opts.signal?.aborted) throw this.stop('seed_interrupted', `the seed stopped on Ctrl-C while ${phase} ${relation}`, { phase, relation });
        const cancelFailure = (e as { cancelFailure?: unknown } | null)?.cancelFailure;
        // The driver cannot confirm a cancel when the deadline lands on a statement it does not fence (BEGIN, the
        // settings, or the ROLLBACK the driver sends after a server statement timeout that beat the client timer). On
        // Postgres the release proof is the server's own view: wait until it no longer shows the transaction, as after
        // any deadline, and stop with `cancel_unconfirmed` only when it still does at the end of the window.
        if (cancelFailure !== undefined && !(timer.signal.aborted && seen.backend)) {
          throw this.stop('seed_piece_timeout', `a piece read of ${relation} passed its deadline and the server did not confirm the cancel`,
            { phase, relation, elapsed_ms: Math.round(ms), deadline_ms: deadline, code: safeCode(cancelFailure) }, 'cancel_unconfirmed');
        }
        if (timer.signal.aborted || isServerTimeout(e)) {
          this.notePiece(ms);
          if (seen.backend) await this.confirmReleased(seen.backend, relation, phase, ms, deadline);
          return { ok: false, ms, code: safeCode(e) };
        }
        if (isConnectionLoss(e) && attempt < CONNECTION_RETRIES) {
          await new Promise(r => setTimeout(r, Math.min(8_000, 1_000 * 2 ** attempt)));
          continue;
        }
        if (isConnectionLoss(e)) {
          throw this.stop('seed_connection_lost', `the connection to the brain was lost ${CONNECTION_RETRIES + 1} times while ${phase} ${relation}`, { phase, relation, code: safeCode(e), attempts: attempt + 1 });
        }
        throw e;
      } finally {
        clearTimeout(handle);
      }
    }
  }

  /** Polls, in short transactions of its own, until the server no longer shows the timed-out piece's transaction. */
  private async confirmReleased(backend: { pid: number; xs: string }, relation: string, phase: string, ms: number, deadline: number): Promise<void> {
    const until = this.clock() + SEED_CANCEL_CONFIRM_MS;
    // The window is also kept in real time: a poll that never answers (a stalled checkout or server) must not hold the
    // command and its lifecycle lock past it, whatever the injected clock says.
    const realUntil = Date.now() + SEED_CANCEL_CONFIRM_MS;
    for (;;) {
      let open: boolean | null = null;
      try {
        const poll = this.primary.executeRaw<{ x: number }>(SEED_RELEASE_POLL_SQL, [backend.pid, backend.xs]);
        poll.catch(() => undefined); // silent-read-ok: a late failure of an abandoned poll is not unhandled
        let timer: ReturnType<typeof setTimeout> | undefined;
        const rows = await Promise.race([poll, new Promise<null>(r => { timer = setTimeout(() => r(null), Math.max(1, realUntil - Date.now())); })])
          .finally(() => clearTimeout(timer));
        open = rows === null ? null : rows.length > 0;
        if (rows === null) throw this.confirmFailure(relation, phase, ms, deadline);
      } catch (e) {
        rethrowCapabilityRefusal(e);
        if (e instanceof SeedStop) throw e; // silent-read-ok: an unanswered poll is "not known yet", never "released"; the loop polls again and fails at its deadline
        open = null;
      }
      if (open === false) return;
      if (this.clock() >= until || Date.now() >= realUntil) throw this.confirmFailure(relation, phase, ms, deadline);
      await new Promise(r => setTimeout(r, 200));
    }
  }

  private confirmFailure(relation: string, phase: string, ms: number, deadline: number): SeedStop {
    return this.stop('seed_piece_timeout', `a piece read of ${relation} passed its deadline and the server still showed its transaction ${Math.round(SEED_CANCEL_CONFIRM_MS / 1000)} seconds later`,
      { phase, relation, elapsed_ms: Math.round(ms), deadline_ms: deadline }, 'cancel_unconfirmed');
  }

  private notePiece(ms: number): void {
    if (!this.progress) return;
    this.progress.copy.pieces += 1;
    this.progress.copy.longest_piece_ms = Math.max(this.progress.copy.longest_piece_ms, Math.round(ms));
  }

  // -------------------------------------------------------------------------------------------------------------------

  async run(): Promise<{ record: PieceSeedRecord; path: string; resumed: boolean }> {
    this.plan = await this.target.seedPlan();
    await this.preflight();
    const resumed = await this.loadOrStart();
    // A resumed seed is already claimed; bind the rechecked primary context
    // before it settles receipts or writes a following batch.
    if (resumed) await this.configureFingerprintContext();
    // The held flag is copied before any row (and on every resume): an addon that cannot hold refuses here.
    if (this.pre.held) await this.target.holdOwnerOnly(this.progress.seed_id);
    await this.settleIntent();
    if (resumed) await this.checkStoreSuffix();
    this.progress.copy.runs.push({ started_at: this.now().toISOString(), ended_at: null, rows: 0, stop: null });
    this.checkpoint();
    try {
      for (const { relation } of this.plan.relations) await this.copyRelation(relation);
      await this.countAll();
      await this.bindingCheck();
      await this.ownerOnlyCheck();
      // The checks above can take a while; a Ctrl-C that arrived during them must not end as a published seed.
      if (this.opts.signal?.aborted) throw this.stop('seed_interrupted', 'the seed stopped on Ctrl-C before it published seed.json', { phase: 'publishing', relation: null });
      const record = this.record();
      this.endRun(null);
      const path = seedRecordPath(this.opts.dir);
      // seed.json first, durably; then the generation marker; the progress file last.
      try {
        writeDurable(path, JSON.stringify(record, null, 2) + '\n');
      } catch (e) {
        throw this.checkpointFailure('final_record', e);
      }
      removeSeedIncomplete(this.opts.dir);
      removeSeedProgress(this.opts.dir);
      return { record, path, resumed };
    } catch (e) {
      const cause = e instanceof SeedStop ? e.code : e instanceof SeedReadsLimitedError ? e.code : 'error';
      try { this.endRun(cause); } catch { /* the stop below names the cause */ }
      throw e;
    }
  }

  private endRun(stop: string | null): void {
    const run = this.progress.copy.runs[this.progress.copy.runs.length - 1];
    if (run) { run.ended_at = this.now().toISOString(); run.rows = this.runRows; run.counted = this.runCounted; run.stop = stop; }
    if (stop !== null) this.checkpoint();
  }

  private checkpointFailure(reason: 'checkpoint' | 'intent' | 'final_record' | 'receipt_read' | 'marker', e: unknown): SeedStop {
    return new SeedStop('seed_checkpoint_failed', `the seed could not write its ${reason === 'final_record' ? 'seed.json' : reason === 'receipt_read' ? 'store receipt check' : reason === 'marker' ? 'generation marker' : 'progress file'} (${safeCode(e) ?? 'write_failed'})`,
      reason === 'receipt_read'
        ? `Check the shadow store (gbrain engine shadow status), then ${SEED_RESUME_STEP}: an import call whose receipt could not be read is never taken as not committed.`
        : `Free disk space or fix the shadow directory's permissions, then ${SEED_RESUME_STEP}: the last durable checkpoint is kept, and an import call it did not record is settled from the store.`,
      { errno: safeCode(e), phase: reason }, reason, this.progress ? summarizeProgress(this.progress) : undefined);
  }

  /** One keyset piece of `relation`; the marks are read with the check that this login reads every one of them, in the same statement. */
  private async readOf(relation: string, phase: string, tx: BrainEngine, read: DigestPlan, cursor: readonly string[] | null, upper: readonly string[], limit: number): ReturnType<typeof readPiece> {
    const fingerprintContext = await probeSeedFingerprintContext(digestQuery(tx));
    if (fingerprintContext !== this.pre.fingerprintContext) {
      throw this.progressStop('fingerprint_context_changed', 'the primary fingerprint semantics changed while this seed was reading, so no further rows were imported',
        `Resume against the same primary fingerprint semantics, or ${SEED_RESUME_STEP}.`, { expected: this.pre.fingerprintContext, actual: fingerprintContext });
    }
    const marks = relation === 'owner_only_marks' && this.pre?.tables.has(relation);
    const guard = marks ? await marksReadableExpr(digestQuery(tx)) : this.found ? readsCompleteExpr(this.found) : null;
    const piece = await readPiece(tx, read, cursor, upper, limit, this.pieceMaxBytes, this.rowCapBytes, guard ?? undefined);
    if (guard !== null && piece.guard !== true) throw marks ? this.marksUnreadable(phase) : await this.readsLimited(tx, relation);
    return piece;
  }

  /** True once a row, or a hold, may have reached the store: a refusal then leaves a partial seed (`outcome: 'partial'`). */
  private reachedStore(): boolean {
    return this.runRows > 0 || Object.values(this.progress?.relations ?? {}).some(r => r.rows_read > 0);
  }

  /** The refusal for a read whose own statement found the login's reads of a table limited (the tables are asked again). */
  private readsLimited(tx: BrainEngine, relation: string): Promise<SeedReadsLimitedError> {
    return readsLimitedError(digestQuery(tx), this.found!, relationTables(relation), this.reachedStore() ? 'partial' : 'none');
  }

  private marksUnreadable(phase: string): SeedStop {
    return this.stop('seed_marks_unreadable', 'row-level security limits what this login reads of owner_only_marks, so a seed would copy only some of them; seed.json was not written',
      { phase, relation: 'owner_only_marks' }, 'owner_only_marks_unreadable');
  }

  /**
   * Before seed.json: the login still reads every mark, and a held flag set while the seed copied is held by the store
   * too (the pieces are not one snapshot; a flag once held stays held).
   */
  private async ownerOnlyCheck(): Promise<void> {
    const r = await this.piece('owner_only_marks', 'checking', async tx => ({ held: await primaryOwnerOnlyHeld(digestQuery(tx)) }));
    if (!r.ok) throw this.stop('seed_piece_timeout', 'the owner-only check before seed.json did not finish inside the piece cap', { phase: 'publishing', code: r.code }, 'preflight');
    if (r.value.held) await this.target.holdOwnerOnly(this.progress.seed_id);
  }

  private async preflight(): Promise<void> {
    const plan = this.plan;
    const piece = await this.piece('preflight', 'checking', async tx => {
      const query = digestQuery(tx);
      const [v] = await query('SHOW server_version_num');
      // The whole lower()/space table once here; each piece then re-reads only the cheap probe.
      const fingerprintContext = await probeSeedFingerprintContext(query, { table: true });
      const tables = new Set(await primaryTables(query));
      const reads = new Map<string, RelationRead>();
      for (const { relation, key } of plan.relations) {
        if (!tables.has(relation)) continue;
        const read = await relationRead(tx, relation, key);
        reads.set(relation, { relation, read, digested: sortKeyUnsupported(read.key) === null });
      }
      const [db] = await query('SELECT oid::text AS oid, current_schema()::text AS schema FROM pg_database WHERE datname = current_database()');
      const unreadable = await ownerOnlyMarksUnreadable(query);
      const held = await primaryOwnerOnlyHeld(query);
      const covered = new Set<string>([
        ...plan.relations.map(r => r.relation), ...plan.carried.map(([t]) => t), ...plan.not_copied.map(n => n.table),
      ]);
      // belief_* first: those rows block the swap.
      const gapCandidates = [...tables].filter(t => !covered.has(t)).sort((x, y) => Number(!x.startsWith('belief_')) - Number(!y.startsWith('belief_')) || (x < y ? -1 : x > y ? 1 : 0));
      return {
        serverVersion: Number(v?.server_version_num ?? 0), tables, reads, gapCandidates, unreadable, held, fingerprintContext,
        oid: db?.oid == null ? null : String(db.oid), schema: db?.schema == null ? null : String(db.schema),
      };
    });
    if (!piece.ok) throw this.stop('seed_piece_timeout', 'the seed preflight (catalog reads) did not finish inside the piece cap', { phase: 'preflight', code: piece.code }, 'preflight');
    const { serverVersion, tables, reads, oid, schema, gapCandidates, unreadable, held, fingerprintContext } = piece.value;
    // Before anything is written: a login whose reads of the marks row-level security limits would copy only some.
    if (unreadable) throw this.marksUnreadable('preflight');
    // Likewise a login whose reads of any other table row-level security limits (or that cannot select it): refused before a row.
    await refuseLimitedReads(outsideQuery(this.primary), await discoverSeedTables(outsideQuery(this.primary)), this.reachedStore() ? 'partial' : 'none');
    for (const r of reads.values()) {
      if (!r.digested) {
        throw new SeedStop('seed_import_failed', `${r.relation} has a key the store's digest entries cannot sort, so a piece seed cannot prove where it stopped; nothing was copied`,
          'Run the seed with the gbrain build that matches this brain\'s schema (gbrain upgrade), or report the table\'s key types.', { relation: r.relation, phase: 'preflight' }, 'unsupported_key');
      }
    }
    // A separate transaction each: pg_control_*() can need a privilege the seed's role lacks, and a failure would abort the preflight.
    const control = async (sql: string): Promise<string | null> => {
      if (!hasCapability(this.primary, 'postgres_admin')) return null;
      const r = await this.piece('preflight', 'checking', async tx => (await tx.executeRaw<{ s: string }>(sql))[0]?.s ?? null)
        // silent-read-ok: pg_control_*() can need a privilege the role lacks; null is recorded as "restore detection off", not hidden
        .catch((e: unknown) => { rethrowCapabilityRefusal(e); if (e instanceof SeedStop && e.code !== 'seed_budget') throw e; return null; });
      return r && r.ok ? r.value : null;
    };
    const systemIdentifier = await control('SELECT system_identifier::text AS s FROM pg_control_system()');
    const timeline = await control('SELECT timeline_id::text AS s FROM pg_control_checkpoint()');
    // One bounded EXISTS per gap table, each in its own piece, so a table the role cannot read is `unknown` and never
    // aborts the preflight. The seed goes on either way: gap rows block the swap, not the shadow.
    const gapTables: string[] = [];
    const gapUnknown: string[] = [];
    for (const t of gapCandidates) {
      const r = await this.piece('preflight', 'checking', async tx =>
        (await digestQuery(tx)(`SELECT EXISTS (SELECT 1 FROM ${quoteIdent(t)}) AS e`))[0]?.e).catch((e: unknown) => { if (e instanceof SeedStop && e.code !== 'seed_budget') throw e; return null; });
      if (!r || !r.ok) gapUnknown.push(t);
      else if (r.value === true || r.value === 't') gapTables.push(t);
    }
    this.pre = {
      serverVersion, tables, reads, gapTables, held, fingerprintContext,
      compat: compatDescriptor(this.opts.addonBuild, plan, reads),
      identity: { brain: this.opts.brain, system_identifier: systemIdentifier, database_oid: oid, schema, timeline },
    };
    this.opts.onEvent?.({ kind: 'gap_probe', detail: gapTables.join(','), unknown: gapUnknown });
  }

  private arity(): Map<string, number> {
    return new Map(this.plan.relations.map(r => [r.relation, r.key.length]));
  }

  private progressStop(reason: string, message: string, fix: string, detail: Record<string, string | number | boolean | null> = {}): SeedStop {
    const code: SeedStopCode = reason === 'orphan' ? 'seed_progress_orphan' : ['damaged', 'oversized', 'symlink', 'access_denied'].includes(reason) ? 'seed_progress_corrupt' : 'seed_progress_mismatch';
    return new SeedStop(code, message, fix, { ...detail, reason }, reason);
  }

  /** Loads the progress file and checks its binding, or starts a new seed. Returns whether it resumed. */
  private async loadOrStart(): Promise<boolean> {
    const read = readSeedProgress(this.opts.dir, this.arity(), { now: this.now() });
    const store = storeIdentity(this.opts.storePath);
    const restart = 'ask the owner whether to start over with gbrain engine shadow seed --restart (it deletes only the partial store; nothing in the brain changes)';
    if (read.kind === 'corrupt') {
      const kept = read.kept.split('/').pop() ?? null;
      if (read.problem !== 'access_denied') {
        const marker = readSeedIncomplete(this.opts.dir);
        if (marker && marker !== 'damaged') { try { writeSeedIncomplete(this.opts.dir, { ...marker, quarantined: kept ?? undefined }); } catch { /* the marker still says partial */ } }
      }
      throw this.progressStop(read.problem,
        read.problem === 'access_denied'
          ? `the seed's progress file cannot be read (${read.reason}); nothing was changed`
          : `the seed's progress file failed its check (${read.reason}) and was kept as ${kept}`,
        read.problem === 'access_denied'
          ? `Give this user read and write access to the shadow directory, then ${SEED_RESUME_STEP}.`
          : `The partial store cannot be resumed without it. Keep the kept file for diagnosis, then ${restart}.`,
        { kept });
    }
    if (read.kind === 'ok' && !store) {
      throw this.progressStop('orphan', 'the seed has a progress file but the Rust store directory is missing; nothing was changed',
        `Restore the shadow directory's store, or ${restart}.`);
    }
    if (read.kind === 'ok') {
      const p = read.progress;
      const id = this.pre.identity;
      const was = p.binding.primary;
      const ident = (expected: string | null | undefined, actual: string | null | undefined) => ({ expected: expected ?? null, actual: actual ?? null });
      if (p.binding.store.dev !== store!.dev || p.binding.store.ino !== store!.ino) {
        throw this.progressStop('detached_store', 'the Rust store directory is not the one this partial seed wrote (it was replaced or moved), so it was not resumed; nothing was changed',
          `Put back the store that belongs with this progress file, or ${restart}.`);
      }
      if (p.binding.compat !== this.pre.compat) {
        throw this.progressStop('incompatible_build', 'the brain schema or the gbrain build changed since this partial seed started, so it was not resumed; nothing was changed',
          `Resume with the gbrain build and brain schema that started the seed, or ${restart}.`, { expected: p.binding.compat.slice(0, 12), actual: this.pre.compat.slice(0, 12) });
      }
      if (p.fingerprint_context !== this.pre.fingerprintContext) {
        throw this.progressStop('fingerprint_context_changed', 'the primary fingerprint semantics changed since this partial seed started, so it was not resumed; nothing was changed',
          `Resume against the same primary fingerprint semantics, or ${restart}.`, { expected: p.fingerprint_context, actual: this.pre.fingerprintContext });
      }
      // A weaker identity than at the start cannot prove it is the same database.
      for (const k of ['system_identifier', 'timeline'] as const) {
        if (was[k] && !id[k]) {
          throw this.progressStop('identity_unavailable', `the seed could not read the database's ${k} that it read when it started, so it cannot prove this is the same database; nothing was changed`,
            `Run the seed with the database role that started it, or ${restart}.`, { field: k });
        }
      }
      const mismatch = (['brain', 'system_identifier', 'database_oid', 'schema', 'timeline'] as const)
        .filter(k => (was[k] ?? null) !== null && (id[k] ?? null) !== null && was[k] !== id[k]);
      if (mismatch.length) {
        const first = mismatch[0]!;
        const shown = first === 'brain' || first === 'schema' ? ident(String(was[first]).slice(0, 64), String(id[first]).slice(0, 64)) : ident(String(was[first]).slice(0, 24), String(id[first]).slice(0, 24));
        throw this.progressStop('identity_changed', `the partial seed was taken from a different database (${mismatch.join(', ')} changed), so it was not resumed; nothing was changed`,
          `Run the seed against the brain that started it, or ${restart}.`, { mismatch: mismatch.join(','), expected: shown.expected, actual: shown.actual });
      }
      this.progress = p;
      // The store must hold this seed (a claim that never happened is made now: the progress is written before the claim).
      try {
        await this.target.relationEntries(p.seed_id, this.plan.relations[0]!.relation, null, null, 1);
      } catch (e) {
        // Only a progress file that never wrote a row may claim an unclaimed store: that is a crash between the progress
        // write and the claim. Any other unclaimed store is a replacement (a directory can come back with the same inode).
        const untouched = p.intent === null && Object.values(p.relations).every(r => r.calls === 0 && r.cursor === null);
        if (/no seed owns the store/.test(String((e as Error)?.message)) && untouched) await this.claim();
        else if (/no seed owns the store/.test(String((e as Error)?.message))) {
          throw this.progressStop('detached_store', 'the Rust store is empty but the progress file says rows were copied into it (the store was replaced), so it was not resumed; nothing was changed',
            `Put back the store that belongs with this progress file, or ${restart}.`, { mismatch: 'unclaimed' });
        } else if (/holds seed/.test(String((e as Error)?.message))) {
          throw this.progressStop('detached_store', 'the Rust store holds a different seed than the progress file names, so it was not resumed; nothing was changed',
            `Put back the store that belongs with this progress file, or ${restart}.`, { mismatch: 'seed_id' });
        } else throw e;
      }
      this.opts.onEvent?.({ kind: 'resume', detail: `${summarizeProgress(p).tables_done}/${summarizeProgress(p).tables}` });
      return true;
    }
    if (!store) throw this.progressStop('orphan', 'the Rust store directory is missing', `Run gbrain engine shadow seed again; if it repeats, ${restart}.`);
    // No progress file: a new seed. The store must be empty (an older build's partial store has no progress file).
    const marker = readSeedIncomplete(this.opts.dir);
    if (marker) {
      throw this.progressStop('orphan', 'a partial seed was started here but its progress file is gone, so it cannot be resumed; nothing was changed',
        `Look for a kept seed-progress.json.corrupt-* file in the shadow directory, or ${restart}.`);
    }
    const started = this.now();
    const seedId = this.opts.seedId ?? `seed-${started.toISOString().replace(/[-:.]/g, '')}-${randomUUID().slice(0, 8)}`;
    this.progress = {
      version: SEED_PROGRESS_VERSION, seed_id: seedId, started_at: started.toISOString(), primary_engine: this.opts.primaryEngine,
      fingerprint_context: this.pre.fingerprintContext,
      ...(this.opts.storage ? { storage: this.opts.storage } : {}),
      binding: { store, primary: this.pre.identity, compat: this.pre.compat },
      relations: Object.fromEntries(this.plan.relations.map(r => [r.relation, newRelationProgress()])),
      values: {}, deferred: {}, uncertain: [], intent: null, counts: {},
      copy: { pieces: 0, longest_piece_ms: 0, runs: [] }, updated_at: started.toISOString(),
    };
    await this.claim(true);
    return false;
  }

  /** Claims the empty store for this seed with a zero-row import (the marker and progress file are written first). */
  private async claim(fresh = false): Promise<void> {
    if (fresh) {
      // Probe before writing anything: a store an older build left partial must not get a progress file.
      try {
        await this.target.relationEntries(this.progress.seed_id, this.plan.relations[0]!.relation, null, null, 1);
      } catch (e) {
        const msg = String((e as Error)?.message);
        if (/holds seed/.test(msg)) {
          throw this.progressStop('legacy_partial', 'the Rust store already holds rows of a seed that has no progress file (an older gbrain started it), so it cannot be resumed; nothing was changed',
            'Run gbrain engine shadow seed --restart to delete the partial store and start over (nothing in the brain changes).');
        }
        if (!/no seed owns the store/.test(msg)) throw e;
      }
      try {
        writeSeedIncomplete(this.opts.dir, { version: 1, seed_id: this.progress.seed_id, started_at: this.progress.started_at });
      } catch (e) {
        throw this.checkpointFailure('marker', e);
      }
      this.checkpoint();
    }
    // The first claim writes the context and the seeded format barrier in one
    // store transaction before an empty import can claim any relation.
    await this.configureFingerprintContext();
    try {
      await this.target.importRelation(this.progress.seed_id, this.plan.relations[0]!.relation, [], []);
    } catch (e) {
      if (/the store (holds seed|is not empty)/.test(String((e as Error)?.message))) {
        throw this.progressStop('legacy_partial', 'the Rust store already holds data that is not part of this seed, so nothing was copied',
          'Run gbrain engine shadow seed --restart to delete the partial store and start over (nothing in the brain changes).');
      }
      throw e;
    }
  }

  /** Binds every import path, including resume, before it can write a row. */
  private async configureFingerprintContext(): Promise<void> {
    await this.target.configureSeedFingerprintContext(this.progress.seed_id, this.pre.fingerprintContext);
  }

  /**
   * Settles an import call a crash interrupted. The store's digest entry for the call's first row says whether it
   * committed (a failed probe stops the seed: it is never read as "not committed"). A committed call is replayed: its
   * interval is read again from the primary and written through `replaceInterval`, and the replay's own counters are
   * added, so the counters stay exact. `sources` rows cannot be removed, so a committed `sources` call is proven by the
   * witness alone. An uncommitted call is simply read again from the cursor.
   */
  private async settleIntent(): Promise<void> {
    const intent = this.progress.intent;
    if (!intent) return;
    const rel = this.progress.relations[intent.relation]!;
    const info = this.pre.reads.get(intent.relation);
    let committed: boolean;
    try {
      // Committed: the store holds an entry anywhere in the call's interval. The first row's witness is not enough: a
      // replay that already ran may have removed that row, and a second crash must settle the same way as the first.
      const { lo, hi } = intervalBounds(intent, info?.read.key);
      // (A relation the primary no longer has is judged by the witness alone: there is no key to bound the interval by.)
      const entries = intent.first_sort === null ? []
        : info ? await this.target.relationEntries(this.progress.seed_id, intent.relation, lo, hi, 1)
          : await this.target.relationEntries(this.progress.seed_id, intent.relation, intent.first_sort, null, 1);
      // A saved replay baseline also proves it: a replay starts only on a committed call, and a later replay may have
      // emptied the interval (the primary deleted its rows) after it displaced entries the baseline still accounts for.
      committed = info ? entries.length > 0 || intent.replay != null : entries[0]?.sort === intent.first_sort;
    } catch (e) {
      throw this.checkpointFailure('receipt_read', e);
    }
    if (committed && info && BOOTSTRAP_RELATIONS.has(intent.relation) && this.opts.scratchStore) {
      const count = await this.recountOnScratch(intent, info);
      rel.rows_read += count.rows;
      rel.imported += count.result.imported;
      rel.skipped += count.result.skipped;
      rel.dropped += count.result.dropped;
      rel.unmapped_columns = [...new Set([...rel.unmapped_columns, ...count.result.unmapped_columns])].sort();
      for (const [kind, n] of Object.entries(count.result.losses ?? {})) this.progress.values[kind] = (this.progress.values[kind] ?? 0) + n;
      this.progress.uncertain.push({
        relation: intent.relation, call: intent.call, rows: count.rows, outcome: 'witness', upserted: count.result.imported, dropped: count.result.dropped,
        ...(count.unmatched > 0 ? { unverified: count.unmatched } : {}),
      });
      this.runRows += count.rows;
    } else if (committed && info && !BOOTSTRAP_RELATIONS.has(intent.relation)) {
      const replay = await this.replayInterval(intent, info);
      rel.rows_read += replay.rows;
      rel.imported += replay.result.upserted;
      rel.dropped += replay.result.dropped;
      rel.unmapped_columns = [...new Set([...rel.unmapped_columns, ...replay.result.unmapped_columns])].sort();
      for (const [kind, n] of Object.entries(replay.result.losses)) this.progress.values[kind] = (this.progress.values[kind] ?? 0) + n;
      for (const [name, n] of Object.entries(replay.removed)) {
        const r = this.progress.relations[name];
        if (r && n > 0) r.displaced_entries = (r.displaced_entries ?? 0) + n;
      }
      this.progress.uncertain.push({
        relation: intent.relation, call: intent.call, rows: replay.rows, outcome: 'replayed',
        upserted: replay.result.upserted, deleted: replay.result.deleted, dropped: replay.result.dropped, displaced: replay.result.displaced,
      });
      this.runRows += replay.rows;
    } else if (committed) {
      // No scratch store to recount on: the rows are in the store, their counters are not known.
      rel.rows_read += intent.rows;
      this.progress.uncertain.push({ relation: intent.relation, call: intent.call, rows: intent.rows, outcome: 'unknown' });
    }
    if (committed) {
      rel.cursor = intent.last_key;
      rel.calls = intent.call;
    }
    this.progress.intent = null;
    this.opts.onEvent?.({ kind: 'settled', relation: intent.relation, detail: committed ? 'committed' : 'not_committed' });
    this.checkpoint();
  }

  /**
   * A committed crashed call in `sources` or `config`: the rows the store committed (its own entries in the interval, so
   * the count is the store's whatever the primary holds now) that the primary still holds unchanged, imported into a new
   * scratch store for the counters. A committed row the primary no longer holds as it was cannot be recounted: it is
   * counted in `rows` and reported as `unmatched`.
   */
  private async recountOnScratch(intent: SeedProgressIntent, info: RelationRead): Promise<{ rows: number; unmatched: number; result: SeedImportResult }> {
    const { lo, hi } = intervalBounds(intent, info.read.key);
    const committed = new Map<string, string>();
    try {
      for (let from = lo; ;) {
        const page = await this.target.relationEntries(this.progress.seed_id, intent.relation, from, hi, 5000);
        for (const e of page) committed.set(e.sort, e.digest);
        if (page.length < 5000) break;
        from = `${page[page.length - 1]!.sort}00`;
      }
    } catch (e) {
      throw this.checkpointFailure('receipt_read', e);
    }
    const total: SeedImportResult = { imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} } as SeedImportResult;
    let matched = 0;
    let scratch: Awaited<ReturnType<NonNullable<PieceSeedOptions['scratchStore']>>> | null = null;
    try {
      scratch = await this.opts.scratchStore!();
      await scratch.configureSeedFingerprintContext(
        this.progress.seed_id,
        this.progress.fingerprint_context
      );
      await scratch.importRelation(this.progress.seed_id, intent.relation, [], []);
      await this.readIntervalPieces(intent, info, async rows => {
        const keep = rows.filter(r => committed.get(sortKey(info.read.key, r.key).toString('hex')) === rowDigest(r.values).toString('hex'));
        if (!keep.length) return;
        const digests = keep.map((r): SeedDigest => ({ sort: sortKey(info.read.key, r.key).toString('hex'), digest: rowDigest(r.values).toString('hex') }));
        const part = await scratch!.importRelation(this.progress.seed_id, intent.relation, keep.map(r => r.values), digests);
        matched += keep.length;
        total.imported += part.imported;
        total.skipped += part.skipped;
        total.dropped += part.dropped;
        total.unmapped_columns = [...new Set([...total.unmapped_columns, ...part.unmapped_columns])].sort();
        for (const [kind, n] of Object.entries(part.losses ?? {})) total.losses[kind] = (total.losses[kind] ?? 0) + n;
      });
      return { rows: committed.size, unmatched: committed.size - matched, result: total };
    } catch (e) {
      if (e instanceof SeedStop || e instanceof SeedReadsLimitedError) throw e;
      throw this.importFailure(intent.relation, e, 'recount');
    } finally {
      await scratch?.close().catch(() => undefined);
    }
  }

  /**
   * Reads the rows of `(cursor_before, last_key]` as the primary holds them now, one capped piece at a time, and hands each
   * piece to `each` with the end of the store range it covers (`null` for the last piece: the interval's own end), so
   * memory holds one piece however large the interval has grown since the crash.
   */
  private async readIntervalPieces(intent: SeedProgressIntent, info: RelationRead, each: (rows: KeysetRow[], end: string | null) => Promise<void>): Promise<void> {
    const { read } = info;
    let after: readonly string[] | null = intent.cursor_before;
    for (;;) {
      // The runtime disk floor holds here too: a replay or recount writes, and it runs before the copy's own check.
      this.opts.diskFloor?.();
      const limit = Math.max(SEED_PIECE_MIN_ROWS, this.batchRows);
      const from = after;
      const res = await this.piece(intent.relation, 'replaying an interrupted import of', tx => this.readOf(intent.relation, 'replaying', tx, read, from, intent.last_key, limit));
      if (!res.ok) throw this.stop('seed_piece_timeout', `re-reading an interrupted import of ${intent.relation} did not finish inside the piece cap`, { phase: 'replay', relation: intent.relation, code: res.code }, 'replay');
      const rows = res.value.rows;
      const last = rows.length < limit && !res.value.truncated;
      await each(rows, last ? null : `${sortKey(read.key, rows[rows.length - 1]!.key).toString('hex')}00`);
      if (last) return;
      after = rows[rows.length - 1]!.key;
    }
  }

  /**
   * Reads `(cursor_before, last_key]` again, piece by piece, and makes the store's entries in that interval exactly those
   * rows. Before the first piece it writes the digest entry counts the store holds (the intent's `replay` baseline), so a
   * replay that crashes and is repeated still knows how many entries it removed outside the interval (rows it displaced,
   * with their tags): `removed` per relation.
   */
  private async replayInterval(intent: SeedProgressIntent, info: RelationRead): Promise<{ rows: number; result: SeedFollowResult; removed: Record<string, number> }> {
    const { read } = info;
    const { lo, hi } = intervalBounds(intent, read.key);
    const affected = [intent.relation, ...(DISPLACE_CARRIES[intent.relation] ?? [])];
    try {
      if (!intent.replay) {
        const held: Record<string, number> = {};
        for (const name of affected) held[name] = (await this.target.relationDigest(this.progress.seed_id, name, null, null)).rows;
        intent.replay = { held, interval: (await this.target.relationDigest(this.progress.seed_id, intent.relation, lo, hi)).rows };
        this.checkpoint();
      }
    } catch (e) {
      if (e instanceof SeedStop || e instanceof SeedReadsLimitedError) throw e;
      throw this.checkpointFailure('receipt_read', e);
    }
    const sum: SeedFollowResult = { upserted: 0, deleted: 0, skipped_older: 0, displaced: 0, dropped: 0, unmapped_columns: [], losses: {} };
    let rows = 0;
    let from = lo;
    await this.readIntervalPieces(intent, info, async (piece, end) => {
      const upto = end ?? hi; // the last piece runs to the interval's end, so deletions after the final row go too
      const digests = piece.map((r): SeedDigest => ({ sort: sortKey(read.key, r.key).toString('hex'), digest: rowDigest(r.values).toString('hex') }));
      let part: SeedFollowResult;
      try {
        part = await this.target.replaceInterval(this.progress.seed_id, intent.relation, nextGeneration(), from, upto, piece.map(r => r.values), digests);
      } catch (e) {
        throw this.importFailure(intent.relation, e, 'replay');
      }
      rows += piece.length;
      sum.upserted += part.upserted;
      sum.deleted += part.deleted;
      sum.skipped_older += part.skipped_older;
      sum.displaced += part.displaced;
      sum.dropped += part.dropped;
      sum.unmapped_columns = [...new Set([...sum.unmapped_columns, ...part.unmapped_columns])].sort();
      for (const [kind, n] of Object.entries(part.losses)) sum.losses[kind] = (sum.losses[kind] ?? 0) + n;
      from = upto;
    });
    await this.opts.faults?.afterReplay?.(intent.relation);
    // What the replay changed outside its interval is the entries the store lost beyond the rows it was given.
    const removed: Record<string, number> = {};
    try {
      for (const name of affected) {
        const now = (await this.target.relationDigest(this.progress.seed_id, name, null, null)).rows;
        const expected = intent.replay!.held[name]! + (name === intent.relation ? rows - intent.replay!.interval : 0);
        removed[name] = Math.max(0, expected - now);
      }
    } catch (e) {
      throw this.checkpointFailure('receipt_read', e);
    }
    return { rows, result: sum, removed };
  }

  /** On resume: the store holds no entry past each unfinished relation's cursor (anything there was written outside this seed). */
  private async checkStoreSuffix(): Promise<void> {
    for (const { relation } of this.plan.relations) {
      const rel = this.progress.relations[relation]!;
      const info = this.pre.reads.get(relation);
      if (!info || rel.state === 'done' || rel.state === 'absent') continue;
      const lo = rel.cursor ? `${sortKey(info.read.key, rel.cursor).toString('hex')}00` : null;
      let past: SeedEntry[];
      try {
        past = await this.target.relationEntries(this.progress.seed_id, relation, lo, null, 1);
      } catch (e) {
        throw this.checkpointFailure('receipt_read', e);
      }
      if (past.length) {
        throw this.progressStop('store_ahead', `the Rust store holds ${relation} rows past this partial seed's checkpoint, written by something other than this seed, so it was not resumed; nothing was changed`,
          `Make sure no shadow process uses this store (gbrain engine shadow status), then ${'ask the owner whether to start over with gbrain engine shadow seed --restart'}.`, { relation });
      }
    }
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Copy

  private get rowCapBytes(): number {
    return this.opts.rowCapBytes ?? SEED_PIECE_MAX_BYTES;
  }

  private get pieceMaxBytes(): number {
    return this.opts.pieceMaxBytes ?? SEED_PIECE_MAX_BYTES;
  }

  private get pieceMaxRows(): number {
    return Math.max(1, this.opts.pieceMaxRows ?? SEED_PIECE_MAX_ROWS);
  }

  private startLimit(): number {
    return Math.min(this.pieceMaxRows, this.opts.pieceStartRows ?? Math.min(SEED_PIECE_START_ROWS, Math.max(SEED_PIECE_MIN_ROWS, this.batchRows * 4)));
  }

  private async copyRelation(relation: string): Promise<void> {
    const rel = this.progress.relations[relation]!;
    if (rel.state === 'done' || rel.state === 'absent') return;
    const info = this.pre.reads.get(relation);
    if (!info) { rel.state = 'absent'; this.checkpoint(); return; }
    const { read } = info;
    if (rel.state === 'pending') {
      const upper = await this.piece(relation, 'reading the finish line of', async tx => {
        const marks = relation === 'owner_only_marks' && this.pre?.tables.has(relation);
        const guard = marks ? await marksReadableExpr(digestQuery(tx)) : this.found ? readsCompleteExpr(this.found) : null;
        const line = await readFinishLine(tx, read, relation, guard);
        if (!line) throw marks ? this.marksUnreadable('finish_line') : await this.readsLimited(tx, relation);
        return line.upper;
      });
      if (!upper.ok) throw this.stop('seed_piece_timeout', `reading the highest key of ${relation} did not finish inside the piece cap`, { phase: 'finish_line', relation, code: upper.code }, 'one_row');
      rel.upper = upper.value;
      rel.state = rel.upper ? 'copying' : 'done';
      this.checkpoint();
      if (rel.state === 'done') return;
    }
    let timeouts = 0;
    for (;;) {
      this.stopIfDue('copying', relation);
      this.opts.diskFloor?.();
      const limit = this.limits.get(relation) ?? this.startLimit();
      const result = await this.piece(relation, 'copying', tx => this.readOf(relation, 'copying', tx, read, rel.cursor, rel.upper!, limit));
      if (!result.ok) {
        // A timeout: drop to the minimum, then halve down to one row. A one-row timeout, or too many timeouts in a row, stops.
        timeouts += 1;
        if (limit <= 1 || timeouts >= SEED_PIECE_MAX_TIMEOUTS) {
          throw this.stop('seed_piece_timeout', `a ${limit <= 1 ? 'one-row ' : ''}read of ${relation} did not finish inside the ${Math.round(this.deadlineMs / 1000)}-second piece deadline (${timeouts} timeouts)`,
            { phase: 'copying', relation, elapsed_ms: Math.round(result.ms), deadline_ms: this.deadlineMs, read_rows: limit, byte_cap: this.pieceMaxBytes, attempts: timeouts, code: result.code, backend: this.primary.kind }, limit <= 1 ? 'one_row' : 'attempts');
        }
        this.limits.set(relation, limit > SEED_PIECE_MIN_ROWS ? SEED_PIECE_MIN_ROWS : Math.max(1, Math.floor(limit / 2)));
        continue;
      }
      timeouts = 0;
      const { rows, truncated } = result.value;
      this.adapt(relation, limit, rows, result.ms, truncated);
      this.opts.onEvent?.({ kind: 'piece', relation, rows: rows.length, ms: Math.round(result.ms), limit, ...(truncated ? { detail: 'byte_budget' } : {}) });
      const more = rows.length >= limit || truncated;
      if (rows.length) await this.importPiece(relation, info, rel, rows);
      if (!more) {
        rel.state = 'done';
        this.checkpoint();
        return;
      }
    }
  }

  private adapt(relation: string, limit: number, rows: KeysetRow[], ms: number, truncated: boolean): void {
    let bytes = 0;
    for (const r of rows) for (const v of Object.values(r.values)) bytes += v === null ? 1 : v.length;
    if (rows.length) this.avgRowBytes.set(relation, Math.max(1, bytes / rows.length));
    const byBytes = Math.max(1, Math.floor(this.pieceMaxBytes / (this.avgRowBytes.get(relation) ?? 1)));
    let next = limit;
    if (ms > SEED_PIECE_TARGET_MS) next = Math.floor(limit / 2);
    else if (truncated) next = Math.max(1, rows.length);
    else if (ms < SEED_PIECE_TARGET_MS / 3 && rows.length === limit) next = Math.ceil(limit * 1.5);
    next = Math.min(this.pieceMaxRows, byBytes, Math.max(Math.min(SEED_PIECE_MIN_ROWS, byBytes), next));
    this.limits.set(relation, next);
  }

  private async importPiece(relation: string, info: RelationRead, rel: SeedProgressRelation, rows: KeysetRow[]): Promise<void> {
    for (let i = 0; i < rows.length;) {
      if (i > 0) this.stopIfDue('copying', relation);
      let end = i;
      let bytes = 0;
      // At least one row, then rows until the row cap or the byte cap (an explicit `batchRows` has no byte cap).
      while (end < rows.length && end - i < this.importRows && (end === i || bytes < this.importBytes)) {
        if (this.importBytes !== Infinity) for (const v of Object.values(rows[end]!.values)) bytes += v === null ? 1 : v.length;
        end++;
      }
      const call = rows.slice(i, end);
      i = end;
      const halvings = 2 * Math.ceil(Math.log2(Math.max(2, call.length)));
      await this.importCall(relation, info, rel, call, { left: halvings + 8, refill: halvings });
    }
  }

  /** A store error that is not a known live-brain race: the seed stops with the cursor unmoved. */
  private importFailure(relation: string, e: unknown, phase: 'copy' | 'replay' | 'recount', reason?: string): SeedStop {
    const code = errCode(e);
    const safe = /^[a-z0-9_]{1,64}$/.test(code) ? code : null;
    const text = code === 'invalid_argument' ? String((e as Error)?.message) : '';
    const nul = NULL_ELEMENT.exec(text);
    const unquoted = nul ? null : NULL_ELEMENT_UNQUOTED.exec(text);
    if (unquoted) {
      const [, table, column, source, page] = unquoted;
      const tail = UNQUOTED_TAIL.exec(text);
      const version = tail ? Number(tail[1]) : null;
      const shaped = !!tail?.[2];
      return this.stop('seed_import_failed', `seed refused: NULL element in array column: ${table}.${column} of source_id ${source}, page_id ${page}, a content_hash the seed does not quote${version === null ? '' : `, extractor_version ${version}`}${shaped ? ' (a multidimensional or explicitly bounded array)' : ''} on the brain database; the cursor did not move`,
        { relation, code: safe, phase, table: table!, column: column!, source_id: source!, page_id: Number(page), content_hash: null, extractor_version: version, shaped }, 'null_array_element');
    }
    if (nul) {
      const [, table, column, source, page, hash, version, shaped] = nul;
      return this.stop('seed_import_failed', `seed refused: NULL element in array column: ${table}.${column} of source_id ${source}, page_id ${page}, content_hash ${hash}, extractor_version ${version}${shaped ? ' (a multidimensional or explicitly bounded array)' : ''} on the brain database; the cursor did not move`,
        { relation, code: safe, phase, table: table!, column: column!, source_id: source!, page_id: Number(page), content_hash: hash!, extractor_version: Number(version), shaped: !!shaped }, 'null_array_element');
    }
    if (code === 'source_not_found' || reason === 'missing_parent_source') {
      return this.stop('seed_import_failed', `a ${relation} row names a source created after the seed copied sources, so it cannot be stored; the cursor did not move`,
        { relation, code: safe, phase }, 'missing_parent_source');
    }
    return this.stop('seed_import_failed', `the Rust store refused ${phase === 'replay' ? 'the replay of an interrupted' : 'an'} import call for ${relation} (${safe ?? 'store_error'}); the cursor did not move`,
      { relation, code: safe, phase }, reason ?? 'store_error');
  }

  /** Writes the intent of one import call, durably, before the call. */
  private writeIntent(relation: string, call: number, rel: SeedProgressRelation, rows: KeysetRow[], digests: SeedDigest[]): void {
    this.progress.intent = {
      relation, call, cursor_before: rel.cursor, first_sort: digests[0]!.sort,
      rows: rows.length, last_key: [...rows[rows.length - 1]!.key], at: this.now().toISOString(),
    };
    this.checkpoint('intent');
  }

  /**
   * One import call with its receipt (intent, import, checkpoint). A positively identified live-brain race (a missing
   * parent page: `page_not_found`; a natural-key collision: `constraint_violation` with "duplicate key"; a code edge of a
   * chunk created after the chunks piece: a code-edge chunk foreign key, `raceReason`) splits the call
   * in halves, left to right, with a durable checkpoint after each committed child; rows that still fail alone are
   * deferred to catch-up. Each deferred row gives back the halvings it cost to find (h = 2·⌈log2 n⌉ for a call of n rows;
   * the effort starts at h + 8). Only halvings that find no single failing row use up the effort; then a small failing
   * rest goes row by row and a large one stops the seed (`split_limit`), and the next run resumes from the last committed
   * child. Every other error stops the seed.
   *
   * Import attempts for a call of n rows that defers d rows: at most 1 + (d + 1)·h + 8 + R, where R (at most n) counts
   * the rows tried one at a time after the effort ran out. When every failing part holds a row that fails alone (the
   * live-brain race), the effort never runs out, R = 0, and the bound is 1 + d·h. A piece's bound is the sum over its calls.
   */
  private async importCall(relation: string, info: RelationRead, rel: SeedProgressRelation, rows: KeysetRow[], effort: { left: number; refill: number }): Promise<void> {
    const digests = rows.map((r): SeedDigest => ({ sort: sortKey(info.read.key, r.key).toString('hex'), digest: rowDigest(r.values).toString('hex') }));
    const call = rel.calls + 1;
    this.writeIntent(relation, call, rel, rows, digests);
    await this.opts.faults?.beforeImport?.(relation, call);
    let result: SeedImportResult;
    try {
      result = await this.target.importRelation(this.progress.seed_id, relation, rows.map(r => r.values), digests);
    } catch (e) {
      this.progress.intent = null;
      this.checkpoint();
      const code = errCode(e);
      const reason = raceReason(code, String((e as Error)?.message));
      if (!reason) throw this.importFailure(relation, e, 'copy');
      if (rows.length === 1) {
        this.deferRows(relation, rel, rows, reason);
        effort.left += effort.refill;
        return;
      }
      if (effort.left < 2) {
        if (rows.length > ROW_BY_ROW_MAX) throw this.importFailure(relation, e, 'copy', 'split_limit');
        for (const row of rows) { this.stopIfDue('copying', relation); await this.importCall(relation, info, rel, [row], effort); }
        return;
      }
      effort.left -= 2;
      const mid = Math.ceil(rows.length / 2);
      // Each half is committed and checkpointed on its own, so a stop between them loses nothing; without the check a
      // large failing call would keep importing for a long time after Ctrl-C or the end of the budget.
      this.stopIfDue('copying', relation);
      await this.importCall(relation, info, rel, rows.slice(0, mid), effort);
      this.stopIfDue('copying', relation);
      await this.importCall(relation, info, rel, rows.slice(mid), effort);
      return;
    }
    await this.opts.faults?.afterImport?.(relation, call);
    rel.cursor = [...rows[rows.length - 1]!.key];
    rel.rows_read += rows.length;
    rel.imported += result.imported;
    rel.skipped += result.skipped;
    rel.dropped += result.dropped;
    rel.calls = call;
    rel.unmapped_columns = [...new Set([...rel.unmapped_columns, ...result.unmapped_columns])].sort();
    for (const [kind, n] of Object.entries(result.losses)) this.progress.values[kind] = (this.progress.values[kind] ?? 0) + n;
    this.progress.intent = null;
    this.runRows += rows.length;
    this.checkpoint();
  }

  private deferRows(relation: string, rel: SeedProgressRelation, rows: KeysetRow[], reason: string): void {
    const d = (this.progress.deferred[relation] ??= {});
    d[reason] = (d[reason] ?? 0) + rows.length;
    rel.cursor = [...rows[rows.length - 1]!.key];
    rel.rows_read += rows.length;
    this.runRows += rows.length;
    this.progress.intent = null;
    this.checkpoint();
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Counts

  private async countAll(): Promise<void> {
    const plan = this.plan;
    const tables = this.pre.tables;
    const covered = new Set<string>([...plan.relations.map(r => r.relation), ...plan.carried.map(([t]) => t), ...plan.not_copied.map(n => n.table)]);
    // A gap table this run's probe found populated is not empty, whatever an earlier run counted: count it again.
    for (const t of this.pre.gapTables) {
      const old = this.progress.counts[`gap:${t}`];
      if (old?.done && old.n === 0) delete this.progress.counts[`gap:${t}`];
    }
    for (const t of [...tables].filter(t => !covered.has(t)).sort()) await this.count(`gap:${t}`, t, '', []);
    for (const n of plan.not_copied) {
      if (!tables.has(n.table)) continue;
      if (n.gap_rows) await this.count(`gap_rows:${n.gap_rows.gap}`, n.table, `t.${quoteIdent(n.gap_rows.column)}::text = $1`, [n.gap_rows.equals]);
      await this.count(`not_copied:${n.table}`, n.table, '', []);
    }
    for (const g of plan.gap_columns) {
      const read = this.pre.reads.get(g.table);
      if (!tables.has(g.table) || !read || !read.read.columns.some(c => c.name === g.column)) continue;
      await this.count(`gap_column:${g.gap}`, g.table, `t.${quoteIdent(g.column)} IS NOT NULL`, []);
    }
    if (tables.has('minion_jobs')) await this.count('jobs', 'minion_jobs', 't.status <> ALL($1::text[])', [TERMINAL_JOB_STATUSES]);
    const pages = this.pre.reads.get('pages');
    if (pages && pages.read.columns.some(c => c.name === 'body_storage')) await this.count('segmented', 'pages', `t.body_storage = 'segmented'`, []);
    // Each column the store reported it could not keep: the primary rows where it holds a value.
    for (const { relation } of plan.relations) {
      const read = this.pre.reads.get(relation);
      for (const col of this.progress.relations[relation]!.unmapped_columns) {
        if (!read || !read.read.columns.some(c => c.name === col)) continue;
        await this.count(`unmapped:${relation}.${col}`, relation, `t.${quoteIdent(col)} IS NOT NULL`, []);
      }
    }
  }

  /** One count, in keyset ranges of the table's primary key, each range in its own piece; totals are checkpointed. */
  private async count(name: string, table: string, filter: string, params: unknown[]): Promise<void> {
    const c = (this.progress.counts[name] ??= { done: false, n: 0, cursor: null, observed_at: null });
    if (c.done) return;
    const keyRes = await this.piece(table, 'counting', async tx => {
      try { return await primaryKey(tx, table); } catch { return null; }
    });
    if (!keyRes.ok) throw this.countUnknown(name, table, keyRes.code);
    const key = keyRes.value;
    let range = this.opts.countRangeRows ?? SEED_COUNT_RANGE_ROWS;
    for (;;) {
      this.stopIfDue('counting', table);
      const res = await this.piece(table, 'counting', async tx => {
        if (!key) {
          const agg = await tx.executeRaw<{ n: string; g?: string }>(`SELECT count(*)::bigint::text AS n${this.countGuard()} FROM ${quoteIdent(table)} AS t${filter ? ` WHERE ${filter}` : ''}`, params);
          await this.countGuarded(tx, table, agg);
          return { n: agg.length === 1 ? Number(agg[0]!.n) : NaN, last: null as string[] | null, full: false };
        }
        // The range is bounded by the primary key alone (the range'th key past the cursor), and the filter is applied
        // inside that range, so a filter that matches nothing costs one range per piece, not the rest of the table.
        const order = keyOrder(key);
        const cursor = c.cursor ?? [];
        const cur = c.cursor ? `(${order}) > (${keyParams(key, 1)})` : '';
        const cols = key.map((k, i) => `t.${quoteIdent(k.name)}::text AS ${quoteIdent(`k${i}`)}`).join(', ');
        const edge = await tx.executeRaw<Record<string, string>>(
          `SELECT ${cols} FROM ${quoteIdent(table)} AS t${cur ? ` WHERE ${cur}` : ''} ORDER BY ${order} OFFSET ${Math.max(0, range - 1)} LIMIT 1`, cursor);
        const upper = edge[0] ? key.map((_, i) => edge[0]![`k${i}`]!) : null;
        const shift = params.length;
        const where = [
          filter,
          c.cursor ? `(${order}) > (${keyParams(key, shift + 1)})` : '',
          upper ? `(${order}) <= (${keyParams(key, shift + cursor.length + 1)})` : '',
        ].filter(Boolean);
        const agg = await tx.executeRaw<{ n: string; g?: string }>(
          `SELECT count(*)::bigint::text AS n${this.countGuard()} FROM ${quoteIdent(table)} AS t${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`, [...params, ...cursor, ...(upper ?? [])]);
        await this.countGuarded(tx, table, agg);
        return { n: agg.length === 1 ? Number(agg[0]!.n) : NaN, last: upper, full: upper !== null };
      });
      if (!res.ok) {
        if (key && range > 1_000) { range = Math.max(1_000, Math.floor(range / 4)); continue; }
        throw this.countUnknown(name, table, res.code);
      }
      // Every count needs one valid non-negative aggregate.
      if (!Number.isInteger(res.value.n) || res.value.n < 0) throw this.countUnknown(name, table, 'bad_aggregate');
      c.n += res.value.n;
      this.runCounted++;
      c.cursor = res.value.last ?? c.cursor;
      if (!res.value.full) {
        c.done = true;
        c.observed_at = this.now().toISOString();
      }
      this.checkpoint();
      this.opts.onEvent?.({ kind: 'count', relation: name, rows: c.n });
      if (c.done) return;
    }
  }

  /** The reads-complete test as a column of a count, so the count and its test are one statement (see `readOf`). */
  private countGuard(): string {
    const g = this.found ? readsCompleteExpr(this.found) : null;
    return g ? `, coalesce((${g}), false)::text AS g` : '';
  }

  private async countGuarded(tx: BrainEngine, table: string, agg: { g?: string }[]): Promise<void> {
    if (this.found && readsCompleteExpr(this.found) && agg[0]?.g !== 'true') throw await this.readsLimited(tx, table);
  }

  private countUnknown(name: string, table: string, code: string | null): SeedStop {
    const c = this.progress.counts[name]!;
    c.unknown = true;
    this.checkpoint();
    return this.stop('seed_count_unknown', `counting ${name} did not finish inside the piece cap${c.n ? ` after ${c.n} rows` : ''}, so no seed.json was written`,
      { phase: 'counting', relation: table, count: name, code });
  }

  // -------------------------------------------------------------------------------------------------------------------
  // Finish

  /** Before seed.json: the same store directory, this seed's store, and per relation as many digest entries as rows stored. */
  private async bindingCheck(): Promise<void> {
    const store = storeIdentity(this.opts.storePath);
    const b = this.progress.binding.store;
    if (!store || store.dev !== b.dev || store.ino !== b.ino) {
      throw this.progressStop('detached_store', 'the Rust store directory changed while the seed ran, so no seed.json was written', 'Put back the store, or ask the owner whether to start over with gbrain engine shadow seed --restart.', { mismatch: 'store' });
    }
    for (const { relation } of this.plan.relations) {
      const rel = this.progress.relations[relation]!;
      if (rel.state === 'absent') continue;
      const deferred = Object.values(this.progress.deferred[relation] ?? {}).reduce((x, y) => x + y, 0);
      const held = (await this.target.relationDigest(this.progress.seed_id, relation, null, null)).rows;
      const expected = rel.rows_read - deferred - (rel.displaced_entries ?? 0);
      if (held !== expected) {
        throw this.progressStop('inventory', `the Rust store holds ${held} ${relation} entries but this seed stored ${expected}, so no seed.json was written`,
          'Make sure no other process wrote to this store (gbrain engine shadow status), then ask the owner whether to start over with gbrain engine shadow seed --restart.', { relation, held, stored: expected });
      }
    }
  }

  private record(): PieceSeedRecord {
    const p = this.progress;
    const counts = p.counts;
    const get = (name: string) => counts[name];
    const gaps: Record<string, number> = {};
    for (const [name, c] of Object.entries(counts)) {
      const m = /^(gap|gap_rows|gap_column):(.+)$/.exec(name);
      if (m) gaps[m[2]!] = c.n;
    }
    const sortedGaps = Object.fromEntries(Object.entries(gaps).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
    const relations: Record<string, SeedRelationRecord> = {};
    for (const { relation } of this.plan.relations) {
      const r = p.relations[relation]!;
      relations[relation] = {
        rows_read: r.rows_read, imported: r.imported, skipped: r.skipped, dropped: r.dropped, unmapped_columns: r.unmapped_columns,
        ...(r.state === 'absent' ? { absent: true as const } : {}),
      };
    }
    const notCopied = this.plan.not_copied.map(n => ({ table: n.table, kind: n.kind, read: n.read, rows: get(`not_copied:${n.table}`)?.n ?? 0 }));
    const finished = this.now().toISOString();
    const rows: NotCaughtUp[] = [];
    const at = (name: string) => get(name)?.observed_at ?? null;
    for (const n of this.plan.not_copied) {
      const c = get(`not_copied:${n.table}`);
      if (c && c.n > 0) rows.push({ relation: n.table, kind: 'not_copied', rows: c.n, observed_at: c.observed_at, reason: `the store does not copy this table (${n.kind})` });
    }
    for (const [name, c] of Object.entries(counts)) {
      const m = /^(gap|gap_rows|gap_column):(.+)$/.exec(name);
      if (!m || c.n === 0) continue;
      const kind = m[1] === 'gap' ? 'gap_table' : m[1] === 'gap_rows' ? 'gap_rows' : 'gap_column';
      const reason = m[1] === 'gap' && m[2]!.startsWith('belief_')
        ? 'a gap table: a seeded brain with belief_* gap rows still cannot swap'
        : 'brain state the store does not copy yet; a swap is refused while it holds rows';
      rows.push({ relation: m[2]!, kind, rows: c.n, observed_at: c.observed_at, reason });
    }
    rows.push({ relation: 'sources', kind: 'source_delete', rows: null, observed_at: null, reason: 'a source deleted after the seed copied it cannot be removed by catch-up (sources are not removable); the full reconcile stops on it (unsupported, relation sources), and the recovery is gbrain engine shadow stop, then seed --reseed --yes, then start --plan and start --yes' });
    for (const [relation, r] of Object.entries(relations)) {
      if (r.dropped > 0) rows.push({ relation, kind: 'dropped', rows: r.dropped, observed_at: finished, reason: 'rows the store dropped on import (rust/docs/store/seed.md "Losses")' });
      for (const c of r.unmapped_columns) {
        const n = get(`unmapped:${relation}.${c}`);
        rows.push({ relation: `${relation}.${c}`, kind: 'unmapped_column', rows: n?.n ?? null, observed_at: n?.observed_at ?? finished, reason: 'a column the store does not keep: rows where it holds a value' });
      }
    }
    for (const [kind, n] of Object.entries(p.values)) if (n > 0) rows.push({ relation: kind, kind: 'value_loss', rows: n, observed_at: finished, reason: 'values in copied rows the store could not keep' });
    for (const [relation, d] of Object.entries(p.deferred)) {
      for (const [reason, n] of Object.entries(d)) rows.push({ relation, kind: 'deferred', rows: n, observed_at: finished, reason: `left to catch-up (${reason}): the full reconcile copies them` });
    }
    for (const u of p.uncertain) if (u.outcome === 'unknown') rows.push({ relation: u.relation, kind: 'unverified', rows: u.rows, observed_at: finished, reason: `import call ${u.call} committed before a crash and could not be recounted: its imported, skipped and dropped counts are not in this record` });
    if (relations.facts && !relations.facts.absent) rows.push({ relation: 'facts', kind: 'unverified', rows: null, observed_at: null, reason: 'rows are copied and reconciled, but reconcile does not compare fact fingerprints' });
    const seg = get('segmented');
    if (seg && seg.n > 0) rows.push({ relation: 'pages', kind: 'segmented', rows: seg.n, observed_at: at('segmented'), reason: 'segmented page bodies are read as shells' });
    const jobs = get('jobs');
    if (jobs && jobs.n > 0) rows.push({ relation: 'minion_jobs', kind: 'jobs', rows: jobs.n, observed_at: at('jobs'), reason: 'unfinished jobs are not shown on the seeded store' });
    return {
      version: SEED_RECORD_VERSION,
      seed_id: p.seed_id,
      started_at: p.started_at,
      finished_at: finished,
      primary_engine: p.primary_engine,
      fingerprint_context: p.fingerprint_context,
      ...(p.storage ? { storage: p.storage } : {}),
      relations,
      losses: { values: p.values, not_copied: notCopied, gaps: sortedGaps },
      unseeded_gap_rows: sortedGaps,
      unseeded_gap_rows_total: Object.values(sortedGaps).reduce((a, b) => a + b, 0),
      non_terminal_jobs: jobs?.n ?? 0,
      segmented_pages: seg?.n ?? 0,
      digests: true,
      copy: {
        mode: 'pieces', pieces: p.copy.pieces, longest_piece_ms: p.copy.longest_piece_ms, piece_cap_ms: SEED_PIECE_MAX_MS,
        cap_mechanism: capMechanism(hasCapability(this.primary, 'postgres_admin'), this.pre.serverVersion), runs: p.copy.runs, uncertain: p.uncertain,
      },
      deferred: p.deferred,
      preflight_gap_tables: this.pre.gapTables,
      restore_detection: p.binding.primary.system_identifier !== null && (p.binding.primary.timeline ?? null) !== null,
      convergence: { point: 'coverage_valid_no_obligations', catch_up: 'required', not_caught_up: rows },
    };
  }
}

/**
 * One piece: the rows after `cursor` up to and including `upper`, in key order, at most `limit`, and at most `maxBytes`
 * of column text. The byte budget is enforced in SQL (a running sum of `octet_length` keeps the first row and stops
 * before the budget), so the driver never receives more. `truncated` says the byte budget cut the read short.
 */
export class RowTooLarge extends Error {
  constructor(readonly bytes: number, readonly cap: number) { super(`a row of ${bytes} bytes is over the ${cap} byte read cap`); }
}

/**
 * One keyset piece. The first row is always returned, even over `maxBytes` (a piece holds at least one row), unless it is
 * over `rowCap`: its payload is then never sent (the query returns its size, not its columns) and `RowTooLarge` is thrown.
 */
export async function readPiece(tx: BrainEngine, plan: DigestPlan, cursor: readonly string[] | null, upper: readonly string[], limit: number, maxBytes: number = SEED_PIECE_MAX_BYTES, rowCap: number = SEED_PIECE_MAX_BYTES, guard?: string): Promise<{ rows: KeysetRow[]; truncated: boolean; guard?: boolean }> {
  const order = keyOrder(plan.key);
  const n = plan.key.length;
  const where = [
    plan.filter ? `(${plan.filter})` : '',
    cursor ? `(${order}) > (${keyParams(plan.key, 1)})` : '',
    `(${order}) <= (${keyParams(plan.key, cursor ? n + 1 : 1)})`,
  ].filter(Boolean);
  const base = `${plan.select} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT ${Math.max(1, Math.floor(limit))}`;
  const rowBytes = plan.columns.map((_, i) => `coalesce(octet_length(b.${quoteIdent(`c${i}`)}), 0)`).join(' + ') || '0';
  const budget = Math.max(1, Math.floor(maxBytes));
  const cap = Math.max(1, Math.floor(rowCap));
  const shown = [
    ...plan.key.map((_, i) => `w.k${i}`),
    ...plan.columns.map((_, i) => `CASE WHEN w.__rb > ${cap} THEN NULL ELSE w.c${i} END AS c${i}`),
  ].join(', ');
  const inner = `SELECT ${shown}, w.__rb, w.__cb, w.__n, w.__rn FROM (SELECT b.*, (${rowBytes}) AS __rb, sum(${rowBytes}) OVER (ORDER BY b.__rn ROWS UNBOUNDED PRECEDING) AS __cb, count(*) OVER () AS __n`
    + ` FROM (SELECT p.*, row_number() OVER () AS __rn FROM (${base}) AS p) AS b) AS w WHERE w.__rn = 1 OR w.__cb <= ${budget} ORDER BY w.__rn`;
  // With `guard`, the same statement also answers whether the login reads every row it should (an owner-only marks piece): a
  // role membership revoked between a check and the read beside it would hide rows, so the test rides in the read itself.
  const sql = guard ? `SELECT coalesce((${guard}), false)::text AS __guard, r.* FROM (SELECT 1) AS g LEFT JOIN LATERAL (${inner}) AS r ON true ORDER BY r.__rn` : inner;
  const all = await tx.executeRaw<Record<string, string | null>>(sql, [...(cursor ?? []), ...upper]);
  const guarded = guard ? all[0]?.__guard === 'true' : undefined;
  const rows = guard ? all.filter(r => r.__rn !== null && r.__rn !== undefined) : all;
  if (rows.length && Number(rows[0]!.__rb) > cap) throw new RowTooLarge(Number(rows[0]!.__rb), cap);
  const total = rows.length ? Number(rows[0]!.__n) : 0;
  return {
    truncated: rows.length < total,
    guard: guarded,
    rows: rows.map(r => {
      const values: Record<string, string | null> = {};
      plan.columns.forEach((c, i) => { values[c.name] = r[`c${i}`] ?? null; });
      return { key: plan.key.map((_, i) => r[`k${i}`] as string), values };
    }),
  };
}

/**
 * Seeds `target` from `primary` in capped pieces, resuming from `<dir>/seed-progress.json` when it exists, and writes
 * `seed.json` when every relation and count is done. Throws `SeedStop` on a stop; the progress is durable then.
 */
export async function runPieceSeed(primary: BrainEngine, target: PieceTarget, opts: PieceSeedOptions): Promise<{ record: PieceSeedRecord; path: string; resumed: boolean }> {
  return new PieceRunner(primary, target, opts).run();
}

/** The progress summary for `status` (read-only: never renames a bad file). */
export function partialSeedStatus(dir: string): { kind: 'none' } | { kind: 'partial'; summary: SeedProgressSummary } | { kind: 'unreadable'; reason: string } {
  const read = readSeedProgress(dir, null, { keep: false });
  if (read.kind === 'none') return { kind: 'none' };
  if (read.kind === 'corrupt') return { kind: 'unreadable', reason: read.reason };
  return { kind: 'partial', summary: summarizeProgress(read.progress) };
}
