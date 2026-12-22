import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { classifyItemFailure } from '../item-failure.ts';
import type { ParseOpts } from '../markdown.ts';
import { recordedPathFromFileUri, scannerSlugRootMode, scannerSourcePath } from '../write-through.ts';
import { insideGitCheckout } from '../hardened-git.ts';
import { bodyUnread } from '../page-body/page-shape.ts';
import { PAGE_MAX_BYTES } from '../page-size-policy.ts';
import type { GitHeadPin } from './effect-model.ts';
import { findOldestUnresolvedGitEffectPin } from './effect-journal.ts';
import { assertNoPendingPublication } from '../facts/purge.ts';
import { sha256 } from './digest.ts';
import { blobBytes, headCommitStatus, lsFilesEol, lsTreeEntry, readCoreFileMode } from './pending-import.ts';
import { streamRegularFileDigests } from './drift-classify.ts';
import { readSyncImportProvenance } from './sync-holds.ts';
import { gbrainWroteHeldBytes } from './unimported-file.ts';
import { derivedRowsFrom } from '../facts/derivation-inputs.ts';
import { assertDerivedPagePurgeGitConsumers, readReferencedPageDerivationInputs } from '../facts/derived-page-purge.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { CompanionPage, PageMutationFile } from './coordinator.ts';
import { absentCanonicalPath, findLiveFileClaimants } from './file-claims.ts';
import { PAGES_RECOVERY_MAX_FILES, type WriteRequest } from './model.ts';
import { getWorktreeBinding } from './ownership.ts';
import { clearDeletedPageHolds } from './sync-hold-delete.ts';
import { syncDeleteOrigin } from './sync-delete-tombstones.ts';
import { hasUncarriedPrivacyDependents } from '../repair/origin-carry.ts';
import { opError } from '../ops/contract.ts';
import type { RegistryCode } from '../error-registry.ts';
import { fileMatchesSnapshot, pageFix, type SharedOrigin } from './page-prepare.ts';

function companionRefusal(code: RegistryCode, message: string, row: WriteRequest, why: string) {
  return opError(code, message, why, { fix: pageFix(row.source_id, row.slug) });
}

function canonicalTargetPath(path: string): string {
  return absentCanonicalPath(path);
}

export async function verifyDerivedHeadPinForRemoval(
  engine: BrainEngine,
  dSnap: PageSnapshot,
  dFile: PageMutationFile,
  relPath: string,
  rootMode: Awaited<ReturnType<typeof scannerSlugRootMode>>,
  activePack?: ParseOpts['activePack'],
): Promise<{ allow: true; headPin?: GitHeadPin } | { allow: false }> {
  const absentOnDisk = dFile.expectedBeforeHash === null;
  if (!insideGitCheckout(dFile.root)) return { allow: false };
  const status = await headCommitStatus(dFile.root);
  if (status.status !== 'commit') return { allow: false };
  const [headEntry, idxEntries] = await Promise.all([
    lsTreeEntry(dFile.root, status.sha, relPath),
    lsFilesEol(dFile.root, relPath),
  ]);
  if (headEntry === 'error' || headEntry === null || idxEntries === null) return { allow: false };
  if (headEntry.type !== 'blob' || (headEntry.mode !== '100644' && headEntry.mode !== '100755')) return { allow: false };
  if (idxEntries.length !== 1 || idxEntries[0]!.stage !== '0' || idxEntries[0]!.oid !== headEntry.oid || idxEntries[0]!.mode !== headEntry.mode) {
    return { allow: false };
  }
  let rawHash: string | null = null;
  if (!absentOnDisk) {
    const [streamed, fileModeTrusted] = await Promise.all([
      streamRegularFileDigests(dFile.root, dFile.path),
      readCoreFileMode(dFile.root),
    ]);
    if (!streamed.ok) return { allow: false };
    const diskMode = streamed.localExec ? '100755' : '100644';
    if (fileModeTrusted && diskMode !== headEntry.mode) return { allow: false };
    if (typeof dFile.expectedBeforeHash === 'string' && /^[0-9a-f]{64}$/i.test(dFile.expectedBeforeHash) && streamed.sha256 !== dFile.expectedBeforeHash.toLowerCase()) {
      return { allow: false };
    }
    const diskOid = headEntry.oid.length === 64 ? streamed.gitSha256 : streamed.gitSha1;
    if (diskOid !== headEntry.oid) return { allow: false };
    rawHash = streamed.sha256;
  }
  const importPath = scannerSourcePath(dFile.root, dFile.path, rootMode);
  if (bodyUnread(dSnap.page)) {
    if (absentOnDisk) return { allow: false };
  } else {
    const raw = await blobBytes(dFile.root, headEntry.oid, PAGE_MAX_BYTES);
    if (!raw) return { allow: false };
    const text = raw.toString('utf8');
    if (!Buffer.from(text, 'utf8').equals(raw)) return { allow: false };
    if (!(await fileMatchesSnapshot(engine, dSnap.page.slug, text, dSnap, importPath, activePack))) return { allow: false };
    rawHash ??= sha256(raw);
  }
  const [source, sourceInc] = await Promise.all([
    engine.getSource(dSnap.page.source_id),
    engine.readSourceIncarnation(dSnap.page.source_id),
  ]);
  const prov = sourceInc?.incarnation
    ? await readSyncImportProvenance(engine, dSnap.page.source_id, sourceInc.incarnation, Number(dSnap.page.id))
    : null;
  const revProv = prov && prov.revision === dSnap.revision ? prov : null;
  const matchesProvenance = revProv !== null && (
    revProv.blob_oid === headEntry.oid || revProv.disk_blob_oid === headEntry.oid
    || (rawHash !== null && (revProv.raw_sha256 === rawHash || revProv.disk_sha256 === rawHash))
  );
  let gbrainWrote: boolean | null = null;
  const checkGbrainWrote = async () => {
    if (gbrainWrote !== null) return gbrainWrote;
    if (!rawHash) return (gbrainWrote = false);
    gbrainWrote = await gbrainWroteHeldBytes(
      engine,
      { source_id: dSnap.page.source_id, slug: dSnap.page.slug, raw_file_hash: rawHash, page_id: Number(dSnap.page.id) },
      { revisionOnly: dSnap.revision, committedOnly: true, sourcePath: importPath },
    );
    return gbrainWrote;
  };
  if (source?.last_commit) {
    const lastEntry = await lsTreeEntry(dFile.root, source.last_commit, relPath);
    if (lastEntry === 'error') return { allow: false };
    if (!lastEntry || lastEntry.oid !== headEntry.oid) {
      if (!matchesProvenance && !(await checkGbrainWrote())) return { allow: false };
    }
  }
  if (((revProv !== null && !matchesProvenance) || (!source?.last_commit && revProv === null)) && !(await checkGbrainWrote())) {
    return { allow: false };
  }
  return { allow: true, headPin: { mode: headEntry.mode, head_blob_before: headEntry.oid } };
}

function estimateDeletedTargetBytes(ownerPath: string | null, file: PageMutationFile, slug: string): number {
  const rel = relative(ownerPath ?? file.root, file.path).split(sep).join('/');
  return Buffer.byteLength(JSON.stringify({
    relative_path: rel,
    slug,
    expected_hash: null,
    ...(file.expectedHeadPin ? { head_pin: file.expectedHeadPin } : {}),
  }), 'utf8') + 16;
}

async function readCascadeHiddenState(
  exec: BrainEngine,
  sourceId: string,
  slug: string,
  pageId: number,
): Promise<{ isCascade: boolean; unremoved: boolean }> {
  const rows = await exec.executeRaw<{ unremoved: boolean }>(
    `SELECT (
        n.reason NOT LIKE '%:file_removed%'
        AND NOT EXISTS (SELECT 1 FROM persistence_requests l WHERE l.source_id=$1 AND l.slug=$2 AND l.state='committed'
          AND l.operation IN ('restore_page', 'delete_page') AND l.completed_at > p.deleted_at)
        AND NOT EXISTS (SELECT 1 FROM persistence_effects e JOIN persistence_requests r ON r.id=e.request_id
          WHERE r.source_id=$1 AND e.kind='git' AND r.state='committed' AND r.completed_at >= p.deleted_at
          AND e.data ? 'deleted_targets'
          AND EXISTS (SELECT 1 FROM jsonb_array_elements(e.data->'deleted_targets') dt WHERE dt->>'slug' = $2))
      ) AS unremoved
      FROM pages p
      JOIN needs_rederive n ON n.derived_table='pages' AND n.derived_id=p.id::text AND n.marked_at=p.deleted_at
      WHERE p.id=$3 AND p.deleted_at IS NOT NULL AND (n.reason LIKE 'page purge%' OR n.reason LIKE '%:file_removed%') AND NOT ${syncDeleteOrigin('p')}
      LIMIT 1`,
    [sourceId, slug, pageId],
  );
  if (!rows.length) return { isCascade: false, unremoved: false };
  return { isCascade: true, unremoved: rows[0]!.unremoved === true };
}

export async function checkCascadeRetentionHeadPin(
  engine: BrainEngine,
  row: WriteRequest,
  snapshot: PageSnapshot,
  file: PageMutationFile | undefined,
  activePack?: ParseOpts['activePack'],
): Promise<{ isCascade: boolean; allowRemoval: boolean }> {
  const state = await readCascadeHiddenState(engine, row.source_id, row.slug, Number(snapshot.page.id));
  if (!state.isCascade) return { isCascade: false, allowRemoval: false };
  if (!file || !state.unremoved) return { isCascade: true, allowRemoval: false };
  const relToRoot = relative(file.root, file.path).split(sep).join('/');
  const rootMode = await scannerSlugRootMode(engine, row.source_id, file.root);
  const headCheck = await verifyDerivedHeadPinForRemoval(engine, snapshot, file, relToRoot, rootMode, activePack);
  if (!headCheck.allow) return { isCascade: true, allowRemoval: false };
  if (headCheck.headPin) file.expectedHeadPin = headCheck.headPin;
  return { isCascade: true, allowRemoval: true };
}

export async function isCascadeHiddenUnremovedPage(
  exec: BrainEngine,
  sourceId: string,
  slug: string,
  pageId: number,
): Promise<boolean> {
  return (await readCascadeHiddenState(exec, sourceId, slug, pageId)).unremoved;
}

export async function buildDeleteHoldCleanup(
  engine: BrainEngine,
  row: WriteRequest,
  snapshot: PageSnapshot,
  hostId: string | null,
  file: PageMutationFile | undefined,
  opts: { shared: boolean; committedFile: boolean; noop: boolean; excludedPath: string | null; skipHoldCleanup?: boolean },
): Promise<(tx: BrainEngine) => Promise<void>> {
  const rawHoldBinding = !opts.shared && !opts.committedFile && hostId ? await getWorktreeBinding(engine, row.source_id, hostId) : null;
  const verifiedBinding = rawHoldBinding && rawHoldBinding.local_path && rawHoldBinding.owner_host_id === hostId && rawHoldBinding.state === 'active'
    ? rawHoldBinding : null;
  const fileRemoved = !opts.committedFile && file !== undefined && !opts.noop;
  const holdRoot = file?.root ?? (verifiedBinding ? join(verifiedBinding.local_path!, verifiedBinding.relative_path) : null);
  const holdGitRoot = verifiedBinding?.local_path ?? null;
  const removedPath = fileRemoved && file ? relative(file.root, file.path).split(sep).join('/') : null;
  const relScope = verifiedBinding?.relative_path ? `${verifiedBinding.relative_path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/` : '';
  const holdPaths = [...new Set([removedPath, opts.excludedPath, snapshot.page.source_path, snapshot.page.withheld_source_path,
    ...(relScope && snapshot.page.source_path?.startsWith(relScope) ? [snapshot.page.source_path.slice(relScope.length)] : []),
    ...(holdRoot ? [recordedPathFromFileUri(snapshot.page.source_uri, holdRoot)] : [])].filter((v): v is string => !!v))];
  return async (tx: BrainEngine) => {
    if (opts.skipHoldCleanup || opts.shared || opts.committedFile) return;
    if (!fileRemoved && !holdRoot) return;
    await clearDeletedPageHolds(tx, { sourceId: row.source_id, incarnation: row.source_incarnation, pageId: Number(snapshot.page.id),
      slug: row.slug, paths: holdPaths, checkoutRoot: holdRoot, gitRoot: holdGitRoot, fileRemoved, removedPath });
  };
}

export interface DerivedDeleteFileTargetResult {
  file: PageMutationFile | undefined;
  excludedPath: string | null;
  shared: SharedOrigin | null;
  verifyAbsentOverlong: ((tx: BrainEngine) => Promise<boolean>) | null;
}

const DERIVED_DELETED_TARGETS_MAX_BYTES = 32 * 1024;

export interface SkippedDerivedPurgePage {
  id: number;
  slug: string;
  relPath?: string;
  inGitCheckout?: boolean;
}

export async function assertNoPendingDerivedGitWrite(
  exec: BrainEngine,
  row: Pick<WriteRequest, 'id' | 'source_id' | 'source_incarnation' | 'worktree_id'>,
  skippedDerived: readonly SkippedDerivedPurgePage[],
): Promise<void> {
  if (!skippedDerived.length || !row.worktree_id) return;
  await assertNoPendingPublication(exec, row.source_id, skippedDerived, row.id);
  for (const d of skippedDerived) {
    if (d.inGitCheckout === false) continue;
    const pending = await findOldestUnresolvedGitEffectPin(
      exec,
      row.source_id,
      row.source_incarnation,
      row.worktree_id,
      d.relPath ?? `${d.slug}.md`,
      d.slug,
      d.id,
    );
    if (pending.status !== 'none') {
      throw opError(
        'purge_blocked_pending_recovery',
        'A derived page hidden by this purge has an unfinished Git write, so nothing was purged.',
        `Derived page ${d.slug} in source ${row.source_id} still has an unresolved Git effect on worktree ${row.worktree_id}; wait for its Git write to finish and retry the purge.`,
        {
          fix: {
            argv: ['gbrain', 'sources', 'writer', 'status', '--source', row.source_id, '--json'],
            consent: [],
            actor: 'agent',
            requires_exclusive: false,
            why: "Shows the source's pending and recovering writes, read-only.",
          },
        },
      );
    }
  }
}

export async function prepareDerivedPurgeCompanions(
  engine: BrainEngine,
  row: WriteRequest,
  originPageId: number,
  hiddenDerivedPages: ReadonlyArray<{ id: number; slug: string }>,
  primaryFile: PageMutationFile | undefined,
  hostId: string | null,
  options: {
    activePack?: ParseOpts['activePack'];
    skipHoldCleanup?: boolean;
    onBudgetBytes?: (bytes: number) => void;
    onSkipped?: (skipped: SkippedDerivedPurgePage[]) => void;
    prepareTarget: (dRow: WriteRequest, dSnap: PageSnapshot) => Promise<DerivedDeleteFileTargetResult>;
  },
): Promise<CompanionPage[]> {
  const derivedCompanions: CompanionPage[] = [];
  const skippedDerived: SkippedDerivedPurgePage[] = [];
  if (!hiddenDerivedPages.length || !row.worktree_id) return derivedCompanions;
  if (await hasUncarriedPrivacyDependents(engine, [originPageId], { recheckParked: true })) return derivedCompanions;
  const maxCompanions = Math.max(0, PAGES_RECOVERY_MAX_FILES - (primaryFile ? 1 : 0));
  const reservation = Number(row.terminal_reservation ?? 0);
  const deletedTargetsBudget = Number.isFinite(reservation) && reservation > 0
    ? Math.min(DERIVED_DELETED_TARGETS_MAX_BYTES, Math.floor(reservation * 0.25))
    : DERIVED_DELETED_TARGETS_MAX_BYTES;
  const ownerPath = await (await engine.publicationJournalStore()).ownerPath(row.worktree_id);
  let accumulatedBytes = primaryFile ? estimateDeletedTargetBytes(ownerPath, primaryFile, row.slug) : 0;
  let expectedRoot = primaryFile?.root;
  const seenPaths = new Set<string>(primaryFile ? [canonicalTargetPath(primaryFile.path)] : []);
  const rootModes = new Map<string, Awaited<ReturnType<typeof scannerSlugRootMode>>>();
  const modeForRoot = async (root: string) => {
    let m = rootModes.get(root);
    if (!m) { m = await scannerSlugRootMode(engine, row.source_id, root); rootModes.set(root, m); }
    return m;
  };
  const companionBinding = hostId ? await getWorktreeBinding(engine, row.source_id, hostId) : null;
  const verifiedCompanionBinding = companionBinding && companionBinding.local_path && companionBinding.owner_host_id === hostId && companionBinding.state === 'active'
    ? companionBinding : null;
  const companionGitRoot = verifiedCompanionBinding?.local_path ?? null;
  const companionRelScope = verifiedCompanionBinding?.relative_path
    ? `${verifiedCompanionBinding.relative_path.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')}/` : '';
  const fallbackRelPath = (slug: string, sourcePath?: string | null) => {
    const raw = sourcePath?.replace(/\\/g, '/').replace(/^\/+/, '') || `${slug}.md`;
    return companionRelScope && !raw.startsWith(companionRelScope) ? `${companionRelScope}${raw}` : raw;
  };
  const ownerInGit = ownerPath ? insideGitCheckout(ownerPath) : companionGitRoot ? insideGitCheckout(companionGitRoot) : true;
  for (const hidden of hiddenDerivedPages) {
    const dSnap = await engine.readPageSnapshot(hidden.slug, { sourceId: row.source_id, includeDeleted: true });
    if (!dSnap || Number(dSnap.page.id) !== hidden.id || dSnap.page.deleted_at != null) continue;
    const skipFallback = () => skippedDerived.push({ id: Number(dSnap.page.id), slug: dSnap.page.slug, relPath: fallbackRelPath(dSnap.page.slug, dSnap.page.source_path), inGitCheckout: ownerInGit });
    let dTarget: DerivedDeleteFileTargetResult;
    try {
      dTarget = await options.prepareTarget({ ...row, slug: dSnap.page.slug, page_id: Number(dSnap.page.id) }, dSnap);
    } catch (err) {
      if (classifyItemFailure(err).scope === 'item') { skipFallback(); continue; }
      throw err;
    }
    if (!dTarget.file || dTarget.shared !== null || dTarget.excludedPath !== null || dTarget.verifyAbsentOverlong !== null) {
      const rel = dTarget.file ? relative(ownerPath ?? dTarget.file.root, dTarget.file.path).split(sep).join('/') : fallbackRelPath(dSnap.page.slug, dSnap.page.source_path);
      const inGit = dTarget.file ? insideGitCheckout(dTarget.file.root) : ownerInGit;
      skippedDerived.push({ id: Number(dSnap.page.id), slug: dSnap.page.slug, relPath: rel, inGitCheckout: inGit });
      continue;
    }
    if (expectedRoot !== undefined && dTarget.file.root !== expectedRoot) {
      skippedDerived.push({ id: Number(dSnap.page.id), slug: dSnap.page.slug, relPath: relative(ownerPath ?? dTarget.file.root, dTarget.file.path).split(sep).join('/'), inGitCheckout: insideGitCheckout(dTarget.file.root) });
      continue;
    }
    const dFile = dTarget.file;
    const dInGit = insideGitCheckout(dFile.root);
    const dWorktreeRel = relative(ownerPath ?? dFile.root, dFile.path).split(sep).join('/');
    const canonPath = canonicalTargetPath(dFile.path);
    if (seenPaths.has(canonPath)) { skippedDerived.push({ id: Number(dSnap.page.id), slug: dSnap.page.slug, relPath: dWorktreeRel, inGitCheckout: dInGit }); continue; }
    const rootMode = await modeForRoot(dFile.root);
    const dRemovedPath = relative(dFile.root, dFile.path).split(sep).join('/');
    const headCheck = await verifyDerivedHeadPinForRemoval(engine, dSnap, dFile, dRemovedPath, rootMode, options.activePack);
    if (!headCheck.allow) { skippedDerived.push({ id: Number(dSnap.page.id), slug: dSnap.page.slug, relPath: dWorktreeRel, inGitCheckout: dInGit }); continue; }
    if (headCheck.headPin && !dFile.expectedHeadPin) dFile.expectedHeadPin = headCheck.headPin;
    if (dFile.expectedBeforeHash === null) {
      const absentClaimants = await findLiveFileClaimants(engine, {
        sourceId: row.source_id, slug: dSnap.page.slug, pageId: Number(dSnap.page.id),
        root: dFile.root, mode: rootMode, path: dFile.path,
        canonicalPath: absentCanonicalPath(dFile.path), recordedUri: dSnap.page.source_uri ?? null,
        absent: true,
      });
      if (absentClaimants.length) { skippedDerived.push({ id: Number(dSnap.page.id), slug: dSnap.page.slug, relPath: dWorktreeRel, inGitCheckout: dInGit }); continue; }
    }
    const entryBytes = estimateDeletedTargetBytes(ownerPath, dFile, dSnap.page.slug);
    if (derivedCompanions.length >= maxCompanions || accumulatedBytes + entryBytes > deletedTargetsBudget) {
      throw opError(
        'withdrawal_capacity',
        `Purging this page would remove more clean derived files than one purge pass can commit (${maxCompanions} files / ${deletedTargetsBudget} bytes), so nothing was purged.`,
        `Page ${row.slug} in source ${row.source_id} has more clean tracked derived files (including ${dSnap.page.slug}) than one publication can safely remove in Git; purge derived pages first and retry.`,
      );
    }
    accumulatedBytes += entryBytes;
    seenPaths.add(canonPath);
    expectedRoot = dFile.root;
    const dHoldPaths = [...new Set([dRemovedPath, dSnap.page.source_path, dSnap.page.withheld_source_path,
      ...(companionRelScope && dSnap.page.source_path?.startsWith(companionRelScope) ? [dSnap.page.source_path.slice(companionRelScope.length)] : []),
      recordedPathFromFileUri(dSnap.page.source_uri, dFile.root)].filter((v): v is string => !!v))];
    derivedCompanions.push({
      slug: dSnap.page.slug,
      pageId: Number(dSnap.page.id),
      observedRevision: dSnap.revision,
      lockOnly: true,
      file: dFile,
      validate: async tx => {
        const claimants = await findLiveFileClaimants(tx, {
          sourceId: row.source_id, slug: dSnap.page.slug, pageId: Number(dSnap.page.id),
          root: dFile.root, mode: rootMode, path: dFile.path,
          canonicalPath: absentCanonicalPath(dFile.path),
          recordedUri: dSnap.page.source_uri ?? null,
          absent: true,
        });
        if (claimants.length) {
          throw companionRefusal('revision_conflict', `Derived page ${dSnap.page.slug}'s canonical file became shared before publication; retry the purge with a new request_id.`,
            row, `Another live page of source ${row.source_id} now records the file of ${dSnap.page.slug}.`);
        }
      },
      apply: async tx => {
        if (!options.skipHoldCleanup) {
          await clearDeletedPageHolds(tx, {
            sourceId: row.source_id,
            incarnation: row.source_incarnation,
            pageId: Number(dSnap.page.id),
            slug: dSnap.page.slug,
            paths: dHoldPaths,
            checkoutRoot: dFile.root,
            gitRoot: companionGitRoot,
            fileRemoved: true,
            removedPath: dRemovedPath,
          });
        }
        await tx.executeRaw(
          `UPDATE needs_rederive
              SET reason = reason || ':file_removed'
            WHERE derived_table = 'pages'
              AND derived_id = $1
              AND reason NOT LIKE '%:file_removed%'`,
          [String(dSnap.page.id)],
        );
      },
    });
  }
  if (skippedDerived.length) {
    await assertNoPendingDerivedGitWrite(engine, row, skippedDerived);
    options.onSkipped?.(skippedDerived);
  }
  if (derivedCompanions.length) options.onBudgetBytes?.(accumulatedBytes);
  return derivedCompanions;
}

export async function validateDerivedPurgeCompanions(
  tx: BrainEngine,
  row: WriteRequest,
  snapshot: PageSnapshot,
  derivedCompanions: readonly CompanionPage[],
  totalRemovedFiles: number,
  skippedDerived: readonly SkippedDerivedPurgePage[] = [],
): Promise<void> {
  if (skippedDerived.length) {
    await assertNoPendingDerivedGitWrite(tx, row, skippedDerived);
  }
  if (!derivedCompanions.length) return;
  if (await hasUncarriedPrivacyDependents(tx, [Number(snapshot.page.id)], { recheckParked: true })) {
    throw companionRefusal('revision_conflict', `Purge of ${row.slug} is held by an uncarried privacy-dependent page; retry without removing derived files.`,
      row, `Page ${row.slug} has an uncarried privacy-dependent page that must be labelled before derived files are removed.`);
  }
  const refInputs = await readReferencedPageDerivationInputs(tx, row.source_id, snapshot.page.slug, Number(snapshot.page.id));
  const liveWalk = await derivedRowsFrom(tx, [{ table: 'pages', id: Number(snapshot.page.id) }, ...refInputs.inputs], {
    excludeOwnOf: { sourceId: row.source_id, slugs: [snapshot.page.slug], pageIds: [Number(snapshot.page.id)] },
  });
  const liveDerivedIds = new Set(liveWalk.rows.filter(r => r.table === 'pages' && /^\d+$/.test(r.id)).map(r => Number(r.id)));
  for (const c of derivedCompanions) {
    if (c.pageId == null || !liveDerivedIds.has(c.pageId)) {
      throw companionRefusal('revision_conflict', `Derived page ${c.slug} is no longer derived from ${row.slug}; retry the purge with a new request_id.`,
        row, `Derivation inputs for ${c.slug} changed before publication.`);
    }
  }
  if (totalRemovedFiles > 1) await assertDerivedPagePurgeGitConsumers(tx, row.worktree_id);
}
