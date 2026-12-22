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

const NAMED: Record<string, string> = { lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', mdash: '—', ndash: '–', hellip: '…', amp: '&' };

/** Safely decode ONLY predefined XML entities + valid Unicode numeric char refs (no DOCTYPE/XXE), each once: `&amp;lt;` is the text `&lt;`. */
export function decodeSafeXmlEntities(raw: string): string {
  if (!raw) return '';
  return raw.replace(/&(?:#x([0-9a-fA-F]{1,6})|#(\d{1,7})|(lt|gt|quot|apos|nbsp|mdash|ndash|hellip|amp));/g,
    (_m, hex?: string, dec?: string, name?: string) =>
      (name ? NAMED[name] : safeCodePoint(hex ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10))));
}

function safeCodePoint(n: number): string {
  if (!Number.isFinite(n) || n <= 0 || n > 0x10ffff) return '';
  if (n >= 0xd800 && n <= 0xdfff) return '';
  return String.fromCodePoint(n);
}

/**
 * `text` with every span from an `open` match to its `close` replaced by `cut`; an opening with no close stays. A feed is outside
 * input, so this is linear where `open[\s\S]*?close` rescans the rest of the text for every opening that has none.
 */
export function replaceSpans(text: string, open: RegExp, close: (opened: string) => string, cut: (inner: string) => string): string {
  const scan = new RegExp(open, 'gi'), unclosed = new Set<string>();
  let out = '', done = 0;
  for (let m = scan.exec(text); m; m = scan.exec(text)) {
    const end = close(m[0]).toLowerCase();
    if (unclosed.has(end)) continue;
    const closing = new RegExp(end.replace(/[[\]]/g, '\\$&'), 'gi');
    closing.lastIndex = scan.lastIndex;
    const found = closing.exec(text);
    if (!found) { unclosed.add(end); continue; }
    out += text.slice(done, m.index) + cut(text.slice(scan.lastIndex, found.index));
    scan.lastIndex = done = closing.lastIndex;
  }
  return out + text.slice(done);
}

/** What is left of them has no closing tag: renamed, so htmlToText drops the tag without looking for one each time. */
const UNCLOSED_RE = /<(?=style|script|head)/gi;
const ATTRIBUTE_VALUE_RE = /=\s*(?:"[^"]*"|'[^']*')/g;

/** The words of an HTML fragment: tags, scripts, styles and comments removed, entities decoded, no live tag left. */
export function plainTextFromHtml(html: string): string {
  const words = replaceSpans(replaceSpans(html, /<!--/, () => '-->', () => ''), /<(?:style|script|head)(?=[\s/>])/, tag => `</${tag.slice(1)}>`, () => '')
    .replace(ATTRIBUTE_VALUE_RE, value => value.replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  return decodeSafeXmlEntities(htmlToText(words.replaceAll('<!--', '&lt;!--').replace(TEXT_LT_RE, '&lt;').replace(UNCLOSED_RE, '<x'))).replace(TAG_SHAPED_LT_RE, '&lt;');
}

/** Plain text without the tags in it; nothing is decoded and no line is joined. */
export function stripHtmlTags(text: string): string {
  return text.replace(TAG_RE, '');
}
