import { sanitizeText } from '../batch-rows.ts';
import type { BrainEngine } from '../engine.ts';
import { renderFactsTable } from '../facts-fence.ts';
import { withdrawalFenceBlocks } from '../facts/withdrawal-overlay.ts';
import { locateOutsideCode } from '../fence-scan.ts';
import { parseRowCells } from '../fence-shared.ts';
import { readCanonicalAsImported } from '../frontmatter-inference.ts';
import { comparableFrontmatter, parseMarkdown, resolveParsedSubtype, type ParseOpts } from '../markdown.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { scanText } from '../secret-scan.ts';
import { scanTextStream } from '../secret-scan-stream.ts';
import { parseTakesFence, renderTakesFence, TAKES_FENCE_BEGIN, TAKES_FENCE_END } from '../takes-fence.ts';
import { alignWithStored } from './align-stored.ts';
import { digest, sha256 } from './digest.ts';
import type { PreparedContentImport } from './prepared-import.ts';
import { fileMatchesSnapshot } from './page-prepare.ts';
import { isImportedFile } from './plain-directory-drift.ts';
import { withoutSafetyAssessments } from './reconcile-safety.ts';

type ImportedPage = NonNullable<PreparedContentImport['parsedPage']>;
export interface KeptImport { sourcePath: string; slug: string; page: ImportedPage; beforeOverlay: PreparedContentImport['beforeOverlay']; tags: string[]; snapshot: PageSnapshot | null; activePack?: ParseOpts['activePack'];
  /** Whether this import infers a missing frontmatter block from the file's folder, as `gbrain import` does; a Git sync reads the note as it is. */
  infers: boolean }

/**
 * #13398: what an import publishes over a canonical file that already holds the bytes it imports. The person who wrote the
 * file keeps every byte of it: comments, key order, `02134`, `1.10`, dates, line endings, spacing and a missing frontmatter
 * block all stay. Only what the page holds and the file does not say is added in place: a tag the database alone has, and
 * the lines of a facts or takes table the import repaired or struck. An addition is made only when the edited text reads
 * back as exactly the page and a table that is rendered again loses nothing else; otherwise, and for bytes that are not
 * UTF-8, the file is left as it is.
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
  for (const part of PARTS) {
    if (overlaid(input, part) && !rendersWhole(input.beforeOverlay![part])) edited = null;
    edited = edited && replaceBody(edited, file[part] ?? '', page[part] ?? '');
  }
  const missing = tags.filter(tag => !file.tags.includes(tag));
  if (edited && missing.length) edited = addTags(withFrontmatter(edited, input), missing);
  if (edited && digest(fields(readImported(edited, input))) === wanted) return edited;
  warnLeftAsItIs(input);
  return bytes;
}
const PARTS = ['compiled_truth', 'timeline'] as const;
type Overlaid = Pick<KeptImport, 'page' | 'beforeOverlay'>;
const overlaid = ({ page, beforeOverlay }: Overlaid, part: typeof PARTS[number]): boolean => beforeOverlay !== undefined && beforeOverlay[part].trim() !== page[part].trim();

/** Whether `kept` still holds a withdrawn or purged row, or lacks a private one, because it could not be updated. gbrain does not commit such a file. */
export const missesOverlay = (kept: Buffer | string | null, input: Overlaid): boolean => typeof kept !== 'string' && kept !== null && PARTS.some(part => overlaid(input, part));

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

/** secretOnlyInRawText for a file too large to hold as one string; the page is rendered only when the file shows a secret at all. */
export async function secretOnlyInRawStream(raw: AsyncIterable<Uint8Array>, rendered: () => AsyncIterable<Uint8Array>): Promise<boolean> {
  const found = await scanTextStream(raw);
  if (!found.length) return false;
  const known = new Set((await scanTextStream(rendered())).map(finding => finding.fingerprint));
  return found.some(finding => !known.has(finding.fingerprint));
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

/** `text` with the characters in which `from`, a run of it, differs from `to` replaced; null when `from` is not there exactly once. */
function replaceBody(text: string, from: string, to: string): string | null {
  if (from === to) return text;
  const at = from ? text.indexOf(from) : -1;
  if (at < 0 || text.indexOf(from, at + 1) >= 0) return null;
  let start = 0, end = 0;
  while (start < Math.min(from.length, to.length) && from[start] === to[start]) start++;
  while (end < Math.min(from.length, to.length) - start && from[from.length - 1 - end] === to[to.length - 1 - end]) end++;
  return text.slice(0, at + start) + to.slice(start, to.length - end) + text.slice(at + from.length - end);
}

/**
 * Whether rendering the facts and takes tables of `text` again gives every line and cell back. Restoring a hidden row, striking
 * a withdrawn fact and leaving out a purged row do that, and drop what the parser does not read: a remark between the rows, a column the owner
 * added, a note after a number (#13031).
 */
function rendersWhole(text: string): boolean {
  const lines = (table: string) => table.split('\n').map(line => JSON.stringify(parseRowCells(line)?.map(cell => cell.replace(/^-+$/, '-')) ?? line.trim())).filter(line => line !== '""').join('\n');
  const same = (table: string, rendered: string) => lines(table) === lines(rendered);
  if (!withdrawalFenceBlocks(text).every(({ start, end, parsed }) => same(text.slice(start, end), renderFactsTable(parsed.facts)))) return false;
  const { beginIdx, endIdx } = locateOutsideCode(text, TAKES_FENCE_BEGIN, TAKES_FENCE_END), { takes, reservedRowNums } = parseTakesFence(text);
  return beginIdx < 0 || endIdx < 0 || same(text.slice(beginIdx, endIdx + TAKES_FENCE_END.length), renderTakesFence(takes, reservedRowNums));
}

/** `text`, with the frontmatter block its import infers (or an empty one) above it when it has none. */
function withFrontmatter(text: string, { sourcePath, infers }: KeptImport): string {
  if (FRONTMATTER.exec(text)?.index === 0) return text;
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '', { content, inferred } = readCanonicalAsImported(text, sourcePath);
  return bom + (infers && inferred ? content : `---\n---\n${text.slice(bom.length)}`);
}

/** Whether the import left the file without a tag of its page, because it could not add it in place. */
export const lacksTag = (kept: Buffer | string | null, tags: string[]): boolean => {
  if (kept === null || typeof kept === 'string') return false;
  const held = parseMarkdown(kept.toString('utf8'), 'note.md').tags;
  return tags.some(tag => !held.includes(tag));
};

/**
 * Whether `text` is exactly a file an import of the page read (`isImportedFile`), and differs from the page only in tags it
 * lacks; `hash` is that of its bytes. Such a file is no local edit, so a page write may replace it. A file somebody touched since that import is one.
 */
export async function keptWithoutTag(engine: BrainEngine, row: { source_id: string; source_incarnation?: string; slug: string }, text: string, hash: string | null, snapshot: PageSnapshot,
  importPath: () => Promise<string>, activePack: ParseOpts['activePack'], stripped: Parameters<typeof fileMatchesSnapshot>[6]): Promise<boolean> {
  // `text` is decoded: a file that is not UTF-8 can decode to the same text as another one.
  if (hash !== sha256(text) || !row.source_incarnation || !await isImportedFile(engine, row.source_id, row.source_incarnation, snapshot.page.id, text)) return false;
  const held = parseMarkdown(text, row.slug, { activePack }).tags;
  return fileMatchesSnapshot(engine, row.slug, text, { ...snapshot, tags: snapshot.tags.filter(tag => held.includes(tag)) }, importPath, activePack, stripped);
}

const FRONTMATTER = /^(\uFEFF?---[ \t]*(\r?\n))([\s\S]*?)(^---[ \t]*(?:\r?\n|$))/m;
const TAG_LINE = /^tags[ \t]*:.*$/m;

/** `text` with `tags` added to its frontmatter's `tags:` entry, in the form the file writes it, or as a new line; null when that entry is not empty, a plain list or plain words. */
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
  const empty = /^(tags[ \t]*:)(?:[ \t]+(?:~|null))?([ \t]*(?:[ \t]#.*)?\r?)$/i.exec(line[0]);
  const list = /^tags[ \t]*:[ \t]*(?:#.*)?\r?\n(?:([ \t]*)-[ \t]+.*(?:\r?\n|$))+/.exec(block.slice(line.index));
  if (list) return put(`${list[0]}${items.map(item => `${list[1]}- ${item}${eol}`).join('')}`, list[0].length);
  if (empty) return put(`${empty[1]} [${items.join(', ')}]${empty[2]}`, line[0].length);
  const words = /^(tags[ \t]*:[ \t]+[A-Za-z][\w/ ,-]*?)([ \t]*(?:[ \t]#.*)?\r?)$/.exec(line[0]);
  return words ? put(`${words[1]}, ${items.join(', ')}${words[2]}`, line[0].length) : null;
}
