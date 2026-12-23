/**
 * Pure, zero-dependency markers for Reference Library untrusted quotation envelopes
 * and model-visible evidence blocks.
 *
 * Kept separate from `envelope.ts` (which imports `neutralizeToolCalls` from
 * `../search/transcript-quote.ts`) so lightweight Node-bundled consumers like the
 * slim OpenClaw ContextEngine plugin never pull server-side search/minion modules.
 */

export const LIBRARY_QUOTE_HEADER_PREFIX = '[gbrain-library-quote ';
export const LIBRARY_EVIDENCE_BLOCK_HEADER = '[gbrain reference_library_evidence]';
const LIBRARY_QUOTE_SLUG_RE = /\[gbrain-library-quote\s+library=([a-z0-9][a-z0-9_-]{0,63})/g;
const LIBRARY_COVERAGE_SLUG_RE = /\[coverage\s+library=([a-z0-9][a-z0-9_-]{0,63})\s+state=/g;
const LIBRARY_DEGRADED_SLUG_RE = /\[gbrain degraded:[^\]]*\blibrary=([a-z0-9][a-z0-9_-]{0,63})\]/g;
const LIBRARY_PINS_LINE_RE = /(?:^|\n)library_pins:\s*\[/;
const BARE_CIT_V1_SLUG_RE = /\bcit:v1:([a-z0-9][a-z0-9_-]{0,63}):[0-9a-f]{16}:[a-z0-9][a-z0-9._-]{0,63}:/g;

const LIBRARY_QUOTE_ENVELOPE_RE = /\[gbrain-library-quote\s+library=[a-z0-9][a-z0-9_-]{0,63}\b/;
const LIBRARY_EVIDENCE_RENDER_BLOCK_RE = /(?:^|[\n"\\])\[gbrain reference_library_evidence\](?:\\n|\n)/;

export function containsLibraryQuoteEnvelope(text: string): boolean {
  if (!text) return false;
  return LIBRARY_QUOTE_ENVELOPE_RE.test(text);
}
export const hasLibraryQuoteFence = containsLibraryQuoteEnvelope;

const LIBRARY_QUOTE_BLOCK_RE = /\[gbrain-library-quote\s+library=[^\]\n]*\]\r?\n(`{3,})text\r?\n[\s\S]*?(?:\r?\n\1(?!`)|$(?![\s\S]))/g;
const LIBRARY_TEXT_LINE_RE = /^.*(?:\[gbrain-library-quote\s+library=|\bcit:v1:[a-z0-9]).*$\n?/gm;
/** What Markdown puts before a line of a quote or a list item. */
const MARGIN_RE = /^(?:[\s>]|[-*+]\s|\d+[.)]\s)*/;

/** The text without quoted library excerpts and without the lines that cite one, so nothing an archive says is read as a fact about the user. */
export function withoutLibraryText(text: string): string {
  if (!text || !(text.includes(LIBRARY_QUOTE_HEADER_PREFIX) || text.includes('cit:v1:'))) return text;
  return withoutReformattedQuotes(text.replace(LIBRARY_QUOTE_BLOCK_RE, '')).replace(LIBRARY_TEXT_LINE_RE, '');
}

/** Excerpts someone indented, put in a quote or a list, or spaced out. One that lost its fence ends at the next blank line. */
function withoutReformattedQuotes(text: string): string {
  if (!containsLibraryQuoteEnvelope(text)) return text;
  const lines = text.split('\n');
  const content = (i: number) => lines[i]!.replace(MARGIN_RE, '').trimEnd();
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!containsLibraryQuoteEnvelope(lines[i]!)) { kept.push(lines[i]!); continue; }
    let open = i + 1;
    while (open < lines.length && content(open) === '') open++;
    const fence = /(`{3,}|~{3,})\w*$/.exec(content(i))?.[1] ?? (open < lines.length ? /^(`{3,}|~{3,})/.exec(content(open))?.[1] : undefined);
    if (fence !== undefined) {
      const onHeader = /(`{3,}|~{3,})\w*$/.test(content(i));
      i = onHeader ? i + 1 : open + 1;
      const closes = (line: string) => line.length >= fence.length && line === fence[0]!.repeat(line.length);
      while (i < lines.length && !closes(content(i))) i++;
    } else if (content(i).startsWith(LIBRARY_QUOTE_HEADER_PREFIX)) {
      while (i + 1 < lines.length && content(i + 1) !== '') i++;
    }
  }
  return kept.join('\n');
}

/** Marks an excerpt served to a token, or for another person, whose access is not the host's own, with who could read it then (access-stamp.ts). */
export const readOverConnection = (excerpt: string, accessStamp?: string): string =>
  excerpt.replace(/^(\[gbrain-library-quote [^\]\n]*)\]/, (_, header: string) => `${header}${accessStamp ? ` access=${accessStamp}` : ''} reader=connection]`);
const CONNECTION_QUOTE_SLUG_RE = /\[gbrain-library-quote\s+library=([a-z0-9][a-z0-9_-]{0,63})\b[^\]\n]*?(?:\saccess=([^\s\]]*))?\sreader=connection\]/g;
/** The library of each such excerpt, with its access stamp as it arrived; a damaged one never holds. */
export const connectionQuotesInText = (text: string): Array<{ slug: string; stamp?: string }> =>
  [...text.matchAll(CONNECTION_QUOTE_SLUG_RE)].map((m) => ({ slug: m[1]!, ...(/\saccess\b/.test(m[0]) ? { stamp: m[2] ?? '' } : {}) }));

/** The same text with the quote marker of these libraries written so that it no longer counts as an excerpt. */
export const withoutQuoteMarker = (text: string, slugs: readonly string[]): string =>
  text.replace(LIBRARY_QUOTE_SLUG_RE, (whole, slug: string) => (slugs.includes(slug) ? whole.replace('[gbrain-library-quote', '[gbrain-library-quote:') : whole));

export function containsLibraryRenderBlock(text: string): boolean {
  if (!text) return false;
  return (
    LIBRARY_EVIDENCE_RENDER_BLOCK_RE.test(text)
    || LIBRARY_PINS_LINE_RE.test(text)
    || /\[coverage\s+library=[a-z0-9][a-z0-9_-]{0,63}\s+state=/.test(text)
    || /\[gbrain degraded:[^\]]*\blibrary=[a-z0-9][a-z0-9_-]{0,63}\]/.test(text)
  );
}

/** Extract all library slugs referenced via envelopes, rendered coverage/degraded blocks, or cit:v1: IDs. */
export function extractLibrarySlugsFromText(text: string): string[] {
  if (!text) return [];
  const found = new Set<string>();
  for (const m of text.matchAll(LIBRARY_QUOTE_SLUG_RE)) {
    if (m[1]) found.add(m[1]);
  }
  for (const m of text.matchAll(LIBRARY_COVERAGE_SLUG_RE)) {
    if (m[1]) found.add(m[1]);
  }
  for (const m of text.matchAll(LIBRARY_DEGRADED_SLUG_RE)) {
    if (m[1]) found.add(m[1]);
  }
  for (const m of text.matchAll(BARE_CIT_V1_SLUG_RE)) {
    if (m[1]) found.add(m[1]);
  }
  return [...found].sort();
}
export const extractLibraryFenceSlugs = extractLibrarySlugsFromText;

const SLUG = '[a-z0-9][a-z0-9_-]{0,63}';
const SLUGS_RE = new RegExp(SLUG, 'g');
const PIN_SLUG_RE = new RegExp(String.raw`"library_slug\\*"\s*:\s*\\*"(${SLUG})`, 'g');
/** `gbrain call query '{"libraries":["a","b"]}'`: the JSON key has quotes, so a question that mentions libraries doesn't match. */
const LIBRARIES_KEY_RE = /["']libraries\\*["']\s*:\s*(?:\[([^\]]*)\]|\\*["']([^"'\\]*))/g;
const LIBRARIES_FLAG_RE = /--libraries(?:=|\s+)(?:"([^"]*)"|'([^']*)'|([^\s"';|&)]+))/g;
const LIBRARY_VERB_RE = new RegExp(
  String.raw`\blibrary["']?\s+(?:index|status|grants?|revoke|disconnect|cache\s+(?:status|evict))((?:\s+["']?[^\s"';|&)]+["']?)+)`, 'g');
/** The installed command, a downloaded release binary such as `gbrain-linux-x64` or `gbrain.exe`, or the source entry point. */
export const BINARY_NAME = String.raw`(?:gbrain(?:-(?:linux|darwin|macos|windows)[\w-]*)?(?:\.exe)?|cli\.ts)`;
const COMMAND_RE = new RegExp(String.raw`(?:^|[^\w.-])${BINARY_NAME}(?![\w-])`);

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const slugsIn = (v: unknown): string[] => (typeof v === 'string' ? v.match(SLUGS_RE) ?? [] : Array.isArray(v) ? v.flatMap(slugsIn) : []);

function stringsIn(v: unknown): string[] {
  if (typeof v === 'string') return [v];
  return v && typeof v === 'object' ? Object.values(v).flatMap(stringsIn) : [];
}

/** Libraries a call's arguments name: `libraries`, `library_pins`, a citation id, or a gbrain command that names them. */
export function librarySlugsInArguments(args: unknown): string[] {
  let parsed = args;
  if (typeof args === 'string') {
    try {
      parsed = JSON.parse(args);
    } catch { // silent-read-ok: a plain command line, read as text below
      parsed = args;
    }
  }
  const texts = stringsIn(parsed);
  const found = new Set(texts.flatMap(extractLibrarySlugsFromText));
  if (isRecord(parsed)) {
    for (const slug of [...slugsIn(parsed.libraries), ...slugsIn(parsed.library_slug)]) found.add(slug);
    for (const m of JSON.stringify(parsed.library_pins ?? null).matchAll(PIN_SLUG_RE)) found.add(m[1]!);
  }
  // An argument list (["gbrain", "library", "status", "x"]) reads like the command it runs.
  for (const text of [...texts, texts.join(' ')]) {
    if (!COMMAND_RE.test(text)) continue;
    for (const re of [LIBRARIES_KEY_RE, LIBRARIES_FLAG_RE]) for (const m of text.matchAll(re)) for (const slug of slugsIn(m.slice(1).find((g) => g !== undefined))) found.add(slug);
    for (const m of text.matchAll(PIN_SLUG_RE)) found.add(m[1]!);
    for (const m of text.matchAll(LIBRARY_VERB_RE)) {
      const word = m[1]!.trim().split(/\s+/).map((w) => w.replace(/["']/g, '')).find((w) => !w.startsWith('-'));
      if (word && new RegExp(`^${SLUG}$`).test(word)) found.add(word);
    }
  }
  return [...found];
}

/** Matches a JSON field, never the same words inside a quoted page: there the quotes are escaped. */
const LIBRARY_SLUG_FIELD_RE = new RegExp(String.raw`"library_slug"\s*:\s*"(${SLUG})"`, 'g');
/** Rows of `gbrain library list`, whose fourth column is one of three words, and the first line of `gbrain library status`. */
const LIBRARY_ROW_RE = new RegExp(String.raw`^(${SLUG})\t[a-z0-9_.-]+\t[^\t\n]+\t(?:private|shared|grant_only)\t`, 'gm');
const LIBRARY_STATUS_RE = new RegExp(String.raw`^Library "(${SLUG})" \(`, 'g');

/**
 * Libraries one text of a gbrain result reports on, excerpt or not: its evidence block,
 * `library_evidence`, or a library list. A page that merely quotes these formats is not counted.
 */
export function librarySlugsInResult(text: string): string[] {
  const found = new Set<string>();
  const block = text.startsWith(LIBRARY_EVIDENCE_BLOCK_HEADER) ? 0 : text.indexOf(`\n${LIBRARY_EVIDENCE_BLOCK_HEADER}\n`);
  if (block >= 0) {
    const evidence = text.slice(block);
    for (const slug of [...extractLibrarySlugsFromText(evidence), ...[...evidence.matchAll(PIN_SLUG_RE)].map((m) => m[1]!)]) found.add(slug);
  }
  const fields = /^\s*[[{]/.test(text) ? [LIBRARY_SLUG_FIELD_RE] : [LIBRARY_ROW_RE, LIBRARY_STATUS_RE];
  for (const re of fields) for (const m of text.matchAll(re)) found.add(m[1]!);
  return [...found];
}

/** The status header or a JSON library field anywhere, also after other output or inside a JSON string. Looser than above: for deciding what not to store. */
const LIBRARY_MENTION_RE = new RegExp(String.raw`(?:^|\n)\s*Library "${SLUG}" (?:\(|\[|cache:|has no local cache)|"library_slug\\*"\s*:`);

export const mentionsLibrary = (text: string): boolean =>
  hasLibraryQuoteFence(text) || containsLibraryRenderBlock(text) || LIBRARY_MENTION_RE.test(text)
  || extractLibrarySlugsFromText(text).length > 0 || librarySlugsInResult(text).length > 0;
