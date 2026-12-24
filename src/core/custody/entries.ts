/** Storing, reading, listing and removing credentials, and the two key changes. */
import { createHash } from 'node:crypto';
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, type BigIntStats } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { applyChange, type PlannedFile } from './change.ts';
import { checkContent, maxBytesOf } from './content.ts';
import { isCovered, ownerAcceptsLoss, sealedAgain, type Cover } from './cover.ts';
import { checkDestination, describedPath, nativePath, resolveReal, type DestinationRules } from './destination.ts';
import { DocumentError, finishDocument, isSafeFilename, newDocumentText, readDocument, type CredentialDocument } from './document.ts';
import { EnvelopeError, authKeyOf, newId, openEnvelope, recoveryCheck, sealEnvelope, sealRaw, sealedDigest } from './envelope.ts';
import { custodyError, invalid, isCustodyError } from './errors.ts';
import { requireOwnerOnly } from './owner-only.ts';
import { filesHolding, openMachineKey, newMachineKey, newRecoveryKey, writeKeyFile, type OpenKey } from './keys.ts';
import { readNative, repairNative, type ReservedPlaces } from './native.ts';
import { withNewKey } from './output.ts';
import { newMatchKey, neverReadable, openMatchKeys, sealMatchKeys, turnMatchKeys, type MatchKey } from './recognition.ts';
import { shellPath } from './shown.ts';
import {
  currentPath, finishInterrupted, keyFilesPresent, nearlyFull, openStore, publishNewStore, readSealed, readState, recordedDigest, requireRoom, storedFiles, storeStatus,
  versionPath, whyUnprotected, withStore, withStoreLock, type Session, type UnprotectedReason, keptOut,
} from './state.ts';
import type { CustodyDirs } from './change.ts';
import { CREDENTIAL_ID, type CredentialType, type CustodyState, type IndexEntry, type Origin, type SourceStat, type VersionRecord } from './types.ts';

export interface Notice { code: string; message: string; ids?: string[]; detail?: Record<string, unknown> }

export interface EntrySummary extends Omit<VersionRecord, 'sealed_sha256' | 'source_stat' | 'role' | 'origin'> {
  origin: Omit<Origin, 'bundle_sha256'>;
  backup: 'none' | 'stale' | 'exported' | 'uploaded';
  protected: boolean;
}

export const localOrigin = (at: string): Origin => ({ status: 'local', bundle_id: null, bundle_sha256: null, source_origin_id: null, bundle_created_at: null, at });
const now = (): string => new Date().toISOString();
const recipientsOf = (state: Pick<CustodyState, 'machine_key' | 'recovery'>): [string, string] => [state.machine_key.recipient, state.recovery.recipient];

export const EXPLAIN_UNPROTECTED: Record<UnprotectedReason, string> = {
  custody_not_backed_up: 'no backup holds this version',
  custody_backup_location_unknown: 'only an exported file or a local folder holds it, and gbrain cannot see where that goes',
  custody_backup_not_discoverable: 'the backup was uploaded, but listing the storage does not find it',
  custody_restore_unproven: 'it was uploaded, but no independent restore has succeeded yet',
  custody_recovery_unconfirmed: 'the recovery key is not confirmed from a saved copy, or its first file is still on this machine',
  custody_unverified: 'it was restored and nobody has accepted it yet',
  custody_entry_damaged: 'its encrypted file here is missing or altered',
  custody_unknown_copy: 'this store does not know that encrypted file, so no backup holds it',
  custody_native_changed: 'its native file changed since it was stored, or cannot be read',
  excluded: 'its owner left it out of backups',
};

/** Only a file that holds this very key is ever named for deletion. Something else at the same path was put there since. */
export async function keyFileNotices(state: CustodyState): Promise<Notice[]> {
  const { held, other } = await filesHolding(keyFilesPresent(state), state.recovery.recovery_id);
  return [
    ...(held.length ? [{ code: 'custody_key_on_machine', message: 'A recovery key file is still on this machine. Save the key in two other places first, then delete only that file.', detail: { files: held } }] : []),
    ...(other.length ? [{ code: 'custody_other_file_at_key_path', message: `The recovery key was once at ${other.map(shellPath).join(' and ')}. What is there now is not that key, or cannot be read, so do not delete it for this. Move it to another place, and confirm the recovery key again.`, detail: { files: other } }] : []),
  ];
}

export function summaryOf(state: CustodyState, record: VersionRecord, storage: string | null): EntrySummary {
  const { sealed_sha256: digest, source_stat: _stat, role: _role, origin: { bundle_sha256: _hash, ...origin }, ...rest } = record;
  const holding = state.receipts.filter(receipt => receipt.recovery_id === state.recovery.recovery_id && receipt.versions[record.version_id] === digest);
  const backup = record.excluded || holding.length === 0 ? 'none' : holding.some(receipt => receipt.state === 'uploaded') ? 'uploaded' : 'exported';
  return { ...rest, origin, backup, protected: whyUnprotected(state, record, storage) === null };
}

/** Said after every command that stores something, until the version is protected. */
export async function safetyNotices(state: CustodyState, record: VersionRecord, storage: string | null): Promise<Notice[]> {
  const why = whyUnprotected(state, record, storage);
  const full = nearlyFull(state);
  return [
    ...(why && why !== 'excluded' ? [{ code: why, message: `Not backed up: ${EXPLAIN_UNPROTECTED[why]}.`, ids: [record.id] }] : []),
    ...await keyFileNotices(state),
    ...(full ? [{ code: 'custody_store_nearly_full', message: `The store has used ${full.percent}% of its ${full.limit} limit. Preview gbrain custody remove for a credential the owner no longer needs.`, detail: full }] : []),
  ];
}

export function requireId(id: string): string {
  if (!CREDENTIAL_ID.test(id)) throw invalid('That name is not allowed. Use 1 to 64 lowercase letters, digits, dots, dashes or underscores, starting with a letter or digit.', { detail: { field: 'name' } });
  return id;
}

export function entryOf(state: CustodyState, id: string): IndexEntry {
  const entry = state.credentials.find(item => item.id === id);
  if (!entry) throw custodyError('custody_not_found', state.unverified.some(record => record.id === id)
    ? 'That credential was restored and is not accepted yet.' : 'No stored credential has that name.', state.unverified.some(record => record.id === id) ? { next: `Preview it with gbrain custody accept ${id}.` } : {});
  return entry;
}

const damaged = (id: string, reason: string): never => { throw custodyError('custody_entry_damaged', `The encrypted file for ${id} is missing or altered. Other credentials keep working.`, { reason, detail: { id } }); };

/** Opens a version and proves that it is the one the record describes. */
export async function openVersion(session: Pick<Session, 'dirs' | 'state' | 'authKey'>, identity: string, record: VersionRecord, path: string): Promise<{ document: CredentialDocument; sealed: Buffer }> {
  const sealed = readSealed(session.dirs, session.state, record, path);
  if (!Buffer.isBuffer(sealed)) return damaged(record.id, sealed.damaged);
  try {
    const document = readDocument((await openEnvelope('credential', sealed, session.authKey, identity)).toString('utf8'), record.id);
    if (document.meta?.version_id !== record.version_id || document.descriptor.type !== record.type || document.meta.size !== record.size || (document.value?.length ?? 0) !== record.size) return damaged(record.id, 'altered');
    return { document, sealed };
  } catch (error) {
    if (error instanceof EnvelopeError || error instanceof DocumentError) return damaged(record.id, 'altered');
    throw error;
  }
}

/** Seals a document to exactly the machine key and the recovery key, opens the result again and compares it. */
export async function sealDocument(document: CredentialDocument, authKey: Buffer, recipients: readonly [string, string], proveWith: string): Promise<{ bytes: Buffer; digest: string }> {
  const body = Buffer.from(document.text, 'utf8');
  const bytes = await sealEnvelope('credential', body, authKey, recipients);
  if (!(await openEnvelope('credential', bytes, authKey, proveWith)).equals(body)) throw custodyError('custody_storage_error', 'An encrypted copy did not open to the same bytes.');
  return { bytes, digest: sealedDigest(bytes) };
}

export interface InputFile { bytes: Buffer; path: string; mode: number; stat: BigIntStats }

/** Reads a source file through one descriptor and proves that it did not change while it was read. */
export function readInputFile(path: string, type: CredentialType): InputFile {
  const refuse = (message: string): never => { throw invalid(message, { detail: { field: 'from-file' } }); };
  let fd: number;
  try {
    if (lstatSync(path).isSymbolicLink()) return refuse('The input file is a symlink. Name the real file.');
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if (isCustodyError(error)) throw error;
    return refuse('The input file cannot be read.');
  }
  try {
    for (let attempt = 0; attempt < 3; attempt++) {
      const before = fstatSync(fd, { bigint: true });
      if (!before.isFile()) return refuse('The input is not a regular file.');
      if (before.size > BigInt(maxBytesOf(type))) return refuse(`The input is larger than ${maxBytesOf(type)} bytes, the most a ${type} credential can hold.`);
      // From the open file: the name can lead to another one for a moment.
      const room = Buffer.alloc(Number(before.size) + 1);
      let size = 0;
      for (let got = 1; got > 0 && size < room.length; size += got) got = readSync(fd, room, size, room.length - size, size);
      const bytes = room.subarray(0, size);
      const after = fstatSync(fd, { bigint: true });
      const named = lstatSync(path, { bigint: true });
      if (after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs && BigInt(bytes.length) === after.size && named.ino === after.ino && named.dev === after.dev) {
        return { bytes, path: join(resolveReal(dirname(resolve(path))), basename(path)), mode: Number(after.mode & 0o777n), stat: after };
      }
    }
    return refuse('The input file kept changing while it was read. Stop the program that writes it and try again.');
  } finally { closeSync(fd); }
}

const sourceStat = (stat: BigIntStats): SourceStat => ({ ino: String(stat.ino), size: Number(stat.size), mtime_ns: String(stat.mtimeNs), ctime_ns: String(stat.ctimeNs) });

/** Prepares keys, a random test value and an empty record, but writes only the two key files. */
export async function prepareStore(input: { recovery: OpenKey; machineKeyPath: string | null; rules: DestinationRules; autoBackup?: boolean }): Promise<{ state: CustodyState; machine: OpenKey; authKey: Buffer; matchKey: MatchKey; keyPath: string }> {
  const machine = await newMachineKey();
  const keyPath = checkDestination(input.machineKeyPath ?? machine.defaultPath, 'machine_key', input.rules);
  if (keyPath.existing) throw custodyError('custody_destination_exists', 'A file already exists where the machine key would go.');
  requireOwnerOnly(keyPath.path, 'machine-key');
  const authKey = authKeyOf(input.recovery.identity);
  const matchKey = newMatchKey();
  const at = now();
  const state: CustodyState = {
    version: 1,
    recovery: {
      recovery_id: input.recovery.id, recipient: input.recovery.recipient,
      auth_key_sealed_b64: (await sealRaw(authKey, [machine.recipient])).toString('base64'),
      check: recoveryCheck(authKey, input.recovery.recipient), confirmed_at: null, written_to: null, restore_proofs: [], known_key_files: [],
    },
    machine_key: { id: machine.id, recipient: machine.recipient, path: keyPath.path },
    origin_id: newId('om'), creds_dir: null, readable_pending: null, settled_sets: [], managed_inventory: 'known', never_readable: [], managed_ok: [],
    match_keys: await sealMatchKeys([matchKey], [machine.recipient, input.recovery.recipient]),
    auto_backup: input.autoBackup ?? true, credentials: [], unverified: [], drafts: [], accepting: [], pending_bundles: [], applying: null, live_pending: [], keys_still_needed: [], receipts: [],
  };
  const meta = { version_id: newId('cu'), filename: null, size: 32, created_at: at, updated_at: at };
  const test = finishDocument(newDocumentText({ id: 'test', type: 'secret_file', remote: null, path: null }), { value: authKeyOf(newId('d')) }, meta);
  for (const identity of [machine.identity, input.recovery.identity]) await sealDocument(test, authKey, recipientsOf(state), identity);
  return { state, machine, authKey, matchKey, keyPath: keyPath.path };
}

function requireNewHome(dirs: CustodyDirs): void {
  const status = storeStatus(dirs);
  if (status === 'present') { readState(dirs); throw custodyError('custody_already_initialized', 'This gbrain home already has a credential store.'); }
  if (status === 'damaged') readState(dirs);
}

export interface InitResult { recovery_id: string; recovery_out: string | null; machine_key: { id: string; path: string }; confirmed: boolean; known_key_files: string[] }

/** Creates both keys and the store. The recovery key goes only to `recoveryOut`. */
export async function initStore(dirs: CustodyDirs, input: { recoveryOut: string; machineKeyPath: string | null; rules: DestinationRules }): Promise<InitResult> {
  const prepare = async () => {
    const out = checkDestination(input.recoveryOut, 'key', input.rules);
    if (out.existing) throw custodyError('custody_destination_exists', 'A file already exists where the recovery key would go.');
    requireOwnerOnly(out.path, 'recovery-out');
    const recovery = await newRecoveryKey();
    return { out, recovery, made: await prepareStore({ recovery, machineKeyPath: input.machineKeyPath, rules: { ...input.rules, keyFiles: [...input.rules.keyFiles, out.path] } }) };
  };
  // A refusal must not leave a new gbrain home behind.
  const early = existsSync(dirs.home) ? null : await prepare();
  return withStoreLock(dirs, async () => {
    requireNewHome(dirs);
    const { out, recovery, made } = early ?? await prepare();
    await withNewKey(dirs, { recovery_key: { id: recovery.id, path: out.path } }, async () => {
      writeKeyFile(out.path, recovery.identity);
      publishNewStore(dirs, { ...made.state, recovery: { ...made.state.recovery, written_to: out.path, known_key_files: [{ path: out.path, recovery_id: recovery.id }] } }, made.machine.identity, { versions: [], current: [] });
    });
    return { recovery_id: recovery.id, recovery_out: out.path, machine_key: { id: made.machine.id, path: made.keyPath }, confirmed: false, known_key_files: [out.path] };
  });
}

/** How the owner gave the recovery key. Only a key typed at the prompt or piped in can confirm a saved copy. */
export interface GivenKey { key: OpenKey; source: 'prompt' | 'pipe' | 'file' | /** The machine key of a store that was moved aside here. It confirms no recovery key. */ 'machine'; path: string | null }

export function recordKeyFile(state: CustodyState, given: GivenKey | null): CustodyState {
  if (!given?.path || state.recovery.known_key_files.some(file => file.path === given.path && file.recovery_id === given.key.id)) return state;
  return { ...state, recovery: { ...state.recovery, known_key_files: [...state.recovery.known_key_files, { path: given.path, recovery_id: given.key.id }] } };
}

/** Rule 14: whether this run proves that the key is saved somewhere other than a file gbrain knows about. */
export function confirmation(state: CustodyState, given: GivenKey): { confirmed: boolean; unconfirmed_reason: string | null } {
  const files = keyFilesPresent(state);
  if (given.source === 'file') return { confirmed: false, unconfirmed_reason: given.path ? 'key_read_from_a_file' : 'key_read_from_an_unknown_file' };
  return files.length > 0 ? { confirmed: false, unconfirmed_reason: 'key_file_still_on_this_machine' } : { confirmed: true, unconfirmed_reason: null };
}

/** Uses a recovery key the owner already has, for a second machine. */
export async function initWithExistingKey(dirs: CustodyDirs, input: { given: GivenKey; machineKeyPath: string | null; rules: DestinationRules }): Promise<InitResult & { unconfirmed_reason: string | null }> {
  const prepare = () => prepareStore({ recovery: input.given.key, machineKeyPath: input.machineKeyPath, rules: input.rules });
  const early = existsSync(dirs.home) ? null : await prepare();
  return withStoreLock(dirs, async () => {
    requireNewHome(dirs);
    const made = early ?? await prepare();
    let state = recordKeyFile(made.state, input.given);
    const result = confirmation(state, input.given);
    state = { ...state, recovery: { ...state.recovery, confirmed_at: result.confirmed ? now() : null } };
    publishNewStore(dirs, state, made.machine.identity, { versions: [], current: [] });
    return { recovery_id: input.given.key.id, recovery_out: null, machine_key: { id: made.machine.id, path: made.keyPath }, ...result, known_key_files: state.recovery.known_key_files.map(file => file.path) };
  });
}

export function requireRecoveryKey(state: CustodyState, key: OpenKey): void {
  if (key.id !== state.recovery.recovery_id || key.recipient !== state.recovery.recipient) {
    throw custodyError('custody_recovery_mismatch', `The given key is ${key.id}, and this machine is set to ${state.recovery.recovery_id}. Either this is the wrong key, or the setting was changed.`, { detail: { given_recovery_id: key.id, expected_recovery_id: state.recovery.recovery_id } });
  }
}

export interface PutInput {
  id: string; type: CredentialType; bytes: Buffer; filename: string | null; mode: number | null; remote: string | null;
  /** The file that programs read it from, as the owner named it. */
  source: string | null;
  /** Where that file may not be. */
  reserved: (state: CustodyState) => ReservedPlaces;
  file: InputFile | null; replace: boolean; acceptLoss: boolean;
  /** The storage that the settings name now. */
  storage: string | null;
  /** Reads a backup of these versions back, because their files are about to go. */
  heldElsewhere: HeldElsewhere;
}
/** The encrypted copy and the file that programs read have to be the same. gbrain changes neither one to match the other. */
function requireSameBytes(described: string, { type, remote, bytes }: PutInput, reserved: ReservedPlaces, replacing: boolean): { path: string; stat: BigIntStats } | null {
  const native = readNative(described, type, remote, reserved);
  if (native.state === 'missing') return null;
  if (native.state === 'invalid') throw invalid('gbrain cannot use that native file.', { reason: native.reason, next: repairNative(native.reason, native.at), detail: { field: 'source' } });
  const same = native.bytes.equals(bytes);
  native.bytes.fill(0);
  if (same) return native;
  throw invalid(replacing ? 'The file that programs read still holds other bytes. Nothing was stored, so the encrypted copy and that file stay the same.' : 'The native file holds other bytes than the value given here.', {
    reason: 'value_differs', next: `${replacing ? 'Put the new value into that file first' : 'Find out which one is right'}. Then store it with --from-file ${shellPath(described)}.`, detail: { field: 'source' },
  });
}

export type HeldElsewhere = (state: CustodyState, records: readonly VersionRecord[]) => Promise<Cover | null>;

/** Everything about one new version except whether its older ones may go: `cover` says that. */
export interface NewVersion {
  id: string; type: CredentialType; bytes: Buffer; /** The credential file so far, or a new one. */ text: string; filename: string | null; mode: number | null;
  facts: ReturnType<typeof checkContent>; existing: IndexEntry | null;
  /** The file it was read from, and every file that is known to hold it. */
  from: { path: string; stat: BigIntStats } | null; /** Whether it stays out of backups, when the owner has just decided that. */ excluded?: boolean; seen: ReadonlyArray<{ path: string | null; stat: BigIntStats | null }>;
}
/** The text of a version as it will be stored. */
export function newVersionText({ text, bytes, mode, filename, existing }: Pick<NewVersion, 'text' | 'bytes' | 'mode' | 'filename' | 'existing'>, at: string): CredentialDocument {
  try { return finishDocument(text, { value: bytes, mode }, { version_id: newId('cu'), filename, size: bytes.length, created_at: existing?.current.created_at ?? at, updated_at: at }); }
  catch (error) {
    if (error instanceof DocumentError) throw invalid('The credential cannot be stored exactly as given.', { reason: error.reason, detail: { field: error.field ?? 'content' } });
    throw error;
  }
}
/** Puts a new version to use. The one before it becomes the older one, and those before that go. */
export async function storeVersion(session: Session, input: NewVersion, kind: string, cover: Cover | null): Promise<{ state: CustodyState; record: VersionRecord }> {
  const { dirs, state } = session, { id, type, bytes, facts, existing, from } = input, at = now();
  const document = newVersionText(input, at);
  const sealed = await sealDocument(document, session.authKey, recipientsOf(state), session.machine.identity);
  const record: VersionRecord = {
    id, version_id: document.meta!.version_id, type, size: bytes.length, created_at: document.meta!.created_at, updated_at: at,
    public_fingerprint: facts?.fingerprint ?? null, ssh_passphrase_protected: facts ? facts.passphrase : null, sealed_sha256: sealed.digest,
    source_stat: from ? sourceStat(from.stat) : null, source_path: from?.path ?? null, described_path: document.descriptor.path,
    role: 'current', contested: false, excluded: input.excluded ?? (!document.descriptor.backup || keptOut(state, id, document.descriptor.path)), origin: localOrigin(at),
  };
  const [matchKey] = await openMatchKeys(state, session.machine.identity);
  const next: CustodyState = {
    ...state,
    credentials: [...state.credentials.filter(entry => entry.id !== id), { id, current: record, previous: existing ? [{ ...existing.current, role: 'previous' as const }] : [] }].sort((a, b) => a.id < b.id ? -1 : 1),
    never_readable: neverReadable(state, matchKey!, input.seen.map(({ path, stat }) => ({ id, path, stat, bytes }))),
  };
  requireRoom(next);
  const files: PlannedFile[] = [
    { target: currentPath(dirs, id), bytes: sealed.bytes, old: existing?.current.sealed_sha256 ?? null, ...(existing ? { keepAs: versionPath(dirs, existing.current.version_id) } : {}) },
    ...(existing?.previous ?? []).map(old => ({ target: versionPath(dirs, old.version_id), bytes: null, old: recordedDigest(old, versionPath(dirs, old.version_id)) })).filter(file => file.old !== null),
  ];
  return { state: applyChange(dirs, kind, next, files, cover), record };
}

export async function putCredential(dirs: CustodyDirs, input: PutInput): Promise<{ entry: EntrySummary; replaced: boolean; notices: Notice[]; recovery_id: string }> {
  requireId(input.id);
  if (input.filename !== null && !isSafeFilename(input.filename)) throw invalid('The file name has to be one plain name of at most 255 bytes, with no slash.', { detail: { field: 'filename' } });
  // A replacement ends every older version, so a backup of those is read back first. No transfer happens under the lock.
  const before = input.replace && !input.acceptLoss ? readState(dirs) : null;
  const going = before?.credentials.find(entry => entry.id === input.id)?.previous ?? [];
  const cover = input.acceptLoss ? ownerAcceptsLoss() : going.length > 0 ? await input.heldElsewhere(before!, going) : null;
  return withStore(dirs, async session => {
    const { state } = session;
    const existing = state.credentials.find(entry => entry.id === input.id) ?? null;
    if (state.unverified.some(record => record.id === input.id)) {
      throw custodyError('custody_exists', 'A restored credential with this name is waiting to be accepted.', { next: `Preview it with gbrain custody accept ${input.id}.`, detail: { id: input.id } });
    }
    if (existing && !input.replace) throw custodyError('custody_exists', 'A credential with this name already exists.', { detail: { id: input.id } });
    if (existing && existing.current.type !== input.type) throw invalid(`This credential is stored as ${existing.current.type}.`, { detail: { field: 'type' } });
    const base = existing ? (await openVersion(session, session.machine.identity, existing.current, currentPath(dirs, input.id))).document : null;
    if (base && input.remote !== null && input.remote !== base.descriptor.remote) throw invalid('This credential is stored for another remote, and a replacement keeps that one.', { next: 'Leave out --remote, or store the new file under another name.', detail: { field: 'remote' } });
    const facts = checkContent(input.type, input.bytes, base ? base.descriptor.remote : input.remote);
    const described = base ? base.descriptor.path : input.source === null ? null : describedPath(input.source);
    if (base && input.source !== null && (described === null || resolveReal(nativePath(describedPath(input.source))) !== resolveReal(nativePath(described)))) throw invalid(described === null ? 'This credential is stored without a native file, and a replacement keeps it that way.' : 'This credential is stored for another file, and a replacement keeps that one.', { next: 'Leave out --source, or store the new value under another name.', detail: { field: 'source' } });
    const native = described === null ? null : requireSameBytes(described, { ...input, remote: base ? base.descriptor.remote : input.remote }, input.reserved(state), existing !== null);
    const lost = existing ? [existing.current, ...existing.previous].filter(old => whyUnprotected(state, old, input.storage) !== null) : [];
    if (lost.length > 0 && !input.acceptLoss) {
      throw custodyError('custody_unprotected_loss', 'The stored version has no proven backup, and a later replacement would delete it.', { detail: { id: input.id, versions: lost.map(old => ({ version_id: old.version_id, reason: whyUnprotected(state, old, input.storage) })) } });
    }
    const unread = (existing?.previous ?? []).filter(old => !isCovered(cover, old.sealed_sha256));
    if (unread.length > 0) throw custodyError('custody_unprotected_loss', 'This would delete an older version, and no backup of it could be read back just now.', { reason: 'stored_backup_missing_or_changed', next: 'Run gbrain custody backup, then try again. Ask the owner before accepting a loss.', detail: { id: input.id, versions: unread.map(old => ({ version_id: old.version_id, reason: 'stored_backup_missing_or_changed' })) } });
    const { state: done, record } = await storeVersion(session, {
      id: input.id, type: input.type, bytes: input.bytes, text: base?.text ?? newDocumentText({ id: input.id, type: input.type, remote: input.remote, path: described }),
      filename: input.filename ?? base?.meta?.filename ?? null, mode: input.mode, facts, existing, from: input.file, seen: [input.file ?? { path: null, stat: null }, ...(native && native.path !== input.file?.path ? [native] : [])],
    }, existing ? 'replace' : 'put', cover);
    return { entry: summaryOf(done, record, input.storage), replaced: existing !== null, notices: await safetyNotices(done, record, input.storage), recovery_id: state.recovery.recovery_id };
  });
}

export function pickVersion(state: CustodyState, id: string, choice: { version: string | null; previous: boolean }): { record: VersionRecord; path: (dirs: CustodyDirs) => string; unverified: boolean } {
  const entry = state.credentials.find(item => item.id === id);
  const waiting = state.unverified.filter(record => record.id === id);
  if (!entry && waiting.length === 0) return entryOf(state, id) as never;
  const older = entry ? entry.previous : waiting.filter(record => record.role === 'previous');
  const all = [...(entry ? [entry.current, ...entry.previous] : []), ...waiting];
  let record: VersionRecord | undefined;
  if (choice.version !== null) record = all.find(item => item.version_id === choice.version);
  else if (!choice.previous) {
    record = entry?.current ?? waiting.find(item => item.role === 'current') ?? waiting[0];
    // Versions that came from several places have no newest one that gbrain can vouch for.
    if (!entry && record!.role !== 'current' && waiting.length > 1) throw invalid('More than one version of it was restored, and gbrain cannot tell which one was in use. Choose one with --version.', { next: `gbrain custody status ${id} lists them with their dates.`, detail: { field: 'version', versions: waiting.map(item => ({ version_id: item.version_id, updated_at: item.updated_at })) } });
  }
  else if (older.length > 1) throw invalid('There is more than one older version. Choose one with --version.', { detail: { field: 'previous', versions: older.map(item => item.version_id) } });
  else record = older[0];
  if (!record) throw custodyError('custody_not_found', choice.version !== null ? 'That credential has no version with that id.' : 'That credential has no older version.', { detail: { id } });
  const found = record;
  return { record: found, unverified: waiting.includes(found), path: dirs => found === entry?.current ? currentPath(dirs, id) : versionPath(dirs, found.version_id) };
}

export interface ReadCredential { record: VersionRecord; value: Buffer; mode: number; unverified: boolean; filename: string | null }

/** Reads exact bytes with the machine key, or with the recovery key when the machine key is lost. */
export async function readCredential(dirs: CustodyDirs, id: string, choice: { version: string | null; previous: boolean }, given: OpenKey | null): Promise<ReadCredential> {
  requireId(id);
  for (let attempt = 0; ; attempt++) {
    const state = readState(dirs);
    const picked = pickVersion(state, id, choice);
    try {
      let session: Pick<Session, 'dirs' | 'state' | 'authKey'>;
      let identity: string;
      if (given) { requireRecoveryKey(state, given); session = { dirs, state, authKey: authKeyOf(given.identity) }; identity = given.identity; }
      else { const open = await openStore(dirs); session = { ...open, state }; identity = open.machine.identity; }
      const { document } = await openVersion(session, identity, picked.record, picked.path(dirs));
      if (!document.value) throw invalid('This credential only points at a sign-in and has no value to write.', { detail: { field: 'name' } });
      return { record: picked.record, value: document.value, mode: document.descriptor.mode ?? 0o600, unverified: picked.unverified, filename: document.meta!.filename };
    } catch (error) {
      if (attempt < 3 && isCustodyError(error, 'custody_entry_damaged') && JSON.stringify(readState(dirs)) !== JSON.stringify(state)) continue;
      throw error;
    }
  }
}

export const previewHash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 32);

export interface RemovePlan { hash: string; versions: Array<{ version_id: string; role: string; protected: boolean; reason: UnprotectedReason | null }>; protected: boolean }

function planRemove(state: CustodyState, id: string, version: string | null, acceptLoss: boolean, storage: string | null): { plan: RemovePlan; records: VersionRecord[]; all: boolean } {
  const entry = state.credentials.find(item => item.id === id) ?? null;
  const waiting = state.unverified.filter(record => record.id === id);
  if (!entry && waiting.length === 0) return entryOf(state, id) as never;
  const covered = [...(entry ? [entry.current, ...entry.previous] : []), ...waiting].filter(record => version === null || record.version_id === version);
  if (covered.length === 0) throw custodyError('custody_not_found', 'That credential has no version with that id.', { detail: { id } });
  if (version !== null && covered[0] === entry?.current && entry.previous.length > 0) {
    throw invalid('That is the version in use. Remove the whole credential, or name an older version.', { detail: { field: 'version' } });
  }
  const versions = covered.map(record => ({ version_id: record.version_id, role: waiting.includes(record) ? 'unverified' : record.role, reason: whyUnprotected(state, record, storage), protected: whyUnprotected(state, record, storage) === null }));
  const hash = previewHash({ remove: id, version, acceptLoss, versions, digests: covered.map(record => record.sealed_sha256) });
  return { plan: { hash, versions, protected: versions.every(item => item.protected) }, records: covered, all: version === null };
}

export const previewRemove = (dirs: CustodyDirs, id: string, version: string | null, acceptLoss: boolean, storage: string | null): RemovePlan => planRemove(readState(dirs), requireId(id), version, acceptLoss, storage).plan;

export async function removeCredential(dirs: CustodyDirs, id: string, version: string | null, options: { acceptLoss: boolean; expect: string; storage: string | null; heldElsewhere: HeldElsewhere }): Promise<string[]> {
  requireId(id);
  const before = readState(dirs);
  const first = planRemove(before, id, version, options.acceptLoss, options.storage);
  if (first.plan.hash !== options.expect) throw custodyError('custody_preview_changed', 'The credential is not what the preview showed.');
  const cover = options.acceptLoss ? ownerAcceptsLoss() : first.plan.protected ? await options.heldElsewhere(before, first.records) : null;
  if (!cover) throw custodyError('custody_unprotected_loss', 'At least one of these versions has no proven backup.', { detail: { id, versions: first.plan.versions } });
  return withStore(dirs, async session => {
    const { plan, records } = planRemove(session.state, id, version, options.acceptLoss, options.storage);
    if (plan.hash !== options.expect) throw custodyError('custody_preview_changed', 'The credential changed since the preview.');
    const gone = new Set(records.map(record => record.version_id));
    const planned = [...storedFiles(dirs, session.state)].filter(file => gone.has(file.record.version_id))
      .map(file => ({ target: file.path, bytes: null, old: recordedDigest(file.record, file.path) })).filter(file => file.old !== null);
    applyChange(dirs, 'remove', {
      ...session.state,
      credentials: session.state.credentials.filter(entry => !gone.has(entry.current.version_id)).map(entry => ({ ...entry, previous: entry.previous.filter(record => !gone.has(record.version_id)) })),
      unverified: session.state.unverified.filter(record => !gone.has(record.version_id)),
      accepting: session.state.accepting.filter(item => !gone.has(item.version_id)),
    }, planned, cover);
    return [...gone];
  });
}

/** Seals every stored file again. A damaged one is named, left as it is, and the key it still needs is recorded. */
async function resealAll(session: Session | { dirs: CustodyDirs; state: CustodyState; authKey: Buffer }, open: string, to: { authKey: Buffer; recipients: readonly [string, string]; prove: string }): Promise<{ digests: Map<string, string>; files: PlannedFile[]; damaged: string[]; values: Buffer[]; cover: Cover }> {
  const values: Buffer[] = [];
  const digests = new Map<string, string>();
  const files: PlannedFile[] = [];
  const damagedIds: string[] = [];
  const again: Array<{ old: string; text: string; bytes: Buffer }> = [];
  for (const { record, path } of storedFiles(session.dirs, session.state)) {
    let document: CredentialDocument;
    try { ({ document } = await openVersion(session, open, record, path)); }
    catch (error) { if (!isCustodyError(error, 'custody_entry_damaged')) throw error; damagedIds.push(record.version_id); continue; }
    if (document.value) values.push(document.value);
    const bytes = await sealEnvelope('credential', Buffer.from(document.text, 'utf8'), to.authKey, to.recipients);
    digests.set(record.version_id, sealedDigest(bytes));
    files.push({ target: path, bytes, old: record.sealed_sha256 });
    again.push({ old: record.sealed_sha256, text: document.text, bytes });
  }
  return { digests, files, damaged: damagedIds, values, cover: await sealedAgain(again, to.authKey, to.prove) };
}

function withDigests(state: CustodyState, digests: ReadonlyMap<string, string>): CustodyState {
  const update = (record: VersionRecord): VersionRecord => ({ ...record, sealed_sha256: digests.get(record.version_id) ?? record.sealed_sha256 });
  return { ...state, credentials: state.credentials.map(entry => ({ ...entry, current: update(entry.current), previous: entry.previous.map(update) })), unverified: state.unverified.map(update) };
}

/** Makes a new machine key and seals every file to it. Works when the old key is gone; needs the recovery key. */
export async function replaceMachineKey(dirs: CustodyDirs, input: { given: GivenKey; machineKeyPath: string | null; rules: DestinationRules }): Promise<{ machine_key: { id: string; path: string }; previous_id: string; resealed: number; damaged: string[] }> {
  return withStoreLock(dirs, async () => {
    const state = finishInterrupted(dirs);
    requireRecoveryKey(state, input.given.key);
    const authKey = authKeyOf(input.given.key.identity);
    if (recoveryCheck(authKey, state.recovery.recipient) !== state.recovery.check) throw custodyError('custody_state_unusable', 'The store\'s recovery setting was changed or is damaged.', { reason: 'check_failed' });
    const machine = await newMachineKey();
    const out = checkDestination(input.machineKeyPath ?? machine.defaultPath, 'machine_key', input.rules);
    if (out.existing) throw custodyError('custody_destination_exists', 'A file already exists where the machine key would go.');
    requireOwnerOnly(out.path, 'machine-key');
    const recipients: [string, string] = [machine.recipient, state.recovery.recipient];
    const resealed = await resealAll({ dirs, state, authKey }, input.given.key.identity, { authKey, recipients, prove: machine.identity });
    const list = await turnMatchKeys(state, input.given.key.identity, recipients, resealed.values);
    const next = recordKeyFile({
      ...withDigests(state, resealed.digests),
      recovery: { ...state.recovery, auth_key_sealed_b64: (await sealRaw(authKey, [machine.recipient])).toString('base64') },
      ...list,
      machine_key: { id: machine.id, recipient: machine.recipient, path: out.path },
      keys_still_needed: resealed.damaged.length || state.drafts.length
        ? [...state.keys_still_needed, { key_id: state.machine_key.id, path: state.machine_key.path, for: [...resealed.damaged, ...state.drafts.map(draft => draft.draft_id)] }] : state.keys_still_needed,
    }, input.given);
    await withNewKey(dirs, { machine_key: next.machine_key }, async () => {
      writeKeyFile(out.path, machine.identity);
      applyChange(dirs, 'machine-key', next, resealed.files, resealed.cover);
    });
    return { machine_key: { id: machine.id, path: out.path }, previous_id: state.machine_key.id, resealed: resealed.files.length, damaged: resealed.damaged };
  });
}

/** Seals everything to a new recovery key. Needs only the machine key, so it also works after the old key was lost. */
export async function rotateRecoveryKey(dirs: CustodyDirs, input: { given: GivenKey | null; recoveryOut: string; rules: DestinationRules }): Promise<{ recovery_id: string; recovery_out: string; previous_recovery_id: string; entries: number; damaged: string[] }> {
  return withStore(dirs, async session => {
    const { state } = session;
    if (input.given) requireRecoveryKey(state, input.given.key);
    const out = checkDestination(input.recoveryOut, 'key', input.rules);
    if (out.existing) throw custodyError('custody_destination_exists', 'A file already exists where the recovery key would go.');
    requireOwnerOnly(out.path, 'recovery-out');
    const recovery = await newRecoveryKey();
    const authKey = authKeyOf(recovery.identity);
    const recipients: [string, string] = [session.machine.recipient, recovery.recipient];
    const resealed = await resealAll(session, session.machine.identity, { authKey, recipients, prove: recovery.identity });
    const list = await turnMatchKeys(state, session.machine.identity, recipients, resealed.values);
    const recorded = recordKeyFile(state, input.given);
    await withNewKey(dirs, { recovery_key: { id: recovery.id, path: out.path } }, async () => { writeKeyFile(out.path, recovery.identity); applyChange(dirs, 'rotate', {
      ...withDigests(state, resealed.digests),
      recovery: {
        ...recorded.recovery, recovery_id: recovery.id, recipient: recovery.recipient, auth_key_sealed_b64: (await sealRaw(authKey, [session.machine.recipient])).toString('base64'),
        check: recoveryCheck(authKey, recovery.recipient), confirmed_at: null, written_to: out.path,
        known_key_files: [...recorded.recovery.known_key_files, { path: out.path, recovery_id: recovery.id }],
      },
      ...list,
      keys_still_needed: resealed.damaged.length ? [...state.keys_still_needed, { key_id: state.recovery.recovery_id, path: null, for: resealed.damaged }] : state.keys_still_needed,
    }, resealed.files, resealed.cover); });
    return { recovery_id: recovery.id, recovery_out: out.path, previous_recovery_id: state.recovery.recovery_id, entries: resealed.files.length, damaged: resealed.damaged };
  });
}

/** Opens every stored file with the recovery key, from the files alone. */
export async function openAllWithRecoveryKey(dirs: CustodyDirs, state: CustodyState, key: OpenKey): Promise<{ opened: number; damaged: string[] }> {
  const session = { dirs, state, authKey: authKeyOf(key.identity) };
  let opened = 0;
  const bad: string[] = [];
  for (const { record, path } of storedFiles(dirs, state)) {
    try { await openVersion(session, key.identity, record, path); opened++; }
    catch (error) { if (!isCustodyError(error, 'custody_entry_damaged')) throw error; bad.push(record.id); }
  }
  return { opened, damaged: [...new Set(bad)] };
}

/** Whether this machine's own key is where it should be, in one word. */
export async function keyFileStatus(state: CustodyState): Promise<string> {
  try { await openMachineKey(state.machine_key); return 'ready'; } catch (error) { if (isCustodyError(error)) return error.reason ?? 'missing'; throw error; }
}
