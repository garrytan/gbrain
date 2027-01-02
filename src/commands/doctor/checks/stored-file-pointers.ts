/**
 * #13447 `stored_file_pointers`: `.redirect.yaml` and `.redirect` files in the notes folders whose stored file is gone from
 * this brain's file storage, so the file they stand for can no longer be opened (typically deleted by a purge before a purge
 * kept such files). Only pointers gbrain wrote that name this storage count. Read-only and bounded: it stops at MAX_CHECKED
 * pointers or MAX_MS, and then says that the rest was not checked. It runs for the owner of this machine only, and only
 * when a file storage is set up.
 */
import { existsSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { tryLoadConfig } from '../../../cli/safe-config.ts';
import { mountStorageRefusal } from '../../../core/brain-storage.ts';
import { localStorageFolder } from '../../../core/storage/default-folder.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { createStorage, type StorageConfig } from '../../../core/storage.ts';
import type { Check } from '../../doctor.ts';
import { isRedirectBreadcrumb, pointsHere, readRedirectPointer, validateRestoreStoragePath } from '../../files-redirect-checks.ts';
import { checkError, doctorVerify, infoCheck } from '../check-fix.ts';
import { connectedEngine, doctorSourceIds, type DoctorContext, type DoctorEntry } from '../context.ts';

const DOCS = 'docs/guides/memory-boundaries.md#purge-stored-files';
const MAX_CHECKED = 500, MAX_MS = 5_000, AT_ONCE = 16, NAMED = 10;

const storageConfig = () => tryLoadConfig()?.storage as StorageConfig | undefined;

interface Pointer { source: string; file: string; storedAs: string }

/** The pointers to this storage in a folder, without following links; false once the time or the limit is reached. */
function findPointers(source: string, root: string, config: StorageConfig, found: Pointer[], until: number): boolean {
  const folders = [root];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (found.length >= MAX_CHECKED || Date.now() > until) return false;
      if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
      const full = join(folder, entry.name);
      if (entry.isDirectory()) folders.push(full);
      if (!entry.isFile() || !isRedirectBreadcrumb(entry.name) || existsSync(full.replace(/\.redirect(\.yaml)?$/, ''))) continue;
      const fields = readRedirectPointer(full)?.fields;
      if (!fields) continue;
      let storedAs: string;
      try { storedAs = validateRestoreStoragePath(fields.storage_path || fields.path!); } catch { continue; }
      if (pointsHere(fields, config, storedAs)) found.push({ source, file: relative(root, full), storedAs });
    }
  }
  return true;
}

const applies = (ctx: DoctorContext) => !ctx.remote && mountStorageRefusal('doctor') === null && !!storageConfig();

async function runStoredFilePointers(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  if (!applies(ctx)) return checks;
  try {
    const config = storageConfig()!, until = Math.min(Date.now() + MAX_MS, ctx.entryDeadlineAt ?? Infinity);
    if (config.backend === 'local' && !existsSync(localStorageFolder(config))) {
      checks.push(infoCheck('stored_file_pointers', `The folder of the file storage is not there (${localStorageFolder(config)}), so GBrain can't tell whether stored files are missing.`, 'unknown', undefined, { docs: DOCS }));
      return checks;
    }
    const sources = await connectedEngine(ctx).executeRaw<{ id: string; local_path: string }>(`SELECT id, local_path FROM sources
      WHERE archived IS NOT TRUE AND local_path <> '' AND ($1::text[] IS NULL OR id = ANY($1::text[])) ORDER BY id`, [doctorSourceIds(ctx) ?? null]);
    const pointers: Pointer[] = [];
    let whole = true;
    for (const { id, local_path } of sources) {
      if (!statSync(local_path, { throwIfNoEntry: false })?.isDirectory()) continue;
      whole = findPointers(id, local_path, config, pointers, until) && whole;
    }
    const missing: Pointer[] = [];
    let checked = 0;
    if (pointers.length) {
      const storage = await createStorage(config, { readOnly: true });
      for (; checked < pointers.length && Date.now() <= until; checked += AT_ONCE) {
        const some = pointers.slice(checked, checked + AT_ONCE), there = await Promise.all(some.map(pointer => storage.exists(pointer.storedAs)));
        missing.push(...some.filter((_, i) => !there[i]));
      }
      checked = Math.min(checked, pointers.length);
      whole = whole && checked === pointers.length;
    }
    const rest = whole ? '' : ` GBrain stopped after ${checked} of them; gbrain files clean <folder> --dry-run looks at all of a folder and changes nothing.`;
    const details = { checked, complete: whole, missing: missing.length, samples: missing.slice(0, NAMED).map(p => ({ source_id: p.source, file: p.file, storage_path: p.storedAs })), docs: DOCS };
    if (!missing.length) {
      checks.push(whole ? { name: 'stored_file_pointers', status: 'ok', details, message: checked ? `Every pointer in the notes folders leads to its stored file (${checked} checked).` : 'No file in the notes folders was moved to the file storage.' }
        : infoCheck('stored_file_pointers', `No pointer that was checked leads to a missing file.${rest}`, 'unknown', undefined, details));
      return checks;
    }
    const named = missing.slice(0, NAMED).map(p => `${p.source}:${p.file}`).join(', ') + (missing.length > NAMED ? ` and ${missing.length - NAMED} more` : '');
    checks.push({ name: 'stored_file_pointers', status: 'warn', details,
      message: `${missing.length === 1 ? 'A file' : `${missing.length} files`} moved from the notes folder to the file storage ${missing.length === 1 ? 'is' : 'are'} no longer there, so ${missing.length === 1 ? 'this pointer leads' : 'these pointers lead'} to nothing: ${named}. `
        + `Look for the original in a backup or in the folder's Git history, and put it back next to its pointer. If it went on purpose, delete the pointer.${rest}`,
      fix: { consent: [], actor: 'user', ask_user: true, requires_exclusive: false, docs: DOCS, verify: doctorVerify('stored_file_pointers'),
        why: 'Only the user knows whether the file went on purpose, and GBrain has no other copy of it.',
        user_message: `${missing.length === 1 ? 'One file' : `${missing.length} files`} from your notes folder can't be opened any more, because the stored copy is gone (${named}). Do you have a backup to put back, or did it go on purpose, so that the pointer can be deleted?` } });
  } catch (error) {
    rethrowCapabilityRefusal(error);
    checks.push(checkError('stored_file_pointers', 'check whether the stored files of the notes folders are still there', error, { details: { docs: DOCS } }));
  }
  return checks;
}

export const storedFilePointersEntry: DoctorEntry = { name: 'stored_file_pointers', emits: ['stored_file_pointers'], ownerOnly: true, unrecorded: true,
  appliesTo: applies, run: runStoredFilePointers };
