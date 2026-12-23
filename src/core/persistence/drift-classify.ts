/**
 * GST-5715 Part 1A: deterministic, zero-LLM three-way (DB, HEAD, disk) fence and total precedence-ordered drift classifier.
 *
 * Classifies canonical file drift strictly without synchronous `spawnSync` calls on the hot path, without DB migrations,
 * and without touching Rust store code (explicitly gated on `!lacksRawSql(engine)`).
 */
import { createHash } from 'node:crypto';
import { lstat, open, realpath } from 'node:fs/promises';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { pendingImportRefusal } from './pending-import.ts';
import { writeSwitchOn } from './switches.ts';
import { waitingOnWhile, type ClaimPhaseClock } from './claim-phase.ts';
import { publicationGroupKey } from './journal.ts';
import type { WriteRequest } from './model.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { parseMarkdown, resolveSourceLocalFilePath, type ParseOpts } from '../markdown.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { insideGitCheckout } from '../hardened-git.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { getCompanyBrainProfile } from '../company-brain/profile.ts';
import { isSyncable, matchesAnyGlob, readMetafilePagesMode, resolveSlugForPath } from '../sync.ts';
import { levelMetafilePages } from '../sync-metafile-pages.ts';
import { resolveSlugRootMode } from '../sync-anchor.ts';
import { isReservedSkillBundlePath } from '../skill-reserved-paths.ts';
import { isWindowsColonTarget, nativeFileTarget } from './native-file-target.ts';
import { syncExcludePatterns } from './sync-discovery.ts';
import { gitDurabilityPolicy } from './git-durability-policy.ts';
import { getWorktreeBinding, type WorktreeBinding } from './ownership.ts';
import { gitBlobOid, sha256 } from './digest.ts';
import type { GitHeadPin } from './effect-model.ts';
import { findOldestUnresolvedGitEffectPin } from './effect-journal.ts';
import {
  blobBytes, catFileBatchCheck, checkAttrs, committedBlob, gitBytes, headCommit, headCommitStatus, isAncestor, lsFilesEol, lsTreeEntry,
  pathFirstParentCommits, readCoreFileMode, type GitTreeEntryInfo,
} from './pending-import.ts';
import { readGitHold, readSyncImportProvenance } from './sync-holds.ts';
import { gbrainWroteHeldBytes } from './unimported-file.ts';
import { filterOwnedRefusal, nullBytesRefusal } from './sync-entry-fault.ts';
import { assertSyncPageOrigin } from './sync-origin.ts';
import { loadRepairBusySet, repairBusy } from './repair-busy.ts';
import { strictPageClass } from './git-declared.ts';
import { conflictOrOperation, staleEditorSave } from './local-edit-adoption.ts';
import { fileMatchesSnapshot, frontmatterDriftWrite, protectedLocalEdit, publishesDatabaseOnly } from './page-prepare.ts';
import { isSourceDbOnlySlug } from './source-storage.ts';
import { clearDirtyHorizon, readUncommittedMaxAgeMs } from './dirty-horizon.ts';

export const FAST_IMPORT_EXCLUDED_OPERATIONS: ReadonlySet<string> = new Set([
  'capture', 'delete_page', 'restore_page', 'revert_version', 'purge_deleted_pages', 'put_pages',
]);

export const FAST_IMPORT_ELIGIBLE_SUBMIT_JOB_KINDS: ReadonlySet<string> = new Set([
  'managed_maintenance_page',
  'managed_maintenance_adopt_fact_fence',
  'managed_maintenance_fence_facts',
  'managed_maintenance_conversation_facts',
  'managed_maintenance_think_take',
]);

/**
 * Group keys that Layer 1 drift classification/recovery excludes (`sync:*`, `import:*`, `generation:*`).
 * Independent single-page batches (`batch:*` from submitPageMutations / put_pages and `maintenance:*` from
 * publishMaintenancePages) settle member-by-member in group-publish.ts (`ordered === false`), so they classify
 * and recover individually like ungrouped writes.
 */
export function isExcludedPublicationGroup(key: string | null | undefined): boolean {
  return key != null && !key.startsWith('batch:') && !key.startsWith('maintenance:');
}

export function canFastImportOperation(operation: string, intentKind?: string | null, expectedRevisionSet?: boolean): boolean {
  if (FAST_IMPORT_EXCLUDED_OPERATIONS.has(operation)) return false;
  if (operation === 'put_page') return expectedRevisionSet === true;
  if (operation === 'submit_job') {
    if (!intentKind || !FAST_IMPORT_ELIGIBLE_SUBMIT_JOB_KINDS.has(intentKind)) return false;
    return intentKind !== 'managed_maintenance_page' || expectedRevisionSet === true;
  }
  return true;
}

export interface BoundedFileRead {
  ok: true;
  bytes: Buffer;
  text: string;
  sha256: string;
  mtimeMs: number;
  localExec: boolean;
  size: number;
}

export const BOUNDED_FILE_READ_ERRORS = [
  'missing_or_unreadable', 'not_regular_file', 'exceeds_page_max_bytes', 'path_escaped',
  'file_replaced', 'file_changed_during_read', 'invalid_utf8', 'lossy_utf8', 'null_bytes', 'read_failed',
] as const;

export type BoundedFileReadError = (typeof BOUNDED_FILE_READ_ERRORS)[number] | 'aborted';

export type BoundedFileResult = BoundedFileRead | { ok: false; reason: BoundedFileReadError };

/**
 * Bounded handle-based regular-file read (`lstat` + containment + `<= maxBytes` + post-read `dev/ino` match
 * + strict lossless UTF-8 + NUL check). Never follows symlinks or allocates unbounded buffers.
 */
export async function readBoundedRegularFile(root: string, path: string, maxBytes = PAGE_MAX_BYTES, signal?: AbortSignal): Promise<BoundedFileResult> {
  if (signal?.aborted) return { ok: false, reason: 'aborted' };
  if (!isWriteTargetContained(path, root)) return { ok: false, reason: 'path_escaped' };
  let pre: Awaited<ReturnType<typeof lstat>>;
  try { pre = await lstat(path); } catch { return { ok: false, reason: 'missing_or_unreadable' }; }
  if (pre.isSymbolicLink() || !pre.isFile()) return { ok: false, reason: 'not_regular_file' };
  if (pre.size > maxBytes) return { ok: false, reason: 'exceeds_page_max_bytes' };
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(path, 'r');
    const post = await handle.stat();
    if (!post.isFile() || post.dev !== pre.dev || post.ino !== pre.ino) return { ok: false, reason: 'file_replaced' };
    if (post.size > maxBytes) return { ok: false, reason: 'exceeds_page_max_bytes' };
    const chunks: Buffer[] = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(4096, post.size + 1)));
    for (;;) {
      if (signal?.aborted) return { ok: false, reason: 'aborted' };
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      total += bytesRead;
      if (total > maxBytes) return { ok: false, reason: 'exceeds_page_max_bytes' };
      chunks.push(Buffer.from(buf.subarray(0, bytesRead)));
    }
    const after = await handle.stat();
    if (after.dev !== pre.dev || after.ino !== pre.ino || after.size !== total) return { ok: false, reason: 'file_changed_during_read' };
    const bytes = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, total);
    let text: string;
    try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes); }
    catch { return { ok: false, reason: 'invalid_utf8' }; }
    if (!Buffer.from(text, 'utf8').equals(bytes)) return { ok: false, reason: 'lossy_utf8' };
    if (text.includes('\u0000')) return { ok: false, reason: 'null_bytes' };
    return { ok: true, bytes, text, sha256: sha256(bytes), mtimeMs: after.mtimeMs, localExec: (after.mode & 0o111) !== 0, size: total };
  } catch {
    return { ok: false, reason: 'read_failed' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export type GitPathStateKind = 'unsafe_git_state' | 'conversion_or_crlf' | 'clean_committed' | 'dirty_unstaged' | 'dirty_staged_equal';

export interface GitPathInspection {
  kind: GitPathStateKind;
  reason?: string;
  headSha: string | null;
  headEntry: GitTreeEntryInfo | null;
  headMode: '100644' | '100755' | null;
  headBlobOid: string | null;
  indexBlobOid: string | null;
  indexMode: string | null;
  diskBlobOid: string;
  liveAttrs: Record<string, string> | null;
  committedAttrs: Record<string, string> | null;
  filterDriver: string | null;
}

const isConversionValue = (value: string | undefined) => value !== undefined && value !== 'unspecified' && value !== 'unset';

function hasConversionAttributes(attrs: Record<string, string> | null): boolean {
  if (!attrs) return true;
  return isConversionValue(attrs.filter) || isConversionValue(attrs.text)
    || isConversionValue(attrs.eol) || isConversionValue(attrs['working-tree-encoding']);
}

function normalizeBlobMode(mode: string | undefined): '100644' | '100755' | null {
  if (mode === '100644' || mode === '100755') return mode;
  return null;
}

/**
 * Bounded async Git path inspector pinned to ONE `headSha`, checking BOTH live and `--source <headSha>` attributes
 * (Loop 3 #8a) with strictly ordered mutually exclusive states:
 *   1. `unsafe_git_state` -> 2. `conversion_or_crlf` -> 3. `clean_committed` -> 4. `dirty_unstaged` / `dirty_staged_equal`.
 */
/** Stream SHA-256 + Git blob OIDs for any regular contained file (including large segmented pages) without buffering whole contents. */
export async function streamRegularFileDigests(
  root: string,
  path: string,
  signal?: AbortSignal,
): Promise<{ ok: true; sha256: string; gitSha1: string; gitSha256: string; localExec: boolean } | { ok: false; reason: string }> {
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    const pre = await lstat(path);
    if (pre.isSymbolicLink()) return { ok: false, reason: 'symlink' };
    if (!pre.isFile()) return { ok: false, reason: 'not_regular_file' };
    const [realRoot, realTarget] = await Promise.all([realpath(root), realpath(path)]);
    if (!isWriteTargetContained(realTarget, realRoot)) return { ok: false, reason: 'outside_root' };
    handle = await open(path, 'r');
    const st = await handle.stat();
    if (!st.isFile() || st.dev !== pre.dev || st.ino !== pre.ino) return { ok: false, reason: 'file_changed_during_read' };
    const rawHash = createHash('sha256');
    const header = Buffer.from(`blob ${st.size}\0`);
    const git1 = createHash('sha1').update(header);
    const git256 = createHash('sha256').update(header);
    const buf = Buffer.allocUnsafe(64 * 1024);
    let total = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await handle.read(buf, 0, buf.length, total);
      if (bytesRead === 0) break;
      const slice = buf.subarray(0, bytesRead);
      rawHash.update(slice);
      git1.update(slice);
      git256.update(slice);
      total += bytesRead;
    }
    const after = await handle.stat();
    if (after.dev !== pre.dev || after.ino !== pre.ino || after.size !== total || total !== st.size) {
      return { ok: false, reason: 'file_changed_during_read' };
    }
    return {
      ok: true,
      sha256: rawHash.digest('hex'),
      gitSha1: git1.digest('hex'),
      gitSha256: git256.digest('hex'),
      localExec: (after.mode & 0o111) !== 0,
    };
  } catch (error) {
    if (signal?.aborted) throw error;
    return { ok: false, reason: 'read_failed' };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export type DiskBlobInput = Buffer | { sha1: string; sha256: string };

export async function inspectGitPathAsync(
  root: string,
  relPath: string,
  diskBytes: DiskBlobInput,
  localExec: boolean,
  signal?: AbortSignal,
): Promise<GitPathInspection> {
  const headSha = await headCommit(root, signal);
  const blobFor = (algo: 'sha1' | 'sha256') => Buffer.isBuffer(diskBytes) ? gitBlobOid(diskBytes, algo) : diskBytes[algo];
  const fallbackOid = blobFor('sha1');
  if (!headSha) {
    return { kind: 'unsafe_git_state', reason: 'head_unreadable', headSha: null, headEntry: null, headMode: null, headBlobOid: null, indexBlobOid: null, indexMode: null, diskBlobOid: fallbackOid, liveAttrs: null, committedAttrs: null, filterDriver: null };
  }
  const [headEntry, indexEntries, liveAttrs, committedAttrs, fileModeTrusted] = await Promise.all([
    lsTreeEntry(root, headSha, relPath, signal),
    lsFilesEol(root, relPath, signal),
    checkAttrs(root, relPath, null, signal),
    checkAttrs(root, relPath, headSha, signal),
    readCoreFileMode(root, signal),
  ]);
  const algo = (headEntry && headEntry !== 'error' && headEntry.oid.length === 64) || (indexEntries?.[0]?.oid.length === 64) ? 'sha256' : 'sha1';
  const diskBlobOid = blobFor(algo);
  const filterDriver = (committedAttrs?.filter && isConversionValue(committedAttrs.filter) ? committedAttrs.filter : null)
    ?? (liveAttrs?.filter && isConversionValue(liveAttrs.filter) ? liveAttrs.filter : null);

  if (headEntry === 'error' || indexEntries === null || liveAttrs === null || committedAttrs === null) {
    return { kind: 'unsafe_git_state', reason: 'git_inspect_failed', headSha, headEntry: headEntry === 'error' ? null : headEntry, headMode: null, headBlobOid: null, indexBlobOid: null, indexMode: null, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  if (indexEntries.length > 1 || indexEntries.some(e => e.stage !== '0')) {
    return { kind: 'unsafe_git_state', reason: 'unmerged_stage', headSha, headEntry, headMode: normalizeBlobMode(headEntry?.mode), headBlobOid: headEntry?.type === 'blob' ? headEntry.oid : null, indexBlobOid: null, indexMode: null, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  const idx = indexEntries[0] ?? null;
  if (headEntry !== null && (headEntry.type !== 'blob' || !normalizeBlobMode(headEntry.mode))) {
    return { kind: 'unsafe_git_state', reason: 'non_regular_head_entry', headSha, headEntry, headMode: null, headBlobOid: null, indexBlobOid: idx?.oid ?? null, indexMode: idx?.mode ?? null, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  if (idx !== null && !normalizeBlobMode(idx.mode)) {
    return { kind: 'unsafe_git_state', reason: 'non_regular_index_entry', headSha, headEntry, headMode: normalizeBlobMode(headEntry?.mode), headBlobOid: headEntry?.oid ?? null, indexBlobOid: idx.oid, indexMode: idx.mode, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  const headMode = normalizeBlobMode(headEntry?.mode);
  const headBlobOid = headEntry?.oid ?? null;
  const indexMode = idx?.mode ?? null;
  const indexBlobOid = idx?.oid ?? null;

  // Untracked or deleted-in-HEAD: unsafe unless caller specifically checks initial creation via effect pin.
  if (!headEntry || !headMode || !headBlobOid || !idx || !indexMode || !indexBlobOid) {
    return { kind: 'unsafe_git_state', reason: !headEntry ? 'absent_in_head' : 'absent_in_index', headSha, headEntry, headMode, headBlobOid, indexBlobOid, indexMode, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  if (headMode !== indexMode || (fileModeTrusted && localExec !== (indexMode === '100755'))) {
    return { kind: 'unsafe_git_state', reason: 'mode_mismatch', headSha, headEntry, headMode, headBlobOid, indexBlobOid, indexMode, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  if (indexBlobOid !== headBlobOid && indexBlobOid !== diskBlobOid) {
    return { kind: 'unsafe_git_state', reason: 'staged_only_diff', headSha, headEntry, headMode, headBlobOid, indexBlobOid, indexMode, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  // Step 2: conversion/CRLF BEFORE clean/dirty so there is zero overlap!
  if (hasConversionAttributes(liveAttrs) || hasConversionAttributes(committedAttrs) || idx.worktreeEol === 'w/crlf' || idx.worktreeEol === 'w/mixed') {
    return { kind: 'conversion_or_crlf', headSha, headEntry, headMode, headBlobOid, indexBlobOid, indexMode, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  // Step 3: clean_committed
  if (indexBlobOid === headBlobOid && diskBlobOid === headBlobOid) {
    return { kind: 'clean_committed', headSha, headEntry, headMode, headBlobOid, indexBlobOid, indexMode, diskBlobOid, liveAttrs, committedAttrs, filterDriver };
  }
  // Step 4: dirty_unstaged / dirty_staged_equal
  return {
    kind: indexBlobOid === headBlobOid ? 'dirty_unstaged' : 'dirty_staged_equal',
    headSha, headEntry, headMode, headBlobOid, indexBlobOid, indexMode, diskBlobOid, liveAttrs, committedAttrs, filterDriver,
  };
}

/**
 * Switch-gated three-way (DB, HEAD, disk) fence when `fileMatchesSnapshot === true`.
 * Catches stale worktree reverts (`DB = A, HEAD = A+B, disk = A`) and propagates a typed `GitHeadPin`
 * for verification under the writer lock in `git-door.ts` and `effect-git.ts` (Loop 3 #1, #8c).
 */
export async function checkMatchedFileHeadFence(
  engine: BrainEngine,
  input: {
    sourceId: string;
    sourceIncarnation: string;
    worktreeId: string;
    binding: WorktreeBinding;
    root: string;
    path: string;
    slug: string;
    snapshot: PageSnapshot;
    diskBytes?: Buffer | null;
    localExec?: boolean;
    signal?: AbortSignal;
  },
): Promise<{ ok: true; expectedHeadPin?: GitHeadPin } | { ok: false; reason: string }> {
  if (lacksRawSql(engine) || !input.binding.local_path || !insideGitCheckout(input.binding.local_path)) return { ok: true };
  if (input.binding.canonical_git !== true && !(await gitDurabilityPolicy(input.binding, input.binding.local_path)).durable) return { ok: true };
  const relToRoot = relative(input.root, input.path).split(sep).join('/');
  const relToWorktree = relative(input.binding.local_path, input.path).split(sep).join('/');
  let diskInput: DiskBlobInput;
  let localExec = input.localExec;
  if (input.diskBytes && Buffer.isBuffer(input.diskBytes)) {
    diskInput = input.diskBytes;
    if (localExec === undefined) {
      try {
        const st = await lstat(input.path);
        if (st.isSymbolicLink() || !st.isFile()) return { ok: false, reason: 'file_stream_failed:not_regular_file' };
        localExec = (st.mode & 0o111) !== 0;
      } catch {
        return { ok: false, reason: 'file_stream_failed:missing_or_unreadable' };
      }
    }
  } else {
    const streamed = await streamRegularFileDigests(input.root, input.path, input.signal);
    if (!streamed.ok) return { ok: false, reason: `file_stream_failed:${streamed.reason}` };
    diskInput = { sha1: streamed.gitSha1, sha256: streamed.gitSha256 };
    localExec = streamed.localExec;
  }
  const inspected = await inspectGitPathAsync(input.root, relToRoot, diskInput, localExec, input.signal);

  if (inspected.kind === 'clean_committed' && inspected.headMode && inspected.headBlobOid) {
    void clearDirtyHorizon(engine, { sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath: relToRoot }).catch(() => undefined);
    return { ok: true, expectedHeadPin: { mode: inspected.headMode, head_blob_before: inspected.headBlobOid } };
  }
  // Loop 3 #8c: handle conversion/CRLF explicitly on matched files when index + HEAD agree with raw or clean bytes.
  if (inspected.kind === 'conversion_or_crlf' && inspected.headMode && inspected.headBlobOid && inspected.indexBlobOid === inspected.headBlobOid) {
    const cleanCommitted = inspected.diskBlobOid === inspected.headBlobOid || (await committedBlob(input.root, input.path, input.signal)) === inspected.headBlobOid;
    if (cleanCommitted) {
      void clearDirtyHorizon(engine, { sourceId: input.sourceId, incarnation: input.sourceIncarnation, relPath: relToRoot }).catch(() => undefined);
      return { ok: true, expectedHeadPin: { mode: inspected.headMode, head_blob_before: inspected.headBlobOid } };
    }
  }
  // HEAD !== disk (or absent in HEAD / unsafe_git_state): allow ONLY when an open non-push-only Git effect carries
  // a matching head_pin proving HEAD is strictly gbrain's own pre-commit baseline (back-to-back writes).
  const openPin = await findOldestUnresolvedGitEffectPin(
    engine, input.sourceId, input.sourceIncarnation, input.worktreeId, relToWorktree, input.slug, input.snapshot.page.id,
  );
  if (openPin.status !== 'pinned') {
    return { ok: false, reason: openPin.status === 'unproven' ? 'open_git_effect_pin_unproven' : `head_mismatch:${inspected.reason ?? inspected.kind}` };
  }
  const pin = openPin.pin;
  const matchesLiveHead = pin.mode === 'absent'
    ? inspected.headSha !== null && inspected.headEntry === null
    : Boolean(inspected.headEntry?.type === 'blob' && inspected.headMode === pin.mode && inspected.headBlobOid === pin.head_blob_before);
  if (!matchesLiveHead) {
    return { ok: false, reason: 'open_git_effect_pin_mismatch' };
  }
  return { ok: true, expectedHeadPin: pin };
}

/**
 * Step 2 unexported DB mutation check (Loop 3 #7): live running/recovering/recovery requests,
 * uncommitted/failed-not-settled Git effects (with strict V2 manifest validation), and
 * uncommitted/recovering/failed withdrawal-mirror effects (reusing `mirrorGates` semantics).
 */
export async function hasUnexportedDbMutation(
  engine: BrainEngine,
  input: {
    sourceId: string;
    sourceIncarnation: string;
    worktreeId: string;
    slug: string;
    pageId: number | null;
    sourcePath: string;
    excludeIds?: readonly string[];
  },
): Promise<boolean> {
  if (lacksRawSql(engine)) return true;
  const exclude = input.excludeIds?.length ? [...new Set(input.excludeIds)] : [];
  const rows = await engine.executeRaw<{ found: number }>(
    `SELECT 1 AS found FROM persistence_requests r
     WHERE r.source_id = $1 AND r.source_incarnation = $3::uuid AND NOT (r.id = ANY($7::uuid[]))
       AND (r.worktree_id = $2::uuid OR r.worktree_id IS NULL)
       AND (r.state IN ('running', 'recovering') OR r.recovery IS NOT NULL)
       AND (r.slug = $4 OR ($5::int IS NOT NULL AND r.page_id = $5::int)
            OR r.intent->>'path' = $6 OR r.intent->>'sourcePath' = $6
            OR r.intent->'renameFrom'->>'slug' = $4 OR r.intent->'renameFrom'->>'sourcePath' = $6)
     UNION ALL
     SELECT 1 AS found FROM persistence_effects e JOIN persistence_requests r ON r.id = e.request_id
     WHERE r.source_id = $1 AND r.source_incarnation = $3::uuid AND e.worktree_id = $2::uuid AND NOT (r.id = ANY($7::uuid[])) AND e.kind = 'git'
       AND (e.recovery IS NOT NULL OR (e.state <> 'committed' AND NOT (e.data ? 'settled')))
       AND (e.data->>'relative_path' = $6 OR right(COALESCE(e.data->>'relative_path',''), length($6)+1) = '/' || $6
            OR (
              NOT (e.data ? 'deleted_target')
              AND NOT (e.data ? 'deleted_targets')
              AND COALESCE(e.data->>'version', '') NOT IN ('2', '3')
              AND (r.slug = $4 OR ($5::int IS NOT NULL AND r.page_id = $5::int)
                OR COALESCE(e.data->>'source_scan', 'false') = 'true')
            )
            OR (
              e.data ? 'deleted_target'
              AND COALESCE(e.data->'deleted_target'->>'push_only', 'false') <> 'true'
              AND (
                COALESCE(e.data->>'deleted_target_done', 'false') <> 'true'
                OR (e.data ? 'retry_slugs' AND jsonb_typeof(e.data->'retry_slugs') = 'array'
                    AND e.data->'retry_slugs' @> to_jsonb(COALESCE(e.data->'deleted_target'->>'slug', e.data->'deleted_target'->>'relative_path')))
                OR (e.data ? 'parked' AND jsonb_typeof(e.data->'parked') = 'array' AND EXISTS (
                    SELECT 1 FROM jsonb_array_elements(e.data->'parked') p
                    WHERE COALESCE(p->>'slug', '') = '' OR p->>'slug' = COALESCE(e.data->'deleted_target'->>'slug', e.data->'deleted_target'->>'relative_path')
                ))
              )
              AND (r.slug = $4 OR ($5::int IS NOT NULL AND r.page_id = $5::int)
                OR e.data->'deleted_target'->>'relative_path' = $6 OR right(COALESCE(e.data->'deleted_target'->>'relative_path',''), length($6)+1) = '/' || $6)
            )
            OR (
              e.data ? 'deleted_targets' AND jsonb_typeof(e.data->'deleted_targets') = 'array'
              AND EXISTS (
                SELECT 1 FROM jsonb_array_elements(e.data->'deleted_targets') dt
                WHERE COALESCE(dt->>'push_only', 'false') <> 'true'
                  AND (
                    NOT (e.data ? 'deleted_targets_done' AND jsonb_typeof(e.data->'deleted_targets_done') = 'array'
                         AND e.data->'deleted_targets_done' @> to_jsonb(COALESCE(dt->>'slug', dt->>'relative_path')))
                    OR (e.data ? 'retry_slugs' AND jsonb_typeof(e.data->'retry_slugs') = 'array'
                        AND e.data->'retry_slugs' @> to_jsonb(COALESCE(dt->>'slug', dt->>'relative_path')))
                    OR (e.data ? 'parked' AND jsonb_typeof(e.data->'parked') = 'array' AND EXISTS (
                        SELECT 1 FROM jsonb_array_elements(e.data->'parked') p
                        WHERE COALESCE(p->>'slug', '') = '' OR p->>'slug' = COALESCE(dt->>'slug', dt->>'relative_path')
                    ))
                  )
                  AND (dt->>'slug' = $4 OR dt->>'relative_path' = $6 OR right(COALESCE(dt->>'relative_path',''), length($6)+1) = '/' || $6)
              )
            )
            OR (e.data->>'version' IN ('2', '3') AND (
              NOT (e.data ? 'targets') OR jsonb_typeof(e.data->'targets') IS DISTINCT FROM 'array'
              OR EXISTS (
                SELECT 1 FROM jsonb_array_elements(e.data->'targets') t
                WHERE jsonb_typeof(t) IS DISTINCT FROM 'object'
                  OR jsonb_typeof(t->'slug') IS DISTINCT FROM 'string' OR length(COALESCE(t->>'slug','')) = 0
                  OR jsonb_typeof(t->'page_id') IS DISTINCT FROM 'number'
              )
              OR e.data->'targets' @> jsonb_build_array(jsonb_build_object('slug', $4))
              OR ($5::int IS NOT NULL AND e.data->'targets' @> jsonb_build_array(jsonb_build_object('page_id', $5::int)))
            )))
     UNION ALL
     SELECT 1 AS found FROM persistence_effects e
     WHERE e.worktree_id = $2::uuid AND e.kind = 'withdrawal-mirror'
       AND (e.recovery IS NOT NULL OR e.state <> 'committed')
       AND NOT (e.data ? 'settled')
       AND (
         NOT (e.data ? 'targets') OR jsonb_typeof(e.data->'targets') IS DISTINCT FROM 'array'
         OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(e.data->'targets') t
           WHERE jsonb_typeof(t) IS DISTINCT FROM 'object'
             OR jsonb_typeof(t->'slug') IS DISTINCT FROM 'string' OR length(COALESCE(t->>'slug','')) = 0
         )
         OR e.data->'targets' @> jsonb_build_array(jsonb_build_object('slug', $4))
         OR (e.data ? 'retry_slugs' AND jsonb_typeof(e.data->'retry_slugs') = 'array' AND e.data->'retry_slugs' @> to_jsonb($4::text))
         OR (e.data ? 'parked' AND jsonb_typeof(e.data->'parked') = 'array' AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(e.data->'parked') p WHERE COALESCE(p->>'slug', '') = '' OR p->>'slug' = $4
         ))
       )
     LIMIT 1`,
    [input.sourceId, input.worktreeId, input.sourceIncarnation, input.slug, input.pageId, input.sourcePath, exclude],
  );
  return rows.length > 0;
}

/**
 * GST-5715 (Loop 3 #6): managed-sync exact path-eligibility screen (`sync.exclude`, `sync.include_hidden`,
 * reserved skill bundle paths, strategy / `isSyncable`, metafile-pages, Windows colon refusal). Fail-closed on error.
 */
export async function isManagedSyncPathEligible(
  engine: BrainEngine,
  input: { sourceId: string; root: string; gitRoot: string; sourcePath: string; headSha: string | null; signal?: AbortSignal },
): Promise<boolean> {
  try {
    const [source] = await engine.executeRaw<{ config: Record<string, unknown> | null; last_commit: string | null }>(
      'SELECT config, last_commit FROM sources WHERE id=$1', [input.sourceId],
    );
    if (!source) return false;
    const nativeRoot = await realpath(input.root);
    const nativeGitRoot = await realpath(input.gitRoot);
    const scope = relative(nativeGitRoot, nativeRoot).split(sep).join('/');
    const [exclude, includeHiddenRaw, metafilePages, slugMode] = await Promise.all([
      syncExcludePatterns(engine, []),
      engine.getConfig('sync.include_hidden'),
      readMetafilePagesMode(engine),
      scope ? resolveSlugRootMode(engine, { sourceId: input.sourceId, explicitGitRoot: false, slugPrefix: resolveSlugForPath(join(scope, 'x.md')).slice(0, -2), dryRun: true })
        : Promise.resolve('git-root' as const),
    ]);
    const includeHidden = (includeHiddenRaw ?? '').split(/[\n,]/).map(v => v.trim()).filter(Boolean).map(v => v.endsWith('/') ? `${v}**` : v);
    const strategy = (source.config?.strategy as string | undefined) ?? 'markdown';
    const relFromRoot = input.sourcePath.replace(/\\/g, '/').replace(/^\.\//, '');
    const gitPath = scope && slugMode === 'source-root' ? `${scope}/${relFromRoot}` : relFromRoot;
    const sourceRelative = (p: string) => (scope && p.startsWith(`${scope}/`) ? p.slice(scope.length + 1) : p);
    if (scope && !gitPath.startsWith(`${scope}/`) && slugMode === 'source-root') return false;
    if (matchesAnyGlob(sourceRelative(gitPath), exclude)) return false;
    if (isReservedSkillBundlePath(slugMode === 'source-root' ? sourceRelative(gitPath) : gitPath)) return false;
    if (isWindowsColonTarget(gitPath)) return false;
    const levelMetafiles = levelMetafilePages(metafilePages, input.gitRoot, [input.headSha, source.last_commit], null, scope);
    return isSyncable(gitPath, {
      strategy: strategy as 'markdown',
      includeHidden,
      metafilePage: levelMetafiles.metafilePage,
      ...(scope ? { scopeRel: sourceRelative } : {}),
    });
  // silent-read-ok: unreadable or malformed sync eligibility config fails closed (refuses fast-import).
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return false;
  }
}

/**
 * Loop 3 #8c: check whether a stacked dirty working-tree edit drops ordinary prose (or any non-empty line) present
 * in the committed `HEAD` blob. Uses line multiplicity so duplicate lines dropped are still caught.
 */
export function stackedEditDropsProse(headText: string, diskText: string): boolean {
  const countLines = (text: string) => {
    const counts = new Map<string, number>();
    for (const raw of text.replace(/\r\n/g, '\n').split('\n')) {
      const line = raw.trim();
      if (!line) continue;
      counts.set(line, (counts.get(line) ?? 0) + 1);
    }
    return counts;
  };
  const headLines = countLines(headText);
  const diskLines = countLines(diskText);
  for (const [line, need] of headLines) {
    if ((diskLines.get(line) ?? 0) < need) return true;
  }
  return false;
}

interface AncestorProofResult {
  status: 'proven' | 'unproven' | 'rewound';
  baseCommit?: string;
  baseBlobOid?: string;
  lastCommit?: string | null;
}

/**
 * Step 3: positive revision-bound ancestor proof (reusing `readSyncImportProvenance`, `gbrainWroteHeldBytes`
 * narrowed to `snapshot.revision`, and `readRevisionAttestations`), checking every ancestor blob's type & size via
 * `git cat-file --batch-check` BEFORE loading its bytes (Loop 3 #8b).
 */
async function proveRevisionBoundAncestor(
  engine: BrainEngine,
  input: {
    sourceId: string;
    sourceIncarnation: string;
    root: string;
    relPath: string;
    slug: string;
    sourcePath: string;
    snapshot: PageSnapshot;
    headSha: string;
    activePack?: ParseOpts['activePack'];
    signal?: AbortSignal;
  },
): Promise<AncestorProofResult> {
  const [source] = await engine.executeRaw<{ last_commit: string | null }>('SELECT last_commit FROM sources WHERE id=$1', [input.sourceId]);
  const lastCommit = source?.last_commit ?? null;
  if (!lastCommit) return { status: 'unproven', lastCommit: null };
  if (!(await isAncestor(input.root, lastCommit, input.headSha, input.signal))) {
    return { status: 'rewound', lastCommit };
  }
  const [prov, commitsRaw] = await Promise.all([
    readSyncImportProvenance(engine, input.sourceId, input.sourceIncarnation, input.snapshot.page.id),
    pathFirstParentCommits(input.root, input.headSha, input.relPath, 32, input.signal),
  ]);
  const revProv = prov && prov.revision === input.snapshot.revision ? prov : null;
  const candidateCommits: string[] = [];
  if (commitsRaw) {
    for (const c of commitsRaw) {
      candidateCommits.push(c);
      if (c === lastCommit) break;
    }
  }
  if (!candidateCommits.includes(lastCommit)) candidateCommits.push(lastCommit);

  const specs = candidateCommits.map(c => `${c}:./${input.relPath}`);
  const metas = await catFileBatchCheck(input.root, specs, input.signal);
  if (!metas) return { status: 'unproven', lastCommit };

  for (let i = 0; i < candidateCommits.length; i++) {
    const commit = candidateCommits[i]!;
    const meta = metas[i];
    if (!meta || meta.missing || meta.type !== 'blob' || !meta.oid || (meta.size ?? Infinity) > PAGE_MAX_BYTES) continue;
    const raw = await blobBytes(input.root, meta.oid, PAGE_MAX_BYTES, input.signal);
    if (!raw) continue;
    const text = raw.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(raw)) continue;
    const rawHash = sha256(raw);
    const provMatch = revProv !== null && (
      revProv.blob_oid === meta.oid || revProv.disk_blob_oid === meta.oid
      || revProv.raw_sha256 === rawHash || revProv.disk_sha256 === rawHash
    );
    const effectMatch = provMatch || await gbrainWroteHeldBytes(
      engine,
      { source_id: input.sourceId, slug: input.slug, raw_file_hash: rawHash, page_id: input.snapshot.page.id },
      { revisionOnly: input.snapshot.revision, committedOnly: true, sourcePath: input.sourcePath },
    );
    if (effectMatch && await fileMatchesSnapshot(engine, input.slug, text, input.snapshot, input.sourcePath, input.activePack)) {
      return { status: 'proven', baseCommit: commit, baseBlobOid: meta.oid, lastCommit };
    }
  }

  // Arm 2: pre-provenance last_commit fallback when revision attestation confirms sync/import origin.
  const lastIdx = candidateCommits.indexOf(lastCommit);
  const lastMeta = lastIdx >= 0 ? metas[lastIdx] : undefined;
  if (lastMeta && !lastMeta.missing && lastMeta.type === 'blob' && lastMeta.oid && (lastMeta.size ?? Infinity) <= PAGE_MAX_BYTES) {
    const [lastReq] = await engine.executeRaw<{ request_id: string | null }>(
      `SELECT id::text AS request_id FROM persistence_requests
       WHERE source_id=$1 AND source_incarnation=$2::uuid AND slug=$3 AND state='committed'
         AND (outcome->>'revision'=$4 OR outcome->'page'->>'revision'=$4)
       ORDER BY sequence DESC LIMIT 1`,
      [input.sourceId, input.sourceIncarnation, input.slug, input.snapshot.revision],
    );
    const [att] = lastReq?.request_id
      ? await (await import('./sync-pass.ts')).readRevisionAttestations(engine, input.sourceId, input.sourceIncarnation, [{
        pageId: input.snapshot.page.id, requestId: lastReq.request_id, revision: input.snapshot.revision, sourcePath: input.sourcePath,
      }])
      : [];
    if (att?.arm1) {
      const raw = await blobBytes(input.root, lastMeta.oid, PAGE_MAX_BYTES, input.signal);
      if (raw && Buffer.from(raw.toString('utf8'), 'utf8').equals(raw)
        && await fileMatchesSnapshot(engine, input.slug, raw.toString('utf8'), input.snapshot, input.sourcePath, input.activePack)) {
        return { status: 'proven', baseCommit: lastCommit, baseBlobOid: lastMeta.oid, lastCommit };
      }
    }
  }
  return { status: 'unproven', lastCommit };
}

export type DriftClassification =
  | { kind: 'excluded'; reason: string }
  | { kind: 'sync_lag_file_ahead'; headCommit: string; headBlob: string; headMode: '100644' | '100755'; baseCommit: string; importFrom: string; blobBytes: Buffer; blobText: string; beforeHash: string }
  | { kind: 'pending_import'; importFrom: string; reason: string }
  | { kind: 'frontmatter_only_drift'; headCommit: string; baseCommit: string }
  | { kind: 'uncommitted_local_edit'; headCommit: string; headBlob: string | null; baseCommit: string | null; stacked: boolean; mtimeMs: number; relPath: string }
  | { kind: 'true_divergence'; reason: string };

export interface ClassifyDriftInput {
  sourceId: string;
  sourceIncarnation: string;
  worktreeId: string | null;
  binding: WorktreeBinding;
  root: string;
  path: string;
  slug: string;
  operation: string;
  intentKind?: string | null;
  snapshot: PageSnapshot;
  expectedRevisionSet?: boolean;
  multiPageTargets?: boolean;
  publicationGroupKey?: string | null;
  fastImportEnabled: boolean;
  excludeRequestIds?: readonly string[];
  activePack?: ParseOpts['activePack'];
  frontmatterSpliceCandidate?: () => Promise<boolean>;
  signal?: AbortSignal;
}

/**
 * Total precedence-ordered mismatch classifier (Steps 1-6). First matching step wins.
 * Zero forward references; 100% deterministic (zero LLM calls).
 */
export async function classifyFileDrift(engine: BrainEngine, input: ClassifyDriftInput): Promise<DriftClassification> {
  // Step 1: Scope / multi-page / repo-less / !raw_sql exclusions.
  if (input.multiPageTargets === true || isExcludedPublicationGroup(input.publicationGroupKey)) return { kind: 'excluded', reason: 'multi_page_or_batch' };
  if (!input.worktreeId || !input.binding.local_path || !insideGitCheckout(input.binding.local_path)) return { kind: 'excluded', reason: 'not_git_checkout' };
  if (input.binding.canonical_git !== true && !(await gitDurabilityPolicy(input.binding, input.binding.local_path)).durable) return { kind: 'excluded', reason: 'not_git_durable' };
  if (lacksRawSql(engine)) return { kind: 'excluded', reason: 'lacks_raw_sql' };

  // Step 2: Hard structural, Git, and policy safety screen (HIGHEST PRECEDENCE -> always true_divergence).
  const sourcePath = input.snapshot.page.source_path;
  if (!sourcePath || input.snapshot.page.deleted_at || isSegmentedPage(input.snapshot.page)) {
    return { kind: 'true_divergence', reason: 'unrecorded_deleted_or_segmented' };
  }
  const file = await readBoundedRegularFile(input.root, input.path, PAGE_MAX_BYTES, input.signal);
  if (!file.ok) return { kind: 'true_divergence', reason: file.reason };
  const relPath = relative(input.root, input.path).split(sep).join('/');
  if (await conflictOrOperation(input.root, input.path, input.signal)) return { kind: 'true_divergence', reason: 'git_conflict_or_operation' };

  const inspected = await inspectGitPathAsync(input.root, relPath, file.bytes, file.localExec, input.signal);
  if (inspected.kind === 'unsafe_git_state') return { kind: 'true_divergence', reason: `unsafe_git_state:${inspected.reason ?? 'unknown'}` };

  const pinnedBlob = inspected.kind === 'clean_committed' && inspected.headBlobOid
    ? await blobBytes(input.root, inspected.headBlobOid, PAGE_MAX_BYTES, input.signal)
    : null;
  if (inspected.kind === 'clean_committed' && !pinnedBlob) return { kind: 'true_divergence', reason: 'pinned_blob_unreadable_or_oversized' };
  const candidateBytes = pinnedBlob ?? file.bytes;
  const candidateText = pinnedBlob ? pinnedBlob.toString('utf8') : file.text;
  if (pinnedBlob && !Buffer.from(candidateText, 'utf8').equals(pinnedBlob)) return { kind: 'true_divergence', reason: 'pinned_blob_invalid_utf8' };

  if (nullBytesRefusal(relPath, candidateText) !== null) return { kind: 'true_divergence', reason: 'null_bytes' };
  if (filterOwnedRefusal(relPath, candidateText, inspected.filterDriver, input.sourceId, true) !== null) return { kind: 'true_divergence', reason: 'filter_owned' };
  try { await assertSyncPageOrigin(engine, input.sourceId, sourcePath, input.snapshot.page.id, true); }
  // silent-read-ok: origin refusal classifies as fail-closed true_divergence
  catch (err) { rethrowCapabilityRefusal(err); return { kind: 'true_divergence', reason: 'shared_or_ambiguous_origin' }; }

  if (await hasUnexportedDbMutation(engine, {
    sourceId: input.sourceId, sourceIncarnation: input.sourceIncarnation, worktreeId: input.worktreeId,
    slug: input.slug, pageId: input.snapshot.page.id, sourcePath, excludeIds: input.excludeRequestIds,
  })) {
    return { kind: 'true_divergence', reason: 'unexported_db_mutation' };
  }

  // Step 3: Prove DB -> Git ancestry via persisted provenance / attestation (zero LLM).
  const proof = inspected.headSha
    ? await proveRevisionBoundAncestor(engine, {
      sourceId: input.sourceId, sourceIncarnation: input.sourceIncarnation,
      root: input.root, relPath, sourcePath, slug: input.slug,
      snapshot: input.snapshot, headSha: inspected.headSha, activePack: input.activePack, signal: input.signal,
    })
    : { status: 'unproven' as const, lastCommit: null };

  // Step 4: Class 1 (sync_lag_file_ahead vs pending_import) when working tree is clean & committed at HEAD
  // AND HEAD actually moved ahead of sources.last_commit for this path (outside-voice#7: never classify
  // DB-only drift where sources.last_commit already holds HEAD's blob as pending_import).
  if (inspected.kind === 'clean_committed' && inspected.headSha && inspected.headBlobOid && inspected.headMode && pinnedBlob) {
    const importFrom = proof.lastCommit ?? '';
    let headAheadOfCheckpoint = !importFrom;
    if (importFrom && importFrom !== inspected.headSha) {
      const lastEntry = await lsTreeEntry(input.root, importFrom, relPath, input.signal);
      if (lastEntry !== 'error') {
        headAheadOfCheckpoint = !(lastEntry?.type === 'blob' && lastEntry.oid === inspected.headBlobOid);
      }
    }
    if (headAheadOfCheckpoint) {
      const recordedBefore = { source_path: sourcePath, source_uri: input.snapshot.page.source_uri ?? null };
      const storedStrictCls = await strictPageClass(engine, input.sourceId, input.root, input.snapshot.page, recordedBefore);
      let incomingStrictCls = storedStrictCls;
      if (incomingStrictCls === null) {
        const parsedIncoming = parseMarkdown(candidateText, input.slug, { activePack: input.activePack });
        incomingStrictCls = await strictPageClass(engine, input.sourceId, input.root, {
          id: input.snapshot.page.id, slug: input.slug, type: parsedIncoming.type, frontmatter: parsedIncoming.frontmatter,
        }, recordedBefore);
      }
      const canFastImport = input.fastImportEnabled
        && canFastImportOperation(input.operation, input.intentKind, input.expectedRevisionSet)
        && storedStrictCls === null
        && incomingStrictCls === null
        && proof.status === 'proven'
        && !!proof.baseCommit
        && proof.baseBlobOid !== inspected.headBlobOid;
      if (canFastImport && proof.baseCommit) {
        const [eligible, busySet] = await Promise.all([
          isManagedSyncPathEligible(engine, {
            sourceId: input.sourceId, root: input.root, gitRoot: input.binding.local_path,
            sourcePath, headSha: inspected.headSha, signal: input.signal,
          }),
          loadRepairBusySet(engine, input.sourceId, input.sourceIncarnation, { excludeIds: input.excludeRequestIds, ignoreNonSyncQueued: true }),
        ]);
        if (eligible && !repairBusy(busySet, { path: relPath, sourcePath, slug: input.slug })) {
          return {
            kind: 'sync_lag_file_ahead',
            headCommit: inspected.headSha,
            headBlob: inspected.headBlobOid,
            headMode: inspected.headMode,
            baseCommit: proof.baseCommit,
            importFrom,
            blobBytes: pinnedBlob,
            blobText: candidateText,
            beforeHash: sha256(pinnedBlob),
          };
        }
      }
      return { kind: 'pending_import', importFrom, reason: canFastImport ? 'ineligible_or_repair_busy' : 'fast_import_disabled_or_unproven' };
    }
  }

  // Step 5: Class 4 (#8109 frontmatter-only drift) ONLY when HEAD has NOT moved ahead of DB (blob(HEAD) === blob(C_base)).
  if (proof.status === 'proven' && proof.baseCommit && proof.baseBlobOid === inspected.headBlobOid && input.frontmatterSpliceCandidate) {
    if (await input.frontmatterSpliceCandidate()) {
      return { kind: 'frontmatter_only_drift', headCommit: inspected.headSha!, baseCommit: proof.baseCommit };
    }
  }

  // Explicit non-hard-safety true_divergence reasons for known committed/CRLF states instead of unclassified_fallback.
  if (inspected.kind === 'clean_committed') return { kind: 'true_divergence', reason: 'db_diverged_from_committed_head' };
  if (inspected.kind === 'conversion_or_crlf') return { kind: 'true_divergence', reason: 'conversion_or_crlf' };

  // Step 6: Class 2 (uncommitted_local_edit) vs Class 3 (true_divergence).
  if (inspected.kind === 'dirty_unstaged' || inspected.kind === 'dirty_staged_equal') {
    const maxAgeMs = await readUncommittedMaxAgeMs(engine);
    if (Date.now() - file.mtimeMs > maxAgeMs) return { kind: 'true_divergence', reason: 'uncommitted_edit_too_old' };
    const stacked = proof.status === 'proven' ? proof.baseBlobOid !== inspected.headBlobOid : true;
    if (await protectedLocalEdit(engine, input.slug, file.text, input.snapshot, input.activePack)
      || await staleEditorSave(engine, input.slug, file.text, input.snapshot, input.activePack)) {
      return { kind: 'true_divergence', reason: 'protected_or_stale_local_edit' };
    }
    if (stacked) {
      // Loop 3 #8c: stacked dirty edits MUST NOT drop any Facts/Timeline row, protected key, OR ordinary prose line from HEAD!
      const headRaw = inspected.headBlobOid ? await blobBytes(input.root, inspected.headBlobOid, PAGE_MAX_BYTES, input.signal) : null;
      if (!headRaw) return { kind: 'true_divergence', reason: 'stacked_head_unreadable' };
      const headText = headRaw.toString('utf8');
      if (!Buffer.from(headText, 'utf8').equals(headRaw)) return { kind: 'true_divergence', reason: 'stacked_head_invalid_utf8' };
      if (stackedEditDropsProse(headText, file.text)) return { kind: 'true_divergence', reason: 'stacked_edit_drops_prose' };
    }
    return {
      kind: 'uncommitted_local_edit',
      headCommit: inspected.headSha!,
      headBlob: inspected.headBlobOid,
      baseCommit: proof.baseCommit ?? null,
      stacked,
      mtimeMs: file.mtimeMs,
      relPath,
    };
  }
  return { kind: 'true_divergence', reason: 'unclassified_fallback' };
}

function emitShadowDriftVerdict(sourceId: string, slug: string, operation: string, verdict: DriftClassification): void {
  const reason = 'reason' in verdict ? verdict.reason : verdict.kind;
  process.stderr.write(`[persistence] phase=drift_shadow source=${sourceId} slug=${slug} op=${operation} kind=${verdict.kind} reason=${reason}\n`);
}

async function readDriftSwitches(engine: BrainEngine): Promise<[boolean, boolean, boolean]> {
  const readSw = (name: 'fast_import_ahead' | 'uncommitted_precheck' | 'drift_classifier_shadow') =>
    // silent-read-ok: switch fallback defaults off
    writeSwitchOn(engine, name).catch(err => { rethrowCapabilityRefusal(err); return false; });
  return Promise.all([readSw('fast_import_ahead'), readSw('uncommitted_precheck'), readSw('drift_classifier_shadow')]);
}

/**
 * Observe-only shadow telemetry for `persistence.drift_classifier_shadow`. Never alters any response or throws.
 */
export async function observeShadowDriftClassification(engine: BrainEngine, input: ClassifyDriftInput): Promise<void> {
  try {
    const verdict = await classifyFileDrift(engine, input);
    emitShadowDriftVerdict(input.sourceId, input.slug, input.operation, verdict);
  // silent-read-ok: shadow telemetry must never affect writes or surface errors
  } catch (err) {
    rethrowCapabilityRefusal(err);
  }
}

/**
 * Observe-only shadow telemetry for non-classified real-write `source_changed` refusals (sync hold, missing file,
 * unrecorded source path, occupied path). Skips read-only probes (no `row.operation`) and never throws.
 */
export async function observeShadowDriftReason(
  engine: BrainEngine,
  input: {
    row: { source_id: string; worktree_id?: string | null; slug: string; operation?: string };
    reason: string;
    kind?: 'true_divergence' | 'excluded';
  },
): Promise<void> {
  const { row } = input;
  if (!row.worktree_id || !row.operation) return;
  try {
    if (!await writeSwitchOn(engine, 'drift_classifier_shadow')) return;
    process.stderr.write(`[persistence] phase=drift_shadow source=${row.source_id} slug=${row.slug} op=${row.operation} kind=${input.kind ?? 'true_divergence'} reason=${input.reason}\n`);
  // silent-read-ok: shadow telemetry must never affect writes or surface errors
  } catch (err) {
    rethrowCapabilityRefusal(err);
  }
}

/**
 * GST-5715: switch-gated three-way drift-classifier dispatch extracted from `page-prepare.ts`.
 * Returns `{ splice: string }` when frontmatter-only drift should splice, throws a classified refusal
 * (`sync_lag_file_ahead`, `pending_import`, `uncommitted_local_edit`, or `true_divergence`), or returns null to fall through.
 */
export async function resolveClassifiedFileDrift(
  engine: BrainEngine,
  input: {
    row: { id?: string | number; source_id: string; source_incarnation?: string; worktree_id?: string | null; slug: string; operation?: string; intent?: Record<string, unknown> | null };
    binding: WorktreeBinding;
    root: string;
    path: string;
    snapshot: PageSnapshot;
    remote: boolean;
    multiPageTargets?: boolean;
    activePack?: ParseOpts['activePack'];
    clock?: ClaimPhaseClock;
    computeSplice: () => Promise<string | null>;
    driftRefusal: (withLocalEdit: boolean) => Error;
  },
): Promise<{ splice: string } | null> {
  const { row } = input;
  if (!row.worktree_id || !row.operation) return null;
  const [fastImportOn, uncommittedWaitOn, shadowOn] = await readDriftSwitches(engine);
  if (!fastImportOn && !uncommittedWaitOn && !shadowOn) return null;
  const incarnation = row.source_incarnation
    ?? (await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [row.source_id]))[0]?.incarnation
    ?? '';
  let cachedSplice: string | null | undefined;
  const spliceCandidate = async () => {
    if (cachedSplice !== undefined) return cachedSplice !== null;
    cachedSplice = await input.computeSplice();
    return cachedSplice !== null;
  };
  const classifyInput: ClassifyDriftInput = {
    sourceId: row.source_id, sourceIncarnation: incarnation, worktreeId: row.worktree_id, binding: input.binding,
    root: input.root, path: input.path, slug: row.slug, operation: row.operation,
    intentKind: typeof row.intent?.kind === 'string' ? row.intent.kind : null,
    snapshot: input.snapshot,
    expectedRevisionSet: typeof row.intent?.expected_revision === 'string',
    multiPageTargets: input.multiPageTargets,
    publicationGroupKey: row.intent ? publicationGroupKey({ operation: row.operation, intent: row.intent }) : null,
    fastImportEnabled: fastImportOn || shadowOn,
    excludeRequestIds: typeof row.id === 'string' ? [row.id] : undefined,
    activePack: input.activePack,
    frontmatterSpliceCandidate: spliceCandidate,
    signal: input.clock?.signal,
  };
  if (fastImportOn || uncommittedWaitOn) {
    const verdict = await waitingOnWhile(input.clock, 'git', () => classifyFileDrift(engine, classifyInput));
    if (shadowOn) emitShadowDriftVerdict(classifyInput.sourceId, classifyInput.slug, classifyInput.operation, verdict);
    if (verdict.kind === 'sync_lag_file_ahead') {
      if (!fastImportOn) {
        throw pendingImportRefusal(row, input.remote, verdict.importFrom, { root: input.root, path: input.path });
      }
      const syncLagFileAhead = {
        root: input.root, path: input.path, relPath: relative(input.root, input.path).split(sep).join('/'),
        sourcePath: input.snapshot.page.source_path!, headCommit: verdict.headCommit, headBlob: verdict.headBlob,
        headMode: verdict.headMode, baseCommit: verdict.baseCommit, beforeHash: verdict.beforeHash,
        expectedRevision: input.snapshot.revision,
      };
      throw Object.assign(pendingImportRefusal(row, input.remote, verdict.importFrom, { root: input.root, path: input.path }), { syncLagFileAhead });
    }
    if (verdict.kind === 'pending_import') {
      throw pendingImportRefusal(row, input.remote, verdict.importFrom, { root: input.root, path: input.path });
    }
    if (verdict.kind === 'frontmatter_only_drift') {
      await spliceCandidate();
      if (cachedSplice !== null && cachedSplice !== undefined) return { splice: cachedSplice };
    }
    if (verdict.kind === 'uncommitted_local_edit') {
      const err = opError('source_changed', 'The canonical file has an uncommitted local edit.',
        `The canonical file of ${row.slug} in source ${row.source_id} has an uncommitted local edit (not yet committed to Git), so nothing was written. Commit or finish editing the file, or run gbrain sources reconcile ${row.source_id} ${row.slug} --brain host --preview, then retry with a new request_id.`,
        { detail: 'file_database_drift', reason: 'uncommitted_local_edit', fix: readFix(`Previews how page ${row.slug}'s canonical file and database copy reconcile; a preview never changes canonical content.`,
          { argv: ['gbrain', 'sources', 'reconcile', row.source_id, row.slug, '--brain', 'host', '--preview'] }) });
      throw Object.assign(err, {
        localEdit: { root: input.root, path: input.path },
        uncommittedEdit: { root: input.root, path: input.path, relPath: verdict.relPath, mtimeMs: verdict.mtimeMs, headCommit: verdict.headCommit, headBlob: verdict.headBlob },
      });
    }
    if (verdict.kind === 'true_divergence') {
      if (isHardSafetyDivergence(verdict.reason)) throw input.driftRefusal(false);
      return null;
    }
  } else if (shadowOn) {
    await waitingOnWhile(input.clock, 'git', () => observeShadowDriftClassification(engine, classifyInput));
  }
  return null;
}

/**
 * GST-6170: shared Layer 1 drift check for maintenance pre-admission (`prepared-maintenance.ts`).
 * Observes `op=submit_job` shadow telemetry when `drift_classifier_shadow` is ON, and allows admission
 * only when active Layer 1 switches can recover the classified drift; true divergence keeps #6643 B1 refusal.
 */
export async function checkMaintenanceDriftAdmission(
  engine: BrainEngine,
  input: {
    sourceId: string;
    sourceIncarnation: string;
    binding: WorktreeBinding;
    slug: string;
    intent: Record<string, unknown>;
    snapshot: PageSnapshot;
    livePath: string | null;
  },
): Promise<'allow' | 'refuse'> {
  if (!input.binding.local_path || !input.livePath || lacksRawSql(engine)) return 'refuse';
  const [fastImportOn, uncommittedWaitOn, shadowOn] = await readDriftSwitches(engine);
  if (!fastImportOn && !uncommittedWaitOn && !shadowOn) return 'refuse';
  const root = join(input.binding.local_path, input.binding.relative_path);
  const path = join(root, input.livePath);
  const relPath = relative(root, path).split(sep).join('/');
  const intentKind = typeof input.intent.kind === 'string' ? input.intent.kind : null;
  const content = typeof input.intent.content === 'string' ? input.intent.content : null;
  try {
    if (input.sourceIncarnation && await readGitHold(engine, input.sourceId, input.sourceIncarnation, relPath)) {
      if (shadowOn) emitShadowDriftVerdict(input.sourceId, input.slug, 'submit_job', { kind: 'true_divergence', reason: 'sync_held' });
      return 'refuse';
    }
    // silent-read-ok: missing schema pack falls back to untyped markdown match
    const pack = await loadActivePackForEngine(engine, { remote: false, sourceId: input.sourceId }).catch(err => { rethrowCapabilityRefusal(err); return null; });
    const verdict = await classifyFileDrift(engine, {
      sourceId: input.sourceId,
      sourceIncarnation: input.sourceIncarnation,
      worktreeId: input.binding.worktree_id,
      binding: input.binding,
      root,
      path,
      slug: input.slug,
      operation: 'submit_job',
      intentKind,
      snapshot: input.snapshot,
      expectedRevisionSet: typeof input.intent.expected_revision === 'string',
      publicationGroupKey: publicationGroupKey({ operation: 'submit_job', intent: input.intent }),
      fastImportEnabled: fastImportOn || shadowOn,
      activePack: pack?.manifest,
      frontmatterSpliceCandidate: content !== null
        ? async () => {
          const read = await readBoundedRegularFile(root, path);
          return read.ok && await frontmatterDriftWrite(engine, input.slug, read.text, input.snapshot, content, pack?.manifest) !== null;
        }
        : undefined,
    });
    const allow = (fastImportOn || uncommittedWaitOn)
      && ((verdict.kind === 'sync_lag_file_ahead' && fastImportOn)
        || verdict.kind === 'frontmatter_only_drift'
        || (verdict.kind === 'uncommitted_local_edit' && uncommittedWaitOn));
    if (!allow && shadowOn) emitShadowDriftVerdict(input.sourceId, input.slug, 'submit_job', verdict);
    return allow ? 'allow' : 'refuse';
  // silent-read-ok: maintenance drift classification fails closed to #6643 pre-admission refusal
  } catch (err) {
    rethrowCapabilityRefusal(err);
    return 'refuse';
  }
}

/**
 * GST-6170: routes post-prepare `localEditRefusal` failures in `coordinator.ts:finishUnpublishedFailure`
 * through the single shared `resolveClassifiedFileDrift` classifier (outside the worktree lock).
 */
export async function classifyPostPrepareDrift(
  engine: BrainEngine,
  row: WriteRequest,
  error: unknown,
  clock?: ClaimPhaseClock,
): Promise<{ error: unknown } | { reprepare: true } | null> {
  const target = (error as { postPrepareDrift?: { root: string; path: string; pageId?: number | null; expectedRevision?: string | null } } | null)?.postPrepareDrift;
  if (!target || !row.worktree_id || !row.operation || (row.target_kind ?? 'page') !== 'page'
    || isExcludedPublicationGroup(publicationGroupKey(row)) || lacksRawSql(engine)) {
    return null;
  }
  const [fastImportOn, uncommittedWaitOn, shadowOn] = await readDriftSwitches(engine);
  if (!fastImportOn && !uncommittedWaitOn && !shadowOn) return null;
  let binding: WorktreeBinding | null;
  let snapshot: PageSnapshot | null;
  let pack: Awaited<ReturnType<typeof loadActivePackForEngine>> | null = null;
  let read: BoundedFileResult;
  try {
    binding = await getWorktreeBinding(engine, row.source_id);
    snapshot = await engine.readPageSnapshot(row.slug, { sourceId: row.source_id, includeDeleted: true });
    if (!binding || !binding.local_path || binding.worktree_id !== row.worktree_id || !snapshot || snapshot.page.deleted_at || !snapshot.page.source_path) {
      if (shadowOn) {
        await observeShadowDriftReason(engine, {
          row,
          reason: !snapshot || snapshot.page.deleted_at ? 'unrecorded_deleted_or_segmented' : 'unrecorded_source_path',
        });
      }
      return null;
    }
    // Verify the post-prepare target matches the primary page's identity, revision, and canonical file path.
    if ((target.pageId != null && snapshot.page.id !== target.pageId)
      || (target.expectedRevision !== undefined && snapshot.revision !== target.expectedRevision)) {
      return null;
    }
    const mode = await scannerSlugRootMode(engine, row.source_id, target.root);
    const candidate = resolveSourceLocalFilePath(target.root, snapshot.page.source_path, row.slug, mode);
    const canonicalPath = candidate ? nativeFileTarget(binding.local_path, candidate) : null;
    if (!canonicalPath || canonicalPath !== target.path || !isWriteTargetContained(target.path, target.root)) return null;
    // Preserve sync holds just like prepareFileTarget: never classify a held path into fast_import_head or adoptLocalEdit.
    const relPath = relative(target.root, target.path).split(sep).join('/');
    if (row.source_incarnation && await readGitHold(engine, row.source_id, row.source_incarnation, relPath)) {
      if (shadowOn) await observeShadowDriftReason(engine, { row, reason: 'sync_held' });
      return null;
    }
    // silent-read-ok: missing schema pack falls back to untyped markdown match
    pack = await loadActivePackForEngine(engine, { remote: row.authority.remote, sourceId: row.source_id }).catch(err => { rethrowCapabilityRefusal(err); return null; });
    read = await readBoundedRegularFile(target.root, target.path, PAGE_MAX_BYTES, clock?.signal);
    if (read.ok && await fileMatchesSnapshot(engine, row.slug, read.text, snapshot, snapshot.page.source_path, pack?.manifest)) {
      return null;
    }
  // silent-read-ok: transient pre-classification read errors fall back to settling the original source_changed refusal
  } catch (readErr) {
    rethrowCapabilityRefusal(readErr);
    return null;
  }
  try {
    const classified = await resolveClassifiedFileDrift(engine, {
      row,
      binding,
      root: target.root,
      path: target.path,
      snapshot,
      remote: row.authority.remote,
      activePack: pack?.manifest,
      clock,
      computeSplice: () => read.ok ? frontmatterDriftWrite(engine, row.slug, read.text, snapshot, null, pack?.manifest) : Promise.resolve(null),
      driftRefusal: () => error as Error,
    });
    if (classified && !row.intent?.post_prepare_reprepared) return { reprepare: true };
    return null;
  } catch (classifiedError) {
    rethrowCapabilityRefusal(classifiedError);
    return classifiedError instanceof OperationError ? { error: classifiedError } : null;
  }
}

/**
 * GST-5715: switch-gated three-way HEAD fence helper extracted from `page-prepare.ts`.
 * Verifies a disk-matches-DB file against Git HEAD when `persistence.three_way_head_fence` is enabled.
 */
const HARD_SAFETY_DIVERGENCE_REASONS: ReadonlySet<string> = new Set([
  ...BOUNDED_FILE_READ_ERRORS, 'aborted',
  'git_conflict_or_operation', 'pinned_blob_unreadable_or_oversized', 'pinned_blob_invalid_utf8',
  'filter_owned', 'shared_or_ambiguous_origin',
  'protected_or_stale_local_edit', 'stacked_head_unreadable', 'stacked_head_invalid_utf8', 'stacked_edit_drops_prose',
]);

export function isHardSafetyDivergence(reason: string): boolean {
  if (HARD_SAFETY_DIVERGENCE_REASONS.has(reason)) return true;
  return reason.startsWith('unsafe_git_state:')
    && reason !== 'unsafe_git_state:absent_in_head'
    && reason !== 'unsafe_git_state:absent_in_index';
}

/**
 * GST-5715: under the worktree lock (before writing new bytes to disk), refresh `file.expectedHeadPin`
 * when a prior coordinated Git effect committed the exact `expectedBeforeHash` bytes between prepare and
 * publish. Refuses if HEAD moved to different bytes or the Git index holds uncoordinated staged changes.
 */
export async function refreshExpectedHeadPinUnderLock(
  file: { root: string; path: string; expectedHeadPin?: GitHeadPin; expectedBeforeHash?: string | null },
  signal?: AbortSignal,
): Promise<{ ok: true; pin: GitHeadPin } | { ok: false; reason: string }> {
  const pin = file.expectedHeadPin;
  if (!pin) return { ok: true, pin: pin! };
  const relToRoot = relative(file.root, file.path).split(sep).join('/');
  // Brand-new file creation (expectedBeforeHash === null, pin.mode === 'absent'): verify HEAD still has no entry and nothing is staged at relToRoot.
  if (file.expectedBeforeHash == null) {
    if (pin.mode !== 'absent') {
      const status = await headCommitStatus(file.root, signal);
      if (status.status !== 'commit') return { ok: false, reason: 'head_unreadable_before_publish' };
      const [entry, idx] = await Promise.all([
        lsTreeEntry(file.root, status.sha, relToRoot, signal),
        lsFilesEol(file.root, relToRoot, signal),
      ]);
      if (entry === 'error' || idx === null) return { ok: false, reason: 'head_unreadable_before_publish' };
      if (entry === null && idx.length === 0) return { ok: true, pin };
      if (entry !== null && entry.type === 'blob' && entry.mode === pin.mode && entry.oid === pin.head_blob_before
        && idx.length === 1 && idx[0]!.stage === '0' && idx[0]!.mode === pin.mode && idx[0]!.oid === pin.head_blob_before) {
        return { ok: true, pin };
      }
      return { ok: false, reason: 'head_changed_before_publish:absent_delete_pin_mismatch' };
    }
    const status = await headCommitStatus(file.root, signal);
    if (status.status === 'error') return { ok: false, reason: 'head_unreadable_before_publish' };
    const idx = await lsFilesEol(file.root, relToRoot, signal);
    if (idx === null || idx.length > 0) return { ok: false, reason: idx === null ? 'index_unreadable_before_publish' : 'index_staged_before_publish' };
    if (status.status === 'unborn') return { ok: true, pin };
    const entry = await lsTreeEntry(file.root, status.sha, relToRoot, signal);
    return entry === null ? { ok: true, pin } : { ok: false, reason: entry === 'error' ? 'head_unreadable_before_publish' : 'head_created_before_publish' };
  }
  const streamed = await streamRegularFileDigests(file.root, file.path, signal);
  if (!streamed.ok) return { ok: false, reason: streamed.reason };
  if (streamed.sha256 !== file.expectedBeforeHash) return { ok: false, reason: 'disk_changed_before_pin_refresh' };
  if (pin.mode === 'absent') {
    const status = await headCommitStatus(file.root, signal);
    if (status.status === 'unborn') {
      const idx = await lsFilesEol(file.root, relToRoot, signal);
      if (idx === null || idx.length > 0) return { ok: false, reason: idx === null ? 'index_unreadable_before_publish' : 'index_staged_before_publish' };
      return { ok: true, pin };
    }
  }
  const inspected = await inspectGitPathAsync(file.root, relToRoot, { sha1: streamed.gitSha1, sha256: streamed.gitSha256 }, streamed.localExec, signal);
  // Reject unsafe Git states (staged_only_diff, unmerged_stage, mode_mismatch, etc.); allow only pending-create absent_in_head with no conflicting staged index.
  if (inspected.kind === 'unsafe_git_state') {
    const allowedPendingCreate = pin.mode === 'absent' && inspected.reason === 'absent_in_head'
      && (inspected.indexBlobOid === null || inspected.indexBlobOid === inspected.diskBlobOid);
    if (!allowedPendingCreate) {
      return { ok: false, reason: `head_changed_before_publish:${inspected.reason ?? inspected.kind}` };
    }
  }
  const matchesCurrentPin = pin.mode === 'absent'
    ? inspected.headSha !== null && inspected.headEntry === null
    : inspected.headMode === pin.mode && inspected.headBlobOid === pin.head_blob_before;
  if (matchesCurrentPin) return { ok: true, pin };
  if (inspected.kind === 'clean_committed' && inspected.headMode && inspected.headBlobOid) {
    const refreshed: GitHeadPin = { mode: inspected.headMode, head_blob_before: inspected.headBlobOid };
    file.expectedHeadPin = refreshed;
    return { ok: true, pin: refreshed };
  }
  if (inspected.kind === 'conversion_or_crlf' && inspected.headMode && inspected.headBlobOid && inspected.indexBlobOid === inspected.headBlobOid) {
    const cleanCommitted = inspected.diskBlobOid === inspected.headBlobOid || (await committedBlob(file.root, file.path, signal)) === inspected.headBlobOid;
    if (cleanCommitted) {
      const refreshed: GitHeadPin = { mode: inspected.headMode, head_blob_before: inspected.headBlobOid };
      file.expectedHeadPin = refreshed;
      return { ok: true, pin: refreshed };
    }
  }
  return { ok: false, reason: `head_changed_before_publish:${inspected.reason ?? inspected.kind}` };
}

/**
 * GST-5715 (outside-voice#4): switch-gated three-way HEAD fence for brand-new canonical file creations.
 * Verifies the path is absent in HEAD and records `{ mode: 'absent', head_blob_before: null }` so an
 * immediate follow-up write before creation's async Git effect commits still passes the HEAD fence.
 */
export async function assertNewFileHeadFence(
  engine: BrainEngine,
  input: {
    row: { source_id: string; worktree_id?: string | null; slug: string };
    binding: WorktreeBinding;
    root: string;
    path: string;
    clock?: ClaimPhaseClock;
  },
): Promise<GitHeadPin | undefined> {
  const { row } = input;
  if (!row.worktree_id || lacksRawSql(engine) || !input.binding.local_path || !insideGitCheckout(input.binding.local_path)) return undefined;
  // silent-read-ok: switch fallback defaults off
  const enabled = await writeSwitchOn(engine, 'three_way_head_fence').catch(err => { rethrowCapabilityRefusal(err); return false; });
  if (!enabled) return undefined;
  if (isSourceDbOnlySlug(input.root, row.slug, 'refuse')) return undefined;
  if (input.binding.canonical_git !== true && !(await gitDurabilityPolicy(input.binding, input.binding.local_path)).durable) return undefined;
  const relToRoot = relative(input.root, input.path).split(sep).join('/');
  const check = await waitingOnWhile(input.clock, 'git', async () => {
    const status = await headCommitStatus(input.root, input.clock?.signal);
    if (status.status === 'error') return { kind: 'error' as const };
    const idx = await lsFilesEol(input.root, relToRoot, input.clock?.signal);
    if (idx === null) return { kind: 'error' as const };
    if (idx.length > 0) return { kind: 'staged' as const };
    if (status.status === 'unborn') return { kind: 'absent' as const };
    const entry = await lsTreeEntry(input.root, status.sha, relToRoot, input.clock?.signal);
    if (entry === 'error') return { kind: 'error' as const };
    return entry === null ? { kind: 'absent' as const } : { kind: 'exists' as const };
  });
  if (check.kind === 'absent') return { mode: 'absent', head_blob_before: 'absent' };
  if (check.kind === 'error') {
    throw opError('source_changed', 'Could not verify Git HEAD before creating the canonical file.',
      `Git HEAD or index could not be inspected for ${row.slug} in source ${row.source_id}, so nothing was written. Inspect git status on the brain host, then retry with a new request_id.`,
      { detail: 'file_database_drift', fix: readFix(`Previews how page ${row.slug}'s canonical file and database copy reconcile; a preview never changes canonical content.`,
        { argv: ['gbrain', 'sources', 'reconcile', row.source_id, row.slug, '--brain', 'host', '--preview'] }) });
  }
  throw opError('source_changed', check.kind === 'staged' ? 'The canonical path already has staged changes in Git.' : 'The canonical path already exists in Git HEAD.',
    `The canonical path of ${row.slug} in source ${row.source_id} is absent on disk but already exists in Git ${check.kind === 'staged' ? 'index' : 'HEAD'}, so nothing was written. Inspect git status or run gbrain sources sync ${row.source_id}, then retry with a new request_id.`,
    { detail: 'file_database_drift', fix: readFix(`Previews how page ${row.slug}'s canonical file and database copy reconcile; a preview never changes canonical content.`,
      { argv: ['gbrain', 'sources', 'reconcile', row.source_id, row.slug, '--brain', 'host', '--preview'] }) });
}

export async function assertMatchedFileHeadFence(
  engine: BrainEngine,
  input: {
    row: { source_id: string; source_incarnation?: string; worktree_id?: string | null; slug: string };
    binding: WorktreeBinding;
    root: string;
    path: string;
    snapshot: PageSnapshot;
    diskBytes?: Buffer | null;
    localExec?: boolean;
    clock?: ClaimPhaseClock;
  },
): Promise<GitHeadPin | undefined> {
  const { row } = input;
  if (!row.worktree_id) return undefined;
  // silent-read-ok: switch fallback defaults off
  const enabled = await writeSwitchOn(engine, 'three_way_head_fence').catch(err => { rethrowCapabilityRefusal(err); return false; });
  if (!enabled) return undefined;
  if (publishesDatabaseOnly(input.root, row.slug, input.snapshot)) return undefined;
  const incarnation = row.source_incarnation
    ?? (await engine.executeRaw<{ incarnation: string }>('SELECT incarnation FROM sources WHERE id=$1', [row.source_id]))[0]?.incarnation
    ?? '';
  const fence = await waitingOnWhile(input.clock, 'git', () => checkMatchedFileHeadFence(engine, {
    sourceId: row.source_id, sourceIncarnation: incarnation, worktreeId: row.worktree_id!, binding: input.binding,
    root: input.root, path: input.path, slug: row.slug, snapshot: input.snapshot, diskBytes: input.diskBytes,
    localExec: input.localExec, signal: input.clock?.signal,
  }));
  if (!fence.ok) {
    throw opError('source_changed', 'The canonical file does not match Git HEAD.',
      `The canonical file of ${row.slug} in source ${row.source_id} matches the database copy but disagrees with Git HEAD (${fence.reason}), so nothing was written. Inspect git status or run gbrain sources sync ${row.source_id}, then retry with a new request_id.`,
      { detail: 'file_database_drift', fix: readFix(`Previews how page ${row.slug}'s canonical file and database copy reconcile; a preview never changes canonical content.`,
        { argv: ['gbrain', 'sources', 'reconcile', row.source_id, row.slug, '--brain', 'host', '--preview'] }) });
  }
  return fence.expectedHeadPin;
}
