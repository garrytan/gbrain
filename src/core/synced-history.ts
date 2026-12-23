/**
 * #13778: a clone made again after the old one was lost is one commit deep. Without the commit the source was last synced
 * at there is nothing to diff from, and a file deleted upstream looks like one Git never held (#2426), so its page stayed
 * and its file was written back. The missing history is fetched; where that can't be done, the pages concerned are named
 * as unknown instead.
 */
import type { BrainEngine } from './engine.ts';
import { serr } from './console-prefix.ts';
import { deepenShallowRepo } from './git-remote.ts';
import { gitRead, hasCommit, readSourceConfig } from './sync-upstream-rewrite.ts';
export { hasCommit };

/** `sources.config`: a commit the source was synced at that its repository no longer has, and the newest page at that time. */
const LOST_HISTORY_KEY = 'lost_history';

export const isShallow = (root: string): boolean => gitRead(root, ['rev-parse', '--is-shallow-repository']) === 'true';

/** Fetches the history a shallow clone lacks. False, with the reason on stderr, when it couldn't be fetched. */
export async function fetchMissingHistory(root: string, sourceId: string, signal?: AbortSignal): Promise<boolean> {
  try {
    await deepenShallowRepo(root, { signal });
    return true;
  } catch (e) {
    serr(`[sync] Could not fetch the full history of source "${sourceId}": ${(e as Error).message.slice(0, 300)}`);
    return false;
  }
}

/** Whether the repository holds `commit`, after fetching the history when it is a shallow clone. */
export async function hasSyncedCommit(root: string, commit: string, sourceId: string, signal?: AbortSignal): Promise<boolean> {
  if (hasCommit(root, commit)) return true;
  return isShallow(root) && await fetchMissingHistory(root, sourceId, signal) && hasCommit(root, commit);
}

export interface PageAge { slug: string; created_at: Date | string }
export const createdMs = (page: PageAge): number => new Date(page.created_at).getTime();

/**
 * Before a full sync moves the bookmark: remember that the commit the source was synced at is gone, and the newest page of
 * that time. A later full sync must not read those pages as never committed either.
 */
export async function recordLostHistory(engine: BrainEngine, sourceId: string, commit: string, pages: readonly PageAge[]): Promise<void> {
  const before = Number(((await readSourceConfig(engine, sourceId))[LOST_HISTORY_KEY] as { newest_page_ms?: unknown } | undefined)?.newest_page_ms) || 0;
  await engine.updateSourceConfig(sourceId, { [LOST_HISTORY_KEY]: { commit, newest_page_ms: pages.reduce((newest, page) => Math.max(newest, createdMs(page)), before) } });
}

/** The pages that may have had a file in history the repository lost; null when none was lost, or it is there again. */
export async function pagesOfLostHistory(engine: BrainEngine, sourceId: string, root: string): Promise<{ commit: string; has: (page: PageAge) => boolean } | null> {
  const lost = (await readSourceConfig(engine, sourceId))[LOST_HISTORY_KEY] as { commit?: unknown; newest_page_ms?: unknown } | undefined;
  if (typeof lost?.commit !== 'string' || typeof lost.newest_page_ms !== 'number' || hasCommit(root, lost.commit)) return null;
  const { commit, newest_page_ms: newest } = lost as { commit: string; newest_page_ms: number };
  return { commit, has: page => !(createdMs(page) > newest) };
}
