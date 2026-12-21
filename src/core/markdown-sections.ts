/**
 * Shared streaming UTF-8 byte-range Markdown ATX heading scanner (ossgb-1206 A1).
 *
 * Used by both `get_page section:` (src/core/ops/get-page-slice.ts) and
 * `edit_page section:` (src/core/persistence/page-edit.ts, inline and
 * streaming-segmented) so read and write resolve the exact same heading match,
 * heading_path, duplicate count, code-fence rules, and `<!-- timeline -->`
 * boundary.
 */
import { HEADING, HEADING_MAX_CHARS, clip } from './page-window/window.ts';
import { stepCodeFence } from './fence-scan.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from './facts-fence.ts';
import { TAKES_FENCE_BEGIN, TAKES_FENCE_END } from './takes-fence.ts';

/** Headings listed in section-miss errors (shared by get_page and edit_page). */
export const SECTION_HEADINGS_LISTED = 20;
/** Exact timeline sentinel line that ends any open truth section (never bare `---`). */
export const TIMELINE_SENTINEL_LINE = '<!-- timeline -->';

const NL = 0x0a;
/** A single line longer than this is emitted in pieces sharing its 1-based line number. */
const LINE_PIECE_BYTES = 1024 * 1024;
const PROTECTED_MARKERS = [FACTS_FENCE_BEGIN, FACTS_FENCE_END, TAKES_FENCE_BEGIN, TAKES_FENCE_END];
const PROTECTED_MARKER_RE = new RegExp(PROTECTED_MARKERS.map(m => m.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');

/** Case-insensitive, whitespace-folded heading key with optional leading ATX hashes stripped. */
export function normalizeSectionHeading(heading: string): string {
  return heading.replace(/^\s*#{1,6}(?=\s)/, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Fold parsed heading text without treating literal hashes in its title as ATX syntax (#12887). */
export function normalizeParsedSectionHeading(heading: string): string {
  return heading.replace(/\s+/g, ' ').trim().toLowerCase();
}

/** Strip optional leading ATX hashes from a user-supplied heading (for create_if_missing `## <heading>`). */
export function stripLeadingHeadingHashes(heading: string): string {
  return heading.trim().replace(/^#{1,6}[ \t]+/, '').trim();
}

export interface MarkdownSectionSpan {
  heading: string;
  level: number;
  headingPath: string[];
  lineStart: number;
  /** 1-based line number of the last non-blank line in the section (>= lineStart). */
  lineEnd: number;
  /** UTF-8 byte offset of the heading line start. */
  byteStart: number;
  /** UTF-8 byte offset immediately after the heading line's `\n` (or EOF). */
  headingLineEnd: number;
  /** True when the heading line ended with `\n`. */
  headingHasNewline: boolean;
  /** UTF-8 byte offset of the first non-blank line in the section body, or -1 if the body has only blank lines. */
  firstContentStart: number;
  /** UTF-8 byte offset immediately after the last non-blank line in the section (including its `\n` if present). */
  contentEnd: number;
  /** True when the last non-blank line in the section ended with `\n`. */
  contentHasNewline: boolean;
  /** True when at least one non-blank line appeared after the heading line. */
  hasBody: boolean;
  /** True when the first line immediately following the heading line was blank. */
  blankAfterHeading: boolean;
  /** UTF-8 byte offset where the section ends (start of next heading of level <= this heading, `<!-- timeline -->`, or EOF). */
  byteEnd: number;
  /** True when the section terminated at `<!-- timeline -->`. */
  endedAtTimeline: boolean;
  /** True when this heading was matched after `<!-- timeline -->` (only possible with timelinePolicy: 'continue-if-unmatched'). */
  inTimeline: boolean;
  /** Raw text of the next heading line that closed this section, or null when ended at timeline/EOF. */
  nextHeadingLine: string | null;
  /** First non-blank trimmed line of the section body (for prepend right-edge validation), or null when empty. */
  firstNonBlankLine: string | null;
  /** True when the last non-blank line inside this section body was a bare `---` rule (for append left-edge validation). */
  endsWithDash: boolean;
}

export interface ScanSectionsOptions {
  /** Target heading text to match (normalized with normalizeSectionHeading). */
  targetHeading?: string;
  /** Ignore ATX headings, code fences, and timeline markers inside takes/facts fences (for raw stored bodies). */
  skipProtectedFences?: boolean;
  /** Stop scanning once the first matched section closes (used by segmented get_page section: to bound read bytes). */
  stopAfterFirstMatch?: boolean;
  /**
   * How to behave at `<!-- timeline -->`:
   * - 'stop' (default, used by edit_page): truth-only; stop scanning immediately at the separator.
   * - 'continue-if-unmatched' (used by get_page section:): stop if a truth match was already found, otherwise reset heading_path and keep searching inside timeline.
   */
  timelinePolicy?: 'stop' | 'continue-if-unmatched';
  /** Callback invoked for every line (and continuation piece) inside the FIRST matched section. */
  onFirstMatchLine?: (text: string, line: number, continued: boolean) => void;
  /** Explicit scan byte ceiling; throws when exceeded (guard for segmented scans). */
  maxScanBytes?: number;
  onScanLimitExceeded?: (scannedBytes: number, maxScanBytes: number) => Error;
}

export interface ScanSectionsResult {
  matches: MarkdownSectionSpan[];
  listedHeadings: string[];
  totalHeadings: number;
  /** UTF-8 byte offset of the `<!-- timeline -->` line (or total scanned bytes if none). */
  truthEndByte: number;
  /** Last up to 2 raw bytes immediately preceding truthEndByte (for create_if_missing spacing). */
  truthTailBytes: number[];
  /** A heading appended at truthEndByte would still be inside an unclosed code fence (#12902). */
  truthEndsInCodeFence: boolean;
  /** True when the last non-blank line before truthEndByte was a bare `---` rule. */
  truthEndsWithDash: boolean;
  /** True when the scan encountered `<!-- timeline -->`. */
  sawTimeline: boolean;
  /** Total UTF-8 bytes scanned. */
  scannedBytes: number;
}

interface OpenMatch {
  span: MarkdownSectionSpan;
  sawLineAfterHeading: boolean;
  isFirst: boolean;
  fallback: boolean;
}

const MAX_FALLBACK_BUFFER_CHARS = 2 * 1024 * 1024;

/**
 * Incremental UTF-8 byte-range heading scanner. Feed arbitrary Buffer/Uint8Array
 * chunks with `push()` (stopping early when `done` is true), then call `finish()`.
 */
export class SectionScanner {
  private readonly wantExact: string | null;
  private readonly wantFallback: string | null;
  private readonly skipProtectedFences: boolean;
  private readonly stopAfterFirstMatch: boolean;
  private readonly timelinePolicy: 'stop' | 'continue-if-unmatched';
  private readonly onFirstMatchLine?: (text: string, line: number, continued: boolean) => void;
  private readonly maxScanBytes?: number;
  private readonly onScanLimitExceeded?: (scannedBytes: number, maxScanBytes: number) => Error;

  private carry: Buffer[] = [];
  private carryBytes = 0;
  private line = 1;
  private lineByteStart = 0;
  private byteOffset = 0;
  private continued = false;
  private codeFence: string | null = null;
  private protectedFence: 'facts' | 'takes' | null = null;

  private readonly stack: Array<{ level: number; text: string }> = [];
  private readonly listedHeadings: string[] = [];
  private totalHeadings = 0;
  private readonly matches: MarkdownSectionSpan[] = [];
  private readonly fallbackMatches: MarkdownSectionSpan[] = [];
  private readonly openMatches: OpenMatch[] = [];
  private sawFirstMatch = false;
  private sawFirstFallback = false;
  private fallbackLines: Array<{ text: string; line: number; continued: boolean }> = [];
  private fallbackChars = 0;
  private fallbackOverflowLastLine = 0;

  private truthEndByte: number | null = null;
  private truthTailBytes: number[] = [];
  private truthEndsWithDash = false;
  private inTimeline = false;
  private sawTimeline = false;
  private stopped = false;

  constructor(opts: ScanSectionsOptions = {}) {
    this.wantExact = opts.targetHeading !== undefined ? normalizeParsedSectionHeading(opts.targetHeading) : null;
    const stripped = opts.targetHeading !== undefined ? normalizeSectionHeading(opts.targetHeading) : null;
    this.wantFallback = stripped !== null && stripped !== this.wantExact ? stripped : null;
    this.skipProtectedFences = opts.skipProtectedFences === true;
    this.stopAfterFirstMatch = opts.stopAfterFirstMatch === true;
    this.timelinePolicy = opts.timelinePolicy ?? 'stop';
    this.onFirstMatchLine = opts.onFirstMatchLine;
    this.maxScanBytes = opts.maxScanBytes;
    this.onScanLimitExceeded = opts.onScanLimitExceeded;
  }

  /** True once scanning may stop early (timeline reached, or first match closed when stopAfterFirstMatch is set). */
  get done(): boolean {
    return this.stopped;
  }

  push(chunk: Uint8Array): void {
    if (this.stopped || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    let at = 0;
    while (at < buf.length && !this.stopped) {
      const nl = buf.indexOf(NL, at);
      if (nl !== -1) {
        const piece = buf.subarray(at, nl);
        const raw = this.takeCarry(piece);
        const byteLen = raw.length + 1;
        this.recordScanned(byteLen);
        this.processLine(raw, true);
        if (this.stopped) return;
        this.byteOffset += byteLen;
        this.line++;
        this.lineByteStart = this.byteOffset;
        this.continued = false;
        at = nl + 1;
      } else {
        const rest = buf.subarray(at);
        this.carry.push(rest);
        this.carryBytes += rest.length;
        at = buf.length;
        if (this.carryBytes > LINE_PIECE_BYTES) {
          this.flushOversizedPiece();
        }
      }
    }
  }

  finish(): ScanSectionsResult {
    if (!this.stopped && this.carryBytes > 0) {
      const raw = this.takeCarry(Buffer.alloc(0));
      this.recordScanned(raw.length);
      this.processLine(raw, false);
      if (!this.stopped) {
        this.byteOffset += raw.length;
      }
    }
    const endByte = this.inTimeline ? this.byteOffset : (this.truthEndByte ?? this.byteOffset);
    this.closeOpenFromLevel(0, endByte, false, null);
    const useFallback = this.matches.length === 0 && this.fallbackMatches.length > 0;
    const outMatches = useFallback ? this.fallbackMatches : this.matches;
    outMatches.sort((a, b) => a.byteStart - b.byteStart);
    if (useFallback && this.onFirstMatchLine) {
      for (const entry of this.fallbackLines) {
        this.onFirstMatchLine(entry.text, entry.line, entry.continued);
      }
      if (this.fallbackOverflowLastLine > 0) {
        this.onFirstMatchLine('.', this.fallbackOverflowLastLine, false);
      }
    }
    return {
      matches: outMatches,
      listedHeadings: this.listedHeadings,
      totalHeadings: this.totalHeadings,
      truthEndByte: this.truthEndByte ?? this.byteOffset,
      truthTailBytes: this.truthTailBytes,
      truthEndsInCodeFence: !this.sawTimeline && this.codeFence !== null,
      truthEndsWithDash: this.truthEndsWithDash,
      sawTimeline: this.sawTimeline,
      scannedBytes: this.byteOffset,
    };
  }

  private recordScanned(addedBytes: number): void {
    if (this.maxScanBytes !== undefined && this.byteOffset + addedBytes > this.maxScanBytes) {
      const scanned = this.byteOffset + addedBytes;
      throw this.onScanLimitExceeded
        ? this.onScanLimitExceeded(scanned, this.maxScanBytes)
        : new Error(`Section scan exceeded limit (${scanned} > ${this.maxScanBytes} bytes).`);
    }
  }

  private takeCarry(tail: Buffer): Buffer {
    if (this.carry.length === 0) return tail;
    const joined = tail.length ? Buffer.concat([...this.carry, tail]) : Buffer.concat(this.carry);
    this.carry = [];
    this.carryBytes = 0;
    return joined;
  }

  private flushOversizedPiece(): void {
    const joined = Buffer.concat(this.carry);
    let cut = joined.length;
    while (cut > 0 && (joined[cut - 1]! & 0xc0) === 0x80) cut--;
    if (cut > 0 && joined[cut - 1]! >= 0xc0) cut--;
    if (cut === 0) cut = joined.length;
    const headBuf = joined.subarray(0, cut);
    this.carry = cut < joined.length ? [joined.subarray(cut)] : [];
    this.carryBytes = joined.length - cut;
    this.recordScanned(headBuf.length);
    this.processLine(headBuf, false, true);
    if (!this.stopped) {
      this.byteOffset += headBuf.length;
      this.continued = true;
    }
  }

  private updateTailBytes(raw: Buffer, hasNewline: boolean): void {
    if (hasNewline) {
      const prev = raw.length > 0 ? raw[raw.length - 1]! : this.truthTailBytes[this.truthTailBytes.length - 1];
      this.truthTailBytes = prev !== undefined ? [prev, NL] : [NL];
    } else if (raw.length >= 2) {
      this.truthTailBytes = [raw[raw.length - 2]!, raw[raw.length - 1]!];
    } else if (raw.length === 1) {
      const prev = this.truthTailBytes[this.truthTailBytes.length - 1];
      this.truthTailBytes = prev !== undefined ? [prev, raw[0]!] : [raw[0]!];
    }
  }

  private updateProtectedFence(text: string): boolean {
    if (!this.skipProtectedFences) return false;
    const wasProtected = this.protectedFence !== null;
    let sawMarker = false;
    PROTECTED_MARKER_RE.lastIndex = 0;
    for (const m of text.matchAll(PROTECTED_MARKER_RE)) {
      sawMarker = true;
      const marker = m[0];
      if (this.protectedFence === null) {
        if (marker === FACTS_FENCE_BEGIN) this.protectedFence = 'facts';
        else if (marker === TAKES_FENCE_BEGIN) this.protectedFence = 'takes';
      } else if (marker === (this.protectedFence === 'facts' ? FACTS_FENCE_END : TAKES_FENCE_END)) {
        this.protectedFence = null;
      }
    }
    return wasProtected || sawMarker || this.protectedFence !== null;
  }

  private closeOpenFromLevel(level: number, endByte: number, endedAtTimeline: boolean, nextHeadingLine: string | null): void {
    for (let i = this.openMatches.length - 1; i >= 0; i--) {
      const m = this.openMatches[i]!;
      if (level > 0 && m.span.level < level) continue;
      m.span.byteEnd = endByte;
      m.span.endedAtTimeline = endedAtTimeline;
      m.span.nextHeadingLine = nextHeadingLine;
      if (m.fallback) {
        this.fallbackMatches.push(m.span);
      } else {
        this.matches.push(m.span);
      }
      this.openMatches.splice(i, 1);
      if (!m.fallback && m.isFirst && this.stopAfterFirstMatch) {
        this.stopped = true;
      }
    }
  }

  private processLine(raw: Buffer, hasNewline: boolean, isOversizedPiece = false): void {
    const text = raw.toString('utf8');
    const matchText = text.endsWith('\r') ? text.slice(0, -1) : text;
    const lineEndByte = this.byteOffset + raw.length + (hasNewline ? 1 : 0);

    let headingMatch: RegExpExecArray | null = null;
    if (!this.continued) {
      const inProtected = this.updateProtectedFence(matchText);
      if (!inProtected) {
        const fenceStep = stepCodeFence(matchText, this.codeFence);
        if (fenceStep.isFenceLine) {
          this.codeFence = fenceStep.open;
        } else if (this.codeFence === null) {
          if (!this.inTimeline && matchText.trim() === TIMELINE_SENTINEL_LINE) {
            this.sawTimeline = true;
            if (this.truthEndByte === null) this.truthEndByte = this.lineByteStart;
            this.closeOpenFromLevel(0, this.lineByteStart, true, null);
            if (this.timelinePolicy === 'continue-if-unmatched' && !this.sawFirstMatch && !this.sawFirstFallback) {
              this.stack.length = 0;
              this.inTimeline = true;
              return;
            }
            this.stopped = true;
            return;
          }
          headingMatch = HEADING.exec(matchText);
        }
      }
    } else if (this.skipProtectedFences) {
      this.updateProtectedFence(matchText);
    }

    if (!this.inTimeline) {
      this.updateTailBytes(raw, hasNewline);
      if (!this.continued) {
        const trimmed = matchText.trim();
        if (trimmed.length > 0) this.truthEndsWithDash = trimmed === '---';
      } else if (matchText.trim().length > 0) {
        this.truthEndsWithDash = false;
      }
    }

    let openedNow: OpenMatch | null = null;
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const headingText = headingMatch[2]!;
      this.closeOpenFromLevel(level, this.lineByteStart, false, matchText);
      if (this.stopped) return;
      while (this.stack.length && this.stack[this.stack.length - 1]!.level >= level) this.stack.pop();
      this.totalHeadings++;
      if (this.listedHeadings.length < SECTION_HEADINGS_LISTED) {
        this.listedHeadings.push(clip(headingText, HEADING_MAX_CHARS));
      }
      const path = [...this.stack.map(s => s.text), headingText];
      this.stack.push({ level, text: headingText });

      const normHeading = this.wantExact !== null ? normalizeParsedSectionHeading(headingText) : null;
      const exactHit = normHeading !== null && normHeading === this.wantExact;
      const fallbackHit = !exactHit && normHeading !== null && this.wantFallback !== null && normHeading === this.wantFallback && !this.sawFirstMatch;
      if (exactHit || fallbackHit) {
        const isFirst = exactHit ? !this.sawFirstMatch : !this.sawFirstFallback;
        if (exactHit) {
          this.sawFirstMatch = true;
          this.fallbackLines = [];
        } else {
          this.sawFirstFallback = true;
        }
        const span: MarkdownSectionSpan = {
          heading: headingText,
          level,
          headingPath: path,
          lineStart: this.line,
          lineEnd: this.line,
          byteStart: this.lineByteStart,
          headingLineEnd: lineEndByte,
          headingHasNewline: hasNewline,
          firstContentStart: -1,
          contentEnd: lineEndByte,
          contentHasNewline: hasNewline,
          hasBody: false,
          blankAfterHeading: false,
          byteEnd: lineEndByte,
          endedAtTimeline: false,
          inTimeline: this.inTimeline,
          nextHeadingLine: null,
          firstNonBlankLine: null,
          endsWithDash: false,
        };
        openedNow = { span, sawLineAfterHeading: false, isFirst, fallback: !exactHit };
        this.openMatches.push(openedNow);
      }
    }

    if (this.openMatches.length === 0) return;

    const isBlank = !matchText.trim();
    for (const m of this.openMatches) {
      if (m !== openedNow) {
        if (!this.continued && !m.sawLineAfterHeading) {
          m.sawLineAfterHeading = true;
          if (isBlank && !isOversizedPiece) m.span.blankAfterHeading = true;
        }
        if (!isBlank) {
          if (m.span.firstContentStart === -1) {
            m.span.firstContentStart = this.lineByteStart;
            m.span.firstNonBlankLine = this.continued ? '' : matchText.trim();
          }
          m.span.hasBody = true;
          m.span.lineEnd = this.line;
          m.span.contentEnd = lineEndByte;
          m.span.contentHasNewline = hasNewline;
          m.span.endsWithDash = !this.continued && matchText.trim() === '---';
        }
      }
      if (m.isFirst && this.onFirstMatchLine) {
        if (!m.fallback) {
          this.onFirstMatchLine(text, this.line, this.continued);
        } else if (!this.sawFirstMatch) {
          if (this.fallbackChars < MAX_FALLBACK_BUFFER_CHARS) {
            this.fallbackLines.push({ text, line: this.line, continued: this.continued });
            this.fallbackChars += text.length;
          } else if (text.trim()) {
            this.fallbackOverflowLastLine = this.line;
          }
        }
      }
    }
  }
}

/** Synchronous scan over an inline UTF-8 Buffer or string. */
export function scanMarkdownSectionsSync(input: Buffer | Uint8Array | string, opts: ScanSectionsOptions = {}): ScanSectionsResult {
  const scanner = new SectionScanner(opts);
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  scanner.push(bytes);
  return scanner.finish();
}

/** Streaming scan over an AsyncIterable of UTF-8 chunks (segmented pages and get_page streams). */
export async function scanMarkdownSectionsStream(stream: AsyncIterable<Uint8Array>, opts: ScanSectionsOptions = {}): Promise<ScanSectionsResult> {
  const scanner = new SectionScanner(opts);
  for await (const chunk of stream) {
    scanner.push(chunk);
    if (scanner.done) break;
  }
  return scanner.finish();
}
