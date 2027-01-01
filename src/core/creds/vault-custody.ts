/**
 * The key of the encrypted `credentials.json`, kept in the custody store, and the two moves: encrypting the file and
 * writing it back as it was. The file form itself is in vault-seal.ts.
 *
 * The custody code loads an encryption library, so it is imported only when it is needed: for a new or moved key, never
 * for an ordinary read.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { atomicWriteFileSync, validateAtomicStagingPath } from '../atomic-write.ts';
import { gbrainPath } from '../config.ts';
import type { StoreTarget } from '../custody/bundle.ts';
import { CredentialError } from './errors.ts';
import { assertSecretFileUncommitted } from './git-guard.ts';
import { lockKey, newVaultKey, openHere, openWithKey, parseSealedVault, SAVED_KEYS_ID, sealVault, SEALED_VERSION, vaultKeyId, type OpenVault, type SealedVaultFile } from './vault-seal.ts';

export type VaultSeal = Pick<OpenVault, 'key' | 'machine_key' | 'locked_key'>;

const custody = async () => ({ ...await import('../custody/state.ts'), ...await import('../custody/entries.ts'), ...await import('../custody/errors.ts') });
const unavailable = (why: string): CredentialError => new CredentialError('vault_key_unavailable', ` (${why})`);

/** The stored key, or null when the store has none. A restored one that its owner hasn't accepted is refused. */
async function storedKey(vaultPath: string): Promise<{ key: Buffer; seal: VaultSeal } | null> {
  const { custodyDirs, readState, storeStatus, readCredential, isCustodyError } = await custody();
  const dirs = custodyDirs(dirname(vaultPath));
  if (storeStatus(dirs) === 'absent') return null;
  try {
    const { credentials, unverified, machine_key } = readState(dirs);
    if (!credentials.some(entry => entry.id === SAVED_KEYS_ID)) {
      if (unverified.some(record => record.id === SAVED_KEYS_ID)) throw unavailable(`its restored key waits for you; run \`gbrain custody accept ${SAVED_KEYS_ID}\``);
      return null;
    }
    const { value: key } = await readCredential(dirs, SAVED_KEYS_ID, { version: null, previous: false }, null);
    return { key, seal: lockKey(key, machine_key) };
  } catch (error) {
    if (isCustodyError(error)) throw unavailable(`the store of encrypted credentials says ${error.custodyCode}`);
    throw error;
  }
}

/** The key of this file from before a renewal. A renewal that was stopped left the file with it, and so has a copy that was put back. */
async function renewedFrom(vaultPath: string, keyId: string): Promise<Buffer | null> {
  const { custodyDirs, readCredential, readState } = await custody();
  try {
    const dirs = custodyDirs(dirname(vaultPath));
    for (const { version_id: version } of readState(dirs).credentials.find(entry => entry.id === SAVED_KEYS_ID)?.previous ?? []) {
      const value = await readCredential(dirs, SAVED_KEYS_ID, { version, previous: false }, null).then(read => read.value, () => null); // silent-read-ok: a damaged one is not the key
      if (value && vaultKeyId(value) === keyId) return value;
    }
  } catch { /* silent-read-ok: the caller refuses by name */ }
  return null;
}

/** Opens the encrypted file. `moved` says that the machine key changed, so the file should be written again. */
export async function openSealed(vaultPath: string, file: SealedVaultFile): Promise<OpenVault & { moved: boolean }> {
  const here = openHere(file);
  if (here) return { ...here, moved: false };
  const stored = await storedKey(vaultPath);
  if (!stored) throw unavailable('this computer has no key that opens it');
  const key = vaultKeyId(stored.key) === file.key_id ? stored.key : await renewedFrom(vaultPath, file.key_id) ?? stored.key;
  return { ...lockKey(key, stored.seal.machine_key), text: openWithKey(file, key), moved: true };
}

/**
 * For a save into an encrypted file: the machine key to lock it with. The store can have a new machine key, or be a new
 * one that was started over, while this file couldn't be changed. Then the file's key is stored there too and locked with
 * the machine key in use now. A file with an earlier key, after a stopped renewal or put back from a copy, gets the
 * current one, because an old copy of the disk can open the earlier one. A problem in the store doesn't stop the save; doctor names it.
 */
export async function sealInUse(vaultPath: string, seal: VaultSeal, assertHeld: () => void): Promise<VaultSeal> {
  try {
    const { custodyDirs, readState } = await custody();
    const { credentials, machine_key } = readState(custodyDirs(dirname(vaultPath)));
    const entry = credentials.find(item => item.id === SAVED_KEYS_ID);
    if (entry?.previous.length === 0 && machine_key.id === seal.machine_key.id && machine_key.path === seal.machine_key.path) return seal;
    const now = await ensureStoredKey(vaultPath, seal.key, assertHeld);
    return now.key.equals(seal.key) || await renewedFrom(vaultPath, vaultKeyId(seal.key)) ? now : seal;
  } catch { return seal; } // silent-read-ok: savedKeysProblem says so
}

/** Whether the owner has set up encrypted credentials and proved that the recovery key is saved. */
async function recoveryConfirmed(vaultPath: string): Promise<boolean> {
  if (!existsSync(join(dirname(vaultPath), 'custody', 'state.json'))) return false;
  const { custodyDirs, readState, isCustodyError } = await custody();
  try { return readState(custodyDirs(dirname(vaultPath))).recovery.confirmed_at !== null; } catch (error) {
    if (isCustodyError(error)) throw unavailable(`the store of encrypted credentials says ${error.custodyCode}`);
    throw error;
  }
}

/** The stored key, made first when there is none, and read back from the store before anything depends on it. */
async function ensureStoredKey(vaultPath: string, key: Buffer, assertHeld: () => void): Promise<VaultSeal> {
  return (await storedKey(vaultPath))?.seal ?? storeKey(vaultPath, key, false, assertHeld);
}

/** `replace` keeps every key before it, because older copies of the file need them. */
async function storeKey(vaultPath: string, key: Buffer, replace: boolean, assertHeld: () => void): Promise<VaultSeal> {
  const { custodyDirs, putCredential, isCustodyError } = await custody();
  assertHeld();
  atomicWriteFileSync(unbackedMark(vaultPath), '', { mode: 0o600 });
  try {
    await putCredential(custodyDirs(dirname(vaultPath)), {
      id: SAVED_KEYS_ID, type: 'secret_file', bytes: key, filename: null, mode: null, remote: null, file: null, replace, keepOlder: true, acceptLoss: false, storage: null, heldElsewhere: async () => null,
    });
  } catch (error) {
    if (isCustodyError(error)) throw unavailable(`the store of encrypted credentials says ${error.custodyCode}`);
    throw error;
  }
  const after = await storedKey(vaultPath);
  if (!after || !after.key.equals(key)) throw unavailable('its key could not be read back after it was stored');
  return after.seal;
}

function readFile(path: string): string {
  try { return readFileSync(path, 'utf-8'); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw error;
  }
}
/** Kept beside the vault while its owner wants it readable, so nothing encrypts it again on its own. */
const readableMark = (vaultPath: string): string => `${vaultPath}.readable`;
/** Kept beside the vault from before a new key is stored until a backup holds it, so a stop in between is made up for later. */
const unbackedMark = (vaultPath: string): string => `${vaultPath}.unbacked`;

/** Another file can have this name: a client of a remote brain keeps its sign-in in one. Only a vault is encrypted. */
function isVault(raw: string): boolean {
  try {
    const value = JSON.parse(raw) as { version?: unknown; clients?: unknown; credentials?: unknown } | null;
    return [1, 2, 3].includes(value?.version as number) && Array.isArray(value!.clients) && typeof value!.credentials === 'object' && value!.credentials !== null && !isRemoteSignIn(raw);
  } catch { return false; } // silent-read-ok: the caller leaves the file alone
}
export function isRemoteSignIn(raw: string): boolean {
  try { return typeof (JSON.parse(raw) as { mcp_url?: unknown } | null)?.mcp_url === 'string'; } catch { return false; } // silent-read-ok: a damaged file is refused by its reader
}

/** Whether removing the stored key could lose the file. Not when the key is for another file, or the right one could never be restored. */
export async function mayNeedStoredKey(vaultPath: string): Promise<boolean> {
  if (!mayBeEncrypted(vaultPath)) return false;
  try {
    const { custodyDirs, readState } = await custody();
    const file = parseSealedVault(readFile(vaultPath));
    const stored = file && await storedKey(vaultPath);
    return !stored || vaultKeyId(stored.key) === file.key_id || await renewedFrom(vaultPath, file.key_id) !== null || readState(custodyDirs(dirname(vaultPath))).unverified.some(record => record.id === SAVED_KEYS_ID);
  } catch { return true; } // silent-read-ok: can't tell, so it may
}

/** Whether the file is encrypted, or too damaged to tell. */
function mayBeEncrypted(vaultPath: string): boolean {
  const raw = readFile(vaultPath);
  if (raw.trim() === '') return false;
  try { return (JSON.parse(raw) as { version?: unknown } | null)?.version === SEALED_VERSION; } catch { return true; } // silent-read-ok: can't tell, so it may
}

/** For a save into a file that isn't encrypted: how to encrypt it, or null to write it as it is. An existing file is never made unusable by a problem in the store; doctor names it instead. */
export async function sealForSave(vaultPath: string, existing: boolean, assertHeld: () => void): Promise<VaultSeal | null> {
  try {
    if (existsSync(readableMark(vaultPath)) || !await recoveryConfirmed(vaultPath)) return null;
    return await ensureStoredKey(vaultPath, newVaultKey(), assertHeld);
  } catch (error) {
    if (existing) return null;
    throw error;
  }
}

/** `exported`: only into storage on this computer, which goes when the computer does. */
export type KeyBackup = 'held' | 'uploaded' | 'exported' | 'failed' | 'no_storage';
/**
 * Makes sure that a backup holds the key of the saved keys: without one, the recovery key alone doesn't bring them back.
 * Null when nothing is outstanding. It never throws, because the change before it has succeeded; until it's done, every
 * later change tries again and gbrain custody doctor names the key.
 */
export async function backUpStoredKey(vaultPath: string, target?: () => Promise<StoreTarget | null>): Promise<KeyBackup | null> {
  if (!existsSync(unbackedMark(vaultPath))) return null;
  const done = (result: KeyBackup): KeyBackup => { rmSync(unbackedMark(vaultPath), { force: true }); return result; };
  try {
    const { custodyDirs, readState } = await custody();
    const dirs = custodyDirs(dirname(vaultPath)), state = readState(dirs);
    if (!state.credentials.some(entry => entry.id === SAVED_KEYS_ID)) return null;
    const covers = (now: typeof state, receipt: (typeof state)['receipts'][number]) => {
      const version = now.credentials.find(entry => entry.id === SAVED_KEYS_ID)?.current.version_id;
      return version !== undefined && receipt.recovery_id === now.recovery.recovery_id && version in receipt.versions;
    };
    const held = (kind: 'uploaded' | 'exported') => state.receipts.some(receipt => receipt.state === kind && covers(state, receipt));
    if (held('uploaded')) return done('held');
    // The settings are the ones of this process's own gbrain folder. The storage in them isn't for another folder's keys.
    const own = target !== undefined || realpathSync(dirname(vaultPath)) === realpathSync(gbrainPath());
    const to = state.auto_backup && own ? await (target ?? (await import('../custody/places.ts')).configuredTarget)() : null;
    if (!to) return held('exported') ? done('held') : 'no_storage';
    // A backup can succeed and still lack a version it couldn't read, or go where the storage doesn't list it.
    const made = await (await import('../custody/bundle.ts')).backupStore(dirs, { target: to }, 0), after = readState(dirs);
    return made.discoverable && after.receipts.some(receipt => receipt.bundle_id === made.bundle_id && covers(after, receipt)) ? done(made.state) : 'failed';
  } catch { return 'failed'; } // silent-read-ok: the caller says so
}

export type EncryptResult = 'encrypted' | 'already_encrypted' | 'nothing_saved' | 'left_unencrypted';
/** `asked`: the owner ran the command. `first`: after setup, unless the owner wants the file readable. `repair`: only the keys of an encrypted file. `renew`: that, and then a new key for the file. `renew_stored`: only the new key, for a file that doesn't open; an intact copy of it still opens later. */
export type EncryptWhen = 'asked' | 'first' | 'repair' | 'renew' | 'renew_stored';

/**
 * Encrypts the file, or repairs the keys of one that is encrypted already. Call only under the vault lock. The old file
 * stays until its encrypted copy was written beside it, read back and compared, and one rename puts that in its place.
 */
export async function encryptVaultFile(vaultPath: string, when: EncryptWhen, assertHeld: () => void): Promise<EncryptResult> {
  if (when === 'renew_stored') {
    const opens = await (async () => { const sealed = parseSealedVault(readFile(vaultPath)); return sealed !== null && await openSealed(vaultPath, sealed) !== null; })().catch(() => false); // silent-read-ok: one that doesn't open is what this is for
    if (opens) throw unavailable('the file opens, so its own key has to be renewed with it');
    if (!await storedKey(vaultPath)) throw unavailable('its key is not in the store of encrypted credentials');
    await storeKey(vaultPath, newVaultKey(), true, assertHeld);
    return 'left_unencrypted';
  }
  const raw = readFile(vaultPath), blank = raw.trim() === '';
  const file = parseSealedVault(raw);
  if (file) {
    const open = await openSealed(vaultPath, file);
    const seal = await ensureStoredKey(vaultPath, open.key, assertHeld);
    const stopped = vaultKeyId(seal.key) !== file.key_id;
    if (stopped && !await renewedFrom(vaultPath, file.key_id)) throw unavailable('the store of encrypted credentials holds the key of another file');
    if (stopped || open.moved || seal.machine_key.id !== file.machine_key.id || seal.machine_key.path !== file.machine_key.path) replaceFile(vaultPath, sealVault(open.text, seal), assertHeld);
    if (when === 'renew') replaceFile(vaultPath, sealVault(open.text, await storeKey(vaultPath, newVaultKey(), true, assertHeld)), assertHeld);
    assertHeld();
    removeStoppedWrites(vaultPath);
    if (when === 'asked') rmSync(readableMark(vaultPath), { force: true }); // left by a decrypt that was stopped
    return 'already_encrypted';
  }
  if (when === 'renew') {
    if (mayBeEncrypted(vaultPath)) throw new CredentialError('creds_internal', ' (credentials.json is damaged)');
    // A file that is encrypted later would otherwise get the stored key again.
    if (await storedKey(vaultPath)) await storeKey(vaultPath, newVaultKey(), true, assertHeld);
    return 'left_unencrypted';
  }
  if (when === 'repair' || when === 'first' && existsSync(readableMark(vaultPath))) return 'left_unencrypted';
  if (!blank && !isVault(raw)) {
    if (when === 'first') return 'left_unencrypted';
    throw new CredentialError('creds_internal', ' (this file isn\'t a credential vault, so it was left as it is)');
  }
  if (!await recoveryConfirmed(vaultPath)) throw new CredentialError('vault_recovery_unconfirmed');
  assertHeld();
  rmSync(readableMark(vaultPath), { force: true });
  if (blank) return 'nothing_saved';
  const seal = await ensureStoredKey(vaultPath, newVaultKey(), assertHeld);
  replaceFile(vaultPath, sealVault(raw, seal), assertHeld);
  if (!await storedKey(vaultPath)) {
    replaceFile(vaultPath, raw, assertHeld);
    throw unavailable('its key was removed at the same moment, so the file was left readable');
  }
  assertHeld();
  removeStoppedWrites(vaultPath);
  return 'encrypted';
}

/** Whether the saved keys are encrypted, or will be from the first save on. */
export async function savedKeysEncrypted(vaultPath: string): Promise<boolean> {
  if (mayBeEncrypted(vaultPath)) return true;
  return readFile(vaultPath).trim() === '' && !existsSync(readableMark(vaultPath)) && await recoveryConfirmed(vaultPath).catch(() => false); // silent-read-ok: a damaged store encrypts nothing
}

/** What an owner should fix about the file: still readable although everything is set up, closed to the machine key in use, or not covered by the store. */
export async function savedKeysProblem(vaultPath: string): Promise<{ code: string; message: string } | null> {
  const raw = readFile(vaultPath);
  if (mayBeEncrypted(vaultPath)) {
    let open: OpenVault | null = null;
    try { const file = parseSealedVault(raw); open = file && openHere(file); } catch { /* silent-read-ok: a damaged one is reported as closed */ }
    if (open) {
      const stored = await storedKey(vaultPath).catch(() => null); // silent-read-ok: one that can't be read brings nothing back
      if (!stored?.key.equals(open.key)) return { code: 'custody_saved_keys_not_stored', message: 'The key that opens the saved keys in credentials.json is not in the store of encrypted credentials, so a backup and the recovery key do not bring them back. Run gbrain creds encrypt. It repairs that, or says what is missing.' };
      if (stored.seal.machine_key.id !== open.machine_key.id) return { code: 'custody_saved_keys_old_machine_key', message: 'The saved keys in credentials.json still open with a machine key that is no longer in use. Run gbrain creds encrypt.' };
      return null;
    }
    return { code: 'custody_saved_keys_locked', message: 'The saved keys in credentials.json do not open with the machine key in use. Run gbrain creds encrypt. It repairs that, or says what is missing.' };
  }
  if (!isVault(raw) || existsSync(readableMark(vaultPath)) || !await recoveryConfirmed(vaultPath).catch(() => false)) return null; // a damaged store has its own finding
  return { code: 'custody_saved_keys_unencrypted', message: 'The saved keys in credentials.json are not encrypted yet. Run gbrain creds encrypt.' };
}

/** Writes the file back exactly as it was before encryption. The key stays in the store, because older backups need it. */
export async function decryptVaultFile(vaultPath: string, assertHeld: () => void): Promise<'decrypted' | 'not_encrypted'> {
  const file = parseSealedVault(readFile(vaultPath));
  if (!file) return 'not_encrypted';
  const { text } = await openSealed(vaultPath, file);
  assertSecretFileUncommitted(vaultPath);
  assertHeld();
  removeStoppedWrites(vaultPath);
  atomicWriteFileSync(readableMark(vaultPath), JSON.stringify({ since: new Date().toISOString(), until: 'gbrain creds encrypt' }) + '\n', { mode: 0o600, afterStagingFlush: assertHeld });
  try { replaceFile(vaultPath, text, assertHeld); } catch (error) {
    if (mayBeEncrypted(vaultPath)) rmSync(readableMark(vaultPath), { force: true });
    throw error;
  }
  return 'decrypted';
}

/** Replaces the file in one step, after its copy on disk was read back and compared, and only while this change still holds the vault lock. */
export function replaceFile(path: string, next: string, assertHeld: () => void): void {
  // Named after the file and not after its path, so that a rest of a killed write is still known after the folder moved.
  atomicWriteFileSync(path, next, { mode: 0o600, stagingPath: `${path}.tmp.${randomUUID()}`, verify: onDisk => {
    if (onDisk !== next) throw new CredentialError('creds_internal', ' (the new file did not read back as it was written, so the old one stays)');
    assertHeld();
  } });
}

/**
 * Deletes what a killed write left beside the vault, because it can hold every key in readable form. Call only under the
 * vault lock: then no write is under way, and each of these files is a dead one's.
 */
export function removeStoppedWrites(vaultPath: string): void {
  const folder = dirname(vaultPath);
  for (const name of readdirSync(folder)) {
    if (!/\.tmp\.[0-9a-f-]{36}$/.test(name)) continue;
    const path = join(folder, name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    let ours = name.startsWith(`${basename(vaultPath)}.tmp.`);
    // Older versions named it after the whole path, which no longer fits once the folder moved. Then the start of a vault tells, also in a part of one.
    if (!ours) try { validateAtomicStagingPath(vaultPath, path); ours = true; } catch { ours = /^\{\s*"version": [123],\s*"(?:clients|credentials|grant_generations)": [[{]/.test(readFile(path)); } // silent-read-ok: another file's rest stays
    if (ours) rmSync(path, { force: true });
  }
}
