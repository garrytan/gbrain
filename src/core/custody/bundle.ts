/**
 * Backups of the store, and bringing them back.
 *
 * A bundle holds every credential's exact bytes and the text around them, as JSON under one seal to the recovery key, so
 * a short script can read it without gbrain and without YAML. Restored
 * credentials stay apart and inactive until the owner accepts them at a terminal: anyone who copied a machine's record and key could
 * have forged the bundle around them.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { lookup } from 'node:dns/promises';
import { hostname, networkInterfaces } from 'node:os';
import { basename, dirname, join } from 'node:path';
import type { StorageBackend } from '../storage.ts';
import { mkdirPrivate } from '../atomic-write.ts';
import { applyChange, digestAt, reachedStep, writeState, type CustodyDirs, type PlannedFile } from './change.ts';
import { checkContent } from './content.ts';
import { allStoredHere, discard } from './cover.ts';
import { checkDestination, isInside, resolveReal, type DestinationRules } from './destination.ts';
import { aroundValue, DocumentError, readDocument, renderValue, type CredentialDocument } from './document.ts';
import {
  confirmation, localOrigin, openVersion, prepareStore, previewHash, recordKeyFile, requireRecoveryKey, sealDocument, type GivenKey, type Notice,
} from './entries.ts';
import { authKeyOf, EnvelopeError, MAX_BUNDLE_BYTES, newId, openEnvelope, sealEnvelope, sealedDigest } from './envelope.ts';
import { custodyError, invalid, isCustodyError } from './errors.ts';
import type { Missing, Unreadable } from './folder.ts';
import { machineKeyFolder, type OpenKey } from './keys.ts';
import { calledBefore, Made } from './made.ts';
import { isAsWritten, isThere, othersText, recordReadable, withRestoreRecord, writeOutputs, writeSealed } from './output.ts';
import { requireOwnerOnly } from './owner-only.ts';
import { grantsOf, readPolicy } from './policy.ts';
import { requireNoReadable } from './readable.ts';
import { changedFiles, liveText, type Reserved, type Unusable } from './seal.ts';
import { shellPath } from './shown.ts';
import { holdStops, ignoreStops, noticeStops, throwIfStopped } from './stop.ts';
import { neverReadable, openMatchKeys } from './recognition.ts';
import {
  currentPath, damagedVersions, homeStamp, openStore, publishNewStore, readState, requireRoom, storeStatus, storedFiles, versionPath, whyUnprotected,
  keptOut, MAX_STORED_BYTES, MAX_STORED_VERSIONS, oldStores, stagedLeft, strayFiles, usageOf, withStore, withStoreLock, type OldStore, type Session, type UnprotectedReason,
} from './state.ts';
import { BUNDLE_ID, CREDENTIAL_ID, FILE_TYPES, isText, VERSION_ID, type CredentialType, type CustodyState, type Origin, type Receipt, type VersionRecord } from './types.ts';
import { requireUnnamed } from './unnamed.ts';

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
  /** Credentials whose newest bytes are in this backup and not stored here. */
  live: string[]; unusable: Unusable[];
  /** What this backup holds of a native file that isn't stored here yet. Only ever in memory. */
  newest: ReadonlyMap<string, Buffer>;
}

/**
 * Packs every stored version that is intact and not deliberately left out. A native file that changed since goes in as an
 * extra version, so a backup holds the newest bytes also while they can't be stored here. Needs no recovery key.
 */
export async function buildBundle(session: Session, signIns: number, reserved: Reserved, withLive = true): Promise<BuiltBundle> {
  const { dirs, state } = session;
  const entries: BundleEntry[] = [];
  const versions: Record<string, string> = {};
  const omitted: BuiltBundle['omitted'] = [];
  const excluded: BuiltBundle['excluded'] = [];
  for (const { record, path, place } of storedFiles(dirs, state)) {
    if (record.excluded || keptOut(state, record.id, record.described_path)) { if (place !== 'previous') excluded.push({ id: record.id, version_id: record.version_id, reason: 'backup_false' }); continue; }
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
  // Someone may count on a file that no record names, and it is not in this backup.
  for (const stray of strayFiles(dirs, state)) if (stray.reason === 'unknown_copy') omitted.push({ id: isText(CREDENTIAL_ID, stray.id) ? stray.id : 'unnamed-file', version_id: null, reason: stray.reason });
  for (const { only } of await stagedLeft(dirs)) for (const _ of only) omitted.push({ id: 'unnamed-file', version_id: null, reason: 'unknown_copy' });
  const { newer, unusable } = await changedFiles(session, reserved(state)), live: string[] = [], newest = new Map<string, Buffer>();
  for (const { id } of unusable) omitted.push({ id, version_id: null, reason: 'native_file_unusable' });
  const usage = usageOf(state);
  for (const found of newer) {
    const { id, current } = found.entry, room = usage.bytes + found.bytes.length <= MAX_STORED_BYTES && usage.versions < MAX_STORED_VERSIONS;
    if (!withLive || !room) { omitted.push({ id, version_id: null, reason: 'newest_does_not_fit' }); continue; }
    const document = liveText(found);
    entries.push({ id, version_id: document.meta!.version_id, role: 'live', from: localOrigin(now()), type: current.type, path: document.descriptor.path, value_b64: found.bytes.toString('base64'), ...aroundValue(document.text) });
    usage.bytes += found.bytes.length; usage.versions++; live.push(id); newest.set(id, found.bytes);
  }
  entries.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : ROLE_ORDER[a.role] - ROLE_ORDER[b.role]);
  const body: BundleBody = {
    version: 1, bundle_id: newId('cb'), recovery_id: state.recovery.recovery_id, created_at: now(), origin_id: state.origin_id,
    partial: omitted.length > 0, omitted, excluded, entries, reconnect: { creds_sign_ins: signIns },
  };
  const bytes = await sealEnvelope('bundle', Buffer.from(JSON.stringify(body), 'utf8'), session.authKey, [state.recovery.recipient]);
  if (bytes.length > bundleLimit) {
    if (live.length > 0) return buildBundle(session, signIns, reserved, false);
    throw custodyError('custody_store_full', 'The finished backup is larger than restore accepts, so it was not written or uploaded. The last good backup still counts.', { detail: { limit: 'bundle_bytes', size: bytes.length, maximum: bundleLimit } });
  }
  return { body, bytes, sha256: sealedDigest(bytes), versions, omitted, excluded, unverified: [...new Set(state.unverified.map(record => record.id))], live, unusable, newest };
}

/** Kept bundles that could not be opened here. A home without a store has only the folder. */
export function keptBundles(dirs: CustodyDirs): Array<{ bundle_id: string; path: string }> {
  const folder = join(dirs.home, 'custody-pending');
  if (!existsSync(folder)) return [];
  // One that was moved aside when a removal was cut off is still a kept backup.
  return readdirSync(folder).map(name => ({ name: calledBefore(name) ?? name, path: join(folder, name) })).filter(({ name }) => /^cb_[0-9a-f]{16}\.age$/.test(name)).sort((a, b) => a.name < b.name ? -1 : 1).map(({ name, path }) => ({ bundle_id: name.slice(0, -4), path }));
}

/** `note` says what gbrain couldn't check about where this is. */
export interface StoreTarget { storage: StorageBackend; destination: string; remote: boolean; note?: string }
/** Only a place off this machine protects anything. The same name can lead somewhere else than it did when the backup was made. */
export const countedPlace = (target: StoreTarget | null): string | null => target?.remote ? target.destination : null;

/** Lower case, and an IPv4 address written inside an IPv6 one as plain IPv4. */
function plainAddress(address: string): string {
  const name = address.toLowerCase(), mapped = /^::(?:ffff:)?(?:([0-9a-f]{1,4}):([0-9a-f]{1,4})|(\d+\.\d+\.\d+\.\d+))$/.exec(name);
  if (!mapped) return name;
  if (mapped[3]) return mapped[3];
  const [high, low] = [parseInt(mapped[1]!, 16), parseInt(mapped[2]!, 16)];
  return [high >> 8, high & 255, low >> 8, low & 255].join('.');
}

type Place = { backend: string; bucket?: string; endpoint?: string; projectUrl?: string; localPath?: string; region?: string };
function hostOf(config: Place): { host: string; name: string } {
  const address = (config.backend === 'supabase' ? config.projectUrl : config.endpoint) ?? `s3.${config.region ?? 'default'}.amazonaws.com`;
  let host = address;
  try { host = new URL(address.includes('://') ? address : `https://${address}`).host; } catch { /* kept as written */ }
  return { host, name: plainAddress(host.replace(/:\d+$/, '').replace(/^\[|\]$/g, '').replace(/\.$/, '')) };
}
function isHere(name: string): boolean {
  const own = new Set(['localhost', hostname().toLowerCase(), ...Object.values(networkInterfaces()).flatMap(list => list ?? []).map(item => plainAddress(item.address))]);
  return own.has(name) || name.endsWith('.localhost') || /^127\./.test(name) || ['::1', '0.0.0.0', '::'].includes(name);
}
const PROXY = /^(?:https?|all)_proxy$/i;
/** Another name for this machine is still this machine. A name that can't be looked up here says nothing, unless a proxy does the lookup. */
export async function whereIs(config: Place, resolve: (name: string) => Promise<Array<{ address: string }>> = name => lookup(name, { all: true })): Promise<'here' | 'away' | 'proxy' | 'unknown'> {
  if (config.backend === 'local') return 'here';
  try { return (await resolve(hostOf(config).name)).some(({ address }) => isHere(plainAddress(address.replace(/%.*$/, '')))) ? 'here' : 'away'; }
  catch { return Object.entries(process.env).some(([name, value]) => PROXY.test(name) && value) ? 'proxy' : 'unknown'; } // silent-read-ok: the answer says that it isn't known
}

/** A name for a storage place that survives a changed login but not a changed bucket, folder or address. Holds no secret. */
export function describeStorage(config: Place): { destination: string; remote: boolean } {
  if (config.backend === 'local') {
    if (!config.localPath) throw invalid('Local storage has no folder set, and its default is a shared temporary folder.', { next: 'Set storage.localPath in .gbrain/config.json, or use backup --out.', detail: { field: 'storage' } });
    return { destination: `local:${resolveReal(config.localPath)}`, remote: false };
  }
  const { host, name } = hostOf(config);
  return { destination: `${config.backend}:${host}/${config.bucket ?? ''}`, remote: !isHere(name) };
}

const PREFIX = 'gbrain-custody';
/** Far above any real number of backups. A listing that never ends must not run up a bill. */
const MAX_LIST_PAGES = 100;
const objectName = (body: BundleBody): string => `${PREFIX}/${body.recovery_id}/${body.origin_id}/${body.created_at.replace(/[:.]/g, '-')}-${body.bundle_id}.age`;
const OBJECT = /^gbrain-custody\/(rk_[0-9a-f]{16})\/(om_[0-9a-f]{16})\/(\d{4}-\d\d-\d\dT\d\d-\d\d-\d\d-\d{3}Z)-(cb_[0-9a-f]{16})\.age$/;

export interface StoredBundle { object: string; recovery_id: string; origin_id: string; created_at: string; size: number | null }
export const listStoredBundles = async (target: StoreTarget): Promise<StoredBundle[]> => (await listStorage(target)).bundles;
/** Only exact names count. Anything else there was not put there by gbrain, so its name is never shown. */
export async function listStorage(target: StoreTarget, folder = PREFIX): Promise<{ bundles: StoredBundle[]; ignored: number }> {
  let names: Array<{ key: string; size?: number }>;
  try { names = target.storage.listWithMeta ? await target.storage.listWithMeta(folder, { maxPages: MAX_LIST_PAGES }) : (await target.storage.list(folder)).map(key => ({ key })); }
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

/** True only when the storage is off this machine now, still lists this receipt's object and returns its exact bytes. */
export async function receiptHolds(target: StoreTarget | null, receipt: Receipt): Promise<boolean> {
  if (!target?.remote || !receipt.object || receipt.destination !== target.destination) return false;
  try {
    const bytes = await download(target, receipt.object);
    return sealedDigest(bytes) === receipt.bundle_sha256 && (await listStorage(target, dirname(receipt.object))).bundles.some(item => item.object === receipt.object);
  } catch { return false; } // silent-read-ok: a copy that can't be read back never counts as protection
}

export interface BackupResult {
  bundle_id: string; bundle_sha256: string; recovery_id: string; entries: number; destination: string; state: 'exported' | 'uploaded'; object: string | null;
  verified: boolean; partial: boolean; omitted: BuiltBundle['omitted']; excluded: BuiltBundle['excluded']; /** Their newest bytes are in this backup and not stored here. */ blocked: string[]; unusable: Unusable[]; pending_bundles: string[]; old_stores: OldStore[];
  all_protected: boolean; not_protected: Array<{ id: string; reason: string }>; discoverable: boolean; note: string | null;
}

/** What a snapshot covers: compared again after the transfer, so nothing added meanwhile is missed. */
const inventory = (state: CustodyState): string => JSON.stringify([state.recovery.recovery_id, ...[...state.credentials.flatMap(entry => [entry.current, ...entry.previous]), ...state.unverified].map(record => [record.id, record.version_id, record.sealed_sha256, record.excluded]).sort()]);

/** Only backups in `storage` count. Every summary and the strict check use this one list. */
export const notProtected = (dirs: CustodyDirs, state: CustodyState, storage: string | null, changed: ReadonlySet<string>): Array<{ id: string; reason: UnprotectedReason }> => {
  const damaged = damagedVersions(dirs, state);
  const rows = [...state.credentials.flatMap(entry => [entry.current, ...entry.previous.filter(record => !entry.current.excluded || damaged.has(record.version_id))]), ...state.unverified].flatMap(record => {
    const reason = whyUnprotected(state, record, storage, damaged);
    return reason && reason !== 'excluded' ? [{ id: record.id, reason }] : [];
  });
  rows.push(...strayFiles(dirs, state).filter(stray => stray.reason === 'unknown_copy').map(stray => ({ id: stray.id, reason: 'custody_unknown_copy' as const })));
  rows.push(...[...changed].map(id => ({ id, reason: 'custody_native_changed' as const })));
  return rows.filter((row, index) => rows.findIndex(other => other.id === row.id) === index);
};

/** Thrown when the owner has turned automatic backup off since it was asked for. Nothing more was sent. */
export class AutoBackupOff extends Error {}

/**
 * One complete backup. The lock is held for the snapshot and for the record, never during a transfer. When something was
 * added or changed meanwhile it starts again, up to three times, and then says what is not covered. Native files are
 * compared again too, because a program can renew one during a transfer.
 */
export async function backupStore(dirs: CustodyDirs, to: { out: string; rules: DestinationRules; /** The storage that the settings name now. */ storage: string | null } | { target: StoreTarget; /** Nobody asked for this upload, so it needs the switch to be on when each transfer starts. */ automatic?: boolean; /** Transfers that the whole request may still start. This call leaves `keep` of them. */ tries?: { left: number }; keep?: number }, signIns: number, reserved: Reserved): Promise<BackupResult> {
  const tries = 'target' in to && to.tries || { left: 3 }, keep = 'target' in to && to.keep || 0;
  for (;;) {
    const { built, snapshot } = await withStore(dirs, async session => {
      const bundle = await buildBundle(session, signIns, reserved);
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
      await writeSealed(dirs, path, built.bytes);
    } else {
      ({ destination } = to.target);
      object = objectName(built.body);
      const failed = (step: string, message: string): never => { throw custodyError('custody_backup_unverified', message, { changed: 'unknown', detail: { step, destination, object, bundle_id: built.body.bundle_id } }); };
      if (to.automatic && !readState(dirs).auto_backup) throw new AutoBackupOff();
      tries.left--;
      try { await to.target.storage.upload(object, built.bytes, 'application/octet-stream'); } catch { failed('upload', 'The upload failed, so it is not known whether the backup was stored.'); }
      let back: Buffer | null = null;
      try { back = await download(to.target, object); } catch { failed('download', 'The backup was uploaded but could not be read back.'); }
      if (!back!.equals(built.bytes)) failed('compare', 'The storage returned different bytes from the ones uploaded.');
      try { discoverable = (await listStorage(to.target, dirname(object))).bundles.some(item => item.object === object); } catch { discoverable = false; } // silent-read-ok: a backup that the storage doesn't list never counts as protection, and the receipt says so
      if (to.target.remote && discoverable) state = 'uploaded';
    }
    let recorded: { state: CustodyState; complete: boolean; renewed: string[] };
    try {
      recorded = await withStore(dirs, async session => {
        if (session.state.recovery.recovery_id !== built.body.recovery_id) throw custodyError('custody_recovery_mismatch', 'The recovery key was changed while the backup was running, so the backup was not recorded.', { changed: 'partial', detail: { given_recovery_id: built.body.recovery_id, expected_recovery_id: session.state.recovery.recovery_id } });
        const receipt: Receipt = { destination, state, recovery_id: built.body.recovery_id, bundle_id: built.body.bundle_id, bundle_sha256: built.sha256, object, at: now(), versions: built.versions };
        const next = { ...session.state, receipts: pruneReceipts([...session.state.receipts, receipt]) };
        writeState(dirs, next);
        const files = await changedFiles(session, reserved(session.state)), wasNamed = new Set(built.omitted.filter(item => item.version_id === null).map(item => item.id));
        const renewed = [...files.newer.filter(({ entry, bytes }) => !built.newest.get(entry.id)?.equals(bytes)).map(({ entry }) => entry.id), ...files.unusable.map(item => item.id)].filter(id => !wasNamed.has(id));
        return { state: next, complete: inventory(next) === snapshot, renewed };
      });
    } catch (error) {
      if (isCustodyError(error, 'custody_lock_busy')) {
        throw custodyError('custody_lock_busy', 'The backup was written, but another custody command held the lock, so it was not recorded.', { reason: 'after_transfer', changed: 'partial', next: 'Run gbrain custody backup --list to find the named object, then back up again once.', detail: { destination, object, bundle_id: built.body.bundle_id } });
      }
      throw error;
    }
    // An automatic one leaves a renewed file to the next pass, so a token never causes more uploads than one.
    const isComplete = recorded.complete && recorded.renewed.length === 0;
    if (!('out' in to) && tries.left > keep && (!recorded.complete || recorded.renewed.length > 0 && !to.automatic)) continue;
    const omitted = [...built.omitted, ...[...new Set([...(recorded.complete ? [] : changedIds(snapshot, inventory(recorded.state))), ...recorded.renewed])].map(id => ({ id, version_id: null, reason: 'changed_during_backup' }))];
    const open = notProtected(dirs, recorded.state, 'target' in to ? countedPlace(to.target) : to.storage, new Set([...built.live, ...recorded.renewed, ...built.unusable.map(item => item.id), ...built.omitted.filter(item => item.reason === 'newest_does_not_fit').map(item => item.id)]));
    return {
      bundle_id: built.body.bundle_id, bundle_sha256: built.sha256, recovery_id: built.body.recovery_id, entries: built.body.entries.length, destination, state, object,
      verified: true, partial: built.body.partial || !isComplete, omitted, excluded: built.excluded, blocked: built.live, unusable: built.unusable, pending_bundles: keptBundles(dirs).map(item => item.bundle_id), old_stores: oldStores(dirs),
      all_protected: open.length === 0, not_protected: discoverable || !('target' in to) || !to.target.remote ? open : open.map(row => row.reason === 'custody_backup_location_unknown' ? { id: row.id, reason: 'custody_backup_not_discoverable' } : row), discoverable, note: 'target' in to ? to.target.note ?? null : null,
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
  bundle: OpenedBundle; /** The name it had in storage, when it came from there. */ object?: string | null; given: GivenKey; only: readonly string[] | null; bundleSha256: string | null;
  writeFiles: string | null; machineKeyPath: string | null; rules: DestinationRules;
}
export interface Older { id: string; version_ids: string[]; /** `--previous` is only exact when there is one, and nothing else of that name is here. */ option: '--previous' | '--version' }
export interface RestorePlan {
  hash: string; source: 'bundle' | 'folder'; bundle_id: string | null; origin_id: string | null; created_at: string | null; partial: boolean; omitted: BundleBody['omitted']; excluded: BundleBody['excluded']; entry_count: number; recovery_id: string; unreadable: Unreadable[]; unreadable_total: number; missing: Missing[]; record_read: boolean | null;
  /** What `get --previous` or `get --version` writes: versions of a name besides the one in use. */ older: Older[];
  new: string[]; existing: string[]; conflicts: Array<{ id: string; reason: string }>; unverified: string[];
  /** Whether these are the bytes of a known backup. That says nothing about whether its credentials may be used. */ origin_proof: 'own_receipt' | 'bundle_hash' | null;
  files: Array<{ id: string; described_path: string | null }>; granted: string[]; notices: Notice[];
}

interface Group { id: string; items: OpenedEntry[]; verdict: 'new' | 'existing' | 'conflict'; reason: string | null; /** What is not here yet. All of it waits for the owner. */ waiting: OpenedEntry[] }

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
    const group: Group = { id, items, verdict: 'new', reason: null, waiting: items };
    groups.push(group);
    const conflict = (reason: string): void => { group.verdict = 'conflict'; group.reason = reason; };
    const accepted = state?.credentials.some(entry => entry.id === id) ?? false;
    const texts = new Map<string, string>();
    try {
      for (const { record, path } of here.values()) if (record.id === id) texts.set(record.version_id, (await openVersion(session!, session!.machine.identity, record, path)).document.text);
    } catch (error) { if (!isCustodyError(error, 'custody_entry_damaged')) throw error; conflict('damaged_here'); continue; }
    if (session && (!accepted && digestAt(currentPath(session.dirs, id)) !== null || items.some(item => !here.has(item.entry.version_id) && digestAt(versionPath(session.dirs, item.entry.version_id)) !== null))) { conflict('unknown_copy_here'); continue; }
    const known = items.filter(item => here.has(item.entry.version_id));
    if (known.some(item => texts.get(item.entry.version_id) !== item.document.text || accepted && !sameKey && !input.bundle.folder)) { conflict('version_id_in_use'); continue; }
    // Copies that nobody accepted can gather from several sources, because no single one may hold every version.
    group.waiting = items.filter(item => !here.has(item.entry.version_id));
    // Beside a version in use, only the older ones of the backup that this very version came from may join. When the backup's
    // newest version is merely an older one here, saying "already here" would hide that another one is in use.
    const newest = here.get(items[0]!.entry.version_id)?.record;
    const belongs = input.bundle.folder ? group.waiting.length === 0 : newest !== undefined && (newest.role === 'current' || isUnverified(newest.origin));
    if (accepted && !belongs) conflict('name_in_use');
    else if (group.waiting.length === 0) group.verdict = 'existing';
  }
  return { groups, proof };
}

const planHash = (input: RestoreInput, groups: Group[], proof: string | null, state: CustodyState | null, granted: readonly string[]): string => previewHash({
  granted,
  restore: input.bundle.sha256, only: input.only, proof, writeFiles: input.writeFiles,
  groups: groups.map(group => [group.id, group.verdict, group.items.map(item => [item.entry.version_id, item.digests]), group.waiting.map(item => item.entry.version_id)]), missing: input.bundle.folder ?? null,
  here: state ? groups.map(group => state.credentials.find(entry => entry.id === group.id)?.current.sealed_sha256 ?? null) : null, recovery: state?.recovery.recovery_id ?? null,
});

/** Which of the arriving names a program could use as soon as the owner accepts them. */
const grantedHere = (dirs: CustodyDirs, groups: readonly Group[]): string[] => {
  const policy = readPolicy(dirs.creds);
  return groups.filter(group => group.items.some(item => grantsOf(policy, item.document.descriptor).length > 0)).map(group => group.id);
};

/** The way back when an encrypted file here is damaged: nothing is repaired in place, and the old store is kept whole. */
const wayBack = (ids: readonly string[]): string => [
  `The encrypted files here for ${ids.join(', ')} are damaged, and a restore never writes over them. These steps bring back everything, and delete nothing. Each asks for the recovery key; in a script, add --recovery-key-stdin.`,
  '1. gbrain custody init --start-over --use-existing. It moves this whole store aside, unchanged, and prints the folder.',
  '2. gbrain custody restore <that folder>, then again with the options it prints. It brings back everything there that still opens, also what is newer than your backup. It ends with exit 1, because the damaged ones are missing.',
  `3. gbrain custody restore <your backup> --only ${ids.join(',')}, then again with the options it prints.`,
  '4. gbrain custody accept <name> for each one. With more than one version, it lists them, and you choose with --version.',
].join('\n');

/** The way past a version in use that is not the one the owner wants: a restore never replaces it. */
const wayPast = (ids: readonly string[]): string => [
  `Another version is in use here for ${ids.join(', ')}, and a restore never replaces one. To bring back only the others, name them with --only. To use the one in this backup instead:`,
  '1. gbrain custody backup. It keeps what is in use now.',
  '2. gbrain custody remove <name>, then again with the options it prints. The file that its program reads stays as it is.',
  '3. gbrain custody restore <this backup> --only <name>, then again with the options it prints.',
  '4. gbrain custody accept <name>, at a terminal. When another file is where its program reads it, that names the file, and you move it first.',
].join('\n');

const olderIn = (groups: Group[]): Older[] => groups.filter(group => group.verdict !== 'conflict' && group.items.length > 1).map(group => ({ id: group.id, version_ids: group.items.slice(1).map(item => item.entry.version_id), option: group.verdict === 'new' && group.items.length === 2 ? '--previous' : '--version' }));

function planOf(dirs: CustodyDirs, input: RestoreInput, groups: Group[], proof: RestorePlan['origin_proof'], state: CustodyState | null): RestorePlan {
  const by = (verdict: Group['verdict']) => groups.filter(group => group.verdict === verdict);
  const arriving = by('new');
  const damaged = by('conflict').filter(group => group.reason === 'damaged_here').map(group => group.id);
  const other = by('conflict').filter(group => group.reason === 'name_in_use').map(group => group.id);
  const rclone = arriving.filter(group => group.items[0]!.document.descriptor.type === 'rclone_config').map(group => group.id);
  const { body } = input.bundle, granted = grantedHere(dirs, arriving);
  return {
    hash: planHash(input, groups, proof, state, granted), source: input.bundle.folder ? 'folder' : 'bundle', unreadable: input.bundle.folder?.unreadable ?? [], unreadable_total: input.bundle.folder?.unreadable_total ?? 0, missing: input.bundle.folder?.missing ?? [], record_read: input.bundle.folder?.record_read ?? null, bundle_id: body.bundle_id, origin_id: body.origin_id, created_at: body.created_at, partial: body.partial,
    omitted: body.omitted, excluded: body.excluded, entry_count: body.entries.length, recovery_id: body.recovery_id, new: by('new').map(group => group.id), existing: by('existing').map(group => group.id),
    older: olderIn(groups), conflicts: by('conflict').map(group => ({ id: group.id, reason: group.reason! })),
    origin_proof: proof, unverified: arriving.map(group => group.id),
    files: arriving.map(group => ({ id: group.id, described_path: group.items[0]!.document.descriptor.path })), granted,
    notices: [
      ...(input.bundle.folder ? [{ code: 'custody_from_folder', message: 'This reads the files alone, without the record beside them. Everything found waits for the owner to accept it.' }] : []),
      ...(input.bundle.folder && body.partial ? [{ code: 'custody_folder_partial', message: 'Something that belongs in this folder is missing or did not open. Keep every other backup until you have found it.' }] : []),
      ...(input.bundle.folder && !input.bundle.folder.record_read ? [{ code: 'custody_folder_no_record', message: 'This folder has no readable record, so gbrain cannot tell whether anything is missing from it. Compare the names with what you expect.' }] : []),
      ...(damaged.length ? [{ code: 'custody_damaged_here', message: wayBack(damaged), ids: damaged }] : []),
      ...(other.length ? [{ code: 'custody_name_in_use', message: wayPast(other), ids: other }] : []),
      ...(body.partial && !input.bundle.folder ? [{ code: 'custody_bundle_partial', message: `This backup was made with something left out by a fault: ${body.omitted.map(item => `${item.id} (${item.reason})`).join(', ')}. Look for it in another backup.` }] : []),
      ...(input.object && !input.bundle.folder && input.object !== objectName(body as BundleBody) ? [{ code: 'custody_object_mismatch', message: `This backup is not the one that its name in storage says. The backup itself says ${body.created_at} from ${body.origin_id}. Someone may have put an older backup there.` }] : []),
      ...(body.entries.length === 0 ? [{ code: 'custody_bundle_empty', message: 'This backup holds no credentials.' }] : []),
      ...(rclone.length ? [{ code: 'custody_old_tokens', message: 'rclone renews its tokens, so the tokens in an older backup may no longer work. A grant for one of these covers every remote in the file.', ids: rclone }] : []),
      ...(granted.length ? [{ code: 'custody_already_granted', message: 'The policy on this machine already grants these to a program. They stay unavailable until the owner accepts them, and that needs --allow-existing-grant.', ids: granted }] : []),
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
  requireRoomToWrite(dirs, input, groups);
  if (session && input.writeFiles !== null) requireNoReadable(session.state);
  return planOf(dirs, input, groups, proof, session?.state ?? null);
}
/** Refused in the preview already, and again before anything is written. */
const requireRoomToWrite = (dirs: CustodyDirs, input: RestoreInput, groups: Group[]): void => { const folder = exportFolder(dirs, input); if (folder) { requireOwnerOnly(folder.path, 'out'); requireUnnamed(folder.path, readableOf(groups).length); } };
function exportFolder(dirs: CustodyDirs, input: RestoreInput): ReturnType<typeof checkDestination> | null {
  const folder = input.writeFiles === null ? null : checkDestination(input.writeFiles, 'folder', input.rules);
  if (folder?.existing) throw custodyError('custody_destination_exists', 'The folder for --write-files already exists.');
  if (folder) requireOnlyReadable(folder.path, input.machineKeyPath ?? machineKeyFolder(), dirs);
  return folder;
}
/** The owner is told to delete that folder, so nothing else may be in it. */
function requireOnlyReadable(folder: string, machineKey: string, dirs: CustodyDirs): void {
  if (isInside(resolveReal(machineKey), folder)) throw invalid('The machine key cannot go into the folder for --write-files. That folder is for readable copies that you delete.', { next: 'Name another new folder.', detail: { field: 'machine-key' } });
  if ([dirs.home, dirs.creds].some(path => isInside(resolveReal(path), folder))) throw invalid('The folder for --write-files is around the gbrain folder. It is for readable copies that you delete, so it has to be another one.', { next: 'Name another new folder.', detail: { field: 'write-files' } });
}
const readableOf = (groups: Group[]) => groups.flatMap(group => { const item = group.verdict === 'conflict' ? undefined : group.items[0]; return item?.document.value ? [{ id: group.id, version_id: item.entry.version_id, document: item.document, value: item.document.value }] : []; });

const notAsPreviewed = (): Error => custodyError('custody_preview_changed', 'The backup or this store is not what the preview showed.');

export interface RestoreResult {
  source: 'bundle' | 'folder'; unreadable: Unreadable[]; unreadable_total: number; missing: Missing[]; record_read: boolean | null; omitted: BundleBody['omitted']; excluded: BundleBody['excluded'];
  origin_proof: RestorePlan['origin_proof']; older: Older[]; machine_key: { id: string; path: string }; restored: string[]; existing: string[];
  /** Two separate outcomes: the encrypted copies, and the readable files of `--write-files`. */
  encrypted_recovery: 'complete' | 'partial'; readable_export: 'not_requested' | 'complete' | 'failed';
  written: Array<{ id: string; path: string; described_path: string | null; mode: string }>; /** The folder of readable files, when it had to be deleted and is still there. */ readable_left: string | null; /** What gbrain did not write there. */ readable_others: string[]; /** What it wrote there, and something else moved or deleted. */ readable_gone: string[]; outstanding: string[]; unverified: string[]; recovery_id: string; bundle_recovery_id: string; confirmed: boolean;
}

/**
 * Imports a bundle: everything is sealed again to this machine's keys, and one commit makes the whole set appear. All of it
 * stays inactive, whatever proves the bundle, and nothing that is stored here is replaced or deleted.
 */
export async function applyRestore(dirs: CustodyDirs, input: RestoreInput, expect: string): Promise<RestoreResult> {
  const folder = exportFolder(dirs, input);
  let made: Made | null = null;
  const kind = requireRestorableHome(dirs);
  // A refusal must not leave a new gbrain folder behind, so a new home is checked before its lock is made.
  if (kind === 'fresh') requireRoomToWrite(dirs, input, (await planGroups(input, null)).groups);
  const source = input.bundle.body.bundle_id ?? `folder-${input.bundle.sha256.slice(0, 16)}`;
  const work = async (session: Session | null): Promise<RestoreResult> => {
    if (session && folder) requireNoReadable(session.state);
    if (session?.state.recovery.recovery_id === input.given.key.id) requireRecoveryKey(session.state, input.given.key);
    const { groups, proof } = await planGroups(input, session);
    const plan = planOf(dirs, input, groups, proof, session?.state ?? null);
    if (plan.hash !== expect) throw notAsPreviewed();
    const damaged = plan.conflicts.filter(item => item.reason === 'damaged_here').map(item => item.id);
    if (damaged.length > 0) throw custodyError('custody_restore_conflict', 'Some encrypted files here are damaged, so nothing was restored.', { reason: 'damaged_here', next: wayBack(damaged), detail: { conflicts: plan.conflicts } });
    const other = plan.conflicts.filter(item => item.reason === 'name_in_use').map(item => item.id);
    if (plan.conflicts.length > 0) throw custodyError('custody_restore_conflict', 'A name or version in this backup is already used here with different content.', { ...(other.length > 0 ? { next: wayPast(other) } : {}), detail: { conflicts: plan.conflicts } });
    if (session) requireRoomToWrite(dirs, input, groups);
    const fresh = session ? null : await prepareStore({ recovery: input.given.key, machineKeyPath: input.machineKeyPath, rules: input.rules, autoBackup: false });
    const base = session?.state ?? fresh!.state;
    const machine = session?.machine ?? fresh!.machine;
    const authKey = session?.authKey ?? fresh!.authKey;
    const matchKey = fresh?.matchKey ?? (await openMatchKeys(base, machine.identity))[0]!;
    const at = now();
    // A name that gathers versions from another source has no newest one that gbrain can vouch for, so the owner chooses.
    const gathering = new Set(groups.filter(group => group.verdict === 'new').map(group => group.id));
    const unverified: VersionRecord[] = base.unverified.map(record => gathering.has(record.id) ? { ...record, role: 'previous' as const } : record);
    const files: PlannedFile[] = [];
    const seen: Parameters<typeof neverReadable>[2][number][] = [];
    const from = { bundle_id: input.bundle.body.bundle_id, source_origin_id: input.bundle.body.origin_id, bundle_created_at: input.bundle.body.created_at, at };
    for (const group of groups.filter(item => item.verdict === 'new')) {
      const alone = ![...unverified, ...base.credentials].some(item => item.id === group.id);
      // `backup: false` stays with a credential through a restore: an older version can lack the mark.
      const excluded = group.items.some(({ entry, document }) => document.value !== null && (!document.descriptor.backup || (input.bundle.folder?.excluded.includes(entry.id) ?? false)));
      for (const [index, { entry, document }] of group.waiting.entries()) {
        const facts = document.value ? checkContent(document.descriptor.type, document.value, document.descriptor.remote) : null;
        const sealed = await sealDocument(document, authKey, [base.machine_key.recipient, base.recovery.recipient], machine.identity);
        if (document.value) seen.push({ id: group.id, path: document.descriptor.path, stat: null, bytes: document.value });
        unverified.push({
          id: group.id, version_id: entry.version_id, type: document.descriptor.type, size: document.meta!.size, created_at: document.meta!.created_at, updated_at: document.meta!.updated_at,
          public_fingerprint: null, ssh_passphrase_protected: facts ? facts.passphrase : null, sealed_sha256: sealed.digest, source_stat: null, source_path: null,
          described_path: document.descriptor.path, role: alone && (input.bundle.folder ? entry.role === 'current' : index === 0) ? 'current' : 'previous', contested: entry.role === 'contested', excluded,
          // Whoever packed a copy that was already unverified proves nothing about it, so its package is not named as its source.
          origin: { status: 'unverified', ...from, bundle_sha256: input.bundle.folder || isUnverified(entry.from) ? null : input.bundle.sha256 },
        });
        files.push({ target: versionPath(dirs, entry.version_id), bytes: sealed.bytes, old: null });
      }
    }
    let next: CustodyState = recordKeyFile({ ...base, unverified, never_readable: neverReadable(base, matchKey, seen), pending_bundles: base.pending_bundles.filter(item => item.bundle_id !== input.bundle.body.bundle_id) }, input.given);
    let confirmed = Boolean(next.recovery.confirmed_at);
    if (!session) {
      ({ confirmed } = confirmation(next, input.given));
      // The copied folder's own list of files that held a credential was not trusted, so a new home can't claim to know it.
      next = { ...next, managed_inventory: input.bundle.folder ? 'unknown' : next.managed_inventory, recovery: { ...next.recovery, confirmed_at: confirmed ? at : null } };
    }
    requireRoom(next);
    // Everything was checked. From here on something is written.
    const readable = folder ? readableOf(groups) : [], written: RestoreResult['written'] = [];
    let settled = false, failed = false, left: string | null = null, others: string[] = [], gone: string[] = [];
    const named = new Set<string>();
    const outputs = readable.map(item => ({ path: join(folder!.path, 'files', item.id), bytes: item.value }));
    /** All of it goes, or what stays keeps its record, and every command names it. A save that failed can have taken the record away, so it is back before the first delete. */
    const drop = (): void => {
      written.length = 0; failed = true;
      gone = [...named].filter(path => !isThere(path));
      if (settled) try { writeState(dirs, next); } catch { /* silent-read-ok: this answer still names what stays */ }
      if (made?.drop()) try { writeState(dirs, next = { ...next, readable_pending: null }); } catch { /* silent-read-ok: the next command sees that the folder is gone, and ends the record */ }
      left = made && isThere(made.path) ? made.path : null;
      others = left ? made!.others() : [];
      if (others.length > 0) try { writeState(dirs, next = { ...next, readable_pending: { ...next.readable_pending!, files: next.readable_pending!.files.map(file => others.some(other => `${join(left!, 'files', file.id)}/`.startsWith(`${other}/`)) ? { ...file, other: true } : file) } }); } catch { /* silent-read-ok: this answer names them */ }
    };
    let committed = false;
    const restoreAll = (): Promise<void> => withRestoreRecord(dirs, source, input.only, async () => {
      if (folder) {
        reachedStep(`folder ${folder.path}`);
        mkdirSync(dirname(folder.path), { recursive: true });
        try { made = new Made(folder.path); }
        catch (error) { throw (error as NodeJS.ErrnoException).code === 'EEXIST' ? custodyError('custody_destination_exists', 'The folder for --write-files already exists.') : error; }
        made.addFolder(join(folder.path, 'files'));
        // Again, now that the folder is there: on a disk that ignores case its name alone can hide it.
        requireOnlyReadable(folder.path, base.machine_key.path, dirs);
        next = { ...next, readable_pending: { home: homeStamp(dirs), folder: folder.path, files: readable.map(item => ({ id: item.id, version_id: item.version_id })) } };
      }
      if (session) next = applyChange(dirs, 'restore', next, files);
      else {
        next = publishNewStore(dirs, next, machine.identity, {
          versions: files.map(file => ({ versionId: basename(file.target, '.age'), bytes: file.bytes! })), current: [],
        });
      }
      committed = true;
      if (folder) {
        try {
          await writeOutputs(outputs, { made: made!, named });
          for (const [index, { id, document }] of readable.entries()) written.push({ id, path: outputs[index]!.path, described_path: document.descriptor.path, mode: `0${(document.descriptor.mode ?? 0o600).toString(8)}` });
        } catch { drop(); }
      }
    });
    if (!folder) await restoreAll();
    else await holdStops('files', async () => {
      try {
        await restoreAll();
        if (failed) return;
        reachedStep('exported');
        await throwIfStopped();
        // Something of another program in there, or a file that was changed or moved, is no success: the owner is told to delete the folder as a whole.
        if (!made!.isWhole() || !isThere(join(folder.path, 'files')) || !outputs.every(file => isAsWritten(file))) return drop();
        // Last of all. Until this is saved, whatever is left is on the record. From then on the restore has succeeded, and nothing is deleted.
        settled = true;
        recordReadable(dirs, folder.path);
        writeState(dirs, { ...next, readable_pending: null });
        reachedStep('settled');
        ignoreStops();
        await noticeStops();
      } catch (error) { if (!committed) throw error; drop(); }
    });
    return {
      source: plan.source, unreadable: plan.unreadable, unreadable_total: plan.unreadable_total, missing: plan.missing, record_read: plan.record_read, omitted: plan.omitted, excluded: plan.excluded,
      origin_proof: plan.origin_proof, older: plan.older, machine_key: { id: base.machine_key.id, path: base.machine_key.path }, restored: plan.new, existing: plan.existing,
      encrypted_recovery: plan.partial ? 'partial' : 'complete', readable_export: !folder ? 'not_requested' : failed ? 'failed' : 'complete',
      written, readable_left: left, readable_others: others, readable_gone: gone, outstanding: folder && !failed ? [] : readable.map(item => item.id), unverified: plan.unverified, recovery_id: base.recovery.recovery_id, bundle_recovery_id: input.bundle.body.recovery_id, confirmed,
    };
  };
  let result: RestoreResult;
  try { result = kind === 'existing' ? await withStore(dirs, work) : await withStoreLock(dirs, () => { if (requireRestorableHome(dirs) !== 'fresh') throw custodyError('custody_preview_changed', 'Another command created a store here after the preview.'); return work(null); }); }
  catch (error) {
    const folderPath = (made as Made | null)?.path;
    if (folderPath && !(made as unknown as Made).drop() && isThere(folderPath)) throw custodyError('custody_storage_error', `${isCustodyError(error) ? error.message : 'The restore failed.'} gbrain also could not delete the new folder that it had made, ${shellPath(folderPath)}, because something in it is not what gbrain put there, or could not be checked.${othersText((made as unknown as Made).others())}`, { changed: 'partial', next: `Look at that folder. To delete it: rm -r -- ${shellPath(folderPath)}` });
    throw error;
  } finally { (made as Made | null)?.close(); }
  const kept = input.bundle.folder ? [] : keptBundles(dirs).filter(item => item.bundle_id === input.bundle.body.bundle_id && sealedDigest(readFileSync(item.path)) === input.bundle.sha256);
  if (kept.length > 0) {
    const cover = await allStoredHere(await openStore(dirs), input.bundle.entries, input.bundle.sha256);
    // The restore is done. A kept backup that can't be deleted now stays, and status names it.
    if (cover) for (const { path } of kept) try { discard(path, cover, input.bundle.sha256); } catch (error) { if (!isCustodyError(error)) throw error; }
  }
  return result;
}

/** Restores a downloaded bundle into an empty temporary home, from the bundle and the key alone. Opened bytes stay in memory. */
export async function proveRestore(bundle: Awaited<ReturnType<typeof openBundle>>, given: GivenKey, temporary: string, sourceRules: DestinationRules): Promise<{ complete: boolean; entries: number }> {
  const dirs: CustodyDirs = { home: join(temporary, '.gbrain'), custody: join(temporary, '.gbrain', 'custody'), creds: join(temporary, '.gbrain', 'creds') };
  const input: RestoreInput = { bundle, given: { ...given, path: null }, only: null, bundleSha256: bundle.sha256, writeFiles: null, machineKeyPath: join(temporary, 'key', 'machine.key'), rules: { ...sourceRules, gbrainHome: dirs.home, reserved: [], sourcesKnown: true } };
  const plan = await previewRestore(dirs, input);
  await applyRestore(dirs, input, plan.hash);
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

