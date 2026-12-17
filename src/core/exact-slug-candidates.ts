/**
 * Exact page-slug candidates for a path-shaped frontmatter value (#6701,
 * #6623), shared by `makeResolver` step 1 (link-extraction.ts) and the
 * `extract --source fs` resolver so the two gates cannot drift.
 */
import { slugifyPath, slugifySegment } from './sync.ts';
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
const UNSAFE_RAW_INPUT_RE = /[\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;
const SCHEME_OR_SOURCE_PREFIX_RE = /^[^/\s]+:/;
const UNSAFE_NFC_CANDIDATE_RE = /[\s:\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/;

function isUnsafeRawCandidate(value: string): boolean {
  if (UNSAFE_RAW_INPUT_RE.test(value) || SCHEME_OR_SOURCE_PREFIX_RE.test(value) || value.includes('://')) return true;
  return value.split('/').some(seg => seg === '..');
}

function isSafeNfcSlugCandidate(nfc: string): boolean {
  if (!nfc || nfc.startsWith('/') || nfc.endsWith('/') || !nfc.includes('/')) return false;
  if (UNSAFE_NFC_CANDIDATE_RE.test(nfc)) return false;
  return !nfc.split('/').some(seg => !seg || seg === '.' || seg === '..');
}

export function exactSlugCandidates(value: string): string[] {
  if (!value.includes('/') || isUnsafeRawCandidate(value)) return [];
  const candidates = EXACT_SLUG_SHAPE_RE.test(value) && isSafeNfcSlugCandidate(value) ? [value] : [];
  const nfc = normalizeSlug(value.replace(/\.md$/i, ''));
  if (isSafeNfcSlugCandidate(nfc) && !candidates.includes(nfc)) candidates.push(nfc);
  const minted = slugifyPath(value);
  if (isSafeNfcSlugCandidate(minted) && !candidates.includes(minted)) candidates.push(minted);
  return candidates;
}

export const RESOLVER_EXACT_SUPERSEDES = Symbol.for('gbrain.resolverExactSupersedes');
export type ExactSupersedesFn = (name: string) => Promise<string | null>;

/** Exact slug candidates (including single-segment root slugs) for default supersedes resolution. */
export function exactSupersedesCandidates(value: string): string[] {
  const trimmed = value.trim();
  if (!trimmed || isUnsafeRawCandidate(trimmed)) return [];
  if (trimmed.includes('/')) return exactSlugCandidates(trimmed);
  if (/\s/.test(trimmed) || trimmed === '.' || trimmed === '..') return [];
  const stripped = trimmed.replace(/\.md$/i, '');
  return [...new Set([normalizeSlug(stripped), slugifySegment(stripped)].filter(s => Boolean(s) && s !== '.' && s !== '..'))];
}

export async function resolveExactSupersedesTarget(
  name: string,
  cache: Map<string, string | null>,
  sourceId: string | undefined,
  getPage: (slug: string, src?: string) => Promise<unknown>,
  resolveSlugWithAlias?: (slug: string, src: string) => Promise<string>,
): Promise<string | null> {
  if (!name || typeof name !== 'string') return null;
  const trimmed = name.trim();
  if (!trimmed) return null;
  const exactKey = `\u0000exact:\u0000${trimmed}`;
  if (cache.has(exactKey)) return cache.get(exactKey)!;
  for (const candidate of exactSupersedesCandidates(trimmed)) {
    if (await getPage(candidate, sourceId)) { cache.set(exactKey, candidate); return candidate; }
    if (resolveSlugWithAlias) {
      const canonical = await resolveSlugWithAlias(candidate, sourceId ?? 'default');
      if (canonical !== candidate && await getPage(canonical, sourceId ?? 'default')) {
        cache.set(exactKey, canonical);
        return canonical;
      }
    }
  }
  cache.set(exactKey, null);
  return null;
}
