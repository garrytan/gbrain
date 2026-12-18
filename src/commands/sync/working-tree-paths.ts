/**
 * Classic sync with the working tree (`--working-tree`, `sync.include_working_tree`, a detached HEAD) imports
 * uncommitted state, and a commit-only sync reads each file it imports from the checkout, uncommitted edits included;
 * the next sync diffs commits only. The paths whose pages a run left at uncommitted state are kept per source, so a
 * later sync that finds one back at its committed state (an edit discarded, a deleted file restored, an untracked file
 * removed) imports it again instead of answering `up_to_date` over the discarded state.
 */
import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../../core/engine.ts';
import type { SyncManifest } from '../../core/sync.ts';

const workingTreePathsKey = (sourceId: string) => `sync.working_tree_paths.${sourceId}`;

/** Every path a manifest names (both sides of a rename), Git-root relative. */
export function manifestPaths(manifest: SyncManifest): string[] {
  return [...manifest.added, ...manifest.modified, ...manifest.deleted, ...manifest.renamed.flatMap(r => [r.from, r.to])];
}

/** The paths an earlier run left at uncommitted state; a record that is not a JSON list of paths reads as none. */
export async function readWorkingTreePaths(engine: Pick<BrainEngine, 'getConfig'>, sourceId: string): Promise<string[]> {
  return recordedPaths(await engine.getConfig(workingTreePathsKey(sourceId)));
}

function recordedPaths(raw: string | null): string[] {
  if (raw === null) return [];
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  return Array.isArray(parsed) ? parsed.filter((p): p is string => typeof p === 'string') : [];
}

/** Records `paths` with the bookmark; a source that never held any writes nothing. */
export async function writeWorkingTreePaths(engine: Pick<BrainEngine, 'getConfig' | 'setConfig'>, sourceId: string, paths: readonly string[]): Promise<void> {
  const next = JSON.stringify([...new Set(paths)].sort());
  const current = await engine.getConfig(workingTreePathsKey(sourceId));
  if (current === next || (current === null && next === '[]')) return;
  await engine.setConfig(workingTreePathsKey(sourceId), next);
}

/**
 * The delta entry for a recorded path that is back at its committed state: re-import it when its file is there, delete
 * its page when it is gone. Only a missing file (ENOENT, ENOTDIR) counts as gone; any other error re-imports, which
 * reports it.
 */
export function restoredEntry(root: string, path: string): 'modified' | 'deleted' {
  try { lstatSync(join(root, path)); return 'modified'; } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR' ? 'deleted' : 'modified';
  }
}
