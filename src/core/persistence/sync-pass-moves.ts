/**
 * #14001: the last look for a file before a pass deletes a page because its file is gone. The batch pairs new files with
 * leaving pages one at a time (sync-pass-run.ts `batchEntries`): by the bytes each page was last synced with, else by the
 * rename Git shows. Those bytes can be an uncommitted edit that was undone since, so a file can go to the wrong page and
 * leave its own without one. Here a page left over takes a file it has a claim on, and the page that had that file takes
 * another one it has a claim on, for as long as such a chain ends at a free file. Where none does, a page whose file Git
 * shows as moved still goes before one whose file Git shows as removed. A chain only starts at a page that would be
 * deleted, so a round that deletes nothing keeps the pairs it had.
 */
import type { ShadowPath } from './sync-pass.ts';

/**
 * `pageOf` holds the round's pairs by the path of the new file, and is corrected in place. A page has a claim on a file by
 * bytes (`blobsOf`: those it was last synced with, and its file's at the last synced commit) or by Git's rename (`renamedTo`).
 */
export function keepMovedPages(files: readonly ShadowPath[], lost: readonly ShadowPath[], pageOf: Map<string, ShadowPath>,
  blobsOf: (page: ShadowPath) => readonly string[], renamedTo: ReadonlyMap<string, string>): void {
  const known = new Set<string>(), filesAt = new Map<string, string[]>();
  for (const { path, state } of files) {
    known.add(path);
    if (state.level === null) continue;
    const at = filesAt.get(state.level);
    if (at) at.push(path); else filesAt.set(state.level, [path]);
  }
  const gitTarget = (page: ShadowPath) => { const to = renamedTo.get(page.path); return to !== undefined && known.has(to) ? to : undefined; };
  // A file never goes without a page again, so each list of same-byte files is searched for a free one only once.
  const cursor = new Map<string, number>();
  const freeAt = (oid: string) => {
    const at = filesAt.get(oid) ?? [];
    let i = cursor.get(oid) ?? 0;
    while (i < at.length && pageOf.has(at[i]!)) i++;
    cursor.set(oid, i);
    return at[i];
  };
  // Files and bytes a failed search went through lead nowhere, and later searches leave them out.
  const dead = new Set<string>();
  for (const page of [...lost.filter(gitTarget), ...lost.filter(gone => !gitTarget(gone))]) {
    const queue = [page], wantedBy = new Map<string, ShadowPath>(), fileOf = new Map<ShadowPath, string>(), asked = new Set<string>();
    let end: string | undefined;
    for (const next of queue) {
      const target = gitTarget(next), blobs = blobsOf(next);
      end = target !== undefined && !pageOf.has(target) ? target : blobs.map(freeAt).find(path => path !== undefined);
      if (end !== undefined) { wantedBy.set(end, next); break; }
      const open = blobs.filter(oid => !asked.has(oid));
      for (const oid of open) asked.add(oid);
      for (const path of [...(target === undefined ? [] : [target]), ...open.flatMap(oid => filesAt.get(oid) ?? [])]) {
        if (dead.has(path) || wantedBy.has(path)) continue;
        const holder = pageOf.get(path)!;
        wantedBy.set(path, next); fileOf.set(holder, path); queue.push(holder);
      }
    }
    if (end === undefined && gitTarget(page)) {
      const removed = queue.find(holder => !gitTarget(holder));
      if (removed) end = fileOf.get(removed);
    }
    if (end === undefined) {
      for (const path of wantedBy.keys()) dead.add(path);
      for (const oid of asked) filesAt.delete(oid);
      continue;
    }
    for (let path: string | undefined = end; path !== undefined;) {
      const taker: ShadowPath = wantedBy.get(path)!;
      pageOf.set(path, taker);
      path = taker === page ? undefined : fileOf.get(taker);
    }
  }
}
