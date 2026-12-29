/** `performSync`: the library entrypoint (dispatch, filesystem lock, writer lock). */
import { join } from 'node:path';
import { serr } from '../../core/console-prefix.ts';
import {
  assertSyncDispatchActive,
  resolveSyncPersistenceMode,
} from '../../core/persistence/sync-authority.ts';
import {
  hasSourceFilesystemLock,
  withSourceFilesystemLock,
  currentSourceFilesystemSignal,
  assertSourceFilesystemActive,
} from '../../core/minions/source-filesystem.ts';
import { withClaimedFolders } from '../../core/persistence/claimed-sync.ts';
import { currentJobSignal, currentSubmissionAuthority } from '../../core/minions/submission-authority.ts';
import { currentCompanyBrainSync, getCompanyBrainProfile } from '../../core/company-brain/profile.ts';
import { endSyncDispatchRead, syncDispatchRow } from '../../core/sync-dispatch-read.ts';
import type { BrainEngine } from '../../core/engine.ts';
import { opError, type OperationContext } from '../../core/ops/contract.ts';
import { refreshProjectionStatistics } from '../../core/search/projection-statistics.ts';
import { withRefreshingLock, LockUnavailableError, LockStolenError, syncLockId } from '../../core/db-lock.ts';
import { readSyncAnchor } from '../../core/sync-anchor.ts';
import { assertNotOwnedRoot } from '../../core/owned-folder/paths.ts';
import { recordUpstreamObservation } from '../../core/sync-upstream.ts';
import { assertManagedRepoPathApplicable, assertSyncApplicable } from '../../core/sync-applicability.ts';
import { performPlainDirectorySync, plainDirectorySyncRoot } from './plain-directory.ts';
import { noteIdentityDowngrades } from '../../core/sync-identity-downgrades.ts';
import { SyncLockBusyError, formatLockBusyMessage, buildPartialResult } from '../../core/sync-lock.ts';
import type { SyncOpts, SyncResult } from '../sync.ts';
import type { IdleSkip } from '../../core/persistence/sync-idle-skips.ts';
import { runConnectorSync } from './connector.ts';
import { performSyncInner } from './incremental.ts';
import { syncIdentityDecisions } from '../../core/entities/identity-decisions.ts';
import { syncWithdrawalFiles } from '../../core/facts/withdrawal-files.ts';
import { isConnectorSourceKind } from '../../core/persistence/connector-kinds.ts';
import { backWithoutRecordsNotice } from '../../core/persistence/moved-on.ts';
import { deletedLinesNotice } from '../../core/trust/deleted-lines.ts';
import { ignoredPrivacyLabelRunNotice } from '../../core/search/ignored-privacy-labels.ts';
import { withEmbedRunBreaker } from '../../core/embed-run-breaker.ts';
import { SyncInterrupted } from '../../core/persistence/sync-stop-class.ts';
import { isConfirmedCallerAbort } from '../../core/persistence/sync-lanes.ts';
import { withReadDeadline } from '../../core/read-deadline.ts';
import { withRequestSignal } from '../../core/request-signal.ts';
import { readSyncAdmission } from '../../core/persistence/sync-admission.ts';
import { extractIncrementalF6ForSync, isF6IncrementalEnabled, withF6SyncCommittedTracker, type ExpectedPageRevision } from '../../core/facts/f6-incremental.ts';
import { rethrowCapabilityRefusal } from '../../core/engine-capability-refusal.ts';

export async function performSync(engine: BrainEngine, opts: SyncOpts): Promise<SyncResult> {
  return withEmbedRunBreaker(() => performSyncWithRecursionFlag(engine, opts, false));
}

async function performSyncWithRecursionFlag(engine: BrainEngine, opts: SyncOpts, fromLockRecursion: boolean): Promise<SyncResult> {
  const inheritedSignal = currentSourceFilesystemSignal();
  const baseSignal = opts.signal && inheritedSignal ? AbortSignal.any([opts.signal, inheritedSignal]) : opts.signal ?? inheritedSignal;
  const deadlineExceeded = () => opts.deadlineAtMs !== undefined && Date.now() >= opts.deadlineAtMs;
  const since = opts.dryRun ? null : await syncStartedAt(engine, baseSignal);
  const trackF6 = !fromLockRecursion && !opts.dryRun && isF6IncrementalEnabled();
  let result: SyncResult;
  let f6Committed: Map<string, ExpectedPageRevision> | undefined;
  if (trackF6) {
    const tracked = await withF6SyncCommittedTracker(() => routeSync(engine, opts));
    result = tracked.value;
    f6Committed = tracked.committed;
  } else {
    result = await routeSync(engine, opts);
  }
  const sourceId = opts.sourceId ?? 'default';
  if (
    isPreBookmarkPartialStop(result)
    || baseSignal?.aborted
    || opts.yieldSignal?.aborted
    || result.drain?.stop_reason === 'deadline'
    || deadlineExceeded()
  ) {
    return result;
  }
  const tailAbort = opts.deadlineAtMs !== undefined ? new AbortController() : null;
  const tailTimer = tailAbort ? setTimeout(() => tailAbort.abort(new DOMException('deadline', 'AbortError')), Math.max(0, opts.deadlineAtMs! - Date.now())) : null;
  const tailParts = [baseSignal, opts.yieldSignal, tailAbort?.signal].filter((s): s is AbortSignal => s !== undefined);
  const tailSignal = tailParts.length > 1 ? AbortSignal.any(tailParts) : tailParts[0];
  const stopped = () => tailSignal?.aborted === true || deadlineExceeded();
  const runTail = <T>(fn: () => Promise<T>): Promise<T> => {
    const wrapped = () => opts.deadlineAtMs !== undefined || tailSignal
      ? withReadDeadline(opts.deadlineAtMs, fn, tailSignal)
      : fn();
    return tailSignal ? withRequestSignal(tailSignal, wrapped) : wrapped();
  };
  try {
    if (!opts.dryRun && result.status !== 'dry_run') {
      if (await runTail(() => classifyOnly(engine))) return result;
      const slugs = result.status === 'first_sync' ? 'all' : await runTail(() => changedSlugs(engine, sourceId, result, since, tailSignal));
      if (stopped()) return result;
      await runTail(() => syncIdentityDecisions(engine, sourceId, serr, slugs));
    }
    if (stopped()) return result;
    const effectiveNoExtract = Boolean(opts.noExtract || result.inherited_options?.includes('noExtract') || currentCompanyBrainSync(sourceId));
    const effectiveNoEmbed = Boolean(opts.noEmbed || result.inherited_options?.includes('noEmbed'));
    if (
      trackF6
      && !effectiveNoExtract
      && result.status !== 'dry_run'
      && result.status !== 'up_to_date'
      && result.status !== 'blocked_by_failures'
    ) {
      try {
        if (!(await runTail(() => getCompanyBrainProfile(engine, sourceId)))) {
          if (stopped()) return result;
          await extractIncrementalF6ForSync(engine, {
            sourceId,
            pagesAffected: result.pagesAffected ?? [],
            committedPages: f6Committed,
            since,
            changedCount: (result.added ?? 0) + (result.modified ?? 0) + (result.renamed ?? 0),
            firstSync: result.status === 'first_sync',
            noExtract: effectiveNoExtract,
            noEmbed: effectiveNoEmbed,
            dryRun: opts.dryRun,
            deadlineAtMs: opts.deadlineAtMs,
            signal: tailSignal,
          });
        }
      } catch (err) { // capability-refusal-ok: incremental F6 extraction is strictly fail-open so sync never fails
        if (!stopped()) serr(`[f6-incremental] post-sync skipped (${sourceId}): ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (stopped()) return result;
    if (since && result.status !== 'up_to_date' && result.status !== 'dry_run') {
      const kept = await runTail(() => deletedLinesNotice(engine, sourceId, since));
      if (kept) result = { ...result, reason_notices: [...(result.reason_notices ?? []), kept] };
      const back = await runTail(() => backWithoutRecordsNotice(engine, sourceId));
      if (back) result = { ...result, reason_notices: [...(result.reason_notices ?? []), back] };
      if (stopped()) return result;
    }
    if (!since || result.privacy_label_notice || result.status === 'up_to_date' || result.status === 'dry_run') return result;
    const notice = await runTail(() => ignoredPrivacyLabelRunNotice(engine, sourceId, result.pagesAffected?.length ? { slugs: result.pagesAffected } : { since }, 'sync'));
    if (stopped()) return result;
    return notice ? { ...result, privacy_label_notice: notice } : result;
  } catch (error) {
    // The sync itself is committed: Ctrl-C during this tail ends the run like the checks above, not as a failure. Any other error still surfaces.
    if (opts.signal?.reason instanceof SyncInterrupted && (error === opts.signal.reason || isConfirmedCallerAbort(error, opts.signal))) return result;
    throw error;
  } finally {
    if (tailTimer) clearTimeout(tailTimer);
  }
}

/** `sync.admission=classify_only`: a sync reads and classifies, and does none of the steps after the import, also when it found nothing to import. */
const classifyOnly = async (engine: BrainEngine) => await readSyncAdmission(engine) === 'classify_only';

/** The pages a sync changed: its list, or for a managed or plain-folder sync, which keeps none, the source's pages updated since it started. */
async function changedSlugs(engine: BrainEngine, sourceId: string, result: SyncResult, since: string | null, signal?: AbortSignal): Promise<readonly string[] | 'all'> {
  if (signal?.aborted || result.pagesAffected.length || !since || result.status === 'up_to_date') return result.pagesAffected;
  return updatedSince(engine, sourceId, since, result.pagesAffected);
}

/** The source's pages updated since then, or 'all' past a thousand; `unread` when they can't be read. */
async function updatedSince(engine: BrainEngine, sourceId: string, since: string, unread: readonly string[]): Promise<readonly string[] | 'all'> {
  try {
    const pages = await engine.listPages({ sourceId, updated_after: since, includeDeleted: true, listColumnsOnly: true, sort: 'slug', limit: 1000 });
    return pages.length === 1000 ? 'all' : pages.map(p => p.slug);
  } catch { return unread; }
}

/** GST-2462: the database clock when a sync starts; a managed sync lists no pages, so its notice reads the pages updated since. */
async function syncStartedAt(engine: BrainEngine, signal?: AbortSignal): Promise<string | null> {
  if (signal?.aborted) return null;
  try { return (await engine.executeRaw<{ at: string }>('SELECT clock_timestamp()::text AS at', undefined, signal ? { signal } : undefined))[0]?.at ?? null; } catch { return null; }
}

/** #13100: pre-bookmark-verification stops must skip post-sync side effects (syncIdentityDecisions, recordUpstreamObservation). */
function isPreBookmarkPartialStop(result: SyncResult): boolean {
  return result.status === 'partial'
    && (result.reason === 'behind_other_host' || result.reason === 'pull_timeout' || result.reason === 'timeout');
}

async function routeSync(engine: BrainEngine, opts: SyncOpts): Promise<SyncResult> {
  assertSyncDispatchActive();
  const inheritedSignal = currentSourceFilesystemSignal();
  if (inheritedSignal) opts = { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, inheritedSignal]) : inheritedSignal };
  await assertSyncApplicable(engine, opts);
  const managed = await resolveSyncPersistenceMode(engine, opts);
  const finish = async (result: SyncResult, refresh = false): Promise<SyncResult> => {
    assertSyncDispatchActive();
    if (isPreBookmarkPartialStop(result)) return result;
    if (refresh && !opts.dryRun && (result.pagesAffected.length > 0 || result.deleted > 0)) {
      await refreshProjectionStatistics(engine, result.pagesAffected.length + result.deleted);
    }
    if (refresh && !opts.dryRun) await recordUpstreamObservation(engine, opts.sourceId ?? 'default', opts.repoPath);
    return refresh && !opts.dryRun ? noteIdentityDowngrades(engine, opts.sourceId ?? 'default', result, serr) : result;
  };
  const interruptedBeforeWork = async (): Promise<SyncResult> => {
    assertSourceFilesystemActive(true);
    const lastCommit = opts.full ? null : await readSyncAnchor(engine, opts.sourceId, 'last_commit');
    return buildPartialResult({
      fromCommit: lastCommit, toCommit: lastCommit ?? '', filesImported: 0,
      pagesAffected: [], chunksCreated: 0, added: 0, modified: 0, deleted: 0, renamed: 0,
      reason: 'timeout',
    });
  };
  const company = !opts.signal?.aborted && opts.sourceId && !currentCompanyBrainSync(opts.sourceId) && await getCompanyBrainProfile(engine, opts.sourceId);
  assertSyncDispatchActive();
  const mayBeConnector = managed && await mayBeConnectorSource(engine, opts);
  // GBRA-133: the route is chosen; the work reads live (core/sync-dispatch-read.ts).
  endSyncDispatchRead();
  if (company) {
    if (opts.signal?.aborted) return finish(await interruptedBeforeWork());
    return (await import('../../core/company-brain/runtime.ts')).performCompanyBrainSync(engine, opts);
  }
  if (mayBeConnector) {
    const connector = await runConnectorSync(engine, opts, true);
    if (connector) return connector;
  }
  if (opts.signal?.aborted) return finish(await interruptedBeforeWork());
  if (opts.repoPath) assertNotOwnedRoot(opts.repoPath, 'gbrain sync refuses the root');
  if (managed && opts.repoPath) await assertManagedRepoPathApplicable(engine, opts);
  const plainRoot = await plainDirectorySyncRoot(engine, opts, managed);
  if (plainRoot) assertNotOwnedRoot(plainRoot, 'gbrain sync refuses the root');
  if (plainRoot && managed && opts.rebindCheckout) {
    throw opError('invalid_params', '--rebind-checkout applies only to managed Git checkouts; plain-directory sources have no Git history to verify checkout identity against.',
      'Inspect gbrain sources writer status --json and use the explicit relocated-root self-transfer for a plain-directory source.');
  }
  // #8362: a plain-directory import takes the same source lease as a Git sync (a dry run only reads, so it takes none).
  if (plainRoot && (opts.dryRun || managed)) return finish(opts.dryRun ? await performPlainDirectorySync(engine, opts, plainRoot, managed)
    : await performManagedPlainDirectorySync(engine, opts, plainRoot), true);
  if (managed) return performManagedBranch(engine, opts);
  const filesystemRoot = plainRoot || opts.repoPath || await readSyncAnchor(engine, opts.sourceId, 'repo_path');
  if (filesystemRoot) assertNotOwnedRoot(filesystemRoot, 'gbrain sync refuses the root');
  if (!opts.dryRun && filesystemRoot && !hasSourceFilesystemLock(filesystemRoot)) {
    let entered = false;
    let result: SyncResult | undefined;
    try {
      return finish(await withClaimedFolders(engine, opts.sourceId ?? 'default', filesystemRoot, opts.signal, confirm => withSourceFilesystemLock(engine, filesystemRoot, async () => {
        await confirm();
        entered = true;
        return result = await performSyncWithRecursionFlag(engine, opts, true);
      }, { signal: opts.signal })));
    } catch (err) {
      if (err instanceof LockStolenError) throw err;
      const isCallerAbort = err === opts.signal?.reason || (err instanceof Error && err.name === 'AbortError');
      if (opts.signal?.aborted && isCallerAbort && !currentJobSignal()?.aborted) {
        if (result?.status === 'partial' || (result && opts.signal.reason instanceof SyncInterrupted)) return finish(result);
        if (!entered) return finish(await interruptedBeforeWork());
      }
      if (err instanceof LockUnavailableError) throw new SyncLockBusyError(await formatLockBusyMessage(engine, err.lockId), err.lockId);
      throw err;
    }
  }
  // Per-source leases protect the commit/bookmark window. A caller may
  // skip this lease only when its broader scope already serializes the work.
  const work = async (options: SyncOpts) => {
    if (plainRoot) return performPlainDirectorySync(engine, options, plainRoot, false);
    const result = await performSyncInner(engine, options);
    // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- the local operator's --src-subpath, which the sync above already proved inside the git root
    const sourceRoot = filesystemRoot && options.srcSubpath ? join(filesystemRoot, options.srcSubpath) : filesystemRoot;
    if (!options.dryRun) await syncWithdrawalFiles(engine, options.sourceId ?? 'default', sourceRoot, { write: true, log: serr });
    return result;
  };
  if (opts.skipLock || opts.dryRun) {
    return finish(await work(opts), true);
  }

  const lockKey = opts.lockId ?? syncLockId(opts.sourceId ?? 'default');

  // Renewal loss aborts the import loop and prevents a successful bookmark
  // result, including callers that did not supply their own cancellation.
  try {
    return finish(await withRefreshingLock(engine, lockKey, signal => work({
      ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, signal]) : signal,
    })), true);
  } catch (err) {
    if (err instanceof LockUnavailableError && err.lockId === lockKey) {
      throw new SyncLockBusyError(await formatLockBusyMessage(engine, lockKey), lockKey);
    }
    throw err;
  }
}

/**
 * #8362: a managed plain-directory import under the source's drain lease, the lease a managed Git sync drains under, so an
 * autopilot sync and a manual one never import the same directory at once. The lease is reentrant, so a caller that already
 * drains this source (a worktree refresh) runs the import inside its own lease; a busy lease refuses as the Git branch does.
 */
async function performManagedPlainDirectorySync(engine: BrainEngine, opts: SyncOpts, root: string): Promise<SyncResult> {
  const sourceId = opts.sourceId ?? 'default';
  const { currentDrainLease, withDrainLease } = await import('../../core/persistence/sync-lease.ts');
  const deferredSlugs: string[] = [];
  let syncResult: SyncResult;
  try {
    syncResult = await withDrainLease(engine, sourceId, {
      holder: opts.drainHolder ?? { kind: 'cli', id: null }, remote: currentSubmissionAuthority()?.kind === 'remote_generic',
      ...(opts.followDrainLease ? { follow: { signal: opts.signal, deadlineAtMs: opts.deadlineAtMs } } : {}),
    }, signal => performPlainDirectorySync(engine, signal ? { ...opts, signal: opts.signal ? AbortSignal.any([opts.signal, signal]) : signal } : opts, root, true, opts.noExtract ? undefined : deferredSlugs));
  } catch (err) {
    const lockKey = syncLockId(sourceId);
    if (err instanceof LockUnavailableError && err.lockId === lockKey) throw new SyncLockBusyError(await formatLockBusyMessage(engine, lockKey), lockKey);
    throw err;
  }
  const remainingMs = opts.deadlineAtMs === undefined ? undefined : opts.deadlineAtMs - Date.now();
  if (!opts.noExtract && (syncResult.status === 'synced' || syncResult.status === 'blocked_by_failures')
    && deferredSlugs.length > 0 && !opts.signal?.aborted && !currentDrainLease(sourceId) && (remainingMs === undefined || remainingMs > 0)) {
    const { extractImportLinks, IMPORT_LINKS_BUDGET_MS } = await import('../import-links.ts');
    await extractImportLinks(engine, { sourceId, managed: true, importedSlugs: deferredSlugs, signal: opts.signal,
      ...(remainingMs !== undefined ? { timeBudgetMs: Math.min(IMPORT_LINKS_BUDGET_MS, remainingMs) } : {}) });
  }
  return syncResult;
}

/** Whether `runConnectorSync` may sync this source: false only when the routing row shows a source it returns null for. */
async function mayBeConnectorSource(engine: BrainEngine, opts: SyncOpts): Promise<boolean> {
  const routing = opts.sourceId && !opts.githubItem && !opts.resetCheckpoint ? await syncDispatchRow(engine, opts.sourceId) : undefined;
  if (!routing) return true;
  if (routing.id === null) return false;
  try {
    const config = typeof routing.config === 'string' ? JSON.parse(routing.config) : routing.config ?? {};
    return isConnectorSourceKind(config.kind);
  } catch { return true; }
}

/**
 * The managed branch: the drain (or one pass), its staged stages and the post-sync settles, all under the source's drain
 * lease (#6712 PR 1, persistence/sync-lease.ts). A plain CLI sync follows a live holder within its budget; every other
 * caller gets `SyncLockBusyError` on a busy lease, as the classic per-source lock does. With `slice` it is one owner slice
 * (`performOwnerSlice`): the slice that ends the run settles, one the CLI calls again after only imports.
 */
async function performManagedBranch(engine: BrainEngine, outer: SyncOpts, slice?: OwnerSlice): Promise<SyncResult> {
  const sourceId = outer.sourceId ?? 'default';
  const { currentDrainLease, withDrainLease, leaseHeldResult, readDrainHolder } = await import('../../core/persistence/sync-lease.ts');
  const { deadlinePassed } = await import('../../core/persistence/sync-drain.ts');
  const lockKey = syncLockId(sourceId), remote = currentSubmissionAuthority()?.kind === 'remote_generic';
  /** A slice that stopped before the run's end (more to import, a lost lease) settles nothing: the slice or sync that ends the run does. Nor does a paused sync. */
  const unfinished = (result: SyncResult) => slice !== undefined && result.status === 'partial';
  let paused = false;
  // GBRA-133: the settles an idle-clear tick leaves nothing to do (persistence/sync-idle-skips.ts), read inside the lease.
  let skips: ReadonlySet<IdleSkip> = new Set();
  const work = async (leaseSignal: AbortSignal | undefined): Promise<SyncResult> => {
    const opts: SyncOpts = leaseSignal ? { ...outer, signal: outer.signal ? AbortSignal.any([outer.signal, leaseSignal]) : leaseSignal } : outer;
    // #7167: a dry run reads and previews once; the drain's stall governor (no commit in 5 min) would abandon a long read
    // of a large source as a writer stall, and nothing it does is a write the drain needs to watch.
    let result = opts.drain && !opts.dryRun
      ? await (await import('../../core/persistence/sync-drain.ts')).drainManagedSync(engine, opts, true)
      : await (await import('../../core/persistence/sync-run.ts')).performManagedSync(engine, opts, slice);
    // #6349: a delta past the cursor bound syncs in stages; a drain takes the next stage from where the last one landed
    // until it reaches HEAD (each stage freezes its own bounded manifest, and a stop resumes at the stored cursor).
    while (opts.drain && result.staged && result.drain?.outcome === 'synced' && !opts.dryRun && !opts.signal?.aborted) {
      // #6706: a caller deadline or cooperative yield ends the catch-up between stages; the stage that landed is kept and the next run takes the next one.
      if (opts.yieldSignal?.aborted || deadlinePassed(opts.deadlineAtMs)) { result = { ...result, drain: { ...result.drain, outcome: 'resumable', stop_reason: 'deadline' } }; break; }
      serr(result.staged.slice
        ? `[sync] sliced catch-up: committed the ${result.staged.slice.phase} slice of ${result.staged.target.slice(0, 12)} through ${result.staged.slice.after ?? '(start)'} (the target exceeds the cursor bound); taking the next slice.`
        : `[sync] staged catch-up: synced to ${result.staged.target.slice(0, 12)}, short of HEAD ${result.staged.head.slice(0, 12)} (the delta exceeds the cursor bound); taking the next stage.`);
      const next = await (await import('../../core/persistence/sync-drain.ts')).drainManagedSync(engine, opts, true);
      const stages = (result.staged.stages ?? 1) + 1, d = result.drain, n = next.drain;
      result = { ...next, fromCommit: result.fromCommit, added: result.added + next.added, modified: result.modified + next.modified, deleted: result.deleted + next.deleted,
        renamed: result.renamed + next.renamed, chunksCreated: result.chunksCreated + next.chunksCreated,
        ...(result.identityDowngrades?.length || next.identityDowngrades?.length ? { identityDowngrades: [...result.identityDowngrades ?? [], ...next.identityDowngrades ?? []] } : {}),
        ...(next.staged ? { staged: { ...next.staged, stages } } : {}),
        ...(n ? { drain: { ...n, passes: d.passes + n.passes, processed: d.processed + n.processed, written: d.written + n.written, waived: d.waived + n.waived } } : {}) };
      if (!next.staged) serr(`[sync] staged catch-up reached HEAD after ${stages} stages.`);
    }
    printInheritedOptions(result);
    if (opts.dryRun || opts.signal?.aborted || opts.yieldSignal?.aborted || result.drain?.stop_reason === 'deadline' || deadlinePassed(opts.deadlineAtMs) || unfinished(result)) return result;
    if (paused = await classifyOnly(engine)) return result;
    skips = (await import('../../core/persistence/sync-idle-skips.ts')).idleSkips(sourceId);
    // GBRA-133: the ghost-page scan reads only pages and the source's config, so it runs beside the settles before it; its line still prints after theirs.
    const ghostScan = countSyncGhosts(engine, sourceId);
    await recordUpstreamObservation(engine, sourceId, opts.repoPath);
    if (['synced', 'first_sync', 'up_to_date'].includes(result.status) && !skips.has('settled_failures')) await clearSettledFailures(engine, sourceId);
    const replayed = await replayImportedRemembers(engine, sourceId);
    if (replayed) result = { ...result, replayedRemembers: replayed };
    const ghosts = reportSyncGhosts(await ghostScan);
    if (ghosts) result = { ...result, ghostPages: ghosts };
    // #6712 PR 2: holds that turned needs_human (or file_drift content decisions) since the last count, for the soak counters.
    if (!skips.has('needs_human_sweep')) await (await import('../../core/persistence/soak-counters.ts')).sweepNeedsHumanHolds(engine, sourceId).catch(() => undefined);
    return result;
  };
  // A dry run reads and previews only; it never waits for, or keeps out, a drainer.
  if (outer.dryRun) return work(undefined);
  const { OWNER_TAIL_BUDGET_MS, withSyncTail } = await import('../../core/persistence/sync-tail.ts');
  try {
    const { healOriginTwinsAfterManagedSync } = await import('../../core/repair/origin-twins-heal.ts');
    const { healAfterManagedSync } = await import('../../core/repair/slug-autoheal.ts');
    const drained = await withDrainLease(engine, sourceId, {
      holder: outer.drainHolder ?? { kind: slice ? 'owner_slice' : 'cli', id: null }, remote,
      ...(outer.followDrainLease ? { follow: { signal: outer.signal, deadlineAtMs: outer.deadlineAtMs } } : {}),
      tty: process.stderr.isTTY === true,
      announce: (holder, phase) => {
        const who = holder ? `a ${holder.kind} drainer (pid ${holder.pid ?? '?'} on ${holder.host ?? '?'}${holder.version ? `, gbrain ${holder.version}` : ''})` : 'another drainer';
        const done = holder?.progress ? `${holder.progress.committed} page(s) committed since it started${holder.progress.last_committed_at ? `, last at ${holder.progress.last_committed_at}` : ''}` : 'progress unknown';
        serr(phase === 'start'
          ? `[sync] source ${sourceId} is being drained by ${who}; following it until it finishes or this run's budget ends (one drainer per source; it resumes the same cursor). Ctrl-C stops following and leaves it running.`
          : `[sync] following ${who}: ${done}.`);
      },
    }, work);
    // GST-2492 (B2): a rule this sync applied moves the held facts it narrows now. It runs once the lease is released only so
    // a follower sync does not wait on the move: the lease is re-entrant and the move's maintenance writes are not sync rows
    // (no claim waits on the lease), so running it inside would not deadlock either.
    if (outer.signal?.aborted || outer.yieldSignal?.aborted || drained.drain?.stop_reason === 'deadline' || deadlinePassed(outer.deadlineAtMs) || unfinished(drained) || paused) return drained;
    const moves = await import('../../core/facts/held-fact-move.ts');
    const held = currentDrainLease(sourceId) ? null : await moves.moveRuledSharedHeld(engine, sourceId)
      .catch((error: unknown) => { serr(`[sync] held facts under a new folder rule wait for the next maintenance cycle: ${error instanceof Error ? error.message : String(error)}`); return null; });
    for (const w of held ? moves.heldMoveIncomplete(held) : []) serr(`[sync] held facts moved under a new folder rule, incomplete: ${w.text}`);
    if (held?.unmovable.length) serr(`[sync] ${held.unmovable.length} group(s) of held facts could not move yet; the next gbrain dream retries (gbrain repair facts-home --source ${sourceId} lists them).`);
    const tailed = skips.has('sync_tail') ? drained : await withSyncTail(engine, sourceId, drained, { signal: outer.signal, deadlineAtMs: outer.deadlineAtMs,
      // The links stop a second before the caller's timeout would abort them, so what is done is told apart from what is left.
      ...(slice ? { budgetMs: Math.min(OWNER_TAIL_BUDGET_MS, (slice.timeoutAtMs ?? Infinity) - Date.now() - 1_000) } : {}) });
    if (outer.signal?.aborted) return tailed;
    const healed = skips.has('slug_heal') ? tailed : await healAfterManagedSync(engine, outer, tailed);
    return skips.has('origin_heal') ? healed : await healOriginTwinsAfterManagedSync(engine, outer, healed);
  } catch (err) {
    if (slice && err instanceof LockUnavailableError && err.lockId === lockKey) {
      // silent-read-ok: the busy result just names no holder when the holder can't be read
      const holder = await readDrainHolder(engine, sourceId).catch(readErr => { rethrowCapabilityRefusal(readErr); return null; });
      return leaseHeldResult(sourceId, holder, { remote });
    }
    if (err instanceof LockUnavailableError && err.lockId === lockKey) throw new SyncLockBusyError(await formatLockBusyMessage(engine, lockKey), lockKey);
    throw err;
  }
}

/**
 * How long the slice that ends a run may take, its last steps included: the CLI hears nothing until the call returns, and
 * gives up on one that is quiet for 5 minutes. What the steps leave is owed, and the next sync does it.
 */
const OWNER_SLICE_MS = 4 * 60_000;

/**
 * `maxPages` and `maxMs` bound the import, `totalMs` the whole call; `timeoutAtMs` is when the caller's `--timeout` aborts it.
 * `syncedAt` is when the source last finished a sync: a run of many slices changed what changed since then.
 */
interface OwnerSlice { maxPages: number; maxMs: number; totalMs?: number; timeoutAtMs?: number; syncedAt?: string | null }

/**
 * One slice of a `gbrain sync` handed to the process that holds the brain (persistence/sync-administration.ts). The slice that
 * ends the run does what `performSync` does after a managed sync, once; a slice that stops before the end does none of it.
 */
export async function performOwnerSlice(engine: BrainEngine, opts: SyncOpts, slice: OwnerSlice): Promise<SyncResult> {
  const sourceId = opts.sourceId ?? 'default', deadlineAtMs = Date.now() + (slice.totalMs ?? OWNER_SLICE_MS);
  const result = await performManagedBranch(engine, { ...opts, deadlineAtMs }, slice);
  if (opts.dryRun || opts.signal?.aborted || result.status === 'partial' || Date.now() >= deadlineAtMs || await classifyOnly(engine)) return result;
  await withReadDeadline(deadlineAtMs, async () => syncIdentityDecisions(engine, sourceId, serr, slice.syncedAt ? await updatedSince(engine, sourceId, slice.syncedAt, []) : 'all'), opts.signal);
  return result;
}

/** #6712 PR 1: the one-line notice of a kept opt-out, naming the command that settles what it skipped. */
function printInheritedOptions(result: SyncResult): void {
  const kept = result.inherited_options ?? [];
  if (!kept.length) return;
  const flags = { noEmbed: '--no-embed', noExtract: '--no-extract', noSchemaPack: '--no-schema-pack' } as const;
  const settle = [...(kept.includes('noEmbed') ? ['gbrain embed --stale'] : []), ...(kept.includes('noExtract') ? ['gbrain extract --stale'] : [])];
  serr(`[sync] kept the unfinished run's ${kept.map(key => flags[key]).join(' ')} for the pages it imports${settle.length ? `; ${settle.join(' and ')} settle${settle.length === 1 ? 's' : ''} them afterwards` : ''}.`);
}

/**
 * #6693: after a managed sync (any outcome: a partial run can still import the file), replay the caller remembers refused while
 * their page's file awaited import or was held, whose page this run brought back in line with its file. Best effort: a failure
 * is one stderr line and never fails the sync. Returns null when nothing was examined.
 */
async function replayImportedRemembers(engine: BrainEngine, sourceId: string): Promise<SyncResult['replayedRemembers'] | null> {
  try {
    const { tryLoadConfig } = await import('../../cli/safe-config.ts');
    const { replayImportedRemembers: replay } = await import('../../core/repair/failed-writes.ts');
    const logger = { info: () => {}, warn: (m: string) => serr(m), error: (m: string) => serr(m) };
    const report = await replay({ engine, config: tryLoadConfig() ?? { engine: engine.kind }, logger, remote: false, dryRun: false, sourceId } as OperationContext, sourceId);
    if (!report.examined) return null;
    serr(`[sync] replayed ${report.replayed} of ${report.examined} remember(s) refused while their page's file awaited import`
      + `${report.waiting ? `; ${report.waiting} still waiting` : ''}${report.skipped ? `; ${report.skipped} not replayable (gbrain repair failed-writes --source ${sourceId} lists them)` : ''}`
      + `${report.remaining ? `; ${report.remaining} left for the next sync` : ''}.`);
    return report;
  } catch (error) {
    serr(`[sync] could not replay remembers refused while their page's file awaited import: ${error instanceof Error ? error.message : String(error)} (gbrain repair failed-writes --source ${sourceId} replays them).`);
    return null;
  }
}

/** #6712 PR 2 (L4): the source's ghost pages (live pages whose file is gone), counted and named, never deleted by sync. */
async function countSyncGhosts(engine: BrainEngine, sourceId: string): Promise<{ sourceId: string; ghosts: SyncResult['ghostPages'] | null }> {
  return { sourceId, ghosts: await (await import('../../core/persistence/sync-ghosts.ts')).countSyncGhosts(engine, sourceId).catch(() => null) };
}

/** Prints the ghost-page line of a scan and returns its report. */
function reportSyncGhosts({ sourceId, ghosts }: Awaited<ReturnType<typeof countSyncGhosts>>): SyncResult['ghostPages'] | null {
  if (ghosts) serr(`[sync] ${ghosts.count}${ghosts.truncated ? '+' : ''} live page(s) of ${sourceId} have no canonical file (ghost pages${ghosts.samples.length ? `, e.g. ${ghosts.samples.join(', ')}` : ''}); `
    + `sync leaves them in place. Preview with ${ghosts.fix.argv!.join(' ')} (read-only), or restore the files and sync.`);
  return ghosts;
}

/** #6288: a successful managed sync clears this source's recorded failures its imported commit already settles (#6543 D5: legacy ledger rows too); best effort. */
async function clearSettledFailures(engine: BrainEngine, sourceId: string): Promise<void> {
  try {
    const { clearSettledManagedSyncFailures, readManagedSyncImported } = await import('../../core/persistence/sync-failures.ts');
    const imported = await readManagedSyncImported(engine, sourceId);
    if (imported) await clearSettledManagedSyncFailures(engine, imported);
    if (imported) await (await import('../../core/persistence/legacy-sync-failures.ts')).settleLegacySyncFailures(engine, imported);
  } catch { }
}
