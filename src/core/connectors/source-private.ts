import type { BrainEngine } from '../engine.ts';
import { FACTS_OF_PAGE_ELSEWHERE_SQL, factsOfPage, retireFactRows, type FactRow } from '../facts/retire.ts';
import { addPrivateFacts, claimKey, connectorMaintenanceWrite, COPY_SQL, makeFactsPrivate, makePagesPrivate, OPEN_AT_SOURCE, PRIVATE_REASON, retirePrivateFacts, withholdPages, type SourceLease } from './private-facts.ts';

/** Which pages of the source: these pages, or every page the connector itself made (of one Slack channel). A note someone else wrote about a meeting or a channel is not one of them. */
export type SourcePages = { slugs: string[] } | { connector: 'slack' | 'meetings'; channel?: string };

/**
 * Makes the pages private in the brain as soon as a sync learns that their source is, before any of their files is read or
 * written, so readers follow the source and not the state of a file. Only `visibility` and the pending key change; deleted
 * pages are included, so a restore does not open them. The text is unchanged, so the owner's search still finds it. The
 * facts taken from the pages and kept elsewhere become private with them and are then retired, as a changed page's are;
 * those another page still states are listed (private-facts.ts) and tried again by every sync, and only the owner reads that
 * page until it is done. Returns how many were retired.
 */
export async function hidePagesOfPrivateSource(engine: BrainEngine, sourceId: string, pages: SourcePages,
  managed: SourceLease | null): Promise<number> {
  const [match, params] = 'slugs' in pages ? ['slug=ANY($2::text[])', [pages.slugs]]
    : pages.channel === undefined ? ["frontmatter->>'connector'=$2", [pages.connector]]
      : ["frontmatter->>'connector'=$2 AND frontmatter->>'slack_channel_id'=$3", [pages.connector, pages.channel]];
  const readable = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE source_id=$1 AND ${match} AND ${OPEN_AT_SOURCE} ORDER BY slug`, [sourceId, ...params]);
  if (!readable.length) return 0;
  const { listed, unlisted } = await hidePages(engine, sourceId, readable.map(page => page.slug), managed);
  return (await retireFactRows(engine, unlisted, { sourceId, reason: PRIVATE_REASON, managed: !!managed })).retired
    + await retirePrivateFacts(engine, sourceId, managed, listed);
}

async function hidePages(engine: BrainEngine, sourceId: string, slugs: string[], managed: SourceLease | null): Promise<{ listed: number[]; unlisted: FactRow[] }> {
  const listed: number[] = [];
  const unlisted: FactRow[] = [];
  await connectorMaintenanceWrite(engine, sourceId, managed, async tx => {
    listed.length = unlisted.length = 0;
    type Found = FactRow & { active: boolean; fact: string; source: string | null; copy: string };
    const found = new Map<number, Found>();
    for (const slug of await makePagesPrivate(tx, sourceId, slugs)) {
      for (const fact of await tx.executeRaw<Found>(`SELECT id,row_num,source_markdown_slug,entity_slug,fact,source,${COPY_SQL} AS copy,expired_at IS NULL AS active FROM facts
        WHERE ${FACTS_OF_PAGE_ELSEWHERE_SQL} ORDER BY id`, factsOfPage(sourceId, slug))) found.set(Number(fact.id), fact);
    }
    if (!found.size) return;
    const facts = [...found.values()];
    const stated = facts.filter(fact => fact.row_num !== null && fact.source_markdown_slug);
    await withholdPages(tx, sourceId, [...new Set(stated.map(fact => fact.source_markdown_slug!))]);
    await makeFactsPrivate(tx, facts.map(fact => Number(fact.id)));
    await addPrivateFacts(tx, sourceId, stated.map(fact => ({ id: Number(fact.id), page: fact.source_markdown_slug!, claim: claimKey(fact.fact, fact.source), copy: fact.copy })));
    listed.push(...stated.map(fact => Number(fact.id)));
    unlisted.push(...facts.filter(fact => fact.active && !stated.includes(fact)));
  });
  return { listed, unlisted };
}
