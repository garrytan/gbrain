/**
 * #13300: the `#` comments a person writes in a note's frontmatter. The page doesn't hold them and a write replaces the file
 * with a render of the page, so a comment that isn't in the file's version at HEAD either would be gone for good. Such a
 * write is refused until the note is committed.
 */
import { FrontmatterLanguageError, scanDataFrontmatter } from '../data-frontmatter.ts';
import { parseMarkdown, stripLeadingBlanksBeforeFence } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { digest } from './digest.ts';
import { FileBytes } from './large-file.ts';
import { headBlob } from './pending-import.ts';
import { sourceDbOnlyVerdict } from './source-storage.ts';
import { readBlobs } from './sync-git-stream.ts';

/** Of a file read in pieces, how much is searched for the block. */
const HEAD_BYTES = 1024 * 1024, BLOB_BYTES = 256 * 1024 * 1024;

/**
 * The comments of the block `parseMarkdown` finds. A `#` where YAML may start one (after a blank, a quote or a closed list)
 * does when the block reads the same without the rest of its line.
 */
function comments(text: string, slug: string): string[] {
  let fenced: ReturnType<typeof scanDataFrontmatter>['fenced'];
  try { fenced = scanDataFrontmatter(stripLeadingBlanksBeforeFence(text)).fenced; } catch (error) { if (error instanceof FrontmatterLanguageError) return []; throw error; }
  if (!fenced || fenced.language === 'json') return [];
  const { block } = fenced, found: string[] = [];
  const read = (part: string) => { const page = parseMarkdown(`---\n${part}\n---\n`, slug); return digest([page.frontmatter, page.slug, page.title, page.type, page.tags]); };
  let whole: string | undefined, end = 0;
  for (const { index } of block.matchAll(/(?<=^|[\s"'\]}])#/g)) {
    if (index < end) continue;
    const rest = /^[^\r\n]*/.exec(block.slice(index))![0];
    if (read(block.slice(0, index) + block.slice(index + rest.length)) !== (whole ??= read(block))) continue;
    found.push(rest.trim());
    end = index + rest.length;
  }
  return found;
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
