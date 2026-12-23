/**
 * #13300: the tags a note lost in a checkout nothing on this host commits (foreignCheckout). A managed import keeps the
 * page's stored tags and, in a checkout gbrain commits, writes them back into the file. Here it leaves the file alone, so
 * a tag the user took out would stay on the page only, until the next write put it back into their note.
 *
 * A stored tag is taken out only on proof that the note had it: the page's own last write rendered it into the file, or a
 * version of the file that sync imported lists it. A tag the note never had (enrichment, an import from another path)
 * stays on the page. `checked` goes into the import record (`tags_checked`): a `--full` reads a tagged page again until it
 * is there, and later imports need no earlier versions of the file.
 */
import { isAbsolute } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import { bodyUnread, isSegmentedPage } from '../page-body/page-shape.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { sha256 } from './digest.ts';
import { gitBytes } from './pending-import.ts';
import { pathBlobHistories, readBlobs } from './sync-git-stream.ts';
import { readSyncImportProvenance } from './sync-holds.ts';
import { gbrainWroteHeldBytes } from './unimported-file.ts';

const HISTORY_DEPTH = 20, HISTORY_MS = 3_000, BLOB_BYTES = 4 * 1024 * 1024;

export async function tagsFileLost(engine: BrainEngine, input: {
  sourceId: string; incarnation: string; root: string; path: string; commit: string; base: PageSnapshot; fileTags: readonly string[];
}): Promise<{ lost: string[]; checked: boolean }> {
  const { base, root } = input, page = base.page;
  const missing = base.tags.filter(tag => !input.fileTags.includes(tag));
  if (!missing.length) return { lost: [], checked: true };
  if (!bodyUnread(page) && !isSegmentedPage(page) && await gbrainWroteHeldBytes(engine, { source_id: input.sourceId, slug: page.slug, page_id: Number(page.id),
    raw_file_hash: sha256(serializePageToMarkdown(page, base.tags)) }, { revisionOnly: base.revision })) return { lost: missing, checked: true };
  const record = await readSyncImportProvenance(engine, input.sourceId, input.incarnation, Number(page.id));
  if (!record) return { lost: [], checked: false };
  const had = new Set<string>();
  const read = async (oids: ReadonlyArray<string | null | undefined>) => {
    const blobs = await readBlobs(root, [...new Set(oids.filter(oid => typeof oid === 'string'))], BLOB_BYTES).catch(() => new Map<string, Buffer>());
    for (const blob of blobs.values()) for (const tag of parseMarkdown(blob.toString('utf8'), `${page.slug}.md`).tags) had.add(tag);
  };
  await read([record.blob_oid, record.disk_blob_oid]);
  let checked = record.tags_checked === true || missing.every(tag => had.has(tag));
  // An import by an older version kept the tags the file had lost: only the file's earlier versions can tell.
  if (!checked && record.revision === base.revision) {
    const versions = await earlierVersions(root, input.path, input.commit).catch(() => null);
    if (versions) { await read(versions); checked = true; }
  }
  return { lost: missing.filter(tag => had.has(tag)), checked };
}

async function earlierVersions(root: string, path: string, commit: string): Promise<string[]> {
  const [top = '', prefix = ''] = (await gitBytes(root, ['rev-parse', '--show-toplevel', '--show-prefix'])).toString('utf8').split('\n');
  if (!isAbsolute(top)) return [];
  const gitPath = prefix + path.split('\\').join('/');
  return (await pathBlobHistories(top, commit, [gitPath], HISTORY_DEPTH, undefined, { deadline: Date.now() + HISTORY_MS })).get(gitPath) ?? [];
}
