/**
 * A saved fact is free text, and its text can quote a dated citation bullet (`- **DATE** | slug — summary`) of a page.
 * A reader who may not read the cited page must not get that bullet through a saved fact either: the same filter the
 * page body gets (timeline-source-blocks.ts) runs on the fact's text. A fact left with no text drops. Any error
 * becomes a SavedFactsWithheld, so the caller withholds the facts (fail closed) and can say so.
 */
import type { BrainEngine } from '../engine.ts';
import { filterSourceBlocks } from '../timeline-source-blocks.ts';

/** The hidden-citation check of saved facts failed: the reply withholds the facts (degraded stage `saved_facts_withheld`). */
export class SavedFactsWithheld extends Error {
  constructor(cause: unknown) { super('saved facts withheld: the hidden-citation check failed', { cause }); this.name = 'SavedFactsWithheld'; }
}

export async function withoutHiddenCitationFacts<T extends { fact: string; source_id?: string | null }>(
  engine: BrainEngine, rows: T[], defaultSourceId = 'default',
): Promise<T[]> {
  if (!rows.some(r => r.fact.includes('|'))) return rows;
  try { return await filterFacts(engine, rows, defaultSourceId); } catch (err) { throw new SavedFactsWithheld(err); }
}

/** withoutHiddenCitationFacts for a read that withholds instead of failing: a failed check answers no rows and `withheld`. */
export async function visibleSavedFacts<T extends { fact: string; source_id?: string | null }>(
  engine: BrainEngine, rows: T[], defaultSourceId = 'default',
): Promise<{ rows: T[]; withheld: boolean }> {
  try { return { rows: await withoutHiddenCitationFacts(engine, rows, defaultSourceId), withheld: false }; } catch (err) {
    if (err instanceof SavedFactsWithheld) return { rows: [], withheld: true };
    throw err;
  }
}

async function filterFacts<T extends { fact: string; source_id?: string | null }>(engine: BrainEngine, rows: T[], defaultSourceId: string): Promise<T[]> {
  const { remoteTargetHidden } = await import('../persistence/page-visibility.ts');
  const memo = new Map<string, Promise<boolean>>();
  const out: T[] = [];
  for (const row of rows) {
    const sourceId = row.source_id ?? defaultSourceId;
    const visible = await filterSourceBlocks(engine, sourceId, row.fact, slug => {
      const key = `${sourceId}\u0000${slug}`;
      let hit = memo.get(key);
      if (!hit) memo.set(key, hit = remoteTargetHidden(engine, true, sourceId, slug));
      return hit;
    });
    if (visible === row.fact) out.push(row);
    else if (visible.trim()) out.push({ ...row, fact: visible });
  }
  return out;
}
