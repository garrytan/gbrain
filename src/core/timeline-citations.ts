import { inlineCodeSpans } from './fence-scan.ts';
import { stripCodeBlocks } from './markdown-code.ts';
import { findTimelineSourceDelimiter } from './link-extraction.ts';

const CITATION_TIMELINE_RE = /\[Source:\s*([^\]]+?,\s*\d{4}-\d{2}-\d{2})\s*\]/g;
/**
 * #6226: one `source, YYYY-MM-DD` of a citation body. A `;` separates two
 * sources only right after a date, so `[Source: call; follow-up email,
 * 2026-05-10]` keeps the one source `call; follow-up email`.
 */
const CITATION_SEGMENT_RE = /[\s;]*(.*?),\s*(\d{4}-\d{2}-\d{2})\s*(?:;|$)/gs;
/** The reading before #6226: the whole body is one source, dated by its final date. */
const LEGACY_CITATION_RE = /^(.+?),\s*(\d{4}-\d{2}-\d{2})$/s;

/**
 * Dated timeline bullets (`- **YYYY-MM-DD** | …`, and the `YYYY年M月D日` form)
 * the database-side bullet parser reads; its inline-citation pass skips them.
 */
export const TIMELINE_LINE_RE = /^\s*(?:-\s*)?\*\*(\d{4}-\d{2}-\d{2})\*\*\s*([|\-–—]+)\s*(.+?)\s*$/;
export const TIMELINE_LINE_RE_CN = /^\s*(?:-\s*)?(?:\*\*)?(\d{4})年(\d{1,2})月(\d{1,2})日?(?:\*\*)?\s*([|\-–—]+)\s*(.+?)\s*$/;
/**
 * The cited source slug of one dated-bullet line under the shared block grammar
 * (timeline-source-blocks.sourceBlocks' per-line case, kept beside the regexes it reads):
 * a TIMELINE_LINE_RE match whose text side names a source before the timeline delimiter,
 * '' for a dated bullet without one, null for any other line. Line-by-line feeders
 * (page-body/segmenter.ts) use it; block assembly and protected-region skipping stay in
 * timeline-source-blocks.
 */
export function bulletCitationSource(line: string): string | null {
  const en = TIMELINE_LINE_RE.exec(line);
  const cn = en ? null : TIMELINE_LINE_RE_CN.exec(line);
  if (!en && !cn) return null;
  const at = en
    ? (en[2]!.includes('|') ? findTimelineSourceDelimiter(en[3]!) : -1)
    : (cn![4]!.includes('|') ? findTimelineSourceDelimiter(cn![5]!) : -1);
  return at >= 0 ? (en ? en[3]! : cn![5]!).slice(0, at).trim() : '';
}

export const isDatedTimelineLine = (line: string): boolean => TIMELINE_LINE_RE.test(line) || TIMELINE_LINE_RE_CN.test(line);

/**
 * #6226: paired Markdown emphasis (`**x**`, `__x__`, `*x*`, `_x_`) unwraps to
 * its text. A marker needs a non-space next to it on the inside and no letter
 * or digit on the outside, so `snake_case`, `a*b*c` and `2 * 3` stay as they
 * are. A pair never spans a marker of its own kind, which keeps each pass
 * linear; nested emphasis unwraps over up to three passes.
 */
const EMPHASIS_RES = [
  /\*\*(?=\S)([^*]*?\S)\*\*/g,
  /(?<![\p{L}\p{N}_])__(?=\S)([^_]*?\S)__(?![\p{L}\p{N}_])/gu,
  /(?<![\p{L}\p{N}*])\*(?=[^\s*])([^*]*?[^\s*])\*(?![\p{L}\p{N}*])/gu,
  /(?<![\p{L}\p{N}_])_(?=[^\s_])([^_]*?[^\s_])_(?![\p{L}\p{N}_])/gu,
];

function unwrapEmphasis(text: string): string {
  for (let pass = 0; pass < 3; pass++) {
    const next = EMPHASIS_RES.reduce((acc, re) => acc.replace(re, '$1'), text);
    if (next === text) break;
    text = next;
  }
  return text;
}

export interface InlineCitationTimelineCandidate {
  date: string;
  source: string;
  summary: string;
}

interface CitationParagraph {
  /** Code masked: where citations are found. */
  text: string;
  /** The same lines with each inline code span as a placeholder for its text in `codes` (#8893). */
  withCode: string;
  codes: string[];
  quoted: boolean;
}

const CODE_PLACEHOLDER_RE = /\uE000(\d+)\uE001/g;

/**
 * #8893: `masked` (stripCodeBlocks of `raw`, same length) with each same-line
 * inline span it blanked replaced by a placeholder for the span's text, so
 * summary rewriting never touches code and fenced text never comes back. A
 * span holding citation or comment markup stays blank: that is markup quoted
 * as an example, never summary text. Placeholder characters already in the
 * text become spaces, so only ours are restored. Linear in the line.
 */
function placeInlineCode(raw: string, masked: string, codes: string[]): string {
  const plain = (text: string) => text.replace(/[\uE000\uE001]/g, ' ');
  let out = '';
  let at = 0;
  for (const [start, end] of inlineCodeSpans(raw)) {
    if (masked.slice(start, end).trim()) continue;
    const run = /^`+/.exec(raw.slice(start, end))![0].length;
    const inner = raw.slice(start + run, end - run);
    if (/\[Source:|<!--|-->/.test(inner)) continue;
    const padded = inner.length > 2 && inner.startsWith(' ') && inner.endsWith(' ') && inner.trim() !== '';
    out += `${plain(masked.slice(at, start))}\uE000${codes.push(plain(padded ? inner.slice(1, -1) : inner)) - 1}\uE001`;
    at = end;
  }
  return out + plain(masked.slice(at));
}

/** #6184: HTML comments (section markers, materialized-row markers) are markup, never summary text. */
/**
 * A line made only of comments: once trimmed it opens with `<!--` and closes
 * with a later `-->`. String checks, not a nested lazy regex, so a run of
 * empty comments ending in text cannot backtrack catastrophically.
 */
function isCommentOnlyLine(line: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= 7 && trimmed.startsWith('<!--') && trimmed.endsWith('-->');
}

/**
 * Each `<!-- … -->` becomes a space (the first `-->` after the opener closes
 * it), then any stray `<!--` / `-->` does. One forward scan: an opener with no
 * later `-->` ends the scan, so unclosed openers cost linear time.
 */
export function stripHtmlComments(text: string): string {
  let out = '';
  let at = 0;
  for (;;) {
    const open = text.indexOf('<!--', at);
    const close = open < 0 ? -1 : text.indexOf('-->', open + 4);
    if (close < 0) break;
    out += `${text.slice(at, open)} `;
    at = close + 3;
  }
  return (out + text.slice(at)).replace(/<!--|-->/g, ' ');
}

/** A line the paragraph splitter starts a new paragraph at (a heading or a list item). */
export function startsMarkdownBlock(line: string): boolean {
  return /^#{1,6}\s/.test(line) || /^\s*(?:[-*+]|\d+\.)\s+/.test(line);
}

/**
 * How one line takes part in the paragraph grouping every citation reader shares
 * (the read filter, the streamed scan, the segmenter's per-segment derivation):
 * `break` (a blank or comment-only line) ends the open group and belongs to none;
 * `block` (a heading or list item) ends the open group and STARTS the next one,
 * which its wrapped continuation lines then join; `plain` joins the open group.
 * The citation parser re-splits each group itself, so a group only has to be a
 * superset of any paragraph it holds.
 */
export function citationLineKind(line: string): 'break' | 'block' | 'plain' {
  if (line.trim().length === 0 || isCommentOnlyLine(line)) return 'break';
  return startsMarkdownBlock(line) ? 'block' : 'plain';
}

function isQuoteLine(line: string): boolean {
  return /^\s*>/.test(line);
}

function quoteDepth(line: string): number {
  let depth = 0;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '>') depth++;
    else if (ch !== ' ' && ch !== '\t') break;
  }
  return depth;
}

function quotePrefixLength(line: string): number {
  const m = /^\s*(?:> ?)+/.exec(line);
  return m ? m[0].length : 0;
}

function stripQuotePrefix(line: string): string {
  return line.slice(quotePrefixLength(line));
}

const CALLOUT_MARKER_RE = /^\[![A-Za-z0-9_-]+\][+-]?(?:\s+|$)/;
const CITATION_ANY_RE = /\[Source:[^\]]*\](?:\((?:[^()]|\([^()]*\))*\))?/g;

function isCalloutHeaderLine(line: string): boolean {
  return CALLOUT_MARKER_RE.test(stripQuotePrefix(line));
}

function isCitationOnlyQuoteLine(rawLine: string, maskedLine: string, prefixLen: number): boolean {
  const maskedInner = maskedLine.slice(prefixLen).trim();
  if (!maskedInner.includes('[Source:')) return false;
  const rawInner = rawLine.slice(prefixLen).trim();
  return rawInner.replace(CITATION_ANY_RE, '').trim() === '';
}

function updateOpenCitation(currentlyOpen: boolean, line: string): boolean {
  if (currentlyOpen) {
    const close = line.indexOf(']');
    if (close < 0) return true;
    const tail = line.slice(close + 1);
    const nextOpen = tail.lastIndexOf('[Source:');
    return nextOpen >= 0 && tail.indexOf(']', nextOpen + 8) < 0;
  }
  const open = line.lastIndexOf('[Source:');
  return open >= 0 && line.indexOf(']', open + 8) < 0;
}

function maskHtmlCommentsInBlock(raw: string, masked: string): { raw: string; masked: string } {
  if (!masked.includes('<!--')) return { raw, masked };
  const blankSpan = (s: string) => s.replace(/[^\r\n]/g, ' ');
  let outMasked = '';
  let outRaw = '';
  let at = 0;
  for (;;) {
    const open = masked.indexOf('<!--', at);
    const close = open < 0 ? -1 : masked.indexOf('-->', open + 4);
    if (close < 0) break;
    const end = close + 3;
    outMasked += masked.slice(at, open) + blankSpan(masked.slice(open, end));
    outRaw += raw.slice(at, open) + blankSpan(raw.slice(open, end));
    at = end;
  }
  return { raw: outRaw + raw.slice(at), masked: outMasked + masked.slice(at) };
}

function maskHtmlCommentsPreservingLines(raw: string, masked: string): { raw: string; masked: string } {
  if (!masked.includes('<!--')) return { raw, masked };
  let outMasked = '';
  let outRaw = '';
  let start = 0;
  const blankLineRe = /\r?\n[ \t]*(?=\r?\n)/g;
  for (const m of masked.matchAll(blankLineRe)) {
    const end = m.index! + m[0].length;
    const part = maskHtmlCommentsInBlock(raw.slice(start, end), masked.slice(start, end));
    outRaw += part.raw;
    outMasked += part.masked;
    start = end;
  }
  const tail = maskHtmlCommentsInBlock(raw.slice(start), masked.slice(start));
  return { raw: outRaw + tail.raw, masked: outMasked + tail.masked };
}

function citationParagraphs(
  content: string,
  opts: { skipLine?: (line: string) => boolean } = {},
  keepCode = false,
  splitQuotes = false,
): CitationParagraph[] {
  const paragraphs: CitationParagraph[] = [];
  let lines: string[] = [];
  let codeLines: string[] = [];
  let codes: string[] = [];
  let skippedBlock = false;
  let currentQuoteDepth = 0;
  let hasOpenCitation = false;

  const flush = () => {
    if (lines.length === 0) return;
    paragraphs.push({
      text: lines.map((line) => line.trim()).join(' '),
      withCode: codeLines.map((line) => line.trim()).join(' '),
      codes,
      quoted: currentQuoteDepth > 0,
    });
    lines = [];
    codeLines = [];
    codes = [];
    currentQuoteDepth = 0;
    hasOpenCitation = false;
  };

  const codeMasked = stripCodeBlocks(content);
  const codeMaskedLines = codeMasked.split(/\r?\n/);
  const prepared = splitQuotes ? maskHtmlCommentsPreservingLines(content, codeMasked) : { raw: content, masked: codeMasked };
  const rawLines = keepCode ? prepared.raw.split(/\r?\n/) : [];
  for (const [index, line] of prepared.masked.split(/\r?\n/).entries()) {
    const preCommentLine = codeMaskedLines[index] ?? line;
    const preTrimmed = preCommentLine.trim();
    if (preTrimmed.length === 0 || isCommentOnlyLine(preCommentLine)) {
      flush();
      continue;
    }
    if (line.trim().length === 0) {
      // Standalone multiline comment opener starts a boundary; interior lines of an inline comment do not break the paragraph.
      if (preTrimmed.startsWith('<!--') || (splitQuotes && isQuoteLine(preCommentLine) && stripQuotePrefix(preCommentLine).trim().startsWith('<!--'))) {
        flush();
      }
      continue;
    }
    if (splitQuotes && isQuoteLine(preCommentLine) && stripQuotePrefix(rawLines[index] ?? line).trim().length === 0) {
      flush();
      continue;
    }
    if (opts.skipLine?.(line)) {
      flush();
      skippedBlock = true;
      continue;
    }
    // Continuations belong to the already-indexed bullet, including citations.
    if (skippedBlock && /^\s/.test(line)) { flush(); continue; }
    skippedBlock = false;
    if (lines.length > 0 && startsMarkdownBlock(line)) flush();
    let pushedLine = line;
    let pushedRaw = rawLines[index] ?? line;
    if (splitQuotes) {
      const depth = quoteDepth(preCommentLine);
      if (lines.length > 0 && (depth > 0 || currentQuoteDepth > 0)) {
        const prefixLen = quotePrefixLength(preCommentLine);
        const continuesQuoted =
          depth > 0 &&
          depth === currentQuoteDepth &&
          (hasOpenCitation || (!isCalloutHeaderLine(lines[0]!) && isCitationOnlyQuoteLine(pushedRaw, line, prefixLen)));
        if (continuesQuoted) {
          pushedLine = line.slice(prefixLen);
          pushedRaw = pushedRaw.slice(prefixLen);
        } else {
          flush();
        }
      }
      if (lines.length === 0) currentQuoteDepth = depth;
    } else if (lines.length === 0) {
      currentQuoteDepth = quoteDepth(preCommentLine);
    }
    lines.push(pushedLine);
    if (splitQuotes) hasOpenCitation = updateOpenCitation(hasOpenCitation, pushedLine);
    if (keepCode) codeLines.push(placeInlineCode(pushedRaw, pushedLine, codes));
  }
  flush();

  return paragraphs;
}

type CitationOpts = { skipLine?: (line: string) => boolean };

/**
 * `current` isolates quoted/callout lines (#10831) and keeps inline code text
 * (#8893); `pre_callout` is the reading before #10831 (code kept, multi-line
 * callouts merged); `code_masked` before #8893 (inline code blanked);
 * `legacy` before #6226 (code blanked, whole citation body one source,
 * emphasis kept).
 */
type CitationReading = 'current' | 'pre_callout' | 'code_masked' | 'legacy';

function readCitations(content: string, opts: CitationOpts, reading: CitationReading): InlineCitationTimelineCandidate[] {
  const legacy = reading === 'legacy';
  const keepCode = reading === 'current' || reading === 'pre_callout';
  const splitQuotes = reading === 'current';
  const result: InlineCitationTimelineCandidate[] = [];
  if (!content.includes('[Source:')) return result;
  const summaryOf = (text: string, quoted: boolean, codes?: string[]) => {
    const stripped = stripHtmlComments(text).replace(/\[Source:[^\]]*\](?:\((?:[^()]|\([^()]*\))*\))?/g, '');
    const unwrapped = (legacy ? stripped : unwrapEmphasis(stripped)).replace(/^[-*>#\s]+/, '');
    const lead = splitQuotes && quoted ? unwrapped.replace(CALLOUT_MARKER_RE, '') : unwrapped;
    return (codes ? lead.replace(CODE_PLACEHOLDER_RE, (_, i: string) => codes[Number(i)]!) : lead).replace(/\s+/g, ' ').trim().slice(0, 300);
  };
  for (const paragraph of citationParagraphs(content, opts, keepCode, splitQuotes)) {
    const matches = [...paragraph.text.matchAll(CITATION_TIMELINE_RE)];
    if (matches.length === 0) continue;
    const withCode = keepCode ? summaryOf(paragraph.withCode, paragraph.quoted, paragraph.codes) : '';
    // Restored code that completes citation or comment markup running outside its span reads as the masked text did.
    const summary = withCode && !/\[Source:|<!--|-->/.test(withCode) ? withCode : summaryOf(paragraph.text, paragraph.quoted);
    if (!summary) continue;
    const seen = new Set<string>();
    for (const m of matches) {
      const segments = legacy ? [LEGACY_CITATION_RE.exec(m[1])].filter(x => x !== null) : [...m[1].matchAll(CITATION_SEGMENT_RE)];
      for (const segment of segments) {
        const source = segment[1].trim().slice(0, 200);
        const date = segment[2];
        if (!isValidDate(date) || (!legacy && !source) || seen.has(`${date}\0${source}`)) continue;
        seen.add(`${date}\0${source}`);
        result.push({ date, source, summary });
      }
    }
  }
  return result;
}

/**
 * One entry per dated source of each `[Source: …, YYYY-MM-DD]` citation
 * (#6226: `[Source: A, 2026-10-06; B, 2026-09-28]` files A on 2026-10-06 and
 * B on 2026-09-28), summarized by the paragraph it annotates with citations,
 * HTML comments (#6184), paired emphasis and inline-code backticks removed.
 */
export function parseInlineCitationTimelineEntries(content: string, opts: CitationOpts = {}): InlineCitationTimelineCandidate[] {
  return readCitations(content, opts, 'current');
}

/**
 * The entries the older readings filed for `content` (before #8893 inline
 * code blanked; before #6226 also a multi-source citation as one source with
 * its final date, emphasis kept) that the current reading no longer produces. Stored rows equal to one of them are
 * that older reading's output, so projection and retraction can retire them
 * instead of writing them back into the page.
 */
export function supersededInlineCitationEntries(content: string, opts: CitationOpts = {}): InlineCitationTimelineCandidate[] {
  const seen = new Set(readCitations(content, opts, 'current').map(e => JSON.stringify([e.date, e.source, e.summary])));
  return [...readCitations(content, opts, 'pre_callout'), ...readCitations(content, opts, 'code_masked'), ...readCitations(content, opts, 'legacy')].filter((e) => {
    const key = JSON.stringify([e.date, e.source, e.summary]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * Every dated source (`source`, `date`) any `[Source: …, YYYY-MM-DD]` citation
 * in `content` names, under the same grammar `parseInlineCitationTimelineEntries`
 * reads (#6226 multi-source, #8893 code masking, #6184 comments), except it also
 * reports citation-only paragraphs: they store no summary row, but a reader
 * without access to the cited page must never see the source or the date.
 * The read filters share this one grammar instead of re-parsing citations.
 */
export function inlineCitationSourceEntries(content: string): Array<{ date: string; source: string }> {
  const result: Array<{ date: string; source: string }> = [];
  if (!content.includes('[Source:')) return result;
  const seen = new Set<string>();
  for (const paragraph of citationParagraphs(content, {}, false, true)) {
    for (const match of paragraph.text.matchAll(CITATION_TIMELINE_RE)) {
      for (const segment of [...match[1].matchAll(CITATION_SEGMENT_RE)]) {
        const source = segment[1].trim().slice(0, 200);
        const date = segment[2];
        if (!isValidDate(date) || !source) continue;
        const key = `${date}\0${source}`;
        if (seen.has(key)) continue;
        seen.add(key);
        result.push({ date, source });
      }
    }
  }
  return result;
}

export function isValidDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const [y, mo, d] = s.split('-').map(Number);
  if (mo < 1 || mo > 12) return false;
  if (d < 1 || d > 31) return false;
  const dt = new Date(new Date(0).setUTCFullYear(y, mo - 1, d)); // not Date.UTC: it maps years 0-99 to 1900-1999
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}
