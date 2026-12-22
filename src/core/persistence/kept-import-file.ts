import { sanitizeText } from '../batch-rows.ts';
import { comparableFrontmatter, parseMarkdown, resolveParsedSubtype, type ParseOpts } from '../markdown.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { scanText } from '../secret-scan.ts';
import { alignWithStored } from './align-stored.ts';
import { digest, sha256 } from './digest.ts';
import type { PreparedContentImport } from './prepared-import.ts';
import { readCanonicalAsImported } from './page-prepare.ts';
import { withoutSafetyAssessments } from './reconcile-safety.ts';

type ImportedPage = NonNullable<PreparedContentImport['parsedPage']>;
export interface KeptImport { sourcePath: string; slug: string; page: ImportedPage; tags: string[]; snapshot: PageSnapshot | null; activePack?: ParseOpts['activePack'];
  /** Whether this import infers a missing frontmatter block from the file's folder, as `gbrain import` does; a Git sync reads the note as it is. */
  infers: boolean }

/**
 * #13398: what an import publishes over a canonical file that already holds the bytes it imports. The person who wrote the
 * file keeps every byte of it: comments, key order, `02134`, `1.10`, dates, line endings, spacing and a missing frontmatter
 * block all stay. Only what the page holds and the file does not say is added in place: a tag the database alone has, and
 * the lines of a facts or takes table the import repaired or struck. An addition is made only when the edited text reads
 * back as exactly the page and drops nothing else the table says; otherwise, and for bytes that are not UTF-8, the file is
 * left as it is.
 */
export function keptImportFile(bytes: Buffer, input: KeptImport): Buffer | string {
  const text = bytes.toString('utf8');
  if (!Buffer.from(text).equals(bytes)) return bytes;
  const file = readImported(text, input), { page } = input;
  let tags = [...new Set(input.tags)].sort();
  // A tag an earlier `gbrain import` inferred from the folder of a note without frontmatter is in the page, but nobody set it.
  const inferred = input.infers ? [] : readImported(text, { ...input, infers: true }).tags;
  if (tags.every(tag => file.tags.includes(tag) || inferred.includes(tag))) tags = tags.filter(tag => file.tags.includes(tag));
  const wanted = digest(fields({ ...page, tags }));
  if (digest(fields(file)) === wanted) return bytes;
  let edited: string | null = text;
  for (const part of ['compiled_truth', 'timeline'] as const) edited = edited && replaceBody(edited, file[part] ?? '', page[part] ?? '');
  const missing = tags.filter(tag => !file.tags.includes(tag));
  if (edited && missing.length) edited = addTags(withFrontmatter(edited, input), missing);
  if (edited && digest(fields(readImported(edited, input))) === wanted) return edited;
  warnLeftAsItIs(input);
  return bytes;
}
const warnLeftAsItIs = ({ sourcePath, slug }: Pick<KeptImport, 'sourcePath' | 'slug'>) =>
  console.warn(`[import] ${sourcePath} was left as it is: page ${slug} differs from it, and the file could not be brought up to date without rewriting or losing other text in it. gbrain get ${slug} shows the page.`);

/**
 * Whether the raw text of a note shows a secret that gbrain's own rendering of it does not (one in a YAML comment). gbrain's
 * own commit skips the pre-push secret scan (#8896), so such a file is left for its owner to commit.
 */
export function secretOnlyInRawText(raw: string, rendered: string): boolean {
  const known = new Set(scanText(rendered).map(finding => finding.fingerprint));
  return scanText(raw).some(finding => !known.has(finding.fingerprint));
}

/**
 * `edited`, made from the text Git holds (`pinned`), with the line endings of the checkout file that differs from it only in
 * those (`eol=crlf`, `core.autocrlf`) and hashes to `rawHash`; null when the file mixes endings, so it is left as it is.
 */
export function withCheckoutLineEndings(edited: string, pinned: string, rawHash: string | null, file: Pick<KeptImport, 'sourcePath' | 'slug'>): string | null {
  if (sha256(pinned) === rawHash) return edited;
  for (const eol of ['\r\n', '\n']) if (sha256(pinned.replace(/\r?\n/g, eol)) === rawHash) return edited.replace(/\r?\n/g, eol);
  warnLeftAsItIs(file);
  return null;
}

/** The page `text` imports as over the stored page, read as import-file.ts reads it. */
function readImported(text: string, input: KeptImport): ImportedPage {
  const parsed = parseMarkdown((input.infers ? readCanonicalAsImported(text, input.sourcePath).content : text).replace(/^\uFEFF/, ''), `${input.slug}.md`, input.activePack ? { activePack: input.activePack } : {});
  if (input.snapshot) alignWithStored(parsed, input.snapshot.page, false, true, true);
  else resolveParsedSubtype(parsed, null);
  return { ...parsed, timeline: parsed.timeline ?? '' };
}

const fields = (page: ImportedPage) => ({ type: page.type, title: sanitizeText(page.title).trim(), body: sanitizeText(page.compiled_truth).trim(), timeline: sanitizeText(page.timeline ?? '').trim(),
  frontmatter: withoutSafetyAssessments(comparableFrontmatter(page.frontmatter)), tags: [...new Set(page.tags)].sort() });

/** `text` with the characters in which `from`, a run of it, differs from `to` replaced; null when `from` is not there exactly once or would lose text. */
function replaceBody(text: string, from: string, to: string): string | null {
  if (from === to) return text;
  const at = from ? text.indexOf(from) : -1;
  if (at < 0 || text.indexOf(from, at + 1) >= 0 || losesText(from, to)) return null;
  let start = 0, end = 0;
  while (start < Math.min(from.length, to.length) && from[start] === to[start]) start++;
  while (end < Math.min(from.length, to.length) - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
  return text.slice(0, at + start) + to.slice(start, to.length - end) + text.slice(at + from.length - end);
}

/**
 * Whether the lines in which `to` differs from `from` drop a line that is no table row, or a filled cell of a row that stays.
 * Striking a withdrawn fact and leaving out a purged one render the whole table again, without what its parser does not
 * read: a remark between the rows, a column the owner added (#13031).
 */
function losesText(from: string, to: string): boolean {
  const [before, after] = [from, to].map(text => text.split('\n').map(line => line.trim())) as [string[], string[]];
  let start = 0, end = 0;
  while (start < Math.min(before.length, after.length) && before[start] === after[start]) start++;
  while (end < Math.min(before.length, after.length) - start && before.at(-1 - end) === after.at(-1 - end)) end++;
  const kept = after.slice(start, after.length - end), cells = (line: string) => line.split('|').map(cell => cell.trim()).filter(Boolean);
  const changed = before.slice(start, before.length - end).filter(line => {
    const at = kept.indexOf(line);
    if (at >= 0) kept.splice(at, 1);
    return line && at < 0 && !line.includes('gbrain:');
  });
  const row = (line: string) => kept.find(other => other.startsWith('|') && cells(other)[0] === cells(line)[0]);
  return changed.some(line => !line.startsWith('|') || cells(line).length > cells(row(line) ?? line).length);
}

/** `text`, with the frontmatter block its import infers (or an empty one) above it when it has none. */
function withFrontmatter(text: string, { sourcePath, infers }: KeptImport): string {
  if (FRONTMATTER.exec(text)?.index === 0) return text;
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '', { content, inferred } = readCanonicalAsImported(text, sourcePath);
  return bom + (infers && inferred ? content : `---\n---\n${text.slice(bom.length)}`);
}

const FRONTMATTER = /^(\uFEFF?---[ \t]*(\r?\n))([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/m;
const TAG_LINE = /^tags[ \t]*:.*$/m;

/** `text` with `tags` added to its frontmatter's `tags:` entry, in the form the file writes it, or as a new line; null when that entry is neither a plain list nor plain words. */
function addTags(text: string, tags: string[]): string | null {
  const items = tags.map(tag => /^[A-Za-z][\w/-]*$/.test(tag) && !/^(?:true|false|null|yes|no|on|off|y|n)$/i.test(tag) ? tag : JSON.stringify(tag));
  const head = FRONTMATTER.exec(text);
  if (!head || head.index !== 0) return null;
  const [, open, eol, block, close] = head as unknown as [string, string, string, string, string];
  const rest = text.slice(head[0].length);
  const line = TAG_LINE.exec(block);
  if (!line) return `${open}${block}tags: [${items.join(', ')}]${eol}${close}${rest}`;
  const flow = /^(tags[ \t]*:[ \t]*\[)([^\]#"']*|(?:[^\]#"']|"[^"\\]*"|'[^']*')*)(\][ \t]*(?:#.*)?\r?)$/.exec(line[0]);
  const put = (edited: string, length: number) => `${open}${block.slice(0, line.index)}${edited}${block.slice(line.index + length)}${close}${rest}`;
  if (flow) {
    const held = flow[2]!.trimEnd();
    return put(`${flow[1]}${[held, ...items].filter(Boolean).join(', ')}${flow[2]!.slice(held.length)}${flow[3]}`, line[0].length);
  }
  const words = /^(tags[ \t]*:[ \t]+[A-Za-z][\w/ ,-]*?)([ \t]*(?:[ \t]#.*)?\r?)$/.exec(line[0]);
  if (words) return put(`${words[1]}, ${items.join(', ')}${words[2]}`, line[0].length);
  const list = /^tags[ \t]*:[ \t]*(?:#.*)?\r?\n(?:([ \t]*)-[ \t]+.*(?:\r?\n|$))+/.exec(block.slice(line.index));
  return list ? put(`${list[0]}${items.map(item => `${list[1]}- ${item}${eol}`).join('')}`, list[0].length) : null;
}
