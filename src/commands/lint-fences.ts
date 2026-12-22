/**
 * CommonMark-aware fence and blank-line helpers for `gbrain lint`.
 * Pure string transforms with no I/O so wrapper-fence detection and
 * blank-line collapsing never corrupt fenced code blocks (#13005).
 */

export const LEADING_FRONTMATTER = /^---[ \t]*\r?\n(?:(?!---[ \t]*(?:\r?\n|$)| {0,3}(?:`{3,}|~{3,}))[^\r\n]*\r?\n)*---[ \t]*(?:\r?\n|$)/;
const WRAPPER_FENCE_OPEN_RE = /^(`{3,}|~{3,})[ \t]*(?:markdown|md)[ \t]*$/i;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

interface LineSpan {
  start: number;
  end: number;
  nextStart: number;
  text: string;
}

function splitLineSpans(content: string): LineSpan[] {
  const spans: LineSpan[] = [];
  let i = 0;
  while (i <= content.length) {
    let end = i;
    while (end < content.length && content[end] !== '\n' && content[end] !== '\r') end++;
    let nextStart = end;
    if (end < content.length) {
      nextStart = content[end] === '\r' && content[end + 1] === '\n' ? end + 2 : end + 1;
    }
    spans.push({ start: i, end, nextStart, text: content.slice(i, end) });
    if (end === content.length) break;
    i = nextStart;
  }
  return spans;
}

export interface WrapperFenceMatch {
  openLine: number;
  innerStart: number;
  innerEnd: number;
}

/**
 * Matches a whole-document Markdown wrapper fence (```markdown, ````md,
 * ~~~markdown, etc.) ONLY when the opening fence starts the document (after
 * optional blank lines) and stays open under CommonMark closing-fence rules
 * all the way to the final closing fence (followed only by optional blank lines).
 */
export function findWrappingMarkdownFence(content: string): WrapperFenceMatch | null {
  const lines = splitLineSpans(content);
  let openIdx = 0;
  while (openIdx < lines.length && /^[ \t]*$/.test(lines[openIdx]!.text)) openIdx++;
  if (openIdx >= lines.length) return null;

  const openMatch = WRAPPER_FENCE_OPEN_RE.exec(lines[openIdx]!.text);
  if (!openMatch) return null;

  const fenceMarker = openMatch[1]!;
  const fenceChar = fenceMarker[0]!;
  const fenceLen = fenceMarker.length;

  let closeIdx = -1;
  for (let i = openIdx + 1; i < lines.length; i++) {
    const cm = FENCE_CLOSE_RE.exec(lines[i]!.text);
    if (cm && cm[1]![0] === fenceChar && cm[1]!.length >= fenceLen) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;

  for (let i = closeIdx + 1; i < lines.length; i++) {
    if (!/^[ \t]*$/.test(lines[i]!.text)) return null;
  }

  return {
    openLine: openIdx + 1,
    innerStart: lines[openIdx]!.nextStart,
    innerEnd: lines[closeIdx]!.start,
  };
}

const BLOCKQUOTE_STEP_RE = /^ {0,3}> ?/;
const LIST_MARKER_PREFIX_RE = /^((?:[-+*]|\d{1,9}[.)])[ \t]+)(.*)$/;
const FENCE_TOKEN_RE = /^(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_TOKEN_RE = /^(`{3,}|~{3,})[ \t]*$/;

function stripBlockquotes(text: string, maxDepth = Infinity): { bqDepth: number; rest: string } {
  let bqDepth = 0;
  let rest = text;
  while (bqDepth < maxDepth) {
    const m = BLOCKQUOTE_STEP_RE.exec(rest);
    if (!m) break;
    bqDepth++;
    rest = rest.slice(m[0].length);
  }
  return { bqDepth, rest };
}

function measureLeadingIndent(text: string): { indent: number; rest: string } {
  let col = 0;
  let idx = 0;
  while (idx < text.length) {
    const ch = text[idx];
    if (ch === ' ') {
      col += 1;
      idx += 1;
    } else if (ch === '\t') {
      col += 4 - (col % 4);
      idx += 1;
    } else {
      break;
    }
  }
  return { indent: col, rest: text.slice(idx) };
}

interface ActiveFence {
  char: string;
  len: number;
  bqDepth: number;
  openIndent: number;
  /** Non-zero for list-item / 4+-space indented fences so column-0 prose terminates an unclosed example. */
  minContentIndent: number;
}

function matchFenceOpen(line: string): ActiveFence | null {
  const { bqDepth, rest: afterBq } = stripBlockquotes(line);
  const top = measureLeadingIndent(afterBq);
  let candidate = top.rest;
  let openIndent = top.indent;
  let minContentIndent = top.indent >= 4 ? top.indent : 0;

  while (true) {
    const lm = LIST_MARKER_PREFIX_RE.exec(candidate);
    if (!lm) break;
    let markerCols = openIndent;
    for (const ch of lm[1]!) {
      markerCols += ch === '\t' ? 4 - (markerCols % 4) : 1;
    }
    const afterMarker = measureLeadingIndent(lm[2]!);
    candidate = afterMarker.rest;
    openIndent = markerCols + afterMarker.indent;
    minContentIndent = openIndent;
  }

  const fm = FENCE_TOKEN_RE.exec(candidate);
  if (!fm) return null;
  const marker = fm[1]!;
  const info = fm[2]!;
  if (marker[0] === '`' && info.includes('`')) return null;
  return {
    char: marker[0]!,
    len: marker.length,
    bqDepth,
    openIndent,
    minContentIndent,
  };
}

/**
 * Match a leading YAML frontmatter block without swallowing empty `---\n---`
 * into a later `---` inside a fenced YAML block or crossing a code-fence opener
 * after a leading thematic break.
 */
export function matchLeadingFrontmatter(content: string): string | null {
  const fmMatch = LEADING_FRONTMATTER.exec(content);
  if (!fmMatch) return null;
  const matched = fmMatch[0];
  const lines = splitLineSpans(matched);
  // Check interior lines (excluding opening and closing `---` delimiters)
  for (let i = 1; i < lines.length - 1; i++) {
    const lineText = lines[i]!.text;
    if (/^---[ \t]*$/.test(lineText)) break;
    if (matchFenceOpen(lineText) !== null) return null;
  }
  return matched;
}

function isMatchingFenceClose(line: string, fence: ActiveFence): boolean {
  if (fence.bqDepth === 0 && fence.minContentIndent === 0) {
    const cm = FENCE_CLOSE_RE.exec(line);
    return Boolean(cm && cm[1]![0] === fence.char && cm[1]!.length >= fence.len);
  }
  const { bqDepth, rest: afterBq } = stripBlockquotes(line, fence.bqDepth);
  if (bqDepth !== fence.bqDepth) return false;
  const { indent, rest } = measureLeadingIndent(afterBq);
  if (fence.minContentIndent > 0 && indent < fence.minContentIndent) return false;
  if (indent > fence.openIndent + 3) return false;
  const cm = FENCE_CLOSE_TOKEN_RE.exec(rest);
  return Boolean(cm && cm[1]![0] === fence.char && cm[1]!.length >= fence.len);
}

interface BunMarkdownGlobal {
  Bun?: {
    markdown?: {
      render?: (
        md: string,
        callbacks: { code?: (children: string, meta?: { language?: string }) => string },
      ) => string;
    };
  };
}

function extractCommonMarkCodeBlocks(md: string): string[] | null {
  const render = (globalThis as unknown as BunMarkdownGlobal).Bun?.markdown?.render;
  if (typeof render !== 'function') return null;
  const blocks: string[] = [];
  render(md, {
    code(children, meta) {
      blocks.push(`${meta?.language ?? ''}\0${children}`);
      return '';
    },
  });
  return blocks;
}

function codeBlocksEqual(a: string[] | null, b: string[] | null): boolean {
  if (!a || !b) return false;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export function commonMarkCodeBlocksMatch(before: string, after: string): boolean {
  if (before === after) return true;
  return codeBlocksEqual(extractCommonMarkCodeBlocks(before), extractCommonMarkCodeBlocks(after));
}

export function stripTrailingBlankLines(text: string, eol?: string): string {
  let end = text.length;
  while (end > 0) {
    let i = end;
    while (i > 0 && (text[i - 1] === ' ' || text[i - 1] === '\t')) i--;
    if (i > 0 && text[i - 1] === '\n') {
      end = i > 1 && text[i - 2] === '\r' ? i - 2 : i - 1;
      continue;
    }
    break;
  }
  const trimmed = text.slice(0, end);
  if (trimmed.length === 0 || trimmed.endsWith('\n')) return trimmed;
  return trimmed + (eol ?? (text.includes('\r\n') ? '\r\n' : '\n'));
}

/** Mirrors `scanDataFrontmatter` (`src/core/data-frontmatter.ts`) so BOM, leading blank lines, and tagged selectors (`---yaml`, `--- yml`, `---json`) are preserved. */
function startsWithFrontmatterOpener(content: string): boolean {
  const lifted = content.replace(/^\uFEFF/, '').replace(/^(?:[\t ]*\r?\n)+(?=---)/, '');
  const opening = /^---([^\r\n]*)(?:\r?\n|$)/.exec(lifted);
  return Boolean(opening && !opening[1]!.startsWith('-') && !opening[1]!.trimEnd().endsWith('---'));
}

export function collapseBlankLinesOutsideFences(content: string): { text: string; endsInFence: boolean } {
  const fm = matchLeadingFrontmatter(content);
  if (fm === null && startsWithFrontmatterOpener(content)) {
    return { text: content, endsInFence: true };
  }
  const prefix = fm ?? '';
  const body = prefix ? content.slice(prefix.length) : content;
  const lines = splitLineSpans(body);

  const nonBlankIndents = new Int32Array(lines.length);
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!.text;
    nonBlankIndents[i] = text.trim() === '' ? -1 : measureLeadingIndent(stripBlockquotes(text).rest).indent;
  }
  const nextNonBlankIndent = new Int32Array(lines.length);
  let nextIndent = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (nonBlankIndents[i]! >= 0) nextIndent = nonBlankIndents[i]!;
    nextNonBlankIndent[i] = nextIndent;
  }

  let fence: ActiveFence | null = null;
  let consecutiveBlank = 0;
  let prevNonBlankIndent = -1;
  let bailed = false;
  const bodyOut: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    const span = lines[i]!;
    const raw = body.slice(span.start, span.nextStart);
    if (i === lines.length - 1 && raw === '') break;
    const lineIndent = nonBlankIndents[i]!;

    if (fence) {
      let exitedContainer = false;
      const { bqDepth, rest: afterBq } = stripBlockquotes(span.text, fence.bqDepth);
      if (fence.bqDepth > 0 && bqDepth < fence.bqDepth) {
        exitedContainer = true;
      } else if (fence.minContentIndent > 0 && afterBq.trim() !== '') {
        const { indent } = measureLeadingIndent(afterBq);
        if (indent === 0) {
          exitedContainer = true;
        } else if (indent < fence.minContentIndent) {
          bodyOut.push(body.slice(span.start));
          bailed = true;
          break;
        }
      }
      if (exitedContainer) {
        fence = null;
      } else {
        bodyOut.push(raw);
        consecutiveBlank = 0;
        if (lineIndent >= 0) prevNonBlankIndent = lineIndent;
        if (isMatchingFenceClose(span.text, fence)) {
          fence = null;
        }
        continue;
      }
    }

    const opened = matchFenceOpen(span.text);
    if (opened) {
      fence = opened;
      consecutiveBlank = 0;
      if (lineIndent >= 0) prevNonBlankIndent = lineIndent;
      bodyOut.push(raw);
      continue;
    }

    if (span.text === '') {
      if (prevNonBlankIndent >= 4 && nextNonBlankIndent[i]! >= 4) {
        bodyOut.push(raw);
      } else {
        consecutiveBlank++;
        if (consecutiveBlank <= 1) bodyOut.push(raw);
      }
    } else {
      consecutiveBlank = 0;
      if (lineIndent >= 0) prevNonBlankIndent = lineIndent;
      bodyOut.push(raw);
    }
  }

  const candidateBody = bodyOut.join('');
  let endsInFence = bailed || fence !== null;
  const candidateFull = prefix + candidateBody;

  if (candidateBody !== body) {
    if (!commonMarkCodeBlocksMatch(content, candidateFull) || (prefix !== '' && !commonMarkCodeBlocksMatch(body, candidateBody))) {
      return { text: content, endsInFence: true };
    }
  }

  if (!endsInFence) {
    const trimmedBody = stripTrailingBlankLines(candidateBody);
    if (trimmedBody !== candidateBody) {
      const trimmedFull = prefix + trimmedBody;
      if (!commonMarkCodeBlocksMatch(candidateFull, trimmedFull) || (prefix !== '' && !commonMarkCodeBlocksMatch(candidateBody, trimmedBody))) {
        endsInFence = true;
      }
    }
  }

  return { text: candidateFull, endsInFence };
}
