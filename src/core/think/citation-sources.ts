/**
 * think's citation sources (#5461): each citation is source-qualified from the gather. Pages of two sources can share a
 * slug, so their takes can share a slug and row; a take citation reads its source from the gathered take itself.
 */
import type { BrainEngine } from '../engine.ts';
import type { SearchResult } from '../types.ts';
import type { ParsedCitation } from './cite-render.ts';

type GatheredTake = { page_id: number; page_slug: string; row_num: number };

/**
 * Source-qualify each citation from the gather. A take citation (`slug#row`) takes the source of the highest-ranked
 * gathered take with that slug and row; a page citation, or a take citation no gathered take matches, the
 * highest-ranked gathered page with that slug; null outside the gather. When gathered takes of two sources share the
 * slug and row, the citation names the higher-ranked take's source and warns CITATION_SOURCE_AMBIGUOUS.
 */
export async function stampCitationSources(engine: Pick<BrainEngine, 'listPageRefsByIds'>, citations: ParsedCitation[],
  pages: SearchResult[], takes: readonly GatheredTake[], warnings: string[]): Promise<void> {
  const sourceOfSlug = new Map<string, string>();
  for (const pg of pages) if (!sourceOfSlug.has(pg.slug)) sourceOfSlug.set(pg.slug, pg.source_id ?? 'default');
  const sourcesOfTake = await gatheredTakeSources(engine, takes, citations);
  for (const c of citations) {
    const takeSources = c.row_num === null ? undefined : sourcesOfTake.get(`${c.page_slug}#${c.row_num}`);
    c.source_id = takeSources?.[0] ?? sourceOfSlug.get(c.page_slug) ?? null;
    if (takeSources && takeSources.length > 1) warnings.push(`CITATION_SOURCE_AMBIGUOUS:${c.page_slug}#${c.row_num}`);
  }
}

/** The sources of the gathered takes per `slug#row`, in gather order; their pages are read only when a citation names a take row. */
async function gatheredTakeSources(engine: Pick<BrainEngine, 'listPageRefsByIds'>, takes: readonly GatheredTake[],
  citations: readonly ParsedCitation[]): Promise<Map<string, string[]>> {
  const sources = new Map<string, string[]>();
  if (takes.length === 0 || !citations.some(c => c.row_num !== null)) return sources;
  const sourceOfPage = new Map((await engine.listPageRefsByIds(takes.map(t => Number(t.page_id)))).map(r => [r.id, r.source_id]));
  for (const t of takes) {
    const source = sourceOfPage.get(Number(t.page_id));
    const key = `${t.page_slug}#${t.row_num}`;
    const list = sources.get(key) ?? [];
    if (source !== undefined && !list.includes(source)) sources.set(key, [...list, source]);
  }
  return sources;
}
