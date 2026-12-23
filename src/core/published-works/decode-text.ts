/** #13360: the text of a feed, an article page or a caption track in the character set it is written in. */
import { isUtf8 } from 'node:buffer';

const decoder = (label: string): TextDecoder | null => {
  try { return new TextDecoder(label); } catch { return null; }
};

/** The charset the response declares: its header, else the document's own XML declaration or meta tag. */
function declaredCharset(body: Buffer, contentType: string): string | null {
  const head = body.subarray(0, 4096).toString('latin1');
  return (/charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)
    ?? /^[\s\u00ef\u00bb\u00bf]*<\?xml[^>]*\bencoding\s*=\s*["']([\w.:-]+)/i.exec(head)
    ?? /<meta\b[^>]*\bcharset\s*=\s*["']?([\w.:-]+)/i.exec(head))?.[1] ?? null;
}

/** Whether bytes that are not all valid UTF-8 are UTF-8 with a few damaged ones, rather than another character set. */
function mostlyUtf8(text: string): boolean {
  const damaged = text.split('\ufffd').length - 1;
  const intact = (text.match(/[^\x00-\x7f\ufffd]/g) ?? []).length;
  return intact > damaged;
}

/**
 * UTF-8 wins over a label that says otherwise when the bytes are UTF-8: servers often send a wrong default label, and text
 * in another character set is practically never valid UTF-8. Bytes with no usable label read as Windows-1252, as browsers do.
 */
export function decodeResponseText(res: { body: Uint8Array; headers: { get(name: string): string | null } }): string {
  const body = Buffer.from(res.body.buffer, res.body.byteOffset, res.body.byteLength);
  if (body[0] === 0xff && body[1] === 0xfe) return new TextDecoder('utf-16le').decode(body);
  if (body[0] === 0xfe && body[1] === 0xff) return new TextDecoder('utf-16be').decode(body);
  const utf8 = body.toString('utf8');
  if (isUtf8(body)) return utf8;
  const declared = declaredCharset(body, res.headers.get('content-type') ?? '');
  if (mostlyUtf8(utf8)) return utf8;
  const named = declared ? decoder(declared) : null;
  return (named && named.encoding !== 'utf-8' ? named : new TextDecoder('windows-1252')).decode(body);
}
