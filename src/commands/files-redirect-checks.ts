/** What `gbrain files redirect` checks before it removes an original: that nothing without another copy gets lost. */
import { lstatSync, readFileSync, realpathSync, statSync } from 'fs';
import type { StorageBackend } from '../core/storage.ts';
import { parse as parseYaml } from '../core/yaml-lite.ts';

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
