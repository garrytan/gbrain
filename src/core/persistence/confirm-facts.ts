import type { BrainEngine } from '../engine.ts';
import { confirmFacts } from '../engine-sql/facts.ts';

/**
 * The user said an already saved fact again: record the day (last_confirmed_at, confirmed_days), which the
 * session-start list ranks by.
 * `saidAt` is when they said it (now when unknown or in the future). Call it after the save committed, or inside a
 * savepoint: a failure is logged and dropped, because losing a repeat's date must never cost a saved fact.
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
