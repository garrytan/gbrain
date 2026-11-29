/**
 * GST-4224: exported files never carry a signed storage link. A signed link (a Supabase `/object/sign/` or image-transform
 * link and its `token=`, an S3, R2 or B2 presigned URL, a native B2 `?Authorization=` link, a Google Cloud Storage, Azure
 * SAS or CDN-signed URL) holds a short-lived credential in its query string and stops working within hours, so export
 * writes the object's stable reference instead: `supabase://<bucket>/<path>`, `s3://<bucket>/<key>` or
 * `gs://<bucket>/<key>`, the form `gbrain files upload` records as a pointer's target, and otherwise the link without its
 * query string. A fresh link comes from `gbrain files signed-url <path>` when someone needs to open the object.
 *
 * Links are found by their signature markers, not by a URL grammar: each marker is extended back to its link's start (the
 * nearest `http(s)://` on its line, or the start of a relative path) and forward to the end of its query, so a path with
 * parentheses or an apostrophe and a query with an unencoded space still come out whole. Every scan is linear.
 */

/** A signature or credential parameter (also `&amp;`, `&#38;`, `\u0026`, percent- or quoted-printable-encoded), or a Supabase signed path. */
const MARKER_RE = /(?:[?&;]|%26|%3F|\\u0026)(X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|GoogleAccessId|Key-Pair-Id|Authorization|Signature|sig)(?:=|%3D|=3D)|\/(?:object\/(?:upload\/)?|render\/image\/)sign\//gi;
const SUPABASE_SIGNED_PATH = /\/(?:object\/(?:upload\/)?|render\/image\/)sign\/([^/?#]+)\/([^?#]+)/i;
/** A link starts at most this far before its marker and runs at most this far past its start. */
const LINK_BACK_MAX = 8 * 1024;
const LINK_MAX = 16 * 1024;
/** A streamed run with no newline is released once it holds this many characters, keeping the last LINK_BACK_MAX. */
const STREAM_CARRY_MAX = 64 * 1024;

export interface StableRefCount { replaced: number }
interface Found { start: number; end: number; ref: string }

const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0;
/** A character no link crosses: a line break, `<`, `>`, `"` or a backtick. */
const isHard = (c: number) => c === 10 || c === 13 || c === 60 || c === 62 || c === 34 || c === 96;
/** A character a relative link starts right after. */
const isSoft = (c: number) => isHard(c) || isSpace(c) || c === 39 || c === 40 || c === 41 || c === 91 || c === 93 || c === 123 || c === 125 || c === 44 || c === 61;
/** A character that ends a query (and, before the query, only a hard one, a space, a bracket, a brace or a backslash ends a path). */
const endsQuery = (c: number) => isHard(c) || isSpace(c) || c === 39 || c === 40 || c === 41 || c === 91 || c === 93 || c === 123 || c === 125;
const endsPath = (c: number) => isHard(c) || isSpace(c) || c === 91 || c === 93 || c === 123 || c === 125;

function startsLink(text: string, i: number): boolean {
  const c = text.charCodeAt(i) | 32;
  if (c !== 104) return false;
  const head = text.slice(i, i + 8).toLowerCase();
  return head.startsWith('http://') || head.startsWith('https://');
}

/** A backslash that begins an escaped `&` (`\u0026` or `\\u0026`) stays inside a link. */
function escapedAmp(text: string, i: number): boolean {
  return text.startsWith('u0026', i + 1) || text.startsWith('\\u0026', i + 1);
}

/** Every signed storage link in `text`, in order and without overlaps, with its stable reference. */
function findSignedLinks(text: string): Found[] {
  const found: Found[] = [];
  let scanned = 0;
  let lastHard = -1;
  let lastSoft = -1;
  let lastStart = -1;
  let lastPathSpace = -1;
  let refusedStart = -1;
  const refused = new Set<string>();
  for (const marker of text.matchAll(MARKER_RE)) {
    const m = marker.index!;
    if (found.length && m < found[found.length - 1]!.end) continue;
    for (; scanned < m; scanned++) {
      const c = text.charCodeAt(scanned);
      if (isHard(c)) lastHard = scanned;
      if (isSoft(c)) lastSoft = scanned;
      if (isSpace(c)) lastPathSpace = scanned;
      if (startsLink(text, scanned)) lastStart = scanned;
    }
    let start = lastStart > lastHard && m - lastStart <= LINK_BACK_MAX ? lastStart : -1;
    if (start >= 0) {
      const query = text.indexOf('?', start);
      if (query >= 0 && query < m && lastPathSpace > start && lastPathSpace < query) start = -1;
    }
    if (start < 0) start = Math.max(lastSoft + 1, m - LINK_BACK_MAX);
    if (found.length && start < found[found.length - 1]!.end) continue;
    if (start !== refusedStart) { refusedStart = start; refused.clear(); }
    const kind = (marker[1] ?? '/').toLowerCase();
    if (refused.has(kind)) continue;
    const pathMarker = !marker[1];
    let query = text.indexOf('?', start);
    if (query < 0 || query - start > LINK_MAX) query = -1;
    if (!pathMarker && (query < 0 || query > m)) {
      if (!/^(?:%26|%3F)/i.test(marker[0])) continue;
    }
    let end = pathMarker ? m + 1 : m + marker[0].length;
    const limit = Math.min(text.length, start + LINK_MAX);
    let pathUntil = -1;
    if (pathMarker) {
      const q = text.indexOf('?', m);
      let k = m;
      if (q > m && q < limit) while (k < q && !isHard(text.charCodeAt(k))) k++;
      if (q > m && k === q) pathUntil = q;
    }
    for (; end < limit; end++) {
      if (end < pathUntil) continue;
      const c = text.charCodeAt(end);
      if (c === 92 && escapedAmp(text, end)) continue;
      if (c === 92) break;
      if (query >= 0 && end > query ? endsQuery(c) : endsPath(c)) break;
      if (end > m && startsLink(text, end)) break;
    }
    const link = text.slice(start, end);
    const ref = stableStorageRef(link, marker[0]);
    if (ref === null) refused.add(kind);
    else found.push({ start, end, ref });
  }
  return found;
}

/** `&` however it was escaped, and a Markdown backslash escape (`my\_file.png`) as the character it escapes. */
const plainAmp = (link: string) => link.replace(/&(?:amp|#38|#x26);|\\{1,2}u0026/gi, '&').replace(/\\([!-/:-@[-`{-~])/g, '$1');
const withoutQuery = (link: string) => link.replace(/[?#][\s\S]*$/, '');
const has = (link: string, name: string) => new RegExp(`(?:[?&;]|%26|%3F)${name}(?:=|%3D|=3D)`, 'i').test(link);

/**
 * The stable reference for a link that holds a signature marker, or null when the marker does not sign it (a bare
 * `Signature=` with no `Expires=`, a `sig=` with no `sv=`, a Supabase sign path with no `token=`). `marker` is the marker
 * text found in it; omitted, the link's own first marker is used.
 */
export function stableStorageRef(link: string, marker?: string): string | null {
  const plain = plainAmp(link);
  const found = marker ?? plain.match(MARKER_RE)?.[0];
  if (!found) return null;
  const name = found.replace(/^(?:[?&;]|%26|%3F|\\u0026)/i, '').replace(/(?:=|%3D|=3D)$/i, '').toLowerCase();
  if (name === 'signature' && !has(plain, 'Expires')) return null;
  if (name === 'sig' && !has(plain, 'sv')) return null;
  if (found.startsWith('/') && (!has(plain, 'token') || (/^https?:/i.test(plain) && !/\/storage\/v1\//i.test(plain)))) return null;
  if (/^(?:%26|%3F)|%3D$|=3D$/i.test(found)) return withoutQuery(plain);
  const supabase = plain.match(SUPABASE_SIGNED_PATH);
  if (supabase) return `supabase://${supabase[1]}/${supabase[2]}`;
  let parsed: URL;
  try { parsed = new URL(plain); } catch { return withoutQuery(plain); }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return withoutQuery(plain);
  const unsigned = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  const gcs = has(plain, 'X-Goog-[A-Za-z-]+') || has(plain, 'GoogleAccessId');
  if (!gcs && !has(plain, 'X-Amz-[A-Za-z-]+') && !has(plain, 'AWSAccessKeyId')) return unsigned;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.slice(1);
  const scheme = gcs ? 'gs' : 's3';
  const version = gcs ? parsed.searchParams.get('generation') : parsed.searchParams.get('versionId');
  const pinned = version ? `?${gcs ? 'generation' : 'versionId'}=${encodeURIComponent(version)}` : '';
  const virtual = host.match(gcs ? /^(.+)\.storage\.googleapis\.com$/ : /^(.+)\.s3[.-]/);
  if (virtual) return path ? `${scheme}://${virtual[1]}/${path}${pinned}` : unsigned;
  const pathStyle = gcs ? host === 'storage.googleapis.com' : /^s3[.-]|\.s3[.-]|\.r2\.cloudflarestorage\.com$|\.backblazeb2\.com$/.test(host);
  const cut = path.indexOf('/');
  if (!pathStyle || cut <= 0 || cut === path.length - 1) return unsigned;
  return `${scheme}://${path.slice(0, cut)}/${path.slice(cut + 1)}${pinned}`;
}

/** `text` with every signed storage link replaced by its stable reference; `count.replaced` grows by the links replaced. */
export function replaceSignedStorageLinks(text: string, count?: StableRefCount): string {
  return applyFound(text, findSignedLinks(text), text.length, count);
}

function applyFound(text: string, found: Found[], upTo: number, count?: StableRefCount): string {
  let out = '';
  let at = 0;
  for (const link of found) {
    if (link.end > upTo) break;
    out += text.slice(at, link.start) + link.ref;
    at = link.end;
    if (count) count.replaced++;
  }
  return out + text.slice(at, upTo);
}

/** Every string inside `value` (objects and arrays recursively) rewritten; keys are kept exactly. */
export function replaceSignedStorageLinksDeep<T>(value: T, count?: StableRefCount): T {
  if (typeof value === 'string') return replaceSignedStorageLinks(value, count) as T;
  if (Array.isArray(value)) return value.map(item => replaceSignedStorageLinksDeep(item, count)) as T;
  if (value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, replaceSignedStorageLinksDeep(item, count)])) as T;
  }
  return value;
}

/**
 * replaceSignedStorageLinks over a streamed file. No link crosses a line break, so each piece is rewritten up to its
 * last line break and the rest waits for the next piece; a run of STREAM_CARRY_MAX characters with no line break is
 * released except its last LINK_BACK_MAX characters (no link that starts before them can still be unseen), never
 * cutting through a link found in it.
 */
export async function* replaceSignedStorageLinksStream(pieces: AsyncIterable<Uint8Array | string>, count?: StableRefCount): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let carry = '';
  for await (const piece of pieces) {
    carry += typeof piece === 'string' ? decoder.decode() + piece : decoder.decode(piece, { stream: true });
    let cut = carry.lastIndexOf('\n') + 1;
    if (!cut && carry.length <= STREAM_CARRY_MAX) continue;
    const found = cut ? findSignedLinks(carry.slice(0, cut)) : findSignedLinks(carry);
    if (!cut) {
      cut = carry.length - LINK_BACK_MAX;
      for (const link of found) if (link.start < cut && link.end > cut) cut = link.start;
    }
    yield applyFound(carry, found, cut, count);
    carry = carry.slice(cut);
  }
  carry += decoder.decode();
  if (carry) yield replaceSignedStorageLinks(carry, count);
}
