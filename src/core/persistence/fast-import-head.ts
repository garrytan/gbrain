/**
 * GST-5715 Part 1B: structurally fenced single-page inline fast-import (`operation: 'fast_import_head'`).
 *
 * When a single-page write encounters a committed HEAD change on its target file (`sync_lag_file_ahead`) that managed
 * sync has not yet imported, the owner host admits and publishes one DB-only `fast_import_head` child request under the
 * local CLI writer (never `put_page`, never writing to disk, never queueing a Git effect, never clearing holds, and
 * always queueing embeddings), then releases the caller's unpublished claim so the caller re-prepares cleanly on top.
 *
 * Hard safety invariants (Appendix A §4.4):
 * - Structurally fenced: `operation: 'fast_import_head'` is rejected by `put_page` and unknown to older binaries
 *   (`unsupported_mutation_protocol`); admission also requires `deferralRoom(engine, worktreeId, 'fast_import_head_1')`.
 * - Crash-safe idempotency: child `request_id` derives from `(caller.id, headBlobOid)` only (independent of `execution_token`),
 *   so crash-after-child-commit / caller-reclaim reuses the committed child instead of minting a duplicate.
 * - Lock order hygiene: `prePageLockValidate` locks the live caller row `FOR SHARE` and checks non-page authority BEFORE
 *   `lockPageKeys`; `validate` runs `authorizePageVisibility`, `lockSummary`, `readGitHold`, unexported-mutation, busy-set,
 *   company-brain, strict-privacy, and under-lock Git HEAD/index/conflict/path-eligibility checks AFTER `lockPageKeys`.
 * - Never calls `clearGitHold`; never sets `noEmbed: true` (`deferEmbedding: false`).
 */
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import { VERSION } from '../../version.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { insideGitCheckout } from '../hardened-git.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { getCompanyBrainProfile } from '../company-brain/profile.ts';
import { sealPageTextProjection } from '../page-state/projections.ts';
import { ownerImportTrust } from '../trust/channel.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';

const ownerStatusFix = (sourceId: string) => readFix(`Shows source ${sourceId}'s canonical owner and queued writes, read-only.`,
  { argv: ['gbrain', 'sources', 'writer', 'status', '--source', sourceId, '--json'] });
import { claimOwner, type ClaimPhaseClock } from './claim-phase.ts';
import { prepareCanonicalProjections } from './canonical-projections.ts';
import { sha256 } from './digest.ts';
import { withRegisteredLocalWriter } from './identity.ts';
import {
  admitWrite, deferralRoom, getWriteRequest, getWriteRequestById, publicationGroupKey, releaseUnpublishedClaim,
} from './journal.ts';
import { isTerminal, requestPrincipal, type WriteRequest } from './model.ts';
import { getWorktreeBinding } from './ownership.ts';
import { bindOrigin } from './origin-guard.ts';
import { authorizePageVisibility } from './page-visibility.ts';
import { declarePersistenceProtocol } from './protocol.ts';
import { storedAuthorityRefusal } from './effect-retry.ts';
import { blobBytes } from './pending-import.ts';
import { lockSummary, readGitHold, recordSyncImportProvenance, syncDiskProvenance, syncImportParserFor } from './sync-holds.ts';
import { filterOwnedRefusal, nullBytesRefusal } from './sync-entry-fault.ts';
import { assertSyncPageOrigin } from './sync-origin.ts';
import { loadRepairBusySet, repairBusy } from './repair-busy.ts';
import { strictPageClass } from './git-declared.ts';
import { writeSwitchOn } from './switches.ts';
import { conflictOrOperation } from './local-edit-adoption.ts';
import {
  FAST_IMPORT_EXCLUDED_OPERATIONS, canFastImportOperation, hasUnexportedDbMutation, inspectGitPathAsync,
  isExcludedPublicationGroup, isManagedSyncPathEligible, readBoundedRegularFile,
} from './drift-classify.ts';
import { clearDirtyHorizon } from './dirty-horizon.ts';
import type { PreparedMutation } from './coordinator.ts';

export const FAST_IMPORT_OPERATION = 'fast_import_head';
export const FAST_IMPORT_CAPABILITY = 'fast_import_head_1';
export const FAST_IMPORT_CHANGE_REASON = 'sync_fast_import';
export const FAST_IMPORT_CALLER_CHECKPOINT_OP = 'fast-import-head-caller';

const LOCK_RETRY_MS = 10_000;
const PUBLISHING_WAIT_MS = 120_000;

export interface FastImportHeadSignal {
  root: string;
  path: string;
  relPath: string;
  sourcePath: string;
  headCommit: string;
  headBlob: string;
  headMode: '100644' | '100755';
  baseCommit: string;
  beforeHash: string;
  expectedRevision: string;
}

export interface FastImportHeadRecord {
  path: string;
  head_commit: string;
  head_blob: string;
  replaced_revision: string;
}

export interface FastImportHeadIntent extends Record<string, unknown> {
  path: string;
  sourcePath: string;
  headCommit: string;
  headBlob: string;
  headMode: '100644' | '100755';
  baseCommit: string;
  beforeHash: string;
  expectedRevision: string;
  ownerEpoch: string;
  resultDigest: string;
  caller: { id: string; token: string };
}

/** Test seams for deterministic crash-after-child-commit and concurrent-cancel proofs. */
export const fastImportSeams: {
  beforePublish?: (child: WriteRequest) => void | Promise<void>;
  afterChildCommitBeforeRelease?: (caller: WriteRequest, child: WriteRequest) => void | Promise<void>;
} = {};

const logFastImport = (row: WriteRequest, reason: string, error: unknown) =>
  process.stderr.write(`[persistence] phase=fast_import reason=${reason} source=${row.source_id} request=${row.request_id} `
    + `message="${String(error instanceof Error ? error.message : error).replace(/\s+/g, ' ').slice(0, 300)}"; falling back to pending_import\n`);

/**
 * Crash-safe deterministic child request id derived ONLY from `(caller.id, headBlobOid)` (Loop 3 #3).
 * Independent of `execution_token` so crash-after-child-commit / caller-reclaim reuses the committed child.
 */
export function fastImportRequestId(callerId: string, headBlobOid: string): string {
  const h = sha256(`gbrain:fast-import-head:${callerId}:${headBlobOid}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${(8 + (parseInt(h[16]!, 16) & 3)).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function fastImportRefusal(sourceId: string, path: string, why: string): OperationError {
  return opError('source_changed', `Inline fast-import of ${path} stopped: ${why}.`,
    `Canonical state for ${path} in source ${sourceId} moved before fast-import completed (${why}), so nothing was imported. The caller falls back to pending_import.`,
    { detail: 'fast_import_aborted' });
}

function parseFastImportIntent(row: WriteRequest): FastImportHeadIntent | null {
  const p = row.intent as Partial<FastImportHeadIntent> | null;
  if (!p || typeof p.path !== 'string' || typeof p.sourcePath !== 'string'
    || typeof p.headCommit !== 'string' || typeof p.headBlob !== 'string'
    || (p.headMode !== '100644' && p.headMode !== '100755')
    || typeof p.baseCommit !== 'string' || typeof p.beforeHash !== 'string'
    || typeof p.expectedRevision !== 'string' || typeof p.ownerEpoch !== 'string'
    || typeof p.resultDigest !== 'string'
    || typeof p.caller?.id !== 'string' || typeof p.caller?.token !== 'string') {
    return null;
  }
  return p as FastImportHeadIntent;
}

/**
 * Prepares a structurally fenced DB-only `fast_import_head` publication (zero disk writes, zero Git effects,
 * zero `clearGitHold`, `deferEmbedding: false`).
 */
export async function prepareFastImportHeadMutation(
  engine: BrainEngine,
  row: WriteRequest,
  _config: GBrainConfig,
  signal?: AbortSignal,
  _clock?: ClaimPhaseClock,
): Promise<PreparedMutation> {
  signal?.throwIfAborted();
  if (row.operation !== FAST_IMPORT_OPERATION || row.authority?.remote !== false) {
    throw opError('invalid_params', 'fast_import_head is reserved for the trusted canonical owner.',
      'fast_import_head cannot be submitted externally; nothing was written.');
  }
  const p = parseFastImportIntent(row);
  if (!p) throw opError('invalid_params', 'Malformed fast_import_head intent.', 'fast_import_head payload is incomplete; nothing was written.');
  if (lacksRawSql(engine)) throw fastImportRefusal(row.source_id, p.path, 'raw SQL unavailable');

  const binding = await getWorktreeBinding(engine, row.source_id);
  if (!row.worktree_id || !binding?.local_path || binding.worktree_id !== row.worktree_id || String(binding.owner_epoch) !== p.ownerEpoch || !insideGitCheckout(binding.local_path)) {
    throw opError('owner_unavailable', 'fast_import_head requires its accepted canonical owner.',
      `Source ${row.source_id}'s canonical owner changed after fast_import_head ${row.request_id} was admitted, so nothing was imported.`,
      { fix: ownerStatusFix(row.source_id) });
  }
  const root = join(binding.local_path, binding.relative_path);
  const target = join(root, p.path);
  if (!isWriteTargetContained(target, root)) throw fastImportRefusal(row.source_id, p.path, 'path escapes canonical root');

  const bytes = await blobBytes(root, p.headBlob, PAGE_MAX_BYTES, signal);
  if (!bytes || sha256(bytes) !== p.beforeHash) throw fastImportRefusal(row.source_id, p.path, 'pinned Git blob missing or hash mismatch');
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { throw fastImportRefusal(row.source_id, p.path, 'pinned Git blob is not valid UTF-8'); }
  if (!Buffer.from(text, 'utf8').equals(bytes)) throw fastImportRefusal(row.source_id, p.path, 'pinned Git blob is lossy UTF-8');
  if (nullBytesRefusal(p.path, text) !== null) throw fastImportRefusal(row.source_id, p.path, 'pinned Git blob contains NUL bytes');
  if (filterOwnedRefusal(p.path, text, null, row.source_id, true) !== null) throw fastImportRefusal(row.source_id, p.path, 'pinned Git blob is filter-owned');

  const source = { sourceId: row.source_id };
  const snapshot = await engine.readPageSnapshot(row.slug, { ...source, includeDeleted: true });
  if (!snapshot || snapshot.page.deleted_at || snapshot.revision !== p.expectedRevision
    || snapshot.page.source_path !== p.sourcePath || isSegmentedPage(snapshot.page)) {
    throw fastImportRefusal(row.source_id, p.path, 'page snapshot moved before fast-import');
  }

  const { prepareRepairPublication, repairScreenConfig } = await import('./file-repair.ts');
  const screenConfig = await repairScreenConfig(engine, row.source_id);
  const publication = await prepareRepairPublication(engine, {
    sourceId: row.source_id, slug: row.slug, sourcePath: p.sourcePath, path: p.path, root,
    content: text, snapshot, base: snapshot, ...screenConfig,
  });
  if (publication.status !== 'ready' || publication.digest !== p.resultDigest) {
    throw fastImportRefusal(row.source_id, p.path, `prepared import changed (${publication.status})`);
  }
  const ready = publication.ready;
  const project = await prepareCanonicalProjections(engine, ready.parsedPage, row.slug, row.source_id, snapshot, 'file');
  const importContent = text.replace(/^\uFEFF/, '');
  const trust = await ownerImportTrust(engine, row, ready.parsedPage.frontmatter, p.sourcePath);

  let lockedCaller: WriteRequest | null = null;
  return {
    observedRevision: snapshot.revision,
    noop: ready.noop,
    contentUnchanged: ready.noop,
    trust,
    deferEmbedding: false,
    ...(ready.afterCommit ? { afterCommit: async (t: BrainEngine) => { await ready.afterCommit?.(t); } } : {}),
    // Loop 3 #12: lock live caller FOR SHARE and check non-page authority BEFORE lockPageKeys.
    prePageLockValidate: async tx => {
      const [caller] = await tx.executeRaw<WriteRequest>(
        `SELECT * FROM persistence_requests WHERE id=$1::uuid AND state='running' AND execution_token=$2::uuid FOR SHARE`,
        [p.caller.id, p.caller.token],
      );
      if (!caller) {
        throw opError('write_claim_lost', 'The write this fast-import was admitted for no longer holds its claim.',
          `Fast-import request ${row.request_id} belongs to a caller whose claim ended (cancelled, finished, or reclaimed), so nothing was imported.`);
      }
      const refused = await storedAuthorityRefusal(tx, caller, caller.source_id, { pageVisibility: false });
      if (refused) throw new OperationError(refused.code, refused.message, refused.suggestion ?? 'Caller authority is no longer valid.');
      lockedCaller = caller;
    },
    // Loop 3 #4, #6, #7, #8, #12: full under-lock re-verification AFTER lockPageKeys.
    validate: async tx => {
      const current = await getWorktreeBinding(tx, row.source_id);
      if (!current || current.worktree_id !== row.worktree_id || String(current.owner_epoch) !== p.ownerEpoch || !current.local_path) {
        throw opError('owner_unavailable', 'The fast-import owner changed.', `Owner epoch changed for source ${row.source_id}; nothing was imported.`,
          { fix: ownerStatusFix(row.source_id) });
      }
      if (!lockedCaller) throw opError('write_claim_lost', 'Caller claim lock missing.', 'Fast-import caller lock missing; nothing was imported.');
      await authorizePageVisibility(tx, lockedCaller.authority, lockedCaller.slug);
      await lockSummary(tx, row.source_id, row.source_incarnation);
      if (await readGitHold(tx, row.source_id, row.source_incarnation, p.path)) {
        throw fastImportRefusal(row.source_id, p.path, 'a sync hold exists on this path');
      }
      if (await hasUnexportedDbMutation(tx, {
        sourceId: row.source_id, sourceIncarnation: row.source_incarnation, worktreeId: row.worktree_id,
        slug: row.slug, pageId: snapshot.page.id, sourcePath: p.sourcePath, excludeIds: [row.id, lockedCaller.id],
      })) {
        throw fastImportRefusal(row.source_id, p.path, 'unexported database mutation appeared');
      }
      const busy = await loadRepairBusySet(tx, row.source_id, row.source_incarnation, { excludeIds: [row.id, lockedCaller.id], ignoreNonSyncQueued: true });
      if (repairBusy(busy, { path: p.path, sourcePath: p.sourcePath, slug: row.slug })) {
        throw fastImportRefusal(row.source_id, p.path, 'concurrent sync or repair became active');
      }
      if (await getCompanyBrainProfile(tx, row.source_id) !== null) {
        throw fastImportRefusal(row.source_id, p.path, 'company-brain profile active');
      }
      const incomingPage = { id: snapshot.page.id, slug: row.slug, type: ready.parsedPage.type, frontmatter: ready.parsedPage.frontmatter };
      if (await strictPageClass(tx, row.source_id, root, snapshot.page, snapshot.page) !== null
        || await strictPageClass(tx, row.source_id, root, incomingPage, snapshot.page) !== null) {
        throw fastImportRefusal(row.source_id, p.path, 'declared database-only or private page');
      }
      await assertSyncPageOrigin(tx, row.source_id, p.sourcePath, snapshot.page.id, true);
      if (await conflictOrOperation(root, target, signal)) {
        throw fastImportRefusal(row.source_id, p.path, 'git conflict or operation started');
      }
      const disk = await readBoundedRegularFile(root, target, PAGE_MAX_BYTES, signal);
      if (!disk.ok || disk.sha256 !== p.beforeHash) {
        throw fastImportRefusal(row.source_id, p.path, 'disk file moved before fast-import');
      }
      const gitState = await inspectGitPathAsync(root, p.path, disk.bytes, disk.localExec, signal);
      if (gitState.kind !== 'clean_committed' || gitState.headBlobOid !== p.headBlob || gitState.headMode !== p.headMode) {
        throw fastImportRefusal(row.source_id, p.path, `git HEAD or index moved (${gitState.kind})`);
      }
      if (!await isManagedSyncPathEligible(tx, {
        sourceId: row.source_id, root, gitRoot: current.local_path, sourcePath: p.sourcePath, headSha: gitState.headSha, signal,
      })) {
        throw fastImportRefusal(row.source_id, p.path, 'path no longer sync-eligible');
      }
      await ready.validate(tx);
    },
    apply: async tx => {
      const [last] = await tx.executeRaw<{ id: number | string | null }>('SELECT max(id) AS id FROM page_versions WHERE page_id=$1', [snapshot.page.id]);
      const installed = await ready.apply(tx);
      await tx.executeRaw('UPDATE page_versions SET change_reason=$2 WHERE page_id=$1 AND id>$3', [snapshot.page.id, FAST_IMPORT_CHANGE_REASON, Number(last?.id ?? 0)]);
      await bindOrigin(tx, { sourceId: row.source_id, slug: row.slug, sourcePath: p.sourcePath });
      if (!ready.noop) {
        await project(tx);
        if (!installed?.segmented) await sealPageTextProjection(tx, row.slug, row.source_id);
      }
      // Deliberately NO clearGitHold: fast_import_head never clears sync holds.
      const page = await tx.readPageSnapshot(row.slug, { ...source, includeDeleted: true });
      if (page && page.page.deleted_at == null) {
        await recordSyncImportProvenance(tx, {
          source_id: row.source_id, incarnation: row.source_incarnation, page_id: Number(page.page.id),
          origin: p.sourcePath, raw_sha256: sha256(importContent), gbrain_version: VERSION,
          revision: page.revision, parser: syncImportParserFor(p.sourcePath, screenConfig.packIdentity),
          blob_oid: p.headBlob, commit: p.headCommit, ...syncDiskProvenance(bytes, null),
        });
      }
      const fastImported: FastImportHeadRecord = {
        path: p.path, head_commit: p.headCommit, head_blob: p.headBlob, replaced_revision: p.expectedRevision,
      };
      await tx.executeRaw(
        `INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
         VALUES ($1, $2, jsonb_build_array($3::text::jsonb), now())
         ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = now()`,
        [FAST_IMPORT_CALLER_CHECKPOINT_OP, p.caller.id, JSON.stringify(fastImported)],
      );
      return {
        status: ready.noop ? 'skipped' : 'updated', slug: row.slug, source_id: row.source_id,
        chunks: ready.result.chunks, imported_file: true, fast_imported_head: fastImported,
      };
    },
  };
}

async function callerStillHolds(engine: BrainEngine, caller: WriteRequest): Promise<boolean> {
  return (await engine.executeRaw(
    `SELECT 1 FROM persistence_requests WHERE id=$1::uuid AND state='running' AND execution_token=$2::uuid`,
    [caller.id, caller.execution_token],
  )).length > 0;
}

async function publishFastImport(engine: BrainEngine, caller: WriteRequest, admitted: WriteRequest, clock?: ClaimPhaseClock): Promise<WriteRequest> {
  const { finishUnpublishedFailure, publishMutation } = await import('./coordinator.ts');
  const deadline = Date.now() + LOCK_RETRY_MS;
  let row = admitted;
  for (;;) {
    if (isTerminal(row)) return row;
    if (!await callerStillHolds(engine, caller)) return (await getWriteRequestById(engine, row.id)) ?? row;
    const [claimed] = await engine.transaction(async tx => {
      await declarePersistenceProtocol(tx);
      return tx.executeRaw<WriteRequest>(
        `UPDATE persistence_requests SET state='running',execution_token=$2::uuid,
          claim_expires_at=now()+interval '60 seconds',updated_at=now(),blocked_reason=NULL,
          claim_phase=jsonb_build_object('token',$2::text,'owner',$3::text::jsonb,'claimed_at',to_jsonb(now()))
        WHERE id=$1::uuid AND state='queued' RETURNING *`,
        [row.id, randomUUID(), JSON.stringify(claimOwner())],
      );
    });
    if (!claimed) return (await getWriteRequestById(engine, row.id)) ?? row;
    try {
      const prepared = await prepareFastImportHeadMutation(engine, claimed, { engine: engine.kind } as GBrainConfig, clock?.signal, clock);
      await fastImportSeams.beforePublish?.(claimed);
      row = await publishMutation(engine, claimed, prepared, undefined, {}, clock);
    } catch (error) {
      row = await finishUnpublishedFailure(engine, claimed, error, 'preparation', clock);
    }
    if (isTerminal(row) || Date.now() > deadline || row.state !== 'queued') return row;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function settleFastImport(engine: BrainEngine, row: WriteRequest): Promise<WriteRequest> {
  if (isTerminal(row)) return row;
  const { cancelWriteRequest } = await import('./control.ts');
  const deadline = Date.now() + LOCK_RETRY_MS;
  for (;;) {
    const current = await cancelWriteRequest(engine, requestPrincipal(row), row.request_id) ?? row;
    if (isTerminal(current)) return current;
    const publishing = current.publication_started || current.recovery != null;
    if (Date.now() > deadline + (publishing ? PUBLISHING_WAIT_MS : 0)) return current;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
}

async function releaseCallerAfterFastImport(engine: BrainEngine, caller: WriteRequest, record: FastImportHeadRecord, relPath: string): Promise<{ released: WriteRequest } | { claimLost: WriteRequest }> {
  void clearDirtyHorizon(engine, { sourceId: caller.source_id, incarnation: caller.source_incarnation, relPath }).catch(() => undefined);
  const kept = await engine.transaction(async tx => {
    await declarePersistenceProtocol(tx);
    const [held] = await tx.executeRaw(
      `UPDATE persistence_requests SET intent=intent||$3::text::jsonb
       WHERE id=$1::uuid AND execution_token=$2::uuid AND state='running' RETURNING id`,
      [caller.id, caller.execution_token, JSON.stringify({ fast_imported_head: record })],
    );
    if (held) {
      await clearFastImportCallerCheckpoint(tx, caller.id);
      await releaseUnpublishedClaim(tx, caller, 'head_fast_imported');
    }
    return !!held;
  });
  const current = (await getWriteRequestById(engine, caller.id))!;
  return kept ? { released: current } : { claimLost: current };
}

/**
 * Consumer hook invoked from `coordinator.ts:finishUnpublishedFailure` when a single-page write encounters
 * `sync_lag_file_ahead`. Admits and publishes one DB-only `fast_import_head` child and releases the caller to replay.
 * Returns null on any refusal/fallback so the caller keeps `pending_import`.
 */
export async function tryFastImportHead(
  engine: BrainEngine,
  row: WriteRequest,
  error: unknown,
  clock?: ClaimPhaseClock,
): Promise<{ released: WriteRequest } | { claimLost: WriteRequest } | null> {
  const signal = (error as { syncLagFileAhead?: FastImportHeadSignal } | null)?.syncLagFileAhead;
  if (!signal || !(error instanceof OperationError) || error.code !== 'source_changed'
    || (row.target_kind ?? 'page') !== 'page' || !row.worktree_id
    || row.operation === FAST_IMPORT_OPERATION
    || !canFastImportOperation(row.operation, typeof row.intent?.kind === 'string' ? row.intent.kind : null, typeof row.intent?.expected_revision === 'string')
    || row.intent?.fast_imported_head || isExcludedPublicationGroup(publicationGroupKey(row))
    || lacksRawSql(engine)
    // silent-read-ok: switch fallback defaults off
    || !await writeSwitchOn(engine, 'fast_import_ahead').catch(err => { rethrowCapabilityRefusal(err); return false; })) {
    return null;
  }
  // At most one fast_import_head per caller request, even after a crash between child commit and parent stamp.
  if (await findCommittedFastImportForCaller(engine, row.id)) return null;
  if (!await deferralRoom(engine, row.worktree_id, FAST_IMPORT_CAPABILITY)) return null;
  const binding = await getWorktreeBinding(engine, row.source_id);
  if (!binding?.local_path || binding.worktree_id !== row.worktree_id || !insideGitCheckout(binding.local_path)) return null;

  const childRequestId = fastImportRequestId(row.id, signal.headBlob);
  let child: WriteRequest | null = null;
  let fastRecord: FastImportHeadRecord | null = null;

  try {
    if (!await callerStillHolds(engine, row)) return null;
    const bytes = await blobBytes(signal.root, signal.headBlob, PAGE_MAX_BYTES, clock?.signal);
    if (!bytes || sha256(bytes) !== signal.beforeHash) return null;
    const text = bytes.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(bytes)) return null;
    const snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
    if (!snapshot || snapshot.page.deleted_at || snapshot.revision !== signal.expectedRevision) return null;
    const { prepareRepairPublication, repairScreenConfig } = await import('./file-repair.ts');
    const screen = await repairScreenConfig(engine, row.source_id);
    const prep = await prepareRepairPublication(engine, {
      sourceId: row.source_id, slug: row.slug, sourcePath: signal.sourcePath, path: signal.relPath, root: signal.root,
      content: text, snapshot, base: snapshot, ...screen,
    });
    if (prep.status !== 'ready') return null;

    fastRecord = {
      path: signal.relPath, head_commit: signal.headCommit, head_blob: signal.headBlob, replaced_revision: signal.expectedRevision,
    };
    const intent: FastImportHeadIntent = {
      path: signal.relPath, sourcePath: signal.sourcePath, headCommit: signal.headCommit, headBlob: signal.headBlob,
      headMode: signal.headMode, baseCommit: signal.baseCommit, beforeHash: signal.beforeHash,
      expectedRevision: signal.expectedRevision, ownerEpoch: String(binding.owner_epoch), resultDigest: prep.digest,
      caller: { id: row.id, token: row.execution_token! },
    };

    child = await withRegisteredLocalWriter(engine, 'cli', async writer => {
      const existing = await getWriteRequest(engine, writer.principal, childRequestId);
      if (existing) return existing;
      return admitWrite(engine, {
        principal: writer.principal,
        operation: FAST_IMPORT_OPERATION,
        sourceId: row.source_id,
        sourceIncarnation: row.source_incarnation,
        slug: row.slug,
        pageId: snapshot.page.id,
        requestId: childRequestId,
        callerIntent: intent,
        intent,
        authority: { version: 1, principal: writer.principal, remote: false, scopes: ['write'], operations: null, slugPrefixes: null, sourceId: row.source_id, sourceIncarnation: row.source_incarnation },
        worktreeId: binding.worktree_id,
        topologyGeneration: binding.topology_generation,
        deferrable: false,
      });
    });
  } catch (failure) {
    logFastImport(row, 'admission_failed', failure);
    return null;
  }

  if (!child || !fastRecord) return null;
  // Loop 3 #3: crash-after-child-commit recovery — existing committed child releases the reclaimed caller immediately!
  if (child.state === 'committed') {
    const rec = (child.outcome?.fast_imported_head as FastImportHeadRecord | undefined) ?? fastRecord;
    return releaseCallerAfterFastImport(engine, row, rec, signal.relPath);
  }
  if (isTerminal(child)) return null;

  const done = await settleFastImport(engine, await publishFastImport(engine, row, child, clock));
  if (done.state === 'committed') {
    await fastImportSeams.afterChildCommitBeforeRelease?.(row, done);
    const rec = (done.outcome?.fast_imported_head as FastImportHeadRecord | undefined) ?? fastRecord;
    return releaseCallerAfterFastImport(engine, row, rec, signal.relPath);
  }
  return null;
}

async function clearFastImportCallerCheckpoint(engine: BrainEngine, callerId: string): Promise<void> {
  await engine.executeRaw(
    'DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [FAST_IMPORT_CALLER_CHECKPOINT_OP, callerId],
  );
}

/**
 * GST-5715 (Loop 3 #3): O(1) primary-key lookup on `op_checkpoints` recovering a committed `fast_import_head`
 * record for `callerId` after a crash between child commit and parent intent stamp (avoids scanning `persistence_requests`).
 */
async function findCommittedFastImportForCaller(
  engine: BrainEngine,
  callerId: string,
): Promise<FastImportHeadRecord | null> {
  if (lacksRawSql(engine)) return null;
  const [hit] = await engine.executeRaw<{ rec: unknown }>(
    'SELECT completed_keys->0 AS rec FROM op_checkpoints WHERE op=$1 AND fingerprint=$2',
    [FAST_IMPORT_CALLER_CHECKPOINT_OP, callerId],
  );
  const raw = hit?.rec;
  const parsed = typeof raw === 'string' ? JSON.parse(raw) as unknown : raw;
  if (!parsed || typeof parsed !== 'object') return null;
  return parsed as FastImportHeadRecord;
}

/** Decorates a caller's outcome when its claim was re-prepared after `fast_import_head`. */
export async function withFastImportedHead(engine: BrainEngine, row: WriteRequest, prepared: PreparedMutation): Promise<PreparedMutation> {
  let rec = row.intent?.fast_imported_head as FastImportHeadRecord | undefined;
  let fromCheckpoint = false;
  if (!rec && row.worktree_id && row.source_incarnation && (row.target_kind ?? 'page') === 'page'
    && row.operation !== FAST_IMPORT_OPERATION && !FAST_IMPORT_EXCLUDED_OPERATIONS.has(row.operation) && !lacksRawSql(engine)) {
    rec = (await findCommittedFastImportForCaller(engine, row.id)) ?? undefined;
    fromCheckpoint = rec != null;
  }
  if (!rec) return prepared;
  const apply = prepared.apply.bind(prepared);
  prepared.apply = async (tx, preimage) => {
    const outcome = await apply(tx, preimage) as Record<string, unknown>;
    if (fromCheckpoint) await clearFastImportCallerCheckpoint(tx, row.id);
    return { ...outcome, fast_imported_head: rec };
  };
  return prepared;
}
