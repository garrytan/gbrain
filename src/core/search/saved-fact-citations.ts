/**
 * A saved fact is free text, and its text can quote a dated citation bullet (`- **DATE** | slug — summary`) of a page.
 * A reader who may not read the cited page must not get that bullet through a saved fact either: the same filter the
 * page body gets (timeline-source-blocks.ts) runs on the fact's text. A fact left with no text drops. Any error
 * propagates, so the caller withholds the facts (fail closed).
 */
import type { BrainEngine } from '../engine.ts';
import { filterSourceBlocks } from '../timeline-source-blocks.ts';

export async function withoutHiddenCitationFacts<T extends { fact: string; source_id?: string | null }>(
  engine: BrainEngine, rows: T[], defaultSourceId = 'default',
): Promise<T[]> {
  if (!rows.some(r => r.fact.includes('|'))) return rows;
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
