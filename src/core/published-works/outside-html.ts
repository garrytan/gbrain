/**
 * Outside HTML to plain text for published works (#13206). Only a `<` that opens a well-formed tag is markup; any other is
 * text the author wrote (`< 10 ms`, `Map<string, User>`) and stays. A tag shown as text (`&lt;details&gt;`) keeps its words
 * with the `<` written `&lt;`, so no live tag reaches a page.
 */
import { htmlToText } from '../google/google-render.ts';

/** From the character after `<` to the closing `>`. It never crosses another `<`, so scanning stays linear, and a `>` that ends an arrow (`->`, `=>`) closes no tag. */
const TAG_BODY = String.raw`(?:\/?[A-Za-z][\w:.-]*(?:[\s/](?:"[^"<]*"|'[^'<]*'|[^<>"'])*)?(?<![-=])>|![A-Za-z][^<>]*>|\?[^<>]*>)`;
const TEXT_LT_RE = new RegExp(`<(?!${TAG_BODY})`, 'g');
const TAG_RE = new RegExp(`<${TAG_BODY}`, 'g');
const TAG_SHAPED_LT_RE = /<(?=\/?[A-Za-z][\w:.-]*(?:[\s/>]|$)|[!?/][A-Za-z[-])/g;

/** Safely decode ONLY predefined XML entities + valid Unicode numeric char refs (no DOCTYPE/XXE). */
export function decodeSafeXmlEntities(raw: string): string {
  if (!raw) return '';
  return raw
    .replace(/&#x([0-9a-fA-F]{1,6});/g, (_m, hex: string) => safeCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#(\d{1,7});/g, (_m, dec: string) => safeCodePoint(Number.parseInt(dec, 10)))
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&nbsp;', ' ')
    .replaceAll('&mdash;', '—')
    .replaceAll('&ndash;', '–')
    .replaceAll('&hellip;', '…')
    .replaceAll('&amp;', '&');
}

function safeCodePoint(n: number): string {
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return '';
  if (n >= 0xd800 && n <= 0xdfff) return '';
  return String.fromCodePoint(n);
}

/**
 * `text` with every span from an `open` to a `close` match (both global) replaced by `cut`; an opening with no close stays. A
 * feed is outside input, so this is linear where `open[\s\S]*?close` rescans the text for every opening that has no close.
 */
export function replaceSpans(text: string, open: RegExp, close: RegExp, cut: (inner: string) => string): string {
  let out = '', done = 0;
  open.lastIndex = 0;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    const from = close.lastIndex = open.lastIndex;
    const end = close.exec(text);
    if (!end) break;
    out += text.slice(done, m.index) + cut(text.slice(from, end.index));
    open.lastIndex = done = close.lastIndex;
  }
  return out + text.slice(done);
}

const UNSEEN_SPANS: ReadonlyArray<readonly [RegExp, RegExp]> = [
  [/<!--/g, /-->/g], [/<script(?=[\s/>])/gi, /<\/script>/gi], [/<style(?=[\s/>])/gi, /<\/style>/gi], [/<head(?=[\s/>])/gi, /<\/head>/gi],
];
/** What is left of them has no closing tag: renamed, so htmlToText drops the tag without looking for one each time. */
const UNCLOSED_RE = /<(?=style|script|head)/gi;

const TAG_NAME_RE = /<[A-Za-z][\w:.-]*/g;
const ATTRIBUTE_RE = /\s+[^\s<>"'=/]+(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s<>"']+))?/y;
const TAG_END_RE = /\s*\/?>/y;

/** The `<` and `>` inside a tag's quoted attribute values as references, so none of them starts or ends a tag. */
function escapeAttributeValues(html: string): string {
  let out = '', done = 0;
  TAG_NAME_RE.lastIndex = 0;
  for (let m = TAG_NAME_RE.exec(html); m; m = TAG_NAME_RE.exec(html)) {
    let at = TAG_NAME_RE.lastIndex;
    for (ATTRIBUTE_RE.lastIndex = at; ATTRIBUTE_RE.test(html);) at = ATTRIBUTE_RE.lastIndex;
    TAG_END_RE.lastIndex = at;
    if (at === TAG_NAME_RE.lastIndex || !TAG_END_RE.test(html)) continue;
    out += html.slice(done, m.index + 1) + html.slice(m.index + 1, at).replace(/[<>]/g, c => (c === '<' ? '&lt;' : '&gt;'));
    TAG_NAME_RE.lastIndex = done = at;
  }
  return out + html.slice(done);
}

/** The words of an HTML fragment: tags, scripts, styles and comments removed, entities decoded, no live tag left. */
export function plainTextFromHtml(html: string): string {
  const seen = UNSEEN_SPANS.reduce((text, [open, close]) => replaceSpans(text, open, close, () => ''), html);
  const words = escapeAttributeValues(seen).replaceAll('<!--', '&lt;!--').replace(TEXT_LT_RE, '&lt;').replace(UNCLOSED_RE, '<x');
  return decodeSafeXmlEntities(htmlToText(words)).replace(TAG_SHAPED_LT_RE, '&lt;');
}

/** Plain text without the tags in it; nothing is decoded and no line is joined. */
export function stripHtmlTags(text: string): string {
  return text.replace(TAG_RE, '');
}
