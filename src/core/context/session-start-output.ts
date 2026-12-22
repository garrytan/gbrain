/**
 * Session-start stdout composition and render-and-measure budget fitting for
 * Claude Code (10,000 UTF-16 code units incl. trailing newline) and Codex
 * (10,000 UTF-8 bytes of decoded `additionalContext`).
 *
 * Engine-free by construction: imports only host-specs constants,
 * session-start section types, the subordinate envelope, and canonical
 * pack-headings constants.
 *
 * Design pattern (render-and-measure budget fitting via binary search) inspired
 * by `thedotmack/claude-mem` (`src/services/context/ContextBudget.ts`,
 * Apache-2.0); implemented as clean, gbrain-native TypeScript.
 */
import { CLAUDE_HOOK_OUTPUT_CAP_CHARS, CODEX_HOOK_ADDITIONAL_CONTEXT_MAX_BYTES } from '../bootstrap/host-specs.ts';
import { SESSION_START_SECTION_ORDER, type SessionStartSection } from './session-start-sections.ts';
import { TURN_CONTEXT_ENVELOPE } from './turn-context-envelope.ts';
import { BRIEF_HEADER, BRIEF_PULL_HEADER, CHECKPOINTS_FOOTER, CHECKPOINTS_HEADER, CORE_BLOCK_FOOTER, CORE_BLOCK_HEADER_PREFIX, ENTITY_FACTS_HEADER, NEWER_MENTIONS_HEADER, PACK_GAPS_PREFIX, PACK_HEADERS, TRANSCRIPT_QUOTE_MARKER_SUFFIX } from './pack-headings.ts';

export type SessionStartHarness = 'claude-code' | 'codex';

/** Constant notice emitted when lower-priority context was trimmed to fit the hook cap. */
export const SESSION_START_TRIM_MARKER = '[gbrain: session context trimmed to fit hook limit]';

/** Constant fallback notice when core memory alone cannot fit inside the harness hook cap. */
export const CORE_OMITTED_NOTICE = '[core omitted: exceeds hook cap; read with gbrain core status or get_page]';

/** Constant notice appended by `formatMemoryDigest` when MEMORY.md rules exceed the 3 KB cap. */
export const MEMORY_DIGEST_TRUNCATED_NOTICE = '[MEMORY.md truncated: remaining entries omitted]';

// ── Line & delimiter helpers ────────────────────────────────────────────────

interface RawLine { content: string; eol: string }
interface FenceState { char: '`' | '~'; len: number }

const EXTERNAL_TAG_SCAN_RE = /<external-data trust="[^"\n]*" origin="[^"\n]*">|<\/external-data>/g;
const EXTERNAL_OPEN_LINE_RE = /^\s*<external-data trust="[^"\n]*" origin="[^"\n]*">/;
const GUEST_WARNING_EXACT_RE = /^\[outside guest · .+ · not the owner's words, not verified\]$/;
const FENCE_OPEN_BT_RE = /^ {0,3}(`{3,})[^`]*$/;
const FENCE_OPEN_TL_RE = /^ {0,3}(~{3,})/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const DIGEST_HEADING_RE = /^(#{1,3})\s+(.+?)\s*$/;
const MD_HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/;
const MD_LIST_ITEM_RE = /^ {0,3}(?:[-*+]|\d+[.)])\s/;
const MD_THEMATIC_BREAK_RE = /^ {0,3}(?:-[ \t]*){3,}$|^ {0,3}(?:\*[ \t]*){3,}$|^ {0,3}(?:_[ \t]*){3,}$/;

const PACK_BOUNDARY_RESET_LINES = new Set<string>([
  TURN_CONTEXT_ENVELOPE,
  CHECKPOINTS_HEADER,
  PACK_HEADERS[0],
  PACK_HEADERS[1],
  PACK_HEADERS[2],
  ENTITY_FACTS_HEADER,
  NEWER_MENTIONS_HEADER,
  BRIEF_HEADER,
  BRIEF_PULL_HEADER,
]);

function isPackBoundaryResetLine(content: string): boolean {
  return PACK_BOUNDARY_RESET_LINES.has(content) || content.startsWith(CORE_BLOCK_HEADER_PREFIX);
}

function splitLinesWithEol(text: string): RawLine[] {
  const lines: RawLine[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') {
      if (i > start && text[i - 1] === '\r') {
        lines.push({ content: text.slice(start, i - 1), eol: '\r\n' });
      } else {
        lines.push({ content: text.slice(start, i), eol: '\n' });
      }
      start = i + 1;
    }
  }
  if (start < text.length) lines.push({ content: text.slice(start), eol: '' });
  return lines;
}

function joinRawLines(lines: readonly RawLine[]): string {
  let out = '';
  for (const l of lines) out += l.content + l.eol;
  return out;
}

function joinLinesWithoutFinalEol(lines: readonly RawLine[]): { text: string; tailEol: string } {
  if (lines.length === 0) return { text: '', tailEol: '' };
  let out = '';
  for (let i = 0; i < lines.length - 1; i++) out += lines[i]!.content + lines[i]!.eol;
  const last = lines[lines.length - 1]!;
  return { text: out + last.content, tailEol: last.eol };
}

function advanceExternalDepth(content: string, depth: number): number {
  let d = depth;
  EXTERNAL_TAG_SCAN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = EXTERNAL_TAG_SCAN_RE.exec(content)) !== null) {
    if (m[0][1] === '/') {
      if (d > 0) d--;
    } else {
      d++;
    }
  }
  return d;
}

/** True when scanning from `startIdx` hits a `</external-data>` closing an earlier open tag. */
function hasUnmatchedExternalCloseAfter(lines: readonly RawLine[], startIdx: number): boolean {
  let rel = 0;
  for (let j = startIdx; j < lines.length; j++) {
    EXTERNAL_TAG_SCAN_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = EXTERNAL_TAG_SCAN_RE.exec(lines[j]!.content)) !== null) {
      if (m[0][1] === '/') {
        rel--;
        if (rel < 0) return true;
      } else {
        rel++;
      }
    }
  }
  return false;
}

function advanceFence(content: string, fence: FenceState | null): FenceState | null {
  if (fence) {
    const close = FENCE_CLOSE_RE.exec(content);
    if (close && close[1]![0] === fence.char && close[1]!.length >= fence.len) return null;
    return fence;
  }
  const bt = FENCE_OPEN_BT_RE.exec(content);
  if (bt) return { char: '`', len: bt[1]!.length };
  const tl = FENCE_OPEN_TL_RE.exec(content);
  if (tl) return { char: '~', len: tl[1]!.length };
  return null;
}

function stepDelimiterState(
  content: string,
  state: { depth: number; fence: FenceState | null },
): void {
  if (state.depth > 0) {
    state.depth = advanceExternalDepth(content, state.depth);
  } else if (state.fence !== null) {
    state.fence = advanceFence(content, state.fence);
  } else {
    const nextFence = advanceFence(content, null);
    if (nextFence) state.fence = nextFence;
    else state.depth = advanceExternalDepth(content, 0);
  }
}

// ── Fence-aware atomic unit splitter ────────────────────────────────────────

export interface AtomicUnit { sepBefore: string; text: string }
export interface AtomicUnitList { leadingTrivia: string; units: AtomicUnit[]; trailingTrivia: string; render(count: number): string; renderAll(): string }

function makeAtomicUnitList(leadingTrivia: string, units: AtomicUnit[], trailingTrivia: string): AtomicUnitList {
  const render = (count: number): string => {
    const k = Math.max(0, Math.min(count, units.length));
    if (k === 0) return '';
    let out = leadingTrivia + units[0]!.text;
    for (let i = 1; i < k; i++) out += units[i]!.sepBefore + units[i]!.text;
    if (k === units.length) out += trailingTrivia;
    return out;
  };
  return {
    leadingTrivia,
    units,
    trailingTrivia,
    render,
    renderAll: () => (units.length === 0 ? leadingTrivia + trailingTrivia : render(units.length)),
  };
}

/**
 * Split text into fence- and `<external-data>`-aware atomic units preserving
 * exact line endings (`\n` vs `\r\n`) and byte-for-byte `renderAll() === text`.
 *
 * If a trailing unit leaves an unclosed `<external-data>` or code fence at EOF,
 * earlier completed balanced units stay intact and ONLY the unmatched trailing
 * suffix is re-split into plain lines.
 */
function startsNewMarkdownBlock(content: string): boolean {
  return (
    MD_HEADING_RE.test(content) ||
    MD_LIST_ITEM_RE.test(content) ||
    /^ {0,3}>/.test(content) ||
    MD_THEMATIC_BREAK_RE.test(content) ||
    /^ {0,3}\|/.test(content) ||
    FENCE_OPEN_BT_RE.test(content) ||
    FENCE_OPEN_TL_RE.test(content) ||
    EXTERNAL_OPEN_LINE_RE.test(content) ||
    GUEST_WARNING_EXACT_RE.test(content) ||
    isPackBoundaryResetLine(content)
  );
}

function isStandaloneSingleLineBlock(content: string): boolean {
  return MD_HEADING_RE.test(content) || MD_THEMATIC_BREAK_RE.test(content) || /^ {0,3}\|/.test(content);
}

export function splitAtomicUnits(text: string): AtomicUnitList {
  const lines = splitLinesWithEol(text);
  let leadingTrivia = '';
  let pendingSep = '';
  let trailingTrivia = '';
  const completed: AtomicUnit[] = [];
  let current: { sepBefore: string; lines: RawLine[] } | null = null;
  const delim = { depth: 0, fence: null as FenceState | null };
  let prevWasGuestWarning = false;
  let prevWasQuoteMarker = false;
  let prevJustClosedFence = false;
  let prevWasStandalone = false;

  const finalizeCurrent = () => {
    if (!current) return;
    const { text: unitText, tailEol } = joinLinesWithoutFinalEol(current.lines);
    completed.push({ sepBefore: current.sepBefore, text: unitText });
    pendingSep = tailEol;
    current = null;
  };

  for (const line of lines) {
    if (delim.depth > 0 || delim.fence !== null) {
      const hadFence = delim.fence !== null;
      if (!current) {
        current = { sepBefore: completed.length === 0 ? '' : pendingSep, lines: [line] };
        pendingSep = '';
      } else {
        current.lines.push(line);
      }
      stepDelimiterState(line.content, delim);
      prevWasGuestWarning = false;
      prevWasQuoteMarker = false;
      prevJustClosedFence = hadFence && delim.fence === null && delim.depth === 0;
      prevWasStandalone = false;
      continue;
    }

    if (line.content.trim().length === 0) {
      if (current) finalizeCurrent();
      if (completed.length === 0) leadingTrivia += line.content + line.eol;
      else pendingSep += line.content + line.eol;
      prevWasGuestWarning = false;
      prevWasQuoteMarker = false;
      prevJustClosedFence = false;
      prevWasStandalone = false;
      continue;
    }

    const isLazyContinuation =
      !prevWasStandalone &&
      !prevWasGuestWarning &&
      !prevWasQuoteMarker &&
      !prevJustClosedFence &&
      !startsNewMarkdownBlock(line.content);
    const isContinuation =
      /^(?: {2,}|\t)/.test(line.content) ||
      (prevWasGuestWarning && EXTERNAL_OPEN_LINE_RE.test(line.content)) ||
      (prevWasQuoteMarker && FENCE_OPEN_BT_RE.test(line.content)) ||
      (prevJustClosedFence && /^ (?:\[[^\]]+\] )?\([0-9.]+\)$/.test(line.content)) ||
      isLazyContinuation;
    if (current && isContinuation) {
      current.lines.push(line);
    } else {
      if (current) finalizeCurrent();
      current = { sepBefore: completed.length === 0 ? '' : pendingSep, lines: [line] };
      pendingSep = '';
    }

    stepDelimiterState(line.content, delim);
    const flat = delim.depth === 0 && delim.fence === null;
    prevWasGuestWarning = flat && GUEST_WARNING_EXACT_RE.test(line.content);
    prevWasQuoteMarker = flat && line.content.endsWith(TRANSCRIPT_QUOTE_MARKER_SUFFIX);
    prevJustClosedFence = false;
    prevWasStandalone = flat && isStandaloneSingleLineBlock(line.content);
  }

  if (current) {
    if (delim.depth === 0 && delim.fence !== null) {
      let suffixSep = current.sepBefore;
      let firstSuffixUnit = true;
      for (const line of current.lines) {
        if (line.content.trim().length === 0) {
          if (completed.length === 0 && firstSuffixUnit) leadingTrivia += line.content + line.eol;
          else suffixSep += line.content + line.eol;
          continue;
        }
        completed.push({ sepBefore: completed.length === 0 ? '' : suffixSep, text: line.content });
        suffixSep = line.eol;
        firstSuffixUnit = false;
      }
      trailingTrivia = suffixSep;
    } else {
      finalizeCurrent();
      trailingTrivia = pendingSep;
    }
  } else {
    trailingTrivia = pendingSep;
  }

  return makeAtomicUnitList(leadingTrivia, completed, trailingTrivia);
}

// ── Whole-unit MEMORY.md digest formatter & decomposer ──────────────────────

interface DigestSection {
  sepBefore: string;
  heading: string;
  sepAfterHeading: string;
  units: AtomicUnitList;
}

interface DecomposedDigest {
  totalUnits: number;
  render(count: number): string;
}

/** O(N) mask of lines inside CLOSED Markdown code fences (never unclosed fences; MEMORY.md has no server envelopes). */
function computeDigestBlockedLines(lines: readonly RawLine[]): Uint8Array {
  const n = lines.length;
  const blocked = new Uint8Array(n);
  const maxBt = new Int32Array(n + 1);
  const maxTl = new Int32Array(n + 1);
  for (let i = n - 1; i >= 0; i--) {
    const cm = FENCE_CLOSE_RE.exec(lines[i]!.content);
    maxBt[i] = Math.max(cm && cm[1]![0] === '`' ? cm[1]!.length : 0, maxBt[i + 1]!);
    maxTl[i] = Math.max(cm && cm[1]![0] === '~' ? cm[1]!.length : 0, maxTl[i + 1]!);
  }
  for (let i = 0; i < n; i++) {
    const openFence = advanceFence(lines[i]!.content, null);
    if (!openFence || (openFence.char === '`' ? maxBt[i + 1]! : maxTl[i + 1]!) < openFence.len) continue;
    let j = i + 1;
    while (j < n && advanceFence(lines[j]!.content, openFence) !== null) { blocked[j] = 1; j++; }
    if (j < n) blocked[j] = 1;
    i = j;
  }
  return blocked;
}

function parseDigestSections(
  raw: string,
  allowlist: readonly string[] | null,
): { prefix: string; sections: DigestSection[] } {
  const allowSet = allowlist ? new Set(allowlist.map((s) => s.toLowerCase())) : null;
  let prefix = '';
  let bodyText = raw;
  const prefixMatch = /^From MEMORY\.md:(\r?\n)/.exec(raw);
  if (prefixMatch) {
    prefix = prefixMatch[0];
    bodyText = raw.slice(prefix.length);
  }

  const lines = splitLinesWithEol(bodyText);
  const blockedHeading = computeDigestBlockedLines(lines);
  const rawSections: Array<{ heading: RawLine | null; lines: RawLine[]; sepBefore: string }> = [];
  let inSection = allowSet === null;
  let current: { heading: RawLine | null; lines: RawLine[]; sepBefore: string } | null = null;
  let leadingBlankSep = '';

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const h = blockedHeading[i] ? null : DIGEST_HEADING_RE.exec(line.content);
    if (h) {
      const ok = allowSet === null || allowSet.has(h[2]!.trim().toLowerCase());
      if (current) {
        let trailingBlanks = '';
        while (current.lines.length > 0 && current.lines[current.lines.length - 1]!.content.trim().length === 0) {
          const blank = current.lines.pop()!;
          trailingBlanks = blank.content + blank.eol + trailingBlanks;
        }
        if (current.lines.length > 0) {
          const last = current.lines[current.lines.length - 1]!;
          leadingBlankSep = last.eol + trailingBlanks;
          current.lines[current.lines.length - 1] = { content: last.content, eol: '' };
        } else if (current.heading) {
          leadingBlankSep = current.heading.eol + trailingBlanks;
        }
        rawSections.push(current);
        current = null;
      }
      inSection = ok;
      if (inSection) {
        current = { heading: line, lines: [], sepBefore: rawSections.length === 0 ? '' : (leadingBlankSep || '\n') };
        leadingBlankSep = '';
      }
      continue;
    }
    if (inSection) {
      if (!current) current = { heading: null, lines: [], sepBefore: '' };
      current.lines.push(line);
    }
  }
  if (current) rawSections.push(current);

  const sections: DigestSection[] = [];
  for (const sec of rawSections) {
    const units = splitAtomicUnits(joinRawLines(sec.lines));
    if (units.units.length === 0) continue; // Never emit a bare heading with 0 body units.
    sections.push({
      sepBefore: sections.length === 0 ? '' : (sec.sepBefore || '\n\n'),
      heading: sec.heading ? sec.heading.content : '',
      sepAfterHeading: sec.heading ? sec.heading.eol : '',
      units,
    });
  }
  return { prefix, sections };
}

function renderDigestSections(
  prefix: string,
  sections: readonly DigestSection[],
  count: number,
  trailingNotice?: string,
): string {
  if (count <= 0) return '';
  let remaining = count;
  let out = prefix;
  let renderedSections = 0;
  for (const sec of sections) {
    if (remaining <= 0) break;
    const take = Math.min(remaining, sec.units.units.length);
    if (take <= 0) continue;
    const body = sec.units.render(take);
    const sep = renderedSections === 0 ? '' : sec.sepBefore;
    out += sec.heading ? sep + sec.heading + sec.sepAfterHeading + body : sep + body;
    renderedSections++;
    remaining -= take;
  }
  if (renderedSections === 0) return '';
  return trailingNotice ? `${out}\n${trailingNotice}` : out;
}

/**
 * Format allowlisted `MEMORY.md` sections under `maxBytes` UTF-8 bytes by
 * fitting whole atomic units (never cutting mid-sentence or emitting bare
 * headings). Returns `null` if no allowlisted section has body units or even
 * the first atomic unit exceeds `maxBytes`.
 */
export function formatMemoryDigest(
  raw: string,
  allowlist: readonly string[],
  maxBytes: number,
): string | null {
  const { sections } = parseDigestSections(raw, allowlist);
  const totalUnits = sections.reduce((sum, s) => sum + s.units.units.length, 0);
  if (totalUnits === 0) return null;

  const prefix = 'From MEMORY.md:\n';
  const full = renderDigestSections(prefix, sections, totalUnits).trimEnd();
  if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;

  const firstWithNotice = renderDigestSections(prefix, sections, 1, MEMORY_DIGEST_TRUNCATED_NOTICE).trimEnd();
  if (Buffer.byteLength(firstWithNotice, 'utf8') <= maxBytes) {
    let lo = 1;
    let hi = totalUnits - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = renderDigestSections(prefix, sections, mid, MEMORY_DIGEST_TRUNCATED_NOTICE).trimEnd();
      if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    return renderDigestSections(prefix, sections, lo, MEMORY_DIGEST_TRUNCATED_NOTICE).trimEnd();
  }

  if (totalUnits === 1) {
    const firstOnly = renderDigestSections(prefix, sections, 1).trimEnd();
    if (Buffer.byteLength(firstOnly, 'utf8') <= maxBytes) return firstOnly;
  }

  const skippedFit = fitDigestSkippingOversized(prefix, sections, maxBytes);
  if (skippedFit) return skippedFit;

  return fitOversizedFirstDigestUnit(prefix, sections[0]!, maxBytes);
}

function fitDigestSkippingOversized(
  prefix: string,
  sections: readonly DigestSection[],
  maxBytes: number,
): string | null {
  let out = prefix;
  let renderedSections = 0;
  const notice = `\n${MEMORY_DIGEST_TRUNCATED_NOTICE}`;
  for (const sec of sections) {
    let secOut = '';
    let takenInSec = 0;
    for (const unit of sec.units.units) {
      const nextSecOut = takenInSec === 0 ? unit.text : secOut + (unit.sepBefore || '\n') + unit.text;
      const sep = renderedSections === 0 ? '' : sec.sepBefore;
      const candidateSec = sec.heading ? sep + sec.heading + sec.sepAfterHeading + nextSecOut : sep + nextSecOut;
      const candidate = (out + candidateSec).trimEnd() + notice;
      if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) {
        secOut = nextSecOut;
        takenInSec++;
      }
    }
    if (takenInSec > 0) {
      const sep = renderedSections === 0 ? '' : sec.sepBefore;
      out += sec.heading ? sep + sec.heading + sec.sepAfterHeading + secOut : sep + secOut;
      renderedSections++;
    }
  }
  return renderedSections > 0 ? `${out.trimEnd()}${notice}` : null;
}

function fitOversizedFirstDigestUnit(prefix: string, sec: DigestSection, maxBytes: number): string | null {
  const firstUnit = sec.units.units[0]?.text;
  if (!firstUnit) return null;
  const head = prefix + (sec.heading ? sec.heading + sec.sepAfterHeading : '');
  const notice = `\n${MEMORY_DIGEST_TRUNCATED_NOTICE}`;
  const lines = firstUnit.split(/\r?\n/);
  const hasStructuredDelimiter = lines.some((l) => FENCE_OPEN_BT_RE.test(l) || FENCE_OPEN_TL_RE.test(l)) || /<external-data\b/.test(firstUnit);
  if (hasStructuredDelimiter) {
    const noticeOnly = `${head}${MEMORY_DIGEST_TRUNCATED_NOTICE}`;
    return Buffer.byteLength(noticeOnly, 'utf8') <= maxBytes ? noticeOnly : null;
  }
  if (lines.length > 1) {
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      const candidate = `${head}${lines.slice(0, mid).join('\n')}`.trimEnd() + notice;
      if (Buffer.byteLength(candidate, 'utf8') <= maxBytes) lo = mid;
      else hi = mid - 1;
    }
    if (lo > 0) return `${head}${lines.slice(0, lo).join('\n')}`.trimEnd() + notice;
  }
  const budget = maxBytes - Buffer.byteLength(head + '…' + notice, 'utf8');
  if (budget <= 0) return null;
  const cps = Array.from(firstUnit.toWellFormed());
  let lo = 0;
  let hi = cps.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(cps.slice(0, mid).join(''), 'utf8') <= budget) lo = mid;
    else hi = mid - 1;
  }
  if (lo === 0) return null;
  let slice = cps.slice(0, lo).join('').trimEnd();
  const lastSpace = slice.lastIndexOf(' ');
  if (lastSpace > Math.floor(slice.length * 0.5)) slice = slice.slice(0, lastSpace).trimEnd();
  return slice ? `${head}${slice}…${notice}` : null;
}

function decomposeDigestText(digestText: string): DecomposedDigest {
  const noticeSuffix = `\n${MEMORY_DIGEST_TRUNCATED_NOTICE}`;
  const cleanText = digestText.endsWith(noticeSuffix) ? digestText.slice(0, -noticeSuffix.length) : digestText;
  const { prefix, sections } = parseDigestSections(cleanText, null);
  const totalUnits = sections.reduce((sum, s) => sum + s.units.units.length, 0);
  return {
    totalUnits,
    render(count: number): string {
      if (count <= 0) return '';
      if (count >= totalUnits) return digestText;
      return renderDigestSections(prefix, sections, count).trimEnd();
    },
  };
}

// ── Core-memory Stage-1 decomposer ──────────────────────────────────────────

export interface CorePageBoundary { source_id?: string; slug?: string; chars: number }
export interface DecomposedCore { prelude: string; pages: string[]; footer: string | null; renderPrefix(keepPages: number): string; deliveredCharsForPrefix(keepPages: number): number }

function indivisibleCore(coreText: string): DecomposedCore {
  const trimmed = coreText.trimEnd();
  return { prelude: '', pages: trimmed ? [coreText] : [], footer: null, renderPrefix: (k) => (k >= 1 && trimmed ? coreText : ''), deliveredCharsForPrefix: (k) => (k >= 1 && trimmed ? coreText.length : 0) };
}

/**
 * Decompose a rendered core block into whole pages using producer-supplied
 * page lengths (`CoreBlock.pages`). Never guesses page boundaries from body
 * headings: when `corePages` is absent (older serve) or does not match the
 * rendered spans cleanly, treats the core block as indivisible.
 */
export function decomposeCoreBlock(
  coreText: string,
  corePages?: readonly CorePageBoundary[],
): DecomposedCore {
  if (!coreText || !corePages || corePages.length <= 1) return indivisibleCore(coreText);

  const trimmed = coreText.trimEnd();
  let footer: string | null = null;
  let withoutFooter = trimmed;
  const footerSuffix = `\n\n${CORE_BLOCK_FOOTER}`;
  if (trimmed.endsWith(footerSuffix)) {
    footer = CORE_BLOCK_FOOTER;
    withoutFooter = trimmed.slice(0, -footerSuffix.length);
  }

  let expectedBodyLen = (corePages.length - 1) * 2;
  for (const p of corePages) {
    if (!Number.isInteger(p.chars) || p.chars <= 0) return indivisibleCore(coreText);
    expectedBodyLen += p.chars;
  }
  const bodyStart = withoutFooter.length - expectedBodyLen;
  if (bodyStart < 0 || (bodyStart > 0 && (bodyStart < 2 || withoutFooter.slice(bodyStart - 2, bodyStart) !== '\n\n'))) {
    return indivisibleCore(coreText);
  }

  const pages: string[] = [];
  let pos = bodyStart;
  for (let i = 0; i < corePages.length; i++) {
    const len = corePages[i]!.chars;
    const pageText = withoutFooter.slice(pos, pos + len);
    if (!pageText.startsWith('### ')) return indivisibleCore(coreText);
    pages.push(pageText);
    pos += len;
    if (i + 1 < corePages.length) {
      if (withoutFooter.slice(pos, pos + 2) !== '\n\n') return indivisibleCore(coreText);
      pos += 2;
    }
  }
  const prelude = bodyStart >= 2 ? withoutFooter.slice(0, bodyStart - 2) : '';

  return {
    prelude,
    pages,
    footer,
    renderPrefix(keepPages: number): string {
      const p = Math.max(0, Math.min(keepPages, pages.length));
      if (p === 0) return '';
      if (p === pages.length) return coreText;
      const notice = `[core trimmed in hook: ${pages.length - p} page(s) omitted; run gbrain core status]`;
      return [prelude, ...pages.slice(0, p), notice, ...(footer ? [footer] : [])].filter(Boolean).join('\n\n');
    },
    deliveredCharsForPrefix(keepPages: number): number {
      const p = Math.max(0, Math.min(keepPages, pages.length));
      return p === 0 ? 0 : pages.slice(0, p).join('\n\n').length;
    },
  };
}

// ── Producer-aligned pack decomposer ────────────────────────────────────────

export interface PackSubBlock { key: string; priority: number; kind: 'atomic' | 'shrinkable'; envelopeGroupId: number | null; startsEnvelope: boolean; isBrief: boolean; sepBefore: string; totalItems: number; render(count: number): string; renderAll(): string }
export interface DecomposedPack { leadingTrivia: string; trailingTrivia: string; envelopes: Map<number, { header: string; sepBefore: string; afterHeaderSep: string }>; blocks: PackSubBlock[]; renderAll(): string }

function classifyPackHeading(line: string): { key: string; priority: number; isBrief?: boolean; isCheckpoints?: boolean } | null {
  if (line === BRIEF_HEADER || line === BRIEF_PULL_HEADER) return { key: 'pack:brief', priority: 25, isBrief: true };
  if (line.startsWith(PACK_GAPS_PREFIX)) return { key: 'pack:gaps', priority: 10 };
  if (line === CHECKPOINTS_HEADER) return { key: 'pack:checkpoints', priority: 41, isCheckpoints: true };
  if (line === PACK_HEADERS[0]) return { key: 'pack:entities', priority: 42 };
  if (line === PACK_HEADERS[1]) return { key: 'pack:threads', priority: 43 };
  if (line === ENTITY_FACTS_HEADER) return { key: 'pack:entity_facts', priority: 44 };
  if (line === PACK_HEADERS[2]) return { key: 'pack:hot_facts', priority: 46 };
  if (line === NEWER_MENTIONS_HEADER) return { key: 'pack:newer_mentions', priority: 47 };
  return null;
}

interface RawSegment {
  kind: 'prelude' | 'brief' | 'section';
  key: string;
  priority: number;
  isBrief: boolean;
  isCheckpoints: boolean;
  envelopeGroupId: number | null;
  startsEnvelope: boolean;
  sepBefore: string;
  headingLine: RawLine | null;
  lines: RawLine[];
}

function detachSegmentTrailingBlanks(seg: RawSegment): string {
  let blanks = '';
  while (seg.lines.length > 0 && seg.lines[seg.lines.length - 1]!.content.trim().length === 0) {
    const b = seg.lines.pop()!;
    blanks = b.content + b.eol + blanks;
  }
  if (seg.lines.length > 0) {
    const last = seg.lines[seg.lines.length - 1]!;
    seg.lines[seg.lines.length - 1] = { content: last.content, eol: '' };
    return last.eol + blanks;
  }
  if (seg.headingLine) {
    const sep = seg.headingLine.eol + blanks;
    seg.headingLine = { content: seg.headingLine.content, eol: '' };
    return sep;
  }
  return blanks;
}

function scanPackSegments(
  activeLines: readonly RawLine[],
  envelopes: Map<number, { header: string; sepBefore: string; afterHeaderSep: string }>,
): RawSegment[] {
  const segments: RawSegment[] = [];
  let nextEnvId = 1;
  let currentEnvId: number | null = null;
  let pendingEnvLine: RawLine | null = null;
  let pendingEnvSepBefore = '';
  let pendingBlankSep = '';
  let current: RawSegment | null = null;
  let seenNonBriefSection = false;
  const delim = { depth: 0, fence: null as FenceState | null };

  const closeCurrent = () => {
    if (!current) return;
    pendingBlankSep = detachSegmentTrailingBlanks(current);
    segments.push(current);
    current = null;
  };

  const openPendingEnvelope = () => {
    if (!pendingEnvLine) return;
    const envId = nextEnvId++;
    envelopes.set(envId, {
      header: pendingEnvLine.content,
      sepBefore: pendingEnvSepBefore,
      afterHeaderSep: pendingEnvLine.eol + pendingBlankSep,
    });
    currentEnvId = envId;
    pendingEnvLine = null;
    pendingEnvSepBefore = '';
    pendingBlankSep = '';
  };

  for (let i = 0; i < activeLines.length; i++) {
    const line = activeLines[i]!;
    if (
      delim.depth > 0 &&
      delim.fence === null &&
      current?.isBrief &&
      line.content === TURN_CONTEXT_ENVELOPE &&
      !hasUnmatchedExternalCloseAfter(activeLines, i)
    ) {
      delim.depth = 0;
    }

    const canSplit = delim.depth === 0 && delim.fence === null;

    if (canSplit && line.content === TURN_CONTEXT_ENVELOPE) {
      closeCurrent();
      if (pendingEnvLine) {
        segments.push({
          kind: 'prelude', key: 'pack:other', priority: 45, isBrief: false, isCheckpoints: false,
          envelopeGroupId: null, startsEnvelope: true, sepBefore: pendingEnvSepBefore,
          headingLine: null, lines: [{ content: pendingEnvLine.content, eol: '' }],
        });
        pendingBlankSep = pendingEnvLine.eol + pendingBlankSep;
      }
      pendingEnvLine = line;
      pendingEnvSepBefore = pendingBlankSep;
      pendingBlankSep = '';
      currentEnvId = null;
      continue;
    }

    if (pendingEnvLine && !current && line.content.trim().length === 0) {
      pendingBlankSep += line.content + line.eol;
      continue;
    }
    const rawKnown = canSplit ? classifyPackHeading(line.content) : null;
    const known = rawKnown?.isBrief && seenNonBriefSection ? null : rawKnown;
    const isUnknownH2 = canSplit && !known && /^## /.test(line.content) && !(current && current.isBrief);

    if (known?.isBrief) {
      closeCurrent();
      const briefLines: RawLine[] = [];
      let sepBefore = pendingBlankSep;
      let startsEnvelope = false;
      if (pendingEnvLine) {
        briefLines.push(pendingEnvLine);
        if (pendingBlankSep) briefLines.push(...splitLinesWithEol(pendingBlankSep));
        sepBefore = pendingEnvSepBefore;
        startsEnvelope = true;
        pendingEnvLine = null;
        pendingEnvSepBefore = '';
        pendingBlankSep = '';
      }
      briefLines.push(line);
      current = {
        kind: 'brief', key: 'pack:brief', priority: 25, isBrief: true, isCheckpoints: false,
        envelopeGroupId: null, startsEnvelope, sepBefore, headingLine: null, lines: briefLines,
      };
      currentEnvId = null;
      continue;
    }

    if (known || isUnknownH2) {
      seenNonBriefSection = true;
      const spec = known ?? { key: 'pack:other', priority: 45 };
      const wasBrief = current?.isBrief === true;
      closeCurrent();
      if (pendingEnvLine) openPendingEnvelope();
      else if (wasBrief) currentEnvId = null;
      current = {
        kind: 'section', key: spec.key, priority: spec.priority, isBrief: false,
        isCheckpoints: Boolean(spec.isCheckpoints), envelopeGroupId: currentEnvId,
        startsEnvelope: false, sepBefore: pendingBlankSep, headingLine: line, lines: [],
      };
      pendingBlankSep = '';
      continue;
    }

    if (!current) {
      openPendingEnvelope();
      if (currentEnvId !== null) seenNonBriefSection = true;
      current = {
        kind: currentEnvId !== null ? 'section' : 'prelude', key: 'pack:other', priority: 45,
        isBrief: false, isCheckpoints: false, envelopeGroupId: currentEnvId,
        startsEnvelope: false, sepBefore: pendingBlankSep, headingLine: null, lines: [],
      };
      pendingBlankSep = '';
    }
    current.lines.push(line);
    stepDelimiterState(line.content, delim);
  }

  closeCurrent();
  if (pendingEnvLine) {
    segments.push({
      kind: 'prelude', key: 'pack:other', priority: 45, isBrief: false, isCheckpoints: false,
      envelopeGroupId: null, startsEnvelope: true, sepBefore: pendingEnvSepBefore,
      headingLine: null, lines: [{ content: pendingEnvLine.content, eol: '' }],
    });
  }
  return segments;
}

function segmentToPackSubBlock(seg: RawSegment): PackSubBlock {
  if (seg.kind === 'brief') {
    const briefText = joinRawLines(seg.lines);
    return {
      kind: 'atomic', key: 'pack:brief', priority: 25, envelopeGroupId: null,
      startsEnvelope: seg.startsEnvelope, isBrief: true, sepBefore: seg.sepBefore,
      totalItems: 1, render: (k) => (k > 0 ? briefText : ''), renderAll: () => briefText,
    };
  }

  let fixedFooter: { sep: string; text: string } | null = null;
  const bodyLines = [...seg.lines];
  if (seg.isCheckpoints && bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.content === CHECKPOINTS_FOOTER) {
    const footerLine = bodyLines.pop()!;
    let sepBeforeFooter = '';
    while (bodyLines.length > 0 && bodyLines[bodyLines.length - 1]!.content.trim().length === 0) {
      const blank = bodyLines.pop()!;
      sepBeforeFooter = blank.content + blank.eol + sepBeforeFooter;
    }
    if (bodyLines.length > 0) {
      const prev = bodyLines[bodyLines.length - 1]!;
      sepBeforeFooter = prev.eol + sepBeforeFooter;
      bodyLines[bodyLines.length - 1] = { content: prev.content, eol: '' };
    } else if (seg.headingLine) {
      sepBeforeFooter = seg.headingLine.eol + sepBeforeFooter;
    }
    fixedFooter = { sep: sepBeforeFooter || '\n', text: footerLine.content };
  }

  const headingPrefix = seg.headingLine ? seg.headingLine.content + seg.headingLine.eol : '';
  const bodyRaw = joinRawLines(bodyLines);
  const fullSectionText = headingPrefix + bodyRaw + (fixedFooter ? fixedFooter.sep + fixedFooter.text : '');
  const unitList = splitAtomicUnits(bodyRaw);
  const totalItems = unitList.units.length;

  if (totalItems === 0) {
    return {
      key: seg.key, priority: seg.priority, kind: 'atomic', envelopeGroupId: seg.envelopeGroupId,
      startsEnvelope: seg.startsEnvelope, isBrief: false, sepBefore: seg.sepBefore,
      totalItems: 1, render: (k) => (k > 0 ? fullSectionText : ''), renderAll: () => fullSectionText,
    };
  }

  return {
    key: seg.key, priority: seg.priority, kind: 'shrinkable', envelopeGroupId: seg.envelopeGroupId,
    startsEnvelope: seg.startsEnvelope, isBrief: false, sepBefore: seg.sepBefore, totalItems,
    render: (k: number) => {
      if (k <= 0) return '';
      if (k >= totalItems) return fullSectionText;
      return headingPrefix + unitList.render(k) + (fixedFooter ? fixedFooter.sep + fixedFooter.text : '');
    },
    renderAll: () => fullSectionText,
  };
}

/**
 * Decompose `pack.block.text` using canonical headings from `pack-headings.ts`.
 * Enforces byte-for-byte `renderAll() === raw` across LF and CRLF payloads,
 * handles dual `TURN_CONTEXT_ENVELOPE` (`attachBrief` + `renderPack`), resets
 * `<external-data>` depth on canonical boundaries (defending against upstream
 * truncated brief tags), and preserves opaque single-line legacy packs via
 * code-point prefix fitting.
 */
export function decomposePackText(raw: string): DecomposedPack {
  const envelopes = new Map<number, { header: string; sepBefore: string; afterHeaderSep: string }>();

  if (
    raw.length > 0 &&
    !raw.includes('\n') &&
    !raw.includes('\r') &&
    !raw.includes('<external-data') &&
    !isPackBoundaryResetLine(raw)
  ) {
    const cps = Array.from(raw.toWellFormed());
    const block: PackSubBlock = {
      kind: 'shrinkable', key: 'pack:other', priority: 45, envelopeGroupId: null,
      startsEnvelope: false, isBrief: false, sepBefore: '', totalItems: cps.length,
      render: (k: number) => (k <= 0 ? '' : k >= cps.length ? raw : cps.slice(0, k).join('')),
      renderAll: () => raw,
    };
    return { leadingTrivia: '', trailingTrivia: '', envelopes, blocks: [block], renderAll: () => raw };
  }

  const lines = splitLinesWithEol(raw);
  let leadingTrivia = '';
  let trailingTrivia = '';
  let idx = 0;
  while (idx < lines.length && lines[idx]!.content.trim().length === 0) {
    leadingTrivia += lines[idx]!.content + lines[idx]!.eol;
    idx++;
  }
  let endIdx = lines.length;
  while (endIdx > idx && lines[endIdx - 1]!.content.trim().length === 0) endIdx--;
  if (endIdx < lines.length) trailingTrivia = joinRawLines(lines.slice(endIdx));

  const activeLines = lines.slice(idx, endIdx);
  if (activeLines.length === 0) {
    return { leadingTrivia, trailingTrivia, envelopes, blocks: [], renderAll: () => raw };
  }
  const finalLine = activeLines[activeLines.length - 1]!;
  if (finalLine.eol) {
    trailingTrivia = finalLine.eol + trailingTrivia;
    activeLines[activeLines.length - 1] = { content: finalLine.content, eol: '' };
  }

  const blocks = scanPackSegments(activeLines, envelopes).map(segmentToPackSubBlock);
  const renderAll = (): string => {
    let out = leadingTrivia;
    const emittedEnv = new Set<number>();
    for (const b of blocks) {
      if (b.envelopeGroupId !== null && !emittedEnv.has(b.envelopeGroupId)) {
        const env = envelopes.get(b.envelopeGroupId)!;
        out += env.sepBefore + env.header + env.afterHeaderSep + b.renderAll();
        emittedEnv.add(b.envelopeGroupId);
      } else {
        out += b.sepBefore + b.renderAll();
      }
    }
    return out + trailingTrivia;
  };
  return { leadingTrivia, trailingTrivia, envelopes, blocks, renderAll };
}

// ── Structured SessionStart composer (Stage 1 + Stage 2) ────────────────────

export interface SessionStartBlockInput { key: string; priority: number; text: string; kind: 'atomic' | 'digest' | 'pack'; fallback?: string; coaching?: boolean }
export interface SessionStartComposeInput { coreText: string; corePages?: readonly CorePageBoundary[]; sections: SessionStartSection[]; blocks: SessionStartBlockInput[]; harness?: SessionStartHarness; limit?: number }
export interface SessionStartComposeResult { text: string; quiet: boolean; emitted: boolean; first?: SessionStartSection; survivingKeys: ReadonlySet<string>; trimmed: boolean; shedBlocks: number; shedItems: number; briefShed: boolean; coreOmitted: boolean; coreTrimmed: boolean; deliveredCoreChars?: number; renders: number }

interface InternalEntry {
  displayIdx: number;
  ownerKey: string;
  key: string;
  priority: number;
  kind: 'atomic' | 'shrinkable';
  envelopeGroupId: number | null;
  envelopeHeader?: string;
  envelopeAfterSep?: string;
  sepBeforeInEnvelope?: string;
  startsEnvelope: boolean;
  isBrief: boolean;
  fullText: string;
  fallback?: string;
  activeText: string;
  totalItems: number;
  keepCount: number;
  renderShrinkable?: (k: number) => string;
}

function defaultLimitForHarness(harness: SessionStartHarness): number {
  return harness === 'codex' ? CODEX_HOOK_ADDITIONAL_CONTEXT_MAX_BYTES : CLAUDE_HOOK_OUTPUT_CAP_CHARS;
}

export function measureSessionStartOutput(body: string, harness: SessionStartHarness): number {
  if (!body) return 0;
  const safe = body.toWellFormed();
  return harness === 'codex' ? Buffer.byteLength(safe, 'utf8') : safe.length + 1;
}

function sectionPriority(name: SessionStartSection['name']): number {
  const idx = SESSION_START_SECTION_ORDER.indexOf(name);
  return 20 + (idx >= 0 ? idx : SESSION_START_SECTION_ORDER.length);
}

function buildInternalEntries(
  activeSections: readonly SessionStartSection[],
  activeBlocks: readonly SessionStartBlockInput[],
): InternalEntry[] {
  const entries: InternalEntry[] = [];
  let displayIdx = 0;
  let globalEnvId = 1;

  for (const s of activeSections) {
    entries.push({
      displayIdx: displayIdx++, ownerKey: `section:${s.name}`, key: `section:${s.name}`,
      priority: sectionPriority(s.name), kind: 'atomic', envelopeGroupId: null,
      startsEnvelope: false, isBrief: false, fullText: s.text, fallback: s.fallback,
      activeText: s.text, totalItems: 1, keepCount: 1,
    });
  }

  for (const b of activeBlocks) {
    if (b.kind === 'atomic') {
      entries.push({
        displayIdx: displayIdx++, ownerKey: b.key, key: b.key, priority: b.priority,
        kind: 'atomic', envelopeGroupId: null, startsEnvelope: b.text.includes(TURN_CONTEXT_ENVELOPE),
        isBrief: false, fullText: b.text, fallback: b.fallback, activeText: b.text, totalItems: 1, keepCount: 1,
      });
    } else if (b.kind === 'digest') {
      const dec = decomposeDigestText(b.text);
      entries.push(
        dec.totalUnits === 0
          ? {
              displayIdx: displayIdx++, ownerKey: b.key, key: b.key, priority: b.priority,
              kind: 'atomic', envelopeGroupId: null, startsEnvelope: false, isBrief: false,
              fullText: b.text, activeText: b.text, totalItems: 1, keepCount: 1,
            }
          : {
              displayIdx: displayIdx++, ownerKey: b.key, key: b.key, priority: b.priority,
              kind: 'shrinkable', envelopeGroupId: null, startsEnvelope: false, isBrief: false,
              fullText: b.text, activeText: b.text, totalItems: dec.totalUnits, keepCount: dec.totalUnits,
              renderShrinkable: (k) => dec.render(k),
            },
      );
    } else {
      const dec = decomposePackText(b.text);
      const localToGlobal = new Map<number, number>();
      for (const [localId] of dec.envelopes) localToGlobal.set(localId, globalEnvId++);
      for (const sub of dec.blocks) {
        const mappedEnvId = sub.envelopeGroupId !== null ? localToGlobal.get(sub.envelopeGroupId)! : null;
        const envInfo = sub.envelopeGroupId !== null ? dec.envelopes.get(sub.envelopeGroupId) : undefined;
        const full = sub.renderAll();
        entries.push({
          displayIdx: displayIdx++, ownerKey: b.key, key: sub.key, priority: sub.priority,
          kind: sub.kind, envelopeGroupId: mappedEnvId, envelopeHeader: envInfo?.header,
          envelopeAfterSep: envInfo?.afterHeaderSep, sepBeforeInEnvelope: sub.sepBefore,
          startsEnvelope: sub.startsEnvelope, isBrief: sub.isBrief, fullText: full, activeText: full,
          totalItems: sub.totalItems, keepCount: sub.totalItems,
          renderShrinkable: sub.kind === 'shrinkable' ? (k) => sub.render(k) : undefined,
        });
      }
    }
  }
  return entries;
}

/** The parts of a pack that a call gets back once they are trimmed (#13257). */
const TRIMMED_PARTS: ReadonlyArray<[part: string, keys: readonly string[]]> = [
  ['saved facts (call `recall`)', ['pack:hot_facts', 'pack:entity_facts']],
  ['entity cards (call `entity` with a name)', ['pack:entities']],
  ['newer mentions (call `entity` with a name)', ['pack:newer_mentions']],
];

/** The trim marker, naming on the same line the facts and cards that were trimmed and the calls that get them. */
function trimMarkerFor(entries: readonly InternalEntry[]): string {
  const cut = new Set(entries.filter((e) => (e.kind === 'atomic' ? e.activeText !== e.fullText : e.keepCount < e.totalItems)).map((e) => e.key));
  const parts = TRIMMED_PARTS.filter(([, keys]) => keys.some((k) => cut.has(k))).map(([part]) => part);
  return parts.length ? `${SESSION_START_TRIM_MARKER} Not all shown: ${parts.join('; ')}.` : SESSION_START_TRIM_MARKER;
}

function renderEntriesCandidate(
  activeCoreText: string,
  entries: readonly InternalEntry[],
  withMarker: boolean,
): string {
  const chunks: Array<{ text: string; hasEnvelope: boolean }> = [];
  if (activeCoreText) chunks.push({ text: activeCoreText, hasEnvelope: false });

  let i = 0;
  while (i < entries.length) {
    const e = entries[i]!;
    if (e.envelopeGroupId === null) {
      const rendered = e.kind === 'atomic' ? e.activeText : e.renderShrinkable!(e.keepCount);
      if (rendered) {
        chunks.push({ text: rendered, hasEnvelope: e.startsEnvelope || rendered.includes(TURN_CONTEXT_ENVELOPE) });
      }
      i++;
    } else {
      const envId = e.envelopeGroupId;
      const header = e.envelopeHeader ?? TURN_CONTEXT_ENVELOPE;
      const afterSep = e.envelopeAfterSep ?? '\n\n';
      const partsInEnv: Array<{ sepBefore: string; text: string }> = [];
      while (i < entries.length && entries[i]!.envelopeGroupId === envId) {
        const sub = entries[i]!;
        const rendered = sub.kind === 'atomic' ? sub.activeText : sub.renderShrinkable!(sub.keepCount);
        if (rendered) partsInEnv.push({ sepBefore: sub.sepBeforeInEnvelope || '\n\n', text: rendered });
        i++;
      }
      if (partsInEnv.length > 0) {
        let groupText = header + afterSep + partsInEnv[0]!.text;
        for (let j = 1; j < partsInEnv.length; j++) groupText += partsInEnv[j]!.sepBefore + partsInEnv[j]!.text;
        chunks.push({ text: groupText, hasEnvelope: true });
      }
    }
  }

  if (chunks.length === 0) return '';
  const outStrings = chunks.map((c) => c.text);
  if (withMarker) {
    const marker = trimMarkerFor(entries);
    const firstEnvIdx = chunks.findIndex((c) => c.hasEnvelope);
    if (firstEnvIdx >= 0) outStrings.splice(firstEnvIdx, 0, marker);
    else outStrings.push(marker);
  }
  return outStrings.join('\n\n').toWellFormed();
}

interface Stage1CoreResult {
  activeCoreText: string;
  coreOmitted: boolean;
  coreTrimmed: boolean;
  deliveredCoreChars?: number;
  includeMarker: boolean;
  stage1ChangedCore: boolean;
  shedBlocks: number;
  shedItems: number;
  renders: number;
}

function fitCoreStage1(
  coreText: string,
  corePages: readonly CorePageBoundary[] | undefined,
  entries: readonly InternalEntry[],
  measure: (s: string) => number,
  limit: number,
): Stage1CoreResult {
  if (!coreText) {
    return {
      activeCoreText: '', coreOmitted: false, coreTrimmed: false,
      includeMarker: true, stage1ChangedCore: false, shedBlocks: 0, shedItems: 0, renders: 0,
    };
  }
  const health = entries.filter((e) => e.priority === 10);
  const healthTexts = health.map((e, i) => (e.envelopeGroupId !== null && health.findIndex((h) => h.envelopeGroupId === e.envelopeGroupId) === i
    ? `${e.envelopeHeader ?? TURN_CONTEXT_ENVELOPE}\n\n${e.fullText}` : e.fullText));
  let renders = 1;
  const coreAndHealthWithMarker = [coreText, ...healthTexts, SESSION_START_TRIM_MARKER].join('\n\n').toWellFormed();
  if (measure(coreAndHealthWithMarker) <= limit) {
    return {
      activeCoreText: coreText, coreOmitted: false, coreTrimmed: false, deliveredCoreChars: coreText.length,
      includeMarker: true, stage1ChangedCore: false, shedBlocks: 0, shedItems: 0, renders,
    };
  }

  const decCore = decomposeCoreBlock(coreText, corePages);
  const trimCorePages = (withHealth: boolean): Stage1CoreResult | null => {
    if (decCore.pages.length < 2) return null;
    const fits = (p: number): boolean => {
      const parts = [decCore.renderPrefix(p), ...(withHealth ? healthTexts : []), SESSION_START_TRIM_MARKER];
      renders++;
      return measure(parts.join('\n\n')) <= limit;
    };
    if (!fits(1)) return null;
    let lo = 1;
    let hi = decCore.pages.length - 1;
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    return {
      activeCoreText: decCore.renderPrefix(lo),
      coreOmitted: false,
      coreTrimmed: true,
      deliveredCoreChars: decCore.deliveredCharsForPrefix(lo),
      includeMarker: true,
      stage1ChangedCore: true,
      shedBlocks: 0,
      shedItems: decCore.pages.length - lo,
      renders,
    };
  };

  if (healthTexts.length > 0) {
    renders++;
    if (measure([coreText, ...healthTexts].join('\n\n').toWellFormed()) <= limit) {
      return {
        activeCoreText: coreText, coreOmitted: false, coreTrimmed: false, deliveredCoreChars: coreText.length,
        includeMarker: false, stage1ChangedCore: false, shedBlocks: 0, shedItems: 0, renders,
      };
    }
    const trimmedWithHealth = trimCorePages(true);
    if (trimmedWithHealth) return trimmedWithHealth;
    renders++;
    if (measure(`${coreText}\n\n${SESSION_START_TRIM_MARKER}`.toWellFormed()) <= limit) {
      return {
        activeCoreText: coreText, coreOmitted: false, coreTrimmed: false, deliveredCoreChars: coreText.length,
        includeMarker: true, stage1ChangedCore: false, shedBlocks: 0, shedItems: 0, renders,
      };
    }
  }
  renders++;
  if (measure(coreText.toWellFormed()) <= limit) {
    return {
      activeCoreText: coreText, coreOmitted: false, coreTrimmed: false, deliveredCoreChars: coreText.length,
      includeMarker: false, stage1ChangedCore: false, shedBlocks: 0, shedItems: 0, renders,
    };
  }

  const trimmedCoreOnly = trimCorePages(false);
  if (trimmedCoreOnly) return trimmedCoreOnly;

  return {
    activeCoreText: CORE_OMITTED_NOTICE, coreOmitted: true, coreTrimmed: false,
    includeMarker: true, stage1ChangedCore: true, shedBlocks: 1, shedItems: 0, renders,
  };
}

interface Stage2Result { fittedText: string | null; shedBlocks: number; shedItems: number; briefShed: boolean; renders: number }

function shedNonCoreStage2(
  entries: readonly InternalEntry[],
  renderCandidate: (withMarker: boolean) => string,
  measure: (s: string) => number,
  limit: number,
  includeMarker: boolean,
  stage1ChangedCore: boolean,
): Stage2Result {
  let renders = 0;
  let shedBlocks = 0;
  let shedItems = 0;
  let briefShed = false;

  if (stage1ChangedCore) {
    const candidate = renderCandidate(includeMarker);
    renders++;
    if (measure(candidate) <= limit) {
      return { fittedText: candidate, shedBlocks, shedItems, briefShed, renders };
    }
  }

  const shedOrder = [...entries].sort((a, b) => b.priority - a.priority || b.displayIdx - a.displayIdx);
  for (const entry of shedOrder) {
    if (entry.kind === 'atomic') {
      entry.activeText = '';
      const omittedCandidate = renderCandidate(includeMarker);
      renders++;
      if (measure(omittedCandidate) <= limit) {
        if (entry.fallback && entry.fallback !== entry.fullText) {
          entry.activeText = entry.fallback;
          const fbCandidate = renderCandidate(includeMarker);
          renders++;
          if (measure(fbCandidate) <= limit) {
            return { fittedText: fbCandidate, shedBlocks: shedBlocks + 1, shedItems, briefShed, renders };
          }
          entry.activeText = '';
        }
        shedBlocks += 1;
        if (entry.isBrief) briefShed = true;
        return { fittedText: omittedCandidate, shedBlocks, shedItems, briefShed, renders };
      }
      shedBlocks += 1;
      if (entry.isBrief) briefShed = true;
    } else {
      const n = entry.totalItems;
      entry.keepCount = 0;
      const zeroCandidate = renderCandidate(includeMarker);
      renders++;
      if (measure(zeroCandidate) > limit) {
        shedBlocks += 1;
        continue;
      }
      let lo = 0;
      let hi = n - 1;
      let bestCandidate = zeroCandidate;
      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        entry.keepCount = mid;
        const candidate = renderCandidate(includeMarker);
        renders++;
        if (measure(candidate) <= limit) {
          lo = mid;
          bestCandidate = candidate;
        } else {
          hi = mid - 1;
        }
      }
      entry.keepCount = lo;
      if (lo === 0) shedBlocks += 1;
      else shedItems += n - lo;
      return { fittedText: bestCandidate, shedBlocks, shedItems, briefShed, renders };
    }
  }

  return { fittedText: null, shedBlocks, shedItems, briefShed, renders };
}

interface FitCoreResult { text: string; survivingKeys: Set<string>; trimmed: boolean; shedBlocks: number; shedItems: number; briefShed: boolean; coreOmitted: boolean; coreTrimmed: boolean; deliveredCoreChars?: number; renders: number }

function fitSessionStartOnce(
  coreText: string,
  corePages: readonly CorePageBoundary[] | undefined,
  sections: readonly SessionStartSection[],
  blocks: readonly SessionStartBlockInput[],
  harness: SessionStartHarness,
  limit: number,
): FitCoreResult {
  const activeSections = sections.filter((s) => s.text.length > 0);
  const activeBlocks = blocks.filter((b) => b.text.length > 0);
  const measure = (s: string) => measureSessionStartOutput(s, harness);

  // Fast path: exact legacy display order, zero decomposition, zero marker.
  const fastParts: string[] = [];
  if (coreText) fastParts.push(coreText);
  for (const s of activeSections) fastParts.push(s.text);
  for (const b of activeBlocks) fastParts.push(b.text);
  const fastBody = fastParts.join('\n\n').toWellFormed();

  if (measure(fastBody) <= limit) {
    const survivingKeys = new Set<string>();
    if (coreText) survivingKeys.add('core');
    for (const s of activeSections) survivingKeys.add(`section:${s.name}`);
    for (const b of activeBlocks) survivingKeys.add(b.key);
    return {
      text: fastBody, survivingKeys, trimmed: false, shedBlocks: 0, shedItems: 0,
      briefShed: false, coreOmitted: false, coreTrimmed: false,
      ...(coreText ? { deliveredCoreChars: coreText.length } : {}), renders: 1,
    };
  }

  const entries = buildInternalEntries(activeSections, activeBlocks);
  const stage1 = fitCoreStage1(coreText, corePages, entries, measure, limit);
  let { activeCoreText, coreOmitted, coreTrimmed, deliveredCoreChars } = stage1;
  const renderCandidate = (withMarker: boolean) => renderEntriesCandidate(activeCoreText, entries, withMarker);

  const stage2 = shedNonCoreStage2(entries, renderCandidate, measure, limit, stage1.includeMarker, stage1.stage1ChangedCore);
  let fittedText = stage2.fittedText;

  // Empty / minimum-budget guard: never return over-cap output or a bare trim marker.
  if (fittedText === null) {
    if (stage1.includeMarker) {
      const noMarker = renderCandidate(false);
      if (measure(noMarker) <= limit) fittedText = noMarker;
    }
    if (fittedText === null) {
      if (activeCoreText && coreText) {
        coreOmitted = true;
        coreTrimmed = false;
        deliveredCoreChars = undefined;
      }
      activeCoreText = '';
      fittedText = '';
    }
  }

  const survivingKeys = new Set<string>();
  if (activeCoreText && !coreOmitted) survivingKeys.add('core');
  for (const e of entries) {
    const survived = e.kind === 'atomic' ? e.activeText.length > 0 : e.keepCount > 0;
    if (survived) {
      survivingKeys.add(e.ownerKey);
      survivingKeys.add(e.key);
    }
  }

  return {
    text: fittedText,
    survivingKeys,
    trimmed: true,
    shedBlocks: stage1.shedBlocks + stage2.shedBlocks,
    shedItems: stage1.shedItems + stage2.shedItems,
    briefShed: stage2.briefShed,
    coreOmitted,
    coreTrimmed,
    ...(deliveredCoreChars !== undefined ? { deliveredCoreChars } : {}),
    renders: 1 + stage1.renders + stage2.renders,
  };
}

/**
 * Structured SessionStart composer honoring priority shedding (`B1`),
 * per-harness limits (Claude Code 10,000 chars incl. `\n`; Codex 10,000 UTF-8
 * bytes of decoded `additionalContext`), and `first_session` quiet + receipt
 * semantics.
 */
export function composeSessionStart(input: SessionStartComposeInput): SessionStartComposeResult {
  const harness: SessionStartHarness = input.harness ?? 'claude-code';
  const limit = input.limit ?? defaultLimitForHarness(harness);
  const first = input.sections.find((s) => s.name === 'first_session' && s.text.length > 0);

  if (first) {
    const hasCoaching = input.blocks.some((b) => b.coaching);
    const withoutCoaching = hasCoaching ? input.blocks.filter((b) => !b.coaching) : input.blocks;
    const resWithout = fitSessionStartOnce(input.coreText, input.corePages, input.sections, withoutCoaching, harness, limit);
    if (resWithout.survivingKeys.has('section:first_session') && resWithout.text.includes(first.text)) {
      return { ...resWithout, quiet: true, emitted: true, first };
    }
    if (!hasCoaching) return { ...resWithout, quiet: false, emitted: false, first };
    const resWith = fitSessionStartOnce(input.coreText, input.corePages, input.sections, input.blocks, harness, limit);
    const emitted = resWith.survivingKeys.has('section:first_session') && resWith.text.includes(first.text);
    return { ...resWith, renders: resWithout.renders + resWith.renders, quiet: false, emitted, first };
  }

  const res = fitSessionStartOnce(input.coreText, input.corePages, input.sections, input.blocks, harness, limit);
  return { ...res, quiet: false, emitted: false };
}

// ── Backwards-compatible legacy exports ─────────────────────────────────────

function classifyLegacyParts(
  parts: readonly string[],
  coaching?: ReadonlySet<string>,
): SessionStartBlockInput[] {
  return parts
    .filter((p) => p.length > 0)
    .map((text, idx) => {
      if (coaching?.has(text)) return { key: `coaching:${idx}`, priority: 60, text, kind: 'atomic' as const, coaching: true };
      if (text.startsWith('From MEMORY.md:')) return { key: `digest:${idx}`, priority: 30, text, kind: 'digest' as const };
      if (
        text.includes(TURN_CONTEXT_ENVELOPE) ||
        text.startsWith(CHECKPOINTS_HEADER) ||
        text.startsWith(PACK_HEADERS[0]) ||
        text.startsWith(PACK_HEADERS[1]) ||
        text.startsWith(PACK_HEADERS[2]) ||
        text.startsWith(ENTITY_FACTS_HEADER) ||
        text.startsWith(NEWER_MENTIONS_HEADER) ||
        text.startsWith(BRIEF_HEADER) ||
        text.startsWith(BRIEF_PULL_HEADER)
      ) {
        return { key: `pack:${idx}`, priority: 45, text, kind: 'pack' as const };
      }
      return { key: `part:${idx}`, priority: 35, text, kind: 'pack' as const };
    });
}

/**
 * Onboarding PR 2 backwards-compatible wrapper: core, then named sections in
 * priority order, then the other parts. When `first_session` is present,
 * coaching parts are omitted only if the final payload still holds `first`
 * whole (`quiet`); `emitted` reports whether the payload carries it.
 */
export function composeSessionStartWithSections(
  coreText: string,
  sections: SessionStartSection[],
  parts: string[],
  coaching: ReadonlySet<string>,
  harness: SessionStartHarness = 'claude-code',
): { text: string; quiet: boolean; emitted: boolean; first?: SessionStartSection } {
  const res = composeSessionStart({
    coreText,
    sections,
    blocks: classifyLegacyParts(parts, coaching),
    harness,
  });
  return { text: res.text, quiet: res.quiet, emitted: res.emitted, ...(res.first ? { first: res.first } : {}) };
}

/**
 * Backwards-compatible wrapper over `composeSessionStart` for callers passing
 * plain `(coreText, parts)` strings.
 */
export function composeSessionStartOutput(
  coreText: string,
  parts: string[],
  harness: SessionStartHarness = 'claude-code',
): string {
  return composeSessionStart({ coreText, sections: [], blocks: classifyLegacyParts(parts), harness }).text;
}
