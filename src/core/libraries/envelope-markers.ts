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
const SLUGS_RE = new RegExp(SLUG, 'g');
const PIN_SLUG_RE = new RegExp(String.raw`"library_slug\\*"\s*:\s*\\*"(${SLUG})`, 'g');
/** `gbrain call query '{"libraries":["a","b"]}'`: the JSON key has quotes, so a question that mentions libraries doesn't match. */
const LIBRARIES_KEY_RE = /["']libraries\\*["']\s*:\s*(?:\[([^\]]*)\]|\\*["']([^"'\\]*))/g;
const LIBRARIES_FLAG_RE = /--libraries(?:=|\s+)(?:"([^"]*)"|'([^']*)'|([^\s"';|&)]+))/g;
const LIBRARY_VERB_RE = new RegExp(
  String.raw`\blibrary["']?\s+(?:index|status|grants?|revoke|disconnect|cache\s+(?:status|evict))((?:\s+["']?[^\s"';|&)]+["']?)+)`, 'g');
const GBRAIN_COMMAND_RE = /(?:^|[^\w.-])(?:gbrain|cli\.ts)\b/;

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
    if (!GBRAIN_COMMAND_RE.test(text)) continue;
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
