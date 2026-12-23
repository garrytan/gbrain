/**
 * Content-addressed, percent-escaped portable citation ID grammar (D5 / §5).
 *
 * Format:
 *   cit:v1:<library_slug>:<object_sha256_16>:<adapter_id>:<pct_doc_key>#<locator_canonical>
 *
 * Guarantees:
 * - Strictly content-addressed via object content SHA-256 (NEVER backend ETag) so
 *   LocalStorage, S3, and Backblaze B2 produce byte-identical citation IDs for the
 *   exact same bytes regardless of multipart upload part size.
 * - Per-object hash keeps citations of unchanged objects 100% stable across corpus refreshes.
 * - Percent-escapes ':', '#', ';', '=', '%' in doc_canonical_key so colons in titles
 *   (e.g., Wikipedia "Category:1906_earthquakes") round-trip unambiguously.
 */
import type { LibraryLocator, ParsedCitationId } from './types.ts';

export const LIBRARY_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const LIBRARY_ID_RE = /^lib_[a-z0-9][a-z0-9_-]{0,59}$/;
export const ADAPTER_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const HEX16_RE = /^[0-9a-f]{16}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

export function encodeDocKey(rawKey: string): string {
  const nfc = rawKey.normalize('NFC');
  let out = '';
  for (let i = 0; i < nfc.length; i++) {
    const ch = nfc[i]!;
    const code = ch.charCodeAt(0);
    if (
      code <= 0x1f || code === 0x7f
      || ch === '%' || ch === ':' || ch === '#' || ch === ';' || ch === '='
      || ch === '(' || ch === ')' || ch === "'" || ch === '"' || ch === '[' || ch === ']'
      || ch === '<' || ch === '>' || ch === '{' || ch === '}' || ch === '`'
    ) {
      out += '%' + code.toString(16).toUpperCase().padStart(2, '0');
    } else if (/\s/.test(ch)) {
      out += encodeURIComponent(ch);
    } else {
      out += ch;
    }
  }
  return out;
}

export function decodeDocKey(encoded: string): string {
  try {
    return decodeURIComponent(encoded).normalize('NFC');
  } catch {
    throw new Error(`Malformed percent-encoding in citation doc key: ${encoded}`);
  }
}

function encodeLocatorMetaValue(val: string): string {
  return encodeURIComponent(val.normalize('NFC')).replace(/%3A/gi, ':').replace(/%2F/gi, '/');
}

function decodeLocatorMetaValue(val: string): string {
  return decodeURIComponent(val).normalize('NFC');
}

export function formatLocatorCanonical(loc: LibraryLocator): string {
  if (!HEX16_RE.test(loc.sliceSha256_16)) {
    throw new Error(`Invalid sliceSha256_16: ${loc.sliceSha256_16}`);
  }
  const parts: string[] = [];
  if (loc.mode === 'raw_bytes') {
    if (
      !Number.isInteger(loc.rawStart) || !Number.isInteger(loc.rawEnd)
      || loc.rawStart! < 0 || loc.rawEnd! < loc.rawStart!
    ) {
      throw new Error('raw_bytes locator requires valid integer rawStart <= rawEnd');
    }
    parts.push(`raw_bytes=${loc.rawStart}-${loc.rawEnd}`);
  } else if (loc.mode === 'frame_bytes') {
    if (
      !Number.isInteger(loc.frameStart) || !Number.isInteger(loc.frameEnd)
      || loc.frameStart! < 0 || loc.frameEnd! < loc.frameStart!
      || !Number.isInteger(loc.innerStart) || !Number.isInteger(loc.innerEnd)
      || loc.innerStart! < 0 || loc.innerEnd! < loc.innerStart!
    ) {
      throw new Error('frame_bytes locator requires valid frameStart<=frameEnd and innerStart<=innerEnd');
    }
    parts.push(`frame_bytes=${loc.frameStart}-${loc.frameEnd}`);
    parts.push(`inner=${loc.innerStart}-${loc.innerEnd}`);
  } else if (loc.mode === 'stream_prefix') {
    if (
      !Number.isInteger(loc.innerStart) || !Number.isInteger(loc.innerEnd)
      || loc.innerStart! < 0 || loc.innerEnd! < loc.innerStart!
    ) {
      throw new Error('stream_prefix locator requires valid innerStart<=innerEnd');
    }
    parts.push(`stream_prefix=${loc.streamByteLimit ?? loc.innerEnd}`);
    parts.push(`inner=${loc.innerStart}-${loc.innerEnd}`);
  } else {
    throw new Error(`Unknown locator mode: ${String((loc as { mode?: unknown }).mode)}`);
  }

  parts.push(`slice=${loc.sliceSha256_16}`);
  if (loc.page) parts.push(`p=${encodeLocatorMetaValue(loc.page)}`);
  if (loc.ocrEngine) parts.push(`ocr=${encodeLocatorMetaValue(loc.ocrEngine)}`);
  if (loc.section) parts.push(`sec=${encodeLocatorMetaValue(loc.section)}`);
  if (loc.timeRange) parts.push(`t=${encodeLocatorMetaValue(loc.timeRange)}`);
  return parts.join(';');
}

export function parseLocatorCanonical(canonical: string): LibraryLocator {
  if (!canonical || canonical.length > 1024) {
    throw new Error('Empty or oversized citation locator');
  }
  const kv = new Map<string, string>();
  for (const part of canonical.split(';')) {
    const eq = part.indexOf('=');
    if (eq <= 0 || eq === part.length - 1) {
      throw new Error(`Malformed locator segment: ${part}`);
    }
    const k = part.slice(0, eq);
    const v = part.slice(eq + 1);
    if (kv.has(k)) throw new Error(`Duplicate locator key: ${k}`);
    kv.set(k, v);
  }
  const slice = kv.get('slice');
  if (!slice || !HEX16_RE.test(slice)) {
    throw new Error('Citation locator missing valid 16-hex slice digest');
  }

  const parsePair = (raw: string | undefined, label: string): [number, number] => {
    const m = raw ? /^(\d+)-(\d+)$/.exec(raw) : null;
    if (!m) throw new Error(`Invalid ${label} bounds: ${String(raw)}`);
    const a = Number(m[1]);
    const b = Number(m[2]);
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a) {
      throw new Error(`Out-of-order ${label} bounds: ${raw}`);
    }
    return [a, b];
  };

  let loc: LibraryLocator;
  if (kv.has('raw_bytes')) {
    const [rawStart, rawEnd] = parsePair(kv.get('raw_bytes'), 'raw_bytes');
    loc = { mode: 'raw_bytes', rawStart, rawEnd, sliceSha256_16: slice };
  } else if (kv.has('frame_bytes')) {
    const [frameStart, frameEnd] = parsePair(kv.get('frame_bytes'), 'frame_bytes');
    const [innerStart, innerEnd] = parsePair(kv.get('inner'), 'inner');
    loc = { mode: 'frame_bytes', frameStart, frameEnd, innerStart, innerEnd, sliceSha256_16: slice };
  } else if (kv.has('stream_prefix')) {
    const lim = Number(kv.get('stream_prefix'));
    if (!Number.isSafeInteger(lim) || lim < 0) throw new Error('Invalid stream_prefix limit');
    const [innerStart, innerEnd] = parsePair(kv.get('inner'), 'inner');
    loc = { mode: 'stream_prefix', streamByteLimit: lim, innerStart, innerEnd, sliceSha256_16: slice };
  } else {
    throw new Error('Citation locator must specify raw_bytes, frame_bytes, or stream_prefix');
  }

  if (kv.has('p')) loc.page = decodeLocatorMetaValue(kv.get('p')!);
  if (kv.has('ocr')) loc.ocrEngine = decodeLocatorMetaValue(kv.get('ocr')!);
  if (kv.has('sec')) loc.section = decodeLocatorMetaValue(kv.get('sec')!);
  if (kv.has('t')) loc.timeRange = decodeLocatorMetaValue(kv.get('t')!);
  return loc;
}

export function buildCitationId(input: {
  librarySlug: string;
  objectSha256: string;
  adapterId: string;
  docCanonicalKey: string;
  locator: LibraryLocator;
}): string {
  if (!LIBRARY_SLUG_RE.test(input.librarySlug)) {
    throw new Error(`Invalid library_slug for citation ID: ${input.librarySlug}`);
  }
  const sha16 = input.objectSha256.length === 64 && SHA256_HEX_RE.test(input.objectSha256)
    ? input.objectSha256.slice(0, 16)
    : input.objectSha256;
  if (!HEX16_RE.test(sha16)) {
    throw new Error(`Invalid objectSha256 for citation ID: ${input.objectSha256}`);
  }
  if (!ADAPTER_ID_RE.test(input.adapterId)) {
    throw new Error(`Invalid adapter_id for citation ID: ${input.adapterId}`);
  }
  if (!input.docCanonicalKey || input.docCanonicalKey.trim().length === 0) {
    throw new Error('Citation docCanonicalKey cannot be empty');
  }
  const encodedKey = encodeDocKey(input.docCanonicalKey);
  const locatorCanonical = formatLocatorCanonical(input.locator);
  return `cit:v1:${input.librarySlug}:${sha16}:${input.adapterId}:${encodedKey}#${locatorCanonical}`;
}

export function parseCitationId(raw: string): ParsedCitationId | null {
  if (typeof raw !== 'string' || raw.length < 24 || raw.length > 2048) return null;
  if (!raw.startsWith('cit:v1:')) return null;
  const hashIdx = raw.indexOf('#');
  if (hashIdx <= 7 || hashIdx === raw.length - 1) return null;
  const head = raw.slice(0, hashIdx);
  const locatorCanonical = raw.slice(hashIdx + 1);
  // Split strictly on the first 5 colons: cit : v1 : slug : sha16 : adapter : encodedKey
  const parts: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 5; i++) {
    const colon = head.indexOf(':', cursor);
    if (colon === -1) return null;
    parts.push(head.slice(cursor, colon));
    cursor = colon + 1;
  }
  parts.push(head.slice(cursor));
  const [prefix, version, librarySlug, objectSha256_16, adapterId, encodedKey] = parts;
  if (prefix !== 'cit' || version !== 'v1') return null;
  if (!librarySlug || !LIBRARY_SLUG_RE.test(librarySlug)) return null;
  if (!objectSha256_16 || !HEX16_RE.test(objectSha256_16)) return null;
  if (!adapterId || !ADAPTER_ID_RE.test(adapterId)) return null;
  if (!encodedKey || encodedKey.includes(':')) return null;

  try {
    const docCanonicalKey = decodeDocKey(encodedKey);
    if (!docCanonicalKey) return null;
    const locator = parseLocatorCanonical(locatorCanonical);
    return {
      version: 'v1',
      librarySlug,
      objectSha256_16,
      adapterId,
      docCanonicalKey,
      locatorCanonical,
      locator,
    };
  } catch {
    return null;
  }
}

export function isValidCitationId(raw: string): boolean {
  return parseCitationId(raw) !== null;
}
