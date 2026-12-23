/**
 * The two private keys. Each is one line in one private file, and never gets another name than its own: the machine key
 * outside every gbrain folder, the recovery key wherever the owner says. Nothing here prints or logs a key.
 */
import { closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';
import { flushDirectory } from '../fs-durable.ts';
import { reachedStep } from './change.ts';
import { isIdentity, machineKeyIdOf, newIdentity, recipientOf, recoveryIdOf } from './envelope.ts';
import { custodyError, invalid } from './errors.ts';
import { holdFile, holdFolder, newFile } from './made.ts';
import { assertOwnerOnly } from './owner-only.ts';
import { writeUnnamed } from './unnamed.ts';

export interface OpenKey { identity: string; recipient: string; id: string }

const MAX_KEY_FILE_BYTES = 4096;
const octal = (mode: number): string => (mode & 0o777).toString(8).padStart(4, '0');

export function machineKeyFolder(): string {
  const config = process.env.XDG_CONFIG_HOME;
  return join(config && isAbsolute(config) ? config : join(homedir(), '.config'), 'gbrain-machine-key');
}

export type KeyFileProblem =
  | { problem: 'missing' } | { problem: 'not_regular' } | { problem: 'other_owner' } | { problem: 'unsafe_permissions'; mode: string };

/** Reads a key file only when it is a regular private file of this user. The checks and the read share one descriptor. */
export function readPrivateKeyFile(path: string): Buffer | KeyFileProblem {
  let fd: number;
  try {
    if (lstatSync(path).isSymbolicLink()) return { problem: 'not_regular' };
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { problem: 'missing' };
    if (code === 'ELOOP') return { problem: 'not_regular' };
    if (code === 'EACCES') return { problem: 'other_owner' };
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_KEY_FILE_BYTES) return { problem: 'not_regular' };
    if (process.getuid && stat.uid !== process.getuid()) return { problem: 'other_owner' };
    if (process.platform !== 'win32' && (stat.mode & 0o077) !== 0) return { problem: 'unsafe_permissions', mode: octal(stat.mode) };
    return readFileSync(fd);
  } finally { closeSync(fd); }
}

/** Trims only the whitespace around the key and ignores letter case, because it may be typed from paper. One wrong character fails its own checksum. */
async function parseKey(bytes: Buffer): Promise<{ identity: string; recipient: string } | null> {
  const identity = bytes.toString('latin1').trim().toUpperCase();
  if (!isIdentity(identity)) return null;
  try { return { identity, recipient: await recipientOf(identity) }; } catch { return null; }
}

export async function parseRecoveryKey(bytes: Buffer): Promise<OpenKey> {
  const parsed = bytes.length <= MAX_KEY_FILE_BYTES ? await parseKey(bytes) : null;
  if (!parsed) throw invalid('That is not a complete gbrain recovery key.', { next: 'Give the one saved line that starts with AGE-SECRET-KEY-PQ-1, exactly as it was saved.', detail: { field: 'recovery_key' } });
  return { ...parsed, id: recoveryIdOf(parsed.recipient) };
}

/** Which of these files hold this very key now. Permissions don't matter here: a key that others can read is still the key. */
export async function filesHolding(paths: readonly string[], recoveryId: string): Promise<{ held: string[]; other: string[] }> {
  const held: string[] = [], other: string[] = [];
  for (const path of paths) {
    let parsed: { recipient: string } | null = null;
    try {
      const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try { const stat = fstatSync(fd); if (stat.isFile() && stat.size <= MAX_KEY_FILE_BYTES) parsed = await parseKey(readFileSync(fd)); } finally { closeSync(fd); }
    } catch { /* silent-read-ok: a file that can't be read is named as one that gbrain can't vouch for */ }
    (parsed && recoveryIdOf(parsed.recipient) === recoveryId ? held : other).push(path);
  }
  return { held, other };
}

export async function readRecoveryKeyFile(path: string): Promise<OpenKey> {
  const read = readPrivateKeyFile(path);
  if (Buffer.isBuffer(read)) return parseRecoveryKey(read);
  const next = read.problem === 'unsafe_permissions' ? `Run chmod 600 on the key file (its mode is ${read.mode}, and it has to be 0600).` : 'Give a regular private file that this user owns, or pipe the key with --recovery-key-stdin.';
  throw invalid(read.problem === 'missing' ? 'There is no file at the path given with --recovery-key-file.' : read.problem === 'unsafe_permissions' ? 'Other users can read the recovery key file.' : 'The path given with --recovery-key-file is not a private regular file of this user.', { next, reason: read.problem, detail: { field: 'recovery_key_file' } });
}

export async function openMachineKey(expected: { id: string; path: string }): Promise<OpenKey> {
  const fail = (reason: string, message: string, next?: string): never => {
    throw custodyError('custody_machine_key_missing', message, { reason, ...(next ? { next } : {}), detail: { path: expected.path, machine_key_id: expected.id } });
  };
  const read = readPrivateKeyFile(expected.path);
  if (!Buffer.isBuffer(read)) {
    if (read.problem === 'unsafe_permissions') return fail(read.problem, 'Other users can read this machine\'s key file.', `Run chmod 600 on the key file (its mode is ${read.mode}, and it has to be 0600).`);
    return fail(read.problem, read.problem === 'missing' ? 'This machine\'s key file is missing.' : 'This machine\'s key file is not a private regular file of this user.');
  }
  const parsed = await parseKey(read);
  if (!parsed || machineKeyIdOf(parsed.recipient) !== expected.id) return fail('mismatch', 'The file at the machine key\'s path is not this store\'s key.');
  return { ...parsed, id: expected.id };
}

/**
 * What a killed command left where its new key goes: this very key, an empty file, or one that starts like a key and is not
 * whole. Null for anything else, which gbrain did not write. Never follows a link.
 */
export async function keyLeftAt(key: { id: string; path: string }): Promise<'whole' | 'cut_off' | null> {
  const read = readPrivateKeyFile(key.path);
  if (!Buffer.isBuffer(read)) return null;
  const parsed = await parseKey(read);
  if (parsed) return [machineKeyIdOf(parsed.recipient), recoveryIdOf(parsed.recipient)].includes(key.id) ? 'whole' : null;
  const text = read.toString('latin1'), start = 'AGE-SECRET-KEY-';
  return text.startsWith(start) || start.startsWith(text) ? 'cut_off' : null;
}

/** Creates `path` 0600, never over an existing file, and syncs it and its folder. It gets its name when it is complete, where the disk allows that. It is never deleted again: when the command fails, its record names the file. */
export function writeKeyFile(path: string, identity: string): void {
  const folder = dirname(path);
  const created = existsSync(folder) ? undefined : mkdirSync(folder, { recursive: true, mode: 0o700 });
  if (created) holdFolder(folder);
  const line = Buffer.from(`${identity}\n`), ready = writeUnnamed(path, line, 0o600);
  let fd: number | null = null;
  reachedStep(`name ${path}`);
  try {
    if (!ready?.name(path)) fd = openSync(path, 'wx+', 0o600);
    else { const named = ready.take(); if (named !== null) holdFile(named, line); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw custodyError('custody_destination_exists', 'A file already exists where the key would go.');
    throw error;
  } finally { ready?.close(); }
  const file = fd === null ? null : newFile(fd, line);
  if (fd !== null) try {
    assertOwnerOnly(fd, folder);
    for (let at = 0; at < line.length;) { reachedStep(`write ${path}`); at += writeSync(fd, line, at, line.length - at); file!.wrote(at); }
    reachedStep(`sync ${path}`);
    fsyncSync(fd);
  } finally { file!.end(); }
  reachedStep(`check ${path}`);
  const back = readPrivateKeyFile(path);
  if (!Buffer.isBuffer(back) || !back.equals(line)) throw custodyError('custody_storage_error', 'The key file did not read back as written.');
  flushDirectory(folder);
  if (created) flushDirectory(dirname(created));
}

export async function newMachineKey(): Promise<OpenKey & { defaultPath: string }> {
  const identity = await newIdentity();
  const recipient = await recipientOf(identity);
  const id = machineKeyIdOf(recipient);
  return { identity, recipient, id, defaultPath: join(machineKeyFolder(), `${id}.key`) };
}
export async function newRecoveryKey(): Promise<OpenKey> {
  const identity = await newIdentity();
  const recipient = await recipientOf(identity);
  return { identity, recipient, id: recoveryIdOf(recipient) };
}
