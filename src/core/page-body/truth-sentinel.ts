/** The streamed truth region's own dated timeline section check, shared by the segmented page renderers. */
import { StringDecoder } from 'node:string_decoder';
import { bareTimelineSectionLine, FENCE_TOGGLE_RE, isBareTimelineHeading } from '../markdown.ts';

/**
 * O(1)-memory streaming equivalent of `needsEmptyTimelineSentinel` (markdown.ts) over streamed truth bytes:
 * detects whether an emitted timeline-less truth region holds a bare dated `## Timeline` / `## History` section
 * that `splitBody` would peel off on reimport unless guarded by a trailing empty `<!-- timeline -->` sentinel.
 */
export class StreamedTruthSentinelTracker {
  // Collapse any consecutive run of >=3 whitespace chars or >=3 '*' chars to length 2 before capping at 64 chars.
  // Every regex in findBareTimelineSection (FENCE_TOGGLE_RE, isBareTimelineHeading, bareTimelineSectionLine,
  // DATED_BULLET_RE) is invariant under this compression and finishes well before char 64, giving O(1) memory
  // with exact grammar equivalence on arbitrary-length lines.
  private static readonly MAX_COMPRESSED_CHARS = 64;
  private readonly decoder = new StringDecoder('utf8');
  private line = '';
  private sawLineChar = false;
  private wsRun = 0;
  private starRun = 0;
  private inFence = false;
  private sawContent = false;
  private candidate: { datedBullets: number } | null = null;
  private foundBareSection = false;

  private feedText(text: string): void {
    let i = 0;
    const len = text.length;
    while (i < len && !this.foundBareSection) {
      if (this.line.length >= StreamedTruthSentinelTracker.MAX_COMPRESSED_CHARS) {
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
      i++;
    }
  }

  private flushLine(): void {
    const raw = this.line;
    this.line = '';
    this.sawLineChar = false;
    this.wsRun = 0;
    this.starRun = 0;
    this.onLine(raw);
  }

  push(chunk: Uint8Array): void {
    if (this.foundBareSection || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const text = this.decoder.write(buf);
    if (text.length > 0) this.feedText(text);
  }

  finish(): boolean {
    if (!this.foundBareSection) {
      const tail = this.decoder.end();
      if (tail.length > 0) this.feedText(tail);
      if (this.sawLineChar) this.flushLine();
      if (this.candidate && this.candidate.datedBullets > 0) this.foundBareSection = true;
    }
    return this.foundBareSection;
  }

  private onLine(line: string): void {
    if (this.foundBareSection) return;
    if (this.candidate !== null) {
      const step = bareTimelineSectionLine(line, this.candidate.datedBullets);
      if (step === 'end') {
        if (this.candidate.datedBullets > 0) { this.foundBareSection = true; return; }
        this.candidate = null;
      } else if (step === 'bullet') {
        this.candidate.datedBullets++;
        this.sawContent = true;
        return;
      } else if (step === 'blank' || step === 'wrap') {
        if (FENCE_TOGGLE_RE.test(line)) this.inFence = !this.inFence;
        if (line.trim().length > 0) this.sawContent = true;
        return;
      } else {
        this.candidate = null;
      }
    }
    if (FENCE_TOGGLE_RE.test(line)) {
      this.inFence = !this.inFence;
      this.sawContent = true;
      return;
    }
    if (!this.inFence && this.sawContent && isBareTimelineHeading(line)) {
      this.candidate = { datedBullets: 0 };
    }
    if (line.trim().length > 0) this.sawContent = true;
  }
}
