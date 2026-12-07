/**
 * The mark that the primary gained a folder rule or a pending prefix after a seed (or a write that may have). The seed leaves both
 * tables behind (seed-gaps.ts), so the store never sees them; the serving process's follower tells its child when a write names
 * them, and every child of the shadow (the owner's and a client's) reads this mark, because only the writer's own process saw
 * the write. It names the seed it was made under: a reseed counts the rules afresh, so a mark of an earlier seed says nothing, unless it was
 * made after the later seed began (a write racing the reseed: that seed's counts may not include it).
 *
 * The follower writes it when it captures the write, before the line to its child is sent, so no child's death between the capture and the
 * child's own mark can lose it (follower.ts `noteFolderRules`); the child writes it again when it reads the line. A mark that could not be
 * written leaves nothing on disk, so it is held where it can be: the follower tells every child it starts until the mark is written, and a
 * child that was told, or that finds the directory unwritable (`folderRulesMarkable`), holds folder rules for the rest of its life.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { quoteIdent } from '../core/persistence/graduation-digest.ts';
import type { ReadSource } from './read-pool.ts';
import { FOLDER_RULE_TABLES } from './seed-gaps.ts';
import { readsCompleteExpr } from './seed-reads.ts';

const MARK_FILE = 'folder-rules-written.json';

/** Records, under `seedId`, that the primary's folder rules changed (at `at`). Returns false when the mark could not be written. */
export function noteFolderRulesWritten(dir: string, seedId: string | null, at: number = Date.now()): boolean {
  try { writeFileSync(join(dir, MARK_FILE), JSON.stringify({ seed_id: seedId, at })); return true; } catch { return false; }
}

/**
 * Whether the directory takes a file and gives it back, so a mark can be written and read. A directory that does not may have lost a mark
 * the follower could not write, and one that takes files again later has no record of it: a child that finds it so holds folder rules.
 */
export function folderRulesMarkable(dir: string): boolean {
  const probe = join(dir, `${MARK_FILE}.probe-${process.pid}`);
  try { writeFileSync(probe, 'ok'); return readFileSync(probe, 'utf8') === 'ok'; } catch { return false; } finally { try { rmSync(probe, { force: true }); } catch { /* the probe is a stray file */ } }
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

/**
 * Whether the primary holds a folder rule or a pending prefix right now: the rows of the two tables the seed's gap counts read, counted in one
 * statement with the reads-complete test of both (a login that reads them only in part would count too few). The serving process asks it
 * when a child starts: the primary is the record of what no mark could be written for. A count that cannot be read, or is not complete, is yes.
 */
export async function primaryHoldsFolderRules(reads: ReadSource): Promise<boolean> {
  try {
    const tables = FOLDER_RULE_TABLES.map((name) => ({ name: quoteIdent(name), selectable: true }));
    const complete = readsCompleteExpr({ role: '', schema: '', tables })!;
    const counts = tables.map((t, i) => `(SELECT count(*) FROM ${t.name})::bigint::text AS n${i}`).join(', ');
    return await reads.read(async (tx) => {
      const [row] = await tx.executeRaw<Record<string, string | null>>(`SELECT ${counts}, coalesce((${complete}), false)::text AS complete`);
      if (!row || row.complete !== 'true') return true;
      return tables.some((_t, i) => { const n = Number(row[`n${i}`]); return !Number.isFinite(n) || n > 0; });
    });
  } catch { return true; }
}
