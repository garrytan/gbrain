/**
 * CommonMark-aware fence and blank-line helpers for `gbrain lint`.
 * Pure string transforms with no I/O so wrapper-fence detection and
 * blank-line collapsing never corrupt fenced code blocks (#13005).
 */

export const LEADING_FRONTMATTER = /^---\r?\n(?:[\s\S]*?\r?\n)??---[ \t]*(?:\r?\n|$)/;
const WRAPPER_FENCE_OPEN_RE = /^(`{3,}|~{3,})[ \t]*(?:markdown|md)[ \t]*$/i;
const FENCE_OPEN_ANY_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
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

export function collapseBlankLinesOutsideFences(content: string): { text: string; endsInFence: boolean } {
  const fmMatch = LEADING_FRONTMATTER.exec(content);
  const prefix = fmMatch ? fmMatch[0] : '';
  const body = fmMatch ? content.slice(prefix.length) : content;
  const lines = splitLineSpans(body);
  let openChar = '';
  let openLen = 0;
  let consecutiveBlank = 0;
  // Blank lines inside an indented code block belong to the code, so what was left out between two indented lines goes back.
  let leftOut = '', afterIndented = false;
  const out: string[] = [prefix];

  for (let i = 0; i < lines.length; i++) {
    const span = lines[i]!;
    const raw = body.slice(span.start, span.nextStart);
    if (i === lines.length - 1 && raw === '') break;

    if (openChar) {
      out.push(raw);
      consecutiveBlank = 0;
      const cm = FENCE_CLOSE_RE.exec(span.text);
      if (cm && cm[1]![0] === openChar && cm[1]!.length >= openLen) {
        openChar = '';
        openLen = 0;
      }
      continue;
    }

    const om = FENCE_OPEN_ANY_RE.exec(span.text);
    if (om) {
      const marker = om[1]!;
      const info = om[2]!;
      if (marker[0] === '~' || !info.includes('`')) {
        openChar = marker[0]!;
        openLen = marker.length;
        consecutiveBlank = 0;
        leftOut = ''; afterIndented = false;
        out.push(raw);
        continue;
      }
    }

    if (span.text === '') {
      consecutiveBlank++;
      if (consecutiveBlank <= 1) out.push(raw); else leftOut += raw;
    } else {
      const indented = /^(?: {4}|\t)/.test(span.text);
      if (indented && afterIndented) out.push(leftOut);
      leftOut = ''; afterIndented = indented;
      consecutiveBlank = 0;
      out.push(raw);
    }
  }

  return { text: out.join(''), endsInFence: openChar !== '' };
}
