/**
 * Plan GST-3256, decision B: a contact whose identity link reaches exactly one people/ page gives that person page three
 * kinds of facts and nothing else: company (organization), job title and each Contacts group name, one row each in the
 * page's ## Facts fence. Phones, emails, the nickname and the contact id never leave the owner-only contact page, and
 * a value that carries one of the contact's emails or phone numbers is dropped.
 *
 * Rows are written through remember (persistence/memory-mutations.ts), with the source's provenance
 * (apple-contacts:<source id>) in the row's source column; a changed company or job title replaces the row it had
 * (remember's replaces). A row this source no longer wants is retired with retire_connector_facts
 * (persistence/connector-fact-retirement.ts): only rows carrying this source's provenance, never a withdrawal, so the
 * same claim comes back when the contact does. A claim already active on the page (the owner's own, say) is not
 * written again and is never retired. Both writes are fence edits: the page's text outside the fence, its frontmatter
 * and its trust tier stay as they were; on a source with a Git checkout the file is written first, as for any remember.
 */
import { createHash } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { OperationContext } from '../ops/contract.ts';
import { canonicalPhone } from '../phone-key.ts';
import { retireConnectorFacts } from '../persistence/connector-fact-retirement.ts';
import { CONNECTOR_KINDS_SQL } from '../persistence/connector-kinds.ts';
import { identityEmailKey } from '../ops/whois.ts';
import { APPLE_CONTACTS_LINK_ORIGIN, exactPersonMatches, linkContactPage, strings } from './identity-match.ts';
import { APPLE_CONTACT_ID_KEY } from './types.ts';

/** op_checkpoints row (fingerprint = source id) of gbrain before #13336: each person page and the contact behind its facts. Read once, for the first AppliedFacts. */
export const APPLE_CONTACTS_PERSON_FACTS_OP = 'apple-contacts-person-facts';

export const personFactSource = (sourceId: string) => 'apple-contacts:' + sourceId;

export interface PersonFields { company: string | null; jobTitle: string | null; groups: string[] }

/**
 * The fields with any value that carries one of the contact's emails or phone numbers left out, so a company or a
 * group named after an address or a number can never copy it onto a people/ page.
 */
export function safePersonFields(fields: PersonFields, emails: string[], phones: string[], countryCode: string): PersonFields {
  const addresses = emails.map(e => e.trim().toLowerCase()).filter(Boolean);
  const numbers = phones.flatMap(p => { const k = canonicalPhone(p, countryCode); const raw = p.replace(/\D/g, ''); return [k?.slice(1), k?.slice(1 + countryCode.length), raw]; })
    .filter((d): d is string => !!d && d.length >= 7);
  const safe = (value: string | null) => {
    if (!value) return null;
    const lower = value.toLowerCase();
    const digits = value.replace(/\D/g, '');
    return /[^\s@]+@[^\s@]+/.test(value) || addresses.some(a => lower.includes(a)) || numbers.some(n => digits.includes(n)) ? null : value;
  };
  return { company: safe(fields.company), jobTitle: safe(fields.jobTitle), groups: fields.groups.map(safe).filter((g): g is string => !!g) };
}

/** The claims a person page should carry from these fields, one per company, job title and group. */
export function personClaims(fields: PersonFields): string[] {
  const clean = (value: string | null) => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const claims = [
    clean(fields.company) ? 'Company: ' + clean(fields.company) : null,
    clean(fields.jobTitle) ? 'Job title: ' + clean(fields.jobTitle) : null,
    ...fields.groups.map(g => clean(g) ? GROUP_CLAIM + clean(g) : null),
  ].filter((c): c is string => c !== null);
  return [...new Set(claims)];
}

const GROUP_CLAIM = 'Contacts group: ';
const slotOf = (claim: string) => claim.startsWith('Company: ') ? 'company' : claim.startsWith('Job title: ') ? 'job_title' : null;

export type PersonFactsWrite = 'written' | 'unchanged' | 'skipped';

export interface PersonFactsRule {
  /** A claim the page may be given now; any other one missing from it was ended by someone, and stays ended. */
  mayAdd: (claim: string) => boolean;
  /** Give it a claim mayAdd refuses when the page has no row of it at all, ended ones included. */
  addUntraced: (claim: string) => boolean;
  /** Rows of this source to leave alone although no claim names them. */
  keep: (fact: string) => boolean;
}

/** The page gets exactly the claims, no more and no less. */
const CLAIMS_ONLY: PersonFactsRule = { mayAdd: () => true, addUntraced: () => false, keep: () => false };

/**
 * Bring this source's rows on one person page to claims (empty retires them all). A missing page writes nothing
 * ('skipped'); a claim the owner withdrew is left withdrawn.
 */
export async function syncPersonFacts(engine: BrainEngine, contactsSourceId: string, person: { source_id: string; slug: string }, claims: string[],
  log: (line: string) => void, rule: PersonFactsRule = CLAIMS_ONLY): Promise<PersonFactsWrite> {
  const tag = personFactSource(contactsSourceId);
  const claimFps = claims.length ? await engine.executeRaw<{ fp: string }>(
    'SELECT gbrain_fact_fingerprint(c) AS fp FROM unnest($1::text[]) WITH ORDINALITY AS t(c, n) ORDER BY n', [claims]) : [];
  const fpOf = new Map(claims.map((c, i) => [c, claimFps[i]!.fp]));
  const active = await engine.executeRaw<{ id: number; fact: string; source: string | null; fp: string }>(
    'SELECT id,fact,source,gbrain_fact_fingerprint(fact) AS fp FROM facts WHERE source_id=$1 AND (source_markdown_slug=$2 OR entity_slug=$2 OR (entity_slug IS NULL AND gbrain_fact_fingerprint(fact) = ANY($3::text[]))) AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now()) ORDER BY id',
    [person.source_id, person.slug, [...fpOf.values()]]);
  const ours = active.filter(r => r.source === tag).map(r => ({ id: Number(r.id), fact: r.fact.trim(), fp: r.fp }));
  // An owner's copy of a claim (any case or spacing, the way remember matches) counts as known: writing it linked would supersede that copy.
  const known = new Set(active.filter(r => r.source !== tag).map(r => r.fp));
  const wanted = new Set(fpOf.values());
  const kept = new Set<string>();
  const retire: Array<{ id: number; fact: string }> = [];
  for (const row of ours) {
    if (wanted.has(row.fp) && !kept.has(row.fp)) kept.add(row.fp); else if (!rule.keep(row.fact)) retire.push(row);
  }
  const missing = claims.filter(c => !kept.has(fpOf.get(c)!) && !known.has(fpOf.get(c)!));
  const asked = missing.filter(c => !rule.mayAdd(c) && rule.addUntraced(c));
  const traced = new Set(asked.length ? (await engine.executeRaw<{ fp: string }>(
    'SELECT DISTINCT gbrain_fact_fingerprint(fact) AS fp FROM facts WHERE source_id=$1 AND (source_markdown_slug=$2 OR entity_slug=$2)', [person.source_id, person.slug])).map(r => r.fp) : []);
  const add = missing.filter(c => rule.mayAdd(c) || (asked.includes(c) && !traced.has(fpOf.get(c)!)));
  if (!add.length && !retire.length) return 'unchanged';
  if (add.length) {
    const snapshot = await engine.readPageSnapshot(person.slug, { sourceId: person.source_id });
    if (!snapshot || snapshot.page.deleted_at) return 'skipped';
    const { operationsByName } = await import('../operations.ts');
    const ctx = { engine, config: { engine: engine.kind } as unknown as GBrainConfig, remote: false, dryRun: false, sourceId: person.source_id,
      logger: { info: () => {}, warn: () => {}, error: () => {} } } as unknown as OperationContext;
    for (const claim of add) {
      const slot = slotOf(claim);
      const old = slot ? retire.find(r => slotOf(r.fact) === slot) : undefined;
      try {
        await operationsByName.remember!.handler(ctx, { fact: claim, entity: person.slug, source_id: person.source_id, provenance: tag, infer_entity: false,
          ...(old ? { replaces: old.id } : {}) });
      } catch (error) {
        const e = error as { reason?: string; message?: string };
        if (e.reason !== 'fact_withdrawn' && !/fact_withdrawn/.test(e.message ?? '')) throw error;
        log('[apple-contacts] ' + contactsSourceId + ': ' + person.slug + ' had "' + claim + '" withdrawn by its owner; left withdrawn');
        continue;
      }
      if (old) retire.splice(retire.indexOf(old), 1);
    }
  }
  if (retire.length) await retireConnectorFacts(engine, person.source_id, person.slug, { factSource: tag, factIds: retire.map(r => r.id), note: 'removed in Apple Contacts' });
  return 'written';
}

/** Active rows this apple-contacts source wrote on person pages, and how many of them no page write can retire. */
async function personFactCounts(engine: Pick<BrainEngine, 'executeRaw'>, contactsSourceId: string): Promise<{ active: number; stuck: number }> {
  const [row] = await engine.executeRaw<{ active: number; stuck: number }>(
    'SELECT count(*)::int AS active, (count(*) FILTER (WHERE f.source_markdown_slug IS NULL OR s.id IS NULL OR s.archived))::int AS stuck FROM facts f LEFT JOIN sources s ON s.id=f.source_id WHERE f.source=$1 AND f.expired_at IS NULL',
    [personFactSource(contactsSourceId)]);
  return { active: Number(row?.active ?? 0), stuck: Number(row?.stuck ?? 0) };
}

export const countPersonFacts = async (engine: Pick<BrainEngine, 'executeRaw'>, contactsSourceId: string) => (await personFactCounts(engine, contactsSourceId)).active;

/**
 * Before an apple-contacts source is removed or purged: retire every person-page row it wrote. Those rows live in the
 * people pages' own sources, so deleting the source alone would leave them behind. Clears the source's holder list.
 * Throws before retiring anything when a row has no page slug or its page's source is archived or gone, and throws when
 * a row is still active afterwards, so the caller stops before the source is deleted.
 */
export async function retireAllPersonFacts(engine: BrainEngine, contactsSourceId: string): Promise<number> {
  const tag = personFactSource(contactsSourceId);
  const { stuck } = await personFactCounts(engine, contactsSourceId);
  if (stuck > 0) {
    throw new Error('Source "' + contactsSourceId + '" has ' + stuck + ' active fact row(s) on person pages that cannot be retired (no page slug, or the page\'s source is archived or gone), so nothing was retired and the source was not removed. Restore an archived people source first; otherwise report it with the output of gbrain doctor --json.');
  }
  const pages = await engine.executeRaw<{ source_id: string; slug: string; ids: number[] }>(
    'SELECT source_id, source_markdown_slug AS slug, array_agg(id ORDER BY id) AS ids FROM facts WHERE source=$1 AND expired_at IS NULL AND source_markdown_slug IS NOT NULL GROUP BY source_id, source_markdown_slug ORDER BY source_id, source_markdown_slug',
    [tag]);
  let retired = 0;
  for (const page of pages) {
    const ids = page.ids.map(Number);
    await retireConnectorFacts(engine, page.source_id, page.slug, { factSource: tag, factIds: ids, note: 'Apple Contacts source removed' });
    retired += ids.length;
  }
  const left = await countPersonFacts(engine, contactsSourceId);
  if (left > 0) {
    throw new Error('Source "' + contactsSourceId + '" still has ' + left + ' active fact row(s) on person pages that changed during the remove and could not be retired, so it was not removed. Run the remove again.');
  }
  await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [APPLE_CONTACTS_PERSON_FACTS_OP, contactsSourceId]);
  return retired;
}

/** The step every source removal runs before the row delete: an apple-contacts source retires its person-page rows first. */
export async function retirePersonFactsBeforeRemove(engine: BrainEngine, sourceId: string): Promise<void> {
  const [src] = await engine.executeRaw<{ kind: string | null }>("SELECT config->>'kind' AS kind FROM sources WHERE id=$1", [sourceId]);
  if (src?.kind === 'apple-contacts') await retireAllPersonFacts(engine, sourceId);
}

/**
 * What the last run brought one person page to: the contact its facts come from and each claim it was given (hashed).
 * A claim listed here and missing from the page was ended by someone (replaced, withdrawn, deleted from the page), so
 * it is not written again until the contact stops saying it and says it anew. Kept in the source's saved state.
 */
export interface AppliedFacts { contact: string; claims: string[]; /** The saved state did not hold the contact's group names. */ groupsUnknown?: true }
export type AppliedFactsByPage = Record<string, AppliedFacts>;

interface LinkedContact { id: string; slug: string; /** Another writer (the owner, a dedupe) made the link, and it stays whatever the contact says. */ linkedByOther: boolean; emails: string[]; phones: string[]; claims: string[]; groupsUnknown: boolean }
interface PersonFactsView { linked: Map<string, LinkedContact[]>; rows: Map<string, string[]> }

const claimKey = (claim: string) => createHash('sha256').update(claim.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 16);
const pageKey = (p: { source_id: string; slug: string }) => p.source_id + '\t' + p.slug;
const list = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : []);

interface ContactRow { id: string; slug: string; frontmatter: Record<string, unknown> | string }
const CONTACT_COLUMNS = `c.frontmatter->>'${APPLE_CONTACT_ID_KEY}' AS id, c.slug,
  jsonb_build_object('emails',c.frontmatter->'emails','phones',c.frontmatter->'phones','company',c.frontmatter->'company','role',c.frontmatter->'role') AS frontmatter`;

/**
 * The emails, phones, company and role on a contact page, hashed. Group names are kept with the hash of the page they
 * were read with and count only while the page still says the same: a name can hold a number the page has since lost,
 * and only a number on the page is recognized in it.
 */
export function contactPageKey(frontmatter: Record<string, unknown>): string {
  const text = (v: unknown) => (typeof v === 'string' && v ? v : null);
  return createHash('sha256').update(JSON.stringify([list(frontmatter.emails), list(frontmatter.phones), text(frontmatter.company), text(frontmatter.role)])).digest('hex').slice(0, 16);
}

/** A contact's group names, or null when the source has not kept those that go with the page as it is. */
type GroupsOf = (contactId: string, pageKey: string) => string[] | null;

function contactOf(row: ContactRow, countryCode: string, groupsOf: GroupsOf, linkedByOther: boolean): LinkedContact {
  const fm = typeof row.frontmatter === 'string' ? JSON.parse(row.frontmatter) as Record<string, unknown> : row.frontmatter;
  const emails = list(fm.emails), phones = list(fm.phones), groups = groupsOf(row.id, contactPageKey(fm));
  const text = (v: unknown) => (typeof v === 'string' ? v : null);
  return { id: row.id, slug: row.slug, linkedByOther, emails, phones, groupsUnknown: groups === null,
    claims: personClaims(safePersonFields({ company: text(fm.company), jobTitle: text(fm.role), groups: groups ?? [] }, emails, phones, countryCode)) };
}

/** A page's emails and phones as exact identity matching compares them. */
function exactKeys(fm: Record<string, unknown>, countryCode: string): Set<string> {
  return new Set([...[fm.email, fm.emails].flatMap(strings).map(v => identityEmailKey(v)), ...[fm.phone, fm.phones].flatMap(strings).map(v => canonicalPhone(v, countryCode))].filter((k): k is string => !!k));
}

/** The one person page a contact matches now, by the rule that links it, or null. */
async function onlyMatch(engine: BrainEngine, contactsSourceId: string, c: LinkedContact, countryCode: string): Promise<string | null> {
  if (c.linkedByOther && (await linkContactPage(engine, contactsSourceId, c.slug, c.emails, c.phones, countryCode, { dryRun: true })).outcome !== 'one') return null;
  const { pages } = await exactPersonMatches(engine, contactsSourceId, c.emails, c.phones, countryCode);
  return pages.length === 1 && pages[0]!.slug.startsWith('people/') ? pageKey(pages[0]!) : null;
}

/**
 * Every person page this source's contact pages fill, with those contacts (oldest first), and every active row this
 * source wrote on a live page. A contact this source linked fills the page it is linked to. One another writer linked
 * keeps that link whatever it says, so it fills a linked page only while they share an email or a phone, else the page
 * it matches now. One table per read, joined here: an embedded database that was never analyzed
 * plans the joined statement as nested loops, a minute at 10,000 contacts.
 */
async function readPersonFactsView(engine: BrainEngine, contactsSourceId: string, countryCode: string, groupsOf: GroupsOf): Promise<PersonFactsView> {
  const linked = new Map<string, LinkedContact[]>(), rows = new Map<string, string[]>();
  const contacts = await engine.executeRaw<ContactRow & { page_id: number }>(
    `SELECT ${CONTACT_COLUMNS}, c.id AS page_id FROM pages c WHERE c.source_id=$1 AND c.deleted_at IS NULL AND c.frontmatter ? '${APPLE_CONTACT_ID_KEY}'`, [contactsSourceId]);
  const links = await engine.executeRaw<{ page_id: number; entity_id: string; established_by: string }>('SELECT page_id, entity_id, established_by FROM entity_identities WHERE source_id=$1', [contactsSourceId]);
  const own = new Map(links.map(r => [Number(r.page_id), r.entity_id]));
  const byOther = new Map(links.filter(r => r.established_by !== APPLE_CONTACTS_LINK_ORIGIN).map(r => [Number(r.page_id), r.entity_id]));
  const readable = new Set((await engine.executeRaw<{ id: string }>(`SELECT id FROM sources WHERE archived IS NOT TRUE AND COALESCE(config->>'kind','') NOT IN (${CONNECTOR_KINDS_SQL})`)).map(r => r.id));
  const members = await engine.executeRaw<{ page_id: number; entity_id: string }>(
    'SELECT page_id, entity_id FROM entity_identities WHERE source_id<>$1 AND entity_id=ANY($2::text[])', [contactsSourceId, [...new Set(own.values())]]);
  const written = await engine.executeRaw<{ source_id: string; slug: string; fact: string }>(
    `SELECT source_id, COALESCE(source_markdown_slug,entity_slug) AS slug, fact FROM facts WHERE source=$1 AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())`, [personFactSource(contactsSourceId)]);
  const live = new Set<string>(), pageOf = new Map<number, string>();
  const note = (found: Array<{ id: number; source_id: string; slug: string }>) => {
    for (const p of found) if (readable.has(p.source_id)) { live.add(pageKey(p)); pageOf.set(Number(p.id), pageKey(p)); }
  };
  note(await engine.executeRaw("SELECT id, source_id, slug FROM pages WHERE id=ANY($1::int[]) AND deleted_at IS NULL AND slug LIKE 'people/%'", [members.map(m => Number(m.page_id))]));
  const people = new Map<string, string[]>();
  for (const m of members) {
    const page = pageOf.get(Number(m.page_id));
    if (page) people.set(m.entity_id, [...people.get(m.entity_id) ?? [], page]);
  }
  const otherEntities = new Set(byOther.values());
  const keysOf = new Map(byOther.size ? (await engine.executeRaw<{ source_id: string; slug: string; frontmatter: Record<string, unknown> | string }>(
    "SELECT source_id, slug, jsonb_build_object('email',frontmatter->'email','emails',frontmatter->'emails','phone',frontmatter->'phone','phones',frontmatter->'phones') AS frontmatter FROM pages WHERE id=ANY($1::int[])",
    [members.filter(m => pageOf.has(Number(m.page_id)) && otherEntities.has(m.entity_id)).map(m => Number(m.page_id))])).map(r => [pageKey(r), exactKeys(typeof r.frontmatter === 'string' ? JSON.parse(r.frontmatter) as Record<string, unknown> : r.frontmatter, countryCode)]) : []);
  for (const row of contacts.sort((a, b) => Number(a.page_id) - Number(b.page_id))) {
    let pages = people.get(own.get(Number(row.page_id)) ?? '') ?? [];
    const linkedByOther = byOther.has(Number(row.page_id));
    if (!pages.length && !linkedByOther) continue;
    const contact = contactOf(row, countryCode, groupsOf, linkedByOther);
    if (linkedByOther) {
      const keys = exactKeys({ emails: contact.emails, phones: contact.phones }, countryCode);
      pages = pages.filter(page => [...keysOf.get(page) ?? []].some(k => keys.has(k)));
      const only = pages.length ? null : await onlyMatch(engine, contactsSourceId, contact, countryCode);
      if (only) { pages = [only]; live.add(only); }
    }
    for (const page of pages) linked.set(page, [...linked.get(page) ?? [], contact]);
  }
  const others = [...new Set(written.filter(r => r.slug && !live.has(pageKey(r))).map(r => r.slug))];
  if (others.length) note(await engine.executeRaw('SELECT id, source_id, slug FROM pages WHERE slug=ANY($1::text[]) AND deleted_at IS NULL', [others]));
  for (const row of written) {
    const key = pageKey(row);
    if (live.has(key)) rows.set(key, [...rows.get(key) ?? [], row.fact]);
  }
  return { linked, rows };
}

const wantedBy = (contact: LinkedContact) => {
  const keys = new Set(contact.claims.map(claimKey));
  return (fact: string) => keys.has(claimKey(fact)) || (contact.groupsUnknown && fact.startsWith(GROUP_CLAIM));
};
const appliedOf = (contact: LinkedContact | null): AppliedFacts => ({ contact: contact?.id ?? '', claims: (contact?.claims ?? []).map(claimKey), ...(contact?.groupsUnknown ? { groupsUnknown: true as const } : {}) });

/**
 * The first AppliedFacts of a source that has none (an earlier gbrain, or a changed connector setting): each person page
 * whose rows its contact still explains counts as applied. A page with a row no contact explains, or whose contact is
 * owed, is left out, so the run works it out.
 */
export async function firstAppliedFacts(engine: BrainEngine, contactsSourceId: string, countryCode: string, groupsOf: GroupsOf, owed: ReadonlySet<string>): Promise<AppliedFactsByPage> {
  const { linked, rows } = await readPersonFactsView(engine, contactsSourceId, countryCode, groupsOf);
  const [row] = await engine.executeRaw<{ v: unknown }>('SELECT completed_keys AS v FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [APPLE_CONTACTS_PERSON_FACTS_OP, contactsSourceId]);
  const stored = typeof row?.v === 'string' ? JSON.parse(row.v) as unknown : row?.v;
  const holders = (Array.isArray(stored) && stored[0] && typeof stored[0] === 'object' ? stored[0] : {}) as Record<string, string>;
  const applied: AppliedFactsByPage = {};
  for (const [page, contacts] of linked) {
    const explains = (c: LinkedContact) => (rows.get(page) ?? []).every(wantedBy(c));
    const contact = contacts.find(c => c.id === holders[page]) ?? contacts.find(c => c.claims.length && explains(c));
    if (contact && !owed.has(contact.id) && explains(contact)) applied[page] = appliedOf(contact);
  }
  for (const page of rows.keys()) if (!linked.has(page) && holders[page]) applied[page] = { contact: holders[page]!, claims: [] };
  return applied;
}

const sameApplied = (a: AppliedFacts | undefined, b: AppliedFacts) => a?.contact === b.contact && !!a.groupsUnknown === !!b.groupsUnknown && a.claims.join() === b.claims.join();

export interface ReconcilePersonFacts {
  countryCode: string;
  groupsOf: GroupsOf;
  /** What each page was last brought to; updated in place, page by page. */
  applied: AppliedFactsByPage;
  /** The run read every change, so a page no contact is linked to any more loses this source's rows. */
  complete: boolean;
  /** Every contact was read again: a claim with no trace on its page is written although it counts as applied. */
  recheck: boolean;
  /** The contact is held, or its page is gone while Contacts still has it: nothing on its person page is decided. No id: whether that is so of any contact. */
  unsure: (contactId: string | null) => boolean;
  failed: (slug: string, error: unknown) => void;
  log: (line: string) => void;
}

/**
 * Work out every person page's facts from the contacts linked to it now, and write only what differs. One contact fills
 * a page: the one it was filled from while that is still linked and says something, else the oldest that does.
 */
export async function reconcilePersonFacts(engine: BrainEngine, contactsSourceId: string, run: ReconcilePersonFacts): Promise<void> {
  const { applied } = run;
  const { linked, rows } = await readPersonFactsView(engine, contactsSourceId, run.countryCode, run.groupsOf);
  const matches = async (c: LinkedContact, page: string) => await onlyMatch(engine, contactsSourceId, c, run.countryCode) === page;
  /** A deleted page can be restored, and an archived source brought back: what was applied there still counts then. */
  const mayReturn = async (page: string) => (await engine.executeRaw(
    'SELECT 1 FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.source_id=$1 AND p.slug=$2 AND (p.deleted_at IS NOT NULL OR s.archived)', page.split('\t'))).length > 0;
  const first = async (contacts: LinkedContact[], page: string) => {
    for (const c of contacts) if (c.claims.length && await matches(c, page)) return c;
    return null;
  };
  for (const page of new Set([...linked.keys(), ...rows.keys(), ...Object.keys(applied)])) {
    const contacts = linked.get(page) ?? [], have = rows.get(page) ?? [], last = applied[page];
    // Nothing written and nothing to write: what the contact stopped saying is forgotten, so it can be said anew.
    if (!have.length && !contacts.some(c => c.claims.length)) {
      if (!last || (last.contact && run.unsure(last.contact))) continue;
      const still = contacts.find(c => c.id === last.contact);
      if (still) applied[page] = appliedOf(still);
      else if (run.complete && !await mayReturn(page)) delete applied[page];
      continue;
    }
    let current = contacts.find(c => c.id === last?.contact && (c.claims.length > 0 || c.groupsUnknown));
    if (current && !run.recheck && have.every(wantedBy(current)) && sameApplied(last, appliedOf(current))) continue;
    if (last?.contact && run.unsure(last.contact)) continue;
    // Rows nobody is on record for could be any contact's.
    if (!last?.contact && have.length && !contacts.length && run.unsure(null)) continue;
    if (current?.linkedByOther && !await matches(current, page)) current = undefined;
    // The contact this page was filled from left it, and an incomplete run may not have read who fills it now.
    if (!current && have.length && !run.complete) continue;
    const contact = current ?? await first(contacts, page);
    if (!contact && !have.length) continue;
    const given = new Set(last?.claims);
    const [source_id, slug] = page.split('\t') as [string, string];
    try {
      const result = await syncPersonFacts(engine, contactsSourceId, { source_id, slug }, contact?.claims ?? [], run.log, {
        mayAdd: claim => !given.has(claimKey(claim)) && !(last?.groupsUnknown && claim.startsWith(GROUP_CLAIM)),
        addUntraced: claim => run.recheck || (!!last?.groupsUnknown && claim.startsWith(GROUP_CLAIM)),
        keep: fact => !!contact && wantedBy(contact)(fact),
      });
      if (result !== 'skipped') applied[page] = appliedOf(contact);
    } catch (error) { run.failed(slug, error); }
  }
}
