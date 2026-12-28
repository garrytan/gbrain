/**
 * Source-qualified frontmatter link target parsing and exact resolution (`[[<src>:<slug>]]`).
 * Extracted from link-extraction.ts to keep cross-source exact resolution isolated and testable.
 */
import type { BrainEngine } from './engine.ts';
import { isValidSourceId } from './source-id.ts';

export interface QualifiedFrontmatterTarget {
  sourceId: string;
  slug: string;
}

/** Parse an explicitly source-qualified frontmatter target `<source_id>:<slug>`, or null if unqualified/invalid. */
export function parseQualifiedFrontmatterTarget(value: string): QualifiedFrontmatterTarget | null {
  const trimmed = value.trim();
  const colon = trimmed.indexOf(':');
  if (colon <= 0) return null;
  const src = trimmed.slice(0, colon);
  const rest = trimmed.slice(colon + 1);
  if (!rest || rest.startsWith('//') || !isValidSourceId(src)) return null;
  if (rest.includes('\\') || rest.split('/').some(part => !part || part === '.' || part === '..')) return null;
  return { sourceId: src, slug: rest };
}

/**
 * Resolve an explicitly source-qualified frontmatter target strictly within `targetSourceId`
 * (exact slug or same-source rename alias; zero fuzzy or cross-source fallback).
 */
export async function resolveQualifiedSlug(
  engine: Pick<BrainEngine, 'getPage'> & { resolveSlugWithAlias?: (slug: string, sourceId: string) => Promise<string> },
  cache: Map<string, string | null>,
  exactSlugCandidates: (raw: string) => string[],
  targetSourceId: string,
  targetSlug: string,
  getMetadata: (slug: string, sourceId: string) => Promise<{ slug: string } | null> =
    (slug, sourceId) => engine.getPage(slug, { sourceId }),
): Promise<string | null> {
  const qKey = 'qualified:\u0000' + targetSourceId + '\u0000' + targetSlug;
  if (cache.has(qKey)) return cache.get(qKey)!;
  for (const candidate of exactSlugCandidates(targetSlug)) {
    const page = await getMetadata(candidate, targetSourceId);
    if (page) {
      cache.set(qKey, candidate);
      return candidate;
    }
    if (typeof engine.resolveSlugWithAlias === 'function') {
      const canonical = await engine.resolveSlugWithAlias(candidate, targetSourceId);
      if (canonical !== candidate && await getMetadata(canonical, targetSourceId)) {
        cache.set(qKey, canonical);
        return canonical;
      }
    }
  }
  cache.set(qKey, null);
  return null;
}
