import { currentConversionBudget } from './budget.ts';
import { BoundedMarkdownWriter, type TextEdit } from './guards/bounded-writer.ts';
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
  readOptionalPart,
  resolveOoxmlInternalTarget,
} from './ooxml-common.ts';
import { renderSmartArtLines } from './pptx-smartart.ts';
import {
  DocumentConversionError,
  MIME_PPTX,
  PRIORITY_SPECIFIC_FORMAT,
  type ConversionBudgetLimits,
  type DocumentConverter,
  type DocumentConverterResult,
  type StreamInfo,
} from './types.ts';

const MAX_GROUP_DEPTH = 16;

interface SlideBlock {
  readonly kind: 'title' | 'text' | 'table';
  readonly x: number;
  readonly y: number;
  readonly order: number;
  readonly lines?: readonly string[];
  readonly rows?: readonly string[][];
  /** Relationship id of a SmartArt data part. */
  readonly diagramRelId?: string;
}

/** Where the text of a SmartArt diagram goes. `path` is unknown when the slide's relationships do not name it. */
interface DiagramSlot {
  readonly at: number;
  readonly relId: string;
  path?: string;
}

function readOffset(xfrm: XmlElement | undefined): { x: number; y: number } {
  if (!xfrm) return { x: 0, y: 0 };
  const off = findChild(xfrm, 'off');
  if (!off) return { x: 0, y: 0 };
  const x = Number.parseInt(getAttr(off, 'x') ?? '0', 10);
  const y = Number.parseInt(getAttr(off, 'y') ?? '0', 10);
  return {
    x: Number.isFinite(x) ? x : 0,
    y: Number.isFinite(y) ? y : 0,
  };
}

function extractTxBodyLines(txBody: XmlElement, withListMarkers = true): string[] {
  const lines: string[] = [];
  for (const p of findChildren(txBody, 'p')) {
    const pPr = findChild(p, 'pPr');
    const lvlRaw = pPr ? Number.parseInt(getAttr(pPr, 'lvl') ?? '0', 10) : 0;
    const lvl = Number.isFinite(lvlRaw) && lvlRaw > 0 ? Math.min(lvlRaw, 6) : 0;
    const hasBullet =
      !!pPr &&
      (!!findChild(pPr, 'buChar') || !!findChild(pPr, 'buAutoNum')) &&
      !findChild(pPr, 'buNone');

    const parts: string[] = [];
    for (const child of p.children) {
      if (!isXmlElement(child)) continue;
      if (child.localName === 'r' || child.localName === 'fld') {
        const t = findChild(child, 't');
        if (t) {
          for (const tc of t.children) {
            if (typeof tc === 'string') parts.push(tc);
          }
        }
      } else if (child.localName === 'br') {
        parts.push(' ');
      }
    }
    const text = parts.join('').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    if (withListMarkers && (hasBullet || lvl > 0)) {
      lines.push(`${'  '.repeat(lvl)}- ${text}`);
    } else {
      lines.push(text);
    }
  }
  return lines;
}

function placeholderTypeOfShape(sp: XmlElement): string {
  const nvSpPr = findChild(sp, 'nvSpPr');
  const nvPr = nvSpPr ? findChild(nvSpPr, 'nvPr') : undefined;
  const ph = nvPr ? findChild(nvPr, 'ph') : undefined;
  return (ph ? getAttr(ph, 'type') : '')?.toLowerCase() ?? '';
}

function collectShapeTreeBlocks(
  tree: XmlElement,
  originX: number,
  originY: number,
  depth: number,
  out: SlideBlock[],
  counter: { seq: number },
): void {
  if (depth > MAX_GROUP_DEPTH) return;

  for (const child of tree.children) {
    if (!isXmlElement(child)) continue;
    const local = child.localName;

    if (local === 'sp') {
      const phType = placeholderTypeOfShape(child);
      // Skip slide number / footer / date placeholders unless carrying real text.
      if (phType === 'sldnum') continue;
      const spPr = findChild(child, 'spPr');
      const off = readOffset(spPr ? findChild(spPr, 'xfrm') : undefined);
      const txBody = findChild(child, 'txBody');
      if (!txBody) continue;
      const lines = extractTxBodyLines(txBody);
      if (lines.length === 0) continue;
      const isTitle = phType === 'title' || phType === 'ctrtitle';
      out.push({
        kind: isTitle ? 'title' : 'text',
        x: originX + off.x,
        y: originY + off.y,
        order: counter.seq++,
        lines,
      });
    } else if (local === 'grpSp') {
      const grpSpPr = findChild(child, 'grpSpPr');
      const off = readOffset(grpSpPr ? findChild(grpSpPr, 'xfrm') : undefined);
      collectShapeTreeBlocks(child, originX + off.x, originY + off.y, depth + 1, out, counter);
    } else if (local === 'graphicFrame') {
      const xfrm = findChild(child, 'xfrm');
      const off = readOffset(xfrm);
      const graphic = findChild(child, 'graphic');
      const graphicData = graphic ? findChild(graphic, 'graphicData') : undefined;
      const tbl = graphicData ? findChild(graphicData, 'tbl') : undefined;
      const diagram = graphicData ? findChild(graphicData, 'relIds') : undefined;
      if (diagram) {
        out.push({
          kind: 'text',
          x: originX + off.x,
          y: originY + off.y,
          order: counter.seq++,
          diagramRelId: getAttr(diagram, 'r:dm') ?? getAttr(diagram, 'dm') ?? '',
        });
      }
      if (!tbl) continue;
      const rows: string[][] = [];
      for (const tr of findChildren(tbl, 'tr')) {
        const rowCells: string[] = [];
        for (const tc of findChildren(tr, 'tc')) {
          const txBody = findChild(tc, 'txBody');
          const cellLines = txBody ? extractTxBodyLines(txBody) : [];
          rowCells.push(cellLines.join(' '));
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      if (rows.length > 0) {
        out.push({
          kind: 'table',
          x: originX + off.x,
          y: originY + off.y,
          order: counter.seq++,
          rows,
        });
      }
    }
  }
}

function readNotesText(
  zip: SafeZipReader,
  slidePath: string,
  limits: ConversionBudgetLimits,
  diagrams: readonly DiagramSlot[],
): string[] {
  try {
    const slash = slidePath.lastIndexOf('/');
    const dir = slash === -1 ? '' : slidePath.slice(0, slash);
    const file = slash === -1 ? slidePath : slidePath.slice(slash + 1);
    const relsPath = dir ? `${dir}/_rels/${file}.rels` : `_rels/${file}.rels`;
    const rels = parseOoxmlRelationships(zip, relsPath, limits);
    for (const diagram of diagrams) {
      const rel = rels.get(diagram.relId);
      if (rel && !rel.external) diagram.path = resolveOoxmlInternalTarget(dir, rel.target) ?? undefined;
    }
    const notesRel = [...rels.values()].find(
      (r) => !r.external && r.type.toLowerCase().endsWith('/notesslide'),
    );
    if (!notesRel) return [];
    const notesPath = resolveOoxmlInternalTarget(dir, notesRel.target);
    if (!notesPath || !zip.hasEntry(notesPath)) return [];

    const notesRaw = zip.readEntry(notesPath);
    const notesRoot = parseXmlSafe(notesRaw, limits);
    const cSld = findChild(notesRoot, 'cSld');
    const spTree = cSld ? findChild(cSld, 'spTree') : undefined;
    if (!spTree) return [];

    const lines: string[] = [];
    for (const sp of findChildren(spTree, 'sp')) {
      const phType = placeholderTypeOfShape(sp);
      if (phType === 'sldnum' || phType === 'sldimg') continue;
      const txBody = findChild(sp, 'txBody');
      if (!txBody) continue;
      lines.push(...extractTxBodyLines(txBody));
    }
    return lines;
  } catch (err) {
    currentConversionBudget()?.check();
    if (err instanceof DocumentConversionError && err.code === 'document_limit_exceeded') {
      throw err;
    }
    return [];
  }
}

/** Reads the text of the diagrams with the XML budget the slides left, and says why some is missing, if any is. */
function diagramEdits(
  zip: SafeZipReader,
  slots: readonly DiagramSlot[],
  limits: ConversionBudgetLimits,
): { edits: TextEdit[]; unread?: string } {
  const edits: TextEdit[] = [];
  const read = new Map<string, { readonly text: string } | { readonly missing: string }>();
  const budget = currentConversionBudget();
  let unread: string | undefined;
  for (const { at, path } of slots) {
    const name = (path === undefined ? undefined : zip.getEntry(path))?.name ?? '';
    let result = read.get(name);
    if (result === undefined) {
      const maxXmlNodes = Math.max(0, Math.min(limits.maxXmlNodes, budget?.limits.maxXmlNodes ?? Infinity) - (budget?.xmlNodes ?? 0));
      const maxXmlTextBytes = Math.max(0, Math.min(limits.maxXmlTextBytes, budget?.limits.maxXmlTextBytes ?? Infinity) - (budget?.xmlTextBytes ?? 0));
      const part = readOptionalPart(zip, name, { ...limits, maxXmlNodes, maxXmlTextBytes }, {
        onCost: (xmlNodes, xmlTextBytes) => {
          budget?.chargeXmlNodes(Math.min(xmlNodes, maxXmlNodes));
          budget?.chargeXmlTextBytes(Math.min(xmlTextBytes, maxXmlTextBytes));
        },
      });
      const lines = part.root && renderSmartArtLines(part.root, (textBody) => extractTxBodyLines(textBody, false));
      // Every slot that shows this diagram shares the one string.
      result = lines
        ? { text: lines.length > 0 ? `${lines.join('\n')}\n\n` : '' }
        : { missing: (part.root ? undefined : part.reason) ?? 'missing_part' };
      read.set(name, result);
    }
    if ('missing' in result) unread ??= result.missing;
    else if (result.text) {
      const { text } = result;
      edits.push({ from: at, to: at, text: () => text });
    }
  }
  return { edits, ...(unread ? { unread } : {}) };
}

export class PptxConverter implements DocumentConverter {
  readonly id = 'pptx';
  readonly priority = PRIORITY_SPECIFIC_FORMAT;

  accepts(_bytes: Buffer, info: StreamInfo): boolean {
    if (info.detectedContainer === 'zip') {
      return info.ooxmlFormat === 'pptx';
    }
    return false;
  }

  convert(
    bytes: Buffer,
    _info: StreamInfo,
    limits: ConversionBudgetLimits,
  ): DocumentConverterResult {
    const zip = SafeZipReader.open(bytes, limits);
    const presRaw = zip.readEntry('ppt/presentation.xml');
    const presRoot = parseXmlSafe(presRaw, limits);
    const sldIdLst = findChild(presRoot, 'sldIdLst');
    if (!sldIdLst) {
      throw new DocumentConversionError(
        'document_unreadable',
        'PPTX ppt/presentation.xml is missing a <p:sldIdLst> element.',
        'Re-save the presentation in PowerPoint, Keynote, or Google Slides and retry.',
        'pptx_missing_slides',
      );
    }

    const title = readOoxmlCoreTitle(zip, limits);
    const rels = parseOoxmlRelationships(zip, 'ppt/_rels/presentation.xml.rels', limits);
    const writer = new BoundedMarkdownWriter({ maxBytes: limits.maxOutputBytes, onOverflow: 'truncate' });

    const slideNodes = findChildren(sldIdLst, 'sldId');
    let slideCount = 0;
    const diagrams: DiagramSlot[] = [];

    for (const sldId of slideNodes) {
      currentConversionBudget()?.check();
      if (writer.truncated) break;

      const rId = getRelIdAttr(sldId);
      const rel = rId ? rels.get(rId) : undefined;
      if (!rel || rel.external) continue;

      const slidePath = resolveOoxmlInternalTarget('ppt', rel.target);
      if (!slidePath || !zip.hasEntry(slidePath)) continue;

      slideCount++;
      const slideRaw = zip.readEntry(slidePath);
      const slideRoot = parseXmlSafe(slideRaw, limits);
      const cSld = findChild(slideRoot, 'cSld');
      const spTree = cSld ? findChild(cSld, 'spTree') : undefined;

      const blocks: SlideBlock[] = [];
      if (spTree) {
        collectShapeTreeBlocks(spTree, 0, 0, 0, blocks, { seq: 0 });
      }

      // Spatial sort: top-to-bottom (y), then left-to-right (x), preserving source order on ties.
      blocks.sort((a, b) => a.y - b.y || a.x - b.x || a.order - b.order);

      const titleIdx = blocks.findIndex((b) => b.kind === 'title');
      const titleText =
        titleIdx !== -1
          ? (blocks[titleIdx]!.lines ?? []).join(' ').replace(/^- /, '').trim()
          : '';

      const heading = titleText ? `## Slide ${slideCount}: ${titleText}` : `## Slide ${slideCount}`;
      if (!writer.appendLine(heading)) break;
      if (!writer.appendLine()) break;

      const slideDiagrams: DiagramSlot[] = [];
      for (let i = 0; i < blocks.length; i++) {
        if (writer.truncated) break;
        if (i === titleIdx) continue;
        const block = blocks[i]!;
        if (block.diagramRelId !== undefined) slideDiagrams.push({ at: writer.position, relId: block.diagramRelId });
        if (block.kind === 'table' && block.rows && block.rows.length > 0) {
          const maxCols = Math.max(...block.rows.map((r) => r.length));
          const pad = (r: string[]) => {
            const o = r.slice(0, maxCols);
            while (o.length < maxCols) o.push('');
            return o;
          };
          if (!writer.appendTableRow(pad(block.rows[0]!))) break;
          if (!writer.appendLine(`| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`)) break;
          for (let r = 1; r < block.rows.length; r++) {
            if (!writer.appendTableRow(pad(block.rows[r]!))) break;
          }
          writer.appendLine();
        } else if (block.lines && block.lines.length > 0) {
          for (const line of block.lines) {
            if (!writer.appendLine(line)) break;
          }
          writer.appendLine();
        }
      }

      diagrams.push(...slideDiagrams);
      if (!writer.truncated) {
        const notes = readNotesText(zip, slidePath, limits, slideDiagrams);
        if (notes.length > 0) {
          if (writer.appendLine('### Speaker Notes') && writer.appendLine()) {
            for (const line of notes) {
              if (!writer.appendLine(line)) break;
            }
            writer.appendLine();
          }
        }
      }
    }

    const { edits, unread } = diagramEdits(zip, diagrams, limits);
    const finished = writer.finishWithEdits(edits, 'SmartArt', unread);
    return {
      markdown: slideCount > 0 && finished.markdown ? finished.markdown : '*(Empty presentation.)*',
      ...(title ? { title } : {}),
      converterId: this.id,
      convertedFrom: MIME_PPTX,
      truncated: finished.truncated,
      ...(finished.truncatedReason ? { truncatedReason: finished.truncatedReason } : {}),
    };
  }
}
