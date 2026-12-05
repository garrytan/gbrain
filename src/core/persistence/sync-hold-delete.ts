/**
 * #11057 (GST-5187): atomic cleanup of orphaned sync holds when a page is deleted,
 * plus checkout file-absence checks used by managed sync passes and sync unblock.
 *
 * Extracted from sync-holds.ts to stay within the module-size ratchet.
 */
import type { BrainEngine } from '../engine.ts';
import { readTreeBlobs } from './sync-blobs.ts';
import { readSyncFile, syncGitPath, type SyncDiscovery } from './sync-discovery.ts';
import { clearGitHold, GIT_HOLD_OP, type GitHoldRecord } from './sync-holds.ts';

type Exec = Pick<BrainEngine, 'executeRaw'>;

/**
 * Hold codes whose path cannot be matched against a Git tree or regular checkout path,
 * so file-absence checks must never auto-release them.
 */
export const UNSETTLEABLE_DELETION_HOLD_CODES: ReadonlySet<string> = new Set(['path_not_utf8', 'unsupported_path']);

/**
 * True when `path` is absent on disk (fail-closed: symlinks, unreadable files, and
 * non-ENOENT errors return false) and absent from Git HEAD.
 */
/** True only when readSyncFile confirms no entry (regular file, symlink, FIFO, or dir) exists at `root/rel`. */
function isAbsentOnDisk(root: string, rel: string): boolean {
  try { return readSyncFile(root, rel) === null; } catch { return false; } // silent-read-ok: fail closed — unreadable file, symlink, or oversized file keeps the hold
}

export function isFileGoneFromCheckout(context: Pick<SyncDiscovery, 'root' | 'gitRoot'>, path: string): boolean {
  if (!isAbsentOnDisk(context.root, path)) return false;
  const gitPath = syncGitPath(context, path);
  try { return !readTreeBlobs(context.gitRoot, 'HEAD', [gitPath]).has(gitPath); } catch { return false; } // silent-read-ok: fail closed — unreadable Git HEAD keeps the hold
}

export interface ClearDeletedPageHoldsInput {
  sourceId: string;
  incarnation: string;
  pageId: number;
  slug: string;
  /** Source-relative and/or git-root paths recorded for this page. */
  paths?: readonly string[];
  /** Canonical checkout root on this host, if available. */
  checkoutRoot?: string | null;
  /** True when coordinated publication removed `removedPath` (or verified expectedBeforeHash === null). */
  fileRemoved?: boolean;
  /** Source-relative path removed (or verified absent) by coordinated publication. */
  removedPath?: string | null;
}

/**
 * Atomically clears orphaned sync holds (`op_checkpoints` `sync-hold` rows) owned by a
 * page whose soft-delete or purge just committed inside `tx`, updating `sync-hold-summary`.
 *
 * Safety invariants:
 * - Zero-overhead no-op on repo-less brains or hold-free sources (returns 0 without locking summary).
 * - Never clears a hold bound to a different page_id.
 * - Never clears a hold if another live page in `sourceId` still claims its slug or path.
 * - Never clears a hold while its file (or symlink/unreadable entry) still exists on disk.
 */
export async function clearDeletedPageHolds(tx: Exec, input: ClearDeletedPageHoldsInput): Promise<number> {
  const uniquePaths = [...new Set((input.paths ?? []).filter(Boolean))];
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
    .filter(hold => hold.page_id === null || Number(hold.page_id) === input.pageId);
  if (!candidates.length) return 0;

  const otherSlugs = [...new Set(candidates.flatMap(h => h.slug ? [h.slug] : []))];
  const otherPaths = [...new Set(candidates.flatMap(h => [h.path, ...(h.source_path && h.source_path !== h.path ? [h.source_path] : [])]))];
  const liveClaimants = (otherSlugs.length || otherPaths.length)
    ? await tx.executeRaw<{ slug: string; source_path: string | null }>(
      `SELECT slug, source_path FROM pages
        WHERE source_id=$1 AND deleted_at IS NULL AND id <> $2::bigint
          AND (slug = ANY($3::text[]) OR source_path = ANY($4::text[]))`,
      [input.sourceId, input.pageId, otherSlugs, otherPaths],
    )
    : [];
  const claimedSlugs = new Set(liveClaimants.map(r => r.slug));
  const claimedPaths = new Set(liveClaimants.flatMap(r => r.source_path ? [r.source_path] : []));

  let cleared = 0;
  for (const hold of candidates) {
    if ((hold.slug !== null && claimedSlugs.has(hold.slug)) || claimedPaths.has(hold.path) || (hold.source_path && claimedPaths.has(hold.source_path))) {
      continue;
    }
    const removedByThisOp = input.fileRemoved === true && !!input.removedPath && hold.path === input.removedPath;
    if (!removedByThisOp) {
      if (!input.checkoutRoot || !isAbsentOnDisk(input.checkoutRoot, hold.path)) continue;
    }
    if (await clearGitHold(tx, { sourceId: input.sourceId, incarnation: input.incarnation, path: hold.path, observedAt: hold.observed_at })) {
      cleared++;
    }
  }
  return cleared;
}
