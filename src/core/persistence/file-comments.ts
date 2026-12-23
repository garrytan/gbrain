/**
 * #13300: the `#` comments a person writes in a note's frontmatter. The page doesn't hold them, so a file rendered from the
 * page has none. A write over a file that holds its page keeps the file's own frontmatter lines for every key it leaves as
 * it is. A comment it would still drop, in a value it changes, has to be in the file's version at HEAD: otherwise nothing
 * could bring it back, and the write is refused.
 */
import { FRONTMATTER_CLOSE_RE } from '../data-frontmatter.ts';
import { parseMarkdown, type ParseOpts } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { digest } from './digest.ts';
import { FileBytes, type StreamedFileContent } from './large-file.ts';
import { headBlob } from './pending-import.ts';
import { sourceDbOnlyVerdict } from './source-storage.ts';
import { readBlobs } from './sync-git-stream.ts';

const MAY_COMMENT = /(?:^|\s)#/;
/** A frontmatter block is read from at most this much of a file. */
const HEAD_BYTES = 1024 * 1024, BLOB_BYTES = 256 * 1024 * 1024;
type Read = (head: string) => Record<string, unknown>;

/** The frontmatter lines, fences included, and what follows them, found as the Markdown reader finds them (a BOM, blank lines before the block, `---yaml`). */
function split(text: string): { lines: string[]; body: string } | null {
  const lifted = text.replace(/^\uFEFF/, '').replace(/^(?:[ \t\r]*\n)+/, ''), opening = /^---([^\r\n]*)\r?\n/.exec(lifted);
  if (!opening || !['', 'yaml', 'yml'].includes(opening[1]!.trim().toLowerCase())) return null;
  const rest = lifted.slice(opening[0].length), closing = FRONTMATTER_CLOSE_RE.exec(rest);
  return closing && { lines: ['---\n', ...rest.slice(0, closing.index).split(/(?<=\n)/), '---\n'], body: rest.slice(closing.index + closing[0].length) };
}

/** A `#` starts a comment when the block reads the same without the rest of its line. */
function comments(text: string, read: Read): string[] {
  const lines = split(text)?.lines ?? [];
  if (!lines.some(line => MAY_COMMENT.test(line))) return [];
  const whole = digest(read(lines.join('')));
  return lines.flatMap((line, at) => {
    for (const { index } of line.matchAll(/(?<=^|\s)#/g)) {
      if (digest(read([...lines.slice(0, at), `${line.slice(0, index).trimEnd()}\n`, ...lines.slice(at + 1)].join(''))) === whole) return [line.slice(index).trim()];
    }
    return [];
  });
}

/** Of `some`, what `others` doesn't have as often. */
function without(some: readonly string[], others: readonly string[]): string[] {
  const rest = [...others];
  return some.filter(one => { const at = rest.indexOf(one); if (at >= 0) rest.splice(at, 1); return at < 0; });
}

/** Lines by top-level key; a comment or blank line between keys stands alone. */
function byKey(lines: readonly string[]): Array<{ key: string | null; text: string }> {
  const entries: Array<{ key: string | null; text: string }> = [];
  for (const line of lines.slice(1, -1)) {
    const key = /^(?:"([^"]+)"|'([^']+)'|([^\s#'"-][^:]*?))[ \t]*:(?=\s|$)/.exec(line);
    if (key) entries.push({ key: (key[1] ?? key[2] ?? key[3])!, text: line });
    else if (!entries.length || /^(?:#.*)?\r?\n$/.test(line)) entries.push({ key: null, text: line });
    else entries[entries.length - 1]!.text += line;
  }
  return entries;
}

/** `content` with the file's own lines for each key both read alike. */
function withFileLines(file: string, content: string, read: Read): string | null {
  const mine = split(file), next = split(content);
  if (!mine || !next) return null;
  const [old, now] = [read(mine.lines.join('')), read(next.lines.join(''))], [own, rendered] = [byKey(mine.lines), byKey(next.lines)];
  const kept = own.map(({ key, text }) => key === null || digest(old[key] ?? null) === digest(now[key] ?? null) ? text : rendered.find(entry => entry.key === key)?.text ?? '');
  const added = rendered.filter(({ key }) => key !== null && !own.some(entry => entry.key === key)).map(({ text }) => text);
  return [mine.lines[0], ...kept, ...added, mine.lines.at(-1), next.body].join('');
}

/**
 * The file a write publishes over `before`, which holds its page: `content`, the render, with the file's comments. A file
 * read in pieces, or a render that isn't one string, takes none in. `readsAs`: whether a text reads back as the render.
 */
export async function keepFileComments<T extends string | Uint8Array | StreamedFileContent>(at: { root: string; path: string; slug: string; sourceId: string; activePack?: ParseOpts['activePack'] },
  before: Buffer | FileBytes, content: T, readsAs: (text: string, render: string) => boolean): Promise<T | string> {
  const read: Read = head => { const page = parseMarkdown(head, at.slug, { activePack: at.activePack }); return { ...page.frontmatter, title: page.title, type: page.type, tags: [...page.tags].sort() }; };
  const headOf = (bytes: Pick<Uint8Array, 'subarray'> | FileBytes) => Buffer.from(bytes.subarray(0, HEAD_BYTES)).toString('utf8');
  const mine = comments(headOf(before), read);
  if (!mine.length) return content;
  const own = before instanceof Buffer && typeof content === 'string' ? withFileLines(before.toString('utf8'), content, read) : null;
  const next = own !== null && readsAs(own, content as string) ? own : content;
  const dropped = without(mine, typeof next === 'string' ? comments(next, read) : next instanceof Uint8Array ? comments(headOf(next), read) : []);
  if (!dropped.length || sourceDbOnlyVerdict(at.root, at.slug) === true || await headBlob(at.root, at.root) === null) return next;
  const oid = await headBlob(at.root, at.path), held = oid ? (await readBlobs(at.root, [oid], BLOB_BYTES, BLOB_BYTES)).get(oid) : undefined;
  if (without(dropped, held ? comments(headOf(held), read) : []).length) {
    throw opError('source_changed', 'The write would drop a comment from the frontmatter of the canonical file, and Git does not hold that comment.',
      `The frontmatter of ${at.slug}'s file in source ${at.sourceId} has a # comment that this write cannot keep (it changes the value beside it, or the page is stored in segments), and the comment was never committed, so nothing was written. Commit the file, or take the comment out, then retry with a new request_id.`,
      { detail: 'uncommitted_comment' });
  }
  return next;
}
