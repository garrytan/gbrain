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

function withoutChroniclePrefix(source: string): string {
  return source.startsWith(CHRONICLE_EVENT_SOURCE) ? source.slice(CHRONICLE_EVENT_SOURCE.length) : source;
}

/**
 * Whether a citation's or timeline entry's source is hidden from the current remote caller. `source` has its alias
 * already resolved; `written` is the source as the body or row wrote it (the same text when nothing resolved).
 * A bare word as written (no '/', such as "meeting" or "manual") is never hidden: it reads as the free-text label an
 * entry may carry, exactly as on master, so a private root-level page and a missing name answer alike.
 * A path as written (it has a '/') is shown only when it names a live page the caller may read, with the answer
 * get_page gives that caller for that page: member access and privacy, quarantine, the re-derive hold and the
 * connection's trust floor (carried in the caller-access record). A missing or soft-deleted path hides like an
 * unreadable page, so an unreadable page and a missing one answer alike. A Life Chronicle source
 * (`life-chronicle:event:<slug>`) is judged by its event page's slug. Render, retrieval, the timeline filter, edits and
 * the digests all ask it.
 */
export async function citationSourceHidden(engine: CitationSourceEngine, sourceId: string, source: string, written = source): Promise<boolean> {
  if (!withoutChroniclePrefix(written).includes('/')) return false;
  const slug = withoutChroniclePrefix(source);
  const page = await engine.getPage(slug, { sourceId, includeDeleted: true });
  if (!page) return true;
  if (await engine.readPageHiddenFromCaller(sourceId, slug, { policy: await remoteReadPolicyPart(engine as BrainEngine) })) return true;
  if (isQuarantined(page.frontmatter)) return true;
  if (page.deleted_at) return true;
  if (await isPageHiddenByRederive(engine, page)) return true;
  const { floor } = await resolveReadEligibility({ engine, auth: { minTrust: currentCallerAccess().minTrust } });
  if (!floor) return false;
  const trust = (await loadPageTrust(engine as BrainEngine, [{ page_id: page.id, slug: '' }])).byId.get(page.id)
    ?? { trust_tier: 'unknown' as const };
  return !admitsTrust(trust.trust_tier, floor);
}

/**
 * citationSourceHidden for a source as the body or row wrote it: a bare word answers visible with no read at all,
 * and a path is judged after its alias resolves. Render, the timeline row re-check, edits and the digests call this.
 */
export async function writtenSourceHidden(engine: CitationSourceEngine & Pick<BrainEngine, 'resolveSlugWithAlias'>, sourceId: string, written: string): Promise<boolean> {
  if (!withoutChroniclePrefix(written).includes('/')) return false;
  return citationSourceHidden(engine, sourceId, await engine.resolveSlugWithAlias(written, sourceId), written);
}
