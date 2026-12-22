import { currentConversionBudget } from './budget.ts';
import type { SafeZipReader } from './guards/zip-guard.ts';
import {
  collectElementText,
  findChild,
  findChildren,
  getAttr,
  parseXmlSafe,
  type XmlElement,
} from './guards/xml-safe.ts';
import { DocumentConversionError, type ConversionBudgetLimits } from './types.ts';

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

export type AuxiliaryPart =
  | { readonly status: 'ok'; readonly root: XmlElement }
  | { readonly status: 'absent' | 'over_budget' };

/** Upper bound on the XML elements in `raw`: every `<` that does not open a closing tag, comment or declaration. */
function countXmlElements(raw: Buffer, end: number): number {
  let count = 0;
  for (let at = raw.indexOf(0x3c); at !== -1 && at < end; at = raw.indexOf(0x3c, at + 1)) {
    const next = raw[at + 1];
    if (next !== 0x2f && next !== 0x21 && next !== 0x3f) count++;
  }
  return count;
}

/**
 * Reads a part that gives meaning to the main content (styles, a diagram) without letting it use up
 * the XML budget the content itself needs: a part larger than `budgetShare` of what remains is reported
 * as `over_budget`, which the caller must surface as truncation. Malformed XML stays terminal.
 */
export function readAuxiliaryPart(
  zip: SafeZipReader,
  path: string,
  limits: ConversionBudgetLimits,
  opts: { readonly budgetShare: number; readonly stopBefore?: { parent: string; child: string; openingTag: RegExp } },
): AuxiliaryPart {
  const raw = zip.readEntryIfPresent(path);
  if (!raw) return { status: 'absent' };
  const budget = currentConversionBudget();
  const nodesLeft = budget?.remainingXmlNodes() ?? limits.maxXmlNodes;
  const textBytesLeft = limits.maxXmlTextBytes - (budget?.xmlTextBytes ?? 0);
  const stopAt = opts.stopBefore ? raw.toString('latin1').search(opts.stopBefore.openingTag) : -1;
  // A comment can name the tag before the real one, so the whole part is counted when there is one.
  const inert = raw.indexOf('<!');
  const end = stopAt === -1 || (inert !== -1 && inert < stopAt) ? raw.length : stopAt;
  if (end > textBytesLeft * opts.budgetShare || countXmlElements(raw, end) > nodesLeft * opts.budgetShare) {
    return { status: 'over_budget' };
  }
  const root = parseXmlSafe(raw, limits, opts.stopBefore
    ? {
        stopAfterChild: {
          parentLocalName: opts.stopBefore.parent,
          childLocalName: opts.stopBefore.child,
          maxChildren: 0,
        },
      }
    : {});
  return { status: 'ok', root };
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
