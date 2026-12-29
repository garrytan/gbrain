/**
 * #13300: the tags a note lost in a checkout nothing on this host commits (foreignCheckout). A managed import keeps the
 * page's stored tags and, in a checkout gbrain commits, writes them back into the file. Here it leaves the file alone, so
 * a tag the user took out would stay on the page only, until the next write put it back into their note.
 *
 * A stored tag is taken out only on proof that the note had it: the last import read it there (the import record's
 * `file_tags`, which also knows an uncommitted file that Git never held), the page's own last write put it into the
 * file, or a version the file had since the page exists lists it. A tag the note never had (enrichment, an import from
 * another path) stays on the page. Once `checked`, the import records the file's tags: a `--full` reads a tagged page again
 * until they are there, and later imports need no earlier versions of the file.
 */
import type { BrainEngine } from '../engine.ts';
import { parseMarkdown } from '../markdown.ts';
import { isSegmentedPage } from '../page-body/page-shape.ts';
import { sealPageTextProjection } from '../page-state/projections.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { gitBytes } from './pending-import.ts';
import { sealSegmentedPage } from './segmented-apply.ts';
import { readBlobs } from './sync-git-stream.ts';
import { readSyncImportProvenance } from './sync-holds.ts';

const HISTORY_DEPTH = 20, HISTORY_MS = 3_000, BLOB_BYTES = 4 * 1024 * 1024;

export async function tagsFileLost(engine: BrainEngine, input: {
  sourceId: string; incarnation: string; root: string; path: string; commit: string; base: PageSnapshot; fileTags: readonly string[];
}): Promise<{ lost: string[]; checked: boolean }> {
  const { base, root } = input, page = base.page;
  const missing = base.tags.filter(tag => !input.fileTags.includes(tag));
  if (!missing.length) return { lost: [], checked: true };
  if (await ownWritePutTagsInFile(engine, input.sourceId, base)) return { lost: missing, checked: true };
  const record = await readSyncImportProvenance(engine, input.sourceId, input.incarnation, Number(page.id));
  if (!record) return { lost: [], checked: false };
  const had = new Set(record.file_tags);
  const read = async (oids: ReadonlyArray<string | null | undefined>): Promise<boolean> => {
    // silent-read-ok: unread versions answer false, so `checked` stays unset and a later sync --full reads the page again
    const blobs = await readBlobs(root, [...new Set(oids.filter(oid => typeof oid === 'string'))], BLOB_BYTES).catch(() => null);
    if (!blobs) return false;
    for (const blob of blobs.values()) for (const tag of parseMarkdown(blob.toString('utf8'), `${page.slug}.md`).tags) had.add(tag);
    return true;
  };
  if (!missing.every(tag => had.has(tag))) await read([record.blob_oid, record.disk_blob_oid]);
  let checked = record.file_tags !== undefined || missing.every(tag => had.has(tag));
  // An import by an older version kept the tags the file had lost: only the versions the file had since then can tell.
  if (!checked && record.revision === base.revision) {
    const versions = await versionsSince(root, input.path, input.commit, new Date(page.created_at)).catch(() => null);
    checked = !!versions && await read(versions);
  }
  return { lost: missing.filter(tag => had.has(tag)), checked };
}

/**
 * Whether the write that made the page's live revision published its file, with every tag of that revision in it. An import
 * can leave a stored tag out of the file (keptImportFile) and a label edit changes only the label lines, so neither tells.
 */
async function ownWritePutTagsInFile(engine: BrainEngine, sourceId: string, { page, revision }: PageSnapshot): Promise<boolean> {
  return (await engine.executeRaw(`SELECT 1 FROM persistence_requests r JOIN persistence_effects e ON e.request_id=r.id AND e.kind='git' AND e.revision=$4
    WHERE r.source_id=$1 AND r.slug=$2 AND (r.page_id IS NULL OR r.page_id=$3) AND e.data->>'expected_hash' IS NOT NULL
      AND (r.operation NOT IN ('submit_job','put_page') OR (r.intent IS NOT NULL AND r.intent->'label_edit' IS NULL
        AND COALESCE(r.intent->>'kind','') NOT IN ('managed_sync_import','managed_file_import')))
    LIMIT 1`, [sourceId, page.slug, Number(page.id), revision])).length > 0;
}

/** Takes the lost tags off the page. An import that writes nothing else saved no version of it, so the one that holds the tags is saved here. */
export async function takeLostTags(tx: BrainEngine, at: { source_id: string; slug: string }, lost: readonly string[], noop: boolean, preimage?: PageSnapshot | null): Promise<void> {
  const source = { sourceId: at.source_id };
  if (noop) await tx.createVersion(at.slug, preimage ? { ...source, preimage } : source);
  for (const tag of lost) await tx.removeTag(at.slug, tag, source);
}

/** Losing a tag moved the page's revision and left its text as it is, so text that was current stays current. */
export async function sealAfterTagsLost(tx: BrainEngine, at: { source_id: string; slug: string }, base: PageSnapshot | null | undefined, live: PageSnapshot | null): Promise<void> {
  if (!live || base?.page.text_projection_revision !== base?.revision) return;
  await (isSegmentedPage(live.page) ? sealSegmentedPage(tx, Number(live.page.id)) : sealPageTextProjection(tx, at.slug, at.source_id, live));
}

/** The file's blobs since the page exists, back to the commit that added the file, the one before each commit included: an older, deleted file at the path is no version of this page. */
async function versionsSince(root: string, path: string, commit: string, created: Date): Promise<string[]> {
  const log = await gitBytes(root, ['log', '--format=', '--raw', '--no-abbrev', '--no-renames', `--max-count=${HISTORY_DEPTH}`, `--since=${created.toISOString().slice(0, 19)}Z`,
    '--end-of-options', commit, '--', `:(literal)${path.split('\\').join('/')}`], AbortSignal.timeout(HISTORY_MS));
  const changes = [...log.toString('utf8').matchAll(/^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) /gm)].map(([, before, after]) => ({ before: before!, after: after! }));
  const added = changes.findIndex(change => /^0+$/.test(change.before));
  return (added < 0 ? changes : changes.slice(0, added + 1)).flatMap(change => [change.after, change.before]).filter(oid => /[^0]/.test(oid));
}
