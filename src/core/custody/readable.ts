/**
 * Readable files that a restore with `--write-files` had written when it did not finish. The store's record names each one
 * before it is written. Only a file that still holds exactly the stored value is ever deleted.
 */
import { lstatSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { reachedStep, writeState, type CustodyDirs } from './change.ts';
import { openVersion, type Notice } from './entries.ts';
import { isCustodyError } from './errors.ts';
import type { Leftover } from './output.ts';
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
    if (value && lstatSync(path).isFile() && readFileSync(path).equals(value)) { reachedStep(`delete ${path}`); unlinkSync(path); } else changed.push(file);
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
const WHAT: Record<Leftover['kind'], string> = {
  temporary_file: 'A command was stopped before it put a file in place. This copy can be read by any program that runs as you',
  trial_restore: 'A trial restore was stopped. Its folder holds encrypted copies and the key that opens them',
  machine_key: 'A command was stopped before it used the new machine key that it had made. Nothing here needs that key',
  recovery_key: 'A command was stopped before it used the new recovery key that it was writing. No credential or backup needs that key, and the file may not be whole',
};
const KEPT = {
  unknown_use: ['A command that made this new key was stopped, and gbrain cannot tell whether a store here uses it, because the record of a store cannot be read', 'Keep that file. Run gbrain custody doctor to see which record it is.'],
  cut_off: ['A command was stopped while it wrote this new key. The file is not whole, so it opens nothing, and gbrain cannot tell whose it is', 'gbrain never deletes it. Look at it, and delete it yourself.'],
} as const;
export const leftoverFix = ({ kind, path, keep }: Leftover): string => keep ? KEPT[keep][1] : kind === 'recovery_key' ? `gbrain never deletes a recovery key. Delete ${shellPath(path)} yourself, then run that command again.` : `To delete it, run ${CLEAR}.`;
export const leftoverNotice = (left: Leftover): Notice => ({ code: 'custody_leftover', message: `${left.keep ? KEPT[left.keep][0] : WHAT[left.kind]}: ${shellPath(left.path)}. ${leftoverFix(left)}`, detail: { ...left, fix: left.kind === 'recovery_key' || left.keep ? null : CLEAR } });
export const sweptNotice = (gone: Leftover[]): Notice => ({ code: 'custody_leftover_deleted', message: `A stopped command had left this, and it is deleted now: ${gone.map(item => shellPath(item.path)).join(' ')}.`, detail: { files: gone } });

export function readableNotice(left: { folder: string; files: string[]; changed: boolean }): Notice {
  const names = left.files.map(shellPath).join(' ');
  const message = left.files.length === 0 ? `A restore with --write-files stopped before it finished. No readable file of it is left in ${shellPath(left.folder)}. To clear the record, run ${CLEAR}.`
    : left.changed ? `A restore with --write-files stopped before it finished. These files that it wrote no longer hold what it wrote, so gbrain never deletes them: ${names}. Move or delete them yourself.`
    : `A restore with --write-files stopped before it finished. These files can be read by any program that runs as you: ${names}. To delete them, run ${CLEAR}. The encrypted copies stay.`;
  return { code: 'custody_restore_partial', message, detail: { folder: left.folder, files: left.files, fix: left.changed ? null : CLEAR } };
}
