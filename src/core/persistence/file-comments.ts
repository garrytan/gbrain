/**
 * #13300: the `#` comments a person writes in a note's frontmatter. The page doesn't hold them and a write replaces the file
 * with a render of the page, so a comment that isn't in the file's version at HEAD either would be gone for good. Such a
 * write is refused until the note is committed.
 */
import { scanDataFrontmatter } from '../data-frontmatter.ts';
import { parseMarkdown, stripLeadingBlanksBeforeFence } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { digest } from './digest.ts';
import { FileBytes } from './large-file.ts';
import { headBlob } from './pending-import.ts';
import { sourceDbOnlyVerdict } from './source-storage.ts';
import { readBlobs } from './sync-git-stream.ts';

/** Of a file read in pieces, how much is searched for the block. */
const HEAD_BYTES = 1024 * 1024, BLOB_BYTES = 256 * 1024 * 1024;

/** The comments of the block `parseMarkdown` finds. A `#` starts one when the block reads the same without the rest of its line. */
function comments(text: string, slug: string): string[] {
  const { fenced } = scanDataFrontmatter(stripLeadingBlanksBeforeFence(text));
  if (!fenced || fenced.language === 'json') return [];
  const lines = fenced.block.split(/(?<=\n)/);
  if (!lines.some(line => /(?:^|\s)#/.test(line))) return [];
  const read = (block: readonly string[]) => { const page = parseMarkdown(`---\n${block.join('')}---\n`, slug); return digest([page.frontmatter, page.slug, page.title, page.type, page.tags]); };
  const whole = read(lines);
  return lines.flatMap((line, at) => {
    for (const { index } of line.matchAll(/(?<=^|\s)#/g)) if (read(lines.with(at, `${line.slice(0, index).trimEnd()}\n`)) === whole) return [line.slice(index).trim()];
    return [];
  });
}

/** Refuses a write over `before`, a file that holds its page, while its frontmatter has a comment HEAD's version of it doesn't. */
export async function assertCommentsCommitted(at: { root: string; path: string; slug: string; sourceId: string }, before: Buffer | FileBytes): Promise<void> {
  const mine = comments(Buffer.from(before instanceof FileBytes ? before.subarray(0, HEAD_BYTES) : before).toString('utf8'), at.slug);
  if (!mine.length || sourceDbOnlyVerdict(at.root, at.slug) === true || await headBlob(at.root, at.root) === null) return;
  const oid = await headBlob(at.root, at.path), held = oid ? (await readBlobs(at.root, [oid], BLOB_BYTES, BLOB_BYTES)).get(oid) : undefined;
  const committed = held ? comments(held.toString('utf8'), at.slug) : [];
  for (const comment of mine) {
    const found = committed.indexOf(comment);
    if (found >= 0) { committed.splice(found, 1); continue; }
    throw opError('source_changed', "The canonical file has a comment in its frontmatter that was never committed, and this write would erase it.",
      `The page does not hold the # comments of a file's frontmatter, so nothing was written to ${at.slug} in source ${at.sourceId}. Commit the file, or move the comment into the note's text and sync, then retry with a new request_id.`,
      { detail: 'uncommitted_comment' });
  }
}
