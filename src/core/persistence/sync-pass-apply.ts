/**
 * #6712 PR 4b (design v3.2 §2.3 rows 6, 9, 13, 15, 17-19; §2.5; §2.6; §2.7; §3.1; §4): what a live pass does with a classified
 * round besides admitting imports and deletes (sync-pass-run.ts). `applyPassRound` runs once per round, after the level is
 * read and before the round's candidates are partitioned, and settles in place the paths it finishes:
 *
 * - **Marker retirement** (§2.5, full rounds): a deletion marker is retired by compare-and-delete when its origin is
 *   independently absent from the pinned `T` and from disk, whatever the mode, or a live page claims the origin again. An
 *   untracked copy in committed mode keeps it, and a working-mode `L = absent` alone retires nothing.
 * - **The mass-delete valve** (§2.6): the round's deletes go through #2828's `planReconcileDeletes`. A trip writes one
 *   `sync-deletes-withheld` record (refreshed each pass) and settles those deletes `withheld`; imports and the stamp
 *   proceed and no per-page hold is written. A cleared trip deletes the record. Only `GBRAIN_ALLOW_MASS_RECONCILE=1` in the
 *   owner host's environment applies the deletes; a remote caller never does.
 * - **Holds** (rows 6, 9; §3.1 settle mismatch; #6948): a path several live pages record as their origin is an
 *   `origin_conflict` hold of that path alone, with the shared verdict (origin-twins.ts) the sync-time heal acts on;
 *   `delete_drift` is a `file_drift` hold with side `deleted`, state
 *   `file_gone`; `deleted_edited` one with state `tombstone_edited` or `purged_differs` (purged holds carry the slug the
 *   marker names); a path that settled in three consecutive passes at one level without classifying settled is a
 *   `settle_mismatch` hold (`needs_human`). Each is written at level `L` under the drain lease, so it is `held` (row 1)
 *   and the rest of the source stamps. Row 11's unsettled `dirty` and row 19's `drift` are held by the batch freeze
 *   (sync-run.ts: the publication screen's `worktree_dirty`, the `sameContentAtOrigin` no-op or `file_drift`).
 * - **Adoption** (row 13): one fenced, batched record write `{blob_oid, disk_blob_oid, revision}` per round, keeping
 *   `r.parser`; arm 1 adopts by revision alone on `fileSame` with no record revision.
 * - **The legacy sweep** (§2.7): `legacy_unverified` pages run the read-only `sameContentAtOrigin` screen (every page in
 *   the incarnation's first full round, then at most `PASS_LEGACY_SWEEP_MAX` per pass); an equal page gets a record
 *   `{blob_oid, disk_blob_oid, revision, parser: fp}` and is `matched`, so a later edit imports with no Decision.
 * - **keep_db** (rows 15, 18; §4): a clean committed keep_db path is frozen to the bytes of `T[p]` and admitted as a
 *   DB-wins reconcile of the pass (keep-db-policy.ts) under the drain lease, at most `PASS_KEEP_DB_MAX` per pass; the
 *   rest are `keep_db_pending` (settled, owned by sync, taken first next pass). An admitted path is `in_flight` until its
 *   Git effect writes, then row 11 settles it `published` and row 13 adopts it after the commit. A refused one is row 19.
 *
 * A remote caller (`remote: true`) writes nothing here: no hold, marker, record or keep_db write; only the withheld record, which keeps pages.
 */
import { literalPathspecs } from '../git-env.ts';
import { committedSymlinks, danglingLink, keepCommittedLinks } from './sync-entry-fault.ts';
import { VERSION } from '../../version.ts';
import type { BrainEngine } from '../engine.ts';
import { isCodeFilePath, resolveSlugForPath } from '../sync.ts';
import { MASS_RECONCILE_MIN_PAGES, massReconcileAllowed, pagesBeforeArrivals, planReconcileDeletes, readSyncDeleteCaps, syncDeleteTripOf } from '../sync-reconcile.ts';
import { filterYielding, loopYield } from './sync-yield.ts';
import { admitKeepDbReconcile, driftSkippedSlugs, freezeKeepDbReconcile, releaseMatchedDriftSkips } from '../repair/keep-db-policy.ts';

const KEEP_DB_CAPACITY_REFUSALS = new Set(['capacity', 'write_capacity_backpressure', 'queue_capacity', 'write_quota_exhausted', 'writer_busy', 'writer_pool_capacity']);
import type { SyncProcessingOptions } from './sync-authority.ts';
import type { SyncClassified, SyncPathState } from './sync-classify.ts';
import { readOnlySameContentScreen, type ConvergenceScreen } from './sync-convergence.ts';
import type { ManagedSyncContext } from './sync-discovery.ts';
import { sha256 } from './digest.ts';
import { probeDirtiness, readBlobs, type GitIndexEntry, type GitTreeEntry } from './sync-git-stream.ts';
import { faultPoint } from './fault-points.ts';
import { RECOVERY_VERSION } from '../markdown.ts';
import { clearGitHold, GIT_HOLD_OP, gitHoldFingerprint, readSyncImportProvenances, recordSyncImportProvenances, syncImportParserFor, writeGitHold,
  type GitHoldCode, type GitHoldMeta, type SyncImportProvenance } from './sync-holds.ts';
import { assertDrainLease, inFencedSlices } from './sync-lease.ts';
import { movedDeletes, recordedPath } from './sync-moved-deletes.ts';
import { clearDeletesWithheld, deleteSetHash, MOVED_DELETES_READ, readDeletesWithheld, readOriginDeletedMarker, retireOriginDeletedMarker, writeDeletesWithheld, type DeletesWithheld } from './sync-markers.ts';
import { isCompactMatched, type ShadowLevel, type ShadowPath } from './sync-pass.ts';
import { SETTLE_MISMATCH_STREAK, type ManagedSyncPassValue, type PassRoundSummary } from './sync-pass-row.ts';
import { leavingBlobs, syncClassAction, type SyncClassAction } from './sync-classify.ts';
import type { SyncAdmission } from './sync-admission.ts';
import type { Action } from '../agent-output.ts';
import { slugUnderBoundPrefixes } from '../ops/context.ts';
import { syncOriginPath } from './sync-origin.ts';
import { decideOriginTwins, readOriginClaimants, slugPathOccupied, type OriginConflict } from './origin-twins.ts';
import { originConflictHold } from './sync-screen.ts';
import { adoptLegacyPage, incomingId, readSyncFile, syncGitAsync, type LegacyIdentity, type SyncDiscovery, type SyncEntry, type SyncRename } from './sync-discovery.ts';
import { confirmedSyncDelta, confirmRenameIdentities, explicitIdVeto, frontmatterIdentity } from '../sync-rename-identity.ts';
import { buildDetachedWorkingTreeManifest } from '../sync-delta.ts';
import type { DowngradedRename, SyncManifest } from '../sync.ts';
import { isMarkdownTombstoneRenamePath, tombstoneAccessRuleMessage } from './sync-rename-tombstone.ts';
import { undoesRename } from './sync-undone-rename.ts';
import { applyHeldDeletions, newHeldDeletionState, type HeldDeletionState } from './sync-held-deletions.ts';

/** Legacy pages the sweep screens per pass after the incarnation's first full round (design §2.7, [estimated]). */
export const PASS_LEGACY_SWEEP_MAX = 500;
/** GBRA-108: legacy pages one sweep slice screens and records before the next is screened. */
export const LEGACY_SWEEP_SLICE = 100;
/** keep_db DB-wins writes a pass admits (design §4, [estimated]). */
export const PASS_KEEP_DB_MAX = 200;
/** The bootstrap Decision gate (design §2.7, [estimated]): file_drift Decisions per 10,000 pages. */
export const BOOTSTRAP_DECISIONS_PER_10K = 5;
const LEVEL_BLOB_MAX_BYTES = 8 * 1024 * 1024;

/** What a pass applied across its rounds (kept in memory; its counts go into the pass row's telemetry). */
export interface PassApplyState {
  markersRetired: number;
  holds: { file_gone: number; tombstone_edited: number; purged_differs: number; settle_mismatch: number; origin_conflict: number; page_identity_changed: number; uncommitted: number };
  settleMismatch: string[];
  adopted: number;
  /** #13107: the deletes the valve's first look let through; null while it waits for the batch to say which ones are moves. */
  passed: number | null;
  /**
   * #13107: the deletes a batch built at this head carried as deletions, and the new files (path and bytes) it could pair them
   * with, so a later round with no other new file does not wait for a batch to say it again.
   */
  unpaired: { head: string; paths: Set<string>; arrivals: Set<string> };
  /** #13107: the deletes the pass let through, by path. Those whose page is gone count towards a later round's caps. */
  letThrough: Map<string, { slug: string; pageId: number | null }>;
  /** `paths`: what this pass screened, so a later round of the pass never screens a page again (#7189). */
  swept: { screened: number; recorded: number; paths: Set<string> };
  /** The first full round of the incarnation swept every legacy page (the pass records it in `obligations.legacy_sweep`). */
  sweptAll: boolean;
  /** #13107: the source's file-backed pages when the pass started, before it imported anything. */
  pagesAtStart?: number;
  /** #13107: the newest page of that time; a page with a higher id came in since. */
  newestPage?: number;
  withheld: DeletesWithheld | null;
  /** `obligations.deletes_withheld` hash before this pass ran, for computing `newly_withheld`. */
  priorWithheld: string | null;
  /** Deletes the valve withheld in the newest round. */
  withheldCount: number;
  keepDb: { admitted: number; pending: number; paused: number; refused: Record<string, number> };
  /** keep_db paths admitted in this pass: never admitted twice. */
  keepDbTaken: string[];
  /** #6948: paths this pass held `origin_conflict` (GBRA-130: or `page_identity_changed`; re-screen due, so a later round reads them again): held once per pass. */
  originHeld: Set<string>;
  matchedSlugs: Set<string>;
  /** The newest round's classes and summary (design §9), after this module settled what it finished. */
  classes: Record<string, { count: number; action: SyncClassAction }>;
  summary: PassRoundSummary | null;
  /**
   * The pages whose import record the newest round wrote: here, or in its batches (an import, or a waiver of an unchanged
   * page). The next round's confirm proof attributes those records to the pass.
   */
  recorded: Set<number>;
  /** GBRA-133: the held committed deletions `sync.apply_held_deletions` screened this pass (sync-held-deletions.ts). */
  heldDeletions: HeldDeletionState;
  /** GBRA-542: dangling symlinks this pass skipped (no live page at their path), and their file_unreadable holds it released. */
  dangling: { skipped: Set<string>; released: number };
  /** #13015: user-deleted tombstone paths promoted to `import` in the current round (must never fall through to plain import). */
  promotedTombstones: Set<string>;
  /** #13015: (path\0level) keys promoted in an earlier round of this pass that batchEntries could not pair (skip re-promoting so Round 2 writes their real hold). */
  unmatchedPromoted: Set<string>;
  /** #13015: tombstone-target renames paused while sync.admission !== 'normal'. */
  pausedRenames: number;
  /** #13015: undone-rename destinations deferred in the current round (dest gitPath -> live origin SyncRename). */
  undoneOrigins: Map<string, SyncRename>;
  /** #13015: live origin gitPaths whose undone-rename destination revived or waited in this pass (preserve keepWithTwin on Round 2 delete). */
  undoneDeleteOrigins: Map<string, string>;
  /** #13015/#14041: whether the round's initial delete-valve pass deferred pending moves (keeps prior limit-trip baseline across carried batch checks). */
  waitingMoves: boolean;
}

export function newPassApplyState(priorWithheld: string | null = null): PassApplyState {
  return { markersRetired: 0, holds: { file_gone: 0, tombstone_edited: 0, purged_differs: 0, settle_mismatch: 0, origin_conflict: 0, page_identity_changed: 0, uncommitted: 0 }, settleMismatch: [], adopted: 0,
    passed: null, unpaired: { head: '', paths: new Set(), arrivals: new Set() }, letThrough: new Map(), swept: { screened: 0, recorded: 0, paths: new Set() }, sweptAll: false, withheld: null, priorWithheld, withheldCount: 0, keepDb: { admitted: 0, pending: 0, paused: 0, refused: {} }, keepDbTaken: [], originHeld: new Set(), matchedSlugs: new Set(), classes: {}, summary: null, recorded: new Set(), heldDeletions: newHeldDeletionState(), dangling: { skipped: new Set(), released: 0 }, promotedTombstones: new Set(), unmatchedPromoted: new Set(), pausedRenames: 0, undoneOrigins: new Map(), undoneDeleteOrigins: new Map(), waitingMoves: false };
}

export interface PassApplyInput {
  passId: string;
  observedAt: string;
  remote: boolean;
  admission: SyncAdmission;
  /** The pass reads the selection the source is configured with, not a narrower one from flags. */
  configured: boolean;
  /** The round reads every path (a full pass); marker retirement runs only then. */
  fullRound: boolean;
  /** The pass row's obligations as pinned (`mismatch`, `legacy_sweep`). */
  obligations: ManagedSyncPassValue['obligations'];
  context: ManagedSyncContext;
  /** Paths already settled in earlier rounds of this pass (`path\0levelOid`). */
  settled?: ReadonlyMap<string, string>;
  processingOptions: SyncProcessingOptions;
  /** A remote caller's slug-prefix grant (null: source-wide): paths outside it are left unsettled and never counted (design §5). */
  grantPrefixes?: readonly string[] | null;
  /** Test seam: the read-only same-content screen (default `readOnlySameContentScreen`). */
  screen?: ConvergenceScreen;
  /** GBRA-108: after each committed legacy-sweep slice (the pass saves its row and reports progress). */
  onSwept?: () => Promise<void>;
  /** GBRA-133: `sync.apply_held_deletions` is on for the source (read once per pass, sync-held-deletions.ts). */
  heldDeletions?: boolean;
  /** Shared batched identity lookup (matches batchEntries so legacy folded-slug adoption never diverges). */
  readIdentities?: (slugs: string[]) => Promise<LegacyIdentity[]>;
}

/** The source-relative path (`SyncEntry.path`, the hold key) and the recorded origin of a level path. */
export function passEntryPaths(level: Pick<ShadowLevel, 'scope' | 'slugMode'>, gitPath: string): { path: string; sourcePath: string } {
  const path = level.scope ? gitPath.slice(level.scope.length + 1) : gitPath;
  return { path, sourcePath: recordedPath(level, gitPath) };
}

function gitPathOfOrigin(level: Pick<ShadowLevel, 'scope' | 'slugMode'>, origin: string): string {
  return level.slugMode === 'source-root' && level.scope ? `${level.scope}/${syncOriginPath(origin)}` : syncOriginPath(origin);
}

const settleAs = (entry: ShadowPath, patch: Partial<SyncClassified>) => { entry.result = { ...entry.result, inFlight: false, ...patch }; };

/** Whether the path's level is bytes on disk; working mode reads a file the index keeps off disk from its commit. */
const levelOnDisk = (level: ShadowLevel, entry: ShadowPath) => level.mode === 'working' && (entry.state.levelSha256 !== null || entry.state.level !== entry.state.tree);

/** The hold meta that pins a hold to the path's level `L` in its own domain (sync-pass.ts `holdAtLevel`). */
function levelMeta(level: ShadowLevel, entry: ShadowPath): Partial<GitHoldMeta> {
  if (entry.state.level === null) return { deleted: true };
  if (levelOnDisk(level, entry)) return { working: true, ...(entry.state.levelSha256 ? { working_hash: entry.state.levelSha256 } : {}) };
  return { blob_oid: entry.state.level };
}

type PassGitRenamesResult = { map: Map<string, { from: string; identityHead?: string }> | null; downgrades: DowngradedRename[] };
const PASS_GIT_RENAMES = Symbol('passGitRenames');
const CLEAN_TOMBSTONE_DIRTY = new Set(['clean', 'clean_eol', 'clean_lfs', 'deleted']);

/**
 * #6729 / #13015: confirmed Git renames for a pass level, memoized per `ShadowLevel`
 * so tombstone-rename promotion (`applyPassRound`) and batch pairing (`batchEntries`)
 * never invoke `confirmedSyncDelta` or `confirmRenameIdentities` twice on one round.
 */
export function readPassGitRenames(engine: BrainEngine, level: ShadowLevel): Promise<PassGitRenamesResult> {
  const holder = level as ShadowLevel & { [PASS_GIT_RENAMES]?: Promise<PassGitRenamesResult> };
  const cached = holder[PASS_GIT_RENAMES];
  if (cached) return cached;
  const promise = (async () => {
    const confirm = { sourceId: level.sourceId, sourcePathOf: (path: string) => passEntryPaths(level, path).sourcePath };
    const manifests: SyncManifest[] = [];
    if (level.baselineCommit && level.baselineCommit !== level.head) {
      const delta = await confirmedSyncDelta(engine, level.gitRoot, level.baselineCommit, level.head, confirm);
      if (delta.status === 'ok') manifests.push(delta.manifest);
      else if (level.mode === 'committed') return { map: null, downgrades: [] };
    }
    if (level.mode === 'working') manifests.push(await confirmRenameIdentities(engine, level.gitRoot, 'HEAD', null, buildDetachedWorkingTreeManifest(level.gitRoot), confirm));
    if (!manifests.length) return { map: null, downgrades: [] };
    const downgrades = manifests.flatMap(manifest => manifest.downgradedRenames ?? []).map(pair => ({ ...pair, from: passEntryPaths(level, pair.from).sourcePath, to: passEntryPaths(level, pair.to).sourcePath }));
    const map = new Map<string, { from: string; identityHead?: string }>();
    // #14001: a file moved in a commit and again on disk comes from where the commit moved it.
    for (const { renamed } of manifests) for (const [to, pair] of renamed.map(({ from, to, identityHead }) => [to, { from: map.get(from)?.from ?? from, ...(identityHead ? { identityHead } : {}) }] as const)) map.set(to, pair);
    return { map, downgrades };
  })();
  holder[PASS_GIT_RENAMES] = promise;
  return promise;
}

type TombstoneCandidate = { entry: ShadowPath; slug: string; direct: boolean; tombstoneId: number | null };

function isEligibleTombstoneHold(entry: ShadowPath): boolean {
  const hold = entry.state.hold;
  return !hold?.atLevel || hold.rescreenDue || hold.retried || hold.deletionSide === true;
}

async function probeCommittedPathDirtiness(level: ShadowLevel, entry: ShadowPath): Promise<SyncPathState['dirty']> {
  if (level.mode !== 'committed' || level.strict || entry.state.tree === null || entry.state.dirty !== 'clean' || entry.state.diskOid !== null) {
    return entry.state.dirty;
  }
  const [treeOut, idxOut] = await Promise.all([
    syncGitAsync(level.gitRoot, ['ls-tree', '-z', level.head, '--', entry.path]).catch(() => ''),
    syncGitAsync(level.gitRoot, ['ls-files', '-s', '-z', '--', ...literalPathspecs([entry.path])]).catch(() => ''),
  ]);
  const treeMatch = /^(\d{6}) (?:blob|commit) ([0-9a-f]{40,64})\t/.exec(treeOut);
  if (!treeMatch) return (entry.state.dirty = 'unknown');
  const treeMap = new Map<string, GitTreeEntry>([[entry.path, { mode: treeMatch[1]!, oid: treeMatch[2]! }]]);
  const idxMap = new Map<string, GitIndexEntry>();
  const idxMatch = /^(\d{6}) ([0-9a-f]{40,64}) (\d)\t/.exec(idxOut);
  if (idxMatch) idxMap.set(entry.path, { mode: idxMatch[1]!, oid: idxMatch[2]!, stage: Number(idxMatch[3]!) });
  const probed = await probeDirtiness(level.root, level.gitRoot, [entry.path], treeMap, idxMap);
  const result = probed.get(entry.path);
  const dp = (result?.dp ?? 'unknown') as SyncPathState['dirty'];
  entry.state.dirty = dp;
  if (result?.rawOid) entry.state.diskOid = result.rawOid;
  return dp;
}

async function collectTombstoneRenameInputs(
  level: ShadowLevel,
  input: Pick<PassApplyInput, 'remote' | 'grantPrefixes' | 'settled'>,
  deferredOrigins: ReadonlySet<string>,
  unmatchedPromoted: ReadonlySet<string>,
): Promise<{ directCandidates: TombstoneCandidate[]; claimlessCandidates: TombstoneCandidate[]; leavingByPath: Map<string, ShadowPath>; inFlightLeaving: Set<string> }> {
  const directCandidates: TombstoneCandidate[] = [];
  const claimlessCandidates: TombstoneCandidate[] = [];
  const leavingByPath = new Map<string, ShadowPath>();
  const inFlightLeaving = new Set<string>();
  const heldRenameOrigins = new Set([...level.heldRenames, ...level.heldUndoneRenames].map(held => syncOriginPath(held.rename.sourcePath)));
  const settledKey = (path: string, levelOid: string | null) => `${path}\0${levelOid ?? ''}`;
  const step = loopYield();
  for (const entry of level.paths) {
    if (step.due()) await step.pause();
    const key = settledKey(entry.path, entry.state.level);
    const priorTag = input.settled?.get(key);
    const settledInPass = priorTag !== undefined
      && (entry.state.hold?.atLevel === true || priorTag === 'collision' || priorTag === 'identity_origin' || priorTag === 'identity_hold');
    if (entry.result.action === 'delete' && !entry.result.settled && entry.pageId != null) {
      const originPath = syncOriginPath(passEntryPaths(level, entry.path).sourcePath);
      const originTerminal = priorTag === 'identity_origin' || priorTag === 'rename_held' || entry.state.hold?.atLevel === true;
      if (!deferredOrigins.has(entry.path) && !heldRenameOrigins.has(originPath) && !originTerminal) {
        leavingByPath.set(entry.path, entry);
        if (entry.result.inFlight || entry.state.openWork) inFlightLeaving.add(entry.path);
      }
      continue;
    }
    if (unmatchedPromoted.has(key)) continue;
    if (settledInPass) {
      if (entry.state.page && !entry.state.page.live && entry.result.cls === 'deleted_edited'
        && (entry.state.hold?.atLevel === true || input.remote)) {
        settleAs(entry, { cls: 'held', settled: true, action: 'none', classAction: 'repair' });
      }
      continue;
    }
    if (entry.state.level === null || entry.ambiguousOrigin || entry.state.page?.live) continue;
    if (input.remote && input.grantPrefixes && !grantSees(level, entry, input.grantPrefixes)) continue;
    const { sourcePath } = passEntryPaths(level, entry.path);
    if (!isMarkdownTombstoneRenamePath(sourcePath)) continue;
    const slug = resolveSlugForPath(sourcePath);
    if (!slug) continue;
    if (entry.state.page) {
      if (entry.pageId == null || entry.slug !== slug) continue;
      const cls = entry.result.cls;
      if (cls === 'deleted_edited' || cls === 'deleted_same' || cls === 'import' || cls === 'dirty' || (cls === 'held' && isEligibleTombstoneHold(entry))) {
        directCandidates.push({ entry, slug, direct: true, tombstoneId: entry.pageId });
      }
    } else if (!entry.result.settled && (entry.result.action === 'import' || entry.result.cls === 'dirty')) {
      claimlessCandidates.push({ entry, slug, direct: false, tombstoneId: null });
    }
  }
  return { directCandidates, claimlessCandidates, leavingByPath, inFlightLeaving };
}

/**
 * #13015: unified pre-valve tombstone-rename resolver covering every tombstone class
 * (`deleted_edited`, `deleted_same`, `import` [sync-deleted & strict], `dirty`, re-screenable
 * `held` [`tombstone_access_rule` on `deleted_same`], and claims-routed `.mdx -> .md` /
 * `source_path IS NULL` tombstones) BEFORE `applyDeleteValve` and `writePassHolds`.
 * Protects in-flight tombstones (`state.openWork` / `openPageIds`) without admitting
 * writes, pauses renames safely under `sync.admission !== 'normal'`, probes unprobed
 * committed-mode dirtiness before deciding local vs remote hold, and registers all
 * confirmed origins so the delete valve never strips a rename's origin.
 */
async function buildTombstoneArbitration(
  level: ShadowLevel,
  input: Pick<PassApplyInput, 'remote' | 'grantPrefixes' | 'settled'>,
  candidatePaths: ReadonlySet<string>,
  resolvedSlugs: ReadonlyMap<string, string>,
): Promise<{
  twinsAt: Map<string | null | undefined, number>;
  directImportSlugs: Set<string>;
  slugClaimants: Map<string, ShadowPath[]>;
  slugWinners: Map<string, ShadowPath>;
  losingClaimPaths: Set<string>;
  pathByPath: Map<string, ShadowPath>;
}> {
  const twinsAt = new Map<string | null | undefined, number>();
  const directImportSlugs = new Set<string>();
  const slugClaimants = new Map<string, ShadowPath[]>();
  const losingClaimPaths = new Set<string>();
  const pathByPath = new Map<string, ShadowPath>();
  const step = loopYield();
  for (const entry of level.paths) {
    if (step.due()) await step.pause();
    pathByPath.set(entry.path, entry);
    const key = `${entry.path}\0${entry.state.level ?? ''}`;
    const priorTag = input.settled?.get(key);
    const settledInPass = priorTag !== undefined
      && (entry.state.hold?.atLevel === true || priorTag === 'collision' || priorTag === 'identity_origin' || priorTag === 'identity_hold' || priorTag === 'rename_held');
    if (priorTag === 'collision' || priorTag === 'identity_hold' || priorTag === 'rename_held') losingClaimPaths.add(entry.path);
    const entersImports = !entry.result.settled && !entry.result.inFlight && !settledInPass
      && (entry.result.action === 'import' || entry.result.action === 'reparse' || (!input.remote && (entry.result.cls === 'drift' || entry.result.cls === 'dirty')));
    if ((entersImports && (!entry.state.page || !entry.state.page.live)) || candidatePaths.has(entry.path)) {
      twinsAt.set(entry.state.level, (twinsAt.get(entry.state.level) ?? 0) + 1);
    }
    if (entry.state.page?.live && entry.result.action !== 'delete' && entry.slug) {
      directImportSlugs.add(entry.slug);
      continue;
    }
    if (!entersImports || entry.state.level === null) continue;
    if (input.remote && input.grantPrefixes && !grantSees(level, entry, input.grantPrefixes)) continue;
    if (entry.state.page) {
      if (entry.slug) directImportSlugs.add(entry.slug);
      continue;
    }
    const slug = resolvedSlugs.get(entry.path) ?? resolveSlugForPath(passEntryPaths(level, entry.path).sourcePath);
    if (!slug) { losingClaimPaths.add(entry.path); continue; }
    const list = slugClaimants.get(slug);
    if (list) list.push(entry); else slugClaimants.set(slug, [entry]);
  }
  const slugWinners = new Map<string, ShadowPath>();
  for (const [slug, claimants] of slugClaimants) {
    const winner = directImportSlugs.has(slug)
      ? null
      : claimants.find(e => /\.mdx?$/i.test(e.path) && passEntryPaths(level, e.path).sourcePath.replace(/\.mdx?$/i, '') === slug) ?? claimants[0]!;
    if (winner) slugWinners.set(slug, winner);
    for (const claimant of claimants) if (claimant !== winner) losingClaimPaths.add(claimant.path);
  }
  return { twinsAt, directImportSlugs, slugClaimants, slugWinners, losingClaimPaths, pathByPath };
}

async function resolveClaimlessIdentities(
  engine: BrainEngine,
  level: ShadowLevel,
  input: Pick<PassApplyInput, 'readIdentities'>,
  discovery: SyncDiscovery,
  named: (entry: ShadowPath) => SyncEntry,
  claimlessCandidates: readonly TombstoneCandidate[],
  leavingByPath: ReadonlyMap<string, ShadowPath>,
): Promise<{ verifiedClaimless: TombstoneCandidate[]; liveHolderOrigin: Map<string, string | null>; resolvedSlugs: Map<string, string> }> {
  const verifiedClaimless: TombstoneCandidate[] = [];
  const liveHolderOrigin = new Map<string, string | null>();
  const resolvedSlugs = new Map<string, string>();
  const candidateByPath = new Map(claimlessCandidates.map(c => [c.entry.path, c]));
  const step = loopYield();
  const entriesToResolve: Array<{ entry: ShadowPath; rawSlug: string; sourcePath: string }> = [];
  for (const entry of level.paths) {
    if (step.due()) await step.pause();
    if (entry.state.page || entry.state.level === null) continue;
    const { sourcePath } = passEntryPaths(level, entry.path);
    const rawSlug = resolveSlugForPath(sourcePath);
    if (!rawSlug) continue;
    entriesToResolve.push({ entry, rawSlug, sourcePath });
  }
  if (!entriesToResolve.length) return { verifiedClaimless, liveHolderOrigin, resolvedSlugs };
  const rawSlugs = [...new Set(entriesToResolve.map(item => item.rawSlug))];
  let identities: LegacyIdentity[];
  if (input.readIdentities) {
    identities = await input.readIdentities(rawSlugs);
  } else {
    identities = [];
    for (const slug of rawSlugs) {
      if (step.due()) await step.pause();
      const snap = await engine.readPageSnapshot(slug, { sourceId: level.sourceId, includeDeleted: true });
      if (snap) {
        const rawId = (snap.page.frontmatter as Record<string, unknown> | null)?.id;
        identities.push({
          id: snap.page.id,
          slug: snap.page.slug,
          source_path: snap.page.source_path ?? null,
          deleted_at: snap.page.deleted_at ?? null,
          fm_id: typeof rawId === 'string' ? rawId : typeof rawId === 'number' || typeof rawId === 'boolean' ? String(rawId) : null,
        });
      }
    }
  }
  const bySlug = new Map(identities.map(page => [page.slug, page]));
  for (const { entry, rawSlug, sourcePath } of entriesToResolve) {
    if (step.due()) await step.pause();
    const adoptedSlug = !isCodeFilePath(sourcePath)
      ? await adoptLegacyPage(engine, discovery, identities, bySlug.get(rawSlug), rawSlug, named(entry))
      : rawSlug;
    resolvedSlugs.set(entry.path, adoptedSlug);
    const snap = bySlug.get(adoptedSlug);
    if (!snap) continue;
    if (snap.deleted_at == null) {
      const holderPath = snap.source_path ? gitPathOfOrigin(level, snap.source_path) : null;
      liveHolderOrigin.set(entry.path, holderPath && leavingByPath.has(holderPath) ? holderPath : null);
      continue;
    }
    const candidate = candidateByPath.get(entry.path);
    if (candidate) verifiedClaimless.push({ ...candidate, slug: adoptedSlug, tombstoneId: Number(snap.id) });
    else liveHolderOrigin.set(entry.path, null);
  }
  return { verifiedClaimless, liveHolderOrigin, resolvedSlugs };
}

async function resolveTombstoneRenameTargets(
  engine: BrainEngine,
  level: ShadowLevel,
  input: Pick<PassApplyInput, 'remote' | 'grantPrefixes' | 'admission' | 'settled' | 'readIdentities'>,
  deferredOrigins: ReadonlySet<string>,
  unmatchedPromoted: ReadonlySet<string>,
): Promise<{ confirmedOrigins: Set<string>; confirmedDests: Set<string>; promotedPaths: Set<string>; losingClaimPaths: Set<string>; claimlessTombstonePaths: Set<string>; liveHolderOrigin: Map<string, string | null>; pausedRenames: number; undoneOrigins: Map<string, SyncRename> }> {
  const confirmedOrigins = new Set<string>();
  const confirmedDests = new Set<string>();
  const promotedPaths = new Set<string>();
  const undoneOrigins = new Map<string, SyncRename>();
  const emptySet = new Set<string>();
  let pausedRenames = 0;
  const { directCandidates, claimlessCandidates, leavingByPath, inFlightLeaving } = await collectTombstoneRenameInputs(level, input, deferredOrigins, unmatchedPromoted);
  if (!leavingByPath.size && !level.heldRenames.length) return { confirmedOrigins, confirmedDests, promotedPaths, losingClaimPaths: emptySet, claimlessTombstonePaths: emptySet, liveHolderOrigin: new Map(), pausedRenames, undoneOrigins };
  const discovery = { root: level.root, gitRoot: level.gitRoot, target: level.head, sourceId: level.sourceId } as SyncDiscovery;
  const named = (entry: ShadowPath): SyncEntry => ({ ...passEntryPaths(level, entry.path), action: 'import', working: level.mode === 'working' && entry.state.level !== entry.state.tree });
  const { verifiedClaimless, liveHolderOrigin, resolvedSlugs } = await resolveClaimlessIdentities(engine, level, input, discovery, named, claimlessCandidates, leavingByPath);
  const claimlessTombstonePaths = new Set(verifiedClaimless.map(c => c.entry.path));
  const candidates = [...directCandidates, ...verifiedClaimless];
  const candidatePaths = new Set(candidates.map(c => c.entry.path));
  const { twinsAt, directImportSlugs, slugClaimants, slugWinners, losingClaimPaths, pathByPath } = await buildTombstoneArbitration(level, input, candidatePaths, resolvedSlugs);
  const leavingAt = new Map<string, ShadowPath[]>();
  for (const gone of leavingByPath.values()) for (const oid of new Set(leavingBlobs(gone.state))) {
    const at = leavingAt.get(oid); if (at) at.push(gone); else leavingAt.set(oid, [gone]);
  }
  const hasLiveHeldRename = async (entry: ShadowPath, tombstoneId?: number | null): Promise<boolean> => {
    if (!level.heldRenames.length) return false;
    const heldAt = (path: string | undefined) => path === undefined ? undefined : level.heldRenames.find(row => row.path === path)?.rename;
    const held = heldAt(entry.path) ?? heldAt((await readPassGitRenames(engine, level)).map?.get(entry.path)?.from);
    if (!held || held.pageId === entry.pageId) return false;
    const origin = await engine.readPageSnapshot(held.slug, { sourceId: level.sourceId, includeDeleted: true });
    if (!origin || origin.page.id !== held.pageId || origin.page.deleted_at != null || origin.page.source_path == null) return false;
    if (syncOriginPath(origin.page.source_path) !== syncOriginPath(held.sourcePath)) return false;
    const rawId = (origin.page.frontmatter as Record<string, unknown> | null)?.id;
    const fmId = typeof rawId === 'string' ? rawId : typeof rawId === 'number' || typeof rawId === 'boolean' ? String(rawId) : null;
    return !explicitIdVeto(incomingId(discovery, named(entry)), fmId) && !(tombstoneId != null && await undoesRename(engine, level, tombstoneId, held.pageId));
  };
  const undoes = async (candidate: TombstoneCandidate, originPath: string) => {
    const orig = leavingByPath.get(originPath), livePageId = orig?.pageId;
    if (candidate.tombstoneId == null || livePageId == null || !await undoesRename(engine, level, candidate.tombstoneId, livePageId)) return false;
    if (!orig || orig.slug == null || orig.revision == null) return true;
    let destDirty = candidate.entry.result.cls === 'dirty';
    if (!destDirty && level.mode === 'committed' && !level.strict) {
      const dirty = await probeCommittedPathDirtiness(level, candidate.entry);
      destDirty = dirty !== null && !CLEAN_TOMBSTONE_DIRTY.has(dirty);
    }
    if (destDirty) settleAs(candidate.entry, { cls: 'dirty', settled: false, action: 'hold', classAction: 'repair', state: undefined, side: undefined, restored: undefined });
    undoneOrigins.set(candidate.entry.path, { sourcePath: passEntryPaths(level, orig.path).sourcePath, slug: orig.slug, pageId: livePageId, revision: orig.revision });
    if (candidate.entry.result.inFlight || candidate.entry.state.openWork || orig.result.inFlight || orig.state.openWork) {
      confirmedOrigins.add(originPath);
      return true;
    }
    if (input.admission === 'normal') {
      confirmedOrigins.add(originPath);
      settleAs(orig, { settled: false, action: 'hold', classAction: 'repair' });
    }
    return true;
  };
  const claimedOrigins = new Set<string>();
  const isEligibleCandidate = (candidate: TombstoneCandidate): boolean => {
    if (candidate.direct) return true;
    if (directImportSlugs.has(candidate.slug)) return false;
    const winner = slugWinners.get(candidate.slug);
    return !winner || winner === candidate.entry;
  };
  const claimDirectSlug = (slug: string) => {
    directImportSlugs.add(slug);
    slugWinners.delete(slug);
    for (const claimant of slugClaimants.get(slug) ?? []) losingClaimPaths.add(claimant.path);
  };
  const applyMatch = async (candidate: TombstoneCandidate, originPath?: string) => {
    const { entry, direct, tombstoneId } = candidate;
    if (originPath) claimedOrigins.add(originPath);
    const originEntry = originPath ? leavingByPath.get(originPath) : undefined;
    const originRenameOpen = originEntry?.pageId != null && level.openPageIds?.has(originEntry.pageId) === true;
    const tombstoneOpen = tombstoneId != null && level.openPageIds?.has(tombstoneId) === true;
    const hasOpenWork = entry.result.inFlight || entry.state.openWork || (originPath != null && inFlightLeaving.has(originPath))
      || originRenameOpen || tombstoneOpen;
    if (hasOpenWork) {
      if (tombstoneOpen && !direct && tombstoneId != null) entry.inFlightPageId = tombstoneId;
      else if (originRenameOpen && originEntry?.pageId != null) entry.inFlightPageId = originEntry.pageId;
      settleAs(entry, { settled: false, action: 'none', inFlight: true, classAction: 'owner' });
      if (originRenameOpen && originEntry && !originEntry.result.inFlight) settleAs(originEntry, { settled: false, action: 'none', inFlight: true, classAction: 'owner' });
      if (originPath) confirmedOrigins.add(originPath);
      return;
    }
    if (input.admission !== 'normal') {
      // #13015: while sync.admission pauses deletes, settle matched rename destinations without reviving tombstones or writing holds.
      settleAs(entry, { settled: true, action: 'none', classAction: 'none' });
      if (originPath) confirmedOrigins.add(originPath);
      pausedRenames++;
      return;
    }
    const dirty = await probeCommittedPathDirtiness(level, entry);
    const isDirty = level.mode === 'committed' && !level.strict && dirty !== null && !CLEAN_TOMBSTONE_DIRTY.has(dirty);
    if (isDirty) {
      settleAs(entry, { cls: 'dirty', settled: false, action: 'hold', classAction: 'repair', state: undefined, side: undefined, restored: undefined });
      if (originPath) confirmedOrigins.add(originPath);
      if (input.remote) {
        const orig = originPath ? leavingByPath.get(originPath) : undefined;
        if (orig) settleAs(orig, { settled: false, action: 'hold', classAction: 'repair' });
      } else {
        if (direct) claimDirectSlug(candidate.slug);
        promotedPaths.add(entry.path);
      }
      return;
    }
    settleAs(entry, { cls: 'import', settled: false, action: 'import', classAction: 'owner', state: undefined, side: undefined, restored: undefined });
    if (originPath) confirmedOrigins.add(originPath);
    if (direct) claimDirectSlug(candidate.slug);
    promotedPaths.add(entry.path);
  };
  const gitMap = leavingByPath.size ? (await readPassGitRenames(engine, level)).map : null;
  const gitReservedDest = new Map<string, string>();
  if (gitMap) {
    for (const [destPath, pair] of gitMap) {
      if (!leavingByPath.has(pair.from)) continue;
      const destEntry = pathByPath.get(destPath);
      if (!destEntry || destEntry.state.level === null || losingClaimPaths.has(destPath)) continue;
      if (destEntry.state.page) {
        if (candidatePaths.has(destPath)) gitReservedDest.set(pair.from, destPath);
        continue;
      }
      if (liveHolderOrigin.has(destPath) && liveHolderOrigin.get(destPath) !== pair.from) continue;
      const canReceive = candidatePaths.has(destPath) || (
        !destEntry.result.settled && !destEntry.result.inFlight && !destEntry.ambiguousOrigin
        && destEntry.state.hold?.atLevel !== true
        && (!input.remote || !input.grantPrefixes || grantSees(level, destEntry, input.grantPrefixes))
        && (destEntry.result.action === 'import' || destEntry.result.cls === 'dirty')
      );
      if (canReceive) gitReservedDest.set(pair.from, destPath);
    }
  }
  const matchGroup = async (group: readonly TombstoneCandidate[]) => {
    const unmatched: TombstoneCandidate[] = [];
    for (const candidate of group) {
      if (!isEligibleCandidate(candidate)) continue;
      const { entry } = candidate;
      if (await hasLiveHeldRename(entry, candidate.tombstoneId)) { await applyMatch(candidate); continue; }
      if (!leavingByPath.size) continue;
      const inexact = gitMap?.get(entry.path);
      if (inexact && leavingByPath.has(inexact.from) && !claimedOrigins.has(inexact.from)) {
        if (!await undoes(candidate, inexact.from)) await applyMatch(candidate, inexact.from);
        continue;
      }
      unmatched.push(candidate);
    }
    const deferredReserved: Array<{ candidate: TombstoneCandidate; originPath: string; reserved: string }> = [];
    for (const candidate of unmatched) {
      if (!isEligibleCandidate(candidate)) continue;
      const { entry } = candidate;
      const exact = leavingAt.get(entry.state.level ?? '') ?? [];
      if (exact.length === 1 && !claimedOrigins.has(exact[0]!.path) && (twinsAt.get(entry.state.level) ?? 0) === 1) {
        const reserved = gitReservedDest.get(exact[0]!.path);
        if (!reserved || reserved === entry.path || losingClaimPaths.has(reserved)) {
          if (!await undoes(candidate, exact[0]!.path)) await applyMatch(candidate, exact[0]!.path);
        } else deferredReserved.push({ candidate, originPath: exact[0]!.path, reserved });
      }
    }
    for (let progressed = true; progressed && deferredReserved.length;) {
      progressed = false;
      for (let i = deferredReserved.length - 1; i >= 0; i--) {
        const { candidate, originPath, reserved } = deferredReserved[i]!;
        if (!isEligibleCandidate(candidate) || claimedOrigins.has(originPath)) { deferredReserved.splice(i, 1); continue; }
        if (losingClaimPaths.has(reserved)) {
          deferredReserved.splice(i, 1);
          if (!await undoes(candidate, originPath)) await applyMatch(candidate, originPath);
          progressed = true;
        }
      }
    }
  };
  await matchGroup(directCandidates);
  await matchGroup(verifiedClaimless);
  if (input.admission === 'normal') {
    for (const [originPath, destPath] of gitReservedDest) {
      if (confirmedOrigins.has(originPath) || losingClaimPaths.has(destPath)) continue;
      const destEntry = pathByPath.get(destPath);
      if (!destEntry || destEntry.state.page || claimlessTombstonePaths.has(destPath)) continue;
      if (liveHolderOrigin.has(destPath) && liveHolderOrigin.get(destPath) !== originPath) continue;
      const priorTag = input.settled?.get(`${destEntry.path}\0${destEntry.state.level ?? ''}`);
      if (priorTag === 'collision' || priorTag === 'identity_hold' || priorTag === 'rename_held' || destEntry.state.hold?.atLevel === true) continue;
      const entersImports = !destEntry.result.settled && !destEntry.result.inFlight && !destEntry.ambiguousOrigin
        && (destEntry.result.action === 'import' || (!input.remote && destEntry.result.cls === 'dirty'));
      if (!entersImports || await hasLiveHeldRename(destEntry)) continue;
      confirmedOrigins.add(originPath);
      confirmedDests.add(destPath);
    }
  }
  if (input.remote && leavingByPath.size > claimedOrigins.size) {
    const dirtyNonTombstones = level.paths.filter(entry => !entry.result.settled && entry.result.cls === 'dirty' && !candidatePaths.has(entry.path));
    if (dirtyNonTombstones.length) {
      const renames = (await readPassGitRenames(engine, level)).map;
      for (const entry of dirtyNonTombstones) {
        const from = renames?.get(entry.path)?.from;
        if (!from || claimedOrigins.has(from)) continue;
        const orig = leavingByPath.get(from);
        if (!orig) continue;
        claimedOrigins.add(from);
        confirmedOrigins.add(from);
        settleAs(orig, { settled: false, action: 'hold', classAction: 'repair' });
      }
    }
  }
  return { confirmedOrigins, confirmedDests, promotedPaths, losingClaimPaths, claimlessTombstonePaths, liveHolderOrigin, pausedRenames, undoneOrigins };
}

/**
 * #13015: leaving live `delete` paths whose rename destination is currently
 * `inFlight` (for example, an async `delete_page` Git effect still draining on
 * the destination tombstone). Neither `applyDeleteValve` nor `triageRound` may
 * delete or withhold those origins until the in-flight destination settles.
 */
export async function deferInFlightRenameDeletes(engine: BrainEngine, level: ShadowLevel, deletes: readonly ShadowPath[], inFlight: readonly ShadowPath[]): Promise<Set<string>> {
  const deferred = new Set<string>();
  const arriving = inFlight.filter(entry => entry.state.level !== null && (!entry.state.page || (!entry.state.page.live && isMarkdownTombstoneRenamePath(passEntryPaths(level, entry.path).sourcePath))));
  if (!deletes.length || !arriving.length) return deferred;
  const leavingByPath = new Map(deletes.map(entry => [entry.path, entry]));
  const leavingAt = new Map<string, ShadowPath[]>();
  for (const gone of deletes) for (const oid of new Set(leavingBlobs(gone.state))) {
    const at = leavingAt.get(oid); if (at) at.push(gone); else leavingAt.set(oid, [gone]);
  }
  const gitMap = (await readPassGitRenames(engine, level)).map;
  const gitReservedDest = new Map<string, string>();
  if (gitMap) {
    const pathByPath = new Map(level.paths.map(entry => [entry.path, entry]));
    for (const [destPath, pair] of gitMap) {
      if (!leavingByPath.has(pair.from)) continue;
      const destEntry = pathByPath.get(destPath);
      if (destEntry && destEntry.state.level !== null) gitReservedDest.set(pair.from, destPath);
    }
  }
  for (const dest of arriving) {
    const inexact = gitMap?.get(dest.path);
    if (inexact && leavingByPath.has(inexact.from)) { deferred.add(inexact.from); continue; }
    const exact = leavingAt.get(dest.state.level ?? '') ?? [];
    if (exact.length === 1) {
      const reserved = gitReservedDest.get(exact[0]!.path);
      if (!reserved || reserved === dest.path) deferred.add(exact[0]!.path);
    }
  }
  return deferred;
}

/** Runs the round's settle-side work (module header) and settles the paths it finished in `level.paths`. */
export async function applyPassRound(engine: BrainEngine, level: ShadowLevel, input: PassApplyInput, state: PassApplyState): Promise<void> {
  state.recorded.clear();
  state.promotedTombstones.clear();
  state.undoneOrigins.clear();
  state.pausedRenames = 0;
  state.waitingMoves = false;
  if (input.fullRound && !input.remote) await retireMarkers(engine, level, state);
  if (input.remote && input.grantPrefixes) {
    const step = loopYield();
    for (const entry of level.paths) {
      if (step.due()) await step.pause();
      if (!grantSees(level, entry, input.grantPrefixes) && !entry.result.settled) settleAs(entry, { settled: true, action: 'none', classAction: 'none' });
    }
  }
  const inFlightPending = await filterYielding(level.paths, entry => entry.result.inFlight && entry.state.level !== null);
  const leavingDeletes = await filterYielding(level.paths, entry => entry.result.action === 'delete' && !entry.result.settled && !entry.result.inFlight && entry.pageId != null);
  const deferredOrigins = inFlightPending.length && leavingDeletes.length
    ? await deferInFlightRenameDeletes(engine, level, leavingDeletes, inFlightPending)
    : new Set<string>();
  const { confirmedOrigins: confirmedRenameOrigins, confirmedDests: confirmedRenameDests, promotedPaths, losingClaimPaths, claimlessTombstonePaths, liveHolderOrigin, pausedRenames, undoneOrigins } = await resolveTombstoneRenameTargets(engine, level, input, deferredOrigins, state.unmatchedPromoted);
  state.pausedRenames = pausedRenames;
  for (const path of promotedPaths) state.promotedTombstones.add(path);
  for (const [destPath, origin] of undoneOrigins) {
    state.undoneOrigins.set(destPath, origin);
    state.undoneDeleteOrigins.set(gitPathOfOrigin(level, origin.sourcePath), destPath);
  }
  for (const path of deferredOrigins) confirmedRenameOrigins.add(path);
  if (input.heldDeletions && !input.remote && input.admission === 'normal') await applyHeldDeletions(engine, level, input.context, state.heldDeletions, input.passId);
  await applyDeleteValve(engine, level, input, state, { confirmedRenameOrigins, losingClaimPaths, claimlessTombstonePaths, liveHolderOrigin, confirmedRenameDests });
  if (input.remote) {
    // #6948: a remote pass writes no hold, so a path several live pages claim is left as it is for the owner's pass to hold.
    // GBRA-130: so is a path several tombstones record, and a spelling twin (A-17, B-3).
    for (const entry of level.paths) if ((entry.ambiguousOrigin || entry.result.cls === 'spelling') && !entry.result.settled && !entry.result.inFlight) settleAs(entry, { settled: true, action: 'none', classAction: 'repair' });
    await summarizeRound(level, state);
    return;
  }
  await skipDanglingLinks(engine, level, input, state);
  await writePassHolds(engine, level, input, state);
  await adoptRecords(engine, level, state);
  // #7338: a round with imports or deletes sweeps after its batches drain (the pass calls sweepLegacy), so the bounded
  // sweep never delays the round's changes becoming visible.
  if (!roundHasWork(level)) await sweepLegacy(engine, level, input, state);
  await admitKeepDb(engine, level, input, state);
  // Only a matched page the concept side skipped for drift has a skip to release: a 600k level keeps no set of every slug.
  const skipped = await driftSkippedSlugs(engine, level.sourceId);
  const step = loopYield();
  for (const entry of skipped.size ? level.paths : []) {
    if (step.due()) await step.pause();
    if (entry.result.cls === 'matched' && entry.slug && skipped.has(entry.slug)) state.matchedSlugs.add(entry.slug);
  }
  await summarizeRound(level, state);
}

/** The round's classes (`in_flight`, `keep_db_pending`, `deletes_withheld` and `paused_*` apart) and level summary (design §9). */
export async function summarizeRound(level: ShadowLevel, state: PassApplyState): Promise<void> {
  const RANK: Record<SyncClassAction, number> = { none: 0, owner: 1, repair: 2 };
  const classes: PassApplyState['classes'] = {};
  const summary: PassRoundSummary = { db_ahead: { pending: 0, db_only: 0, unproven: 0, by_prefix: {} }, full_skipped_db_ahead: 0, legacy_unverified: 0, legacy_pageless: 0 };
  const step = loopYield();
  for (const entry of level.paths) {
    if (step.due()) await step.pause();
    const r = entry.result;
    const key = r.inFlight ? 'in_flight' : r.withheld ? 'deletes_withheld' : r.pending ? 'keep_db_pending' : r.paused ? 'paused_keep_db' : r.cls;
    const action: SyncClassAction = key === 'deletes_withheld' ? 'repair' : key === 'keep_db_pending' || key === 'paused_keep_db' || key === 'in_flight' ? 'owner' : r.classAction ?? syncClassAction(r.cls);
    const slot = classes[key] ?? (classes[key] = { count: 0, action });
    slot.count++;
    if (RANK[action] > RANK[slot.action]) slot.action = action;
    if (r.cls === 'db_ahead' && r.sub) {
      summary.db_ahead[r.sub]++;
      const prefix = entry.path.includes('/') ? `${entry.path.split('/')[0]}/` : '';
      summary.db_ahead.by_prefix[prefix] = (summary.db_ahead.by_prefix[prefix] ?? 0) + 1;
      if (r.fullSkipped) summary.full_skipped_db_ahead++;
    }
    if (r.cls === 'legacy_unverified') summary.legacy_unverified++;
    if (entry.legacyPageless) summary.legacy_pageless++;
  }
  state.classes = classes;
  state.summary = summary;
}

/** Design §2.5: retire markers whose origin left both `T` and the disk, or that a live page claims again (compare-and-delete). */
async function retireMarkers(engine: BrainEngine, level: ShadowLevel, state: PassApplyState): Promise<void> {
  const retire = await filterYielding(level.paths, entry => !isCompactMatched(entry) && entry.state.marker && !entry.legacyPageless
    && ((entry.state.tree === null && !entry.state.present) || entry.state.page?.live === true));
  await inFencedSlices(engine, level.sourceId, retire, async (tx, entry) => {
    const { sourcePath } = passEntryPaths(level, entry.path);
    const stored = await readStoredMarker(tx, level, sourcePath);
    if (!stored) return;
    const blobOids = Array.isArray(stored.blob_oids) ? stored.blob_oids : [];
    if ((stored.kind === 'legacy' ? 'legacy' : 'deleted') !== entry.state.marker!.kind || blobOids.join('\0') !== entry.state.marker!.blobOids.join('\0')) return;
    if (await retireOriginDeletedMarker(tx, { sourceId: level.sourceId, incarnation: level.incarnation, origin: sourcePath, expected: stored })) state.markersRetired++;
  });
}

async function readStoredMarker(exec: Pick<BrainEngine, 'executeRaw'>, level: ShadowLevel, origin: string): Promise<{ kind?: string; blob_oids?: string[]; slug?: string } | null> {
  return await readOriginDeletedMarker(exec, level.sourceId, level.incarnation, origin) as { kind?: string; blob_oids?: string[]; slug?: string } | null;
}

/** The new files (path and bytes) this round's batch can pair with a leaving page. */
async function batchArrivals(level: ShadowLevel, state: PassApplyState): Promise<Set<string>> {
  const arrivals = await filterYielding(level.paths, entry => entry.result.action === 'import' && (!entry.state.page || state.promotedTombstones.has(entry.path)) && !entry.result.settled && !entry.result.inFlight);
  return new Set(arrivals.map(entry => `${entry.path}\0${entry.state.level}`));
}

/** The deletes `state.unpaired` still answers for: none once HEAD moved or another new file arrived. */
function knownUnpaired(level: ShadowLevel, state: PassApplyState, arrivals: ReadonlySet<string>): ReadonlySet<string> {
  return state.unpaired.head === level.head && [...arrivals].every(arrival => state.unpaired.arrivals.has(arrival)) ? state.unpaired.paths : new Set();
}

const countMoved = (found: ReadonlyMap<ShadowPath, 'moved' | 'unknown'>) => [...found.values()].filter(verdict => verdict === 'moved').length;

/** #13107: the source's pages before new files came in: when the pass started, or when a pass first withheld deletions. */
async function pagesAtStart(level: ShadowLevel, state: PassApplyState, record: DeletesWithheld | null): Promise<{ pages: number; newest: number }> {
  if (state.newestPage === undefined) {
    let newest = 0;
    const step = loopYield();
    for (const entry of level.paths) { if (step.due()) await step.pause(); if (entry.pageId !== null && entry.pageId > newest) newest = entry.pageId; }
    state.newestPage = Math.min(newest, record?.newest_page ?? newest);
    state.pagesAtStart = level.reconcilable;
  }
  // A record of a source too small for the 50% valve (a cap withheld there) says nothing about it once it has grown.
  if (record && !record.scoped && record.reconcilable > MASS_RECONCILE_MIN_PAGES) state.pagesAtStart = Math.min(state.pagesAtStart!, record.reconcilable);
  return { pages: state.pagesAtStart!, newest: state.newestPage };
}

/**
 * Design §2.6: the round's deletes through #2828's valve; a trip withholds them all under one source-level record.
 * GBRA-133 rename storm: a delete whose recorded bytes arrive at a new path in the same round is a rename (batchEntries pairs
 * it), not a deletion, so it is neither counted nor withheld; a whole folder moved with git mv stays a move of each page.
 * #13107: that first look cannot see a page moved and edited at once, or one respelled at its own slug, so while new files
 * arrive it withholds nothing: the round's batch pairs them, and `judgeBatchDeletes` looks again at the deletes left (`carried`).
 * The caps hold for the whole pass: pages an earlier round deleted count with this round's. New files never make missing
 * ones look few: the deletes are also judged against the pages the source had when the pass started, and when a pass first
 * withheld them. The record keeps that count until the trip clears, so a remote pass writes it too (it only ever keeps pages).
 * #14041: while a record stands, deletes under the limits go through except the old pages of files that moved, or may have
 * (sync-moved-deletes.ts). The record then names those (`moved_files`), and since no limit holds anything back any more, it says
 * nothing about how many pages later deletes are judged against. Returns whether a limit withheld them all.
 */
async function applyDeleteValve(
  engine: BrainEngine,
  level: ShadowLevel,
  input: PassApplyInput,
  state: PassApplyState,
  opts: {
    carried?: ReadonlySet<ShadowPath>;
    confirmedRenameOrigins?: ReadonlySet<string>;
    losingClaimPaths?: ReadonlySet<string>;
    claimlessTombstonePaths?: ReadonlySet<string>;
    liveHolderOrigin?: ReadonlyMap<string, string | null>;
    confirmedRenameDests?: ReadonlySet<string>;
  } = {},
): Promise<boolean> {
  const { carried } = opts;
  const confirmedRenameOrigins = opts.confirmedRenameOrigins ?? new Set<string>();
  const losingClaimPaths = opts.losingClaimPaths ?? new Set<string>();
  const claimlessTombstonePaths = opts.claimlessTombstonePaths ?? new Set<string>();
  const liveHolderOrigin = opts.liveHolderOrigin ?? new Map<string, string | null>();
  const confirmedRenameDests = opts.confirmedRenameDests ?? new Set<string>();
  const record = await readDeletesWithheld(engine, level.sourceId, level.incarnation);
  const start = await pagesAtStart(level, state, record?.trip === 'moved_files' ? null : record), old = (page: { pageId: number | null }) => page.pageId === null || page.pageId <= start.newest;
  const arriving = new Map<string, number>();
  const tombstoneTwins = new Map<string, number>();
  const sameSlugRenameOrigins = new Set<string>();
  if (!carried) {
    for (const entry of await filterYielding(level.paths, entry => {
      if (entry.result.action !== 'import' || !entry.state.level || state.promotedTombstones.has(entry.path) || confirmedRenameDests.has(entry.path)) return false;
      const priorTag = input.settled?.get(`${entry.path}\0${entry.state.level}`);
      if (priorTag === 'collision' || priorTag === 'identity_hold' || priorTag === 'rename_held' || entry.state.hold?.atLevel === true) return false;
      if (entry.state.page) return !entry.state.page.live;
      if (claimlessTombstonePaths.has(entry.path)) return true;
      if (losingClaimPaths.has(entry.path)) return false;
      if (liveHolderOrigin.has(entry.path)) return liveHolderOrigin.get(entry.path) !== null;
      return true;
    })) {
      const holderOrigin = !entry.state.page ? liveHolderOrigin.get(entry.path) : undefined;
      if (holderOrigin) { sameSlugRenameOrigins.add(holderOrigin); continue; }
      const map = entry.state.page || claimlessTombstonePaths.has(entry.path) ? tombstoneTwins : arriving;
      map.set(entry.state.level!, (map.get(entry.state.level!) ?? 0) + 1);
    }
  }
  let moves = 0;
  const scoped = !input.configured && !input.remote;
  const fresh = await batchArrivals(level, state), known = knownUnpaired(level, state, fresh);
  const heldRenameOrigins = new Set([...level.heldRenames, ...level.heldUndoneRenames].map(held => syncOriginPath(held.rename.sourcePath)));
  const moving = (entry: ShadowPath) => {
    if (known.has(entry.path)) return false;
    if (confirmedRenameOrigins.has(entry.path) || sameSlugRenameOrigins.has(entry.path) || heldRenameOrigins.has(syncOriginPath(passEntryPaths(level, entry.path).sourcePath))) { moves++; return true; }
    const oid = leavingBlobs(entry.state).find(blob => (arriving.get(blob) ?? 0) > 0 && (tombstoneTwins.get(blob) ?? 0) === 0);
    if (oid === undefined) return false;
    arriving.set(oid, arriving.get(oid)! - 1);
    moves++;
    return true;
  };
  const deletes = await filterYielding(level.paths, entry => carried ? carried.has(entry) || entry.result.withheld === true
    : entry.result.action === 'delete' && !entry.result.settled && !entry.result.inFlight && !moving(entry));
  if (!carried) state.waitingMoves = moves > 0;
  // The valve plans over every live page only when the round deletes something (no delete never trips it).
  const earlier = new Map(state.letThrough);
  const plan = deletes.length ? await (async () => {
    const deleting = new Set(deletes.map(entry => entry.path));
    const live = await filterYielding(level.paths, entry => (isCompactMatched(entry) || entry.state.page?.live === true) && !!entry.slug);
    for (const entry of earlier.size ? live : []) earlier.delete(entry.path);
    const all = planReconcileDeletes([...live.map(entry => ({ slug: entry.slug!, source_path: entry.path })), ...[...earlier].map(([path, page]) => ({ slug: page.slug, source_path: path }))],
      live.filter(entry => !deleting.has(entry.path)).map(entry => entry.path), () => true);
    const gone = [...earlier.values()].filter(old).length;
    return { all: { deletes: all.staleSlugs.length, pages: all.reconcilableCount },
      old: { deletes: deletes.filter(old).length + gone, pages: Math.min(start.pages, (await filterYielding(live, old)).length + gone) } };
  })() : null;
  // #7130: the absolute caps (sync.max_deletes, sync.max_delete_ratio) withhold too, below the 50% valve.
  const caps = plan || record ? await readSyncDeleteCaps(engine, level.sourceId) : null;
  const population = plan ? pagesBeforeArrivals(plan.all.pages, plan.old.pages) : record?.reconcilable ?? 0;
  const trip = plan && caps ? syncDeleteTripOf(plan.all, plan.old, caps) : null;
  const tripped = trip !== null && (input.remote || !massReconcileAllowed());
  const keepsMoved = !tripped && !!record && (input.remote || !massReconcileAllowed());
  const waits = (tripped || keepsMoved) && !carried && input.admission === 'normal' && fresh.size > 0 && deletes.some(entry => !known.has(entry.path));
  if (waits) { state.passed = null; return false; }
  // Pages this round can't delete although their file is gone: a write is open on them, or they are held, for example because
  // Git can't show what happened to the file. A later round judges them again, so the record names those that may have moved too.
  const open = keepsMoved && !carried ? await filterYielding(level.paths, entry => !isCompactMatched(entry) && entry.state.level === null && entry.state.page?.live === true
    && (entry.result.action === 'delete' ? entry.result.inFlight : entry.result.action === 'hold' || entry.state.hold !== null)) : [];
  const found = keepsMoved ? await movedDeletes(engine, level, [...deletes, ...open]) : null;
  const kept = tripped ? deletes : deletes.filter(entry => found?.has(entry));
  const named = tripped ? deletes : [...found?.keys() ?? []];
  state.passed = deletes.length - kept.length;
  state.withheldCount = kept.length;
  for (const entry of kept) settleAs(entry, { settled: true, action: 'none', withheld: true });
  const waitingRenames = moves > 0 || (!!carried && state.waitingMoves) || state.undoneOrigins.size > 0 || heldRenameOrigins.size > 0;
  if (named.length && !tripped && (!input.configured || waitingRenames)) { if (!input.remote) state.withheld = record; return false; }
  if (named.length) {
    const paths = named.map(entry => entry.path).sort(), set_hash = deleteSetHash(paths);
    const moved = found ? countMoved(found) : record?.set_hash === set_hash && record.moved !== undefined ? record.moved
      : countMoved(await movedDeletes(engine, level, deletes.slice(0, MOVED_DELETES_READ)));
    await engine.transaction(async tx => {
      await assertDrainLease(tx, level.sourceId);
      const withheld = await writeDeletesWithheld(tx, { sourceId: level.sourceId, incarnation: level.incarnation, target: level.head, count: named.length,
        reconcilable: scoped && record && !record.scoped ? record.reconcilable : population, ratio: population ? named.length / population : 1, set_hash, samples: paths, trip: tripped ? trip! : 'moved_files', caps: caps!, moved,
        ...(tripped ? { newest_page: start.newest } : {}), scoped: scoped && (record === null || record.scoped === true) });
      if (!input.remote) state.withheld = withheld;
    });
    return tripped;
  }
  if (input.remote) return false;
  // A file taken for a move may still not land on its page, so the record goes only once a round has no move left. A pass over
  // a narrower selection doesn't see every missing file, so it leaves the record to one that does.
  if (record && (carried || scoped || waitingRenames)) { state.withheld = record; return false; }
  state.withheld = null;
  if (!record) return false;
  await engine.transaction(async tx => { await assertDrainLease(tx, level.sourceId); await clearDeletesWithheld(tx, level.sourceId, level.incarnation); });
  return false;
}

/**
 * #13107: the valve's second look, once the round's batch has paired every new file it can with a leaving page. Only the
 * deletes the batch still carries are deletions; they are judged when the first look waited for this, or let fewer
 * through (a file it took for a move did not land on its page). A trip withholds them, so the batch carries none.
 */
export async function judgeBatchDeletes<B extends { entries: Array<{ action: string; path: string }> }>(engine: BrainEngine, level: ShadowLevel, input: PassApplyInput, state: PassApplyState, deletes: ShadowPath[], batch: B): Promise<B> {
  const paths = new Set(batch.entries.flatMap(entry => entry.action === 'delete' ? [entry.path] : []));
  const carried = new Set(deletes.filter(entry => paths.has(passEntryPaths(level, entry.path).path)));
  if (state.passed === null || carried.size > state.passed) {
    const arrivals = await batchArrivals(level, state);
    state.unpaired = { head: level.head, paths: new Set([...knownUnpaired(level, state, arrivals), ...[...carried].map(entry => entry.path)]), arrivals };
    const tripped = await applyDeleteValve(engine, level, input, state, { carried });
    await summarizeRound(level, state);
    if (!input.remote) input.obligations.deletes_withheld = state.withheld?.set_hash ?? null;
    if (tripped) { batch.entries = batch.entries.filter(entry => entry.action !== 'delete'); return batch; }
    const kept = new Set([...carried].filter(entry => entry.result.withheld).map(entry => passEntryPaths(level, entry.path).path));
    if (kept.size) batch.entries = batch.entries.filter(entry => entry.action !== 'delete' || !kept.has(entry.path));
  }
  for (const entry of carried) if (entry.slug && !entry.result.withheld) state.letThrough.set(entry.path, { slug: entry.slug, pageId: entry.pageId });
  return batch;
}

/**
 * GBRA-542: a dangling symlink has nothing to import and nothing for a person to decide, so a path that is one is skipped
 * (settled, counted, no hold) unless a live page sits at that path (its origin, or its slug), whose only copy it may have
 * replaced; that one still holds `file_unreadable` at the freeze. A held dangling link with no live page is released (the
 * hold row only; no page is touched). Each pass checks the link again, so one whose target appears is imported.
 */
async function skipDanglingLinks(engine: BrainEngine, level: ShadowLevel, input: PassApplyInput, state: PassApplyState): Promise<void> {
  const step = loopYield();
  let links: Array<{ entry: ShadowPath; path: string; slug: string | null }> = [];
  for (const entry of level.paths) {
    if (step.due()) await step.pause();
    const r = entry.result, held = entry.state.hold !== null;
    if (r.inFlight || entry.state.page?.live || entry.state.level === null || (!held && (r.settled || (r.action !== 'import' && r.action !== 'hold')))) continue;
    if (!danglingLink(level.gitRoot, entry.path, level.mode === 'committed' ? entry.state.level : undefined)) continue;
    const { path, sourcePath } = passEntryPaths(level, entry.path);
    links.push({ entry, path, slug: resolveSlugForPath(sourcePath) });
  }
  if (level.mode === 'committed' && links.length) links = keepCommittedLinks(links, committedSymlinks(level.gitRoot, level.head, links.map(link => link.entry.path)));
  if (!links.length) return;
  const slugs = [...new Set(links.flatMap(link => link.slug ? [link.slug] : []))];
  const live = new Set(slugs.length ? (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND slug=ANY($2::text[])',
    [level.sourceId, slugs])).map(row => row.slug) : []);
  const skipped = links.filter(link => !link.slug || !live.has(link.slug));
  const holds = new Set((await engine.executeRaw<{ path: string }>(`SELECT completed_keys->0->>'path' AS path FROM op_checkpoints WHERE op=$1 AND fingerprint=ANY($2::text[])
    AND completed_keys->0->>'code'='file_unreadable'`, [GIT_HOLD_OP, skipped.filter(link => link.entry.state.hold).map(link => gitHoldFingerprint(level.sourceId, level.incarnation, link.path))])).map(row => row.path));
  const settled = skipped.filter(link => !link.entry.state.hold || holds.has(link.path));
  await inFencedSlices(engine, level.sourceId, settled.filter(link => holds.has(link.path)), async (tx, link) => {
    if (await clearGitHold(tx, { sourceId: level.sourceId, incarnation: level.incarnation, path: link.path, observedAt: input.observedAt })) state.dangling.released++;
  });
  for (const link of settled) {
    settleAs(link.entry, { settled: true, action: 'none', classAction: 'none' });
    state.dangling.skipped.add(link.path);
  }
}

/** Rows 6 and 9 and the settle-mismatch streak (§3.1): holds at level `L`, written under the drain lease. */
async function writePassHolds(engine: BrainEngine, level: ShadowLevel, input: PassApplyInput, state: PassApplyState): Promise<void> {
  const pending: PendingHold[] = [];
  let spellings: Map<string, string[]> | undefined;
  // A held rename's origin waits for its destination's hold (#5988), whatever its page did meanwhile.
  const heldRenameOrigins = new Set([...level.heldRenames, ...level.heldUndoneRenames].map(held => syncOriginPath(held.rename.sourcePath)));
  const step = loopYield();
  for (const entry of level.paths) {
    if (step.due()) await step.pause();
    const r = entry.result;
    if (r.inFlight) continue;
    const { path, sourcePath } = passEntryPaths(level, entry.path);
    // A level pass sees every claimed path, so a settled one (an unchanged file) is held too: the heal then resolves it.
    if (entry.ambiguousOrigin?.kind === 'several_live' && r.cls !== 'spelling' && r.cls !== 'held') {
      if (state.originHeld.has(entry.path)) { settleAs(entry, { cls: 'held', settled: true, action: 'none', classAction: 'repair' }); continue; }
      const held = originConflictHold({ path, sourcePath, working: level.mode === 'working', action: entry.state.level === null ? 'delete' : 'import',
        originConflict: await passOriginConflict(engine, level, entry, path, sourcePath) });
      pending.push({ entry, code: 'origin_conflict', slug: held.slug, kind: 'origin_conflict', meta: held.meta, message: held.message, pageId: null });
      continue;
    }
    if (r.settled) continue;
    // GBRA-130 A-17 / B-3: a path whose page identity sync cannot decide is held alone; discovery (a dry run, a company plan) still refuses.
    const identity = r.cls === 'spelling' ? 'spelling' as const : entry.ambiguousOrigin?.kind === 'several_tombstones' ? 'several_tombstones' as const : null;
    if (identity) {
      if (state.originHeld.has(entry.path)) { settleAs(entry, { cls: 'held', settled: true, action: 'none', classAction: 'repair' }); continue; }
      const others = identity === 'spelling' ? ((spellings ??= spellingGroups(level)).get(spellingGroupKey(entry, sourcePath)) ?? []).filter(other => other !== sourcePath) : [];
      pending.push(identity === 'spelling'
        ? { entry, code: 'page_identity_changed', kind: 'page_identity_changed', slug: entry.slug ?? resolveSlugForPath(sourcePath) ?? null, meta: { reason: 'spelling', identity_paths: others },
          message: `${path} and ${others.join(', ') || 'another file'} differ only by letter case or separator, which another platform treats as one file, so sync held them instead of guessing which is the page's; the rest of the source synced.` }
        : { entry, code: 'page_identity_changed', kind: 'page_identity_changed', slug: entry.slug ?? entry.ambiguousOrigin!.slugs[0] ?? null, pageId: null,
          meta: { reason: 'several_tombstones', identity_slugs: entry.ambiguousOrigin!.slugs },
          message: `Deleted pages ${entry.ambiguousOrigin!.slugs.join(', ')} all record ${path} as their origin, so sync held this file instead of guessing which page it is; the rest of the source synced.` });
      continue;
    }
    const streak = input.obligations.mismatch?.[entry.path];
    if (streak && streak.streak >= SETTLE_MISMATCH_STREAK && streak.level === entry.state.level) {
      pending.push({ entry, code: 'settle_mismatch', slug: entry.slug, kind: 'settle_mismatch', meta: { mismatch_streak: streak.streak },
        message: `${path}: sync settled this file at the same level in ${streak.streak} passes in a row, but the next round never classified it settled, so sync held it instead of re-importing it every pass; the rest of the source synced.` });
      continue;
    }
    if (r.cls === 'delete_drift' && heldRenameOrigins.has(syncOriginPath(passEntryPaths(level, entry.path).sourcePath))) continue;
    if (r.cls === 'delete_drift' && r.uncommitted === 'storage_invalid') {
      pending.push({ entry, code: 'file_drift', slug: entry.slug, kind: 'uncommitted', meta: { side: 'deleted', state: 'file_gone', reason: 'storage_invalid', ...(entry.revision ? { page_revision: entry.revision } : {}) },
        message: `${path}: the file is gone, but gbrain.yml's storage section is invalid or ambiguous about db_only (it does not load, declares db_only in a form that resolved no directory, or lists a deprecated supabase_only next to canonical keys), so sync cannot tell whether page ${entry.slug} is database-only; it held the path and kept the page instead of deleting it (#8007); the rest of the source synced.` });
    } else if (r.cls === 'delete_drift' && r.uncommitted) {
      const why = r.uncommitted === 'ignored' ? '.gitignore excludes it, so Git never kept it' : r.uncommitted === 'origin_unknown' ? 'Git could not show whether a commit held it (its history read did not finish)' : 'no commit in its history holds it';
      pending.push({ entry, code: 'file_drift', slug: entry.slug, kind: 'uncommitted', meta: { side: 'deleted', state: 'file_gone', reason: r.uncommitted, ...(entry.revision ? { page_revision: entry.revision } : {}) },
        message: `${path}: the file is gone, but ${why}, so its absence is no evidence that page ${entry.slug} was deleted; sync held it and kept the page instead of deleting it (#7130); the rest of the source synced.` });
    } else if (r.cls === 'delete_drift') {
      const unrecorded = entry.state.record?.revision == null;
      pending.push({ entry, code: 'file_drift', slug: entry.slug, kind: 'file_gone', meta: { side: 'deleted', state: 'file_gone', ...(entry.revision ? { page_revision: entry.revision } : {}),
        ...(r.heldDeletionRefused && entry.revision ? { held_deletion: { refused: r.heldDeletionRefused, page_revision: entry.revision } } : {}), ...(unrecorded ? { no_import_record: true as const } : {}) },
        message: unrecorded ? `${path}: the file is gone, and page ${entry.slug} has no import record that says whether it changed in the database since the file was imported, so sync held the deletion instead of deleting the page; the rest of the source synced.`
          : `${path}: the file is gone, but page ${entry.slug} changed in the database since the file was last imported, so sync held the deletion instead of deleting the page; the rest of the source synced.` });
    } else if (r.cls === 'deleted_edited') {
      const purged = r.state === 'purged_differs';
      const slug = purged ? (await readStoredMarker(engine, level, passEntryPaths(level, entry.path).sourcePath))?.slug ?? resolveSlugForPath(passEntryPaths(level, entry.path).sourcePath) ?? null : entry.slug;
      // LC-1: a restored file (the deleted page's own bytes back in the checkout) is held the same way, and says so.
      const restored = r.restored === true;
      pending.push({ entry, code: 'file_drift', slug, kind: purged ? 'purged_differs' : 'tombstone_edited', ...(!purged && entry.revision ? { pageId: entry.pageId } : {}), meta: { side: 'deleted', state: purged ? 'purged_differs' : 'tombstone_edited', ...(restored ? { restored: true as const } : {}),
        // LC-1: the tombstone's revision, so a purge or a restore of the page since moves the hold (movedDriftHolds) and the
        // next pass re-screens it instead of keeping a tombstone_edited hold over a page that is gone or live again.
        ...(!purged && entry.revision ? { page_revision: entry.revision } : {}) },
        message: purged ? (restored ? `${path}: page ${slug ?? path} was purged, and the file is back with the bytes it held, so sync held the file instead of bringing the purged page back without your yes; the rest of the source synced.`
          : `${path}: page ${slug ?? path} was purged, and the file differs from the bytes it held, so sync held the file instead of importing it as a new page; the rest of the source synced.`)
          : restored ? `${path}: page ${slug} was deleted in the database, and the file is back with the bytes it had, so sync held the file instead of restoring the page without your yes; the rest of the source synced.`
          : `${path}: page ${slug} was deleted in the database, and the file changed since, so sync held the file instead of reviving the page; the rest of the source synced.` });
    }
  }
  await writeHolds(engine, level, input, state, pending);
}

/**
 * GBRA-130 B-4: holds the imports `batchEntries` found would take over a page at their slug whose frontmatter id differs
 * from the file's (another document), in the same shape as `writePassHolds`; discovery (a dry run, a company plan) still refuses.
 */
export type PassIdentityHoldItem =
  | { entry: ShadowPath; slug: string; reason?: 'identity_differs'; ids: { page: string; file: string } }
  | { entry: ShadowPath; slug: string; reason: 'tombstone_access_rule'; renameFrom: SyncRename }
  | { entry: ShadowPath; slug: string; reason: 'tombstone_edited'; pageId: number; revision: string };

export async function holdPassIdentities(engine: BrainEngine, level: ShadowLevel, input: Pick<PassApplyInput, 'passId' | 'observedAt'>, state: PassApplyState,
  items: ReadonlyArray<PassIdentityHoldItem>): Promise<void> {
  await writeHolds(engine, level, input, state, items.map(item => {
    const path = passEntryPaths(level, item.entry.path).path;
    if (item.reason === 'tombstone_edited') {
      return { entry: item.entry, code: 'file_drift' as const, kind: 'tombstone_edited' as const, slug: item.slug, pageId: item.pageId,
        meta: { side: 'deleted' as const, state: 'tombstone_edited' as const, page_revision: item.revision },
        message: `${path}: page ${item.slug} was deleted in the database, and the file changed since, so sync held the file instead of reviving the page; the rest of the source synced.` };
    }
    if (item.reason === 'tombstone_access_rule') {
      return { entry: item.entry, code: 'page_identity_changed' as const, kind: 'page_identity_changed' as const, slug: item.slug, pageId: null,
        meta: { reason: 'tombstone_access_rule' as const, identity_slugs: [item.slug], rename_from: item.renameFrom },
        message: tombstoneAccessRuleMessage(level.sourceId, path, item.slug) };
    }
    return { entry: item.entry, code: 'page_identity_changed' as const, kind: 'page_identity_changed' as const, slug: item.slug, pageId: null,
      meta: { reason: 'identity_differs' as const, identity_slugs: [item.slug], identity_ids: item.ids },
      message: `${path} maps to page ${item.slug}, whose file is gone, but its frontmatter id '${item.ids.file}' differs from the page's id '${item.ids.page}', so it is a different document; sync held it and kept the page instead of giving the file that page's facts, links and history; the rest of the source synced.` };
  }));
}

type PendingHold = { entry: ShadowPath; code: GitHoldCode; message: string; slug: string | null; meta: Partial<GitHoldMeta>; kind: keyof PassApplyState['holds']; pageId?: number | null };
const spellingKey = (sourcePath: string) => sourcePath.replaceAll('\\', '/').toLowerCase();
/** The level's spelling twins by their folded spelling (only built when a round has one). */
function spellingGroupKey(entry: ShadowPath, sourcePath: string): string {
  const slug = entry.state.page?.live && entry.slug ? entry.slug : resolveSlugForPath(sourcePath);
  return `${spellingKey(sourcePath)}\0${slug ?? ''}`;
}
function spellingGroups(level: ShadowLevel): Map<string, string[]> {
  const keys = new Set<string>();
  for (const entry of level.paths) if (entry.result.cls === 'spelling') keys.add(spellingGroupKey(entry, passEntryPaths(level, entry.path).sourcePath));
  const groups = new Map<string, string[]>();
  if (!keys.size) return groups;
  for (const entry of level.paths) {
    const { sourcePath } = passEntryPaths(level, entry.path);
    if (entry.state.level === null && !(entry.state.page?.live && sourcePath.includes('\\'))) continue;
    const key = spellingGroupKey(entry, sourcePath);
    if (keys.has(key)) groups.set(key, [...groups.get(key) ?? [], sourcePath]);
  }
  return groups;
}

/** Writes the round's holds at level `L` under the drain lease, counts them and settles their paths `held` as each slice commits. */
async function writeHolds(engine: BrainEngine, level: ShadowLevel, input: Pick<PassApplyInput, 'passId' | 'observedAt'>, state: PassApplyState, pending: PendingHold[]): Promise<void> {
  await inFencedSlices(engine, level.sourceId, pending, async (tx, hold) => {
    const { path, sourcePath } = passEntryPaths(level, hold.entry.path);
    await writeGitHold(tx, { source_id: level.sourceId, incarnation: level.incarnation, path, source_path: sourcePath, slug: hold.slug,
      page_id: hold.pageId !== undefined ? hold.pageId : hold.entry.state.page?.live ? hold.entry.pageId : null,
      code: hold.code, message: hold.message, upstream_version: hold.entry.state.levelSha256, observed_at: input.observedAt, run_id: input.passId, mode: 'managed',
      meta: { recovery_version: RECOVERY_VERSION, ...levelMeta(level, hold.entry), ...hold.meta, ...(hold.entry.state.hold?.moved ? { basis_moved: true as const } : {}),
        ...(hold.entry.state.hold?.retryOnly ? { retry_only: true as const } : {}) } });
  }, slice => {
    for (const hold of slice) {
      state.holds[hold.kind]++;
      if (hold.code === 'settle_mismatch') state.settleMismatch.push(passEntryPaths(level, hold.entry.path).path);
      if (hold.code === 'origin_conflict' || hold.code === 'page_identity_changed') state.originHeld.add(hold.entry.path);
      settleAs(hold.entry, { cls: 'held', settled: true, action: 'none', classAction: 'repair' });
    }
  });
}

/**
 * #6948, as discovery's `originConflictOf`: the live claimants' verdict inputs and the shared verdict, with the file's
 * explicit id read at the path's level `L` (undefined, so the verdict holds `file_unreadable`, when there is no file or
 * it cannot be read).
 */
async function passOriginConflict(engine: BrainEngine, level: ShadowLevel, entry: ShadowPath, path: string, sourcePath: string): Promise<OriginConflict> {
  const claimants = await readOriginClaimants(engine, level.sourceId, entry.ambiguousOrigin!.ids);
  const oid = entry.state.level;
  const bytes = oid === null ? null : levelOnDisk(level, entry) ? readSyncFile(level.root, path)
    : (await readBlobs(level.gitRoot, [oid], LEVEL_BLOB_MAX_BYTES).catch(() => new Map<string, Buffer>())).get(oid) ?? null;
  let fileId: string | null | undefined;
  try { fileId = bytes === null ? undefined : frontmatterIdentity(bytes.toString('utf8')).id; } catch { fileId = undefined; }
  const verdict = decideOriginTwins({ sourcePath, claimants, fileId, slugPathOccupied: slugPathOccupied(level) });
  return { canonical: verdict.canonical, claimants: verdict.verdict === 'resolve' ? [verdict.survivor, ...verdict.twins] : verdict.claimants,
    ...(verdict.verdict === 'hold' ? { reason: verdict.reason } : {}) };
}

/** One page's import-record write of a round: the record to store and the page revision it must still be at. */
interface RecordWrite { pageId: number; revision: string; record: Omit<SyncImportProvenance, 'recorded_at' | 'validated'> }

/** The batched, fenced record write: a page whose revision moved since the round read it is left alone. Returns the pages written. */
async function writeRecords(engine: BrainEngine, level: ShadowLevel, writes: RecordWrite[], recorded: Set<number>): Promise<Set<number>> {
  if (!writes.length) return new Set();
  // Noted before the transaction: a commit whose acknowledgement is lost still names the pass as the records' writer.
  for (const write of writes) recorded.add(write.pageId);
  return engine.transaction(async tx => {
    await assertDrainLease(tx, level.sourceId);
    const rows = await tx.executeRaw<{ id: number | string; revision: string }>('SELECT id, knowledge_revision::text AS revision FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND id=ANY($2::int[]) FOR SHARE',
      [level.sourceId, writes.map(write => write.pageId)]);
    const current = new Map(rows.map(row => [Number(row.id), row.revision]));
    const fenced = writes.filter(write => current.get(write.pageId) === write.revision);
    await recordSyncImportProvenances(tx, fenced.map(write => write.record));
    return new Set(fenced.map(write => write.pageId));
  });
}

/**
 * Row 13: adopt the level into the page's record, keeping `r.parser` (arm 1: revision only, on `fileSame`). By hash the level is
 * the file of a later write, so the record names that file alone: the fingerprints of the file imported before it would make that
 * file read as the page's when it comes back.
 */
async function adoptRecords(engine: BrainEngine, level: ShadowLevel, state: PassApplyState): Promise<void> {
  const adopt = await filterYielding(level.paths, entry => entry.result.cls === 'adopt' && entry.pageId !== null && entry.revision !== null && entry.state.level !== null);
  if (!adopt.length) return;
  const records = await readSyncImportProvenances(engine, level.sourceId, level.incarnation, adopt.map(entry => entry.pageId!));
  const writes = adopt.map((entry): RecordWrite => {
    const prior = records.get(entry.pageId!);
    const { sourcePath } = passEntryPaths(level, entry.path);
    const base: Omit<SyncImportProvenance, 'recorded_at' | 'validated'> = prior ? (({ recorded_at: _r, validated: _v, file_tags, ...rest }) => file_tags && prior.blob_oid === entry.state.level ? { ...rest, file_tags } : rest)(prior)
      : { source_id: level.sourceId, incarnation: level.incarnation, page_id: entry.pageId!, origin: sourcePath, raw_sha256: entry.state.levelSha256 ?? '', gbrain_version: VERSION, working: level.mode === 'working' };
    const written = entry.state.attested?.hash != null && entry.state.levelSha256 === entry.state.attested.hash ? entry.state.attested.hash : null;
    return { pageId: entry.pageId!, revision: entry.revision!, record: { ...base, ...(written !== null ? { raw_sha256: written, disk_sha256: written } : {}), blob_oid: entry.state.level!,
      disk_blob_oid: entry.state.diskOid ?? (written === null ? prior?.disk_blob_oid : null) ?? entry.state.level!, revision: entry.revision! } };
  });
  state.adopted += (await writeRecords(engine, level, writes, state.recorded)).size;
}

/**
 * Design §2.7: the bounded read-only legacy sweep; an equal page gets a record and is `matched`. A pass screens at most
 * PASS_LEGACY_SWEEP_MAX legacy pages, LEGACY_SWEEP_SLICE at a time (GBRA-108): each slice's records commit before the next
 * slice is screened and the slice is reported as progress (`onSwept`). #7189: the sweep goes in path order from
 * `obligations.legacy_sweep.cursor`, the last path a slice screened, which is saved with the slice. A page that differs
 * gets no record, so without the cursor a pass stopped mid-sweep kept nothing and the next one screened the same pages
 * again: a first full round that had to screen every page in one pass never finished, and the round's real changes behind
 * it were never imported. The incarnation's first full sweep goes once to the end and records `first_full_at`; later
 * sweeps wrap around to the start.
 */
export async function sweepLegacy(engine: BrainEngine, level: ShadowLevel, input: PassApplyInput, state: PassApplyState): Promise<void> {
  const legacy = (await filterYielding(level.paths, entry => entry.result.cls === 'legacy_unverified' && entry.pageId !== null && entry.revision !== null && entry.state.level !== null && entry.slug))
    .sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const sweep = input.obligations.legacy_sweep;
  // The pass that finishes the first full sweep does not wrap around in a later round.
  const firstFull = input.fullRound && (!sweep?.first_full_at || state.sweptAll);
  const cursor = sweep?.cursor;
  const from = cursor === undefined ? 0 : legacy.findIndex(entry => entry.path > cursor);
  const start = from < 0 ? legacy.length : from;
  const batch = [...legacy.slice(start), ...firstFull ? [] : legacy.slice(0, start)].filter(entry => !state.swept.paths.has(entry.path))
    .slice(0, Math.max(0, PASS_LEGACY_SWEEP_MAX - state.swept.screened));
  const screen = batch.length ? input.screen ?? readOnlySameContentScreen(engine, input.context, input.processingOptions) : null;
  for (let at = 0; screen && at < batch.length; at += LEGACY_SWEEP_SLICE) {
    await faultPoint('sync:legacy_slice', { sourceId: level.sourceId });
    const slice = batch.slice(at, at + LEGACY_SWEEP_SLICE);
    await sweepSlice(engine, level, slice, screen, state);
    input.obligations.legacy_sweep = { ...input.obligations.legacy_sweep, cursor: slice[slice.length - 1]!.path };
    await input.onSwept?.();
  }
  // A full round whose sweep reached the end (or found no legacy page left) has swept them all.
  if (firstFull && start + batch.length >= legacy.length) state.sweptAll = true;
  if (state.sweptAll && !input.obligations.legacy_sweep?.first_full_at) input.obligations.legacy_sweep = { ...input.obligations.legacy_sweep, first_full_at: new Date().toISOString() };
}

/** Whether the round has a path the pass will import or delete (sync-pass-run.ts `triageRound`). */
function roundHasWork(level: ShadowLevel): boolean {
  return level.paths.some(({ result: r }) => !r.settled && !r.inFlight && (r.action === 'delete' || r.action === 'import' || r.action === 'reparse' || r.cls === 'drift' || r.cls === 'dirty'));
}

/** One sweep slice: screen it, then record its equal pages (fenced on the revision the level read). */
async function sweepSlice(engine: BrainEngine, level: ShadowLevel, slice: ShadowPath[], screen: ConvergenceScreen, state: PassApplyState): Promise<void> {
  const verdicts = await screen(level, slice);
  state.swept.screened += slice.length;
  for (const entry of slice) state.swept.paths.add(entry.path);
  const same = slice.filter(entry => verdicts.get(entry.path) === 'same');
  if (!same.length) return;
  const blobs = level.mode === 'committed' ? await readBlobs(level.gitRoot, [...new Set(same.map(entry => entry.state.level!))], LEVEL_BLOB_MAX_BYTES) : new Map<string, Buffer>();
  const writes = same.flatMap((entry): RecordWrite[] => {
    const { path, sourcePath } = passEntryPaths(level, entry.path);
    const bytes = blobs.get(entry.state.level!);
    const raw = entry.state.levelSha256 ?? (bytes ? sha256(bytes) : null);
    if (!raw) return [];
    return [{ pageId: entry.pageId!, revision: entry.revision!, record: { source_id: level.sourceId, incarnation: level.incarnation, page_id: entry.pageId!, origin: sourcePath, raw_sha256: raw,
      blob_oid: entry.state.level!, disk_blob_oid: entry.state.diskOid ?? entry.state.level!, revision: entry.revision!, parser: syncImportParserFor(path, level.pack), gbrain_version: VERSION,
      working: level.mode === 'working' } }];
  });
  const written = await writeRecords(engine, level, writes, state.recorded);
  state.swept.recorded += written.size;
  for (const entry of same) if (written.has(entry.pageId!)) settleAs(entry, { cls: 'matched', settled: true, action: 'none', classAction: 'none' });
}

/** Rows 15 and 18 under keep_db (§4): freeze to `T[p]`'s bytes and admit the DB-wins reconcile of the pass, bounded per pass. */
async function admitKeepDb(engine: BrainEngine, level: ShadowLevel, input: PassApplyInput, state: PassApplyState): Promise<void> {
  const taken = new Set(state.keepDbTaken);
  const want = await filterYielding(level.paths, entry => !entry.result.inFlight && ((entry.result.cls === 'keep_db' && !entry.result.settled) || (entry.result.cls === 'db_ahead' && entry.result.keepDbWrite === true))
    && !taken.has(entry.path) && entry.pageId !== null && entry.revision !== null && entry.slug && entry.state.level !== null);
  if (!want.length) return;
  if (input.admission !== 'normal') {
    for (const entry of want) { state.keepDb.paused++; settleAs(entry, { settled: true, action: 'none', paused: 'keep_db' }); }
    return;
  }
  const room = Math.max(0, PASS_KEEP_DB_MAX - state.keepDb.admitted);
  const now = want.slice(0, room), later = want.slice(room);
  for (const entry of later) { state.keepDb.pending++; settleAs(entry, { settled: true, action: 'none', pending: 'keep_db' }); }
  if (!now.length) return;
  const blobs = await readBlobs(level.gitRoot, [...new Set(now.map(entry => entry.state.level!))], LEVEL_BLOB_MAX_BYTES);
  for (const entry of now) {
    const bytes = blobs.get(entry.state.level!);
    const refuse = (reason: string) => {
      state.keepDb.refused[reason] = (state.keepDb.refused[reason] ?? 0) + 1;
      if (KEEP_DB_CAPACITY_REFUSALS.has(reason)) { state.keepDb.pending++; settleAs(entry, { settled: true, action: 'none', pending: 'keep_db' }); return; }
      if (entry.result.cls === 'keep_db') settleAs(entry, { cls: 'drift', settled: false, action: 'hold', side: entry.state.record?.revision != null ? 'both' : 'unknown', classAction: 'repair' });
    };
    if (!bytes) { refuse('bytes_unreadable'); continue; }
    const frozen = await freezeKeepDbReconcile(engine, { sourceId: level.sourceId, slug: entry.slug!, pageId: entry.pageId!, revision: entry.revision!, path: passEntryPaths(level, entry.path).path,
      frozenBytes: bytes, classified: entry.result, mode: entry.state.mode, dirty: entry.state.dirty });
    if ('refused' in frozen) { refuse(frozen.refused); continue; }
    const admitted = await admitKeepDbReconcile(engine, frozen.artifact, { passId: input.passId, remote: false, inTx: tx => assertDrainLease(tx, level.sourceId) });
    if ('refused' in admitted) {
      if (admitted.refused === 'admission_paused') { state.keepDb.paused++; settleAs(entry, { settled: true, action: 'none', paused: 'keep_db' }); continue; }
      refuse(admitted.refused); continue;
    }
    state.keepDb.admitted++;
    state.keepDbTaken.push(entry.path);
    settleAs(entry, { settled: false, inFlight: true, action: 'keep_db' });
  }
}

/** Whether a slug-prefix grant sees the path's page (its live slug, else the slug its origin imports to). */
function grantSees(level: ShadowLevel, entry: ShadowPath, prefixes: readonly string[]): boolean {
  const slug = entry.slug ?? resolveSlugForPath(passEntryPaths(level, entry.path).sourcePath);
  return !!slug && slugUnderBoundPrefixes(prefixes, slug);
}

/** Why a remote caller left a visible path unsettled (design §5). */
export type RemoteUnsettledReason = 'drift' | 'bootstrap' | 'unproven_delete' | 'grant_scope';
export interface RemoteReconcile { committed: number; unsettled: Partial<Record<RemoteUnsettledReason, number>>; fix: Action }

/**
 * Design §5: a remote caller's ending. It admitted the one-sided work it could (`committed`), and leaves to the owner host
 * what only the host settles: two-sided paths (`drift`), legacy pages the host's sweep checks (`bootstrap`), deletions
 * without a proof (`unproven_delete`), and, for a slug-fenced grant, the stamp itself (`grant_scope`). Counts cover only
 * pages the grant sees; nothing here implies another writer.
 */
export function remoteReconcile(level: ShadowLevel, input: { committed: number; grantPrefixes: readonly string[] | null }): RemoteReconcile {
  const unsettled: RemoteReconcile['unsettled'] = {};
  const bump = (reason: RemoteUnsettledReason) => { unsettled[reason] = (unsettled[reason] ?? 0) + 1; };
  for (const entry of level.paths) {
    if (input.grantPrefixes && !grantSees(level, entry, input.grantPrefixes)) continue;
    const r = entry.result;
    if (r.cls === 'legacy_unverified') { bump('bootstrap'); continue; }
    if (r.settled || r.inFlight) continue;
    if (r.cls === 'delete_drift') bump('unproven_delete');
    else if (['drift', 'keep_db', 'deleted_edited', 'dirty', 'spelling', 'held'].includes(r.cls)) bump('drift');
  }
  if (input.grantPrefixes) unsettled.grant_scope = 1;
  const verify = { argv: ['gbrain', 'sync', 'status', '--source', level.sourceId, '--json'] };
  return { committed: input.committed, unsettled, fix: { argv: ['gbrain', 'sync', '--source', level.sourceId], consent: [], actor: 'user', requires_exclusive: false, verify,
    user_message: `Run gbrain sync --source ${level.sourceId} on the brain host that owns this source: it settles what a remote caller cannot (${Object.keys(unsettled).join(', ') || 'the converged stamp'}).`,
    why: `This remote sync committed ${input.committed} one-sided write(s). Holds, deletion markers, keep_db writes and the converged stamp are written only by the owner host's own sync, so the source is not stamped until it runs there.` } };
}

/** Once per pass: release the concept drift skips of pages the pass classified `matched` (§4). */
export async function finishPassApply(engine: BrainEngine, sourceId: string, state: PassApplyState): Promise<number> {
  return state.matchedSlugs.size ? releaseMatchedDriftSkips(engine, sourceId, state.matchedSlugs) : 0;
}

/** The pass row's telemetry counts of what the rounds applied. */
export function passApplyCounts(state: PassApplyState): Record<string, number> {
  const refused = Object.values(state.keepDb.refused).reduce((a, b) => a + b, 0);
  return { markers_retired: state.markersRetired, holds_file_gone: state.holds.file_gone, holds_tombstone_edited: state.holds.tombstone_edited,
    holds_purged_differs: state.holds.purged_differs, holds_settle_mismatch: state.holds.settle_mismatch, holds_origin_conflict: state.holds.origin_conflict, holds_page_identity_changed: state.holds.page_identity_changed, holds_uncommitted: state.holds.uncommitted, adopted: state.adopted, legacy_swept: state.swept.screened,
    legacy_recorded: state.swept.recorded, deletes_withheld: state.withheldCount, keep_db_admitted: state.keepDb.admitted, keep_db_pending: state.keepDb.pending,
    paused_keep_db: state.keepDb.paused, keep_db_refused: refused, held_deletions_applied: state.heldDeletions.applied, held_deletions_refused: state.heldDeletions.refused,
    skipped_symlink_dangling: state.dangling.skipped.size, released_symlink_dangling: state.dangling.released, ...(state.pausedRenames ? { paused_renames: state.pausedRenames } : {}) };
}
