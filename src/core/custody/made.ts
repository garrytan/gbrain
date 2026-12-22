/**
 * Cleaning up after a command that failed, was stopped or was killed. Files are deleted only inside a folder that the same
 * command made, that belongs to this user and that lets nobody else in. Anywhere else a leftover stays, private to its
 * owner, and is named. gbrain can't see another program that runs as the same user in the moment between its last look and
 * the delete.
 *
 * A name proves nothing, and equal bytes don't either: the owner or another program can have put the same thing there. The
 * proof is a mark, the number on the disk and the time it was made, noted before it gets its name or its first byte. On
 * macOS a file without a name gets another number when it gets its name, and keeps the time, to the nanosecond.
 */
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, rmdirSync, unlinkSync, writeSync, type BigIntStats } from 'node:fs';
import { join } from 'node:path';
import { reachedStep } from './change.ts';
import { isPrivateFolder } from './owner-only.ts';
import { hasBirth } from './state.ts';

export function markFrom({ ino, birthtimeNs }: BigIntStats): string { return process.platform === 'darwin' ? String(birthtimeNs) : `${ino}:${birthtimeNs}`; }
const look = (path: string): BigIntStats | undefined => lstatSync(path, { bigint: true, throwIfNoEntry: false });
export const markAt = (path: string): string => markFrom(lstatSync(path, { bigint: true }));
export const isMade = (path: string, mark: unknown): boolean => { const stat = look(path); return stat !== undefined && markFrom(stat) === mark; };
/** Whether files may be deleted in this folder at all. */
export const isOwnFolder = (path: string): boolean => look(path)?.isDirectory() === true && hasBirth(path) && isPrivateFolder(path);

/** Deletes a file only when it is the one with this mark and still holds these bytes. It is looked at again right before, with nothing in between. */
export function dropMade(path: string, mark: unknown, bytes?: Uint8Array): 'gone' | 'other' {
  const first = look(path);
  if (!first) return 'gone';
  if (!first.isFile() || markFrom(first) !== mark || bytes && !readFileSync(path).equals(bytes)) return 'other';
  const last = look(path);
  if (last && (markFrom(last) !== mark || last.ctimeNs !== first.ctimeNs)) return 'other';
  if (last) unlinkSync(path);
  return 'gone';
}

/** Everything that a command made in its temporary folder: each mark, and the time of the last write once a file is complete. */
export type Notes = Map<string, string | null>;
let notes: { all: Notes; fd: number | null } | null = null;
export const isNoting = (): boolean => notes !== null;
export function noteMade(stat: BigIntStats, complete = false): void {
  if (!notes) return;
  const mark = markFrom(stat), written = complete ? String(stat.mtimeNs) : null;
  notes.all.set(mark, written);
  if (notes.fd !== null) writeSync(notes.fd, `${mark} ${written ?? '-'}\n`);
}
export const noteFolder = (path: string): void => { if (notes) noteMade(lstatSync(path, { bigint: true })); };
/** Notes what `work` makes, also in a file when a later command may have to clean up. */
export async function withNotes<T>(all: Notes, file: string | null, work: () => Promise<T>): Promise<T> {
  const before = notes, fd = file === null ? null : openSync(file, 'wx', 0o600);
  notes = { all, fd };
  try { return await work(); } finally { notes = before; if (fd !== null) closeSync(fd); }
}
export function readNotes(file: string): Notes {
  let text: string;
  try { text = readFileSync(file, 'utf8'); } catch { return new Map(); } // silent-read-ok: without notes nothing is proven, so nothing is deleted
  return new Map([...text.matchAll(/^(\S+) (\d+|-)$/gm)].map(([, mark, written]) => [mark!, written === '-' ? null : written!]));
}

/** What is in a folder, each thing before the folder that holds it. */
const inside = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap(item => { const path = join(folder, item.name); return item.isDirectory() ? [...inside(path), path] : [path]; });
function isNoted(path: string, all: Notes): boolean {
  const stat = look(path), written = stat && all.get(markFrom(stat));
  return stat !== undefined && written !== undefined && (stat.isDirectory() || stat.isFile() && (written === null || written === String(stat.mtimeNs)));
}
/** Whether a temporary folder and everything in it is what its command made. An empty folder needs no privacy to go. */
export function isTemporary(folder: string, all: Notes): boolean {
  if (!isNoted(folder, all) || !look(folder)!.isDirectory()) return false;
  const paths = inside(folder);
  return paths.length === 0 || isOwnFolder(folder) && paths.every(path => isNoted(path, all));
}
/** Deletes it. Each thing is looked at again right before it goes, and the first one that is not as noted ends the work. */
export function dropTemporary(folder: string, all: Notes): void {
  if (!look(folder) || !isTemporary(folder, all)) return;
  for (const path of [...inside(folder), folder]) {
    reachedStep(`delete ${path}`);
    if (path !== folder && !isOwnFolder(folder) || !isNoted(path, all)) return;
    if (look(path)!.isDirectory()) rmdirSync(path); else unlinkSync(path);
  }
}
