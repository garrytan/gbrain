/**
 * #12353: this home's record of the PGLite brains it has opened, one small file per path. Opening a PGLite path that is
 * not there builds a new empty brain, so after an unmounted drive or a moved folder reads would answer from an empty
 * brain and saves would land in it. The record lives in the home, so a drive that goes away cannot take it along.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { gbrainPath } from './config.ts';
import { opError } from './ops/contract.ts';

const recordPath = (dir: string): string => gbrainPath('opened-datastores', createHash('sha256').update(resolve(dir.trim())).digest('hex').slice(0, 32));

/**
 * True when a PGLite connect to `dir` would build a new datastore: the path is absent, or a folder without
 * PGLite's own `PG_VERSION` marker (an empty mount point an unmounted drive leaves, or a folder holding only
 * stray files). A path that is a plain file (a graduated brain's tombstone) is not this check's to judge.
 */
export function connectWouldCreate(dir: string): boolean {
  // One stat, no existence pre-test: a path that cannot be stat'ed (gone, or vanished mid-check as a drive unmounts) is
  // refused as missing, never read as "the brain is there".
  let st;
  try { st = statSync(dir); } catch { return true; }
  return st.isDirectory() && !existsSync(join(dir, 'PG_VERSION'));
}

/** True when this home has opened a brain at `dir` and there is none now. */
export function openedBrainIsGone(dir: string): boolean {
  return connectWouldCreate(dir.trim()) && existsSync(recordPath(dir));
}

export function recordOpenedDatastore(dir: string): void {
  const record = recordPath(dir);
  if (existsSync(record) || connectWouldCreate(dir.trim())) return;
  try {
    mkdirSync(gbrainPath('opened-datastores'), { recursive: true, mode: 0o700 });
    writeFileSync(record, `${resolve(dir.trim())}\n`, { mode: 0o600 });
  } catch { /* silent-read-ok: a home this user cannot write keeps no record; the open itself succeeded */ }
}

/** The user asked for a new brain at `dir` (`init --pglite`, a `migrate` target), so the one that was there no longer holds the place. */
export function forgetOpenedDatastore(dir: string): void {
  if (connectWouldCreate(dir.trim())) rmSync(recordPath(dir), { force: true });
}

/** The engine's own check, before it locks or creates anything: whichever command connects, a gone brain is refused. */
export function assertOpenedBrainNotGone(dir: string): void {
  if (!openedBrainIsGone(dir)) return;
  const user_message = `Your gbrain brain was at ${dir}, but nothing is there right now. Is it on a drive that needs mounting, or did it move?`;
  throw opError('brain_missing', `The brain at ${dir} is not there (an unmounted drive or a moved folder?). Nothing was created there.`,
    'Mount or move the brain back, or point the config at where it lives now.', {
      reason: 'missing_brain',
      fix: { argv: ['gbrain', 'doctor', '--only', 'connection', '--json'], actor: 'user', ask_user: true, consent: [], requires_exclusive: false, user_message,
        why: `Mount or reconnect the drive that holds ${dir}, or point the config at where the brain lives now. A new empty brain is only ever created on the user's say-so.`,
        verify: { argv: ['gbrain', 'doctor', '--only', 'connection', '--json'] } },
    });
}
