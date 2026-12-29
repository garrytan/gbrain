import { inlineCodeEndAt, scanMarkdownCode, type MarkdownCodeMap } from './fence-scan.ts';

/**
 * Strip fenced code blocks (```...```) and inline code (`...`) from markdown,
 * replacing non-newline characters with spaces. Preserves CR/LF characters
 * and UTF-16 code-unit offsets for callers that care about positions.
 * Inline spans follow CommonMark (#6133): a run of n backticks closes at the
 * next run of exactly n on the same line (fence-scan.ts finds the spans), so
 * ``a `b` c`` is one span; a bare CR does not end the line here.
 * Runs between newlines, backticks and (with onHtmlComment) `<!--` are copied
 * as whole slices, so cost is linear in the text rather than per character.
 * With onHtmlComment, HTML comments are blanked too, as CommonMark 0.31 reads
 * them (see commentEnd); a `<!--` CommonMark renders as text stays text.
 */
export function stripCodeBlocks(content: string, opts: { onHtmlComment?: (start: number, end: number) => void } = {}): string {
  const fenceMarker = / {0,3}(`{3,}|~{3,})([^\n]*)/y;
  const special = opts.onHtmlComment ? /\n|`|<!--/g : /\n|`/g;
  let fence: string | undefined;
  let inline: MarkdownCodeMap | undefined;
  let out = '';
  let i = 0;
  // The next `-->` and the next blank line at or after a position, cached so many `<!--` stay linear.
  let close = -2, blank = -2;
  const blankLine = /\n[ \t]*(?:\r?\n|$)/g;
  // Where the comment a `<!--` at `at` opens ends (CommonMark 0.31), or -1 when that `<!--` is text: escaped, or
  // inside a line with no `-->` before the paragraph ends. At the start of a line it opens an HTML block, which
  // runs to the next `-->` or the end of the text.
  const commentEnd = (at: number): number => {
    let slashes = 0;
    while (content[at - 1 - slashes] === '\\') slashes++;
    if (slashes % 2) return -1;
    if (content.startsWith('<!-->', at)) return at + 5;
    if (content.startsWith('<!--->', at)) return at + 6;
    if (close !== -1 && close < at + 4) close = content.indexOf('-->', at + 4);
    let indent = 0;
    while (indent < 4 && content[at - 1 - indent] === ' ') indent++;
    if (indent < 4 && (at - indent === 0 || content[at - indent - 1] === '\n')) return close === -1 ? content.length : close + 3;
    if (close === -1) return -1;
    if (blank !== -1 && blank < at) {
      blankLine.lastIndex = at;
      blank = blankLine.exec(content)?.index ?? -1;
    }
    return blank === -1 || close < blank ? close + 3 : -1;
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
