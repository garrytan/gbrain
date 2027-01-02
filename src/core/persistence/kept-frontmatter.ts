import { readFileSync } from 'node:fs';
import { dataFrontmatter, dumpFrontmatterYaml, loadBoundedYaml } from '../data-frontmatter.ts';
import { leaves, withDigitsOf } from '../exact-json.ts';
import { comparableFrontmatter, frontmatterBodyOffset, parseMarkdown, parseMarkdownHead, serializePageToMarkdown, type ParseOpts } from '../markdown.ts';
import { opError } from '../ops/contract.ts';
import { digest } from './digest.ts';
import { fileContentHash } from './large-file.ts';
import { secretOnlyInRawText } from './kept-import-file.ts';

const HEAD = /^(\uFEFF?---\r?\n)([\s\S]*?\r?\n)(---[ \t]*\r?\n)/;
const KEY_LINE = /^("(?:[^"\\]|\\.)*"|'(?:[^']|'')*'|(?!-(?:\s|$))[^\s#"'][^\n]*?)[ \t]*:(?=\s|$)/;

/**
 * #13043: what a write publishes over a canonical file that holds its page. `content` is gbrain's rendering of the page after
 * the write; the file's own frontmatter stays as the person wrote it (comments, key order, `02134`, `1.10`, dates, quoting)
 * and only the keys the write changes, adds or removes take their lines from the rendering. The body is the rendering's, so
 * its line endings are too. The rendering is published whole when the file has no frontmatter block or one gbrain printed, when the result would
 * not read back as exactly `content`, and when a comment holds what looks like a key: gbrain's own commit skips the secret
 * scan. Over a file this already wrote it gives the same bytes back, so a replay and the Git effect find what was published.
 */
export function keepFrontmatter(slug: string, fileText: string, content: string, activePack?: ParseOpts['activePack']): string {
  content = withFileDigits(fileText, content);
  const file = HEAD.exec(fileText), rendered = HEAD.exec(content);
  if (!file || !rendered || file[0] === rendered[0]) return content;
  const read = (text: string) => ({ page: parseMarkdown(text, slug, { activePack }), raw: parseMarkdownHead(text).frontmatter });
  const before = read(fileText), wanted = read(content);
  if (HEAD.exec(serializePageToMarkdown({ ...before.page, compiled_truth: '', timeline: '' } as never, before.page.tags))?.[0] === file[0]) return content;
  // `type`, `title` and `tags` compare as the page reads them, so `type: Person` stays; one the file leaves out is written.
  const value = ({ page, raw }: ReturnType<typeof read>, key: string) => digest(raw[key] === undefined ? { absent: true }
    : key === 'tags' ? [...new Set(page.tags)].sort() : key === 'type' || key === 'title' ? page[key] : raw[key]);
  const changed = [...new Set([...Object.keys(before.raw), ...Object.keys(wanted.raw)])].filter(key => value(before, key) !== value(wanted, key)
    && !(wanted.raw[key] === undefined && (key === 'slug' || (key === 'tags' && !before.page.tags.length))));
  const blocks = keyBlocks(file[2]!.replace(/\r\n/g, '\n')), source = keyBlocks(rendered[2]!);
  if (!blocks || !source) return content;
  for (const key of changed) {
    const at = blocks.findIndex(block => block.key === key), next = source.find(block => block.key === key);
    if (at < 0) { if (next) blocks.push({ ...next, after: '' }); } else blocks[at]!.lines = next?.lines ?? '';
  }
  const head = file[1]!.replace('\r\n', '\n') + blocks.map(block => block.lines + block.after).join('') + file[3]!.replace('\r\n', '\n');
  if (secretOnlyInRawText(head, rendered[0])) return content;
  const kept = head + content.slice(rendered[0].length), result = read(kept).page;
  const reading = (page: typeof result) => digest([page.type, page.title, [...new Set(page.tags)].sort(), comparableFrontmatter(page.frontmatter), page.compiled_truth, page.timeline ?? '']);
  return reading(result) === reading(wanted.page) ? kept : content;
}

/**
 * `content`, a page's rendering, with the long numbers of the file it replaces wherever it has them rounded: gbrain once stored them as JavaScript
 * numbers, which keep about 16 digits, so the file can be the only place that still has all of them.
 */
export function withFileDigits(fileText: string, content: string): string {
  if (!/\d{16}/.test(fileText.slice(0, frontmatterBodyOffset(fileText)))) return content;
  let own: Record<string, unknown>, data: Record<string, unknown>;
  try { [own, data] = [parseMarkdownHead(fileText).frontmatter, parseMarkdownHead(content).frontmatter]; } catch { return content; } // silent-read-ok: a head that can't be read has no digits to keep, and the write's own parse refuses it
  const exact = withDigitsOf(own, data);
  if (exact === data) return content;
  const head = HEAD.exec(content), blocks = head && keyBlocks(head[2]!);
  if (blocks) {
    for (const block of blocks) if (block.key !== null && exact[block.key] !== data[block.key]) block.lines = dumpFrontmatterYaml({ [block.key]: exact[block.key] });
    const text = head[1]! + blocks.map(block => block.lines + block.after).join('') + head[3]! + content.slice(head[0].length);
    if (digest(parseMarkdownHead(text).frontmatter) === digest(exact)) return text;
  }
  return dataFrontmatter.stringify('', exact) + content.slice(frontmatterBodyOffset(content));
}

/**
 * Stops a write of `content` that would leave a rounded number in the file where it isn't certain which of its right ones it was. `stored` is the page as the database
 * has it: where that has none of them rounded, its reader saw them whole, and a round number means itself. Not so in an `earlier` version of the page, which nobody typed.
 */
export function assertNumbersKept(slug: string, fileText: string, stored: Record<string, unknown>, content: string, earlier: boolean): void {
  if (!/\d{16}/.test(fileText.slice(0, frontmatterBodyOffset(fileText)))) return;
  let own: Record<string, unknown>, data: Record<string, unknown>;
  try { [own, data] = [parseMarkdownHead(fileText).frontmatter, parseMarkdownHead(content).frontmatter]; } catch { return; } // silent-read-ok: as in withFileDigits
  const row = comparableFrontmatter(stored), exact = [...leaves(withDigitsOf(comparableFrontmatter(own), row, () => undefined))], rounded = new Set([...leaves(row)].filter((item, at) => String(item) !== String(exact[at])).map(Number));
  if (withDigitsOf(own, data, item => earlier || rounded.has(Number(item)) ? undefined : item) === data) return;
  throw opError('invalid_params', `Nothing was saved: an older gbrain rounded long numbers of ${slug} in the database, and it isn't certain which number of the page's file this change means. Run gbrain repair long-numbers on the brain's machine: it shows which numbers it would put right, and does it with --apply. Then read the page again and make the change. Without access to that machine, send the page with the whole numbers in quotes, if you or the user know them: that is saved at once.`,
    'Ask the user to run gbrain repair long-numbers, then read the page again and make the change. If you know the whole numbers, you can send them now, in quotes, with a new request_id.');
}

/** The hash of what a write of `content` publishes over the file at `path`. */
export const keptFileHash = (slug: string, path: string, content: string): string => fileContentHash(keepFrontmatter(slug, readFileSync(path, 'utf8'), content));

interface KeyBlock { key: string | null; lines: string; after: string }

/** A frontmatter block's top-level keys, each with its own lines and the blank and comment lines that follow them. */
function keyBlocks(block: string): KeyBlock[] | null {
  const blocks: KeyBlock[] = [{ key: null, lines: '', after: '' }];
  for (const line of block.split(/(?<=\n)/)) {
    const last = blocks[blocks.length - 1]!, key = KEY_LINE.exec(line)?.[1];
    if (key) {
      try { blocks.push({ key: String(/^["']/.test(key) ? loadBoundedYaml(key) : key), lines: line, after: '' }); } catch { return null; }
    } else if (/^(?:\s*$|#)/.test(line)) last.after += line;
    else { last.lines += last.after + line; last.after = ''; }
  }
  return blocks;
}

/** Whether the file at `path` shows a secret that `content`, the page as gbrain renders it, does not. */
export const fileShowsMoreSecrets = (path: string, content: string): boolean => secretOnlyInRawText(readFileSync(path, 'utf8'), content);
