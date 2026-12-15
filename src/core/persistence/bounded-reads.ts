/**
 * #6278 (plan item 1.4): a preparation read that can wait on a relation lock
 * ends at the budget on the server, not only in this process.
 *
 * Preparation reads run outside the publication transaction, and through a
 * transaction-mode pooler the session's `statement_timeout` startup parameter
 * is dropped, so an `ACCESS EXCLUSIVE` lock on `pages` held in another
 * session pinned the member's statement, and its connection, for as long as
 * the lock lasted: the budget released the claim, but the statement kept
 * running as a zombie and the root stayed blocked until the hard ceiling.
 * `boundedReads` wraps the preparer's engine so every unmemoized raw
 * statement runs with `executeRaw`'s `timeoutMs` set to the time the clock
 * has left (`deadlineAt`), a transaction-local `statement_timeout` that holds
 * through the pooler. A statement the server ends for it (57014 statement
 * timeout, or a 55P03 lock timeout a shorter session `lock_timeout` raised)
 * surfaces as the member's own `preparation_deadline`, so the consumer
 * releases the claim charged instead of writing a `storage_error` receipt or
 * an uncounted `database_contention` release.
 *
 * The memo rule stands: a read `preparationReads` answers once for a whole
 * group never takes one member's bound or signal (group-publish.ts drops
 * them), and a statement that already carries a caller's signal keeps the
 * foreground path's cancellation instead of the bound. Without a deadline (switch off, a clock from an older
 * caller) or on PGLite (one in-process connection, no other session to wait
 * on) the engine is returned as it is.
 *
 * #6318: the engine's own reads (`readPageSnapshot`, `readPageSnapshotsBatch`, `findDuplicatePage`, the import
 * pipeline's lookups) bypass `executeRaw`. With `engineReads` (the managed-sync preparer, sync-prepare.ts) every other
 * method called through the view runs under the clock's deadline (read-deadline.ts `withReadDeadline`), so the Postgres
 * engine's scoped reads it issues end on the server at the deadline too, each paying a pipelined BEGIN/SET LOCAL and
 * COMMIT on a reserved connection; the page and maintenance preparers keep plain engine reads; one the server ended there (or a 55P03 a shorter session `lock_timeout` raised) is the member's
 * `preparation_deadline`. A read a group memo shares (group-publish.ts `preparationReads`, import-reads.ts) takes the
 * deadline of the member that sent it, and its failure stays a shared one.
 *
 * #6317 (C1): the same wrapper records each statement's label on the clock
 * (`recordClaimSql`) before issuing it, so the claim stamp's `last_sql` names
 * the read a parked preparation is waiting on.
 */
import type { BrainEngine, ReservedConnection } from '../engine.ts';
import { PoolCapacityError } from '../pool-budget.ts';
import { READ_WRITE_BEGIN } from '../postgres-engine/read-write-transactions.ts';
import { ReadDeadlineError, withReadDeadline } from '../read-deadline.ts';
import { recordClaimSql, type ClaimPhaseClock } from './claim-phase.ts';
import { registerEngineView, viewedEngine } from './switches.ts';

/** The SQLSTATEs a bounded read ends with when its server-side bound passes. */
const DEADLINE_SQLSTATES = new Set(['57014', '55P03']);

/**
 * The error a bounded read rejects with at its bound; `code` is what `preparationAbortReason` reads. `sqlstate` is
 * null when the read was refused before it was sent because the budget had already run out.
 */
export class PreparationDeadlineError extends Error {
  readonly code = 'preparation_deadline';
  constructor(readonly step: string | null, readonly sqlstate: string | null, cause?: unknown) {
    super(sqlstate
      ? `The preparation read${step ? ` at step ${step}` : ''} did not finish within its budget (the server ended it, SQLSTATE ${sqlstate}).`
      : `The preparation read${step ? ` at step ${step}` : ''} was not sent: its budget had already run out.`, { cause });
    this.name = 'PreparationDeadlineError';
  }
}

/** Whether `error` is the client ending a round-trip the pooler never completed (`runUnsafe`'s settle discard). */
export function isConnectionEnd(error: unknown): error is { code: string } {
  const code = (error as { code?: unknown } | null)?.code;
  return code === 'CONNECTION_DESTROYED' || code === 'CONNECTION_CLOSED';
}

function isAbortError(error: unknown): boolean {
  return (error as { name?: unknown } | null)?.name === 'AbortError';
}

/** Whether `error` is the server ending a statement at a timeout (ours, or a shorter session one). */
export function isStatementTimeout(error: unknown): error is { code: string } {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && DEADLINE_SQLSTATES.has(code);
}

const SHARED_READ = Symbol('gbrain.shared-read');
/**
 * Flip lane C: the failure of a read several preparations share (group-publish.ts `preparationReads`), handed to every member
 * waiting on it. It ran without any member's bound, so it is no member's own statement: a bounded member never reads it as
 * its deadline, and the coordinator charges it once, to the first member that settles with it (`chargedSharedReads`); the
 * other members waiting on the same failure are released uncounted.
 */
export function sharedReadFailure(error: unknown): unknown {
  if (!(error instanceof Error)) return error;
  return Object.assign(new Error(error.message, { cause: error }), { code: (error as { code?: unknown }).code, [SHARED_READ]: true });
}
export function isSharedReadFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { [SHARED_READ]?: true })[SHARED_READ] === true;
}

/**
 * Typed engine reads that replaced a preparer's `executeRaw` statement (Track 2). Master bounded those statements
 * through the `executeRaw` hook above; the Postgres engine now ends each of these at the clock's deadline when it runs
 * under `withReadDeadline` (postgres-engine.ts `preparationRead`), so every preparer view wraps them, with or without
 * `engineReads`. The label stands in for the statement text on the claim stamp's `last_sql`.
 */
export const TYPED_PREPARATION_READS: ReadonlySet<string> = new Set(['getSource', 'getConfigValues', 'readManagedModeRows', 'getSourceStrictness',
  'readPersistenceBrainId', 'readLocalWriterRow', 'readLedgerSource', 'isFolderRestricted', 'listSourceLocalPaths', 'getChunkReuseRows', 'getPageSealState',
  'readJournalLimitRows', 'readWriteRequest', 'readWriteRequestById', 'readTopologyChange', 'readHeldPageRows', 'readHeldCoverageRows',
  'readSourceState', 'readAdmissionSource', 'listLinkEndpointPages', 'readLiveSlugAliases', 'sharedSkillPackTablePresent', 'listSharedSkillPackRoots',
  'readSourceMembership', 'getWorktreeBinding', 'readLiveMember', 'readCredentialMemberId', 'readLinkedMember', 'readFolderAccess', 'readAccessMembers',
  'listGuestSourceIds', 'readDatabaseClock', 'listStoredTimelineRowsOrdered', 'matchTakeRows',
  'listFactWithdrawalDates', 'listCorePageRows', 'lockRegisteredSourceIds',
  // The relink preparer's classify reads (relink-publish.ts): the page's same-claim fence row and the ontology twin of an observation.
  'findSameClaimFenceRow', 'findOntologyTwin',
  'getConfig', 'getAllConfig', 'listConfigKeys', 'readStoredConfigValue', 'readPageSnapshot', 'getPage',
  'findDuplicatePage', 'findByTitleFuzzy', 'searchKeyword',
  'readReflexPages', 'readSiblingGroupRows', 'readRetirementHop',
  'readSegmentTexts', 'readManifest', 'readSegmentedGateEvidence', 'readJobSourceState', 'readJobPrincipal', 'readOauthClient', 'hasLabelledOnlyMember', 'readSegmentedPageHead', 'readSourceIncarnation', 'hasCompanyBrainReceipt', 'readGuestSourceRow', 'listAllSources', 'readStoredPageTier', 'readFactSnapshots',
  'listForcedCutSeqs', 'readSegmentedVersionBodyBytes',
  // The access, page-visibility, grant and source reads a preparation makes (caller identity, folder rules, writer fences, credential
  // grants, source rows): each ran as a raw statement through this view's `executeRaw` before it became a typed member.
  'readWriteVisibilityProbe', 'readWriterSlugFence', 'readOAuthClientWriteGrant', 'readAccessTokenWriteGrant', 'shareLockWriteCredential', 'readSourceRow',
  'readMayActFor', 'readAudiencePrincipals', 'readScopeSourceConfigs', 'readOwnerOnlySourcesPresent', 'readOwnerOnlySourceConfig',
  // The fence overlay, stored-body and purge-ledger reads a page preparation makes (page-prepare.ts): raw statements before they became typed members.
  'readFenceOverlayRows', 'readLiveStoredBody', 'readSourcePurgeFlags', 'listPurgedTakeRows',
  // The named sync and import source-routing reads are preparation reads too: keep their Postgres statements under the claim deadline.
  'readSourceMaxPageId', 'listFileClaimCandidates', 'readPageDatabaseOnlyReason', 'readStoredPageHead', 'readSourceLocalPath', 'readPageFileOrigin',
  // The repair busy set a drift classification reads (persistence/repair-busy.ts): the rows and the sync manifest it names.
  'readRepairBusyRows', 'readOpCheckpointRecord',
  // The link preparer's source read (sources-load.ts fetchSource) and a segmented import's retired chunk vectors (import-chunk-reuse.ts).
  'listSourceRecords', 'readRetiredChunkVectors',
  // The facts backstop's stored-write client read and its two extraction reads (persistence/effect-facts.ts).
  'readOAuthClientReceiptGrant', 'hasPendingFactsExtraction', 'hasCompletedFactsExtraction']);

/** Test seam (test/e2e/typed-preparation-reads-guard-postgres.test.ts): told of every engine method a bounded view hands out. */
type PreparationMemberObserver = (member: string, typed: boolean, engineReads: boolean) => void;
let memberObserver: PreparationMemberObserver | undefined;
export function observePreparationMembers(observer: PreparationMemberObserver | undefined): void { memberObserver = observer; }

/** The engine a preparer reads through: raw statements bounded by the clock's remaining budget, everything else untouched. */
export function boundedReads(engine: BrainEngine, clock: ClaimPhaseClock | undefined, opts: { engineReads?: boolean } = {}): BrainEngine {
  const deadlineAt = clock?.deadlineAt;
  if (deadlineAt === undefined || engine.kind !== 'postgres') return engine;
  return registerEngineView(new Proxy(engine, { get(target, key, view) {
    if (key === 'executeRaw') return async (sql: string, params?: unknown[], opts?: { signal?: AbortSignal; timeoutMs?: number }) => {
      recordClaimSql(clock, sql);
      if (opts?.signal) return target.executeRaw(sql, params, opts);
      // A read issued past the deadline is refused here: sent with the 1 ms floor, a fast one would finish and the deadline would go unseen.
      if (Date.now() >= deadlineAt) {
        if (clock!.signal?.aborted) throw clock!.signal.reason;
        throw new PreparationDeadlineError(clock!.step, null);
      }
      try {
        // The clock's signal ends the wait for a free connection (a saturated pool) and cancels a reserved statement (#8155); otherwise the statement ends at the bound.
        return await target.executeRaw(sql, params, { ...opts, timeoutMs: Math.max(1, deadlineAt - Date.now()), ...(clock!.signal ? { signal: clock!.signal } : {}) });
      } catch (error) {
        // A connection the engine discarded after the budget's cancel (a pooler that never completed the round-trip) is the deadline too.
        const discarded = isConnectionEnd(error) && (clock!.signal?.aborted || Date.now() >= deadlineAt);
        if (isSharedReadFailure(error) || (!isStatementTimeout(error) && !discarded)) throw error;
        if (clock!.signal?.aborted) throw clock!.signal.reason;
        throw new PreparationDeadlineError(clock!.step, (error as { code: string }).code, error);
      }
    };
    const value = Reflect.get(target, key, target);
    if (typeof value !== 'function') return value;
    const typedRead = typeof key === 'string' && TYPED_PREPARATION_READS.has(key);
    if (memberObserver && typeof key === 'string') memberObserver(key, typedRead, opts.engineReads === true);
    if (!opts.engineReads && !typedRead) return value.bind(target);
    return (...args: unknown[]) => {
      if (typedRead) recordClaimSql(clock, `SELECT FROM ${String(key)}`);
      // A typed read also takes the clock's signal, as master's raw statement did (#8155); a shared memo read drops it.
      const result = withReadDeadline(deadlineAt, () => value.apply(target, args), typedRead ? clock!.signal : undefined);
      return result instanceof Promise ? result.catch(error => {
        // The clock's abort ended the read and discarded its connection: the error is the abort reason the consumer knows.
        if (typedRead && clock!.signal?.aborted && !isSharedReadFailure(error) && (isAbortError(error) || isConnectionEnd(error))) throw clock!.signal.reason;
        const refused = error instanceof ReadDeadlineError;
        if (!refused && (!isStatementTimeout(error) || isSharedReadFailure(error) || Date.now() < deadlineAt)) throw error;
        if (clock!.signal?.aborted) throw clock!.signal.reason;
        throw new PreparationDeadlineError(clock!.step, refused ? null : error.code, error);
      }) : result;
    };
  } }), viewedEngine(engine));
}

/** How far a session statement's bound may differ from its own before the session sets `statement_timeout` again. */
export const BOUNDED_SESSION_SLACK_MS = 25;
/**
 * GBRA-75 wave 9: runs `fn` with a view of `engine` whose bounded raw reads (`executeRaw` with `timeoutMs`, which
 * `boundedReads` issues) share one transaction on one reserved ordinary-pool connection: `BEGIN` and
 * `SET LOCAL statement_timeout` once, then each read, then `COMMIT` when `fn` settles, instead of a
 * `BEGIN; SET LOCAL; read; COMMIT` per read. The bound stays per statement and server-side: before a read whose own
 * bound differs from the one in force by more than BOUNDED_SESSION_SLACK_MS, the session sets it again in the same
 * pipeline, so a statement waiting on a relation lock still ends on the server at its budget (within the slack).
 * A read that fails ends the transaction (a rollback); reads the failure aborted (25P02) run again in a new one,
 * so each read sees the outcome it would have alone. A read issued after `fn` settled, by a preparation the
 * caller abandoned, takes the per-read path. Unbounded statements and everything else go to `engine`. On PGLite,
 * or when the pool has no long-hold capacity left, `fn` gets `engine` itself; inside a session (a waiver run's,
 * sync-run.ts `waiveRun`), `fn` joins it.
 */
function signalBoundedEngine(engine: BrainEngine, signal: AbortSignal, forwardUnbounded: boolean): BrainEngine {
  return registerEngineView(new Proxy(engine, { get: (target, key) => {
    const value = Reflect.get(target, key, target);
    if (key === 'executeRaw' && typeof value === 'function') {
      return (sql: string, params?: unknown[], opts?: { signal?: AbortSignal; timeoutMs?: number }) => {
        if (!forwardUnbounded && opts?.timeoutMs === undefined) return value.call(target, sql, params, opts);
        const activeSignal = opts?.signal && opts.signal !== signal ? AbortSignal.any([signal, opts.signal]) : signal;
        return value.call(target, sql, params, { ...opts, signal: activeSignal });
      };
    }
    return typeof value === 'function' ? value.bind(target) : value;
  } }), viewedEngine(engine));
}

export async function withBoundedReadSession<T>(engine: BrainEngine, fn: (engine: BrainEngine) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new DOMException('aborted', 'AbortError');
  const isPostgres = engine.kind === 'postgres';
  const fallback = () => fn(signal ? signalBoundedEngine(engine, signal, !isPostgres) : engine);
  if (!isPostgres || sessionViews.has(engine)) return fallback();
  let started = false;
  try {
    return await engine.withReservedConnection(async conn => {
      started = true;
      const session = new BoundedReadSession(conn, engine, signal);
      try { return await fn(session.view); } finally { await session.close(); }
    }, { route: 'ordinary', ...(signal ? { signal } : {}) });
  } catch (error) {
    if (!started && error instanceof PoolCapacityError) return fallback();
    throw error;
  }
}

/** Views a session hands out: a screen run inside a waiver run's session joins it instead of opening its own. */
const sessionViews = new WeakSet<object>();
class BoundedReadSession {
  readonly view: BrainEngine;
  private open = false;
  private closed = false;
  private generation = 0;
  private boundMs = 0;
  constructor(private readonly conn: ReservedConnection, private readonly engine: BrainEngine, private readonly signal?: AbortSignal) {
    this.view = registerEngineView(new Proxy(engine, { get: (target, key) => {
      if (key === 'executeRaw') return (sql: string, params?: unknown[], opts?: { signal?: AbortSignal; timeoutMs?: number }) =>
        opts?.timeoutMs === undefined ? target.executeRaw(sql, params, opts) : this.run(sql, params, opts.timeoutMs, 0, opts.signal);
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } }), viewedEngine(engine));
    sessionViews.add(this.view);
  }

  private async run<T>(sql: string, params: unknown[] | undefined, timeoutMs: number, retries: number, signal?: AbortSignal): Promise<T[]> {
    const activeSignal = signal && this.signal && signal !== this.signal
      ? AbortSignal.any([this.signal, signal])
      : signal ?? this.signal;
    if (activeSignal?.aborted) throw new DOMException('aborted', 'AbortError');
    if (this.closed || retries > 2) return this.engine.executeRaw<T>(sql, params, { timeoutMs, ...(activeSignal ? { signal: activeSignal } : {}) });
    const ms = Math.max(1, Math.ceil(timeoutMs));
    const generation = this.generation;
    const steps: Promise<unknown>[] = [];
    if (!this.open) {
      this.open = true;
      steps.push(this.conn.executeRaw(READ_WRITE_BEGIN));
      steps.push(this.conn.executeRaw(`SET LOCAL statement_timeout = ${ms}`));
      this.boundMs = ms;
    } else if (Math.abs(this.boundMs - ms) > BOUNDED_SESSION_SLACK_MS) {
      steps.push(this.conn.executeRaw(`SET LOCAL statement_timeout = ${ms}`));
      this.boundMs = ms;
    }
    const read = this.conn.executeRaw<T>(sql, params, { prepare: true, ...(activeSignal ? { signal: activeSignal } : {}) });
    const settled = await Promise.allSettled([...steps, read]);
    const failed = settled.find((outcome): outcome is PromiseRejectedResult => outcome.status === 'rejected');
    if (!failed) return (settled[settled.length - 1] as PromiseFulfilledResult<T[]>).value;
    if (this.generation === generation) {
      this.generation++;
      this.open = false;
      if (!this.signal?.aborted) void this.conn.executeRaw('ROLLBACK').catch(() => {});
    }
    if (activeSignal?.aborted) {
      if (this.signal?.aborted) this.closed = true;
      throw new DOMException('aborted', 'AbortError');
    }
    if (isConnectionEnd(failed.reason)) this.closed = true;
    else if ((failed.reason as { code?: unknown } | null)?.code === '25P02') return this.run(sql, params, timeoutMs, retries + 1, signal);
    throw failed.reason;
  }

  async close(): Promise<void> {
    this.closed = true;
    if (!this.open) return;
    this.open = false;
    if (this.signal?.aborted) return;
    await this.conn.executeRaw('COMMIT').catch(() => {});
  }
}
