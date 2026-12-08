/**
 * The mark that the primary gained a folder rule or a pending prefix after a seed (or a write that may have). The seed leaves both
 * tables behind (seed-gaps.ts), so the store never sees them; the serving process's follower tells its child when a write names
 * them, and every child of the shadow (the owner's and a client's) reads this mark, because only the writer's own process saw
 * the write. It names the seed it was made under: a reseed counts the rules afresh, so a mark of an earlier seed says nothing.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { readSeedRecord } from './seed.ts';
import { seedHoldsFolderRules } from './seed-gaps.ts';

const MARK_FILE = 'folder-rules-written.json';

/** Records, under `seedId`, that the primary's folder rules changed. Returns false when the mark could not be written. */
export function noteFolderRulesWritten(dir: string, seedId: string | null): boolean {
  try { writeFileSync(join(dir, MARK_FILE), JSON.stringify({ seed_id: seedId, at: Date.now() })); return true; } catch { return false; }
}

/** Whether a mark was made under `seedId`. A mark that cannot be read counts (fail closed); no file is no mark. */
export function folderRulesWritten(dir: string, seedId: string | null): boolean {
  const path = join(dir, MARK_FILE);
  if (!existsSync(path)) return false;
  try {
    const mark = JSON.parse(readFileSync(path, 'utf8')) as { seed_id?: unknown } | null;
    return !mark || typeof mark !== 'object' || mark.seed_id === seedId;
  } catch { return true; }
}

/**
 * Whether the seeded brain holds folder rules the store lacks, asked at each served read: the seed's gap counts on the two
 * folder-rule tables (seed-gaps.ts; no record, another seed or a missing/unreadable count counts as yes), or a mark that a
 * write named them since (under this seed, whichever process's child made it).
 */
export function folderRulesOf(shadowDir: string, seedId: string | null): () => boolean {
  const record = readSeedRecord(shadowDir);
  const seeded = record === null || seedId === null || record.seed_id !== seedId || seedHoldsFolderRules(record.unseeded_gap_rows);
  return () => seeded || folderRulesWritten(shadowDir, seedId);
}
