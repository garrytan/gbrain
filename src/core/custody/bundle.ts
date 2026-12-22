/**
 * Backups of the store, and bringing them back.
 *
 * A bundle holds every credential's exact bytes and the text around them, as JSON under one seal to the recovery key, so
 * a short script can read it without gbrain and without YAML. Restored
 * credentials stay apart and inactive until the owner accepts them at a terminal: anyone who copied a machine's record and key could
 * have forged the bundle around them.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, rmdirSync, statSync } from 'node:fs';
import { hostname, networkInterfaces } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { StorageBackend } from '../storage.ts';
import { mkdirPrivate } from '../atomic-write.ts';
import { applyChange, digestAt, reachedStep, writeState, type CustodyDirs, type PlannedFile } from './change.ts';
import { checkContent } from './content.ts';
import { allStoredHere, both, discard, ownerAcceptsLoss, sealedAgain, type Cover } from './cover.ts';
import { checkDestination, isInside, nativePath, resolveReal, type DestinationRules } from './destination.ts';
import { aroundValue, DocumentError, readDocument, renderValue, type CredentialDocument } from './document.ts';
import {
  confirmation, openVersion, prepareStore, previewHash, recordKeyFile, requireRecoveryKey, sealDocument, type GivenKey, type HeldElsewhere, type Notice,
} from './entries.ts';
import { authKeyOf, EnvelopeError, MAX_BUNDLE_BYTES, newId, openEnvelope, sealEnvelope, sealedDigest } from './envelope.ts';
import { custodyError, invalid, isCustodyError } from './errors.ts';
import type { Missing, Unreadable } from './folder.ts';
import { writeKeyFile, type OpenKey } from './keys.ts';
import { writeOutput, writeOutputs } from './output.ts';
import { dropReadable } from './readable.ts';
import { holdStops } from './stop.ts';
import { neverReadable, openMatchKeys } from './recognition.ts';
import {
  currentPath, damagedVersions, openStore, publishNewStore, readState, recordedDigest, requireRoom, storeStatus, storedFiles, versionPath, whyUnprotected,
  oldStores, withStore, withStoreLock, type OldStore, type Session, type UnprotectedReason,
} from './state.ts';
import { BUNDLE_ID, CREDENTIAL_ID, FILE_TYPES, isText, VERSION_ID, type CredentialType, type CustodyState, type IndexEntry, type Origin, type Receipt, type VersionRecord } from './types.ts';

export type EntryRole = 'live' | 'current' | 'previous' | 'contested';
/** `before` + the value as gbrain writes it + `after` is the credential file's exact text. A reference has no value. */
export interface BundleEntry { id: string; version_id: string; role: EntryRole; from: Origin; type: CredentialType; path: string | null; value_b64: string | null; before: string; after: string }
export interface BundleBody {
  version: 1; bundle_id: string; recovery_id: string; created_at: string; origin_id: string; partial: boolean;
  /** What this backup does not hold, and why: by a fault, and on purpose. */
  omitted: Array<{ id: string; version_id: string | null; reason: string }>; excluded: Array<{ id: string; version_id: string | null; reason: string }>;
  entries: BundleEntry[]; reconnect: { creds_sign_ins: number };
}

/** Tests lower this to reach the boundary with a small store. The writer and the reader always use the same number. */
let bundleLimit = MAX_BUNDLE_BYTES;
export function __setBundleLimitForTest(limit: number | null): void { bundleLimit = limit ?? MAX_BUNDLE_BYTES; }

const now = (): string => new Date().toISOString();
const ROLE_ORDER: Record<EntryRole, number> = { live: 0, current: 1, contested: 2, previous: 3 };
export const isUnverified = (origin: Origin): boolean => origin.status === 'unverified';

export interface BuiltBundle {
  body: BundleBody; bytes: Buffer; sha256: string; versions: Record<string, string>;
  omitted: BundleBody['omitted']; excluded: BundleBody['excluded']; unverified: string[];
}

/** Packs every stored version that is intact and not deliberately left out. Needs no recovery key. */
export async function buildBundle(session: Session, signIns: number): Promise<BuiltBundle> {
  const { dirs, state } = session;
  const entries: BundleEntry[] = [];
  const versions: Record<string, string> = {};
  const omitted: BuiltBundle['omitted'] = [];
  const excluded: BuiltBundle['excluded'] = [];
  for (const { record, path, place } of storedFiles(dirs, state)) {
    if (record.excluded) { if (place !== 'previous') excluded.push({ id: record.id, version_id: record.version_id, reason: 'backup_false' }); continue; }
    try {
      const { document } = await openVersion(session, session.machine.identity, record, path);
      if (record.type === 'vault_ref' || record.type === 'harness_grant') excluded.push({ id: record.id, version_id: record.version_id, reason: record.type });
      entries.push({ id: record.id, version_id: record.version_id, role: record.contested && record.role === 'previous' ? 'contested' : record.role, from: record.origin, type: record.type, path: document.descriptor.path, value_b64: document.value?.toString('base64') ?? null, ...aroundValue(document.text) });
      versions[record.version_id] = record.sealed_sha256;
    } catch (error) {
      if (!isCustodyError(error, 'custody_entry_damaged')) throw error;
      omitted.push({ id: record.id, version_id: record.version_id, reason: 'damaged' });
    }
  }
  entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  const body: BundleBody = {
    version: 1, bundle_id: newId('cb'), recovery_id: state.recovery.recovery_id, created_at: now(), origin_id: state.origin_id,
    partial: omitted.length > 0, omitted, excluded, entries, reconnect: { creds_sign_ins: signIns },
  };
  const bytes = await sealEnvelope('bundle', Buffer.from(JSON.stringify(body), 'utf8'), session.authKey, [state.recovery.recipient]);
  if (bytes.length > bundleLimit) {
    throw custodyError('custody_store_full', 'The finished backup is larger than restore accepts, so it was not written or uploaded. The last good backup still counts.', { detail: { limit: 'bundle_bytes', size: bytes.length, maximum: bundleLimit } });
  }
  return { body, bytes, sha256: sealedDigest(bytes), versions, omitted, excluded, unverified: [...new Set(state.unverified.map(record => record.id))] };
}

/** Kept bundles that could not be opened here. A home without a store has only the folder. */
export function keptBundles(dirs: CustodyDirs): Array<{ bundle_id: string; path: string }> {
  const folder = join(dirs.home, 'custody-pending');
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter(name => /^cb_[0-9a-f]{16}\.age$/.test(name)).sort().map(name => ({ bundle_id: name.slice(0, -4), path: join(folder, name) }));
}

export interface StoreTarget { storage: StorageBackend; destination: string; remote: boolean }

/** A name for a storage place that survives a changed login but not a changed bucket, folder or address. Holds no secret. */
export function describeStorage(config: { backend: string; bucket?: string; endpoint?: string; projectUrl?: string; localPath?: string; region?: string }): { destination: string; remote: boolean } {
  if (config.backend === 'local') {
    if (!config.localPath) throw invalid('Local storage has no folder set, and its default is a shared temporary folder.', { next: 'Set storage.localPath in .gbrain/config.json, or use backup --out.', detail: { field: 'storage' } });
    return { destination: `local:${resolveReal(config.localPath)}`, remote: false };
  }
  const address = config.projectUrl ?? config.endpoint ?? `s3.${config.region ?? 'default'}.amazonaws.com`;
  let host = address;
  try { host = new URL(address.includes('://') ? address : `https://${address}`).host; } catch { /* kept as written */ }
  const name = host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  const own = new Set(['localhost', hostname().toLowerCase(), ...Object.values(networkInterfaces()).flatMap(list => list ?? []).map(item => item.address.toLowerCase())]);
  const here = own.has(name) || name.endsWith('.localhost') || /^127\./.test(name) || ['::1', '0.0.0.0', '::'].includes(name);
  return { destination: `${config.backend}:${host}/${config.bucket ?? ''}`, remote: !here };
}

const PREFIX = 'gbrain-custody';
const objectName = (body: BundleBody): string => `${PREFIX}/${body.recovery_id}/${body.origin_id}/${body.created_at.replace(/[:.]/g, '-')}-${body.bundle_id}.age`;
const OBJECT = /^gbrain-custody\/(rk_[0-9a-f]{16})\/(om_[0-9a-f]{16})\/(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)-(cb_[0-9a-f]{16})\.age$/;

export interface StoredBundle { object: string; recovery_id: string; origin_id: string; created_at: string; size: number | null }
export const listStoredBundles = async (target: StoreTarget): Promise<StoredBundle[]> => (await listStorage(target)).bundles;
/** Only exact names count. Anything else there was not put there by gbrain, so its name is never shown. */
export async function listStorage(target: StoreTarget): Promise<{ bundles: StoredBundle[]; ignored: number }> {
  let names: Array<{ key: string; size?: number }>;
  try { names = target.storage.listWithMeta ? await target.storage.listWithMeta(PREFIX) : (await target.storage.list(PREFIX)).map(key => ({ key })); }
  catch { throw custodyError('custody_storage_error', 'The storage could not be listed.', { detail: { step: 'list', destination: target.destination } }); }
  const bundles = names.flatMap(({ key, size }) => {
    const match = OBJECT.exec(key);
    return match ? [{ object: key, recovery_id: match[1]!, origin_id: match[2]!, created_at: match[3]!.replace(/T(\d\d)-(\d\d)-(\d\d)-(\d{3})Z/, 'T$1:$2:$3.$4Z'), size: size ?? null }] : [];
  }).sort((a, b) => a.created_at < b.created_at ? 1 : -1);
  return { bundles, ignored: names.length - bundles.length };
}

async function download(target: StoreTarget, object: string): Promise<Buffer> {
  return target.storage.downloadBounded ? target.storage.downloadBounded(object, bundleLimit) : target.storage.download(object);
}

/** True only when the storage still lists this receipt's object and returns its exact bytes. */
export async function receiptHolds(target: StoreTarget | null, receipt: Receipt): Promise<boolean> {
  if (!target || !receipt.object || receipt.destination !== target.destination) return false;
  try {
    const bytes = await download(target, receipt.object);
    return sealedDigest(bytes) === receipt.bundle_sha256 && (await listStoredBundles(target)).some(item => item.object === receipt.object);
  } catch { return false; } // silent-read-ok: a copy that can't be read back never counts as protection
}

export interface BackupResult {
  bundle_id: string; bundle_sha256: string; recovery_id: string; entries: number; destination: string; state: 'exported' | 'uploaded'; object: string | null;
  verified: boolean; partial: boolean; omitted: BuiltBundle['omitted']; excluded: BuiltBundle['excluded']; blocked: string[]; pending_bundles: string[]; old_stores: OldStore[];
  all_protected: boolean; not_protected: Array<{ id: string; reason: string }>; discoverable: boolean;
}

/** What a snapshot covers: compared again after the transfer, so nothing added meanwhile is missed. */
const inventory = (state: CustodyState): string => JSON.stringify([state.recovery.recovery_id, ...[...state.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...state.unverified].map(record => [record.id, record.version_id, record.sealed_sha256, record.excluded]).sort()]);

/** `destination` counts only backups in that storage. Every summary and the strict check use this one list. */
export const notProtected = (dirs: CustodyDirs, state: CustodyState, destination?: string): Array<{ id: string; reason: UnprotectedReason }> => {
  const damaged = damagedVersions(dirs, state);
  const rows = [...state.credentials.flatMap(entry => [entry.current, ...entry.previous.filter(record => damaged.has(record.version_id))]), ...state.unverified].flatMap(record => {
    const reason = whyUnprotected(state, record, { damaged, destination });
    return reason && reason !== 'excluded' ? [{ id: record.id, reason }] : [];
  });
  return rows.filter((row, index) => rows.findIndex(other => other.id === row.id) === index);
};

/**
 * One complete backup. The lock is held for the snapshot and for the record, never during a transfer. When something was
 * added or changed meanwhile it starts again, up to three times, and then says what is not covered.
 */
export async function backupStore(dirs: CustodyDirs, to: { out: string; rules: DestinationRules } | { target: StoreTarget }, signIns: number): Promise<BackupResult> {
  for (let attempt = 1; ; attempt++) {
    const { built, snapshot } = await withStore(dirs, async session => {
      const bundle = await buildBundle(session, signIns);
      if ('out' in to) {
        const out = checkDestination(to.out, 'backup', { ...to.rules, keyFiles: session.state.recovery.known_key_files.map(file => file.path) });
        if (out.existing) throw custodyError('custody_destination_exists', 'A file already exists where the backup would go.');
      }
      return { built: bundle, snapshot: inventory(session.state) };
    });
    let destination: string, object: string | null = null, state: 'exported' | 'uploaded' = 'exported', discoverable = true;
    if ('out' in to) {
      const { path } = checkDestination(to.out, 'backup', { ...to.rules, keyFiles: readState(dirs).recovery.known_key_files.map(file => file.path) });
      destination = `file:${path}`;
      await writeOutput(dirs, path, built.bytes);
    } else {
      ({ destination } = to.target);
      object = objectName(built.body);
      const failed = (step: string, message: string): never => { throw custodyError('custody_backup_unverified', message, { changed: 'unknown', detail: { step, destination, object, bundle_id: built.body.bundle_id } }); };
      try { await to.target.storage.upload(object, built.bytes, 'application/octet-stream'); } catch { failed('upload', 'The upload failed, so it is not known whether the backup was stored.'); }
      let back: Buffer | null = null;
      try { back = await download(to.target, object); } catch { failed('download', 'The backup was uploaded but could not be read back.'); }
      if (!back!.equals(built.bytes)) failed('compare', 'The storage returned different bytes from the ones uploaded.');
      try { discoverable = (await listStoredBundles(to.target)).some(item => item.object === object); } catch { discoverable = false; } // silent-read-ok: a backup that the storage doesn't list never counts as protection, and the receipt says so
      if (to.target.remote && discoverable) state = 'uploaded';
    }
    let recorded: { state: CustodyState; complete: boolean };
    try {
      recorded = await withStore(dirs, async session => {
        if (session.state.recovery.recovery_id !== built.body.recovery_id) throw custodyError('custody_recovery_mismatch', 'The recovery key was changed while the backup was running, so the backup was not recorded.', { changed: 'partial', detail: { given_recovery_id: built.body.recovery_id, expected_recovery_id: session.state.recovery.recovery_id } });
        const receipt: Receipt = { destination, state, recovery_id: built.body.recovery_id, bundle_id: built.body.bundle_id, bundle_sha256: built.sha256, object, at: now(), versions: built.versions };
        const next = { ...session.state, receipts: pruneReceipts([...session.state.receipts, receipt]) };
        writeState(dirs, next);
        return { state: next, complete: inventory(next) === snapshot };
      });
    } catch (error) {
      if (isCustodyError(error, 'custody_lock_busy')) {
        throw custodyError('custody_lock_busy', 'The backup was written, but another custody command held the lock, so it was not recorded.', { reason: 'after_transfer', changed: 'partial', next: 'Run gbrain custody backup --list to find the named object, then back up again once.', detail: { destination, object, bundle_id: built.body.bundle_id } });
      }
      throw error;
    }
    if (!recorded.complete && attempt < 3 && !('out' in to)) continue;
    const omitted = [...built.omitted, ...(recorded.complete ? [] : changedIds(snapshot, inventory(recorded.state)).map(id => ({ id, version_id: null, reason: 'changed_during_backup' })))];
    const open = notProtected(dirs, recorded.state, 'target' in to && to.target.remote && discoverable ? to.target.destination : undefined);
    return {
      bundle_id: built.body.bundle_id, bundle_sha256: built.sha256, recovery_id: built.body.recovery_id, entries: built.body.entries.length, destination, state, object,
      verified: true, partial: built.body.partial || !recorded.complete, omitted, excluded: built.excluded, blocked: [], pending_bundles: keptBundles(dirs).map(item => item.bundle_id), old_stores: oldStores(dirs),
      all_protected: open.length === 0, not_protected: discoverable || !('target' in to) || !to.target.remote ? open : open.map(row => row.reason === 'custody_backup_location_unknown' ? { id: row.id, reason: 'custody_backup_not_discoverable' } : row), discoverable,
    };
  }
}

function changedIds(before: string, after: string): string[] {
  const rows = (text: string) => new Set((JSON.parse(text) as unknown[]).slice(1).map(row => JSON.stringify(row)));
  const old = rows(before);
  return [...new Set([...rows(after)].filter(row => !old.has(row)).map(row => (JSON.parse(row) as string[])[0]!))];
}

/** Keeps every receipt that some stored version still relies on, and the newest twenty besides. */
const pruneReceipts = (receipts: Receipt[]): Receipt[] => receipts.slice(-200);

/** `digests` are of every encrypted file in a folder that held this version. */
export interface OpenedEntry { entry: BundleEntry; document: CredentialDocument; digests: string[] }
/** What is being restored. A folder has no id, date or origin of its own, and no hash that could prove it. */
export interface OpenedBundle {
  body: Omit<BundleBody, 'bundle_id' | 'created_at' | 'origin_id'> & { bundle_id: string | null; created_at: string | null; origin_id: string | null };
  sha256: string; entries: OpenedEntry[]; folder?: { unreadable: Unreadable[]; unreadable_total: number; missing: Missing[]; record_read: boolean; excluded: string[] };
}

const isOrigin = (value: unknown): value is Origin => {
  const origin = value as Origin;
  return typeof origin === 'object' && origin !== null && ['local', 'unverified', 'own_receipt', 'bundle_hash', 'fingerprint', 'owner_checked'].includes(origin.status) && typeof origin.at === 'string';
};

function parseBody(text: string): BundleBody | null {
  let body: BundleBody;
  try { body = JSON.parse(text) as BundleBody; } catch { return null; }
  if (typeof body !== 'object' || body === null || body.version !== 1 || !isText(BUNDLE_ID, body.bundle_id) || !isText(/^rk_[0-9a-f]{16}$/, body.recovery_id) || !isText(/^om_[0-9a-f]{16}$/, body.origin_id)) return null;
  if (typeof body.partial !== 'boolean' || !isText(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/, body.created_at) || !Array.isArray(body.entries) || !Number.isSafeInteger(body.reconnect?.creds_sign_ins)) return null;
  const versions = new Set<string>();
  const isReason = (value: unknown): boolean => { const row = value as BundleBody['omitted'][number]; return typeof row === 'object' && row !== null && isText(CREDENTIAL_ID, row.id) && (row.version_id === null || isText(VERSION_ID, row.version_id)) && isText(/^[a-z_]{1,40}$/, row.reason); };
  if (![body.omitted, body.excluded].every(list => Array.isArray(list) && list.every(isReason)) || body.partial !== body.omitted.length > 0) return null;
  for (const entry of body.entries) {
    if (typeof entry !== 'object' || entry === null || !isText(CREDENTIAL_ID, entry.id) || !isText(VERSION_ID, entry.version_id) || versions.has(entry.version_id) || typeof entry.role !== 'string' || !Object.hasOwn(ROLE_ORDER, entry.role) || !isOrigin(entry.from) || ![entry.before, entry.after].every(text => typeof text === 'string') || ![entry.path, entry.value_b64].every(text => text === null || typeof text === 'string')) return null;
    versions.add(entry.version_id);
  }
  return body;
}

/** Opens a bundle and every credential inside it, and proves each one before anything is written. */
export async function openBundle(bytes: Buffer, key: OpenKey, expectedRecoveryId: string | null = null): Promise<OpenedBundle> {
  const broken = (): never => { throw custodyError('custody_damaged', 'This backup is cut short, altered, or was not written by a gbrain store with this recovery key.'); };
  if (bytes.length > bundleLimit) return broken();
  const authKey = authKeyOf(key.identity);
  let body: BundleBody | null;
  try { body = parseBody((await openEnvelope('bundle', bytes, authKey, key.identity)).toString('utf8')); }
  catch (error) {
    if (!(error instanceof EnvelopeError)) throw error;
    if (error.reason === 'damaged') return broken();
    throw custodyError('custody_wrong_recovery_key', `The key ${key.id} does not open this backup. A damaged file header can look the same.`, { detail: { tried_recovery_id: key.id, expected_recovery_id: expectedRecoveryId } });
  }
  if (!body || body.recovery_id !== key.id) return broken();
  const entries: OpenedEntry[] = [];
  for (const entry of body.entries) {
    try {
      const value = entry.value_b64 === null ? null : Buffer.from(entry.value_b64, 'base64');
      const document = readDocument(`${entry.before}${value ? renderValue(value) : ''}${entry.after}`, entry.id);
      if ((document.value?.toString('base64') ?? null) !== entry.value_b64 || document.descriptor.path !== entry.path || document.descriptor.type !== entry.type || FILE_TYPES.has(entry.type) !== (value !== null)) return broken();
      if (document.meta?.version_id !== entry.version_id || document.meta.size !== (document.value?.length ?? 0)) return broken();
      entries.push({ entry, document, digests: [] });
    } catch (error) { if (error instanceof DocumentError) return broken(); throw error; }
  }
  return { body, sha256: sealedDigest(bytes), entries };
}

export function readBundleFile(path: string): Buffer {
  const refuse = (message: string): never => { throw invalid(message, { detail: { field: 'file' } }); };
  const stat = statSync(path, { throwIfNoEntry: false });
  if (!stat) return refuse('There is no file or folder at the path given for the backup.');
  if (!stat.isFile()) return refuse('The path given for the backup is not a file.');
  const { size } = stat;
  if (size > bundleLimit) throw custodyError('custody_damaged', 'The file is larger than any backup that gbrain writes.', { detail: { size, maximum: bundleLimit } });
  return readFileSync(path);
}
export async function readStoredBundle(target: StoreTarget, object: string): Promise<{ bytes: Buffer; recoveryId: string }> {
  const match = OBJECT.exec(object);
  if (!match) throw invalid('That is not the name of a gbrain custody backup.', { next: 'Run gbrain custody backup --list and copy an object name from it.', detail: { field: 'from-storage' } });
  try { return { bytes: await download(target, object), recoveryId: match[1]! }; }
  catch { throw custodyError('custody_storage_error', 'The backup could not be downloaded.', { detail: { step: 'download', destination: target.destination, object } }); }
}

export interface RestoreInput {
  bundle: OpenedBundle; /** The name it had in storage, when it came from there. */ object?: string | null; given: GivenKey; only: readonly string[] | null; replace: boolean; acceptLoss: boolean; bundleSha256: string | null;
  writeFiles: string | null; machineKeyPath: string | null; rules: DestinationRules;
}
export interface Older { id: string; version_ids: string[]; /** `--previous` is only exact when there is one, and nothing else of that name is here. */ option: '--previous' | '--version' }
export interface RestorePlan {
  hash: string; source: 'bundle' | 'folder'; bundle_id: string | null; origin_id: string | null; created_at: string | null; partial: boolean; omitted: BundleBody['omitted']; excluded: BundleBody['excluded']; entry_count: number; recovery_id: string; unreadable: Unreadable[]; unreadable_total: number; missing: Missing[]; record_read: boolean | null;
  /** What `get --previous` or `get --version` writes: versions of a name besides the one in use. */ older: Older[];
  /** Older versions of a name that is already here, which stay out unless it is replaced. */ not_restored: Array<{ id: string; version_ids: string[] }>;
  new: string[]; existing: string[]; conflicts: Array<{ id: string; reason: string }>; replaced: string[]; active: string[]; unverified: string[];
  /** Whether these are the bytes of a known backup. That says nothing about whether its credentials may be used. */ origin_proof: 'own_receipt' | 'bundle_hash' | null;
  /** What a yes puts to use: only what `--replace` swaps in. */ to_use: ToUse[];
  files: Array<{ id: string; described_path: string | null }>; granted: string[]; notices: Notice[];
}

/** Asks the owner at a terminal for a yes to exactly these versions, and throws without one. Nothing else puts a restored credential to use. */
export type AskOwner<T> = (exactly: T) => Promise<void>;
export interface ToUse { id: string; version_ids: string[] }

interface Group { id: string; items: OpenedEntry[]; verdict: 'new' | 'existing' | 'conflict' | 'replace'; reason: string | null; active: OpenedEntry[]; waiting: OpenedEntry[]; /** Older versions that are not here and are not brought back. */ left: OpenedEntry[] }

/**
 * Whether a regular file holds exactly these bytes. The path can come from a forged backup, so a link, a device or a pipe is
 * never followed or waited on, and a file of another size is never read.
 */
export function holdsExactly(path: string, expected: Buffer): boolean {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch { return false; } // silent-read-ok: a file that can't be opened counts as different, which is a named conflict
  try { const stat = fstatSync(fd); return stat.isFile() && stat.size === expected.length && readFileSync(fd).equals(expected); }
  catch { return false; } // silent-read-ok: the same
  finally { closeSync(fd); }
}

/** Whether a different file is already where this credential says its native file lives. */
export function describedPathTaken(document: CredentialDocument): boolean {
  const path = document.descriptor.path;
  if (!path || !document.value) return false;
  const full = nativePath(path);
  return lstatSync(full, { throwIfNoEntry: false }) !== undefined && !holdsExactly(full, document.value);
}

export function provenBy(input: Pick<RestoreInput, 'bundle' | 'bundleSha256' | 'object'>, state: CustodyState | null): 'own_receipt' | 'bundle_hash' | null {
  if (input.bundle.folder) {
    if (input.bundleSha256 !== null) throw invalid('A folder has no backup hash that could prove it.', { next: 'Leave out --bundle-sha256, and prove each credential with gbrain custody accept.', detail: { field: 'bundle-sha256' } });
    return null;
  }
  if (input.bundleSha256 !== null) {
    if (!/^[0-9a-f]{64}$/.test(input.bundleSha256)) throw invalid('--bundle-sha256 takes the 64 characters that the backup command printed.', { detail: { field: 'bundle-sha256' } });
    if (input.bundleSha256 !== input.bundle.sha256) throw invalid('That is not the hash of this backup, so nothing was imported.', { next: 'Use the hash that was saved when this backup was made, or leave the option out to import the credentials as unverified.', reason: 'origin_mismatch', detail: { field: 'bundle-sha256' } });
    return 'bundle_hash';
  }
  return state?.receipts.some(receipt => receipt.bundle_sha256 === input.bundle.sha256 && receipt.bundle_id === input.bundle.body.bundle_id && (!input.object || receipt.object === input.object)) ? 'own_receipt' : null;
}

async function planGroups(input: RestoreInput, session: Session | null): Promise<{ groups: Group[]; proof: 'own_receipt' | 'bundle_hash' | null }> {
  const state = session?.state ?? null;
  const proof = provenBy(input, state);
  const sameKey = state?.recovery.recovery_id === input.given.key.id;
  const groups: Group[] = [];
  const wanted = input.only ? new Set(input.only) : null;
  const ids = [...new Set(input.bundle.entries.map(item => item.entry.id))];
  if (wanted) for (const id of wanted) if (!ids.includes(id)) throw custodyError('custody_not_found', 'This backup holds no credential with one of the names given to --only.');
  const here = new Map<string, { record: VersionRecord; path: string }>();
  if (state) for (const file of storedFiles(session!.dirs, state)) here.set(file.record.version_id, file);
  for (const id of ids) {
    if (wanted && !wanted.has(id)) continue;
    const items = input.bundle.entries.filter(item => item.entry.id === id);
    const group: Group = { id, items, verdict: 'new', reason: null, active: [], waiting: items, left: [] };
    groups.push(group);
    const conflict = (reason: string): void => { group.verdict = 'conflict'; group.reason = reason; };
    const accepted = state?.credentials.some(entry => entry.id === id) ?? false;
    const waitingHere = state?.unverified.some(record => record.id === id) ?? false;
    const texts = new Map<string, string>();
    try {
      for (const { record, path } of here.values()) if (record.id === id) texts.set(record.version_id, (await openVersion(session!, session!.machine.identity, record, path)).document.text);
    } catch (error) { if (!isCustodyError(error, 'custody_entry_damaged')) throw error; conflict('damaged_here'); continue; }
    if (session && (!accepted && digestAt(currentPath(session.dirs, id)) !== null || items.some(item => !here.has(item.entry.version_id) && digestAt(versionPath(session.dirs, item.entry.version_id)) !== null))) { conflict('unknown_copy_here'); continue; }
    const known = items.filter(item => here.has(item.entry.version_id));
    if (known.some(item => texts.get(item.entry.version_id) !== item.document.text || accepted && !sameKey && !input.bundle.folder)) { conflict('version_id_in_use'); continue; }
    // Copies that nobody accepted can gather from several sources, because no single one may hold every version.
    if (!accepted && waitingHere) {
      group.waiting = items.filter(item => !here.has(item.entry.version_id));
      if (group.waiting.length === 0) group.verdict = 'existing';
      continue;
    }
    // The same name counts as already here only when the backup's newest version is the one in use here, not merely an older one.
    const newest = here.get(items[0]!.entry.version_id)?.record;
    const inUse = input.bundle.folder ? known.length === items.length : newest !== undefined && (newest.role === 'current' || isUnverified(newest.origin));
    if (inUse && (known.length === items.length || !input.replace)) { group.verdict = 'existing'; group.left = items.filter(item => !known.includes(item)); continue; }
    if (accepted) {
      const active = items.filter(item => !isUnverified(item.entry.from));
      if (input.replace && proof === 'own_receipt' && sameKey && active.length > 0 && !waitingHere) {
        group.verdict = 'replace';
        group.active = active;
        group.waiting = items.filter(item => !active.includes(item));
      } else conflict('name_in_use');
    }
  }
  return { groups, proof };
}

const planHash = (input: RestoreInput, groups: Group[], proof: string | null, state: CustodyState | null): string => previewHash({
  restore: input.bundle.sha256, only: input.only, replace: input.replace, acceptLoss: input.acceptLoss, proof, writeFiles: input.writeFiles,
  groups: groups.map(group => [group.id, group.verdict, group.items.map(item => [item.entry.version_id, item.digests]), group.active.length, group.waiting.length, group.left.length]), missing: input.bundle.folder ?? null,
  here: state ? groups.map(group => state.credentials.find(entry => entry.id === group.id)?.current.sealed_sha256 ?? null) : null, recovery: state?.recovery.recovery_id ?? null,
});

/** The way back when an encrypted file here is damaged: nothing is repaired in place, and the old store is kept whole. */
const wayBack = (ids: readonly string[]): string => [
  `The encrypted files here for ${ids.join(', ')} are damaged, and a restore never writes over them. These steps bring back everything, and delete nothing. Each asks for the recovery key; in a script, add --recovery-key-stdin.`,
  '1. gbrain custody init --start-over --use-existing. It moves this whole store aside, unchanged, and prints the folder.',
  '2. gbrain custody restore <that folder>, then again with the options it prints. It brings back everything there that still opens, also what is newer than your backup. It ends with exit 1, because the damaged ones are missing.',
  `3. gbrain custody restore <your backup> --only ${ids.join(',')}, then again with the options it prints.`,
  '4. gbrain custody accept <name> for each one. With more than one version, it lists them, and you choose with --version.',
].join('\n');

const olderIn = (groups: Group[]): Older[] => groups.filter(group => group.verdict !== 'conflict' && group.items.length > 1 && group.left.length === 0).map(group => ({ id: group.id, version_ids: group.items.slice(1).map(item => item.entry.version_id), option: group.verdict === 'new' && group.items.length === 2 && group.active.length !== 1 ? '--previous' : '--version' }));

function planOf(input: RestoreInput, groups: Group[], proof: RestorePlan['origin_proof'], state: CustodyState | null): RestorePlan {
  const by = (verdict: Group['verdict']) => groups.filter(group => group.verdict === verdict);
  const arriving = [...by('new'), ...by('replace')];
  const damaged = by('conflict').filter(group => group.reason === 'damaged_here').map(group => group.id);
  const rclone = arriving.filter(group => group.items[0]!.document.descriptor.type === 'rclone_config').map(group => group.id);
  const { body } = input.bundle;
  return {
    hash: planHash(input, groups, proof, state), source: input.bundle.folder ? 'folder' : 'bundle', unreadable: input.bundle.folder?.unreadable ?? [], unreadable_total: input.bundle.folder?.unreadable_total ?? 0, missing: input.bundle.folder?.missing ?? [], record_read: input.bundle.folder?.record_read ?? null, bundle_id: body.bundle_id, origin_id: body.origin_id, created_at: body.created_at, partial: body.partial,
    omitted: body.omitted, excluded: body.excluded, entry_count: body.entries.length, recovery_id: body.recovery_id, new: by('new').map(group => group.id), existing: by('existing').map(group => group.id),
    older: olderIn(groups), not_restored: groups.filter(group => group.left.length > 0).map(group => ({ id: group.id, version_ids: group.left.map(item => item.entry.version_id) })), conflicts: by('conflict').map(group => ({ id: group.id, reason: group.reason! })), replaced: by('replace').map(group => group.id),
    origin_proof: proof, to_use: arriving.filter(group => group.active.length > 0).map(group => ({ id: group.id, version_ids: group.active.map(item => item.entry.version_id) })),
    active: arriving.filter(group => group.active.length > 0).map(group => group.id), unverified: arriving.filter(group => group.waiting.length > 0).map(group => group.id),
    files: arriving.map(group => ({ id: group.id, described_path: group.items[0]!.document.descriptor.path })), granted: [],
    notices: [
      ...(input.bundle.folder ? [{ code: 'custody_from_folder', message: 'This reads the files alone, without the record beside them. Everything found waits for the owner to accept it.' }] : []),
      ...(input.bundle.folder && body.partial ? [{ code: 'custody_folder_partial', message: 'Something that belongs in this folder is missing or did not open. Keep every other backup until you have found it.' }] : []),
      ...(input.bundle.folder && !input.bundle.folder.record_read ? [{ code: 'custody_folder_no_record', message: 'This folder has no readable record, so gbrain cannot tell whether anything is missing from it. Compare the names with what you expect.' }] : []),
      ...(groups.some(group => group.left.length > 0) ? [{ code: 'custody_older_not_restored', message: 'This backup also holds older versions of names that are already here. They are not brought back, because the newest one is already in use. To bring them back, add --replace.', ids: groups.filter(group => group.left.length > 0).map(group => group.id) }] : []),
      ...(damaged.length ? [{ code: 'custody_damaged_here', message: wayBack(damaged), ids: damaged }] : []),
      ...(body.partial && !input.bundle.folder ? [{ code: 'custody_bundle_partial', message: `This backup was made with something left out by a fault: ${body.omitted.map(item => `${item.id} (${item.reason})`).join(', ')}. Look for it in another backup.` }] : []),
      ...(input.object && !input.bundle.folder && input.object !== objectName(body as BundleBody) ? [{ code: 'custody_object_mismatch', message: `This backup is not the one that its name in storage says. The backup itself says ${body.created_at} from ${body.origin_id}. Someone may have put an older backup there.` }] : []),
      ...(body.entries.length === 0 ? [{ code: 'custody_bundle_empty', message: 'This backup holds no credentials.' }] : []),
      ...(rclone.length ? [{ code: 'custody_old_tokens', message: 'rclone renews its tokens, so the tokens in an older backup may no longer work. A grant for one of these covers every remote in the file.', ids: rclone }] : []),
      ...(input.given.source === 'file' ? [{ code: 'custody_key_on_machine', message: 'The recovery key file is on this machine. It will be recorded when this is applied, and nothing counts as protected until it is gone.' }] : []),
      ...(state && state.recovery.recovery_id !== body.recovery_id ? [{ code: 'custody_other_recovery_key', message: `This machine keeps its own recovery key ${state.recovery.recovery_id}. The restored credentials will be sealed to it, not to ${body.recovery_id}.` }] : []),
    ],
  };
}

function requireRestorableHome(dirs: CustodyDirs): 'fresh' | 'existing' {
  const status = storeStatus(dirs);
  if (status === 'damaged') readState(dirs);
  return status === 'absent' ? 'fresh' : 'existing';
}

/** Reads only. A fresh home gets no key, folder or lock file from a preview. */
export async function previewRestore(dirs: CustodyDirs, input: RestoreInput): Promise<RestorePlan> {
  const session = requireRestorableHome(dirs) === 'fresh' ? null : await openStore(dirs);
  if (session?.state.recovery.recovery_id === input.given.key.id) requireRecoveryKey(session.state, input.given.key);
  const { groups, proof } = await planGroups(input, session);
  return planOf(input, groups, proof, session?.state ?? null);
}

const notAsPreviewed = (): Error => custodyError('custody_preview_changed', 'The backup or this store is not what the preview showed.');

export interface RestoreResult {
  source: 'bundle' | 'folder'; unreadable: Unreadable[]; unreadable_total: number; missing: Missing[]; record_read: boolean | null; omitted: BundleBody['omitted']; excluded: BundleBody['excluded'];
  origin_proof: RestorePlan['origin_proof']; active: string[]; older: Older[]; not_restored: RestorePlan['not_restored']; machine_key: { id: string; path: string }; restored: string[]; existing: string[]; replaced: string[];
  /** Two separate outcomes: the encrypted copies, and the readable files of `--write-files`. */
  encrypted_recovery: 'complete' | 'partial'; readable_export: 'not_requested' | 'complete' | 'failed';
  written: Array<{ id: string; path: string; described_path: string | null; mode: string }>; outstanding: string[]; unverified: string[]; recovery_id: string; bundle_recovery_id: string; confirmed: boolean; own: boolean;
}

/**
 * Imports a bundle: everything is sealed again to this machine's keys, and one commit makes the whole set appear. What it
 * brings stays inactive, whatever proves the bundle. Only `--replace` puts something to use, and only after `askOwner`.
 */
export async function applyRestore(dirs: CustodyDirs, input: RestoreInput, expect: string, heldElsewhere: HeldElsewhere, askOwner: AskOwner<ToUse[]>): Promise<RestoreResult> {
  const folder = input.writeFiles === null ? null : checkDestination(input.writeFiles, 'folder', input.rules);
  if (folder?.existing) throw custodyError('custody_destination_exists', 'The folder for --write-files already exists.');
  if (folder && input.machineKeyPath !== null && isInside(resolveReal(input.machineKeyPath), folder.path)) throw invalid('The machine key cannot go into the folder for --write-files. That folder is for readable copies that you delete.', { detail: { field: 'machine-key' } });
  const kind = requireRestorableHome(dirs);
  if (input.replace) {
    const plan = await previewRestore(dirs, input);
    if (plan.hash !== expect) throw notAsPreviewed();
    if (plan.to_use.length > 0 && plan.conflicts.length === 0) await askOwner(plan.to_use);
  }
  let held: Cover | null = input.acceptLoss ? ownerAcceptsLoss() : null;
  if (kind === 'existing' && input.replace && !held) {
    const state = readState(dirs);
    const ids = new Set(input.bundle.body.entries.map(entry => entry.id));
    const coming = new Set(input.bundle.body.entries.map(entry => entry.version_id));
    const old = state.credentials.filter(entry => ids.has(entry.id)).flatMap(entry => [entry.current, ...entry.previous]).filter(record => !coming.has(record.version_id));
    if (old.every(record => whyUnprotected(state, record) === null)) held = await heldElsewhere(state, old);
  }
  const work = async (session: Session | null): Promise<RestoreResult> => {
    if (session?.state.recovery.recovery_id === input.given.key.id) requireRecoveryKey(session.state, input.given.key);
    const { groups, proof } = await planGroups(input, session);
    const plan = planOf(input, groups, proof, session?.state ?? null);
    if (plan.hash !== expect) throw notAsPreviewed();
    const damaged = plan.conflicts.filter(item => item.reason === 'damaged_here').map(item => item.id);
    if (damaged.length > 0) throw custodyError('custody_restore_conflict', 'Some encrypted files here are damaged, so nothing was restored.', { reason: 'damaged_here', next: wayBack(damaged), detail: { conflicts: plan.conflicts } });
    if (plan.conflicts.length > 0) throw custodyError('custody_restore_conflict', 'A name or version in this backup is already used here with different content.', { detail: { conflicts: plan.conflicts } });
    if (plan.replaced.length > 0 && !held) throw custodyError('custody_unprotected_loss', 'Replacing these credentials would delete a version with no proven backup.', { detail: { ids: plan.replaced } });
    const fresh = session ? null : await prepareStore({ recovery: input.given.key, machineKeyPath: input.machineKeyPath, rules: input.rules, autoBackup: false });
    const base = session?.state ?? fresh!.state;
    const machine = session?.machine ?? fresh!.machine;
    const authKey = session?.authKey ?? fresh!.authKey;
    const matchKey = fresh?.matchKey ?? (await openMatchKeys(base, machine.identity))[0]!;
    const at = now();
    const credentials: IndexEntry[] = base.credentials.filter(entry => !plan.replaced.includes(entry.id));
    // A name that gathers versions from another source has no newest one that gbrain can vouch for, so the owner chooses.
    const gathering = new Set(groups.filter(group => group.verdict === 'new').map(group => group.id));
    const unverified: VersionRecord[] = base.unverified.map(record => gathering.has(record.id) ? { ...record, role: 'previous' as const } : record);
    // `backup: false` stays with a credential through a restore: an older version can lack the mark. A copy that nobody
    // proved never decides for one that is proven, or that is already accepted here.
    const marked = (item: OpenedEntry): boolean => item.document.value !== null && (!item.document.descriptor.backup || (input.bundle.folder?.excluded.includes(item.entry.id) ?? false));
    const isExcluded = (group: Group, item: OpenedEntry): boolean => (group.active.includes(item) ? group.active : group.items).some(marked);
    const files: PlannedFile[] = [];
    const again: Array<{ old: string; text: string; bytes: Buffer }> = [];
    const recorded = new Map((session ? [...storedFiles(dirs, base)] : []).map(file => [file.record.version_id, file.record]));
    const seen: Parameters<typeof neverReadable>[2][number][] = [];
    for (const group of groups.filter(item => item.verdict === 'new' || item.verdict === 'replace')) {
      const make = async (item: OpenedEntry, role: 'current' | 'previous', origin: Origin): Promise<{ record: VersionRecord; bytes: Buffer }> => {
        const { document } = item;
        const facts = document.value ? checkContent(document.descriptor.type, document.value, document.descriptor.remote) : null;
        const sealed = await sealDocument(document, authKey, [base.machine_key.recipient, base.recovery.recipient], machine.identity);
        if (document.value) seen.push({ id: group.id, path: document.descriptor.path, stat: null, bytes: document.value });
        const before = recorded.get(item.entry.version_id);
        if (before) again.push({ old: before.sealed_sha256, text: document.text, bytes: sealed.bytes });
        return { bytes: sealed.bytes, record: {
          id: group.id, version_id: item.entry.version_id, type: document.descriptor.type, size: document.meta!.size, created_at: document.meta!.created_at, updated_at: document.meta!.updated_at,
          public_fingerprint: origin.status === 'unverified' ? null : facts?.fingerprint ?? null, ssh_passphrase_protected: facts ? facts.passphrase : null, sealed_sha256: sealed.digest, source_stat: null, source_path: null,
          described_path: document.descriptor.path, role, contested: item.entry.role === 'contested', excluded: isExcluded(group, item), origin,
        } };
      };
      const from = { bundle_id: input.bundle.body.bundle_id, bundle_sha256: input.bundle.folder ? null : input.bundle.sha256, source_origin_id: input.bundle.body.origin_id, bundle_created_at: input.bundle.body.created_at, at };
      const old = base.credentials.find(entry => entry.id === group.id);
      if (group.active.length > 0) {
        const made = [];
        for (const [index, item] of group.active.entries()) made.push(await make(item, index === 0 ? 'current' : 'previous', { status: proof!, ...from }));
        credentials.push({ id: group.id, current: made[0]!.record, previous: made.slice(1).map(item => item.record) });
        files.push({ target: currentPath(dirs, group.id), bytes: made[0]!.bytes, old: old?.current.sealed_sha256 ?? null });
        for (const item of made.slice(1)) files.push({ target: versionPath(dirs, item.record.version_id), bytes: item.bytes, old: digestAt(versionPath(dirs, item.record.version_id)) });
        const kept = new Set([...made.slice(1).map(item => item.record.version_id), ...group.waiting.map(item => item.entry.version_id)]);
        for (const record of old?.previous ?? []) if (!kept.has(record.version_id)) files.push({ target: versionPath(dirs, record.version_id), bytes: null, old: recordedDigest(record, versionPath(dirs, record.version_id)) });
      }
      const alone = group.active.length === 0 && !unverified.some(record => record.id === group.id);
      for (const [index, item] of group.waiting.entries()) {
        if (unverified.some(record => record.version_id === item.entry.version_id)) continue;
        // Whoever packed a copy that was already unverified proves nothing about it, so no hash of this bundle may ever approve it.
        const made = await make(item, alone && (input.bundle.folder ? item.entry.role === 'current' : index === 0) ? 'current' : 'previous', { status: 'unverified', ...from, bundle_sha256: isUnverified(item.entry.from) ? null : from.bundle_sha256 });
        unverified.push(made.record);
        files.push({ target: versionPath(dirs, made.record.version_id), bytes: made.bytes, old: digestAt(versionPath(dirs, made.record.version_id)) });
      }
    }
    credentials.sort((a, b) => a.id < b.id ? -1 : 1);
    let next: CustodyState = recordKeyFile({ ...base, credentials, unverified, never_readable: neverReadable(base, matchKey, seen), pending_bundles: base.pending_bundles.filter(item => item.bundle_id !== input.bundle.body.bundle_id) }, input.given);
    let confirmed = Boolean(next.recovery.confirmed_at);
    if (!session) {
      ({ confirmed } = confirmation(next, input.given));
      // The copied folder's own list of files that held a credential was not trusted, so a new home can't claim to know it.
      next = { ...next, managed_inventory: input.bundle.folder ? 'unknown' : next.managed_inventory, recovery: { ...next.recovery, confirmed_at: confirmed ? at : null } };
    }
    requireRoom(next);
    const readable = folder ? groups.flatMap(group => { const item = group.verdict === 'conflict' ? undefined : group.items[0]; return item?.document.value ? [{ id: group.id, version_id: item.entry.version_id, document: item.document, value: item.document.value }] : []; }) : [];
    if (folder) {
      mkdirPrivate(join(folder.path, 'files'), folder.path);
      const stat = lstatSync(folder.path, { bigint: true });
      next = { ...next, readable_pending: { folder: folder.path, dev: String(stat.dev), ino: String(stat.ino), files: readable.map(item => ({ id: item.id, version_id: item.version_id })), changed: false } };
    }
    if (session) next = applyChange(dirs, 'restore', next, files.filter(file => file.bytes !== null || file.old !== null), both(held, await sealedAgain(again, authKey, machine.identity)));
    else {
      const prefix = join(dirs.custody, 'versions');
      next = publishNewStore(dirs, next, machine.identity, {
        versions: files.filter(file => dirname(file.target) === prefix).map(file => ({ versionId: basename(file.target, '.age'), bytes: file.bytes! })),
        current: files.filter(file => dirname(file.target) === dirs.creds).map(file => ({ id: basename(file.target, '.yaml.age'), bytes: file.bytes!, digest: sealedDigest(file.bytes!) })),
      });
    }
    const written: RestoreResult['written'] = [];
    if (folder) await holdStops('files', async () => {
      try {
        const path = (id: string): string => join(folder.path, 'files', id);
        await writeOutputs(dirs, readable.map(item => ({ path: path(item.id), bytes: item.value })));
        for (const { id, document } of readable) written.push({ id, path: path(id), described_path: document.descriptor.path, mode: `0${(document.descriptor.mode ?? 0o600).toString(8)}` });
        reachedStep('exported');
        writeState(dirs, { ...next, readable_pending: null });
      } catch {
        written.length = 0;
        const values = new Map(readable.map(item => [item.version_id, item.value]));
        try { await dropReadable(dirs, next, async id => values.get(id) ?? null); } catch { /* silent-read-ok: what is left stays on the record, and every command names it */ }
      }
    });
    return {
      source: plan.source, unreadable: plan.unreadable, unreadable_total: plan.unreadable_total, missing: plan.missing, record_read: plan.record_read, omitted: plan.omitted, excluded: plan.excluded,
      origin_proof: plan.origin_proof, active: plan.active, older: plan.older, not_restored: plan.not_restored, machine_key: { id: base.machine_key.id, path: base.machine_key.path }, restored: [...plan.new, ...plan.replaced], existing: plan.existing, replaced: plan.replaced,
      encrypted_recovery: plan.partial || plan.not_restored.length > 0 ? 'partial' : 'complete', readable_export: !folder ? 'not_requested' : written.length === readable.length ? 'complete' : 'failed',
      written, outstanding: written.length ? [] : readable.map(item => item.id), unverified: plan.unverified, recovery_id: base.recovery.recovery_id, bundle_recovery_id: input.bundle.body.recovery_id, confirmed, own: proof === 'own_receipt',
    };
  };
  let result: RestoreResult;
  try { result = kind === 'existing' ? await withStore(dirs, work) : await withStoreLock(dirs, () => { if (requireRestorableHome(dirs) !== 'fresh') throw custodyError('custody_preview_changed', 'Another command created a store here after the preview.'); return work(null); }); }
  catch (error) {
    if (folder) for (const path of [join(folder.path, 'files'), folder.path]) try { rmdirSync(path); } catch { /* never created, or not empty */ }
    throw error;
  }
  const kept = join(dirs.home, 'custody-pending', `${input.bundle.body.bundle_id}.age`);
  if (!input.bundle.folder && existsSync(kept) && sealedDigest(readFileSync(kept)) === input.bundle.sha256) {
    const cover = await allStoredHere(await openStore(dirs), input.bundle.entries, input.bundle.sha256);
    if (cover) discard(kept, cover);
  }
  return result;
}

/** Restores a downloaded bundle into an empty temporary home, from the bundle and the key alone. Opened bytes stay in memory. */
export async function proveRestore(bytes: Buffer, given: GivenKey, temporary: string, sourceRules: DestinationRules): Promise<{ complete: boolean; entries: number }> {
  const dirs: CustodyDirs = { home: join(temporary, '.gbrain'), custody: join(temporary, '.gbrain', 'custody'), creds: join(temporary, '.gbrain', 'creds') };
  const bundle = await openBundle(bytes, given.key);
  const input: RestoreInput = { bundle, given: { ...given, path: null }, only: null, replace: false, acceptLoss: false, bundleSha256: bundle.sha256, writeFiles: null, machineKeyPath: join(temporary, 'key', 'machine.key'), rules: { ...sourceRules, gbrainHome: dirs.home, reserved: [], sourcesKnown: true } };
  const plan = await previewRestore(dirs, input);
  await applyRestore(dirs, input, plan.hash, async () => null, async () => { throw new Error('A trial restore never replaces anything.'); });
  const session = await openStore(dirs);
  let opened = 0;
  for (const { record, path } of storedFiles(dirs, session.state)) {
    const { document } = await openVersion(session, session.machine.identity, record, path);
    const source = bundle.entries.find(item => item.entry.version_id === record.version_id);
    if (!source || source.document.text !== document.text) return { complete: false, entries: opened };
    opened++;
  }
  return { complete: opened === bundle.entries.length && !bundle.body.partial, entries: opened };
}

