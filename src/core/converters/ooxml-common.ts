import { currentConversionBudget, runWithIsolatedBudget } from './budget.ts';
import type { SafeZipReader } from './guards/zip-guard.ts';
import {
  collectElementText,
  findChild,
  findChildren,
  getAttr,
  parseXmlSafe,
  type SafeXmlStopAfterChild,
  type XmlElement,
} from './guards/xml-safe.ts';
import {
  DocumentConversionError,
  type ConversionBudgetLimits,
  type DocumentConverterResult,
} from './types.ts';

export interface OoxmlRelationship {
  readonly id: string;
  readonly type: string;
  readonly target: string;
  readonly external: boolean;
}

const SAFE_EXTERNAL_LINK_RE = /^(?:https?:\/\/|mailto:)/i;

/**
 * Validates and normalizes an internal OOXML relationship target relative to
 * `baseDir` (e.g. 'word', 'xl', 'ppt'). Rejects external targets, backslashes,
 * NUL bytes, and any path climbing outside the archive root.
 */
export function resolveOoxmlInternalTarget(baseDir: string, rawTarget: string): string | null {
  const target = rawTarget.trim();
  if (!target || target.includes('\\') || target.includes('\0')) return null;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(target)) return null;

  const baseParts = target.startsWith('/')
    ? []
    : baseDir
        .split('/')
        .filter((s) => s.length > 0);
  const relParts = target.replace(/^\/+/, '').split('/');
  const resolved = [...baseParts];
  for (const part of relParts) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (resolved.length === 0) return null;
      resolved.pop();
    } else {
      resolved.push(part);
    }
  }
  return resolved.length > 0 ? resolved.join('/') : null;
}

/**
 * Returns a Markdown-safe external hyperlink URL ONLY for http://, https://,
 * or mailto: schemes. Rejects javascript:, file:, data:, etc.
 */
export function sanitizeExternalHyperlink(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!SAFE_EXTERNAL_LINK_RE.test(trimmed)) return null;
  // Strip control characters and whitespace that could break Markdown links.
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  return trimmed.replace(/\)/g, '%29').replace(/\(/g, '%28');
}

/**
 * Parses an OOXML .rels file cleanly. External relationships are recorded as
 * metadata ONLY (for safe hyperlinks) and NEVER fetched over the network or
 * filesystem.
 */
export function parseOoxmlRelationships(
  zip: SafeZipReader,
  relsPath: string,
  limits: ConversionBudgetLimits,
): Map<string, OoxmlRelationship> {
  const out = new Map<string, OoxmlRelationship>();
  const raw = zip.readEntryIfPresent(relsPath);
  if (!raw) return out;
  const root = parseXmlSafe(raw, limits);
  for (const rel of findChildren(root, 'Relationship')) {
    const id = getAttr(rel, 'Id');
    const type = getAttr(rel, 'Type') ?? '';
    const target = getAttr(rel, 'Target') ?? '';
    const mode = (getAttr(rel, 'TargetMode') ?? '').toLowerCase();
    if (!id) continue;
    out.set(id, {
      id,
      type,
      target,
      external: mode === 'external',
    });
  }
  return out;
}

/** `xmlNodes` and `xmlTextBytes` are what reading the part cost, whether or not it could be read. */
export type OptionalPart = { readonly xmlNodes: number; readonly xmlTextBytes: number } & (
  | { readonly status: 'ok'; readonly root: XmlElement }
  | { readonly status: 'absent' | 'xml_budget' | 'unreadable_part' }
);

const DTD_RE = /<!(?:DOCTYPE|ENTITY|ELEMENT|ATTLIST|NOTATION)/i;

/** Upper bound on the XML elements in `raw`: every `<` that does not open a closing tag, comment or declaration. */
function countXmlElements(raw: Buffer): number {
  let count = 0;
  for (let at = raw.indexOf(0x3c); at !== -1; at = raw.indexOf(0x3c, at + 1)) {
    const next = raw[at + 1];
    if (next !== 0x2f && next !== 0x21 && next !== 0x3f) count++;
  }
  return count;
}

/**
 * Reads a part that only gives meaning to the content (styles, a diagram). It has the XML allowance in
 * `limits` to itself, so whatever is wrong with it, the content reads as it would without the part. The
 * caller must surface `xml_budget` and `unreadable_part` as truncation. A part with a DTD is not parsed.
 */
export function readOptionalPart(
  zip: SafeZipReader,
  path: string,
  limits: ConversionBudgetLimits,
  stopAfterChild?: SafeXmlStopAfterChild,
): OptionalPart {
  if (!zip.hasEntry(path)) return { status: 'absent', xmlNodes: 0, xmlTextBytes: 0 };
  return runWithIsolatedBudget(limits, (budget): OptionalPart => {
    const cost = () => ({ xmlNodes: budget.xmlNodes, xmlTextBytes: budget.xmlTextBytes });
    try {
      const raw = zip.readOptionalEntry(path);
      if (DTD_RE.test(raw.toString('latin1'))) return { status: 'unreadable_part', ...cost() };
      if (!stopAfterChild && countXmlElements(raw) > limits.maxXmlNodes) return { status: 'xml_budget', ...cost() };
      const root = parseXmlSafe(raw, limits, stopAfterChild ? { stopAfterChild } : {});
      return { status: 'ok', root, ...cost() };
    } catch (err) {
      if (!(err instanceof DocumentConversionError)) throw err;
      const overBudget = err.reason === 'xml_node_limit' || err.reason === 'xml_text_bytes_limit';
      return { status: overBudget ? 'xml_budget' : 'unreadable_part', ...cost() };
    }
  });
}

/** The XML allowance of a styles part: a quarter of the limits, beside what the content may use. */
export function stylesPartLimits(limits: ConversionBudgetLimits): ConversionBudgetLimits {
  return {
    ...limits,
    maxXmlNodes: Math.floor(limits.maxXmlNodes / 4),
    maxXmlTextBytes: Math.floor(limits.maxXmlTextBytes / 4),
  };
}

/**
 * Converts with the optional part, and without it when that costs content. The part can make the text
 * longer, which pushes content past the output limit, or shorter, which reads on into a later part that is
 * over a limit or damaged. Both attempts start from the same point of the budget.
 */
export function preferContentOverOptionalPart(
  optionalPart: string,
  render: (withOptionalPart: boolean) => DocumentConverterResult,
): DocumentConverterResult {
  const rewindBudget = currentConversionBudget()?.mark();
  let full: DocumentConverterResult | undefined;
  try {
    full = render(true);
    if (full.truncatedReason !== 'output_byte_limit') return full;
  } catch (err) {
    if (!(err instanceof DocumentConversionError)) throw err;
  }
  rewindBudget?.();
  try {
    const plain = render(false);
    if (plain.markdown === full?.markdown) return full;
    const cutBy = plain.truncatedReason === 'output_byte_limit' ? undefined : plain.truncatedReason;
    const reason = `output_byte_limit (${optionalPart})`;
    return { ...plain, truncated: true, truncatedReason: cutBy ? `${cutBy}; ${reason}` : reason };
  } catch (err) {
    // Reading on past the output limit can meet another limit; the text already converted still stands.
    if (!full || !(err instanceof DocumentConversionError)) throw err;
    rewindBudget?.();
    return full;
  }
}

/** The archive path of the part a main document names through a relationship type, or its usual path. */
export function resolvePartByType(
  rels: ReadonlyMap<string, OoxmlRelationship>,
  baseDir: string,
  typeSuffix: string,
  usualPath: string,
): string {
  for (const rel of rels.values()) {
    if (rel.external || !rel.type.toLowerCase().endsWith(typeSuffix)) continue;
    const path = resolveOoxmlInternalTarget(baseDir, rel.target);
    if (path) return path;
  }
  return usualPath;
}

/**
 * Reads optional `docProps/core.xml` <dc:title>. Always calls `budget.check()`
 * so a tripped budget error inside ZIP/XML parsing can never be masked.
 */
export function readOoxmlCoreTitle(
  zip: SafeZipReader,
  limits: ConversionBudgetLimits,
): string | undefined {
  try {
    const raw = zip.readEntryIfPresent('docProps/core.xml');
    if (!raw) return undefined;
    const root = parseXmlSafe(raw, limits);
    const titleEl = findChild(root, 'title');
    if (!titleEl) return undefined;
    const text = collectElementText(titleEl).replace(/\s+/g, ' ').trim();
    return text.length > 0 ? text : undefined;
  } catch (err) {
    currentConversionBudget()?.check();
    if (err instanceof DocumentConversionError && err.code === 'document_limit_exceeded') {
      throw err;
    }
    return undefined;
  }
}

/** Reads an OOXML relationship reference attribute (prefers namespaced r:id over bare numeric id). */
export function getRelIdAttr(el: XmlElement): string | undefined {
  if (Object.prototype.hasOwnProperty.call(el.attrs, 'r:id')) return el.attrs['r:id'];
  for (const [k, v] of Object.entries(el.attrs)) {
    const colon = k.indexOf(':');
    if (colon > 0 && k.slice(colon + 1) === 'id') return v;
  }
  return Object.prototype.hasOwnProperty.call(el.attrs, 'id') ? el.attrs.id : undefined;
}

export function findDescendant(el: XmlElement, localName: string): XmlElement | undefined {
  const stack: XmlElement[] = [el];
  while (stack.length > 0) {
    const curr = stack.pop()!;
    for (const child of curr.children) {
      if (typeof child === 'string') continue;
      if (child.localName === localName) return child;
      stack.push(child);
    }
  }
  return undefined;
}
