/** What `gbrain files redirect` and `gbrain files clean` check before they delete a file: that nothing without another copy gets lost. */
import { randomBytes } from 'crypto';
import { linkSync, lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync } from 'fs';
import { basename, dirname, join } from 'path';
import { opError, type OperationError } from '../core/ops/contract.ts';
import type { StorageBackend, StorageConfig } from '../core/storage.ts';
import { hashStoredObject, StorageAlreadyExistsError } from '../core/storage.ts';
import { atomicStagingPath, atomicWriteFileSync, copyStagedExclusiveFallback, isHardlinkUnsupportedCode } from '../core/atomic-write.ts';
import { flushDirectory, flushFile } from '../core/fs-durable.ts';
import { isPathContained } from '../core/path-confine.ts';
import { assertManagedFilesystemWrite } from '../core/persistence/filesystem-guard.ts';
import { parse as parseYaml } from '../core/yaml-lite.ts';

const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const POINTER_MAX_BYTES = 64 * 1024;
/** Every field a pointer can have, in both formats, and what gbrain writes there. Other text in a value was typed by a person. */
const POINTER_FORMATS: Record<string, RegExp>[] = [
  {
    target: /^.+$/, bucket: /^.+$/, storage_path: /^.+$/, size: /^\d+$/, size_human: /^[\d.]+ [KMG]?B$/, hash: /^\S*$/,
    mime: /^[\w.+-]+\/[\w.+-]+$/, uploaded: /^[\dTZ:.+-]+$/, source_url: /^[^\s#]+$/, type: /^[\w-]+$/,
  },
  { moved_to: /^.+$/, bucket: /^.+$/, path: /^.+$/, moved_at: /^[\dTZ:.+-]+$/, original_hash: /^\S*$/ },
];

export function isRedirectBreadcrumb(filePath: string): boolean {
  return filePath.endsWith('.redirect.yaml') || filePath.endsWith('.redirect');
}

export function validateRestoreStoragePath(raw: string): string {
  const trimmed = raw.trim();
  if (
    !trimmed
    || trimmed.startsWith('/')
    || trimmed.endsWith('/')
    || /[\x00-\x1f\x7f\\]/.test(trimmed)
    || trimmed.split('/').some(s => s === '' || s === '.' || s === '..')
  ) {
    throw new Error(`Blocked: invalid or unsafe storage_path "${raw}"`);
  }
  return trimmed;
}

export function parseRecordedSha256(
  raw: string | undefined,
): { state: 'absent' } | { state: 'valid'; hex: string } | { state: 'invalid'; raw: string } {
  if (raw === undefined || raw === null) return { state: 'absent' };
  const trimmed = String(raw).trim();
  if (!trimmed) return { state: 'absent' };
  const match = SHA256_HEX_RE.exec(trimmed);
  if (!match) return { state: 'invalid', raw: trimmed };
  return { state: 'valid', hex: match[1]!.toLowerCase() };
}

/** A pointer's text and fields, or null for any other file: one pointer in one format, each field once and as gbrain writes it. */
export function readRedirectPointer(filePath: string): { content: string; fields: Record<string, string> } | null {
  if (statSync(filePath).size > POINTER_MAX_BYTES) return null;
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split(/\r?\n/).filter(line => line.trim());
  const fields = parseYaml(content);
  const isPointer = POINTER_FORMATS.some(format => lines.every(line => {
    const [, key, value] = /^([a-z_]+):(.*)$/.exec(line) ?? [];
    return key !== undefined && Object.hasOwn(format, key) && format[key]!.test(value!.trim());
  }));
  if (!isPointer || lines.length !== Object.keys(fields).length) return null;
  return (fields.storage_path && fields.target) || (fields.path && fields.moved_to) ? { content, fields } : null;
}

/** Differs after every write to a file, also one through a handle that was opened earlier. */
const versionOf = (path: string): string => { const { dev, ino, size, mtimeNs, ctimeNs } = lstatSync(path, { bigint: true }); return [dev, ino, size, mtimeNs, ctimeNs].join(':'); };
/**
 * The version of a file that was just moved, once every further write must change it. The move gave the file a new ctime, but
 * writes within a few milliseconds get the same time, or within two seconds on a disk that keeps whole seconds. Waits that
 * out without comparing clocks, as a network drive can have another one. Throws when the file changes meanwhile.
 */
function settledVersion(path: string): string {
  const version = versionOf(path);
  const keepsWholeSeconds = lstatSync(path, { bigint: true }).ctimeNs % 1_000_000_000n === 0n;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, keepsWholeSeconds ? 2_100 : 30);
  // Until a change that a program made in memory is on disk, a further one there doesn't show in the file's times.
  if (lstatSync(path).isFile()) flushFile(path);
  if (versionOf(path) !== version) throw new Error('another program is still writing it');
  return version;
}
const placeOf = (path: string): string => { const { dev, ino } = statSync(path, { bigint: true }); return `${dev}:${ino}`; };

/** Every folder that belongs to a storage folder, and every file that a link in it leads to. Links to folders count as part of it. */
function storedPlaces(storageFolder: string): Set<string> {
  const places = new Set<string>();
  const folders = [storageFolder];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    const place = placeOf(folder);
    if (places.has(place)) continue;
    places.add(place);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.isFile()) continue;
      // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- entry.name comes from readdirSync of that folder, so it can't hold a path separator, and nothing is written here
      const path = join(folder, entry.name);
      const stat = statSync(path, { throwIfNoEntry: false });
      if (stat?.isDirectory()) folders.push(path);
      else if (stat) places.add(placeOf(path));
    }
  }
  return places;
}

/**
 * Deletes a file only if it is still the one the caller checked, also when another program puts its own file at that name in
 * the last instant. The file first moves to a random name beside it, where no other program looks for it, and `isChecked`
 * looks at it there. Any other file goes back to its name without replacing what came there meanwhile. A stop in between
 * leaves the file under the random name.
 *
 * Returns null when the file is deleted, or the path where the file stands now. Throws when it can't be moved at all.
 */
export function removeCheckedFile(path: string, isChecked: (movedTo: string) => boolean): string | null {
  // A name can have 255 bytes, so a long one is shortened to leave room for the suffix.
  const name = Buffer.from(basename(path)).subarray(0, 220).toString().replace(/\uFFFD+$/, '');
  // nosemgrep: javascript.lang.security.audit.path-traversal.path-join-resolve-traversal.path-join-resolve-traversal -- name is basename() of the caller's own path, so the file stays in its folder
  const movedTo = join(dirname(path), `${name}.gbrain-${randomBytes(8).toString('hex')}`);
  renameSync(path, movedTo);
  try {
    const before = settledVersion(movedTo);
    if (isChecked(movedTo) && versionOf(movedTo) === before) {
      unlinkSync(movedTo);
      return null;
    }
  } catch { /* silent-read-ok: a file that can't be checked or deleted goes back, and the caller names it */ }
  try {
    linkSync(movedTo, path);
  } catch {
    return movedTo;
  }
  unlinkSync(movedTo);
  return path;
}

/** Deletes a pointer that still has the text that was checked, and gives null. Any other file stays, and the reason says where. */
export function removeCheckedPointer(filePath: string, content: string): string | null {
  assertManagedFilesystemWrite(filePath);
  try {
    const keptAt = removeCheckedFile(filePath, movedTo => lstatSync(movedTo).isFile() && readRedirectPointer(movedTo)?.content === content);
    if (keptAt === null) return null;
    return `another program changed it while its stored file was checked${keptAt === filePath ? '' : `. That file is now ${keptAt}`}`;
  } catch (error) {
    return `it could not be deleted: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Writes a file whole and to disk, but never over another one: false when something already has that name. */
export function writeNewFile(path: string, content: string | Uint8Array): boolean {
  assertManagedFilesystemWrite(path);
  const draft = atomicStagingPath(path);
  try {
    atomicWriteFileSync(draft, content);
    try {
      linkSync(draft, path);
    } catch (error) {
      if (!isHardlinkUnsupportedCode((error as NodeJS.ErrnoException).code)) throw error;
      copyStagedExclusiveFallback(draft, path, { mode: statSync(draft).mode & 0o777, strictMode: false, alreadyExistsKey: path });
    }
    flushDirectory(dirname(path), { bestEffort: true });
    return true;
  } catch (error) {
    if (error instanceof StorageAlreadyExistsError || (error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw error;
  } finally {
    rmSync(draft, { force: true });
  }
}

/**
 * Puts a pointer beside a file whose stored copy was checked, and deletes the file. Gives null when that is done. A file that
 * another program changed or put there meanwhile stays, and the reason says where. `pointer` is null when it is already there.
 */
export function replaceWithPointer(filePath: string, isStored: (movedTo: string) => boolean, pointerPath: string, pointer: string | null): string | null {
  if (pointer !== null && !writeNewFile(pointerPath, pointer)) return `another program just wrote ${pointerPath}, and the pointer would overwrite it`;
  const keptAt = removeCheckedFile(filePath, movedTo => lstatSync(movedTo).isFile() && isStored(movedTo));
  if (keptAt === null) return null;
  let pointerReason: string | null = null;
  try {
    if (pointer !== null) pointerReason = removeCheckedPointer(pointerPath, pointer);
  } catch (error) {
    pointerReason = error instanceof Error ? error.message : String(error);
  }
  return `another program changed it while its stored file was checked${keptAt === filePath ? '' : `. That file is now ${keptAt}`}${pointerReason === null ? '' : `. Its pointer stays too: ${pointerReason}`}`;
}

/** Deletes a pointer whose file is back, only if it still has the text that was read. Throws when another program changed it. */
export function dropRestoredPointer(pointerPath: string, content: string): void {
  assertManagedFilesystemWrite(pointerPath);
  const keptAt = removeCheckedFile(pointerPath, movedTo => lstatSync(movedTo).isFile() && readFileSync(movedTo, 'utf-8') === content);
  if (keptAt !== null) throw new Error(`the file is back, but another program changed its pointer, which is kept at ${keptAt}`);
}

type OpenStorage = { storage: StorageBackend; storageConfig: StorageConfig };

/** True when a pointer names this backend and bucket, and the same stored file in every field. */
export function pointsHere(fields: Record<string, string>, config: StorageConfig, storagePath: string): boolean {
  const bucket = config.bucket || 'brain-files';
  return fields.bucket === bucket
    && (fields.target ? fields.target === `${config.backend}://${bucket}/${storagePath}` : fields.moved_to === config.backend);
}

/** Tells for one run whether a file lies in the local storage folder, or in a place that a link in there leads to. */
function storedFileCheck({ storage, storageConfig: config }: OpenStorage) {
  let places: Set<string> | null = null;
  return async (filePath: string): Promise<boolean> => {
    if (config.backend !== 'local') return false;
    const storageFolder = dirname((await storage.getUrl('pointer')).slice('file://'.length));
    places ??= storedPlaces(storageFolder);
    return isPathContained(filePath, storageFolder) || places.has(placeOf(dirname(filePath))) || places.has(placeOf(filePath));
  };
}

/**
 * A check for one run of `restore`. `refuse`: why nothing can be restored from this file. `keep`: why the file stays after its
 * original is back, or null when it's only a pointer and can go.
 */
export function restoreCheck(open: OpenStorage) {
  const isStored = storedFileCheck(open);
  return async (pointerPath: string, content: string, storagePath: string, hasHash: boolean): Promise<{ refuse: string } | { keep: string | null }> => {
    const pointer = readRedirectPointer(pointerPath);
    const isPointer = pointer?.content === content;
    if (!isPointer) return hasHash ? { keep: 'it holds more than one pointer\'s own fields' } : { refuse: 'it isn\'t a plain gbrain pointer and has no hash, so it may be a file of your own' };
    if (!hasHash && !pointsHere(pointer.fields, open.storageConfig, storagePath)) return { keep: 'it names other storage and has no hash, so the restored file may be another one' };
    try {
      return { keep: await isStored(pointerPath) ? 'it lies in your storage folder, or a link in there leads to it, so it is a stored file itself' : null };
    } catch (error) {
      return { keep: `part of your storage folder could not be read, so it may be a stored file itself: ${error instanceof Error ? error.message : String(error)}` };
    }
  };
}

/** A check for one run of `clean`: why a pointer has to stay, or null when this storage holds exactly the file it points to. */
export function pointerCheck(open: OpenStorage | null) {
  const isStored = open && storedFileCheck(open);
  return async (filePath: string, fields: Record<string, string>): Promise<string | null> => {
    if (!open || !isStored) return 'no storage is configured, or its folder is missing, so the stored file cannot be checked';
    const { storage, storageConfig: config } = open;
    try {
      const storagePath = validateRestoreStoragePath(fields.storage_path || fields.path!);
      const recorded = parseRecordedSha256(fields.hash || fields.original_hash);
      if (recorded.state !== 'valid') return 'it has no valid hash, so the stored file cannot be checked';
      if (!pointsHere(fields, config, storagePath)) return `it points to other storage than ${config.backend}://${config.bucket || 'brain-files'}`;
      if (await isStored(filePath)) return 'it lies in your storage folder, or a link in there leads to it, so it is a stored file itself';
      if (!(await storage.exists(storagePath))) return `${storagePath} is not in storage`;
      const stored = await hashStoredObject(storage, storagePath);
      return stored.sha256 === recorded.hex ? null : `${storagePath} in storage is not the file it points to`;
    } catch (error) {
      return `its stored file could not be read: ${error instanceof Error ? error.message : String(error)}`;
    }
  };
}

/** True when a local storage folder holds this very file under `storagePath`, so there is no second copy. */
export async function isTheStoredFile(storage: StorageBackend, backend: string, storagePath: string, filePath: string): Promise<boolean> {
  if (backend !== 'local') return false;
  const storedPath = (await storage.getUrl(storagePath)).slice('file://'.length);
  const stored = statSync(storedPath, { bigint: true });
  const local = statSync(filePath, { bigint: true });
  return (stored.dev === local.dev && stored.ino === local.ino) || realpathSync(storedPath) === realpathSync(filePath);
}

/**
 * What already has the pointer's name. `same`: a pointer to this very stored file, which can stay as it is. `other`: any
 * other file, which a new pointer would overwrite.
 */
export function existingPointer(pointerPath: string, expected: { target: string; storage_path: string; hash: string }): 'none' | 'same' | 'other' {
  try {
    if (!lstatSync(pointerPath).isFile()) return 'other';
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'none';
    throw error;
  }
  const fields = parseYaml(readFileSync(pointerPath, 'utf-8'));
  return fields.target === expected.target && fields.storage_path === expected.storage_path && fields.hash === expected.hash ? 'same' : 'other';
}

/** #13692: upload-raw refuses to write its pointer over a file that is not already its pointer to this very upload. */
export function pointerOverwriteRefusal(pointerPath: string, expected: { target: string; storage_path: string; hash: string }, uploaded = false): OperationError | null {
  if (existingPointer(pointerPath, expected) !== 'other') return null;
  const outcome = uploaded ? `the file is stored at ${expected.target} but no pointer was written` : 'nothing was uploaded';
  return opError('invalid_params', `${pointerPath} already exists and is not gbrain's pointer to this upload, so ${outcome}.`,
    'Move or rename that file, or run the command again with --no-pointer.');
}
