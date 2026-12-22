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
const LIBRARY_SLUG_ARGUMENT_RE = new RegExp(String.raw`\blibrary_slug\\*["']?\s*:\s*\\*["'](${SLUG})`, 'g');
const LIBRARIES_ARGUMENT_RE = /\blibraries\\*["']?\s*:\s*(?:\[([\s\\"',a-z0-9_-]*)\]|\\*["']([a-z0-9_,\s-]+)\\*["'])/g;
const LIBRARIES_FLAG_RE = /--libraries(?:=|\s+)\\*["']?([a-z0-9][a-z0-9_,-]*)/g;

/** Libraries the arguments of a gbrain call name: `libraries`, `library_pins` or a citation id. */
export function librarySlugsInArguments(text: string): string[] {
  const found = new Set(extractLibrarySlugsFromText(text));
  for (const m of text.matchAll(LIBRARY_SLUG_ARGUMENT_RE)) found.add(m[1]!);
  for (const re of [LIBRARIES_ARGUMENT_RE, LIBRARIES_FLAG_RE]) {
    for (const m of text.matchAll(re)) for (const slug of (m[1] ?? m[2] ?? '').match(/[a-z0-9][a-z0-9_-]{0,63}/g) ?? []) found.add(slug);
  }
  return [...found];
}

/** Matches a JSON field, never the same words inside a quoted page: there the quotes are escaped. */
const LIBRARY_SLUG_FIELD_RE = new RegExp(String.raw`"library_slug"\s*:\s*"(${SLUG})"`, 'g');
/** Rows of `gbrain library list`, and the first line of `gbrain library status`. */
const LIBRARY_ROW_RE = new RegExp(String.raw`^(${SLUG})\t[a-z0-9_-]+\t[^\t\n]+\t[a-z_]+\t`, 'gm');
const LIBRARY_STATUS_RE = new RegExp(String.raw`^Library "(${SLUG})" \(`, 'g');

/**
 * Libraries one text of a gbrain result reports on, excerpt or not: its evidence block,
 * `library_evidence`, or a library list. A page that merely quotes these formats is not counted.
 */
export function librarySlugsInResult(text: string): string[] {
  const found = new Set<string>();
  const block = text.startsWith(LIBRARY_EVIDENCE_BLOCK_HEADER) ? 0 : text.indexOf(`\n${LIBRARY_EVIDENCE_BLOCK_HEADER}\n`);
  if (block >= 0) for (const slug of librarySlugsInArguments(text.slice(block))) found.add(slug);
  const fields = /^\s*\{/.test(text) ? [LIBRARY_SLUG_FIELD_RE] : [LIBRARY_ROW_RE, LIBRARY_STATUS_RE];
  for (const re of fields) for (const m of text.matchAll(re)) found.add(m[1]!);
  return [...found];
}
