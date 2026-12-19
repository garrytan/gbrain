/**
 * What the stale link drain knows about the pages a stale page may link to: which sources hold a slug, and each page's
 * type and revision. A large backlog reads that for the whole brain once. A small one (usually the page or two
 * something other than sync wrote since the last cycle) reads only the slugs its pages name.
 */
import type { BrainEngine } from './engine.ts';
import { indexLinkSources, loadLinkPageMetadata, type LinkPageMetadata } from './link-reconciliation.ts';

/** Above this many stale pages one read of the whole brain costs less than a lookup per page. */
const ON_DEMAND_MAX_STALE_PAGES = 100;

export interface LinkCensus {
  allSlugs: Set<string>;
  slugToSources: Map<string, string[]>;
  metadata: ReadonlyMap<string, LinkPageMetadata>;
  /** Run `read`, which asks the census synchronously and writes nothing, again until every slug it asked about is loaded. */
  settle<T>(read: () => Promise<T>): Promise<T>;
  /** Load these slugs, so they can be asked about outside `settle`. */
  ensure(slugs: Iterable<string>): Promise<void>;
}

export async function loadLinkCensus(engine: BrainEngine, hasWork: boolean, stalePages: number): Promise<LinkCensus> {
  if (hasWork && stalePages <= ON_DEMAND_MAX_STALE_PAGES) return onDemandCensus(engine);
  const refs = hasWork ? await engine.listAllPageRefs() : [];
  const pages = hasWork ? await loadLinkPageMetadata(engine) : [];
  return {
    ...indexLinkSources(refs),
    metadata: new Map(pages.map(page => [`${page.source_id}\0${page.slug}`, page])),
    settle: read => read(),
    ensure: async () => {},
  };
}

function onDemandCensus(engine: BrainEngine): LinkCensus {
  const loaded = new Set<string>();
  let misses: Set<string> | null = null;
  const ask = (slug: string): void => {
    if (loaded.has(slug)) return;
    if (!misses) throw new Error(`Link census read of a slug that was not loaded: ${slug}`);
    misses.add(slug);
  };
  // The lookups the link code makes (`has`, `get`) say which slug they need; nothing enumerates a census.
  const sources = new (class extends Map<string, string[]> {
    override get(slug: string) { ask(slug); return super.get(slug); }
  })();
  const pages = new (class extends Map<string, LinkPageMetadata> {
    override get(key: string) { ask(key.slice(key.indexOf('\0') + 1)); return super.get(key); }
  })();
  const allSlugs = new (class extends Set<string> {
    override has(slug: string) { ask(slug); return sources.has(slug); }
  })();
  const ensure = async (slugs: Iterable<string>): Promise<void> => {
    const wanted = [...new Set(slugs)].filter(slug => !loaded.has(slug));
    if (!wanted.length) return;
    for (const row of await loadLinkPageMetadata(engine, undefined, wanted)) {
      pages.set(`${row.source_id}\0${row.slug}`, row);
      if (sources.has(row.slug)) Map.prototype.get.call(sources, row.slug).push(row.source_id);
      else sources.set(row.slug, [row.source_id]);
    }
    for (const slug of wanted) loaded.add(slug);
  };
  return {
    allSlugs,
    slugToSources: sources,
    metadata: pages,
    ensure,
    async settle(read) {
      for (;;) {
        const asked = misses = new Set<string>();
        try {
          const result = await read();
          if (!asked.size) return result;
        } catch (error) {
          // An answer given before its slug was loaded may be what failed; only a run that had every slug decides.
          if (!asked.size) throw error;
        } finally {
          misses = null;
        }
        await ensure(asked);
      }
    },
  };
}
