/**
 * The per-source backfill locks of one bulk `gbrain embed` run (paced-backfill E-2): the lock the embed-backfill job
 * takes, so a hand-run backfill and a queued job never embed the same source at once. An all-source run locks every
 * source in sorted order, so two runs cannot deadlock. The caller releases them.
 */
import type { BrainEngine } from './engine.ts';
import { tryAcquireDbLock, type DbLockHandle } from './db-lock.ts';
import { EMBED_BACKFILL_LOCK_TTL_MIN, embedBackfillLockId } from './embed-backfill-lock.ts';

/**
 * Take every lock or none; `busy` names the source another run holds. A failing lock table lets a `--stale` run go on
 * without locks; `required` (`--all`, #13396) throws instead, because two runs would each pay for every page.
 */
export async function takeBackfillLocks(engine: BrainEngine, sourceId: string | undefined, required: boolean): Promise<{ locks: DbLockHandle[]; busy?: string }> {
  const locks: DbLockHandle[] = [];
  const release = () => Promise.allSettled(locks.splice(0).map(lock => lock.release()));
  try {
    const sources = sourceId ? [sourceId] : (await engine.listAllSources() ?? []).map(source => source.id).sort();
    for (const id of sources) {
      const lock = await tryAcquireDbLock(engine, embedBackfillLockId(id), EMBED_BACKFILL_LOCK_TTL_MIN);
      if (!lock) {
        await release();
        return { locks: [], busy: id };
      }
      locks.push(lock);
    }
    return { locks };
  } catch (e) {
    await release();
    if (required) throw e;
    return { locks: [] };
  }
}
