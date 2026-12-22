/**
 * #13375: classic sync of a folder gbrain claimed by itself. On PGLite the first save claims its folder
 * (unbound-source.ts `decideUnboundWrite`), and a brain made before managed writing became the default never activated it,
 * so refusing every claimed source (#6122) stopped sync for good after one save. With managed writing off, sync now
 * runs while it holds the claimed folder's writer lock, the lock a save publishes under, so neither reads or overwrites
 * the other's half-done work.
 *
 * A claim still refuses when a person made it (`sources writer claim`, recorded in `DELIBERATE_CLAIMS_KEY`), on
 * Postgres (where a save never claims by itself), and when another host owns the folder.
 */
import { resolve } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { SyncLockBusyError } from '../sync-lock.ts';
import { recoverPublication } from './coordinator.ts';
import { withFilesystemPublication } from './filesystem-guard.ts';
import type { NativeLockHandle } from './native-lock.ts';
import { acquireWorktree, containsPath, type WorktreeBinding } from './ownership.ts';
import { classicSyncClaims } from './pre-activation-release.ts';
import { canonicalFilesystemPath } from './root-registry.ts';

/** How long sync waits for a save that is publishing in the folder. */
const FOLDER_WAIT_MS = 10_000;

/**
 * Runs `fn` holding the writer lock of every claimed folder a classic sync of `path` touches: the source's own, and any
 * that contains `path` or lies inside it. A save that stopped half-way is finished first, so sync never imports its file
 * without its database half.
 */
export async function withClaimedFolders<T>(engine: BrainEngine, sourceId: string, path: string, signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
  const target = canonicalFilesystemPath(resolve(path));
  const folders = new Map<string, WorktreeBinding & { local_path: string }>();
  for (const { sourceId: id, binding, refusal } of await classicSyncClaims(engine)) {
    if (refusal || !binding?.local_path) continue;
    const root = canonicalFilesystemPath(binding.local_path);
    if (id === sourceId || containsPath(root, target) || containsPath(target, root)) folders.set(binding.worktree_id, { ...binding, local_path: binding.local_path });
  }
  if (!folders.size) return fn();
  const locks: NativeLockHandle[] = [];
  try {
    for (const folder of [...folders.values()].sort((a, b) => a.worktree_id < b.worktree_id ? -1 : 1)) {
      const lock = await acquireWorktree(folder, FOLDER_WAIT_MS, signal, engine, { identity: 'reservation' });
      if (lock) locks.push(lock);
      signal?.throwIfAborted();
      if (!lock) throw new SyncLockBusyError(`Another gbrain write is still saving in ${folder.local_path}, so nothing was synced. Run gbrain sync again in a moment.`, `gbrain-folder:${folder.worktree_id}`);
      await finishInterruptedSaves(engine, folder);
    }
    return await withFilesystemPublication([...folders.values()].map(folder => folder.local_path), fn);
  } finally { for (const lock of locks.reverse()) await lock.release(); }
}

/** The outcomes that need the user's own file or staging decision; the save stays recorded and its file is the user's edit. */
const NEEDS_USER = new Set(['unexpected_file_bytes', 'unexpected_staging_bytes']);

async function finishInterruptedSaves(engine: BrainEngine, folder: WorktreeBinding): Promise<void> {
  for (const { id, recovery } of await (await engine.topologyStore()).unsettledRequests([], [folder.worktree_id])) {
    if (!recovery) continue;
    const row = await recoverPublication(engine, id, folder.owner_host_id!, true);
    if (!row.recovery || NEEDS_USER.has(String(row.blocked_reason))) continue;
    throw opError('recovery_required', 'An interrupted save in this folder is not finished yet, so nothing was synced.',
      `A save of ${row.source_id}:${row.slug} stopped half-way and could not be finished now${row.blocked_reason ? ` (${row.blocked_reason})` : ''}. Run gbrain sync again in a moment; the command in fix shows the save.`,
      { fix: readFix('Shows the source\'s unfinished saves, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', row.source_id, '--json'] }) });
  }
}
