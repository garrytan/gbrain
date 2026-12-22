/**
 * #12572: `gbrain export` writes every page as Markdown, a code page too: `<slug>.md` holding the frontmatter
 * importCodeFile built (`type: code`, `file`, `language`, tags, plus whatever the owner added) over the stored code. The
 * file extension no longer says "code", so every file importer asks here before it reads a `.md` file as Markdown. The page then
 * runs the whole Markdown import (`importFromContent` `codePage`): only its body, chunks, call edges and page kind differ.
 */
import { bareTimelineSectionLine, classifyImportHold, isBareTimelineHeading, needsEmptyTimelineSentinel, parseMarkdown } from './markdown.ts';
import { TIMELINE_SEPARATOR } from './page-window/separator.ts';
import { isCodeFilePath, slugifyCodePath, slugifyPath } from './sync.ts';
import { EMPTY_TIMELINE_SENTINEL } from './streamed-timeline-sentinel.ts';
import { detectCodeLanguage } from './chunkers/code.ts';
import { noncanonicalPrivateHold } from './persistence/visibility-request.ts';
import { noncanonicalReadersHold } from './persistence/readers-request.ts';
import { screenImportContent } from './import-screen.ts';
import { isEngineCapabilityRefusal } from './engine-capability-refusal.ts';
import type { BrainEngine } from './engine.ts';
import type { ParsedPage } from './import-file.ts';

export interface ExportedCodePage {
  /** The code path the page was synced from, as its frontmatter records it. */
  file: string;
  page: ParsedPage;
}

/** serializeMarkdown's frontmatter block and blank line: `type` is always its first key. */
const EXPORT_HEAD = /^---\ntype: code\n(?:[^\n]*\n)*?---\n\n/;

/**
 * The code page a Markdown file at `sourcePath` holds, or null when it is any other file. The file must sit at the slug
 * its `file` maps to (the path decides the slug, as for every import), so frontmatter cannot claim another page. A file
 * whose frontmatter an import would hold is left to the Markdown importer, which refuses it with the reason.
 */
export function exportedCodePage(content: string, sourcePath: string): ExportedCodePage | null {
  if (!/^---\r?\ntype: code\r?\n/.test(content)) return null;
  // Export writes this block with LF: CRLF here means the whole file was converted (a Git checkout with autocrlf).
  const text = content.startsWith('---\r\n') ? content.replaceAll('\r\n', '\n') : content;
  const head = EXPORT_HEAD.exec(text)?.[0];
  if (!head) return null;
  const parsed = parseMarkdown(head, sourcePath, { validate: true });
  const { file, language } = parsed.frontmatter;
  const slug = slugifyPath(sourcePath);
  if (typeof file !== 'string' || typeof language !== 'string' || !isCodeFilePath(file)) return null;
  if (parsed.slug !== slug || slugifyCodePath(file) !== slug) return null;
  if (classifyImportHold(parsed) || noncanonicalPrivateHold(head, parsed.frontmatter) || noncanonicalReadersHold(head, parsed.frontmatter)) return null;
  const code = exportedCode(text.slice(head.length));
  if (endsWithTimeline(code)) return null;
  const currentLanguage = detectCodeLanguage(file) || 'unknown';
  const page: ParsedPage = {
    type: 'code', title: parsed.title, compiled_truth: code, timeline: '',
    frontmatter: { ...parsed.frontmatter, file, language: currentLanguage }, tags: [...new Set(['code', currentLanguage, ...parsed.tags])],
  };
  return { file, page };
}

/**
 * `exportedCodePage` for a file about to be imported. A page purged while it was stored as Markdown keeps the Markdown
 * import, which the purge guard refuses by its content hash; so does one whose purges this engine cannot read.
 */
export async function importedCodePage(engine: BrainEngine, sourceId: string, content: string, sourcePath: string): Promise<ExportedCodePage | null> {
  const exported = exportedCodePage(content, sourcePath);
  if (!exported) return null;
  const { readPagePurgeTombstones } = await import('./persistence/page-purge.ts');
  try {
    const purgedPages = await readPagePurgeTombstones(engine, sourceId);
    return screenImportContent({ content, path: sourcePath, purgedPages, holdNoncanonicalPrivate: true }).status === 'refused' ? null : exported;
  } catch (error) {
    if (isEngineCapabilityRefusal(error)) return null;
    throw error;
  }
}

/** The stored code in an exported body: without the newline serializeMarkdown ends every file with, and without its empty timeline sentinel. */
function exportedCode(body: string): string {
  const code = body.endsWith('\n') ? body.slice(0, -1) : body;
  if (!code.endsWith(EMPTY_TIMELINE_SENTINEL)) return code;
  const unsealed = code.slice(0, -EMPTY_TIMELINE_SENTINEL.length);
  return needsEmptyTimelineSentinel(unsealed) ? unsealed : code;
}

/**
 * True when the body ends with a page timeline: a code page has none, so a page that gained one is stored as Markdown
 * and imports back as it was. The separator in valid code (gbrain's own source has it) sits inside an open string.
 */
function endsWithTimeline(body: string): boolean {
  const at = body.lastIndexOf(TIMELINE_SEPARATOR);
  if (at < 0) return false;
  const before = body.slice(0, at);
  if (!['`', '"""', "'''"].some(quote => before.split(quote).length % 2 === 0)) return true;
  let bullets = 0;
  for (const line of body.slice(at + TIMELINE_SEPARATOR.length).split('\n')) {
    if (isBareTimelineHeading(line)) continue;
    const kind = bareTimelineSectionLine(line, bullets);
    if (kind === 'end' || kind === 'other') return false;
    if (kind === 'bullet') bullets++;
  }
  return bullets > 0;
}
