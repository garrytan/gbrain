/**
 * Identity links for a Google Contacts source (GST-3609): each contact page joins the identity group of the one person
 * page with exactly the same email or phone, by the rule the Apple Contacts source uses (apple-contacts/identity-match.ts):
 * never by name; two or more matching people, or one whose page name clearly disagrees with the contact's name (another
 * person on a shared or reused address), leave the contact unlinked and wait for the owner as an identity review, which
 * gbrain sync status lists (the dry run's --json also lists them, with the key kinds that matched, for gbrain dedupe
 * decide); a pair the owner recorded as different people (gbrain dedupe reject or decide) stays unlinked and a contact
 * marked as not a person is never linked or listed;
 * a link another writer made is left as it is. Only entity_identities rows change; no page is edited.
 *
 * A contact page the sweep removes loses this source's link first.
 *
 * On by default for configured Google Contacts sources (google_contacts.identity_links, default on): each sync settles
 * the contacts it changed and the waiting reviews. `gbrain dedupe link-contacts --source <id>` counts what would happen
 * and writes nothing, `--apply` links every existing contact page of the source and ensures google_contacts.identity_links
 * is on, and `--unlink` (or setting google_contacts.identity_links off) removes every link the source made and turns it off.
 */
import type { BrainEngine } from '../engine.ts';
import type { IdentityMemberRef } from '../engine-sql/identity-decisions.ts';
import { decidedSets } from '../entities/identity-decisions.ts';
import { parsePhoneCountryCode, PHONE_COUNTRY_CODE_CONFIG_KEY } from '../phone-key.ts';
import { linkContactPage, readIdentityReviews, unlinkContact, writeIdentityReviews, type IdentityReview, type MatchedKey } from '../apple-contacts/identity-match.ts';
import { listEntityIdentities } from '../entity-identity.ts';

export const GOOGLE_CONTACTS_LINK_ORIGIN = 'google-contacts';
export const IDENTITY_LINKS_CONFIG_KEY = 'google_contacts.identity_links';

export interface ContactLinkCounts {
  contacts: number;
  /** Linked by this run (or, in a dry run, would be). */
  linked: number;
  already_linked: number;
  /** Two or more people match: unlinked, waiting for the owner. */
  waiting: number;
  /** One person matches but its page names someone else: unlinked, waiting for the owner. */
  name_disagrees: number;
  no_match: number;
  /** Every matching person was recorded as a different person (gbrain dedupe reject or decide). */
  rejected: number;
  /** Marked as not a person (gbrain dedupe decide, action ignore): never linked or proposed. */
  ignored: number;
  /** In an identity group another writer made: left alone. */
  other_writer: number;
  /** Links this source made earlier that no longer hold (or, in a dry run, would be removed). */
  unlinked: number;
}

/** A contact that waits for the owner, as link-contacts' dry run lists it: what matched is a key kind, never its value. */
export interface ContactReviewLine {
  contact_slug: string;
  title: string | null;
  reason: 'several_people' | 'name_disagrees';
  /** One entry per person: copies of one page in other sources (mirrorSets) are listed under mirrors. */
  candidates: Array<{ candidate: string; title: string | null; matched: MatchedKey[]; mirrors?: string[] }>;
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v : [v]).filter((s): s is string => typeof s === 'string' && s.trim() !== '');
const refKey = (m: IdentityMemberRef) => `${m.source_id}\t${m.slug}`;
const PAGE = 500;

const IDENTITY_LINKS_ON = new Set(['on', 'true', '1']);
const IDENTITY_LINKS_OFF = new Set(['off', 'false', '0']);

export function googleContactsIdentityLinksValueRefusal(value: string): string | null {
  const v = value.trim().toLowerCase();
  return IDENTITY_LINKS_ON.has(v) || IDENTITY_LINKS_OFF.has(v) ? null
    : `${IDENTITY_LINKS_CONFIG_KEY} must be on or off (also accepts true/false/1/0; default on: Google Contacts sync links exact-email/phone matches automatically; got "${value}"). Nothing was written.`;
}

export async function identityLinksOn(engine: Pick<BrainEngine, 'getConfig'>): Promise<boolean> {
  const raw = await engine.getConfig(IDENTITY_LINKS_CONFIG_KEY);
  if (raw === null || raw === undefined) return true;
  return IDENTITY_LINKS_ON.has(String(raw).trim().toLowerCase());
}

/** The source's live contact pages (type person, carrying google_contact_id): every one, or those among `slugs`. */
export async function contactPages(engine: BrainEngine, sourceId: string, slugs: string[] | null, signal?: AbortSignal) {
  const out: Array<{ id: string; slug: string; title: string | null; emails: string[]; phones: string[] }> = [];
  const keys = ['google_contact_id', 'emails', 'phones'];
  const members = slugs?.map(slug => ({ source_id: sourceId, slug }));
  for (let after: { source_id: string; slug: string } | undefined; ;) {
    if (signal?.aborted) return out;
    const rows = await engine.listEntityKeyRows({ types: ['person'], keys, limit: PAGE, ...(after ? { after } : {}), ...(members ? { members } : {}) });
    for (const row of rows) {
      if (row.source_id !== sourceId || typeof row.keys.google_contact_id !== 'string') continue;
      out.push({ id: row.keys.google_contact_id, slug: row.slug, title: row.title, emails: list(row.keys.emails), phones: list(row.keys.phones) });
    }
    if (rows.length < PAGE) return out;
    after = { source_id: rows.at(-1)!.source_id, slug: rows.at(-1)!.slug };
  }
}

/**
 * Settle the identity links of a Google Contacts source's contact pages: every one, or the pages named (a sync's changed
 * contacts) plus those with a waiting review.
 */
export async function linkGoogleContacts(
  engine: BrainEngine,
  sourceId: string,
  opts: { apply: boolean; slugs?: Iterable<string>; includeReviews?: boolean; skipSlugs?: ReadonlySet<string>; listReviews?: boolean; signal?: AbortSignal; stopIfOff?: boolean; onProgress?: (slug: string) => void; onLinked?: (slug: string) => void },
): Promise<ContactLinkCounts & { reviews?: ContactReviewLine[]; aborted?: boolean }> {
  const counts: ContactLinkCounts = { contacts: 0, linked: 0, already_linked: 0, waiting: 0, name_disagrees: 0, no_match: 0, rejected: 0, ignored: 0, other_writer: 0, unlinked: 0 };
  if (opts.signal?.aborted) return { ...counts, aborted: true };
  const countryCode = parsePhoneCountryCode(await engine.getConfig(PHONE_COUNTRY_CODE_CONFIG_KEY));
  const apart = decidedSets(await engine.listIdentityDecisions()).apart;
  const reviews = new Map((await readIdentityReviews(engine, sourceId)).map(r => [r.contact_id, r]));
  const reviewSlugs = opts.includeReviews === false ? [] : [...reviews.values()].map(r => r.slug);
  const subset = opts.slugs ? [...new Set([...opts.slugs, ...reviewSlugs])].filter(s => !opts.skipSlugs?.has(s)) : null;
  const listed: ContactReviewLine[] = [];
  if (subset && !subset.length) return counts;
  const pages = await contactPages(engine, sourceId, subset, opts.signal);
  if (opts.signal?.aborted) return { ...counts, aborted: true };
  const live = new Set(pages.map(p => p.id));
  for (const row of pages) {
    if (opts.signal?.aborted) {
      if (opts.apply && counts.contacts > 0) await writeIdentityReviews(engine, sourceId, [...reviews.values()], opts.stopIfOff ? IDENTITY_LINKS_CONFIG_KEY : undefined).catch(() => {});
      return { ...counts, aborted: true };
    }
    opts.onProgress?.(row.slug);
    counts.contacts++;
    const link = await linkContactPage(engine, sourceId, row.slug, row.emails, row.phones, countryCode,
      { origin: GOOGLE_CONTACTS_LINK_ORIGIN, apart, dryRun: !opts.apply, collapseMirrors: true, ...(row.title ? { contactName: row.title } : {}) });
    if (link.unlinked) counts.unlinked++;
    if (link.otherWriter) counts.other_writer++;
    else if (link.outcome === 'one') { counts[link.linked ? 'linked' : 'already_linked']++; if (opts.apply && link.linked && !link.unlinked) opts.onLinked?.(row.slug); }
    else if (link.outcome === 'different') counts.rejected++;
    else if (link.outcome === 'ignored') counts.ignored++;
    else if (link.outcome === 'none') counts.no_match++;
    const waits = (reason: ContactReviewLine['reason']) => {
      if (opts.listReviews) listed.push({ contact_slug: row.slug, title: row.title, reason, candidates: (link.sets ?? link.candidates!.map(c => [c])).map(([c, ...mirrors]) => ({
        candidate: `${c!.source_id}:${c!.slug}`, title: link.titles?.get(refKey(c!)) ?? null, matched: link.matched?.get(refKey(c!)) ?? [],
        ...(mirrors.length ? { mirrors: mirrors.map(m => `${m.source_id}:${m.slug}`) } : {}) })) });
    };
    if (link.outcome === 'name_disagrees' && !link.otherWriter) {
      counts.name_disagrees++;
      waits('name_disagrees');
      reviews.set(row.id, { contact_id: row.id, slug: row.slug, candidates: link.candidates!, reason: 'name_disagrees' });
    } else if (link.outcome === 'many' && !link.otherWriter) {
      const review: IdentityReview = { contact_id: row.id, slug: row.slug, candidates: link.candidates! };
      const keys = review.candidates.map(refKey);
      if (keys.length > 1 && apart.some(set => { const s = new Set(set.map(refKey)); return keys.every(k => s.has(k)); })) review.decided = 'different';
      else { counts.waiting++; waits('several_people'); }
      reviews.set(row.id, review);
    } else reviews.delete(row.id);
  }
  if (opts.signal?.aborted) return { ...counts, aborted: true };
  for (const [id, review] of [...reviews]) if ((!subset || subset.includes(review.slug)) && !live.has(id)) reviews.delete(id);
  if (opts.apply) await writeIdentityReviews(engine, sourceId, [...reviews.values()], opts.stopIfOff ? IDENTITY_LINKS_CONFIG_KEY : undefined);
  return opts.listReviews ? { ...counts, reviews: listed.sort((a, b) => a.contact_slug.localeCompare(b.contact_slug)) } : counts;
}

/** Remove this source's link of one contact page (before the page is removed). */
export async function unlinkGoogleContactPage(engine: BrainEngine, sourceId: string, slug: string): Promise<void> {
  const ours = (await listEntityIdentities(engine, { slug, slugSourceId: sourceId }))
    .find(m => m.slug === slug && m.source_id === sourceId && m.established_by === GOOGLE_CONTACTS_LINK_ORIGIN);
  if (ours) await unlinkContact(engine, ours.entity_id, slug, sourceId, GOOGLE_CONTACTS_LINK_ORIGIN);
}

/** Remove every link this source made, and its waiting reviews. Returns how many contact pages were unlinked. */
export async function unlinkGoogleContacts(engine: BrainEngine, sourceId: string, signal?: AbortSignal): Promise<number> {
  const ours = (await listEntityIdentities(engine, { sourceId })).filter(m => m.established_by === GOOGLE_CONTACTS_LINK_ORIGIN && !m.canonical);
  let n = 0;
  for (const m of ours) { signal?.throwIfAborted(); await unlinkContact(engine, m.entity_id, m.slug, sourceId, GOOGLE_CONTACTS_LINK_ORIGIN); n++; }
  signal?.throwIfAborted();
  await writeIdentityReviews(engine, sourceId, []);
  return n;
}
