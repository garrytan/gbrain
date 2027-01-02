/**
 * The text half of a label mark (label-mark.ts): a page's own file with nothing but its label lines changed, whatever the
 * rest of it looks like. A file with a frontmatter block gets the line edited in the block (label-edit.ts
 * spliceLabelLines), also when blank lines stand before it. A file without one gets a block with just the label in front,
 * and every byte after it stays. GBrain reads a title, type, date or tags of such a file from its path only while it has no
 * block (frontmatter-inference.ts), so a value that would get lost that way is written into the new block as well.
 *
 * The result is read again before it is used: apart from the label it must read exactly as the file did, body included.
 * Nothing here asks whether the page's fences are sound: the edit touches none, so an old fault stays as it was.
 */
import { parseMarkdown, type ParsedMarkdown, type ParseOpts } from '../markdown.ts';
import { inferFrontmatter, serializeFrontmatter } from '../frontmatter-inference.ts';
import { digest } from './digest.ts';
import { spliceLabelLines, type LabelEdit } from './label-edit.ts';

/** The file's new text, with the reading of the file before and after. */
export interface MarkedText { text: string; before: ParsedMarkdown; after: ParsedMarkdown }

const reading = (page: ParsedMarkdown, edit: LabelEdit) => digest([page.title, page.type, page.tags, page.compiled_truth, page.timeline ?? '',
  Object.fromEntries(Object.entries(page.frontmatter).filter(([key]) => !edit.remove.includes(key) && !Object.hasOwn(edit.set, key)))]);
const holdsLabels = (page: ParsedMarkdown, edit: LabelEdit) => edit.remove.every(key => page.frontmatter[key] === undefined)
  && Object.entries(edit.set).every(([key, value]) => digest(page.frontmatter[key] ?? null) === digest(value));

/**
 * `text` (the whole file, or the head of a file too large to hold, cut at a line end) with `edit` applied, or null when no
 * such file reads like this one. `sourcePath` is the path the importer infers from; `infer` false leaves the path out.
 */
export function markedFileText(slug: string, sourcePath: string, text: string, edit: LabelEdit, activePack?: ParseOpts['activePack'], infer = true): MarkedText | null {
  const parse = (content: string) => parseMarkdown(content, slug, { activePack });
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
  const bare = text.slice(bom.length);
  const lead = /^(?:[ \t\r]*\n)*/.exec(bare)![0];
  const fits = (candidate: string, before: ParsedMarkdown): MarkedText | null => {
    const after = parse(candidate);
    return holdsLabels(after, edit) && reading(after, edit) === reading(before, edit) ? { text: candidate, before, after } : null;
  };
  const spliced = spliceLabelLines(bare.slice(lead.length), edit);
  const edited = spliced && fits(bom + lead + spliced.text, parse(text));
  if (edited) return edited;
  // A first `---` that opens no block (a rule in the text) is text of the page, as the importer reads it.
  const block = spliceLabelLines('---\n---\n', edit)!.head;
  const inferred = inferFrontmatter(sourcePath, bare);
  if (!infer || inferred.skipped) return fits(bom + block + bare, parse(text));
  const lines = serializeFrontmatter(inferred).split('\n').slice(1, -2);
  const before = parse(`---\n${lines.join('\n')}\n---\n\n${bare}`);
  const plain = parse(bom + block + bare);
  const value = (page: ParsedMarkdown, line: string) => {
    const key = line.slice(0, line.indexOf(':'));
    return digest((key === 'title' ? page.title : key === 'type' ? page.type : key === 'tags' ? page.tags : page.frontmatter[key]) ?? null);
  };
  const lost = lines.filter(line => value(before, line) !== value(plain, line));
  return fits(bom + block.replace('---\n', `---\n${lost.map(line => `${line}\n`).join('')}`) + bare, before);
}
