/**
 * #14041: which of a pass's deletes are files that moved, so the page at the new path is a second copy and the old page
 * may still hold links, timeline entries and history the new one lacks.
 *
 * Sync follows a move when it happens. Versions before #13107 could withhold the old pages of a large move and import the
 * new files as fresh pages; `gbrain repair moved-pages` joins the pairs it can prove. A pair it can't prove, or one left when
 * the repair stopped, must not go just because the rest no longer reach a delete limit, so while a source has a withheld
 * record the pass keeps these pages (sync-pass-apply.ts) until they are joined, deleted by hand, or let go with the env valve.
 */
import type { BrainEngine } from '../engine.ts';
import type { ShadowLevel, ShadowPath } from './sync-pass.ts';
import { filterYielding } from './sync-yield.ts';
import { readDeletionProvenance } from './sync-origin-evidence.ts';
import { readMoveCandidates, readRenames } from './moved-pages.ts';

/** The path as the page records it, and the directory it is relative to. */
export function recordedPath(level: Pick<ShadowLevel, 'scope' | 'slugMode'>, gitPath: string): string {
  return level.slugMode === 'source-root' && level.scope ? gitPath.slice(level.scope.length + 1) : gitPath;
}

/** Of `deletes`, those whose file Git shows moved to a file sync reads, or whose history Git could not read. */
export async function movedDeletes(engine: BrainEngine, level: ShadowLevel, deletes: readonly ShadowPath[]): Promise<ShadowPath[]> {
  if (!deletes.length) return [];
  const root = level.slugMode === 'source-root' ? level.root : level.gitRoot;
  const present = new Set((await filterYielding(level.paths, entry => entry.state.level !== null)).map(entry => recordedPath(level, entry.path)));
  const leaving = deletes.map(entry => ({ entry, path: recordedPath(level, entry.path) }));
  const provenance = await readDeletionProvenance(root, leaving.map(item => item.path));
  const read = leaving.filter(item => item.entry.pageId !== null);
  const candidates = await readMoveCandidates(engine, { sourceId: level.sourceId, root,
    ghosts: read.map(item => ({ page_id: item.entry.pageId!, path: item.path, deletion: provenance.get(item.path) ?? { kind: 'unknown' } })) });
  const moved = new Set<string>(), open = new Map<string, string>();
  for (const { entry, path } of read) {
    const found = candidates.found.get(entry.pageId!) ?? [];
    if ((provenance.get(path)?.kind ?? 'unknown') === 'unknown' || candidates.unread.has(entry.pageId!)
      || found.some(candidate => present.has(candidate.path) && (candidate.match !== 'same_file_name' || candidate.linked === true))) moved.add(path);
    else open.set(path, path);
  }
  // A file renamed again since: follow each rename to the file that is there today.
  const seen = new Set(open.keys());
  for (let at = open; at.size;) {
    const where = await readDeletionProvenance(root, [...at.values()]);
    const next = new Map<string, string>();
    const renames = readRenames(root, [...at.values()].flatMap(path => { const deletion = where.get(path); return deletion?.kind === 'deleted_by_commit' ? [{ path, commit: deletion.commit }] : []; }));
    for (const [from, path] of at) {
      const target = renames.get(path);
      if (!target) continue;
      if (present.has(target)) moved.add(from);
      else if (!seen.has(target)) { seen.add(target); next.set(from, target); }
    }
    at = next;
  }
  return leaving.filter(item => moved.has(item.path)).map(item => item.entry);
}
