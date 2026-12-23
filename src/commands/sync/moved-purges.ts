/**
 * What was purged from a page is recorded under the page's name, so a file that moved must carry it to the new name before
 * anything imports the file there: the import drops only what was purged under its own name. This runs once, first, for every
 * move a classic sync knows (Git's confirmed renames and the renames a held file still owes), whatever becomes of the page
 * itself. A failure stops the sync before it imports or records anything, so the next sync starts from the same moves.
 */
import { join, relative } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import { serr } from '../../core/console-prefix.ts';
import { carryPurgeRecords, purgedSlugs } from '../../core/page-state/rename-alias.ts';
import { maintenanceTransaction } from '../../core/persistence/attribution.ts';
import { buildLosslessWorkingTreeManifest, computeLosslessSyncDelta, mergeSyncManifests } from '../../core/sync-delta.ts';
import { resolveSlugsForRemovedPaths } from '../../core/sync-git.ts';
import { confirmRenameIdentities } from '../../core/sync-rename-identity.ts';
import { resolveSlugForPath } from '../../core/sync.ts';
import { holdRenameDestination, importTarget, owedMoves, type LegacyHolds } from './holds.ts';
import { activeSlugsBySourcePath, slugLivenessOf, type SlugLiveness } from './rename-reconcile.ts';

/** One file that moved, in the paths pages record. */
export interface FileMove { from: string; to: string }

export async function carryPurgesOfMoves(engine: BrainEngine, input: { sourceId: string; root: string; moves: readonly FileMove[]; holds: LegacyHolds | null; liveness: SlugLiveness; full?: boolean }): Promise<void> {
  const { sourceId, root, holds, liveness } = input;
  const moves = input.moves.filter(move => !move.from.startsWith('../'));
  if (!moves.length) return;
  const owed = owedMoves(holds);
  const paths = [...new Set([...moves, ...owed].map(move => move.from))];
  const { slugs } = await resolveSlugsForRemovedPaths(engine, paths, sourceId);
  const recorded = await activeSlugsBySourcePath(engine, paths, sourceId);
  // A full sync's walk doesn't see what moved, so a file it would hold is held here, with its move, as an incremental sync holds it.
  if (input.full) for (const { from, to } of moves) {
    if (owed.some(move => move.to === to) || importTarget(root, to).imports) continue;
    const first = owed.find(move => move.to === from);
    await holdRenameDestination(engine, holds, { from: first?.from ?? from, to, filePath: join(root, to), oldSlug: first?.slug ?? slugs.get(from) });
  }
  // The page of the old path, any other page recorded there that no file of its own keeps, and the page a hold named for this path or for the one before it.
  const oldNames = (from: string, seen: string[] = []): Array<string | undefined> => seen.includes(from) ? [] : [slugs.get(from),
    ...(recorded.get(from) ?? []).filter(name => name !== slugs.get(from) && (owed.some(move => move.slug === name) || liveness(name, from) !== 'live')),
    ...owed.flatMap(move => move.from === from ? [move.slug] : move.to === from ? [move.slug, ...oldNames(move.from, [...seen, from])] : [])];
  const pairs = moves.flatMap(({ from, to }) => [...new Set(oldNames(from))].flatMap(name => name ? [{ name, to }] : []));
  if (!pairs.length) return;
  await maintenanceTransaction(engine, async tx => {
    const purged = await purgedSlugs(tx, sourceId, pairs.map(({ name, to }) => [name, resolveSlugForPath(to) || to] as const));
    const carried: Array<readonly [string, string]> = [];
    for (const { name, to } of pairs.filter(pair => purged.has(pair.name))) {
      const target = importTarget(root, to);
      // A file this sync will hold keeps its move in the hold, and carries the purge once it imports.
      if (!target.imports && holds?.active && (owed.some(move => move.to === to) || await tx.getPage(name, { sourceId }))) continue;
      if (target.slug && target.slug !== name) carried.push([name, target.slug]);
    }
    if (carried.length) await carryPurgeRecords(tx, sourceId, carried);
  });
}

/** Full sync: the walk imports files one by one and sees no rename, so the moves since the bookmark come from Git. `walked` lists the files it will import. */
export async function carryPurgesBeforeFullSync(engine: BrainEngine, input: { sourceId: string; gitRoot: string; pathRoot: string; from: string | null; to: string; holds: LegacyHolds | null; walked: () => ReadonlySet<string> }): Promise<void> {
  const { sourceId, gitRoot, pathRoot, from, to, holds } = input;
  const prefix = relative(gitRoot, pathRoot).replace(/\\/g, '/');
  const pathOf = (path: string) => !prefix ? path : path.startsWith(`${prefix}/`) ? path.slice(prefix.length + 1) : `../${path}`;
  const delta = from ? await computeLosslessSyncDelta(gitRoot, from, to) : null;
  if (delta?.status === 'unavailable') serr(`[sync] the changes since ${from!.slice(0, 8)} can't be read (${delta.reason}), so this full sync can't tell which files were renamed.`);
  const moves: FileMove[] = owedMoves(holds);
  if (from && delta?.status === 'ok') {
    const confirm = (base: string, target: string | null, manifest: Parameters<typeof confirmRenameIdentities>[4], movedFrom?: ReadonlyMap<string, string>) =>
      confirmRenameIdentities(engine, gitRoot, base, target, manifest, { sourceId, sourcePathOf: pathOf, holdUnreadable: true, movedFrom });
    const committed = await confirm(from, to, delta.manifest);
    const tree = await buildLosslessWorkingTreeManifest(gitRoot).catch((error: unknown) => {
      serr(`[sync] the uncommitted changes can't be read (${error instanceof Error ? error.message.split('\n')[1] || error.message : String(error)}), so this full sync can't tell which files were moved without a commit.`);
      return null;
    });
    const merged = tree ? mergeSyncManifests(committed, await confirm('HEAD', null, tree.manifest, new Map(committed.renamed.map(move => [move.to, move.from])))) : committed;
    moves.unshift(...merged.renamed.map(move => ({ from: pathOf(move.from), to: pathOf(move.to) })));
  }
  if (!moves.length) return;
  const walked = input.walked();
  await carryPurgesOfMoves(engine, { sourceId, root: pathRoot, moves: moves.filter(move => walked.has(move.to)), holds, liveness: slugLivenessOf(gitRoot, from ?? undefined, pathOf), full: true });
}
