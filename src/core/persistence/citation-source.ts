import type { BrainEngine } from '../engine.ts';
import { currentCallerAccess } from '../search/private-visibility.ts';
import { resolveReadEligibility } from '../eligibility/policy.ts';
import { loadPageTrust } from '../eligibility/stamp.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { isQuarantined } from '../quarantine.ts';
import { admitsTrust } from '../trust/tier.ts';
import { remoteReadPolicyPart } from './page-visibility.ts';

/** The members the shared citation predicate reads; every one is served by every engine kind. */
export type CitationSourceEngine = Pick<BrainEngine, 'getPage' | 'readPageHiddenFromCaller' | 'livePageIdsAt' | 'readPageTrustRows' | 'getConfig'>;

/** The prefix of a Life Chronicle row's source: the rest is its event page's slug (engine-sql/timeline.ts writes it). */
const CHRONICLE_EVENT_SOURCE = 'life-chronicle:event:';

/**
 * Whether a citation's or timeline entry's source (alias already resolved) is hidden from the current remote caller.
 * A source that names a live page gets the answer get_page gives that caller for that page: member access and
 * privacy, quarantine, the re-derive hold and the connection's trust floor (carried in the caller-access record).
 * A Life Chronicle source (`life-chronicle:event:<slug>`) is judged by its event page.
 * A source with no live page answers by its shape: a path (it has a '/') hides like an unreadable page, and
 * a bare word with no '/' ("meeting", "manual") stays visible, as the free-text label an entry may carry. The named
 * residual: a private root-level page hides where a missing bare word shows. Render, retrieval, the timeline filter,
 * edits and the digests all ask it.
 */
export async function citationSourceHidden(engine: CitationSourceEngine, sourceId: string, source: string): Promise<boolean> {
  const slug = source.startsWith(CHRONICLE_EVENT_SOURCE) ? source.slice(CHRONICLE_EVENT_SOURCE.length) : source;
  const page = await engine.getPage(slug, { sourceId });
  if (!page || page.deleted_at) return slug.includes('/');
  if (await engine.readPageHiddenFromCaller(sourceId, slug, { policy: await remoteReadPolicyPart(engine as BrainEngine) })) return true;
  if (isQuarantined(page.frontmatter)) return true;
  if (await isPageHiddenByRederive(engine, page)) return true;
  const { floor } = await resolveReadEligibility({ engine, auth: { minTrust: currentCallerAccess().minTrust } });
  if (!floor) return false;
  const trust = (await loadPageTrust(engine as BrainEngine, [{ page_id: page.id, slug: '' }])).byId.get(page.id)
    ?? { trust_tier: 'unknown' as const };
  return !admitsTrust(trust.trust_tier, floor);
}
