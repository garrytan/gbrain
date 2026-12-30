/**
 * Which stored files an ordered purge deletes. A file goes only when GBrain knows that it was attached to the page:
 * `gbrain files upload` and `file_upload` put the hash of the bytes they stored on the row (`attached_sha256`). Every other
 * stored file may be the only copy of a file from the notes folder, or be older than this mark, so it stays and is named
 * with the command that deletes it. The one rule is `sortDroppedFiles`.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { isEmbeddedEngine } from '../embedded-engine.ts';
import { listFilesInUse } from '../engine-sql/facts-purge.ts';
import { keptCopyRights, normalizeFileHash } from '../engine-sql/file-upload-guard.ts';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { shellQuote } from '../shell-quote.ts';
import type { StorageBackend } from '../storage.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;
type StorageContext = Pick<OperationContext, 'engine' | 'config'>;

/** A `files` row, live or in a kept copy, that a purge took out. */
export interface DroppedFile { path: string; metadata: unknown; content_hash: string | null }
/** `blobs` are deleted from the storage, `blobs_kept` stay there, `folder_files` lie in the notes folder and were never in the storage. */
export interface SortedFiles { blobs: string[]; blobs_kept: string[]; folder_files: string[] }
/** What a purge left on purpose. `unchecked`: the storage could not be asked whether the files are still there. */
export interface KeptFiles { stored: string[]; folder: string[]; unchecked?: true }

function kindOf(row: DroppedFile): keyof SortedFiles {
  let meta = row.metadata;
  const text = typeof meta === 'string';
  if (typeof meta === 'string') try { meta = JSON.parse(meta); } catch { return 'blobs_kept'; }
  const { storage, attached_sha256: attached } = (meta && typeof meta === 'object' ? meta : {}) as Record<string, unknown>;
  if (storage === 'git') return 'folder_files';
  return !text && typeof attached === 'string' && attached === normalizeFileHash(row.content_hash ?? '') ? 'blobs' : 'blobs_kept';
}

/** One path can be named by a row and by kept copies: its stored file is deleted only if each of them says it was attached. */
export function sortDroppedFiles(rows: readonly DroppedFile[]): SortedFiles {
  const kinds = new Map<string, Set<keyof SortedFiles>>();
  for (const row of rows) if (row.path) kinds.set(row.path, (kinds.get(row.path) ?? new Set()).add(kindOf(row)));
  const sorted: SortedFiles = { blobs: [], blobs_kept: [], folder_files: [] };
  for (const [path, found] of kinds) {
    if (found.has('folder_files')) sorted.folder_files.push(path);
    if (found.has('blobs') || found.has('blobs_kept')) sorted[found.size === 1 && found.has('blobs') ? 'blobs' : 'blobs_kept'].push(path);
  }
  return sorted;
}

/**
 * The mark for an upload that attaches a file. `stored`: this upload wrote the bytes, instead of finding them there. The
 * same bytes over an existing row leave its mark as it is, because the file may have come from the notes folder.
 */
export function attachedMark(existing: { content_hash: string } | null, hash: string, stored: boolean): { attached_sha256?: string } {
  return (existing ? normalizeFileHash(existing.content_hash) !== hash : stored) ? { attached_sha256: hash } : {};
}

/**
 * The file at this path belongs to the notes folder from now on, also where it was attached before. `recorded`: the caller
 * also writes an unmarked row for it, which protects the file by itself; without one, a login that can't change the kept
 * copies is refused, because one of them could still say that the file was attached.
 */
export async function claimForFolder(engine: Sql, path: string, recorded = false): Promise<void> {
  await engine.executeRaw(`UPDATE files SET metadata = metadata - 'attached_sha256' WHERE storage_path = $1 AND jsonb_typeof(metadata) = 'object' AND metadata->>'attached_sha256' IS NOT NULL`, [path]);
  const copies = await keptCopyRights(engine);
  if (copies && !copies.writable && !recorded) throw opError('permission_denied', `This database login can't change the kept copies of deleted pages, so GBrain can't note that ${path} belongs to the notes folder. The file stays where it is.`,
    'Run the command with the database login that owns the brain.');
  if (copies?.writable) await engine.executeRaw(`UPDATE kept_page_rows SET data = data #- '{metadata,attached_sha256}' WHERE tbl = 'files' AND data->>'storage_path' = $1 AND data#>>'{metadata,attached_sha256}' IS NOT NULL`, [path]);
}

/** Rows of `files` or of kept copies that went while another row still names their path: unless such a file was attached, the others lose their mark, so that the last one keeps the file. */
export async function passOn(tx: Sql, rows: readonly DroppedFile[]): Promise<void> {
  for (const path of new Set(rows.filter(row => kindOf(row) === 'blobs_kept').map(row => row.path))) await claimForFolder(tx, path, true);
}

async function openStorage(ctx: StorageContext): Promise<StorageBackend> {
  const { createStorage, settingsStorage } = await import('../storage.ts');
  const embedded = isEmbeddedEngine(ctx.engine);
  const mountRefusal = embedded ? null : (await import('../brain-storage.ts')).mountStorageRefusal('purge');
  if (mountRefusal) throw mountRefusal;
  const storage = embedded ? await settingsStorage(ctx.engine)
    : await createStorage((ctx.config as { storage?: unknown } | undefined)?.storage as never);
  if (!storage) throw new Error('This engine was opened with no settings.storage.');
  return storage;
}

/** Deletes stored files after the rows that named them are gone; returns the paths it could not delete. */
async function deleteStoredFiles(ctx: StorageContext, paths: readonly string[]): Promise<string[]> {
  const remaining: string[] = [];
  if (!paths.length) return remaining;
  try {
    const storage = await openStorage(ctx), embedded = isEmbeddedEngine(ctx.engine);
    for (const path of paths) {
      try {
        if (embedded && !(await storage.exists(path))) { remaining.push(path); continue; }
        await storage.delete(path);
      } catch { remaining.push(path); }
    }
  } catch { return [...paths]; }
  return remaining;
}

const ASKED_AT_ONCE = 16;
/** Kept files that are really still there. If the storage doesn't answer, all of them are named. */
async function stillStored(ctx: StorageContext, paths: readonly string[]): Promise<Pick<KeptFiles, 'stored' | 'unchecked'>> {
  if (!paths.length) return { stored: [] };
  try {
    const storage = await openStorage(ctx), stored: string[] = [];
    for (let at = 0; at < paths.length; at += ASKED_AT_ONCE) {
      const some = paths.slice(at, at + ASKED_AT_ONCE), there = await Promise.all(some.map(path => storage.exists(path)));
      stored.push(...some.filter((_, i) => there[i]));
    }
    return { stored };
  } catch { return { stored: [...paths], unchecked: true }; }
}

/** After the transaction that took the rows out: deletes the attached files, except one another page has attached or a kept copy needs since, and looks which of the others are still there. */
export async function settleDroppedFiles(ctx: StorageContext, sourceId: string, files: SortedFiles): Promise<{ left: string[]; kept: KeptFiles }> {
  const paths = [...files.blobs, ...files.blobs_kept, ...files.folder_files];
  if (!paths.length) return { left: [], kept: { stored: [], folder: [] } };
  const { blobsNoCopyNeeds } = await import('./kept-pages.ts');
  const used = await listFilesInUse(ctx.engine.executeRaw.bind(ctx.engine), paths);
  const free = new Set(await blobsNoCopyNeeds(ctx.engine, paths.filter(path => !used.includes(path))));
  const root = files.folder_files.length ? await ctx.engine.readPurgeReceiptSourcePath(sourceId) : null;
  const left = await deleteStoredFiles(ctx, files.blobs.filter(path => free.has(path)));
  return { left, kept: { ...await stillStored(ctx, files.blobs_kept.filter(path => free.has(path))),
    folder: files.folder_files.filter(path => free.has(path) && (!root || existsSync(join(root, path)))) } };
}

const NAMED_MAX = 20;
const named = (paths: readonly string[]) => `${paths.slice(0, NAMED_MAX).join(', ')}${paths.length > NAMED_MAX ? ` and ${paths.length - NAMED_MAX} more` : ''}`;
export const removeCommand = (paths: readonly string[]) => `gbrain files remove ${paths.slice(0, NAMED_MAX).map(shellQuote).join(' ')}`;
/** What the answer says about the files a purge left on purpose, and what deletes them. */
export function describeKeptFiles(kept: KeptFiles): { said: string[]; next: string[] } {
  const { stored, folder } = kept;
  return { said: [
    ...(stored.length ? [`GBrain kept ${stored.length === 1 ? 'a file' : `${stored.length} files`} in the file storage: ${named(stored)}. ${stored.length === 1 ? 'It belongs' : 'They belong'} to the notes folder, or GBrain can't tell, so this may be the only copy.${kept.unchecked ? ' The file storage did not answer, so GBrain could not check what is still there.' : ''}`] : []),
    ...(folder.length ? [`The notes folder has ${folder.length === 1 ? 'a file' : `${folder.length} files`} stored for the page, which a purge does not delete: ${named(folder)}.`] : []),
  ], next: [
    ...(stored.length ? [`To delete ${stored.length === 1 ? 'the kept file' : 'the kept files'} from the file storage for good, run ${removeCommand(stored)}${stored.length > NAMED_MAX ? `, and the same for the ${stored.length - NAMED_MAX} others` : ''}. Save a copy first if you still need ${stored.length === 1 ? 'it' : 'them'}.`] : []),
    ...(folder.length ? [`Delete ${named(folder)} in the notes folder if ${folder.length === 1 ? 'it' : 'they'} should go too.`] : []),
  ] };
}
