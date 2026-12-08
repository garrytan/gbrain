/**
 * #11057 (GST-5187): atomic cleanup of orphaned sync holds when a page is deleted,
 * canonical claimant checks for absent files, and batched checkout file-absence checks
 * used by managed sync passes and sync unblock.
 *
 * Extracted from sync-holds.ts to stay within the module-size ratchet.
 */
import { basename, join } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { hardenedGitSync } from '../hardened-git.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { resolveSlugForPath } from '../sync.ts';
import { scannerSlugRootMode } from '../write-through.ts';
import { absentCanonicalPath, findLiveFileClaimants, recordedReconcilePath } from './file-claims.ts';
import { readTreeBlobs } from './sync-blobs.ts';
import { isExistingSyncRoot, syncFilePath, syncGitPath, type SyncDiscovery } from './sync-discovery.ts';
import { PAGE_BODY_FAULT_CODES } from './sync-fault-class.ts';
import { clearGitHold, GIT_HOLD_OP, type GitHoldRecord } from './sync-holds.ts';

type Exec = Pick<BrainEngine, 'executeRaw' | 'readSourceMaxPageId' | 'listFileClaimCandidates'>;

/**
 * Hold codes whose path cannot be matched against a Git tree or regular checkout path,
 * so file-absence checks must never auto-release them.
 */
export const UNSETTLEABLE_DELETION_HOLD_CODES: ReadonlySet<string> = new Set(['path_not_utf8', 'unsupported_path']);

/** GBRA-133 / #11057: a held path whose file is gone from the level and the disk (sync-pass.ts `deletionCandidates`). */
export interface DeletionCandidate { path: string; source_path?: string; page_id: number | null; slug: string | null }

/** Optional checkout context used to run canonical file-claimant resolution on absent paths. */
export interface HoldClaimantContext { root: string; slugMode: 'git-root' | 'source-root' }

const GIT_PROBE_LIMITS = { timeoutMs: 10_000, maxBytes: 1024 * 1024 };

/** True only when `root` exists and stat-only confined lookup confirms ENOENT at `root/rel` (never reads file bytes). */
function isAbsentOnDisk(root: string, rel: string): boolean {
  if (!isExistingSyncRoot(root)) return false;
  try { return syncFilePath(root, rel) === null; } catch { return false; } // silent-read-ok: fail closed — unreadable file, symlink, directory, or oversized file keeps the hold
}

/**
 * Batched checkout absence check: filters by stat-only disk absence first, pins Git HEAD once,
 * and checks all disk-absent paths in one chunked `readTreeBlobs` call (never one git process per file).
 */
export function pathsGoneFromCheckout(context: Pick<SyncDiscovery, 'root' | 'gitRoot'>, paths: readonly string[]): Set<string> {
  if (!paths.length || !isExistingSyncRoot(context.root) || !context.gitRoot) return new Set();
  const diskAbsent = [...new Set(paths)].filter(path => isAbsentOnDisk(context.root, path));
  if (!diskAbsent.length) return new Set();
  // Fail closed when rev-parse fails: an unmounted volume leaves an empty directory with no .git; sync holds exist only for Git checkouts.
  const top = hardenedGitSync(context.gitRoot, ['rev-parse', '--show-toplevel'], GIT_PROBE_LIMITS);
  if (!top.ok) return new Set();
  const head = hardenedGitSync(context.gitRoot, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], GIT_PROBE_LIMITS);
  if (!head.ok) return head.reason === 'exit' && head.status === 1 ? new Set(diskAbsent) : new Set();
  const commit = head.stdout.toString('utf8').trim();
  if (!commit) return new Set();
  const gitRoot = (() => { try { return absentCanonicalPath(top.stdout.toString('utf8').trim()); } catch { return context.gitRoot; } })(); // silent-read-ok: fallback to configured gitRoot
  try {
    const byGitPath = diskAbsent.map(path => ({ path, gitPath: syncGitPath({ root: context.root, gitRoot }, path) }));
    const present = readTreeBlobs(gitRoot, commit, [...new Set(byGitPath.map(entry => entry.gitPath))]);
    return new Set(byGitPath.filter(entry => !present.has(entry.gitPath)).map(entry => entry.path));
  } catch { // silent-read-ok: fail closed — unreadable checkout or Git HEAD keeps holds
    return new Set();
  }
}

export function isFileGoneFromCheckout(context: Pick<SyncDiscovery, 'root' | 'gitRoot'>, path: string): boolean {
  return pathsGoneFromCheckout(context, [path]).has(path);
}

/** True when any other live page claims `path` canonically (by normalized source_path, subdir prefix, or file: URI). Fails closed on error. */
async function hasCanonicalFileClaimant(
  tx: Exec,
  input: { sourceId: string; excludePageId: number; path: string; context: HoldClaimantContext },
): Promise<boolean> {
  if (!isExistingSyncRoot(input.context.root)) return true;
  const absPath = join(input.context.root, ...input.path.split('/'));
  if (!isWriteTargetContained(absPath, input.context.root)) return true;
  let canonicalPath: string;
  try { canonicalPath = absentCanonicalPath(absPath); }
  catch { return true; } // silent-read-ok: fail closed — unverifiable canonical path keeps the hold
  try {
    const claimants = await findLiveFileClaimants(tx, {
      sourceId: input.sourceId,
      slug: input.path,
      pageId: input.excludePageId,
      root: input.context.root,
      mode: input.context.slugMode,
      path: absPath,
      canonicalPath,
      recordedUri: null,
      absent: true,
      includeNonMarkdown: true,
    });
    return claimants.length > 0;
  } catch {
    return true; // silent-read-ok: fail closed — unreadable candidate origin keeps the hold
  }
}

function candidateDerivedSlugs(candidate: Pick<DeletionCandidate, 'path' | 'source_path'>): string[] {
  const out = new Set<string>();
  const add = (p: string | undefined) => {
    if (!p) return;
    const slug = resolveSlugForPath(p);
    if (slug) out.add(slug);
  };
  add(candidate.path);
  add(candidate.source_path);
  return [...out];
}

/**
 * GBRA-133 / #11057: candidates whose page is no longer live (no live page matches its id, slug,
 * recorded source_path, derived null-origin slug, or canonical file origin via file-claims.ts),
 * so the stamp releases the hold.
 */
function pathBasenames(paths: readonly string[]): string[] {
  return [...new Set(paths.map(p => basename(p.replace(/\\/g, '/'))).filter(Boolean))];
}

function matchesWithheldOrigin(
  rows: ReadonlyArray<{ slug: string; withheld_source_path: string | null }>,
  targetPath: string,
  targetSourcePath: string | undefined,
  context: HoldClaimantContext | null,
): boolean {
  const withheld = rows.filter(r => r.withheld_source_path);
  if (!withheld.length) return false;
  if (withheld.some(r => r.withheld_source_path === targetPath || (targetSourcePath !== undefined && r.withheld_source_path === targetSourcePath))) return true;
  if (!context) return false;
  if (!isExistingSyncRoot(context.root)) return true;
  const targetAbs = join(context.root, ...targetPath.split('/'));
  if (!isWriteTargetContained(targetAbs, context.root)) return true;
  let targetCanonical: string;
  try { targetCanonical = absentCanonicalPath(targetAbs); }
  catch { return true; } // silent-read-ok: fail closed — unverifiable target path keeps the hold
  for (const row of withheld) {
    const candidateAbs = recordedReconcilePath(context.root, { slug: row.slug, source_path: row.withheld_source_path, source_uri: null }, context.slugMode, true);
    if (!candidateAbs || !isWriteTargetContained(candidateAbs, context.root)) continue;
    try {
      if (absentCanonicalPath(candidateAbs) === targetCanonical) return true;
    } catch { // silent-read-ok: fail closed — unverifiable withheld origin keeps the hold
      return true;
    }
  }
  return false;
}

export async function settledDeletionHolds(
  tx: Exec,
  sourceId: string,
  candidates: readonly DeletionCandidate[] | undefined,
  context?: HoldClaimantContext,
): Promise<string[]> {
  if (!candidates?.length) return [];
  const rawPaths = [...new Set(candidates.flatMap(c => [c.path, ...(c.source_path && c.source_path !== c.path ? [c.source_path] : [])]))];
  const baseNames = pathBasenames(rawPaths);
  const derivedSlugs = [...new Set(candidates.flatMap(candidateDerivedSlugs))];
  const liveSlugs = [...new Set([...candidates.flatMap(c => c.slug == null ? [] : [c.slug]), ...derivedSlugs])];
  const live = await tx.executeRaw<{ id: string; slug: string; source_path: string | null; source_uri: string | null; withheld_source_path: string | null }>(
    `SELECT id::text AS id, slug, source_path, source_uri, withheld_source_path FROM pages
      WHERE source_id=$1 AND deleted_at IS NULL
        AND (id = ANY($2::bigint[]) OR slug = ANY($3::text[]) OR source_path = ANY($4::text[])
          OR (withheld_source_path IS NOT NULL AND regexp_replace(replace(btrim(withheld_source_path), chr(92), '/'), '^.*/', '') = ANY($5::text[])))`,
    [sourceId, candidates.flatMap(c => c.page_id == null ? [] : [c.page_id]), liveSlugs, rawPaths, baseNames],
  );
  const ids = new Set(live.map(r => r.id));
  const slugs = new Set(live.map(r => r.slug));
  const nullOriginSlugs = new Set(live.filter(r => !r.source_path && !r.source_uri && !r.withheld_source_path).map(r => r.slug));
  const sp = new Set(live.flatMap(r => r.source_path ? [r.source_path] : []));
  const survivors = candidates.filter(c =>
    (c.page_id == null || !ids.has(String(c.page_id)))
    && (c.slug == null || !slugs.has(c.slug))
    && !sp.has(c.path)
    && (!c.source_path || !sp.has(c.source_path))
    && !candidateDerivedSlugs(c).some(s => nullOriginSlugs.has(s))
    && !matchesWithheldOrigin(live, c.path, c.source_path, context ?? null),
  );
  if (!survivors.length || !context) return survivors.map(c => c.path);
  const settled: string[] = [];
  for (const c of survivors) {
    // Recheck stat-only disk absence at settlement time so a file restored after discovery keeps its hold.
    if (!isAbsentOnDisk(context.root, c.path)) continue;
    if (await hasCanonicalFileClaimant(tx, { sourceId, excludePageId: 0, path: c.path, context })) continue;
    settled.push(c.path);
  }
  return settled;
}

/**
 * #11057: fast orphan-hold pre-screen for `unblockSync`.
 * Eliminates holds with live pages in one SQL query before touching disk or Git,
 * then checks stat-only disk absence + one batched Git HEAD check + full canonical claimants (including withheld origins).
 */
export async function findSettledOrphanHolds(
  engine: BrainEngine,
  sourceId: string,
  context: Pick<SyncDiscovery, 'root' | 'gitRoot'>,
  holds: readonly GitHoldRecord[],
): Promise<Set<string>> {
  const candidates: DeletionCandidate[] = holds
    .filter(hold => !UNSETTLEABLE_DELETION_HOLD_CODES.has(hold.code))
    .filter(hold => !(hold.code === 'page_write_failed' && PAGE_BODY_FAULT_CODES.has(hold.meta.write_failure?.code ?? '')))
    .map(hold => ({ path: hold.path, source_path: hold.source_path, page_id: hold.page_id ?? null, slug: hold.slug ?? null }));
  if (!candidates.length) return new Set();
  const nonLivePaths = new Set(await settledDeletionHolds(engine, sourceId, candidates));
  if (!nonLivePaths.size) return new Set();
  const gone = pathsGoneFromCheckout(context, [...nonLivePaths]);
  if (!gone.size) return new Set();
  const goneCandidates = candidates.filter(c => gone.has(c.path));
  const claimantContext: HoldClaimantContext = { root: context.root, slugMode: await scannerSlugRootMode(engine, sourceId, context.root) };
  return new Set(await settledDeletionHolds(engine, sourceId, goneCandidates, claimantContext));
}

export interface ClearDeletedPageHoldsInput {
  sourceId: string;
  incarnation: string;
  pageId: number;
  slug: string;
  /** Source-relative and/or git-root paths recorded for this page. */
  paths?: readonly string[];
  /** Canonical checkout root on this verified owner host, if available. */
  checkoutRoot?: string | null;
  /** Git repository root containing `checkoutRoot`, if available. */
  gitRoot?: string | null;
  /** Slug root mode for canonical claimant resolution; resolved lazily when omitted. */
  slugMode?: 'git-root' | 'source-root';
  /** True only when this write actually removed `removedPath` via filesystem publication (never on noop). */
  fileRemoved?: boolean;
  /** Source-relative path removed by this delete operation, when `fileRemoved` is true. */
  removedPath?: string | null;
}

/**
 * Clears orphaned `op_checkpoints` sync-hold rows (and updates `sync-hold-summary` via `clearGitHold`)
 * inside the same transaction that soft-deletes or purges a page.
 *
 * Safety invariants:
 * - Never clears holds owned by another live page (checked by slug, path, derived null-origin slug,
 *   and canonical file-claims.ts resolution covering `./`, subdirectory prefixes, and `file:` URIs).
 * - Never clears `path_not_utf8` or `unsupported_path` holds.
 * - For holds not removed by this operation's filesystem publication, fails closed unless the verified
 *   owner checkout root exists on disk and the path is confirmed absent from disk and Git HEAD.
 * - No-ops cleanly on repo-less brains or sources with no matching holds.
 */
export async function clearDeletedPageHolds(tx: BrainEngine, input: ClearDeletedPageHoldsInput): Promise<number> {
  const uniquePaths = [...new Set((input.paths ?? []).filter((p): p is string => typeof p === 'string' && p.length > 0))];
  const rows = await tx.executeRaw<{ record: GitHoldRecord }>(
    `SELECT completed_keys->0 AS record
      FROM op_checkpoints
      WHERE op=$1
        AND completed_keys->0->>'source_id'=$2
        AND completed_keys->0->>'incarnation'=$3
        AND (
          completed_keys->0->>'page_id'=$4
          OR (
            (completed_keys->0->>'page_id' IS NULL OR completed_keys->0->>'page_id'='')
            AND (
              completed_keys->0->>'slug'=$5
              OR completed_keys->0->>'path'=ANY($6::text[])
              OR completed_keys->0->>'source_path'=ANY($6::text[])
            )
          )
        )`,
    [GIT_HOLD_OP, input.sourceId, input.incarnation, String(input.pageId), input.slug, uniquePaths],
  );
  if (!rows.length) return 0;

  const candidates = rows
    .map(row => row.record)
    .filter(hold => !UNSETTLEABLE_DELETION_HOLD_CODES.has(hold.code))
    .filter(hold => hold.page_id == null || Number(hold.page_id) === input.pageId);
  if (!candidates.length) return 0;

  const otherSlugs = [...new Set([
    ...candidates.flatMap(h => h.slug ? [h.slug] : []),
    ...candidates.flatMap(candidateDerivedSlugs),
  ])];
  const otherPaths = [...new Set(candidates.flatMap(h => [h.path, ...(h.source_path && h.source_path !== h.path ? [h.source_path] : [])]))];
  const otherBaseNames = pathBasenames(otherPaths);
  const liveClaimants = (otherSlugs.length || otherPaths.length)
    ? await tx.executeRaw<{ slug: string; source_path: string | null; source_uri: string | null; withheld_source_path: string | null }>(
      `SELECT slug, source_path, source_uri, withheld_source_path FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND id <> $2::bigint
          AND (slug = ANY($3::text[]) OR source_path = ANY($4::text[])
            OR (withheld_source_path IS NOT NULL AND regexp_replace(replace(btrim(withheld_source_path), chr(92), '/'), '^.*/', '') = ANY($5::text[])))`,
      [input.sourceId, input.pageId, otherSlugs, otherPaths, otherBaseNames],
    )
    : [];
  const claimedSlugs = new Set(liveClaimants.map(r => r.slug));
  const claimedNullOriginSlugs = new Set(liveClaimants.filter(r => !r.source_path && !r.source_uri && !r.withheld_source_path).map(r => r.slug));
  const claimedPaths = new Set(liveClaimants.flatMap(r => r.source_path ? [r.source_path] : []));

  const nonRemovedPaths = candidates
    .filter(hold => !(input.fileRemoved === true && !!input.removedPath && hold.path === input.removedPath))
    .map(hold => hold.path);
  const goneNonRemoved = nonRemovedPaths.length && input.checkoutRoot
    ? pathsGoneFromCheckout({ root: input.checkoutRoot, gitRoot: input.gitRoot ?? input.checkoutRoot }, nonRemovedPaths)
    : new Set<string>();
  const claimantContext: HoldClaimantContext | null = input.checkoutRoot && isExistingSyncRoot(input.checkoutRoot)
    ? { root: input.checkoutRoot, slugMode: input.slugMode ?? await scannerSlugRootMode(tx, input.sourceId, input.checkoutRoot) }
    : null;

  let cleared = 0;
  for (const hold of candidates) {
    if (
      (hold.slug != null && claimedSlugs.has(hold.slug))
      || claimedPaths.has(hold.path)
      || (hold.source_path && claimedPaths.has(hold.source_path))
      || candidateDerivedSlugs(hold).some(s => claimedNullOriginSlugs.has(s))
      || matchesWithheldOrigin(liveClaimants, hold.path, hold.source_path, claimantContext)
    ) {
      continue;
    }
    const removedByThisOp = input.fileRemoved === true && !!input.removedPath && hold.path === input.removedPath;
    if (!removedByThisOp && !goneNonRemoved.has(hold.path)) continue;
    if (claimantContext && await hasCanonicalFileClaimant(tx, { sourceId: input.sourceId, excludePageId: input.pageId, path: hold.path, context: claimantContext })) {
      continue;
    }
    if (await clearGitHold(tx, { sourceId: input.sourceId, incarnation: input.incarnation, path: hold.path, observedAt: hold.observed_at })) {
      cleared++;
    }
  }
  return cleared;
}
