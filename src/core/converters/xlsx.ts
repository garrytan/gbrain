import { currentConversionBudget } from './budget.ts';
import { BoundedMarkdownWriter, tableRowCells, tableRowText, type TextEdit } from './guards/bounded-writer.ts';
import { SafeZipReader } from './guards/zip-guard.ts';
import {
  collectElementText,
  findChild,
  findChildren,
  getAttr,
  isXmlElement,
  parseXmlSafe,
  type XmlElement,
} from './guards/xml-safe.ts';
import {
  getRelIdAttr,
  parseOoxmlRelationships,
  readOoxmlCoreTitle,
  readOptionalPart,
  resolveOoxmlInternalTarget,
  resolvePartByType,
  stylesPartLimits,
} from './ooxml-common.ts';
import { readXlsxCellFormats, renderXlsxNumber } from './xlsx-number-format.ts';
import {
  DocumentConversionError,
  MIME_XLSX,
  PRIORITY_SPECIFIC_FORMAT,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.ts';

/**
 * Converts an Excel column letter ref (e.g. "A1" -> 0, "Z1" -> 25, "AA1" -> 26)
 * into a 0-based column index. Returns -1 when malformed.
 */
function parseCellColumnIndex(cellRef: string | undefined): number {
  if (!cellRef) return -1;
  let col = 0;
  let seenLetter = false;
  for (let i = 0; i < cellRef.length; i++) {
    const code = cellRef.charCodeAt(i);
    if (code >= 65 && code <= 90) {
      seenLetter = true;
      col = col * 26 + (code - 64);
    } else if (code >= 97 && code <= 122) {
      seenLetter = true;
      col = col * 26 + (code - 96);
    } else {
      break;
    }
    if (col > 1_000_000) return -1;
  }
  return seenLetter ? col - 1 : -1;
}

function readSharedStrings(
  zip: SafeZipReader,
  limits: ConversionBudgetLimits,
): string[] {
  const raw = zip.readEntryIfPresent('xl/sharedStrings.xml');
  if (!raw) return [];
  const root = parseXmlSafe(raw, limits);
  const strings: string[] = [];
  for (const si of findChildren(root, 'si')) {
    const parts: string[] = [];
    for (const child of si.children) {
      if (!isXmlElement(child)) continue;
      if (child.localName === 't') {
        parts.push(collectElementText(child));
      } else if (child.localName === 'r') {
        const t = findChild(child, 't');
        if (t) parts.push(collectElementText(t));
      }
    }
    strings.push(parts.join(''));
  }
  return strings;
}

function resolveCellValue(
  cell: XmlElement,
  sharedStrings: readonly string[],
): string {
  const type = getAttr(cell, 't') ?? '';
  if (type === 's') {
    const v = findChild(cell, 'v');
    const rawIdx = v ? collectElementText(v).trim() : '';
    if (rawIdx.length > 0) {
      const idx = Number.parseInt(rawIdx, 10);
      if (Number.isInteger(idx) && idx >= 0 && idx < sharedStrings.length) {
        return sharedStrings[idx]!;
      }
      return '';
    }
  }
  if (type === 'inlineStr') {
    const isEl = findChild(cell, 'is');
    return isEl ? collectElementText(isEl) : '';
  }
  if (type === 'b') {
    const v = findChild(cell, 'v');
    const val = v ? collectElementText(v).trim() : '';
    if (val.length > 0) {
      return val === '1' || val.toLowerCase() === 'true' ? 'TRUE' : 'FALSE';
    }
  }
  const v = findChild(cell, 'v');
  const cached = v ? collectElementText(v) : '';
  if (cached.length > 0) return cached;
  const f = findChild(cell, 'f');
  if (f) {
    const formula = collectElementText(f).trim();
    if (formula.length > 0) {
      return formula.startsWith('=') ? formula : `=${formula}`;
    }
  }
  return '';
}

/** The numbers in the written rows, three entries each: the position of the row, the column and the style index. */
type WrittenNumbers = number[];

function formatNumbers(
  zip: SafeZipReader,
  path: string,
  limits: ConversionBudgetLimits,
  writer: BoundedMarkdownWriter,
  numbers: WrittenNumbers,
  date1904: boolean,
): { edits: TextEdit[]; unread?: string } {
  if (numbers.length === 0) return { edits: [] };
  const part = readOptionalPart(zip, path, stylesPartLimits(limits), {
    stopAfterChild: { parentLocalName: 'styleSheet', childLocalName: 'cellStyles', maxChildren: 0 },
  });
  if (!part.root) return { edits: [], ...(part.reason ? { unread: part.reason } : {}) };
  const formats = readXlsxCellFormats(part.root);
  const edits: TextEdit[] = [];
  for (let start = 0, end = 0; start < numbers.length; start = end) {
    currentConversionBudget()?.check();
    const at = numbers[start]!;
    let formatted = false;
    for (end = start; numbers[end] === at; end += 3) formatted ||= formats[numbers[end + 2]!] !== undefined;
    if (!formatted) continue;
    const [first, last] = [start, end];
    const text = (): string => {
      const cells = tableRowCells(writer.pieceAt(at));
      for (let n = first; n < last; n += 3) {
        const column = numbers[n + 1]!;
        cells[column] = renderXlsxNumber(cells[column]!, formats[numbers[n + 2]!], date1904);
      }
      return tableRowText(cells);
    };
    edits.push({ from: at, to: at + 1, text });
  }
  return { edits };
}

/** The style index of a cell that holds a number; undefined for text, errors and ISO dates. */
function numberStyleOf(cell: XmlElement, value: string): number | undefined {
  const type = getAttr(cell, 't') ?? 'n';
  if ((type !== 'n' && type !== '') || !Number.isFinite(Number(value))) return undefined;
  // A cell without `s` uses style 0.
  const style = getAttr(cell, 's') ?? '0';
  return /^\d{1,9}$/.test(style) ? Number(style) : undefined;
}

export class XlsxConverter implements DocumentConverter {
  readonly id = 'xlsx';
  readonly priority = PRIORITY_SPECIFIC_FORMAT;

  accepts(_bytes: Buffer, info: StreamInfo): boolean {
    if (info.detectedContainer === 'zip') {
      return info.ooxmlFormat === 'xlsx';
    }
    return false;
  }

  convert(
    bytes: Buffer,
    _info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): DocumentConverterResult {
    const zip = SafeZipReader.open(bytes, limits);
    const wbRaw = zip.readEntry('xl/workbook.xml');
    const wbRoot = parseXmlSafe(wbRaw, limits);
    const sheetsEl = findChild(wbRoot, 'sheets');
    if (!sheetsEl) {
      throw new DocumentConversionError(
        'document_unreadable',
        'XLSX xl/workbook.xml is missing a <sheets> element.',
        'Re-save the spreadsheet in Excel, LibreOffice Calc, or Google Sheets and retry.',
        'xlsx_missing_sheets',
      );
    }

    const title = readOoxmlCoreTitle(zip, limits);
    const rels = parseOoxmlRelationships(zip, 'xl/_rels/workbook.xml.rels', limits);
    const sharedStrings = readSharedStrings(zip, limits);
    const numbers: WrittenNumbers = [];
    const writer = new BoundedMarkdownWriter({ maxBytes: limits.maxOutputBytes, onOverflow: 'truncate' });

    const sheetNodes = findChildren(sheetsEl, 'sheet');
    const maxSheets = limits.maxSheets;
    const maxRows = limits.maxRowsPerSheet;
    const maxCols = limits.maxColsPerSheet;

    let renderedSheets = 0;
    for (let sIdx = 0; sIdx < sheetNodes.length; sIdx++) {
      currentConversionBudget()?.check();
      if (writer.truncated) break;
      if (sIdx >= maxSheets) {
        writer.markTruncated(`max_sheets (${maxSheets})`);
        break;
      }

      const sheetNode = sheetNodes[sIdx]!;
      const sheetName = (getAttr(sheetNode, 'name') ?? `Sheet ${sIdx + 1}`).replace(/[\r\n]+/g, ' ').trim();
      const relId = getRelIdAttr(sheetNode);
      const rel = relId ? rels.get(relId) : undefined;
      if (!rel || rel.external) continue;

      const targetPath = resolveOoxmlInternalTarget('xl', rel.target);
      if (!targetPath || !zip.hasEntry(targetPath)) continue;

      const sheetRaw = zip.readEntry(targetPath);
      let sheetTruncateReason: 'max_children' | 'xml_node_limit' | null = null;
      const sheetRoot = parseXmlSafe(sheetRaw, limits, {
        stopAfterChild: {
          parentLocalName: 'sheetData',
          childLocalName: 'row',
          maxChildren: maxRows,
          truncateOnNodeLimit: true,
          onTruncate: (reason) => {
            sheetTruncateReason = reason;
          },
        },
      });
      const sheetData = findChild(sheetRoot, 'sheetData');
      if (!sheetData) continue;

      const rowNodes = findChildren(sheetData, 'row');

      // Two-pass capped scan ONLY to determine active column count <= maxCols,
      // never copying or duplicating shared-string contents before writing!
      let activeCols = 0;
      let colCapped = false;
      const cappedRowCount = Math.min(rowNodes.length, maxRows);
      for (let r = 0; r < cappedRowCount; r++) {
        const cells = findChildren(rowNodes[r]!, 'c');
        let nextImplicitCol = 0;
        for (const c of cells) {
          const parsedCol = parseCellColumnIndex(getAttr(c, 'r'));
          const colIdx = parsedCol >= 0 ? parsedCol : nextImplicitCol;
          nextImplicitCol = colIdx + 1;
          if (colIdx >= maxCols) {
            colCapped = true;
            activeCols = maxCols;
            continue;
          }
          activeCols = Math.max(activeCols, colIdx + 1);
        }
      }

      if (activeCols === 0) {
        if (sheetTruncateReason === 'max_children' && !writer.truncated) {
          writer.markTruncated(`max_rows (${maxRows})`);
        } else if (sheetTruncateReason === 'xml_node_limit' && !writer.truncated) {
          writer.markTruncated(`xml_node_limit (${limits.maxXmlNodes})`);
        }
        continue;
      }

      if (!writer.appendLine(`## ${sheetName}`)) break;
      if (!writer.appendLine()) break;
      renderedSheets++;

      let wroteHeader = false;
      for (let r = 0; r < rowNodes.length; r++) {
        currentConversionBudget()?.check();
        if (writer.truncated) break;
        if (r >= maxRows) {
          writer.markTruncated(`max_rows (${maxRows})`);
          break;
        }

        const cells = findChildren(rowNodes[r]!, 'c');
        const rowValues = new Array<string>(activeCols).fill('');
        const styles = new Map<number, number>();
        let hasAnyValue = false;
        let nextImplicitCol = 0;
        for (const c of cells) {
          const parsedCol = parseCellColumnIndex(getAttr(c, 'r'));
          const colIdx = parsedCol >= 0 ? parsedCol : nextImplicitCol;
          nextImplicitCol = colIdx + 1;
          if (colIdx >= maxCols) {
            colCapped = true;
            continue;
          }
          if (colIdx < activeCols) {
            const val = resolveCellValue(c, sharedStrings);
            if (val.length > 0) hasAnyValue = true;
            rowValues[colIdx] = val;
            const style = numberStyleOf(c, val);
            if (style === undefined) styles.delete(colIdx);
            else styles.set(colIdx, style);
          }
        }
        if (!hasAnyValue) continue;

        // Pre-append UTF-8 byte budget enforced BEFORE escaping/joining row cells!
        // Defeats XLSX shared-string quadratic expansion bombs deterministically.
        if (!writer.appendTableRow(rowValues)) break;
        for (const [column, style] of styles) numbers.push(writer.position - 1, column, style);
        if (!wroteHeader) {
          wroteHeader = true;
          if (!writer.appendLine(`| ${Array.from({ length: activeCols }, () => '---').join(' | ')} |`)) break;
        }
      }

      if (sheetTruncateReason === 'max_children' && !writer.truncated) {
        writer.markTruncated(`max_rows (${maxRows})`);
      } else if (sheetTruncateReason === 'xml_node_limit' && !writer.truncated) {
        writer.markTruncated(`xml_node_limit (${limits.maxXmlNodes})`);
      }

      if (colCapped && !writer.truncated) {
        writer.markTruncated(`max_cols (${maxCols})`);
      }

      if (!writer.truncated) {
        writer.appendLine();
      }
    }

    const workbookPr = findChild(wbRoot, 'workbookPr');
    const date1904 = /^(?:1|true)$/i.test((workbookPr ? getAttr(workbookPr, 'date1904') : '')?.trim() ?? '');
    const stylesPath = resolvePartByType(rels, 'xl', '/styles', 'xl/styles.xml');
    const { edits, unread } = formatNumbers(zip, stylesPath, limits, writer, numbers, date1904);
    const finished = writer.finishWithEdits(edits, 'number formats', unread);
    return {
      markdown: renderedSheets > 0 && finished.markdown ? finished.markdown : '*(Empty spreadsheet.)*',
      ...(title ? { title } : {}),
      converterId: this.id,
      convertedFrom: MIME_XLSX,
      truncated: finished.truncated,
      ...(finished.truncatedReason ? { truncatedReason: finished.truncatedReason } : {}),
    };
  }
}
