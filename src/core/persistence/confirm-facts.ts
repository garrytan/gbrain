import type { BrainEngine } from '../engine.ts';
import { confirmFacts } from '../engine-sql/facts.ts';

/**
 * The user said saved facts again: moves facts.last_confirmed_at, which the session-start list ranks by, to `saidAt` (now
 * when unknown or in the future). Call it after the save committed: a failure is logged and dropped, because losing a
 * repeat's date must never cost a saved fact. It stays in the database: a repeat changes no file, and writing the date
 * into the page's ## Facts table would make a Git commit for every repeat.
 */
export async function confirmRepeatedFacts(engine: Pick<BrainEngine, 'executeRaw'>, sourceId: string, ids: readonly number[], saidAt?: Date | null): Promise<void> {
  if (!ids.length) return;
  const now = new Date();
  try {
    await confirmFacts(engine.executeRaw.bind(engine), sourceId, ids, saidAt && saidAt < now ? saidAt : now);
  } catch (error) {
    console.warn(`[facts] could not record that ${ids.map(id => `#${id}`).join(', ')} was said again (${error instanceof Error ? error.message : String(error)}); the saved fact is unchanged`);
  }
}
