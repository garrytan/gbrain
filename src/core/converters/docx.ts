import { currentConversionBudget } from './budget.ts';
import { BoundedMarkdownWriter } from './guards/bounded-writer.ts';
import { SafeZipReader } from './guards/zip-guard.ts';
import {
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
  sanitizeExternalHyperlink,
  type OoxmlRelationship,
} from './ooxml-common.ts';
import {
  DocumentConversionError,
  MIME_DOCX,
  PRIORITY_SPECIFIC_FORMAT,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.ts';

function parseNumberingKinds(
  zip: SafeZipReader,
  limits: ConversionBudgetLimits,
): Map<string, boolean> {
  // Maps numId -> isOrdered (true for decimal/roman/letter, false for bullet).
  const numOrdered = new Map<string, boolean>();
  try {
    const raw = zip.readEntryIfPresent('word/numbering.xml');
    if (!raw) return numOrdered;
    const root = parseXmlSafe(raw, limits);
    const abstractOrdered = new Map<string, boolean>();
    for (const abs of findChildren(root, 'abstractNum')) {
      const absId = getAttr(abs, 'abstractNumId');
      if (!absId) continue;
      const lvl0 = findChildren(abs, 'lvl').find((l) => getAttr(l, 'ilvl') === '0') ?? findChild(abs, 'lvl');
      const numFmt = lvl0 ? getAttr(findChild(lvl0, 'numFmt') ?? lvl0, 'val') : undefined;
      abstractOrdered.set(absId, !!numFmt && numFmt !== 'bullet' && numFmt !== 'none');
    }
    for (const num of findChildren(root, 'num')) {
      const numId = getAttr(num, 'numId');
      const absRef = findChild(num, 'abstractNumId');
      const absId = absRef ? getAttr(absRef, 'val') : undefined;
      if (numId && absId && abstractOrdered.has(absId)) {
        numOrdered.set(numId, abstractOrdered.get(absId)!);
      }
    }
  } catch (err) {
    currentConversionBudget()?.check();
    if (err instanceof DocumentConversionError && err.code === 'document_limit_exceeded') {
      throw err;
    }
  }
  return numOrdered;
}

function headingLevelForParagraph(p: XmlElement): number {
  const pPr = findChild(p, 'pPr');
  if (!pPr) return 0;
  const pStyle = findChild(pPr, 'pStyle');
  const styleVal = (pStyle ? getAttr(pStyle, 'val') : undefined)?.trim() ?? '';
  if (/^title$/i.test(styleVal)) return 1;
  if (/^subtitle$/i.test(styleVal)) return 2;
  const headingMatch = /^heading\s*([1-6])$/i.exec(styleVal);
  if (headingMatch) return Number.parseInt(headingMatch[1]!, 10);

  const outlineLvl = findChild(pPr, 'outlineLvl');
  const lvlVal = outlineLvl ? getAttr(outlineLvl, 'val') : undefined;
  if (lvlVal !== undefined && /^[0-5]$/.test(lvlVal)) {
    return Number.parseInt(lvlVal, 10) + 1;
  }
  return 0;
}

function listInfoForParagraph(
  p: XmlElement,
  numOrdered: ReadonlyMap<string, boolean>,
): { indent: number; ordered: boolean } | null {
  const pPr = findChild(p, 'pPr');
  if (!pPr) return null;
  const numPr = findChild(pPr, 'numPr');
  if (!numPr) return null;
  const ilvlEl = findChild(numPr, 'ilvl');
  const numIdEl = findChild(numPr, 'numId');
  const ilvlRaw = ilvlEl ? Number.parseInt(getAttr(ilvlEl, 'val') ?? '0', 10) : 0;
  const indent = Number.isFinite(ilvlRaw) && ilvlRaw > 0 ? Math.min(ilvlRaw, 6) : 0;
  const numId = numIdEl ? getAttr(numIdEl, 'val') : undefined;
  const ordered = numId ? (numOrdered.get(numId) ?? false) : false;
  return { indent, ordered };
}

function renderRunText(run: XmlElement): string {
  const parts: string[] = [];
  for (const child of run.children) {
    if (!isXmlElement(child)) continue;
    const local = child.localName;
    if (local === 't' || local === 'delText' || local === 'instrText') {
      if (local === 't') {
        for (const c of child.children) {
          if (typeof c === 'string') parts.push(c);
        }
      }
    } else if (local === 'tab') {
      parts.push('\t');
    } else if (local === 'br' || local === 'cr') {
      parts.push('\n');
    } else if (local === 'footnoteReference') {
      const id = getAttr(child, 'id');
      if (id && /^[a-zA-Z0-9_-]+$/.test(id)) {
        parts.push(`[^${id}]`);
      }
    }
  }
  return parts.join('');
}

function renderParagraphContent(
  p: XmlElement,
  rels: ReadonlyMap<string, OoxmlRelationship>,
): string {
  const parts: string[] = [];
  for (const child of p.children) {
    if (!isXmlElement(child)) continue;
    if (child.localName === 'r') {
      parts.push(renderRunText(child));
    } else if (child.localName === 'hyperlink') {
      const rId = getRelIdAttr(child);
      const linkTextParts: string[] = [];
      for (const hc of child.children) {
        if (isXmlElement(hc) && hc.localName === 'r') {
          linkTextParts.push(renderRunText(hc));
        }
      }
      const linkText = linkTextParts.join('').trim();
      const rel = rId ? rels.get(rId) : undefined;
      const isHyperlinkRel =
        rel &&
        rel.external &&
        rel.type.toLowerCase().endsWith('/hyperlink');
      const safeUrl = isHyperlinkRel ? sanitizeExternalHyperlink(rel.target) : null;
      if (linkText && safeUrl) {
        const escapedLabel = linkText.replace(/\]/g, '\\]').replace(/\[/g, '\\[');
        parts.push(`[${escapedLabel}](${safeUrl})`);
      } else if (linkText) {
        parts.push(linkText);
      }
    } else if (child.localName === 'smartTag' || child.localName === 'sdt' || child.localName === 'ins') {
      parts.push(renderParagraphContent(child, rels));
    }
  }
  return parts.join('');
}

function renderTable(
  tbl: XmlElement,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  writer: BoundedMarkdownWriter,
): void {
  const rows = findChildren(tbl, 'tr');
  if (rows.length === 0) return;

  const parsedRows: string[][] = [];
  let maxCols = 0;
  for (const tr of rows) {
    if (writer.truncated) return;
    const cells: string[] = [];
    for (const tc of findChildren(tr, 'tc')) {
      const paraTexts: string[] = [];
      for (const child of tc.children) {
        if (isXmlElement(child) && child.localName === 'p') {
          const text = renderParagraphContent(child, rels).trim();
          if (text) paraTexts.push(text);
        }
      }
      cells.push(paraTexts.join(' '));
    }
    if (cells.length > 0) {
      maxCols = Math.max(maxCols, cells.length);
      parsedRows.push(cells);
    }
  }
  if (parsedRows.length === 0 || maxCols === 0) return;

  const padRow = (row: string[]): string[] => {
    const out = row.slice(0, maxCols);
    while (out.length < maxCols) out.push('');
    return out;
  };

  if (!writer.appendTableRow(padRow(parsedRows[0]!))) return;
  if (!writer.appendLine(`| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`)) return;
  for (let i = 1; i < parsedRows.length; i++) {
    if (!writer.appendTableRow(padRow(parsedRows[i]!))) return;
  }
  writer.appendLine();
}

export class DocxConverter implements DocumentConverter {
  readonly id = 'docx';
  readonly priority = PRIORITY_SPECIFIC_FORMAT;

  accepts(_bytes: Buffer, info: StreamInfo): boolean {
    if (info.detectedContainer === 'zip') {
      return info.ooxmlFormat === 'docx';
    }
    return false;
  }

  convert(
    bytes: Buffer,
    _info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): DocumentConverterResult {
    const zip = SafeZipReader.open(bytes, limits);
    const docRaw = zip.readEntry('word/document.xml');
    const docRoot = parseXmlSafe(docRaw, limits);
    const body = findChild(docRoot, 'body');
    if (!body) {
      throw new DocumentConversionError(
        'document_unreadable',
        'DOCX word/document.xml is missing a <w:body> element.',
        'Re-save the Word document in Microsoft Word, LibreOffice, or Google Docs and retry.',
        'docx_missing_body',
      );
    }

    const title = readOoxmlCoreTitle(zip, limits);
    const rels = parseOoxmlRelationships(zip, 'word/_rels/document.xml.rels', limits);
    const numOrdered = parseNumberingKinds(zip, limits);
    const writer = new BoundedMarkdownWriter({ maxBytes: limits.maxOutputBytes, onOverflow: 'truncate' });

    let prevWasList = false;
    for (const child of body.children) {
      currentConversionBudget()?.check();
      if (writer.truncated) break;
      if (!isXmlElement(child)) continue;

      if (child.localName === 'p') {
        const text = renderParagraphContent(child, rels).trim();
        if (!text) continue;
        const heading = headingLevelForParagraph(child);
        if (heading > 0) {
          if (prevWasList) writer.appendLine();
          prevWasList = false;
          writer.appendLine(`${'#'.repeat(heading)} ${text.replace(/\s+/g, ' ')}`);
          writer.appendLine();
          continue;
        }
        const list = listInfoForParagraph(child, numOrdered);
        if (list) {
          prevWasList = true;
          const prefix = '  '.repeat(list.indent) + (list.ordered ? '1. ' : '- ');
          writer.appendLine(`${prefix}${text.replace(/\n+/g, ' ')}`);
          continue;
        }
        if (prevWasList) writer.appendLine();
        prevWasList = false;
        writer.appendLine(text);
        writer.appendLine();
      } else if (child.localName === 'tbl') {
        if (prevWasList) writer.appendLine();
        prevWasList = false;
        renderTable(child, rels, writer);
      }
    }

    // Optional footnotes.xml (skip Word's internal separator / continuationSeparator rows).
    if (!writer.truncated) {
      try {
        const fnRaw = zip.readEntryIfPresent('word/footnotes.xml');
        if (fnRaw) {
          const fnRoot = parseXmlSafe(fnRaw, limits);
          const notes: Array<{ id: string; text: string }> = [];
          for (const fn of findChildren(fnRoot, 'footnote')) {
            const fnType = (getAttr(fn, 'type') ?? '').toLowerCase();
            if (fnType === 'separator' || fnType === 'continuationseparator') continue;
            const id = getAttr(fn, 'id');
            if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) continue;
            const parts: string[] = [];
            for (const p of findChildren(fn, 'p')) {
              const t = renderParagraphContent(p, rels).trim();
              if (t) parts.push(t);
            }
            const joined = parts.join(' ').trim();
            if (joined) notes.push({ id, text: joined });
          }
          if (notes.length > 0 && !writer.truncated) {
            if (prevWasList) writer.appendLine();
            writer.appendLine('## Footnotes');
            writer.appendLine();
            for (const note of notes) {
              if (!writer.appendLine(`[^${note.id}]: ${note.text}`)) break;
            }
          }
        }
      } catch (err) {
        currentConversionBudget()?.check();
        if (err instanceof DocumentConversionError && err.code === 'document_limit_exceeded') {
          throw err;
        }
      }
    }

    const finished = writer.finish();
    return {
      markdown: finished.markdown || '*(Empty Word document.)*',
      ...(title ? { title } : {}),
      converterId: this.id,
      convertedFrom: MIME_DOCX,
      truncated: finished.truncated,
      ...(finished.truncatedReason ? { truncatedReason: finished.truncatedReason } : {}),
    };
  }
}
