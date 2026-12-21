/**
 * Reference-library marker & promotion guards for PR 1 (Core Reference Libraries).
 *
 * Used by:
 * - `src/core/verbs.ts` / `src/core/ops/facts.ts` (pre-`unquoteFactText` guard preventing
 *   reference-library excerpts and `cit:v1:` IDs from silently entering personal `remember` facts)
 * - `src/core/eval-capture.ts` (excluding library-tainted queries from personal eval capture)
 *
 * Cross-surface session taint & pre-prompt revocation scrubbing for hooks, ContextEngine,
 * Memorable, compaction, dream, and conversation archiving land in follow-up PR 2.
 */
import {
  containsLibraryRenderBlock,
  extractLibraryFenceSlugs,
  hasLibraryQuoteFence,
} from './envelope-markers.ts';

const CITATION_ID_GLOBAL_RE = /\bcit:v1:([a-z0-9][a-z0-9_-]{0,63}):[0-9a-f]{16}:[a-z0-9][a-z0-9._-]{0,63}:[^\s#]+#(?:raw_bytes=\d+-\d+|frame_bytes=\d+-\d+;inner=\d+-\d+|stream_prefix=\d+;inner=\d+-\d+);slice=[0-9a-f]{16}(?:;[a-z]+=[A-Za-z0-9._:/%+-]+)*/g;
const LIBRARY_EVIDENCE_KEY_RE = /\\?"library_evidence\\?"\s*:\s*\{/;
const LIBRARY_PINS_KEY_RE = /(?:\\?"library_pins\\?"|(?:^|\n)library_pins)\s*:\s*\[/;
const LIBRARY_LIST_PAYLOAD_RE = /\\?"libraries\\?"\s*:\s*\[\s*\{/;
const LIBRARY_SLUG_JSON_RE = /\\?"library_slug\\?"\s*:\s*\\?"([a-z0-9][a-z0-9_-]{0,63})\\?"/g;

/**
 * True if arbitrary text contains library quotation fences, `cit:v1:` IDs, or
 * `library_evidence`/`library_pins` payloads. Deliberately does NOT match bare prose
 * mentions of tool names like `library_list` / `library_cite`.
 */
export function isLibraryTaintedText(text: string): boolean {
  if (!text) return false;
  if (hasLibraryQuoteFence(text)) return true;
  if (containsLibraryRenderBlock(text)) return true;
  CITATION_ID_GLOBAL_RE.lastIndex = 0;
  if (CITATION_ID_GLOBAL_RE.test(text)) return true;
  if (LIBRARY_EVIDENCE_KEY_RE.test(text)) return true;
  if (LIBRARY_PINS_KEY_RE.test(text)) return true;
  return false;
}

/**
 * Extract every distinct `library_slug` referenced in text via quote fences, `cit:v1:` IDs, or JSON payloads.
 */
export function extractLibrarySlugsFromText(text: string): string[] {
  if (!text) return [];
  const slugs = new Set<string>(extractLibraryFenceSlugs(text));
  CITATION_ID_GLOBAL_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = CITATION_ID_GLOBAL_RE.exec(text)) !== null) {
    if (m[1]) slugs.add(m[1]);
  }
  if (
    LIBRARY_EVIDENCE_KEY_RE.test(text)
    || LIBRARY_PINS_KEY_RE.test(text)
    || LIBRARY_LIST_PAYLOAD_RE.test(text)
    || hasLibraryQuoteFence(text)
    || containsLibraryRenderBlock(text)
  ) {
    LIBRARY_SLUG_JSON_RE.lastIndex = 0;
    while ((m = LIBRARY_SLUG_JSON_RE.exec(text)) !== null) {
      if (m[1]) slugs.add(m[1]);
    }
  }
  return [...slugs].sort();
}

/**
 * Pre-`unquoteFactText` guard for `remember` (D3 / Clarification #3).
 *
 * `unquoteFactText()` in `verbs.ts` normally strips quote fences so copied personal recall
 * can be saved. Reference library excerpts MUST NEVER silently slip through `unquoteFactText`
 * into personal facts. Call this on the RAW `p.fact` BEFORE `unquoteFactText`.
 *
 * Returns `{ blocked: true, slugs }` unless `explicitPromotion === true` with non-empty provenance.
 */
export function checkLibraryFactPromotion(
  rawFactText: string,
  opts?: { explicitPromotion?: boolean; provenance?: string },
): { blocked: boolean; slugs: string[]; reason?: string } {
  const provText = typeof opts?.provenance === 'string' ? opts.provenance : '';
  if (!rawFactText && !provText) return { blocked: false, slugs: [] };
  const hasFence = hasLibraryQuoteFence(rawFactText) || hasLibraryQuoteFence(provText);
  const slugs = [...new Set([...extractLibrarySlugsFromText(rawFactText), ...extractLibrarySlugsFromText(provText)])];
  if (!hasFence && slugs.length === 0) return { blocked: false, slugs: [] };

  if (opts?.explicitPromotion === true && provText.trim().length > 0) {
    return { blocked: false, slugs };
  }
  return {
    blocked: true,
    slugs,
    reason: 'Reference library excerpts cannot be silently saved into personal memory. Keep them as library citations or pass explicit promotion provenance only when the user asks to save a verified excerpt.',
  };
}
