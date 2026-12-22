/**
 * Readable files that a restore with `--write-files` had written when it did not finish. The store's record names each one
 * before it is written. Only a file that still holds exactly the stored value is ever deleted.
 */
import { lstatSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { writeState, type CustodyDirs } from './change.ts';
import { openVersion, type Notice } from './entries.ts';
import { isCustodyError } from './errors.ts';
import { shellPath } from './shown.ts';
import { recordAt, storedFiles, type Session } from './state.ts';
import type { CustodyState } from './types.ts';

type Pending = NonNullable<CustodyState['readable_pending']>;
const pathOf = (pending: Pending, id: string): string => join(pending.folder, 'files', id);
const isSameFolder = (pending: Pending): boolean => {
  const stat = lstatSync(pending.folder, { bigint: true, throwIfNoEntry: false });
  return stat?.isDirectory() === true && String(stat.dev) === pending.dev && String(stat.ino) === pending.ino;
};
const present = (pending: Pending): Pending['files'] => isSameFolder(pending) ? pending.files.filter(file => lstatSync(pathOf(pending, file.id), { throwIfNoEntry: false })) : [];

/** Deletes them, then the folder when nothing else is in it. A file that was changed since stays, and stays on the record. */
export async function dropReadable(dirs: CustodyDirs, state: CustodyState, valueOf: (versionId: string) => Promise<Buffer | null>): Promise<CustodyState> {
  const pending = state.readable_pending;
  if (!pending) return state;
  const changed: Pending['files'] = [];
  for (const file of present(pending)) {
    const path = pathOf(pending, file.id);
    const value = await valueOf(file.version_id);
    if (value && lstatSync(path).isFile() && readFileSync(path).equals(value)) unlinkSync(path); else changed.push(file);
  }
  if (isSameFolder(pending)) for (const path of [join(pending.folder, 'files'), pending.folder]) try { rmdirSync(path); } catch { /* holds something that this did not write */ }
  const next = { ...state, readable_pending: changed.length > 0 ? { ...pending, files: changed, changed: true } : null };
  writeState(dirs, next);
  return next;
}

/** The same for a later command, which compares with the encrypted copies. */
export async function clearReadable(session: Session): Promise<CustodyState> {
  const stored = new Map([...storedFiles(session.dirs, session.state)].map(file => [file.record.version_id, file]));
  return dropReadable(session.dirs, session.state, async versionId => {
    const found = stored.get(versionId);
    try { return found ? (await openVersion(session, session.machine.identity, found.record, found.path)).document.value : null; }
    catch (error) { if (isCustodyError(error, 'custody_entry_damaged')) return null; throw error; }
  });
}

/** What is still there, for a command that only reads. Null while the restore itself is running. */
export function readableLeft(dirs: CustodyDirs): { folder: string; files: string[]; changed: boolean } | null {
  const statePath = join(dirs.custody, 'state.json');
  if (!recordAt(statePath)?.readable_pending) return null;
  const lock = acquireNativeLockSync(join(dirs.home, 'custody.lock'), { timeoutMs: 0 });
  if (!lock) return null;
  try {
    const pending = recordAt(statePath)?.readable_pending;
    return pending ? { folder: pending.folder, files: present(pending).map(file => pathOf(pending, file.id)), changed: pending.changed } : null;
  } finally { lock.release(); }
}

const CLEAR = 'gbrain custody remove --readable-files';
export function readableNotice(left: { folder: string; files: string[]; changed: boolean }): Notice {
  const names = left.files.map(shellPath).join(' ');
  const message = left.files.length === 0 ? `A restore with --write-files stopped before it finished. No readable file of it is left in ${shellPath(left.folder)}. To clear the record, run ${CLEAR}.`
    : left.changed ? `A restore with --write-files stopped before it finished. These files that it wrote no longer hold what it wrote, so gbrain never deletes them: ${names}. Move or delete them yourself.`
    : `A restore with --write-files stopped before it finished. These files can be read by any program that runs as you: ${names}. To delete them, run ${CLEAR}. The encrypted copies stay.`;
  return { code: 'custody_restore_partial', message, detail: { folder: left.folder, files: left.files, fix: left.changed ? null : CLEAR } };
}
