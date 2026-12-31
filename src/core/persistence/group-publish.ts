/**
 * Grouped publication: one transaction publishes a claimed run of consecutive
 * requests of one worktree that share a group key (journal.ts
 * `publicationGroupKey`): the database-only pages of a bulk managed sync
 * (#5984, ENG-A3/A4), the pages of one `put_pages` batch, files included
 * (#6007), or (G6) one maintenance run's page publications and one managed
 * atom generation's members and activation.
 *
 * Every member keeps its own request row, authorization, page guard,
 * visibility check, revision check, attribution, effects and receipt; only
 * the per-transaction work is shared: the worktree lock, the recovery and
 * capacity checks, the ownership guard, the counter and request locks, the
 * recovery records (one transaction records all of them before any file is
 * touched) and their cleanup (one transaction after commit). Counters are
 * locked after the members are applied and before their request rows, so the
 * brain-wide counter row is held only for the completion statements (ENG-A5).
 * A single publication does the same (lock order: protocol.ts). A deadlock
 * with an older release, or with a purge that reaches page keys of another
 * source, is detected by Postgres (40P01) and both sides retry: the group
 * falls back to single publication, admission and withdrawal retry.
 *
 * The group is all-or-nothing. Any failure rolls the transaction back; files
 * already published inside it are restored from their recovery records by
 * the ordinary recovery path (`recoverPublication`, which also requeues their
 * claims), and the caller then publishes the members one at a time, so a
 * failure is attributed to its own page. #6712: every group is independent
 * (one page, one fate): a member that does not commit never cancels another.
 * A member with a skill bundle or a source-exclusive checkpoint, or whose
 * file changed since preparation, takes the single path.
 *
 * Phase 4.1: an eligible single page write (`publishSingleWrite`) also
 * publishes here, as a group of one, on Postgres. Its intent carries no group
 * marker, so its request identity and replay are unchanged; when the group
 * does not commit it takes `publishMutation` like any other member.
 */
import { relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { isBulkConfigExcludedKey } from '../config-snapshot.ts';
import { OperationError } from '../ops/contract.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { withoutReadDeadline } from '../read-deadline.ts';
import { authorizeStoredRequest, sharedWriterRow, storedAuthorizationReads } from './authority.ts';
import { hostIdFor } from './identity.ts';
import { acquireWorktree, acquireWorktreeShared, getWorktreeBinding, guardOwnership, joinWorktreeLease, MANAGED_MODE_SQL } from './ownership.ts';
import { isLockOpenFailure, type NativeLockHandle } from './native-lock.ts';
import { awaitLaneBegin, awaitLaneTurn, isConfirmedCallerAbort, LaneAbort, laneApplyBegin, laneClaimed, laneFinished, lanePolicy, stepDownLanes, type LaneState } from './sync-lanes.ts';
import { laneFaultBlockedReason, windowPredecessor } from './sync-window.ts';
import { COUNTER_IDLE_MS, ENSURE_COUNTERS_BOUNDED_SQL } from '../engine-sql/persistence-journal.ts';
import { clearResolvedRecoveries, ENSURE_COUNTERS_SQL, getWriteRequestById, LOCK_COUNTERS_SQL, markDispatched, markRecovering, prepareRecoveries,
  foregroundPriority, independentGroup, publicationGroupKey, reclaimReleasedWrite, releaseUnpublishedClaim, renewGroupClaims, syncGroup } from './journal.ts';
import { principalKey, requestPrincipal, type FileRecoveryRecord, type WriteRequest } from './model.ts';
import { CLAIM_LOST, DEFAULT_CLAIM_LEASE_TIMING, endLostLease, holdClaimForPublication, startClaimLease, type ClaimLeaseTiming } from './claim-lease.ts';
import { claimPhaseStamp, enterClaimPhase, startClaimPhase, type ClaimPhaseClock } from './claim-phase.ts';
import { DEFAULT_PREPARATION_POLICY, preparationBudgetMs, startPreparation, type PreparationPolicy, type PreparationRun } from './preparation-budget.ts';
import { setMemberAttribution, withCoordinatedWrite } from './context.ts';
import { publicationAttribution } from './attribution.ts';
import { tryAcquirePublicationCapacity } from './pool-capacity.ts';
import { queuePublicationEffects, queuesMentionLinks, reconcileFinishedBatch } from './effect-journal.ts';
import { timePublicationStep } from './publication-timing.ts';
import { keepRepublishedFile } from './detached-pages.ts';
import { assertUnboundPublication, classifyUnboundPage } from './unbound-source.ts';
import { boundPublication, declarePublication, publicationLeaseMs, publicationTransaction, type PublicationBound } from './publication-deadline.ts';
import { classifyMirrorPage, sourceMirrorReadOnly } from './mirror-read-only.ts';
import { refreshExpectedHeadPinUnderLock } from './drift-classify.ts';
import { commitThroughDoor, doorMarker, sourceCanonicalGit, strictChanged } from './git-door.ts';
import { settleGroupCommitNotes } from './change-reason.ts';
import { assertNoPrivateCommit, declareStrictPublication } from './git-declared.ts';
import { authorizePageVisibility } from './page-visibility.ts';
import { withFilesystemPublication } from './filesystem-guard.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { assertKnowledgePublicationAllowed } from '../shared-skills/knowledge-guard.ts';
import { isStreamedContent } from './large-file.ts';
import { sharedReadFailure } from './bounded-reads.ts';
import { chargedInterruption, decoratePublicationOutcome, finishPreparationStalled, finishUnpublishedFailure, pageRecoveryRecord, persistenceFileHash, preparationAbortReason,
  publicationPostimage, publishMutation, publishPersistenceFile, preparedElsewhere, recoverPublication, releaseChargedInterruption, settlePublishedSlug, type PreparedMutation, type PublicationHooks } from './coordinator.ts';
import { withAttempt } from './publication-failure.ts';
import { chargedInterruptionDetail, transientInterruption, type TransientInterruption } from './transient-retry.ts';
import { pipelined } from '../page-state/transactions.ts';
import { jsonBytes } from './digest.ts';
import { EFFECT_BYTES_SQL, retainedReceiptBytes, TRUE_UP_CLAMP_SQL } from './receipt-bytes.ts';
import { readJournalLimits } from './limits.ts';
import type { JournalLimits } from './model.ts';
import { writerStamp } from './writer-versions.ts';
import { recordPublicationFenceTrend } from '../fence-repair/census-store.ts';
import { faultHookInstalled, faultPoint, type PublicationBoundary } from './fault-points.ts';
import { assertMutationProtocol } from './protocol.ts';
import { writeSwitchOn } from './switches.ts';
import { importGroupReads, type ImportGroupReads } from './import-reads.ts';
import { withScreeningPaths } from './screening-paths.ts';
import { publicationBeliefOptions, withBeliefBatch } from '../belief/ledger.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { PAGE_CHANGED_DURING_PREPARATION_MESSAGE } from './verb-errors.ts';
import { REFRESH_FENCED_SQL } from './worktree-refresh-schema.ts';
import type { SourceStateOptions } from '../engine-sql/write-misc.ts';

/** A `put_pages` or managed import group publishes at most this many pages per transaction, so one commit stays a few seconds long. */
export const PAGE_BATCH_GROUP_MAX = 8;

function syncMember(row: WriteRequest): boolean {
  return row.operation === 'submit_job' && (row.intent?.kind === 'managed_sync_import' || row.intent?.kind === 'managed_sync_delete');
}

/** Single page writes that may publish as a group of one (Phase 4.1); owner-internal kinds keep the single path. */
const SINGLE_GROUP_OPERATIONS = new Set(['put_page', 'capture', 'edit_page', 'append_page', 'delete_page', 'restore_page', 'revert_version']);
export function singleWrite(row: Pick<WriteRequest, 'operation' | 'intent'>): boolean {
  return SINGLE_GROUP_OPERATIONS.has(row.operation) && !row.intent?.kind && publicationGroupKey(row) === null;
}

/** Whether a prepared member can share a group transaction. */
export function groupable(row: WriteRequest, prepared: PreparedMutation): boolean {
  if ((row.target_kind ?? 'page') !== 'page' || prepared.target === 'skill_bundle' || prepared.sourceExclusive || prepared.exclusiveSources?.length || prepared.afterEffects
    || prepared.prePageLockValidate || prepared.companions?.length) return false;
  if (syncMember(row)) return !prepared.file && typeof prepared.validate === 'function';
  // A streamed file (large-file.ts) is staged before its publication transaction, which only publishMutation does.
  if (isStreamedContent(prepared.file?.content)) return false;
  return independentGroup(publicationGroupKey(row)) || singleWrite(row);
}

/**
 * G6: the index of the first member that writes a page or file an earlier member of the group writes (a generation
 * that deletes and rewrites one path, a batch naming a page twice), or null. Its preparation read the state before the
 * earlier write, so the group ends before it (executeClaimedGroup). Compared case-insensitively, as a case-insensitive
 * checkout would. The generation activation journals under a pseudo slug and writes no page, so only its file counts.
 */
export function firstSharedTarget(rows: WriteRequest[], prepared: Array<PreparedMutation | undefined>): number | null {
  const seen = new Set<string>();
  for (const [i, row] of rows.entries()) {
    const file = prepared[i]?.file;
    const page = row.intent?.kind === 'managed_generation_activate' ? [] : [`page:${row.slug.toLowerCase()}`];
    const targets = [...page, ...(file ? [`file:${file.path.toLowerCase()}`] : [])];
    if (targets.some(target => seen.has(target))) return i;
    for (const target of targets) seen.add(target);
  }
  return null;
}

const flattened = new Map<string, string>();
/** A statement's whitespace-normalized text, remembered for the (bounded) set of statements the memos see. */
const flat = (sql: string) => {
  let text = flattened.get(sql);
  if (text === undefined) {
    if (flattened.size >= 1024) flattened.clear();
    text = sql.replace(/\s+/g, ' ').trim();
    flattened.set(sql, text);
  }
  return text;
};
/**
 * Reads a group transaction repeats for every member and whose answer cannot
 * change before it commits: the source's state (`readSourceState` unlocked; its source row is held
 * FOR SHARE by authorization, whose own reads `transactionMemo` answers) and
 * the owner's host binding (its worktree row is held FOR SHARE by the
 * ownership guard). Nothing in a page publication writes them.
 */
const HOST_BINDING_SQL = 'SELECT h.local_path FROM persistence_host_bindings h JOIN persistence_worktrees w ON w.id=h.worktree_id AND w.owner_host_id=h.host_id WHERE w.id=$1::uuid';
const STABLE_IN_GROUP = new Set([HOST_BINDING_SQL]);
/**
 * #6007: the group transaction seen through a per-transaction read snapshot.
 * The stable reads above (also asked through readOwnerHostBinding) and config values (`getConfig`, one consistent value
 * per key for every member) are answered once; every other call reaches the
 * transaction unchanged. It lives only for one group transaction, so nothing
 * survives a rollback.
 */
function groupReads(tx: BrainEngine): BrainEngine {
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(id: string, read: () => Promise<T>): Promise<T> => {
    let value = reads.get(id) as Promise<T> | undefined;
    if (!value) { value = read(); reads.set(id, value); value.catch(() => reads.delete(id)); }
    return value;
  };
  return new Proxy(tx, { get(target, key, receiver) {
    if (key === 'executeRaw') return (sql: string, params?: unknown[], opts?: { signal?: AbortSignal }) =>
      STABLE_IN_GROUP.has(flat(sql)) ? once(JSON.stringify([flat(sql), params ?? null]), () => target.executeRaw(sql, params, opts)) : target.executeRaw(sql, params, opts);
    // The typed owner-binding read (the effect journal's Git target) shares the HOST_BINDING_SQL answer, so the group
    // reads the binding once whichever way it is asked first.
    if (key === 'readOwnerHostBinding') return (worktreeId: string) =>
      once<{ local_path: string | null }[]>(JSON.stringify([flat(HOST_BINDING_SQL), [worktreeId]]),
        () => target.readOwnerHostBinding(worktreeId).then(path => path === null ? [] : [{ local_path: path }]))
        .then(rows => rows[0]?.local_path ?? null);
    // The publication journal's owner path (effect-journal.ts's Git target) is that same read: answered from the shared
    // HOST_BINDING_SQL answer as the raw statement it replaced was, not sent again on the store's own handle.
    if (key === 'publicationJournalStore') return async () => {
      const store = await target.publicationJournalStore();
      return { ...store, ownerPath: (worktreeId: string) => (receiver as BrainEngine).readOwnerHostBinding(worktreeId) };
    };
    if (key === 'getConfig') return (name: string) => once(`config:${name}`, () => target.getConfig(name));
    if (key === 'readSourceState') return (sourceId: string, opts?: SourceStateOptions) =>
      opts?.lock ? target.readSourceState(sourceId, opts) : once(JSON.stringify([key, sourceId]), () => target.readSourceState(sourceId));
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

/**
 * #5984: reads a claimed group's preparation repeats for every member and that
 * publication checks again inside the group transaction (the local writer, the
 * source root, the coordinator switch, the shared skill packs, still raw in
 * knowledge-guard.ts); the source's own row (`getSource`, `readSourceState`)
 * and its worktree binding (`getWorktreeBinding`) are typed reads, below.
 * Plain reads only; a locking read is never answered here.
 */
const STABLE_IN_PREPARATION = new Set([
  'SELECT lane,revoked_at,grant_ceiling FROM persistence_local_writers WHERE id=$1::uuid',
  'SELECT local_path FROM sources WHERE id=$1',
  MANAGED_MODE_SQL,
  "SELECT to_regclass('shared_skill_packs') IS NOT NULL AS present",
  'SELECT p.source_id,p.source_incarnation,s.local_path AS source_root, h.local_path AS worktree_root,b.relative_path FROM shared_skill_packs p JOIN sources s ON s.id=p.source_id AND s.incarnation=p.source_incarnation LEFT JOIN persistence_source_bindings b ON b.source_id=p.source_id AND b.source_incarnation=p.source_incarnation LEFT JOIN persistence_host_bindings h ON h.worktree_id=b.worktree_id AND h.host_id=$1::uuid',
]);
/**
 * #5984: the engine a claimed group's members are prepared with. The reads
 * above, source rows (`getSource`) and config values (`getConfig`, `getAllConfig`) are answered once for
 * the whole preparation, as if every member were prepared at the same moment;
 * publication re-checks what it relies on under its locks. It lives only for
 * one group's preparation; a failed read is not kept. `also` adds plain reads a
 * caller's preparations repeat (GBRA-108: the legacy sweep's read-only screen).
 */
export function preparationReads(engine: BrainEngine, imports?: ImportGroupReads, also: readonly string[] = []): BrainEngine {
  const stable = also.length ? new Set([...STABLE_IN_PREPARATION, ...also.map(flat)]) : STABLE_IN_PREPARATION;
  const reads = new Map<string, Promise<unknown>>();
  const once = <T>(id: string, read: () => Promise<T>): Promise<T> => {
    let value = reads.get(id) as Promise<T> | undefined;
    // Flip lane C: a failed shared read is no member's own statement (`sharedReadFailure`): it is charged once, never to every member.
    // The read is sent synchronously (the memo rule); only an installed hook runs the `group:shared_read` seam first.
    if (!value) { value = (faultHookInstalled() ? faultPoint('group:shared_read').then(read) : read()).catch(error => { throw sharedReadFailure(error); }); reads.set(id, value); value.catch(() => reads.delete(id)); }
    return value;
  };
  return new Proxy(engine, { get(target, key) {
    // A shared read takes no member's signal: a caller's own signal bypasses the memo, and (#6278) a bounded preparation read
    // (`timeoutMs`, ended by its bound or its signal) is answered once with the member's bound and signal dropped.
    if (key === 'executeRaw') return (sql: string, params?: unknown[], opts?: { signal?: AbortSignal; timeoutMs?: number }) =>
      stable.has(flat(sql)) && (!opts?.signal || opts.timeoutMs !== undefined)
        ? once(JSON.stringify([flat(sql), params ?? null]), () => target.executeRaw(sql, params)) : target.executeRaw(sql, params, opts);
    // GBRA-75 wave 10: every config key a member reads comes from one config read for the group (the same value per key).
    // Keys excluded from bulk config reads (archive ledgers) fall through live so single-key reads never see a false null.
    if (key === 'getConfig') return (name: string, opts?: { timeoutMs?: number }) => isBulkConfigExcludedKey(name)
      ? target.getConfig(name, opts)
      : once('config:*', () => target.getAllConfig()).then(all => Object.hasOwn(all, name) ? all[name]! : null);
    // The authorization's plain writer read (once LOCAL_WRITER_SQL above, now the typed member), once for the group.
    if (key === 'readLocalWriterRow') return sharedWriterRow(target, reads, once);
    if (key === 'getAllConfig') return () => once('config:*', () => target.getAllConfig()).then(all => ({ ...all }));
    // The source row (contextual retrieval policy) is one read per source for the group, taking no member's deadline or signal.
    if (key === 'getSource') return (sourceId: string) => once(`source:${sourceId}`, () => withoutReadDeadline(() => target.getSource(sourceId)));
    if (imports && key === 'readPageSnapshot') return (slug: string, opts?: Parameters<BrainEngine['readPageSnapshot']>[1]) =>
      imports.snapshot(slug, opts) ?? target.readPageSnapshot(slug, opts);
    if (imports && key === 'findDuplicatePage') return (sourceId: string, opts: Parameters<NonNullable<BrainEngine['findDuplicatePage']>>[1]) => imports.findDuplicate(sourceId, opts);
    const value = Reflect.get(target, key, target);
    return typeof value === 'function' ? value.bind(target) : value;
  } });
}

/** Test seams around a group's commit and its rollback. */
export interface GroupHooks {
  /** Inside the group transaction, once BEGIN has run (a lane prefix marks its original group begun here). */
  began?(): void;
  beforeCommit?(rows: WriteRequest[]): Promise<void>;
  /** After a failed group transaction and the restoration of any file it published. */
  rolledBack?(rows: WriteRequest[]): Promise<void>;
  /** Right after the commit, before the recovery records are cleared: the committed rows, for waiters. */
  committed?(rows: WriteRequest[]): void;
  /** A single write that falls back to publishMutation: its PublicationHooks.projectionPending. */
  projectionPending?: PublicationHooks['projectionPending'];
}

/**
 * Publishes the whole group or nothing. `done` null means the transaction did
 * not commit; `requeued` lists members whose claims the file restoration
 * released, which the caller may claim again while it holds the worktree. A
 * member charged a transient interruption is never listed: its next claim
 * waits for its backoff and prepares again, however long the restoration took.
 */
/** Runs one transaction: `engine.transaction`, or a reserved connection's (Phase 4.4). */
export type TransactionRunner = <T>(fn: (tx: BrainEngine) => Promise<T>) => Promise<T>;

/** #5984 Phase 4.5: foreground writes publishing beside this process's lane groups, until their recovery record is cleared. */
const publishingBeside = new Set<string>();

export async function publishGroup(engine: BrainEngine, rows: WriteRequest[], prepared: PreparedMutation[], hostId = hostIdFor(engine),
  hooks: GroupHooks = {}, lane: LaneState | null = null, transaction: TransactionRunner = fn => publicationTransaction(engine, fn), signal?: AbortSignal): Promise<GroupPublication> {
  const head = rows[0];
  const none: GroupPublication = { done: null, requeued: [] };
  const beliefReport = { appended: 0 };
  // #6712: the member whose own check or write refused inside the transaction, so a lane group can settle that page alone.
  const memberOf = new WeakMap<object, number>();
  const tag = (error: unknown, i: number) => { if (error && typeof error === 'object' && !memberOf.has(error)) memberOf.set(error, i); return error; };
  const culpritOf = (error: unknown) => error instanceof OperationError && memberOf.has(error) ? { culprit: { index: memberOf.get(error)!, error } } : {};
  if (!head?.worktree_id || rows.some((row, i) => row.worktree_id !== head.worktree_id || row.source_id !== head.source_id || !groupable(row, prepared[i]!)
    || rows.length > 1 && singleWrite(row))) return none;
  const binding = await getWorktreeBinding(engine, head.source_id, hostId);
  if (!binding || binding.owner_host_id !== hostId || !binding.local_path) return none;
  // #5984 lanes: lane groups share this process's native lock; a foreground page write (Phase 4.5) joins their
  // lease and publishes beside them; everything else takes it exclusively.
  // With this process's lanes open on the worktree but none publishing, it opens the lease for them to join.
  const beside = !lane && rows.length === 1 && singleWrite(head) && await foregroundPriority(engine);
  let joined: NativeLockHandle | null, lock: NativeLockHandle | null;
  try {
    joined = beside ? joinWorktreeLease(binding) ?? ((lanePolicy(head.worktree_id)?.effective ?? 1) > 1 ? await acquireWorktreeShared(binding, engine) : null) : null;
    lock = lane ? await acquireWorktreeShared(binding, engine) : joined ?? await acquireWorktree(binding, 0, undefined, engine, { yieldLanes: true });
  } catch (error) {
    // #6305: this process cannot open the lock file. A lane group retries as busy; a single write falls through to
    // publishMutation (row still running, same token), which releases it for an owner as writer_lock_unavailable.
    if (!isLockOpenFailure(error)) throw error;
    return lane ? { ...none, reason: 'busy' } : none;
  }
  if (!lock) return { ...none, reason: 'busy' };
  if (joined) publishingBeside.add(head.id);
  if (lane) lane.coordinationPath ??= binding.coordination_path;
  let releaseCapacity: (() => void) | null = null;
  const recorded = new Map<number, { row: WriteRequest; record: FileRecoveryRecord; bytes: number }>();
  let committed = false, strict = false;
  const timed: { apply: ReturnType<typeof laneApplyBegin> | null } = { apply: null };
  try {
    // The recovery check and the journal limits the recovery record is sized against go out together.
    // A lane group passes the recovery record of a foreground write this process publishes beside it (Phase 4.5,
    // another page); any other record still blocks it, and the group releases its claims to retry.
    const [blocked, limits] = await pipelined(engine, [
      () => engine.executeRaw(`SELECT 1 FROM persistence_requests WHERE worktree_id=$1::uuid AND NOT (id=ANY($2::uuid[])) AND recovery IS NOT NULL
      UNION ALL SELECT 1 FROM persistence_effects WHERE worktree_id=$1::uuid AND recovery IS NOT NULL
      UNION ALL ${REFRESH_FENCED_SQL} LIMIT 1`,
      [head.worktree_id, [...rows.map(row => row.id), ...(lane ? publishingBeside : [])]]),
      () => prepared.some(member => member.file && !member.noop) ? readJournalLimits(engine) : Promise.resolve(undefined),
    ]) as [unknown[], JournalLimits | undefined];
    if (blocked.length) return lane ? { ...none, reason: 'busy' } : none;
    releaseCapacity = tryAcquirePublicationCapacity(engine, lane ? lane.effective + 1 : joined ? Number.POSITIVE_INFINITY : undefined);
    if (!releaseCapacity) return { ...none, reason: 'busy' };
    const files = new Map<number, { row: WriteRequest; record: FileRecoveryRecord; bytes: number }>();
    for (let i = 0; i < rows.length; i++) {
      const file = prepared[i]!.file;
      if (!file || prepared[i]!.noop) continue;
      // A checkout that moved since preparation takes the single path too, which prepares the write again.
      if (!isWriteTargetContained(file.path, file.root) || preparedElsewhere([file], binding)) return none;
      const member = { row: rows[i]!, ...pageRecoveryRecord(rows[i]!, file, binding) };
      // A large prior file is copied to its before stage ahead of the transaction: the single path does that.
      if (member.record.staging?.before) return none;
      // A file that moved since preparation takes the single path, which decides between reprepare and refusal.
      if (file.expectedBeforeHash !== undefined && member.record.beforeHash !== file.expectedBeforeHash) return none;
      if (file.expectedHeadPin && !(await refreshExpectedHeadPinUnderLock(file)).ok) return none;
      files.set(i, member);
    }
    // G2 (git-door.ts): a strict source's members are committed together before the transaction commits.
    strict = files.size > 0 && binding.canonical_git === true;
    if (strict) { const door = await doorMarker(binding.local_path); for (const member of files.values()) member.record.door = door; }
    if (files.size) {
      await prepareRecoveries(engine, [...files.values()], transaction, limits);
      for (const [i, member] of files) recorded.set(i, member);
      for (const member of files.values()) await seam('prepared', member.row);
    }
    const markBegun = lane ? await awaitLaneBegin(lane, rows, undefined, signal) : null;
    const done = await transaction(async opened => {
      markBegun?.();
      hooks.began?.();
      timed.apply?.end(rows.length);
      if (lane) timed.apply = laneApplyBegin(lane);
      const tx = groupReads(opened);
      // #5984: the transaction's guards, locks and the members' shared authorization reads (answered from the memo
      // below) go out as one pipeline in the order they always took; they are judged in order, and any failure rolls
      // the whole transaction back.
      const members = [...recorded.values()].map(member => member.row);
      const keys = rows.flatMap((row, i) => [{ sourceId: row.source_id, slug: row.slug, incarnation: row.source_incarnation },
        ...(prepared[i]!.additionalPageKeys ?? []).map(key => key.sourceId === row.source_id ? { ...key, incarnation: row.source_incarnation } : key)]);
      const ready = pipelined(tx, [
        () => declarePublication(tx, opened),
        () => guardOwnership(tx, head, hostId),
        // A published file needs recovery even if this transaction rolls back; claims are verified first.
        () => members.length ? tx.executeRaw(`UPDATE persistence_requests r SET publication_started=true FROM unnest($1::uuid[],$2::uuid[]) AS t(id,token)
          WHERE r.id=t.id AND r.execution_token=t.token AND r.state='running' RETURNING r.id`, [members.map(row => row.id), members.map(row => row.execution_token)]) : Promise.resolve([]),
        () => prepared.some(member => member.file) ? sourceMirrorReadOnly(tx, head.source_id, true) : Promise.resolve(false),
        // A group prepared strict rechecks its flag under the source lock; one prepared without it publishes as before.
        () => strict ? sourceCanonicalGit(tx, head.source_id, true) : Promise.resolve(false),
        () => tx.lockPageKeys(keys),
        // The owner's host binding every file member's Git effect records (a STABLE_IN_GROUP read), fetched with the guards.
        () => prepared.some(member => member.file && !member.noop) ? tx.executeRaw(HOST_BINDING_SQL, [head.worktree_id]) : Promise.resolve([]),
        ...storedAuthorizationReads(tx, rows, true),
      ]).then(results => {
        const [, live, started, readOnly, strictNow] = results as [unknown, Awaited<ReturnType<typeof guardOwnership>>, unknown[], boolean, boolean];
        if (String(live?.owner_epoch) !== String(binding.owner_epoch)) throw new OperationError('owner_unavailable', 'Owner epoch changed before publication.', 'Inspect the source owner with gbrain sources writer status; do not claim or transfer the source to push this write.');
        if (started.length !== members.length) throw new OperationError('write_claim_lost', 'Execution claim changed before publication.', 'Another worker holds the request; inspect it rather than resubmitting.');
        // A file target prepared before the source became a read-only mirror is never published (as in publishMutation, noop included).
        if (readOnly) throw new OperationError('source_changed', 'The source became a read-only mirror after this write was prepared.', 'The members publish one at a time.');
        if (strictNow !== strict) throw strictChanged(head.source_id);
      });
      // The coordinated write's settings statement follows that pipeline. When the pipeline fails first, the
      // transaction reports that failure (postgres.js names the cause of a 25P02 abort), not the settings statement's abort.
      ready.catch(() => undefined);
      const outcomes: Record<string, unknown>[] = [];
      // A member's lead (authorization, knowledge guard, its locked read) only reads; the first member's
      // is sent ahead of the coordinated-write settings statement, the others with the previous member's effects.
      const lead = (i: number) => pipelined(tx, [
        () => authorizeStoredRequest(tx, rows[i]!, true, { pageVisibility: false }),
        async () => { if (!syncMember(rows[i]!)) await assertKnowledgePublicationAllowed(tx, rows[i]!, prepared[i]!.file); },
        () => tx.readPageSnapshot(rows[i]!.slug, { sourceId: rows[i]!.source_id, includeDeleted: true }),
      ]) as Promise<[unknown, unknown, Awaited<ReturnType<BrainEngine['readPageSnapshot']>>]>;
      const first = lead(0);
      first.catch(() => undefined);
      // One coordinated write for the group; each member is the attributed actor of what it writes.
      await withCoordinatedWrite(tx, [head.source_id], async () => {
        await ready;
        // The previous member's effects (rows no attribution or page check depends on) go out with the next member's checks.
        let effects: (() => Promise<void>) | null = null;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!, member = prepared[i]!, file = recorded.get(i), sync = syncMember(row), previous = effects;
          // A group of one is already attributed to its only member (and its declared trust) by the coordinated write.
          const attribute = rows.length > 1;
          // #5984: a member's checks and reads are pipelined and run in their usual order, so the first failing one is reported.
          // A sync member validates alongside (read-only checks); a member that publishes a file sets its attribution after the file.
          try {
            const [, snapshot] = await pipelined(tx, [
              async () => { try { await previous?.(); } catch (error) { throw tag(error, i - 1); } },
              async () => {
                const [, , snapshot] = await (i === 0 ? first : lead(i));
                await authorizePageVisibility(tx, row.authority, row.slug);
                if ((snapshot?.page.id ?? null) !== row.page_id) throw new OperationError('page_identity_changed', 'The accepted page was deleted or recreated.', 'Read the page again and submit a new intent with a new request_id.');
                await assertUnboundPublication(tx, row, snapshot?.page.source_path);
                if ((snapshot?.revision ?? null) !== member.observedRevision) throw new OperationError('revision_conflict', PAGE_CHANGED_DURING_PREPARATION_MESSAGE, 'Read its current revision and submit the updated intent with a new request_id.');
                return snapshot;
              },
              async () => { if (sync) await member.validate?.(tx); },
              async () => { if (!file && attribute) await setMemberAttribution(tx, publicationAttribution(row, member.trust)); },
            ]) as [unknown, Awaited<ReturnType<BrainEngine['readPageSnapshot']>>];
            if (!sync) await member.validate?.(tx);
            // G7a (git-declared.ts): a strict member never writes or commits a private page's bytes; one refusal rolls the group back.
            await assertNoPrivateCommit(tx, row, member, snapshot, binding);
            if (file) {
              const assertUnedited = () => {
                if (persistenceFileHash(file.record.path) !== file.record.beforeHash) throw new OperationError('unexpected_file_bytes', 'The canonical file changed during preparation.', 'The members publish one at a time.');
              };
              assertUnedited();
              await seam('before_publication', row);
              await withFilesystemPublication([file.record.root], async () => publishPersistenceFile(member.file!, file.record.staging?.publication?.path, assertUnedited));
              await seam('after_publication', row);
              if (attribute) await setMemberAttribution(tx, publicationAttribution(row, member.trust));
            }
            await keepRepublishedFile(tx, row, snapshot, !!member.file?.content && !member.noop);
            member.postimage = undefined;
            const outcome = await withBeliefBatch(tx, publicationBeliefOptions(row, member.additionalPageKeys, beliefReport),
              () => timePublicationStep('apply', row.slug, async () => {
                const applied = await member.apply(tx, snapshot);
                await settlePublishedSlug(tx, row.source_id, row.slug, snapshot);
                return applied;
              }));
            await classifyUnboundPage(tx, row);
            if (member.databaseOnlyReason === 'mirror_read_only') await classifyMirrorPage(tx, row);
            const final = await publicationPostimage(tx, row, member);
            await declareStrictPublication(tx, row, member, snapshot, final, binding);
            decoratePublicationOutcome(row, member, outcome, final, file ? 1 : 0, false);
            effects = async () => {
              await recordPublicationFenceTrend(tx, row, outcome);
              await timePublicationStep('effects', row.slug, () => queuePublicationEffects(tx, row, final, outcome, member, { deferBatchReconcile: !singleWrite(row), pushOnly: strict && !!file }));
            };
            outcomes.push(outcome);
          } catch (error) { throw tag(error, i); }
        }
        try { await effects?.(); } catch (error) { throw tag(error, rows.length - 1); }
      }, publicationAttribution(head, prepared[0]!.trust));
      // #5984 lanes: applied concurrently, committed in manifest order.
      if (lane) { timed.apply?.turn(); await faultPoint('lane:applied', { requestId: head.request_id, sourceId: head.source_id, operation: head.operation }); await awaitLaneTurn(tx, lane, rows, undefined, signal); timed.apply?.turned(); }
      // G2: one path-only commit for every member's file, in commit order, before the rows commit; a shared lease never reclaims an index lock.
      if (strict && recorded.size) {
        // GBRA-217: notes are settled after every member applied, so a member a later one made private carries no reason.
        const notes = await settleGroupCommitNotes(tx, [...recorded.keys()].map(i => ({ row: rows[i]!, note: prepared[i]!.file?.commit, outcome: outcomes[i]! })));
        const commit = await commitThroughDoor(binding.local_path!, [...recorded].map(([i, member], n) => ({ path: member.record.path, planned: member.record.afterHash, note: notes[n], ...(prepared[i]!.file?.expectedHeadPin ? { expectedHeadPin: prepared[i]!.file!.expectedHeadPin } : {}) })), lane || joined ? undefined : lock,
          paths => {
            for (const [i, member] of recorded) {
              const rel = relative(binding.local_path!, member.record.path).split(sep).join('/');
              if (paths.includes(rel)) Object.assign(outcomes[i]!.persistence as object, { git_index_restored: [rel] });
            }
          });
        for (const i of recorded.keys()) Object.assign(outcomes[i]!.persistence as object, { git_state: 'committed', git_commit: commit });
      }
      const done = await completeGroup(tx, rows, outcomes);
      // Every member is complete in this transaction: the batch's last page re-arms the batch's mention links once.
      const last = rows[rows.length - 1]!;
      if (publicationGroupKey(last)?.startsWith('batch:') && queuesMentionLinks(last)) await reconcileFinishedBatch(tx, last);
      await hooks.beforeCommit?.(rows);
      for (const row of rows) await seam('before_commit', row);
      return done;
    });
    committed = true;
    // One post-commit observation for every member (docs/designs/BELIEF_LEDGER.md 5.3).
    if (beliefReport.appended) await markBeliefCommits(engine, done.map(row => row.id)).catch(() => undefined);
    for (const row of done) await seam('after_commit', row);
    if (recorded.size) {
      try { await clearResolvedRecoveries(engine, done, transaction); }
      catch {
        // The ordinary recovery pass finishes cleanup of a committed receipt, or blocks its worktree on unexpected bytes.
        for (const row of done) if (row.recovery) {
          try { await recoverPublication(engine, row.id, hostId, true, undefined, true); } catch { /* the recovery scan retries */ }
        }
      }
    }
    hooks.committed?.(done);
    return { done, requeued: [] };
  } catch (error) {
    if (committed || !recorded.size) {
      await hooks.rolledBack?.(rows);
      // LPH (b)/(c): classified here, inside the publication the ceiling may have cancelled; a lane release charges it.
      const interrupted = committed ? null : transientInterruption(error);
      return { ...none, reason: groupFailure(error), ...(committed ? {} : culpritOf(error)), ...hookRefusalOf(rows, error), ...(interrupted ? { interrupted } : {}) };
    }
    // Restore every file this group may have published and release those claims; a committed member (an uncertain commit) only cleans up.
    // LPH (b)/(c): a transient interruption is charged to each member first; past the limit its recovery finishes it write_interrupted.
    const requeued: string[] = [];
    for (const { row } of recorded.values()) {
      try {
        const charged = await chargedInterruption(engine, row, error);
        if (charged) await faultPoint('persistence:recovery_interruption_charged', { requestId: row.request_id, writeId: row.id, sourceId: row.source_id, operation: row.operation, ...chargedInterruptionDetail(transientInterruption(error), error) });
        const failure = charged?.failure ? withAttempt(charged.failure, 'publication', engine) : undefined;
        await markRecovering(engine, row, failure ? 'publication_failed' : 'publication_not_started', failure);
        const recovered = await recoverPublication(engine, row.id, hostId, true, failure, true);
        if (!charged && recovered.state === 'queued' && !recovered.recovery) requeued.push(row.id);
      } catch { /* the recovery record stays; the worktree waits for the recovery scan */ }
    }
    await hooks.rolledBack?.(rows);
    return { done: null, requeued, reason: groupFailure(error), ...culpritOf(error), ...hookRefusalOf(rows, error) };
  } finally {
    timed.apply?.end(rows.length);
    releaseCapacity?.();
    publishingBeside.delete(head.id);
    await lock.release();
    // As publishMutation does: each committed member's post-commit work (#7172: a deferred chunk replacement) runs after the lock.
    if (committed) for (const member of prepared) await member.afterCommit?.(engine).catch(() => undefined);
  }
}

/** The publication crash seams (fault-points.ts) a member passes, named as in publishMutation. */
function seam(name: PublicationBoundary, row: WriteRequest): Promise<void> {
  return faultPoint(`publication:${name}`, { requestId: row.request_id, sourceId: row.source_id, operation: row.operation });
}

/**
 * Phase 4.1: publishes one claimed single page write as a group of one when
 * it qualifies (Postgres, a page target the group path accepts, the
 * `single_write_group` switch on), otherwise, or when that group does not
 * commit, through `publishMutation`. A claim the group's file restoration
 * released is taken back first; a request the group left recovering or that
 * another worker now holds is returned as it stands.
 */
export async function publishSingleWrite(engine: BrainEngine, row: WriteRequest, prepared: PreparedMutation, hostId = hostIdFor(engine), hooks: GroupHooks = {},
  transaction?: TransactionRunner, clock?: ClaimPhaseClock): Promise<WriteRequest> {
  const single: PublicationHooks = hooks.projectionPending ? { projectionPending: hooks.projectionPending } : {};
  // PR B: a write deferred behind a refresh takes the plain path, whose refresh-change check runs before anything publishes;
  // GST-1623: so does one held for an import, whose check for a later write that committed first runs there too.
  if (engine.kind !== 'postgres' || row.deferred_refresh_id || row.deferred_import_from != null || !singleWrite(row) || !groupable(row, prepared) || !await writeSwitchOn(engine, 'single_write_group').catch(() => true)) {
    return publishMutation(engine, row, prepared, hostId, single, clock);
  }
  try { assertMutationProtocol(row); } catch { return publishMutation(engine, row, prepared, hostId, single, clock); }
  const result = await publishGroup(engine, [row], [prepared], hostId, hooks, null, transaction);
  if (result.done) return result.done[0]!;
  let current = await getWriteRequestById(engine, row.id);
  if (current?.state === 'queued' && result.requeued.includes(row.id)) {
    const reclaimed = await reclaimReleasedWrite(engine, row.id);
    if (!reclaimed) return current;
    current = reclaimed;
  } else if (!current || current.execution_token !== row.execution_token) return current ?? row;
  if (current.state !== 'running' || current.recovery) return current;
  return publishMutation(engine, current, prepared, hostId, { ...single, hookRefusal: result.hookRefusal }, clock);
}

/** A group publication: its committed receipts, or why it did not commit and, for a member's own refusal, which member. */
export type GroupPublication = { done: WriteRequest[] | null; requeued: string[]; reason?: GroupFailure; culprit?: { index: number; error: unknown };
  /** A transient interruption ended the group while every claim was still held (nothing recorded): a lane release charges it. */
  interrupted?: TransientInterruption;
  /** The user's Git hook refused the commit of a group of one, so the single publication that follows repeats its answer. */
  hookRefusal?: OperationError };
const hookRefusalOf = (rows: WriteRequest[], error: unknown) => rows.length === 1 && error instanceof OperationError && error.code === 'git_hook_refused' ? { hookRefusal: error } : {};
/** Why a group transaction did not commit, for the lane fallback and step-down. */
export type GroupFailure = 'busy' | 'predecessor_requeued' | 'wounded' | 'aborted' | 'order_timeout' | 'lock_timeout' | 'statement_timeout' | 'failed';
function groupFailure(error: unknown): GroupFailure {
  if (error instanceof LaneAbort) return error.reason;
  const code = (error as { code?: unknown } | null)?.code;
  return code === '55P03' ? 'lock_timeout' : code === '57014' ? 'statement_timeout' : 'failed';
}

/**
 * #5984 lanes: a lane group that did not commit. One whose predecessor ended (committed or not, #6712) takes the single
 * path like any FIFO head (null); one whose predecessor still publishes, waits in the queue or is not admitted yet, or
 * that found the worktree busy, releases its claims so it runs first. Lock and statement timeouts cost one lane for the
 * rest of the drain.
 */
async function laneFallback(engine: BrainEngine, rows: WriteRequest[], reason: GroupFailure | undefined, run: GroupExecution,
  interrupted?: TransientInterruption): Promise<false | null> {
  if (run.lane) run.lane.fallbacks++;
  // #6402 residual (P4.3): a server fault on the lane group is kept on the rows it releases (`blocked_reason` `lane_<fault>`).
  const laneFault = reason === 'lock_timeout' || reason === 'statement_timeout' ? reason : null;
  if (laneFault) stepDownLanes(rows[0]!.worktree_id!, `${reason} on a lane group`);
  const laneAbortSignal = run.lane?.abort?.signal;
  const stopSignal = run.signal && laneAbortSignal ? AbortSignal.any([run.signal, laneAbortSignal]) : run.signal ?? laneAbortSignal;
  let aborted = reason === 'aborted' || stopSignal?.aborted === true;
  if (!aborted) {
    const after = windowPredecessor(rows[0]!);
    let prior: string | null = 'committed';
    if (after) {
      try {
        prior = await engine.executeRaw<{ state: string }>('SELECT state FROM persistence_requests WHERE principal_kind=$1 AND principal_id=$2 AND request_id=$3::uuid',
          [rows[0]!.principal_kind, rows[0]!.principal_id, after], stopSignal ? { signal: stopSignal } : undefined).then(found => found[0]?.state ?? null);
      } catch (error) {
        rethrowCapabilityRefusal(error);
        if (!isConfirmedCallerAbort(error, stopSignal)) throw error;
        aborted = true;
        prior = null;
      }
    }
    if (stopSignal?.aborted) aborted = true;
    // A group that found the worktree busy (another holder or no publication capacity) releases its claims and is
    // claimed again as a lane head; publishing its members one at a time would hold the lanes back.
    if (!aborted && prior !== null && ['committed', 'failed', 'conflict', 'cancelled'].includes(prior) && reason !== 'busy') return null;
  }
  const blocked = laneFault ? laneFaultBlockedReason(laneFault) : 'group_member_waiting';
  for (const row of rows) {
    // LPH (b)/(c): a transient interruption is charged on release, so a lane group the ceiling cancels every time is bounded too.
    const charged = !aborted && interrupted ? await releaseChargedInterruption(engine, row, undefined, 'publication', blocked, interrupted) : null;
    if (charged) { if (['failed', 'conflict', 'cancelled', 'committed'].includes(charged.state)) run.settled(charged); continue; }
    await releaseUnpublishedClaim(engine, row, blocked);
  }
  return false;
}

/**
 * #6712 lanes: a lane group rolled back because one sync member's own check refused it (a file edited after admission,
 * an identity or origin refusal). That page takes its fate now, from the same refusal the single path would read again
 * (`settled`), and the caller publishes the other members again as a lane group under the claims it still holds: on a
 * lane root the single path's exclusive lock waits behind the lanes, and sending them back to the queue would make
 * every later lane group waiting on this one's turn yield too (`predecessor_requeued`). `requeued` when the refusal
 * sent the member back to the queue (a transient database failure: nothing after it may overtake it) or another
 * member's claim already went back (a file restoration): the members still held are released behind it. False when the member is no longer this pass's to settle (its claim moved, or a recovery
 * record holds it).
 */
async function settleCulprit(engine: BrainEngine, rows: WriteRequest[], culprit: NonNullable<GroupPublication['culprit']>, run: GroupExecution, clock?: ClaimPhaseClock): Promise<'settled' | 'requeued' | false> {
  const row = rows[culprit.index];
  if (!row || !syncMember(row) || (culprit.error as { code?: string }).code === 'unexpected_file_bytes') return false;
  const current = await getWriteRequestById(engine, row.id);
  if (!current || current.state !== 'running' || current.execution_token !== row.execution_token || current.recovery) return false;
  const done = await finishUnpublishedFailure(engine, current, culprit.error, 'publication', clock);
  run.settled(done);
  const others: Array<{ other: WriteRequest; held: boolean }> = [];
  for (const other of rows) {
    if (other.id === row.id) continue;
    const live = await getWriteRequestById(engine, other.id);
    others.push({ other, held: live?.state === 'running' && live.execution_token === other.execution_token });
  }
  if (['committed', 'conflict', 'failed', 'cancelled'].includes(done.state) && others.every(({ held }) => held)) return 'settled';
  for (const { other, held } of others) if (held) await releaseUnpublishedClaim(engine, other, 'group_member_waiting');
  return 'requeued';
}

/**
 * #5984: completes every member's request row in one statement. Missing
 * counter rows are created (on Postgres that also bounds how long the lock may be held), then the counter lock (`brain`, each principal,
 * `worktree:<id>`, the order every completion uses) and one UPDATE that sizes
 * each member's queued effects, checks its claim (`execution_token`,
 * `state='running'`) and terminal reservation, completes the rows and
 * decrements the counters: sent together, one round trip.
 * If the UPDATE returns fewer rows than the group, this throws so the
 * transaction rolls back; the group then takes the single path, where
 * completeWrite reports each member's exact error code. JSON binds as text.
 */
export async function completeGroup(tx: BrainEngine, rows: WriteRequest[], outcomes: Record<string, unknown>[]): Promise<WriteRequest[]> {
  const ids = rows.map(row => row.id);
  const keys = [...new Set(['brain', ...rows.map(row => principalKey(requestPrincipal(row))), `worktree:${rows[0]!.worktree_id}`])].sort();
  const stamp = writerStamp({ engine: tx });
  const [, , completed] = await pipelined(tx, [
    () => tx.kind === 'postgres' ? tx.executeRaw(ENSURE_COUNTERS_BOUNDED_SQL, [keys, `${COUNTER_IDLE_MS}ms`, true]) : tx.executeRaw(ENSURE_COUNTERS_SQL, [keys]),
    () => tx.executeRaw(LOCK_COUNTERS_SQL, [keys]),
    () => tx.executeRaw<WriteRequest & { principal_key: string }>(`WITH m AS (
        SELECT * FROM unnest($1::uuid[],$2::uuid[],$3::text[],$4::bigint[],$5::text[],$8::bigint[]) AS m(id,token,outcome,need,principal_key,retained)
      ), e AS (
        SELECT request_id,SUM(${EFFECT_BYTES_SQL}) AS bytes,bool_or(state<>'committed') AS unfinished FROM persistence_effects WHERE request_id=ANY($1::uuid[]) GROUP BY request_id
      ), prior AS (
        SELECT r.id,r.terminal_reservation FROM persistence_requests r JOIN m ON m.id=r.id
      ), done AS (
        UPDATE persistence_requests r SET state='committed',outcome=m.outcome::jsonb,error_code=NULL,error_message=NULL,
          completed_at=now(),updated_at=now(),claim_expires_at=NULL,blocked_reason=NULL,
          consumer_version=$6,consumer_host_id=$7::uuid,consumer_segment_reader=true,published_at=now(),preparation_attempts=0,
          terminal_reservation=CASE WHEN COALESCE(e.unfinished,false) THEN r.terminal_reservation
            ELSE LEAST(r.terminal_reservation,m.retained+COALESCE(e.bytes,0)) END
        FROM m LEFT JOIN e ON e.request_id=m.id
        WHERE r.id=m.id AND r.execution_token=m.token AND r.state='running' AND m.need+COALESCE(e.bytes,0)<=r.terminal_reservation
        RETURNING r.*,m.principal_key
      ), d AS (
        SELECT k.key,count(*) AS n,SUM(done.intent_bytes) AS bytes,SUM(prior.terminal_reservation-done.terminal_reservation) AS freed
        FROM done JOIN prior ON prior.id=done.id CROSS JOIN LATERAL (VALUES ('brain'),(done.principal_key)) AS k(key) GROUP BY k.key
      ), released AS (
        UPDATE persistence_counters c SET outstanding_count=c.outstanding_count-d.n,intent_bytes=c.intent_bytes-d.bytes,
          terminal_bytes=c.terminal_bytes-LEAST(d.freed,c.terminal_bytes)
        FROM d WHERE c.key=d.key
      ), ${TRUE_UP_CLAMP_SQL('SELECT count(*) FROM d JOIN persistence_counters c ON c.key=d.key WHERE d.freed>c.terminal_bytes')}
      SELECT * FROM done`, [ids, rows.map(row => row.execution_token), outcomes.map(outcome => JSON.stringify(outcome)),
      rows.map((row, i) => jsonBytes(outcomes[i]) + jsonBytes(row.authority) + 1024),
      rows.map(row => principalKey(requestPrincipal(row))), stamp.version, stamp.hostId,
      // #6696 (A1): each member's true-up target, sized down at commit once none of its effects is unfinished.
      rows.map((row, i) => retainedReceiptBytes({ intent: row.intent, authority: row.authority, outcome: outcomes[i], error_detail: row.error_detail,
        client_request_id: row.client_request_id }, { stage: 'terminal' }))]),
  ]) as [unknown, unknown, Array<WriteRequest & { principal_key: string }>];
  if (completed.length !== rows.length) throw new OperationError('write_claim_lost', 'A group member failed its claim or terminal-reservation check before publication.',
    'The group rolls back and its members publish one at a time, where each member reports its own outcome; inspect the requests rather than resubmitting.');
  const byId = new Map(completed.map(({ principal_key: _key, ...row }) => [row.id, row as WriteRequest]));
  return rows.map(row => byId.get(row.id)!);
}

export interface GroupExecution {
  /** #5984 lanes: the open lane run this group belongs to in this process. */
  lane?: LaneState | null;
  /** `engine` answers the members' repeated preparation reads once (see preparationReads); `signal` and `clock` (#6278) are the member's own. */
  prepare(row: WriteRequest, engine: BrainEngine, signal?: AbortSignal, clock?: ClaimPhaseClock): Promise<PreparedMutation>;
  settled(row: WriteRequest): void;
  hostId: string;
  hooks?: GroupHooks;
  /** #5373: renewal timing for the group's claims (default DEFAULT_CLAIM_LEASE_TIMING). */
  lease?: ClaimLeaseTiming;
  /** #6278: the budgets, ceiling, attempt limit and switch in effect (default: the defaults with deadlines on). */
  policy?: PreparationPolicy & { deadlines: boolean };
  /** #6278: the foreground (remember/put_page/edit_page) budget, the consumer's `preparationMs` (default 30 s). */
  foregroundMs?: number;
  /**
   * #5373: receives work still running when the group lets go of its claims: the
   * renewal in flight, or (`blocksRoot`) a preparation abandoned after a lost claim
   * or (#6278) a deadline; `abandoned` names the member and its clock for the ceiling.
   */
  leftRunning?(work: Promise<unknown>, blocksRoot: boolean, abandoned?: { row: WriteRequest; clock: ClaimPhaseClock }): void;
  /** #6288 (P2.3): the publication ceiling and what the owner does at it and past it (publication-deadline.ts); absent, unbounded. */
  publication?: PublicationBound;
  /** Consumer shutdown signal: aborts lane order waits and stops further preparation waves so disconnect settles cleanly. */
  signal?: AbortSignal;
}

/**
 * The memo rule (#6278): `preparationReads` and `groupReads` answer a read
 * once for every member, so a member's own signal never reaches a shared
 * read (the memo skips itself for a signalled statement, and an aborted
 * member must never reject a sibling's read). A member that must give up on a
 * shared read races its own signal against the shared promise instead:
 * `enterClaimStep` at its next boundary throws the member's abort reason.
 */
type MemberOutcome = { ok: PreparedMutation } | { error: unknown } | { released: 'preparation_deadline' | 'group_member_waiting' | 'claim_lost' };

/**
 * Prepares a claimed group (a sync group four members at a time, a page
 * batch all at once), publishes it in one transaction when every member
 * qualifies, and otherwise publishes the members one at a time in order.
 * #6712: a member that ends in failure is its page's fate alone; the later
 * members still publish (a failed preparation is settled first, and the rest
 * publish as one group). In a sync group, after a member is released back
 * to the queue the later ones are released too, so nothing overtakes it
 * (order, not fate: a released member is claimed again). Claims are renewed
 * for the whole group while it runs (claim-lease.ts). If the group stops
 * holding every member's claim while it is still preparing, it lets go: each
 * member is released unpublished with `claim_lost` (token-fenced, so a member
 * another consumer took over keeps its new claim) and the unfinished
 * preparation goes to `leftRunning`, never to publication. Returns whether
 * any member settled.
 *
 * #6278: each member's budget clock starts when its wave dispatches it (the
 * wave is marked durably first), and the lease renews the mutable set of
 * members still held, so one release never reads as a lost group lease. When
 * member k expires: no later wave is dispatched, the in-flight suffix is
 * aborted, k is released `preparation_deadline` (charged; finished
 * `preparation_stalled` when that reaches the limit) and the later members
 * `group_member_waiting` (not charged), and the contiguous prepared prefix
 * 0..k-1 publishes. A `batch:` or `import:` group releases only k. An
 * abandoned member's preparation goes to `leftRunning` with its clock.
 */
export async function executeClaimedGroup(engine: BrainEngine, rows: WriteRequest[], run: GroupExecution): Promise<boolean> {
  const policy = run.policy ?? { ...DEFAULT_PREPARATION_POLICY, deadlines: true };
  const foregroundMs = run.foregroundMs ?? 30_000;
  const groupClock = startClaimPhase();
  const clocks: Array<ClaimPhaseClock | undefined> = rows.map(() => undefined);
  const held = new Set(rows.map(row => row.id));
  const inFlight = new Map<number, PreparationRun<PreparedMutation>>();
  const preps: Array<PreparationRun<PreparedMutation> | undefined> = rows.map(() => undefined);
  const stampOf = (i: number) => clocks[i] ? claimPhaseStamp(clocks[i]!, rows[i]!.execution_token) : null;
  const lease = startClaimLease(async signal => {
    const live = rows.map((row, i) => [row, i] as const).filter(([row]) => held.has(row.id));
    if (!live.length) return true;
    return (await renewGroupClaims(engine, live.map(([row]) => row), 30_000, signal, live.map(([, i]) => stampOf(i)))).size === live.length;
  }, run.lease ?? DEFAULT_CLAIM_LEASE_TIMING, () => { for (const prep of inFlight.values()) prep.abort({ code: 'claim_lost' }); });
  if (run.lane) laneClaimed(run.lane, rows);
  // #6712: every group's members are independent page writes: one page's failure never cancels its siblings. A sync group
  // keeps its order on release and deadline (a released member goes first when it is claimed again); a batch does not.
  const ordered = syncGroup(publicationGroupKey(rows[0]!));
  const prepared: MemberOutcome[] = new Array(rows.length);
  // The first member whose deadline passed in an ordered group: nothing after it is dispatched or published this pass.
  let cut: number | null = null;
  let nextStart = 0;
  const abandon = (i: number, work: Promise<unknown>) => run.leftRunning?.(work, true, { row: rows[i]!, clock: clocks[i]! });
  const onStop = () => {
    if (ordered) {
      let minActive = rows.length;
      for (const idx of inFlight.keys()) if (idx < minActive) minActive = idx;
      if (minActive === rows.length && nextStart < rows.length) minActive = nextStart;
      if (cut === null || minActive < cut) cut = minActive;
    }
    for (const prep of inFlight.values()) prep.abort({ code: 'group_member_waiting' });
  };
  const laneAbortSignal = run.lane?.abort?.signal;
  const prepStopSignal = run.signal && laneAbortSignal ? AbortSignal.any([run.signal, laneAbortSignal]) : run.signal ?? laneAbortSignal;
  if (prepStopSignal?.aborted) onStop();
  else prepStopSignal?.addEventListener('abort', onStop, { once: true });
  try {
    // GBRA-75 wave 10: an import group's members read their pages and duplicate candidates through one batch each (import-reads.ts).
    const reads = preparationReads(engine, publicationGroupKey(rows[0]!)?.startsWith('import:') ? importGroupReads(engine, rows) : undefined);
    // A put_pages or import group prepares all of its (at most PAGE_BATCH_GROUP_MAX) pages at once.
    const width = ordered ? 4 : PAGE_BATCH_GROUP_MAX;
    // GBRA-75 wave 10: the members' preparations share one memo of root-level path facts; publication re-checks every path.
    const preparing = withScreeningPaths(async () => {
      for (let start = 0; start < rows.length && (!ordered || cut === null) && !prepStopSignal?.aborted; start += width) {
        nextStart = start;
        const wave = rows.slice(start, start + width);
        const now = Date.now();
        const cancels = wave.map(() => new AbortController());
        const budgets = wave.map(row => policy.deadlines ? preparationBudgetMs(row, policy, foregroundMs) : undefined);
        wave.forEach((_row, offset) => { clocks[start + offset] = startClaimPhase(now, cancels[offset]!.signal, budgets[offset]); });
        if (policy.deadlines) {
          try {
            await markDispatched(engine, wave.map((row, offset) => ({ row, stamp: stampOf(start + offset)! })), prepStopSignal);
          } catch (error) {
            rethrowCapabilityRefusal(error);
            if (isConfirmedCallerAbort(error, prepStopSignal)) break;
            throw error;
          }
        }
        if (prepStopSignal?.aborted) break;
        const wavePreps = wave.map((row, offset) => {
          const i = start + offset;
          const budget = budgets[offset];
          // The member's signal reaches its preparer through its clock (enterClaimStep), never as a blanket statement signal: see the memo rule.
          const prep = startPreparation(async signal => {
            signal.addEventListener('abort', () => cancels[offset]!.abort(signal.reason), { once: true });
            await faultPoint('consumer:preparing', { requestId: row.request_id, writeId: row.id, sourceId: row.source_id, operation: row.operation, signal, clock: clocks[i] });
            return run.prepare(row, reads, undefined, clocks[i]);
          }, budget, { onDeadline: () => {
            if (!ordered) return;
            if (cut === null || i < cut) cut = i;
            for (const [j, other] of inFlight) if (j > i) other.abort({ code: 'group_member_waiting' });
          } });
          inFlight.set(i, prep);
          preps[i] = prep;
          return prep;
        });
        const waveDone = Promise.all(wavePreps.map(async (prep, offset) => {
          const i = start + offset;
          try {
            const outcome = policy.deadlines ? await prep.outcome : await prep.work.then(result => ({ result }));
            if (prepared[i] === undefined) {
              prepared[i] = 'deadline' in outcome ? { released: 'preparation_deadline' } : { ok: outcome.result };
            }
          } catch (error) {
            const reason = preparationAbortReason(error, prep.signal);
            // #6278: a bounded read the server ended inside the budget reports the deadline itself; it cuts the group like the timer would.
            if (reason === 'preparation_deadline' && policy.deadlines && prepared[i] === undefined) prep.expire();
            if (prepared[i] === undefined) {
              prepared[i] = reason === 'preparation_deadline' || reason === 'group_member_waiting' || reason === 'claim_lost' ? { released: reason } : { error };
            }
          } finally { inFlight.delete(i); }
        }));
        if (prepStopSignal) {
          let onWaveStop: (() => void) | undefined;
          const stoppedRace = new Promise<'stopped'>(resolve => {
            onWaveStop = () => resolve('stopped');
            if (prepStopSignal.aborted) resolve('stopped');
            else prepStopSignal.addEventListener('abort', onWaveStop, { once: true });
          });
          const winner = await Promise.race([waveDone.then(() => 'done' as const), stoppedRace]);
          if (onWaveStop) prepStopSignal.removeEventListener('abort', onWaveStop);
          if (winner === 'stopped') {
            for (let offset = 0; offset < wave.length; offset++) {
              const i = start + offset;
              if (prepared[i] === undefined) prepared[i] = { released: 'group_member_waiting' };
            }
            waveDone.catch(() => undefined);
            break;
          }
        } else {
          await waveDone;
        }
        nextStart = start + width;
      }
    });
    if (await lease.whileHeld(preparing) === CLAIM_LOST) {
      run.leftRunning?.(preparing, true, { row: rows[0]!, clock: groupClock });
      await endLostLease(lease);
      for (const row of rows) if (held.has(row.id)) await releaseUnpublishedClaim(engine, row, 'claim_lost');
      return false;
    }
    let progressed = false;
    // #6278: the members the deadline took off this pass leave the held set before their release statement runs.
    const released = new Set<string>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!, outcome = prepared[i];
      const expired = outcome !== undefined && 'released' in outcome && outcome.released === 'preparation_deadline';
      const after = ordered && cut !== null && i > cut;
      const stopped = outcome === undefined || ('released' in outcome && outcome.released === 'group_member_waiting');
      if (!expired && !after && !stopped) continue;
      held.delete(row.id); released.add(row.id);
      // A dispatched member the deadline or the suffix abort took off this pass may still run: it blocks the root until it settles or the ceiling passes.
      if (outcome !== undefined && 'released' in outcome && preps[i]) abandon(i, preps[i]!.work);
      if (!expired) { await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); continue; }
      if ((row.preparation_attempts ?? 0) + 1 >= policy.maxAttempts) {
        const done = await finishPreparationStalled(engine, row, { step: clocks[i]!.step, waiting_on: clocks[i]!.waitingOn, limit: policy.maxAttempts }, true);
        run.settled(done); progressed = true;
        continue;
      }
      await releaseUnpublishedClaim(engine, row, 'preparation_deadline', { charge: true });
    }
    // #6712: a member whose preparation failed takes its own fate before publication, so the others still publish as one
    // group: on a lane root the single path's exclusive lock waits behind the lanes that wait on this group's order. A
    // member its failure sends back to the queue is a release: in a sync group the members after it are released too.
    let requeuedAt: number | null = null;
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!, outcome = prepared[i];
      if (released.has(row.id) || (requeuedAt === null || !ordered) && !(outcome && 'error' in outcome)) continue;
      held.delete(row.id); released.add(row.id);
      if (requeuedAt !== null && ordered) { await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); continue; }
      const memberLease = startClaimLease(
        async signal => (await renewGroupClaims(engine, [row], 30_000, signal, [stampOf(i)])).size === 1,
        run.lease ?? DEFAULT_CLAIM_LEASE_TIMING,
      );
      try {
        const done = await finishUnpublishedFailure(engine, row, (outcome as { error: unknown }).error, 'preparation', clocks[i]);
        run.settled(done);
        if (['conflict', 'failed', 'cancelled'].includes(done.state)) progressed = true;
        else requeuedAt ??= i;
      } finally {
        const memberRenewal = memberLease.end();
        if (memberRenewal) run.leftRunning?.(memberRenewal, false);
      }
    }
    for (const clock of clocks) if (clock) enterClaimPhase(clock, 'publishing');
    enterClaimPhase(groupClock, 'publishing');
    const bounded = <T>(publish: () => Promise<T>): Promise<T> => run.publication ? boundPublication(publish, { ...run.publication, onOverdue: () => {
      for (const clock of [...clocks, groupClock]) if (clock) clock.waitingOn = 'publication_deadline';
      run.publication!.onOverdue?.();
    } }) : publish();
    const live = rows.map((row, i) => ({ row, i })).filter(({ row }) => !released.has(row.id));
    // G6: a member writing a page or file an earlier member writes is prepared again after that write publishes: the group
    // ends before it, and it and the members after it go back to the queue in order.
    const shared = ordered ? null : firstSharedTarget(live.map(({ row }) => row), live.map(({ i }) => { const p = prepared[i]; return p && 'ok' in p ? p.ok : undefined; }));
    for (const { row } of shared === null ? [] : live.splice(shared)) {
      held.delete(row.id); released.add(row.id);
      await releaseUnpublishedClaim(engine, row, 'group_member_waiting');
    }
    if (!live.length) return progressed;
    if (prepStopSignal?.aborted) {
      for (const { row } of live) { held.delete(row.id); released.add(row.id); await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); }
      return progressed;
    }
    const liveRows = live.map(({ row }) => row);
    if (run.publication) await holdClaimForPublication(lease, () => renewGroupClaims(engine, liveRows, publicationLeaseMs(run.publication!.ceilingMs), prepStopSignal,
      live.map(({ i }) => stampOf(i))));
    if (prepStopSignal?.aborted) {
      for (const { row } of live) { held.delete(row.id); released.add(row.id); await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); }
      return progressed;
    }
    let requeued = new Set<string>();
    // #6712 lanes: the members a member's own refusal left publish again as a group, at most once per member.
    let publishing = live, hookRefusal: OperationError | undefined;
    if (live.every(({ i }) => 'ok' in prepared[i]!)) {
      for (;;) {
        const publishRows = publishing.map(({ row }) => row);
        if (prepStopSignal?.aborted) {
          for (const row of publishRows) { held.delete(row.id); released.add(row.id); await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); }
          return progressed;
        }
        // #6278 lanes: a prefix publishes under the original group's order key, then drops its own begun mark.
        let markOriginal: (() => void) | null = null;
        if (run.lane && publishRows.length < rows.length) {
          try {
            markOriginal = await awaitLaneBegin(run.lane, rows, undefined, prepStopSignal);
          } catch (err) {
            if (err instanceof LaneAbort) {
              run.lane.fallbacks++;
              for (const row of publishRows) { held.delete(row.id); await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); }
              return progressed;
            }
            throw err;
          }
        }
        if (prepStopSignal?.aborted) {
          for (const row of publishRows) { held.delete(row.id); released.add(row.id); await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); }
          return progressed;
        }
        const hooks = markOriginal ? { ...run.hooks, began: () => { markOriginal(); run.hooks?.began?.(); } } : run.hooks;
        const result = await bounded(() => publishGroup(engine, publishRows, publishing.map(({ i }) => (prepared[i] as { ok: PreparedMutation }).ok), run.hostId, hooks, run.lane ?? null, undefined, prepStopSignal));
        if (run.lane && publishRows.length < rows.length) run.lane.begun.delete(publishRows.at(-1)!.request_id);
        if (result.done) { for (const row of result.done) run.settled(row); return true; }
        requeued = new Set(result.requeued);
        hookRefusal = result.hookRefusal;
        const culprit = run.lane && result.culprit ? await settleCulprit(engine, publishRows, result.culprit, run, clocks[publishing[result.culprit.index]?.i ?? -1]) : false;
        if (culprit === 'requeued') return true;
        if (culprit === 'settled') {
          progressed = true;
          publishing = publishing.filter((_, k) => k !== result.culprit!.index);
          if (!publishing.length) return true;
          continue;
        }
        if (run.lane && await laneFallback(engine, publishRows, result.reason, run, result.interrupted) !== null) return progressed;
        break;
      }
    } else if (run.lane && await laneFallback(engine, liveRows, 'failed', run) !== null) return progressed;
    let release = prepStopSignal?.aborted === true;
    for (const { row: member, i } of publishing) {
      if (prepStopSignal?.aborted) release = true;
      let row = member;
      let current = await getWriteRequestById(engine, row.id);
      // A claim the group's file restoration released is taken back, in order, while this pass still owns the worktree.
      if (current?.state === 'queued' && requeued.has(row.id) && !release) {
        const reclaimed = await reclaimReleasedWrite(engine, row.id);
        if (reclaimed) { row = reclaimed; current = reclaimed; }
      }
      if (!current || current.execution_token !== row.execution_token || current.state !== 'running') {
        if (current && ['committed', 'conflict', 'failed', 'cancelled'].includes(current.state)) { run.settled(current); progressed = true; }
        else if (!ordered) release = true;
        continue;
      }
      if (release || prepStopSignal?.aborted) { await releaseUnpublishedClaim(engine, row, 'group_member_waiting'); continue; }
      const p = prepared[i]!;
      // #6278: a member aborted by our own cancellation (never a deadline here) is released, not failed.
      if ('released' in p) { await releaseUnpublishedClaim(engine, row, p.released === 'claim_lost' ? 'claim_lost' : 'group_member_waiting'); if (ordered) release = true; continue; }
      const done = await bounded(() => publishMutation(engine, row, (p as { ok: PreparedMutation }).ok, run.hostId, { hookRefusal }, clocks[i]));
      run.settled(done);
      if (['committed', 'conflict', 'failed', 'cancelled'].includes(done.state)) progressed = true;
      else release = true;
    }
    return progressed;
  } finally {
    prepStopSignal?.removeEventListener('abort', onStop);
    if (run.lane) laneFinished(run.lane, rows);
    const renewal = lease.end();
    if (renewal) run.leftRunning?.(renewal, false);
  }
}
