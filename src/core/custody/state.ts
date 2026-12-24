/**
 * The store: what `state.json` says, who may open it, and the lock and recovery that every writing command goes through.
 *
 * Reading needs no lock and never repairs anything. Writing takes the lock, finishes what an earlier crash left, and only
 * then runs, so a command always starts from a whole set.
 */
import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { gbrainPath } from '../config.ts';
import { mkdirPrivate } from '../atomic-write.ts';
import { flushDirectory } from '../fs-durable.ts';
import { acquireNativeLock } from '../persistence/native-lock.ts';
import { isOpenElsewhere } from './alone.ts';
import { ChangeConflictError, digestAt, dropFrom, dropSealed, finishChange, fromRecord, isSealedAs, locateSealed, newFiles, placeNew, recordText, removeEmpty, STORED_PATH, reachedStep, statePath, writeNewPrivateFile, writeState, type CustodyDirs } from './change.ts';
import { EnvelopeError, isRecipient, machineKeyIdOf, openRaw, recoveryCheck, recoveryIdOf, sameHex, sealedDigest } from './envelope.ts';
import { custodyError, isCustodyError } from './errors.ts';
import { holdFolder, isHolding } from './made.ts';
import { requireStoreDisk } from './owner-only.ts';
import { keyLeftAt, openMachineKey, writeKeyFile, type OpenKey } from './keys.ts';
import { shellPath } from './shown.ts';
import { holdStops } from './stop.ts';
import { BUNDLE_ID, CREDENTIAL_ID, CREDENTIAL_TYPES, isText, VERSION_ID, type CustodyState, type Receipt, type VersionRecord } from './types.ts';

export const MAX_STORED_BYTES = 64 * 1024 * 1024;
export const MAX_STORED_VERSIONS = 1000;
export const MAX_CREDENTIALS = 1000;
export const LOCK_WAIT_MS = 10_000;

export interface Session { dirs: CustodyDirs; state: CustodyState; machine: OpenKey; authKey: Buffer }

export function custodyDirs(home: string = gbrainPath()): CustodyDirs {
  return { home, custody: join(home, 'custody'), creds: join(home, 'creds') };
}
export const currentPath = (dirs: CustodyDirs, id: string): string => join(dirs.creds, `${id}.yaml.age`);
export const versionPath = (dirs: CustodyDirs, versionId: string): string => join(dirs.custody, 'versions', `${versionId}.age`);
export const pendingBundlePath = (dirs: CustodyDirs, bundleId: string): string => join(dirs.home, 'custody-pending', `${bundleId}.age`);

/** Every stored version with the file that holds it now. */
export function* storedFiles(dirs: CustodyDirs, state: CustodyState): Generator<{ record: VersionRecord; path: string; place: 'current' | 'previous' | 'unverified' }> {
  for (const entry of state.credentials) {
    yield { record: entry.current, path: currentPath(dirs, entry.id), place: 'current' };
    for (const record of entry.previous) yield { record, path: versionPath(dirs, record.version_id), place: 'previous' };
  }
  for (const record of state.unverified) yield { record, path: versionPath(dirs, record.version_id), place: 'unverified' };
}

const listFolder = (path: string): string[] => {
  try { return readdirSync(path); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
};
export const recordAt = (path: string): CustodyState | null => {
  try { if (!lstatSync(path).isFile()) return null; const value: unknown = JSON.parse(readFileSync(path, 'utf8')); return isState(value) ? value : null; } catch { return null; } // silent-read-ok: null is a record that can't be used, and every caller names it
};
const recordsOf = (state: CustodyState): VersionRecord[] => [...state.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...state.unverified];
export const versionIdsOf = (state: CustodyState): string[] => recordsOf(state).map(record => record.version_id);

export const isFolder = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false;
export const namesIn = (folder: string): string[] => isFolder(folder) ? readdirSync(folder).sort() : [];
/** Where the versions and the record are in a copied gbrain folder, or in a store that was moved aside. */
export const custodyIn = (folder: string): string => isFolder(join(folder, 'versions')) ? folder : join(folder, 'custody');

/** Every encrypted file under a folder, with the id or version that its own name promises. The ones in use come first. */
export function filesIn(folder: string): Array<{ path: string; id: string | null; version: string | null }> {
  const custody = custodyIn(folder);
  const inUse = [folder, join(folder, 'creds')];
  const staging = [...inUse.flatMap(at => namesIn(at).filter(name => name.startsWith('.staged-')).map(name => join(at, name))), ...namesIn(join(custody, 'staged')).map(name => join(custody, 'staged', name))];
  return [
    ...inUse.flatMap(at => namesIn(at).filter(name => name.endsWith('.yaml.age')).map(name => ({ path: join(at, name), id: name.slice(0, -'.yaml.age'.length), version: null }))),
    ...staging.flatMap(at => namesIn(at).map(name => ({ path: join(at, name), id: null, version: null }))),
    ...namesIn(join(custody, 'versions')).map(name => ({ path: join(custody, 'versions', name), id: null, version: name.replace(/\.age$/, '') })),
  ];
}

/** `not_here` lists versions that are not stored in this store; null when the old record can't be read. */
export interface OldStore { name: string; folders: string[]; credentials: string[] | null; not_here: string[] | null }
const oldStamps = (dirs: CustodyDirs): string[] => [...new Set([...listFolder(dirs.home).filter(name => /^custody\.old-[\w-]+$/.test(name)).map(name => name.slice(12)), ...listFolder(dirs.creds).filter(name => /^\.old-[\w-]+$/.test(name)).map(name => name.slice(5))])].sort();
/** Every set that `init --start-over` moved aside. */
export function allOldStores(dirs: CustodyDirs): OldStore[] {
  const here = new Set(versionIdsOf(readState(dirs)));
  return oldStamps(dirs).map(stamp => {
    const name = `custody.old-${stamp}`;
    const record = recordAt(join(dirs.home, name, 'state.json'));
    return {
      name, folders: [join(dirs.home, name), join(dirs.creds, `.old-${stamp}`)].filter(path => existsSync(path)),
      credentials: record && [...new Set([...record.credentials, ...record.unverified].map(item => item.id))].sort(), not_here: record && versionIdsOf(record).filter(id => !here.has(id)),
    };
  });
}
/**
 * The ones that may still hold the only copy of something. A set is dealt with when every version in its record is stored
 * here again and every encrypted file in it is one that its record knows, byte for byte.
 */
export function oldStores(dirs: CustodyDirs): OldStore[] {
  const settled = readState(dirs).settled_sets;
  return allOldStores(dirs).filter(({ name, folders, not_here }) => {
    const record = recordAt(join(dirs.home, name, 'state.json'));
    if (!record || record.drafts.length > 0 || not_here!.length > 0 && !settled.includes(name)) return true;
    const known = new Set(recordsOf(record).map(item => item.sealed_sha256));
    return folders.flatMap(filesIn).some(({ path }) => { try { return !known.has(digestAt(path)!); } catch { return true; } });
  });
}
/** Remembers the sets that were stored here again, so a version dropped later never brings one back. Call only under the lock. */
function noteSettled(dirs: CustodyDirs, state: CustodyState): CustodyState {
  const all = allOldStores(dirs).map(item => item.name);
  if (all.length === 0) return state;
  const open = new Set(oldStores(dirs).map(item => item.name));
  const settled_sets = all.filter(name => !open.has(name));
  if (settled_sets.join() === state.settled_sets.join()) return state;
  const next = { ...state, settled_sets };
  writeState(dirs, next);
  return next;
}
/** Folders of a change that has not finished. They belong to the store that made them. */
export const stagedFoldersIn = (dirs: CustodyDirs): string[] => listFolder(dirs.creds).filter(name => /^\.staged-[0-9a-f]{16}$/.test(name));
export const sealedFilesIn = (dirs: CustodyDirs): string[] => listFolder(dirs.creds).filter(name => name.endsWith('.yaml.age'));

export const switchPath = (dirs: CustodyDirs): string => join(dirs.home, 'custody-switch.json');
export interface SwitchRecord { version: 1; building: string; previous: string; credentials: string[] }
/** Where the credential files of the old set go. Always worked out here: a copied home must not use the paths of the one it came from. */
export function movedCredentials(dirs: CustodyDirs, previous: string): string {
  const sameDisk = !existsSync(dirs.creds) || statSync(dirs.creds).dev === statSync(dirs.home).dev;
  return sameDisk ? join(dirs.home, previous, 'creds') : join(dirs.creds, `.old-${previous.slice('custody.old-'.length)}`);
}
let statOf = (path: string): BigIntStats => statSync(path, { bigint: true });
/** Test hook: what the disk says about a folder. */
export const __setStatForTest = (next: typeof statOf | null): void => { statOf = next ?? (path => statSync(path, { bigint: true })); };
/**
 * Which folder this is: its number on the disk and when it was made. A copy has other values, and a restart changes neither.
 * The number of the disk itself is left out, because a restart can change it.
 */
export const folderStamp = (path: string): string => { const { ino, birthtimeNs } = statOf(path); return createHash('sha256').update(`${ino}:${birthtimeNs}`).digest('hex').slice(0, 16); };
/** Which home made something. What a copied home holds never lets it delete a key or a file that the first home may use by now. */
export const homeStamp = (dirs: Pick<CustodyDirs, 'home'>): string => folderStamp(dirs.home);
export const stampedName = (dirs: Pick<CustodyDirs, 'home'>): string => `${randomBytes(8).toString('hex')}${homeStamp(dirs)}`;
/** False when the key is on another disk than this home. Then a cloned disk, which has the same number, can share that key with this home. */
export const keyWithHome = (dirs: Pick<CustodyDirs, 'home'>, path: string): boolean => { const stat = lstatSync(path, { throwIfNoEntry: false }); return !stat || stat.dev === statSync(dirs.home).dev; };
/**
 * Whether the disk of a folder really keeps creation times. A runtime can also repeat the last change instead, and a new folder
 * can honestly have equal times. So one folder from here up to the top of the same disk has to show a difference.
 */
export function hasBirth(path: string): boolean {
  const first = statOf(path);
  for (let at = path, stat = first; stat.dev === first.dev && stat.birthtimeNs > 0n; at = dirname(at), stat = statOf(at)) {
    if (stat.birthtimeNs !== stat.ctimeNs && stat.birthtimeNs !== stat.mtimeNs) return true;
    if (dirname(at) === at) break;
  }
  return false;
}
/** Null when this home made it. Otherwise why nothing of it may be deleted here. */
export type Away = 'other_home' | 'unknown_home' | null;
export const awayFrom = (dirs: Pick<CustodyDirs, 'home'>, stamp: string): Away => !hasBirth(dirs.home) ? 'unknown_home' : stamp === homeStamp(dirs) ? null : 'other_home';
/** The same for a name that ends in the stamp. */
export const nameAway = (dirs: Pick<CustodyDirs, 'home'>, name: string): Away => awayFrom(dirs, name.slice(-16));

function readSwitch(dirs: CustodyDirs): SwitchRecord | null {
  try {
    const record = JSON.parse(readFileSync(switchPath(dirs), 'utf8')) as SwitchRecord;
    return /^custody\.new-[0-9a-f]{80}$/.test(record.building) && /^custody\.old-[\w-]+$/.test(record.previous) && record.credentials.every(name => name === basename(name)) ? record : null;
  } catch { return null; } // silent-read-ok: every caller says that it can't be finished
}
/** Where the new store is. Only the very record that the start-over wrote counts, so a copy that lacks it is never taken for a finished one. */
function newStoreOf(dirs: CustodyDirs, record: SwitchRecord): 'prepared' | 'in_place' | null {
  const isNew = (folder: string): boolean => { const path = join(folder, 'state.json'); return existsSync(path) && digestAt(path) === recordOf(record.building); };
  if (isNew(dirs.custody)) return 'in_place';
  // A copy that was made file by file can have the old store in both places. Then the new one has nowhere to go.
  return isNew(join(dirs.home, record.building)) && !(existsSync(dirs.custody) && existsSync(join(dirs.home, record.previous))) ? 'prepared' : null;
}
const cannotFinish = (): never => unusable('start_over_incomplete', 'A start-over was stopped, and it cannot be finished here: the new store that it had prepared is not here, or not whole. This can be a copy that was made in the middle of it.', 'If this is a copy, go back to the original folder. Otherwise run gbrain custody init --start-over with --recovery-out <file>. It moves everything that is here aside, and deletes no key and no credential. Then gbrain custody doctor says how to bring the old credentials back. Keep every recovery key and machine key until you have them.');
/**
 * Where a start-over puts the old set. After one that stopped half-way and can't be finished, the rest goes to what it had moved,
 * because the record there names the key that opens it.
 */
export function previousFor(dirs: CustodyDirs, credentials: readonly string[], fresh: string): string {
  const begun = existsSync(dirs.custody) ? undefined : readSwitch(dirs)?.previous;
  return begun && isFolder(join(dirs.home, begun)) && !credentials.some(name => existsSync(join(movedCredentials(dirs, begun), name))) ? begun : fresh;
}

/** Finishes the folder moves of `init --start-over`. Each is skipped when it was already made. Call only under the lock. */
export function finishSwitch(dirs: CustodyDirs, detail: Record<string, unknown> = {}): void {
  if (!existsSync(switchPath(dirs))) return;
  const gone: string[] = [], record = readSwitch(dirs), ready = record && newStoreOf(dirs, record);
  if (!ready) return cannotFinish();
  const building = join(dirs.home, record.building);
  const previous = join(dirs.home, record.previous), moves = ready === 'prepared';
  if (moves) reachedStep('switch_recorded');
  if (moves && !existsSync(previous)) { if (existsSync(dirs.custody)) renameSync(dirs.custody, previous); else mkdirSync(previous, { mode: 0o700 }); }
  // With the new store in place only a copy that was made file by file still has some of them here. The new store is empty, so they are the old one's.
  if (moves || record.credentials.some(name => existsSync(join(dirs.creds, name)))) {
    const to = movedCredentials(dirs, record.previous);
    mkdirSync(to, { recursive: true, mode: 0o700 });
    for (const name of record.credentials) {
      const from = join(dirs.creds, name), at = join(to, name);
      if (existsSync(from)) { if (!placeNew(from, at) && moves) inTheWay(at); reachedStep('switch_credential'); }
      else if (moves && !existsSync(at)) gone.push(from);
    }
    flushDirectory(to); flushDirectory(dirname(to));
    if (existsSync(dirs.creds)) flushDirectory(dirs.creds);
    flushDirectory(dirs.home);
  }
  if (moves) {
    reachedStep('switch_moved');
    renameSync(building, dirs.custody);
    flushDirectory(dirs.home);
  }
  unlinkSync(switchPath(dirs));
  flushDirectory(dirs.home);
  // Said once, by the command that finishes the switch, because nothing else knows these names.
  if (gone.length > 0) throw custodyError('custody_storage_error', `The new store is ready, and the old one is in ${shellPath(previous)}. But this was not there any more when the old store was moved: ${gone.map(shellPath).join(' ')}. Another program moved or deleted it at the same time.`, { changed: 'partial', next: 'Look for those files, and put them with the old store. They open only with its keys. Then go on: the next command works as usual.', detail });
}

/** What an earlier store left behind. Any of it means the store is damaged, never that this home is new. */
export function storeStatus(dirs: CustodyDirs): 'absent' | 'present' | 'damaged' {
  if (existsSync(switchPath(dirs))) return 'damaged';
  if (existsSync(statePath(dirs))) return 'present';
  if (existsSync(dirs.custody) || sealedFilesIn(dirs).length > 0
    || listFolder(dirs.home).some(name => name.startsWith('custody.old-')) || listFolder(dirs.creds).some(name => name.startsWith('.old-'))) return 'damaged';
  return 'absent';
}

const unusable = (reason: string, message: string, next?: string): never => { throw custodyError('custody_state_unusable', message, { reason, ...(next ? { next } : {}) }); };

const octal = (mode: number): string => (mode & 0o777).toString(8).padStart(4, '0');
function requirePrivate(path: string, wanted: 0o600 | 0o700): void {
  const stat = lstatSync(path);
  if (wanted === 0o700 ? !stat.isDirectory() : !stat.isFile()) unusable('malformed', `The store's ${basename(path)} is not a regular ${wanted === 0o700 ? 'folder' : 'file'}.`);
  if (process.getuid && stat.uid !== process.getuid()) unusable('unsafe_permissions', `Another user owns the store's ${basename(path)}.`, 'Have the owner of this gbrain home check who changed the file.');
  if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) {
    unusable('unsafe_permissions', `Other users can read the store's ${basename(path)}.`, `Run chmod ${wanted.toString(8)} ${shellPath(path)} (its mode is ${octal(stat.mode)}, and it has to be ${octal(wanted)}).`);
  }
}

const HEX64 = /^[0-9a-f]{64}$/;
function isVersionRecord(value: unknown): value is VersionRecord {
  const record = value as VersionRecord;
  return typeof record === 'object' && record !== null && isText(CREDENTIAL_ID, record.id) && isText(VERSION_ID, record.version_id)
    && CREDENTIAL_TYPES.includes(record.type) && Number.isSafeInteger(record.size) && isText(HEX64, record.sealed_sha256)
    && typeof record.origin?.status === 'string' && typeof record.excluded === 'boolean' && typeof record.contested === 'boolean';
}

/** Checks the shape that later code relies on, so a damaged or hand-edited file stops here and not half-way through a write. */
export function isState(value: unknown): value is CustodyState {
  const state = value as CustodyState;
  if (typeof state !== 'object' || state === null || state.version !== 1) return false;
  const lists = [state.credentials, state.unverified, state.drafts, state.accepting, state.pending_bundles, state.live_pending, state.keys_still_needed, state.receipts, state.never_readable, state.managed_ok, state.match_keys, state.settled_sets, state.recovery?.restore_proofs, state.recovery?.known_key_files];
  if (state.creds_dir !== null && typeof state.creds_dir !== 'string') return false;
  if (state.readable_pending !== null && !(typeof state.readable_pending === 'object' && typeof state.readable_pending.folder === 'string' && Array.isArray(state.readable_pending.files) && state.readable_pending.files.every(file => isText(CREDENTIAL_ID, file.id) && isText(VERSION_ID, file.version_id)))) return false;
  const { applying } = state;
  if (applying !== null && !(typeof applying === 'object' && isText(/^[0-9a-f]{16}$/, applying.op) && Array.isArray(applying.files) && applying.files.every(file => isText(STORED_PATH, file.target) && (file.staged === null || isText(STORED_PATH, file.staged))))) return false;
  if (!lists.every(Array.isArray) || typeof state.machine_key?.path !== 'string' || typeof state.auto_backup !== 'boolean') return false;
  if (!state.credentials.every(entry => isText(CREDENTIAL_ID, entry.id) && entry.current?.id === entry.id && Array.isArray(entry.previous) && [entry.current, ...entry.previous].every(isVersionRecord))) return false;
  if (!state.unverified.every(isVersionRecord) || !state.pending_bundles.every(bundle => isText(BUNDLE_ID, bundle.bundle_id))) return false;
  const ids = state.credentials.map(entry => entry.id);
  const versions = [...state.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...state.unverified].map(record => record.version_id);
  return new Set(ids).size === ids.length && new Set(versions).size === versions.length;
}

/** Whether both keys in a record are the ones that their ids name. Otherwise nothing says which key the store uses. */
const keysMatch = ({ recovery, machine_key: machine }: CustodyState): boolean => isRecipient(recovery.recipient) && recoveryIdOf(recovery.recipient) === recovery.recovery_id && isRecipient(machine.recipient) && machineKeyIdOf(machine.recipient) === machine.id;

/** Says what a stopped `init --start-over` left. Its new keys are named, because the store needs them as soon as it is finished. */
function unfinishedStartOver(dirs: CustodyDirs): never {
  const record = readSwitch(dirs), ready = record && newStoreOf(dirs, record);
  if (!ready) return cannotFinish();
  const next = recordAt(ready === 'prepared' ? join(dirs.home, record.building, 'state.json') : statePath(dirs));
  const recovery_key = next?.recovery.written_to ?? null, machine_key = next?.machine_key.path ?? null;
  throw custodyError('custody_state_unusable', [
    'A start-over was stopped before everything was in its new place. No credential is gone: the old store is kept whole.',
    ...(recovery_key ? [`The new recovery key is in ${shellPath(recovery_key)}. Keep it.`] : []), ...(machine_key ? [`The new machine key is in ${shellPath(machine_key)}. Keep it.`] : []),
  ].join(' '), { reason: 'start_over_unfinished', next: 'Run gbrain custody remove --leftover-notices. It finishes the start-over and deletes no key and no credential. Then gbrain custody doctor says how to bring the old credentials back.', detail: { recovery_key, machine_key } });
}

/** Reads the record without any key. Throws when there is no store, or when it cannot be trusted. */
export function readState(dirs: CustodyDirs): CustodyState {
  if (existsSync(switchPath(dirs))) return unfinishedStartOver(dirs);
  const status = storeStatus(dirs);
  if (status === 'absent') throw custodyError('custody_not_initialized', 'This gbrain home has no encrypted credential store yet.');
  if (status === 'damaged') return unusable('missing', 'The store\'s record is missing, but some of its files are still here.');
  requirePrivate(dirs.custody, 0o700);
  requirePrivate(statePath(dirs), 0o600);
  let parsed: unknown;
  try { parsed = JSON.parse(readFileSync(statePath(dirs), 'utf8')); } catch { return unusable('malformed', 'The store\'s record cannot be read.'); }
  if (!isState(parsed)) return unusable('malformed', 'The store\'s record does not have the expected shape.');
  if (parsed.creds_dir !== null && parsed.creds_dir !== dirs.creds) return unusable('other_credentials_folder', 'This store keeps its encrypted files in another folder than the one gbrain would use now.', `Its record names ${shellPath(parsed.creds_dir)}. Point gbrain at that folder again.`);
  if (!keysMatch(parsed)) {
    return unusable('check_failed', 'A key setting in the store\'s record does not match its own id.');
  }
  return fromRecord(dirs, parsed);
}

/** Opens the store with this machine's key and proves the recovery setting before anything relies on it. */
export async function openStore(dirs: CustodyDirs): Promise<Session> { const state = readState(dirs); return { dirs, state, ...await openRecordKeys(state) }; }
async function openRecordKeys(state: CustodyState): Promise<{ machine: OpenKey; authKey: Buffer }> {
  const machine = await openMachineKey(state.machine_key);
  let authKey: Buffer;
  try { authKey = await openRaw(Buffer.from(state.recovery.auth_key_sealed_b64, 'base64'), machine.identity, 1); }
  catch (error) { if (error instanceof EnvelopeError) return unusable('check_failed', 'The store\'s recovery setting cannot be opened with this machine\'s key.'); throw error; }
  if (!sameHex(state.recovery.check, recoveryCheck(authKey, state.recovery.recipient))) return unusable('check_failed', 'The store\'s recovery setting was changed or is damaged.');
  return { machine, authKey };
}
/** The keys of a store that was moved aside here, as long as its machine key still opens it. Null for any other folder. */
export async function keysOfOldStore(dirs: CustodyDirs, folder: string): Promise<{ key: OpenKey; authKey: Buffer; machine_key: string } | null> {
  if (existsSync(switchPath(dirs)) || storeStatus(dirs) !== 'present' || !isFolder(folder)) return null;
  const set = allOldStores(dirs).find(item => item.folders.some(path => realpathSync(path) === realpathSync(folder)));
  if (!set) return null;
  // A start-over that stopped half-way can leave files in another set than their record. The record knows them byte for byte.
  const digests = new Set(set.folders.flatMap(filesIn).filter(({ path }) => lstatSync(path).isFile()).map(({ path }) => digestAt(path)));
  const own = recordAt(join(dirs.home, set.name, 'state.json')), knows = (item: CustodyState | null): boolean => item !== null && recordsOf(item).some(({ sealed_sha256 }) => digests.has(sealed_sha256));
  const record = knows(own) ? own : allOldStores(dirs).map(item => recordAt(join(dirs.home, item.name, 'state.json'))).find(knows) ?? own;
  if (!record || !keysMatch(record)) return null;
  try {
    const { machine, authKey } = await openRecordKeys(record);
    return { key: { id: record.recovery.recovery_id, recipient: record.recovery.recipient, identity: machine.identity }, authKey, machine_key: record.machine_key.path };
  } catch (error) { if (isCustodyError(error)) return null; throw error; }
}

/** The names of the encrypted files are the credentials' names, so only the owner may list the folder. */
function keepPrivate(folder: string): void {
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (process.platform !== 'win32' && stat?.isDirectory() && (stat.mode & 0o077) !== 0 && stat.uid === process.getuid?.()) chmodSync(folder, 0o700);
}

export async function withStoreLock<T>(dirs: CustodyDirs, work: () => Promise<T>, /** `init --start-over` itself, which is also the way out of one that can't be finished. */ startsOver = false): Promise<T> {
  // Something else can be mounted deeper in the folder.
  for (const folder of [dirs.home, dirs.creds, dirs.custody, join(dirs.custody, 'versions'), join(dirs.custody, 'staged'), unfinishedFolder(dirs), join(dirs.home, 'custody-pending')]) requireStoreDisk(folder, dirs.home);
  mkdirSync(dirs.home, { recursive: true, mode: 0o700 });
  if (isHolding()) { holdFolder(dirs.home); writeNewPrivateFile(join(dirs.home, 'custody.lock'), Buffer.alloc(0)); }
  const lock = await acquireNativeLock(join(dirs.home, 'custody.lock'), { timeoutMs: LOCK_WAIT_MS });
  if (!lock) throw custodyError('custody_lock_busy', 'Another custody command is still running after 10 seconds.');
  try { return await holdStops('change', async () => {
    requireStoreDisk(dirs.home, dirs.home);
    try { finishSwitch(dirs); } catch (error) { if (!startsOver || !existsSync(switchPath(dirs))) throw error; }
    const sweep = async (): Promise<void> => { if (!existsSync(switchPath(dirs))) await sweepStaged(dirs); };
    await sweep(); keepPrivate(dirs.creds);
    const done = await work();
    await sweep();
    return done;
  }); } catch (error) { if (error instanceof ChangeConflictError) return arrivedMeanwhile(dirs, error); throw error; } finally { await lock.release(); }
}

const unpublishedStores = (dirs: CustodyDirs): string[] => existsSync(dirs.home) ? listFolder(dirs.home).filter(item => /^custody\.new-[0-9a-f]+$/.test(item)) : [];
/**
 * The ids of every key that a store here uses: the store in use, the new one while `--start-over` still moves folders, and
 * those moved aside. `known` is false when one of them has no record that can be read, so an id that is missing proves nothing.
 */
export function keysInUse(dirs: CustodyDirs): { ids: ReadonlySet<string>; /** Where their machine keys are. */ paths: ReadonlySet<string>; known: boolean } {
  let paths: string[];
  try { paths = [
    ...(existsSync(dirs.custody) || sealedFilesIn(dirs).length > 0 ? [statePath(dirs)] : []),
    ...[...(existsSync(switchPath(dirs)) ? unpublishedStores(dirs) : []), ...oldStamps(dirs).map(stamp => `custody.old-${stamp}`)].map(name => join(dirs.home, name, 'state.json')),
  ]; } catch { return { ids: new Set(), paths: new Set(), known: false }; } // silent-read-ok: the answer says that it isn't known
  const records = paths.map(recordAt);
  return { ids: new Set(records.flatMap(state => state ? [state.machine_key.id, state.recovery.recovery_id] : [])), paths: new Set(records.flatMap(state => state ? [state.machine_key.path] : [])), known: records.every(state => state !== null && keysMatch(state)) };
}
/** The machine keys of stores that a killed command never put in place. In a copied home they are `away`: the first home may have put that store in place since. Call only under the lock. */
export function unpublishedKeys(dirs: CustodyDirs): Array<{ id: string; path: string; store: string; away: Away; /** On the same disk as this home. */ beside: boolean }> {
  const { ids, paths } = keysInUse(dirs);
  return unpublishedStores(dirs).flatMap(store => { const key = recordAt(join(dirs.home, store, 'state.json'))?.machine_key; return key && !ids.has(key.id) && !paths.has(key.path) ? [{ id: key.id, path: key.path, store, away: nameAway(dirs, store), beside: keyWithHome(dirs, key.path) }] : []; });
}

/** What a new store is called until it is put in place. The name says which record gbrain wrote there, so another file that only looks like one is never taken for it. */
export const buildingName = (dirs: CustodyDirs, state: CustodyState): string => `custody.new-${sealedDigest(Buffer.from(recordText(dirs, state)))}${homeStamp(dirs)}`;
const recordOf = (folder: string): string | null => /^custody\.new-([0-9a-f]{64})[0-9a-f]{16}$/.exec(basename(folder))?.[1] ?? null;
/** Whether another program can still write into a file, so that it won't be deleted. On macOS that takes most of a second, so there only an empty one is asked about: it says nothing about what it is. */
function isBusy(path: string, isEmpty: boolean): boolean {
  if (process.platform !== 'linux' && !isEmpty) return false;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try { return isOpenElsewhere(fd, path) === true; } finally { closeSync(fd); }
}

function noteKey(dirs: CustodyDirs, machine_key: { id: string; path: string }, stamp: string): void {
  mkdirPrivate(unfinishedFolder(dirs));
  writeNewPrivateFile(join(unfinishedFolder(dirs), `${randomBytes(8).toString('hex')}${stamp}.json`), Buffer.from(JSON.stringify({ machine_key }), 'utf8'));
}
export const unfinishedFolder = (dirs: Pick<CustodyDirs, 'home'>): string => join(dirs.home, 'custody-unfinished');
/**
 * The folders in which killed commands were writing encrypted files. `only` lists what is in them and can't be read from
 * this store now, or is still open in another program. In a copied home one of those can be the only copy, because the first home may have finished the change.
 * The same version under other keys counts too, so a version is spared only when this machine's key opens it here.
 */
export async function stagedLeft(dirs: CustodyDirs): Promise<Array<{ folder: string; only: string[]; /** What may go: each file with its digest, and each folder with null. */ spent: Map<string, string | null> }>> {
  const { custody, creds, home } = dirs, at = join(custody, 'staged');
  let state: CustodyState | null = null;
  try { if (storeStatus(dirs) === 'present') state = readState(dirs); } catch { /* silent-read-ok: then nothing here counts as stored */ }
  const folders = [
    ...stagedFoldersIn(dirs).filter(name => name.slice(8) !== state?.applying?.op).map(name => join(creds, name)),
    ...listFolder(at).filter(name => /^[0-9a-f]{16}$/.test(name) && name !== state?.applying?.op).map(name => join(at, name)), ...unpublishedStores(dirs).map(name => join(home, name)),
  ].map(folder => ({ folder, paths: readdirSync(folder, { recursive: true, encoding: 'utf8' }).map(name => join(folder, name)) }));
  const nameOf = (path: string): { version?: string; digest?: string } => { const found = /(?:^|-)(cu_[0-9a-f]{16})(?:-([0-9a-f]{64}))?\.age$/.exec(basename(path)); return { version: found?.[1], digest: found?.[2] }; };
  const named = new Set(folders.flatMap(({ paths }) => paths.flatMap(path => nameOf(path).version ?? []))), opens = new Map<string, string>();
  if (state && named.size > 0) try {
    const session = await openStore(dirs), { openVersion } = await import('./entries.ts');
    for (const { record, path } of storedFiles(dirs, session.state)) if (named.has(record.version_id)) try { await openVersion(session, session.machine.identity, record, path); opens.set(record.version_id, record.sealed_sha256); } catch { /* silent-read-ok: a version that doesn't open is not counted */ }
  } catch { /* silent-read-ok: without the machine key nothing here counts as stored */ }
  return folders.map(({ folder, paths }) => {
    // A new store has a record of what it holds, and its folder says which one. Elsewhere the name of the file says what gbrain wrote.
    const its = recordOf(folder), at = join(folder, 'state.json'), record = its !== null && lstatSync(at, { throwIfNoEntry: false })?.isFile() && sealedDigest(readFileSync(at)) === its ? recordAt(at) : null;
    const written = new Set(record ? recordsOf(record).map(item => item.sealed_sha256) : []);
    /** The digest when these bytes are gbrain's own and nothing would be lost with them. A name alone doesn't show that. */
    const spentAs = (path: string): string | null => {
      if (!lstatSync(path).isFile()) return null;
      const bytes = readFileSync(path), digest = sealedDigest(bytes), { version, digest: said } = nameOf(path);
      const spent = bytes.length === 0 || digest === its || version && opens.has(version) && (said === digest || written.has(digest) || opens.get(version) === digest);
      return spent && !isBusy(path, bytes.length === 0) ? digest : null;
    };
    const spent = new Map<string, string | null>();
    for (const path of paths) if (lstatSync(path).isDirectory()) spent.set(path, null); else { const digest = spentAs(path); if (digest !== null) spent.set(path, digest); }
    return { folder, only: paths.filter(path => !spent.has(path)), spent };
  });
}
/** Deletes those that hold nothing of their own. The machine key of a store that was never put in place stays, and gets a record of its own, so every command names it until the owner deletes it. */
export async function sweepStaged(dirs: CustodyDirs): Promise<void> {
  const left = (await stagedLeft(dirs)).filter(({ only }) => only.length === 0);
  if (left.length === 0) return;
  for (const { id, path, store } of unpublishedKeys(dirs)) if (left.some(({ folder }) => folder === join(dirs.home, store)) && await keyLeftAt({ id, path })) noteKey(dirs, { id, path }, store.slice(-16));
  for (const { folder, spent } of left) {
    // What isn't the same any more stays, and the folder with it. Then the next look names it.
    for (const [path, digest] of [...spent].reverse()) {
      reachedStep(`sweep ${path}`);
      if (digest === null) removeEmpty(path);
      else try { dropSealed(path, digest); } catch (error) { if (!(error instanceof ChangeConflictError)) throw error; }
    }
    removeEmpty(folder);
  }
  removeEmpty(join(dirs.custody, 'staged'));
}

/** The same when the file arrived while this command was making its own change. A saved change waits for the owner to move that file. */
function arrivedMeanwhile(dirs: CustodyDirs, { path, was }: ChangeConflictError): never {
  if (!recordAt(statePath(dirs))?.applying) return inTheWay(path, was);
  if (!was && !lstatSync(path, { throwIfNoEntry: false })) throw custodyError('custody_entry_damaged', `Another program moved or deleted ${shellPath(path)} right after this change had put it there. The change is saved, but not finished.`, { reason: 'file_in_the_way', changed: 'partial', next: 'Run gbrain custody backup or any other command that writes, which puts it there again and finishes the change.', detail: { path, was } });
  throw custodyError('custody_entry_damaged', `Another program put a file where this change writes, or still has one open there. gbrain kept that file. The change is saved, but not finished.${was ? ` The file was called ${shellPath(was)}, and another one has that name now.` : ''}`, { reason: 'file_in_the_way', changed: 'partial', next: `Move ${shellPath(path)} to another private folder, and keep it until you know what it is. Then run gbrain custody backup or any other command that writes, which finishes the change.`, detail: { path, was } });
}
const inTheWay = (path: string, was: string | null = null): never => { throw custodyError('custody_entry_damaged', `A file that this store did not write, or that another program still has open, is where the change would write or delete, so nothing was done.${was ? ` It was called ${shellPath(was)}, and another file has that name now.` : ''}`, { reason: 'file_in_the_way', next: `Move ${shellPath(path)} to another private folder, and keep it until you know what it is. Then run the same command again.`, detail: { path } }); };

/** Finishes a committed change, or says which file the owner has to look at first. */
export function finishOrExplain(dirs: CustodyDirs, state: CustodyState): CustodyState {
  try { return finishChange(dirs, state); }
  catch (error) {
    if (!(error instanceof ChangeConflictError)) throw error;
    return inTheWay(error.path, error.was);
  }
}

/** Finishes file moves that a crash interrupted. Needs no key. Call only under the lock. */
export function finishInterrupted(dirs: CustodyDirs): CustodyState {
  return noteSettled(dirs, finishOrExplain(dirs, readState(dirs)));
}

/** Runs one writing command: lock, finish earlier work, open, run. */
export async function withStore<T>(dirs: CustodyDirs, work: (session: Session) => Promise<T>): Promise<T> {
  return withStoreLock(dirs, async () => {
    finishInterrupted(dirs);
    const session = await openStore(dirs);
    if (session.state.readable_pending) session.state = (await import('./readable.ts')).settleReadable(dirs, session.state);
    if (session.state.accepting.length > 0) await (await import('./accept.ts')).finishAccepting(session);
    return work(session);
  });
}

/**
 * Publishes a new store in one rename. Files for `creds/` go out staged and listed in `applying`, so a crash after the
 * rename is finished by the next command and a crash before it leaves a home with no store. The record is written
 * first. So after a kill it says which of the other files gbrain wrote, and where the machine key went if this store is never published.
 */
export function publishNewStore(dirs: CustodyDirs, state: CustodyState, machineIdentity: string, files: { versions: ReadonlyArray<{ versionId: string; bytes: Buffer }>; current: ReadonlyArray<{ id: string; versionId: string; bytes: Buffer; digest: string }> }): CustodyState {
  const op = randomBytes(8).toString('hex');
  const staging = join(dirs.creds, `.staged-${op}`);
  const stagedAt = (file: { versionId: string; digest: string }): string => join(staging, `${file.versionId}-${file.digest}.age`);
  const next: CustodyState = {
    ...state,
    applying: files.current.length === 0 ? null : { op, kind: 'create', files: files.current.map(file => ({ staged: stagedAt(file), target: currentPath(dirs, file.id), old_sha256: null, new_sha256: file.digest })) },
  };
  const building = join(dirs.home, buildingName(dirs, next)), its = recordOf(building), made = newFiles();
  try {
    for (const folder of [building, join(building, 'versions')]) { mkdirSync(folder, { recursive: true, mode: 0o700 }); holdFolder(folder); }
    writeState({ ...dirs, custody: building }, next);
    reachedStep('new_recorded');
    for (const file of files.versions) made.write(join(building, 'versions', `${file.versionId}.age`), file.bytes);
    flushDirectory(join(building, 'versions'));
    reachedStep('new_versions');
    if (files.current.length > 0) {
      const madeCreds = !existsSync(dirs.creds);
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      for (const file of files.current) made.write(stagedAt(file), file.bytes);
      flushDirectory(staging); flushDirectory(dirs.creds);
      if (madeCreds) flushDirectory(dirs.home);
      reachedStep('new_staged');
    }
    writeKeyFile(state.machine_key.path, machineIdentity);
    reachedStep('new_ready');
    renameSync(building, dirs.custody);
    flushDirectory(dirs.home);
    reachedStep('new_published');
    const done = finishChange(dirs, next), wrong = files.versions.filter(file => !isSealedAs(versionPath(dirs, file.versionId), sealedDigest(file.bytes))).map(file => versionPath(dirs, file.versionId));
    if (wrong.length > 0) throw custodyError('custody_storage_error', `The new store is in place, but this is not what gbrain wrote there any more: ${wrong.map(shellPath).join(' ')}. Another program changed, moved or replaced it at the same time.`, { changed: 'partial', next: 'Keep every backup. Preview gbrain custody restore again with the one that you used: it changes nothing and prints the exact steps.' });
    return done;
  } catch (error) {
    // What a trial restore made is looked at and deleted with its folder.
    if (existsSync(building) && !isHolding()) {
      if (existsSync(state.machine_key.path)) noteKey(dirs, { id: state.machine_key.id, path: state.machine_key.path }, homeStamp(dirs));
      for (const folder of [building, staging]) dropFrom(folder, (bytes, path) => sealedDigest(bytes) === its || made.isOurs(bytes, path));
    }
    throw error;
  }
}

/** The recorded bytes of one version, or why they are not usable. A read never repairs and never uses another file instead. */
export function readSealed(dirs: CustodyDirs, state: CustodyState, record: VersionRecord, path: string): Buffer | { damaged: 'missing' | 'altered' } {
  const bytes = locateSealed(state, path, record.sealed_sha256);
  if (bytes) return bytes;
  let found: string | null = null;
  try { found = digestAt(path); } catch { return { damaged: 'altered' }; }
  return { damaged: found === null ? 'missing' : 'altered' };
}

/** Encrypted files that no record names: an older copy put back by hand, or one left from a removed credential. */
export interface StrayFile { id: string; path: string; reason: 'older_copy' | 'unknown_copy' }
export function strayFiles(dirs: CustodyDirs, state: CustodyState): StrayFile[] {
  const known = new Map(state.credentials.map(entry => [entry.id, entry]));
  const stray: StrayFile[] = [];
  const moving = (path: string): boolean => state.applying?.files.some(file => basename(file.target) === basename(path)) ?? false;
  for (const name of sealedFilesIn(dirs)) {
    const id = name.slice(0, -'.yaml.age'.length);
    const entry = known.get(id), path = join(dirs.creds, name);
    if (!entry) { if (!moving(path)) stray.push({ id, path, reason: 'unknown_copy' }); continue; }
    let digest: string | null = null;
    try { digest = digestAt(path); } catch { continue; }
    if (digest !== entry.current.sealed_sha256 && entry.previous.some(record => record.sealed_sha256 === digest)) stray.push({ id, path, reason: 'older_copy' });
  }
  const versions = new Set(versionIdsOf(state)), digests = new Set(recordsOf(state).map(record => record.sealed_sha256));
  for (const name of listFolder(join(dirs.custody, 'versions')).filter(item => item.endsWith('.age'))) {
    const id = name.slice(0, -'.age'.length), path = join(dirs.custody, 'versions', name);
    if (versions.has(id) || moving(path)) continue;
    let digest: string | null = null;
    try { digest = digestAt(path); if (digest === null) continue; } catch { /* silent-read-ok: a file that can't be read is not known either */ }
    if (digest === null || !digests.has(digest)) stray.push({ id, path, reason: 'unknown_copy' });
  }
  return stray;
}

export interface StoreUsage { bytes: number; versions: number; descriptors: number }
export function usageOf(state: CustodyState): StoreUsage {
  const versions = [...state.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...state.unverified];
  return { bytes: versions.reduce((sum, record) => sum + record.size, 0), versions: versions.length, descriptors: new Set(versions.map(record => record.id)).size };
}

/** Refuses a result that one restorable bundle could not hold. */
export function requireRoom(next: CustodyState): void {
  const usage = usageOf(next);
  const over = usage.bytes > MAX_STORED_BYTES ? 'stored bytes' : usage.versions > MAX_STORED_VERSIONS ? 'stored versions' : usage.descriptors > MAX_CREDENTIALS ? 'credentials' : null;
  if (over) throw custodyError('custody_store_full', `The store would pass its limit of ${over === 'stored bytes' ? `${MAX_STORED_BYTES} bytes` : `${MAX_STORED_VERSIONS} ${over}`}.`, { detail: { limit: over, usage } });
}

/** From 80% of a limit: which one, how full it is and the largest entries, so the owner can choose what to remove. */
export function nearlyFull(state: CustodyState): { limit: string; percent: number; largest: Array<{ id: string; size: number }> } | null {
  const usage = usageOf(state);
  const [limit, share] = ([['bytes', usage.bytes / MAX_STORED_BYTES], ['versions', usage.versions / MAX_STORED_VERSIONS], ['descriptors', usage.descriptors / MAX_CREDENTIALS]] as const)
    .reduce((most, next) => next[1] > most[1] ? next : most);
  if (share <= 0.8) return null;
  const sizes = state.credentials.map(entry => ({ id: entry.id, size: [entry.current, ...entry.previous].reduce((sum, record) => sum + record.size, 0) }));
  return { limit, percent: Math.floor(share * 100), largest: sizes.sort((a, b) => b.size - a.size).slice(0, 5) };
}

/** `backup: false` holds for a file and for a name, so putting such a copy to use also stops the backup of what shares either. */
export const shares = (record: VersionRecord, id: string, path: string | null): boolean => record.id === id || path !== null && record.described_path === path;
/** Whether something in use here already keeps this name or this file out of backups. */
export const keptOut = (state: CustodyState, id: string, path: string | null): boolean => state.credentials.some(({ current }) => current.excluded && shares(current, id, path));
export const stopsBackup = (state: CustodyState, id: string, path: string | null): string[] =>
  state.credentials.filter(({ current }) => !current.excluded && shares(current, id, path)).map(entry => entry.id);

export type UnprotectedReason = 'custody_not_backed_up' | 'custody_backup_location_unknown' | 'custody_backup_not_discoverable' | 'custody_restore_unproven' | 'custody_recovery_unconfirmed' | 'custody_unverified' | 'custody_entry_damaged' | 'custody_unknown_copy' | 'custody_native_changed' | 'excluded';

export const keyFilesPresent = (state: CustodyState): string[] =>
  state.recovery.known_key_files.filter(file => file.recovery_id === state.recovery.recovery_id && existsSync(file.path)).map(file => file.path);

/** One upload that a trial restore from the same place, with the recovery key in use, has proved. */
export const provenAt = (state: CustodyState, receipt: Receipt): boolean => receipt.state === 'uploaded' && receipt.recovery_id === state.recovery.recovery_id
  && state.recovery.restore_proofs.some(proof => proof.recovery_id === state.recovery.recovery_id && proof.destination === receipt.destination);

/** Versions whose encrypted file is missing or altered. Needs no key. */
export const damagedVersions = (dirs: CustodyDirs, state: CustodyState): Set<string> => new Set([...storedFiles(dirs, state)].filter(({ record, path }) => !Buffer.isBuffer(readSealed(dirs, state, record, path))).map(({ record }) => record.version_id));

/**
 * Why this exact version is not protected yet, or null when it is. Uses local records only, and never a clock. Whoever is
 * about to delete something asks `cover.ts` instead. Only one storage counts: the one that the settings name now. Null is
 * none, or settings that can't be read.
 */
export function whyUnprotected(state: CustodyState, record: VersionRecord, storage: string | null, damaged?: ReadonlySet<string>): UnprotectedReason | null {
  if (damaged?.has(record.version_id)) return 'custody_entry_damaged';
  if (state.unverified.includes(record) || record.origin.status === 'unverified') return 'custody_unverified';
  if (record.excluded) return 'excluded';
  const holding = state.receipts.filter(receipt => receipt.recovery_id === state.recovery.recovery_id && receipt.versions[record.version_id] === record.sealed_sha256);
  if (holding.length === 0) return 'custody_not_backed_up';
  const uploaded = holding.filter(receipt => receipt.state === 'uploaded');
  if (uploaded.length === 0) return 'custody_backup_location_unknown';
  if (!uploaded.some(receipt => receipt.destination === storage)) return 'custody_not_backed_up';
  if (!state.recovery.confirmed_at || keyFilesPresent(state).length > 0) return 'custody_recovery_unconfirmed';
  return uploaded.some(receipt => receipt.destination === storage && provenAt(state, receipt)) ? null : 'custody_restore_unproven';
}

/** The digest of a recorded file that is about to go, or null when it is not there. Other bytes at its path are never deleted. */
export function recordedDigest(record: VersionRecord, path: string): string | null {
  let now: string | null;
  try { now = digestAt(path); } catch (error) { if (!(error instanceof ChangeConflictError)) throw error; return inTheWay(path); }
  return now === null || now === record.sealed_sha256 ? now : inTheWay(path);
}
