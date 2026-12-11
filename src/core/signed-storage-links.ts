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
/** A companion (`Expires=`, `Policy=` or `Key-Pair-Id=` for `Signature=`, `sv=` for `sig=`, a sign path for `token=`) counts this far away on its line, before or after. */
const COMPANION_WINDOW = 8 * 1024;
/** A streamed run with no line break is released once it holds this many characters, keeping the last COMPANION_WINDOW. */
const STREAM_CARRY_MAX = 64 * 1024;

const LINK_START_RE = /https?:\/\//gi;
/** Percent-encoded `&` (optionally carrying an HTML entity `&amp;`, `&#0*38;`, `&#x0*26;` in encoded or literal form) or `?`. */
const ENC_SEP = '%26(?:(?:amp|(?:%23|#)(?:0*38|x0*26))(?:%3B|;))?|%3F';
const QUERY_SEP = `(?:[?&;]|${ENC_SEP})`;
const SIGNED_PARAM_RE = new RegExp(`${QUERY_SEP}(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|GoogleAccessId|Key-Pair-Id|Authorization)(?:=|%3D)`, 'i');
const SIGNATURE_RE = new RegExp(`${QUERY_SEP}Signature(?:=|%3D)`, 'i');
const EXPIRES_RE = new RegExp(`${QUERY_SEP}Expires(?:=|%3D)`, 'i');
const SIG_RE = new RegExp(`${QUERY_SEP}sig(?:=|%3D)`, 'i');
const SV_RE = new RegExp(`${QUERY_SEP}sv(?:=|%3D)`, 'i');
const TOKEN_RE = new RegExp(`${QUERY_SEP}token(?:=|%3D)`, 'i');
const SIGN_PATH_RE = /\/storage\/v1\/(?:object\/(?:upload\/)?|render\/image\/)sign\/|%2Fstorage%2Fv1%2F(?:object%2F(?:upload%2F)?|render%2Fimage%2F)sign%2F/i;
const NESTED_RE = new RegExp(`(?:${ENC_SEP})(?:X-Amz-|X-Goog-|AWSAccessKeyId|GoogleAccessId|Signature|sig|token|Authorization)|%2F(?:object|render)%2F`, 'i');
const AMZ_RE = new RegExp(`${QUERY_SEP}(?:X-Amz-|AWSAccessKeyId(?:=|%3D))`, 'i');
const GOOG_RE = new RegExp(`${QUERY_SEP}(?:X-Goog-|GoogleAccessId(?:=|%3D))`, 'i');
const SUPABASE_SIGNED_PATH = /\/(?:object\/(?:upload\/)?|render\/image\/)sign\/([^/?#]+)\/([^?#]+)/i;
/**
 * Layer 2: a line break; a Supabase sign path (after `/storage/v1` or at the start of a relative path, with literal,
 * percent-encoded or JSON-escaped slashes); a companion
 * parameter (`Expires`, `Policy` or `Key-Pair-Id` for `Signature`, `sv` for `sig`); or a credential parameter, each with
 * its `=`.
 */
const CREDENTIAL_RE = new RegExp(
  `(\\n)|((?:\\/storage\\/v1|%2Fstorage%2Fv1|(?<![\\w.~%-]))(?:\\/(?:object\\/(?:upload\\/)?|render\\/image\\/)sign\\/|%2F(?:object%2F(?:upload%2F)?|render%2Fimage%2F)sign%2F)|(?:\\\\\\/storage\\\\\\/v1|(?<![\\w.~%-]))\\\\\\/(?:object\\\\\\/(?:upload\\\\\\/)?|render\\\\\\/image\\\\\\/)sign\\\\\\/)|(?:[?&;]|${ENC_SEP}|\\\\u0026)(?:(Expires|Policy|Key-Pair-Id|sv)|(X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|GoogleAccessId|Authorization|Signature|sig|token))(?:=|%3D)`,
  'gi',
);
/** A credential value: URL-safe characters, percent escapes and Markdown backslash escapes (`aws4\_request`). */
const VALUE_RAW_RE = /(?:[A-Za-z0-9._~+/=%-]|\\[!-/:-@[\]^_`{-~])*/y;
/** After an encoded separator-equals (`%3D`), any encoded separator (`ENC_SEP`) starts the next parameter rather than continuing the value. */
const VALUE_ENCODED_RE = new RegExp(`(?:(?!${ENC_SEP})[A-Za-z0-9._~+/=%-]|\\\\[!-/:-@[\\]^_\`{-~])*`, 'iy');
const valueRe = (encoded: boolean) => encoded ? VALUE_ENCODED_RE : VALUE_RAW_RE;
const PINS = ['versionId', 'generation', 'snapshot', 'versionid'];

export interface StableRefCount { replaced: number }
interface Edit { start: number; end: number; text: string; encoded?: boolean }

const isSpace = (c: number) => c === 32 || (c >= 9 && c <= 13) || c === 0x85 || c === 0xa0 || c === 0x1680 || (c >= 0x2000 && c <= 0x200a)
  || c === 0x2028 || c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
/** A character that ends an absolute link: whitespace, a quote, an angle bracket, a bracket, `|`, a backslash or `,`. */
const outsideLink = (c: number) => isSpace(c) || c === 60 || c === 62 || c === 34 || c === 39 || c === 96 || c === 40 || c === 41 || c === 91
  || c === 93 || c === 123 || c === 125 || c === 124 || c === 92 || c === 44;
/** After these a link is cleanly bounded; after a backslash or an opening bracket it is not, and only layer 2 applies. */
const dirtyEnd = (c: number) => c === 92 || c === 40 || c === 91 || c === 123;
const TRAILING = new Set([46, 44, 59, 58, 33]);

function signed(link: string): boolean {
  return SIGNED_PARAM_RE.test(link) || (SIGNATURE_RE.test(link) && EXPIRES_RE.test(link)) || (SIG_RE.test(link) && SV_RE.test(link))
    || (SIGN_PATH_RE.test(link) && TOKEN_RE.test(link));
}

/** The stable reference for one signed link, or null when it is not signed or its path itself carries a signed link. */
export function stableStorageRef(link: string): string | null {
  const plain = link.replace(/&(?:amp|#(?:0*38|x0*26));/gi, '&');
  if (!signed(plain)) return null;
  const bare = plain.replace(/[?#][\s\S]*$/, '');
  if (NESTED_RE.test(bare)) return null;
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

const PATH = 1;
const EXPIRES = 2;
const SV = 3;
const CREDENTIAL = 4;
/** Which companions (indexed by PATH, EXPIRES, SV) the released part of a streamed line already held. */
type Seen = boolean[];
interface Found { edits: Edit[]; open: number }

/**
 * Layer 1: each cleanly bounded absolute link that is signed, with its stable reference. A link starting before `from`
 * is left to layer 2, and so is one that spans `cutAt`. With `open` (more of this line may follow), a link that reaches
 * the end of `text` may still grow, so it is left alone and its start is returned as `open`.
 */
function linkEdits(text: string, from: number, open: boolean, cutAt: number): Found {
  const found: Found = { edits: [], open: -1 };
  const starts = LINK_START_RE;
  starts.lastIndex = from;
  for (let m = starts.exec(text); m; m = starts.exec(text)) {
    const start = m.index;
    let end = start + m[0].length;
    while (end < text.length && !outsideLink(text.charCodeAt(end)) && text.charCodeAt(end) !== 63) end++;
    if (text.charCodeAt(end) === 63) { end++; while (end < text.length && !outsideLink(text.charCodeAt(end))) end++; }
    starts.lastIndex = end;
    if (open && end === text.length) { found.open = start; continue; }
    if ((end < text.length && dirtyEnd(text.charCodeAt(end))) || (start < cutAt && end > cutAt)) continue;
    let last = end;
    while (last > start && TRAILING.has(text.charCodeAt(last - 1))) last--;
    const ref = stableStorageRef(text.slice(start, last));
    if (ref !== null) found.edits.push({ start, end: last, text: ref });
  }
  return found;
}

/**
 * Layer 2: each credential value outside a layer 1 edit. `Signature=`, `sig=` and `token=` count only with a companion
 * on the same line within COMPANION_WINDOW, before or after; `seen` holds companions earlier on the first line.
 */
function valueEdits(text: string, skip: Edit[], seen?: Seen): Edit[] {
  const events: Array<{ at: number; end: number; kind: number; need: number; line: number }> = [];
  const re = CREDENTIAL_RE;
  re.lastIndex = 0;
  let next = 0;
  let line = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) { line++; continue; }
    const at = m.index;
    while (next < skip.length && skip[next]!.end <= at) next++;
    if (next < skip.length && skip[next]!.start <= at) { re.lastIndex = skip[next]!.end; continue; }
    const name = m[4]?.toLowerCase();
    const kind = m[2] ? PATH : m[3] ? (m[3].toLowerCase() === 'sv' ? SV : EXPIRES) : CREDENTIAL;
    events.push({ at, end: re.lastIndex, kind, need: name === 'token' ? PATH : name === 'signature' ? EXPIRES : name === 'sig' ? SV : 0, line });
  }
  const near = events.map(() => false);
  const before: Array<{ at: number; line: number } | undefined> = [];
  events.forEach((e, i) => {
    const seenAt = before[e.need];
    if (e.kind !== CREDENTIAL) before[e.kind] = e;
    else near[i] = !e.need || (seenAt?.line === e.line && e.at - seenAt.at <= COMPANION_WINDOW) || (e.line === 0 && !!seen?.[e.need]);
  });
  const after: Array<{ at: number; line: number } | undefined> = [];
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    const seenAt = after[e.need];
    if (e.kind !== CREDENTIAL) after[e.kind] = e;
    else if (!near[i]) near[i] = seenAt?.line === e.line && seenAt.at - e.at <= COMPANION_WINDOW;
  }
  const edits: Edit[] = [];
  let done = 0;
  events.forEach((e, i) => {
    if (e.kind !== CREDENTIAL || !near[i] || e.at < done) return;
    const encoded = text.slice(e.end - 3, e.end).toLowerCase() === '%3d';
    const re = valueRe(encoded);
    re.lastIndex = e.end;
    const end = e.end + re.exec(text)![0].length;
    if (end > e.end && text.slice(e.end, end) !== REDACTED) edits.push({ start: e.end, end, text: REDACTED, encoded });
    done = Math.max(done, end);
  });
  return edits;
}

function findEdits(text: string, from = 0, open = false, seen?: Seen, cutAt = -1): Found {
  const links = linkEdits(text, from, open, cutAt);
  return { edits: [...links.edits, ...valueEdits(text, links.edits, seen)].sort((a, b) => a.start - b.start), open: links.open };
}

/** The companions `text` holds after its last line break. */
function companions(text: string, seen: Seen): Seen {
  const out = [...seen];
  const re = CREDENTIAL_RE;
  re.lastIndex = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m[1]) out.fill(false);
    else if (m[2]) out[PATH] = true;
    else if (m[3]) out[m[3].toLowerCase() === 'sv' ? SV : EXPIRES] = true;
  }
  return out;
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
  return applyEdits(text, findEdits(text).edits, 0, text.length, count);
}

/**
 * Every string inside `value` (objects and arrays recursively) rewritten. A key is rewritten too; a rewritten key that
 * comes out the same as another key gets `~2`, `~3` and so on, so no entry is dropped, and a `__proto__` key stays a key.
 */
export function replaceSignedStorageLinksDeep<T>(value: T, count?: StableRefCount): T {
  if (typeof value === 'string') return replaceSignedStorageLinks(value, count) as T;
  if (Array.isArray(value)) return value.map(item => replaceSignedStorageLinksDeep(item, count)) as T;
  if (!value || typeof value !== 'object') return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  const entries = Object.entries(value as Record<string, unknown>);
  const names = entries.map(([key]) => replaceSignedStorageLinks(key, count));
  const taken = new Set(entries.flatMap(([key], i) => names[i] === key ? [key] : []));
  const out: Record<string, unknown> = {};
  entries.forEach(([key, item], i) => {
    let name = names[i]!;
    for (let n = 2; name !== key && taken.has(name); n++) name = `${names[i]}~${n}`;
    taken.add(name);
    Object.defineProperty(out, name, { value: replaceSignedStorageLinksDeep(item, count), enumerable: true, writable: true, configurable: true });
  });
  return out as T;
}

/**
 * replaceSignedStorageLinks over a streamed file. Neither layer crosses a line break, so each piece is rewritten up to its
 * last line break and the rest waits. A run of STREAM_CARRY_MAX characters with no line break is released except its last
 * COMPANION_WINDOW characters, cut before an unfinished link or an edit it would split (or, when that would release
 * nothing, through a credential value, whose rest is dropped as it arrives) and never inside a surrogate pair. The released
 * tail stays as context, a link that started in it gets layer 2, and the companions released on the line still count.
 */
export async function* replaceSignedStorageLinksStream(pieces: AsyncIterable<Uint8Array | string>, count?: StableRefCount): AsyncIterable<string> {
  const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
  let context = '';
  let carry = '';
  let seen: Seen = [false, false, false, false];
  let dropping: boolean | 'encoded' = false;
  let held = '';
  for await (const piece of pieces) {
    let incoming = typeof piece === 'string' ? decoder.decode() + piece : decoder.decode(piece, { stream: true });
    if (dropping) {
      incoming = held + incoming;
      held = '';
      const re = valueRe(dropping === 'encoded');
      re.lastIndex = 0;
      const n = re.exec(incoming)![0].length;
      if (n !== incoming.length) dropping = false;
      else if (dropping === 'encoded') held = /%[23]?$/.exec(incoming)?.[0] ?? '';
      incoming = incoming.slice(n);
    }
    carry += incoming;
    const lineEnd = carry.lastIndexOf('\n') + 1;
    if (!lineEnd && carry.length <= STREAM_CARRY_MAX) continue;
    const text = context + carry;
    const from = context.length;
    if (lineEnd) {
      yield applyEdits(text, findEdits(text.slice(0, from + lineEnd), from, false, seen).edits, from, from + lineEnd, count);
      context = '';
      carry = text.slice(from + lineEnd);
      seen = [false, false, false, false];
      continue;
    }
    const target = text.length - COMPANION_WINDOW;
    let found = findEdits(text, from, true, seen);
    let cut = found.open >= from && found.open < target ? found.open : target;
    for (const edit of found.edits) if (edit.start < cut && edit.end > cut) cut = edit.start;
    let out = '';
    if (cut <= from) {
      cut = target;
      found = findEdits(text, from, true, seen, cut);
      const split = found.edits.find(edit => edit.start < cut && edit.end > cut);
      if (split) {
        out = applyEdits(text, found.edits, from, split.start, count) + split.text;
        if (count) count.replaced++;
        dropping = split.end === text.length && (split.encoded ? 'encoded' : true);
        held = dropping === 'encoded' ? /%[23]?$/.exec(text)?.[0] ?? '' : '';
        cut = split.end;
      }
    }
    if (!out) {
      const c = text.charCodeAt(cut - 1);
      if (c >= 0xd800 && c <= 0xdbff) cut--;
      out = applyEdits(text, found.edits, from, cut, count);
    }
    yield out;
    seen = companions(text.slice(from, cut), seen);
    context = text.slice(Math.max(0, cut - COMPANION_WINDOW), cut);
    carry = text.slice(cut);
  }
  carry += decoder.decode();
  const text = context + carry;
  if (carry) yield applyEdits(text, findEdits(text, context.length, false, seen).edits, context.length, text.length, count);
}
