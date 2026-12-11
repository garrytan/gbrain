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

/**
 * Whether a citation's source page (alias already resolved) is hidden from the current remote caller. It is the
 * same answer get_page gives that caller for that page: member access and privacy, the connection's trust floor
 * (carried in the caller-access record), quarantine and the re-derive hold. A page that does not exist (never
 * written, deleted or purged) answers hidden too, unless its source is a bare label (see below), so a citation to a missing page hides exactly like a citation to
 * an unreadable one (no existence oracle). Render, retrieval, the timeline filter, edits and the digests all ask it.
 */
export async function citationSourceHidden(engine: CitationSourceEngine, sourceId: string, slug: string): Promise<boolean> {
  const page = await engine.getPage(slug, { sourceId });
  // No live page: a source naming one (a path, the shape exact-slug lookups read) hides like an unreadable page. A bare
  // word with no '/' ("meeting", "email") is a free-text label an entry may carry, so it stays visible, as it always did.
  if (!page || page.deleted_at) return false;
  if (await engine.readPageHiddenFromCaller(sourceId, slug, { policy: await remoteReadPolicyPart(engine as BrainEngine) })) return true;
  if (isQuarantined(page.frontmatter)) return true;
  if (await isPageHiddenByRederive(engine, page)) return true;
  const { floor } = await resolveReadEligibility({ engine, auth: { minTrust: currentCallerAccess().minTrust } });
  if (!floor) return false;
  const trust = (await loadPageTrust(engine as BrainEngine, [{ page_id: page.id, slug: '' }]).catch(() => null))?.byId.get(page.id)
    ?? { trust_tier: 'unknown' as const };
  return !admitsTrust(trust.trust_tier, floor);
}
