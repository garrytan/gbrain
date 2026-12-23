/**
 * #14001: the last look for a file before a pass deletes a page because its file is gone. The batch pairs new files with
 * leaving pages one at a time (sync-pass-run.ts `batchEntries`), first by the bytes each page was last synced with. Those
 * can be an uncommitted edit that was undone since, so a file can go to the wrong page and leave its own without one.
 *
 * Here a page that would be deleted gets a file the commits show it moved to: Git pairs the two, or the file has the bytes
 * the page's own file had when it was last committed. A file another page has by its last synced bytes alone changes hands
 * only when that page gets a file the same way too. So no page that had a file is left without one, and a round that
 * deletes no page keeps its pairs. Where one note moved and another was removed, and the file fits the one by its commits
 * and the other by its last synced bytes, nothing tells which of them moved, and the pair stays.
 */
import type { ShadowPath } from './sync-pass.ts';

/**
 * `pageOf` holds the round's pairs by the path of the new file, and is corrected in place. `committed` is the blob a page's
 * file had when it was last committed, and `renamedTo` where Git moved a file. When more new files have a blob than leaving
 * pages had it, only Git's pair says which file is the moved one.
 */
export function keepMovedPages(files: readonly ShadowPath[], lost: readonly ShadowPath[], pageOf: Map<string, ShadowPath>,
  committed: (page: ShadowPath) => string | undefined, renamedTo: ReadonlyMap<string, string>): void {
  const levelOf = new Map(files.map(({ path, state }) => [path, state.level])), filesAt = new Map<string, string[]>(), pagesAt = new Map<string, number>();
  for (const [path, level] of levelOf) {
    if (level === null) continue;
    const at = filesAt.get(level);
    if (at) at.push(path); else filesAt.set(level, [path]);
  }
  for (const page of [...lost, ...pageOf.values()]) { const oid = committed(page); if (oid !== undefined) pagesAt.set(oid, (pagesAt.get(oid) ?? 0) + 1); }
  for (const [oid, at] of filesAt) if (at.length > (pagesAt.get(oid) ?? 0)) filesAt.delete(oid);
  const shown = (page: ShadowPath, path: string) => { const oid = committed(page); return renamedTo.get(page.path) === path || (oid !== undefined && levelOf.get(path) === oid); };
  // Git's pairs first, then the files with the same bytes: those are only told apart by their names.
  for (const bytes of [false, true]) {
    const cursor = new Map<string, number>(), dead = new Set<string>(), spent = new Set<string>();
    const freeAt = (oid: string) => {
      const at = filesAt.get(oid) ?? [];
      let i = cursor.get(oid) ?? 0;
      while (i < at.length && pageOf.has(at[i]!)) i++;
      cursor.set(oid, i);
      return at[i];
    };
    const placed = new Set(pageOf.values());
    for (const page of lost) {
      if (placed.has(page)) continue;
      const queue = [page], wantedBy = new Map<string, ShadowPath>(), fileOf = new Map<ShadowPath, string>(), asked = new Set<string>();
      let free: string | undefined;
      for (const next of queue) {
        const to = renamedTo.get(next.path), oid = committed(next), wanted: string[] = [];
        if (to !== undefined && levelOf.has(to)) wanted.push(to);
        if (oid !== undefined && (bytes || !wanted.length) && !asked.has(oid) && !spent.has(oid)) { asked.add(oid); const at = freeAt(oid); wanted.push(...at === undefined ? filesAt.get(oid) ?? [] : [at]); }
        free = wanted.find(path => !pageOf.has(path));
        if (free !== undefined) { wantedBy.set(free, next); break; }
        for (const path of wanted) {
          const holder = pageOf.get(path)!;
          if (dead.has(path) || wantedBy.has(path) || shown(holder, path)) continue;
          wantedBy.set(path, next); fileOf.set(holder, path); queue.push(holder);
        }
      }
      // What a failed search went through leads to no free file, and later searches leave it out.
      if (free === undefined) { for (const path of wantedBy.keys()) dead.add(path); for (const oid of asked) spent.add(oid); continue; }
      for (let path: string | undefined = free; path !== undefined;) {
        const taker: ShadowPath = wantedBy.get(path)!;
        pageOf.set(path, taker);
        path = taker === page ? undefined : fileOf.get(taker);
      }
    }
  }
}
