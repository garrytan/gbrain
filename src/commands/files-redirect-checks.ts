/** What `gbrain files redirect` and `gbrain files clean` check before they delete a file: that nothing without another copy gets lost. */
import { lstatSync, readFileSync, realpathSync, statSync } from 'fs';
import type { StorageBackend, StorageConfig } from '../core/storage.ts';
import { hashStoredObject } from '../core/storage.ts';
import { parse as parseYaml } from '../core/yaml-lite.ts';

const SHA256_HEX_RE = /^(?:sha256:)?([0-9a-f]{64})$/i;
const POINTER_MAX_BYTES = 64 * 1024;
const POINTER_KEYS = new Set([
  'target', 'bucket', 'storage_path', 'size', 'size_human', 'hash', 'mime', 'uploaded', 'source_url', 'type',
  'moved_to', 'path', 'moved_at', 'original_hash',
]);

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

/** A pointer's text and fields, or null for any other file: gbrain writes nothing but its own fields into a pointer. */
export function readRedirectPointer(filePath: string): { content: string; fields: Record<string, string> } | null {
  if (statSync(filePath).size > POINTER_MAX_BYTES) return null;
  const content = readFileSync(filePath, 'utf-8');
  const lines = content.split('\n').filter(line => line.trim());
  if (!lines.every(line => POINTER_KEYS.has(/^([a-z_]+):(?:\s|$)/.exec(line)?.[1] ?? ''))) return null;
  const fields = parseYaml(content);
  return (fields.storage_path && fields.target) || (fields.path && fields.moved_to) ? { content, fields } : null;
}

/** Why `clean` has to keep a pointer, or null when this storage holds exactly the file it points to. */
export async function whyPointerStays(
  open: { storage: StorageBackend; storageConfig: StorageConfig } | null, fields: Record<string, string>,
): Promise<string | null> {
  if (!open) return 'no storage is configured, so the stored file cannot be checked';
  const { storage, storageConfig: config } = open;
  try {
    const storagePath = validateRestoreStoragePath(fields.storage_path || fields.path!);
    const recorded = parseRecordedSha256(fields.hash || fields.original_hash);
    if (recorded.state !== 'valid') return 'it has no valid hash, so the stored file cannot be checked';
    const bucket = config.bucket || 'brain-files';
    const pointsHere = fields.bucket === bucket
      && (fields.target ? fields.target === `${config.backend}://${bucket}/${storagePath}` : fields.moved_to === config.backend);
    if (!pointsHere) return `it points to other storage than ${config.backend}://${bucket}`;
    if (!(await storage.exists(storagePath))) return `${storagePath} is not in storage`;
    const stored = await hashStoredObject(storage, storagePath);
    return stored.sha256 === recorded.hex ? null : `${storagePath} in storage is not the file it points to`;
  } catch (error) {
    return `its stored file could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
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
