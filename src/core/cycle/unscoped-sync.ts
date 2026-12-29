import { isAbsolute, relative, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import type { PhaseResult } from '../cycle.ts';
import { realpathOrResolve } from '../path-confine.ts';
import { isWithinRoot } from '../sync-git.ts';

/**
 * What a cycle may sync from a folder that is no active source's own checkout. That sync names no source, so the files of
 * a registered checkout, archived ones included, would be stored a second time outside their source. `held`: the folder is
 * or lies inside a registered checkout, and the phase is skipped. `exclude`: the checkouts inside the folder, as globs.
 */
export async function planUnscopedSync(engine: BrainEngine, brainDir: string): Promise<{ held?: PhaseResult; exclude?: string[] }> {
  const dir = realpathOrResolve(brainDir);
  const checkouts = (await engine.listAllSources({ localPathOnly: true, includeArchived: true }))
    .filter(s => isAbsolute(s.local_path!)).map(s => ({ id: s.id, root: realpathOrResolve(s.local_path!) }));
  const owner = checkouts.filter(s => isWithinRoot(dir, s.root)).sort((a, b) => b.root.length - a.root.length)[0];
  if (owner) {
    return { held: {
      phase: 'sync', status: 'warn', duration_ms: 0,
      details: { reason: 'inside_registered_source', brain_dir: brainDir, registered_source: owner.id },
      summary: `sync skipped: ${brainDir} belongs to source ${owner.id} (${owner.root}) and is not an active source's own folder, so its pages would be stored again in another source; point the cycle at an active source's folder (gbrain sources list)`,
    } };
  }
  // #7630: with no matching source, a relative default local_path would leave this sync on the global anchors; refuse like sync does.
  await (await import('../sync-applicability.ts')).assertSyncAnchorAbsolute(engine, { sourceId: 'default' });
  const inside = checkouts.filter(s => isWithinRoot(s.root, dir));
  return inside.length ? { exclude: inside.map(s => relative(dir, s.root).split(sep).join('/') + '/**') } : {};
}
