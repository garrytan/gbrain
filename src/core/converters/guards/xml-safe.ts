import { currentConversionBudget } from '../budget.ts';
import {
  DEFAULT_CONVERSION_LIMITS,
  DocumentConversionError,
  type ConversionBudgetLimits,
  type DocumentErrorCode,
} from '../types.ts';

const UTF8_FATAL = new TextDecoder('utf-8', { fatal: true });

export interface XmlElement {
  readonly tag: string;
  readonly localName: string;
  readonly prefix: string;
  readonly attrs: Readonly<Record<string, string>>;
  readonly children: ReadonlyArray<XmlElement | string>;
}

export interface SafeXmlStopAfterChild {
  readonly parentLocalName: string;
  readonly childLocalName: string;
  readonly maxChildren: number;
  readonly truncateOnNodeLimit?: boolean;
  readonly onTruncate?: (reason: 'max_children' | 'xml_node_limit') => void;
}

export interface SafeXmlOptions {
  readonly maxNodes?: number;
  readonly maxDepth?: number;
  readonly maxAttributes?: number;
  readonly maxTextBytes?: number;
  /** Error code raised when DOCTYPE/ENTITY/PI attacks are encountered (e.g. 'svg_active_content' for SVG). */
  readonly unsafeConstructCode?: DocumentErrorCode;
  /** Optional early-stop after parsing maxChildren matching direct children of parentLocalName (e.g. XLSX sheetData rows). */
  readonly stopAfterChild?: SafeXmlStopAfterChild;
}

function failXml(
  code: DocumentErrorCode,
  message: string,
  suggestion: string,
  reason: string,
): never {
  const err = new DocumentConversionError(code, message, suggestion, reason);
  const budget = currentConversionBudget();
  if (budget) budget.trip(err);
  throw err;
}

/**
 * Validates raw XML bytes strictly as UTF-8 (optional UTF-8 BOM), rejecting
 * UTF-16/UTF-32 BOMs, BOM-less UTF-16 NUL smuggling, invalid UTF-8 sequences,
 * and XML declarations naming non-UTF-8/ASCII encodings.
 */
export function decodeStrictUtf8Xml(
  raw: Buffer,
  unsafeCode: DocumentErrorCode = 'document_unreadable',
): string {
  // Reject UTF-32 and UTF-16 BOMs explicitly before UTF-8 decode.
  if (
    (raw.length >= 4 &&
      ((raw[0] === 0x00 && raw[1] === 0x00 && raw[2] === 0xfe && raw[3] === 0xff) ||
        (raw[0] === 0xff && raw[1] === 0xfe && raw[2] === 0x00 && raw[3] === 0x00))) ||
    (raw.length >= 2 &&
      ((raw[0] === 0xff && raw[1] === 0xfe) || (raw[0] === 0xfe && raw[1] === 0xff)))
  ) {
    failXml(
      'document_unreadable',
      'XML payload uses UTF-16 or UTF-32 encoding; only strict UTF-8 XML is accepted.',
      'Re-save the document or diagram with UTF-8 encoding and retry.',
      'xml_unsupported_encoding',
    );
  }

  // Detect BOM-less UTF-16 / NUL byte smuggling anywhere in the buffer.
  if (raw.includes(0x00)) {
    failXml(
      'document_unreadable',
      'XML payload contains NUL bytes (possible UTF-16 smuggling or binary corruption).',
      'Re-save the document or diagram as valid UTF-8 XML without NUL bytes.',
      'xml_nul_byte',
    );
  }

  const slice =
    raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf
      ? raw.subarray(3)
      : raw;

  let text: string;
  try {
    text = UTF8_FATAL.decode(slice);
  } catch {
    failXml(
      'document_unreadable',
      'XML payload is not valid UTF-8.',
      'Re-save the document or diagram with valid UTF-8 encoding and retry.',
      'xml_invalid_utf8',
    );
  }

  // Validate optional leading <?xml ... ?> encoding attribute.
  const declMatch = /^<\?xml\s+([^?]*)\?>/i.exec(text);
  if (declMatch) {
    const encMatch = /\bencoding\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(declMatch[1]!);
    const declared = (encMatch?.[1] ?? encMatch?.[2] ?? '').trim().toLowerCase();
    if (declared && declared !== 'utf-8' && declared !== 'utf8' && declared !== 'us-ascii' && declared !== 'ascii') {
      failXml(
        unsafeCode === 'svg_active_content' ? 'document_unreadable' : 'document_unreadable',
        `XML declaration specifies unsupported encoding "${declared}"; only UTF-8/ASCII is accepted.`,
        'Re-save the file with UTF-8 encoding and retry.',
        'xml_unsupported_encoding',
      );
    }
  }

  return text;
}

function isValidXmlCodePoint(cp: number): boolean {
  return (
    cp === 0x09 ||
    cp === 0x0a ||
    cp === 0x0d ||
    (cp >= 0x20 && cp <= 0xd7ff) ||
    (cp >= 0xe000 && cp <= 0xfffd) ||
    (cp >= 0x10000 && cp <= 0x10ffff)
  );
}

/**
 * Decodes ONLY the 5 standard XML predefined entities plus bounded valid
 * numeric character references. Rejects any unknown/custom entity (e.g. &lol9;).
 */
export function decodeXmlEntities(
  raw: string,
  unsafeCode: DocumentErrorCode = 'document_unreadable',
): string {
  if (!raw.includes('&')) return raw;
  let out = '';
  let i = 0;
  while (i < raw.length) {
    const amp = raw.indexOf('&', i);
    if (amp === -1) {
      out += raw.slice(i);
      break;
    }
    out += raw.slice(i, amp);
    const semi = raw.indexOf(';', amp + 1);
    if (semi === -1 || semi - amp > 32) {
      failXml(
        'document_unreadable',
        'XML contains an unterminated or oversized entity reference.',
        'Fix or re-export the XML file with valid entity escapes.',
        'xml_invalid_entity',
      );
    }
    const entity = raw.slice(amp + 1, semi);
    if (entity === 'lt') out += '<';
    else if (entity === 'gt') out += '>';
    else if (entity === 'amp') out += '&';
    else if (entity === 'quot') out += '"';
    else if (entity === 'apos') out += "'";
    else if (entity.startsWith('#x') || entity.startsWith('#X')) {
      const hex = entity.slice(2);
      if (!/^[0-9a-fA-F]{1,6}$/.test(hex)) {
        failXml(
          'document_unreadable',
          `Invalid hexadecimal XML character reference "&#${entity.slice(1)};".`,
          'Re-export the file with valid XML character references.',
          'xml_invalid_char_ref',
        );
      }
      const cp = Number.parseInt(hex, 16);
      if (!isValidXmlCodePoint(cp)) {
        failXml(
          'document_unreadable',
          `Disallowed XML character code point U+${cp.toString(16).toUpperCase()}.`,
          'Remove NUL or surrogate character references from the XML and retry.',
          'xml_invalid_char_ref',
        );
      }
      out += String.fromCodePoint(cp);
    } else if (entity.startsWith('#')) {
      const dec = entity.slice(1);
      if (!/^[0-9]{1,7}$/.test(dec)) {
        failXml(
          'document_unreadable',
          `Invalid decimal XML character reference "&${entity};".`,
          'Re-export the file with valid XML character references.',
          'xml_invalid_char_ref',
        );
      }
      const cp = Number.parseInt(dec, 10);
      if (!isValidXmlCodePoint(cp)) {
        failXml(
          'document_unreadable',
          `Disallowed XML character code point U+${cp.toString(16).toUpperCase()}.`,
          'Remove NUL or surrogate character references from the XML and retry.',
          'xml_invalid_char_ref',
        );
      }
      out += String.fromCodePoint(cp);
    } else {
      failXml(
        unsafeCode,
        `Undeclared or custom XML entity "&${entity};" is forbidden (XXE/billion-laughs protection).`,
        'Replace custom XML entities with standard UTF-8 text and remove any DTD declarations.',
        'xml_custom_entity_forbidden',
      );
    }
    i = semi + 1;
  }
  return out;
}

function splitTagName(raw: string): { prefix: string; localName: string } {
  const colon = raw.indexOf(':');
  if (colon === -1) return { prefix: '', localName: raw };
  return { prefix: raw.slice(0, colon), localName: raw.slice(colon + 1) };
}

function isNameStart(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    (c >= 65 && c <= 90) ||
    (c >= 97 && c <= 122) ||
    c === 95 ||
    c === 58 ||
    c >= 0xc0
  );
}

function isNameChar(ch: string): boolean {
  const c = ch.charCodeAt(0);
  return (
    isNameStart(ch) ||
    (c >= 48 && c <= 57) ||
    c === 45 ||
    c === 46
  );
}

function isWs(ch: string): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

/**
 * Stage 2 XXE-proof, iterative (non-recursive), bounded 0-dep XML parser.
 * Rejects DOCTYPE, ENTITY, non-<?xml processing instructions, UTF-16 smuggling,
 * excessive nesting depth, excessive node/attribute counts, and text bombs.
 */
function parseXmlTagAttributes(
  text: string,
  startPos: number,
  tagName: string,
  maxAttributes: number,
  unsafeCode: DocumentErrorCode,
  chargeText: (str: string) => void,
): { attrs: Record<string, string>; selfClosing: boolean; nextPos: number } {
  const len = text.length;
  let pos = startPos;
  const attrs: Record<string, string> = Object.create(null);
  let attrCount = 0;
  let selfClosing = false;

  while (pos < len) {
    const hadWs = pos < len && isWs(text[pos]!);
    while (pos < len && isWs(text[pos]!)) pos++;
    if (pos >= len) {
      failXml('document_unreadable', `Unterminated XML tag "<${tagName}".`, 'Re-export the file cleanly.', 'xml_truncated');
    }
    if (text[pos] === '>') {
      pos++;
      break;
    }
    if (text[pos] === '/' && text[pos + 1] === '>') {
      selfClosing = true;
      pos += 2;
      break;
    }
    if (!hadWs && attrCount > 0) {
      failXml('document_unreadable', `Missing whitespace between attributes in "<${tagName}>".`, 'Re-export the file cleanly.', 'xml_bad_attr');
    }

    const attrStart = pos;
    if (!isNameStart(text[pos]!)) {
      failXml('document_unreadable', `Invalid XML attribute name in "<${tagName}>".`, 'Re-export the file cleanly.', 'xml_bad_attr');
    }
    while (pos < len && isNameChar(text[pos]!)) pos++;
    const attrName = text.slice(attrStart, pos);

    attrCount++;
    if (attrCount > maxAttributes) {
      failXml(
        'document_limit_exceeded',
        `XML element "<${tagName}>" has more than ${maxAttributes} attributes.`,
        'Simplify the source document so no XML element exceeds 128 attributes.',
        'xml_max_attributes_limit',
      );
    }

    while (pos < len && isWs(text[pos]!)) pos++;
    if (pos >= len || text[pos] !== '=') {
      failXml('document_unreadable', `Expected "=" after attribute "${attrName}" in "<${tagName}>".`, 'Re-export the file cleanly.', 'xml_bad_attr');
    }
    pos++;
    while (pos < len && isWs(text[pos]!)) pos++;
    const quote = text[pos];
    if (quote !== '"' && quote !== "'") {
      failXml('document_unreadable', `Unquoted attribute value for "${attrName}" in "<${tagName}>".`, 'Re-export the file cleanly.', 'xml_bad_attr');
    }
    pos++;
    const valStart = pos;
    const closeQuote = text.indexOf(quote, pos);
    if (closeQuote === -1) {
      failXml('document_unreadable', `Unterminated attribute "${attrName}" in "<${tagName}>".`, 'Re-export the file cleanly.', 'xml_truncated');
    }
    const rawVal = text.slice(valStart, closeQuote);
    if (rawVal.includes('<')) {
      failXml('document_unreadable', `Unescaped "<" inside attribute "${attrName}".`, 'Re-export the file cleanly.', 'xml_bad_attr');
    }
    const decodedVal = decodeXmlEntities(rawVal, unsafeCode);
    chargeText(decodedVal);
    if (Object.prototype.hasOwnProperty.call(attrs, attrName)) {
      failXml('document_unreadable', `Duplicate attribute "${attrName}" on "<${tagName}>".`, 'Re-export the file cleanly.', 'xml_duplicate_attr');
    }
    attrs[attrName] = decodedVal;
    pos = closeQuote + 1;
  }

  return { attrs, selfClosing, nextPos: pos };
}

interface MutableXmlElement {
  tag: string;
  prefix: string;
  localName: string;
  attrs: Record<string, string>;
  children: Array<XmlElement | string>;
}

function collapseOpenStackToRoot(stack: MutableXmlElement[]): XmlElement | null {
  while (stack.length > 1) {
    const popped = stack.pop()!;
    stack[stack.length - 1]!.children.push(popped);
  }
  return stack.length === 1 ? stack.pop()! : null;
}

function tryTruncateAtNodeLimit(
  stopRule: SafeXmlStopAfterChild | undefined,
  stack: MutableXmlElement[],
  localNodes: number,
  maxNodes: number,
  budget: ReturnType<typeof currentConversionBudget>,
): XmlElement | null | undefined {
  if (
    !stopRule?.truncateOnNodeLimit ||
    !(localNodes + 1 > maxNodes || (budget !== undefined && budget.remainingXmlNodes(maxNodes) <= 0))
  ) {
    return undefined;
  }
  const parentIdx = stack.findIndex((el) => el.localName === stopRule.parentLocalName);
  if (parentIdx === -1 || !stack[parentIdx]!.children.some((c) => isXmlElement(c) && c.localName === stopRule.childLocalName)) {
    return undefined;
  }
  stack.length = parentIdx + 1;
  stopRule.onTruncate?.('xml_node_limit');
  return collapseOpenStackToRoot(stack);
}

export function parseXmlSafe(
  raw: Buffer,
  limits: ConversionBudgetLimits = DEFAULT_CONVERSION_LIMITS,
  opts: SafeXmlOptions = {},
): XmlElement {
  const budget = currentConversionBudget();
  budget?.check();

  const unsafeCode: DocumentErrorCode = opts.unsafeConstructCode ?? 'document_unreadable';
  const maxNodes = opts.maxNodes ?? limits.maxXmlNodes;
  const maxDepth = opts.maxDepth ?? limits.maxXmlDepth;
  const maxAttributes = opts.maxAttributes ?? limits.maxXmlAttributes;
  const maxTextBytes = opts.maxTextBytes ?? limits.maxXmlTextBytes;

  const text = decodeStrictUtf8Xml(raw, unsafeCode);
  const len = text.length;
  let pos = 0;

  const stopRule = opts.stopAfterChild;
  if (stopRule && /<!(?:DOCTYPE|ENTITY)\b/i.test(text)) {
    failXml(
      unsafeCode,
      'XML DOCTYPE/ENTITY declarations are forbidden.',
      'Remove DTD/DOCTYPE/ENTITY declarations from the XML file and retry.',
      'xml_doctype_forbidden',
    );
  }

  let localNodes = 0;
  let localTextBytes = 0;
  let matchedStopChildren = 0;
  let stoppedEarly = false;
  let root: XmlElement | null = null;
  const stack: MutableXmlElement[] = [];

  const chargeNode = (): void => {
    localNodes++;
    if (localNodes > maxNodes) {
      failXml(
        'document_limit_exceeded',
        `XML element count (${localNodes}) exceeded the ${maxNodes}-node limit.`,
        'Simplify or split the source document so its XML stays within the node budget.',
        'xml_node_limit',
      );
    }
    budget?.chargeXmlNodes(1, maxNodes);
  };

  const chargeText = (str: string): void => {
    if (str.length === 0) return;
    const bytes = Buffer.byteLength(str, 'utf8');
    localTextBytes += bytes;
    if (localTextBytes > maxTextBytes) {
      failXml(
        'document_limit_exceeded',
        `XML text/attribute payload (${localTextBytes} bytes) exceeded the ${maxTextBytes}-byte cap.`,
        'Split the document into smaller files before capturing or importing.',
        'xml_text_bytes_limit',
      );
    }
    budget?.chargeXmlTextBytes(bytes, maxTextBytes);
  };

  // Optional single leading <?xml ... ?> declaration at exact byte 0.
  if (text.startsWith('<?xml') && (len === 5 || isWs(text[5]!))) {
    const closePi = text.indexOf('?>', 5);
    if (closePi === -1) {
      failXml(
        'document_unreadable',
        'Unterminated XML declaration.',
        'Fix or re-export the XML file.',
        'xml_unterminated_prolog',
      );
    }
    pos = closePi + 2;
  }

  while (pos < len) {
    const lt = text.indexOf('<', pos);
    if (lt === -1) {
      const trailing = text.slice(pos);
      if (stack.length === 0) {
        if (trailing.trim().length > 0) {
          failXml(
            'document_unreadable',
            'Unexpected character data outside the root XML element.',
            'Verify the file is valid XML and re-export it.',
            'xml_trailing_text',
          );
        }
      } else {
        const decoded = decodeXmlEntities(trailing, unsafeCode);
        chargeText(decoded);
        stack[stack.length - 1]!.children.push(decoded);
      }
      break;
    }

    if (lt > pos) {
      const chunk = text.slice(pos, lt);
      if (stack.length === 0) {
        if (chunk.trim().length > 0) {
          failXml(
            'document_unreadable',
            'Unexpected character data before or after the root XML element.',
            'Verify the file is valid XML and re-export it.',
            'xml_outside_root_text',
          );
        }
      } else {
        const decoded = decodeXmlEntities(chunk, unsafeCode);
        chargeText(decoded);
        stack[stack.length - 1]!.children.push(decoded);
      }
    }

    pos = lt;
    if (pos + 1 >= len) {
      failXml('document_unreadable', 'Truncated XML tag at end of input.', 'Re-export the file cleanly.', 'xml_truncated');
    }

    const next = text[pos + 1]!;

    // Comment <!-- ... -->
    if (text.startsWith('<!--', pos)) {
      const close = text.indexOf('-->', pos + 4);
      if (close === -1) {
        failXml('document_unreadable', 'Unterminated XML comment.', 'Re-export the file cleanly.', 'xml_unterminated_comment');
      }
      pos = close + 3;
      continue;
    }

    // CDATA <![CDATA[ ... ]]>
    if (text.startsWith('<![CDATA[', pos)) {
      if (stack.length === 0) {
        failXml('document_unreadable', 'CDATA section outside root element.', 'Re-export the file cleanly.', 'xml_cdata_outside_root');
      }
      const close = text.indexOf(']]>', pos + 9);
      if (close === -1) {
        failXml('document_unreadable', 'Unterminated XML CDATA section.', 'Re-export the file cleanly.', 'xml_unterminated_cdata');
      }
      const cdata = text.slice(pos + 9, close);
      chargeText(cdata);
      stack[stack.length - 1]!.children.push(cdata);
      pos = close + 3;
      continue;
    }

    // Reject DOCTYPE / ENTITY / ELEMENT / ATTLIST / NOTATION immediately!
    if (next === '!') {
      const head = text.slice(pos, Math.min(len, pos + 24)).toUpperCase();
      if (head.startsWith('<!DOCTYPE') || head.startsWith('<!ENTITY') || head.startsWith('<!ELEMENT') || head.startsWith('<!ATTLIST') || head.startsWith('<!NOTATION')) {
        failXml(
          unsafeCode,
          'XML DOCTYPE/ENTITY declarations are forbidden to prevent XXE and entity expansion attacks.',
          'Remove all DOCTYPE and ENTITY declarations from the file and retry.',
          'xml_dtd_forbidden',
        );
      }
      failXml(
        unsafeCode,
        'Unsupported XML declaration construct.',
        'Remove custom XML declarations and retry.',
        'xml_declaration_forbidden',
      );
    }

    // Reject all other processing instructions (e.g. <?xml-stylesheet ...?>)
    if (next === '?') {
      failXml(
        unsafeCode,
        'XML processing instructions outside the initial <?xml?> declaration are forbidden.',
        'Remove processing instructions (such as <?xml-stylesheet?>) from the file and retry.',
        'xml_pi_forbidden',
      );
    }

    // Closing tag </tag>
    if (next === '/') {
      pos += 2;
      const nameStart = pos;
      if (pos >= len || !isNameStart(text[pos]!)) {
        failXml('document_unreadable', 'Invalid XML closing tag name.', 'Re-export the file cleanly.', 'xml_bad_close_tag');
      }
      while (pos < len && isNameChar(text[pos]!)) pos++;
      const closeName = text.slice(nameStart, pos);
      while (pos < len && isWs(text[pos]!)) pos++;
      if (pos >= len || text[pos] !== '>') {
        failXml('document_unreadable', `Malformed closing tag "</${closeName}".`, 'Re-export the file cleanly.', 'xml_bad_close_tag');
      }
      pos++;
      const top = stack.pop();
      if (!top || top.tag !== closeName) {
        failXml(
          'document_unreadable',
          `Mismatched XML closing tag "</${closeName}>" (expected "${top ? '</' + top.tag + '>' : 'none'}").`,
          'Re-export the file cleanly from its native application.',
          'xml_mismatched_tag',
        );
      }
      const finalized: XmlElement = top;
      if (stack.length === 0) {
        if (root !== null) {
          failXml('document_unreadable', 'XML document has multiple root elements.', 'Ensure the XML file has a single root element.', 'xml_multiple_roots');
        }
        root = finalized;
      } else {
        stack[stack.length - 1]!.children.push(finalized);
      }
      continue;
    }

    // Opening or self-closing tag <tag attr="val" ...>
    pos += 1;
    const nameStart = pos;
    if (pos >= len || !isNameStart(text[pos]!)) {
      failXml('document_unreadable', 'Invalid XML opening tag name.', 'Re-export the file cleanly.', 'xml_bad_open_tag');
    }
    while (pos < len && isNameChar(text[pos]!)) pos++;
    const tagName = text.slice(nameStart, pos);
    const { prefix, localName } = splitTagName(tagName);

    if (stack.length === 0 && root !== null) {
      failXml('document_unreadable', 'XML document has multiple root elements.', 'Ensure the XML file has a single root element.', 'xml_multiple_roots');
    }

    if (
      stopRule &&
      stack.length > 0 &&
      stack[stack.length - 1]!.localName === stopRule.parentLocalName &&
      localName === stopRule.childLocalName
    ) {
      if (matchedStopChildren >= stopRule.maxChildren) {
        stopRule.onTruncate?.('max_children');
        root = collapseOpenStackToRoot(stack);
        stoppedEarly = true;
        break;
      }
      matchedStopChildren++;
    }

    const truncatedRoot = tryTruncateAtNodeLimit(stopRule, stack, localNodes, maxNodes, budget);
    if (truncatedRoot !== undefined) {
      root = truncatedRoot;
      stoppedEarly = true;
      break;
    }

    chargeNode();

    const parsedAttrs = parseXmlTagAttributes(text, pos, tagName, maxAttributes, unsafeCode, chargeText);
    const { attrs, selfClosing } = parsedAttrs;
    pos = parsedAttrs.nextPos;

    const elem = { tag: tagName, prefix, localName, attrs, children: [] as Array<XmlElement | string> };

    if (selfClosing) {
      if (stack.length === 0) {
        root = elem;
      } else {
        stack[stack.length - 1]!.children.push(elem);
      }
    } else {
      if (stack.length + 1 > maxDepth) {
        failXml(
          'document_limit_exceeded',
          `XML nesting depth exceeded the ${maxDepth}-level limit.`,
          'Simplify the document structure so XML nesting stays within 64 levels.',
          'xml_depth_limit',
        );
      }
      stack.push(elem);
    }
  }

  if (!stoppedEarly && stack.length > 0) {
    failXml(
      'document_unreadable',
      `Unclosed XML element "<${stack[stack.length - 1]!.tag}>".`,
      'Verify the XML file is complete and re-export it.',
      'xml_unclosed_tag',
    );
  }
  if (!root) {
    failXml(
      'document_unreadable',
      'XML document contains no root element.',
      'Verify the file is non-empty valid XML and retry.',
      'xml_empty',
    );
  }
  return root;
}

export function isXmlElement(node: XmlElement | string): node is XmlElement {
  return typeof node !== 'string';
}

export function findChild(el: XmlElement, localName: string): XmlElement | undefined {
  for (const child of el.children) {
    if (isXmlElement(child) && child.localName === localName) return child;
  }
  return undefined;
}

export function findChildren(el: XmlElement, localName: string): XmlElement[] {
  const out: XmlElement[] = [];
  for (const child of el.children) {
    if (isXmlElement(child) && child.localName === localName) out.push(child);
  }
  return out;
}

export function getAttr(el: XmlElement, nameOrLocal: string): string | undefined {
  if (Object.prototype.hasOwnProperty.call(el.attrs, nameOrLocal)) {
    return el.attrs[nameOrLocal];
  }
  for (const [k, v] of Object.entries(el.attrs)) {
    const colon = k.indexOf(':');
    if (colon !== -1 && k.slice(colon + 1) === nameOrLocal) return v;
  }
  return undefined;
}

export function collectElementText(el: XmlElement): string {
  const parts: string[] = [];
  const stack: Array<XmlElement | string> = [el];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    if (typeof curr === 'string') {
      parts.push(curr);
    } else {
      for (let i = curr.children.length - 1; i >= 0; i--) {
        stack.push(curr.children[i]!);
      }
    }
  }
  return parts.join('');
}
