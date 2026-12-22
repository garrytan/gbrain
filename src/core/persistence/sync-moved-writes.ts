/**
 * #13358: a file gbrain wrote and a person then moved before a sync read it at its old path. No import record names its
 * bytes, and often no commit held the old path, but the page's last write does (`attested`). The one new path that holds
 * exactly those bytes is where the page went.
 */
import type { BrainEngine } from '../engine.ts';
import { ruleCovers } from '../access/folder-rules.ts';
import { sha256 } from './digest.ts';
import { classifySyncPath } from './sync-classify.ts';
import { readBlobs } from './sync-git-stream.ts';
import { isCompactMatched, type ShadowPath } from './sync-pass.ts';
import { filterYielding, type LoopYield } from './sync-yield.ts';

/** The entries by key, keeping only keys one entry has: two candidates are never guessed between. */
function single(entries: ShadowPath[], keyOf: (entry: ShadowPath) => string | undefined): Map<string, ShadowPath> {
  const found = new Map<string, ShadowPath | null>();
  for (const entry of entries) {
    const key = keyOf(entry);
    if (key !== undefined) found.set(key, found.has(key) ? null : entry);
  }
  return new Map([...found].filter((pair): pair is [string, ShadowPath] => pair[1] !== null));
}

/**
 * Marks each such page `movedTo` its new path's blob, so its old path leaves as a committed file's does (also one an earlier
 * sync held as gone) and the batch moves the page with everything keyed to it. The new path is left alone when its page name
 * is another file's or another live page's: that page keeps it, and the moved one is held as before. While the page has a
 * write in flight, the new path waits with it instead of importing as a second page. A move out of a folder rule is no match:
 * the page would take records that are only in the database to people the rule keeps out.
 */
export async function pairMovedWrites(engine: Pick<BrainEngine, 'listAccessRules' | 'listAccessCoverage' | 'readAccessStateUnreadable'>, paths: ShadowPath[], input: { sourceId: string; gitRoot: string; strict: boolean; maxBytes: number; slugOf: (path: string) => string; step: LoopYield }): Promise<void> {
  const { strict, slugOf, step } = input;
  // The class is asked first: a matched path builds its `state` anew on every read.
  const left = single(await filterYielding(paths, ({ result, state }) => ['delete', 'delete_drift', 'held', 'kept'].includes(result.cls) && state.level === null && !state.present
    && !state.dbOnly && state.page?.live && state.attested?.hash && (!state.hold || state.hold.deletionSide), step), entry => entry.state.attested!.hash!);
  if (!left.size) return;
  const fresh = await filterYielding(paths, entry => !isCompactMatched(entry) && !entry.state.page && entry.state.level !== null && entry.result.action === 'import', step);
  if (!fresh.length) return;
  const unread = fresh.filter(entry => entry.state.levelSha256 === null);
  const blobs = unread.length ? await readBlobs(input.gitRoot, [...new Set(unread.map(entry => entry.state.level!))], input.maxBytes) : new Map<string, Buffer>();
  const hashOf = (entry: ShadowPath) => { const bytes = blobs.get(entry.state.level!); return entry.state.levelSha256 ?? (bytes ? sha256(bytes) : undefined); };
  const arrived = single(fresh, hashOf), named = single(fresh, entry => slugOf(entry.path)), alone = single(fresh, entry => entry.state.level!);
  const pairs = [...left].flatMap(([hash, gone]) => { const at = arrived.get(hash); return at && named.get(slugOf(at.path)) === at && alone.get(at.state.level!) === at ? [{ gone, at }] : []; });
  if (!pairs.length) return;
  const names = new Set(pairs.map(({ at }) => slugOf(at.path)));
  const taken = new Map((await filterYielding(paths, entry => entry.slug !== null && names.has(entry.slug) && (isCompactMatched(entry) || entry.state.page?.live), step)).map(entry => [entry.slug!, entry]));
  if (await engine.readAccessStateUnreadable()) return;
  const [rules, unsettled] = await Promise.all([engine.listAccessRules(input.sourceId), engine.listAccessCoverage(input.sourceId)]);
  /** Every folder rule of the old name holds at the new one too, and none there is pending or can't be read (an empty prefix is the whole source). */
  const keepsReaders = (from: string, to: string) => rules.every(rule => !ruleCovers(from, rule.prefix) || ruleCovers(to, rule.prefix)) && !unsettled.some(({ prefix }) => prefix === '' || ruleCovers(from, prefix));
  for (const { gone, at } of pairs) {
    const holder = taken.get(slugOf(at.path));
    if ((holder && holder !== gone) || !gone.slug || !keepsReaders(gone.slug, slugOf(at.path))) continue;
    const from = { ...gone.state, movedTo: at.state.level!, hold: gone.state.hold && { ...gone.state.hold, atLevel: false } };
    const to = { ...at.state, openWork: at.state.openWork || gone.state.openWork };
    Object.assign(gone, { state: from, result: classifySyncPath(from, { strict }) });
    Object.assign(at, { state: to, result: classifySyncPath(to, { strict }) });
  }
}
