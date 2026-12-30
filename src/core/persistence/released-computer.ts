/**
 * A computer that was reported lost with `gbrain sources writer release --lost-owner` and came back: its folders are not
 * connected any more, so what is edited there never reaches the brain, while its saves still work. The release ran on
 * another computer, so this one says it when someone syncs or runs `gbrain doctor`, for as long as the folder is there.
 */
import { existsSync } from 'node:fs';
import type { BrainEngine } from '../engine.ts';
import { releasesOf } from '../engine-sql/lost-owner.ts';
import { existingHostIdFor } from './identity.ts';

export async function releasedComputer(engine: BrainEngine): Promise<{ folders: Array<{ source_id: string; path: string }>; released_at: string; message: string } | null> {
  const host = existingHostIdFor(engine);
  if (!host) return null;
  for (const release of await releasesOf(engine, host)) {
    // The record names a path for each source, unless one of them had none; then the pairs are unknown.
    const paired = release.held.length === release.roots.length;
    const folders = release.loose.flatMap(source_id => {
      const path = paired ? release.roots[release.held.indexOf(source_id)] : release.roots.find(root => existsSync(root));
      return path && existsSync(path) ? [{ source_id, path }] : [];
    });
    if (!folders.length) continue;
    const released_at = new Date(release.released_at).toISOString(), more = folders.length > 3 ? ` and ${folders.length - 3} more` : '';
    return { folders, released_at, message: `This computer was reported lost on ${released_at.slice(0, 10)}, so its folders are not connected to the brain any more: ${folders.slice(0, 3).map(f => `${f.path} (source ${f.source_id})`).join(', ')}${more}. `
      + 'Files changed there do not reach the brain. Saves through gbrain do; they stay in the database. '
      + `To connect a folder again, ask the user, then preview gbrain sources writer claim ${folders[0]!.source_id} --path ${folders[0]!.path} --dry-run (docs/guides/move-to-postgres.md#lost-computer).` };
  }
  return null;
}
