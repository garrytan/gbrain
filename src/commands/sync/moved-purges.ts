/**
 * What was purged from a page is recorded under the page's name, so a file that moved must carry it to the new name before
 * anything imports the file there: the import drops only what was purged under its own name. This runs once, first, for every
 * move a classic sync knows (Git's confirmed renames and the renames a held file still owes), whatever becomes of the page
 * itself. A failure stops the sync before it imports or records anything, so the next sync starts from the same moves.
 */
import { relative } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import { serr } from '../../core/console-prefix.ts';
import { carryPurgeRecords } from '../../core/page-state/rename-alias.ts';
import { maintenanceTransaction } from '../../core/persistence/attribution.ts';
import { buildLosslessWorkingTreeManifest, computeLosslessSyncDelta, mergeSyncManifests } from '../../core/sync-delta.ts';
import { resolveSlugsForRemovedPaths } from '../../core/sync-git.ts';
import { confirmRenameIdentities } from '../../core/sync-rename-identity.ts';
import { resolveSlugForPath } from '../../core/sync.ts';
import { activeSlugsBySourcePath, slugLivenessOf, type SlugLiveness } from './rename-reconcile.ts';

/** One file that moved, in the paths pages record; `slug` names its old page when a hold recorded it. */
export interface FileMove { from: string; to: string; slug?: string }

export async function carryPurgesOfMoves(engine: BrainEngine, sourceId: string, all: readonly FileMove[], liveness: SlugLiveness): Promise<void> {
  const moves = all.filter(move => !move.from.startsWith('../'));
  if (!moves.length) return;
  const paths = [...new Set(moves.map(move => move.from))];
  const { slugs } = await resolveSlugsForRemovedPaths(engine, paths, sourceId);
  const recorded = await activeSlugsBySourcePath(engine, paths, sourceId);
  const pairs = moves.flatMap(({ from, to, slug }) => {
    const newSlug = resolveSlugForPath(to);
    // The page of the old path, the one a hold named, and any other page recorded there that no file of its own keeps.
    const old = new Set([slugs.get(from), slug]);
    for (const name of recorded.get(from) ?? []) if (!old.has(name) && liveness(name, from) !== 'live') old.add(name);
    return newSlug ? [...old].filter((name): name is string => !!name && name !== newSlug).map(name => [name, newSlug] as const) : [];
  });
  if (pairs.length) await maintenanceTransaction(engine, tx => carryPurgeRecords(tx, sourceId, pairs));
}

/** Full sync: the walk imports files one by one and sees no rename, so the moves since the bookmark come from Git. */
export async function carryPurgesBeforeFullSync(engine: BrainEngine, input: { sourceId: string; gitRoot: string; pathRoot: string; from: string | null; to: string; owed: readonly FileMove[] }): Promise<void> {
  const { sourceId, gitRoot, pathRoot, from, to } = input;
  const prefix = relative(gitRoot, pathRoot).replace(/\\/g, '/');
  const pathOf = (path: string) => !prefix ? path : path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : `../${path}`;
  const delta = from ? await computeLosslessSyncDelta(gitRoot, from, to) : null;
  if (delta?.status === 'unavailable') serr(`[sync] the changes since ${from!.slice(0, 8)} can't be read (${delta.reason}), so this full sync can't tell which files were renamed.`);
  const known: FileMove[] = [];
  if (from && delta?.status === 'ok') {
    const confirm = (base: string, target: string | null, manifest: Parameters<typeof confirmRenameIdentities>[4]) =>
      confirmRenameIdentities(engine, gitRoot, base, target, manifest, { sourceId, sourcePathOf: pathOf, holdUnreadable: true });
    const committed = await confirm(from, to, delta.manifest);
    const tree = await buildLosslessWorkingTreeManifest(gitRoot).catch((error: unknown) => {
      serr(`[sync] the uncommitted changes can't be read (${error instanceof Error ? error.message.split('\n')[1] || error.message : String(error)}), so this full sync can't tell which files were moved without a commit.`);
      return null;
    });
    const merged = tree ? mergeSyncManifests(committed, await confirm('HEAD', null, tree.manifest)) : committed;
    known.push(...merged.renamed.map(move => ({ from: pathOf(move.from), to: pathOf(move.to) })).filter(move => !move.to.startsWith('../')));
  }
  await carryPurgesOfMoves(engine, sourceId, [...known, ...input.owed], slugLivenessOf(gitRoot, from ?? undefined, pathOf));
}
