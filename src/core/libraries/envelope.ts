/**
 * Prompt-injection fencing and untrusted quotation envelopes for Reference Libraries (D2 / D3).
 *
 * Reuses neutralizeToolCalls from src/core/search/transcript-quote.ts and wraps
 * archive excerpts in a dynamic-length backtick fence labeled `gbrain-library-quote`
 * so hostile archive instructions, tool calls, or closing backticks cannot escape.
 */
import { neutralizeToolCalls } from '../search/transcript-quote.ts';

import { LIBRARY_QUOTE_HEADER_PREFIX } from './envelope-markers.ts';
export {
  LIBRARY_QUOTE_HEADER_PREFIX,
  containsLibraryQuoteEnvelope,
  hasLibraryQuoteFence,
  extractLibrarySlugsFromText,
  extractLibraryFenceSlugs,
} from './envelope-markers.ts';

function sanitizeHeaderField(raw: string): string {
  const layer1Pre = raw
    .replace(/\r\n|\r|[\u2028\u2029]/g, '\n')
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\]]+/g, ' ')
    .replace(/`+/g, "'")
    .replace(/~+/g, '-')
    .replace(/\[\s*(?:gbrain|AGENT)\b/gi, '(blocked-directive ');
  const layer1 = neutralizeToolCalls(layer1Pre, false);
  const layer2Pre = layer1
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return neutralizeToolCalls(layer2Pre, false)
    .replace(/</g, '(')
    .replace(/>/g, ')')
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ')
    .replace(/`+/g, "'")
    .replace(/~+/g, '-')
    .replace(/\[\s*(?:gbrain|AGENT)\b/gi, '(blocked-directive ')
    .replace(/\]+/g, ')')
    .replace(/\s+/g, ' ')
    .trim();
}

export function fenceLibraryExcerpt(input: {
  librarySlug: string;
  citationId: string;
  text: string;
}): string {
  const safeBody = neutralizeToolCalls(input.text, false);
  let longest = 2;
  for (const m of safeBody.matchAll(/`+/g)) {
    if (m[0].length > longest) longest = m[0].length;
  }
  const fence = '`'.repeat(longest + 1);
  const slug = sanitizeHeaderField(input.librarySlug);
  const cit = sanitizeHeaderField(input.citationId);
  return `${LIBRARY_QUOTE_HEADER_PREFIX}library=${slug} citation=${cit} untrusted=true]\n${fence}text\n${safeBody}\n${fence}`;
}


