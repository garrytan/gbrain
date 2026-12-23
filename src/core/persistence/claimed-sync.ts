/**
 * #13375: classic sync of a folder gbrain claimed by itself. On PGLite the first save claims its folder
 * (unbound-source.ts `decideUnboundWrite`), and a brain made before managed writing became the default never activated it,
 * so refusing every claimed source (#6122) stopped sync for good after one save. With managed writing off, sync now
 * runs while it holds the claimed folder's writer lock, the lock a save publishes under, so neither reads or overwrites
 * the other's half-done work.
 *
 * Which claims still refuse: pre-activation-release.ts `classicSyncClaims`.
 */
import { existsSync } from 'node:fs';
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
import { keepingDeletions } from './sync-delete-tombstones.ts';

/** How long sync waits for a save that is publishing in the folder. */
const FOLDER_WAIT_MS = 10_000;

type ClaimedFolder = WorktreeBinding & { local_path: string; inferred: boolean };
class ClaimedMeanwhile extends Error {}

/**
 * Every folder a save claimed that a classic sync of `path` touches: the source's own, and any that contains `path` or
 * lies inside it. None when the source's own claim still refuses, so the legacy filesystem guard refuses the sync.
 */
async function claimedFolders(engine: BrainEngine, sourceId: string, path: string): Promise<ClaimedFolder[]> {
  const target = canonicalFilesystemPath(resolve(path));
  const folders = new Map<string, ClaimedFolder>();
  const claims = await classicSyncClaims(engine);
  if (claims.some(claim => claim.sourceId === sourceId && claim.refusal)) return [];
  for (const { sourceId: id, binding, refusal, inferred } of claims) {
    if (refusal || !binding?.local_path || !existsSync(binding.local_path)) continue;
    const root = canonicalFilesystemPath(binding.local_path);
    if (id === sourceId || containsPath(root, target) || containsPath(target, root)) {
      folders.set(binding.worktree_id, { ...binding, local_path: binding.local_path, inferred: inferred || folders.get(binding.worktree_id)?.inferred === true });
    }
  }
  return [...folders.values()].sort((a, b) => a.worktree_id < b.worktree_id ? -1 : 1);
}

/**
 * Runs `fn` holding the writer lock of every claimed folder the sync touches. A save that stopped half-way is finished
 * first, so sync never imports its file without its database half. `fn` calls `confirm` once it holds the source
 * filesystem lock: a first save claims its folder under that lock (ownership.ts `claimWorktree`), so a folder claimed
 * since the look here starts over with its writer lock, and no save can claim one before `fn` ends. A person's claim
 * (`gbrain sources writer claim`) doesn't wait for a running sync. Under a claim no record explains, the automatic purge
 * keeps what the sync deletes (sync-delete-tombstones.ts `keepingDeletions`).
 */
export async function withClaimedFolders<T>(engine: BrainEngine, sourceId: string, path: string, signal: AbortSignal | undefined, fn: (confirm: () => Promise<void>) => Promise<T>): Promise<T> {
  for (;;) {
    const folders = await claimedFolders(engine, sourceId, path);
    const confirm = async () => {
      if ((await claimedFolders(engine, sourceId, path)).some(folder => !folders.some(held => held.worktree_id === folder.worktree_id))) throw new ClaimedMeanwhile();
    };
    const locks: NativeLockHandle[] = [];
    try {
      for (const folder of folders) {
        const lock = await acquireWorktree(folder, FOLDER_WAIT_MS, signal, engine);
        if (lock) locks.push(lock);
        signal?.throwIfAborted();
        if (!lock) throw new SyncLockBusyError(`Another gbrain write is still saving in ${folder.local_path}, so nothing was synced. Run gbrain sync again in a moment.`, `gbrain-folder:${folder.worktree_id}`);
        await finishInterruptedSaves(engine, folder);
      }
      return folders.length ? await withFilesystemPublication(folders.map(folder => folder.local_path),
        () => keepingDeletions(folders.some(folder => folder.inferred), () => fn(confirm))) : await fn(confirm);
    } catch (error) {
      if (!(error instanceof ClaimedMeanwhile)) throw error;
    } finally { for (const lock of locks.reverse()) await lock.release(); }
  }
}

/** The outcomes that need the user's own file or staging decision, which `gbrain repair stuck-recovery` shows. */
const NEEDS_USER = new Set(['unexpected_file_bytes', 'unexpected_staging_bytes']);

async function finishInterruptedSaves(engine: BrainEngine, folder: WorktreeBinding): Promise<void> {
  for (const { id, recovery } of await (await engine.topologyStore()).unsettledRequests([], [folder.worktree_id])) {
    if (!recovery) continue;
    const row = await recoverPublication(engine, id, folder.owner_host_id!, true);
    if (!row.recovery) continue;
    const decide = NEEDS_USER.has(String(row.blocked_reason));
    throw opError('recovery_required', 'An interrupted save in this folder is not finished yet, so nothing was synced.',
      `A save of ${row.source_id}:${row.slug} stopped half-way and could not be finished now${row.blocked_reason ? ` (${row.blocked_reason})` : ''}. `
        + (decide ? 'Its file changed since, so the user chooses which version to keep: the command in fix shows both and changes nothing. Sync works again once that is settled.'
          : 'Run gbrain sync again in a moment; the command in fix shows the save.'),
      { fix: decide ? readFix('Shows the interrupted save, its file and the choices; changes no page or file.', { argv: ['gbrain', 'repair', 'stuck-recovery', '--source', row.source_id] })
        : readFix('Shows the source\'s unfinished saves, read-only.', { argv: ['gbrain', 'sources', 'writer', 'status', row.source_id, '--json'] }) });
  }
}
