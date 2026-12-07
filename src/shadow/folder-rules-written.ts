/**
 * The mark that the primary gained a folder rule or a pending prefix after a seed (or a write that may have). The seed leaves both
 * tables behind (seed-gaps.ts), so the store never sees them; the serving process's follower tells its child when a write names
 * them, and every child of the shadow (the owner's and a client's) reads this mark, because only the writer's own process saw
 * the write. It names the seed it was made under: a reseed counts the rules afresh, so a mark of an earlier seed says nothing, unless it was
 * made after the later seed began (a write racing the reseed: that seed's counts may not include it).
 *
 * The follower writes it when it captures the write, before the line to its child is sent, so no child's death between the capture and the
 * child's own mark can lose it (follower.ts `noteFolderRules`); the child writes it again when it reads the line.
 */
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MARK_FILE = 'folder-rules-written.json';

/** Records, under `seedId`, that the primary's folder rules changed (at `at`). Returns false when the mark could not be written. */
export function noteFolderRulesWritten(dir: string, seedId: string | null, at: number = Date.now()): boolean {
  try { writeFileSync(join(dir, MARK_FILE), JSON.stringify({ seed_id: seedId, at })); return true; } catch { return false; }
}

/**
 * Whether a mark was made under `seedId`, or after `seedStartedAt` (when that seed began) under another. A mark that cannot be read counts
 * (fail closed), and so does one with no readable time when a start is given; no file is no mark.
 */
export function folderRulesWritten(dir: string, seedId: string | null, seedStartedAt?: string | null): boolean {
  const path = join(dir, MARK_FILE);
  if (!existsSync(path)) return false;
  try {
    const mark = JSON.parse(readFileSync(path, 'utf8')) as { seed_id?: unknown; at?: unknown } | null;
    if (!mark || typeof mark !== 'object' || mark.seed_id === seedId) return true;
    if (seedStartedAt === undefined || seedStartedAt === null) return false;
    const began = Date.parse(seedStartedAt);
    return !Number.isFinite(began) || typeof mark.at !== 'number' || !(mark.at < began);
  } catch { return true; }
}
