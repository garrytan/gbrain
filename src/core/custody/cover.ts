/**
 * The one gate in front of every deletion. A stored copy ends only when this same run read another copy back and compared
 * it, or when the owner accepted the loss. A saved receipt is never enough: the backup it names may be gone by now.
 *
 * Only the functions here make a cover, and `applyChange` and `discard` refuse to end a copy without one.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, unlinkSync } from 'node:fs';
import { join, relative } from 'node:path';
import { deleteSeen } from './alone.ts';
import { receiptHolds, type OpenedEntry, type StoreTarget } from './bundle.ts';
import { ChangeConflictError, dropSealed, reachedStep, removeEmpty } from './change.ts';
import { openVersion } from './entries.ts';
import { openEnvelope, sealedDigest } from './envelope.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { shellPath } from './shown.ts';
import { provenAt, storedFiles, type Session } from './state.ts';
import type { CustodyState, VersionRecord } from './types.ts';
import { moveNew } from './unnamed.ts';

export interface Cover { readonly digests: ReadonlySet<string>; readonly everything: boolean }
const made = new WeakSet<Cover>();
function cover(digests: Iterable<string>, everything = false): Cover { const next = Object.freeze({ digests: new Set(digests), everything }); made.add(next); return next; }

export const isCovered = (given: Cover | null, digest: string): boolean => given !== null && made.has(given) && (given.everything || given.digests.has(digest));

/** The owner said yes to losing these copies, with `--accept-loss`. */
export const ownerAcceptsLoss = (): Cover => cover([], true);

/** Downloads a backup that holds each version and compares it. Only the storage in use now counts, and only after a trial restore from it. */
export async function heldInStorage(target: StoreTarget | null, state: CustodyState, records: readonly VersionRecord[], checked = new Map<string, boolean>()): Promise<Cover | null> {
  for (const record of records) {
    let held = false;
    for (const receipt of state.receipts) {
      if (!provenAt(state, receipt) || receipt.versions[record.version_id] !== record.sealed_sha256) continue;
      if (!checked.has(receipt.bundle_id)) checked.set(receipt.bundle_id, await receiptHolds(target, receipt));
      if (checked.get(receipt.bundle_id)) { held = true; break; }
    }
    if (!held) return null;
  }
  return cover(records.map(record => record.sealed_sha256));
}

/** The same text sealed again: each new file is opened and compared before the old one may go. */
export async function sealedAgain(pairs: ReadonlyArray<{ old: string; text: string; bytes: Buffer }>, authKey: Buffer, identity: string): Promise<Cover> {
  for (const pair of pairs) {
    if ((await openEnvelope('credential', pair.bytes, authKey, identity)).toString('utf8') !== pair.text) throw custodyError('custody_storage_error', 'An encrypted copy did not open to the same bytes.');
  }
  return cover(pairs.map(pair => pair.old));
}

/** A kept backup may go once every version in it is stored here and opens to the same text. */
export async function allStoredHere(session: Session, entries: readonly OpenedEntry[], digest: string): Promise<Cover | null> {
  const here = new Map([...storedFiles(session.dirs, session.state)].map(file => [file.record.version_id, file]));
  for (const { entry, document } of entries) {
    const found = here.get(entry.version_id);
    try { if (!found || (await openVersion(session, session.machine.identity, found.record, found.path)).document.text !== document.text) return null; }
    catch (error) { if (isCustodyError(error, 'custody_entry_damaged')) return null; throw error; }
  }
  return cover([digest]);
}

/** Everything in these folders, by name and bytes, so that a file that is added or changed after a preview shows. */
export const contentsOf = (folders: readonly string[]): string[][] => folders.map(folder => readdirSync(folder, { recursive: true, withFileTypes: true }).map(item => {
  const path = join(item.parentPath, item.name);
  return `${relative(folder, path)}\0${item.isFile() ? sealedDigest(readFileSync(path)) : item.isSymbolicLink() ? `link ${readlinkSync(path)}` : item.isDirectory() ? 'folder' : 'other'}`;
}).sort());

/**
 * Deletes a backup file, or a whole store that was moved aside. A folder can hold anything, so it needs the owner's yes. `seen` is what was looked
 * at before: the digest of the file, or the contents of the folder. A folder gets a new name first and is compared there, so a file that
 * arrives late is either seen or finds no folder. A kill leaves it under a name that also counts as a store that was moved aside.
 */
export function discard(path: string, given: Cover | null, seen: string | string[] | null = null): void {
  if (!lstatSync(path).isDirectory()) {
    const digest = typeof seen === 'string' ? seen : sealedDigest(readFileSync(path));
    if (!isCovered(given, digest)) throw notCovered();
    try { dropSealed(path, digest); } catch (error) { if (error instanceof ChangeConflictError) throw changedMeanwhile(error.path); throw error; }
    if (lstatSync(path, { throwIfNoEntry: false })) throw changedMeanwhile(path);
    return;
  }
  if (!(given && made.has(given) && given.everything)) throw notCovered();
  const contents = Array.isArray(seen) ? seen : contentsOf([path])[0]!, leaving = `${path}-leaving-${randomBytes(8).toString('hex')}`;
  reachedStep(`discard ${path}`);
  renameSync(path, leaving);
  reachedStep(`moved ${path}`);
  if (contentsOf([leaving])[0]!.join('\n') !== contents.join('\n')) throw changedMeanwhile(moveNew(leaving, path) === 'moved' ? path : leaving);
  for (const item of readdirSync(leaving, { recursive: true, withFileTypes: true }).reverse()) {
    const file = join(item.parentPath, item.name), kept = contents.find(line => line.startsWith(`${relative(leaving, file)}\0`))?.split('\0')[1];
    if (item.isDirectory()) removeEmpty(file);
    else if (!item.isFile()) unlinkSync(file);
    else if (!deleteSeen(file, file, bytes => sealedDigest(bytes) === kept, () => unlinkSync(file))) throw changedMeanwhile(leaving);
  }
  removeEmpty(leaving);
  for (const left of [leaving, path]) if (existsSync(left)) throw changedMeanwhile(left);
}
const notCovered = (): Error => custodyError('custody_unprotected_loss', 'Nothing was deleted, because no other copy was read back first.');
const changedMeanwhile = (path: string): Error => custodyError('custody_preview_changed', `Another program changed ${shellPath(path)} at that moment, so it was not deleted.`, { changed: 'unknown', next: 'Look at it. Then preview again.' });
