import { inlineCodeEndAt, scanMarkdownCode, type MarkdownCodeMap } from './fence-scan.ts';

/** Indent and container markers (`>`, `-`, `*`, `+`, `1.`, `1)`) only: what may precede an HTML block's `<!--`. */
const BLOCK_PREFIX = /^(?:[ \t]*(?:>|(?:[-*+]|\d{1,9}[.)])(?=[ \t])))*[ \t]*$/;

/**
 * The text between the line start and `at`, read back at most 64 characters;
 * a NUL past that, which no block prefix matches.
 */
function linePrefix(content: string, at: number): string {
  const from = Math.max(0, at - 65);
  const head = content.slice(from, at);
  const lineStart = Math.max(head.lastIndexOf('\n'), head.lastIndexOf('\r'));
  const prefix = lineStart !== -1 ? head.slice(lineStart + 1) : from === 0 ? head : null;
  return prefix !== null && prefix.length <= 64 ? prefix : '\0';
}

/**
 * Strip fenced code blocks (```...```) and inline code (`...`) from markdown,
 * replacing non-newline characters with spaces. Preserves CR/LF characters
 * and UTF-16 code-unit offsets for callers that care about positions.
 * Inline spans follow CommonMark (#6133): a run of n backticks closes at the
 * next run of exactly n on the same line (fence-scan.ts finds the spans), so
 * ``a `b` c`` is one span; a bare CR does not end the line here.
 * Runs between newlines, backticks and (with onHtmlComment) `<!--` are copied
 * as whole slices, so cost is linear in the text rather than per character.
 * With onHtmlComment, HTML comments are blanked too: a `<!--` hides the text up
 * to the next `-->`, or to the end when none follows. With commonMarkComments
 * as well, a `<!--` that CommonMark 0.31 renders as text stays text, by a
 * close approximation of its rules (see commentEnd), for callers that must not
 * drop visible text.
 */
export function stripCodeBlocks(content: string, opts: { onHtmlComment?: (start: number, end: number) => void; commonMarkComments?: boolean } = {}): string {
  const fenceMarker = / {0,3}(`{3,}|~{3,})([^\n]*)/y;
  const special = opts.onHtmlComment ? /\n|`|<!--/g : /\n|`/g;
  let fence: string | undefined;
  let inline: MarkdownCodeMap | undefined;
  let out = '';
  let i = 0;
  // The next `-->` and the next paragraph end (outside and inside a quote) at or after a position, cached so many
  // `<!--` stay linear.
  let close = -2, blank = -2, quotedBlank = -2;
  // The end of the line an HTML block's comment ended on: the rest of that line is raw HTML too, so a `<!--` there
  // opens another comment the way a browser reads it.
  let htmlLineEnd = -1;
  // A paragraph ends at a blank line, or where a line starts a block that interrupts it in CommonMark: a heading,
  // a code fence, a quote, a bullet or `1.` list item, or an HTML comment block. Inside a quote, a `>` line goes on
  // with the paragraph instead, and the blocks above end it after its quote markers (read once, as an atomic
  // group, so a line of many `> ` stays linear). Setext headings and thematic breaks are not checked.
  const blankLine = /(?:\r\n|\r(?!\n)|\n)(?:[ \t]*(?:\r\n|\r|\n|$)| {0,3}(?:```|~~~|#{1,6}(?:[ \t]|\r|\n|$)|>|[-*+][ \t]+[^ \t\r\n]|1[.)][ \t]+[^ \t\r\n]|<!--))/g;
  const quotedBlankLine = /(?:\r\n|\r(?!\n)|\n)(?=((?: {0,3}>[ \t]?)*))\1(?:[ \t]*(?:\r\n|\r|\n|$)| {0,3}(?:```|~~~|#{1,6}(?:[ \t]|\r|\n|$)|[-*+][ \t]+[^ \t\r\n]|1[.)][ \t]+[^ \t\r\n]|<!--))/g;
  const lineBreak = /[\r\n]/g;
  // Whether the line holding a `<!--` starts with a quote marker, cached per line: only its first 4 characters
  // decide, however long the line is.
  let quoteLineEnd = -1, quotedLine = false;
  const inQuote = (at: number): boolean => {
    if (at > quoteLineEnd) {
      let start = at;
      while (start > 0 && content[start - 1] !== '\n' && content[start - 1] !== '\r') start--;
      quotedLine = /^ {0,3}>/.test(content.slice(start, Math.min(at, start + 4)));
      lineBreak.lastIndex = at;
      quoteLineEnd = lineBreak.exec(content)?.index ?? content.length;
    }
    return quotedLine;
  };
  // Where the comment a `<!--` at `at` opens ends, or -1 when that `<!--` is text. Without commonMarkComments: the
  // next `-->`, else the end. With it (close to CommonMark 0.31): text when escaped, or inside a line with no `-->`
  // before the paragraph ends; first on its line, after any indent and list or quote markers, it opens an HTML
  // block, which runs to the next `-->` or the end of the text.
  const commentEnd = (at: number): number => {
    if (!opts.commonMarkComments) {
      const end = content.indexOf('-->', at + 4);
      return end === -1 ? content.length : end + 3;
    }
    const block = at < htmlLineEnd || BLOCK_PREFIX.test(linePrefix(content, at));
    let slashes = 0;
    while (!block && content[at - 1 - slashes] === '\\') slashes++;
    if (slashes % 2) return -1;
    let end: number;
    if (content.startsWith('<!-->', at)) end = at + 5;
    else if (content.startsWith('<!--->', at)) end = at + 6;
    else {
      if (close !== -1 && close < at + 4) close = content.indexOf('-->', at + 4);
      if (block) end = close === -1 ? content.length : close + 3;
      else {
        if (close === -1) return -1;
        let paragraphEnd: number;
        if (inQuote(at)) {
          if (quotedBlank !== -1 && quotedBlank < at) {
            quotedBlankLine.lastIndex = at;
            quotedBlank = quotedBlankLine.exec(content)?.index ?? -1;
          }
          paragraphEnd = quotedBlank;
        } else {
          if (blank !== -1 && blank < at) {
            blankLine.lastIndex = at;
            blank = blankLine.exec(content)?.index ?? -1;
          }
          paragraphEnd = blank;
        }
        if (paragraphEnd !== -1 && close >= paragraphEnd) return -1;
        end = close + 3;
      }
    }
    if (block && end > htmlLineEnd) {
      lineBreak.lastIndex = end;
      htmlLineEnd = lineBreak.exec(content)?.index ?? content.length;
    }
    return end;
  };
  while (i < content.length) {
    if (i === 0 || content[i - 1] === '\n') {
      fenceMarker.lastIndex = i;
      const marker = fence || /^ {0,3}[`~]/.test(content.slice(i, i + 4)) ? fenceMarker.exec(content) : null;
      if (fence || (marker && (marker[1][0] === '~' || !marker[2].includes('`')))) {
        const newline = content.indexOf('\n', i);
        const end = newline === -1 ? content.length : newline + 1;
        if (!fence) fence = marker![1];
        else if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
        out += content.slice(i, end).replace(/[^\r\n]/g, ' ');
        i = end;
        continue;
      }
    }
    special.lastIndex = i;
    const next = special.exec(content);
    const at = next ? next.index : content.length;
    out += content.slice(i, at);
    i = at;
    if (!next) break;
    if (next[0] === '\n') {
      out += '\n';
      i++;
      continue;
    }
    if (next[0] === '<!--') {
      const end = commentEnd(i);
      if (end === -1) {
        out += '<!--';
        i += 4;
        continue;
      }
      opts.onHtmlComment!(i, end);
      out += content.slice(i, end).replace(/[^\r\n]/g, ' ');
      i = end;
      continue;
    }
    if (content.startsWith('```', i)) {
      const end = content.indexOf('```', i + 3);
      const afterFence = end === -1 ? content.length : end + 3;
      out += content.slice(i, afterFence).replace(/[^\r\n]/g, ' ');
      i = afterFence;
      continue;
    }
    inline ??= scanMarkdownCode(content.replace(/\r(?!\n)/g, ' '));
    const end = inlineCodeEndAt(inline, i);
    if (end === -1) {
      out += '`';
      i++;
      continue;
    }
    out += content.slice(i, end).replace(/[^\r\n]/g, ' ');
    i = end;
  }
  return out;
}
