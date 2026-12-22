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
  preferContentOverOptionalPart,
  readOoxmlCoreTitle,
  readOptionalPart,
  resolveOoxmlInternalTarget,
  type OoxmlRelationship,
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
  lines?: readonly string[];
  readonly rows?: readonly string[][];
  /** Relationship id of a SmartArt data part, whose text is read after the slides. */
  readonly diagramRelId?: string;
}

interface SlideContent {
  readonly dir: string;
  readonly rels: ReadonlyMap<string, OoxmlRelationship>;
  readonly blocks: readonly SlideBlock[];
  readonly notes: readonly string[];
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
  dir: string,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  limits: ConversionBudgetLimits,
): string[] {
  try {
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

/**
 * Fills in the text of every SmartArt block. Runs after the slides are read, so diagrams only use the
 * XML budget the slides left. Returns why some diagram text is missing, if any is.
 */
function resolveDiagrams(
  zip: SafeZipReader,
  slides: readonly SlideContent[],
  limits: ConversionBudgetLimits,
): string | undefined {
  const read = new Map<string, readonly string[] | string>();
  const budget = currentConversionBudget();
  let maxXmlNodes = budget?.remainingXmlNodes() ?? limits.maxXmlNodes;
  let maxXmlTextBytes = limits.maxXmlTextBytes - (budget?.xmlTextBytes ?? 0);
  let incomplete: string | undefined;
  for (const { dir, rels, blocks } of slides) {
    for (const block of blocks) {
      if (block.diagramRelId === undefined) continue;
      const rel = rels.get(block.diagramRelId);
      const path = (rel && !rel.external ? resolveOoxmlInternalTarget(dir, rel.target) : null) ?? '';
      let result = read.get(path);
      if (result === undefined) {
        const part = readOptionalPart(zip, path, { ...limits, maxXmlNodes, maxXmlTextBytes });
        maxXmlNodes = Math.max(0, maxXmlNodes - part.xmlNodes);
        maxXmlTextBytes = Math.max(0, maxXmlTextBytes - part.xmlTextBytes);
        if (part.status === 'ok') {
          result = renderSmartArtLines(part.root, (textBody) => extractTxBodyLines(textBody, false)) ?? 'missing_part (SmartArt)';
        } else {
          result = `${part.status === 'absent' ? 'missing_part' : part.status} (SmartArt)`;
        }
        read.set(path, result);
      }
      if (typeof result === 'string') incomplete ??= result;
      else block.lines = result;
    }
  }
  return incomplete;
}

function renderSlideBlocks(
  writer: BoundedMarkdownWriter,
  blocks: readonly SlideBlock[],
  slideNumber: number,
): void {
  const titleIdx = blocks.findIndex((b) => b.kind === 'title');
  const titleText =
    titleIdx !== -1
      ? (blocks[titleIdx]!.lines ?? []).join(' ').replace(/^- /, '').trim()
      : '';

  const heading = titleText ? `## Slide ${slideNumber}: ${titleText}` : `## Slide ${slideNumber}`;
  if (!writer.appendLine(heading)) return;
  if (!writer.appendLine()) return;

  for (let i = 0; i < blocks.length; i++) {
    if (writer.truncated) return;
    if (i === titleIdx) continue;
    const block = blocks[i]!;
    if (block.kind === 'table' && block.rows && block.rows.length > 0) {
      const maxCols = Math.max(...block.rows.map((r) => r.length));
      const pad = (r: string[]) => {
        const o = r.slice(0, maxCols);
        while (o.length < maxCols) o.push('');
        return o;
      };
      if (!writer.appendTableRow(pad(block.rows[0]!))) return;
      if (!writer.appendLine(`| ${Array.from({ length: maxCols }, () => '---').join(' | ')} |`)) return;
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
}

function renderSlideNotes(writer: BoundedMarkdownWriter, notes: readonly string[]): void {
  if (writer.truncated || notes.length === 0) return;
  if (writer.appendLine('### Speaker Notes') && writer.appendLine()) {
    for (const line of notes) {
      if (!writer.appendLine(line)) break;
    }
    writer.appendLine();
  }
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
    return preferContentOverOptionalPart('SmartArt', (withDiagrams) =>
      this.render(bytes, limits, withDiagrams));
  }

  private render(bytes: Buffer, limits: ConversionBudgetLimits, withDiagrams: boolean): DocumentConverterResult {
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
    const newWriter = () =>
      new BoundedMarkdownWriter({ maxBytes: limits.maxOutputBytes, onOverflow: 'truncate' });
    let writer = newWriter();

    const slideNodes = findChildren(sldIdLst, 'sldId');
    const slides: SlideContent[] = [];

    for (const sldId of slideNodes) {
      currentConversionBudget()?.check();
      if (writer.truncated) break;

      const rId = getRelIdAttr(sldId);
      const rel = rId ? rels.get(rId) : undefined;
      if (!rel || rel.external) continue;

      const slidePath = resolveOoxmlInternalTarget('ppt', rel.target);
      if (!slidePath || !zip.hasEntry(slidePath)) continue;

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

      const slash = slidePath.lastIndexOf('/');
      const dir = slash === -1 ? '' : slidePath.slice(0, slash);
      const relsPath = `${dir ? `${dir}/` : ''}_rels/${slidePath.slice(slash + 1)}.rels`;
      renderSlideBlocks(writer, blocks, slides.length + 1);
      const slideRels = writer.truncated ? new Map() : parseOoxmlRelationships(zip, relsPath, limits);
      const notes = writer.truncated ? [] : readNotesText(zip, dir, slideRels, limits);
      slides.push({ dir, rels: slideRels, blocks, notes });
      renderSlideNotes(writer, notes);
    }

    // Diagram text comes from what the slides left of the budget, then takes its place on the slides.
    let incompleteReason: string | undefined;
    if (withDiagrams && slides.some(({ blocks }) => blocks.some((b) => b.diagramRelId !== undefined))) {
      incompleteReason = resolveDiagrams(zip, slides, limits);
      const slidesTruncatedReason = writer.truncatedReason;
      writer = newWriter();
      for (let i = 0; i < slides.length && !writer.truncated; i++) {
        renderSlideBlocks(writer, slides[i]!.blocks, i + 1);
        renderSlideNotes(writer, slides[i]!.notes);
      }
      if (slidesTruncatedReason) writer.markTruncated(slidesTruncatedReason);
    }
    if (incompleteReason) writer.markTruncated(incompleteReason);

    const finished = writer.finish();
    return {
      markdown: slides.length > 0 && finished.markdown ? finished.markdown : '*(Empty presentation.)*',
      ...(title ? { title } : {}),
      converterId: this.id,
      convertedFrom: MIME_PPTX,
      truncated: finished.truncated,
      ...(finished.truncatedReason ? { truncatedReason: finished.truncatedReason } : {}),
    };
  }
}
