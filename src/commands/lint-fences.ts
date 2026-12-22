/**
 * CommonMark-aware fence and blank-line helpers for `gbrain lint`.
 * Pure string transforms with no I/O so wrapper-fence detection and
 * blank-line collapsing never corrupt fenced code blocks (#13005).
 */

export const LEADING_FRONTMATTER = /^---\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/;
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

function stripBlockquotes(text: string): { bqDepth: number; rest: string } {
  let bqDepth = 0;
  let rest = text;
  while (true) {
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
  let minContentIndent = top.indent >= 4 ? 1 : 0;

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
    minContentIndent = 1;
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

function isMatchingFenceClose(line: string, fence: ActiveFence): boolean {
  if (fence.bqDepth === 0 && fence.minContentIndent === 0) {
    const cm = FENCE_CLOSE_RE.exec(line);
    return Boolean(cm && cm[1]![0] === fence.char && cm[1]!.length >= fence.len);
  }
  const { bqDepth, rest: afterBq } = stripBlockquotes(line);
  if (bqDepth !== fence.bqDepth) return false;
  const { indent, rest } = measureLeadingIndent(afterBq);
  if (fence.minContentIndent > 0 && indent < fence.minContentIndent) return false;
  if (indent > fence.openIndent + 3) return false;
  const cm = FENCE_CLOSE_TOKEN_RE.exec(rest);
  return Boolean(cm && cm[1]![0] === fence.char && cm[1]!.length >= fence.len);
}

export function collapseBlankLinesOutsideFences(content: string): { text: string; endsInFence: boolean } {
  const fmMatch = LEADING_FRONTMATTER.exec(content);
  const prefix = fmMatch ? fmMatch[0] : '';
  const body = fmMatch ? content.slice(prefix.length) : content;
  const lines = splitLineSpans(body);
  let fence: ActiveFence | null = null;
  let consecutiveBlank = 0;
  const out: string[] = [prefix];

  for (let i = 0; i < lines.length; i++) {
    const span = lines[i]!;
    const raw = body.slice(span.start, span.nextStart);
    if (i === lines.length - 1 && raw === '') break;

    if (fence) {
      let exitedContainer = false;
      if (fence.bqDepth > 0) {
        const { bqDepth } = stripBlockquotes(span.text);
        if (bqDepth < fence.bqDepth) exitedContainer = true;
      } else if (fence.minContentIndent > 0 && span.text.trim() !== '') {
        const { indent } = measureLeadingIndent(span.text);
        if (indent < fence.minContentIndent && !isMatchingFenceClose(span.text, fence)) {
          exitedContainer = true;
        }
      }
      if (exitedContainer) {
        fence = null;
      } else {
        out.push(raw);
        consecutiveBlank = 0;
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
      out.push(raw);
      continue;
    }

    if (span.text === '') {
      consecutiveBlank++;
      if (consecutiveBlank <= 1) out.push(raw);
    } else {
      consecutiveBlank = 0;
      out.push(raw);
    }
  }

  return { text: out.join(''), endsInFence: fence !== null };
}
