/**
 * #6712 PR 4b (design v3.2 §2.2, §3.1-§3.5, §8, §9; v3 §3.1-§3.3, §3.5): the live level-triggered pass of a managed,
 * non-company source. Under the source's drain lease it pins the target (`HEAD`), decides the pass kind, and runs rounds:
 *
 * - **Pin.** The pass row, `sync.admission`, `HEAD` and the mode (a detached `HEAD` forces working mode) are read; the
 *   row is written with a new `pass_id` and the lease's token (`writePassRow(..., { pin: true })` after `assertDrainLease`).
 *   An unfinished legacy cursor is superseded first (§3.5): its open requests are waited for, its options seed the episode.
 * - **Idle** (§2.2): nothing moved since the converged stamp, so only `last_sync_at` is stamped (`up_to_date`).
 * - **Rounds** (§3.1): round k reads the level (sync-pass.ts `readShadowLevel`) and classifies; `C_k = unsettled − S`.
 *   Candidates are admitted in batches of at most 10,000 (deletes, then imports) through the cursor machinery of
 *   sync-run.ts on an in-memory batch (sync-pass-batch.ts): freeze, screen, waive, group, admit, await and settle; every
 *   settled `(path, level)` joins `S` and is never admitted again in the pass. With nothing unsettled and nothing in
 *   flight, the stamp (sync-prepare.ts `applyPassCheckpoint`) publishes the converged state. Four rounds without
 *   converging stop `resumable` (`not_converged`).
 */
import { readSwitch } from '../config-switches.ts';
import { GIT_PUSH_CODES } from './git-push-holds.ts';
import { randomUUID } from 'node:crypto';
import { explicitIdVeto } from '../sync-rename-identity.ts';
import type { DowngradedRename } from '../sync.ts';
import { purgedSlug } from '../page-state/rename-alias.ts';
import { keptWithTwin, syncDeleteReturns } from './sync-delete-tombstones.ts';
import { hasExactPageAccessRestriction, isMarkdownTombstoneRenamePath } from './sync-rename-tombstone.ts';
import { undoesRename } from './sync-undone-rename.ts';
import { tookRecordsOf } from './moved-on.ts';
import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { opError } from '../ops/contract.ts';
import type { SyncOpts, SyncResult } from '../../commands/sync.ts';
import type { Cursor, RetryWait } from './sync-run.ts';
import { getWriteRequestById } from './journal.ts';
import type { WriteRequest } from './model.ts';
import { managedSyncWriteDiagnostic } from './sync-write-diagnostic.ts';
import { abortStop, recordedStop, replaysUnchangedRefusal, resumableRowStop } from './sync-stop-class.ts';
import { isConfirmedCallerAbort } from './sync-lanes.ts';
import { adoptLegacyPage, emptySlugFileRefusal, incomingId, partialCloneTreeRefusal, syncExcludePatterns, syncGit, type LegacyIdentity, type ManagedSyncContext, type SyncDiscovery, type SyncEntry, type SyncFileRefusal, type SyncRename, type SyncSlugCollision } from './sync-discovery.ts';
import { assertSyncDispatchActive, type SyncAuthority, type SyncProcessingOptions } from './sync-authority.ts';
import { readFenceTrendPrefix, recordPassFenceTrend, type PassStamp, type SyncCursorOptions, type SyncIntent } from './sync-prepare.ts';
import { OPEN_AT_STAMP_CAP, passFingerprint, readPassRow, SYNC_ORIGIN_DELETED_OP, transientEnding, writePassRow, type ManagedSyncPassValue, type PassEpisode,
  type PassKind, type PassOutcome, type SyncSelection } from './sync-pass-row.ts';
import { readSyncAdmission, type SyncAdmission } from './sync-admission.ts';
import { faultPoint } from './fault-points.ts';
import { passFoldBase, passIdleProbe, readLevelHead, readShadowLevel, workingFileStat, workingIdleChange, type PassLevelCache, type ShadowLevel, type ShadowPath } from './sync-pass.ts';
import { ownWritebackCommit, type PassFold } from './sync-pass-fold.ts';
import { recordF6SyncCommitted } from '../facts/f6-incremental.ts';
import { openPassRequests, settleCarried } from './sync-pass-carried.ts';
import { loopYield } from './sync-yield.ts';
import { pathBlobHistories, recallWorkingStatCache, rememberWorkingStatCache, SyncTreeReadIncomplete } from './sync-git-stream.ts';
import { DRIFT_HISTORY_DEPTH, DRIFT_HISTORY_VERSIONS, leavingBlobs, syncPassKind } from './sync-classify.ts';
import { passBanked, syncDeletesWithheld } from './sync-pass-status.ts';
import { PASS_BATCH_KEY_PREFIX, readConvergedWatermark, SyncAdmissionPaused, type PassEntry } from './sync-pass-batch.ts';
import { assertDrainLease, currentDrainLease } from './sync-lease.ts';
import { idleClear, readIdleFacts } from './sync-idle-skips.ts';
import { digest } from './digest.ts';
import { readSyncTail, recordPassTail } from './sync-tail-record.ts';
import { movedDriftHolds } from './sync-prescreen.ts';
import { CARRIED_SAMPLE, carriedHolds, clearGitHold, clearGitHoldRetryPaths, holdRescreenDue, readGitHoldRetryPaths, readSyncHoldPolicy, readGitSourceHolds, readSyncImportProvenances, syncImportParserFor } from './sync-holds.ts';
import { settledDeletionHolds } from './sync-hold-delete.ts';
import { loadActivePackForEngine } from '../schema-pack/engine-resolution.ts';
import { loadConfig } from '../config.ts';
import { startPersistenceConsumer } from './service.ts';
import { clearManagedSyncFailureAfterSuccess } from './sync-failures.ts';
import { managedCursorKey, passFailureKeys, resolveManagedCursor, retireManagedCursor, retireOrphanSliceRecords } from './sync-cursor-key.ts';
import { withCoordinatedWrite } from './context.ts';
import { pipelined } from '../page-state/transactions.ts';
import { principalAttribution } from './attribution.ts';
import { isCodeFilePath, readMetafilePagesMode, resolveSlugForPath } from '../sync.ts';
import { readPassSwitches } from './sync-held-deletions.ts';
import { keepPassPages, takePassPages } from './sync-tree-reuse.ts';
import { syncOriginPath } from './sync-origin.ts';
import { databaseOnlyPageSql } from './unbound-pages.ts';
import { originMarkerFingerprint, readDeletesWithheld } from './sync-markers.ts';
import { SYNC_SLICE_OP } from './sync-slices.ts';
import { passResumeArgs } from './sync-pass-readers.ts';
import { applyPassRound, deferInFlightRenameDeletes, judgeBatchDeletes, sweepLegacy, finishPassApply, holdPassIdentities, newPassApplyState, passApplyCounts, readPassGitRenames, remoteReconcile, type PassIdentityHoldItem } from './sync-pass-apply.ts';
import { passClosureMemo, passCostDecision, type passEpisodeClosure, readReservedUsd, registerPassCost, unregisterPassCost } from './sync-pass-episode.ts';
import { currentEmbeddingPricePerMTok } from '../embedding.ts';
import { unbornHead } from '../hardened-git.ts';
import { SIZE_STATE_SAMPLE, type SyncSizeStates } from '../page-embedding-budget.ts';
import { massReconcileAllowed } from '../sync-reconcile.ts';
import { keepDbHeadroom } from '../repair/keep-db-policy.ts';
import { removalPendingChanged } from './sync-removal-pending.ts';
import { sameReaders } from './same-readers.ts';
import { rereadLimits, rereadOnly, rereadOrder } from './sync-pass-reread.ts';

/** Rounds a pass runs before it stops `not_converged` (design §3.1). */
export const PASS_MAX_ROUNDS = 4;
/** Candidates per round batch (design §3.1). */
export const PASS_BATCH_MAX = 10_000;
/** Waits for in-flight work a pass makes before it stops `writer_pending`, each bounded by the wait budget. */
const IN_FLIGHT_WAITS = 4;
/** #7355: how often a long level read writes the open pass row, so a follower and `sync status` see it working. */
const PASS_HEARTBEAT_MS = 30_000;
/**
 * GST-3328 follow-up: the Git time one pass spends reading re-screened holds' file histories. Each read walks every commit
 * that changed its paths, so on a deep repository a pass over many holds would otherwise spend minutes there. A path whose
 * history read the budget never started, or cut short, is screened with what was read, is counted in the pass's
 * `driftHistoryUnread`, and a hold it gets is marked `history_unread`, so the next sync screens it again. A read cut short
 * does not mark a hold that was already due a screen (marked, or written by an older screen), so it settles after that one
 * retry; a read never started always marks, since the next pass's budget reaches it first.
 */
const DRIFT_HISTORY_BUDGET_MS = 120_000;

export interface SyncPassInput {
  opts: SyncOpts; slice?: { maxPages: number; maxMs: number }; context: ManagedSyncContext; authority: SyncAuthority;
  processingOptions: SyncProcessingOptions; syncOptions: SyncCursorOptions; assertActive: () => void; signal?: AbortSignal;
  state: { sourceId?: string; incarnation?: string; remote?: boolean }; runStartedAt: string;
  /** Drains one round batch through sync-run.ts's cursor loop: the batch back when it drained, or the result it stopped with. */
  /** `sliceBase.committed`: called after each entry the batch commits, with the batch cursor's index; GBRA-542: the pass refreshes its
   * open row with it on the heartbeat (`onlyOpen`, so a write landing after the batch's folded stamp ended the row is dropped). */
  drainBatch: (key: string, batch: Cursor, sliceBase: { started: number; pages: number; committed?: (index: number) => void }) => Promise<SyncResult | Cursor>;
  /** A round's level read starts at `target` (the HEAD it was pinned or last read at): a failure until its first batch is that read's. */
  onLevelRead: (target: string) => void;
}

/** The configured patterns a selection unions with its flags: read once, beside the pin's other reads. */
function selectionPatterns(engine: BrainEngine, opts: SyncOpts): Promise<[Iterable<string>, string | null]> {
  return Promise.all([syncExcludePatterns(engine, opts.exclude), engine.getConfig('sync.include_hidden')]);
}
/** The selection a pass syncs (design §6), with the configured one's test: no selection flag differs from the source's configuration. */
function passSelection([excluded, hidden]: [Iterable<string>, string | null], opts: SyncOpts, context: ManagedSyncContext, mode: SyncSelection['mode']): SyncSelection {
  const exclude = [...excluded].sort();
  const includeHidden = [...new Set([...opts.includeHidden ?? [], ...(hidden ?? '').split(/[\n,]/).map(v => v.trim()).filter(Boolean)]
    .map(v => v.endsWith('/') ? `${v}**` : v))].sort();
  return { exclude, includeHidden, strategy: opts.strategy ?? (context.source.config?.strategy as string | undefined) ?? 'markdown', srcSubpath: opts.srcSubpath ?? null, mode };
}

/** The parser fingerprint every import kind records (Markdown, code, image); a change makes the next pass a full round. */
const parserFingerprint = () => digest(['x.md', 'x.ts', 'x.png'].map(path => syncImportParserFor(path, null)));

/**
 * Design §3.5: the source's legacy cursors go on the first pass of an incarnation. Every unfinished one is superseded under
 * the lease (queued requests cancelled, a running, recovering or publishing one waited for); a finished one is deleted.
 * The newest unfinished cursor's options seed the episode (`inherited.from = 'legacy_cursor'`; a `--full` cursor seeds a
 * full episode). A remote caller retires nothing: an unfinished cursor leaves it to the brain host.
 */
async function retireLegacyCursors(engine: BrainEngine, input: { sourceId: string; incarnation: string; remote: boolean; assertActive: () => void }):
  Promise<{ wait?: RetryWait; hostRequired?: true; episode?: PassEpisode }> {
  const readHeader = (key: string) => engine.executeRaw<{ slices: boolean; header: { runId?: string; done?: boolean; processingOptions?: SyncProcessingOptions; syncOptions?: SyncCursorOptions & { exclude?: string[]; includeHidden?: string[]; strategy?: string; srcSubpath?: string; workingTree?: boolean } } | null }>(
    `SELECT (SELECT completed_keys->0 FROM op_checkpoints WHERE op='managed-sync' AND fingerprint=$1) AS header,
      EXISTS (SELECT 1 FROM op_checkpoints WHERE op=$2 AND left(fingerprint, length($3))=$3) AS slices`, [key, SYNC_SLICE_OP, `${input.sourceId}:${input.incarnation}:`]);
  // #6712 PR 4b: the canonical key's header is read beside the resolution (the key it picks unless it adopts an older one;
  // the resolution never writes the key it picks), and read again only for an adopted key.
  const canonical = managedCursorKey(input.incarnation, undefined), speculative = readHeader(canonical);
  speculative.catch(() => undefined);
  const resolution = await resolveManagedCursor(engine, { sourceId: input.sourceId, incarnation: input.incarnation, company: undefined, assertActive: input.assertActive, foldIn: !input.remote });
  if (resolution.waitFor) return { wait: { ...resolution.waitFor, retry_after_ms: 5000 } };
  const [row] = await (resolution.key === canonical ? speculative : readHeader(resolution.key));
  const header = row?.header;
  if (!header) {
    if (row?.slices && !input.remote) await retireOrphanSliceRecords(engine, input.sourceId, input.incarnation);
    return {};
  }
  if (input.remote) return header.done ? {} : { hostRequired: true };
  const busy = await retireManagedCursor(engine, { sourceId: input.sourceId, incarnation: input.incarnation, key: resolution.key, runId: header.runId ?? null, done: header.done === true });
  input.assertActive();
  if (busy) return { wait: { ...busy, retry_after_ms: 5000 } };
  if (header.done) return {};
  const options = header.processingOptions, sync = header.syncOptions;
  return { episode: { opened_at: new Date().toISOString(), ...(sync?.full ? { full_id: randomUUID() } : {}),
    selection: { exclude: [...sync?.exclude ?? []].sort(), includeHidden: [...sync?.includeHidden ?? []].sort(), strategy: sync?.strategy ?? null, srcSubpath: sync?.srcSubpath ?? null,
      mode: sync?.workingTree ? 'working' : 'committed' },
    inherited: { noEmbed: options?.noEmbed === true, noExtract: options?.noExtract === true, noSchemaPack: options?.noSchemaPack === true, from: 'legacy_cursor' } } };
}

/** The path forms of one level path: root-relative (`SyncEntry.path`) and the recorded origin (`sourcePath`). */
function entryPaths(level: ShadowLevel, gitPath: string): { path: string; sourcePath: string } {
  const path = level.scope ? gitPath.slice(level.scope.length + 1) : gitPath;
  return { path, sourcePath: level.slugMode === 'source-root' && level.scope ? path : gitPath };
}

/**
 * #7199 / GST-2843: the earlier committed versions of each entry of `chunk` whose held page is re-screened against them
 * (`historyOwed`), read in one batched Git read for the batch that drains next and reported per path, so the read never
 * looks stalled and a pass over many such holds commits each batch before it reads the next one's history. While it reads,
 * the pass row's `telemetry.step` says how far it got (the beat saves it), so status can name the step a killed pass stopped in.
 */
async function readDriftHistories(level: ShadowLevel, chunk: PassEntry[], owed: ReadonlyMap<PassEntry, ShadowPath>, value: ManagedSyncPassValue,
  onHistoryRead: () => void, budget: { leftMs: number }, counts: Record<string, number>, signal?: AbortSignal): Promise<void> {
  const due = chunk.flatMap(entry => { const shadow = owed.get(entry); return shadow ? [[entry, shadow] as const] : []; });
  if (!due.length) return;
  let done = 0;
  const started = Date.now(), partial = new Set<string>(), unstarted = new Set<string>();
  const step = () => { value.telemetry.step = { name: 'drift_history', at: new Date().toISOString(), done, total: due.length }; };
  const read = await pathBlobHistories(level.gitRoot, level.baselineCommit ?? level.head, due.map(([, shadow]) => shadow.path), DRIFT_HISTORY_DEPTH, () => {
    done++; step(); onHistoryRead();
  }, { beat: () => { step(); onHistoryRead(); }, deadline: started + budget.leftMs, partial, unstarted, ...(signal ? { signal } : {}) }).finally(() => {
    budget.leftMs = Math.max(0, budget.leftMs - (Date.now() - started));
    delete value.telemetry.step;
  });
  for (const [entry, shadow] of due) {
    if (unstarted.has(shadow.path) || partial.has(shadow.path)) {
      counts.driftHistoryUnread = (counts.driftHistoryUnread ?? 0) + 1;
      if (unstarted.has(shadow.path) || !shadow.state.hold?.unscreened) entry.driftHistoryUnread = true;
    }
    const versions = [...new Set(read.get(shadow.path) ?? [])].filter(oid => oid !== shadow.state.level && oid !== shadow.state.baseline).slice(0, DRIFT_HISTORY_VERSIONS);
    if (versions.length) entry.driftHistory = versions;
  }
}

/**
 * The round's candidates as batch entries, with the identities discovery resolves (`discoverManagedSync`): a live page
 * at the origin is the import's page; a new origin takes the slug its path names, and the page holding that slug is
 * taken over when its own origin leaves in this pass (`renameFrom`, its deletion retired), a collision when its origin
 * stays; one new origin whose bytes equal a page leaving at another origin is that page's Git rename (`renameFrom`, the
 * page moves to the new slug). Deletes first, then imports.
 */
type BatchSlugHolder = { id: number | string; slug: string; source_path: string | null; revision: string; deleted: boolean; sync_deleted: boolean; unbound: boolean; fm_id: string | null };

type DeferredReservedTwin =
  | { kind: 'fresh'; built: PassEntry; origin: ShadowPath }
  | { kind: 'direct_tombstone'; entry: ShadowPath; base: Omit<PassEntry, 'slug' | 'pageId' | 'revision'>; sourcePath: string; slug: string; tombstoneId: number; revision: string | null; promoted: boolean; built?: PassEntry; origin: ShadowPath; reserved: string }
  | { kind: 'claimless_tombstone'; entry: ShadowPath; base: Omit<PassEntry, 'pageId' | 'revision'>; slug: string; holder: BatchSlugHolder; holderPath: string | null; promoted: boolean; origin: ShadowPath };

async function drainReadyDeferredDirect(
  level: ShadowLevel,
  deferredReserved: DeferredReservedTwin[],
  remainingClaims: ReadonlyMap<string, ShadowPath[]>,
  slugOf: ReadonlyMap<string, string>,
  directSlugOwner: Map<string, string>,
  holders: ReadonlyMap<string, BatchSlugHolder>,
  ctx: {
    deleteEntries: Map<string, PassEntry>;
    renamed: Set<string>;
    entries: PassEntry[];
    unmatchedPromoted: ShadowPath[];
    commitTombstoneRename: (entry: ShadowPath, base: Omit<PassEntry, 'slug' | 'pageId' | 'revision'>, slug: string, tombstoneId: number, revision: string | null, gone: ShadowPath) => Promise<void>;
  },
): Promise<boolean> {
  let anyProgressed = false;
  for (let progressed = true; progressed;) {
    progressed = false;
    for (let i = deferredReserved.length - 1; i >= 0; i--) {
      const item = deferredReserved[i]!;
      if (item.kind !== 'direct_tombstone') continue;
      const reservedSlug = slugOf.get(item.reserved);
      const claimants = reservedSlug ? remainingClaims.get(reservedSlug) : undefined;
      const holder = reservedSlug ? holders.get(reservedSlug) : undefined;
      const canonical = claimants
        ? claimants.find(e => /\.mdx?$/i.test(e.path) && entryPaths(level, e.path).sourcePath.replace(/\.mdx?$/i, '') === reservedSlug) ?? claimants[0]!
        : undefined;
      const holderPath = holder?.source_path
        ? (level.slugMode === 'source-root' && level.scope ? `${level.scope}/${syncOriginPath(holder.source_path)}` : syncOriginPath(holder.source_path))
        : null;
      // A reserving claimless destination can claim item.origin only if its slug is still unprocessed, has no direct or other live holder, and it is the canonical winner.
      const reservedCanClaim = !!reservedSlug && !!claimants && !directSlugOwner.has(reservedSlug)
        && !(holder && !holder.deleted && holderPath !== item.origin.path) && canonical?.path === item.reserved;
      if (reservedCanClaim) continue;
      deferredReserved.splice(i, 1);
      if (!ctx.deleteEntries.has(item.origin.path) || ctx.renamed.has(item.origin.path)) {
        if (item.promoted) ctx.unmatchedPromoted.push(item.entry);
        progressed = true; anyProgressed = true;
        continue;
      }
      if (item.built) { const idx = ctx.entries.indexOf(item.built); if (idx >= 0) ctx.entries.splice(idx, 1); }
      await ctx.commitTombstoneRename(item.entry, item.base, item.slug, item.tombstoneId, item.revision, item.origin);
      directSlugOwner.set(item.slug, item.sourcePath);
      progressed = true; anyProgressed = true;
    }
  }
  return anyProgressed;
}

async function resolveDeferredReservedTwins(
  level: ShadowLevel,
  deferredReserved: DeferredReservedTwin[],
  ctx: {
    discovery: SyncDiscovery;
    named: (entry: ShadowPath) => SyncEntry;
    deletes: ShadowPath[];
    deleteEntries: Map<string, PassEntry>;
    renamed: Set<string>;
    entries: PassEntry[];
    unmatchedPromoted: ShadowPath[];
    identity: Array<PassIdentityHoldItem & { origin: ShadowPath | null }>;
    commitTombstoneRename: (entry: ShadowPath, base: Omit<PassEntry, 'slug' | 'pageId' | 'revision'>, slug: string, tombstoneId: number, revision: string | null, gone: ShadowPath) => Promise<void>;
  },
): Promise<void> {
  const { discovery, named, deletes, deleteEntries, renamed, entries, unmatchedPromoted, identity, commitTombstoneRename } = ctx;
  for (const item of deferredReserved) {
    const available = deleteEntries.has(item.origin.path) && !renamed.has(item.origin.path);
    if (item.kind === 'fresh') {
      if (!available) continue;
      item.built.renameFrom = { sourcePath: entryPaths(level, item.origin.path).sourcePath, slug: item.origin.slug!, pageId: item.origin.pageId!, revision: item.origin.revision! };
      deleteEntries.delete(item.origin.path); renamed.add(item.origin.path);
      continue;
    }
    if (item.kind === 'direct_tombstone') {
      if (available && (item.built || !entries.some(e => e.slug === item.slug))) {
        if (item.built) { const idx = entries.indexOf(item.built); if (idx >= 0) entries.splice(idx, 1); }
        await commitTombstoneRename(item.entry, item.base, item.slug, item.tombstoneId, item.revision, item.origin);
      } else if (item.promoted) {
        unmatchedPromoted.push(item.entry);
      }
      continue;
    }
    if (available) {
      await commitTombstoneRename(item.entry, item.base, item.slug, Number(item.holder.id), item.holder.revision, item.origin);
      continue;
    }
    if (item.promoted) {
      if (!item.holder.sync_deleted) identity.push({ entry: item.entry, origin: null, slug: item.slug, reason: 'tombstone_edited', pageId: Number(item.holder.id), revision: item.holder.revision });
      else unmatchedPromoted.push(item.entry);
      continue;
    }
    const incoming = item.holder.fm_id ? incomingId(discovery, named(item.entry)) : null;
    if (explicitIdVeto(incoming, item.holder.fm_id)) {
      identity.push({ entry: item.entry, origin: deletes.find(e => e.path === item.holderPath) ?? null, slug: item.slug, ids: { page: item.holder.fm_id!, file: incoming! } });
      if (item.holderPath !== null) deleteEntries.delete(item.holderPath);
      continue;
    }
    entries.push({ ...item.base, pageId: Number(item.holder.id), revision: item.holder.revision,
      ...(item.holder.source_path !== null ? { renameFrom: { sourcePath: item.holder.source_path, slug: item.slug, pageId: Number(item.holder.id), revision: item.holder.revision } } : {}) });
  }
}

async function matchHeldUndoneRename(engine: BrainEngine, level: ShadowLevel, entry: ShadowPath, undoneOrigins: ReadonlyMap<string, SyncRename>): Promise<SyncRename | undefined> {
  const fromApply = undoneOrigins.get(entry.path);
  if (fromApply) return fromApply;
  const held = level.heldUndoneRenames.find(row => row.path === entry.path)?.rename;
  if (!held) return undefined;
  const origin = await engine.readPageSnapshot(held.slug, { sourceId: level.sourceId, includeDeleted: true });
  return origin && origin.page.id === held.pageId && origin.page.deleted_at == null && origin.page.source_path != null
    && syncOriginPath(origin.page.source_path) === syncOriginPath(held.sourcePath) ? held : undefined;
}

function readLegacyIdentities(engine: BrainEngine, sourceId: string, slugs: string[], rawOpts?: { signal?: AbortSignal }): Promise<LegacyIdentity[]> {
  return engine.executeRaw<LegacyIdentity>(
    "SELECT id, slug, source_path, deleted_at, frontmatter->>'id' AS fm_id FROM pages WHERE source_id=$1 AND (source_path IS NULL OR slug=ANY($2::text[]))",
    [sourceId, slugs], rawOpts,
  );
}

async function batchEntries(engine: BrainEngine, level: ShadowLevel, deletes: ShadowPath[], imports: ShadowPath[], signal?: AbortSignal, assertActive?: () => void, promotedTombstones: ReadonlySet<string> = new Set(), undoneOrigins: ReadonlyMap<string, SyncRename> = new Map(), undoneDeleteOrigins: Map<string, string> = new Map()):
  Promise<{ entries: PassEntry[]; collisions: SyncSlugCollision[]; skipped: ShadowPath[]; unmatchedPromoted: ShadowPath[]; downgrades: DowngradedRename[];
    identity: Array<PassIdentityHoldItem & { origin: ShadowPath | null }>; historyOwed: Map<PassEntry, ShadowPath> }> {
  await faultPoint('sync:batch_entries', { sourceId: level.sourceId });
  const working = (entry: ShadowPath) => level.mode === 'working' && entry.state.level !== entry.state.tree;
  const committedOnly = level.strict ? { committedOnly: true as const } : {};
  const deleteEntries = new Map<string, PassEntry>(deletes.map(entry => [entry.path, { ...entryPaths(level, entry.path), ...committedOnly, action: 'delete' as const, working: level.mode === 'working',
    slug: entry.slug!, pageId: entry.pageId, revision: entry.revision, level: null,
    ...(entry.result.heldDeletion ? { heldDeletion: entry.result.heldDeletion } : {}),
    ...(undoneDeleteOrigins.has(entry.path) ? { keepWithTwin: true } : {}) }]));
  const leaving = new Map(deletes.map(entry => [entry.path, entry]));
  const fresh = imports.filter(entry => !entry.state.page);
  // Same-blob twins per level (fresh and tombstone imports alike), and the leaving pages per recorded blob, counted once.
  const twinsAt = new Map<string | null | undefined, number>();
  for (const entry of imports) if (!entry.state.page || !entry.state.page.live) twinsAt.set(entry.state.level, (twinsAt.get(entry.state.level) ?? 0) + 1);
  const leavingAt = new Map<string, ShadowPath[]>();
  for (const gone of leaving.values()) for (const oid of new Set(leavingBlobs(gone.state))) { const at = leavingAt.get(oid); if (at) at.push(gone); else leavingAt.set(oid, [gone]); }
  // A first sync's batch is every new file: each loop below yields between stretches, as a level's own loops do.
  const step = loopYield();
  const slugOf = new Map<string, string>();
  for (const entry of fresh) {
    if (step.due()) await step.pause();
    slugOf.set(entry.path, resolveSlugForPath(entryPaths(level, entry.path).sourcePath));
  }
  // #6727, as discovery does: a new origin with no live page at its slug takes the one legacy page (no recorded origin)
  // that folds to it; several, or one the importer cannot write, keep the slug and the freeze holds legacy_slug_conflict.
  const legacySlugs = new Map<string, Pick<SyncEntry, 'legacySlugs' | 'legacyIdVeto'>>();
  const adopting = fresh.filter(entry => slugOf.get(entry.path) && !isCodeFilePath(entryPaths(level, entry.path).sourcePath));
  const discovery = { root: level.root, gitRoot: level.gitRoot, target: level.head, sourceId: level.sourceId } as SyncDiscovery;
  const named = (entry: ShadowPath): SyncEntry => ({ ...entryPaths(level, entry.path), action: 'import', working: working(entry) });
  const rawOpts = signal ? { signal } : undefined;
  if (adopting.length) {
    // A batch-wide read runs on this thread under PGLite (at 8k new files, about as long as the loops' budget): it starts a stretch of its own.
    await step.pause();
    assertActive?.();
    const identities = await readLegacyIdentities(engine, level.sourceId, [...new Set(adopting.map(entry => slugOf.get(entry.path)!))], rawOpts);
    const bySlug = new Map(identities.map(page => [page.slug, page]));
    for (const entry of adopting) {
      if (step.due()) { await step.pause(); assertActive?.(); }
      const adopted = named(entry);
      slugOf.set(entry.path, await adoptLegacyPage(engine, discovery, identities, bySlug.get(slugOf.get(entry.path)!), slugOf.get(entry.path)!, adopted));
      if (adopted.legacySlugs) legacySlugs.set(entry.path, { legacySlugs: adopted.legacySlugs, ...(adopted.legacyIdVeto ? { legacyIdVeto: true as const } : {}) });
    }
  }
  const slugs = [...new Set([...slugOf.values()].filter(Boolean))];
  if (slugs.length) { await step.pause(); assertActive?.(); }
  const holders = new Map((slugs.length ? await engine.executeRaw<BatchSlugHolder>(
    `SELECT id, slug, source_path, knowledge_revision::text AS revision, deleted_at IS NOT NULL AS deleted, CASE WHEN deleted_at IS NOT NULL THEN ${syncDeleteReturns('pages')} ELSE false END AS sync_deleted, ${databaseOnlyPageSql('pages')} AS unbound, frontmatter->>'id' AS fm_id FROM pages WHERE source_id=$1 AND slug=ANY($2::text[])`, [level.sourceId, slugs], rawOpts) : [])
    .map(page => [page.slug, page]));
  const gitPathOfOrigin = (origin: string) => level.slugMode === 'source-root' && level.scope ? `${level.scope}/${syncOriginPath(origin)}` : syncOriginPath(origin);
  // #6887: a both-moved import imports when the page still holds what its recorded disk blob imports (sync-screen.ts driftBaselineContent).
  const bothDrift = imports.filter(entry => entry.result.cls === 'drift' && entry.result.side === 'both' && entry.pageId !== null);
  const baselineRecords = await readSyncImportProvenances(engine, level.sourceId, level.incarnation, bothDrift.map(entry => entry.pageId!));
  // #7338: a page with no import record (imported by an older gbrain) has its file at the incarnation's baseline commit as its baseline.
  const driftBaseline = (entry: ShadowPath) => entry.pageId === null ? undefined : entry.result.side === 'both' ? baselineRecords.get(entry.pageId)?.disk_blob_oid ?? undefined
    : entry.result.side === 'unknown' ? entry.state.baseline ?? undefined : undefined;
  // #7199 / GST-3328: a side-`unknown` screen also compares the page with the file's last few committed versions before the
  // baseline (or before HEAD when the last synced commit does not resolve): a page one commit or more behind its file, or held
  // by a screen that compared the baseline alone, imports when it holds one of them.
  // GST-2843: those versions are read per batch, just before the batch drains (readDriftHistories), so a pass over tens of
  // thousands of such holds commits each batch's holds before it reads the next batch's history.
  const historyOwed = new Map<PassEntry, ShadowPath>();
  // GST-2843 / GST-2869: why the pass re-checks a held path, stamped on the hold it writes (passBanked reads it).
  const recheckOf = (entry: ShadowPath) => ({ ...(entry.state.hold?.moved ? { basisMoved: true as const } : {}), ...(entry.state.hold?.retryOnly ? { retryOnly: true as const } : {}) });
  const entries: PassEntry[] = [], collisions: SyncSlugCollision[] = [], skipped: ShadowPath[] = [], identity: Array<PassIdentityHoldItem & { origin: ShadowPath | null }> = [];
  const renamed = new Set<string>();
  /** #13241: files that go onto a live page; the page of the deleted file each was renamed from, if any, joins that page. */
  const ontoLive: Array<{ winner: ShadowPath; slug: string; pageId: number }> = [];
  let renames: Promise<{ map: Map<string, { from: string; identityHead?: string }> | null; reservedDest: Map<string, string> }> | null = null;
  const downgrades: DowngradedRename[] = [];
  const importByPath = new Map(imports.map(entry => [entry.path, entry]));
  const gitRenames = () => renames ??= (async () => {
    const reservedDest = new Map<string, string>();
    if (!deleteEntries.size && !level.heldRenames.length) return { map: null, reservedDest };
    const result = await readPassGitRenames(engine, level);
    downgrades.push(...result.downgrades);
    if (result.map) {
      for (const [destPath, pair] of result.map) {
        const destEntry = importByPath.get(destPath);
        if (deleteEntries.has(pair.from) && destEntry && !destEntry.state.page?.live) reservedDest.set(pair.from, destPath);
      }
    }
    return { map: result.map, reservedDest };
  })();
  // #5988: a held rename destination still owes its page the move: re-bound while the origin page is unchanged, else held rename_held.
  const matchHeldRename = async (entry: ShadowPath): Promise<{ renameFrom?: SyncRename; renameHeld?: SyncRename } | null> => {
    if (!level.heldRenames.length) return null;
    const heldAt = (path: string | undefined) => path === undefined ? undefined : level.heldRenames.find(row => row.path === path)?.rename;
    const held = heldAt(entry.path) ?? heldAt((await gitRenames()).map?.get(entry.path)?.from);
    const origin = held ? (await engine.executeRaw<{ source_path: string | null; revision: string; deleted: boolean; fm_id: string | null }>(
      "SELECT source_path, knowledge_revision::text AS revision, deleted_at IS NOT NULL AS deleted, frontmatter->>'id' AS fm_id FROM pages WHERE source_id=$1 AND id=$2", [level.sourceId, held.pageId]))[0] : undefined;
    if (held && origin && !origin.deleted && origin.source_path !== null && syncOriginPath(origin.source_path) === syncOriginPath(held.sourcePath)
      && !explicitIdVeto(incomingId(discovery, named(entry)), origin.fm_id)) {
      return origin.revision === held.revision ? { renameFrom: held } : { renameHeld: held };
    }
    return null;
  };
  const matchHeldUndone = (entry: ShadowPath) => matchHeldUndoneRename(engine, level, entry, undoneOrigins);
  /** `alone`: no other file has this text, for a file that goes onto a live page. */
  const matchLiveRename = async (entry: ShadowPath, alone?: boolean): Promise<{ gone: ShadowPath; identityHead?: string; deferred?: undefined; reserved?: undefined } | { gone?: undefined; deferred: ShadowPath; reserved: string } | null> => {
    const moved = (leavingAt.get(entry.state.level ?? '') ?? []).filter(gone => deleteEntries.has(gone.path) && !renamed.has(gone.path));
    const twins = twinsAt.get(entry.state.level) ?? 0;
    // #6729 / #13015: prefer confirmed Git renames; defer reserved exact-blob twins until after claims finish.
    const { map, reservedDest } = await gitRenames();
    const inexact = map?.get(entry.path);
    const gitMoved = inexact && deleteEntries.has(inexact.from) && !renamed.has(inexact.from) ? leaving.get(inexact.from) : undefined;
    if (gitMoved?.pageId != null) return { gone: gitMoved, ...(inexact?.identityHead ? { identityHead: inexact.identityHead } : {}) };
    if (moved.length === 1 && (alone ?? twins === 1) && moved[0]!.pageId != null) {
      const reserved = reservedDest.get(moved[0]!.path);
      if (!reserved || reserved === entry.path) return { gone: moved[0]! };
      return { deferred: moved[0]!, reserved };
    }
    return null;
  };
  const commitTombstoneRename = async (
    entry: ShadowPath,
    base: Omit<PassEntry, 'slug' | 'pageId' | 'revision'>,
    slug: string,
    tombstoneId: number,
    revision: string | null,
    gone: ShadowPath,
    identityHead?: string,
  ): Promise<void> => {
    const renameFrom: SyncRename = { sourcePath: entryPaths(level, gone.path).sourcePath, slug: gone.slug!, pageId: gone.pageId!, revision: gone.revision! };
    if (await hasExactPageAccessRestriction(engine, level.sourceId, slug, purgedSlug(slug, tombstoneId))) {
      deleteEntries.delete(gone.path);
      identity.push({ entry, origin: gone, slug, reason: 'tombstone_access_rule', renameFrom });
      return;
    }
    entries.push({ ...base, slug, pageId: tombstoneId, revision, renameFrom, ...(identityHead && base.working ? { identityHead } : {}) });
    deleteEntries.delete(gone.path); renamed.add(gone.path);
  };
  const matchTombstoneRename = async (
    entry: ShadowPath,
    base: Omit<PassEntry, 'slug' | 'pageId' | 'revision'>,
    slug: string,
    tombstoneId: number,
    revision: string | null,
  ): Promise<{ status: 'matched' } | { status: 'deferred'; origin: ShadowPath; reserved: string } | { status: 'none' }> => {
    const held = await matchHeldRename(entry);
    const matched = held ? null : await matchLiveRename(entry);
    if (!held && !matched) return { status: 'none' };
    const undoneOriginId = (held?.renameFrom ?? held?.renameHeld ?? matched?.gone ?? matched?.deferred)!.pageId!;
    if (await undoesRename(engine, level, tombstoneId, undoneOriginId)) {
      const originDel = deletes.find(d => d.pageId === undoneOriginId);
      const delEntry = originDel ? deleteEntries.get(originDel.path) : undefined;
      if (delEntry) delEntry.keepWithTwin = true;
      return { status: 'none' };
    }
    if (matched?.deferred) return { status: 'deferred', origin: matched.deferred, reserved: matched.reserved };
    if (held) {
      if (await hasExactPageAccessRestriction(engine, level.sourceId, slug, purgedSlug(slug, tombstoneId))) {
        const renameFrom = held.renameFrom ?? held.renameHeld!;
        const origin = deletes.find(d => d.pageId === renameFrom.pageId) ?? null;
        if (origin) deleteEntries.delete(origin.path);
        identity.push({ entry, origin, slug, reason: 'tombstone_access_rule', renameFrom });
        return { status: 'matched' };
      }
      entries.push({ ...base, slug, pageId: tombstoneId, revision, ...held });
      return { status: 'matched' };
    }
    await commitTombstoneRename(entry, base, slug, tombstoneId, revision, matched!.gone, matched!.identityHead);
    return { status: 'matched' };
  };
  const deferredReserved: DeferredReservedTwin[] = [];
  const unmatchedPromoted: ShadowPath[] = [];
  const directSlugOwner = new Map<string, string>();
  const claims = new Map<string, ShadowPath[]>();
  for (const entry of imports) {
    if (step.due()) await step.pause();
    const paths = entryPaths(level, entry.path);
    const base = { ...paths, ...committedOnly, action: 'import' as const, working: working(entry), level: entry.state.level, ...recheckOf(entry), ...(entry.result.cls === 'drift' && entry.result.side && entry.result.side !== 'deleted' ? { drift: entry.result.side, ...(driftBaseline(entry) ? { driftBaseline: driftBaseline(entry) } : {}) } : {}) };
    if (entry.state.page) {
      if (!entry.state.page.live && entry.pageId !== null && isMarkdownTombstoneRenamePath(paths.sourcePath) && entry.slug === resolveSlugForPath(paths.sourcePath)) {
        const res = await matchTombstoneRename(entry, base, entry.slug!, entry.pageId, entry.revision);
        if (res.status === 'matched') { if (entry.slug) directSlugOwner.set(entry.slug, paths.sourcePath); continue; }
        if (res.status === 'deferred') {
          const promoted = promotedTombstones.has(entry.path) && !entry.state.page.syncDeleted;
          if (promoted) {
            deferredReserved.push({ kind: 'direct_tombstone', entry, base, sourcePath: paths.sourcePath, slug: entry.slug!, tombstoneId: entry.pageId, revision: entry.revision, promoted, origin: res.origin, reserved: res.reserved });
          } else {
            const built: PassEntry = { ...base, slug: entry.slug!, pageId: entry.pageId, revision: entry.revision };
            if (entry.slug) directSlugOwner.set(entry.slug, paths.sourcePath);
            entries.push(built);
            deferredReserved.push({ kind: 'direct_tombstone', entry, base, sourcePath: paths.sourcePath, slug: entry.slug!, tombstoneId: entry.pageId, revision: entry.revision, promoted, built, origin: res.origin, reserved: res.reserved });
          }
          continue;
        }
      }
      if (promotedTombstones.has(entry.path)) { unmatchedPromoted.push(entry); continue; }
      const undoneFrom = !entry.state.page.live ? await matchHeldUndone(entry) : undefined;
      if (undoneFrom) undoneDeleteOrigins.set(gitPathOfOrigin(undoneFrom.sourcePath), entry.path);
      const built: PassEntry = { ...base, slug: entry.slug!, pageId: entry.pageId, revision: entry.revision, ...(undoneFrom ? { undoneFrom } : {}) };
      if (entry.result.cls === 'drift' && entry.result.side === 'unknown' && entry.pageId !== null) historyOwed.set(built, entry);
      if (entry.slug) directSlugOwner.set(entry.slug, paths.sourcePath);
      if (deleteEntries.size && entry.state.page.live && entry.pageId !== null) ontoLive.push({ winner: entry, slug: entry.slug!, pageId: entry.pageId });
      entries.push(built); continue;
    }
    const slug = slugOf.get(entry.path);
    if (!slug) { skipped.push(entry); continue; }
    claims.set(slug, [...claims.get(slug) ?? [], entry]);
  }
  const processClaimSlug = async (slug: string, claimants: ShadowPath[]) => {
    if (step.due()) await step.pause();
    const holder = holders.get(slug);
    const holderPath = holder?.source_path ? gitPathOfOrigin(holder.source_path) : null;
    const kept = holder && !holder.deleted && holderPath !== null && !leaving.has(holderPath)
      ? holderPath
      : (directSlugOwner.get(slug) ?? null);
    const winner = kept === null ? claimants.find(entry => /\.mdx?$/i.test(entry.path) && entryPaths(level, entry.path).sourcePath.replace(/\.mdx?$/i, '') === slug) ?? claimants[0]! : null;
    const losers = claimants.filter(entry => entry !== winner);
    for (const loser of losers) if (promotedTombstones.has(loser.path)) unmatchedPromoted.push(loser);
    if (losers.length) collisions.push({ slug, kept: kept ?? entryPaths(level, winner!.path).sourcePath, skipped: losers.map(entry => entryPaths(level, entry.path).sourcePath) });
    if (!winner) return;
    const paths = entryPaths(level, winner.path);
    const base = { ...paths, ...committedOnly, action: 'import' as const, working: working(winner), level: winner.state.level, slug, ...recheckOf(winner), ...legacySlugs.get(winner.path) };
    if (holder?.deleted && isMarkdownTombstoneRenamePath(paths.sourcePath)) {
      const res = await matchTombstoneRename(winner, base, slug, Number(holder.id), holder.revision);
      if (res.status === 'matched') return;
      if (res.status === 'deferred') {
        deferredReserved.push({ kind: 'claimless_tombstone', entry: winner, base, slug, holder, holderPath, promoted: promotedTombstones.has(winner.path), origin: res.origin });
        return;
      }
    }
    if (promotedTombstones.has(winner.path)) {
      if (holder?.deleted && !holder.sync_deleted) identity.push({ entry: winner, origin: null, slug, reason: 'tombstone_edited', pageId: Number(holder.id), revision: holder.revision });
      else unmatchedPromoted.push(winner);
      return;
    }
    if (holder) {
      // #6729: a file whose frontmatter id differs from the page's is another document; it inherits nothing. GBRA-130 B-4: it is
      // held alone and the page keeps its slug (its origin's deletion waits with it); discovery still refuses the source.
      const incoming = holder.fm_id ? incomingId(discovery, named(winner)) : null;
      if (explicitIdVeto(incoming, holder.fm_id)) {
        identity.push({ entry: winner, origin: deletes.find(entry => entry.path === holderPath) ?? null, slug, ids: { page: holder.fm_id!, file: incoming! } });
        if (holderPath !== null) deleteEntries.delete(holderPath);
        return;
      }
      // A live page at the slug with no recorded origin (written straight to the database, or by an older gbrain) attests
      // neither side: the import is guarded as drift of unknown side, so the freeze imports it only as a proven no-op and
      // otherwise holds file_drift (as discovery's tree walk guards it, sync-prescreen.ts). A page written while the source was
      // unbound (#5254) is not guarded: its preparation refuses the file that now occupies its path (source_changed).
      const undoneFrom = holder.deleted ? await matchHeldUndone(winner) : undefined;
      if (undoneFrom) undoneDeleteOrigins.set(gitPathOfOrigin(undoneFrom.sourcePath), winner.path);
      entries.push({ ...base, pageId: Number(holder.id), revision: holder.revision,
        ...(holder.source_path !== null ? { renameFrom: { sourcePath: holder.source_path, slug, pageId: Number(holder.id), revision: holder.revision } } : {}),
        ...(undoneFrom ? { undoneFrom } : {}),
        ...(holder.source_path === null && !holder.deleted && !holder.unbound && !level.strict ? { drift: 'unknown' as const } : {}) });
      if (holderPath !== null && deleteEntries.delete(holderPath)) renamed.add(holderPath);
      if (!holder.deleted) ontoLive.push({ winner, slug, pageId: Number(holder.id) });
      return;
    }
    const held = await matchHeldRename(winner);
    if (held) { entries.push({ ...base, pageId: null, revision: null, ...held }); return; }
    const matched = await matchLiveRename(winner);
    if (matched?.gone) {
      const { gone, identityHead } = matched;
      entries.push({ ...base, pageId: null, revision: null,
        renameFrom: { sourcePath: entryPaths(level, gone.path).sourcePath, slug: gone.slug!, pageId: gone.pageId!, revision: gone.revision! },
        ...(identityHead && base.working ? { identityHead } : {}) });
      deleteEntries.delete(gone.path); renamed.add(gone.path);
      return;
    }
    const built: PassEntry = { ...base, pageId: null, revision: null };
    entries.push(built);
    if (matched?.deferred) deferredReserved.push({ kind: 'fresh', built, origin: matched.deferred });
  };
  // #13015: process independent claim slugs before slugs contended by a deferred direct tombstone so the direct
  // tombstone resolves and claims directSlugOwner before competing claimless rivals at its slug run.
  const remainingClaims = new Map(claims);
  const directCtx = { deleteEntries, renamed, entries, unmatchedPromoted, commitTombstoneRename };
  await drainReadyDeferredDirect(level, deferredReserved, remainingClaims, slugOf, directSlugOwner, holders, directCtx);
  while (remainingClaims.size) {
    const deferredDirectSlugs = new Set(deferredReserved.filter(item => item.kind === 'direct_tombstone').map(item => item.slug));
    let processed = 0;
    for (const [slug, claimants] of [...remainingClaims]) {
      if (deferredDirectSlugs.has(slug)) continue;
      remainingClaims.delete(slug);
      await processClaimSlug(slug, claimants);
      processed++;
    }
    const drained = await drainReadyDeferredDirect(level, deferredReserved, remainingClaims, slugOf, directSlugOwner, holders, directCtx);
    if (processed === 0 && !drained) {
      for (const [slug, claimants] of [...remainingClaims]) {
        remainingClaims.delete(slug);
        await processClaimSlug(slug, claimants);
      }
    }
  }
  if (deferredReserved.length) {
    await resolveDeferredReservedTwins(level, deferredReserved, { discovery, named, deletes, deleteEntries, renamed, entries, unmatchedPromoted, identity, commitTombstoneRename });
  }
  // #13358: a page whose last write moved passed the delete caps as a move, so when nothing here took it, it is not deleted. The next
  // round reads it without that move: held, or a deletion the caps count.
  for (const gone of deletes) if (gone.state.movedTo) deleteEntries.delete(gone.path);
  // #13241: a file renamed onto the name of a live page takes along what hangs on its old page. Decided last: a page the old one becomes itself goes first.
  // The old page leaves after the file is imported, and takes nothing along when it was not (sync-prepare.ts). An old page whose text is now in the
  // file of a live page keeps its records past the cleanup when it cannot join that page, and the sync says so. A page that had this file before (matched) is a plain copy.
  const ontoLiveFiles = new Set(ontoLive.map(({ winner }) => winner)), textAt = new Map<string, number>(), textOnLive: ShadowPath[] = [];
  if (deleteEntries.size) for (const entry of level.paths) {
    if (step.due()) await step.pause();
    const text = entry.state.level;
    if (!text || !leavingAt.has(text)) continue;
    textAt.set(text, (textAt.get(text) ?? 0) + 1);
    if (ontoLiveFiles.has(entry) || entry.state.page?.live && entry.result.cls !== 'matched') textOnLive.push(entry);
  }
  const stays = (gone: ShadowPath, winner: ShadowPath, reason: DowngradedRename['reason']) => {
    renamed.add(gone.path);
    deleteEntries.get(gone.path)!.keepWithTwin = true;
    downgrades.push({ from: entryPaths(level, gone.path).sourcePath, to: entryPaths(level, winner.path).sourcePath, similarity: 100, reason });
  };
  for (const { winner, slug, pageId } of ontoLive) {
    const gone = (await matchLiveRename(winner, textAt.get(winner.state.level ?? '') === 1))?.gone;
    if (!gone) continue;
    if (!await sameReaders(engine, gone.pageId!, pageId)) { stays(gone, winner, 'access_differs'); continue; }
    renamed.add(gone.path);
    deleteEntries.get(gone.path)!.movedTo = { slug, pageId, sourcePath: entryPaths(level, winner.path).sourcePath, blobOid: winner.state.level! };
  }
  for (const winner of textOnLive) for (const gone of leavingAt.get(winner.state.level!)!) {
    if (deleteEntries.has(gone.path) && !renamed.has(gone.path)) stays(gone, winner, ontoLiveFiles.has(winner) || textAt.get(winner.state.level!)! > 1 ? 'several_files' : 'target_not_imported');
  }
  // The rename undone: the page that took the records leaves, and in an earlier round of this sync the page they came from got this file back. They go home.
  const homeOf = new Map([...undoneDeleteOrigins].filter(([path]) => deleteEntries.has(path)));
  if (homeOf.size) {
    const at = new Map<string, ShadowPath>(), homes = new Set(homeOf.values());
    for (const entry of level.paths) if (homes.has(entry.path)) at.set(entry.path, entry);
    for (const [path, back] of homeOf) {
      const entry = deleteEntries.get(path)!, page = at.get(back);
      if (entry.movedTo || entry.pageId == null || !page?.slug || page.pageId === null || !page.state.level || !await tookRecordsOf(engine, entry.pageId, page.pageId)) continue;
      delete entry.keepWithTwin;
      entry.movedTo = { slug: page.slug, pageId: page.pageId, sourcePath: entryPaths(level, page.path).sourcePath, blobOid: page.state.level };
    }
  }
  const leaves = [...deleteEntries.values()];
  const batch = [...leaves.filter(entry => !entry.movedTo), ...entries.sort((a, b) => a.path.localeCompare(b.path)), ...leaves.filter(entry => entry.movedTo)];
  // The drain freezes the batch's first entry (and reads its blob window) right after: it starts on a turn of its own too.
  await step.pause();
  return { entries: batch, collisions, skipped, unmatchedPromoted, downgrades, identity, historyOwed };
}

/**
 * Waits (bounded) until no open request or Git effect of the worktree names one of the in-flight pages or origins, and
 * returns what the requests open at its start committed meanwhile: an earlier drain's work this pass reports as its own.
 */
async function awaitInFlight(engine: BrainEngine, level: ShadowLevel, inFlight: ShadowPath[], budgetMs: number, assertActive: () => void,
  /** Earlier passes' open requests (sync-pass-carried.ts): counted here when they commit, even after the open read below. */
  carried: readonly string[] = []): Promise<{ added: number; modified: number; deleted: number; renamed: number; committed: string[] }> {
  const pageIds = [...new Set(inFlight.flatMap(entry => [...(entry.pageId === null ? [] : [entry.pageId]), ...(entry.inFlightPageId == null ? [] : [entry.inFlightPageId])]))];
  const origins = inFlight.map(entry => entryPaths(level, entry.path).sourcePath);
  const names = `r.page_id=ANY($2::int[]) OR (r.intent->'renameFrom'->>'pageId')::int=ANY($2::int[]) OR r.intent->>'sourcePath'=ANY($3::text[]) OR r.intent->>'path'=ANY($3::text[]) OR r.intent->'renameFrom'->>'sourcePath'=ANY($3::text[])`;
  const opened = [...new Set([...(await engine.executeRaw<{ id: string }>(`SELECT r.id FROM persistence_requests r WHERE r.source_id=$1 AND r.state IN ('queued','running','recovering') AND (${names})`,
    [level.sourceId, pageIds, origins])).map(row => String(row.id)), ...carried])];
  const until = Date.now() + budgetMs;
  while (Date.now() < until) {
    // The open work readOpenWork marked: an open request, or a pending Git effect named by its request or its relative_path
    // (a put_page that created its page records no page_id or origin on the request).
    const [open] = await engine.executeRaw(`SELECT 1 FROM persistence_requests r WHERE r.source_id=$1 AND (r.state IN ('queued','running','recovering') AND (${names})
        OR EXISTS (SELECT 1 FROM persistence_effects e WHERE e.request_id=r.id AND e.kind='git' AND e.state IN ('queued','running')
          AND (${names} OR e.data->>'relative_path'=ANY($3::text[])))) LIMIT 1`, [level.sourceId, pageIds, origins]);
    assertActive();
    if (!open) break;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  const credited = { added: 0, modified: 0, deleted: 0, renamed: 0, committed: [] as string[] };
  if (!opened.length) return credited;
  const created = new Set(inFlight.filter(entry => entry.pageId === null).map(entry => entryPaths(level, entry.path).sourcePath));
  const committed = await engine.executeRaw<{ id: string; slug: string; page_id: number | null; rename_page_id: number | null; kind: string | null; source_path: string | null; renamed: boolean; noop: boolean; revision: string | null }>(`SELECT id::text AS id, slug, page_id, (intent->'renameFrom'->>'pageId')::int AS rename_page_id, intent->>'kind' AS kind, intent->>'sourcePath' AS source_path,
    intent ? 'renameFrom' AS renamed, COALESCE((outcome->>'noop')::boolean, false) AS noop, outcome->>'revision' AS revision FROM persistence_requests WHERE id=ANY($1::uuid[]) AND state='committed'`, [opened]);
  credited.committed = committed.map(row => row.id);
  for (const row of committed) {
    if (row.kind === 'managed_sync_delete') credited.deleted++;
    else if (row.kind !== 'managed_sync_import') continue;
    else {
      const f6PageId = row.rename_page_id != null && (!row.source_path || isMarkdownTombstoneRenamePath(row.source_path)) ? row.rename_page_id : row.page_id ?? null;
      if (!row.noop) recordF6SyncCommitted(row.slug, { pageId: f6PageId, revision: row.revision ?? null });
      if (row.renamed) credited.renamed++;
      else if (row.source_path !== null && created.has(row.source_path)) credited.added++;
      else credited.modified++;
    }
  }
  return credited;
}

/** The oldest open request naming one of the in-flight pages or origins. */
async function openInFlightRequest(engine: BrainEngine, level: ShadowLevel, inFlight: ShadowPath[]): Promise<WriteRequest | null> {
  const pageIds = [...new Set(inFlight.flatMap(entry => [...(entry.pageId === null ? [] : [entry.pageId]), ...(entry.inFlightPageId == null ? [] : [entry.inFlightPageId])]))];
  const origins = inFlight.map(entry => entryPaths(level, entry.path).sourcePath);
  const [row] = await engine.executeRaw<{ id: string }>(`SELECT r.id FROM persistence_requests r WHERE r.source_id=$1 AND r.state IN ('queued','running','recovering')
    AND (r.page_id=ANY($2::int[]) OR (r.intent->'renameFrom'->>'pageId')::int=ANY($2::int[]) OR r.intent->>'sourcePath'=ANY($3::text[]) OR r.intent->>'path'=ANY($3::text[]) OR r.intent->'renameFrom'->>'sourcePath'=ANY($3::text[])) ORDER BY r.sequence LIMIT 1`,
  [level.sourceId, pageIds, origins]);
  return row ? getWriteRequestById(engine, row.id) : null;
}

/** Design §2.7 (b1): the incarnation's first pass writes a `legacy` marker, with its deletion proof, for each page-less path deleted before PR 4. */
async function writeLegacyMarkers(engine: BrainEngine, level: ShadowLevel): Promise<number> {
  const rows = level.paths.filter(entry => entry.legacyPageless && entry.state.level).map(entry => ({
    fingerprint: originMarkerFingerprint(level.sourceId, level.incarnation, entryPaths(level, entry.path).sourcePath),
    value: { source_id: level.sourceId, incarnation: level.incarnation, kind: 'legacy', blob_oids: [entry.state.level], deletion: entry.state.marker?.deletion ?? null, at: new Date().toISOString() } }));
  if (!rows.length) return 0;
  await engine.transaction(async tx => {
    await assertDrainLease(tx, level.sourceId);
    await tx.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys,updated_at)
      SELECT $1, row->>'fingerprint', jsonb_build_array(row->'value'), now() FROM jsonb_array_elements($2::text::jsonb) AS row ON CONFLICT (op,fingerprint) DO NOTHING`,
    [SYNC_ORIGIN_DELETED_OP, JSON.stringify(rows)]);
  });
  return rows.length;
}

/**
 * #13743: page writes whose Git backup waits for a branch (effect-git.ts `detachedHead`), or was not tried yet, would hold this pass until the user's rebase ends, or
 * it would record as synced an edit that `git rebase --abort` takes back out of the file, and the next one would import the old text.
 */
async function refuseWaitingBackups(engine: BrainEngine, sourceId: string, worktreeId: string): Promise<void> {
  const [row] = await engine.executeRaw<{ waiting: number }>(`SELECT count(*)::int AS waiting FROM persistence_effects
    WHERE worktree_id=$1::uuid AND source_id=$2 AND kind='git' AND state IN ('queued','running') AND COALESCE(error_code,'') <> ALL($3::text[])`, [worktreeId, sourceId, [...GIT_PUSH_CODES]]);
  if (row?.waiting) throw opError('git_detached_head', `The checkout of source ${sourceId} is on a detached HEAD and ${row.waiting} saved page write(s) wait for a branch, so this sync stopped before it read a file.`,
    'The pages are saved. On the brain host, finish or abort the rebase or bisect in progress, or run git switch <branch>; the waiting writes are then committed by themselves and the sync can run.');
}

/**
 * The pass's pin (design §2.2): its reads, mode, selection, options, kind and the row it opens; `ended` when the legacy
 * cursors' retirement ends the pass before it pins.
 */
async function pinPass(engine: BrainEngine, input: SyncPassInput, lease: NonNullable<ReturnType<typeof currentDrainLease>>, started: number) {
  const { opts, context, authority, assertActive } = input;
  const { sourceId, incarnation } = context;
  const remote = authority.writer.remote;
  const startedAt = new Date(started).toISOString();
  // Pin (design §2.2): the row, sync.admission, HEAD and the mode. The reads the kind needs ride the same round trip: the
  // selection's patterns, the schema pack, the tail, the retry row, the source's holds and the idle probe (which reads the
  // row's watermark and open ids itself). #6712 PR 4b: the legacy cursors' retirement runs beside them; it writes none of
  // what they read, and its outcome is still decided first.
  const pin = Promise.all([readPassRow(engine, sourceId, incarnation),
    readSyncAdmission(engine), readSwitch(engine, 'sync.include_working_tree', false), selectionPatterns(engine, opts),
    input.processingOptions.noSchemaPack ? null : loadActivePackForEngine(engine, { remote: false, sourceId }).catch(() => null),
    readSyncTail(engine, sourceId), readGitHoldRetryPaths(engine, sourceId, incarnation), readGitSourceHolds(engine, { sourceIds: [sourceId] }),
    passIdleProbe(engine, { sourceId, incarnation, worktreeId: context.binding.worktree_id, requestHwm: null, openAtStamp: null }),
    engine.executeRaw(`SELECT 1 FROM op_checkpoints WHERE op='managed-sync-failure' AND fingerprint=ANY($1::text[]) LIMIT 1`, [passFailureKeys(sourceId, incarnation)]),
    readIdleFacts(engine, sourceId, incarnation)] as const);
  pin.catch(() => undefined);
  const handover = await retireLegacyCursors(engine, { sourceId, incarnation, remote, assertActive });
  const empty = (status: SyncResult['status'], reason?: SyncResult['reason']) => emptyPassResult(context, remote, status, reason);
  if (handover.wait) return { ended: { ...empty('partial', 'writer_pending'), ...(remote ? {} : { retryWait: handover.wait }) } };
  if (handover.hostRequired) return { ended: empty('blocked_by_failures', 'reconcile_host_required') };
  const [prior, admission, configuredWorking, patterns, loadedPack, tail, retry, sourceHolds, rowProbe, failed, idleFacts] = await pin;
  assertActive();
  let headRef: string;
  try {
    headRef = syncGit(context.gitRoot, ['rev-parse', 'HEAD', '--abbrev-ref', 'HEAD']);
  } catch (error) {
    // GBRA-706: a branch with no commit yet (a fresh `init --git`) has nothing committed to sync; the pass ends up to date.
    if (unbornHead(context.gitRoot)) return { ended: empty('up_to_date') };
    throw error;
  }
  const [headLine, refLine] = headRef.split('\n');
  const head = headLine!.trim();
  const detached = refLine?.trim() === 'HEAD';
  if (detached) await refuseWaitingBackups(engine, sourceId, context.binding.worktree_id);
  // G3: a strict source's pass reads its commit alone, a detached HEAD's too (sync-pass.ts).
  const strict = context.source.config?.canonical === 'git';
  const mode: SyncSelection['mode'] = !strict && (detached || (opts.workingTree ?? configuredWorking)) ? 'working' : 'committed';
  const selection = passSelection(patterns, opts, context, mode);
  const configured = !remote && !opts.exclude?.length && !opts.includeHidden?.length && opts.srcSubpath === undefined
    && (opts.strategy === undefined || opts.strategy === ((context.source.config?.strategy as string | undefined) ?? 'markdown'))
    && (strict || detached || opts.workingTree === undefined || opts.workingTree === configuredWorking);
  // GBRA-150: `sync.metafile_pages typed` widens the level's universe, so it joins the selection fingerprint (`off` keeps
  // the fingerprint an older pass stamped): the first pass after the upgrade or a flip reads the whole level once.
  const metafilePages = await readMetafilePagesMode(engine);
  // GBRA-133: so does `sync.apply_held_deletions` when on (sync-held-deletions.ts): turning it on reads the level, and its held deletions, once.
  // `sync.level_reuse` rides the same read (sync-tree-reuse.ts); it changes how the level is read, not what it is.
  const { heldDeletions, levelReuse } = await readPassSwitches(engine, sourceId);
  // GST-2201: `sync_deleted_restore` marks the classifier that imports a file restored over its sync-made tombstone, so the first
  // pass after the upgrade reads the whole level once and brings back pages an older pass left deleted beside their file.
  // LC-1: `restored_file_hold` does the same for the classifier that holds a restored file: a stamp from before it carries no
  // `removal_pending`, so its idle check would never see a file restored after its delete settled. #13300: `undone_write_hold` does
  // it for the classifier that holds an undone write, whose stamps also record the uncommitted writes.
  const selectionFp = digest({ ...selection, ...(metafilePages === 'off' ? {} : { metafile_pages: metafilePages }), ...(heldDeletions ? { apply_held_deletions: true } : {}), ...(strict ? { canonical: 'git' } : {}),
    ...(admission === 'imports_only' ? { admission } : {}), sync_deleted_restore: 1, restored_file_hold: 1, undone_write_hold: 1 }), parserFp = parserFingerprint();
  const obligations: ManagedSyncPassValue['obligations'] = prior ? structuredClone(prior.value.obligations)
    : { baseline_commit: context.source.last_commit, mismatch: {}, not_converged_streak: 0, faults: {} };
  obligations.mismatch ??= {}; obligations.faults ??= {}; obligations.not_converged_streak ??= 0;
  const abandoned = prior && (prior.value.telemetry.outcome === 'open' || transientEnding(prior.value.telemetry))
    && !await passBanked(engine, sourceId, incarnation, prior.value.telemetry).catch(() => false) ? (obligations.abandoned_streak ?? 0) + 1 : 0;
  if (abandoned) obligations.abandoned_streak = abandoned; else delete obligations.abandoned_streak;
  if (handover.episode && !obligations.episode) obligations.episode = handover.episode;
  const passId = randomUUID();
  // #6696: a cost-gate deferral rides as noEmbed but is this run's constraint (its requests carry embedDeferred), never an opt-out an episode keeps.
  const requested = opts.embedDeferred ? { ...input.processingOptions, noEmbed: false } : input.processingOptions;
  if (opts.full && !obligations.episode?.full_id) obligations.episode = { opened_at: startedAt, full_id: passId, selection,
    inherited: { noEmbed: requested.noEmbed, noExtract: requested.noExtract, noSchemaPack: requested.noSchemaPack, from: obligations.episode?.inherited.from ?? 'flag' } };
  // A pass that admits under an opt-out opens an episode carrying it (design §6), when it admits its first batch.
  const optOutEpisode: PassEpisode | null = !obligations.episode && (requested.noEmbed || requested.noExtract || requested.noSchemaPack) ? { opened_at: startedAt, selection,
    inherited: { noEmbed: requested.noEmbed, noExtract: requested.noExtract, noSchemaPack: requested.noSchemaPack, from: 'flag' } } : null;
  const episode = obligations.episode;
  // A flagless pass keeps the open episode's opt-outs (#6712 PR 1's inherited_options contract).
  const processingOptions: SyncProcessingOptions = { noEmbed: requested.noEmbed || !!episode?.inherited.noEmbed, noExtract: requested.noExtract || !!episode?.inherited.noExtract,
    noSchemaPack: requested.noSchemaPack || !!episode?.inherited.noSchemaPack };
  const inherited = (['noEmbed', 'noExtract', 'noSchemaPack'] as const).filter(key => processingOptions[key] && !requested[key]);
  const pack = processingOptions.noSchemaPack ? null : loadedPack?.identity ?? null;

  // The kind (design §2.2), from the real converged state.
  const converged = obligations.converged;
  const probe = converged ? rowProbe : null;
  const holds = (sourceHolds[0]?.holds ?? []).filter(hold => hold.incarnation === incarnation);
  // GBRA-133: a file_drift hold whose page moved since it was held is re-screened even when Git did not move.
  const driftMoved = (await movedDriftHolds(engine, sourceId, holds)).size > 0;
  // Working mode (design §2.2): the stat cache this process kept from the round its last stamp used; a cold process has none.
  const cacheKey = passFingerprint(sourceId, incarnation);
  const kindStarted = performance.now();
  // LC-1, #13300: committed mode re-stats the paths the stamp settled on a delete's or a write's uncommitted file (sync-removal-pending.ts).
  const working = mode === 'working' && converged ? await workingIdleChange(context, recallWorkingStatCache(cacheKey))
    : { changed: mode === 'working' || removalPendingChanged(converged?.removal_pending, path => workingFileStat(context.gitRoot, path)), cache: null };
  // A configured stamp writes last_commit = converged.target: a source whose last_commit moved since (a topology re-clone
  // clears it, as an upgrade's catch-up does) has no converged state to be idle against.
  const stamped = converged && (!configured || context.source.last_commit === converged.target) ? converged : null;
  const kindOf = syncPassKind({ converged: stamped ? { target: stamped.target, parserFp: stamped.parser_fp, pack: stamped.pack, selectionFp: stamped.selection_fp,
      passesSinceFull: stamped.passes_since_full, lastFullAt: Date.parse(stamped.last_full_at) } : null,
    head, parserFp, pack, selectionFp, now: started, openEpisode: !!episode, owedTail: tail !== null, retryRow: retry.length > 0,
    notConvergedStreak: obligations.not_converged_streak, mismatchStreak: Object.keys(obligations.mismatch).length,
    requestNewer: probe?.newer === true, openAtStampFinished: !!converged && (converged.open_at_stamp === null || (probe?.stillOpen ?? 0) < converged.open_at_stamp.length),
    writebackOpen: probe?.writebackOpen === true, workingChange: working.changed, rescreenDueHold: driftMoved || holds.some(hold => holdRescreenDue(hold, retry.includes(hold.path))), full: opts.full === true, fullRound: opts.fullRound === true });
  // Design §2.6: a withheld mass delete is applied by a full round once the owner host's env valve allows it.
  const valveOpen = !remote && !!obligations.deletes_withheld && massReconcileAllowed();
  // Design §4: keep_db writes the previous pass deferred (`keep_db_pending`: its cap, or write capacity) are owed to this pass, so it is
  // not idle, unless write capacity still stops them; then the idle tick stays idle instead of re-reading the tree every tick.
  const keepDbOwed = !remote && admission === 'normal' && kindOf.kind === 'idle' && (prior?.value.telemetry.classes?.keep_db_pending?.count ?? 0) > 0
    && !(await keepDbHeadroom(engine));
  // GST-3534: a pass that stamped a commit behind HEAD owes the newer commits; the next pass reads in full, never idle, even paused.
  const kind: PassKind = obligations.stamped_behind ? 'full' : admission === 'classify_only' && kindOf.kind === 'idle' ? 'idle' : (valveOpen || keepDbOwed) && kindOf.kind === 'idle' ? 'full' : kindOf.kind;
  const value: ManagedSyncPassValue = { source_id: sourceId, incarnation, lease_token: lease.token, obligations,
    telemetry: { pass_id: passId, target: head, started_at: startedAt, ended_at: null, kind, round: 0, outcome: 'open', stop_reason: null, candidates: 0, settled: 0, remaining: 0,
      counts: {}, duration_ms: null, timings_ms: {} } };
  // The incarnation's legacy markers (§2.7 b1) are owed until a local pass wrote them, not only by its first row.
  // An earlier pass left this run unfinished, so its imports are part of the run's: the tail this pass owes covers them.
  const resumed = !!prior && !['synced', 'up_to_date'].includes(prior.value.telemetry.outcome);
  const markersOwed = () => remote ? !prior : !value.obligations.legacy_markers_at;
  return { prior, admission, tail, retry, failed, holds, idleFacts, head, mode, selection, configured, selectionFp, parserFp, obligations, passId, optOutEpisode, episode,
    processingOptions, inherited, pack, converged, cacheKey, kindStarted, working, kind, value, markersOwed, heldDeletions, levelReuse, resumed };
}

/**
 * #7355: a level read that screens a large source for minutes before its first commit is progress too. `report` tells the
 * drain's governor it is working and, every PASS_HEARTBEAT_MS, saves the open row (what a follower and `sync status` read);
 * `pending` is that save, which the pass's next save waits for so an older row never lands over a newer one.
 */
function levelBeat(opts: SyncOpts, sliceBase: { pages: number }, save: () => Promise<void>): { report: () => void; tick: (write?: () => Promise<void>) => void; readonly pending: Promise<void> | null } {
  let at = Date.now(), pending: Promise<void> | null = null;
  const tick = (write = save) => {
    if (Date.now() - at < PASS_HEARTBEAT_MS || pending) return;
    at = Date.now();
    pending = write().catch(() => undefined).finally(() => { pending = null; });
  };
  return {
    report: () => { opts.onProgress?.({ phase: 'managed_sync.level_progress', bankedFiles: sliceBase.pages }); tick(); },
    tick,
    get pending() { return pending; },
  };
}

/** A pass result that imported nothing, at the source's last commit. */
function emptyPassResult(context: ManagedSyncContext, remote: boolean, status: SyncResult['status'], reason?: SyncResult['reason']): SyncResult {
  return { status, fromCommit: remote ? null : context.source.last_commit, toCommit: remote ? '' : context.source.last_commit ?? '',
    added: 0, modified: 0, deleted: 0, renamed: 0, chunksCreated: 0, embedded: 0, pagesAffected: [], filesImported: 0, bankedFiles: 0, ...(reason ? { reason } : {}) };
}

/** Master's up_to_date for an idle tick (a complete check that found nothing): only last_sync_at, plus the pass row's count. */
async function stampIdlePass(engine: BrainEngine, input: SyncPassInput, lease: NonNullable<ReturnType<typeof currentDrainLease>>, started: number, pinned: Exclude<Awaited<ReturnType<typeof pinPass>>, { ended: SyncResult }>): Promise<SyncResult> {
  const { opts, context, authority, assertActive } = input;
  const { sourceId, incarnation } = context;
  const remote = authority.writer.remote;
  const { value, converged, episode, passId, kindStarted, failed, holds, idleFacts, tail, head, inherited } = pinned;
  const at = new Date().toISOString();
  value.obligations.converged = { ...converged!, passes_since_full: converged!.passes_since_full + 1 };
  value.obligations.stuck_since = null;
  // Design §7: an owner approval (--yes) on an idle tick still makes an unknown cost known again.
  if (opts.costApproved && value.obligations.cost?.approved_usd === null) value.obligations.cost = (await passCostDecision(engine, { sourceId, incarnation,
    scope: episode?.full_id ?? passId, priorRow: true, prior: value.obligations.cost, approved: true })).cost;
  const durationMs = Math.round(performance.now() - started), setupMs = Math.round(kindStarted - started);
  value.telemetry = { ...value.telemetry, outcome: 'up_to_date', ended_at: at, duration_ms: durationMs, timings_ms: { setup: setupMs, kind: durationMs - setupMs } };
  await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], async () => {
    assertActive();
    // One round trip: the lease check, the stamp and the row (started at the transaction's clock) are pipelined; a lost
    // lease rolls the other two back.
    await pipelined(tx, [() => assertDrainLease(tx, sourceId), () => tx.executeRaw('UPDATE sources SET last_sync_at=now() WHERE id=$1 AND incarnation=$2::uuid', [sourceId, incarnation]),
      () => writePassRow(tx, value, { pin: true, clock: true })]);
  }, principalAttribution(authority.writer.principal)));
  // A failure is recorded only under the lease this pass holds, so none recorded at pin means none to clear.
  if (failed.length) await clearPassFailures(engine, sourceId, incarnation);
  // Nor can a tail be owed since the pin read none: the lease's holder reads none after it (sync-run.ts).
  lease.tailClear = !tail;
  lease.idleClear = idleClear({ tail: !!tail, holds: holds.length, ...idleFacts });
  // silent-read-ok: an idle tick should not fail because a status-only withheld read failed
  const withheld = !remote && value.obligations.deletes_withheld ? await readDeletesWithheld(engine, sourceId, incarnation).catch(err => { rethrowCapabilityRefusal(err); return null; }) : null;
  return { ...emptyPassResult(context, remote, 'up_to_date'), toCommit: remote ? '' : head, ...(inherited.length ? { inherited_options: inherited } : {}), ...passCarriedFields(holds),
    ...(withheld ? { deletes_withheld: syncDeletesWithheld(withheld, withheld.set_hash) } : {}) };
}

/** GBRA-542: the result's `carried` (holds kept by design, by class) and `skipped` (dangling links the pass did not hold) fields. */
function passCarriedFields(holds: Parameters<typeof carriedHolds>[0], dangling: ReadonlySet<string> = new Set()): Pick<SyncResult, 'carried' | 'skipped'> {
  const carried = carriedHolds(holds);
  return { ...(carried.length ? { carried } : {}), ...(dangling.size ? { skipped: { symlink_dangling: { count: dangling.size, sample: [...dangling].slice(0, CARRIED_SAMPLE) } } } : {}) };
}

/**
 * A round's unsettled paths by what the pass does with them: deletes and imports to batch, in-flight writes to wait for,
 * settle mismatches, owed paths it cannot settle, and with `background` (how many may stay in the round) the
 * re-reads that wait for the stamp (sync-pass-reread.ts). A path settled earlier in this pass is admitted at most once more.
 */
async function triageRound(engine: BrainEngine, level: ShadowLevel, input: { S: Map<string, string>; legacyWaived: Set<string>; readmitted: Set<string>; admission: string; remote: boolean; background: number | null;
  counts: { pausedDeletes: number }; consumeRetry: (paths: Iterable<string>) => Promise<void> }) {
  const { S, legacyWaived, readmitted, admission, remote, counts } = input;
  const settledPaths: string[] = [];
  const settledKey = (path: string, levelOid: string | null) => `${path}\0${levelOid ?? ''}`;
  const deletes: ShadowPath[] = [], imports: ShadowPath[] = [], inFlight: ShadowPath[] = [], mismatch: ShadowPath[] = [], owed: ShadowPath[] = [];
  let rereads: ShadowPath[] = [];
  const heldRenameOrigins = new Set(level.heldRenames.map(held => syncOriginPath(held.rename.sourcePath)));
  const heldUndoneByOrigin = new Map<string, string>();
  for (const held of level.heldUndoneRenames) heldUndoneByOrigin.set(syncOriginPath(held.rename.sourcePath), held.path);
  const pathByPath = heldUndoneByOrigin.size ? new Map(level.paths.map(entry => [entry.path, entry])) : null;
  const step = loopYield();
  for (const entry of level.paths) {
    if (step.due()) await step.pause();
    const r = entry.result;
    if (r.settled) { settledPaths.push(entryPaths(level, entry.path).path); continue; }
    if (r.inFlight) { inFlight.push(entry); continue; }
    if (S.has(settledKey(entry.path, entry.state.level))) {
      const tag = S.get(settledKey(entry.path, entry.state.level))!;
      // A hold this pass wrote or re-screened at L, a slug collision it skipped, or the origin deletion an identity/rename hold or paused admission keeps
      // (GBRA-130 B-4, #13015) is that path's fate here, even when its code re-screens every pass or the skipped twin still classifies as an import.
      if (entry.state.hold?.atLevel || ['collision', 'identity_origin', 'identity_hold', 'rename_held'].includes(tag)
        || (tag === 'paused_deletes' && admission !== 'normal')
        || legacyWaived.has(settledKey(entryPaths(level, entry.path).path, entry.state.level))) {
        if (tag === 'paused_deletes' && admission !== 'normal' && r.action === 'delete') counts.pausedDeletes++;
        continue;
      }
      // Design §3.1: admitted at most once more per (path, level) in this pass, then counted as a settle mismatch.
      const again = settledKey(entry.path, entry.state.level);
      if (readmitted.has(again)) { mismatch.push(entry); continue; }
      readmitted.add(again);
    }
    const originKey = syncOriginPath(entryPaths(level, entry.path).sourcePath);
    if ((r.action === 'delete' || r.cls === 'delete_drift') && heldRenameOrigins.has(originKey)) {
      S.set(settledKey(entry.path, entry.state.level), 'rename_held'); continue;
    }
    const undoneDestPath = (r.action === 'delete' || r.cls === 'delete_drift') ? heldUndoneByOrigin.get(originKey) : undefined;
    if (undoneDestPath !== undefined) {
      const dest = pathByPath!.get(undoneDestPath);
      const destSettled = !!dest && (dest.result.settled || (S.has(settledKey(dest.path, dest.state.level)) && dest.state.hold?.atLevel === true));
      if (destSettled) { S.set(settledKey(entry.path, entry.state.level), 'rename_held'); continue; }
      owed.push(entry); continue;
    }
    if (r.action === 'delete') {
      if (admission !== 'normal') { S.set(settledKey(entry.path, entry.state.level), 'paused_deletes'); counts.pausedDeletes++; continue; }
      deletes.push(entry);
    } else if (r.action === 'import' || r.action === 'reparse' || (!remote && (r.cls === 'drift' || r.cls === 'dirty'))) (input.background !== null && rereadOnly(entry) ? rereads : imports).push(entry);
    else owed.push(entry);
  }
  if (rereads.length <= (input.background ?? 0)) { for (const entry of rereads) imports.push(entry); rereads = []; }
  const deferred = deletes.length && inFlight.length ? await deferInFlightRenameDeletes(engine, level, deletes, inFlight) : null;
  await input.consumeRetry(settledPaths);
  return { deletes: deferred?.size ? deletes.filter(entry => !deferred.has(entry.path)) : deletes, imports, inFlight, mismatch, owed, rereads };
}

/**
 * v3 §3.3: a pass that finds nothing at last_commit = T admits no checkpoint; it keeps master's up_to_date (only
 * last_sync_at), and its full round refreshes the converged watermark so the next tick can be idle.
 */
async function stampUnchangedPass(engine: BrainEngine, input: SyncPassInput, round: { value: ManagedSyncPassValue; level: ShadowLevel; head: string; kind: PassKind;
  converged: ManagedSyncPassValue['obligations']['converged']; parserFp: string; pack: string | null; selectionFp: string; passId: string; startedAt: string; started: number;
  counts: Record<string, number>; applied: ReturnType<typeof newPassApplyState>; owesLinks: boolean }): Promise<void> {
  const { context, authority, assertActive } = input;
  const { sourceId, incarnation } = context;
  const { value, level, head, kind, converged, parserFp, pack, selectionFp, passId, startedAt, started, counts, applied } = round;
  const at = new Date().toISOString();
  const trend = await readFenceTrendPrefix(engine, { worktreeId: context.binding.worktree_id, sourceId, incarnation });
  await engine.transaction(tx => withCoordinatedWrite(tx, [sourceId], async () => {
    assertActive();
    await assertDrainLease(tx, sourceId);
    await tx.executeRaw('UPDATE sources SET last_sync_at=now() WHERE id=$1 AND incarnation=$2::uuid', [sourceId, incarnation]);
    // Holds on paths that left the level go with it here too, as a stamp releases them.
    for (const path of [...level.releasableHolds, ...await settledDeletionHolds(tx, sourceId, level.deletionCandidates, { root: level.root, slugMode: level.slugMode })]) await clearGitHold(tx, { sourceId, incarnation, path, observedAt: startedAt });
    await recordPassFenceTrend(tx, { worktreeId: context.binding.worktree_id, sourceId, passId, since: converged?.request_hwm ?? null, prefix: trend });
    const watermark = await readConvergedWatermark(tx, { worktreeId: context.binding.worktree_id, sourceId, incarnation }, null, OPEN_AT_STAMP_CAP, { prior: converged?.writeback });
    value.obligations.converged = { target: head, at, ...watermark, ...(level.removalPending !== undefined ? { removal_pending: level.removalPending } : {}), parser_fp: parserFp, pack, selection_fp: selectionFp,
      last_full_at: kind === 'full' || !converged ? at : converged.last_full_at, passes_since_full: kind === 'full' || !converged ? 0 : converged.passes_since_full + 1 };
    Object.assign(value.obligations, { not_converged_streak: 0, mismatch: {}, stuck_since: null, stamped_behind: undefined });
    value.telemetry = { ...value.telemetry, outcome: 'up_to_date', ended_at: at, remaining: 0, duration_ms: Math.round(performance.now() - started), counts: { ...counts, ...passApplyCounts(applied) },
      classes: applied.classes, ...(applied.summary ? { summary: applied.summary } : {}) };
    await writePassRow(tx, value);
    if (round.owesLinks) await recordPassTail(tx, sourceId, passId, { changed: 0, extract: true, resumed: true });
  }, principalAttribution(authority.writer.principal)));
}

/**
 * Design §3.1: a path settled in this pass that does not classify settled is a settle mismatch, counted per (path, level)
 * across passes (lane B turns a streak of SETTLE_MISMATCH_STREAK into a settle_mismatch hold).
 */
function mismatchStreaks(before: ManagedSyncPassValue['obligations']['mismatch'], mismatched: ShadowPath[]): ManagedSyncPassValue['obligations']['mismatch'] {
  return Object.fromEntries(mismatched.map(entry => {
    const seen = before?.[entry.path];
    return [entry.path, { level: entry.state.level, streak: seen && seen.level === entry.state.level ? seen.streak + 1 : 1 }];
  }));
}

/** The pass of one managed, non-company source (module header). */
/** The refused request a blocked pass stopped on, when it replays unchanged under the fail policy (#6712 PR 3, L7); else null. */
async function unchangedBlockedRefusal(engine: BrainEngine, input: { sourceId: string; incarnation: string; root: string; head: string; blocked: { request_id: string; pass_id: string } }):
  Promise<{ row: WriteRequest; intent: SyncIntent } | null> {
  if ((await readSyncHoldPolicy(engine)).mode !== 'fail') return null;
  const [found] = await engine.executeRaw<{ id: string }>('SELECT id FROM persistence_requests WHERE source_id=$1 AND request_id=$2', [input.sourceId, input.blocked.request_id]);
  const row = found ? await getWriteRequestById(engine, found.id) : null;
  const intent = row?.intent as unknown as SyncIntent | null | undefined;
  if (!row || !intent || !['failed', 'conflict', 'cancelled'].includes(row.state)) return null;
  const recorded = await recordedStop(engine, passFingerprint(input.sourceId, input.incarnation), input.blocked.pass_id);
  return recorded && replaysUnchangedRefusal(row, recorded, { root: input.root, intent, target: intent.target ?? '', head: () => input.head }) ? { row, intent } : null;
}

/** Adds each present count of `add` to `counts`. */
function addCounts(counts: Record<string, number>, add: Record<string, number | undefined>): void {
  for (const [key, value] of Object.entries(add)) counts[key] = (counts[key] ?? 0) + (value ?? 0);
}

/** A round's candidates its batches will not carry, settled for the pass: identity holds (and the origin each keeps) and skipped slug collisions;
 *  a file whose name gives no slug is also named in `refusals`, so sync prints it instead of dropping it unseen. */
function settleUnbatched(level: ShadowLevel, built: Awaited<ReturnType<typeof batchEntries>>, imports: ShadowPath[], S: Map<string, string>, counts: { collisions: number },
  unmatchedPromoted: Set<string>, refusals: Map<string, SyncFileRefusal>): string[] {
  const settledKey = (path: string, levelOid: string | null) => `${path}\0${levelOid ?? ''}`;
  const handled: string[] = [];
  for (const entry of built.skipped) { const path = entryPaths(level, entry.path).sourcePath; refusals.set(path, emptySlugFileRefusal(level.sourceId, path)); }
  for (const { entry, origin } of built.identity) {
    S.set(settledKey(entry.path, entry.state.level), 'identity_hold'); handled.push(entryPaths(level, entry.path).path);
    if (origin) S.set(settledKey(origin.path, origin.state.level), 'identity_origin');
  }
  for (const entry of built.unmatchedPromoted) if (entry.state.page) unmatchedPromoted.add(settledKey(entry.path, entry.state.level));
  for (const entry of [...built.skipped, ...built.collisions.flatMap(c => c.skipped.map(sourcePath => imports.find(i => entryPaths(level, i.path).sourcePath === sourcePath)!))].filter(Boolean)) {
    S.set(settledKey(entry.path, entry.state.level), 'collision'); handled.push(entryPaths(level, entry.path).path); counts.collisions++;
  }
  return handled;
}

/** Earlier passes' requests that committed since they stopped are this pass's imports (sync-pass-carried.ts): counted, and their pages returned. */
async function creditCarried(engine: BrainEngine, value: ManagedSyncPassValue, counts: Record<string, number>): Promise<number> {
  if (!value.obligations.pending_requests?.length) return 0;
  const carried = await settleCarried(engine, value.obligations.pending_requests);
  addCounts(counts, carried.counts);
  if (carried.open.length) value.obligations.pending_requests = carried.open; else delete value.obligations.pending_requests;
  return carried.counts.added + carried.counts.modified + carried.counts.renamed;
}

/** Waits (to `budgetMs`) on the open work a round classified, crediting what committed as the pass's own; returns the pages it banked. */
async function creditInFlight(engine: BrainEngine, level: ShadowLevel, inFlight: ShadowPath[], input: { value: ManagedSyncPassValue; counts: Record<string, number>; budgetMs: number;
  assertActive: () => void }): Promise<number> {
  const { value, counts } = input;
  startPersistenceConsumer(engine, loadConfig() ?? { engine: engine.kind }).wake(true);
  const credited = await awaitInFlight(engine, level, inFlight, input.budgetMs, input.assertActive, value.obligations.pending_requests);
  addCounts(counts, { added: credited.added, modified: credited.modified, deleted: credited.deleted, renamed: credited.renamed });
  const carried = value.obligations.pending_requests?.filter(id => !credited.committed.includes(id));
  if (carried?.length) value.obligations.pending_requests = carried; else delete value.obligations.pending_requests;
  return credited.added + credited.modified + credited.renamed;
}

/**
 * #7149: a requested re-screen is consumed once the pass settled its path (imported, held, or settled at its level), not
 * only by the stamp: a pass that stopped before its stamp (timeout, writer_pending, not_converged) left the whole row
 * behind, so doctor kept reporting imported files as waiting and every later pass was forced to a full round. #7327: a
 * batch that stops (a deadline, a yield, a block) consumes those of the entries its cursor passed, so the next pass resumes
 * after them instead of re-screening every one again.
 */
function retryConsumer(engine: BrainEngine, sourceId: string, incarnation: string, retry: readonly string[], persist = true): ((paths: Iterable<string>) => Promise<void>) & { consumed: Set<string> } {
  const open = new Set(retry), consumed = new Set<string>();
  return Object.assign(async (paths: Iterable<string>) => {
    if (!open.size) return;
    const taken: string[] = [], seen = new Set<string>();
    for (const path of paths) if (open.has(path) && !seen.has(path)) { seen.add(path); taken.push(path); }
    if (!taken.length) return;
    if (persist) await clearGitHoldRetryPaths(engine, sourceId, incarnation, taken);
    for (const path of taken) { open.delete(path); consumed.add(path); }
  }, { consumed });
}

/** The pass stamp (design v3.2 §3.3): what its converged checkpoint publishes; closing the open episode counts what it released. */
async function passStampFor(engine: BrainEngine, input: { context: ManagedSyncContext; head: string; slugMode: Cursor['slugMode']; episode: PassEpisode | undefined; selection: SyncSelection;
  configured: boolean; mode: SyncSelection['mode']; leaseToken: string; retry: string[]; level: ShadowLevel; selectionFp: string; parserFp: string; pack: string | null; full: boolean;
  counts: { added: number; modified: number; deleted: number; renamed: number; episodeReleased: number }; extract: boolean; since: string; resumed: boolean; rescreen: boolean;
  closures: typeof passEpisodeClosure }): Promise<PassStamp> {
  const { context, episode, configured, counts } = input;
  // Design §6: an open episode closes by inclusion (a) or at the configured selection (b); chunker_version only by (b) over U_config.
  const closure = episode ? await input.closures({ gitRoot: context.gitRoot, root: context.root, head: input.head, slugMode: input.slugMode, episode, pass: input.selection, configured,
    metafilePages: await readMetafilePagesMode(engine),
    configuredSelection: passSelection(await selectionPatterns(engine, { sourceId: context.sourceId } as SyncOpts), { sourceId: context.sourceId } as SyncOpts, context, input.mode) }) : null;
  const closesEpisode = closure?.closes === true;
  if (closure?.released) counts.episodeReleased = closure.released;
  return { leaseToken: input.leaseToken, incarnation: context.incarnation, configured, stampChunker: configured && (context.source.last_commit === null || (closesEpisode && !!episode?.full_id && closure!.stampChunker)),
    closesEpisode, retryTaken: [...input.retry], releasedHolds: input.level.releasableHolds, ...(input.level.deletionCandidates.length ? { deletionCandidates: input.level.deletionCandidates } : {}), ...(input.level.removalPending !== undefined ? { removalPending: input.level.removalPending } : {}), selectionFp: input.selectionFp, parserFp: input.parserFp, pack: input.pack, full: input.full,
    changed: counts.added + counts.modified + counts.deleted + counts.renamed, extract: input.extract, since: input.since, ...(input.resumed ? { resumed: true as const } : {}), ...(input.rescreen ? { rescreen: true as const } : {}) };
}

/**
 * #6926, folded into 4b: the round's fold (sync-pass-fold.ts), when its last import may carry the stamp; null keeps the stamp
 * path. A committed-mode local round folds only when its imports were its only unsettled paths: no delete, rename,
 * collision, in-flight write, owed or mismatched path, legacy waiver or retry row, no hold at S1 and none on an import, no
 * marker or spelling on one, and a marked `I⋈P` to prove against.
 */
function passFold(level: ShadowLevel, cache: PassLevelCache, round: { imports: ShadowPath[]; entries: PassEntry[]; unsettled: number; remote: boolean; episodeFullId: string | null }): PassFold | null {
  const base = !round.remote && level.mode === 'committed' && !round.unsettled ? passFoldBase(cache) : null;
  if (!base || base.mark.holds.length || !round.imports.length || round.entries.length !== round.imports.length || round.entries.some(entry => entry.action !== 'import' || entry.renameFrom)) return null;
  if (round.imports.some(entry => entry.state.hold || entry.state.marker || entry.state.spelling)) return null;
  return { base: base.mark, pages: base.pages, maxId: base.maxId, imports: round.imports.length, newPages: round.imports.filter(entry => entry.pageId === null).length,
    newRecords: round.imports.filter(entry => entry.state.record === null).length, episodeFullId: round.episodeFullId, scope: level.scope };
}

/** After a folded stamp: the pass row's obligations as the stamp left them (converged, the closed episode and the resets). */
async function adoptStampedObligations(engine: BrainEngine, value: ManagedSyncPassValue): Promise<void> {
  const stamped = (await readPassRow(engine, value.source_id, value.incarnation))?.value.obligations;
  if (!stamped) return;
  for (const key of Object.keys(value.obligations)) if (!(key in stamped)) delete (value.obligations as Record<string, unknown>)[key];
  Object.assign(value.obligations, stamped);
}

/** Pins the pass row under the drain lease; true when a caller abort stopped the pin (a job abort or a lost lease throws, leaving no row). */
async function pinPassRow(engine: BrainEngine, value: ManagedSyncPassValue, input: SyncPassInput): Promise<boolean> {
  try {
    await engine.transaction(async tx => {
      // The lease check and the clock read share a round trip: a lost lease aborts the transaction before the row is written.
      [, value.telemetry.started_at] = await Promise.all([assertDrainLease(tx, input.context.sourceId), databaseNow(tx)]);
      await writePassRow(tx, value, { pin: true });
      // An interrupt during the pin rolls the pin back with it: no `open` row is left for a pass that never ran.
      input.assertActive();
    });
    return false;
  } catch (error) {
    assertSyncDispatchActive();
    if (input.signal?.aborted && error instanceof Error && error.name === 'AbortError') return true;
    throw error;
  }
}

/**
 * The pass's level cache: its next round at the same commit reuses the tree; it dies with the pass. With `sync.level_reuse` its
 * first round starts from the `I⋈P` of this process's last pass of the source that ended synced or resumable (sync-tree-reuse.ts; taken
 * either way, so off drops it), and a synced or resumable end keeps its own.
 */
function openPassLevelCache(sourceId: string, incarnation: string, levelReuse: boolean): PassLevelCache {
  const kept = takePassPages<NonNullable<PassLevelCache['pages']>>([sourceId, incarnation]);
  return { pages: levelReuse ? kept : undefined };
}

/** Design §7 (v3 §7): whether this batch crossed the approved envelope, which defers embeddings for the rest of the pass. */
async function envelopeCrossed(engine: BrainEngine, value: ManagedSyncPassValue, costScope: string, processingOptions: SyncProcessingOptions): Promise<boolean> {
  const envelope = value.obligations.cost;
  if (!envelope) return false;
  envelope.reserved_usd = (await readReservedUsd(engine, value.source_id, value.incarnation, costScope)).usd;
  if (processingOptions.noEmbed || envelope.approved_usd === null || envelope.reserved_usd <= 0 || envelope.reserved_usd < envelope.approved_usd) return false;
  processingOptions.noEmbed = true;
  return true;
}

/** #7243: a round's level read, then its `managed_sync.round_level` progress event, so a long round (the legacy sweep, the import walk) says where it stands first. */
async function readLevelReporting(engine: BrainEngine, levelInput: Parameters<typeof readShadowLevel>[1], round: number, onProgress: SyncOpts['onProgress']): Promise<Awaited<ReturnType<typeof readShadowLevel>>> {
  const started = performance.now();
  const level = await readShadowLevel(engine, levelInput);
  if (level) onProgress?.({ phase: 'managed_sync.round_level', round: { round, target: level.head, paths: level.paths.length, read_ms: Math.round(performance.now() - started), ...(level.confirm?.taken ? { patched: true } : {}) } });
  return level;
}

/**
 * GST-3534: a pass's last round, with HEAD moved past `at` (the newest round whose batches all drained, at its commit), first
 * reads the level at `at` again, after those batches committed. The pass may stamp `at` behind HEAD only when both reads are
 * committed-mode, that read saw no open write or pending Git effect of the source, and every path of it triages as a stamp at HEAD
 * takes it (nothing to import or delete, in flight, owed or mismatched); otherwise null, and the round reads HEAD as before.
 */
async function confirmBehind(engine: BrainEngine, levelInput: Parameters<typeof readShadowLevel>[1] & { context: ManagedSyncContext }, at: { head: string; mode: ShadowLevel['mode'] },
  triage: Pick<Parameters<typeof triageRound>[2], 'S' | 'legacyWaived' | 'readmitted' | 'admission' | 'remote' | 'background'>, round: number): Promise<{ level: ShadowLevel; seen: string; rereads: ShadowPath[] } | null> {
  const { sourceId, context } = levelInput;
  if (at.mode !== 'committed') return null;
  const seen = (await readLevelHead(context.gitRoot, sourceId)).head;
  if (seen === at.head) return null;
  const level = await readShadowLevel(engine, { ...levelInput, pass: { ...levelInput.pass!, at: at.head } });
  const left = level?.mode === 'committed' && level.head === at.head && !level.openWrites
    ? await triageRound(engine, level, { ...triage, S: new Map(triage.S), readmitted: new Set(triage.readmitted), counts: { pausedDeletes: 0 }, consumeRetry: async () => undefined }) : null;
  const { rereads = [], ...unsettled } = left ?? {};
  const settled = !!left && Object.values(unsettled).every(paths => !paths.length);
  await faultPoint('sync:confirm_behind', { sourceId, round, settled, ...(level ? { level: { statements: level.statements, confirm: level.confirm ?? null, shadow: level } } : {}) });
  return settled ? { level: level!, seen, rereads } : null;
}

export async function runSyncPass(engine: BrainEngine, input: SyncPassInput): Promise<SyncResult> {
  const { opts, context, authority, assertActive } = input;
  const { sourceId, incarnation } = context, remote = authority.writer.remote;
  const lease = currentDrainLease(sourceId);
  if (!lease) throw new Error(`The live sync pass of ${sourceId} runs only under the source's drain lease.`);
  lease.tailClear = false; lease.idleClear = false;
  // #10441: durations read the monotonic clock; a wall-clock step during the pass neither adds nor hides time.
  const started = performance.now(), startedAtMs = Date.now(), startedAt = new Date(startedAtMs).toISOString();
  const pinned = await pinPass(engine, input, lease, startedAtMs);
  if (pinned.ended) return pinned.ended;
  const { prior, admission, tail, retry, failed, holds, mode, selection, configured, selectionFp, parserFp, obligations, passId, optOutEpisode,
    processingOptions, inherited, pack, converged, cacheKey, working, kind, value, markersOwed, heldDeletions, levelReuse, resumed } = pinned;
  let { head, episode } = pinned;

  if (kind === 'idle' && working.cache) rememberWorkingStatCache(cacheKey, working.cache);
  if (kind === 'idle') return stampIdlePass(engine, input, lease, started, pinned);
  // Design §7: the cost decision at pin; an unknown or spent envelope defers embeddings for this pass (never inherited).
  const costScope = episode?.full_id ?? passId;
  const costDecision = await passCostDecision(engine, { sourceId, incarnation, scope: costScope, priorRow: !!prior, prior: obligations.cost, approved: opts.costApproved === true });
  obligations.cost = costDecision.cost;
  let costDeferred: string | null = null;
  if (costDecision.defer && !processingOptions.noEmbed) { processingOptions.noEmbed = true; costDeferred = costDecision.defer; }

  const counts = { added: 0, modified: 0, deleted: 0, renamed: 0, chunks: 0, waivedImports: 0, waivedDeletes: 0, held: 0, pausedDeletes: 0, collisions: 0, episodeReleased: 0, costDeferred: costDeferred ? 1 : 0,
    skippedContextualMode: 0, skippedCanonicalBytes: 0 };
  const collisions: SyncSlugCollision[] = [], historyBudget = { leftMs: DRIFT_HISTORY_BUDGET_MS };
  // What the batches report beside their counts, as a cursor run reported it: committed pages' size states and #5751's legacy skips.
  let sizeStates: SyncSizeStates | undefined;
  const foldReport = (sizes: SyncSizeStates | undefined) => {
    if (sizes?.total) sizeStates = { total: (sizeStates?.total ?? 0) + sizes.total, pages: [...sizeStates?.pages ?? [], ...sizes.pages].slice(0, SIZE_STATE_SAMPLE) };
  };
  const S = new Map<string, string>();
  // #5751: (path, level) keys a legacy kernel waiver passed. The waiver records no import, so the path classifies as before;
  // it is settled for this pass (never re-admitted, never a settle mismatch) and re-screened by the next one.
  const legacyWaived = new Set<string>();
  const settledKey = (path: string, level: string | null) => `${path}\0${level ?? ''}`;
  // The entries this round's batches settled before the round folds its candidates into S: a slice that stops mid-round
  // reports them (yieldSettled); a blocked stop reports S as it replays.
  let roundSettled = 0, yieldSettled = 0, inBatch = 0;
  const consumeRetry = retryConsumer(engine, sourceId, incarnation, retry, !remote);
  const sliceBase = { started: performance.now(), pages: 0, committed: (index: number) => { inBatch = index; beat.tick(() => save('open', null, false, true, true)); } };
  let batchNo = 0, waits = 0, candidatesFirst = 0;
  let lastMismatch: ShadowPath[] = [];
  let lastLevel: ShadowLevel | null = null, drained: { head: string; mode: ShadowLevel['mode'] } | null = null;
  const heads = new Set<string>(), reads = { whole: 0, patched: 0 };
  const rememberLevel = () => { if (lastLevel?.workingCache) rememberWorkingStatCache(cacheKey, lastLevel.workingCache); };
  const applied = newPassApplyState(obligations.deletes_withheld ?? null);
  const readmitted = new Set<string>();
  // #6926, folded into 4b: the head a round's last import stamped, and what the pass had done by then.
  let folded: { head: string; done: string } | null = null, batchFolded = false;
  const doneKey = () => JSON.stringify([counts, passApplyCounts(applied)]);
  const closures = passClosureMemo();
  // sync-pass-reread.ts: whether re-reads wait for the stamp (all of them once an earlier pass left some, so the last few of a
  // refused file's backlog never go back in front of new commits), which ones the newest read left, whether the pass stamped before them, and whether it is at them.
  const rereadsOwed = prior?.value.telemetry.reread?.left ? prior.value.telemetry.reread : undefined;
  const background = !remote && configured && !episode?.full_id && opts.fullRound !== true && !opts.conversionBinding ? rereadsOwed ? 0 : rereadLimits().inline : null;
  if (rereadsOwed) value.telemetry.reread = { ...rereadsOwed, done: 0 };
  let rereadsLeft: ShadowPath[] = [], rereadDone = 0, stampedFirst = false, rereading = false;
  const stampFor = (level: ShadowLevel) => passStampFor(engine, { context, head, slugMode: levelSlugMode, episode, selection, configured: configured && !(admission === 'imports_only' && (counts.pausedDeletes > 0 || applied.pausedRenames > 0)), mode, leaseToken: lease.token, retry, level, selectionFp, parserFp,
    pack, full: kind === 'full', counts, extract: !processingOptions.noExtract, since: value.telemetry.started_at, resumed, rescreen: legacyWaived.size > 0 || rereadsLeft.length > 0, closures });

  const levelCache = openPassLevelCache(sourceId, incarnation, levelReuse);
  /** GST-3534: the last round's `I⋈P` for this process's next pass, kept at a synced end and at a resumable one alike (the next pass proves it `across`). */
  const keepLevel = () => { if (levelReuse && levelCache.pages) keepPassPages([sourceId, incarnation], { ...levelCache.pages, key: levelCache.pages.acrossKey, across: true }); };
  const save = async (outcome: PassOutcome, stopReason: string | null, pin = false, fenced = true, onlyOpen = false) => {
    await beat.pending; const ended = outcome !== 'open';
    if (outcome === 'resumable') keepLevel();
    if (ended && outcome !== 'synced') {
      const open = await openPassRequests(engine, { sourceId, passId, carried: value.obligations.pending_requests ?? [] });
      if (open.length) value.obligations.pending_requests = open; else delete value.obligations.pending_requests;
    }
    value.telemetry = { ...value.telemetry, outcome, stop_reason: stopReason, settled: S.size + (yieldSettled || roundSettled + inBatch), counts: { ...counts, ...passApplyCounts(applied) },
      classes: applied.classes, ...(applied.summary ? { summary: applied.summary } : {}),
      ...(ended ? { ended_at: new Date().toISOString(), duration_ms: Math.round(performance.now() - started), step: undefined } : {}) };
    if (outcome === 'blocked' || stopReason === 'not_converged') value.obligations.stuck_since ??= new Date().toISOString();
    await engine.transaction(async tx => { if (fenced) await assertDrainLease(tx, sourceId); await writePassRow(tx, value, { pin, onlyOpen }); });
  };
  // GBRA-108: a committed legacy-sweep slice is progress the row and the drain's governor see; #7355: so is a level read still working (`levelBeat`).
  const onSwept = async () => { assertActive(); await save('open', null); opts.onProgress?.({ phase: 'managed_sync.legacy_swept', bankedFiles: sliceBase.pages }); }, beat = levelBeat(opts, sliceBase, () => save('open', null));
  const identityDowngrades: DowngradedRename[] = [];
  const fileRefusals = new Map<string, SyncFileRefusal>();
  const keptCount = () => lastLevel?.paths.filter(entry => entry.result.cls === 'kept').length ?? 0;
  const result = (status: SyncResult['status'], reason?: SyncResult['reason']): SyncResult => ({ status, fromCommit: remote ? null : context.source.last_commit, toCommit: remote ? '' : head,
    added: counts.added, modified: counts.modified, deleted: counts.deleted, renamed: counts.renamed, chunksCreated: counts.chunks, embedded: 0, pagesAffected: [],
    filesImported: sliceBase.pages, bankedFiles: sliceBase.pages, waived: { imports: counts.waivedImports, deletes: counts.waivedDeletes }, prescreened: 0,
    ...(counts.skippedContextualMode || counts.skippedCanonicalBytes ? { legacySkips: { contextualMode: counts.skippedContextualMode, canonicalBytes: counts.skippedCanonicalBytes } } : {}),
    ...(collisions.length ? { slugCollisions: collisions } : {}), ...(fileRefusals.size ? { fileRefusals: [...fileRefusals.values()] } : {}), ...(identityDowngrades.length ? { identityDowngrades } : {}), ...(inherited.length ? { inherited_options: inherited } : {}), ...(reason ? { reason } : {}),
    ...(sizeStates ? { size_states: sizeStates } : {}), ...(keptCount() ? { working_tree_kept: keptCount() } : {}), ...passCarriedFields(holds, applied.dangling.skipped), ...(applied.withheld ? { deletes_withheld: syncDeletesWithheld(applied.withheld, applied.priorWithheld) } : {}),
    pass: { pass_id: passId, kind, round: value.telemetry.round, outcome: value.telemetry.outcome, stop_reason: value.telemetry.stop_reason, candidates: candidatesFirst,
      settled: S.size + yieldSettled, remaining: value.telemetry.remaining, not_converged_streak: value.obligations.not_converged_streak, ...(value.telemetry.reread ? { reread: { done: value.telemetry.reread.done, left: value.telemetry.reread.left } } : {}) } });
  // A caller abort records the stop on the pass row (the pin it rolled back is replaced).
  if (await pinPassRow(engine, value, input)) { await save('resumable', abortStop(input.signal), true).catch(() => undefined); return result('partial', 'timeout'); }
  assertActive();
  registerPassCost(passId, { sourceId, incarnation, scope: costScope, pricePerMTok: currentEmbeddingPricePerMTok() });
  /** The batch cursor sync-run.ts drains: the discovery shape with no cursor row behind it. */
  const batchCursor = (entries: PassEntry[], stamp?: PassStamp): Cursor => ({ binding: { ...context.binding, owner_epoch: String(context.binding.owner_epoch), topology_generation: String(context.binding.topology_generation) },
    root: context.root, gitRoot: context.gitRoot, sourceId, incarnation, from: folded?.head ?? context.source.last_commit, target: head, entries, slugMode: levelSlugMode, discoveredAt: startedAt,
    runId: passId, passId, index: 0, authority, processingOptions, syncOptions: input.syncOptions, counts: { added: 0, modified: 0, deleted: 0, chunks: 0 },
    failureKey: passFingerprint(sourceId, incarnation), resumeArgs: passResumeArgs(sourceId, { value, updated_at: startedAt }), ...(episode?.full_id ? { fullEpisode: episode.full_id } : {}), ...(stamp ? { stamp } : {}) });
  let levelSlugMode: Cursor['slugMode'] = 'git-root';
  /** Drains one batch; a stop is the pass's ending, and `stop` folds that batch's counts in. */
  const drain = async (entries: PassEntry[], stamp?: PassStamp): Promise<SyncResult | null> => {
    const key = `${PASS_BATCH_KEY_PREFIX}${passId}:${batchNo++}`;
    for (const entry of entries) if (entry.pageId != null) applied.recorded.add(entry.pageId);
    const batch = batchCursor(entries, stamp);
    const drained = await input.drainBatch(key, batch, sliceBase).finally(() => { inBatch = 0; });
    if ('entries' in drained) {
      const c = drained.counts;
      batchFolded = c.folded === true;
      addCounts(counts, { added: c.added, modified: c.modified, deleted: c.deleted, renamed: c.renamed, chunks: c.chunks, waivedImports: c.waived?.imports, waivedDeletes: c.waived?.deletes,
        held: c.held, skippedContextualMode: c.skippedContextualMode, skippedCanonicalBytes: c.skippedCanonicalBytes });
      for (const index of drained.passLegacyWaived ?? []) legacyWaived.add(settledKey(entries[index]!.path, entries[index]!.level));
      sliceBase.pages += drained.index;
      roundSettled += drained.index;
      foldReport(c.sizeStates);
      const joining = entries.filter(entry => entry.movedTo && entry.pageId != null);
      const kept = joining.length ? await keptWithTwin(engine, joining.map(entry => entry.pageId!)) : new Set<number>();
      for (const entry of joining) if (kept.has(entry.pageId!)) identityDowngrades.push({ from: entry.sourcePath, to: entry.movedTo!.sourcePath, similarity: 100, reason: 'target_not_imported' });
      return null;
    }
    return await consumeRetry(entries.slice(0, drained.managedCursor?.index ?? 0).map(entry => entry.path)).then(() => drained);
  };
  /** The pass ended on its stamp; a folded one (sync-pass-fold.ts) saves the round's telemetry beside the obligations it wrote. */
  const synced = async (onFold: boolean): Promise<SyncResult> => {
    if (onFold) await save('synced', configured ? null : 'selection_scoped');
    rememberLevel();
    keepLevel();
    await clearPassFailures(engine, sourceId, incarnation);
    await finishPassApply(engine, sourceId, applied);
    return result(configured && context.source.last_commit === null ? 'first_sync' : 'synced', configured ? undefined : 'selection_scoped');
  };
  /** The pass's stamp at `level`'s commit, drained as an empty batch; GST-3534: `behind`, the HEAD it saw past that commit, rides the stamp. */
  const stampAt = async (level: ShadowLevel, behind?: string): Promise<SyncResult> => {
    const stamp = { ...await stampFor(level), ...(behind ? { behind } : {}) };
    // The tail a stamp owes covers what the pass imports after it too.
    if (rereadsLeft.length) stamp.changed += rereadsLeft.length;
    await save('open', null);
    if (behind) await faultPoint('sync:stamp_behind', { sourceId, round: value.telemetry.round });
    const stopped = await drain([], stamp);
    if (stopped) return stop(stopped);
    if (rereadsLeft.length) {
      await adoptStampedObligations(engine, value);
      folded = { head, done: doneKey() };
      stampedFirst = true;
      return await reread(level, rereadsLeft) ?? synced(true);
    }
    value.telemetry = { ...value.telemetry, outcome: 'synced', stop_reason: configured ? null : 'selection_scoped', remaining: 0 };
    return synced(false);
  };
  const foldStopped = (drained: SyncResult) => {
    addCounts(counts, { added: drained.added, modified: drained.modified, deleted: drained.deleted, renamed: drained.renamed, chunks: drained.chunksCreated, waivedImports: drained.waived?.imports,
      waivedDeletes: drained.waived?.deletes, skippedContextualMode: drained.legacySkips?.contextualMode, skippedCanonicalBytes: drained.legacySkips?.canonicalBytes });
    sliceBase.pages += drained.filesImported ?? 0;
    foldReport(drained.size_states);
  };
  const stop = async (drained: SyncResult): Promise<SyncResult> => {
    foldStopped(drained);
    // A slice that stops mid-batch (a writer yield, a deadline, an abort) settled the entries its cursor passed: they count as
    // settled and leave the round's remaining; a blocked stop reports what its replay reports.
    if (drained.status !== 'blocked_by_failures') {
      const passed = drained.managedCursor?.index ?? 0;
      yieldSettled = roundSettled + passed;
      value.telemetry.remaining = Math.max(0, value.telemetry.remaining - passed);
    }
    const outcome: PassOutcome = drained.status === 'blocked_by_failures' ? 'blocked' : 'resumable';
    const blockedOn = drained.managedWrite?.path ? drained.managedWrite.write_request.request_id : null;
    // A re-read's refusal is not replayed at the next pin: that pass takes the newer commits first and re-admits it after them.
    if (outcome === 'blocked' && !rereading && blockedOn && obligations.blocked?.request_id !== blockedOn) obligations.blocked = { request_id: blockedOn, pass_id: passId };
    await save(outcome, drained.reason === 'timeout' ? abortStop(input.signal) : drained.reason ?? (outcome === 'blocked' ? 'blocked_by_failures' : null));
    const { runId: _run, managedCursor: _cursor, ...rest } = drained;
    return { ...rest, ...result(drained.status, drained.reason) };
  };

  /**
   * Re-reads files an older parser read (sync-pass-reread.ts), a step at a time, until they are done, the time is up, HEAD moved
   * past `minMs`, or the pass is asked to stop. A refused page is the pass's ending; every other end leaves the rest to the next pass.
   */
  const reread = async (level: ShadowLevel, paths: ShadowPath[]): Promise<SyncResult | null> => {
    const entries = rereadOrder(paths, rereadsOwed?.after);
    const { step, minMs, maxMs } = rereadLimits(), begun = performance.now();
    const report = () => {
      const after = rereadDone ? entries[rereadDone - 1]!.path : rereadsOwed?.after;
      value.telemetry.reread = { done: rereadDone, left: entries.length - rereadDone, ...(after !== undefined ? { after } : {}) };
    };
    report();
    rereading = true;
    value.telemetry.remaining = 0;
    await save('open', null);
    while (rereadDone < entries.length && !input.signal?.aborted) {
      const spent = performance.now() - begun;
      if (rereadDone && (spent >= maxMs || (spent >= minMs && (await readLevelHead(context.gitRoot, sourceId)).head !== level.head))) break;
      await faultPoint('sync:reread_step', { sourceId, round: rereadDone });
      assertActive();
      const chunk = entries.slice(rereadDone, rereadDone + step);
      const batch = (await batchEntries(engine, level, [], chunk, input.signal, assertActive)).entries;
      const stopped = await drain(batch);
      if (stopped?.status === 'blocked_by_failures') { rereadDone += stopped.managedCursor?.index ?? 0; report(); return stop(stopped); }
      rereadDone += stopped ? stopped.managedCursor?.index ?? 0 : chunk.length;
      report();
      if (stopped) { foldStopped(stopped); break; }
      await consumeRetry(chunk.map(entry => entry.path));
      if (await envelopeCrossed(engine, value, costScope, processingOptions)) counts.costDeferred = 1;
      opts.onProgress?.({ phase: 'managed_sync.reread', bankedFiles: sliceBase.pages });
      await save('open', null);
    }
    return null;
  };

  try {
    // A page refusal the last pass stopped on replays, with no new request, while what decided it is unchanged (#6712 PR 3, L7).
    // Under the hold policy the next pass re-admits it instead, and its refusal settles as a hold.
    const blocked = obligations.blocked;
    delete obligations.blocked;
    const failed = blocked ? await unchangedBlockedRefusal(engine, { sourceId, incarnation, root: context.root, head, blocked }) : null;
    assertActive();
    if (failed) {
      obligations.blocked = blocked;
      const replay: Cursor = { ...batchCursor([]), runId: blocked!.pass_id, pending: { requestId: failed.row.request_id, slug: failed.row.slug, pageId: failed.row.page_id, intent: failed.intent } };
      const drained = await input.drainBatch(`${PASS_BATCH_KEY_PREFIX}${passId}:${batchNo++}`, replay, sliceBase);
      if (!('entries' in drained)) return await stop(drained);
    }
    for (let round = 1; round <= PASS_MAX_ROUNDS; round++) {
      assertActive();
      value.telemetry.round = round;
      input.onLevelRead(head);
      // The previous round's level is done with: dropped before the next one is read, so a large source holds one level, not two.
      lastLevel = null;
      await faultPoint('sync:round_start', { sourceId, round });
      // A folded writeback stamp whose Git effect moved HEAD by exactly the pass's own bytes ends the pass on that stamp.
      if (folded && mode === 'committed' && await ownWritebackCommit(engine, { gitRoot: context.gitRoot, localPath: context.binding.local_path ?? context.root, from: folded.head,
        writeIds: value.obligations.converged?.writeback ?? [] })) return synced(true);
      const levelInput = { sourceId, context, workingTree: mode === 'working',
        pass: { noSchemaPack: processingOptions.noSchemaPack, episodeFullId: episode?.full_id ?? null, retryConsumed: round > 1 ? consumeRetry.consumed : undefined, exclude: opts.exclude, includeHidden: opts.includeHidden, strategy: opts.strategy, bootstrap: markersOwed(),
          slugMode: value.obligations.slug_mode, cache: levelCache, levelReuse, passId, recorded: applied.recorded, onProgress: () => { value.telemetry.step = { name: 'level_read', at: new Date().toISOString() }; beat.report(); }, assertActive, ...(input.signal ? { signal: input.signal } : {}), ...(opts.conversionBinding ? { conversion: opts.conversionBinding } : {}) } };
      // GST-3534: HEAD moved under the pass; its last round stamps the newest drained round's commit when a read of it now settles (never in a conversion, whose binding must classify the HEAD it flips at).
      const confirmed = round === PASS_MAX_ROUNDS && drained && !remote && configured && admission !== 'classify_only' && !opts.conversionBinding
        ? await confirmBehind(engine, levelInput, drained, { S, legacyWaived, readmitted, admission, remote, background }, round) : null;
      if (confirmed) { head = value.telemetry.target = confirmed.level.head; levelSlugMode = confirmed.level.slugMode; lastLevel = confirmed.level; rereadsLeft = confirmed.rereads; return await stampAt(confirmed.level, confirmed.seen); }
      if (round === PASS_MAX_ROUNDS) drained = null; // read once: a wait on in-flight work repeats the round, not the confirm
      const level = await readLevelReporting(engine, levelInput, round, opts.onProgress).finally(() => { delete value.telemetry.step; });
      await faultPoint('sync:level_read', { sourceId, round, level: level ? { statements: level.statements, confirm: level.confirm ?? null, reused: level.reused ?? 0, shadow: level, input: levelInput } : undefined });
      assertActive();
      if (!level) throw new Error(`Source ${sourceId} became a company-brain source during its sync pass.`);
      // Each round reads the level at the current HEAD, and its batches freeze that commit (a commit landing mid-pass is
      // imported by the next round, never frozen from an older pin it is not in).
      head = value.telemetry.target = level.head;
      heads.add(head); reads[level.confirm?.taken ? 'patched' : 'whole']++; value.telemetry.levels = { heads: heads.size, ...reads };
      levelSlugMode = level.slugMode;
      lastLevel = level;
      for (const refusal of level.fileRefusals ?? []) fileRefusals.set(refusal.path, refusal);
      value.telemetry.timings_ms = level.timings_ms;
      // Design §2.7 (b1): until the incarnation's markers are written (an aborted or failed first pass wrote none), not only on its first row.
      if (markersOwed() && !remote) {
        await writeLegacyMarkers(engine, level);
        value.obligations.legacy_markers_at = new Date().toISOString();
      }
      const roundInput = { passId, observedAt: startedAt, remote, admission, configured, fullRound: kind === 'full', obligations: value.obligations, context, processingOptions, grantPrefixes: remote ? authority.writer.slugPrefixes : null, onSwept, heldDeletions, settled: S, readIdentities: (slugs: string[]) => readLegacyIdentities(engine, sourceId, slugs, input.signal ? { signal: input.signal } : undefined) };
      await applyPassRound(engine, level, roundInput, applied);
      assertActive();
      if (!remote && applied.passed !== null) value.obligations.deletes_withheld = applied.withheld?.set_hash ?? null;
      const { deletes, imports, inFlight, mismatch, owed, rereads } = await triageRound(engine, level, { S, legacyWaived, readmitted, admission, remote, background, counts, consumeRetry });
      rereadsLeft = rereads;
      if (!rereads.length) delete value.telemetry.reread;
      sliceBase.pages += await creditCarried(engine, value, counts);
      lastMismatch = mismatch;
      const candidates = deletes.length + imports.length;
      if (round === 1) candidatesFirst = candidates + inFlight.length + owed.length;
      value.telemetry.candidates = candidatesFirst;
      value.telemetry.remaining = candidates + inFlight.length + owed.length + mismatch.length;
      if (admission === 'classify_only') { await save('resumable', 'admission_paused'); return result('partial', 'admission_paused'); }
      if (!candidates && inFlight.length && waits < IN_FLIGHT_WAITS) {
        waits++; round--;
        sliceBase.pages += await creditInFlight(engine, level, inFlight, { value, counts, budgetMs: opts.drainStartedAt ? 30_000 : 5_000, assertActive });
        continue;
      }
      if (!candidates && inFlight.length) {
        await save('resumable', 'writer_pending');
        // The request an agent waits on, as the cursor's writer_pending named it.
        const waiting = remote ? null : await openInFlightRequest(engine, level, inFlight);
        return { ...result('partial', 'writer_pending'), ...(waiting?.intent ? { managedWrite: managedSyncWriteDiagnostic({ sourceId, root: context.root, processingOptions,
          syncOptions: input.syncOptions ?? null }, { slug: waiting.slug, intent: waiting.intent as unknown as SyncIntent }, waiting) } : {}) };
      }
      if (!candidates) {
        if (remote) {
          // Design §5: a remote caller stops after its one-sided work; the owner host settles and stamps the rest.
          const reconcile = remoteReconcile(level, { committed: counts.added + counts.modified + counts.deleted + counts.renamed, grantPrefixes: authority.writer.slugPrefixes });
          await save('blocked', 'reconcile_host_required');
          return { ...result('blocked_by_failures', 'reconcile_host_required'), reconcile };
        }
        if (mismatch.length || owed.length) break;
        if (round === 1 && configured && context.source.last_commit === head && !episode && !retry.length && !tail && !value.obligations.slug_mode && !rereads.length) {
          // v3 §3.3: a pass that finds nothing at last_commit = T admits no checkpoint (`stampUnchangedPass`).
          await stampUnchangedPass(engine, input, { value, level, head, kind, converged, parserFp, pack, selectionFp, passId, startedAt, started, counts, applied, owesLinks: resumed && !processingOptions.noExtract });
          rememberLevel();
          await clearPassFailures(engine, sourceId, incarnation);
          await finishPassApply(engine, sourceId, applied);
          return { ...result('up_to_date'), fromCommit: remote ? null : head };
        }
        // #6926: a round after a folded stamp that confirmed the level and did nothing more ends on that stamp.
        if (folded?.head === head && level.confirm?.taken && !applied.recorded.size && folded.done === doneKey() && !rereads.length) return synced(true);
        return await stampAt(level);
      }
      opts.onProgress?.({ phase: 'managed_sync.round_admit', round: { round, target: head, paths: level.paths.length, imports: imports.length, deletes: deletes.length, in_flight: inFlight.length } });
      const built = await batchEntries(engine, level, deletes, imports, input.signal, assertActive, applied.promotedTombstones, applied.undoneOrigins, applied.undoneDeleteOrigins).then(batch => judgeBatchDeletes(engine, level, roundInput, applied, deletes, batch)).catch(async (error: unknown) => {
        if ((error as { code?: string } | null | undefined)?.code === 'page_identity_changed') await save('blocked', 'page_identity_changed');
        throw error;
      });
      collisions.push(...built.collisions);
      if (!remote && built.identity.length) await holdPassIdentities(engine, level, { passId, observedAt: startedAt }, applied, built.identity);
      await consumeRetry(settleUnbatched(level, built, imports, S, counts, applied.unmatchedPromoted, fileRefusals));
      identityDowngrades.push(...built.downgrades.filter(pair => !identityDowngrades.some(seen => seen.from === pair.from && seen.to === pair.to)));
      if (optOutEpisode && !value.obligations.episode && built.entries.length) value.obligations.episode = episode = optOutEpisode;
      // #6694: the mode this pass publishes pages under is recorded before the first of them, so a pin changed before the stamp refuses there.
      if (level.scope && built.entries.length && !value.obligations.slug_mode) { value.obligations.slug_mode = level.slugMode; await save('open', null); }
      const fold = passFold(level, levelCache, { imports, entries: built.entries, unsettled: deletes.length + inFlight.length + owed.length + mismatch.length + rereads.length + legacyWaived.size + retry.length + counts.pausedDeletes + applied.pausedRenames,
        remote, episodeFullId: episode?.full_id ?? null });
      for (let i = 0; i < built.entries.length; i += PASS_BATCH_MAX) {
        const chunk = built.entries.slice(i, i + PASS_BATCH_MAX), last = !!fold && i + chunk.length >= built.entries.length; opts.onProgress?.({ phase: 'managed_sync.round_batch', round: { round, target: head, paths: level.paths.length, batch: i / PASS_BATCH_MAX + 1, batches: Math.ceil(built.entries.length / PASS_BATCH_MAX), base: i } });
        // A folded stamp writes the pass row with the obligations as they stand when its import is frozen.
        const stopped = await readDriftHistories(level, chunk, built.historyOwed, value, () => { assertActive(); beat.report(); }, historyBudget, counts, input.signal).then(async () => drain(chunk, last ? { ...await stampFor(level), fold: { ...fold, obligations: structuredClone(value.obligations), batch: chunk.length } } : undefined));
        if (stopped) return stop(stopped);
        await consumeRetry(chunk.map(entry => entry.path));
        value.telemetry.remaining = Math.max(0, built.entries.length - i - chunk.length) + inFlight.length + owed.length + mismatch.length;
        if (await envelopeCrossed(engine, value, costScope, processingOptions)) counts.costDeferred = 1;
        if (last && batchFolded) { await adoptStampedObligations(engine, value); folded = { head, done: doneKey() }; continue; } // the stamp wrote the pass row
        await save('open', null);
      }
      // Every candidate of the round settled: committed, waived, held, deferred to a hold, a collision, or (a rename's
      // deletion) carried by its import.
      for (const entry of [...deletes, ...imports]) if (!entry.result.withheld && !S.has(settledKey(entry.path, entry.state.level)) && !applied.unmatchedPromoted.has(settledKey(entry.path, entry.state.level))) S.set(settledKey(entry.path, entry.state.level), 'settled');
      if (!remote) await sweepLegacy(engine, level, roundInput, applied);
      roundSettled = 0;
      lastMismatch = [];
      drained = { head, mode: level.mode };
    }
    // A pass that stamps nothing still moves its re-reads.
    const refused = lastLevel && rereadsLeft.length ? await reread(lastLevel, rereadsLeft) : null;
    if (refused) return refused;
    // Not converged (design §3.1): four rounds, or a settle mismatch or a path this release cannot settle.
    // A path settled in this pass that does not classify settled is a settle mismatch: counted per (path, level) across
    // passes; lane B turns a streak of SETTLE_MISMATCH_STREAK into a settle_mismatch hold.
    value.obligations.mismatch = mismatchStreaks(value.obligations.mismatch, lastMismatch);
    value.obligations.not_converged_streak = (value.obligations.not_converged_streak ?? 0) + 1;
    await finishPassApply(engine, sourceId, applied);
    await save('resumable', 'not_converged');
    return result('partial', 'not_converged');
  } catch (error) {
    assertSyncDispatchActive();
    if (error instanceof SyncAdmissionPaused) { await save('resumable', 'admission_paused').catch(() => undefined); return result('partial', 'admission_paused'); }
    if (isConfirmedCallerAbort(error, input.signal)) {
      // A folded stamp with nothing since ended the pass: the abort stops nothing it owes.
      if (stampedFirst || folded?.done === doneKey()) return synced(true);
      await save('resumable', abortStop(input.signal!), false, true, true).catch(() => undefined); return result('partial', 'timeout');
    }
    // A Git listing that did not finish cleanly classifies nothing (design v3.2 §9): the pass stops blocked, having written nothing for that round.
    if (error instanceof SyncTreeReadIncomplete) { await save('blocked', 'reconcile_read_incomplete').catch(() => undefined); const refusal = partialCloneTreeRefusal(context.gitRoot, sourceId, head); if (refusal) throw refusal; return result('blocked_by_failures', 'reconcile_read_incomplete'); }
    const stop = resumableRowStop(error); if (stop) await save('resumable', stop, false, stop !== 'lease_lost', true).catch(() => undefined); throw error;
  } finally {
    unregisterPassCost(passId);
  }
}

/**
 * The pin's start time from the database clock: `sync.admission`'s `effective` compares it with `set_at` (the database's
 * `clock_timestamp()`), so a host clock running ahead cannot make a restriction look effective early.
 */
export { isConfirmedCallerAbort };

async function databaseNow(tx: Pick<BrainEngine, 'executeRaw'>): Promise<string> {
  const [row] = await tx.executeRaw<{ at: string | Date }>('SELECT now() AS at');
  return new Date(row!.at).toISOString();
}

/** A converged or idle pass clears what earlier stops recorded: the pass row's failure key and the incarnation's cursor key. */
async function clearPassFailures(engine: BrainEngine, sourceId: string, incarnation: string): Promise<void> {
  await Promise.all(passFailureKeys(sourceId, incarnation).map(key => clearManagedSyncFailureAfterSuccess(engine, key)));
}

export type { SyncAdmission };
