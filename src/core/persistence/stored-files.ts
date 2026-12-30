/**
 * Which stored files an ordered purge deletes. A file goes only when GBrain knows that it was attached to the page:
 * `gbrain files upload` and `file_upload` put the hash of the bytes they stored on the row (`attached_sha256`). Every other
 * stored file may be the only copy of a file from the notes folder, or be older than this mark, so it stays and is named
 * with the command that deletes it. The one rule is `sortDroppedFiles`.
 *
 * The transaction that takes the rows out records their files (`recordDroppedFiles`, one `op_checkpoints` row per path); the
 * files are settled after it commits, and what is still recorded then (a crash, a storage that did not answer) is settled
 * by the next purge or source removal. An upload records its row, and a delete happens, only under the lock of the path.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { embeddedSettingsRecord, isEmbeddedEngine } from '../embedded-engine.ts';
import { listFilesInUse } from '../engine-sql/facts-purge.ts';
import { isStoragePathUnrecorded, keptCopyRights, normalizeFileHash } from '../engine-sql/file-upload-guard.ts';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { shellQuote } from '../shell-quote.ts';
import { hashStoredObject, type StorageBackend } from '../storage.ts';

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
 * The file at this path belongs to the notes folder from now on, also where it was attached before. A login that can't
 * change the kept copies is refused, because one of them could still say that the file was attached.
 */
export async function claimForFolder(engine: Sql, path: string): Promise<void> {
  await engine.executeRaw(`UPDATE files SET metadata = metadata - 'attached_sha256' WHERE storage_path = $1 AND jsonb_typeof(metadata) = 'object' AND metadata->>'attached_sha256' IS NOT NULL`, [path]);
  const copies = await keptCopyRights(engine);
  if (copies && !copies.writable) throw opError('permission_denied', `This database login can't change the kept copies of deleted pages, so GBrain can't note that ${path} belongs to the notes folder. The file stays where it is.`,
    'Run the command with the database login that owns the brain.');
  if (copies?.writable) await engine.executeRaw(`UPDATE kept_page_rows SET data = data #- '{metadata,attached_sha256}' WHERE tbl = 'files' AND data->>'storage_path' = $1 AND data#>>'{metadata,attached_sha256}' IS NOT NULL`, [path]);
}

/** Rows of `files` or of kept copies that went while another row still names their path: unless such a file was attached, the others lose their mark, so that the last one keeps the file. */
export async function passOn(tx: Sql, rows: readonly DroppedFile[]): Promise<void> {
  for (const path of new Set(rows.filter(row => kindOf(row) === 'blobs_kept').map(row => row.path))) await claimForFolder(tx, path);
}

/** What GBrain knew about an attached file when it stored it. A file can be named by several rows, each with its own. */
interface Mark { hash: string; storage?: unknown; prefix?: unknown }
interface OwedFile { path: string; source_id: string; kinds: Array<keyof SortedFiles>; marks: Mark[]; keep?: true }
const OWED_OP = 'stored-file-delete', KINDS = ['blobs', 'blobs_kept', 'folder_files'] as const;

const marksOf = (rows: readonly DroppedFile[]): Mark[] => rows.filter(row => kindOf(row) === 'blobs').map(row => {
  const { storage, prefix } = row.metadata as Record<string, unknown>;
  return { hash: normalizeFileHash(row.content_hash!), storage, prefix };
});

/** In the transaction that took `rows` out and after which nothing else names their paths: what `settleOwedFiles` does with the files. */
export async function recordDroppedFiles(tx: Sql, sourceId: string, rows: readonly DroppedFile[], opts: { keep?: boolean } = {}): Promise<void> {
  const owed: OwedFile[] = [...Map.groupBy(rows, row => row.path)].filter(([path]) => path).map(([path, named]) => {
    const sorted = sortDroppedFiles(named);
    return { path, source_id: sourceId, kinds: KINDS.filter(kind => sorted[kind].length), marks: opts.keep ? [] : marksOf(named), ...(opts.keep ? { keep: true } : {}) };
  });
  if (owed.length) await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys, updated_at)
    SELECT '${OWED_OP}', encode(sha256(convert_to(f->>'path', 'UTF8')), 'hex'), jsonb_build_array(f), clock_timestamp() FROM jsonb_array_elements($1::text::jsonb) f ORDER BY 2
    ON CONFLICT (op, fingerprint) DO UPDATE SET completed_keys = EXCLUDED.completed_keys, updated_at = EXCLUDED.updated_at`, [JSON.stringify(owed)]);
}

/** The rows whose file nothing names any more. The others hand their mark on (`passOn`). */
export async function onlyTheirs(tx: Sql, rows: readonly DroppedFile[]): Promise<DroppedFile[]> {
  const needed = await stillNeeded(tx, rows.map(row => row.path));
  await passOn(tx, rows.filter(row => needed.has(row.path)));
  return rows.filter(row => !needed.has(row.path));
}

/** The `files` rows of those pages, also ones from before a row carried its page's id. Read them before the pages go, then `dropPageFiles`. */
export async function pageFileIds(tx: Sql, pageIds: readonly number[]): Promise<number[]> {
  return pageIds.length ? (await tx.executeRaw<{ id: number }>(`SELECT DISTINCT f.id FROM pages p JOIN files f ON f.page_id = p.id OR (f.page_id IS NULL AND f.page_slug = p.slug AND f.source_id = p.source_id)
    WHERE p.id = ANY($1::bigint[])`, [[...pageIds]])).map(row => Number(row.id)) : [];
}
/** Takes out those of the rows whose page is gone. */
export async function dropPageFiles(tx: Sql, ids: readonly number[]): Promise<Array<DroppedFile & { source_id: string }>> {
  return ids.length ? tx.executeRaw(`DELETE FROM files f WHERE f.id = ANY($1::bigint[]) AND NOT EXISTS (SELECT 1 FROM pages p WHERE p.id = f.page_id)
    AND NOT EXISTS (SELECT 1 FROM pages p WHERE f.page_id IS NULL AND p.source_id = f.source_id AND p.slug = f.page_slug)
    RETURNING f.source_id, f.storage_path AS path, f.metadata, f.content_hash`, [[...ids]]) : [];
}

/**
 * Before a source's row goes and takes its `files` rows and kept copies along: records the stored files that only they name.
 * Files in the notes folder are not named, since the folder stays as a whole. `keep` (`--keep-storage`) leaves every file.
 */
export async function recordSourceFiles(tx: Sql, sourceId: string, keep = false): Promise<void> {
  const rows = await tx.executeRaw<DroppedFile & { needed: boolean }>(`WITH mine AS (
      SELECT storage_path AS path, metadata, content_hash FROM files WHERE source_id = $1
      UNION ALL SELECT r.data->>'storage_path', r.data->'metadata', r.data->>'content_hash' FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE k.source_id = $1 AND r.tbl = 'files')
    SELECT m.*, EXISTS (SELECT 1 FROM files f WHERE f.storage_path = m.path AND f.source_id <> $1)
      OR EXISTS (SELECT 1 FROM kept_page_rows r JOIN kept_pages k ON k.id = r.kept_id WHERE r.tbl = 'files' AND r.data->>'storage_path' = m.path AND k.source_id <> $1) AS needed
    FROM mine m WHERE m.path <> ''`, [sourceId]);
  await passOn(tx, rows.filter(row => row.needed));
  await recordDroppedFiles(tx, sourceId, rows.filter(row => !row.needed && kindOf(row) !== 'folder_files'), { keep });
}

/** One disk file can answer to several spellings of its path: A for a, \\ for /, and an accent as one character or two. */
const spelledSql = (path: string) => `lower(normalize(replace(${path}, chr(92), '/'), NFC))`;
export const namesOneSql = (path: string) => `${spelledSql(path)} IN (SELECT ${spelledSql('p')} FROM unnest($1::text[]) p)`;

/** Which of the paths a `files` row or a kept copy names. `spelled`: also under another spelling, which a file on disk answers to. */
async function stillNeeded(tx: Sql, paths: readonly string[], spelled = false): Promise<Set<string>> {
  if (!paths.length) return new Set();
  const { blobsNoCopyNeeds } = await import('./kept-pages.ts');
  const used = new Set(await listFilesInUse(tx.executeRaw.bind(tx), paths)), free = new Set(await blobsNoCopyNeeds(tx, paths));
  const needed = new Set(paths.filter(path => used.has(path) || !free.has(path)));
  if (spelled) {
    const key = (path: string) => path.replaceAll('\\', '/').normalize('NFC').toLowerCase();
    const named = new Set((await tx.executeRaw<{ path: string }>(`SELECT storage_path AS path FROM files WHERE ${namesOneSql('storage_path')}
      UNION SELECT data->>'storage_path' FROM kept_page_rows WHERE tbl = 'files' AND ${namesOneSql("data->>'storage_path'")}`, [[...paths]])).map(row => key(row.path)));
    for (const path of paths) if (named.has(key(path))) needed.add(path);
  }
  return needed;
}

/** This login can't see the kept copies, so it can't tell which files they need. */
const copiesUnseen = async (tx: Sql) => (await keptCopyRights(tx))?.readable === false;

/** Changes whenever the object at the path is replaced; null where the storage can't say. */
async function objectVersion(storage: StorageBackend, path: string): Promise<string | null> {
  const head = await storage.headMeta?.(path);
  return head ? JSON.stringify(head) : null;
}

/** Until the transaction ends, no upload records these paths and no purge deletes their files. */
export async function lockStoredFiles(tx: Sql, paths: readonly string[]): Promise<void> {
  const keys = [...new Set(paths.map(path => path.replaceAll('\\', '/').normalize('NFC').toLowerCase()))].sort();
  for (const key of keys) await tx.executeRaw('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`gbrain:stored-file:${key}`]);
}

/**
 * Records an upload (`record`) once its object is certain to stay: a purge may have deleted an object this upload found
 * there, and of two uploads that replace a file at once only the one whose bytes are stored may write the row.
 */
export async function recordUpload<T>(engine: Pick<BrainEngine, 'transaction'>, storage: StorageBackend, upload: { path: string; hash: string; replaces: boolean }, record: (tx: BrainEngine) => Promise<T>): Promise<T> {
  const { path, hash, replaces } = upload;
  const version = () => objectVersion(storage, path);
  const ours = async () => await storage.exists(path) && (await hashStoredObject(storage, path)).sha256 === hash;
  const before = replaces ? await version() : null, checked = before !== null && await ours();
  return engine.transaction(async tx => {
    await lockStoredFiles(tx, [path]);
    if (!(replaces ? checked ? await version() === before : await ours() : await storage.exists(path))) throw opError('storage_error',
      `Another upload replaced ${path}, or a purge deleted it, before this upload was recorded, so this one recorded nothing.`, 'Upload the file again.');
    return record(tx);
  });
}

/** Takes back an object an upload stored but could not record, unless its bytes are others by now or a page or a kept copy names it. */
export async function takeBackUpload(engine: Pick<BrainEngine, 'transaction'>, storage: StorageBackend, path: string, hash: string): Promise<void> {
  try {
    await engine.transaction(async tx => {
      await lockStoredFiles(tx, [path]);
      if (!await isStoragePathUnrecorded(tx, path) || await copiesUnseen(tx) || (await stillNeeded(tx, [path], true)).size) return;
      if ((await hashStoredObject(storage, path)).sha256 === hash) await storage.delete(path);
    });
  } catch { // silent-read-ok: best-effort cleanup while the caller throws the error that stopped the upload
  }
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

const ASKED_AT_ONCE = 16;
/** Where this brain stores files now. A file it stored elsewhere is not the one at that path here. */
function storedHere(ctx: StorageContext, mark: Mark): boolean {
  const now = (isEmbeddedEngine(ctx.engine) ? embeddedSettingsRecord(ctx.engine)?.storage : (ctx.config as { storage?: unknown } | undefined)?.storage) as { backend?: string; prefix?: string } | undefined;
  return mark.storage === now?.backend && (mark.prefix ?? '') === (now?.prefix ?? '');
}

/**
 * Deletes attached files after the rows that named them are gone. `left`: it could not. `unsure`: the file at the path is not
 * known to be the attached one (other bytes, another storage, nothing recorded), so it stays.
 */
async function deleteStoredFiles(ctx: StorageContext, paths: readonly string[], owed: ReadonlyMap<string, { file: OwedFile }>): Promise<{ left: string[]; unsure: string[] }> {
  const left: string[] = [], unsure: string[] = [];
  if (!paths.length) return { left, unsure };
  let storage: StorageBackend;
  try { storage = await openStorage(ctx); } catch { return { left: [...paths], unsure }; }
  const embedded = isEmbeddedEngine(ctx.engine);
  for (let at = 0; at < paths.length; at += ASKED_AT_ONCE) {
    const sure: string[] = [], versions = new Map<string, string | null>();
    await Promise.all(paths.slice(at, at + ASKED_AT_ONCE).map(async path => {
      try {
        if (!await storage.exists(path)) { if (embedded) left.push(path); return; }
        const marks = (owed.get(path)?.file.marks ?? []).filter(mark => storedHere(ctx, mark));
        if (marks.length) versions.set(path, await objectVersion(storage, path));
        const hash = marks.length ? (await hashStoredObject(storage, path)).sha256 : null;
        (marks.some(mark => mark.hash === hash) ? sure : unsure).push(path);
      } catch { left.push(path); }
    }));
    if (!sure.length) continue;
    const failed: string[] = [], replaced: string[] = [];
    try {
      await ctx.engine.transaction(async tx => {
        await lockStoredFiles(tx, sure);
        const needed = await stillNeeded(tx, sure, true);
        await Promise.all(sure.filter(path => !needed.has(path)).map(async path => {
          try { if (await objectVersion(storage, path) === versions.get(path)) await storage.delete(path); else replaced.push(path); } catch { failed.push(path); }
        }));
      });
      left.push(...failed); unsure.push(...replaced);
    } catch { left.push(...sure); }
  }
  return { left, unsure };
}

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

type Owed = Map<string, { file: OwedFile; at: string }>;
/** What the transactions that dropped these paths recorded; without `paths`, everything still recorded. */
async function readOwed(engine: Sql, paths?: readonly string[]): Promise<Owed> {
  const rows = await engine.executeRaw<{ file: OwedFile; at: string }>(`SELECT completed_keys->0 AS file, updated_at::text AS at FROM op_checkpoints
    WHERE op = '${OWED_OP}' AND ($1::text[] IS NULL OR fingerprint IN (SELECT encode(sha256(convert_to(p, 'UTF8')), 'hex') FROM unnest($1::text[]) p)) ORDER BY fingerprint`, [paths ? [...paths] : null]);
  return new Map(rows.map(row => [row.file.path, row]));
}
async function forgetOwed(engine: Sql, owed: Owed, left: readonly string[]): Promise<void> {
  const done = [...owed.values()].filter(({ file }) => !left.includes(file.path));
  if (done.length) await engine.executeRaw(`DELETE FROM op_checkpoints o USING unnest($1::text[], $2::text[]) AS d(path, at)
    WHERE o.op = '${OWED_OP}' AND o.fingerprint = encode(sha256(convert_to(d.path, 'UTF8')), 'hex') AND o.updated_at::text = d.at`, [done.map(({ file }) => file.path), done.map(({ at }) => at)]);
}

/** After the transaction that took the rows out and recorded them: deletes the attached files, except one another page has attached or a kept copy needs since, and looks which of the others are still there. */
export async function settleDroppedFiles(ctx: StorageContext, sourceId: string, files: SortedFiles): Promise<{ left: string[]; kept: KeptFiles }> {
  const paths = [...files.blobs, ...files.blobs_kept, ...files.folder_files];
  if (!paths.length) return { left: [], kept: { stored: [], folder: [] } };
  if (await copiesUnseen(ctx.engine)) return { left: files.blobs, kept: { ...await stillStored(ctx, files.blobs_kept), folder: files.folder_files } };
  const needed = await stillNeeded(ctx.engine, paths), free = (some: readonly string[]) => some.filter(path => !needed.has(path));
  const root = files.folder_files.length ? await ctx.engine.readPurgeReceiptSourcePath(sourceId) : null;
  const owed = await readOwed(ctx.engine, paths);
  const { left, unsure } = await deleteStoredFiles(ctx, free(files.blobs), owed);
  const kept = { ...await stillStored(ctx, [...free(files.blobs_kept), ...unsure]), folder: free(files.folder_files).filter(path => !root || existsSync(join(root, path))) };
  await forgetOwed(ctx.engine, owed, left);
  return { left, kept };
}

/** Settles every file still recorded and says on stderr which stayed. Call it after a commit that dropped files: what is gone stays gone, so it never throws. */
export async function settleOwedFiles(engine: BrainEngine): Promise<void> {
  try { await settleOwed(engine); } catch (error) {
    console.error(`[gbrain] The stored files of what was removed could not all be checked (${error instanceof Error ? error.message : String(error)}). The next purge tries again.`);
  }
}

async function settleOwed(engine: BrainEngine): Promise<{ left: string[]; kept: string[] }> {
  const all = { left: [] as string[], kept: [] as string[] }, owed = await readOwed(engine);
  if (!owed.size) return all;
  const { loadConfig } = await import('../config.ts');
  const ctx = { engine, config: loadConfig() ?? { engine: engine.kind } } as StorageContext, say = (text: string) => console.error(`[gbrain] ${text}`);
  for (const [sourceId, files] of Map.groupBy([...owed.values()].map(({ file }) => file), file => file.source_id)) {
    const asked = files.filter(file => file.keep).map(file => file.path), rest = files.filter(file => !file.keep);
    if (asked.length) {
      const { stored } = await stillStored(ctx, asked);
      if (stored.length) say(`--keep-storage left ${stored.length === 1 ? 'a file' : `${stored.length} files`} of source ${sourceId} in the file storage: ${named(stored)}. To delete ${stored.length === 1 ? 'it' : 'them'} later, run ${removeCommand(stored)}.`);
      all.kept.push(...stored);
      await forgetOwed(engine, new Map(asked.map(path => [path, owed.get(path)!])), []);
    }
    const of = (kind: keyof SortedFiles) => rest.filter(file => file.kinds.includes(kind)).map(file => file.path);
    const { left, kept } = await settleDroppedFiles(ctx, sourceId, { blobs: of('blobs'), blobs_kept: of('blobs_kept'), folder_files: of('folder_files') });
    if (left.length) say(`Not deleted from storage: ${named(left)}. The next purge tries again.`);
    const { said, next } = describeKeptFiles(kept);
    if (said.length) say([...said, ...next].join(' '));
    // `delete_page --status` names what its purge could not delete, until a later one did.
    const settled = of('blobs').filter(path => !left.includes(path));
    if (settled.length) await engine.executeRaw(`UPDATE config SET value = COALESCE((SELECT jsonb_agg(p) FROM jsonb_array_elements_text(value::jsonb) p WHERE p <> ALL($1::text[])), '[]')::text
      WHERE CASE WHEN starts_with(key, 'purge_page.files_left.') THEN value::jsonb ?| $1::text[] ELSE false END`, [settled]);
    all.left.push(...left); all.kept.push(...kept.stored);
  }
  return all;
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
