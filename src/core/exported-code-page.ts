/**
 * A Markdown file `gbrain export` wrote for a code page. Export writes every page as Markdown (`serializeMarkdown`), so
 * a code page becomes `<slug>.md`: the frontmatter importCodeFile built (`type: code`, `title: <file> (<language>)`,
 * `file`, `language`, tags `code` and the language) over the stored code. Imported as Markdown, that file would lose
 * what makes the page a code page (page_kind `code`: the code chunker's symbols and call edges, which code-def,
 * code-refs and reindex-code read). This recognizes only the file export writes, byte for byte; any other file, a
 * hand-edited one included, imports as Markdown as before.
 */
import { parseMarkdown, serializeMarkdown } from './markdown.ts';
import { detectCodeLanguage } from './chunkers/code.ts';
import { isCodeFilePath, slugifyCodePath } from './sync.ts';

const EMPTY_TIMELINE_SENTINEL = '\n\n<!-- timeline -->';

/** The code file and code text of the exported code page `content` stored at `slug`; null for any other file. */
export function exportedCodePage(content: string, slug: string): { file: string; text: string } | null {
  if (!content.startsWith('---\ntype: code\n')) return null;
  const parsed = parseMarkdown(content, `${slug}.md`);
  const { file, language } = parsed.frontmatter;
  if (parsed.type !== 'code' || typeof file !== 'string' || typeof language !== 'string' || !isCodeFilePath(file)) return null;
  if (slugifyCodePath(file) !== slug || (detectCodeLanguage(file) || 'unknown') !== language || parsed.title !== `${file} (${language})`) return null;
  const meta = { type: 'code', title: parsed.title, tags: parsed.tags };
  // serializeMarkdown writes `<yaml>\n\n<code>\n`, with an empty timeline sentinel after code that would otherwise split.
  const head = serializeMarkdown({ file, language }, '', '', meta).slice(0, -1);
  if (!content.startsWith(head) || !content.endsWith('\n')) return null;
  const body = content.slice(head.length, -1);
  const candidates = body.endsWith(EMPTY_TIMELINE_SENTINEL) ? [body.slice(0, -EMPTY_TIMELINE_SENTINEL.length), body] : [body];
  const text = candidates.find(code => serializeMarkdown({ file, language }, code, '', meta) === content);
  return text === undefined ? null : { file, text };
}
