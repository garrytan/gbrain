/**
 * Readable files that a restore with `--write-files` had written when it did not finish. The store's record names each one
 * before it is written. Only a file that still holds exactly the stored value is ever deleted.
 */
import { existsSync, lstatSync, readFileSync, rmdirSync } from 'node:fs';
import { join } from 'node:path';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { reachedStep, writeState, type CustodyDirs } from './change.ts';
import { openVersion, type Notice } from './entries.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { dropMade, isMade, isOwnFolder } from './made.ts';
import { ENDS, type Leftover } from './output.ts';
import { shellPath } from './shown.ts';
import { awayFrom, folderStamp, hasBirth, isFolder, recordAt, storedFiles, type Away, type Session } from './state.ts';
import type { CustodyState } from './types.ts';

type Pending = NonNullable<CustodyState['readable_pending']>;
const pathOf = (pending: Pending, id: string): string => join(pending.folder, 'files', id);
const isSameFolder = (pending: Pending): boolean => {
  return lstatSync(pending.folder, { throwIfNoEntry: false })?.isDirectory() === true && (folderStamp(pending.folder) === pending.made || !hasBirth(pending.folder));
};
const present = (pending: Pending): Pending['files'] => isSameFolder(pending) ? pending.files.filter(file => lstatSync(pathOf(pending, file.id), { throwIfNoEntry: false })) : [];

/** Whose files they are. A disk that keeps no creation time, of the home or of the folder, can't say it. */
const awayOf = (dirs: CustodyDirs, pending: Pending): Away => awayFrom(dirs, pending.home) ?? (isFolder(pending.folder) && !hasBirth(pending.folder) ? 'unknown_home' : null);

type ValueOf = (versionId: string) => Promise<Buffer | null>;
/** The ones that don't hold exactly the stored value, or that nothing here can be compared with. */
async function changedFiles(pending: Pending, valueOf: ValueOf): Promise<Pending['files']> {
  const changed: Pending['files'] = [];
  if (!isOwnFolder(pending.folder)) return present(pending);
  for (const file of present(pending)) {
    const path = pathOf(pending, file.id), value = await valueOf(file.version_id);
    if (!value || !isMade(path, file.made) || !lstatSync(path).isFile() || !readFileSync(path).equals(value)) changed.push(file);
  }
  return changed;
}

/** Deletes them, then the folder when nothing else is in it. A file that was changed since stays, and stays on the record. `own` is for the command that wrote them, and says which ones got their name: anything at another name is not its file. */
export async function dropReadable(dirs: CustodyDirs, state: CustodyState, valueOf: ValueOf, own?: ReadonlySet<string>): Promise<CustodyState> {
  const pending = state.readable_pending;
  if (!pending) return state;
  const elsewhere = !own && awayOf(dirs, pending) !== null;
  const changed: Pending['files'] = [];
  for (const file of present(pending)) {
    const path = pathOf(pending, file.id);
    if (own && !own.has(path)) continue;
    const value = elsewhere ? null : await valueOf(file.version_id);
    if (value) reachedStep(`delete ${path}`);
    if (!value || !isOwnFolder(pending.folder) || dropMade(path, file.made, value) === 'other') changed.push(file);
  }
  if (!elsewhere && isSameFolder(pending)) for (const path of [join(pending.folder, 'files'), pending.folder]) try { rmdirSync(path); } catch { /* holds something that this did not write */ }
  const next = { ...state, readable_pending: changed.length > 0 ? { ...pending, files: changed, changed: true } : null };
  writeState(dirs, next);
  return next;
}

/** The same for a later command, which compares with the encrypted copies. */
export const clearReadable = async (session: Session): Promise<CustodyState> => dropReadable(session.dirs, session.state, storedValues(session));

/** The record holds one set. A new one would make gbrain forget files that it could not delete, so the owner deals with those first. Changes nothing. */
export async function requireNoReadable(session: Session): Promise<void> {
  const pending = session.state.readable_pending;
  const left = pending ? (awayOf(session.dirs, pending) ? present(pending) : await changedFiles(pending, storedValues(session))).map(file => pathOf(pending, file.id)) : [];
  if (left.length > 0) throw custodyError('custody_destination_exists', `An earlier restore with --write-files left readable files that gbrain cannot match with a stored version, so it cannot delete them: ${left.map(shellPath).join(' ')}. A new one would forget them.`, { reason: 'readable_files_left', next: 'Look at those files, and move or delete them yourself. Then run the same command again. Without --write-files, the restore works now.', detail: { files: left } });
}

function storedValues(session: Session): ValueOf {
  const stored = new Map([...storedFiles(session.dirs, session.state)].map(file => [file.record.version_id, file]));
  return async versionId => {
    const found = stored.get(versionId);
    try { return found ? (await openVersion(session, session.machine.identity, found.record, found.path)).document.value : null; }
    catch (error) { if (isCustodyError(error, 'custody_entry_damaged')) return null; throw error; }
  };
}

export interface ReadableLeft { folder: string; files: string[]; changed: boolean; /** Why they may not be this home's to delete. */ away: Away }
/** What is still there, for a command that only reads. Null while the restore itself is running. */
export function readableLeft(dirs: CustodyDirs): ReadableLeft | null {
  const statePath = join(dirs.custody, 'state.json');
  if (!recordAt(statePath)?.readable_pending) return null;
  // A look must not make the lock.
  const path = join(dirs.home, 'custody.lock'), exists = existsSync(path), lock = exists ? acquireNativeLockSync(path, { timeoutMs: 0 }) : null;
  if (exists && !lock) return null;
  try {
    const pending = recordAt(statePath)?.readable_pending;
    return pending ? { folder: pending.folder, files: present(pending).map(file => pathOf(pending, file.id)), changed: pending.changed, away: awayOf(dirs, pending) } : null;
  } finally { lock?.release(); }
}

const CLEAR = 'gbrain custody remove --readable-files';
const WHAT: Record<Leftover['kind'], string> = {
  restore: 'A restore was stopped before it finished',
  temporary_file: 'A command was stopped before it put a file in place. This private folder holds what it was writing, and any program that runs as you can read that',
  trial_restore: 'A trial restore was stopped. Its folder holds encrypted copies and the key that opens them',
  machine_key: 'A command ended before it used the new machine key that it had made. Nothing here needs that key',
  recovery_key: 'A command ended before it used the new recovery key that it was writing. No credential or backup needs that key, and the file may not be whole',
};
const KEPT = {
  unfinished: ['A restore was stopped before it finished, so credentials can be missing here', `Run the same restore again, from its preview on. It adds only what is missing. To stop naming it without that, run ${CLEAR}.`],
  unknown_use: ['A command that made this new key was stopped, and gbrain cannot tell whether a store here uses it, because the record of a store cannot be read', 'Keep that file. Run gbrain custody doctor to see which record it is.'],
  other_home: ['This gbrain folder is a copy. The folder that it was copied from was making this, and may use it now', `Keep it while the other folder exists. To stop naming it, run ${CLEAR}. That does not delete it.`],
  replaced: ['A command did not finish. Nothing shows that what is at its temporary path now is what that command made, and only that, so gbrain leaves it alone', ''],
  unknown_home: ['A command was stopped before it finished. This disk keeps no creation times, so gbrain cannot tell whether this gbrain folder made this or another copy of it, and does not delete it', ''],
  other_disk: ['A command was stopped before it used the new machine key that it had made. That key is on another disk than this gbrain folder, so gbrain cannot tell whether a copy of this folder uses it', `If there is no other copy, delete the file yourself. To stop naming it, run ${CLEAR}. That does not delete it.`],
  cut_off: ['A command was stopped while it wrote this new key. The file is not whole, so it opens nothing, and gbrain cannot tell whose it is', 'gbrain never deletes it. Look at it, and delete it yourself.'],
} as const;
export const leftoverFix = ({ kind, path, keep }: Leftover): string => keep === 'unknown_home' || keep === 'replaced' ? `${kind === 'machine_key' || kind === 'recovery_key' ? 'Keep it while another copy of this folder exists' : `Look at it first. If you do not need it and no gbrain command is running, delete it with: rm -rf -- ${shellPath(path)}`}. To stop naming it, run ${CLEAR}. That does not delete it.` : keep ? KEPT[keep][1] : kind === 'recovery_key' || kind === 'machine_key' ? `gbrain never deletes a key file. Delete it yourself with: rm -- ${shellPath(path)}` : `To delete it, run ${CLEAR}.`;
export const leftoverNotice = (left: Leftover): Notice => ({ code: 'custody_leftover', message: `${left.keep ? KEPT[left.keep][0] : WHAT[left.kind]}: ${left.source?.startsWith('cb_') ? `backup ${left.source} into ` : ''}${shellPath(left.path)}. ${leftoverFix(left)}`, detail: { ...left, fix: ENDS.has(left.keep ?? '') || !left.kind.endsWith('_key') && !left.keep ? CLEAR : null } });
export const sweptNotice = (gone: Leftover[]): Notice => ({ code: 'custody_leftover_deleted', message: `A stopped command had left this, and it is deleted now: ${gone.map(item => shellPath(item.path)).join(' ')}.`, detail: { files: gone } });

export function readableNotice(left: ReadableLeft): Notice {
  const names = left.files.map(shellPath).join(' ');
  const message = left.files.length === 0 ? `A restore with --write-files stopped before it finished. No readable file of it is left in ${shellPath(left.folder)}. To clear the record, run ${CLEAR}.`
    : left.away === 'unknown_home' ? `A restore with --write-files stopped before it finished. These files can be read by any program that runs as you: ${names}. The disk keeps no creation times, so gbrain cannot tell whether this gbrain folder wrote them or another copy of it, and does not delete them. To delete them: rm -- ${names}. Then run ${CLEAR}.`
    : left.away ? `This gbrain folder is a copy. The folder that it was copied from was writing these readable files, so gbrain never deletes them here: ${names}. If that folder is gone, delete them yourself. To stop naming them, run ${CLEAR}.`
    : left.changed ? `A restore with --write-files stopped before it finished. These files are not the ones that it wrote, were changed since, or are in a folder that is no longer private to you, so gbrain never deletes them: ${names}. Look at them. To delete them: rm -- ${names}.`
    : `A restore with --write-files stopped before it finished. These files can be read by any program that runs as you: ${names}. To delete them, run ${CLEAR}. The encrypted copies stay.`;
  return { code: 'custody_restore_partial', message, detail: { folder: left.folder, files: left.files, fix: left.changed && !left.away ? null : CLEAR } };
}

/** The owner ends the notice about files that this home can't delete. They stay where they are. */
export function forgetElsewhere(dirs: CustodyDirs, state: CustodyState): string[] {
  const pending = state.readable_pending;
  if (!pending || !awayOf(dirs, pending)) return [];
  writeState(dirs, { ...state, readable_pending: null });
  return present(pending).map(file => pathOf(pending, file.id));
}
