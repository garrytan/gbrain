/**
 * Keeps the encrypted copies as new as the files that programs read. A program can renew a token in its own file at any
 * time, so that file always counts as the newest. gbrain only reads it.
 *
 * The version that was in use stays as the older one, so a file that was cut short never ends the last good copy. A version
 * older than that goes only when a backup of it was read back in this run. Until then the new bytes aren't stored here, and
 * a backup carries them as an extra version.
 */
import { lstatSync, type BigIntStats } from 'node:fs';
import { configPath } from '../config.ts';
import type { CustodyDirs } from './change.ts';
import { checkContent } from './content.ts';
import { isCovered, type Cover } from './cover.ts';
import { nativePath } from './destination.ts';
import type { CredentialDocument, InvalidReason } from './document.ts';
import { newVersionText, openVersion, storeVersion, type HeldElsewhere, type Notice } from './entries.ts';
import { isCustodyError } from './errors.ts';
import { readNative, repairNative, type NativeFile, type ReservedPlaces } from './native.ts';
import { currentPath, keptOut, openStore, whyUnprotected, withStore, type Session } from './state.ts';
import { FILE_TYPES, type CustodyState, type IndexEntry } from './types.ts';

/** Null when the settings can't be read, so gbrain can't tell where a native file may not be. */
export type Reserved = (state: CustodyState) => ReservedPlaces | null;
export interface Unusable { id: string; reason: InvalidReason | 'still_changing'; at: string }
interface Newer { entry: IndexEntry; stored: CredentialDocument; bytes: Buffer; path: string; stat: BigIntStats }

const SETTLE_MS = 20;
const LOOKS = 3;
const isSame = (one: NativeFile, other: NativeFile): boolean => one.state === 'ready' && other.state === 'ready' ? one.bytes.equals(other.bytes) && one.stat.ino === other.stat.ino && one.stat.ctimeNs === other.stat.ctimeNs : one.state === other.state && one.state !== 'ready';

/** What a program is writing at this moment is never taken: two looks in a row have to find the same file. */
async function settled(look: () => NativeFile): Promise<NativeFile | null> {
  let before = look();
  for (let count = 1; count < LOOKS; count++) {
    await Bun.sleep(SETTLE_MS);
    const now = look();
    if (isSame(before, now)) return now;
    before = now;
  }
  return null;
}

/** The native file of one credential when it holds other bytes than the version in use. Null when it is the same, isn't there, or isn't for backups. `damaged` when nothing can be compared with it. */
async function newerThan(session: Session, entry: IndexEntry, reserved: ReservedPlaces | null): Promise<Newer | Unusable | 'damaged' | null> {
  const { id, current } = entry, { dirs, state, machine } = session;
  if (!FILE_TYPES.has(current.type) || current.described_path === null || keptOut(state, id, current.described_path)) return null;
  let stored: CredentialDocument;
  try { stored = (await openVersion(session, machine.identity, current, currentPath(dirs, id))).document; } catch (error) { if (isCustodyError(error, 'custody_entry_damaged')) return 'damaged'; throw error; }
  const { path, remote } = stored.descriptor;
  if (path === null) return null;
  if (!reserved) return lstatSync(nativePath(path), { throwIfNoEntry: false }) ? { id, reason: 'settings_unreadable', at: configPath() } : null;
  const look = (): NativeFile => readNative(path, current.type, remote, reserved), first = look();
  if (first.state === 'missing' || first.state === 'ready' && first.bytes.equals(stored.value!)) return null;
  const now = await settled(look);
  if (!now) return { id, reason: 'still_changing', at: nativePath(path) };
  if (now.state === 'invalid') return { id, reason: now.reason, at: now.at };
  return now.state === 'missing' || now.bytes.equals(stored.value!) ? null : { entry, stored, bytes: now.bytes, path: now.path, stat: now.stat };
}
const isNewer = (found: Newer | Unusable): found is Newer => 'entry' in found;

export interface Changed { newer: Newer[]; unusable: Unusable[]; /** Their encrypted copies are damaged, so gbrain can't tell whether the files changed. */ damaged: string[] }
/** Every credential in use whose native file isn't what is stored. */
export async function changedFiles(session: Session, reserved: ReservedPlaces | null): Promise<Changed> {
  const found: Array<Newer | Unusable> = [], damaged: string[] = [];
  for (const entry of session.state.credentials) { const one = await newerThan(session, entry, reserved); if (one === 'damaged') damaged.push(entry.id); else if (one) found.push(one); }
  return { newer: found.filter(isNewer), unusable: found.filter((one): one is Unusable => !isNewer(one)), damaged };
}
/** For a look at the store: `changed` are those that can be stored again, and `behind` also those that gbrain can't compare. */
export interface Behind { changed: string[]; unusable: Unusable[]; behind: ReadonlySet<string> }
export async function whatIsBehind(dirs: CustodyDirs, state: CustodyState, reserved: ReservedPlaces | null): Promise<Behind> {
  let session: Session;
  try { session = await openStore(dirs); }
  catch (error) {
    if (!isCustodyError(error, 'custody_machine_key_missing')) throw error;
    // Nothing can be compared without the key.
    return { changed: [], unusable: [], behind: new Set(state.credentials.filter(({ id, current }) => current.described_path !== null && !keptOut(state, id, current.described_path) && lstatSync(nativePath(current.described_path), { throwIfNoEntry: false })).map(entry => entry.id)) };
  }
  const { newer, unusable } = await changedFiles(session, reserved), changed = newer.map(({ entry }) => entry.id);
  return { changed, unusable, behind: new Set([...changed, ...unusable.map(item => item.id)]) };
}
/** Says what the owner does about each of them. */
export function behindNotices(state: CustodyState, { changed, unusable }: Behind, storage: string | null): Notice[] {
  const held = changed.filter(id => !mayGo(state, state.credentials.find(entry => entry.id === id)!, storage)), free = changed.filter(id => !held.includes(id));
  return [
    ...(free.length ? [{ code: 'custody_native_changed', message: `The files of these changed since they were stored: ${free.join(', ')}. Run gbrain custody reload to store the new bytes. The version before stays too.`, ids: free }] : []),
    ...(held.length ? [blockedNotice(state, held, storage)] : []), ...unusable.map(unusableNotice),
  ];
}

/** The version to be stored, for a backup that carries it although it isn't stored here. */
export const liveText = ({ entry, stored, bytes }: Newer): CredentialDocument =>
  newVersionText({ text: stored.text, bytes, mode: null, filename: stored.meta!.filename, existing: entry }, new Date().toISOString());

export interface SealReport { sealed: string[]; /** Their newest bytes aren't stored here. */ blocked: Array<{ id: string; reason: 'older_version_unprotected' | 'store_full' }>; unusable: Unusable[]; /** Nothing was compared for these. */ damaged: string[] }

/** Whether the versions that would go are all in a proven backup, as far as the records say. */
export const mayGo = (state: CustodyState, entry: IndexEntry, storage: string | null): boolean => entry.previous.every(old => whyUnprotected(state, old, storage) === null);

/** Stores every native file that changed. Downloads happen before the lock is taken, and everything is looked at again under it. */
export async function sealChanged(dirs: CustodyDirs, how: { reserved: Reserved; storage: string | null; heldElsewhere: HeldElsewhere }): Promise<SealReport> {
  const before = await openStore(dirs), first = await changedFiles(before, how.reserved(before.state));
  if (first.newer.length === 0) return { sealed: [], blocked: [], unusable: first.unusable, damaged: first.damaged };
  const covers = new Map<string, Cover | null>();
  for (const { entry } of first.newer) if (entry.previous.length > 0 && mayGo(before.state, entry, how.storage)) covers.set(entry.id, await how.heldElsewhere(before.state, entry.previous));
  return withStore(dirs, async session => {
    const report: SealReport = { sealed: [], blocked: [], unusable: [], damaged: [] };
    const now = await changedFiles(session, how.reserved(session.state));
    report.unusable = now.unusable; report.damaged = now.damaged;
    for (const { entry, stored, bytes, path, stat } of now.newer) {
      const { id, current } = entry, cover = covers.get(id) ?? null;
      if (!mayGo(session.state, entry, how.storage) || entry.previous.some(old => !isCovered(cover, old.sealed_sha256))) { report.blocked.push({ id, reason: 'older_version_unprotected' }); continue; }
      try {
        ({ state: session.state } = await storeVersion(session, {
          id, type: current.type, bytes, text: stored.text, filename: stored.meta!.filename, mode: null, facts: checkContent(current.type, bytes, stored.descriptor.remote), existing: entry, from: { path, stat }, seen: [{ path, stat }],
        }, 'seal', cover));
        report.sealed.push(id);
      } catch (error) {
        if (!isCustodyError(error, 'custody_store_full')) throw error;
        report.blocked.push({ id, reason: 'store_full' });
      }
    }
    return report;
  });
}

/** What the owner does when the newest bytes can't be stored here yet. */
export function blockedNotice(state: CustodyState, ids: readonly string[], storage: string | null): Notice {
  const entries = state.credentials.filter(entry => ids.includes(entry.id)), reasons = new Set(entries.flatMap(entry => entry.previous.map(old => whyUnprotected(state, old, storage))));
  const way = reasons.has('custody_recovery_unconfirmed') || reasons.has('custody_restore_unproven')
    ? 'Pipe the saved recovery key into gbrain custody recovery confirm --recovery-key-stdin. That proves the backup in storage. Then run gbrain custody reload.'
    : storage !== null ? 'Run gbrain custody backup --to-storage. It stores the new bytes too, when the storage works.'
      : `Set up storage and run gbrain custody backup. Without storage: run gbrain custody backup --out <file>, which holds every version and the newest file, and move that file off this machine. When the owner agrees to drop the oldest version here, preview ${entries.map(entry => `gbrain custody remove ${entry.id} --version ${entry.previous.at(-1)?.version_id ?? '<version>'} --accept-loss`).join(' and ')} and apply it. Then run gbrain custody reload.`;
  return { code: 'custody_seal_blocked', message: `The files of these changed, and storing the new bytes here would delete an older version that no proven backup holds: ${ids.join(', ')}. Nothing was deleted, and every backup carries the new bytes. ${way}`, ids: [...ids] };
}
export const unusableNotice = ({ id, reason, at }: Unusable): Notice => ({
  code: 'custody_native_unusable', ids: [id], detail: { reason, path: at },
  message: `gbrain could not read the native file of ${id}, so what is stored may be older. ${reason === 'still_changing' ? 'A program kept writing it. Run the same command again.' : repairNative(reason, at)}`,
});
