/**
 * `gbrain pglite-repair --recheck`: the way back for a brain whose automatic repair failed for a reason that is gone
 * (a full disk, #12138). Opens a throwaway COPY with no repair and lifts the block only when the copy opens and reads
 * back, so a brain that really is damaged is never opened or written. Runs under the data-dir lock its caller holds.
 */
import { constants, lstatSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { cp } from 'node:fs/promises';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { getEmbeddedPgliteOptions } from '../core/pglite-embedded-assets.ts';
import { preservingProcessExitCode } from '../core/pglite-engine.ts';
import { clearRepairFailedMarker, readRepairFailedMarker, recheckRefusal } from '../core/pglite-repair.ts';
import { freeBytesFor } from '../shadow/seed-disk.ts';

/** Room for the copy's own WAL and checkpoint on top of its files. */
const HEADROOM_BYTES = 128 * 1024 * 1024;
const LOCK_DIR = '.gbrain-lock';

export type RecheckResult =
  | { ok: true; pages: number; chunks: number }
  | { ok: false; code: 'refused_wal_in_backup' | 'refused_symlink' | 'refused_no_space' | 'recheck_failed'; message: string };

/** Bytes of every regular file under `dir`, or null when something in it is a link the copy could write through. */
function treeBytes(dir: string): number | null {
  let total = 0;
  for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink()) return null;
    if (entry.isFile()) total += lstatSync(join(entry.parentPath, entry.name)).size;
  }
  return total;
}

function openCopy(dataDir: string): Promise<{ pages: number; chunks: number }> {
  return preservingProcessExitCode(async () => {
    const db = await PGlite.create({ dataDir, ...(await getEmbeddedPgliteOptions()) });
    try {
      const { rows } = await db.query<{ pages: number; chunks: number }>(
        'SELECT (SELECT count(*)::int FROM pages) AS pages, (SELECT count(*)::int FROM content_chunks) AS chunks -- chunk-visibility-ok: a count that proves the table reads, never chunk rows');
      return rows[0]!;
    } finally { await db.close(); }
  });
}

export async function recheckBlockedBrain(dataDir: string): Promise<RecheckResult> {
  const marker = readRepairFailedMarker(dataDir);
  if (!marker) return { ok: false, code: 'recheck_failed', message: `The block on ${dataDir} could not be found again under its lock, so nothing was checked or changed. Run this again.` };
  const refusal = recheckRefusal(dataDir, marker);
  if (refusal) return { ok: false, code: 'refused_wal_in_backup', message: refusal };
  let scratch: string | null = null;
  let copied = false;
  try {
    const bytes = treeBytes(dataDir);
    if (bytes === null) return { ok: false, code: 'refused_symlink', message: `${dataDir} contains a symbolic link, so a copy would not be separate from the brain. Nothing was changed.` };
    const free = freeBytesFor(dataDir);
    if (free.ok && free.bytes < bytes + HEADROOM_BYTES) {
      const mb = (n: number) => Math.ceil(n / (1024 * 1024));
      return { ok: false, code: 'refused_no_space', message: `The check opens a copy of the brain and needs ${mb(bytes + HEADROOM_BYTES)} MB free beside ${dataDir}; ${mb(free.bytes)} MB is free. Free some space, then run it again. Nothing was changed.` };
    }
    scratch = mkdtempSync(`${dataDir}.recheck-`);
    const copy = join(scratch, 'brain.pglite');
    await cp(dataDir, copy, { recursive: true, mode: constants.COPYFILE_FICLONE, filter: source => source !== join(dataDir, LOCK_DIR) });
    copied = true;
    const counts = await openCopy(copy);
    clearRepairFailedMarker(dataDir);
    if (readRepairFailedMarker(dataDir)) return { ok: false, code: 'recheck_failed', message: `A copy of the brain opened, but the block file ${dataDir}.repair-failed.json could not be removed. Check the folder's permissions, then run this again.` };
    return { ok: true, ...counts };
  } catch (error) {
    const why = error instanceof Error ? error.message : String(error);
    return { ok: false, code: 'recheck_failed', message: `${copied ? `A copy of the brain did not open either (${why})` : `The brain could not be copied (${why})`}, so the brain stays blocked. Nothing in it was changed.` };
  } finally {
    try { if (scratch) rmSync(scratch, { recursive: true, force: true }); }
    catch (error) { console.error(`The temporary copy at ${scratch} could not be removed (${error instanceof Error ? error.message : String(error)}). You can delete it.`); }
  }
}
