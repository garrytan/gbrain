/**
 * #14041: which of a pass's deletes are files that moved, so the page at the new path is a second copy and the old page
 * may still hold links, timeline entries and history the new one lacks.
 *
 * Sync follows a move when it happens. Versions before #13107 could withhold the old pages of a large move and import the
 * new files as fresh pages; `gbrain repair moved-pages` joins the pairs it can prove. A pair it can't prove, or one left when
 * the repair stopped, must not go just because the rest no longer reach a delete limit. So while a source has a withheld
 * record, a page goes only when Git answers every question about its file and shows that it was deleted and never moved;
 * the pass keeps the others (sync-pass-apply.ts) until they are joined, deleted by hand, or let go with the env valve.
 */
import type { BrainEngine } from '../engine.ts';
import type { ShadowLevel, ShadowPath } from './sync-pass.ts';
import { readDeletionProvenance } from './sync-origin-evidence.ts';
import { readMoveCandidates, readRenames } from './moved-pages.ts';

/** The path as the page records it. */
export function recordedPath(level: Pick<ShadowLevel, 'scope' | 'slugMode'>, gitPath: string): string {
  return level.slugMode === 'source-root' && level.scope ? gitPath.slice(level.scope.length + 1) : gitPath;
}

/** `here`: its content or a renamed file is in HEAD; `unread`: Git could not say; `gone`: deleted, not moved; else the path it was renamed to. */
type Step = 'here' | 'unread' | 'gone' | { to: string };

/** The deletes to keep: `moved` where Git shows the file moved to one HEAD holds, `unknown` where Git could not rule it out. */
export async function movedDeletes(engine: BrainEngine, level: ShadowLevel, deletes: readonly ShadowPath[]): Promise<Map<ShadowPath, 'moved' | 'unknown'>> {
  const kept = new Map<ShadowPath, 'moved' | 'unknown'>();
  if (!deletes.length) return kept;
  const root = level.slugMode === 'source-root' ? level.root : level.gitRoot;
  const origins = new Map(deletes.map(entry => [recordedPath(level, entry.path), entry]));
  const steps = new Map<string, Step>();
  // A file can be renamed again after its first move, so each round reads the paths the last one was renamed to.
  for (let paths = [...origins.keys()], unnamed = 0; paths.length;) {
    const provenance = await readDeletionProvenance(root, paths);
    const ghosts = paths.map(path => ({ path, page_id: origins.get(path)?.pageId ?? --unnamed, deletion: provenance.get(path) ?? { kind: 'unknown' as const } }));
    const candidates = await readMoveCandidates(engine, { sourceId: level.sourceId, root, ghosts });
    const renames = readRenames(root, ghosts.flatMap(({ path, deletion }) => deletion.kind === 'deleted_by_commit' ? [{ path, commit: deletion.commit }] : []));
    const next = new Set<string>();
    for (const { path, page_id, deletion } of ghosts) {
      const found = candidates.found.get(page_id) ?? [], to = renames.get(path);
      const step: Step = deletion.kind !== 'deleted_by_commit' ? (deletion.kind === 'deletion_uncommitted' && !origins.has(path) ? 'here' : 'unread')
        : found.some(candidate => candidate.match !== 'same_file_name' || candidate.linked === true) ? 'here'
        : candidates.unread.has(page_id) || to === null ? 'unread'
        : to !== undefined ? { to }
        : found.some(candidate => candidate.linked === null) ? 'unread' : 'gone';
      steps.set(path, step);
      if (typeof step === 'object') next.add(step.to);
    }
    paths = [...next].filter(path => !steps.has(path));
  }
  for (const [origin, entry] of origins) {
    const seen = new Set<string>();
    let at = origin, step = steps.get(at)!;
    while (typeof step === 'object' && !seen.has(at)) { seen.add(at); at = step.to; step = steps.get(at)!; }
    if (step === 'here') kept.set(entry, 'moved');
    else if (step !== 'gone') kept.set(entry, 'unknown');
  }
  return kept;
}
