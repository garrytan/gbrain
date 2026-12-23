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
  sanitizeExternalHyperlink,
  resolvePartByType,
  stylesPartLimits,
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

const MAX_DOCX_TRAVERSAL_DEPTH = 16;

const INLINE_TEXT_CONTAINERS: ReadonlySet<string> = new Set([
  'sdtContent',
  'smartTag',
  'ins',
  'customXml',
  'moveTo',
  'fldSimple',
  'dir',
  'bdo',
]);

const BLOCK_CONTAINERS: ReadonlySet<string> = new Set([
  'sdtContent',
  'customXml',
  'ins',
  'moveTo',
]);

const TABLE_DESCENDANT_CONTAINERS: ReadonlySet<string> = new Set([
  'sdtContent',
  'customXml',
  'ins',
  'smartTag',
  'moveTo',
]);

const CELL_PARAGRAPH_CONTAINERS: ReadonlySet<string> = new Set([
  'sdtContent',
  'customXml',
  'ins',
  'smartTag',
  'moveTo',
  'tbl',
  'tr',
  'tc',
]);

const SUPPRESSED_REVISION_ELEMENTS: ReadonlySet<string> = new Set([
  'del',
  'moveFrom',
  'delText',
]);

const TEXTBOX_SCAN_SKIP: ReadonlySet<string> = new Set([
  'del',
  'moveFrom',
  'delText',
  'instrText',
  'delInstrText',
  'Choice',
  'Fallback',
  'pPr',
  'rPr',
  'tblPr',
  'trPr',
  'tcPr',
  'sdtPr',
  'sdtEndPr',
  'sectPr',
  'spPr',
  'grpSpPr',
  'cNvPr',
  'cNvSpPr',
  'cNvCnPr',
  'cNvGrpSpPr',
  'cNvGraphicFramePr',
  'nvSpPr',
  'nvGrpSpPr',
  'style',
  'blipFill',
  'extLst',
  'docPr',
  'extent',
  'effectExtent',
  'simplePos',
  'positionH',
  'positionV',
  'wrapNone',
  'wrapSquare',
  'wrapTight',
  'wrapThrough',
  'wrapTopAndBottom',
  'bodyPr',
]);

type BranchMode = 'block' | 'inline' | 'run' | 'textbox';
type BranchProbe = 'content' | 'suppressed' | 'indeterminate' | 'empty';

interface DocxTraversalState {
  readonly branchCache: Map<XmlElement, { branch: XmlElement | null; suppressed: boolean }>;
  readonly probeCache: Record<BranchMode, Map<XmlElement, BranchProbe>>;
  depthLimitHit: boolean;
}

function createTraversalState(): DocxTraversalState {
  return {
    branchCache: new Map(),
    probeCache: {
      block: new Map(),
      inline: new Map(),
      run: new Map(),
      textbox: new Map(),
    },
    depthLimitHit: false,
  };
}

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

/**
 * Heading level of each paragraph style in `word/styles.xml`; 0 for a style that is not a heading.
 * A style id is localized (`berschrift1`, `Titre1`) while a built-in style keeps its English name.
 * A custom style inherits the outline level of the style it is based on, unless it sets its own.
 */
function readHeadingLevels(stylesRoot: XmlElement): Map<string, number> {
  const valueOf = (el: XmlElement | undefined, child: string): string | undefined => {
    const found = el ? findChild(el, child) : undefined;
    return found ? getAttr(found, 'val')?.trim() : undefined;
  };
  const levels = new Map<string, number>();
  const inherited = new Map<string, number>();
  const basedOn = new Map<string, string>();
  for (const style of findChildren(stylesRoot, 'style')) {
    const id = getAttr(style, 'styleId')?.trim();
    if (!id || (getAttr(style, 'type') ?? 'paragraph') !== 'paragraph') continue;
    const name = valueOf(style, 'name')?.split(',')[0]!.trim().toLowerCase() ?? '';
    const outline = valueOf(findChild(style, 'pPr'), 'outlineLvl');
    const parent = valueOf(style, 'basedOn');
    const heading = /^heading ([1-6])$/.exec(name);
    if (name === 'title' || name === 'subtitle') levels.set(id, name === 'title' ? 1 : 2);
    if (heading) inherited.set(id, Number(heading[1]));
    else if (outline !== undefined) inherited.set(id, /^[0-5]$/.test(outline) ? Number(outline) + 1 : 0);
    if (parent) basedOn.set(id, parent);
  }
  for (const start of basedOn.keys()) {
    const chain: string[] = [];
    let id: string | undefined = start;
    while (id !== undefined && !inherited.has(id)) {
      chain.push(id);
      inherited.set(id, 0);
      id = basedOn.get(id);
    }
    const level = id === undefined ? 0 : inherited.get(id)!;
    for (const link of chain) inherited.set(link, level);
  }
  for (const [id, level] of inherited) if (!levels.has(id)) levels.set(id, level);
  return levels;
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

/** The style that decides whether a paragraph is a heading, unless the paragraph itself does. */
function headingStyleOf(p: XmlElement): string | undefined {
  const pPr = findChild(p, 'pPr');
  const outlineLvl = pPr ? findChild(pPr, 'outlineLvl') : undefined;
  if (!pPr || (outlineLvl && getAttr(outlineLvl, 'val') !== undefined)) return undefined;
  const pStyle = findChild(pPr, 'pStyle');
  return (pStyle ? getAttr(pStyle, 'val') : undefined)?.trim() || undefined;
}

/** A written line that heading styles can change: a paragraph, a list item, or the blank line after a list. */
interface OutlineLine {
  readonly kind: 'paragraph' | 'item' | 'gap';
  readonly at: number;
  readonly style?: string;
  /** Length of the list marker before the text. */
  readonly marker: number;
}

function outlineEdits(
  writer: BoundedMarkdownWriter,
  lines: readonly OutlineLine[],
  levels: ReadonlyMap<string, number>,
): TextEdit[] {
  const edits: TextEdit[] = [];
  let afterItem = false;
  for (const { kind, at, style, marker } of lines) {
    currentConversionBudget()?.check();
    const level = style === undefined ? 0 : (levels.get(style) ?? 0);
    const heading = (): string => `${'#'.repeat(level)} ${writer.pieceAt(at).slice(marker, -1).replace(/\s+/g, ' ')}\n`;
    if (kind === 'gap') {
      if (!afterItem) edits.push({ from: at, to: at + 1, text: () => '' });
      afterItem = false;
    } else if (kind === 'item') {
      const gap = afterItem ? '\n' : '';
      if (level > 0) edits.push({ from: at, to: at + 1, text: () => `${gap}${heading()}\n` });
      afterItem = level === 0;
    } else if (level > 0) {
      edits.push({ from: at, to: at + 1, text: heading });
    }
  }
  return edits;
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

interface InlineByteBudget {
  remaining: number;
  truncated: boolean;
}

function pushBounded(parts: string[], piece: string, budget: InlineByteBudget): boolean {
  if (piece.length === 0) return true;
  if (budget.truncated || budget.remaining <= 0) {
    budget.truncated = true;
    return false;
  }
  const bytes = Buffer.byteLength(piece, 'utf8');
  if (bytes > budget.remaining) {
    budget.truncated = true;
    return false;
  }
  parts.push(piece);
  budget.remaining -= bytes;
  return true;
}

function mergeBranchProbe(cur: BranchProbe, sub: BranchProbe): BranchProbe {
  if (sub === 'content' || cur === 'content') return 'content';
  if (sub === 'indeterminate' || cur === 'indeterminate') return 'indeterminate';
  if (sub === 'suppressed' || cur === 'suppressed') return 'suppressed';
  return 'empty';
}

function probeBranchContent(
  node: XmlElement,
  mode: BranchMode,
  state: DocxTraversalState,
  depth: number,
  blockDepth: number,
): BranchProbe {
  currentConversionBudget()?.check();
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH || blockDepth > MAX_DOCX_TRAVERSAL_DEPTH) {
    if (node.children.some((c) => isXmlElement(c) || c.trim().length > 0)) {
      return 'indeterminate';
    }
    return 'empty';
  }
  const cache = state.probeCache[mode];
  const cached = cache.get(node);
  if (cached !== undefined) return cached;

  let outcome: BranchProbe = 'empty';
  for (const child of node.children) {
    currentConversionBudget()?.check();
    if (!isXmlElement(child)) continue;
    const local = child.localName;

    if (SUPPRESSED_REVISION_ELEMENTS.has(local)) {
      outcome = mergeBranchProbe(outcome, 'suppressed');
      continue;
    }
    if (local === 'AlternateContent') {
      const picked = resolveAlternateContent(child, mode, state, depth + 1, blockDepth, true);
      if (picked.branch) {
        outcome = mergeBranchProbe(outcome, probeBranchContent(picked.branch, mode, state, depth + 1, blockDepth));
        if (outcome === 'content') break;
      } else if (picked.indeterminate) {
        outcome = mergeBranchProbe(outcome, 'indeterminate');
      } else if (picked.suppressed) {
        outcome = mergeBranchProbe(outcome, 'suppressed');
      }
      continue;
    }
    if (local === 'sdt') {
      const content = findChild(child, 'sdtContent');
      if (content) {
        outcome = mergeBranchProbe(outcome, probeBranchContent(content, mode, state, depth + 1, blockDepth));
        if (outcome === 'content') break;
      }
      continue;
    }
    if (local === 'txbxContent') {
      outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'block', state, 0, blockDepth + 1));
      if (outcome === 'content') break;
      continue;
    }

    if (mode === 'run') {
      if (local === 't') {
        if (child.children.some((c) => typeof c === 'string' && c.trim().length > 0)) {
          outcome = 'content';
          break;
        }
      } else if (local === 'footnoteReference') {
        const id = getAttr(child, 'id');
        if (id && /^[a-zA-Z0-9_-]+$/.test(id)) {
          outcome = 'content';
          break;
        }
      } else if (local === 'drawing' || local === 'pict' || local === 'object') {
        outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'textbox', state, depth + 1, blockDepth));
        if (outcome === 'content') break;
      }
      continue;
    }

    if (mode === 'inline') {
      if (local === 'r') {
        outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'run', state, depth + 1, blockDepth));
      } else if (local === 'drawing' || local === 'pict' || local === 'object') {
        outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'textbox', state, depth + 1, blockDepth));
      } else if (local === 'hyperlink' || INLINE_TEXT_CONTAINERS.has(local)) {
        outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'inline', state, depth + 1, blockDepth));
      }
      if (outcome === 'content') break;
      continue;
    }

    if (mode === 'block') {
      if (local === 'p') {
        outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'inline', state, 0, blockDepth));
      } else if (
        BLOCK_CONTAINERS.has(local) ||
        CELL_PARAGRAPH_CONTAINERS.has(local) ||
        TABLE_DESCENDANT_CONTAINERS.has(local)
      ) {
        outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'block', state, depth + 1, blockDepth));
      }
      if (outcome === 'content') break;
      continue;
    }

    if (TEXTBOX_SCAN_SKIP.has(local)) continue;
    outcome = mergeBranchProbe(outcome, probeBranchContent(child, 'textbox', state, depth + 1, blockDepth));
    if (outcome === 'content') break;
  }

  if (outcome !== 'indeterminate') {
    cache.set(node, outcome);
  }
  return outcome;
}

function resolveAlternateContent(
  altEl: XmlElement,
  mode: BranchMode,
  state: DocxTraversalState,
  depth: number,
  blockDepth = 0,
  speculative = false,
): { branch: XmlElement | null; suppressed: boolean; indeterminate?: boolean } {
  currentConversionBudget()?.check();
  const cached = state.branchCache.get(altEl);
  if (cached !== undefined) return cached;
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH || blockDepth > MAX_DOCX_TRAVERSAL_DEPTH) {
    const hasElements = altEl.children.some(isXmlElement);
    if (hasElements && !speculative) state.depthLimitHit = true;
    return { branch: null, suppressed: hasElements, indeterminate: hasElements };
  }

  let fallback: XmlElement | null = null;

  for (const child of altEl.children) {
    currentConversionBudget()?.check();
    if (!isXmlElement(child)) continue;
    if (child.localName === 'Choice') {
      const probed = probeBranchContent(child, mode, state, depth, blockDepth);
      if (probed === 'content') {
        const picked = { branch: child, suppressed: false };
        state.branchCache.set(altEl, picked);
        return picked;
      }
      if (probed === 'suppressed') {
        const suppressed = { branch: null, suppressed: true };
        state.branchCache.set(altEl, suppressed);
        return suppressed;
      }
      if (probed === 'indeterminate') {
        if (!speculative) state.depthLimitHit = true;
        return { branch: null, suppressed: true, indeterminate: true };
      }
    } else if (child.localName === 'Fallback' && fallback === null) {
      fallback = child;
    }
  }

  if (fallback) {
    const probed = probeBranchContent(fallback, mode, state, depth, blockDepth);
    if (probed === 'content') {
      const picked = { branch: fallback, suppressed: false };
      state.branchCache.set(altEl, picked);
      return picked;
    }
    if (probed === 'indeterminate') {
      if (!speculative) state.depthLimitHit = true;
      return { branch: null, suppressed: true, indeterminate: true };
    }
    const picked = { branch: null, suppressed: probed === 'suppressed' };
    state.branchCache.set(altEl, picked);
    return picked;
  }

  const none = { branch: null, suppressed: false };
  state.branchCache.set(altEl, none);
  return none;
}

function renderRunText(
  run: XmlElement,
  budget: InlineByteBudget,
  state: DocxTraversalState,
  depth = 0,
  blockDepth = 0,
): string {
  currentConversionBudget()?.check();
  if (budget.truncated) return '';
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH) {
    if (run.children.some(isXmlElement)) state.depthLimitHit = true;
    return '';
  }
  const parts: string[] = [];
  for (const child of run.children) {
    currentConversionBudget()?.check();
    if (budget.truncated) break;
    if (!isXmlElement(child)) continue;
    const local = child.localName;
    if (local === 't') {
      for (const c of child.children) {
        if (typeof c === 'string') {
          if (!pushBounded(parts, c, budget)) break;
        }
      }
    } else if (local === 'tab') {
      if (!pushBounded(parts, '\t', budget)) break;
    } else if (local === 'br' || local === 'cr') {
      if (!pushBounded(parts, '\n', budget)) break;
    } else if (local === 'footnoteReference') {
      const id = getAttr(child, 'id');
      if (id && /^[a-zA-Z0-9_-]+$/.test(id)) {
        if (!pushBounded(parts, `[^${id}]`, budget)) break;
      }
    } else if (local === 'AlternateContent') {
      const picked = resolveAlternateContent(child, 'run', state, depth + 1, blockDepth);
      if (picked.branch) {
        const piece = renderRunText(picked.branch, budget, state, depth + 1, blockDepth);
        if (piece) parts.push(piece);
      }
    }
  }
  return parts.join('');
}

function renderHyperlinkTextInto(
  container: XmlElement,
  parts: string[],
  budget: InlineByteBudget,
  state: DocxTraversalState,
  depth: number,
  blockDepth: number,
): void {
  currentConversionBudget()?.check();
  if (budget.truncated) return;
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH) {
    if (container.children.some(isXmlElement)) state.depthLimitHit = true;
    return;
  }
  for (const child of container.children) {
    currentConversionBudget()?.check();
    if (budget.truncated) return;
    if (!isXmlElement(child)) continue;
    if (child.localName === 'r') {
      const piece = renderRunText(child, budget, state, depth + 1, blockDepth);
      if (piece) parts.push(piece);
    } else if (child.localName === 'sdt') {
      const content = findChild(child, 'sdtContent');
      if (content) renderHyperlinkTextInto(content, parts, budget, state, depth + 1, blockDepth);
    } else if (child.localName === 'AlternateContent') {
      const picked = resolveAlternateContent(child, 'inline', state, depth + 1, blockDepth);
      if (picked.branch) {
        renderHyperlinkTextInto(picked.branch, parts, budget, state, depth + 1, blockDepth);
      }
    } else if (INLINE_TEXT_CONTAINERS.has(child.localName)) {
      renderHyperlinkTextInto(child, parts, budget, state, depth + 1, blockDepth);
    }
  }
}

function collectTextBoxes(
  el: XmlElement,
  out: XmlElement[],
  state: DocxTraversalState,
  mode: 'inline' | 'run' | 'textbox',
  depth = 0,
  blockDepth = 0,
): void {
  currentConversionBudget()?.check();
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH || blockDepth > MAX_DOCX_TRAVERSAL_DEPTH) {
    if (el.children.some(isXmlElement)) state.depthLimitHit = true;
    return;
  }
  for (const child of el.children) {
    currentConversionBudget()?.check();
    if (!isXmlElement(child)) continue;
    const local = child.localName;
    if (TEXTBOX_SCAN_SKIP.has(local)) continue;
    if (local === 'txbxContent') {
      out.push(child);
      continue;
    }
    if (local === 'AlternateContent') {
      const picked = resolveAlternateContent(child, mode, state, depth + 1, blockDepth);
      if (picked.branch) {
        collectTextBoxes(picked.branch, out, state, mode, depth + 1, blockDepth);
      }
      continue;
    }
    if (local === 'sdt') {
      const content = findChild(child, 'sdtContent');
      if (content) collectTextBoxes(content, out, state, mode, depth + 1, blockDepth);
      continue;
    }
    if (mode === 'inline') {
      if (local === 'r') {
        collectTextBoxes(child, out, state, 'run', depth + 1, blockDepth);
      } else if (local === 'drawing' || local === 'pict' || local === 'object') {
        collectTextBoxes(child, out, state, 'textbox', depth + 1, blockDepth);
      } else if (local === 'hyperlink' || INLINE_TEXT_CONTAINERS.has(local)) {
        collectTextBoxes(child, out, state, 'inline', depth + 1, blockDepth);
      }
      continue;
    }
    if (mode === 'run') {
      if (local === 'drawing' || local === 'pict' || local === 'object') {
        collectTextBoxes(child, out, state, 'textbox', depth + 1, blockDepth);
      }
      continue;
    }
    collectTextBoxes(child, out, state, 'textbox', depth + 1, blockDepth);
  }
}

function renderParagraphInto(
  container: XmlElement,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  parts: string[],
  budget: InlineByteBudget,
  state: DocxTraversalState,
  depth = 0,
  blockDepth = 0,
): void {
  currentConversionBudget()?.check();
  if (budget.truncated) return;
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH) {
    if (container.children.some(isXmlElement)) state.depthLimitHit = true;
    return;
  }
  for (const child of container.children) {
    currentConversionBudget()?.check();
    if (budget.truncated) return;
    if (!isXmlElement(child)) continue;
    if (child.localName === 'r') {
      const piece = renderRunText(child, budget, state, depth + 1, blockDepth);
      if (piece) parts.push(piece);
    } else if (child.localName === 'hyperlink') {
      const rId = getRelIdAttr(child);
      const linkTextParts: string[] = [];
      const linkBudget: InlineByteBudget = { remaining: budget.remaining, truncated: false };
      renderHyperlinkTextInto(child, linkTextParts, linkBudget, state, depth + 1, blockDepth);
      const linkText = linkTextParts.join('').trim();
      const rel = rId ? rels.get(rId) : undefined;
      const isHyperlinkRel =
        rel &&
        rel.external &&
        rel.type.toLowerCase().endsWith('/hyperlink');
      const safeUrl = isHyperlinkRel ? sanitizeExternalHyperlink(rel.target) : null;
      if (linkText && safeUrl) {
        const escapedLabel = linkText.replace(/\]/g, '\\]').replace(/\[/g, '\\[');
        const formatted = `[${escapedLabel}](${safeUrl})`;
        if (!pushBounded(parts, formatted, budget)) return;
      } else if (linkText) {
        if (!pushBounded(parts, linkText, budget)) return;
      }
      if (linkBudget.truncated) {
        budget.truncated = true;
        return;
      }
    } else if (child.localName === 'sdt') {
      const content = findChild(child, 'sdtContent');
      if (content) renderParagraphInto(content, rels, parts, budget, state, depth + 1, blockDepth);
    } else if (child.localName === 'AlternateContent') {
      const picked = resolveAlternateContent(child, 'inline', state, depth + 1, blockDepth);
      if (picked.branch) {
        renderParagraphInto(picked.branch, rels, parts, budget, state, depth + 1, blockDepth);
      }
    } else if (INLINE_TEXT_CONTAINERS.has(child.localName)) {
      renderParagraphInto(child, rels, parts, budget, state, depth + 1, blockDepth);
    }
  }
}

function renderParagraphContent(
  p: XmlElement,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  writer: BoundedMarkdownWriter,
  state: DocxTraversalState,
  blockDepth = 0,
): { text: string; truncated: boolean } {
  const budget: InlineByteBudget = { remaining: writer.remainingBytes, truncated: false };
  const parts: string[] = [];
  renderParagraphInto(p, rels, parts, budget, state, 0, blockDepth);
  return { text: parts.join(''), truncated: budget.truncated };
}

function collectCellParagraphs(
  container: XmlElement,
  out: XmlElement[],
  state: DocxTraversalState,
  depth = 0,
  blockDepth = 0,
): void {
  currentConversionBudget()?.check();
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH) {
    if (container.children.some(isXmlElement)) state.depthLimitHit = true;
    return;
  }
  for (const child of container.children) {
    currentConversionBudget()?.check();
    if (!isXmlElement(child)) continue;
    if (child.localName === 'p') {
      out.push(child);
    } else if (child.localName === 'sdt') {
      const content = findChild(child, 'sdtContent');
      if (content) collectCellParagraphs(content, out, state, depth + 1, blockDepth);
    } else if (child.localName === 'AlternateContent') {
      const picked = resolveAlternateContent(child, 'block', state, depth + 1, blockDepth);
      if (picked.branch) collectCellParagraphs(picked.branch, out, state, depth + 1, blockDepth);
    } else if (CELL_PARAGRAPH_CONTAINERS.has(child.localName)) {
      collectCellParagraphs(child, out, state, depth + 1, blockDepth);
    }
  }
}

function collectTableDescendants(
  container: XmlElement,
  targetLocalName: 'tr' | 'tc',
  out: XmlElement[],
  state: DocxTraversalState,
  depth = 0,
  blockDepth = 0,
): void {
  currentConversionBudget()?.check();
  if (depth > MAX_DOCX_TRAVERSAL_DEPTH) {
    if (container.children.some(isXmlElement)) state.depthLimitHit = true;
    return;
  }
  for (const child of container.children) {
    currentConversionBudget()?.check();
    if (!isXmlElement(child)) continue;
    if (child.localName === targetLocalName) {
      out.push(child);
    } else if (child.localName === 'sdt') {
      const content = findChild(child, 'sdtContent');
      if (content) collectTableDescendants(content, targetLocalName, out, state, depth + 1, blockDepth);
    } else if (child.localName === 'AlternateContent') {
      const picked = resolveAlternateContent(child, 'block', state, depth + 1, blockDepth);
      if (picked.branch) {
        collectTableDescendants(picked.branch, targetLocalName, out, state, depth + 1, blockDepth);
      }
    } else if (TABLE_DESCENDANT_CONTAINERS.has(child.localName)) {
      collectTableDescendants(child, targetLocalName, out, state, depth + 1, blockDepth);
    }
  }
}

function renderTable(
  tbl: XmlElement,
  rels: ReadonlyMap<string, OoxmlRelationship>,
  writer: BoundedMarkdownWriter,
  state: DocxTraversalState,
  tableBoxes: XmlElement[],
  blockDepth = 0,
): void {
  currentConversionBudget()?.check();
  const rows: XmlElement[] = [];
  collectTableDescendants(tbl, 'tr', rows, state, 0, blockDepth);
  if (rows.length === 0) return;

  const parsedRows: string[][] = [];
  let maxCols = 0;
  const tableBudget: InlineByteBudget = { remaining: writer.remainingBytes, truncated: false };
  for (const tr of rows) {
    currentConversionBudget()?.check();
    if (writer.truncated || tableBudget.truncated) break;
    const cells: string[] = [];
    const cellNodes: XmlElement[] = [];
    collectTableDescendants(tr, 'tc', cellNodes, state, 0, blockDepth);
    for (const tc of cellNodes) {
      currentConversionBudget()?.check();
      if (tableBudget.truncated) break;
      const paraNodes: XmlElement[] = [];
      collectCellParagraphs(tc, paraNodes, state, 0, blockDepth);
      const paraTexts: string[] = [];
      for (const pNode of paraNodes) {
        currentConversionBudget()?.check();
        const parts: string[] = [];
        renderParagraphInto(pNode, rels, parts, tableBudget, state, 0, blockDepth);
        const text = parts.join('').trim();
        if (text) paraTexts.push(text);
        if (tableBudget.truncated) break;
        collectTextBoxes(pNode, tableBoxes, state, 'inline', 0, blockDepth);
      }
      cells.push(paraTexts.join(' '));
    }
    if (cells.length > 0) {
      maxCols = Math.max(maxCols, cells.length);
      parsedRows.push(cells);
    }
  }
  if (parsedRows.length === 0 || maxCols === 0) {
    if (tableBudget.truncated) writer.markTruncated('output_byte_limit');
    return;
  }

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
  if (tableBudget.truncated) {
    writer.markTruncated('output_byte_limit');
    return;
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
    const state = createTraversalState();

    const outline: OutlineLine[] = [];
    const note = (kind: OutlineLine['kind'], written: boolean, style?: string, marker = 0): void => {
      if (written) outline.push({ kind, at: writer.position - 1, style, marker });
    };
    let prevWasList = false;
    const renderBlocks = (container: XmlElement, depth = 0): void => {
      currentConversionBudget()?.check();
      if (writer.truncated) return;
      if (depth > MAX_DOCX_TRAVERSAL_DEPTH) {
        if (container.children.some(isXmlElement)) state.depthLimitHit = true;
        return;
      }
      for (const child of container.children) {
        currentConversionBudget()?.check();
        if (writer.truncated) break;
        if (!isXmlElement(child)) continue;

        if (child.localName === 'p') {
          const rendered = renderParagraphContent(child, rels, writer, state, depth);
          const text = rendered.text.trim();
          if (text) {
            const heading = headingLevelForParagraph(child);
            if (heading > 0) {
              if (prevWasList) note('gap', writer.appendLine());
              prevWasList = false;
              writer.appendLine(`${'#'.repeat(heading)} ${text.replace(/\s+/g, ' ')}`);
              writer.appendLine();
            } else {
              const list = listInfoForParagraph(child, numOrdered);
              if (list) {
                prevWasList = true;
                const prefix = '  '.repeat(list.indent) + (list.ordered ? '1. ' : '- ');
                note('item', writer.appendLine(`${prefix}${text.replace(/\n+/g, ' ')}`), headingStyleOf(child), prefix.length);
              } else {
                if (prevWasList) note('gap', writer.appendLine());
                prevWasList = false;
                const written = writer.appendLine(text);
                const style = headingStyleOf(child);
                if (style !== undefined) note('paragraph', written, style);
                writer.appendLine();
              }
            }
          }
          if (rendered.truncated) {
            writer.markTruncated('output_byte_limit');
            break;
          }
          const boxes: XmlElement[] = [];
          collectTextBoxes(child, boxes, state, 'inline', 0, depth);
          if (boxes.length > 0 && prevWasList) {
            note('gap', writer.appendLine());
            prevWasList = false;
          }
          for (const box of boxes) {
            currentConversionBudget()?.check();
            if (writer.truncated) break;
            renderBlocks(box, depth + 1);
          }
        } else if (child.localName === 'tbl') {
          if (prevWasList) note('gap', writer.appendLine());
          prevWasList = false;
          const tableBoxes: XmlElement[] = [];
          renderTable(child, rels, writer, state, tableBoxes, depth);
          for (const box of tableBoxes) {
            currentConversionBudget()?.check();
            if (writer.truncated) break;
            renderBlocks(box, depth + 1);
          }
        } else if (child.localName === 'sdt') {
          const sdtContent = findChild(child, 'sdtContent');
          if (sdtContent) renderBlocks(sdtContent, depth + 1);
        } else if (child.localName === 'AlternateContent') {
          const picked = resolveAlternateContent(child, 'block', state, depth + 1, depth + 1);
          if (picked.branch) renderBlocks(picked.branch, depth + 1);
        } else if (BLOCK_CONTAINERS.has(child.localName)) {
          renderBlocks(child, depth + 1);
        }
      }
    };
    renderBlocks(body, 0);

    // Optional footnotes.xml (skip Word's internal separator / continuationSeparator rows).
    if (!writer.truncated) {
      try {
        const fnRaw = zip.readEntryIfPresent('word/footnotes.xml');
        if (fnRaw) {
          const fnRoot = parseXmlSafe(fnRaw, limits);
          const notes: Array<{ id: string; text: string }> = [];
          const fnBudget: InlineByteBudget = { remaining: writer.remainingBytes, truncated: false };
          for (const fn of findChildren(fnRoot, 'footnote')) {
            currentConversionBudget()?.check();
            if (fnBudget.truncated || writer.truncated) break;
            const fnType = (getAttr(fn, 'type') ?? '').toLowerCase();
            if (fnType === 'separator' || fnType === 'continuationseparator') continue;
            const id = getAttr(fn, 'id');
            if (!id || !/^[a-zA-Z0-9_-]+$/.test(id)) continue;
            const overhead = Buffer.byteLength(`[^${id}]: \n`, 'utf8');
            if (fnBudget.remaining <= overhead) {
              fnBudget.truncated = true;
              break;
            }
            fnBudget.remaining -= overhead;
            const fnParas: XmlElement[] = [];
            collectCellParagraphs(fn, fnParas, state);
            const fnBoxes: XmlElement[] = [];
            const parts: string[] = [];
            for (const p of fnParas) {
              currentConversionBudget()?.check();
              if (fnBudget.truncated) break;
              const pParts: string[] = [];
              renderParagraphInto(p, rels, pParts, fnBudget, state, 0);
              const t = pParts.join('').trim();
              if (t) parts.push(t);
              if (!fnBudget.truncated) {
                collectTextBoxes(p, fnBoxes, state, 'inline', 0, 0);
              }
            }
            const collectFootnoteBoxText = (boxes: XmlElement[], boxDepth: number): void => {
              if (boxDepth > MAX_DOCX_TRAVERSAL_DEPTH) {
                if (boxes.length > 0) state.depthLimitHit = true;
                return;
              }
              for (const box of boxes) {
                currentConversionBudget()?.check();
                if (fnBudget.truncated) break;
                const boxParas: XmlElement[] = [];
                collectCellParagraphs(box, boxParas, state, 0, boxDepth);
                const nestedBoxes: XmlElement[] = [];
                for (const bp of boxParas) {
                  currentConversionBudget()?.check();
                  if (fnBudget.truncated) break;
                  const bpParts: string[] = [];
                  renderParagraphInto(bp, rels, bpParts, fnBudget, state, 0, boxDepth);
                  const bt = bpParts.join('').trim();
                  if (bt) parts.push(bt);
                  if (!fnBudget.truncated) {
                    collectTextBoxes(bp, nestedBoxes, state, 'inline', 0, boxDepth);
                  }
                }
                if (nestedBoxes.length > 0 && !fnBudget.truncated) {
                  collectFootnoteBoxText(nestedBoxes, boxDepth + 1);
                }
              }
            };
            if (fnBoxes.length > 0 && !fnBudget.truncated) {
              collectFootnoteBoxText(fnBoxes, 1);
            }
            const joined = parts.join(' ').trim();
            if (joined) notes.push({ id, text: joined });
          }
          if (notes.length > 0 && !writer.truncated) {
            if (prevWasList) note('gap', writer.appendLine());
            writer.appendLine('## Footnotes');
            writer.appendLine();
            for (const note of notes) {
              if (!writer.appendLine(`[^${note.id}]: ${note.text}`)) break;
            }
          }
          if (fnBudget.truncated && !writer.truncated) {
            writer.markTruncated('output_byte_limit');
          }
        }
      } catch (err) {
        currentConversionBudget()?.check();
        if (err instanceof DocumentConversionError && err.code === 'document_limit_exceeded') {
          throw err;
        }
      }
    }

    if (state.depthLimitHit && !writer.truncated) {
      writer.markTruncated('nesting_depth_limit');
    }

    let edits: TextEdit[] = [];
    let unread: string | undefined;
    if (outline.some((line) => line.style !== undefined)) {
      const stylesPath = resolvePartByType(rels, 'word', '/styles', 'word/styles.xml');
      const styles = readOptionalPart(zip, stylesPath, stylesPartLimits(limits));
      if (styles.root) edits = outlineEdits(writer, outline, readHeadingLevels(styles.root));
      else unread = styles.reason;
    }
    const finished = writer.finishWithEdits(edits, 'heading styles', unread);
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
