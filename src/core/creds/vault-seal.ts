/**
 * The encrypted form of `credentials.json` (version 4). An older gbrain refuses that version and leaves the file alone.
 *
 * The file has a key of its own. That key is kept twice: as the credential `saved-keys` in the custody store, where the
 * recovery key opens it and every change of the machine or recovery key seals it again, and inside this file, locked
 * with this computer's machine key. The second copy lets the file be read at once and without a promise, which the check
 * of the provider keys needs on every call (ai/saved-provider-keys.ts).
 *
 * The machine key is outside the gbrain folder, so a copy or a backup of that folder doesn't open the file. A program
 * that runs as the same user can read both.
 */
import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { readPrivateKeyFile } from '../custody/key-file.ts';
import { CredentialError } from './errors.ts';

export const SAVED_KEYS_ID = 'saved-keys';
export const SEALED_VERSION = 4;
const KEY_BYTES = 32, NONCE_BYTES = 12, TAG_BYTES = 16;

export interface MachineKeyRef { id: string; path: string }
export interface SealedVaultFile {
  version: typeof SEALED_VERSION;
  /** Names the file's key, so another one is refused before anything is written with it. */
  key_id: string;
  machine_key: MachineKeyRef;
  /** The file's key, locked with the machine key. Empty in a backup: then only the stored key opens the file. */
  locked_key: string;
  /** The whole file as an unencrypted vault would be written. */
  body: string;
}

export const newVaultKey = (): Buffer => randomBytes(KEY_BYTES);
export const vaultKeyId = (key: Uint8Array): string => `vk_${createHash('sha256').update('gbrain-saved-keys/id\n').update(key).digest('hex').slice(0, 16)}`;

/** nonce, tag and ciphertext as one base64 string. `about` is proved with it, so one part can't stand in for another. */
function lock(key: Uint8Array, plain: Uint8Array, about: string): string {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce, { authTagLength: TAG_BYTES }).setAAD(Buffer.from(about, 'utf8'));
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), data]).toString('base64');
}
function unlock(key: Uint8Array, sealed: string, about: string): Buffer | null {
  const bytes = Buffer.from(sealed, 'base64');
  if (bytes.length < NONCE_BYTES + TAG_BYTES) return null;
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, NONCE_BYTES), { authTagLength: TAG_BYTES }).setAAD(Buffer.from(about, 'utf8'));
  decipher.setAuthTag(bytes.subarray(NONCE_BYTES, NONCE_BYTES + TAG_BYTES));
  try { return Buffer.concat([decipher.update(bytes.subarray(NONCE_BYTES + TAG_BYTES)), decipher.final()]); } catch { return null; } // silent-read-ok: null is a wrong key or changed bytes, and every caller refuses by name
}
const aboutKey = (keyId: string, machineKeyId: string): string => `gbrain-saved-keys/key\n${keyId}\n${machineKeyId}`;
const aboutBody = (keyId: string): string => `gbrain-saved-keys/body\n${keyId}`;

/** Null for a file that isn't encrypted. Throws, without repeating any of it, for one that says it is and isn't whole. */
export function parseSealedVault(raw: string): SealedVaultFile | null {
  let value: Partial<SealedVaultFile> | null;
  try { value = JSON.parse(raw) as Partial<SealedVaultFile> | null; } catch { return null; } // silent-read-ok: the reader of the unencrypted form refuses it by name
  if (!value || typeof value !== 'object' || value.version !== SEALED_VERSION) return null;
  if (value.key_id === undefined && value.locked_key === undefined && value.body === undefined) return null; // not one of ours, and the reader of the unencrypted form refuses the version
  const text = (item: unknown): item is string => typeof item === 'string' && item !== '';
  if (!text(value.key_id) || !text(value.body) || [value.locked_key, value.machine_key?.id, value.machine_key?.path].some(item => typeof item !== 'string')) throw damaged();
  return value as SealedVaultFile;
}

/**
 * The encrypted file without the copy of its key that this computer's machine key opens. A restored one therefore stays
 * closed until its owner accepts the restored key, also on the computer it came from. `checked` is false when the key isn't here to open it. Throws for a damaged one.
 */
export function sealedForBackup(raw: string): { text: string; checked: boolean } | null {
  const file = parseSealedVault(raw);
  if (!file) return null;
  const checked = openHere(file) !== null; // refuses a changed body when the key is here
  return { text: JSON.stringify({ ...file, machine_key: { id: '', path: '' }, locked_key: '' }, null, 2) + '\n', checked };
}

const damaged = (): CredentialError => new CredentialError('vault_key_unavailable', ' (the encrypted file is damaged)');

/** The key that locks the file's key on this computer, or null when the machine key can't be read. */
function machineLock(ref: MachineKeyRef): Buffer | null {
  if (ref.path === '') return null;
  const read = readPrivateKeyFile(ref.path);
  if (!Buffer.isBuffer(read)) return null;
  const identity = read.toString('latin1').trim().toUpperCase();
  return identity ? Buffer.from(hkdfSync('sha256', Buffer.from(identity, 'latin1'), Buffer.alloc(0), 'gbrain-saved-keys/machine', KEY_BYTES)) : null;
}

export interface OpenVault { key: Buffer; machine_key: MachineKeyRef; locked_key: string; text: string }

/** Opens the file with a key that is already known. */
export function openWithKey(file: SealedVaultFile, key: Buffer): string {
  if (key.length !== KEY_BYTES || vaultKeyId(key) !== file.key_id) throw new CredentialError('vault_key_unavailable', ' (the stored key is for another file; remove it with `gbrain custody remove saved-keys` and restore the backup that belongs to this one)');
  const body = unlock(key, file.body, aboutBody(file.key_id));
  if (!body) throw damaged();
  return body.toString('utf8');
}

/** Opens the file with this computer's machine key, or answers null when that key isn't there or isn't the right one. */
export function openHere(file: SealedVaultFile): OpenVault | null {
  const machine = machineLock(file.machine_key);
  const key = machine && unlock(machine, file.locked_key, aboutKey(file.key_id, file.machine_key.id));
  return key ? { key, machine_key: file.machine_key, locked_key: file.locked_key, text: openWithKey(file, key) } : null;
}

/** Locks the file's key with the machine key in use now. */
export function lockKey(key: Buffer, ref: MachineKeyRef): Pick<OpenVault, 'key' | 'machine_key' | 'locked_key'> {
  const machine = machineLock(ref);
  if (!machine) throw new CredentialError('vault_key_unavailable', ' (this computer\'s machine key can\'t be read)');
  return { key, machine_key: { id: ref.id, path: ref.path }, locked_key: lock(machine, key, aboutKey(vaultKeyId(key), ref.id)) };
}

/** The encrypted file for `text`, opened again and compared before anyone writes it. */
export function sealVault(text: string, seal: Pick<OpenVault, 'key' | 'machine_key' | 'locked_key'>): string {
  const key_id = vaultKeyId(seal.key);
  const file: SealedVaultFile = { version: SEALED_VERSION, key_id, machine_key: seal.machine_key, locked_key: seal.locked_key, body: lock(seal.key, Buffer.from(text, 'utf8'), aboutBody(key_id)) };
  const out = JSON.stringify(file, null, 2) + '\n';
  if (openWithKey(parseSealedVault(out)!, seal.key) !== text) throw new CredentialError('creds_internal', ' (the encrypted copy did not open to the same content)');
  return out;
}
