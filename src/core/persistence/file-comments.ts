/**
 * #13300: the `#` comments a person writes in a note's frontmatter. The page doesn't hold them and a write replaces the file
 * with a render of the page, so a comment that isn't in the file's version at HEAD either would be gone for good. Such a
 * write is refused until the note is committed.
 */
import { FrontmatterLanguageError, parseDataFrontmatter, scanDataFrontmatter } from '../data-frontmatter.ts';
import { parseMarkdown } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { digest } from './digest.ts';
import { FileBytes } from './large-file.ts';
import { headBlob } from './pending-import.ts';
import { sourceDbOnlyVerdict } from './source-storage.ts';
import { readBlobs } from './sync-git-stream.ts';

/** Of a file read in pieces, how much is searched for the block. */
const HEAD_BYTES = 1024 * 1024, BLOB_BYTES = 256 * 1024 * 1024;

/**
 * The blank lines `parseMarkdown` skips before the opening line (stripLeadingBlanksBeforeFence in markdown.ts, a public entry
 * that doesn't export it). One `\s*` for all of them: a group per line stops matching in Bun at about a million lines.
 */
const BLANKS_BEFORE_FENCE = /^[ \t\r]*\n(?:\s*\n)?(?=[^\S\n]*---[^\S\n]*(?:\n|$))/;

/** The YAML block `parseMarkdown` finds, null without one (or one in a language it doesn't read). */
function yamlBlock(text: string): string | null {
  try {
    const { fenced } = scanDataFrontmatter(text.replace(BLANKS_BEFORE_FENCE, ''));
    return fenced && fenced.language !== 'json' ? fenced.block : null;
  } catch (error) { if (error instanceof FrontmatterLanguageError) return null; throw error; }
}

/**
 * The block's comments: a `#` starts one when the block reads the same without the rest of its line, as YAML (which keeps
 * two tags apart that the page counts as one) and as a page.
 */
function comments(block: string | null, slug: string): string[] {
  if (!block?.includes('#')) return [];
  const read = (part: string) => {
    const text = `---\n${part}\n---\n`, page = parseMarkdown(text, slug);
    let data: unknown = null;
    // silent-read-ok: a block only parseMarkdown can read (it quotes `a: b: c`) is compared by its page alone
    try { data = parseDataFrontmatter(text).data; } catch { data = null; }
    return digest([data, page.frontmatter, page.slug, page.title, page.type, page.tags]);
  };
  const whole = read(block), found: string[] = [];
  for (let at = block.indexOf('#'); at >= 0;) {
    const rest = /^[^\r\n]*/.exec(block.slice(at))![0], comment = read(block.slice(0, at) + block.slice(at + rest.length)) === whole;
    if (comment) found.push(rest.trim());
    at = block.indexOf('#', at + (comment ? rest.length : 1));
  }
  return found;
}

/** Refuses a write over `before`, a file that holds its page, while its frontmatter has a comment HEAD's version of it doesn't. */
export async function assertCommentsCommitted(at: { root: string; path: string; slug: string; sourceId: string }, before: Buffer | FileBytes): Promise<void> {
  const block = yamlBlock(Buffer.from(before instanceof FileBytes ? before.subarray(0, HEAD_BYTES) : before).toString('utf8'));
  if (!block?.includes('#') || sourceDbOnlyVerdict(at.root, at.slug) === true || await headBlob(at.root, at.root) === null) return;
  const oid = await headBlob(at.root, at.path);
  const held = oid ? (await readBlobs(at.root, [oid], BLOB_BYTES, BLOB_BYTES)).get(oid) : undefined;
  // The text itself, never Git's own comparison: that runs clean filters, which can leave a comment out of the commit.
  const heldBlock = held ? yamlBlock(held.toString('utf8')) : null;
  if (heldBlock === block) return;
  const committed = comments(heldBlock, at.slug);
  for (const comment of comments(block, at.slug)) {
    const found = committed.indexOf(comment);
    if (found >= 0) { committed.splice(found, 1); continue; }
    throw opError('source_changed', 'The canonical file has a comment in its frontmatter that was never committed, and this write would erase it.',
      `The page does not hold the # comments of a file's frontmatter, so nothing was written to ${at.slug} in source ${at.sourceId}. Commit the file, or move the comment into the note's text and sync, then retry with a new request_id.`,
      { detail: 'uncommitted_comment' });
  }
}
