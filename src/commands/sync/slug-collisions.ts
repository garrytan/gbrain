/**
 * #12522: two files of one source whose paths give the same page name. The page belongs to the file it records; the other
 * is skipped, named by every sync, and imported once that file is gone or either one is renamed.
 */
import { isImageFilePath } from '../../core/import-file.ts';
import type { BrainEngine } from '../../core/engine.ts';
import type { SyncSlugCollision } from '../../core/persistence/sync-discovery.ts';
import { resolveSlugForPath, type SyncManifest } from '../../core/sync.ts';

/** The page name of each path, with the paths that give it. */
export function pathsBySlug(paths: Iterable<string>): Map<string, string[]> {
  const bySlug = new Map<string, string[]>();
  for (const path of paths) {
    const slug = isImageFilePath(path) ? path.toLowerCase() : resolveSlugForPath(path);
    if (slug) bySlug.set(slug, [...(bySlug.get(slug) ?? []), path]);
  }
  return bySlug;
}

/** The file each live page records, by page name. */
async function recordedFiles(engine: BrainEngine, sourceId: string, slugs: string[]): Promise<Map<string, string | null>> {
  const files = new Map<string, string | null>();
  for (const slug of slugs) {
    const page = await engine.getPage(slug, { sourceId });
    if (page) files.set(slug, page.source_path ?? null);
  }
  return files;
}

/** The files skipped because another of the source's files has their page. */
export async function skippedForSlug(engine: BrainEngine, sourceId: string, files: Iterable<string>): Promise<SyncSlugCollision[]> {
  const shared = [...pathsBySlug(files)].filter(([, paths]) => paths.length > 1);
  const recorded = await recordedFiles(engine, sourceId, shared.map(([slug]) => slug));
  return shared.flatMap(([slug, paths]) => {
    const kept = recorded.get(slug);
    return kept && paths.includes(kept) ? [{ slug, kept, skipped: paths.filter(path => path !== kept) }] : [];
  });
}

/**
 * #12509: no later Git delta names a skipped file. So a run that deletes or renames away a page's file also adds the
 * source's other files with that page name (`added`), unless a file that stays has the page. `edited` are such files the
 * delta already names. Neither may take over what is saved on the gone file's page (`holdWaitingFile`).
 */
export async function skippedFilesOfFreedSlugs(engine: BrainEngine, sourceId: string, filtered: SyncManifest, files: () => Promise<string[]>): Promise<{ added: string[]; edited: string[] }> {
  const gone = new Set([...filtered.deleted, ...filtered.renamed.map(rename => rename.from)]);
  const freed = pathsBySlug(gone);
  if (freed.size === 0) return { added: [], edited: [] };
  const named = new Set([...gone, ...filtered.added, ...filtered.modified, ...filtered.renamed.map(rename => rename.to)]);
  const waiting = [...pathsBySlug((await files()).filter(path => !named.has(path)))].filter(([slug]) => freed.has(slug));
  const recorded = await recordedFiles(engine, sourceId, waiting.map(([slug]) => slug));
  const added = waiting.flatMap(([slug, paths]) => {
    const file = recorded.get(slug);
    return file === undefined || (file !== null && gone.has(file)) ? paths : [];
  });
  return { added, edited: [...pathsBySlug(filtered.modified)].flatMap(([slug, paths]) => freed.has(slug) ? paths : []) };
}
