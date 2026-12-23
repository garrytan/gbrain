/**
 * #14001: the last look for a file before a pass deletes a page because its file is gone. The batch pairs new files with
 * leaving pages one at a time (sync-pass-run.ts `batchEntries`), first by the bytes each page was last synced with. Those
 * can be an uncommitted edit that was undone since, so a file can go to the wrong page and leave its own without one.
 *
 * What the files show counts for more: Git pairs the page's file with the new one, or the new one has the bytes the page's
 * file had at the last synced commit. A page that would be deleted takes such a file when no page has it, or from a page
 * that has it by its last synced bytes alone; that page then looks for a file of its own the same way. Nothing else
 * changes: a round that deletes no page keeps its pairs, and so does every page whose pair the files show.
 */
import type { ShadowPath } from './sync-pass.ts';

/**
 * `pageOf` holds the round's pairs by the path of the new file, and is corrected in place. `committed` is the blob a page's
 * file had at the last synced commit, and `renamedTo` where Git moved a file. When more new files have a blob than leaving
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
  const shown = (page: ShadowPath, path: string) => renamedTo.get(page.path) === path || (levelOf.get(path) ?? undefined) === committed(page);
  const free = (path: string) => !pageOf.has(path);
  const open = (path: string) => free(path) || !shown(pageOf.get(path)!, path);
  // A file never becomes free or open again, so each list of same-byte files is walked once for either question.
  const first = (test: (path: string) => boolean) => {
    const cursor = new Map<string, number>();
    return (oid: string) => {
      const at = filesAt.get(oid) ?? [];
      let i = at.length > pagesAt.get(oid)! ? at.length : cursor.get(oid) ?? 0;
      while (i < at.length && !test(at[i]!)) i++;
      cursor.set(oid, i);
      return at[i];
    };
  };
  const firstFree = first(free), firstOpen = first(open);
  const shownFile = (page: ShadowPath) => {
    const to = renamedTo.get(page.path), oid = committed(page);
    if (to !== undefined && levelOf.has(to) && open(to)) return to;
    return oid === undefined ? undefined : firstFree(oid) ?? firstOpen(oid);
  };
  for (const page of lost) {
    for (let next: ShadowPath | undefined = page; next;) {
      const path = shownFile(next);
      if (path === undefined) break;
      const holder = pageOf.get(path);
      pageOf.set(path, next);
      next = holder;
    }
  }
}
