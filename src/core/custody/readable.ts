/**
 * Readable files that a restore with `--write-files` had written when it did not finish. The store's record names each one
 * before it is written. The restore deletes them itself when it fails or is stopped. After a kill they stay, and every
 * command names them until the owner has deleted them.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { acquireNativeLockSync } from '../persistence/native-lock.ts';
import { writeState, type CustodyDirs } from './change.ts';
import type { Notice } from './entries.ts';
import { custodyError } from './errors.ts';
import { ENDS, isThere, movedIn, type Leftover, type Moved } from './output.ts';
import { shellPath } from './shown.ts';
import { awayFrom, recordAt, type Away } from './state.ts';
import type { CustodyState } from './types.ts';

type Pending = NonNullable<CustodyState['readable_pending']>;
const present = ({ folder, files }: Pending): string[] => [...files.map(file => join(folder, 'files', file.id)).filter(isThere), ...movedIn(folder).map(item => item.path)];

/** Drops the record when its folder is gone. */
export function settleReadable(dirs: CustodyDirs, state: CustodyState): CustodyState {
  if (!state.readable_pending || isThere(state.readable_pending.folder)) return state;
  const next = { ...state, readable_pending: null };
  writeState(dirs, next);
  return next;
}

/** The record holds one set. A new one would make gbrain forget files that are still there, so the owner deals with those first. */
export function requireNoReadable({ readable_pending: pending }: CustodyState): void {
  const left = pending ? present(pending) : [];
  if (left.length > 0) throw custodyError('custody_destination_exists', `An earlier restore with --write-files left readable files: ${left.map(shellPath).join(' ')}. A new one would forget them.`, { reason: 'readable_files_left', next: 'Look at those files, and move or delete them yourself. Then run the same command again. Without --write-files, the restore works now.', detail: { files: left } });
}

/** One of these can be another program's file that arrived at the last moment, so its owner has to be able to find it. */
export const movedText = (moved: readonly Moved[]): string => moved.length === 0 ? '' : ` gbrain had moved this aside to check it, and it can be another program's file, so look at it first: ${moved.map(item => `${shellPath(item.path)}, which was called ${shellPath(item.was)}`).join('; ')}.`;
export interface ReadableLeft { folder: string; files: string[]; /** Those that another program changed or replaced. */ others: string[]; /** Why they may not be this home's. */ away: Away }
/** What is still there, for a command that only reads. Null while the restore itself is running. */
export function readableLeft(dirs: CustodyDirs): ReadableLeft | null {
  const statePath = join(dirs.custody, 'state.json');
  if (!recordAt(statePath)?.readable_pending) return null;
  // A look must not make the lock.
  const path = join(dirs.home, 'custody.lock'), exists = existsSync(path), lock = exists ? acquireNativeLockSync(path, { timeoutMs: 0 }) : null;
  if (exists && !lock) return null;
  try {
    const pending = recordAt(statePath)?.readable_pending;
    return pending && isThere(pending.folder) ? { folder: pending.folder, files: present(pending), others: pending.files.filter(file => file.other).map(file => join(pending.folder, 'files', file.id)).filter(isThere), away: awayFrom(dirs, pending.home) } : null;
  } finally { lock?.release(); }
}

const END = 'gbrain custody remove --leftover-notices';
const WHAT: Record<Leftover['kind'], string> = {
  record: 'A note about a command that was stopped',
  restore: 'A restore was stopped before it finished',
  encrypted_files: 'A command was stopped while it stored credentials. Its encrypted files are still here, and no backup holds them. If this gbrain folder is a copy, they may be the only ones',
  readable_files: 'A restore with --write-files was finished, but it could not say so, because the process ended or its output could not be written. Any program that runs as you can read the files in this folder',
  temporary_file: 'A command was stopped before it put a file in place. This private folder holds the encrypted backup that it was writing, or a part of it',
  trial_restore: 'A trial restore was stopped. Its folder holds encrypted copies and the key that opens them',
  machine_key: 'A command ended before it used the new machine key that it had made. Nothing here needs that key',
  open_edit: 'An edit was stopped together with the process that cleans up after it. This folder is only in memory, but any program that runs as you can read the text in it',
  recovery_key: 'A command ended before it used the new recovery key that it was writing. No credential or backup needs that key, and the file may not be whole',
};
const KEPT = {
  unreadable: ['gbrain cannot read its own note about commands that were stopped, so it cannot say whether one left something', 'Let your own account read it. If it is damaged, move it to another private folder, and look for files that gbrain left near your keys and backups.'],
  unfinished: ['A restore was stopped before it finished, so credentials can be missing here', `Run the same restore again, from its preview on. It adds only what is missing. To stop naming it without that, run ${END}.`],
  needed: ['A command that made this new key was stopped. Encrypted files that it left behind open with this key', 'Keep that file for as long as you keep those.'],
  unknown_use: ['A command that made this new key was stopped, and gbrain cannot tell whether a store here uses it, because the record of a store cannot be read', 'Keep that file. Run gbrain custody doctor to see which record it is.'],
  other_home: ['This gbrain folder is a copy. The folder that it was copied from was making this, and may use it now', `Keep it while the other folder exists. To stop naming it, run ${END}. That does not delete it.`],
  unknown_home: ['A command was stopped before it finished. This disk keeps no creation times, so gbrain cannot tell whether this gbrain folder made this or another copy of it', `Keep it while another copy of this folder exists. To stop naming it, run ${END}. That does not delete it.`],
  other_disk: ['A command was stopped before it used the new machine key that it had made. That key is on another disk than this gbrain folder, so gbrain cannot tell whether a copy of this folder uses it', `If there is no other copy, delete the file yourself. To stop naming it, run ${END}. That does not delete it.`],
  cut_off: ['A command was stopped while it wrote this new key. The file is not whole, so it opens nothing, and gbrain cannot tell whose it is', 'gbrain never deletes it. Look at it, and delete it yourself.'],
} as const;
export const leftoverFix = ({ kind, path, keep, clear, processes }: Leftover): string => keep ? KEPT[keep][1] : clear ? `${processes?.length ? `These processes still use it, so end them first: ${processes.join(' ')}. ` : ''}Delete it with: ${clear}. A restart deletes it too.` : kind === 'encrypted_files' ? `Look at that folder first, because a file in it can be another program's. If you still have what the command was storing, run it again, and check with gbrain custody get that the value is stored. Then delete the old files with: rm -r -- ${shellPath(path)}. If you do not have it any more, copy your whole gbrain folder to another private folder, and restore that copy with gbrain custody restore <copy> and your recovery key. gbrain then deletes the old files itself.` : kind.endsWith('_key') ? `gbrain never deletes a key file. Delete it yourself with: rm -- ${shellPath(path)}` : `gbrain does not delete it, because it cannot show any more that nothing else was put there. Look at it. If no gbrain command is running, delete it with: rm -r -- ${shellPath(path)}`;
export const leftoverNotice = (left: Leftover): Notice => ({ code: 'custody_leftover', message: `${left.keep ? KEPT[left.keep][0] : WHAT[left.kind]}: ${left.source?.startsWith('cb_') ? `backup ${left.source} into ` : ''}${shellPath(left.path)}.${left.output ? ` It was for ${shellPath(left.output)}.${isThere(left.output) ? ' Check that the file there is whole before you rely on it.' : ''}` : ''}${movedText(left.moved ?? [])} ${leftoverFix(left)}`, detail: { ...left, fix: ENDS.has(left.keep ?? '') ? END : null } });

export function readableNotice(left: ReadableLeft): Notice {
  const moved = movedText(movedIn(left.folder));
  const own = left.files.filter(path => !left.others.includes(path)), names = left.files.map(shellPath).join(' '), folders = `rmdir -- ${shellPath(join(left.folder, 'files'))} ${shellPath(left.folder)}`;
  const message = left.away ? `This gbrain folder is a copy, or its disk cannot show that it is not. Another one may have written these readable files: ${names || shellPath(left.folder)}.${moved} If there is no other, look at them and delete them yourself. To stop naming them, run ${END}. That deletes nothing.`
    : left.files.length === 0 ? `A restore with --write-files stopped before it finished. No readable file of it is left, only its folder ${shellPath(left.folder)}. To delete that: ${folders}`
    : `A restore with --write-files stopped before it finished. These files can be read by any program that runs as you: ${names}. gbrain does not delete them, because it cannot show any more that they are the ones that it wrote.${left.others.length ? ` Another program changed or replaced this, so move it to another folder first: ${left.others.map(shellPath).join(' ')}.` : ''}${moved} Look at each one first, because another program can have changed or replaced it. To delete them: ${own.length ? `rm -- ${own.map(shellPath).join(' ')} && ` : ''}${folders}. The encrypted copies stay.`;
  return { code: 'custody_restore_partial', message, detail: { folder: left.folder, files: left.files, ...(left.others.length ? { others: left.others } : {}), fix: left.away ? END : null } };
}

/** The owner ends the notice about files that another copy of this home may have written. They stay where they are. */
export function forgetElsewhere(dirs: CustodyDirs, state: CustodyState): string[] {
  const pending = state.readable_pending;
  if (!pending || !awayFrom(dirs, pending.home)) return [];
  writeState(dirs, { ...state, readable_pending: null });
  return present(pending);
}
