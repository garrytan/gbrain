import { switchWord } from '../config-switches.ts';
import { withAIAttribution } from '../ai/invocation-guard.ts';
import { writesElsewhere } from './physical-root-record.ts';
import { noteWorktreeWork } from './consumer-heartbeat.ts';
import { hostHasAdoption } from '../engine-sql/checkout-copy.ts';
import { isSpendHookStop, readSpendHook, SPEND_HOOK_RETRY_MS, withSpendRun } from '../spend-hook/setting.ts';
import { isEmbedSkipped } from '../embed-skip.ts';
import { trueUpRequests } from './receipt-true-up.ts';
import { randomUUID } from 'node:crypto';
import { targetedWithdrawalEffect, upgradeWithdrawalEffect } from './effect-targets.ts';
import { existsSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { declarePersistenceProtocol, isPersistenceDeclaration, PERSISTENCE_PROTOCOL_PREDICATE } from './protocol.ts';
import type { GBrainConfig } from '../config.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import type { Action } from '../agent-output.ts';
import { serializePageToMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { materializePageSnapshot } from '../page-state/materialize.ts';
import { embeddingInputContext, embeddingWriteTarget, installPageEmbeddings, readProjectionSnapshot } from '../page-state/projections.ts';
import { acceptedEmbeddingInputHashes } from '../embedding-input-hash.ts';
import { embedSegmentedPage, readSegmentedEmbedPage, type SegmentedEmbedPage } from '../page-body/segmented-embedding.ts';
import { resolveProvenanceStamp, stampIfPageProvenanceComplete } from '../embed-stale.ts';
import { currentEmbeddingSignature, embedBatch } from '../embedding.ts';
import { assertEmbeddingEnabled, EmbeddingDisabledError } from '../embedding-dim-check.ts';
import { validateEmbeddingCreds, EmbeddingCredentialError } from '../embed-preflight.ts';
import { wrapChunkTextsForStoredMode } from '../embedding-context.ts';
import { isEmbedRetriableError, isTransientNetworkEmbedError, MAX_RATE_LIMIT_RETRIES, rateLimitDelayMs, restampIfDemotedToTitleTier, transientBackoffMs } from '../embed-retry.ts';
import { AIConfigError, normalizeAIError } from '../ai/errors.ts';
import { keptEmbedVectors, paidEmbedInputs } from '../ai/embed-batch-plan.ts';
import { EMBEDDING_ZERO_NORM, isEmbeddingZeroNormError, type EmbeddingZeroNormError } from '../ai/embedding-guard.ts';
import { isAIInvocationPolicyError, withAIInvocationPreflight } from '../ai/invocation-guard.ts';
import { quoteIdentifier } from '../search/embedding-column.ts';
import type { ResolvedColumn } from '../types.ts';
import { acquireWorktree, acquireWorktreeWaiting, getWorktreeBinding, type WorktreeBinding } from './ownership.ts';
import { clearWaiting } from './worktree-lease.ts';
import { persistenceFileHash, transientDatabaseFailure } from './coordinator.ts';
import { sha256 } from './digest.ts';
import { prepareFileTarget, unreadPageFile } from './page-prepare.ts';
import { isStreamedContent, type StreamedFileContent } from './large-file.ts';
import { fileShowsMoreSecrets, keptFileHash } from './kept-frontmatter.ts';
import { atomicStagingPath } from '../atomic-write.ts';
import { isSourceDbOnlySlug } from './source-storage.ts';
import { advanceEffectCursor, claimCoalescedGitEffects, claimPersistenceEffect, completeEffect, effectClaimStamp, effectClaimKeeper, failEffect, hasRearmableTargets, mirrorGates, parkEffect, rearmWithheldTargets, renewPersistenceEffectClaim, requeueEffect, retryBusyEffect, retryEffect, singleFileGitEffect, type MirrorGate } from './effect-journal.ts';
import { guardEffectSource, recoverEffectPublication, reserveEffectRecovery } from './effect-recovery.ts';
import { commitGitTargets, detachedAt, detachedHead, DURABILITY_NOT_ENABLED, gitHeadFileHash, gitRootAhead, publishGitEffect, pushGitRoot, putBackFile, type GitEffectOwner } from './effect-git.ts';
import { retryIndexLockParks } from './effect-retry.ts';
import { assertSegmentedMirrorGate, resumeGatedMirrors } from './segmented-mirror-gate.ts';
import { catchUpIfTurnedOn, gitDurabilityPolicy } from './git-durability-policy.ts';
import { EFFECT_FAULT_POINTS, faultPoint } from './fault-points.ts';
import { dispatchFactsBackstopEffect } from './effect-facts.ts';
import { embedPageFacts } from './effect-page-facts.ts';
import { runLinksEffect } from './effect-links.ts';
import { isGitHeadPin, PARK_AFTER_FAILURES, sameGitHeadPin, SKIPPED_TARGET_LIMIT, WITHHELD_BY_MIRROR, type EffectRecovery, type GitCommitNote, type GitHeadPin, type PersistenceEffect, type SkippedTarget } from './effect-model.ts';
import { readFreshGitHeadPins, stampGitEffectHeadPin } from '../facts/derived-page-purge.ts';
import { visibleCommitNote } from './change-reason.ts';
import { noteUpstreamFromDatabase } from '../sync-upstream-rewrite.ts';
import { fileContentHash } from './large-file.ts';
import { isSyncMetafile, metafileIsPage, readMetafilePagesMode } from '../sync.ts';
import { diskMetafileHeads } from '../sync-metafile-pages.ts';
import { resolveSourceLocalFilePath } from '../markdown.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { recoveryStagingFile } from './staging.ts';
import { selectEffectRecoveries } from './effect-recovery-scan.ts';
import { nativeFileTarget } from './native-file-target.ts';
import { pushRefused } from '../git/user-hooks.ts';
import { sourceMirrorReadOnly } from './mirror-read-only.ts';
import { isLockOpenFailure, type NativeLockHandle } from './native-lock.ts';
import { holdPaidCallsOffPage, planPageEmbedding, type TrackReservation } from '../page-embedding-budget.ts';
import { writerPaidCallsOffNow } from '../paid-calls-off.ts';
import { getWriteRequestById } from './journal.ts';
import { acquirePageEmbeddingLease, pageEmbeddingLeaseUnavailable } from '../page-embedding-lease.ts';
import { chunkGenerationFilter, chunkManifestReads } from '../search/safe-chunks.ts';
import { classifyItemFailure, ItemRun } from '../item-failure.ts';
import { requireLegacyPart5Sql } from '../legacy-part5-surface.ts';

const effectStatusFix = (effect: Pick<PersistenceEffect, 'source_id'>): Action => readFix(
  `Shows source ${effect.source_id}'s canonical owner with its blocking, retrying and parked effects, read-only.`,
  { argv: ['gbrain', 'sources', 'writer', 'status', '--source', effect.source_id, '--json'] });
const embeddingsFix = (): Action => readFix('Reports whether this brain has a usable embedding provider, model and dimensions, read-only.',
  { argv: ['gbrain', 'doctor', '--only', 'embeddings', '--json'] });
const writerBusy = (effect: Pick<PersistenceEffect, 'source_id'>) => opError('writer_busy', 'The canonical worktree is busy.',
  `Another write holds source ${effect.source_id}'s canonical worktree. The committed write is unaffected and the effect worker tries this effect again shortly; nothing needs resubmitting.`,
  { fix: effectStatusFix(effect) });
const ownerUnavailable = (effect: PersistenceEffect) => opError('owner_unavailable', 'The canonical effect owner is unavailable.',
  `This host does not hold source ${effect.source_id}'s canonical worktree, so its ${effect.kind} effect waits for the owner. Check which host owns the source; the effect runs there.`,
  { fix: effectStatusFix(effect) });
const recoveryFirst = (effect: Pick<PersistenceEffect, 'source_id'>) => opError('recovery_required', 'Canonical publication recovery must finish first.',
  `An earlier publication in source ${effect.source_id}'s worktree is still being recovered, so this effect waits; the worker resumes it once recovery completes. Inspect the owner rather than resubmitting writes.`,
  { fix: effectStatusFix(effect) });
const gitTargetEscaped = (effect: Pick<PersistenceEffect, 'source_id'>) => opError('source_changed', 'The Git target escaped its registered source.',
  `The effect's file path resolves outside source ${effect.source_id}'s registered root (a symlink or a moved checkout), so nothing was committed for it. Inspect the owner; the user decides how to repair the checkout.`,
  { fix: effectStatusFix(effect) });

export interface EffectWorkerOptions {
  hostId: string;
  limit?: number;
  signal?: AbortSignal;
  /** Failure boundary injection; production never supplies this. */
  boundary?: (name: 'before_mirror_file' | 'after_mirror_file' | 'before_mirror_commit') => Promise<void>;
  embedding?: { signature: string; model: string; embed: typeof embedBatch };
  /** GBRA-133: owner keys the consumer proved dead (`deadOwnerClaims`); their running effects are claimed before the lease lapses. */
  deadOwners?: readonly string[];
  /** #13794: only Git and withdrawal-mirror effects; an effect that calls a provider stays queued. */
  checkoutOnly?: boolean;
  /** Commits and leaves the push for later, as when the remote can't be reached. */
  commitOnly?: boolean;
  /** How long a pass waits for a contended worktree (default EFFECT_LOCK_WAIT_MS); production never supplies this. */
  lockWaitMs?: number;
}

const leaveThePush: typeof pushGitRoot = async () => {
  throw opError('git_push_unavailable', 'The canonical commit is durable locally; its push comes later.', 'This pass only commits. The next one pushes.');
};
const pushFor = (engine: BrainEngine, sourceId: string, opts: EffectWorkerOptions): typeof pushGitRoot => opts.commitOnly ? leaveThePush : async (root, ...more) => {
  await noteUpstreamFromDatabase(engine, sourceId, root);
  return pushGitRoot(root, ...more);
};

export async function selectedEffectPage(engine: BrainEngine, effect: PersistenceEffect): Promise<PageSnapshot | null> {
  for (const slug of effect.data.retry_slugs ?? []) {
    const snapshot = await engine.readPageSnapshot(slug, { sourceId: effect.source_id, includeDeleted: true });
    if (snapshot?.sourceIncarnation !== effect.source_incarnation) continue;
    if (targetedWithdrawalEffect(effect) && effect.data.targets!.find(target => target.slug === slug)?.page_id !== snapshot.page.id) continue;
    return snapshot;
  }
  if (targetedWithdrawalEffect(effect)) {
    for (const target of effect.data.targets!) {
      if (effect.data.after_slug !== undefined && target.slug <= effect.data.after_slug) continue;
      const snapshot = await engine.readPageSnapshot(target.slug, { sourceId: effect.source_id, includeDeleted: true });
      if (snapshot?.page.id !== target.page_id || snapshot.sourceIncarnation !== effect.source_incarnation) continue;
      if (effect.kind === 'embedding' && (snapshot.page.deleted_at || snapshot.revision !== target.revision)) continue;
      return snapshot;
    }
    return null;
  }
  let slug = effect.data.slug;
  if (effect.data.source_scan || effect.kind === 'withdrawal-mirror') {
    // The slug order never reaches output: ORDER BY and `slug>$2` both use the default collation, so they agree and the cursor pages through every slug once.
    const [row] = await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND ($2::text IS NULL OR slug>$2) ORDER BY slug LIMIT 1',
      [effect.source_id, effect.data.after_slug ?? null]);
    slug = row?.slug;
  }
  if (!slug) return null;
  return engine.readPageSnapshot(slug, { sourceId: effect.source_id, includeDeleted: true });
}

async function finishPage(engine: BrainEngine, effect: PersistenceEffect, snapshot: PageSnapshot | null, outcome: Record<string, unknown> = {}): Promise<void> {
  if (snapshot && (targetedWithdrawalEffect(effect) || effect.data.source_scan || effect.kind === 'withdrawal-mirror')) await advanceEffectCursor(engine, effect, snapshot.page.slug);
  else await completeEffect(engine, effect, outcome);
}

/** Missing physical files never prevent the authoritative withdrawal from materializing. */
async function materializeAndAdvance(engine: BrainEngine, effect: PersistenceEffect, snapshot: PageSnapshot, hostId: string,
  skipped?: SkippedTarget['reason']): Promise<void> {
  await engine.transaction(async tx => {
    await tx.executeRaw("SELECT set_config('synchronous_commit','on',true),set_config('lock_timeout','1s',true),set_config('statement_timeout','5s',true)");
    await guardEffectSource(tx, effect, hostId);
    await tx.lockPageKeys([{ sourceId: effect.source_id, slug: snapshot.page.slug }]);
    const current = await tx.readPageSnapshot(snapshot.page.slug, { sourceId: effect.source_id, includeDeleted: true });
    if (current?.revision !== snapshot.revision || current.page.id !== snapshot.page.id) throw opError('revision_conflict', 'The withdrawal page changed during preparation.',
      `Page ${snapshot.page.slug} in source ${effect.source_id} changed while its withdrawal was materializing; the effect worker picks up the new revision on its next pass. Nothing needs resubmitting.`,
      { fix: effectStatusFix(effect) });
    // A segmented page's withdrawn rows were struck in its segments when the withdrawal committed (withdrawal.ts,
    // purge.ts), so it has no overlay left to persist.
    if (!isSegmentedPage(current.page)) await materializePageSnapshot(tx, current);
    if (skipped) await recordSkippedTarget(tx, effect, { slug: current.page.slug, reason: skipped });
    await finishPage(tx, effect, current);
  });
}

/** An embedding claim renews this often while the provider works; the claim lease is 2 minutes. */
export const EFFECT_RENEWAL_INTERVAL_MS = 10_000;
let effectRenewalIntervalMs = EFFECT_RENEWAL_INTERVAL_MS;
/** Test seam: replace the embedding-claim renewal interval (null restores it); returns the restore function. */
export function __setEffectRenewalIntervalForTests(ms: number | null): () => void {
  const previous = effectRenewalIntervalMs;
  effectRenewalIntervalMs = ms ?? EFFECT_RENEWAL_INTERVAL_MS;
  return () => { effectRenewalIntervalMs = previous; };
}
/** The renewal interval in effect (production: EFFECT_RENEWAL_INTERVAL_MS). */
export function effectRenewalInterval(): number { return effectRenewalIntervalMs; }

async function recordSkippedTarget(engine: BrainEngine, effect: PersistenceEffect, target: SkippedTarget): Promise<void> {
  await engine.executeRaw(`UPDATE persistence_effects SET data=jsonb_set(data,'{skipped}',COALESCE(data->'skipped','[]'::jsonb)||$3::text::jsonb)
    WHERE id=$1 AND execution_token=$2::uuid AND jsonb_array_length(COALESCE(data->'skipped','[]'::jsonb))<$4`,
  [effect.id, effect.execution_token, JSON.stringify([target]), SKIPPED_TARGET_LIMIT]);
}

/** Record a scan target as skipped and move past it without writing the page or its file. */
async function skipTarget(engine: BrainEngine, effect: PersistenceEffect, snapshot: PageSnapshot, reason: SkippedTarget['reason']): Promise<void> {
  await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    await recordSkippedTarget(tx, effect, { slug: snapshot.page.slug, reason });
    await finishPage(tx, effect, snapshot);
  });
}

/**
 * #5396: sync never imports a scaffolding metafile (RESOLVER.md carries the managed durability block by design),
 * so its legacy page and file diverge; a scan never publishes either one to the other. GBRA-150: a nested one whose
 * file on disk is typed (`sync.metafile_pages typed`) is an ordinary synced page, published like any other.
 */
async function isMetafilePage(engine: BrainEngine, sourceId: string, snapshot: PageSnapshot, binding: WorktreeBinding | null | undefined): Promise<boolean> {
  const sourcePath = snapshot.page.source_path;
  if (!sourcePath || !isSyncMetafile(sourcePath)) return false;
  if (!binding?.local_path) return true;
  const root = join(binding.local_path, binding.relative_path);
  const file = resolveSourceLocalFilePath(root, sourcePath, snapshot.page.slug, await scannerSlugRootMode(engine, sourceId, root));
  if (!file) return true;
  const path = relative(root, file).split(sep).join('/');
  return !metafileIsPage(path, diskMetafileHeads(root)(path), await readMetafilePagesMode(engine));
}

function isFileDatabaseDrift(error: unknown): boolean {
  return error instanceof OperationError && error.code === 'source_changed' && error.detail === 'file_database_drift';
}

/** The target a failing attempt was working on; unset means the failure is effect-wide. */
interface EffectAttempt {
  target?: string;
  /** #12022: true while publishing page A's deleted_target step before the v2 target-page walk. */
  deletedTarget?: boolean;
  /**
   * #12167: how far this embedding attempt got toward the provider; unset and `checking` mean nothing was sent. The embed call
   * is `entered` before its invocation guard runs, `checking` while the guard's database checks do, `called` once they passed.
   */
  provider?: 'entered' | 'checking' | 'called';
  /** #12167: true once an earlier embed call of this attempt, for an earlier batch of a segmented page, may have reached the provider. */
  sentBefore?: boolean;
  /** #12167: true while the current embed call's spend reservation may be held on the page. */
  reserved?: boolean;
  /** #12167: true when the database stopped one of the checks before a request of the current embed call. */
  databaseStopped?: boolean;
  /** GBRA-130 A-12: the request's withdrawal mirror, read when this Git or embedding attempt executes. */
  gate?: MirrorGate;
}

export { WITHHELD_BY_MIRROR };
/** The code a Git or embedding attempt waits with while its request's withdrawal mirror is queued or running again. */
export const MIRROR_PENDING = 'withdrawal_mirror_pending';

/**
 * GBRA-130 A-12: whether Git or embedding work may touch a page behind its
 * request's withdrawal mirror. `handled`: the attempt waited (the mirror is
 * queued or running again) or the page was parked behind a failed mirror.
 * `evidence`: a page the mirror passed, which a Git page walk commits only when
 * the file's raw bytes are the mirror's rendering of the current snapshot (the
 * same serialization mirrorPage writes; a recorded publication is not enough:
 * the file may since have been reverted, and a mirror from before publications
 * were recorded has none); a single-file effect, whose file already holds
 * exactly the bytes its request published, needs the recorded publication. Embedding needs a recorded
 * publication behind a failed mirror.
 */
async function mirrorVerdict(engine: BrainEngine, effect: PersistenceEffect, attempt: EffectAttempt, slug: string): Promise<'go' | 'evidence' | 'handled'> {
  const gate = attempt.gate;
  if (!gate) return 'go';
  if (gate.state === 'pending') { await retryEffect(engine, effect, MIRROR_PENDING); return 'handled'; }
  if (effect.kind === 'git' && (gate.published.has(slug) || gate.passed.has(slug))) return 'evidence';
  if (gate.published.has(slug) || gate.state === 'committed') return 'go';
  await parkEffectTarget(engine, effect, WITHHELD_BY_MIRROR, slug);
  return 'handled';
}



async function mirrorPage(engine: BrainEngine, effect: PersistenceEffect, binding: WorktreeBinding | null, opts: EffectWorkerOptions, attempt: EffectAttempt): Promise<void> {
  const snapshot = await selectedEffectPage(engine, effect);
  if (!snapshot) {
    await engine.transaction(async tx => { await completeEffect(tx, effect); await rearmWithheldTargets(tx, [effect.request_id]); });
    return;
  }
  attempt.target = snapshot.page.slug;
  if (snapshot.sourceIncarnation !== effect.source_incarnation) throw opError('source_changed', 'The mirror source was replaced.',
    `Source ${effect.source_id} was replaced after this withdrawal mirror was queued, so the effect ends without writing; the new source has its own effects. Check the owner if files still look stale.`,
    { fix: effectStatusFix(effect) });
  if (await isMetafilePage(engine, effect.source_id, snapshot, binding)) { await materializeAndAdvance(engine, effect, snapshot, opts.hostId, 'metafile'); return; }
  // A segmented page's file is streamed from its segments (unreadPageFile), never rendered as one string, and only once
  // the page has a file to rewrite: its comparison reads the stored body, never the rendered file.
  const segmented = isSegmentedPage(snapshot.page);
  const keep = effectClaimKeeper(engine, effect, effectRenewalIntervalMs);
  let file: Awaited<ReturnType<typeof prepareFileTarget>>;
  let content: string | StreamedFileContent;
  const targetEntry = effect.data.targets?.find(t => t.slug === snapshot.page.slug);
  const mirrorStrippedRows = targetEntry?.revision === snapshot.revision ? effect.data.stripped_rows?.[snapshot.page.slug] : undefined;
  try {
    file = binding?.local_path ? await prepareFileTarget(engine, { ...effect, slug: snapshot.page.slug }, snapshot,
      segmented ? null : serializePageToMarkdown(snapshot.page, snapshot.tags), opts.hostId, { allowMissing: true, between: keep, ...(mirrorStrippedRows?.length ? { mirrorStrippedRows } : {}) }) : undefined;
    if (!file || snapshot.page.deleted_at || !existsSync(file.path)) {
      // A withdrawal cannot resurrect a deleted or missing physical page.
      await materializeAndAdvance(engine, effect, snapshot, opts.hostId);
      return;
    }
    const approved = effect.data.approved_file?.slug === snapshot.page.slug ? effect.data.approved_file : undefined;
    if (approved && file.expectedBeforeHash !== approved.file_sha256) { await materializeAndAdvance(engine, effect, snapshot, opts.hostId, 'preview_changed'); return; }
    if (segmented) await assertSegmentedMirrorGate(engine, effect, snapshot.page.slug, opts.hostId);
    content = segmented ? await unreadPageFile(engine, snapshot, keep) : file.content as string;
    if (approved && fileContentHash(content) !== approved.expected_sha256) { await materializeAndAdvance(engine, effect, snapshot, opts.hostId, 'preview_changed'); return; }
  } catch (error) {
    // A segmented page whose fence a withdrawal cannot read whole (page_body_segmented) retries and parks like any failed
    // target, so writer status and doctor list it; only a file that differs from the database is passed by.
    if (!isFileDatabaseDrift(error)) throw error;
    await materializeAndAdvance(engine, effect, snapshot, opts.hostId, 'file_database_drift');
    return;
  }
  if (file.expectedHeadPin && binding?.local_path) {
    const relTarget = relative(binding.local_path, file.path).split(sep).join('/');
    await stampGitEffectHeadPin(engine, effect.request_id, relTarget, file.expectedHeadPin);
  }
  const target = { kind: 'withdrawal-mirror' as const, path: file.path, root: file.root, beforeHash: file.expectedBeforeHash ?? null,
    mode: statSync(file.path).mode & 0o7777, ownerEpoch: String(binding!.owner_epoch), pageId: snapshot.page.id,
    sourceIncarnation: snapshot.sourceIncarnation, slug: snapshot.page.slug, revision: snapshot.revision };
  if (isStreamedContent(content)) {
    // Version 2: the file is staged by path and digest, never embedded; the reservation counts its one staged copy.
    const record: EffectRecovery = { ...target, version: 2, afterHash: content.hash, after: null,
      staging: { publication: { path: atomicStagingPath(file.path), hash: content.hash, bytes: content.bytes } } };
    await reserveEffectRecovery(engine, effect, record, Buffer.byteLength(JSON.stringify(record)) + content.bytes + 4096, opts.hostId);
    await recoverEffectPublication(engine, effect, opts.hostId, { boundary: opts.boundary, content, between: keep });
    return;
  }
  const after = Buffer.from(content);
  const record: EffectRecovery = { ...target, version: 1, afterHash: sha256(after), after: after.toString('base64'),
    staging: { publication: recoveryStagingFile(file.path, after) } };
  await reserveEffectRecovery(engine, effect, record, Buffer.byteLength(JSON.stringify(record)) * 2 + 4096, opts.hostId);
  await recoverEffectPublication(engine, effect, opts.hostId, opts);
}

/**
 * #13743: a Git effect that committed while no branch was checked out waits here until one is. What the way back dropped
 * is then put back into the checkout, each file as the last write of it left it, and committed like any page write.
 */
async function backOnBranch(engine: BrainEngine, effect: PersistenceEffect, binding: WorktreeBinding, root: string, signal?: AbortSignal): Promise<void> {
  if (!effect.data.waited) return;
  if (await detachedAt(root, signal)) throw detachedHead(root);
  for (const path of Object.keys(effect.data.waited)) {
    // The last write of the file decides. Once its backup is done, nothing comes back: not what it deleted or undid, and not what somebody changed since.
    const slug = effect.data.relative_path === path && effect.data.slug || relative(binding.relative_path, path).split(sep).join('/').replace(/\.md$/i, '').toLowerCase();
    const [last] = await engine.executeRaw<{ commit: string | null }>(`SELECT CASE WHEN state <> 'committed' THEN data->'waited'->>$2 END AS commit FROM persistence_effects
      WHERE id >= $3 AND worktree_id=$1::uuid AND kind='git' AND (data->'waited'->>$2 IS NOT NULL OR data->>'relative_path'=$2 OR data->'deleted_target'->>'relative_path'=$2
        OR data->'bundle_files' @> jsonb_build_array(jsonb_build_object('relative_path',$2::text)) OR source_id=$5 AND data->'targets' @> jsonb_build_array(jsonb_build_object('slug',$4::text)))
      ORDER BY id DESC LIMIT 1`, [effect.worktree_id, path, effect.id, slug, effect.source_id]);
    if (last?.commit) await putBackFile(root, path, last.commit, signal);
    // Once only: a push that fails from here on is tried again with what the branch has then, which may be somebody's undo.
    await engine.executeRaw(`UPDATE persistence_effects SET data=data #- ARRAY['waited',$2::text] WHERE worktree_id=$1::uuid AND kind='git' AND state<>'committed' AND data->'waited'->>$2 IS NOT NULL AND ${PERSISTENCE_PROTOCOL_PREDICATE}`, [effect.worktree_id, path]);
    delete effect.data.waited[path];
  }
  delete effect.data.waited;
}

/** Keeps where a page walk committed while no branch was checked out; the walk runs again once one is. */
async function notePassing(engine: BrainEngine, effect: PersistenceEffect, path: string, outcome: Record<string, unknown>): Promise<void> {
  if (typeof outcome.detached !== 'string') return;
  effect.data.passing = { ...effect.data.passing, [path]: outcome.detached };
  await engine.executeRaw(`UPDATE persistence_effects SET data=jsonb_set(data,'{passing}',$3::text::jsonb) WHERE id=$1 AND execution_token=$2::uuid AND ${PERSISTENCE_PROTOCOL_PREDICATE}`,
    [effect.id, effect.execution_token, JSON.stringify(effect.data.passing)]);
}

/**
 * Validate a single-file Git effect's recorded target. Returns the target's
 * path relative to the worktree root, or null after completing an effect
 * that has nothing to commit (superseded bytes or db_only content).
 */
async function singleFileGitTarget(engine: BrainEngine, effect: PersistenceEffect, binding: WorktreeBinding & { local_path: string },
  attempt: EffectAttempt, signal?: AbortSignal): Promise<string | null> {
  if (!effect.data.relative_path) throw opError('storage_error', 'The Git effect lost its target.',
    `The Git effect queued by request ${effect.request_id} in source ${effect.source_id} has no recorded file path, so nothing was committed to Git; the page write itself is committed. Inspect the owner's effects before resubmitting anything.`,
    { fix: effectStatusFix(effect) });
  attempt.target = effect.data.slug ?? effect.data.relative_path;
  const verdict = await mirrorVerdict(engine, effect, attempt, attempt.target);
  if (verdict === 'handled') return null;
  const sourceRoot = join(binding.local_path, binding.relative_path);
  let path = join(binding.local_path, effect.data.relative_path);
  if (!isWriteTargetContained(path, sourceRoot)) throw gitTargetEscaped(effect);
  path = nativeFileTarget(binding.local_path, path, 'git_target_unsafe');
  await backOnBranch(engine, effect, binding, binding.local_path, signal);
  if (persistenceFileHash(path) !== effect.data.expected_hash) { await completeEffect(engine, effect, { git: 'superseded' }); return null; }
  // The file holds exactly the bytes this request published; behind its mirror they also need the mirror's record of rewriting the page.
  if (verdict === 'evidence' && !attempt.gate!.published.has(attempt.target)) {
    await completeEffect(engine, effect, { git: 'skipped', reason: 'withdrawal_not_mirrored' });
    return null;
  }
  if (!isWriteTargetContained(path, sourceRoot)) throw gitTargetEscaped(effect);
  // Declared db_only content stays out of Git. Its gitignored local cache file
  // is invisible to `git status`, so publishing it would be refused as unsafe.
  // An invalid gbrain.yml (logged by the loader) publishes as before.
  if (effect.data.slug && isSourceDbOnlySlug(sourceRoot, effect.data.slug, 'not_db_only')) {
    await completeEffect(engine, effect, { git: 'skipped', reason: 'db_only' });
    return null;
  }
  return relative(binding.local_path, path).split(sep).join('/');
}

/**
 * The commit metadata a single-file Git effect's preparer recorded, if any; its reason only while the page is still
 * world-visible (GBRA-217: a later write may have made it private since the effect was queued).
 */
async function gitCommitNote(engine: BrainEngine, effect: PersistenceEffect): Promise<GitCommitNote | undefined> {
  const { commit_subject: subject, commit_line: line, commit_trailers: listed, commit_trailer: legacy } = effect.data;
  const trailers = Array.isArray(listed) ? listed.filter((t): t is string => typeof t === 'string') : typeof legacy === 'string' ? [legacy] : [];
  const note = typeof subject === 'string' && typeof line === 'string' ? { subject, line, ...(trailers.length ? { trailers } : {}) } : undefined;
  return visibleCommitNote(engine, effect.source_id, effect.data.slug, note);
}

/**
 * #13794: what a Git effect of this source ends with when the owner turned its commits off since it was claimed (or was
 * queued): a read-only mirror, or `git-durability --disable`. Read under the worktree lock, before a commit and a push.
 */
async function gitTurnedOff(engine: BrainEngine, sourceId: string, binding: Pick<WorktreeBinding, 'git_durability'> | null) {
  if (binding?.git_durability === 'disabled') return DURABILITY_NOT_ENABLED;
  return await sourceMirrorReadOnly(engine, sourceId) ? { git: 'skipped', reason: 'mirror_read_only', push: 'skipped' } : null;
}

async function gitPage(engine: BrainEngine, effect: PersistenceEffect, binding: WorktreeBinding | null, opts: EffectWorkerOptions,
  attempt: EffectAttempt, hardened: boolean | undefined, writerLock: NativeLockHandle | null): Promise<void> {
  if (!binding?.local_path) { await completeEffect(engine, effect, { git: 'skipped', reason: 'no_repo_configured' }); return; }
  // #5409: a read-only mirror's checkout is never committed to; its publications wrote no file.
  if (await sourceMirrorReadOnly(engine, effect.source_id)) { await completeEffect(engine, effect, { git: 'skipped', reason: 'mirror_read_only' }); return; }
  const root = binding.local_path;
  let reclaimed = false;
  const owner = writerLock ? { writerLock, onReclaim: () => { reclaimed = true; } } : undefined;
  try { await publishGitPage(engine, effect, { ...binding, local_path: root }, opts, attempt, hardened, owner); }
  finally { if (reclaimed && effect.worktree_id) await retryIndexLockParks(engine, effect.worktree_id); }
}

async function findUnexplainedSkillBundleMismatches(
  engine: BrainEngine,
  effect: PersistenceEffect,
  root: string,
  mismatchedPaths: readonly string[],
  expectedByPath: ReadonlyMap<string, string | null>,
  signal?: AbortSignal,
): Promise<string[]> {
  const newerRows = await engine.executeRaw<{ bundle_files: Array<{ relative_path?: string }> | null }>(
    `SELECT data->'bundle_files' AS bundle_files FROM persistence_effects
      WHERE source_id=$1 AND source_incarnation=$2::uuid AND worktree_id=$4::uuid AND kind='git'
        AND COALESCE((data->>'skill_bundle')::boolean,false)=true AND id>$3::bigint
        AND NOT (data ? 'settled')`,
    [effect.source_id, effect.source_incarnation, String(effect.id), effect.worktree_id],
  );
  const supersededPaths = new Set(
    newerRows.flatMap((r) => Array.isArray(r.bundle_files)
      ? r.bundle_files.map((f) => typeof f?.relative_path === 'string' ? f.relative_path : '').filter(Boolean) : []),
  );
  const unexplained: string[] = [];
  for (const p of mismatchedPaths) {
    if (supersededPaths.has(p)) continue;
    const headHash = await gitHeadFileHash(root, p, signal);
    if (headHash !== undefined && headHash === expectedByPath.get(p)) continue;
    unexplained.push(p);
  }
  return unexplained;
}

async function publishSkillBundleGitEffect(
  engine: BrainEngine,
  effect: PersistenceEffect,
  binding: WorktreeBinding & { local_path: string },
  opts: EffectWorkerOptions,
  attempt: EffectAttempt,
  hardened: boolean | undefined,
  owner: GitEffectOwner | undefined,
): Promise<void> {
  const root = binding.local_path;
  const sourceRoot = join(root, binding.relative_path);
  const entries = Array.isArray(effect.data.bundle_files) ? effect.data.bundle_files : [];
  if (!entries.length) {
    throw opError('storage_error', 'The skill-bundle Git effect lost its targets.',
      `The Git effect queued by request ${effect.request_id} in source ${effect.source_id} has no recorded bundle files, so nothing was committed to Git.`,
      { fix: effectStatusFix(effect) });
  }
  attempt.target = effect.data.slug ?? entries[0]!.relative_path;
  await backOnBranch(engine, effect, binding, root, opts.signal);
  const matchingPaths: string[] = [];
  const mismatchedPaths: string[] = [];
  const expected = new Map<string, string | null>();
  const expectedByPath = new Map<string, string | null>();
  for (const entry of entries) {
    let fullPath = join(root, entry.relative_path);
    if (!isWriteTargetContained(fullPath, sourceRoot)) throw gitTargetEscaped(effect);
    fullPath = nativeFileTarget(root, fullPath, 'git_target_unsafe');
    const rel = relative(root, fullPath).split(sep).join('/');
    expectedByPath.set(rel, entry.expected_hash);
    if (persistenceFileHash(fullPath) !== entry.expected_hash) {
      mismatchedPaths.push(rel);
      continue;
    }
    matchingPaths.push(rel);
    expected.set(rel, entry.expected_hash);
  }
  const durable = hardened ?? (await gitDurabilityPolicy(binding, root)).durable;
  if (!durable) {
    await completeEffect(engine, effect, DURABILITY_NOT_ENABLED);
    return;
  }
  const manifestRel = relative(root, join(sourceRoot, 'skillpack.json')).split(sep).join('/');
  if (mismatchedPaths.length > 0) {
    const unexplained = await findUnexplainedSkillBundleMismatches(engine, effect, root, mismatchedPaths, expectedByPath, opts.signal);
    if (unexplained.length > 0 || matchingPaths.includes(manifestRel)) {
      throw opError('git_target_changed', 'A skill bundle file changed before its Git commit.',
        `Part of skill bundle request ${effect.request_id} in source ${effect.source_id} no longer matches its published bytes (${(unexplained.length ? unexplained : mismatchedPaths).join(', ')}), so nothing was committed. Inspect git status and gbrain sources writer status --json on the brain host.`,
        { detail: 'bundle_partial_mismatch', fix: effectStatusFix(effect) });
    }
  }
  if (!matchingPaths.length) {
    const pushed = await gitRootAhead(root, opts.signal) ? await pushFor(engine, effect.source_id, opts)(root, opts.signal) : undefined;
    await (await import('../git/redact-finish.ts')).settleIfRedacted(engine, root, pushed);
    await completeEffect(engine, effect, { git: 'superseded', ...(pushed ?? {}) });
    return;
  }
  if (matchingPaths.includes(manifestRel)) {
    const earlier = await engine.executeRaw<{ state: string }>(
      `SELECT state FROM persistence_effects
        WHERE source_id=$1 AND source_incarnation=$2::uuid AND worktree_id=$4::uuid AND kind='git'
          AND COALESCE((data->>'skill_bundle')::boolean,false)=true AND id<$3::bigint
          AND state<>'committed' AND NOT (data ? 'settled')
        ORDER BY id LIMIT 1`,
      [effect.source_id, effect.source_incarnation, String(effect.id), effect.worktree_id],
    );
    if (earlier.length > 0) {
      throw opError(earlier[0]!.state === 'failed' ? 'git_target_changed' : 'writer_busy',
        'An earlier skill-bundle Git effect has not completed yet.',
        `Skill bundle request ${effect.request_id} in source ${effect.source_id} will not commit skillpack.json while an earlier skill-bundle Git effect is still ${earlier[0]!.state}.`,
        { fix: effectStatusFix(effect) });
    }
  }
  const note: GitCommitNote | undefined = typeof effect.data.commit_subject === 'string' && typeof effect.data.commit_line === 'string'
    ? { subject: effect.data.commit_subject, line: effect.data.commit_line,
        ...(Array.isArray(effect.data.commit_trailers) ? { trailers: effect.data.commit_trailers.filter((t): t is string => typeof t === 'string') } : {}) }
    : undefined;
  const notes = note ? new Map(matchingPaths.map((p) => [p, note] as const)) : undefined;
  const headPins = new Map<string, GitHeadPin>();
  if (effect.data.head_pins) {
    for (const p of matchingPaths) {
      const pin = effect.data.head_pins[p];
      if (isGitHeadPin(pin)) headPins.set(p, pin);
    }
  }
  const commits = new Map<string, string>();
  const outcomes = await commitGitTargets(root, matchingPaths, opts.signal, notes, owner, expected, commits, headPins.size ? headPins : undefined, true);
  let committed = false;
  let commitSha: string | undefined;
  const waited: Record<string, string> = {};
  for (const p of matchingPaths) {
    const outcome = outcomes.get(p);
    if (outcome instanceof OperationError) throw outcome;
    if (outcome?.detached) waited[p] = outcome.detached;
    if (outcome?.git === 'committed') committed = true;
    if (!commitSha && commits.has(p)) commitSha = commits.get(p);
  }
  if (Object.keys(waited).length) { effect.data.waited = waited; throw detachedHead(root); }
  const ahead = !committed && await gitRootAhead(root, opts.signal);
  const pushed = (committed || ahead) ? await pushFor(engine, effect.source_id, opts)(root, opts.signal) : undefined;
  await (await import('../git/redact-finish.ts')).settleIfRedacted(engine, root, pushed);
  await completeEffect(engine, effect, {
    git: committed ? 'committed' : 'unchanged',
    files: matchingPaths,
    ...(commitSha ? { commit: commitSha } : {}),
    ...(pushed ?? {}),
  });
}

async function publishGitPage(engine: BrainEngine, effect: PersistenceEffect, binding: WorktreeBinding & { local_path: string }, opts: EffectWorkerOptions,
  attempt: EffectAttempt, hardened: boolean | undefined, owner: GitEffectOwner | undefined): Promise<void> {
  const root = binding.local_path;
  if (effect.data.skill_bundle === true) {
    await publishSkillBundleGitEffect(engine, effect, binding, opts, attempt, hardened, owner);
    return;
  }
  if (!targetedWithdrawalEffect(effect) && !effect.data.source_scan) {
    const target = await singleFileGitTarget(engine, effect, { ...binding, local_path: root }, attempt, opts.signal);
    if (target === null) return;
    const commits = new Map<string, string>();
    const headPin = isGitHeadPin(effect.data.head_pin) ? effect.data.head_pin : undefined;
    const outcome = await publishGitEffect(root, target, opts.signal, hardened, await gitCommitNote(engine, effect), undefined, owner, effect.data.expected_hash, commits, headPin, pushFor(engine, effect.source_id, opts));
    if (typeof outcome.detached === 'string') { effect.data.waited = { [target]: outcome.detached }; throw detachedHead(root); }
    await (await import('../git/redact-finish.ts')).settleIfRedacted(engine, root, outcome);
    await completeEffect(engine, effect, commits.has(target) ? { ...outcome, commit: commits.get(target) } : outcome);
    return;
  }
  await backOnBranch(engine, effect, binding, root, opts.signal);
  // #12022: a page purge that both removed page A's file and rewrote derived target pages B commits page A's removal first,
  // and re-runs it when an operator explicitly retries a parked deleted_target via retry_slugs.
  const dtKey = effect.data.deleted_target ? (effect.data.deleted_target.slug ?? effect.data.deleted_target.relative_path) : undefined;
  const dtRetrying = dtKey !== undefined && (effect.data.retry_slugs ?? []).includes(dtKey);
  if (effect.data.deleted_target && (!effect.data.deleted_target_done || dtRetrying)) {
    const dt = effect.data.deleted_target;
    attempt.target = dtKey;
    attempt.deletedTarget = true;
    if (!dt.push_only) {
      const sourceRoot = join(root, binding.relative_path);
      let dtPath = join(root, dt.relative_path);
      if (!isWriteTargetContained(dtPath, sourceRoot)) throw gitTargetEscaped(effect);
      dtPath = nativeFileTarget(root, dtPath, 'git_target_unsafe');
      if (!isWriteTargetContained(dtPath, sourceRoot)) throw gitTargetEscaped(effect);
      const dtExpected = dt.expected_hash ?? null;
      const dtDbOnly = typeof dt.slug === 'string' && isSourceDbOnlySlug(sourceRoot, dt.slug, 'not_db_only');
      if (!dtDbOnly && persistenceFileHash(dtPath) === dtExpected) {
        const dtTarget = relative(root, dtPath).split(sep).join('/');
        const headPin = isGitHeadPin(dt.head_pin) ? dt.head_pin : undefined;
        const removal = await publishGitEffect(root, dtTarget, opts.signal, hardened, await gitCommitNote(engine, effect), undefined, owner, dtExpected, undefined, headPin, pushFor(engine, effect.source_id, opts));
        await notePassing(engine, effect, dtTarget, removal);
      }
    }
    const remainingRetry = dtRetrying ? (effect.data.retry_slugs ?? []).filter(s => s !== dtKey) : undefined;
    await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      await tx.executeRaw(
        `UPDATE persistence_effects
            SET data = CASE
                  WHEN $3::boolean AND $4::int > 0 THEN jsonb_set(data || '{"deleted_target_done":true}'::jsonb, '{retry_slugs}', $5::text::jsonb, true)
                  WHEN $3::boolean THEN (data - 'retry_slugs') || '{"deleted_target_done":true}'::jsonb
                  ELSE data || '{"deleted_target_done":true}'::jsonb
                END,
                updated_at = now()
          WHERE id = $1 AND execution_token = $2::uuid`,
        [effect.id, effect.execution_token, dtRetrying, remainingRetry?.length ?? 0, JSON.stringify(remainingRetry ?? [])],
      );
    });
    // Mutate in place so run()'s catch -> recordFailure preserves deleted_target_done and updated retry_slugs on requeue/park.
    effect.data.deleted_target_done = true;
    if (dtRetrying) {
      if (remainingRetry?.length) effect.data.retry_slugs = remainingRetry;
      else delete effect.data.retry_slugs;
    }
    attempt.target = undefined;
    attempt.deletedTarget = false;
  }
  // Only a page walk reads snapshots; a single-file effect completes by its recorded hash.
  const snapshot = await selectedEffectPage(engine, effect);
  if (!snapshot && effect.data.passing) {
    const { passing, after_slug: _walked, deleted_target_done: done, ...data } = effect.data;
    await requeueEffect(engine, effect, { ...data, waited: passing, ...(done && !passing[effect.data.deleted_target?.relative_path ?? ''] ? { deleted_target_done: true } : {}) }, 'git_detached_head', 30_000);
    return;
  }
  if (!snapshot) {
    // #7089: a page an earlier attempt committed but failed to push may since have been skipped (its file removed or
    // edited), so a walk that ends while the root is ahead of its upstream pushes before it completes.
    const durable = hardened ?? (await gitDurabilityPolicy(binding, root)).durable;
    const pushed = durable && await gitRootAhead(root, opts.signal) ? await pushFor(engine, effect.source_id, opts)(root, opts.signal) : {};
    await (await import('../git/redact-finish.ts')).settleIfRedacted(engine, root, pushed);
    await completeEffect(engine, effect, pushed);
    return;
  }
  attempt.target = snapshot.page.slug;
  const verdict = await mirrorVerdict(engine, effect, attempt, snapshot.page.slug);
  if (verdict === 'handled') return;
  if (await isMetafilePage(engine, effect.source_id, snapshot, binding)) { await skipTarget(engine, effect, snapshot, 'metafile'); return; }
  const keep = effectClaimKeeper(engine, effect, effectRenewalIntervalMs);
  const content = snapshot.page.deleted_at || isSegmentedPage(snapshot.page) ? null : serializePageToMarkdown(snapshot.page, snapshot.tags);
  let file: Awaited<ReturnType<typeof prepareFileTarget>>;
  try {
    // Only the file's comparison with the stored page is needed here, so a segmented page's file is never rendered.
    file = await prepareFileTarget(engine, { ...effect, slug: snapshot.page.slug }, snapshot, content, opts.hostId, { allowMissing: true, between: keep });
  } catch (error) {
    // A segmented page whose fence a withdrawal cannot read whole (page_body_segmented) retries and parks like any failed
    // target, so writer status and doctor list it; only a file that differs from the database is passed by.
    if (!isFileDatabaseDrift(error)) throw error;
    await skipTarget(engine, effect, snapshot, 'file_database_drift');
    return;
  }
  if (!file) throw opError('source_changed', 'The Git binding changed.',
    `Source ${effect.source_id} lost or changed its canonical checkout while this Git effect ran, so page ${snapshot.page.slug} was not committed. Check the owner; the effect resumes once the binding is active again.`,
    { fix: effectStatusFix(effect) });
  const path = file.path;
  if (!existsSync(path)) { await materializeAndAdvance(engine, effect, snapshot, opts.hostId); return; }
  // A repair's Git target commits only the render its preview approved (the mirror refused anything else).
  if (effect.data.approved_file?.slug === snapshot.page.slug && persistenceFileHash(path) !== effect.data.approved_file.expected_sha256) {
    await skipTarget(engine, effect, snapshot, 'preview_changed');
    return;
  }
  if (snapshot.page.deleted_at && existsSync(path)) { await finishPage(engine, effect, snapshot, { reason: 'deleted_page_file_present' }); return; }
  if (!isWriteTargetContained(path, join(root, binding.relative_path))) throw gitTargetEscaped(effect);
  if (isSourceDbOnlySlug(join(root, binding.relative_path), snapshot.page.slug, 'not_db_only')) {
    await finishPage(engine, effect, snapshot, { git: 'skipped', reason: 'db_only' });
    return;
  }
  // A page the mirror passed is committed only when its raw bytes are the mirror's rendering of the page as it is now: the
  // hash the mirror recorded writing at this revision, else the rendering measured now (a segmented page's from its
  // segments, unreadPageFile, never held as one string).
  // #13043: the page's file may hold its own frontmatter lines, never a key or a comment gbrain has not checked.
  const keptHash = (text: string) => keptFileHash(snapshot.page.slug, path, text);
  const mirrored = attempt.gate?.files.get(snapshot.page.slug);
  const rendered = verdict !== 'evidence' || snapshot.page.deleted_at ? undefined : mirrored?.revision === snapshot.revision ? mirrored.hash
    : content === null ? (await unreadPageFile(engine, snapshot, keep)).hash : keptHash(content);
  if (verdict === 'evidence' && (snapshot.page.deleted_at || persistenceFileHash(path) !== rendered)) {
    await skipTarget(engine, effect, snapshot, 'withdrawal_not_mirrored');
    return;
  }
  // #8896: the bytes this walk expects, so its commit is a page write the secret scan skips when the file holds them. A file
  // with a frontmatter edit made outside gbrain that the page does not show is checked like that edit's own commit.
  const editedOutside = content !== null && persistenceFileHash(path) !== sha256(content) && fileShowsMoreSecrets(path, content);
  const expected = editedOutside ? undefined : effect.data.approved_file?.slug === snapshot.page.slug ? effect.data.approved_file.expected_sha256
    : rendered ?? (content === null ? undefined : keptHash(content));
  const relTarget = relative(root, path).split(sep).join('/');
  if (effect.data.targets?.length) {
    const dbPins = await readFreshGitHeadPins(engine, effect.id);
    if (dbPins) effect.data.head_pins = { ...(effect.data.head_pins ?? {}), ...dbPins };
  }
  const v2Pin = effect.data.head_pins && isGitHeadPin(effect.data.head_pins[relTarget]) ? effect.data.head_pins[relTarget] : undefined;
  const result = await publishGitEffect(root, relTarget, opts.signal, hardened, await gitCommitNote(engine, effect), undefined, owner, expected, undefined, v2Pin, pushFor(engine, effect.source_id, opts));
  await notePassing(engine, effect, relTarget, result);
  if (result.reason === 'durability_not_enabled') await completeEffect(engine, effect, result);
  else await finishPage(engine, effect, snapshot, result);
}

/**
 * The chunk model an embedding effect counts as complete under: the explicit
 * model, else the legacy `embedding` column's signature without its trailing
 * `:dimensions`, else the write column's own model.
 */
export function embeddingCompletionModel(column: Pick<ResolvedColumn, 'name' | 'embeddingModel'>, signature: string, model?: string): string | null | undefined {
  return model ?? (column.name === 'embedding' ? signature.slice(0, signature.lastIndexOf(':')) : column.embeddingModel);
}

export async function readEmbeddingEffectProjection(engine: BrainEngine, effect: PersistenceEffect, snapshot: PageSnapshot,
  hostId: string, signature: string, model?: string) {
  return engine.transaction(async tx => {
    await guardEffectSource(tx, effect, hostId);
    const prepared = await readProjectionSnapshot(tx, snapshot.page.slug, effect.source_id);
    if (!prepared || prepared.snapshot.revision !== snapshot.revision || prepared.snapshot.page.id !== snapshot.page.id) {
      throw opError('projection_pending', 'The current text projection is not ready.',
        `Page ${snapshot.page.slug} in source ${effect.source_id} has no current text chunks for revision ${snapshot.revision} yet; the effect worker embeds it once the projection lands. Nothing needs resubmitting.`,
        { fix: effectStatusFix(effect) });
    }
    const column = prepared.embeddingColumn;
    const completion = await tx.readEmbeddingCompletion(snapshot.page.id, { signature, model: embeddingCompletionModel(column, signature, model),
      column, manifest: await chunkManifestReads(engine, tx) });
    // #7172: a vector whose recorded input (#5553: column, model, dimensions, wrapper tier and exact input) is one the
    // current page accepts is current, whatever the page-level signature says; only the stamp is missing, so it is
    // restamped (embedPage) rather than paid for again.
    const target = await embeddingWriteTarget(tx);
    const accepted = (chunk: { chunk_text: string; chunk_source: string | null; embedding_input_hash: string | null }) => chunk.embedding_input_hash !== null
      && target.column.name === column.name && model === undefined
      && acceptedEmbeddingInputHashes(embeddingInputContext(target, prepared.snapshot.page.title, prepared.snapshot.page.corpus_generation ?? null, prepared.chunks),
        prepared.snapshot.page.contextual_retrieval_mode, chunk).includes(chunk.embedding_input_hash);
    const complete = new Set(completion.filter(chunk => chunk.embedded === true && (chunk.stamped === true || accepted(chunk))).map(chunk => chunk.id));
    const pending = prepared.chunks.filter(chunk => !complete.has(chunk.id));
    return { prepared, pending: pending.length && prepared.snapshot.page.contextual_retrieval_mode === 'per_chunk_synopsis' ? prepared.chunks : pending,
      restamp: completion.some(chunk => chunk.stamped !== true) };
  });
}

async function embedPage(engine: BrainEngine, config: GBrainConfig, effect: PersistenceEffect, opts: EffectWorkerOptions, attempt: EffectAttempt): Promise<void> {
  const snapshot = await selectedEffectPage(engine, effect);
  if (!snapshot || snapshot.page.deleted_at) { await finishPage(engine, effect, snapshot); return; }
  attempt.target = snapshot.page.slug;
  if (await mirrorVerdict(engine, effect, attempt, snapshot.page.slug) === 'handled') return;
  if (!targetedWithdrawalEffect(effect) && !effect.data.source_scan && (snapshot.revision !== effect.revision || snapshot.page.id !== effect.data.page_id)) {
    await completeEffect(engine, effect, { embedding: 'superseded', reason: 'revision_changed' }); return;
  }
  if (!effect.data.source_scan && await writerPaidCallsOffNow(engine, () => getWriteRequestById(engine, effect.request_id))) {
    await holdPaidCallsOffPage(engine, [Number(snapshot.page.id)]);
    await finishPage(engine, effect, snapshot, { embedding: 'skipped', reason: 'paid_calls_off' }); return;
  }
  const signature = opts.embedding?.signature ?? currentEmbeddingSignature();
  if (!signature) throw opError('embedding_unconfigured', 'Configure an embedding provider before explicitly retrying.',
    `Page ${snapshot.page.slug} in source ${effect.source_id} was saved but cannot be embedded: this brain has no embedding provider. Pages and keyword search keep working; check embedding readiness and ask the user before configuring a paid provider.`,
    { fix: embeddingsFix() });
  if (isEmbedSkipped(snapshot.page.frontmatter)) { await completeEffect(engine, effect, { embedding: 'skipped', reason: 'embed_skip' }); return; }
  if (!effect.data.source_scan) await embedSavedFacts(engine, config, effect, { id: Number(snapshot.page.id), slug: snapshot.page.slug }, signature, opts, attempt);
  const segmented = await readSegmentedEmbedPage(engine, { id: snapshot.page.id });
  if (segmented) { await embedSegmentedEffect(engine, config, effect, snapshot, segmented, signature, opts, attempt); return; }
  await faultPoint('effect:embedding:page_read', { effectId: effect.id, requestId: effect.request_id, sourceId: effect.source_id });
  // A stale drain or another worker embedding this page finishes first; the projection read below then finds its chunks complete.
  await using pageLease = await acquirePageEmbeddingLease(engine, snapshot.page.id, { signal: opts.signal, whileWaiting: async () => {
    if (!await renewPersistenceEffectClaim(engine, effect, { direct: true })) throw opError('write_claim_lost', 'The embedding claim changed.',
      `Another worker took over the embedding of ${snapshot.page.slug} in source ${effect.source_id}; this attempt stops without installing vectors and the owning claim finishes it.`,
      { fix: effectStatusFix(effect) });
  } });
  if (pageLease.busy) throw pageEmbeddingLeaseUnavailable(snapshot.page.id, false);
  // A write that committed after the page read above leaves no projection at this revision to wait for: the effect is
  // superseded, as when the page read already saw the newer revision; only the effect's own revision still unsealed retries.
  const projection = await readEmbeddingEffectProjection(engine, effect, snapshot, opts.hostId, signature, opts.embedding?.model).catch(async error => {
    if ((error as { code?: string }).code !== 'projection_pending' || targetedWithdrawalEffect(effect) || effect.data.source_scan) throw error;
    const current = await selectedEffectPage(engine, effect);
    if (!current || current.page.deleted_at || (current.revision === effect.revision && current.page.id === effect.data.page_id)) throw error;
    return null;
  });
  if (!projection) { await completeEffect(engine, effect, { embedding: 'superseded', reason: 'revision_changed' }); return; }
  const { prepared } = projection;
  let pending = projection.pending;
  // A large page is metered as a whole under embed.max_usd_per_page (page-embedding-budget.ts).
  const decision = pending.length ? await planPageEmbedding(engine, prepared.snapshot.page, pending, { signature, liftPaidCallsOff: !effect.data.source_scan, trackReservation: trackReservation(attempt) }) : { kind: 'unmetered' as const };
  if (decision.kind === 'held') { await completeEffect(engine, effect, { embedding: 'skipped', reason: 'budget_held' }); return; }
  const grant = decision.kind === 'grant' ? decision.grant : undefined;
  if (grant) pending = pending.filter(chunk => grant.chunkIndexes.has(chunk.chunk_index));
  if (grant && !pending.length) { await grant.settle({ ok: true }); await completeEffect(engine, effect, { embedding: 'skipped', reason: 'budget_capped' }); return; }
  if (pending.length) {
    const lease = new AbortController();
    const signal = opts.signal ? AbortSignal.any([opts.signal, lease.signal]) : lease.signal;
    let renewing: Promise<void> | undefined;
    const renew = () => renewPersistenceEffectClaim(engine, effect, { direct: true }).then(live => {
      if (!live) lease.abort(opError('write_claim_lost', 'The embedding claim changed.',
        `Another worker took over the embedding of ${snapshot.page.slug} in source ${effect.source_id}; this attempt stops without installing vectors and the owning claim finishes it.`,
        { fix: effectStatusFix(effect) }));
    }).catch(error => { lease.abort(embeddingStorageFailure(error)); });
    const interval = setInterval(() => {
      if (!renewing && !signal.aborted) renewing = renew().finally(() => { renewing = undefined; });
    }, effectRenewalIntervalMs);
    interval.unref?.();
    let vectors: (Float32Array | null)[];
    // #4616: a degenerate vector refuses only its own chunk; the usable vectors still install.
    let refused: EmbeddingZeroNormError | undefined;
    // #12110: a failure in the middle keeps the vectors already paid for; the effect then fails, and its retry buys the rest.
    let failure: unknown;
    try {
      await assertEmbeddingEffectEnabled(engine, config);
      if (effect.attempts - (effect.data.embedding_retry_base ?? effect.data.embedding_attempt_base ?? 0) > MAX_RATE_LIMIT_RETRIES) {
        await grant?.settle({ ok: false });
        await exhaustEmbedding(engine, effect, snapshot.page.slug); return;
      }
      if (!opts.embedding) validateEmbeddingCreds();
      opts.signal?.throwIfAborted();
      await renew();
      signal.throwIfAborted();
      vectors = await providerCall(attempt, async () => {
        signal.throwIfAborted();
        await renew();
        signal.throwIfAborted();
        await assertEmbeddingEffectEnabled(engine, config);
      }, () => (opts.embedding?.embed ?? embedBatch)(wrapChunkTextsForStoredMode(prepared.snapshot.page, pending), { abortSignal: signal, maxRetries: 0 }));
      await grant?.settle({ ok: true });
    } catch (error) {
      const paid = paidEmbedInputs(error);
      await grant?.settle(isEmbeddingZeroNormError(error) ? { ok: true } : paid ? { ok: true, completed: paid } : { ok: false }).catch(() => {});
      if (isEmbeddingZeroNormError(error) && error.vectors.length === pending.length) {
        refused = error;
        vectors = error.vectors;
      } else {
        // A synopsis page is rebuilt as a whole on every attempt, so a part of it would be bought again anyway.
        const kept = prepared.snapshot.page.contextual_retrieval_mode === 'per_chunk_synopsis' ? undefined : keptEmbedVectors(error, pending.length);
        if (!kept) throw error;
        failure = error;
        vectors = kept;
      }
    } finally {
      clearInterval(interval);
      await renewing;
    }
    signal.throwIfAborted();
    if (vectors.length !== pending.length || failure === undefined && pending.some((_, index) => !vectors[index]?.length && !refused?.failures.some(f => f.index === index))) {
      throw opError('embedding_unavailable', 'The provider returned an incomplete embedding batch.',
        `No vectors were installed for ${snapshot.page.slug} in source ${effect.source_id}; the effect worker tries again with backoff up to its attempt limit. If it keeps failing, check the embedding provider.`,
        { fix: embeddingsFix() });
    }
    const installed = await engine.transaction(async tx => {
      await guardEffectSource(tx, effect, opts.hostId);
      const claim = await tx.lockEffectClaimRow(effect.id);
      if (claim?.state !== 'running' || claim.execution_token !== effect.execution_token) throw opError('write_claim_lost', 'The embedding claim changed.',
        `Another worker took over the embedding of ${snapshot.page.slug} in source ${effect.source_id}; this attempt installed nothing and the owning claim finishes it.`,
        { fix: effectStatusFix(effect) });
      await tx.lockEmbeddingSwitch();
      await assertEmbeddingEffectEnabled(tx, config);
      signal.throwIfAborted();
      await pageLease.assertHeld(tx);
      // A partially refused page keeps its signature unstamped so `gbrain embed --stale` finds the refused chunks.
      // A partial install (the page changed under the provider call) keeps the vectors whose chunk and input
      // still match and settles like a superseded one: the newer revision's own effect embeds the rest.
      const installed = (await installPageEmbeddings(tx, prepared, pending.map((chunk, i) => ({ chunk_index: chunk.chunk_index,
        chunk_text: chunk.chunk_text, chunk_source: chunk.chunk_source, embedding: vectors[i] ?? undefined, model: opts.embedding?.model })),
      refused || failure !== undefined || grant?.deferred ? undefined : signature)).complete;
      if (installed && refused) {
        // A refused chunk keeps no vector from an earlier convention, and the page reads as not fully embedded.
        const ids = refused.failures.map(f => pending[f.index]?.id).filter((id): id is number => id !== undefined);
        await tx.executeRaw(`UPDATE content_chunks SET ${quoteIdentifier(prepared.embeddingColumn.name)}=NULL,embedded_at=NULL,
          embedded_text_hash=NULL,embedding_input_hash=NULL,embedding_pending_since=COALESCE(embedding_pending_since,now()) WHERE page_id=$1 AND id=ANY($2::int[])`, [prepared.snapshot.page.id, ids]);
        await tx.executeRaw('UPDATE pages SET embedding_signature=NULL WHERE id=$1', [prepared.snapshot.page.id]);
      }
      const whole = installed && !refused && failure === undefined;
      if (whole) await restampIfDemotedToTitleTier(tx, prepared.snapshot.page, snapshot.page.slug, effect.source_id);
      signal.throwIfAborted();
      if (whole) await finishPage(tx, effect, snapshot);
      return installed;
    });
    if (failure !== undefined) throw failure;
    if (installed && refused) {
      // Terminal, never retried: the same input would return the same vector. A scan moves on to its next
      // page; the page keeps no signature, so `gbrain embed --stale` finds it.
      if (targetedWithdrawalEffect(effect) || effect.data.source_scan) await finishPage(engine, effect, snapshot);
      else await failEffect(engine, effect, EMBEDDING_ZERO_NORM);
      return;
    }
    if (!installed) {
      if (targetedWithdrawalEffect(effect) || effect.data.source_scan) throw opError('revision_conflict', 'The page changed while embedding.',
        `Page ${snapshot.page.slug} in source ${effect.source_id} changed while its vectors were computed, so none were installed; the scan embeds the new revision on its next pass.`,
        { fix: effectStatusFix(effect) });
      await completeEffect(engine, effect, { embedding: 'superseded', reason: 'revision_changed' }); return;
    }
    return;
  }
  if (projection.restamp && !(await installPageEmbeddings(engine, prepared, [], signature)).complete) {
    await completeEffect(engine, effect, { embedding: 'superseded', reason: 'revision_changed' }); return;
  }
  await finishPage(engine, effect, snapshot);
}

/**
 * Embeds the facts saved with the page, before its chunks, so the effect completes only once both are done. A provider
 * that is busy or unreachable retries the whole effect; any other failure is logged and leaves the facts to
 * `gbrain embed --stale --facts`, because one bad fact must not keep the page itself out of search.
 */
async function embedSavedFacts(engine: BrainEngine, config: GBrainConfig, effect: PersistenceEffect, page: { id: number; slug: string }, signature: string, opts: EffectWorkerOptions, attempt: EffectAttempt): Promise<void> {
  const { slug } = page;
  const facts: EffectAttempt = {};
  const claimLost = () => opError('write_claim_lost', 'The embedding claim changed.',
    `Another worker took over the embedding of ${slug} in source ${effect.source_id}; this attempt stops without installing vectors and the owning claim finishes it.`,
    { fix: effectStatusFix(effect) });
  const renewClaim = async () => {
    opts.signal?.throwIfAborted();
    if (!await renewPersistenceEffectClaim(engine, effect, { direct: true })) throw claimLost();
  };
  try {
    await embedPageFacts(engine, effect, page, { signature, signal: opts.signal, embedding: opts.embedding, whileWaiting: renewClaim,
      send: (preflight, call) => providerCall(facts, preflight, call),
      beforeCall: async () => {
        await renewClaim();
        await assertEmbeddingEffectEnabled(engine, config);
        if (!opts.embedding) validateEmbeddingCreds();
      },
      assertOwned: async tx => {
        await guardEffectSource(tx, effect, opts.hostId);
        const claim = await tx.lockEffectClaimRow(effect.id);
        if (claim?.state !== 'running' || claim.execution_token !== effect.execution_token) throw claimLost();
      } });
  } catch (error) {
    const lastAttempt = effect.attempts - (effect.data.embedding_retry_base ?? effect.data.embedding_attempt_base ?? 0) >= MAX_RATE_LIMIT_RETRIES;
    if (opts.signal?.aborted || (error instanceof OperationError && (error.code === 'write_claim_lost' || error.code === 'lock_busy'))
      || error instanceof EmbeddingDisabledError || error instanceof EmbeddingCredentialError
      || (!lastAttempt && (isEmbedRetriableError(error) || isTransientNetworkEmbedError(error) || transientDatabaseFailure(error)))) { Object.assign(attempt, facts); throw error; }
    process.stderr.write(`[persistence] phase=embedding reason=page_facts_not_embedded source=${effect.source_id} slug=${slug} code=${error instanceof OperationError ? error.code : 'provider_or_store'}\n`);
  }
  // The page's own requests start afresh: a fact that was sent makes the attempt a paid one, and says nothing about the page's reservation.
  attempt.sentBefore = facts.sentBefore || !callUnsent(facts);
}

/**
 * Wave B: a segmented page's embedding effect embeds only the rows of the
 * occurrences its write added (`data.occurrence_ids`; every stale live row
 * without them), by keyset and without reading the body. Each provider call
 * renews the claim first, and each install re-checks the claim, the source and
 * the embedding switch under the page guard.
 */
async function embedSegmentedEffect(engine: BrainEngine, config: GBrainConfig, effect: PersistenceEffect, snapshot: PageSnapshot,
  page: SegmentedEmbedPage, signature: string, opts: EffectWorkerOptions, attempt: EffectAttempt): Promise<void> {
  await assertEmbeddingEffectEnabled(engine, config);
  if (effect.attempts - (effect.data.embedding_retry_base ?? effect.data.embedding_attempt_base ?? 0) > MAX_RATE_LIMIT_RETRIES) {
    await exhaustEmbedding(engine, effect, snapshot.page.slug); return;
  }
  if (!opts.embedding) validateEmbeddingCreds();
  const claimLost = () => opError('write_claim_lost', 'The embedding claim changed.',
    `Another worker took over the embedding of ${page.slug} in source ${effect.source_id}; this attempt stops without installing vectors and the owning claim finishes it.`,
    { fix: effectStatusFix(effect) });
  const embed = opts.embedding?.embed ?? embedBatch;
  const result = await embedSegmentedPage(engine, page, { signature, liftPaidCallsOff: !effect.data.source_scan, signal: opts.signal, occurrenceIds: effect.data.occurrence_ids,
    whileWaiting: async () => { if (!await renewPersistenceEffectClaim(engine, effect, { direct: true })) throw claimLost(); },
    embedFn: (texts, o) => providerCall(attempt, async () => {
      opts.signal?.throwIfAborted();
      if (!await renewPersistenceEffectClaim(engine, effect, { direct: true })) throw claimLost();
      await assertEmbeddingEffectEnabled(engine, config);
    }, async () => (await embed(texts, { abortSignal: o.abortSignal, maxRetries: 0 })) as Float32Array[]),
    trackReservation: trackReservation(attempt),
    beforeInstall: async tx => {
      await guardEffectSource(tx, effect, opts.hostId);
      const claim = await tx.lockEffectClaimRow(effect.id);
      if (claim?.state !== 'running' || claim.execution_token !== effect.execution_token) throw claimLost();
      await assertEmbeddingEffectEnabled(tx, config);
    } });
  if (result.stopped === 'budget') { await completeEffect(engine, effect, { embedding: 'skipped', reason: 'budget_capped' }); return; }
  if (result.stopped === 'page_moved') { await completeEffect(engine, effect, { embedding: 'superseded', reason: 'revision_changed' }); return; }
  if (result.failure !== undefined) throw result.failure;
  if (result.stopped === 'busy') throw pageEmbeddingLeaseUnavailable(page.id, false);
  const stamp = await resolveProvenanceStamp(engine, signature);
  if (stamp) await stampIfPageProvenanceComplete(engine, page.slug, page.source_id, stamp);
  await finishPage(engine, effect, snapshot);
}

/** One guarded provider call of an embedding attempt, which records on `attempt` whether the checks before it passed. */
function providerCall<T>(attempt: EffectAttempt, preflight: () => Promise<void>, call: () => Promise<T>): Promise<T> {
  return withAIInvocationPreflight(async () => {
    if (attempt.provider === 'entered') attempt.provider = 'checking';
    try { await preflight(); } catch (error) { attempt.databaseStopped = databaseFailure(error) !== undefined; throw error; }
    attempt.provider = 'called';
  }, () => {
    attempt.sentBefore ||= !callUnsent(attempt);
    attempt.provider = 'entered';
    attempt.databaseStopped = false;
    return call();
  });
}

/**
 * GBRA-130 A-13: a scan parks the page that used up its per-page attempts and moves on; a single-page effect, or a
 * scan spending an explicit retry allowance (`embedding_retry_base`, shared by every page), fails.
 */
async function exhaustEmbedding(engine: BrainEngine, effect: PersistenceEffect, target: string): Promise<void> {
  if (perPageBudget(effect)) await parkEffectTarget(engine, effect, 'embedding_attempts_exhausted', target);
  else await failEffect(engine, effect, 'embedding_attempts_exhausted');
}

const scanningEffect = (effect: PersistenceEffect) => targetedWithdrawalEffect(effect) || effect.data.source_scan === true;
const perPageBudget = (effect: PersistenceEffect) => scanningEffect(effect) && effect.data.embedding_retry_base === undefined;

export async function assertEmbeddingEffectEnabled(engine: BrainEngine, config: GBrainConfig | null): Promise<void> {
  assertEmbeddingEnabled(config);
  const disabled = await engine.getConfig('embedding_disabled').catch(error => { throw embeddingStorageFailure(error); });
  const off = switchWord('embedding_disabled', disabled);
  if (disabled !== null && off === undefined) {
    throw opError('embedding_configuration', 'Selected brain embedding_disabled must be true or false.',
      `The brain's embedding_disabled setting is neither true nor false, so embedding is paused. Read it, then have the user set it to true or false with gbrain config set embedding_disabled.`,
      { fix: readFix('Shows the stored embedding_disabled value and the plane it comes from, read-only.', { argv: ['gbrain', 'config', 'get', 'embedding_disabled'] }) });
  }
  assertEmbeddingEnabled({ engine: engine.kind, ...config, embedding_disabled: off === true });
}

function embeddingStorageFailure(error: unknown): unknown {
  if (!transientDatabaseFailure(error)) return error;
  const unavailable = opError('embedding_storage_unavailable', 'Embedding policy or claim storage is temporarily unavailable.',
    'The database did not answer an embedding policy or claim read; no vectors were installed and the effect worker tries again with backoff. If it persists, check database health.',
    { fix: readFix('Checks the brain database connection and schema health, read-only.', { argv: ['gbrain', 'doctor', '--json'] }) });
  return Object.defineProperty(unavailable, 'cause', { value: error });
}

/** The run the spending hook sees for one effect: who wrote the page it works on. */
async function effectSpendRun(engine: BrainEngine, effect: PersistenceEffect): Promise<Parameters<typeof withSpendRun>[0]> {
  const [writer] = readSpendHook() ? await engine.executeRaw<{ principal_kind: string; principal_id: string }>(
    'SELECT principal_kind, principal_id FROM persistence_requests WHERE id=$1::uuid', [effect.request_id]) : [];
  const remote = writer !== undefined && !['local_cli', 'application'].includes(writer.principal_kind);
  return { id: `effect:${effect.id}`, source: effect.source_id, engine, remote, client: remote && writer.principal_kind !== 'local_stdio' ? writer.principal_id : null };
}

/** The transient database error behind an embedding failure, also when embeddingStorageFailure wrapped it. */
function databaseFailure(error: unknown): unknown {
  const source = error instanceof OperationError && error.code === 'embedding_storage_unavailable' ? error.cause : error;
  return transientDatabaseFailure(source) ? source : undefined;
}

/** True while nothing of the attempt's current embed call was sent. */
const callUnsent = (attempt: EffectAttempt) => attempt.provider === undefined || attempt.provider === 'checking';

/**
 * #12167: the spend reservation of one embed call. It counts as held from before its write is sent, since a write whose reply was lost may have
 * landed, until its settlement landed; an attempt that may leave a hold behind is not given back (`attemptUnpaid`). It is settled at most once: grants
 * of a page share one window, so repeating a settlement whose reply was lost could release another's. When the database stops a check between two
 * requests of a call, the reservation is booked, since the earlier requests are paid and a repeat must stay under the page's cap.
 */
const trackReservation = (attempt: EffectAttempt): TrackReservation => async reserve => {
  attempt.reserved = true;
  const decision = await reserve();
  if (decision.kind !== 'grant') { attempt.reserved = false; return decision; }
  let settled = false;
  return { kind: 'grant', grant: { ...decision.grant, settle: async outcome => {
    if (settled) return;
    settled = true;
    await decision.grant.settle(!outcome.ok && attempt.databaseStopped && !callUnsent(attempt) ? { ok: true } : outcome);
    attempt.reserved = false;
  } } };
};

/** Whether the attempt sent nothing to the provider and left no hold on the page's cap. */
const attemptUnpaid = (attempt: EffectAttempt) => callUnsent(attempt) && !attempt.sentBefore && !attempt.reserved;

async function recordFailure(engine: BrainEngine, effect: PersistenceEffect, error: unknown, signal?: AbortSignal, target?: string, derived?: DerivedFailures, tried: EffectAttempt = {}): Promise<void> {
  const code = error instanceof OperationError ? error.code : isLockOpenFailure(error) ? error.code : 'effect_unavailable';
  // Source replacement is final only without recovery. Unknown physical bytes
  // retain their record and continue to block this root for explicit repair.
  if (code === 'source_changed' && !effect.recovery) {
    const [current] = await engine.executeRaw<{ recovering: boolean }>('SELECT recovery IS NOT NULL AS recovering FROM persistence_effects WHERE id=$1', [effect.id]);
    const [source] = await engine.executeRaw<{ incarnation: string; archived: boolean }>('SELECT incarnation,archived FROM sources WHERE id=$1', [effect.source_id]);
    if (!current?.recovering && (!source || source.archived || source.incarnation !== effect.source_incarnation)) { await failEffect(engine, effect, code); return; }
  }
  // The user's spending hook said stop: the work waits an hour, and the wait uses up none of its attempts.
  if (isSpendHookStop(error)) {
    const base = effect.data.embedding_retry_base !== undefined ? 'embedding_retry_base' : 'embedding_attempt_base';
    await requeueEffect(engine, effect, { ...effect.data, ...(effect.kind === 'embedding' ? { [base]: effect.attempts } : {}) }, 'spend_hook_stop', SPEND_HOOK_RETRY_MS);
    return;
  }
  if (effect.kind === 'embedding') {
    if (error instanceof EmbeddingDisabledError || error instanceof EmbeddingCredentialError || code === 'embedding_unconfigured') {
      await completeEffect(engine, effect, { embedding: 'skipped', reason: error instanceof EmbeddingDisabledError ? 'embedding_disabled' : 'embedding_unconfigured' }); return;
    }
    if (code === 'embedding_configuration') {
      await failEffect(engine, effect, 'embedding_configuration'); return;
    }
    // #12167: the attempts bound provider calls. A database that went away, or this process stopping, before one was made spends none: the base moves with the claim. A statement
    // timeout (57014) is charged, since a page whose own read always times out must still end; so is a drop that follows a request or leaves a hold behind.
    const source = databaseFailure(error);
    if (attemptUnpaid(tried) && (signal?.aborted || (source !== undefined && (source as { code?: unknown }).code !== '57014'))) {
      const base = effect.data.embedding_retry_base === undefined ? 'embedding_attempt_base' : 'embedding_retry_base';
      await whenDatabaseAnswers(() => requeueEffect(engine, effect, { ...effect.data, [base]: (effect.data[base] ?? 0) + 1 }, signal?.aborted ? 'embedding_aborted' : code, UNPAID_RETRY_MS), signal);
      return;
    }
    // #7772: the guard marks whatever the invocation preflight throws as a refusal, the stop signal's abort included; a stopped consumer retries below,
    // and so does an attempt whose own checks lost the database: its batch is booked. A guard inherited from the caller's job ends the effect, since its batch was released.
    if ((!tried.databaseStopped && code !== 'embedding_storage_unavailable' && !signal?.aborted && isAIInvocationPolicyError(error)) || (error as { tag?: string } | null)?.tag === 'BUDGET_EXHAUSTED') {
      await failEffect(engine, effect, 'embedding_budget_refused'); return;
    }
    if (!signal?.aborted && normalizeAIError(error) instanceof AIConfigError) {
      await failEffect(engine, effect, 'embedding_configuration'); return;
    }
    const attempt = effect.attempts - (effect.data.embedding_retry_base ?? effect.data.embedding_attempt_base ?? 0);
    // GBRA-130 A-13: a page the provider keeps refusing is parked once its budget (or a retry's single attempt) is spent and the scan moves on;
    // provider throttling and run-scoped failures stay effect-wide.
    const scanTarget = target !== undefined && perPageBudget(effect) ? target : undefined;
    if (scanTarget !== undefined && (attempt >= MAX_RATE_LIMIT_RETRIES || effect.data.retry_slugs?.includes(scanTarget)) && !signal?.aborted
      && !isEmbedRetriableError(error) && classifyItemFailure(error).scope === 'item') {
      await parkEffectTarget(engine, effect, code, scanTarget); return;
    }
    if (attempt >= MAX_RATE_LIMIT_RETRIES) {
      await failEffect(engine, effect, 'embedding_attempts_exhausted'); return;
    }
    const reason = signal?.aborted ? 'embedding_aborted' : code;
    const delay = isEmbedRetriableError(error) ? rateLimitDelayMs(error instanceof Error ? error.message : '', attempt - 1, Math.random, { error })
      : transientBackoffMs(attempt - 1);
    await retryEffect(engine, effect, reason, delay); return;
  }
  if (code === 'git_detached_head') { await requeueEffect(engine, effect, effect.data, code, 30_000); return; }
  if (code === 'writer_busy') { await retryBusyEffect(engine, effect); return; }
  if (CONTENTION_CODES.includes(code)) { await retryEffect(engine, effect, code, 250); return; }
  // A lost connection, a failed transaction or an abort is never the effect's own failure (GBRA-130); for links and
  // facts-backstop effects neither is a run-scoped refusal.
  // An abort is this process stopping, so nothing needs to recover: whoever claims next may start at once.
  const derivedKind = DERIVED_KINDS.includes(effect.kind);
  // #13794: a stopping process interrupted it, so whoever runs next (this command's own last pass included) need not wait.
  if (signal?.aborted && (effect.kind === 'git' || effect.kind === 'withdrawal-mirror')) { await retryEffect(engine, effect, code, 0); return; }
  const classified = classifyItemFailure(error);
  const runScoped = classified.scope !== 'item' && (derivedKind || !(error instanceof OperationError));
  if (DEPENDENCY_CODES.includes(code) || signal?.aborted || runScoped || (!derivedKind && transientDatabaseFailure(error))) {
    await retryEffect(engine, effect, code, signal?.aborted ? 0 : 30_000); return;
  }
  if (derivedKind) {
    const failureCode = error instanceof OperationError || classified.code === 'internal' ? code : classified.code;
    if (!derived) { await countDerivedFailure(engine, effect, failureCode); return; }
    derived.run.record(String(effect.id), error);
    derived.counted.push({ effect, code: failureCode });
    return;
  }
  const [current] = await engine.executeRaw<{ recovering: boolean }>('SELECT recovery IS NOT NULL AS recovering FROM persistence_effects WHERE id=$1', [effect.id]);
  if (current?.recovering) { await retryEffect(engine, effect, code, 30_000); return; }
  // GBRA-133: a target a .gitignore rule excludes fails the same way on every attempt; it parks at once, naming the rule.
  // #295631: so does one the user's own Git hook refused, naming the hook and what it said.
  if (code === 'git_target_ignored' || code === 'git_hook_refused' || code === 'upstream_rewritten' || code === 'git_target_changed') { await parkEffectTarget(engine, effect, code, target, (error as OperationError).detail, tried.deletedTarget); return; }
  // A retried parked target has exactly one authorized attempt; otherwise the
  // counter only accumulates while the same target keeps failing.
  const prior = target !== undefined && effect.data.retry_slugs?.includes(target) ? PARK_AFTER_FAILURES - 1
    : effect.data.failing_target === target ? effect.data.target_failures ?? 0 : 0;
  const failures = prior + 1;
  if (failures < PARK_AFTER_FAILURES) {
    await requeueEffect(engine, effect, { ...effect.data, target_failures: failures, ...(target === undefined ? {} : { failing_target: target }) }, code, 30_000);
    return;
  }
  await parkEffectTarget(engine, effect, code, target, undefined, tried.deletedTarget);
}

/** Effects whose work is derived from a committed page: they count failures without a target and end terminal at the cap. */
const DERIVED_KINDS: readonly string[] = ['links', 'facts-backstop'];

/** GBRA-130 A-11: one pass's counted links and facts-backstop failures, settled when the pass ends unless the pass looks systemic. */
interface DerivedFailures { run: ItemRun; counted: Array<{ effect: PersistenceEffect; code: string }> }

/**
 * A links or facts-backstop failure counts toward PARK_AFTER_FAILURES. At the cap a links effect completes as
 * skipped with the code (its edges are derived; `gbrain extract --stale` recovers them) and a facts-backstop effect
 * fails with it (`gbrain sources writer retry-effects` authorizes one more attempt).
 */
async function countDerivedFailure(engine: BrainEngine, effect: PersistenceEffect, code: string): Promise<void> {
  const failures = (effect.data.target_failures ?? 0) + 1;
  if (failures < PARK_AFTER_FAILURES) { await requeueEffect(engine, effect, { ...effect.data, target_failures: failures }, code, 30_000); return; }
  if (effect.kind === 'links') await completeEffect(engine, effect, { links: 'skipped', reason: code });
  else await failEffect(engine, effect, code);
}

/** A pass where most links and facts-backstop effects failed counts none of them: each retries as `item_failures_systemic`. */
async function settleDerivedFailures(engine: BrainEngine, derived: DerivedFailures): Promise<void> {
  const systemic = derived.run.systemic();
  for (const { effect, code } of derived.counted.splice(0)) {
    if (systemic) await retryEffect(engine, effect, 'item_failures_systemic', 30_000);
    else await countDerivedFailure(engine, effect, code);
  }
}

/** Waits that say nothing about the target never count toward parking. */
export const CONTENTION_CODES = ['projection_pending', 'revision_conflict', 'writer_busy', 'writer_pool_capacity', 'git_index_locked', 'publication_pending'];
// #6305: writer_lock_unavailable is this process failing to open the lock file, not the effect failing; it never parks the effect.
const DEPENDENCY_CODES = ['publish_secret_rebuild_unbounded', 'recovery_required', 'owner_marker_missing', 'owner_unavailable', 'write_claim_lost', 'queue_capacity', 'write_quota_exhausted', 'write_capacity_backpressure', 'writer_lock_unavailable'];

/**
 * A scan sets its failing target aside and moves on; a single-target effect,
 * or a failure outside any target, parks the whole effect. Parked work stays
 * retained until `gbrain sources writer retry-effects` authorizes another attempt.
 */
async function parkEffectTarget(engine: BrainEngine, effect: PersistenceEffect, code: string, target: string | undefined, rule?: string, deletedTarget?: boolean): Promise<void> {
  const { target_failures: _failures, failing_target: _target, retry_slugs: retrying = [], ...data } = effect.data;
  // #295631: a refused push refuses every page's commits alike, so the walk stops there instead of asking the hook once per page.
  const scanning = target !== undefined && scanningEffect(effect) && !pushRefused(code, rule);
  const parked = [...(effect.data.parked ?? []), { ...(target ?? effect.data.slug ? { slug: target ?? effect.data.slug } : {}), error_code: code, ...(rule ? { rule } : {}) }];
  if (!scanning) { await parkEffect(engine, effect, { ...data, ...(retrying.length ? { retry_slugs: retrying } : {}), parked }); return; }
  if (deletedTarget) {
    // Park page A's deleted_target and mark it done so the v2 walk still commits/pushes derived target pages B,
    // while keeping any remaining retry_slugs intact.
    const remaining = retrying.filter(slug => slug !== target);
    await requeueEffect(engine, effect, {
      ...data,
      deleted_target_done: true,
      parked,
      ...(remaining.length ? { retry_slugs: remaining, target_failures: PARK_AFTER_FAILURES - 1 } : {}),
    }, code, 0);
    return;
  }
  const remaining = retrying.filter(slug => slug !== target);
  // An embedding scan's next page starts with a full attempt budget, as when the cursor advances.
  await requeueEffect(engine, effect, { ...data, parked, ...(effect.kind === 'embedding' ? { embedding_attempt_base: effect.attempts } : {}),
    ...(retrying.includes(target) ? {} : { after_slug: target }),
    ...(remaining.length ? { retry_slugs: remaining, target_failures: PARK_AFTER_FAILURES - 1 } : {}) }, code, 0);
}

/** GBRA-133: how long one effect pass waits for a contended worktree before its effects back off as writer_busy. */
const EFFECT_LOCK_WAIT_MS = 5_000;
/** #5530: at most this many single-file Git effects share one commit. */
const GIT_GROUP_SIZE = 100;
/** A short Git group yields to queued publications at most this many claims, GIT_YIELD_MS apart. */
const GIT_YIELD_ATTEMPTS = 20;
const GIT_YIELD_MS = 250;

/**
 * Claims one effect recovery and finishes it forward (`recoverEffectPublication`); a failure is recorded on the effect,
 * whose record stays. The caller holds the worktree's native lock: any old process holding it has exited, so no lease
 * timeout is needed and no second process can steal this claim. Returns the claimed row, or undefined when the effect
 * no longer holds a recovery record.
 */
export async function claimAndRecoverEffect(engine: BrainEngine, id: string | number, hostId: string,
  hooks: Parameters<typeof recoverEffectPublication>[3] = {}): Promise<PersistenceEffect | undefined> {
  let claimed: PersistenceEffect | undefined;
  try {
    const token = randomUUID();
    [claimed] = await engine.executeRaw<PersistenceEffect>(`UPDATE persistence_effects SET state='running',execution_token=$2::uuid,claim_owner=$3::text::jsonb,
      claim_expires_at=now()+interval '2 minutes',attempts=attempts+1,updated_at=now() WHERE id=$1 AND recovery IS NOT NULL AND ${PERSISTENCE_PROTOCOL_PREDICATE} RETURNING *`, [id, token, effectClaimStamp(token)]);
    if (claimed) await recoverEffectPublication(engine, claimed, hostId, { ...hooks, between: hooks.between ?? effectClaimKeeper(engine, claimed, effectRenewalIntervalMs) });
  } catch (error) { if (claimed) await recordFailure(engine, claimed, error); }
  return claimed;
}

/**
 * Bounded, idempotent work. Recovery obtains kernel exclusion before a DB claim.
 * Resolves with the number of effects attempted, so a caller can keep draining.
 */
export async function runPersistenceEffects(engine: BrainEngine, config: GBrainConfig, opts: EffectWorkerOptions): Promise<number> {
  requireLegacyPart5Sql(engine, 'hasRearmableTargets');
  // #6696 (A1): every request whose effect this pass claimed is trued up after the pass, outside the settling transactions.
  const touched = new Set<string>();
  const derived: DerivedFailures = { run: new ItemRun('effects.derived_retry_budget'), counted: [] };
  const waited = new Set<string>();
  try { return await runEffectPass(engine, config, opts, touched, derived, waited); }
  finally {
    for (const path of waited) clearWaiting(path);
    await settleDerivedFailures(engine, derived).catch(() => { /* an unsettled claim expires and the effect is claimed again */ });
    await (async () => { if (await hasRearmableTargets(engine, [...touched])) await engine.transaction(tx => rearmWithheldTargets(tx, [...touched])); })()
      .catch(() => { /* idempotent; the next pass touching the request retries it */ });
    await trueUpRequests(engine, touched).catch(() => { /* idempotent; the next settlement of the request retries it */ });
  }
}

/**
 * The effect-side twin of the consumer's #6712 release: a pass whose claim loop or deferred flush lost its database
 * connection (a pooler drop, a failover) gives back the git effects it claimed and had not finished, as soon as the database answers
 * again, so the next pass claims them at once instead of waiting out their 2-minute lease. Fenced on each claim's token,
 * so an effect another worker took over is untouched. Stops after 30 s or on abort, checked between claims, leaving the
 * rest to their lease as before; a retry resumes after the last claim given back.
 */
async function releaseAfterConnectionLoss(engine: BrainEngine, effects: PersistenceEffect[], signal?: AbortSignal): Promise<void> {
  let next = 0;
  await whenDatabaseAnswers(async live => {
    for (; next < effects.length && live(); next++) await retryEffect(engine, effects[next]!, 'database_contention', 0);
  }, signal).catch(() => {});
}

/** Runs `settle` once the database answers again, trying for 30 s; past that, or on abort, it throws the last failure and the claims are left to their lease. */
async function whenDatabaseAnswers(settle: (live: () => boolean) => Promise<unknown>, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + 30_000;
  const live = () => !signal?.aborted && Date.now() < deadline;
  for (let attempt = 0; ; attempt++) {
    let failure: unknown;
    try { await settle(live); return; }
    catch (error) { if (!transientDatabaseFailure(error) || !live()) throw error; failure = error; }
    await new Promise(resolve => setTimeout(resolve, Math.min(2000, 250 * 2 ** attempt)));
    if (!live()) throw failure;
  }
}
/** #12167: the wait before an embedding effect that lost the database before its provider call is claimed again. */
const UNPAID_RETRY_MS = 5_000;

function collectBatchHeadPins(targets: ReadonlyArray<{ path: string; effect: PersistenceEffect }>): Map<string, GitHeadPin | 'conflict'> {
  const pins = new Map<string, GitHeadPin | 'conflict'>();
  for (const t of targets) {
    if (!isGitHeadPin(t.effect.data.head_pin)) continue;
    const prev = pins.get(t.path);
    if (prev === undefined) pins.set(t.path, t.effect.data.head_pin);
    else if (prev === 'conflict' || !sameGitHeadPin(prev, t.effect.data.head_pin)) pins.set(t.path, 'conflict');
  }
  return pins;
}

/** The effects a pass committed, by checkout, still to be pushed. */
type Unpushed = Map<string, { binding: WorktreeBinding; items: { effect: PersistenceEffect; outcome: Record<string, unknown>; target?: string }[] }>;

/** The end of a pass: one push per checkout, whose outcome completes every effect committed there. */
async function pushCommitted(engine: BrainEngine, opts: EffectWorkerOptions, unpushed: Unpushed, skipping: Map<string, string>, takeLock: (binding: WorktreeBinding) => ReturnType<typeof acquireWorktree>): Promise<void> {
  for (const [root, { binding, items }] of unpushed) {
    let pushed: Awaited<ReturnType<typeof pushGitRoot>> | undefined;
    let failure: unknown;
    let lock: Awaited<ReturnType<typeof acquireWorktree>> = null;
    try {
      lock = await takeLock(binding);
      if (!lock) throw writerBusy(items[0]!.effect);
      const turnedOff = new Map<string, Awaited<ReturnType<typeof gitTurnedOff>>>();
      for (const id of new Set(items.map(item => item.effect.source_id))) turnedOff.set(id, await gitTurnedOff(engine, id, await getWorktreeBinding(engine, id, opts.hostId)));
      // A push takes the whole branch: while one source of this checkout still pushes, every commit goes along and says so.
      if ([...turnedOff.values()].every(off => off)) {
        skipping.set(binding.worktree_id, root);
        for (const { effect, outcome, target } of items) {
          const off = turnedOff.get(effect.source_id)!;
          try { await completeEffect(engine, effect, { ...outcome, push: off.push, reason: off.reason }); }
          catch (error) { await recordFailure(engine, effect, error, opts.signal, target); }
        }
        continue;
      }
      pushed = await pushFor(engine, items[0]!.effect.source_id, opts)(root, opts.signal);
    } catch (error) { failure = error; } finally { await lock?.release(); }
    await (await import('../git/redact-finish.ts')).settleIfRedacted(engine, root, pushed);
    for (const { effect, outcome, target } of items) {
      try {
        if (!pushed) throw failure;
        await completeEffect(engine, effect, { ...outcome, ...pushed });
      } catch (error) { await recordFailure(engine, effect, error, opts.signal, target); }
    }
  }
}

async function runEffectPass(engine: BrainEngine, config: GBrainConfig, opts: EffectWorkerOptions, touched: Set<string>, derived: DerivedFailures,
  waited: Set<string>): Promise<number> {
  const limit = Math.max(1, Math.min(opts.limit ?? 2, 20));
  // GBRA-133: a Git or mirror effect waits for a contended worktree (other processes yield to it after a grace) instead of
  // trying once per claim; a root this pass already waited out is tried once, so one busy root costs the pass one wait.
  const stalled = new Set<string>();
  const takeLock = async (binding: WorktreeBinding) => {
    const path = binding.coordination_path ?? '';
    if (stalled.has(path)) return acquireWorktree(binding, 0, undefined, engine);
    waited.add(path);
    const lock = await acquireWorktreeWaiting(binding, engine, opts.lockWaitMs ?? EFFECT_LOCK_WAIT_MS, opts.signal);
    if (!lock) stalled.add(path);
    return lock;
  };
  await resumeGatedMirrors(engine, opts.hostId);
  const recoveries = await selectEffectRecoveries(engine, opts.hostId, limit);
  let attempted = 0;
  for (const recovery of recoveries) {
    if (opts.signal?.aborted) return attempted;
    const binding = await getWorktreeBinding(engine, recovery.source_id, opts.hostId);
    if (!binding) continue;
    const lock = await acquireWorktree(binding, 0, undefined, engine);
    if (!lock) continue;
    try {
      const claimed = await claimAndRecoverEffect(engine, recovery.id, opts.hostId, { boundary: opts.boundary });
      if (claimed) { attempted++; touched.add(claimed.request_id); }
    } finally { await lock.release(); }
  }
  const run = async (claimed: PersistenceEffect, binding: WorktreeBinding | null, hardened?: boolean) => {
    let effect = claimed;
    const attempt: EffectAttempt = {};
    let lock: Awaited<ReturnType<typeof acquireWorktree>> = null;
    // A single-file git effect in a repository without the durability hook
    // runs no git command and only records its outcome: acquiring the lock
    // still proves the owned root, but it is not held while recording.
    const recordOnly = effect.kind === 'git' && hardened === false && !targetedWithdrawalEffect(effect) && !effect.data.source_scan;
    try {
      if (effect.worktree_id && !['embedding', 'facts-backstop', 'links'].includes(effect.kind)) {
        if (!binding) throw ownerUnavailable(effect);
        lock = await takeLock(binding);
        if (!lock) throw writerBusy(effect);
        if (recordOnly) { await lock.release(); lock = null; }
        else if (hardened && (await getWorktreeBinding(engine, effect.source_id, opts.hostId))?.git_durability === 'disabled') { hardened = false; skipping.set(binding.worktree_id, binding.local_path!); }
      }
      await engine.transaction(async tx => {
        await guardEffectSource(tx, effect, opts.hostId);
        if (effect.worktree_id) {
          // GST-1644: an effect that runs without the worktree lock can meet another writer's publication in flight (its
          // claim live, or committed with its record not yet cleared); that is contention, not a recovery.
          const [blocked] = await tx.executeRaw<{ publishing: boolean | null }>(`SELECT bool_and(state='running' AND claim_expires_at>now()
            OR state IN ('committed','conflict','failed','cancelled')) AS publishing FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL`, [effect.worktree_id]);
          if (blocked?.publishing === true && !lock) throw writerBusy(effect);
          if (blocked && blocked.publishing !== null) throw recoveryFirst(effect);
        }
      }, { pipelineFirst: isPersistenceDeclaration });
      effect = await upgradeWithdrawalEffect(engine, effect, opts.hostId);
      if (effect.kind === 'git' || effect.kind === 'embedding') attempt.gate = (await mirrorGates(engine, [effect.request_id])).get(effect.request_id);
      if (effect.kind === 'withdrawal-mirror') await mirrorPage(engine, effect, binding, opts, attempt);
      else if (effect.kind === 'git') await gitPage(engine, effect, binding, opts, attempt, hardened, lock);
      else await withSpendRun(await effectSpendRun(engine, effect), () => withAIAttribution({ request_id: effect.request_id, effect: effect.kind }, () => effect.kind === 'facts-backstop'
        ? dispatchFactsBackstopEffect(engine, effect, opts.hostId)
        : effect.kind === 'links' ? runLinksEffect(engine, effect, opts.hostId)
          : embedPage(engine, config, effect, opts, attempt)));
      if (DERIVED_KINDS.includes(effect.kind)) derived.run.succeed();
    } catch (error) { await recordFailure(engine, effect, error, opts.signal, attempt.target, derived, attempt); }
    finally { await lock?.release(); }
  };
  // A git effect first needs its durability probe (git child processes, one
  // probe per root per run). The probe runs while the rest of the batch
  // proceeds; git effects then run in claim order, never holding a worktree
  // lock while they wait for it.
  //
  // #5530: a claimed single-file git effect brings up to 99 more ready
  // single-file git effects of its worktree. Under the worktree lock each path
  // is validated as before, the group makes one commit, and every
  // root pushes once at the end of the pass. A path failure fails only its
  // effect; a push failure leaves the whole group retryable (the next pass
  // finds nothing to commit and pushes once). Nothing holds a lock or a
  // database connection while waiting.
  // #6210: each cached probe settles to a value, so a failed probe is never an
  // unhandled rejection while it waits in the map; it fails every effect it covers.
  type DurabilityProbe = { durable: boolean } | { error: unknown };
  const probes = new Map<string, Promise<DurabilityProbe>>();
  const deferred: { effects: PersistenceEffect[]; binding: WorktreeBinding; hardened: Promise<DurabilityProbe> }[] = [];
  const unpushed: Unpushed = new Map();
  // The worktrees, with their roots, where this round records an effect as skipped because Git is off.
  const skipping = new Map<string, string>();
  const catchUpSkipped = async () => {
    for (const [worktreeId, root] of skipping) if (await catchUpIfTurnedOn(engine, opts.hostId, worktreeId)) probes.delete(root);
    skipping.clear();
  };
  const commitGroup = async (effects: PersistenceEffect[], binding: WorktreeBinding & { local_path: string }) => {
    // A group yields to publications still queued for its worktree: a serial
    // producer (the grandfather step) publishes ahead and its Git work arrives
    // as one group, and a write admitted behind a backlog of full groups takes
    // the worktree lock between groups instead of after the whole backlog.
    // Each yield is a claim, so attempts bound the delay under a steady stream of writes.
    // The pass before a command exits doesn't yield: this process claims none of them any more.
    if (!opts.checkoutOnly && effects.every(effect => effect.attempts <= GIT_YIELD_ATTEMPTS)) {
      const [pending] = await engine.executeRaw<{ pending: boolean }>(`SELECT EXISTS(SELECT 1 FROM persistence_requests
        WHERE worktree_id=$1::uuid AND state IN ('queued','running')) AS pending`, [effects[0]!.worktree_id]);
      if (pending?.pending) {
        await engine.executeRaw(`UPDATE persistence_effects e SET state='queued',execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL,error_code='publication_pending',
          next_attempt_at=now()+($2::double precision*interval '1 millisecond'),updated_at=now()
          FROM jsonb_to_recordset($1::text::jsonb) AS t(id bigint,token uuid)
          WHERE e.id=t.id AND e.execution_token=t.token AND ${PERSISTENCE_PROTOCOL_PREDICATE}`,
        [JSON.stringify(effects.map(effect => ({ id: String(effect.id), token: effect.execution_token }))), GIT_YIELD_MS]);
        return;
      }
    }
    let lock: Awaited<ReturnType<typeof acquireWorktree>> = null;
    let gates: Map<string, MirrorGate>;
    try {
      gates = await mirrorGates(engine, effects.map(effect => effect.request_id));
      lock = await takeLock(binding);
      if (!lock) throw writerBusy(effects[0]!);
    } catch (error) {
      for (const effect of effects) await recordFailure(engine, effect, error, opts.signal);
      return;
    }
    const targets: { effect: PersistenceEffect; path: string; attempt: EffectAttempt }[] = [];
    // G2 (git-door.ts): a strict source's file was committed with its publication; its effect only joins the push.
    const committedAtPublication: PersistenceEffect[] = [];
    const turnedOff = new Map<string, Awaited<ReturnType<typeof gitTurnedOff>>>();
    let reclaimed = false;
    try {
      for (const effect of effects) {
        const attempt: EffectAttempt = { gate: gates.get(effect.request_id) };
        try {
          // Sources sharing a worktree have their own relative roots: validate each path against its own binding.
          const own = await engine.transaction(async tx => {
            const guarded = await guardEffectSource(tx, effect, opts.hostId);
            const blocked = await tx.executeRaw('SELECT id FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL LIMIT 1', [effect.worktree_id]);
            if (blocked.length) throw recoveryFirst(effect);
            return guarded;
          });
          if (!own?.local_path || own.local_path !== binding.local_path) throw opError('source_changed', 'The effect canonical binding changed.',
            `Source ${effect.source_id}'s canonical checkout no longer matches the worktree this Git group is committing, so its file was left out. Check the owner; the effect resumes under the current binding.`,
            { fix: effectStatusFix(effect) });
          if (!turnedOff.has(effect.source_id)) turnedOff.set(effect.source_id, await gitTurnedOff(engine, effect.source_id, own));
          const off = turnedOff.get(effect.source_id);
          if (off) { skipping.set(binding.worktree_id, binding.local_path); await completeEffect(engine, effect, off); continue; }
          if (effect.data.push_only === true) { committedAtPublication.push(effect); continue; }
          const path = await singleFileGitTarget(engine, effect, { ...own, local_path: own.local_path }, attempt, opts.signal);
          if (path !== null) targets.push({ effect, path, attempt });
        } catch (error) { await recordFailure(engine, effect, error, opts.signal, attempt.target); }
      }
      const notes = new Map<string, GitCommitNote>();
      for (const { effect, path } of targets) { const note = await gitCommitNote(engine, effect); if (note) notes.set(path, note); }
      const commits = new Map<string, string>();
      const headPins = collectBatchHeadPins(targets);
      const outcomes = targets.length ? await commitGitTargets(binding.local_path, targets.map(t => t.path), opts.signal, notes,
        { writerLock: lock, onReclaim: () => { reclaimed = true; } },
        new Map(targets.flatMap(t => t.effect.data.expected_hash === undefined ? [] : [[t.path, t.effect.data.expected_hash] as const])), commits,
        headPins.size ? headPins : undefined) : new Map();
      const pending = unpushed.get(binding.local_path) ?? { binding, items: [] };
      // #7089: an absent target whose removal an earlier attempt committed (its push failed) joins the push like an
      // unchanged one while the root is ahead of its upstream; on a root that is not ahead it completes without a push.
      const ahead = [...outcomes.values()].some(outcome => !(outcome instanceof OperationError) && outcome.reason === 'target_absent')
        && await gitRootAhead(binding.local_path, opts.signal);
      for (const { effect, path, attempt } of targets) {
        const outcome = outcomes.get(path)!;
        if (outcome instanceof OperationError) await recordFailure(engine, effect, outcome, opts.signal, attempt.target);
        else if (outcome.detached) { effect.data.waited = { [path]: outcome.detached }; await recordFailure(engine, effect, detachedHead(binding.local_path), opts.signal, attempt.target); }
        else if (outcome.reason === 'target_absent' && !ahead) await completeEffect(engine, effect, outcome);
        else pending.items.push({ effect, outcome: commits.has(path) ? { ...outcome, commit: commits.get(path) } : outcome, target: attempt.target });
      }
      for (const effect of committedAtPublication) pending.items.push({ effect, outcome: { git: 'committed', at: 'publication' } });
      if (pending.items.length) unpushed.set(binding.local_path, pending);
    } catch (error) {
      for (const { effect, attempt } of targets) await recordFailure(engine, effect, error, opts.signal, attempt.target);
    } finally {
      // #6932: the reclaimed lock may have parked earlier effects of this worktree; they get one more attempt.
      if (reclaimed) await retryIndexLockParks(engine, effects[0]!.worktree_id!);
      await lock.release();
    }
  };
  // A group of single-file Git effects in a root without the durability hook
  // runs no git command: each effect only records its outcome. The group takes
  // each root's lock once, guards each source incarnation once, validates every
  // path as before and records the plain outcomes in one statement, instead of
  // a lock, a guard transaction and an update per effect.
  const recordGroup = async (effects: PersistenceEffect[], first: WorktreeBinding) => {
    const bindings = new Map<string, WorktreeBinding | null>([[effects[0]!.source_id, first]]);
    const roots = new Map<string, unknown>();
    const guards = new Map<string, unknown>();
    const mirrors = new Map<string, boolean>();
    const recorded: { effect: PersistenceEffect; target?: string }[] = [];
    let gates: Map<string, MirrorGate>;
    try { gates = await mirrorGates(engine, effects.map(effect => effect.request_id)); }
    catch (error) { for (const effect of effects) await recordFailure(engine, effect, error, opts.signal); return; }
    for (const effect of effects) {
      const attempt: EffectAttempt = { gate: gates.get(effect.request_id) };
      try {
        let binding = bindings.get(effect.source_id);
        if (binding === undefined) bindings.set(effect.source_id, binding = await getWorktreeBinding(engine, effect.source_id, opts.hostId));
        if (!binding) throw ownerUnavailable(effect);
        const root = binding.local_path ?? '';
        if (!roots.has(root)) {
          const lock = await acquireWorktree(binding, 0, undefined, engine).catch(error => ({ error }));
          if (lock && 'release' in lock) await lock.release();
          roots.set(root, lock ? 'error' in lock ? lock.error : null : writerBusy(effect));
        }
        if (roots.get(root)) throw roots.get(root);
        const key = `${effect.source_id}\0${effect.source_incarnation}`;
        if (!guards.has(key)) guards.set(key, await engine.transaction(async tx => {
          await guardEffectSource(tx, effect, opts.hostId);
          const blocked = await tx.executeRaw('SELECT id FROM persistence_requests WHERE worktree_id=$1::uuid AND recovery IS NOT NULL LIMIT 1', [effect.worktree_id]);
          if (blocked.length) throw recoveryFirst(effect);
          return null;
        }, { pipelineFirst: isPersistenceDeclaration }).catch(error => error ?? new Error('effect guard failed')));
        if (guards.get(key)) throw guards.get(key);
        if (!binding.local_path) { await completeEffect(engine, effect, { git: 'skipped', reason: 'no_repo_configured' }); continue; }
        if (!mirrors.has(effect.source_id)) mirrors.set(effect.source_id, await sourceMirrorReadOnly(engine, effect.source_id));
        if (mirrors.get(effect.source_id)) { await completeEffect(engine, effect, { git: 'skipped', reason: 'mirror_read_only' }); continue; }
        if (await singleFileGitTarget(engine, effect, { ...binding, local_path: binding.local_path }, attempt) !== null) recorded.push({ effect, target: attempt.target });
      } catch (error) { await recordFailure(engine, effect, error, opts.signal, attempt.target); }
    }
    if (!recorded.length) return;
    try {
      for (const { effect } of recorded) await faultPoint(EFFECT_FAULT_POINTS.git, { effectId: effect.id, requestId: effect.request_id, sourceId: effect.source_id });
      await engine.executeRaw(`UPDATE persistence_effects e SET
        state=CASE WHEN jsonb_array_length(COALESCE(e.data->'parked','[]'::jsonb))>0 THEN 'failed' ELSE 'committed' END,
        error_code=CASE WHEN jsonb_array_length(COALESCE(e.data->'parked','[]'::jsonb))>0 THEN 'targets_parked' END,
        data=e.data-'retry_slugs'-'target_failures'-'failing_target'-'busy_retries'-'busy_since'-'busy_at',execution_token=NULL,claim_expires_at=NULL,claim_owner=NULL,
        outcome=$2::text::jsonb,updated_at=now()
        FROM jsonb_to_recordset($1::text::jsonb) AS t(id bigint,token uuid)
        WHERE e.id=t.id AND e.execution_token=t.token AND e.recovery IS NULL AND ${PERSISTENCE_PROTOCOL_PREDICATE}`,
      [JSON.stringify(recorded.map(({ effect }) => ({ id: String(effect.id), token: effect.execution_token }))), JSON.stringify(DURABILITY_NOT_ENABLED)]);
    } catch (error) { for (const { effect, target } of recorded) await recordFailure(engine, effect, error, opts.signal, target); }
  };
  // A deferred effect that requeues itself (a page walk advancing its cursor,
  // or work unblocked by an earlier effect) is claimable again after the flush.
  let shared: boolean | undefined;
  for (;;) {
    let setAside: PersistenceEffect | null = null;
    try {
      while (attempted < limit && !opts.signal?.aborted) {
        setAside = null;
        const effect = await claimPersistenceEffect(engine, opts.hostId, opts.deadOwners, opts.checkoutOnly);
        if (!effect) break;
        setAside = effect;
        attempted++;
        touched.add(effect.request_id);
        let binding: WorktreeBinding | null = null;
        try {
          if (effect.worktree_id && !['embedding', 'facts-backstop', 'links'].includes(effect.kind)) binding = await getWorktreeBinding(engine, effect.source_id, opts.hostId);
          // #7671: another computer with this host id holds the folder, so its writer does this work.
          if (binding) shared ??= engine.kind === 'postgres' && await hostHasAdoption(engine, opts.hostId);
          if (binding && writesElsewhere(binding, shared === true)) { noteWorktreeWork(engine, binding.worktree_id, false); await retryEffect(engine, effect, 'owner_unavailable', 1_000); continue; }
        } catch (error) { await recordFailure(engine, effect, error, opts.signal); continue; }
        if (effect.kind === 'git' && binding?.local_path) {
          const root = binding.local_path;
          // #5182: the binding's recorded setting decides; the legacy hook probe only when nothing is recorded (fail-closed).
          if (!probes.has(root)) probes.set(root, gitDurabilityPolicy(binding, root).then(policy => ({ durable: policy.durable }), error => ({ error })));
          setAside = effect;
          const group = singleFileGitEffect(effect) && effect.worktree_id
            ? [effect, ...await claimCoalescedGitEffects(engine, opts.hostId, effect.worktree_id, GIT_GROUP_SIZE - 1, opts.deadOwners)] : [effect];
          for (const member of group) touched.add(member.request_id);
          deferred.push({ effects: group, binding, hardened: probes.get(root)! });
          setAside = null;
        } else await run(effect, binding);
      }
    } catch (error) {
      if (transientDatabaseFailure(error)) await releaseAfterConnectionLoss(engine, [...(setAside ? [setAside] : []), ...deferred.flatMap(d => d.effects)], opts.signal);
      throw error;
    }
    if (!deferred.length) break;
    const groups = deferred.splice(0);
    for (let i = 0; i < groups.length; i++) {
      const { effects, binding, hardened } = groups[i]!;
      try {
        const probe = await hardened;
        if ('error' in probe) {
          for (const effect of effects) await recordFailure(engine, effect, probe.error, opts.signal);
          continue;
        }
        const durable = probe.durable;
        if (!durable) skipping.set(binding.worktree_id, binding.local_path!);
        if (durable && singleFileGitEffect(effects[0]!)) await commitGroup(effects, { ...binding, local_path: binding.local_path! });
        else if (singleFileGitEffect(effects[0]!) && effects[0]!.worktree_id) await recordGroup(effects, binding);
        // Coalesced siblings run with their own source's binding (sources can share a worktree).
        else for (const effect of effects) {
          let own: WorktreeBinding | null;
          try { own = effect === effects[0] ? binding : await getWorktreeBinding(engine, effect.source_id, opts.hostId); }
          catch (error) { await recordFailure(engine, effect, error, opts.signal); continue; }
          await run(effect, own, durable);
        }
      } catch (error) {
        if (transientDatabaseFailure(error)) await releaseAfterConnectionLoss(engine, groups.slice(i).flatMap(g => g.effects), opts.signal);
        throw error;
      }
    }
    // Queued again, they are claimed in the next round, which reads the setting anew.
    await catchUpSkipped();
  }
  await pushCommitted(engine, opts, unpushed, skipping, takeLock);
  // One that was committed and not pushed is claimed again in the next pass, which has nothing to commit and pushes.
  await catchUpSkipped();
  return attempted;
}
