import { currentConversionBudget } from '../budget.ts';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  type ConversionBudgetLimits,
} from '../types.ts';
import { BoundedMarkdownWriter } from './bounded-writer.ts';
import { isXmlElement, parseXmlSafe, type XmlElement } from './xml-safe.ts';

/** Elements stripped completely during SVG text extraction (matched on lowercase localName). */
const STRIPPED_SUBTREE_ELEMENTS = new Set([
  'script',
  'style',
  'animate',
  'animatemotion',
  'animatetransform',
  'animatecolor',
  'set',
  'handler',
  'iframe',
  'object',
  'embed',
  'applet',
  'audio',
  'video',
  'canvas',
  'noscript',
  'template',
  'feimage',
]);

/** HTML elements that begin and end a line of a <foreignObject> label. */
const LABEL_LINE_ELEMENTS = new Set([
  'br', 'hr', 'p', 'div', 'li', 'ul', 'ol', 'dl', 'dt', 'dd', 'table', 'caption', 'tr',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'pre', 'blockquote', 'section', 'article',
]);

/** Passive-SVG element allowlist for strict raw-SVG validation (assertPassiveSvg). */
const PASSIVE_SVG_ELEMENTS = new Set([
  'svg',
  'g',
  'defs',
  'symbol',
  'use',
  'title',
  'desc',
  'metadata',
  'rect',
  'circle',
  'ellipse',
  'line',
  'polyline',
  'polygon',
  'path',
  'text',
  'tspan',
  'textpath',
  'lineargradient',
  'radialgradient',
  'stop',
  'clippath',
  'mask',
  'pattern',
  'marker',
  'filter',
  'fegaussianblur',
  'feoffset',
  'feblend',
  'fecolormatrix',
  'femerge',
  'femergenode',
  'switch',
  'view',
]);

const DANGEROUS_URI_RE = /^\s*(?:javascript|vbscript|data|file)\s*:/i;
const EXTERNAL_URI_RE = /^\s*(?:https?:|ftp:|\/\/)/i;
const CSS_URL_RE = /url\s*\(/i;

/** Marks where a positioned <tspan> starts a new line. XML input cannot hold this character. */
const LINE_BREAK = '\v';
/** Chinese and Japanese wrap inside a sentence without a space, so a line break between two such characters adds none. */
const CJK_LINE_BREAK_RE = /(?<=[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}])\v(?=[\p{scx=Han}\p{scx=Hiragana}\p{scx=Katakana}])/gu;

/** The font size `el` sets in user units or px, else the one it inherits. */
const fontSizeOf = (el: XmlElement, inherited: number): number => {
  const value = /(?:^|;)\s*font-size\s*:([^;]+)/i.exec(el.attrs.style ?? '')?.[1] ?? el.attrs['font-size'] ?? '';
  return Number.parseFloat(/^\s*([\d.]+)(?:px)?\s*$/.exec(value)?.[1] ?? '') || inherited;
};

/**
 * Follows where SVG text is drawn. SVG text has no line break: a <tspan> placed by `x` on another `y` is the next line,
 * unless it stands a little higher or lower and further right, which is a superscript or a subscript.
 */
class TextPen {
  wrote = false;
  private lineX = 0;
  private y = 0;

  constructor(private fontSize: number) {}

  /** Applies the position of `el`; true when it starts a new line after some text. */
  move(el: XmlElement): boolean {
    const { x, y, dy } = el.attrs;
    const fontSize = fontSizeOf(el, this.fontSize);
    const shift = Number.parseFloat(dy ?? '') || 0;
    const from = this.y;
    this.y = (y === undefined ? from : Number.parseFloat(y) || 0) + (/em\s*$/i.test(dy ?? '') ? shift * fontSize : shift);
    if (!this.wrote) this.fontSize = fontSize;
    if (x === undefined) return false;
    const newX = Number.parseFloat(x) || 0;
    const moved = Math.abs(this.y - from);
    const newLine = this.wrote && moved > 0 && (newX <= this.lineX || moved >= this.fontSize * 0.7);
    if (newLine || !this.wrote) this.lineX = newX;
    return newLine;
  }
}

export interface SafeSvgExtractResult {
  readonly title?: string;
  readonly markdown: string;
  readonly truncated: boolean;
  readonly truncatedReason?: string;
  readonly strippedActiveConstructs: readonly string[];
}

function escapeMarkdownPlainText(text: string): string {
  // Neutralize HTML tags and script-like tokens so extracted text can never
  // re-introduce raw SVG/HTML markup into Markdown.
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function parseSvgRoot(
  bytes: Buffer,
  limits: ConversionBudgetLimits,
): XmlElement {
  currentConversionBudget()?.check();

  if (bytes.byteLength > limits.maxSvgBytes) {
    const err = new DocumentConversionError(
      'document_limit_exceeded',
      `SVG size (${bytes.byteLength} bytes) exceeds the ${limits.maxSvgBytes}-byte limit.`,
      'Shrink or simplify the SVG diagram so it stays under 5 MiB.',
      'svg_size_limit',
    );
    const budget = currentConversionBudget();
    if (budget) budget.trip(err);
    throw err;
  }

  const root = parseXmlSafe(bytes, limits, {
    maxNodes: limits.maxSvgNodes,
    maxDepth: limits.maxSvgDepth,
    maxAttributes: limits.maxXmlAttributes,
    maxTextBytes: limits.maxSvgBytes,
    unsafeConstructCode: 'svg_active_content',
  });

  if (root.localName.toLowerCase() !== 'svg') {
    throw new DocumentConversionError(
      'document_unreadable',
      `Expected root <svg> element but found <${root.tag}>.`,
      'Verify the file is a valid SVG diagram and retry.',
      'svg_missing_root',
    );
  }

  return root;
}

/**
 * Checks whether a UTF-8 buffer starts with an XML/SVG root element (for
 * content-sniffing extensionless SVG inputs after binary magic checks pass).
 */
export function looksLikeSvgXml(bytes: Buffer): boolean {
  if (bytes.byteLength === 0 || bytes.includes(0x00)) return false;
  const head = bytes.subarray(0, Math.min(bytes.byteLength, 2048)).toString('utf8').replace(/^\uFEFF/, '');
  // Strip optional <?xml ...?> prolog and <!-- ... --> comments cleanly.
  let s = head.trimStart();
  if (/^<\?xml\b/i.test(s)) {
    const idx = s.indexOf('?>');
    if (idx === -1) return false;
    s = s.slice(idx + 2).trimStart();
  }
  while (s.startsWith('<!--')) {
    const idx = s.indexOf('-->');
    if (idx === -1) return false;
    s = s.slice(idx + 3).trimStart();
  }
  return /^<(?:[a-zA-Z_][\w.-]*:)?svg(?=\s|>|\/)/i.test(s);
}

/**
 * Choice D1 safe SVG text extractor for document conversion:
 *  - Strict XML validation (UTF-8 only, rejects DOCTYPE/ENTITY/PIs, bounded nodes/depth/bytes)
 *  - Strips <script>, <svg:script>, <style>, <animate*>, <set>, event handlers,
 *    and dangerous/external attribute URIs
 *  - Extracts plain text ONLY from <title>, <desc>, <text>, <tspan>, <textPath>,
 *    and plain-text nodes inside <foreignObject> (draw.io & Mermaid labels)
 *  - Escapes output cleanly so zero raw SVG/HTML/script markup ever enters Markdown
 */
export function extractSafeSvgText(
  bytes: Buffer,
  limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
): SafeSvgExtractResult {
  const root = parseSvgRoot(bytes, limits);
  const writer = new BoundedMarkdownWriter({ maxBytes: limits.maxOutputBytes, onOverflow: 'truncate' });
  const stripped = new Set<string>();

  let docTitle: string | undefined;
  const descriptions: string[] = [];
  const labels: string[] = [];

  const auditAttrs = (el: XmlElement): void => {
    for (const [k, v] of Object.entries(el.attrs)) {
      const local = (k.includes(':') ? k.slice(k.indexOf(':') + 1) : k).toLowerCase();
      if (local.startsWith('on')) {
        stripped.add(`attr:${local}`);
      } else if ((local === 'href' || local === 'src' || local === 'action' || local === 'formaction') && DANGEROUS_URI_RE.test(v)) {
        stripped.add('uri:dangerous');
      } else if ((local === 'href' || local === 'src') && EXTERNAL_URI_RE.test(v)) {
        stripped.add('uri:external');
      } else if (local === 'style' && CSS_URL_RE.test(v)) {
        stripped.add('css:url');
      }
    }
  };

  let pen = new TextPen(16);

  const collectSafeSubtreeText = (el: XmlElement, inForeignObject: boolean): string => {
    const local = el.localName.toLowerCase();
    if (STRIPPED_SUBTREE_ELEMENTS.has(local)) {
      stripped.add(`element:${local}`);
      return '';
    }
    auditAttrs(el);
    const parts: string[] = [];
    for (const child of el.children) {
      if (typeof child === 'string') {
        parts.push(child);
        if (child.trim()) pen.wrote = true;
      } else {
        const childLocal = child.localName.toLowerCase();
        if (STRIPPED_SUBTREE_ELEMENTS.has(childLocal)) {
          stripped.add(`element:${childLocal}`);
          continue;
        }
        if (inForeignObject && LABEL_LINE_ELEMENTS.has(childLocal)) {
          parts.push(`\n${collectSafeSubtreeText(child, true).trim()}\n`);
        } else if (inForeignObject ? childLocal === 'td' || childLocal === 'th' : childLocal === 'title' || childLocal === 'desc') {
          parts.push(` ${collectSafeSubtreeText(child, inForeignObject)} `);
        } else {
          if (!inForeignObject && childLocal === 'tspan' && pen.move(child)) parts.push(LINE_BREAK);
          parts.push(collectSafeSubtreeText(child, inForeignObject));
        }
      }
    }
    return parts.join('');
  };

  const walk = (el: XmlElement, inheritedFontSize: number): void => {
    if (writer.truncated) return;
    const local = el.localName.toLowerCase();
    if (STRIPPED_SUBTREE_ELEMENTS.has(local)) {
      stripped.add(`element:${local}`);
      return;
    }
    auditAttrs(el);

    if (local === 'title') {
      const t = collectSafeSubtreeText(el, false).replace(/\s+/g, ' ').trim();
      if (t) {
        if (!docTitle) docTitle = t;
        else labels.push(t);
      }
      return;
    }

    if (local === 'desc') {
      const d = collectSafeSubtreeText(el, false).replace(/\s+/g, ' ').trim();
      if (d) descriptions.push(d);
      return;
    }

    if (local === 'text') {
      pen = new TextPen(inheritedFontSize);
      pen.move(el);
      const t = collectSafeSubtreeText(el, false)
        .replace(/\v+/g, LINE_BREAK)
        .replace(CJK_LINE_BREAK_RE, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (t) labels.push(t);
      return;
    }

    if (local === 'foreignobject') {
      const raw = collectSafeSubtreeText(el, true);
      for (const line of raw.split(/\r?\n/)) {
        const clean = line.replace(/\s+/g, ' ').trim();
        if (clean) labels.push(clean);
      }
      return;
    }

    const fontSize = fontSizeOf(el, inheritedFontSize);
    for (const child of el.children) {
      if (isXmlElement(child)) walk(child, fontSize);
    }
  };

  walk(root, 16);

  if (docTitle) {
    writer.appendLine(`# ${escapeMarkdownPlainText(docTitle)}`);
    writer.appendLine();
  }
  for (const desc of descriptions) {
    if (!writer.appendLine(escapeMarkdownPlainText(desc))) break;
    if (!writer.appendLine()) break;
  }
  if (labels.length > 0) {
    if (docTitle || descriptions.length > 0) {
      writer.appendLine('## Diagram Labels');
      writer.appendLine();
    }
    for (const label of labels) {
      if (!writer.appendLine(`- ${escapeMarkdownPlainText(label)}`)) break;
    }
  } else if (!docTitle && descriptions.length === 0) {
    writer.appendLine('*(SVG diagram with no extractable text labels.)*');
  }

  const finished = writer.finish();
  return {
    ...(docTitle ? { title: docTitle } : {}),
    markdown: finished.markdown,
    truncated: finished.truncated,
    ...(finished.truncatedReason ? { truncatedReason: finished.truncatedReason } : {}),
    strippedActiveConstructs: [...stripped].sort(),
  };
}

/**
 * Strict passive-SVG element/attribute allowlist guard (throws svg_active_content
 * on scripts, namespace-prefixed *:script, on* handlers, <animate>/<set>,
 * <foreignObject>, <style>/CSS url(), nonlocal href/xlink:href, or javascript: URIs).
 */
export function assertPassiveSvg(
  bytes: Buffer,
  limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
): void {
  const root = parseSvgRoot(bytes, limits);

  const stack: XmlElement[] = [root];
  while (stack.length > 0) {
    const el = stack.pop()!;
    const local = el.localName.toLowerCase();
    if (!PASSIVE_SVG_ELEMENTS.has(local)) {
      throw new DocumentConversionError(
        'svg_active_content',
        `SVG contains disallowed element "<${el.tag}>".`,
        'Remove active, script, style, animation, or foreignObject elements from the SVG and retry.',
        `svg_disallowed_element:${local}`,
      );
    }

    for (const [k, v] of Object.entries(el.attrs)) {
      const attrLocal = (k.includes(':') ? k.slice(k.indexOf(':') + 1) : k).toLowerCase();
      if (attrLocal.startsWith('on')) {
        throw new DocumentConversionError(
          'svg_active_content',
          `SVG contains forbidden event-handler attribute "${k}".`,
          'Remove inline event handler attributes (on*) from the SVG and retry.',
          `svg_event_handler:${attrLocal}`,
        );
      }
      if (attrLocal === 'style' && CSS_URL_RE.test(v)) {
        throw new DocumentConversionError(
          'svg_active_content',
          'SVG style attribute contains a forbidden CSS url() reference.',
          'Remove url() references from SVG style attributes and retry.',
          'svg_style_url',
        );
      }
      if (attrLocal === 'href' || attrLocal === 'src') {
        const trimmed = v.trim();
        if (DANGEROUS_URI_RE.test(trimmed)) {
          throw new DocumentConversionError(
            'svg_active_content',
            `SVG attribute "${k}" uses a forbidden URI scheme.`,
            'Remove javascript:, data:, vbscript:, or file: URIs from the SVG and retry.',
            'svg_dangerous_uri',
          );
        }
        if (trimmed.length > 0 && !trimmed.startsWith('#')) {
          throw new DocumentConversionError(
            'svg_active_content',
            `SVG attribute "${k}" references an external or non-fragment target.`,
            'Use only local "#id" fragment references inside passive SVGs.',
            'svg_external_ref',
          );
        }
      }
    }

    for (const child of el.children) {
      if (isXmlElement(child)) stack.push(child);
    }
  }
}
