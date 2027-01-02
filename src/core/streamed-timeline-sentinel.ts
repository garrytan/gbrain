import { StringDecoder } from 'node:string_decoder';
import { FenceLineReader } from './fence-scan.ts';
import { TimelineFinder } from './timeline-lines.ts';

/** Trailing empty sentinel serializeMarkdown writes when a timeline-less truth holds a bare dated Timeline/History section (#7738). */
export const EMPTY_TIMELINE_SENTINEL = '\n\n<!-- timeline -->';

const noValue = () => null;

/**
 * `needsEmptyTimelineSentinel` (timeline-lines.ts) over streamed truth bytes in O(1) memory, so timeline-less segmented renderers emit the same
 * trailing empty `<!-- timeline -->` sentinel as `serializeMarkdown` without materializing the page body.
 */
export class StreamedTruthSentinelTracker {
  // Collapse any consecutive run of >=3 whitespace chars or >=3 '*' chars to length 2 before capping at 64 chars.
  // Every line rule of timeline-lines.ts is invariant under this compression and finishes well before char 64.
  private static readonly MAX_COMPRESSED_CHARS = 64;
  private readonly decoder = new StringDecoder('utf8');
  private readonly finder = new TimelineFinder<null>();
  private readonly fence = new FenceLineReader();
  private line = '';
  private sawLineChar = false;
  private wsRun = 0;
  private starRun = 0;

  push(chunk: Uint8Array): void {
    if (this.finder.isDecided || chunk.length === 0) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    this.feedText(this.decoder.write(buf));
  }

  finish(): boolean {
    this.feedText(this.decoder.end());
    if (this.sawLineChar) this.endLine();
    const found = this.finder.found();
    return found !== null && 'section' in found;
  }

  private feedText(text: string): void {
    for (let from = 0; from < text.length && !this.finder.isDecided;) {
      const nl = text.indexOf('\n', from);
      const to = nl === -1 ? text.length : nl;
      if (to > from) this.sawLineChar = true;
      this.fence.push(text, from, to);
      this.compress(text, from, to);
      if (nl === -1) return;
      this.endLine();
      from = nl + 1;
    }
  }

  private compress(text: string, from: number, to: number): void {
    for (let i = from; i < to && this.line.length < StreamedTruthSentinelTracker.MAX_COMPRESSED_CHARS; i++) {
      const ch = text[i]!;
      this.wsRun = /\s/.test(ch) ? this.wsRun + 1 : 0;
      this.starRun = ch === '*' ? this.starRun + 1 : 0;
      if (this.wsRun <= 2 && this.starRun <= 2) this.line += ch;
    }
  }

  private endLine(): void {
    this.finder.line(this.line, noValue);
    this.finder.end(this.fence.end());
    this.line = '';
    this.sawLineChar = false;
    this.wsRun = this.starRun = 0;
  }
}
