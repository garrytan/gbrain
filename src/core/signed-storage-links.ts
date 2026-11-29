/**
 * GST-4224: exported files carry no signed storage credential. A signed link (a Supabase `/object/sign/` or image-transform
 * link and its `token=`, an S3, R2 or B2 presigned URL, a native B2 `?Authorization=` link, a Google Cloud Storage, Azure
 * SAS or CDN-signed URL) holds a short-lived credential in its query string, and an export is read, printed and passed
 * around long after it was written. Two layers keep the credential out:
 *
 *  1. A cleanly bounded absolute link (it ends at whitespace, a quote, `<`, `>`, a closing bracket, `|`, `,` or the end
 *     of the text, with trailing `.`, `,`, `;`, `:` and `!` left outside it) that is signed becomes the object's stable
 *     reference: `supabase://<bucket>/<path>`, `s3://<bucket>/<key>` or `gs://<bucket>/<key>` (the form
 *     `gbrain files upload` records), otherwise the link without its query; a `versionId`, `generation` or `snapshot`
 *     pin is kept.
 *  2. Everywhere else, the value of each credential parameter becomes `REDACTED` and every other character stays as it
 *     was: literal, `&amp;`, `\u0026`, percent-encoded and Markdown-escaped forms alike. This needs no link boundary.
 *
 * Both layers are single forward scans with fixed patterns. `gbrain files signed-url <path>` makes a fresh link.
 */

export const REDACTED = 'REDACTED';
/** A companion (`Expires=` before `Signature=`, `sv=` before `sig=`, a sign path before `token=`) counts this far back on its line. */
const COMPANION_WINDOW = 8 * 1024;
/** A streamed run with no line break is released once it holds this many characters, keeping the last COMPANION_WINDOW. */
const STREAM_CARRY_MAX = 64 * 1024;

const LINK_START_RE = /https?:\/\//gi;
const SIGNED_PARAM_RE = /(?:[?&;]|%26|%3F)(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|GoogleAccessId|Key-Pair-Id|Authorization)(?:=|%3D)/i;
const SIGNATURE_RE = /(?:[?&;]|%26|%3F)Signature(?:=|%3D)/i;
const EXPIRES_RE = /(?:[?&;]|%26|%3F)Expires(?:=|%3D)/i;
const SIG_RE = /(?:[?&;]|%26|%3F)sig(?:=|%3D)/i;
const SV_RE = /(?:[?&;]|%26|%3F)sv(?:=|%3D)/i;
const TOKEN_RE = /(?:[?&;]|%26|%3F)token(?:=|%3D)/i;
const SIGN_PATH_RE = /\/storage\/v1\/(?:object\/(?:upload\/)?|render\/image\/)sign\/|%2Fstorage%2Fv1%2F(?:object%2F(?:upload%2F)?|render%2Fimage%2F)sign%2F/i;
const NESTED_RE = /%(?:26|3F)(?:X-Amz-|X-Goog-|AWSAccessKeyId|GoogleAccessId|Signature|sig|token|Authorization)|%2F(?:object|render)%2F/i;
const AMZ_RE = /(?:[?&;]|%26|%3F)(?:X-Amz-|AWSAccessKeyId(?:=|%3D))/i;
const GOOG_RE = /(?:[?&;]|%26|%3F)(?:X-Goog-|GoogleAccessId(?:=|%3D))/i;
const SUPABASE_SIGNED_PATH = /\/(?:object\/(?:upload\/)?|render\/image\/)sign\/([^/?#]+)\/([^?#]+)/i;
/**
 * Layer 2: a line break; a Supabase sign path (after `/storage/v1` or at the start of a relative path); a companion
 * parameter; or a credential parameter, each with its `=`.
 */
const CREDENTIAL_RE = /(\n)|((?:\/storage\/v1|%2Fstorage%2Fv1|(?<![\w.~%-]))(?:\/(?:object\/(?:upload\/)?|render\/image\/)sign\/|%2F(?:object%2F(?:upload%2F)?|render%2Fimage%2F)sign%2F))|(?:[?&;]|%26|%3F|\\u0026)(?:(Expires|sv)|(X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|GoogleAccessId|Authorization|Signature|sig|token))(?:=|%3D)/gi;
/** A credential value: URL-safe characters, percent escapes and Markdown backslash escapes (`aws4\_request`). */
const VALUE_RE = /(?:[A-Za-z0-9._~+/=%-]|\\[!-/:-@[\]^_`{-~])*/y;
const PINS = ['versionId', 'generation', 'snapshot', 'versionid'];

export interface StableRefCount { replaced: number }
interface Edit { start: number; end: number; text: string }

const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13) || c === 0xa0;
/** A character that ends an absolute link: whitespace, a quote, an angle bracket, a bracket, `|`, `\` or `,`. */
const outsideLink = (c: number) => isSpace(c) || c === 60 || c === 62 || c === 34 || c === 39 || c === 96 || c === 40 || c === 41 || c === 91
  || c === 93 || c === 123 || c === 125 || c === 124 || c === 92 || c === 44;
/** After these a link is cleanly bounded; after a backslash or an opening bracket it is not, and only layer 2 applies. */
const dirtyEnd = (c: number) => c === 92 || c === 40 || c === 91 || c === 123;
const TRAILING = new Set([46, 44, 59, 58, 33]);

function signed(link: string): boolean {
  return SIGNED_PARAM_RE.test(link) || (SIGNATURE_RE.test(link) && EXPIRES_RE.test(link)) || (SIG_RE.test(link) && SV_RE.test(link))
    || (SIGN_PATH_RE.test(link) && TOKEN_RE.test(link));
}

/** The stable reference for one signed link, or null when the link is not signed. */
export function stableStorageRef(link: string): string | null {
  const plain = link.replace(/&(?:amp|#38|#x26);/gi, '&');
  if (!signed(plain)) return null;
  const bare = plain.replace(/[?#][\s\S]*$/, '');
  if (NESTED_RE.test(plain)) return bare;
  let parsed: URL;
  try { parsed = new URL(plain); } catch { return bare; }
  const supabase = /\/storage\/v1\//i.test(parsed.pathname) ? parsed.pathname.match(SUPABASE_SIGNED_PATH) : null;
  if (supabase) return `supabase://${supabase[1]}/${supabase[2]}`;
  const pins = PINS.flatMap(name => parsed.searchParams.has(name) ? [`${name}=${encodeURIComponent(parsed.searchParams.get(name)!)}`] : []);
  const pin = pins.length ? `?${pins.join('&')}` : '';
  const unsigned = `${parsed.protocol}//${parsed.host}${parsed.pathname}${pin}`;
  const gcs = GOOG_RE.test(plain);
  if (!gcs && !AMZ_RE.test(plain)) return unsigned;
  const host = parsed.hostname.toLowerCase();
  const path = parsed.pathname.slice(1);
  const scheme = gcs ? 'gs' : 's3';
  const virtual = host.match(gcs ? /^(.+)\.storage\.googleapis\.com$/ : /^(.+)\.s3[.-]/);
  if (virtual) return path ? `${scheme}://${virtual[1]}/${path}${pin}` : unsigned;
  const pathStyle = gcs ? host === 'storage.googleapis.com' : /^s3[.-]|\.s3[.-]|\.r2\.cloudflarestorage\.com$|\.backblazeb2\.com$/.test(host);
  const cut = path.indexOf('/');
  if (!pathStyle || cut <= 0 || cut === path.length - 1) return unsigned;
  return `${scheme}://${path.slice(0, cut)}/${path.slice(cut + 1)}${pin}`;
}

/** Layer 1: each cleanly bounded absolute link that is signed, with its stable reference. */
function linkEdits(text: string): Edit[] {
  const edits: Edit[] = [];
  const starts = LINK_START_RE;
  starts.lastIndex = 0;
  for (let found = starts.exec(text); found; found = starts.exec(text)) {
    const start = found.index;
    let end = start + found[0].length;
    while (end < text.length && !outsideLink(text.charCodeAt(end)) && text.charCodeAt(end) !== 63) end++;
    if (text.charCodeAt(end) === 63) { end++; while (end < text.length && !outsideLink(text.charCodeAt(end))) end++; }
    starts.lastIndex = end;
    if (end < text.length && dirtyEnd(text.charCodeAt(end))) continue;
    let last = end;
    while (last > start && TRAILING.has(text.charCodeAt(last - 1))) last--;
    const ref = stableStorageRef(text.slice(start, last));
    if (ref !== null) edits.push({ start, end: last, text: ref });
  }
  return edits;
}

/** Layer 2: each credential value outside a layer 1 edit. */
function valueEdits(text: string, skip: Edit[]): Edit[] {
  const edits: Edit[] = [];
  const re = CREDENTIAL_RE;
  const value = VALUE_RE;
  re.lastIndex = 0;
  let line = -1;
  let expires = -1;
  let sv = -1;
  let signPath = -1;
  let next = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const at = m.index;
    while (next < skip.length && skip[next]!.end <= at) next++;
    if (next < skip.length && skip[next]!.start <= at) { re.lastIndex = skip[next]!.end; continue; }
    if (m[1]) { line = at; continue; }
    if (m[2]) { signPath = at; continue; }
    if (m[3]) { if (m[3].toLowerCase() === 'expires') expires = at; else sv = at; continue; }
    const name = m[4]!.toLowerCase();
    const near = (seen: number) => seen > line && at - seen <= COMPANION_WINDOW;
    if (name === 'signature' && !near(expires)) continue;
    if (name === 'sig' && !near(sv)) continue;
    if (name === 'token' && !near(signPath)) continue;
    value.lastIndex = re.lastIndex;
    const end = re.lastIndex + value.exec(text)![0].length;
    if (end > re.lastIndex && text.slice(re.lastIndex, end) !== REDACTED) edits.push({ start: re.lastIndex, end, text: REDACTED });
    re.lastIndex = Math.max(re.lastIndex, end);
  }
  return edits;
}

function findEdits(text: string): Edit[] {
  const links = linkEdits(text);
  return [...links, ...valueEdits(text, links)].sort((a, b) => a.start - b.start);
}

function applyEdits(text: string, edits: Edit[], from: number, to: number, count?: StableRefCount): string {
  let out = '';
  let at = from;
  for (const edit of edits) {
    if (edit.start < from) continue;
    if (edit.end > to) break;
    out += text.slice(at, edit.start) + edit.text;
    at = edit.end;
    if (count) count.replaced++;
  }
  return out + text.slice(at, to);
}

/** `text` with each signed link replaced by its stable reference and every other credential value by REDACTED. */
export function replaceSignedStorageLinks(text: string, count?: StableRefCount): string {
  return applyEdits(text, findEdits(text), 0, text.length, count);
}

/**
 * Every string inside `value` (objects and arrays recursively) rewritten. A key is rewritten too; when two keys come out
 * the same, the later ones get `~2`, `~3` and so on, so no entry is dropped.
 */
export function replaceSignedStorageLinksDeep<T>(value: T, count?: StableRefCount): T {
  if (typeof value === 'string') return replaceSignedStorageLinks(value, count) as T;
  if (Array.isArray(value)) return value.map(item => replaceSignedStorageLinksDeep(item, count)) as T;
  if (!value || typeof value !== 'object' || Object.getPrototypeOf(value) !== Object.prototype) return value;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    const rewritten = replaceSignedStorageLinks(key, count);
    let name = rewritten;
    for (let n = 2; rewritten !== key && Object.hasOwn(out, name); n++) name = `${rewritten}~${n}`;
    out[name] = replaceSignedStorageLinksDeep(item, count);
  }
  return out as T;
}

/**
 * replaceSignedStorageLinks over a streamed file. Neither layer crosses a line break, so each piece is rewritten up to its
 * last line break and the rest waits. A run of STREAM_CARRY_MAX characters with no line break is released except its last
 * COMPANION_WINDOW characters, never inside an edit or a surrogate pair; what was released stays as context for the rest.
 */
export async function* replaceSignedStorageLinksStream(pieces: AsyncIterable<Uint8Array | string>, count?: StableRefCount): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let context = '';
  let carry = '';
  for await (const piece of pieces) {
    carry += typeof piece === 'string' ? decoder.decode() + piece : decoder.decode(piece, { stream: true });
    const lineEnd = carry.lastIndexOf('\n') + 1;
    if (!lineEnd && carry.length <= STREAM_CARRY_MAX) continue;
    const text = context + carry;
    const edits = findEdits(lineEnd ? text.slice(0, context.length + lineEnd) : text);
    let cut = lineEnd ? context.length + lineEnd : text.length - COMPANION_WINDOW;
    if (!lineEnd) {
      for (const edit of edits) if (edit.start < cut && edit.end > cut) cut = edit.start;
      const c = text.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut--;
      if (cut <= context.length) continue;
    }
    yield applyEdits(text, edits, context.length, cut, count);
    context = lineEnd ? '' : text.slice(Math.max(0, cut - COMPANION_WINDOW), cut);
    carry = text.slice(cut);
  }
  carry += decoder.decode();
  const text = context + carry;
  if (carry) yield applyEdits(text, findEdits(text), context.length, text.length, count);
}
