import { StringDecoder } from 'node:string_decoder';
import {
  bareTimelineSectionLine,
  FENCE_TOGGLE_RE,
  isBareTimelineHeading,
  isTimelineHeadingAfterDash,
  timelineSentinelKind,
} from './markdown.ts';

/** Trailing empty sentinel serializeMarkdown writes when a timeline-less truth holds a bare dated Timeline/History section (#7738). */
export const EMPTY_TIMELINE_SENTINEL = '\n\n<!-- timeline -->';

interface FenceToken {
  c: number;
  n: number;
  blank: boolean;
}

const FENCE_LEAD = 0;
const FENCE_RUN = 1;
const FENCE_REST = 2;
const FENCE_NONE = 3;

/**
 * O(1)-memory streaming equivalent of `needsEmptyTimelineSentinel` (markdown.ts) over streamed truth bytes:
 * returns true iff `findTimelineSplitIndex(lines) === -1 && findBareTimelineSection(lines) !== null`,
 * so timeline-less segmented renderers emit the same trailing empty `<!-- timeline -->` sentinel as
 * `serializeMarkdown` without materializing the page body.
 */
export class StreamedTruthSentinelTracker {
  // Collapse any consecutive run of >=3 whitespace chars or >=3 '*' chars to length 2 before capping at 64 chars.
  // Every classifier regex (FENCE_TOGGLE_RE, isBareTimelineHeading, isTimelineHeadingAfterDash, timelineSentinelKind,
  // bareTimelineSectionLine, DATED_BULLET_RE) is invariant under this compression and finishes well before char 64.
  private static readonly MAX_COMPRESSED_CHARS = 64;
  private readonly decoder = new StringDecoder('utf8');
  private line = '';
  private sawLineChar = false;
  private wsRun = 0;
  private starRun = 0;

  // Per-line CommonMark fence token scanner (exact match with fence-scan.ts stepFenceWalk on arbitrary-length lines).
  private fencePhase = FENCE_LEAD;
  private fenceSpaces = 0;
  private fenceChar = 0;
  private fenceRun = 0;
  private fenceBlank = true;
  private fenceTrailingCr = false;

  // findLineOutsideFencedCode state for timeline sentinels.
  private sentinelWalk: { open: FenceToken | null; mispaired: boolean } = { open: null, mispaired: false };
  private hasQuotedSentinel = false;
  private hasOutsideSentinel = false;
  private sentinelDecided = false;
  private pendingDash: { inFence: boolean; mispaired: boolean } | null = null;

  // findBareTimelineSection state.
  private inBareFence = false;
  private sawContent = false;
  private candidate: { datedBullets: number } | null = null;
  private foundBareSection = false;

  private stepFenceChar(c: number): void {
    if (this.fencePhase === FENCE_NONE) return;
    if (this.fencePhase === FENCE_LEAD) {
      if (c === 32 && this.fenceSpaces < 3) { this.fenceSpaces++; return; }
      if (c === 96 || c === 126) {
        this.fencePhase = FENCE_RUN;
        this.fenceChar = c;
        this.fenceRun = 1;
        this.fenceBlank = true;
        this.fenceTrailingCr = false;
        return;
      }
      this.fencePhase = FENCE_NONE;
      return;
    }
    if (this.fencePhase === FENCE_RUN) {
      if (c === this.fenceChar) { this.fenceRun++; return; }
      if (this.fenceRun < 3) { this.fencePhase = FENCE_NONE; return; }
      this.fencePhase = FENCE_REST;
    }
    if (this.fenceTrailingCr) { this.fencePhase = FENCE_NONE; return; }
    if (c === 13) { this.fenceTrailingCr = true; return; }
    if (c === 0x2028 || c === 0x2029 || (this.fenceChar === 96 && c === 96)) {
      this.fencePhase = FENCE_NONE;
      return;
    }
    if (c !== 32 && c !== 9) this.fenceBlank = false;
  }

  private finishFenceToken(): FenceToken | null {
    const token: FenceToken | null = (this.fencePhase === FENCE_RUN && this.fenceRun >= 3) || this.fencePhase === FENCE_REST
      ? { c: this.fenceChar, n: this.fenceRun, blank: this.fenceBlank }
      : null;
    this.fencePhase = FENCE_LEAD;
    this.fenceSpaces = 0;
    this.fenceChar = 0;
    this.fenceRun = 0;
    this.fenceBlank = true;
    this.fenceTrailingCr = false;
    return token;
  }

  private feedText(text: string): void {
    let i = 0;
    const len = text.length;
    while (i < len && !this.sentinelDecided) {
      if (this.line.length >= StreamedTruthSentinelTracker.MAX_COMPRESSED_CHARS && this.fencePhase === FENCE_NONE) {
        const nl = text.indexOf('\n', i);
        if (nl === -1) return;
        this.flushLine();
        i = nl + 1;
        continue;
      }
      const ch = text[i]!;
      if (ch === '\n') {
        this.flushLine();
        i++;
        continue;
      }
      this.sawLineChar = true;
      const c = text.charCodeAt(i);
      this.stepFenceChar(c);
      if (this.line.length < StreamedTruthSentinelTracker.MAX_COMPRESSED_CHARS) {
        const isWs = c <= 0x20
          ? (c === 0x20 || c === 0x09 || c === 0x0d || c === 0x0b || c === 0x0c)
          : (c >= 0xa0 && /\s/.test(ch));
        if (isWs) {
          this.wsRun++;
          this.starRun = 0;
          if (this.wsRun <= 2) this.line += ch;
        } else if (ch === '*') {
          this.starRun++;
          this.wsRun = 0;
          if (this.starRun <= 2) this.line += ch;
        } else {
          this.wsRun = 0;
          this.starRun = 0;
          this.line += ch;
        }
      }
      i++;
    }
  }

  private flushLine(): void {
    const raw = this.line;
    const token = this.finishFenceToken();
    this.line = '';
    this.sawLineChar = false;
    this.wsRun = 0;
    this.starRun = 0;
    this.onLine(raw, token);
  }

  push(chunk: Uint8Array): void {
    if (this.sentinelDecided || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const text = this.decoder.write(buf);
    if (text.length > 0) this.feedText(text);
  }

  finish(): boolean {
    if (!this.sentinelDecided) {
      const tail = this.decoder.end();
      if (tail.length > 0) this.feedText(tail);
      if (this.sawLineChar && !this.sentinelDecided) this.flushLine();
      if (this.candidate && this.candidate.datedBullets > 0) this.foundBareSection = true;
    }
    const hasTimelineSentinel = this.sentinelDecided
      || (this.sentinelWalk.open !== null || this.sentinelWalk.mispaired
        ? this.hasQuotedSentinel
        : this.hasOutsideSentinel);
    return !hasTimelineSentinel && this.foundBareSection;
  }

  private registerSentinel(inFence: boolean, mispaired: boolean): void {
    if (!inFence) {
      if (!this.hasQuotedSentinel || mispaired) {
        this.sentinelDecided = true;
        return;
      }
      this.hasOutsideSentinel = true;
    } else {
      this.hasQuotedSentinel = true;
    }
  }

  private stepSentinelWalk(token: FenceToken | null): void {
    if (!token) return;
    const open = this.sentinelWalk.open;
    if (!open) {
      this.sentinelWalk.open = token;
    } else if (token.c === open.c && token.n >= open.n) {
      if (token.blank) this.sentinelWalk.open = null;
      else this.sentinelWalk.mispaired = true;
    }
  }

  private stepBareSection(line: string, trimmed: string): void {
    if (this.foundBareSection) return;
    if (this.candidate !== null) {
      const step = bareTimelineSectionLine(line, this.candidate.datedBullets);
      if (step === 'end') {
        if (this.candidate.datedBullets > 0) { this.foundBareSection = true; return; }
        this.candidate = null;
      } else if (step === 'bullet') {
        this.candidate.datedBullets++;
        return;
      } else if (step === 'blank' || step === 'wrap') {
        if (FENCE_TOGGLE_RE.test(line)) this.inBareFence = !this.inBareFence;
        return;
      } else {
        this.candidate = null;
      }
    }
    if (FENCE_TOGGLE_RE.test(line)) {
      this.inBareFence = !this.inBareFence;
      return;
    }
    if (!this.inBareFence && this.sawContent && isBareTimelineHeading(line)) {
      this.candidate = { datedBullets: 0 };
    }
    void trimmed;
  }

  private onLine(line: string, token: FenceToken | null): void {
    if (this.sentinelDecided) return;
    const trimmed = line.trim();
    const nonBlank = trimmed.length > 0;
    if (this.pendingDash && nonBlank) {
      const pending = this.pendingDash;
      this.pendingDash = null;
      if (isTimelineHeadingAfterDash(trimmed)) {
        this.registerSentinel(pending.inFence, pending.mispaired);
        if (this.sentinelDecided) return;
      }
    }
    if (nonBlank) {
      const kind = timelineSentinelKind(trimmed);
      if (kind === 'marker') {
        this.registerSentinel(this.sentinelWalk.open !== null, this.sentinelWalk.mispaired);
        if (this.sentinelDecided) return;
      } else if (kind === 'dash' && this.sawContent) {
        this.pendingDash = { inFence: this.sentinelWalk.open !== null, mispaired: this.sentinelWalk.mispaired };
      }
    }
    this.stepSentinelWalk(token);
    this.stepBareSection(line, trimmed);
    if (nonBlank) this.sawContent = true;
  }
}
