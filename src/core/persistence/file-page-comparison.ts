import { comparableFrontmatter, parseMarkdown, type ParseOpts } from '../markdown.ts';
import { preserveDbOnlyBodyFences } from '../page-state/db-only-fences.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { Page } from '../types.ts';
import { digest } from './digest.ts';

/**
 * The parser trims titles, so a stored title differing only in surrounding whitespace is not drift (#5635), and it
 * never carries `type`/`title`/`tags`/`slug` into the frontmatter object, so a stored copy of one (#6454: older
 * imports kept them) is compared through `comparableFrontmatter` on both sides, never as drift.
 */
export function canonical(page: Pick<Page, 'type' | 'title' | 'compiled_truth' | 'timeline' | 'frontmatter'>, tags: string[]) {
  return { type: page.type, title: page.title.trim(), regions: { body: page.compiled_truth, tail: page.timeline ?? '' },
    frontmatter: comparableFrontmatter(page.frontmatter), tags: [...new Set(tags)].sort() };
}
/** GST-2603: what two canonical readings differ in, by frontmatter key, then title, type, tags, body and timeline; empty when they are equal. */
export function canonicalDifference(a: ReturnType<typeof canonical>, b: ReturnType<typeof canonical>): string[] {
  if (digest(a) === digest(b)) return [];
  const has = (frontmatter: Record<string, unknown>, key: string) => Object.hasOwn(frontmatter, key) && frontmatter[key] !== undefined;
  const keys = [...new Set([...Object.keys(a.frontmatter), ...Object.keys(b.frontmatter)])].filter(key => has(a.frontmatter, key) !== has(b.frontmatter, key)
    || has(a.frontmatter, key) && digest(a.frontmatter[key]) !== digest(b.frontmatter[key])).sort();
  const fields = (['title', 'type', 'tags'] as const).filter(field => digest(a[field]) !== digest(b[field]));
  return [...keys, ...fields, ...(a.regions.body === b.regions.body ? [] : ['body']), ...(a.regions.tail === b.regions.tail ? [] : ['timeline'])];
}

/** A fence-only write can keep an imported db_only cache byte-for-byte when it represents
 * both revisions with the database-managed fences omitted. Explicit file fences still count. */
export function cacheOmitsOnlyManagedFences(slug: string, bytes: string, snapshot: PageSnapshot, content: string, activePack?: ParseOpts['activePack']): boolean {
  const file = parseMarkdown(bytes, slug, { activePack });
  const next = parseMarkdown(content, slug, { activePack });
  const cache = canonical(file, file.tags);
  const represents = (page: ReturnType<typeof canonical>, requireOmission: boolean) => {
    const carried = preserveDbOnlyBodyFences(cache.regions, page.regions);
    if (carried.unbalancedKinds.length || (requireOmission && !carried.matchedOutsideFences)) return false;
    return digest({ ...cache, regions: { body: carried.body, tail: carried.tail } }) === digest(page);
  };
  return represents(canonical(snapshot.page, snapshot.tags), true) && represents(canonical(next, next.tags), false);
}
