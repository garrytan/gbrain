/**
 * GST-4224: exported files never carry a signed storage link. A signed link (a Supabase `/object/sign/` URL and its
 * `token=`, an S3 SigV4 or SigV2 presigned URL, a Google Cloud Storage signed URL, an Azure SAS URL, a CDN-signed URL)
 * holds a short-lived credential in its query string and stops working within hours, so export writes the object's
 * stable reference instead: `supabase://<bucket>/<path>`, `s3://<bucket>/<key>` or `gs://<bucket>/<key>`, the form
 * `gbrain files upload` records as a pointer's target, and otherwise the link without its query string and fragment.
 * A fresh link comes from `gbrain files signed-url <path>` when someone needs to open the object.
 */

/** A URL runs to the first character that ends a link in Markdown, HTML, YAML or JSON text. */
const URL_RE = /https?:\/\/[^\s<>"'`()[\]{}\\]+/gi;
/** A character no URL_RE match holds, so text may be cut right after one without splitting a link. */
const LINK_END = /[\s<>"'`()[\]{}\\]/;
/** Query parameters that carry a signature or a credential (`&amp;` in HTML-escaped text ends in `;`). */
const SIGNED_PARAM = /[?&;](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|X-Goog-Signature|X-Goog-Credential|Signature|AWSAccessKeyId|GoogleAccessId|Key-Pair-Id|sig)=/i;
const SUPABASE_SIGNED_PATH = /\/storage\/v1\/object\/(?:upload\/)?sign\/([^/?#]+)\/([^?#]+)/i;
/** A streamed segment that holds no link end yet is held back up to this many characters. */
const STREAM_CARRY_MAX = 64 * 1024;

export interface StableRefCount { replaced: number }

/** The stable reference for one URL, or null when it is not a signed storage link. */
export function stableStorageRef(url: string): string | null {
  const supabase = url.match(SUPABASE_SIGNED_PATH);
  if (supabase) return `supabase://${supabase[1]}/${supabase[2]}`;
  if (!SIGNED_PARAM.test(url)) return null;
  let parsed: URL;
  try { parsed = new URL(url.replace(/&amp;/g, '&')); } catch { return url.replace(/[?#].*$/s, ''); }
  const host = parsed.hostname.toLowerCase();
  const parts = parsed.pathname.split('/').filter(Boolean);
  const unsigned = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  const s3Style = /[?&;]X-Amz-|[?&;]AWSAccessKeyId=/i.test(url);
  const gcsStyle = /[?&;]X-Goog-|[?&;]GoogleAccessId=/i.test(url);
  if (!s3Style && !gcsStyle) return unsigned;
  const scheme = gcsStyle ? 'gs' : 's3';
  const virtual = host.match(gcsStyle ? /^(.+)\.storage\.googleapis\.com$/ : /^(.+?)\.s3[.-]/);
  if (virtual && parts.length) return `${scheme}://${virtual[1]}/${parts.join('/')}`;
  if (!virtual && parts.length > 1) return `${scheme}://${parts[0]}/${parts.slice(1).join('/')}`;
  return unsigned;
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
