import { currentConversionBudget } from '../budget.ts';
import { DocumentConversionError } from '../types.ts';

export interface BoundedWriterOpts {
  readonly maxBytes: number;
  /** 'truncate' stops appending cleanly and records truncatedReason; 'throw' trips budget with document_limit_exceeded. */
  readonly onOverflow?: 'truncate' | 'throw';
}

export interface BoundedWriterResult {
  readonly markdown: string;
  readonly byteLength: number;
  readonly truncated: boolean;
  readonly truncatedReason?: string;
}

/**
 * Replaces the pieces `from` up to `to` of the written text; inserts when they are equal. `text` is called
 * once to measure and once to write, so that no second copy of the text is held.
 */
export interface TextEdit {
  readonly from: number;
  readonly to: number;
  readonly text: () => string;
}

function escapeTableCell(raw: string): string {
  return raw
    .replace(/\r\n|\r|\n/g, ' ')
    .replace(/\|/g, '\\|')
    .trim();
}

/** A written table row with `change` applied to its cells. A `|` inside a cell is escaped, so ` | ` only separates. */
export function mapTableRow(row: string, change: (cell: string, index: number) => string): string {
  return `| ${row.slice(2, -3).split(' | ').map(change).join(' | ')} |\n`;
}

/**
 * Stage 3 pre-append bounded UTF-8 Markdown writer.
 * Charges UTF-8 byte length BEFORE appending, repeating, or escaping so
 * shared-string fan-out (XLSX) or giant table rows cannot expand memory
 * before hitting the cap.
 */
export class BoundedMarkdownWriter {
  readonly maxBytes: number;
  private readonly onOverflow: 'truncate' | 'throw';
  private readonly chunks: string[] = [];
  private _usedBytes = 0;
  private _truncated = false;
  private _truncatedReason: string | undefined;

  constructor(opts: BoundedWriterOpts) {
    this.maxBytes = Math.max(0, opts.maxBytes);
    this.onOverflow = opts.onOverflow ?? 'truncate';
  }

  get usedBytes(): number {
    return this._usedBytes;
  }

  get remainingBytes(): number {
    return Math.max(0, this.maxBytes - this._usedBytes);
  }

  /** How many pieces are written: the place of the next one, for a `TextEdit`. */
  get position(): number {
    return this.chunks.length;
  }

  pieceAt(position: number): string {
    return this.chunks[position]!;
  }

  get truncated(): boolean {
    return this._truncated;
  }

  get truncatedReason(): string | undefined {
    return this._truncatedReason;
  }

  markTruncated(reason: string): void {
    if (!this._truncated) {
      this._truncated = true;
      this._truncatedReason = reason;
    }
  }

  /**
   * Checks budget BEFORE appending `text`. Returns true if appended, false if
   * truncated cleanly. In 'throw' mode, trips the active budget and throws
   * DocumentConversionError('document_limit_exceeded').
   */
  append(text: string): boolean {
    currentConversionBudget()?.check();
    if (this._truncated) return false;
    if (text.length === 0) return true;

    const delta = Buffer.byteLength(text, 'utf8');
    if (this._usedBytes + delta > this.maxBytes) {
      if (this.onOverflow === 'throw') {
        const err = new DocumentConversionError(
          'document_limit_exceeded',
          `Rendered Markdown output would exceed the ${this.maxBytes}-byte ceiling.`,
          'Split the source document into smaller files before capturing or importing.',
          'output_bytes_limit',
        );
        const budget = currentConversionBudget();
        if (budget) budget.trip(err);
        throw err;
      }
      this.markTruncated('output_byte_limit');
      return false;
    }

    this.chunks.push(text);
    this._usedBytes += delta;
    return true;
  }

  appendLine(line = ''): boolean {
    return this.append(line + '\n');
  }

  /**
   * Escapes a table cell for GFM without allocating unbounded intermediates:
   * if the raw input already exceeds remaining bytes, short-circuits before
   * escaping.
   */
  formatTableCell(raw: string): string | null {
    if (this._truncated) return null;
    // Escaping can only keep length similar or grow it; pre-check raw UTF-8 bytes
    // before running regex replacements on huge shared strings.
    const rawBytes = Buffer.byteLength(raw, 'utf8');
    if (rawBytes > this.remainingBytes) {
      if (this.onOverflow === 'throw') {
        this.append(raw);
      } else {
        this.markTruncated('output_byte_limit');
      }
      return null;
    }
    const escaped = escapeTableCell(raw);
    if (Buffer.byteLength(escaped, 'utf8') > this.remainingBytes) {
      if (this.onOverflow === 'throw') {
        this.append(escaped);
      } else {
        this.markTruncated('output_byte_limit');
      }
      return null;
    }
    return escaped;
  }

  /**
   * Appends a complete GFM table row, charging UTF-8 bytes BEFORE formatting
   * or joining cells.
   */
  appendTableRow(cells: readonly string[]): boolean {
    if (this._truncated) return false;
    // Quick pre-check on raw bytes across cells + delimiters.
    let estimatedBytes = 2 + cells.length * 3;
    for (let i = 0; i < cells.length; i++) {
      estimatedBytes += Buffer.byteLength(cells[i]!, 'utf8');
      if (estimatedBytes > this.remainingBytes) {
        if (this.onOverflow === 'throw') {
          this.append('x'.repeat(this.remainingBytes + 1));
        } else {
          this.markTruncated('output_byte_limit');
        }
        return false;
      }
    }
    const formatted: string[] = [];
    for (let i = 0; i < cells.length; i++) {
      const cell = this.formatTableCell(cells[i]!);
      if (cell === null) return false;
      formatted.push(cell);
    }
    return this.appendLine(`| ${formatted.join(' | ')} |`);
  }

  finish(): BoundedWriterResult {
    return {
      markdown: this.chunks.join('').trimEnd(),
      byteLength: this._usedBytes,
      truncated: this._truncated,
      ...(this._truncatedReason ? { truncatedReason: this._truncatedReason } : {}),
    };
  }

  /**
   * Finishes with what an optional part changes in the written text. The content is already complete, so
   * `edits` (in order) apply only if their result fits; otherwise the text stays as written and the reason
   * names the part. `unread` says why the part gave no edits, if it should have.
   */
  finishWithEdits(edits: readonly TextEdit[], part: string, unread?: string): BoundedWriterResult {
    let byteLength = this._usedBytes;
    for (const { from, to, text } of edits) {
      // Later edits can only take away what is written.
      if (byteLength > this.maxBytes + this._usedBytes) break;
      byteLength += Buffer.byteLength(text(), 'utf8');
      for (let i = from; i < to; i++) byteLength -= Buffer.byteLength(this.chunks[i]!, 'utf8');
    }
    if (byteLength > this.maxBytes) {
      const cutBy = this._truncatedReason === 'output_byte_limit' ? undefined : this._truncatedReason;
      this._truncated = true;
      this._truncatedReason = `${cutBy ? `${cutBy}; ` : ''}output_byte_limit (${part})`;
      return this.finish();
    }
    for (let e = edits.length - 1; e >= 0; e--) {
      const { from, to, text } = edits[e]!;
      if (from === to) {
        this.chunks[from] = text() + (this.chunks[from] ?? '');
      } else {
        this.chunks[from] = text();
        this.chunks.fill('', from + 1, to);
      }
    }
    this._usedBytes = byteLength;
    if (unread) this.markTruncated(`${unread} (${part})`);
    return this.finish();
  }
}
