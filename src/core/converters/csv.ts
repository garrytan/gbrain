import { detectBinaryNullByte, detectBinarySignature } from '../capture-content.ts';
import { currentConversionBudget } from './budget.ts';
import { BoundedMarkdownWriter } from './guards/bounded-writer.ts';
import {
  DocumentConversionError,
  MIME_CSV,
  MIME_TSV,
  PRIORITY_SPECIFIC_FORMAT,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.ts';

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

function parseDelimitedRows(
  text: string,
  delimiter: string,
  maxRows: number,
  maxCols: number,
): { rows: string[][]; brokenQuotes: boolean; truncatedReason?: string } {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let quoteClosed = false;
  let brokenQuotes = false;
  let truncatedReason: string | undefined;
  let colCapped = false;
  let i = 0;
  const len = text.length;

  const pushField = (): void => {
    if (row.length < maxCols) {
      row.push(field);
    } else {
      colCapped = true;
    }
    field = '';
    quoteClosed = false;
  };

  const pushRow = (): boolean => {
    pushField();
    // Skip completely empty trailing row at EOF.
    if (row.length === 1 && row[0] === '' && i >= len) {
      row = [];
      return true;
    }
    if (rows.length >= maxRows) {
      truncatedReason = `max_rows (${maxRows})`;
      return false;
    }
    rows.push(row);
    row = [];
    return true;
  };

  while (i < len) {
    const ch = text[i]!;
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < len && text[i + 1] === '"') {
          field += '"';
          i += 2;
        } else {
          inQuotes = false;
          quoteClosed = true;
          i++;
        }
      } else {
        field += ch;
        i++;
      }
      continue;
    }

    if (ch === '"' && field.length === 0) {
      inQuotes = true;
      i++;
    } else if (ch === delimiter) {
      pushField();
      i++;
    } else if (ch === '\r') {
      if (i + 1 < len && text[i + 1] === '\n') i += 2;
      else i++;
      if (!pushRow()) break;
    } else if (ch === '\n') {
      i++;
      if (!pushRow()) break;
    } else {
      if (ch === '"' || (quoteClosed && ch.trim())) brokenQuotes = true;
      field += ch;
      i++;
    }
  }

  if (!truncatedReason && (field.length > 0 || row.length > 0)) {
    pushRow();
  }
  if (!truncatedReason && colCapped) {
    truncatedReason = `max_cols (${maxCols})`;
  }

  return { rows, brokenQuotes, ...(truncatedReason ? { truncatedReason } : {}) };
}

const DELIMITER_SAMPLE_CHARS = 64 * 1024;

/**
 * Picks the field delimiter of a `.csv` file. Spreadsheet programs write `;` where the decimal
 * separator is a comma, so splitting such a file on commas cuts every amount in two. A delimiter that
 * divides most records without cutting through a quoted field beats one that cuts through any. Otherwise
 * `;` is chosen only when it divides the records more regularly than the comma does, or as regularly while
 * every unquoted comma sits between digits.
 */
function detectCsvDelimiter(text: string): ',' | ';' {
  if (!text.includes(';')) return ',';
  const clipped = text.length > DELIMITER_SAMPLE_CHARS;
  const sample = clipped ? text.slice(0, DELIMITER_SAMPLE_CHARS) : text;

  /** Share of records that have the most common field count, where that count is two or more. */
  const measure = (delimiter: string): { rows: string[][]; share: number; brokenQuotes: boolean } => {
    const parsed = parseDelimitedRows(sample, delimiter, Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY);
    const rows = (clipped ? parsed.rows.slice(0, -1) : parsed.rows)
      .filter((row) => row.length > 1 || row[0]!.trim().length > 0);
    const counts = new Map<number, number>();
    for (const row of rows) if (row.length > 1) counts.set(row.length, (counts.get(row.length) ?? 0) + 1);
    const share = rows.length > 0 ? Math.max(0, ...counts.values()) / rows.length : 0;
    return { rows, share, brokenQuotes: parsed.brokenQuotes };
  };

  const semicolon = measure(';');
  const comma = measure(',');
  if (comma.share > 0.5 && !comma.brokenQuotes && semicolon.brokenQuotes) return ',';
  if (semicolon.share > 0.5 && !semicolon.brokenQuotes && comma.brokenQuotes) return ';';
  if (semicolon.share === 1 && comma.share === 1) {
    const unquoted = sample.replace(/"[^"]*"/g, '""');
    return /,/.test(unquoted) && !/(?<!\d),|,(?!\d)/.test(unquoted) ? ';' : ',';
  }
  if (semicolon.share === 1) return ';';
  if (semicolon.share <= comma.share) return ',';
  // Neither is regular (a title line, a short total row): require a decimal comma as evidence.
  return semicolon.rows.some((row) => row.length > 1 && row.some((field) => /^[^,]*\d,\d[^,]*$/.test(field)))
    ? ';'
    : ',';
}

/** The `sep=;` first line that tells a spreadsheet program the delimiter; it is not part of the table. */
const SEPARATOR_DIRECTIVE_RE = /^"?sep=([,;|\t])"?(?:\r\n|\r|\n)/i;

export class CsvConverter implements DocumentConverter {
  readonly id = 'csv';
  readonly priority = PRIORITY_SPECIFIC_FORMAT;

  accepts(_bytes: Buffer, info: StreamInfo): boolean {
    if (info.detectedContainer !== null && info.detectedContainer !== undefined) return false;
    const ext = info.extension?.toLowerCase();
    const mime = info.mimetype?.toLowerCase();
    return (
      ext === '.csv' ||
      ext === '.tsv' ||
      mime === MIME_CSV ||
      mime === MIME_TSV
    );
  }

  convert(
    bytes: Buffer,
    info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): DocumentConverterResult {
    currentConversionBudget()?.check();

    if (bytes.byteLength > limits.maxInputBytes) {
      throw new DocumentConversionError(
        'document_limit_exceeded',
        `Delimited file size (${bytes.byteLength} bytes) exceeds the ${limits.maxInputBytes}-byte limit.`,
        'Split the CSV/TSV file into smaller chunks under 32 MiB before importing.',
        'csv_input_size_limit',
      );
    }

    const binSig = detectBinarySignature(bytes);
    if (binSig !== null || detectBinaryNullByte(bytes) !== -1) {
      throw new DocumentConversionError(
        'document_unsupported',
        `File claiming to be CSV/TSV contains binary data (${binSig ?? 'NUL byte'}).`,
        'Verify the file extension matches its real format and re-export as UTF-8 CSV or TSV.',
        'csv_binary_payload',
      );
    }

    const slice =
      bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
        ? bytes.subarray(3)
        : bytes;

    let text: string;
    try {
      text = UTF8_FATAL.decode(slice);
    } catch {
      throw new DocumentConversionError(
        'document_unreadable',
        'CSV/TSV file is not valid UTF-8.',
        'Re-save the spreadsheet export with UTF-8 encoding and retry.',
        'csv_invalid_utf8',
      );
    }

    const isTsv =
      info.extension?.toLowerCase() === '.tsv' ||
      info.mimetype?.toLowerCase() === MIME_TSV;
    const directive = isTsv ? null : SEPARATOR_DIRECTIVE_RE.exec(text);
    const table = directive ? text.slice(directive[0].length) : text;
    const delimiter = isTsv ? '\t' : (directive?.[1] ?? detectCsvDelimiter(table));
    const { rows, truncatedReason } = parseDelimitedRows(
      table,
      delimiter,
      limits.maxCsvRows,
      limits.maxCsvCols,
    );

    const writer = new BoundedMarkdownWriter({
      maxBytes: limits.maxOutputBytes,
      onOverflow: 'truncate',
    });

    if (rows.length === 0) {
      writer.appendLine('*(Empty table.)*');
    } else {
      const colCount = Math.min(
        limits.maxCsvCols,
        Math.max(1, ...rows.map((r) => r.length)),
      );
      const pad = (r: string[]): string[] => {
        const out = r.slice(0, colCount);
        while (out.length < colCount) out.push('');
        return out;
      };

      if (writer.appendTableRow(pad(rows[0]!))) {
        if (writer.appendLine(`| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`)) {
          for (let i = 1; i < rows.length; i++) {
            currentConversionBudget()?.check();
            if (!writer.appendTableRow(pad(rows[i]!))) break;
          }
        }
      }
    }

    if (truncatedReason && !writer.truncated) {
      writer.markTruncated(truncatedReason);
    }

    const finished = writer.finish();
    return {
      markdown: finished.markdown || '*(Empty table.)*',
      converterId: this.id,
      convertedFrom: isTsv ? MIME_TSV : MIME_CSV,
      truncated: finished.truncated,
      ...(finished.truncatedReason ? { truncatedReason: finished.truncatedReason } : {}),
    };
  }
}
