/**
 * GST-4224: exported files never carry a signed storage link. A signed link (a Supabase `/object/sign/` URL and its
 * `token=`, an S3 SigV4 or SigV2 presigned URL, a Google Cloud Storage signed URL, an Azure SAS URL, a CDN-signed URL)
 * holds a short-lived credential in its query string and stops working within hours, so export writes the object's
 * stable reference instead: `supabase://<bucket>/<path>`, `s3://<bucket>/<key>` or `gs://<bucket>/<key>`, the form
 * `gbrain files upload` records as a pointer's target, and otherwise the link without its query string and fragment.
 * A fresh link comes from `gbrain files signed-url <path>` when someone needs to open the object.
 */

/**
 * A link with a query, the only kind a signature rides in. Its path may hold `(`, `)` and `'` (a file named
 * `Screenshot (1).png` is signed unencoded); its query runs to the first character that ends a link in Markdown, HTML,
 * YAML or JSON text, an escaped `\u0026` or `\\u0026` included.
 */
const URL_RE = /https?:\/\/[^\s<>"`?#\\{}[\]]*\?(?:[^\s<>"'`()[\]{}\\]|\\{1,2}u0026)*/gi;
/** A character no URL_RE match holds, so text may be cut right after one without splitting a link. */
const LINK_END = /[\s<>"`{}[\]]/;
/** Query parameters that carry a signature or a credential on their own. */
const SIGNED_PARAM = /[?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|AWSAccessKeyId|GoogleAccessId|Key-Pair-Id)=/i;
const SUPABASE_SIGNED_PATH = /\/storage\/v1\/(?:object\/(?:upload\/)?|render\/image\/)sign\/([^/?#]+)\/([^?#]+)/i;
/** A streamed segment that holds no link end yet is held back up to this many characters. */
const STREAM_CARRY_MAX = 64 * 1024;

export interface StableRefCount { replaced: number }

/**
 * The stable reference for one URL, or null when it is not a signed storage link. `&amp;`, `&#38;` and a JSON `\u0026`
 * read as `&`; a link whose query holds a percent-encoded signed link (an image proxy's `?url=`) loses its query.
 */
export function stableStorageRef(url: string): string | null {
  const supabase = url.match(SUPABASE_SIGNED_PATH);
  if (supabase) return `supabase://${supabase[1]}/${supabase[2]}`;
  const plain = url.replace(/&(?:amp|#38|#x26);|\\{1,2}u0026/gi, '&');
  if (!signed(plain)) {
    let decoded = plain;
    try { decoded = decodeURIComponent(plain); } catch { /* not percent-encoded */ }
    return decoded !== plain && (signed(decoded) || SUPABASE_SIGNED_PATH.test(decoded)) ? plain.replace(/[?#].*$/s, '') : null;
  }
  let parsed: URL;
  try { parsed = new URL(plain); } catch { return plain.replace(/[?#].*$/s, ''); }
  const host = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.split('/').filter(Boolean);
  const unsigned = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  const s3Style = /[?&]X-Amz-|[?&]AWSAccessKeyId=/i.test(plain);
  const gcsStyle = /[?&]X-Goog-|[?&]GoogleAccessId=/i.test(plain);
  if (!s3Style && !gcsStyle) return unsigned;
  const scheme = gcsStyle ? 'gs' : 's3';
  const virtual = host.match(gcsStyle ? /^(.+)\.storage\.googleapis\.com$/ : /^(.+?)\.s3[.-]/);
  if (virtual && parts.length) return `${scheme}://${virtual[1]}/${parts.join('/')}`;
  if (!virtual && parts.length > 1) return `${scheme}://${parts[0]}/${parts.slice(1).join('/')}`;
  return unsigned;
}

/** A link whose query signs it: a signature or credential parameter, a `Signature=` with its `Expires=`, or an Azure SAS `sig=` with its `sv=`. */
function signed(url: string): boolean {
  return SIGNED_PARAM.test(url) || (/[?&]Signature=/i.test(url) && /[?&]Expires=/i.test(url)) || (/[?&]sig=/i.test(url) && /[?&]sv=/i.test(url));
}

/** `text` with every signed storage link replaced by its stable reference; `count.replaced` grows by the links replaced. */
export function replaceSignedStorageLinks(text: string, count?: StableRefCount): string {
  return text.replace(URL_RE, url => {
    const ref = stableStorageRef(url);
    if (ref === null) return url;
    if (count) count.replaced++;
    return ref;
  });
}

/**
 * replaceSignedStorageLinks over a streamed file: each piece is rewritten up to its last link end and the rest is held
 * for the next piece, so a link split across pieces is still replaced whole. A run of STREAM_CARRY_MAX characters with
 * no link end is released up to its last `http` start.
 */
export async function* replaceSignedStorageLinksStream(pieces: AsyncIterable<Uint8Array | string>, count?: StableRefCount): AsyncIterable<string> {
  const decoder = new TextDecoder();
  let carry = '';
  for await (const piece of pieces) {
    carry += typeof piece === 'string' ? decoder.decode() + piece : decoder.decode(piece, { stream: true });
    let cut = carry.length;
    while (cut > 0 && !LINK_END.test(carry[cut - 1]!)) cut--;
    if (!cut && carry.length > STREAM_CARRY_MAX) cut = Math.max(carry.lastIndexOf('http://'), carry.lastIndexOf('https://'), 0) || carry.length;
    if (!cut) continue;
    yield replaceSignedStorageLinks(carry.slice(0, cut), count);
    carry = carry.slice(cut);
  }
  carry += decoder.decode();
  if (carry) yield replaceSignedStorageLinks(carry, count);
}
