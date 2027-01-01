/**
 * Which folder a page's file came from, where its `source_uri` doesn't say: a converted document's note, and a page that
 * began as a captured note or a message and keeps that origin. A folder import names a page by the path inside the folder,
 * so a folder that moved keeps its pages, and two folders can hold different notes under one name (#14030).
 */
import type { BrainEngine } from './engine.ts';
import { anotherFolderRefusal, anotherNote, assertKeepsOtherFolder, pathUnderRoot } from './import-identity.ts';
import { settledWrite } from './settled-transaction.ts';
import { FOLDER_OF_PAGE, type Page } from './types.ts';

/** The folder last recorded for the page; a page imported before such rows were written has only the row of its import. */
export async function folderOfPage(engine: BrainEngine, sourceId: string, slug: string): Promise<string | null> {
  const [last] = await engine.executeRaw<{ folder: string }>(
    `SELECT source_ref AS folder FROM ingest_log WHERE source_id = $1 AND source_type IN ('directory', '${FOLDER_OF_PAGE}')
       AND pages_updated @> jsonb_build_array($2::text) ORDER BY source_type = '${FOLDER_OF_PAGE}' DESC, id DESC LIMIT 1`, [sourceId, slug]);
  return last?.folder ?? null;
}

/** Written before the page is, so that an import somebody stops, or a crash, leaves no page whose folder is unknown. */
export const recordFolder = (engine: BrainEngine, sourceId: string, slug: string, folder: string) => settledWrite(engine, eng => eng.logIngest({
  source_type: FOLDER_OF_PAGE, source_ref: folder, source_id: sourceId, pages_updated: [slug], summary: '' }));

/**
 * Before `gbrain import` writes a page that exists: with `keep`, a file that would replace the note of another folder is
 * refused. A page whose own origin is no file then belongs to this folder, also when `--fresh` lets it win.
 */
export async function claimPageForFolder(engine: BrainEngine, existing: Pick<Page, 'source_path' | 'source_uri' | 'deleted_at'> | null, slug: string, sourceId: string,
  folder: string | undefined, path: string | undefined, keep: boolean): Promise<void> {
  if (!existing || existing.deleted_at || folder === undefined || path === undefined) return;
  if (existing.source_uri?.startsWith('file://')) { if (keep) assertKeepsOtherFolder(existing, slug, sourceId, folder, path); return; }
  const input = pathUnderRoot(folder, path);
  if (!input) return;
  const last = await folderOfPage(engine, sourceId, slug);
  const before = last === null ? null : pathUnderRoot(last, path);
  const other = keep && before ? anotherNote(before, input) : null;
  if (other) throw anotherFolderRefusal(slug, sourceId, input, other);
  if (existing.source_uri && last !== folder) await recordFolder(engine, sourceId, slug, folder);
}
