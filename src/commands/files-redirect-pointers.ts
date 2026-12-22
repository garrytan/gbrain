/**
 * What `gbrain files redirect` and `gbrain files clean` check before they delete a file for good: `redirect` that storage
 * holds a second copy, not that same file under another name, and `clean` that the file is a pointer gbrain wrote and
 * that its stored file can be read.
 */
import { readFileSync, realpathSync, statSync } from 'fs';
import { hashStoredObject, type StorageBackend } from '../core/storage.ts';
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

/** A pointer's fields, or null when the content is anything else. gbrain writes nothing but its own fields into a pointer. */
export function parseRedirectPointer(content: string): Record<string, string> | null {
  const lines = content.split('\n').filter(line => line.trim());
  if (!lines.every(line => POINTER_KEYS.has(/^([a-z_]+):(?:\s|$)/.exec(line)?.[1] ?? ''))) return null;
  const fields = parseYaml(content);
  return (fields.storage_path && fields.target) || (fields.path && fields.moved_to) ? fields : null;
}

export function readRedirectPointer(filePath: string): { content: string; fields: Record<string, string> } | null {
  if (statSync(filePath).size > POINTER_MAX_BYTES) return null;
  const content = readFileSync(filePath, 'utf-8');
  const fields = parseRedirectPointer(content);
  return fields && { content, fields };
}

/** True when a local storage folder holds this very file under `storagePath`, so there is no second copy. */
export async function isTheStoredFile(storage: StorageBackend, backend: string, storagePath: string, filePath: string): Promise<boolean> {
  if (backend !== 'local') return false;
  const storedPath = (await storage.getUrl(storagePath)).slice('file://'.length);
  const stored = statSync(storedPath, { bigint: true });
  const local = statSync(filePath, { bigint: true });
  return (stored.dev === local.dev && stored.ino === local.ino) || realpathSync(storedPath) === realpathSync(filePath);
}

/** Why a pointer has to stay, or null when its stored file is there and readable. */
export async function whyPointerStays(
  open: { storage: StorageBackend; storageConfig: { backend: string } } | null, filePath: string, fields: Record<string, string>,
): Promise<string | null> {
  if (!open) return 'no storage is configured, so the stored file cannot be checked';
  try {
    const storagePath = validateRestoreStoragePath(fields.storage_path || fields.path!);
    const recorded = parseRecordedSha256(fields.hash || fields.original_hash);
    if (recorded.state === 'invalid') return `its recorded hash "${recorded.raw}" is invalid`;
    if (!(await open.storage.exists(storagePath))) return `${storagePath} is not in storage`;
    if (await isTheStoredFile(open.storage, open.storageConfig.backend, storagePath, filePath)) return 'storage holds this same file';
    const stored = await hashStoredObject(open.storage, storagePath);
    if (recorded.state === 'valid' && stored.sha256 !== recorded.hex) return `${storagePath} in storage is not the file it points to`;
    return null;
  } catch (error) {
    return `its stored file could not be read: ${error instanceof Error ? error.message : String(error)}`;
  }
}
