/**
 * The key of the encrypted `credentials.json`, kept in the custody store, and the two moves: encrypting the file and
 * writing it back as it was. The file form itself is in vault-seal.ts.
 *
 * The custody code loads an encryption library, so it is imported only when it is needed: for a new or moved key, never
 * for an ordinary read.
 */
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { atomicWriteFileSync } from '../atomic-write.ts';
import { CredentialError } from './errors.ts';
import { parseVaultFile } from './vault.ts';
import { lockKey, newVaultKey, openHere, openWithKey, parseSealedVault, SAVED_KEYS_ID, sealVault, vaultKeyId, type OpenVault, type SealedVaultFile } from './vault-seal.ts';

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

/** Opens the encrypted file. `moved` says that the machine key changed, so the file should be written again. */
export async function openSealed(vaultPath: string, file: SealedVaultFile): Promise<OpenVault & { moved: boolean }> {
  const here = openHere(file);
  if (here) return { ...here, moved: false };
  const stored = await storedKey(vaultPath);
  if (!stored) throw unavailable('this computer has no key that opens it');
  return { ...stored.seal, text: openWithKey(file, stored.key), moved: true };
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
async function ensureStoredKey(vaultPath: string, key: Buffer): Promise<VaultSeal> {
  const before = await storedKey(vaultPath);
  if (before) return before.seal;
  const { custodyDirs, putCredential, isCustodyError } = await custody();
  try {
    await putCredential(custodyDirs(dirname(vaultPath)), {
      id: SAVED_KEYS_ID, type: 'secret_file', bytes: key, filename: null, mode: null, remote: null, file: null, replace: false, acceptLoss: false, storage: null, heldElsewhere: async () => null,
    });
  } catch (error) {
    if (isCustodyError(error)) throw unavailable(`the store of encrypted credentials says ${error.custodyCode}`);
    throw error;
  }
  const after = await storedKey(vaultPath);
  if (!after || !after.key.equals(key)) throw unavailable('its key could not be read back after it was stored');
  return after.seal;
}

/** For the first save into a file that doesn't exist yet: encrypted from the start when the owner is ready for that. */
export async function sealForNewFile(vaultPath: string): Promise<VaultSeal | null> {
  return await recoveryConfirmed(vaultPath) ? ensureStoredKey(vaultPath, newVaultKey()) : null;
}

export type EncryptResult = 'encrypted' | 'already_encrypted' | 'nothing_saved' | 'left_unencrypted';
/** `asked`: the owner ran the command. `first`: after setup, and never again once the owner went back. `repair`: only the keys of an encrypted file. */
export type EncryptWhen = 'asked' | 'first' | 'repair';

/**
 * Encrypts the file, or repairs the keys of one that is encrypted already. Call only under the vault lock. The old file
 * stays until its encrypted copy was written beside it, opened again and compared, and one rename puts that in its place.
 */
export async function encryptVaultFile(vaultPath: string, when: EncryptWhen): Promise<EncryptResult> {
  const raw = existsSync(vaultPath) ? readFileSync(vaultPath, 'utf-8') : '';
  const file = parseSealedVault(raw);
  if (!file && (when === 'repair' || when === 'first' && await storedKey(vaultPath))) return 'left_unencrypted';
  if (!file && raw.trim() !== '' && !isVault(raw)) {
    if (when === 'first') return 'left_unencrypted';
    throw new CredentialError('creds_internal', ' (this file isn\'t a credential vault, so it was left as it is)');
  }
  if (!file && !await recoveryConfirmed(vaultPath)) throw new CredentialError('vault_recovery_unconfirmed');
  if (raw.trim() === '') return 'nothing_saved';
  if (file) {
    const open = await openSealed(vaultPath, file);
    const seal = await ensureStoredKey(vaultPath, open.key);
    if (vaultKeyId(seal.key) !== file.key_id) throw unavailable('the store of encrypted credentials holds the key of another file');
    if (open.moved || seal.machine_key.id !== file.machine_key.id || seal.machine_key.path !== file.machine_key.path) replaceFile(vaultPath, sealVault(open.text, seal), raw);
    return 'already_encrypted';
  }
  replaceFile(vaultPath, sealVault(raw, await ensureStoredKey(vaultPath, newVaultKey())), raw);
  return 'encrypted';
}

/** Another file can have this name: a client of a remote brain keeps its sign-in in one. Only a vault is encrypted. */
function isVault(raw: string): boolean {
  try { parseVaultFile(raw); return true; } catch { return false; } // silent-read-ok: the caller leaves the file alone
}

/** Whether saved keys are still unencrypted although everything for it is set up and the owner never went back. */
export async function waitsForEncryption(vaultPath: string): Promise<boolean> {
  const raw = existsSync(vaultPath) ? readFileSync(vaultPath, 'utf-8') : '';
  return raw.trim() !== '' && !parseSealedVault(raw) && isVault(raw) && await recoveryConfirmed(vaultPath) && !await storedKey(vaultPath);
}

/** Writes the file back exactly as it was before encryption. The key stays in the store, because older backups need it. */
export async function decryptVaultFile(vaultPath: string): Promise<'decrypted' | 'not_encrypted'> {
  const raw = existsSync(vaultPath) ? readFileSync(vaultPath, 'utf-8') : '';
  const file = parseSealedVault(raw);
  if (!file) return 'not_encrypted';
  replaceFile(vaultPath, (await openSealed(vaultPath, file)).text, raw);
  return 'decrypted';
}

/** Replaces the file in one step, and puts the old bytes back if the disk doesn't return the new ones. */
function replaceFile(path: string, next: string, old: string): void {
  atomicWriteFileSync(path, next, { mode: 0o600 });
  if (readFileSync(path, 'utf-8') === next) return;
  atomicWriteFileSync(path, old, { mode: 0o600 });
  throw new CredentialError('creds_internal', ' (the file did not read back as it was written, so the old one is in place again)');
}
