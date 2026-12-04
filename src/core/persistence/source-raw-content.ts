import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';

export type SourceRawContentScheme = 'markdown-frontmatter-body-v48' | 'opaque-file-body-v1';
export interface SourceRawContentProof { scheme: SourceRawContentScheme; sha256: string }

/**
 * Official v0.48.3.0 markdown.ts frontmatterBodyOffset contract: leading blank
 * lines, trimmed `---` opener, first subsequent trimmed `---` closer, body starts
 * after that closing line ending. Hash ORIGINAL body bytes, including timeline
 * markers/whitespace. No YAML parser, timeline splitting, trimming or renderer.
 * An unclosed/ambiguous/oversized envelope or lossy UTF8 has no proof.
 */
export class SourceRawContentHasher {
  private readonly hash = createHash('sha256');
  private phase: 'opening' | 'header' | 'body' | 'unwrapped' | 'unsupported';
  private carry: Buffer | null = null;
  private utf8Carry: Buffer | null = null;
  private headerBytes = 0;
  constructor(readonly scheme: SourceRawContentScheme, private readonly validateUtf8 = true) { this.phase = scheme === 'opaque-file-body-v1' ? 'body' : 'opening'; }
  private validUtf8(bytes: Buffer): boolean {
    let offset = 0;
    if (this.utf8Carry) {
      const lead = this.utf8Carry[0]!;
      const length = lead < 0xE0 ? 2 : lead < 0xF0 ? 3 : 4;
      const count = Math.min(length - this.utf8Carry.length, bytes.length);
      const combined = Buffer.concat([this.utf8Carry, bytes.subarray(0, count)]);
      if (combined.length < length) { this.utf8Carry = combined; return true; }
      if (!isUtf8(combined)) return false;
      this.utf8Carry = null; offset = count;
    }
    const rest = bytes.subarray(offset);
    if (isUtf8(rest)) return true;
    let leadOffset = bytes.length - 1;
    while (leadOffset >= offset && bytes[leadOffset]! >= 0x80 && bytes[leadOffset]! <= 0xBF && bytes.length - leadOffset <= 3) leadOffset--;
    if (leadOffset < offset) return false;
    const lead = bytes[leadOffset]!;
    const length = lead >= 0xC2 && lead <= 0xDF ? 2 : lead >= 0xE0 && lead <= 0xEF ? 3 : lead >= 0xF0 && lead <= 0xF4 ? 4 : 0;
    if (!length || bytes.length - leadOffset >= length || !isUtf8(bytes.subarray(offset, leadOffset))) return false;
    this.utf8Carry = bytes.subarray(leadOffset);
    return true;
  }
  private consumeLine(line: Buffer): void {
    const trimmed = line.toString('utf8').trim();
    if (this.phase === 'opening') {
      if (!trimmed) return;
      if (trimmed === '---') this.phase = 'header';
      else this.phase = trimmed.startsWith('---') ? 'unsupported' : 'unwrapped';
    } else if (trimmed === '---') this.phase = 'body';
  }
  update(input: Uint8Array): void {
    if (this.phase === 'unsupported') return;
    const bytes = Buffer.isBuffer(input) ? input : Buffer.from(input.buffer, input.byteOffset, input.byteLength);
    if (this.validateUtf8 && !this.validUtf8(bytes)) { this.phase = 'unsupported'; return; }
    if (this.phase === 'unwrapped') return;
    if (this.phase === 'body') { if (this.scheme !== 'opaque-file-body-v1') this.hash.update(bytes); return; }
    let offset = 0;
    while (offset < bytes.length && (this.phase === 'opening' || this.phase === 'header')) {
      const newline = bytes.indexOf(10, offset);
      if (newline < 0) {
        const tail = bytes.subarray(offset);
        if ((this.carry?.length ?? 0) + tail.length > 64 * 1024) { this.phase = 'unsupported'; this.carry = null; return; }
        this.carry = this.carry ? Buffer.concat([this.carry, tail]) : tail;
        return;
      }
      const part = bytes.subarray(offset, newline);
      const line = this.carry ? Buffer.concat([this.carry, part]) : part;
      this.carry = null;
      this.headerBytes += line.length + 1;
      if (this.headerBytes > 64 * 1024) { this.phase = 'unsupported'; return; }
      this.consumeLine(line);
      offset = newline + 1;
    }
    if ((this.phase as string) === 'body' && offset < bytes.length) this.hash.update(bytes.subarray(offset));
  }
  digest(rawSha256?: string): SourceRawContentProof | null {
    if (this.utf8Carry) return null;
    if (this.carry && (this.phase === 'opening' || this.phase === 'header')) this.consumeLine(this.carry);
    if (this.phase === 'unwrapped' || this.phase === 'opening' || this.scheme === 'opaque-file-body-v1') {
      return this.phase !== 'unsupported' && rawSha256 ? { scheme: this.scheme, sha256: rawSha256 } : null;
    }
    if (this.phase !== 'body') return null;
    return { scheme: this.scheme, sha256: this.hash.digest('hex') };
  }
}

/** Reuse frozen ORIGINAL bytes and their already-computed whole-byte SHA. */
export function sourceRawContentProof(input: string | Uint8Array, scheme: SourceRawContentScheme = 'markdown-frontmatter-body-v48', rawSha256?: string): SourceRawContentProof | null {
  const bytes = typeof input === 'string' ? Buffer.from(input, 'utf8') : input;
  if (!isUtf8(bytes)) return null;
  const hasher = new SourceRawContentHasher(scheme, false);
  hasher.update(bytes);
  const whole = rawSha256 ?? createHash('sha256').update(bytes).digest('hex');
  return hasher.digest(whole);
}
