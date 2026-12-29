/**
 * #7973: a source registered as a plain directory (`gbrain sources add --path <dir> --force`, no Git checkout at or
 * above it) syncs without Git: each run imports the directory's files the way `gbrain import` does on a repo-less
 * brain, where the database is the record. There are no commits to diff, so a file removed from the directory keeps
 * its page (`gbrain delete` removes one), and no commit bookmark is written.
 */
import { readSwitch } from '../../core/config-switches.ts';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import { existingHostIdFor } from '../../core/persistence/identity.ts';
import { getWorktreeBinding } from '../../core/persistence/ownership.ts';
import { physicalRootDirectoryChangedError, takenOverElsewhere } from '../../core/persistence/physical-root-record.ts';
import { tryLoadConfig } from '../../cli/safe-config.ts';
import { serr, slog } from '../../core/console-prefix.ts';
import { matchesAnyGlob, readMetafilePagesMode } from '../../core/sync.ts';
import { isAnchorOwnedSyncPath } from '../../core/sync-anchor.ts';
import { isReservedSkillBundlePath } from '../../core/skill-reserved-paths.ts';
import { reportReservedSkillSkipped } from '../import-reserved-paths.ts';
import { syncExcludePatterns } from '../../core/persistence/sync-discovery.ts';
import { maintenanceAttribution } from '../../core/persistence/attribution.ts';
import { withCoordinatedWrite } from '../../core/persistence/context.ts';
import { opError } from '../../core/ops/contract.ts';
import { assertSourceFilesystemActive } from '../../core/minions/source-filesystem.ts';
import { currentJobSignal } from '../../core/minions/submission-authority.ts';
import { buildPartialResult } from '../../core/sync-lock.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';
import { belongsToGitCheckout, enclosingRepoHasCommit, hasOwnGitFile } from '../../core/persistence/root-registry.ts';
import { classifyRemovableVolumeTccFailure, removableVolumeTccOpError } from '../../core/macos-removable-volume.ts';
import { hostMacOsVolumeProbe } from '../macos-removable-volume-host.ts';
import { assertHostRemovableVolumeReadable } from '../macos-removable-volume-host.ts';
import { incompleteExportRefusal } from '../import-source-refusal.ts';
import { collectUnreadablePaths } from '../import-unreadable.ts';


/**
 * The registered root of a plain-directory source, or null when sync's Git path applies: a connector, a path override
 * other than the registered root, a root inside any Git checkout, or the classic default brain repo, whose sync keeps
 * its own self-heal (#2964). A source that has synced from Git (`last_commit` set) and lost its checkout refuses
 * `sync_not_applicable` (`checkout_missing`): importing it as plain would overwrite database-only edits and stop
 * deletions from propagating.
 */
export async function plainDirectorySyncRoot(engine: BrainEngine, opts: SyncOpts, managed: boolean): Promise<string | null> {
  if (opts.githubItem || opts.srcSubpath) return null;
  const sourceId = opts.sourceId ?? 'default';
  const [source] = await engine.executeRaw<{ local_path: string | null; last_commit: string | null; config: { kind?: unknown } | null }>(
    'SELECT local_path,last_commit,config FROM sources WHERE id=$1 AND NOT archived', [sourceId]);
  const registered = source?.local_path;
  if (!registered || !isAbsolute(registered) || source.config?.kind != null) return null;
  let root: string;
  try {
    root = realpathSync(registered);
    if (!statSync(root).isDirectory()) return null;
    if (opts.repoPath && realpathSync(opts.repoPath) !== root) return null;
  } catch (err) {
    const tcc = classifyRemovableVolumeTccFailure(registered, err, hostMacOsVolumeProbe());
    if (tcc) throw removableVolumeTccOpError(tcc, { sourceId, operation: 'sync' });
    return null;
  }
  assertHostRemovableVolumeReadable(root, { sourceId, operation: 'sync' });
  if (belongsToGitCheckout(root) || hasOwnGitFile(root)) return null;
  if (!managed && await isAnchorOwnedSyncPath(engine, opts, root)) return null;
  if (source.last_commit) {
    if (enclosingRepoHasCommit(root, source.last_commit)) return null;
    throw opError('sync_not_applicable',
    `Sync refused for source ${sourceId}: it last synced from Git commit ${source.last_commit.slice(0, 12)}, but ${root} is no longer inside a Git checkout.`,
    `Ask the user whether the checkout was moved or deleted. Restore the Git checkout at ${root} (or point the source at where it now lives) and sync again. Nothing was synced.`,
    { reason: 'checkout_missing', why: 'Importing a former Git checkout as a plain directory would overwrite pages edited since the last commit and stop deletions from propagating.',
      fix: { argv: ['gbrain', 'sources', 'status', sourceId], consent: [], actor: 'user', ask_user: true, requires_exclusive: false,
        user_message: `Source ${sourceId} used to sync from a Git checkout at ${root}, but that folder is no longer a Git checkout. Was it moved or deleted? Restore it (or tell me where it lives now) and I will sync again.`,
        why: 'Shows the source and its registered path; nothing changes until the checkout is back.' } });
  }
  return root;
}

/**
 * Sync a plain-directory source by importing its files; a dry run counts them and writes nothing. #8620: on a managed
 * brain, reserved skill-bundle paths (the pack the 0.53.0 export installs) stay with the shared skill publisher, as in
 * managed Git sync discovery, so the importer never refuses them and blocks the source.
 */
export async function performPlainDirectorySync(engine: BrainEngine, opts: SyncOpts, root: string, managed: boolean, deferredSlugs?: string[]): Promise<SyncResult> {
  const sourceId = opts.sourceId ?? 'default';
  const binding = managed ? await getWorktreeBinding(engine, sourceId, existingHostIdFor(engine)) : null;
  if (binding && binding.owner_host_id === existingHostIdFor(engine) && takenOverElsewhere(binding)) throw physicalRootDirectoryChangedError(sourceId);
  const exclude = await syncExcludePatterns(engine, opts.exclude);
  const empty = { fromCommit: null, toCommit: '', modified: 0, deleted: 0, renamed: 0, chunksCreated: 0, embedded: 0, pagesAffected: [] };
  serr(`[sync] ${root} is a plain directory, not a Git checkout, so sync imports its files into source ${sourceId}; a file removed from it keeps its page.`);
  const { runImport, collectSyncableFiles, ImportAbortError } = await import('../import.ts');
  const firstSync = (await engine.getSource(sourceId))?.last_sync_at == null;
  if (opts.dryRun) {
    const partialExport = firstSync ? incompleteExportRefusal(root) : null;
    if (partialExport) throw new ImportAbortError(partialExport.message, 1, undefined, partialExport);
    const unreadable = collectUnreadablePaths({ root, exclude, includeHidden: opts.includeHidden, managed, syncedBefore: !firstSync });
    const listed = collectSyncableFiles(root, { strategy: opts.strategy ?? 'markdown', includeHidden: opts.includeHidden, metafilePages: await readMetafilePagesMode(engine), onUnreadable: unreadable.onUnreadable })
      .map(abs => relative(root, abs)).filter(path => !matchesAnyGlob(path, exclude));
    const files = listed.filter(path => !(managed && isReservedSkillBundlePath(path)));
    reportReservedSkillSkipped(listed.filter(path => !files.includes(path)));
    slog(`Plain-directory dry run: ${files.length} file(s) would be imported from ${root}.`);
    if (unreadable.report() > 0) return { ...empty, status: 'blocked_by_failures', added: files.length, failedFiles: unreadable.failures.length };
    return { ...empty, status: 'dry_run', added: files.length };
  }
  const keyless = tryLoadConfig()?.embedding_disabled === true || await readSwitch(engine, 'embedding_disabled', false);
  let result: Awaited<ReturnType<typeof runImport>>;
  try {
    result = await runImport(engine, [root, ...(opts.noEmbed || keyless ? ['--no-embed'] : [])],
      { signal: opts.signal, sourceId, strategy: opts.strategy, exclude, includeHidden: opts.includeHidden, noExtract: opts.noExtract || Boolean(deferredSlugs), ...(deferredSlugs ? { onImportedSlugs: slugs => { for (const s of slugs) deferredSlugs.push(s); } } : {}), noticeRun: 'sync', syncedBefore: !firstSync, ...(managed ? { plainDirectorySync: true } : {}) });
    if (opts.signal?.aborted) throw new ImportAbortError('interrupted', 1, result);
  } catch (error) {
    // #7819: a --timeout stop is a resumable partial, as in the full Git import (sync/full.ts).
    assertSourceFilesystemActive(true);
    if (!(error instanceof ImportAbortError) || !error.partialResult || !opts.signal?.aborted || currentJobSignal()?.aborted) throw error;
    const partial = error.partialResult;
    return buildPartialResult({ fromCommit: null, toCommit: '', filesImported: partial.imported, pagesAffected: [], chunksCreated: partial.chunksCreated,
      added: partial.total ?? partial.imported, modified: 0, deleted: 0, renamed: 0, reason: 'timeout' });
  }
  if (result.errors > 0) return { ...empty, status: 'blocked_by_failures', added: result.imported, chunksCreated: result.chunksCreated, failedFiles: result.errors };
  if (result.pending) return buildPartialResult({ fromCommit: null, toCommit: '', filesImported: result.imported, pagesAffected: [], chunksCreated: result.chunksCreated,
    added: result.imported + result.pending, modified: 0, deleted: 0, renamed: 0, reason: 'timeout' });
  // A managed brain fences source checkpoints to coordinated writers; the classic import stamps last_sync_at itself.
  if (managed) {
    const attribution = await maintenanceAttribution(engine);
    await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], () => tx.executeRaw('UPDATE sources SET last_sync_at=now() WHERE id=$1', [sourceId]), attribution));
  }
  return { ...empty, status: 'synced', ...(firstSync ? { firstSync: true } : {}), added: result.imported, chunksCreated: result.chunksCreated, ...(result.malformedSkipped ? { malformedSkipped: result.malformedSkipped } : {}),
    ...(result.privacy_label_notice ? { privacy_label_notice: result.privacy_label_notice } : {}) };
}
