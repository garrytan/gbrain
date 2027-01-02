import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { dirname, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { inStoredSlugScope } from './legacy-slug-put.ts';
import { readFix } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';
import { pageIdentityError, rememberAcceptsPageCreatedSince } from './page-identity.ts';
import { atomicStagingPath, mkdirPrivate, validateAtomicStagingPath } from '../atomic-write.ts';
import { replaceFile, writePageFile } from '../replace-file.ts';
import { flushDirectory } from '../fs-durable.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { sha256, stableJson } from './digest.ts';
import { authorizeStoredRequest } from './authority.ts';
import { hostIdFor } from './identity.ts';
import { acquireWorktree, getWorktreeBinding, guardOwnership, type WorktreeBinding } from './ownership.ts';
import { chargePreparationAttempt, clearResolvedRecovery, completeWrite, getWriteRequestById, lockCounters, markRecovering, prepareRecovery, releaseUnpublishedClaim } from './journal.ts';
import type { ClaimPhaseClock, WaitingOn } from './claim-phase.ts';
import { PREPARATION_BUDGET_KEYS, preparationKind } from './preparation-budget.ts';
import { chargeTransientInterruption, chargedInterruptionDetail, connectionCapFailure, transientDatabaseFailure, transientInterruption, type TransientInterruption } from './transient-retry.ts';
export { connectionCapFailure, transientDatabaseFailure } from './transient-retry.ts';
import { readWriteSwitchSnapshot } from './switches.ts';
import { isSharedReadFailure } from './bounded-reads.ts';
import { isBundleRecovery, isTerminal, PAGES_RECOVERY_MAX_FILES, principalKey, requestPrincipal, recoveryFiles, type FileRecoveryRecord, type RecoveryRecord, type WriteRequest } from './model.ts';
import { isLockOpenFailure, noteLockOpenFailure, type NativeLockHandle } from './native-lock.ts';
import { withCoordinatedWrite } from './context.ts';
import { lockCoreSources } from './core-guard.ts';
import { publicationAttribution } from './attribution.ts';
import type { WriteTrust } from '../trust/tier.ts';
import { withFilesystemPublication } from './filesystem-guard.ts';
import { mayReprepare } from './semantic.ts';
import { tryAcquirePublicationCapacity } from './pool-capacity.ts';
import { queuePublicationEffects } from './effect-journal.ts';
import { deferredReplayRefusal } from './refresh-barrier.ts';
import { holdForImport, refusedByRefresh } from './import-deferral.ts';
import { adoptionRecoveryEvidence, adoptLocalEdit } from './local-edit-adoption.ts';
import { FAST_IMPORT_OPERATION, tryFastImportHead } from './fast-import-head.ts';
import { probeUncommittedAtConsumer, stampIntentAndReleaseClaim } from './uncommitted-precheck.ts';
import { classifyPostPrepareDrift, refreshExpectedHeadPinUnderLock } from './drift-classify.ts';
import { timePublicationStep } from './publication-timing.ts';
import type { AppendedRange, GitCommitNote, GitHeadPin } from './effect-model.ts';
import { authorizePageVisibility } from './page-visibility.ts';
import { withNoRepoWriteThroughWarning } from '../write-through.ts';
import { keepRepublishedFile } from './detached-pages.ts';
import { assertUnboundPublication, classifyUnboundPage, unboundWriteWarning } from './unbound-source.ts';
import { assertRecoveryStagingAbsent, cleanupRecoveryStaging, recoveryStagingFile, restoreBeforeStage, upgradeRecoveryStaging, type RecoveryStagingFile } from './staging.ts';
import { assertManagedFilesystemWrite } from './filesystem-guard.ts';
import { beforeStagePath, fileContentBytes, fileContentHash, hashDescriptor, hashFile, isStreamedContent, LARGE_FILE_MIN_BYTES, stageBeforeCopy, stageStreamedContent, type StreamedFileContent } from './large-file.ts';
import { declarePublication, publicationTransaction } from './publication-deadline.ts';
import { PAGE_CHANGED_DURING_PREPARATION_MESSAGE, writeFailureDiagnostic } from './verb-errors.ts';
import { assertMutationProtocol, assertSharedSkillPersistence, isPersistenceDeclaration, PERSISTENCE_PROTOCOL_PREDICATE } from './protocol.ts';
import { assertBundleRecoveryBinding, bundleFileHash, prepareBundleRecovery, publishStagedBundleFile, stageBundleFile, type MutationFile } from './bundle-files.ts';
import { assertKnowledgePublicationAllowed } from '../shared-skills/knowledge-guard.ts';
import { classifyMirrorPage, sourceMirrorReadOnly } from './mirror-read-only.ts';
import { headCommit, landedCommit, PENDING_IMPORT, SYNC_HELD } from './pending-import.ts';
import { CANONICAL_FILE_MISSING, CHECKOUT_REFUSAL_ORIGINS, sharedFileAudienceReason, type SharedFileAudienceReason, type CheckoutRefusalOrigin, GRANDFATHER_RETIRED, SOURCE_CHANGED_ORIGINS, type SourceChangedDetail, type SourceChangedOrigin, databaseRefusal, largePageFailureDetail, ownerExceptionFailure, stagingFailureDetail, trustLoweringFailureDetail, withAttempt, type PublicationFailure, type PublicationFailureDetail, type PublicationStage } from './publication-failure.ts';
import { trustLoweringTiersOf } from '../trust/page-write.ts';
import { timelineOmissionFailureDetail } from './timeline-omission.ts';
import { SYNC_CURSOR_REPLACED, SYNC_PASS_SUPERSEDED } from './sync-checkpoint-replaced.ts';
import { fenceFailureDetail } from '../fence-repair/refusal.ts';
import { editFailureDetail } from './page-edit.ts';
import { withdrawalFailureDetail } from '../facts/withdrawal.ts';
import { faultPoint, withFaultPoints } from './fault-points.ts';
import { recordPublicationFenceTrend } from '../fence-repair/census-store.ts';
import { segmentWriteScope } from '../page-body/ingest.ts';
import { publicationBeliefOptions, withBeliefBatch } from '../belief/ledger.ts';
import { markBeliefCommits } from '../belief/append.ts';
import { commitThroughDoor, doorCommitLanded, doorMarker, replayAfterDoorCommit, sourceCanonicalGit, strictChanged } from './git-door.ts';
import { captureGitHeadPins } from './effect-git.ts';
import { assertSkillBundleGitConsumers } from './journal.ts';
import { assertNoPrivateCommit, declareStrictPublication } from './git-declared.ts';
import { hideDerivedOfErased, settleOrderedRequest } from './kept-orders.ts';
import { settleOwedFiles } from './stored-files.ts';
import { assertFileBackedRetirementWorktree } from '../facts/fence-fact-append.ts';
import { retireAliasUnderLivePage } from '../engine-sql/links-fence-targets.ts';
import { refreshRelationshipsForPages } from '../link-relationships.ts';

interface PreparedMutationBase {
  sourceExclusive?: boolean;
  /** Always-loaded core writes: source rows locked FOR UPDATE in id order (core-guard.ts lockCoreSources). */
  exclusiveSources?: readonly string[];
  observedRevision: string | null;
  additionalPageKeys?: readonly {sourceId:string;slug:string}[];
  noop?: boolean;
  /** #5470 screening only: the content is unchanged, but publication still runs (and queues effects). */
  contentUnchanged?: boolean;
  deferEmbedding?: boolean;
  /** #7866: a content no-op whose chunks all hold a vector for their text: publication queues no embedding effect (`embedding_state: current`). */
  embeddingCurrent?: boolean;
  /** Why a page write bound to a worktree publishes no file (receipt `write_through.skipped`). */
  databaseOnlyReason?: 'db_only' | 'connector_page' | 'private_origin' | 'unbound_source' | 'mirror_read_only' | 'sync_excluded' | 'shared_origin' | 'origin_twin' | 'detached' | 'committed_file' | 'restored_file' | 'foreign_checkout';
  /** #6517: the receipt's `write_through.warning` for a database-only publication, set by `validate` under the publication guards. */
  databaseOnlyWarning?: string;
  /**
   * Must perform only transaction-composable database work. `preimage` (#5984)
   * is the publisher's read of the page under its page guard, after the revision
   * check; apply may use it instead of reading the page again.
   */
  apply(tx: BrainEngine, preimage?: PageSnapshot | null): Promise<Record<string, unknown>>;
  /**
   * #5984: set by apply to its own read of the page (including deleted rows)
   * after its last write to the page; the publisher takes the receipt revision
   * and effects from it instead of reading the page again.
   */
  postimage?: PageSnapshot | null;
  /**
   * #8636: the publication commits every write it made (files, rows, effects), then finishes the request failed with
   * this error instead of committed (forget_fact on an already-expired fact: its withdrawal is recorded, the answer is a refusal).
   */
  failure?: { code: string; message: string };
  /**
   * GST-5715 (Loop 3 #5): runs inside the publication transaction right after this request's claim lock is verified
   * and BEFORE `lockPageKeys`, preserving lock order (`persistence_requests` before `page_keys`).
   */
  prePageLockValidate?(tx: BrainEngine): Promise<void>;
  validate?(tx: BrainEngine): Promise<void>;
  /**
   * #6712 PR 4b: runs in the publication transaction right after its effects are queued, so it sees the request's own
   * Git effect (a writeback import's folded pass stamp, sync-pass-fold.ts); it may add to the outcome. Absent for every other write.
   */
  afterEffects?(tx: BrainEngine, outcome: Record<string, unknown>): Promise<void>;
  /** #5575: the tier and origin of the rows apply writes; absent: the request's channel tier (trust/channel.ts). */
  trust?: WriteTrust;
  /**
   * Wave B: runs once the publication committed and its recovery record is cleared (a segmented page's
   * deferred projection and segment GC). Best effort: the projection queue and GC converge after a failure.
   */
  afterCommit?(engine: BrainEngine): Promise<void>;
  /** #7122: the truth bytes an append_page added; a remote append's `links` effect reads only these. Absent for every other write. */
  mentionRange?: AppendedRange;
}
/**
 * A page file target; `publishMode` (Google pages) is the exact mode it publishes with, and its created directories get 0700.
 * `commit` (trusted local preparers only) rides the Git effect into the commit message.
 */
export type PageMutationFile = MutationFile & { publishMode?: number; commit?: GitCommitNote; expectedHeadPin?: GitHeadPin };
/**
 * GBRA-190 G4 (D2): another page a page publication writes in the same transaction, under the same recovery record and
 * in the same Git commit as the request's own page (a withdrawal's other pages, or the memory/unattributed row a
 * remember links). Its key is locked with the request's, its revision and identity are checked under that lock, its
 * file (when the source has one) is published with the request's, and `validate` and `apply` run in the publication
 * transaction after the request's own. A request without companions publishes exactly as before.
 */
export interface CompanionPage {
  slug: string;
  pageId: number | null;
  observedRevision: string | null;
  lockOnly?: boolean;
  file?: PageMutationFile;
  validate?(tx: BrainEngine): Promise<void>;
  apply(tx: BrainEngine, preimage: PageSnapshot | null): Promise<unknown>;
}
export type PreparedMutation = PreparedMutationBase & (
  | { target?: 'page'; file?: PageMutationFile; files?: never; companions?: readonly CompanionPage[] }
  | { target: 'skill_bundle'; file?: never; files: MutationFile[]; gitCommit?: GitCommitNote & { headPins?: Record<string, GitHeadPin> }; validate(tx: BrainEngine): Promise<void> }
);
export interface PublicationHooks {
  boundary?(name: 'prepared' | 'before_publication' | 'after_publication' | 'before_commit' | 'after_commit', request: WriteRequest): Promise<void>;
  /** Must be synchronous: the staged file is flushed/closed but not renamed. */
  stagingFlushed?(request: WriteRequest): void;
  fileBoundary?(name: 'before_file' | 'staging_flushed' | 'file_replaced' | 'directory_flushed' | 'after_file'
    | 'before_restore' | 'restoration_staging_flushed' | 'restoration_file_replaced' | 'restoration_directory_flushed' | 'after_restore', request: WriteRequest, index: number): void;
  /**
   * #7106: a committed write that created its page and whose outcome says the projection is built after commit
   * (`projection: 'pending'`): the caller settles its waiter with `done` now and runs `afterCommit` (that build, which
   * never rejects) itself, so the reply and the source's next write do not wait for it. Every other write, and every
   * write without this hook, awaits afterCommit before the publication returns.
   */
  projectionPending?(done: WriteRequest, afterCommit: () => Promise<void>): void;
  /** #6841: a write whose file changed is given back only once the file is quiet, a committed change included (claimed-sync.ts). */
  waitForQuiet?: boolean;
  /** #295631: the user's Git hook already refused this very write in its group of one; it is not asked twice about one save. */
  hookRefusal?: OperationError;
}
/** SHA-256 of the file at `path` read in pieces (large-file.ts), null when absent. */
const fileHash = hashFile;
const ownerStatusFix = (sourceId?: string): Action => readFix(sourceId
  ? `Shows source ${sourceId}'s canonical owner with its pending, failed and recovering write requests, read-only.`
  : 'Shows every source\'s canonical owner with its pending, failed and recovering write requests, read-only.',
  { argv: ['gbrain', 'sources', 'writer', 'status', ...(sourceId ? ['--source', sourceId] : []), '--json'] });
const requestFix = (row: WriteRequest): Action => row.principal_kind === 'local_cli'
  ? readFix(`Reads request ${row.request_id}'s durable receipt: its state and recorded error, read-only.`, { argv: ['gbrain', 'write-request', '--', row.request_id] })
  : ownerStatusFix(row.source_id);
const confinementCheck = 'Inspect the canonical owner before resubmitting anything; how to repair the checkout is the user\'s decision.';
function localEditRefusal(message: string, row: WriteRequest, skill: boolean, when: string, target?: { root: string; path: string; pageId: number | null; expectedRevision: string | null }): OperationError {
  const review = skill ? `review the edited files of ${row.slug}` : `preview the difference with gbrain sources reconcile ${row.source_id} ${row.slug} --preview on the brain host and apply the resolved preview`;
  const err = opError('source_changed', message,
    `A canonical file of ${row.slug} in source ${row.source_id} was edited outside gbrain ${when}, so it was not overwritten. Inspect request ${row.request_id} first; once it is final, ${review}, then submit the write again with a new request_id.`,
    { fix: requestFix(row) });
  return !skill && target ? Object.assign(err, { postPrepareDrift: target }) : err;
}
function unexpectedRecoveryBytes(message: string, row: WriteRequest, when: string): OperationError {
  return opError('unexpected_file_bytes', message,
    `A canonical file of request ${row.request_id} in source ${row.source_id} ${when} matches neither its prior nor its published bytes, so recovery left it untouched and the worktree stays blocked. Inspect the owner and ask the user which version to keep; do not delete the file to unblock it.`,
    { fix: ownerStatusFix(row.source_id) });
}
/** Creates the file's parent directories, confined to its source root. */
/** The checkout moved after the files were prepared (checkout-copy.ts followed it): the write is prepared again for the new place. */
export function preparedElsewhere(files: ReadonlyArray<{ root: string }>, binding: Pick<WorktreeBinding, 'local_path'>): boolean {
  return files.some(file => !isWriteTargetContained(file.root, binding.local_path!));
}
function prepareParent(file: Pick<PageMutationFile, 'path' | 'root' | 'publishMode'>): void {
  if (!isWriteTargetContained(file.path, file.root)) throw opError('storage_error', 'Canonical file target escapes its source root.',
    `The file path resolves outside its source's canonical root (a symlinked directory or a moved checkout), so the file was not written. ${confinementCheck}`,
    { fix: ownerStatusFix() });
  if (file.publishMode === undefined) mkdirSync(dirname(file.path), { recursive: true });
  else mkdirPrivate(dirname(file.path), file.root);
  if (!isWriteTargetContained(file.path, file.root)) throw opError('storage_error', 'Canonical parent path changed during publication.',
    `A directory on the file's path was replaced (for example by a symlink) while gbrain created it, so the file was not written. ${confinementCheck}`,
    { fix: ownerStatusFix() });
}
/** `expected` is the hash of what the caller last saw at the path: anything else there was written meanwhile and is kept (replace-file.ts). */
function publishFile(file: PageMutationFile, expected: string | null, stagingPath?: string, afterStagingFlush?: () => void, mode?: number | null): void {
  prepareParent(file);
  const openMode = mode ?? file.publishMode;
  // #13398: a file that already holds these bytes is not replaced, so its inode, times and links stay its owner's.
  if (openMode === undefined && file.content !== null && !isStreamedContent(file.content) && fileHash(file.path) === fileContentHash(file.content)) return;
  if (file.content === null) {
    replaceFile(file.path, null, expected);
  } else if (isStreamedContent(file.content)) publishStagedContent(file.path, file.content, expected, stagingPath, afterStagingFlush);
  else writePageFile(file.path, file.content, expected, { durable: true, stagingPath, ...(openMode === undefined ? {} : { mode: openMode }), afterStagingFlush });
  flushDirectory(dirname(file.path));
}
/**
 * The rename half of a streamed content's publication: `stageLargeFiles` wrote and verified its staging file before
 * the publication transaction; here it must still be that regular file of the measured length.
 */
function publishStagedContent(path: string, content: StreamedFileContent, expected: string | null, stagingPath: string | undefined, afterStagingFlush?: () => void): void {
  assertManagedFilesystemWrite(path);
  if (!stagingPath) throw opError('storage_error', 'A streamed canonical file has no reserved staging file.',
    'The publication recorded no staging file for its streamed content, so nothing was written. Inspect the owner and report it to the user; do not resubmit it unchanged.', { fix: ownerStatusFix() });
  validateAtomicStagingPath(path, stagingPath);
  const staged = lstatSync(stagingPath);
  if (!staged.isFile() || staged.nlink !== 1 || staged.size !== content.bytes) throw opError('unexpected_staging_bytes', 'The staged canonical file changed before publication.',
    'A recovery staging file changed outside gbrain. Inspect the pending recovery in writer status and tell the user; never delete or edit staging files by hand.', { fix: ownerStatusFix() });
  afterStagingFlush?.();
  replaceFile(path, stagingPath, expected, fileContentHash(content));
}
/**
 * A before stage and streamed content (large-file.ts): once the recovery record naming the stages is durable and
 * before the publication transaction, the prior file is copied to its before stage and a streamed content is written
 * into its publication stage. A prior file that changed since its digest was recorded refuses as a local edit.
 */
async function stageLargeFiles(engine: BrainEngine, row: WriteRequest, file: PageMutationFile, record: FileRecoveryRecord): Promise<void> {
  const before = record.staging?.before, publication = record.staging?.publication;
  if (!before && !isStreamedContent(file.content)) return;
  await withFilesystemPublication([file.root], async () => {
    if (before && !await stageBeforeCopy(file.path, before, record.mode,
      phase => faultPoint(`large_file:${phase}`, { requestId: row.request_id, sourceId: row.source_id, operation: row.operation }))) throw localEditRefusal('The canonical file changed after preparation.', row, false, 'while its prior bytes were being staged');
    if (isStreamedContent(file.content)) {
      prepareParent(file);
      await stageStreamedContent(engine, file.path, file.content, publication!, record.mode);
    }
  });
}
// Effect recovery uses the same confined durable publication primitive, under
// its own recovery record and native root capability.
export { fileHash as persistenceFileHash, publishFile as publishPersistenceFile };
/** GST-1601: the closed cause of a source_changed refusal (verb-errors.ts writeFailureDiagnostic), absent when its message names none. */
function sourceChangedDetail(message: string): SourceChangedDetail | undefined {
  const { reason } = writeFailureDiagnostic('source_changed', message);
  return (SOURCE_CHANGED_ORIGINS as readonly string[]).includes(reason) ? { origin: reason as SourceChangedOrigin } : undefined;
}
function sharedFileAudienceDetail(error: OperationError): { origin: SharedFileAudienceReason } | undefined {
  const origin = error.code === 'local_conflict' ? sharedFileAudienceReason({ origin: error.reason }) : undefined;
  return origin ? { origin } : undefined;
}
function requestError(error: unknown): PublicationFailure {
  if (error instanceof OperationError) {
    // #6188: a typed fence refusal keeps its location in the bounded detail, which outlives receipt compaction.
    const detail = fenceFailureDetail(error) ?? withdrawalFailureDetail(error) ?? (error.syncRefusal as PublicationFailure['detail'] | undefined)
      ?? (error.detail === CANONICAL_FILE_MISSING || error.detail === GRANDFATHER_RETIRED ? { origin: error.detail } : undefined)
      ?? ((CHECKOUT_REFUSAL_ORIGINS as readonly unknown[]).includes(error.detail) ? { origin: error.detail as CheckoutRefusalOrigin } : undefined)
      // #6693: a refusal on a page whose file awaits import or is held by sync; the replay after import selects on it.
      ?? (error.code === 'source_changed' && (error.reason === PENDING_IMPORT || error.reason === SYNC_HELD) ? { origin: error.reason } : undefined)
      ?? (error.code === 'source_changed' && error.reason === 'uncommitted_local_edit' ? { origin: 'uncommitted_local_edit' as const, reason: 'uncommitted_local_edit' as const } : undefined)
      ?? stagingFailureDetail(error)
      ?? (error.code === 'source_changed' ? sourceChangedDetail(error.message) : undefined)
      // A shared-file audience refusal keeps its closed reason, so the stored response names the same cause.
      ?? sharedFileAudienceDetail(error)
      ?? trustLoweringFailureDetail(error, trustLoweringTiersOf(error))
      ?? timelineOmissionFailureDetail(error)
      ?? largePageFailureDetail(error)
      ?? (editFailureDetail(error) as PublicationFailure['detail'] | undefined);
    return { code: error.code, message: error.message, ...(detail ? { detail } : {}) };
  }
  const refusal = databaseRefusal(error);
  if (refusal) return refusal;
  const code = (error as { code?: string })?.code;
  if (code === 'revision_conflict' || code === 'revision_required') {
    return { code, message: error instanceof Error && error.message ? error.message : 'The page changed after the supplied revision was read.' };
  }
  // #5216: the row still awaits its revision backfill; the error names the resume command.
  if (code === 'revision_backfill_pending' && error instanceof Error) return { code, message: error.message };
  return ownerExceptionFailure(error);
}
function conflictCode(code: string): boolean { return ['revision_required','revision_conflict','revision_backfill_pending','source_changed','page_identity_changed',SYNC_CURSOR_REPLACED,SYNC_PASS_SUPERSEDED].includes(code); }
/** The terminal state of an unpublished failure: `admission_paused` (#6712 PR 4b, a destructive write `sync.admission` paused at publication) is `cancelled`. */
function failureState(code: string): 'conflict' | 'failed' | 'cancelled' { return code === 'admission_paused' ? 'cancelled' : conflictCode(code) ? 'conflict' : 'failed'; }
/**
 * Flip lane C: the shared-read failures (`sharedReadFailure`) already charged. A group's memoized read the database cancelled
 * ran once, for the whole group, and every member waiting on it gets the same failure: it is charged once, to the first
 * member that settles with it (in group order, the member that would have sent it alone), and the other members are
 * released uncounted. A read cancelled on every pass so still reaches the limit, one member at a time, never unbounded.
 */
const chargedSharedReads = new WeakSet<object>();
/**
 * Large-pages hardening (b)/(c): the terminal failure once a write's transient interruptions (transient-retry.ts) pass
 * persistence.max_transient_retries: `attempts` interruptions, `limit` retries. The detail keeps the shipped
 * `origin`/`sqlstate`/`attempts`/`limit` fields and adds the cause and the key the limit came from.
 */
function writeInterruptedFailure(row: WriteRequest, interruption: TransientInterruption, attempts: number, limit: number): PublicationFailure {
  const fix = preparationKind(row) === 'sync'
    ? `The file is held and the rest of the source syncs; reduce the load, then gbrain sources retry-held ${row.source_id} and the same gbrain sync with the same options.`
    : 'Submit the write again with a new request_id once the database is less loaded.';
  const what = interruption.cause === 'publication_ceiling'
    ? `Publication of this write ran past persistence.publication_ceiling_ms and was cancelled ${attempts} time(s)${interruption.sqlstate ? ` (SQLSTATE ${interruption.sqlstate})` : ''}`
    : interruption.cause === 'stale_plan'
      ? `This write's statements ran on a plan cached before a schema change ${attempts} time(s) (SQLSTATE 0A000)`
      : `The database ended this write's statements ${attempts} time(s) (SQLSTATE ${interruption.sqlstate}, a statement timeout or cancel)`;
  return { code: 'write_interrupted',
    message: `${what}; it was retried with backoff ${limit} time(s), the limit of ${TRANSIENT_RETRIES_KEY} (${limit}), and is not prepared again. `
      + `Run gbrain sources writer status --source ${row.source_id} --json to see the load on the owner. ${fix}`,
    detail: { origin: 'database_interruption', cause: interruption.cause, sqlstate: interruption.sqlstate, attempts, limit, limit_key: TRANSIENT_RETRIES_KEY } as unknown as PublicationFailureDetail };
}
const TRANSIENT_RETRIES_KEY = PREPARATION_BUDGET_KEYS.transientRetries;
/**
 * The transient interruption `error` reports (transient-retry.ts) and the retries it is charged against,
 * persistence.max_transient_retries. Null when the failure is not one, the `preparation_deadlines` switch is off
 * (nothing is counted and no backoff applies, as before), or the database cannot be read (released uncounted).
 */
async function interruptionCharge(engine: BrainEngine, error: unknown, interruption = transientInterruption(error)): Promise<{ interruption: TransientInterruption; limit: number } | null> {
  if (!interruption) return null;
  if (isSharedReadFailure(error)) {
    if (chargedSharedReads.has(error as object)) return null;
    chargedSharedReads.add(error as object);
  }
  try {
    const { switches, preparation } = await readWriteSwitchSnapshot(engine);
    return switches.preparation_deadlines ? { interruption, limit: preparation.transientRetries } : null;
  } catch { return null; }
}
/**
 * Flip lane C: the recovery route's charge: `failure` is the terminal `write_interrupted` once the count passes the
 * limit, else null (the restored request goes back to the queue with the backoff the charge scheduled). It runs in its
 * own statement before `markRecovering`: the request already holds its recovery record, which the expired-owner sweep
 * never takes, so a crash in between leaves the one charge for the owner's recovery to finish. Null when not charged.
 */
export async function chargedInterruption(engine: BrainEngine, row: WriteRequest, error: unknown): Promise<{ failure: PublicationFailure | null } | null> {
  const charge = await interruptionCharge(engine, error);
  if (!charge) return null;
  try {
    const attempts = await chargeTransientInterruption(engine, row);
    return { failure: attempts > charge.limit ? writeInterruptedFailure(row, charge.interruption, attempts, charge.limit) : null };
  } catch { return null; }
}
/**
 * #6278: the reasons a consumer aborts a preparation with. An error that is
 * that abort (the reason itself, an AbortError, or the Postgres cancel the
 * signal sent, 57014) is a release under that reason, never a terminal
 * `storage_error` or an uncounted `database_contention`; classify it before
 * `finishUnpublishedFailure`. Null when the error is the preparer's own.
 */
export type PreparationAbortReason = 'preparation_deadline' | 'consumer_stopping' | 'claim_lost' | 'group_member_waiting';
const ABORT_REASONS: ReadonlySet<string> = new Set<PreparationAbortReason>(['preparation_deadline', 'consumer_stopping', 'claim_lost', 'group_member_waiting']);
export function preparationAbortReason(error: unknown, signal?: AbortSignal): PreparationAbortReason | null {
  const reason = signal?.aborted ? (signal.reason as { code?: unknown } | null)?.code : undefined;
  const own = typeof reason === 'string' && ABORT_REASONS.has(reason) ? reason as PreparationAbortReason : null;
  const e = error as { name?: unknown; code?: unknown; message?: unknown } | null;
  if (e && typeof e === 'object' && typeof e.code === 'string' && ABORT_REASONS.has(e.code)) return e.code as PreparationAbortReason;
  if (!own) return null;
  if (error === signal!.reason || e?.name === 'AbortError') return own;
  if (e?.code === '57014' && typeof e.message === 'string' && /canceling statement due to user request/.test(e.message)) return own;
  // #6278: the engine discards a reserved connection whose cancel a pooler never completed; after our abort that end is ours.
  if (e?.code === 'CONNECTION_DESTROYED' || e?.code === 'CONNECTION_CLOSED') return own;
  return null;
}

/** #6278: the owner-only detail of a `preparation_stalled` receipt: the last recorded step and the count that reached the limit. */
export interface PreparationStallDetail extends Pick<PublicationFailureDetail, 'stage' | 'attempt'> {
  origin: 'preparation_stall'; step: string | null; waiting_on: WaitingOn; attempts: number; limit: number;
}
export interface PreparationStallInfo { step: string | null; waiting_on: WaitingOn; attempts: number; limit: number }
export function preparationStalledFailure(row: WriteRequest, info: PreparationStallInfo): PublicationFailure {
  const kind = preparationKind(row);
  const where = info.step ? `, last at step ${info.step} (waiting on ${info.waiting_on})` : '';
  const fix = kind === 'sync'
    ? `Run gbrain sources writer status --source ${row.source_id} --json, then gbrain sources retry-held ${row.source_id}, then the same gbrain sync with the same options.`
    : `Run gbrain sources writer status --source ${row.source_id} --json, fix or report what the step was waiting on, then submit the write again with a new request_id.`;
  return { code: 'preparation_stalled',
    message: `Preparation of this write was cut off ${info.attempts} time(s) at its deadline${where}, the limit of persistence.max_preparation_attempts (${info.limit}); it is not claimed again. ${fix}`,
    detail: { origin: 'preparation_stall', step: info.step, waiting_on: info.waiting_on, attempts: info.attempts, limit: info.limit } as unknown as PublicationFailureDetail };
}
/**
 * #6278: finishes a claimed request `failed`/`preparation_stalled`: at claim
 * when its counter is already at the limit, or at the release that would
 * bring it there (`charge`, which counts that attempt first). Token-fenced
 * like every completion.
 */
export async function finishPreparationStalled(engine: BrainEngine, row: WriteRequest, info: Omit<PreparationStallInfo, 'attempts'>, charge: boolean): Promise<WriteRequest> {
  const attempts = charge ? await chargePreparationAttempt(engine, row) : row.preparation_attempts ?? info.limit;
  const failure = withAttempt(preparationStalledFailure(row, { ...info, attempts }), 'preparation', engine);
  return engine.transaction(tx => completeWrite(tx, row, 'failed', {}, failure));
}

/**
 * Flip lane C: releases a held claim whose work a transient interruption ended, charged in the transaction that releases
 * or finishes it. A crash before it commits leaves the claim uncharged (the expired-owner sweep charges a preparing claim
 * once), after it the charged outcome; never both. The release carries the backoff the charge scheduled
 * (`next_attempt_at`), so no claim waits it out; past the limit the claim ends `failed`/`write_interrupted`. Null when
 * nothing was charged (not an interruption, the switch off, or the database refused). `interruption` is the
 * classification when the caller made it inside the cancelled publication (a lane group's release runs after it).
 */
export async function releaseChargedInterruption(engine: BrainEngine, row: WriteRequest, error: unknown, stage: PublicationStage,
  reason = 'database_contention', interruption = transientInterruption(error)): Promise<WriteRequest | null> {
  const charge = await interruptionCharge(engine, error, interruption);
  if (!charge) return null;
  const done = await engine.transaction(async tx => {
    const attempts = await chargeTransientInterruption(tx, row);
    if (attempts > charge.limit) return completeWrite(tx, row, 'failed', {}, withAttempt(writeInterruptedFailure(row, charge.interruption, attempts, charge.limit), stage, tx));
    await releaseUnpublishedClaim(tx, row, reason);
    return null;
  }).then(outcome => ({ outcome }), () => null);
  if (!done) return null;
  await faultPoint('persistence:interruption_charged', { requestId: row.request_id, writeId: row.id, sourceId: row.source_id, operation: row.operation, ...chargedInterruptionDetail(charge.interruption, error) });
  return done.outcome ?? (await getWriteRequestById(engine, row.id))!;
}

export async function finishUnpublishedFailure(engine: BrainEngine, row: WriteRequest, error: unknown,
  stage: PublicationStage = 'publication', clock?: ClaimPhaseClock): Promise<WriteRequest> {
  const charged = await releaseChargedInterruption(engine, row, error, stage);
  if (charged) return charged;
  const refused = await refusedByRefresh(engine, row, error);
  if (refused) return refused;
  // GST-6170: route post-prepare file-change refusals through the single shared Layer 1 classifier outside the worktree lock.
  const postPrepare = await classifyPostPrepareDrift(engine, row, error, clock);
  if (postPrepare && 'reprepare' in postPrepare) {
    const released = await stampIntentAndReleaseClaim(engine, row, { post_prepare_reprepared: true }, 'frontmatter_drift_repreparing');
    return 'released' in released ? released.released : released.claimLost;
  }
  const effectiveError = postPrepare && 'error' in postPrepare ? postPrepare.error : error;
  // GST-5715: with persistence.fast_import_ahead on, a clean committed HEAD change on a single page imports inline first.
  const fastImport = await tryFastImportHead(engine, row, effectiveError, clock);
  if (fastImport && 'released' in fastImport) return fastImport.released;
  if (fastImport && 'claimLost' in fastImport) return fastImport.claimLost;
  // GST-1601: with persistence.adopt_local_edits on for the source, a one-sided local edit is adopted and the write prepared again.
  const adoption = await adoptLocalEdit(engine, row, effectiveError, clock);
  if (adoption && 'released' in adoption) return adoption.released;
  if (adoption && 'claimLost' in adoption) return adoption.claimLost;
  // GST-5715: consumer fallback probe when a write admitted on a non-owner host hits a transient uncommitted edit.
  const probed = await probeUncommittedAtConsumer(engine, row, effectiveError, clock);
  if (probed && 'released' in probed) return probed.released;
  if (probed && 'claimLost' in probed) return probed.claimLost;
  const failure = withAttempt(requestError(adoption?.error ?? effectiveError), stage, engine);
  // GST-1582: with the refresh barrier on, a write refused because its file awaits an import waits for that import instead.
  const held = failure.code === 'source_changed' ? await holdForImport(engine, row, effectiveError) : null;
  if (held) return held;
  if (mayReprepare(row, failure) || transientDatabaseFailure(effectiveError)) {
    await releaseUnpublishedClaim(engine, row, transientDatabaseFailure(effectiveError) ? 'database_contention' : 'revision_changed_repreparing');
    return (await getWriteRequestById(engine, row.id))!;
  }
  await hideDerivedOfErased(engine, row, failure.code);
  const done = await engine.transaction(async tx => {
    await settleOrderedRequest(tx, row, failure.code);
    return completeWrite(tx, row, failureState(failure.code), {}, failure);
  });
  if (row.operation === 'delete_page') await settleOwedFiles(engine);
  return done;
}

/**
 * #5984: the page after apply, for the receipt revision and effects: apply's own
 * read when it kept one and nothing reclassified the page since, else a fresh read.
 */
export async function publicationPostimage(tx: BrainEngine, row: WriteRequest, prepared: PreparedMutation): Promise<PageSnapshot | null> {
  const reclassified = row.authority.databaseOnlyReason === 'unbound_source' || prepared.databaseOnlyReason === 'mirror_read_only';
  if (prepared.postimage !== undefined && !reclassified) return prepared.postimage;
  return tx.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
}

/**
 * Runs after every publication's apply. When it brought back the deleted page at `slug` (`prior` is the locked snapshot
 * from before), the redirect a rename or merge left under the slug is retired, so deleting the page again cannot send a
 * link written to it to another page, and its relationships, hidden while it was deleted, are derived again. A new page
 * needs neither: its row is newer than the redirect, which disables it.
 */
export async function settlePublishedSlug(tx: BrainEngine, sourceId: string, slug: string, prior: PageSnapshot | null): Promise<void> {
  if (prior?.page.deleted_at == null) return;
  const live = await retireAliasUnderLivePage(tx, sourceId, slug);
  if (live !== null) await refreshRelationshipsForPages(tx, [live]);
}

/** The receipt fields every committed publication carries: revision, persistence mode and write-through. */
export function decoratePublicationOutcome(row: WriteRequest, prepared: PreparedMutation, outcome: Record<string, unknown>,
  final: { revision: string } | null, fileCount: number, skill: boolean): void {
  if (final) {
    outcome.revision = final.revision;
    if (row.operation === 'remember' && (row.intent as { fence?: unknown } | null)?.fence === true && !prepared.noop) {
      outcome.page_revision = final.revision;
    }
  }
  if (row.operation === FAST_IMPORT_OPERATION) {
    const headCommit = typeof (row.intent as { headCommit?: unknown } | null)?.headCommit === 'string'
      ? (row.intent as { headCommit: string }).headCommit : undefined;
    outcome.persistence = { mode: 'filesystem', file_written: false, git_state: 'committed', ...(headCommit ? { git_commit: headCommit } : {}) };
    outcome.write_through = { written: false, skipped: FAST_IMPORT_OPERATION };
    return;
  }
  const targetWritten = !skill && row.operation === 'remember' ? Boolean(prepared.file) : fileCount > 0;
  outcome.persistence = { mode: fileCount ? 'filesystem' : 'database', ...(fileCount ? { file_written: !prepared.noop } : {}), ...(skill ? { git_state: 'not_requested' } : {}) };
  outcome.write_through = targetWritten ? { written: !prepared.noop, ...(row.authority.heldFor ? { held_for: row.authority.heldFor } : {}) }
    : { written: false, skipped: prepared.databaseOnlyReason ?? row.authority.databaseOnlyReason ?? (row.authority.heldFor ? 'db_only' : 'no_repo_configured'),
      ...(row.authority.heldFor ? { held_for: row.authority.heldFor } : {}) };
  if (prepared.databaseOnlyReason === 'mirror_read_only') outcome.storage = 'database_only';
  if ((row.operation === 'put_page' || row.operation === 'edit_page' || row.operation === 'append_page') && row.authority.remote && (row.authority.databaseOnlyReason === 'no_repo_configured' || row.authority.databaseOnlyReason === 'relative_root')) outcome.write_through = withNoRepoWriteThroughWarning(outcome.write_through as { written: boolean; skipped?: string }, row.source_id, row.operation);
  if ((outcome.write_through as { skipped?: string }).skipped === 'unbound_source') {
    outcome.write_through = { ...outcome.write_through as object, warning: unboundWriteWarning(row.operation, row.source_id, row.authority.databaseOnlyReason === 'unbound_source') };
  }
  if (prepared.databaseOnlyWarning) outcome.write_through = { ...outcome.write_through as object, warning: prepared.databaseOnlyWarning };
}

/**
 * prepare outside locks → durable recovery → file → DB+receipt commit.
 * The root lock spans all file effects; the DB guards span authorization and
 * publication. A rejected/ambiguous commit is recovered before releasing FIFO.
 */
/**
 * The recovery record of one page file publication (its before bytes, hashes,
 * mode and reserved staging names) and the recovery bytes it reserves. Read
 * while holding the worktree's native lock, before any file is touched.
 */
export function pageRecoveryRecord(row: WriteRequest, file: PageMutationFile, binding: WorktreeBinding): { record: FileRecoveryRecord; bytes: number } {
  const large = largeRecoveryRecord(row, file, binding);
  if (large) return large;
  const before = existsSync(file.path) ? readFileSync(file.path) : null;
  const record: FileRecoveryRecord = {
    version: 1, path: file.path, root: file.root,
    before: before?.toString('base64') ?? null, beforeHash: before ? sha256(before) : null,
    afterHash: file.content === null ? null : fileContentHash(file.content),
    mode: before ? statSync(file.path).mode & 0o7777 : null,
    ownerEpoch: String(binding.owner_epoch), attempt: row.execution_token!,
    staging: {
      ...(file.content === null ? {} : { publication: publicationStage(file.path, file.content) }),
      ...(before === null ? {} : { restoration: recoveryStagingFile(file.path, before) }),
    },
  };
  const nextBytes = file.content === null ? 0 : fileContentBytes(file.content);
  const beforeBytes = before?.byteLength ?? 0;
  return { record, bytes: Math.max(beforeBytes * 3 + nextBytes * 2, Buffer.byteLength(JSON.stringify(record)) + beforeBytes + nextBytes) + 4096 };
}

function publicationStage(path: string, content: string | Uint8Array | StreamedFileContent): RecoveryStagingFile {
  return isStreamedContent(content) ? { path: atomicStagingPath(path), hash: content.hash, bytes: content.bytes } : recoveryStagingFile(path, content);
}
/**
 * A prior file over the single-string ceiling is hashed in pieces and named as the before stage (path, SHA-256,
 * length) its copy is written to, never embedded (model.ts). The reservation counts the copy and the publication stage
 * on disk plus the record. Null for a smaller or absent prior file (its bytes are embedded).
 */
function largeRecoveryRecord(row: WriteRequest, file: PageMutationFile, binding: WorktreeBinding): { record: FileRecoveryRecord; bytes: number } | null {
  if (!existsSync(file.path) || statSync(file.path).size <= LARGE_FILE_MIN_BYTES) return null;
  const fd = openSync(file.path, 'r');
  let prior: { hash: string; bytes: number; mode: number };
  try { prior = { ...hashDescriptor(fd), mode: fstatSync(fd).mode & 0o7777 }; } finally { closeSync(fd); }
  const record: FileRecoveryRecord = {
    version: 1, path: file.path, root: file.root, before: null, beforeHash: prior.hash,
    afterHash: file.content === null ? null : fileContentHash(file.content), mode: prior.mode,
    ownerEpoch: String(binding.owner_epoch), attempt: row.execution_token!,
    staging: {
      ...(file.content === null ? {} : { publication: publicationStage(file.path, file.content) }),
      before: { path: beforeStagePath(file.path), hash: prior.hash, bytes: prior.bytes },
    },
  };
  const nextBytes = file.content === null ? 0 : fileContentBytes(file.content);
  return { record, bytes: Buffer.byteLength(JSON.stringify(record)) + prior.bytes + nextBytes + 4096 };
}

async function attachSkillBundleHeadPins(
  engine: BrainEngine,
  prepared: PreparedMutation,
  files: readonly MutationFile[],
  binding: WorktreeBinding,
  row: WriteRequest,
): Promise<void> {
  if (prepared.target !== 'skill_bundle' || !prepared.gitCommit || !binding.local_path || !files.length) return;
  if (row.worktree_id) await assertSkillBundleGitConsumers(engine, row.worktree_id, row.source_id);
  const relPaths = files.map(file => relative(binding.local_path!, file.path).split(sep).join('/'));
  const headPins = await captureGitHeadPins(binding.local_path, relPaths);
  if (!headPins) {
    throw opError('source_changed', 'Could not verify Git HEAD baseline before skill publication.',
      `Git HEAD for source ${row.source_id} could not be read before publishing ${row.slug}, so no skill file was written. Inspect git status on the brain host, then retry with a new request_id.`,
      { fix: ownerStatusFix(row.source_id) });
  }
  prepared.gitCommit = { ...prepared.gitCommit, headPins };
}

async function loadCompanionSnapshots(tx: BrainEngine, row: WriteRequest, companions: readonly CompanionPage[], noop: boolean): Promise<Map<string, PageSnapshot | null>> {
  const snapshots = new Map<string, PageSnapshot | null>();
  for (const companion of companions) {
    const current = await tx.readPageSnapshot(companion.slug, { sourceId: row.source_id, includeDeleted: true });
    if ((current?.page.id ?? null) !== companion.pageId) throw pageIdentityError(current != null || companion.pageId === null, 'A page this write also changes was deleted or recreated.');
    if ((current?.revision ?? null) !== companion.observedRevision) throw new OperationError('revision_conflict', 'A page this write also changes changed during preparation.', 'Read its current revision and submit the updated intent with a new request_id.');
    if (!companion.lockOnly) {
      await assertUnboundPublication(tx, row, current?.page.source_path);
      if (!noop && current && !current.page.deleted_at) await assertFileBackedRetirementWorktree(tx, row, companion.slug, current.page.source_path);
    }
    snapshots.set(companion.slug, current);
  }
  return snapshots;
}

export async function publishMutation(engine: BrainEngine, row: WriteRequest, prepared: PreparedMutation,
  hostId = hostIdFor(engine), callerHooks: PublicationHooks = {}, clock?: ClaimPhaseClock): Promise<WriteRequest> {
  const hooks = withFaultPoints(callerHooks);
  let lock: NativeLockHandle | null = null;
  let releaseCapacity: (() => void) | null = null;
  let binding: WorktreeBinding | null = null;
  let recovery: RecoveryRecord | null = null;
  let published = false;
  let transactionBodyCompleted = false;
  let afterCommitDue: WriteRequest | null = null;
  let createdPage = false;
  const skill = prepared.target === 'skill_bundle';
  const companions = prepared.target === 'skill_bundle' ? [] : prepared.companions ?? [];
  // GBRA-190 G4 (D2): the request's own page file first, then each companion's, in one recovery record and one commit.
  const files = skill ? prepared.files ?? [] : [...(prepared.file ? [prepared.file] : []), ...companions.flatMap(companion => companion.file ? [companion.file] : [])];
  const guardKnowledgePages = async (db: BrainEngine) => {
    for (const page of [{ slug: row.slug, file: prepared.file }, ...companions]) await assertKnowledgePublicationAllowed(db, { ...row, slug: page.slug }, page.file);
  };
  const beliefReport = { appended: 0 };
  try {
    assertMutationProtocol(row);
    if ((row.target_kind ?? 'page') !== (prepared.target ?? 'page') || (skill ? !!prepared.file || !files.length : prepared.files !== undefined)
      || companions.some(companion => companion.slug === row.slug) || new Set(companions.map(companion => companion.slug)).size !== companions.length) {
      throw opError('unsupported_mutation_protocol', 'Prepared mutation does not match its accepted target.',
        `Request ${row.request_id} in source ${row.source_id} was prepared for a different target than it was accepted for, so nothing was published. This is an internal mismatch, not a caller error: inspect the request and report it to the user; do not resubmit it unchanged.`,
        { fix: requestFix(row) });
    }
    if (skill) await assertSharedSkillPersistence(engine, row.source_id);
    if (row.worktree_id) {
      binding = await getWorktreeBinding(engine, row.source_id, hostId);
      if (!binding || binding.owner_host_id !== hostId || !binding.local_path) {
        await releaseUnpublishedClaim(engine, row, 'owner_unavailable');
        return (await getWriteRequestById(engine, row.id))!;
      }
      try { lock = await acquireWorktree(binding, 0, undefined, engine, { yieldLanes: true }); }
      catch (error) {
        // #6305: this process cannot open the lock file (sandbox, unwritable lock directory): like a busy lock, publish nothing.
        if (!isLockOpenFailure(error)) throw error;
        noteLockOpenFailure(row.worktree_id, error);
        await releaseUnpublishedClaim(engine, row, 'writer_lock_unavailable');
        return (await getWriteRequestById(engine, row.id))!;
      }
      if (!lock) {
        await releaseUnpublishedClaim(engine, row, 'writer_busy');
        return (await getWriteRequestById(engine, row.id))!;
      }
      // Recheck after native exclusion, before reserving or touching any sink.
      // A terminal receipt may still own unresolved physical cleanup.
      const blocked = await engine.executeRaw(`SELECT 1 FROM persistence_requests
        WHERE worktree_id=$1::uuid AND id<>$2::uuid AND recovery IS NOT NULL
        UNION ALL SELECT 1 FROM persistence_effects WHERE worktree_id=$1::uuid AND recovery IS NOT NULL LIMIT 1`,
      [row.worktree_id, row.id]);
      if (blocked.length || preparedElsewhere(files, binding)) {
        await releaseUnpublishedClaim(engine, row, blocked.length ? 'recovery_required' : 'writer_busy');
        return (await getWriteRequestById(engine, row.id))!;
      }
    }
    // PR B: a write deferred behind a refresh publishes only when its credential still holds and the refresh changed none of its files.
    const deferredRefusal = await deferredReplayRefusal(engine, row, files);
    if (deferredRefusal) return await engine.transaction(tx => completeWrite(tx, row, deferredRefusal.state, {}, deferredRefusal.failure));
    releaseCapacity = tryAcquirePublicationCapacity(engine);
    if (!releaseCapacity) {
      await releaseUnpublishedClaim(engine, row, 'writer_pool_capacity');
      return (await getWriteRequestById(engine, row.id))!;
    }
    if (!skill) await guardKnowledgePages(engine);
    if (skill && !prepared.noop) {
      if (!binding || !lock) throw opError('storage_error', 'Skill publication requires a canonical owner.',
        `Shared-skill request ${row.request_id} reached publication without this host holding source ${row.source_id}'s canonical worktree, so no skill file was written. Inspect the owner; the skill publishes only on the host that owns the source.`,
        { fix: ownerStatusFix(row.source_id) });
      await attachSkillBundleHeadPins(engine, prepared, files, binding, row);
      const bundle = prepareBundleRecovery(files, binding, row);
      await prepareRecovery(engine, row, bundle.record, bundle.bytes);
      recovery = bundle.record;
      await hooks.boundary?.('prepared', row);
      await withFilesystemPublication([bundle.record.root], async () => {
        for (let index = 0; index < files.length; index++) {
          stageBundleFile(files[index], bundle.record.files[index]);
          if (files[index].content !== null) {
            hooks.stagingFlushed?.(row);
            hooks.fileBoundary?.('staging_flushed', row, index);
          }
        }
      });
    } else if (files.length && !prepared.noop) {
      if (!binding || !lock || files.some(file => !isWriteTargetContained(file.path, file.root))) throw opError('storage_error', 'Filesystem publication requires a confined canonical owner.',
        `This host does not hold source ${row.source_id}'s canonical worktree, or the file of ${row.slug} resolves outside it, so request ${row.request_id} wrote no file. Inspect the owner; the write publishes only on the host that owns the source.`,
        { fix: ownerStatusFix(row.source_id) });
      const pages = [...(prepared.file ? [{ slug: row.slug, observedRevision: prepared.observedRevision }] : []),
        ...companions.flatMap(companion => companion.file ? [{ slug: companion.slug, observedRevision: companion.observedRevision }] : [])];
      const marker = binding.canonical_git === true ? await doorMarker(binding.local_path!) : undefined;
      const built = files.map((file, index) => {
        const page = pageRecoveryRecord(row, file, binding!);
        if (marker) page.record.door = marker;
        return { ...page, file, page: pages[index]! };
      });
      for (const { record, file, page } of built) {
        // G2: a strict write replayed after its door commit landed finds its own bytes, committed (git-door.ts).
        if (file.expectedBeforeHash === undefined || record.beforeHash === file.expectedBeforeHash || await replayAfterDoorCommit(record)) continue;
        // A coordinated writer (a withdrawal mirror) also advanced the page:
        // reprepare against it. Bytes changed at an unchanged revision are an
        // uncoordinated edit.
        const current = await engine.readPageSnapshot(page.slug, { sourceId: row.source_id, includeDeleted: true });
        if ((current?.revision ?? null) !== page.observedRevision) {
          throw new OperationError('revision_conflict', PAGE_CHANGED_DURING_PREPARATION_MESSAGE, 'Read its current revision and submit the updated intent with a new request_id.');
        }
        throw localEditRefusal('The canonical file changed after preparation.', row, skill, 'after the write was prepared, at an unchanged page revision', !skill && !companions.length && built.length === 1 && page.slug === row.slug ? { root: record.root, path: record.path, pageId: current?.page.id ?? null, expectedRevision: page.observedRevision } : undefined);
      }
      for (const { record, file, page } of built) {
        const pageFile = file as PageMutationFile;
        if (!pageFile.expectedHeadPin || record.beforeHash !== pageFile.expectedBeforeHash) continue;
        const pinCheck = await refreshExpectedHeadPinUnderLock(pageFile);
        if (!pinCheck.ok) {
          throw opError('source_changed', 'Git HEAD moved before publication.',
            `Git HEAD for ${page.slug} in source ${row.source_id} moved after preparation (${pinCheck.reason}), so nothing was written. Inspect git status or run gbrain sources sync ${row.source_id}, then retry with a new request_id.`,
            { detail: 'file_database_drift' });
        }
      }
      if (built.length > 1 && (built.length > PAGES_RECOVERY_MAX_FILES || built.some(({ record }) => record.root !== built[0]!.record.root))) {
        throw opError('storage_error', 'A multi-page publication must stay under one canonical root.',
          `Request ${row.request_id} in source ${row.source_id} writes ${built.length} page files that do not share one canonical root (or more than ${PAGES_RECOVERY_MAX_FILES}), so nothing was written. Inspect the request; if it repeats, run gbrain doctor --json and report it to the user.`,
          { fix: requestFix(row) });
      }
      // One file keeps its version 1 record; several page files share one version 3 record (model.ts PagesRecoveryRecord).
      const record: RecoveryRecord = built.length === 1 ? built[0]!.record
        : { version: 3, target: 'pages', root: built[0]!.record.root, ownerEpoch: String(binding.owner_epoch), attempt: row.execution_token!, files: built.map(entry => entry.record) };
      await prepareRecovery(engine, row, record, built.reduce((sum, entry) => sum + entry.bytes, 0));
      recovery = record;
      for (const entry of built) await stageLargeFiles(engine, row, entry.file, entry.record);
      await hooks.boundary?.('prepared', row);
    }
    const done = await publicationTransaction(engine, async tx => {
      await declarePublication(tx);
      const liveBinding = await guardOwnership(tx, row, hostId);
      if (prepared.sourceExclusive && !prepared.exclusiveSources?.length) await tx.executeRaw('SELECT id FROM sources WHERE id=$1 FOR UPDATE', [row.source_id]);
      if (prepared.exclusiveSources?.length) await lockCoreSources(tx, prepared.sourceExclusive ? [row.source_id, ...prepared.exclusiveSources] : prepared.exclusiveSources);
      if (binding && String(liveBinding?.owner_epoch) !== String(binding.owner_epoch)) throw opError('owner_unavailable', 'Owner epoch changed before publication.',
        `Source ${row.source_id}'s canonical owner changed (a transfer or re-claim) after request ${row.request_id} was prepared, so this host published nothing for it. Inspect the owner and the request before resubmitting; do not claim or transfer the source to push this write through.`,
        { fix: ownerStatusFix(row.source_id) });
      // A page target's visibility is checked below, once its page is locked.
      await authorizeStoredRequest(tx, row, true, { pageVisibility: skill });
      // A file publication stamps `publication_started` on the row lock it takes anyway; the stamp lives and dies
      // with this transaction either way (control.ts reads a rolled-back stamp as "never started").
      const [current] = await tx.executeRaw<WriteRequest>(recovery
        ? 'UPDATE persistence_requests SET publication_started=true WHERE id=$1::uuid RETURNING *'
        : 'SELECT * FROM persistence_requests WHERE id=$1::uuid FOR UPDATE', [row.id]);
      if (!current || current.execution_token !== row.execution_token || current.state !== 'running') throw opError('write_claim_lost', 'Execution claim changed before publication.',
        `Another worker took over request ${row.request_id} (its execution claim expired or was reassigned) before this attempt published, so this attempt wrote nothing and the current holder decides the outcome. Inspect the request rather than resubmitting it.`,
        { fix: requestFix(row) });
      await prepared.prePageLockValidate?.(tx);
      let snapshot: PageSnapshot | null = null;
      let companionSnapshots = new Map<string, PageSnapshot | null>();
      if (skill) await assertSharedSkillPersistence(tx, row.source_id);
      else {
        await guardKnowledgePages(tx);
        await tx.lockPageKeys([{ sourceId: row.source_id, slug: row.slug },...(prepared.additionalPageKeys??[]),
          ...companions.map(companion => ({ sourceId: row.source_id, slug: companion.slug }))]);
        snapshot = await tx.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
        // A rename moves an existing page (its old slug is an additional key): not a new page.
        createdPage = snapshot === null && !prepared.additionalPageKeys?.length;
        await authorizePageVisibility(tx, row.authority, row.slug);
        if ((snapshot?.page.id ?? null) !== row.page_id && !rememberAcceptsPageCreatedSince(row, snapshot)) throw pageIdentityError(snapshot != null || row.page_id === null, 'The accepted page was deleted or recreated.');
        await assertUnboundPublication(tx, row, snapshot?.page.source_path);
        if ((snapshot?.revision ?? null) !== prepared.observedRevision) throw new OperationError('revision_conflict', PAGE_CHANGED_DURING_PREPARATION_MESSAGE, 'Read its current revision and submit the updated intent with a new request_id.');
        companionSnapshots = await loadCompanionSnapshots(tx, row, companions, Boolean(prepared.noop));
      }
      await prepared.validate?.(tx);
      for (const companion of companions) await companion.validate?.(tx);
      // #5409: a file target prepared before the source became a read-only mirror is never published.
      if (!skill && files.length > 0 && await sourceMirrorReadOnly(tx, row.source_id, true)) {
        throw new OperationError('source_changed', 'The source became a read-only mirror after this write was prepared; nothing was written to its checkout.',
          'Retry the write with a new request_id; it is now stored database-only.');
      }
      // G2: a strict publication's page files (one, or every file of a multi-page publication) carry the door marker.
      const doorFiles = recovery && !isBundleRecovery(recovery) ? recoveryFiles(recovery) : [];
      const door = doorFiles[0]?.door ?? null;
      // A write prepared strict rechecks its flag under the source lock; one prepared without it publishes as before (only conversion sets the flag).
      if (door && !await sourceCanonicalGit(tx, row.source_id, true)) throw strictChanged(row.source_id);
      // G7a (git-declared.ts): a strict publication never writes or commits a private page's bytes.
      if (!skill) await assertNoPrivateCommit(tx, row, prepared, snapshot, binding);
      if (recovery) {
        const records = recoveryFiles(recovery);
        for (const record of records) if ((skill ? bundleFileHash(record) : fileHash(record.path)) !== record.beforeHash) {
          throw localEditRefusal('The canonical file changed during preparation.', row, skill, 'while the write was being prepared');
        }
        await hooks.boundary?.('before_publication', row);
        // Mark before the call: a rename followed by an fsync error still needs recovery.
        published = true;
        await withFilesystemPublication([...new Set(files.map(file => file.root))], async () => {
          for (let index = 0; index < files.length; index++) {
            hooks.fileBoundary?.('before_file', row, index);
            const record = records[index];
            if ((skill ? bundleFileHash(record) : fileHash(record.path)) !== record.beforeHash) throw localEditRefusal('The canonical file changed before publication.', row, skill, 'just before publication');
            if (skill) publishStagedBundleFile(record, phase => hooks.fileBoundary?.(phase, row, index));
            else publishFile(files[index], record.beforeHash, record.staging?.publication?.path, () => {
              hooks.stagingFlushed?.(row);
              hooks.fileBoundary?.('staging_flushed', row, index);
              // Again right before the rename: writing and flushing the stage leaves time for someone to save the file.
              if (fileHash(record.path) !== record.beforeHash) throw localEditRefusal('The canonical file changed before publication.', row, skill, 'just before publication');
            });
            hooks.fileBoundary?.('after_file', row, index);
          }
        });
        await hooks.boundary?.('after_publication', row);
      }
      if (!skill) await keepRepublishedFile(tx, row, snapshot, !!prepared.file?.content && !prepared.noop);
      prepared.postimage = undefined;
      // W1 finalization contract (docs/designs/BELIEF_LEDGER.md 5.1): the ledger append is the last canonical write before the receipt.
      const apply = () => timePublicationStep('apply', row.slug, async () => {
        const result = await prepared.apply(tx, snapshot);
        for (const companion of companions) await companion.apply(tx, companionSnapshots.get(companion.slug) ?? null);
        if (!skill) {
          await settlePublishedSlug(tx, row.source_id, row.slug, snapshot);
          for (const { slug } of companions) await settlePublishedSlug(tx, row.source_id, slug, companionSnapshots.get(slug) ?? null);
        }
        return result;
      });
      const beliefKeys = companions.length ? [...(prepared.additionalPageKeys ?? []), ...companions.map(companion => ({ sourceId: row.source_id, slug: companion.slug }))] : prepared.additionalPageKeys;
      const outcome = await withCoordinatedWrite(tx, [row.source_id], skill ? apply
        : () => withBeliefBatch(tx, publicationBeliefOptions(row, beliefKeys, beliefReport), apply), publicationAttribution(row, prepared.trust));
      if (!skill) await classifyUnboundPage(tx, row);
      if (prepared.databaseOnlyReason === 'mirror_read_only') await classifyMirrorPage(tx, row);
      const final = skill ? null : await publicationPostimage(tx, row, prepared);
      // G7a: a strict file-less write must be declared; its class is stamped before the door commit, in this transaction.
      if (!skill) await declareStrictPublication(tx, row, prepared, snapshot, final, binding);
      decoratePublicationOutcome(row, prepared, outcome, final, files.length, skill);
      await recordPublicationFenceTrend(tx, row, outcome);
      // G2: a strict source's file is committed before its row; its Git effect only pushes.
      if (door && hooks.hookRefusal) throw hooks.hookRefusal;
      if (door) Object.assign(outcome.persistence as object, { git_state: 'committed', git_commit: await commitThroughDoor(door.root,
        doorFiles.map((record, index) => {
          const f = files[index] as PageMutationFile | undefined;
          return { path: record.path, planned: record.afterHash, note: f?.commit, ...(f?.expectedHeadPin ? { expectedHeadPin: f.expectedHeadPin } : {}) };
        }), lock ?? undefined,
        paths => Object.assign(outcome.persistence as object, { git_index_restored: paths })) });
      // D2: a multi-page publication's Git and embedding effects walk every page it wrote (effect-targets.ts targets).
      let pageTargets: { slug: string; page_id: number; revision: string }[] | undefined;
      if (companions.length) {
        pageTargets = [];
        for (const slug of [row.slug, ...companions.map(companion => companion.slug)]) {
          const page = slug === row.slug ? final : await tx.readPageSnapshot(slug, { sourceId: row.source_id, includeDeleted: true });
          if (page && !page.page.deleted_at) pageTargets.push({ slug, page_id: Number(page.page.id), revision: page.revision });
        }
        pageTargets.sort((a, b) => a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);
      }
      // Every save waits for these rows, so they are locked once the page, its facts and its file are written (lock order: protocol.ts).
      await lockCounters(tx, ['brain', principalKey(requestPrincipal(row)), ...(row.worktree_id ? [`worktree:${row.worktree_id}`] : [])]);
      await timePublicationStep('effects', row.slug, () => queuePublicationEffects(tx, row, final, outcome, prepared, { pushOnly: !!door, ...(pageTargets ? { pageTargets } : {}) }));
      if (prepared.afterEffects) await withCoordinatedWrite(tx, [row.source_id], () => prepared.afterEffects!(tx, outcome), publicationAttribution(row, prepared.trust));
      await hooks.boundary?.('before_commit', row);
      const committed = await completeWrite(tx, current, prepared.failure ? 'failed' : 'committed', outcome, prepared.failure, current);
      transactionBodyCompleted = true;
      return committed;
    }, { pipelineFirst: isPersistenceDeclaration });
    await hooks.boundary?.('after_commit', done);
    if (beliefReport.appended && (done.state === 'committed' || prepared.failure)) await markBeliefCommits(engine, [row.id]).catch(() => undefined);
    if (recovery) {
      // A large prior file's copy (staging.before) is removed once the outcome is durable, before its record is cleared.
      const staged = recovery;
      if (!isBundleRecovery(staged)) for (const file of recoveryFiles(staged)) if (file.staging?.before) await withFilesystemPublication([file.root], async () => cleanupRecoveryStaging(file));
      await clearResolvedRecovery(engine, row.id, done);
    }
    if (done.state === 'committed' || prepared.failure) afterCommitDue = done;
    return done;
  } catch (error) {
    if (recovery) {
      // Even a rejected prepare can retain a journal record; do not leave that
      // record unaccounted or let a sibling publication bypass its recovery.
      // A charged interruption under the limit is retried after its backoff whatever error it surfaced as (a publication the
      // ceiling cancelled can reject with a bare AbortError); past the limit it is the terminal failure.
      const charged = transactionBodyCompleted ? null : await chargedInterruption(engine, row, error);
      if (!transactionBodyCompleted && transientInterruption(error)) await faultPoint('persistence:recovery_interruption_charged', { requestId: row.request_id, writeId: row.id, sourceId: row.source_id, operation: row.operation, ...chargedInterruptionDetail(transientInterruption(error), error) });
      const terminal = charged ? charged.failure
        : !transactionBodyCompleted && !mayReprepare(row, requestError(error)) && !transientDatabaseFailure(error) ? requestError(error) : null;
      const failure = terminal ? withAttempt(terminal, published ? 'after_file_publication' : 'publication', engine) : undefined;
      try { await markRecovering(engine, row, failure ? 'publication_failed' : published ? 'commit_outcome_uncertain' : 'publication_not_started', failure); }
      catch { /* database outage: durable recovery record remains discoverable */ }
      if (lock) {
        try { return await recoverPublication(engine, row.id, hostId, true,
          failure, releaseCapacity !== null); }
        catch { /* hold durable recovering state; next owner loop retries */ }
      }
      try { return await getWriteRequestById(engine, row.id) ?? { ...row, state: 'recovering', blocked_reason: 'database_unavailable' }; }
      catch { return { ...row, state: 'recovering', blocked_reason: 'database_unavailable' }; }
    }
    if ((error as { code?: string })?.code === 'queue_capacity') {
      await releaseUnpublishedClaim(engine, row, 'recovery_capacity');
      return (await getWriteRequestById(engine, row.id))!;
    }
    // Release capacity and native worktree lock BEFORE finishUnpublishedFailure so inline fast-import / adoption never self-deadlock on our own lock.
    releaseCapacity?.(); releaseCapacity = null;
    await lock?.release(); lock = null;
    return finishUnpublishedFailure(engine, row, error, 'publication', clock);
  } finally {
    releaseCapacity?.();
    await lock?.release();
    if (afterCommitDue) {
      const work = () => (prepared.afterCommit?.(engine) ?? Promise.resolve()).catch(() => undefined);
      if (callerHooks.projectionPending && createdPage && afterCommitDue.outcome?.projection === 'pending') callerHooks.projectionPending(afterCommitDue, work);
      else await work();
    }
  }
}

export async function recoverPublication(engine: BrainEngine, id: string, hostId = hostIdFor(engine), alreadyLocked = false,
  terminalError?: PublicationFailure, capacityAlreadyHeld = false, hooks: PublicationHooks = {}): Promise<WriteRequest> {
  const request = await getWriteRequestById(engine, id);
  return inStoredSlugScope(request ?? { operation: '', slug: '' }, async () => {
    const row = await recoverPublicationRow(engine, id, hostId, alreadyLocked, terminalError, capacityAlreadyHeld, hooks);
    if (row.blocked_reason !== 'unexpected_file_bytes' || row.recovery?.version !== 1 || isTerminal(row)) return row;
    // #6841: nobody has to choose here. A failure leaves the request blocked as it is, and the next pass tries again.
    const { giveBackCutOffWrite } = await import('./recovery-resolve.ts');
    return await giveBackCutOffWrite(engine, row, hostId, { alreadyLocked, capacityAlreadyHeld, waitForQuiet: hooks.waitForQuiet }).catch(error => {
      console.error(`[gbrain] The interrupted save ${row.request_id} could not be given back yet: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }) ?? row;
  });
}
async function recoverPublicationRow(engine: BrainEngine, id: string, hostId: string, alreadyLocked: boolean,
  terminalError: PublicationFailure | undefined, capacityAlreadyHeld: boolean, hooks: PublicationHooks): Promise<WriteRequest> {
  let row = await getWriteRequestById(engine, id);
  if (!row) throw opError('not_found', 'Write request not found.',
    'The write request is no longer in the journal (it was compacted or never existed), so there is nothing to recover. Inspect the canonical owners for requests that still need recovery.',
    { fix: ownerStatusFix() });
  if (!row.recovery) return row;
  assertMutationProtocol(row);
  const binding = await getWorktreeBinding(engine, row.source_id, hostId);
  if (!binding || binding.owner_host_id !== hostId) throw opError('owner_unavailable', 'Recovery requires the canonical owner.',
    `Request ${row.request_id} in source ${row.source_id} holds a publication recovery record that only the host owning the source's canonical worktree can finish, and this host does not own it. Inspect the owner; its resident writer finishes the recovery.`,
    { fix: ownerStatusFix(row.source_id) });
  const lock = alreadyLocked ? null : await acquireWorktree(binding, 0, undefined, engine, { yieldLanes: true });
  if (!alreadyLocked && !lock) return row;
  const releaseCapacity = capacityAlreadyHeld ? null : tryAcquirePublicationCapacity(engine);
  try {
    if (!capacityAlreadyHeld && !releaseCapacity) {
      const [blocked] = await engine.executeRaw<WriteRequest>(`UPDATE persistence_requests SET blocked_reason='writer_pool_capacity',updated_at=now()
        WHERE id=$1::uuid AND recovery IS NOT NULL AND state IN ('running','recovering') AND ${PERSISTENCE_PROTOCOL_PREDICATE} RETURNING *`, [id]);
      return blocked ?? row;
    }
    if (!isTerminal(row)) await upgradeRecoveryStaging(engine, 'persistence_requests', id, row.worktree_id!, 'restore');
    const adoption = isTerminal(row) ? null : await adoptionRecoveryEvidence(engine, row, binding);
    const adoptionPin = (request: WriteRequest) => stableJson([request.intent, request.state, request.execution_token]);
    const pinned = adoptionPin(row);
    row = await engine.transaction(async tx => {
      await declarePublication(tx);
      await tx.executeRaw('SELECT id FROM persistence_worktrees WHERE id=$1::uuid FOR SHARE', [row!.worktree_id]);
      await lockCounters(tx, ['brain', principalKey(requestPrincipal(row!)), `worktree:${row!.worktree_id}`]);
      const [current] = await tx.executeRaw<WriteRequest>('SELECT * FROM persistence_requests WHERE id=$1::uuid FOR UPDATE', [id]);
      if (!current.recovery) return current;
      // #8869: the adoption proof was read before this transaction; a request or HEAD that moved since leaves the recovery pending.
      if (adoption && !isTerminal(current) && (adoptionPin(current) !== pinned || await headCommit(adoption.root) !== adoption.head)) throw opError('recovery_required',
        'Local edit adoption recovery evidence changed.',
        `Request ${current.request_id} in source ${current.source_id} or its checkout's HEAD changed while recovery read the adoption's commit proof, so recovery stopped before touching any file and the request stays recovering. Its canonical owner retries the recovery with fresh evidence.`,
        { fix: ownerStatusFix(current.source_id) });
      const records = recoveryFiles(current.recovery);
      let landed: string | null = null;
      if (isBundleRecovery(current.recovery)) {
        const owner = await guardOwnership(tx, current, hostId);
        if (!owner) throw opError('owner_unavailable', 'Skill recovery requires its canonical owner.',
          `This host no longer holds source ${current.source_id}'s current owner epoch, so shared-skill request ${current.request_id} stays recovering until its owner finishes it. Inspect the owner; its resident writer finishes the recovery.`,
          { fix: ownerStatusFix(current.source_id) });
        assertBundleRecoveryBinding(current.recovery, owner, current.execution_token);
      }
      for (const record of records) if (!isWriteTargetContained(record.path, record.root) || !binding.local_path || !isWriteTargetContained(record.path, binding.local_path)) throw opError('recovery_required', 'Recovery file binding is no longer confined to this owner.',
        `A recovery file of request ${current.request_id} now resolves outside source ${current.source_id}'s canonical worktree (a moved checkout or a symlink), so recovery stopped without touching it and the request stays recovering. Inspect the owner and tell the user; the checkout must be repaired before recovery can finish.`,
        { fix: ownerStatusFix(current.source_id) });
      try {
        if (!isTerminal(current)) for (const record of records) {
          const actual = isBundleRecovery(current.recovery) ? bundleFileHash(record) : fileHash(record.path);
          if (actual !== record.beforeHash && actual !== record.afterHash) throw unexpectedRecoveryBytes('Canonical recovery bytes changed outside publication.', current, 'was edited outside gbrain and');
        }
        // A terminal outcome's prior-file copy is dropped unread when its canonical file still holds the prior bytes.
        await withFilesystemPublication([...new Set(records.map(record => record.root))], async () => {
          for (const record of records) cleanupRecoveryStaging(record, { keepBefore: !isTerminal(current),
            priorIntact: isTerminal(current) && !!record.staging?.before && fileHash(record.path) === record.beforeHash });
        });
        // A live request's restoration runs inside this guard too, so a refusal there is recorded as its blocked reason.
        if (!isTerminal(current)) for (let index = 0; index < records.length; index++) {
          const record = records[index];
          hooks.fileBoundary?.('before_restore', current, index);
          const actual = isBundleRecovery(current.recovery) ? bundleFileHash(record) : fileHash(record.path);
          if (actual !== record.beforeHash && actual !== record.afterHash) throw unexpectedRecoveryBytes('Canonical recovery bytes changed during restoration.', current, 'changed while recovery was restoring it and');
          // G2: a strict publication whose commit landed keeps the committed file; Git holds it.
          if (!isBundleRecovery(current.recovery) && await doorCommitLanded(record)) {
            landed = await landedCommit(record.door!.root, record.door!.head, record.path);
            if (record.staging?.before) await withFilesystemPublication([record.root], async () => cleanupRecoveryStaging(record, { priorIntact: true }));
          } else if (record.staging?.before) {
            await withFilesystemPublication([record.root], async () => {
              if (actual === record.afterHash && actual !== record.beforeHash) restoreBeforeStage(record, record.afterHash, phase => hooks.fileBoundary?.(`restoration_${phase}`, current, index));
              else cleanupRecoveryStaging(record, { priorIntact: actual === record.beforeHash });
            });
          } else if (actual === record.afterHash && actual !== record.beforeHash) {
            await withFilesystemPublication([record.root], async () => {
              const file = { path: record.path, root: record.root, content: record.before === null ? null : Buffer.from(record.before, 'base64') };
              if (isBundleRecovery(current.recovery!)) {
                const restored = { ...record, beforeHash: record.afterHash, afterHash: record.beforeHash,
                  mode: record.afterHash === null ? null : record.afterMode ?? record.mode, afterMode: record.mode ?? undefined,
                  staging: { publication: record.staging?.restoration } };
                stageBundleFile(file, restored);
                if (file.content !== null) hooks.fileBoundary?.('restoration_staging_flushed', current, index);
                publishStagedBundleFile(restored, phase => hooks.fileBoundary?.(`restoration_${phase}`, current, index));
              } else publishFile(file, record.afterHash, record.staging?.restoration?.path,
                () => hooks.fileBoundary?.('restoration_staging_flushed', current, index), record.mode);
            });
          }
          hooks.fileBoundary?.('after_restore', current, index);
          assertRecoveryStagingAbsent(record);
        }
      }
      catch (error) {
        if (!(error instanceof OperationError) || !['unexpected_staging_bytes','unexpected_file_bytes','storage_error'].includes(error.code)) throw error;
        const reason = error.code === 'unexpected_staging_bytes' ? error.code : 'unexpected_file_bytes';
        const [blocked] = await tx.executeRaw<WriteRequest>(`UPDATE persistence_requests SET
          state=CASE WHEN state IN ('committed','conflict','failed','cancelled') THEN state ELSE 'recovering' END,
          blocked_reason=$2,updated_at=now() WHERE id=$1::uuid RETURNING *`, [id, reason]);
        return blocked;
      }
      // A delivered or durable terminal outcome is immutable. Only its known
      // temporary files are cleaned; its canonical file is never restored.
      if (isTerminal(current)) return { ...current, blocked_reason: null };
      // Withdrawal is authoritative DB state and is never rolled back here.
      const failure: PublicationFailure | undefined = terminalError ?? (current.error_code ? {code:current.error_code,message:current.error_message ?? 'Publication failed before database completion.',
        ...(current.error_detail ? { detail: current.error_detail as unknown as PublicationFailureDetail } : {})} : undefined);
      // GST-2517: a door commit that landed in this attempt put the write in Git, so the row follows by replay unless the door
      // itself refused after landing (a git_* code, whose receipt names the commit); the replay makes no second commit, so a
      // failure of its own is final.
      const replayLanded = landed !== null && !failure?.code.startsWith('git_');
      // #8767: so is a local edit adoption's own commit (local-edit-adoption.ts), on a failure and on the requeued replay.
      landed ??= adoption?.landed ?? null;
      // G7b: a door commit that landed before its row is named on the receipt, whatever the replay's outcome.
      const kept = landed ? { persistence: { git_state: 'committed', git_commit: landed, landed_before_row: true } } : null;
      if (failure && !replayLanded) return completeWrite(tx, current, failureState(failure.code), kept ?? {}, failure);
      for (const key of ['brain', `worktree:${current.worktree_id}`]) await tx.executeRaw('UPDATE persistence_counters SET recovery_bytes=recovery_bytes-$2 WHERE key=$1', [key, Number(current.recovery_bytes)]);
      const [queued] = await tx.executeRaw<WriteRequest>(`UPDATE persistence_requests SET state='queued',execution_token=NULL,
        claim_expires_at=NULL,recovery=NULL,recovery_bytes=0,publication_started=false,blocked_reason=NULL,outcome=COALESCE($2::text::jsonb,outcome),
        ${failure ? 'error_code=NULL,error_message=NULL,error_detail=NULL,' : ''}updated_at=now()
        WHERE id=$1::uuid RETURNING *`, [id, kept ? JSON.stringify(kept) : null]);
      return queued;
    });
    if (isTerminal(row) && row.blocked_reason !== 'unexpected_staging_bytes') {
      await faultPoint('publication_recovery:before_clear', { requestId: row.request_id, sourceId: row.source_id, operation: row.operation });
      await clearResolvedRecovery(engine, id);
      row = (await getWriteRequestById(engine, id))!;
      const renamePageId = (row.intent as { renameFrom?: { pageId?: unknown } } | null)?.renameFrom?.pageId;
      const pageId = row.state !== 'committed' ? null : typeof renamePageId === 'number' && Number.isSafeInteger(renamePageId) ? renamePageId : row.page_id === null ? null : Number(row.page_id);
      if (pageId !== null) await segmentWriteScope(engine, row.source_id).then(writes => writes(exec => exec.sweepSegments({ pageId }))).catch(() => undefined);
    }
    return row;
  } finally { releaseCapacity?.(); await lock?.release(); }
}
