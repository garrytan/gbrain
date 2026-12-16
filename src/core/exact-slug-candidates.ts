/**
 * Exact page-slug candidates for a path-shaped frontmatter value (#6701,
 * #6623), shared by `makeResolver` step 1 (link-extraction.ts) and the
 * `extract --source fs` resolver so the two gates cannot drift.
 */
import { slugifyPath } from './sync.ts';
import { normalizeSlug } from './utils.ts';

/** A value already in page-slug shape: lowercase alnum start, then alnum, `/`, `_`, `.`, `-`. */
export const EXACT_SLUG_SHAPE_RE = /^[a-z0-9][a-z0-9/_.-]*$/;

/**
 * The exact page slugs a path-shaped frontmatter value can name, in lookup
 * order: the value itself when it is slug-shaped (`companies/acme.io`,
 * `90-people/nicolai`), then `slugifyPath(value)`, the slug sync mints for
 * that file path (`sources/voice/2030-01-01 1200 Call with Mira` →
 * `sources/voice/2030-01-01-1200-call-with-mira`; strips `.md`). Values
 * without `/` get none: bare names go through the dir-hint and fuzzy steps.
 */
const UNSAFE_RAW_INPUT_RE = /[:\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const UNSAFE_NFC_CANDIDATE_RE = /[\s:\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

function isSafeNfcSlugCandidate(nfc: string): boolean {
  if (!nfc || nfc.startsWith('/') || nfc.endsWith('/') || !nfc.includes('/')) return false;
  if (UNSAFE_NFC_CANDIDATE_RE.test(nfc)) return false;
  return !nfc.split('/').some(seg => !seg || seg === '.' || seg === '..');
}

export function exactSlugCandidates(value: string): string[] {
  if (!value.includes('/') || UNSAFE_RAW_INPUT_RE.test(value)) return [];
  const candidates = EXACT_SLUG_SHAPE_RE.test(value) && isSafeNfcSlugCandidate(value) ? [value] : [];
  const nfc = normalizeSlug(value.replace(/\.md$/i, ''));
  if (isSafeNfcSlugCandidate(nfc) && !candidates.includes(nfc)) candidates.push(nfc);
  const minted = slugifyPath(value);
  if (isSafeNfcSlugCandidate(minted) && !candidates.includes(minted)) candidates.push(minted);
  return candidates;
}
