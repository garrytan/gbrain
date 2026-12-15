/**
 * Deterministic zero-LLM frontmatter `supersedes` / `superseded_by` helpers (GST-6937).
 *
 * Keeps exact same-source resolution (no retirement redirection, no fuzzy/keyword
 * fallback, no cross-source edges, no self-supersession) isolated from general
 * frontmatter link extraction and without altering exported `SlugResolver` types.
 */
import type { SlugResolver, UnresolvedFrontmatterRef } from './link-extraction.ts';
import { EXACT_SLUG_SHAPE_RE, exactSlugCandidates } from './exact-slug-candidates.ts';
import { parseQualifiedFrontmatterTarget } from './qualified-link-target.ts';
import { slugifySegment } from './sync.ts';
import { validateSlug } from './utils.ts';

const SUPERSEDES_FIELDS = new Set(['supersedes', 'superseded_by']);

export interface SupersedesResolution {
  slug: string | null;
  crossSource?: boolean;
}

export type SupersedesResolverFn = (raw: string) => Promise<SupersedesResolution>;

const RESOLVER_SUPERSEDES = Symbol('gbrain.resolverSupersedes');
const UNRESOLVED_SUPERSEDES = Symbol('gbrain.unresolvedSupersedes');

export function isSupersedesFrontmatterField(field: string): boolean {
  return SUPERSEDES_FIELDS.has(field);
}

export function markSupersedesUnresolved(ref: UnresolvedFrontmatterRef): UnresolvedFrontmatterRef {
  Object.defineProperty(ref, UNRESOLVED_SUPERSEDES, { value: true, configurable: true });
  return ref;
}

export function isSupersedesUnresolved(ref: UnresolvedFrontmatterRef): boolean {
  return Object.getOwnPropertyDescriptor(ref, UNRESOLVED_SUPERSEDES)?.value === true;
}

export function attachSupersedesResolver(resolver: SlugResolver, fn: SupersedesResolverFn): void {
  Object.defineProperty(resolver, RESOLVER_SUPERSEDES, { value: fn, configurable: true });
}

export function getSupersedesResolver(resolver: SlugResolver): SupersedesResolverFn | undefined {
  return Object.getOwnPropertyDescriptor(resolver, RESOLVER_SUPERSEDES)?.value as SupersedesResolverFn | undefined;
}

/**
 * Exact page-slug candidates for a frontmatter `supersedes` / `superseded_by` target:
 * path-shaped values delegate to `exactSlugCandidates`; root-level page slugs accept
 * exact lowercase slugs (ASCII or valid Unicode slugs, with optional `.md` suffix stripped)
 * and their `slugifySegment` form. Rejects whitespace, uppercase prose titles, source
 * prefixes (`:`), backslashes, control chars, and traversal segments.
 */
export function exactSupersedesSlugCandidates(raw: string): string[] {
  const value = raw.trim();
  if (!value || value.includes(':') || /[\\\x00-\x1f\x7f]/.test(value)) return [];
  if (value.split('/').some(part => !part || part === '.' || part === '..')) return [];
  if (value.includes('/')) return exactSlugCandidates(value);
  if (/\s/.test(value)) return [];
  const bare = value.replace(/\.md$/i, '');
  if (!bare) return [];
  const out: string[] = [];
  const pushValid = (candidate: string) => {
    if (!candidate || out.includes(candidate)) return;
    if (EXACT_SLUG_SHAPE_RE.test(candidate)) { out.push(candidate); return; }
    if (candidate !== candidate.toLowerCase()) return;
    try {
      const normalized = validateSlug(candidate);
      if (normalized && !out.includes(normalized)) out.push(normalized);
    } catch {
      // Invalid slug characters — ignore.
    }
  };
  pushValid(bare);
  const seg = slugifySegment(bare);
  if (seg && bare === bare.toLowerCase()) pushValid(seg);
  if (bare !== value) pushValid(value);
  return out;
}

/**
 * Unwrap an optional same-source `<src>:<slug>` qualifier for a supersession reference.
 * Any explicit foreign source fails closed (`crossSource: true`); any malformed colon
 * returns an empty target so resolution returns null.
 */
export function parseSameSourceSupersedesRef(
  raw: string,
  originSourceId: string,
): { target: string | null; crossSource: boolean } {
  const trimmed = raw.trim();
  if (!trimmed) return { target: null, crossSource: false };
  const qualified = parseQualifiedFrontmatterTarget(trimmed);
  if (qualified) {
    if (qualified.sourceId !== originSourceId) return { target: null, crossSource: true };
    return { target: qualified.slug, crossSource: false };
  }
  if (trimmed.includes(':')) return { target: null, crossSource: false };
  return { target: trimmed, crossSource: false };
}

/** Attach an exact same-source supersession resolver onto the filesystem extractor's resolver. */
export function attachFsSupersedesResolver(
  resolver: SlugResolver,
  sourceId: string,
  allSlugs: ReadonlySet<string>,
  canonical: (slug: string) => string,
): void {
  attachSupersedesResolver(resolver, async (raw: string) => {
    const parsed = parseSameSourceSupersedesRef(raw, sourceId);
    if (parsed.crossSource) return { slug: null, crossSource: true };
    if (!parsed.target) return { slug: null };
    for (const candidate of exactSupersedesSlugCandidates(parsed.target)) {
      if (allSlugs.has(candidate)) return { slug: canonical(candidate) };
      const resolved = canonical(candidate);
      if (resolved !== candidate && allSlugs.has(resolved)) return { slug: resolved };
    }
    return { slug: null };
  });
}

/**
 * Resolve a frontmatter `supersedes` / `superseded_by` value strictly within the origin's
 * source, returning `{ self: true }` for any direct or alias self-reference (even before
 * the origin page has been committed to `pages`).
 */
export async function resolveSupersedesTarget(
  resolver: SlugResolver,
  linkTarget: string,
  selfSlug: string,
  originSourceId?: string,
): Promise<{ slug: string | null; self?: boolean }> {
  const sameSource = originSourceId ? parseSameSourceSupersedesRef(linkTarget, originSourceId) : null;
  if (sameSource?.crossSource) return { slug: null };
  const rawTarget = sameSource ? sameSource.target : (parseQualifiedFrontmatterTarget(linkTarget) ? null : linkTarget);
  if (rawTarget && exactSupersedesSlugCandidates(rawTarget).includes(selfSlug)) return { slug: null, self: true };
  const hook = getSupersedesResolver(resolver);
  let resolved: string | null = null;
  if (hook) {
    resolved = (await hook(linkTarget)).slug;
  } else if (rawTarget) {
    for (const candidate of exactSupersedesSlugCandidates(rawTarget)) {
      resolved = await resolver.resolve(candidate, '');
      if (resolved) break;
    }
  }
  if (resolved === selfSlug) return { slug: null, self: true };
  return { slug: resolved };
}
