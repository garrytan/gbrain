/**
 * Plan GST-3256, decision B: a contact whose emails and phones match exactly one people/ page gives that person page
 * three kinds of facts and nothing else: company (organization), job title and each Contacts group name, one row each in
 * the page's ## Facts fence. Phones, emails, the nickname and the contact id never leave the owner-only contact page, and
 * a value with an @ or seven or more digits, whoever's it is, is never written.
 *
 * reconcilePersonFacts works every person page out again from one complete read of Contacts and the person pages as they
 * are now (#13336); identity links and earlier runs decide nothing about it, except which claims a page was given before
 * (AppliedFacts), so a claim its owner ended is not written again.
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
import { sanitizeForJsonb } from '../batch-rows.ts';
import type { GBrainConfig } from '../config.ts';
import { parseMarkdown } from '../markdown.ts';
import type { OperationContext } from '../ops/contract.ts';
import { canonicalPhone } from '../phone-key.ts';
import { retireConnectorFacts } from '../persistence/connector-fact-retirement.ts';
import { CONNECTOR_KINDS_SQL } from '../persistence/connector-kinds.ts';
import { purgeableContentHashes } from '../persistence/purged-intent.ts';
import { identityEmailKey } from '../ops/whois.ts';
import type { Page } from '../types.ts';
import { decidedSets } from '../entities/identity-decisions.ts';
import { linkContactPage, strings } from './identity-match.ts';
import { appleContactRender, renderAppleContactPage } from './render.ts';
import { APPLE_CONTACT_ID_KEY, type AppleContact } from './types.ts';

/** op_checkpoints row (fingerprint = source id) of gbrain before #13336: each person page and the contact behind its facts. Read once, for the first AppliedFacts, then removed: that gbrain on the same brain would take facts off by it. */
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

/** A company, job title or group no person page may carry: an @ or seven or more digits, in any script, can be an address or a number. */
const mayHoldContactData = (value: string) => { const v = value.normalize('NFKC'); return v.includes('@') || (v.match(/\p{Nd}/gu) ?? []).length >= 7; };

/** The claims a person page should carry from these fields, one per company, job title and group. */
export function personClaims(fields: PersonFields): string[] {
  const clean = (value: string | null) => (value ?? '').replace(/\s+/g, ' ').trim().slice(0, 300);
  const claims = [
    clean(fields.company) ? 'Company: ' + clean(fields.company) : null,
    clean(fields.jobTitle) ? 'Job title: ' + clean(fields.jobTitle) : null,
    ...fields.groups.map(g => clean(g) ? 'Contacts group: ' + clean(g) : null),
  ].filter((c): c is string => c !== null);
  return [...new Set(claims)];
}

const slotOf = (claim: string) => claim.startsWith('Company: ') ? 'company' : claim.startsWith('Job title: ') ? 'job_title' : null;

export type PersonFactsWrite = 'written' | 'unchanged' | 'skipped';

export interface PersonFactsRule {
  /** A claim the page may be given now; any other one missing from it was ended by someone, and stays ended. */
  mayAdd: (claim: string) => boolean;
  /** Give it a claim mayAdd refuses when the page has no row of it at all, nor a row that names no entity, ended ones included. */
  addUntraced: boolean;
  /** Asked of the page as it is right before each claim is written; no ends it with 'skipped'. */
  stillMatches?: (page: Page) => Promise<boolean>;
}

/** The page gets exactly the claims, no more and no less. */
const CLAIMS_ONLY: PersonFactsRule = { mayAdd: () => true, addUntraced: false };

/**
 * Bring this source's rows on one person page to claims (empty retires them all). A missing page writes nothing
 * ('skipped'), nor does one that changed so that rule.stillMatches says no, or that changes while a claim is written; a
 * claim the owner withdrew or purged stays away.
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
    if (wanted.has(row.fp) && !kept.has(row.fp)) kept.add(row.fp); else retire.push(row);
  }
  const missing = claims.filter(c => !kept.has(fpOf.get(c)!) && !known.has(fpOf.get(c)!));
  const asked = rule.addUntraced ? missing.filter(c => !rule.mayAdd(c)) : [];
  const traced = new Set(asked.length ? (await engine.executeRaw<{ fp: string }>(
    'SELECT DISTINCT gbrain_fact_fingerprint(fact) AS fp FROM facts WHERE source_id=$1 AND (source_markdown_slug=$2 OR entity_slug=$2 OR entity_slug IS NULL)', [person.source_id, person.slug])).map(r => r.fp) : []);
  const add = missing.filter(c => rule.mayAdd(c) || (asked.includes(c) && !traced.has(fpOf.get(c)!)));
  if (!add.length && !retire.length) return 'unchanged';
  if (add.length) {
    const { operationsByName } = await import('../operations.ts');
    const ctx = { engine, config: { engine: engine.kind } as unknown as GBrainConfig, remote: false, dryRun: false, sourceId: person.source_id,
      logger: { info: () => {}, warn: () => {}, error: () => {} } } as unknown as OperationContext;
    for (const claim of add) {
      const snapshot = await engine.readPageSnapshot(person.slug, { sourceId: person.source_id });
      if (!snapshot || snapshot.page.deleted_at || (rule.stillMatches && !await rule.stillMatches(snapshot.page))) return 'skipped';
      const slot = slotOf(claim);
      const old = slot ? retire.find(r => slotOf(r.fact) === slot) : undefined;
      try {
        await operationsByName.remember!.handler(ctx, { fact: claim, entity: person.slug, source_id: person.source_id, provenance: tag, infer_entity: false,
          ...(rule.stillMatches ? { expected_revision: snapshot.revision } : {}),          ...(old ? { replaces: old.id } : {}) });
      } catch (error) {
        const e = error as { code?: string; canonical?: string; reason?: string; message?: string };
        const says = (code: string) => [e.code, e.canonical, e.reason].includes(code) || (e.message ?? '').includes(code);
        if (rule.stillMatches && says('revision_conflict')) return 'skipped';
        if (says('purged_content')) log('[apple-contacts] ' + contactsSourceId + ': a fact its owner purged from ' + person.slug + ' was left out');
        else if (says('fact_withdrawn')) log('[apple-contacts] ' + contactsSourceId + ': ' + person.slug + ' had "' + claim + '" withdrawn by its owner; left withdrawn');
        else throw error;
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
  await dropPersonFactHolders(engine, contactsSourceId);
  return retired;
}

export async function dropPersonFactHolders(engine: BrainEngine, contactsSourceId: string): Promise<void> {
  await engine.executeRaw('DELETE FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [APPLE_CONTACTS_PERSON_FACTS_OP, contactsSourceId]);
}

/** The step every source removal runs before the row delete: an apple-contacts source retires its person-page rows first. */
export async function retirePersonFactsBeforeRemove(engine: BrainEngine, sourceId: string): Promise<void> {
  const [src] = await engine.executeRaw<{ kind: string | null }>("SELECT config->>'kind' AS kind FROM sources WHERE id=$1", [sourceId]);
  if (src?.kind === 'apple-contacts') await retireAllPersonFacts(engine, sourceId);
}

/**
 * What the last run brought one person page to: the contact its facts come from and each claim it was given (hashed).
 * A claim listed here and missing from the page was ended by someone (replaced, withdrawn, deleted from the page), so
 * it is not written again until the contact stops saying it and says it anew; once the page no longer follows that
 * contact, ended keeps it with the contact that says it. page is the page's id: the record follows a renamed page and is not
 * another page's that takes its name. Kept in the source's saved state.
 */
export interface AppliedFacts { contact: string; claims: string[]; ended?: Record<string, string>; page?: number }
export type AppliedFactsByPage = Record<string, AppliedFacts>;

const claimKey = (claim: string) => createHash('sha256').update(claim.replace(/\s+/g, ' ').trim().toLowerCase()).digest('hex').slice(0, 16);
const pageKey = (p: { source_id: string; slug: string }) => p.source_id + '\t' + p.slug;
const object = (v: Record<string, unknown> | string) => (typeof v === 'string' ? JSON.parse(v) as Record<string, unknown> : v);
const fieldsJson = (...keys: string[]) => `jsonb_build_object(${keys.map(k => `'${k}',frontmatter->'${k}'`).join(',')}) AS frontmatter`;

interface ReadContact {
  id: string;
  /** What its person page should carry. */
  claims: string[];
  /** Every claim it makes (hashed), those no person page may carry included. */
  said: Set<string>;
}

/** One complete read of Contacts beside the brain as it is now. */
interface PersonFactsView {
  /** By person page: the contacts that match it and no other, oldest contact page first. A contact in unsure is not among them. */
  matching: Map<string, ReadContact[]>;
  /** By person page: the emails and phones it was matched by. */
  keys: Map<string, string>;
  keysOf: (page: Pick<Page, 'frontmatter'>) => string[];
  /** What the owner had decided (ownerDecided). */
  decided: string;
  /** By live page with an email, a phone or a row: its id. */
  ids: Map<string, number>;
  /** By live page: this source's active rows. */
  rows: Map<string, string[]>;
  /** Contacts nothing can be decided about: the contact page does not say what Contacts says, the owner purged a page that said it, or two or more person pages match. */
  unsure: Set<string>;
  /** The contacts two or more person pages match. */
  ambiguous: string[];
}

/** Does the contact page say what the contact says? Tags people added beside its groups do not count. */
function sameContact(data: ReturnType<typeof appleContactRender>['data'], card: { fm: Record<string, unknown>; tags: string[] }): boolean {
  const list = (v: unknown) => (Array.isArray(v) ? v : []);
  const said = [data.emails, data.phones, data.organization || null, data.title || null];
  const tags = new Set(card.tags.map(t => t.trim()));
  return JSON.stringify(said) === JSON.stringify([list(card.fm.emails), list(card.fm.phones), card.fm.company || null, card.fm.role || null]) && data.groups.every(g => !g.name || tags.has(g.name.trim()));
}

const fieldsOf = (data: ReturnType<typeof appleContactRender>['data']): PersonFields => ({ company: data.organization, jobTitle: data.title, groups: data.groups.flatMap(g => (g.name ? [g.name] : [])) });
const saidBy = (fields: PersonFields) => new Set(personClaims(fields).map(claimKey));

/** Who the owner said is who, and which contact pages the owner purged: read first, and again (as) before each claim is written. */
async function ownerDecided(engine: BrainEngine, contactsSourceId: string) {
  const identities = await engine.listIdentityDecisions();
  const purges = await engine.executeRaw<{ h: string }>('SELECT content_hash AS h FROM page_purges WHERE source_id=$1 ORDER BY content_hash', [contactsSourceId]);
  return { identities, purged: new Set(purges.map(r => r.h)), as: JSON.stringify([identities, purges]) };
}

/** One table per read, joined here: an embedded database that was never analyzed plans the joined statement as nested loops, a minute at 10,000 contacts. */
async function readPersonFactsView(engine: BrainEngine, contactsSourceId: string, run: Pick<ReconcilePersonFacts, 'contacts' | 'countryCode' | 'contactsDir' | 'held'>): Promise<PersonFactsView> {
  const keysOf = (emails: string[], phones: string[]) => new Set([...emails.map(v => identityEmailKey(v)), ...phones.map(v => canonicalPhone(v, run.countryCode))].filter((k): k is string => !!k));
  const readable = (await engine.executeRaw<{ id: string }>(`SELECT id FROM sources WHERE archived IS NOT TRUE AND COALESCE(config->>'kind','') NOT IN (${CONNECTOR_KINDS_SQL})`)).map(r => r.id);
  const personKeys = ({ frontmatter: fm }: Pick<Page, 'frontmatter'>) => [...keysOf([fm.email, fm.emails].flatMap(strings), [fm.phone, fm.phones].flatMap(strings))].sort();
  const people = new Map<string, Set<string>>(), ids = new Map<string, number>(), keys = new Map<string, string>();
  for (const p of await engine.executeRaw<{ id: number; source_id: string; slug: string; frontmatter: Record<string, unknown> | string }>(
    `SELECT id, source_id, slug, ${fieldsJson('email', 'emails', 'phone', 'phones')} FROM pages WHERE type='person' AND deleted_at IS NULL AND source_id=ANY($1::text[]) AND frontmatter ?| ARRAY['email','emails','phone','phones']`, [readable])) {
    const page = pageKey(p), own = personKeys({ frontmatter: object(p.frontmatter) });
    ids.set(page, Number(p.id));
    keys.set(page, own.join());
    for (const key of own) people.set(key, (people.get(key) ?? new Set()).add(page));
  }
  const cards = (await engine.executeRaw<{ page_id: number; slug: string; id: string; frontmatter: Record<string, unknown> | string }>(
    `SELECT id AS page_id, slug, frontmatter->>'${APPLE_CONTACT_ID_KEY}' AS id, ${fieldsJson('emails', 'phones', 'company', 'role')} FROM pages WHERE source_id=$1 AND deleted_at IS NULL AND frontmatter ? '${APPLE_CONTACT_ID_KEY}'`, [contactsSourceId]))
    .sort((a, b) => Number(a.page_id) - Number(b.page_id));
  const tags = new Map<number, string[]>();
  for (const t of await engine.executeRaw<{ page_id: number; tag: string }>('SELECT page_id, tag FROM tags WHERE page_id=ANY($1::int[])', [cards.map(c => Number(c.page_id))])) {
    tags.set(Number(t.page_id), [...tags.get(Number(t.page_id)) ?? [], t.tag]);
  }
  const { identities, purged, as: decided } = await ownerDecided(engine, contactsSourceId);
  const apart = decidedSets(identities).apart;
  const toldApart = new Set(apart.flat().map(pageKey));

  /** The page this contact renders is one its owner purged. The contact page beside it can be an earlier or later version. */
  const ownerPurged = (render: ReturnType<typeof appleContactRender>) => purged.size > 0 && [false, true].some(apartFromNamesake => {
    const page = renderAppleContactPage(render, apartFromNamesake, run.contactsDir);
    return page !== null && purgeableContentHashes(parseMarkdown(sanitizeForJsonb(page.markdown), page.relPath), page.relPath).some(h => purged.has(h));
  });

  const matching = new Map<string, ReadContact[]>(), ambiguous: string[] = [];
  // Until its page and its contact are seen to agree. A page with no contact is a deletion that waits; a contact with no
  // page is one whose page someone removed, unless it has no email and no phone (it never has a page).
  const unsure = new Set([...run.held, ...cards.map(c => c.id)]);
  for (const [id, contact] of run.contacts) if (contact.emails.length || contact.phones.length) unsure.add(id);
  for (const card of cards) {
    const contact = run.contacts.get(card.id);
    if (!contact || run.held.has(card.id)) continue;
    const render = appleContactRender(contact), { data } = render;
    if (!sameContact(data, { fm: object(card.frontmatter), tags: tags.get(Number(card.page_id)) ?? [] })) continue;
    const pages = new Set([...keysOf(data.emails, data.phones)].flatMap(k => [...people.get(k) ?? []]));
    if (pages.size > 1) { ambiguous.push(card.id); continue; }
    if (pages.size && ownerPurged(render)) continue;
    unsure.delete(card.id);
    const [page] = pages;
    if (!page || !page.split('\t')[1]!.startsWith('people/')) continue;
    // The owner said who this contact is not: the rule that links it decides.
    if (toldApart.has(pageKey({ source_id: contactsSourceId, slug: card.slug }))
      && (await linkContactPage(engine, contactsSourceId, card.slug, data.emails, data.phones, run.countryCode, { apart, dryRun: true })).outcome !== 'one') continue;
    const fields = fieldsOf(data);
    const may = (v: string | null) => (v && !mayHoldContactData(v) ? v : null);
    matching.set(page, [...matching.get(page) ?? [], { id: card.id, said: saidBy(fields),
      claims: personClaims({ company: may(fields.company), jobTitle: may(fields.jobTitle), groups: fields.groups.filter(g => !mayHoldContactData(g)) }) }]);
  }

  const rows = new Map<string, string[]>();
  const written = await engine.executeRaw<{ source_id: string; slug: string; fact: string }>(
    `SELECT source_id, COALESCE(source_markdown_slug,entity_slug) AS slug, fact FROM facts WHERE source=$1 AND expired_at IS NULL AND (valid_until IS NULL OR valid_until > now())`, [personFactSource(contactsSourceId)]);
  const others = [...new Set(written.filter(r => r.slug && !ids.has(pageKey(r))).map(r => r.slug))];
  if (others.length) {
    for (const p of await engine.executeRaw<{ id: number; source_id: string; slug: string }>('SELECT id, source_id, slug FROM pages WHERE slug=ANY($1::text[]) AND source_id=ANY($2::text[]) AND deleted_at IS NULL', [others, readable])) ids.set(pageKey(p), Number(p.id));
  }
  for (const row of written) if (ids.has(pageKey(row))) rows.set(pageKey(row), [...rows.get(pageKey(row)) ?? [], row.fact]);
  return { matching, keys, keysOf: personKeys, decided, ids, rows, unsure, ambiguous };
}

const appliedOf = (contact: ReadContact | null, ended: Record<string, string> = {}): AppliedFacts => ({ contact: contact?.id ?? '', claims: (contact?.claims ?? []).map(claimKey), ...(Object.keys(ended).length ? { ended } : {}) });

/**
 * The first AppliedFacts of a source that has none (an earlier gbrain, or a changed connector setting): each person page
 * whose rows its contact still explains counts as applied. A page with a row no contact explains is left out, so the
 * run works it out. A contact that waited for the owner may have been settled since: of its claims, only those the page
 * has, or that someone else than this sync ended there, count.
 */
async function firstAppliedFacts(engine: BrainEngine, contactsSourceId: string, { matching, rows }: PersonFactsView, { owed, waited }: Pick<ReconcilePersonFacts, 'owed' | 'waited'>): Promise<AppliedFactsByPage> {
  const [row] = await engine.executeRaw<{ v: unknown }>('SELECT completed_keys AS v FROM op_checkpoints WHERE op=$1 AND fingerprint=$2', [APPLE_CONTACTS_PERSON_FACTS_OP, contactsSourceId]);
  const stored = typeof row?.v === 'string' ? JSON.parse(row.v) as unknown : row?.v;
  const holders = (Array.isArray(stored) && stored[0] && typeof stored[0] === 'object' ? stored[0] : {}) as Record<string, string>;
  const applied: AppliedFactsByPage = {};
  const taken = waited.size ? await endedBySync(engine, contactsSourceId, EVER) : null;
  for (const [page, contacts] of matching) {
    const explains = (c: ReadContact) => (rows.get(page) ?? []).every(fact => c.said.has(claimKey(fact)));
    const contact = contacts.find(c => c.id === holders[page]) ?? contacts.find(c => c.claims.length && explains(c));
    if (!contact || owed.has(contact.id) || !explains(contact)) continue;
    applied[page] = appliedOf(contact);
    if (!waited.has(contact.id)) continue;
    const left = new Set((await engine.executeRaw<{ claim: string }>(`SELECT c AS claim FROM unnest($3::text[]) AS t(c) WHERE gbrain_fact_fingerprint(c) IN (SELECT gbrain_fact_fingerprint(fact) FROM facts
      WHERE source_id=$1 AND (source_markdown_slug=$2 OR entity_slug=$2 OR entity_slug IS NULL))`, [...page.split('\t'), contact.claims])).map(r => claimKey(r.claim)));
    applied[page]!.claims = applied[page]!.claims.filter(c => left.has(c) && !taken?.get(page)?.has(c));
  }
  for (const page of rows.keys()) if (!matching.has(page) && holders[page]) applied[page] = { contact: holders[page]!, claims: [] };
  return applied;
}

/** Before anything is decided: a record goes where its page went, and none stays for another page that took the name. */
async function followRenames(engine: BrainEngine, applied: AppliedFactsByPage, ids: ReadonlyMap<string, number>): Promise<void> {
  const elsewhere = Object.entries(applied).filter(([page, last]) => last.page !== undefined && ids.get(page) !== last.page);
  if (elsewhere.length) {
    type Row = { id: number; source_id: string; slug: string; was?: string };
    const now = new Map((await engine.executeRaw<Row>('SELECT id, source_id, slug FROM pages WHERE id=ANY($1::int[]) AND deleted_at IS NULL', [elsewhere.map(([, last]) => last.page)])).map(p => [Number(p.id), p]));
    // A rename that found the new name already imported keeps that page's id, and leaves the alias.
    const renamed = new Map((await engine.executeRaw<Row>(`SELECT p.id, p.source_id, p.slug, a.alias_slug AS was FROM slug_aliases a JOIN pages p ON p.source_id=a.source_id AND p.slug=a.canonical_slug AND p.deleted_at IS NULL
      WHERE a.notes='rename' AND a.alias_slug=ANY($1::text[])`, [elsewhere.map(([page]) => page.split('\t')[1])])).map(p => [pageKey({ source_id: p.source_id, slug: p.was! }), p]));
    const moved = elsewhere.flatMap(([page, last]): Array<{ page: string; last: AppliedFacts; to: Row | null }> => { const to = now.get(last.page!) ?? renamed.get(page); return to ? [{ page, last, to }] : ids.has(page) ? [{ page, last, to: null }] : []; });
    for (const { page } of moved) delete applied[page];
    for (const { last, to } of moved) if (to) applied[pageKey(to)] ??= { ...last, page: Number(to.id) };
  }
  for (const [page, last] of Object.entries(applied)) if (last.page === undefined && ids.has(page)) last.page = ids.get(page)!;
}

const EVER = '1970-01-01T00:00:00Z';
/**
 * Claims (hashed, by page) whose last row this sync ended itself after since: taken off, or replaced by a row of its
 * own. The write journal names every row it took off, in any gbrain version and also in a run that died. A row of the
 * same claim that anyone else ended later, their own copy included, says that they ended it.
 */
async function endedBySync(engine: BrainEngine, contactsSourceId: string, since: string): Promise<Map<string, Set<string>>> {
  const own = await engine.executeRaw<{ id: number; source_id: string; slug: string; fact: string }>(`SELECT f.id, f.source_id, f.source_markdown_slug AS slug, f.fact FROM facts f
    WHERE f.source=$1 AND f.source_markdown_slug IS NOT NULL AND f.expired_at > $2::timestamptz AND (EXISTS (SELECT 1 FROM facts s WHERE s.id=f.superseded_by AND s.source=$1)
      OR f.id IN (SELECT jsonb_array_elements_text(r.outcome->'fact_ids')::bigint FROM persistence_requests r WHERE r.operation='retire_connector_facts' AND r.state='committed' AND jsonb_typeof(r.outcome->'fact_ids')='array'))`, [personFactSource(contactsSourceId), since]);
  const ended = new Map<string, Set<string>>();
  if (!own.length) return ended;
  // Matched the way remember matches a claim. A row that names no entity counts on every page of its source, as it does while it is active.
  const later = new Set((await engine.executeRaw<{ id: number }>(`WITH own AS (SELECT id, source_id, source_markdown_slug AS slug, expired_at, gbrain_fact_fingerprint(fact) AS fp FROM facts WHERE id=ANY($1::bigint[]))
    SELECT DISTINCT o.id FROM own o JOIN facts f ON f.source_id=o.source_id AND gbrain_fact_fingerprint(f.fact)=o.fp LEFT JOIN own x ON x.id=f.id
    WHERE x.id IS NULL AND COALESCE(f.expired_at,f.valid_until) BETWEEN o.expired_at AND clock_timestamp()
      AND (f.source_markdown_slug=o.slug OR f.entity_slug=o.slug OR f.entity_slug IS NULL)`, [own.map(r => Number(r.id))])).map(r => Number(r.id)));
  for (const r of own) if (!later.has(Number(r.id))) ended.set(pageKey(r), (ended.get(pageKey(r)) ?? new Set()).add(claimKey(r.fact)));
  return ended;
}

export interface ReconcilePersonFacts {
  /** Every contact, from one complete read of Contacts. */
  contacts: ReadonlyMap<string, AppleContact>;
  countryCode: string;
  contactsDir: string;
  /** What each page was last brought to, or undefined when this source has not kept it yet. */
  applied: AppliedFactsByPage | undefined;
  /** When applied was worked out, on the database's clock: rows this sync ended later are missing from their pages by its own doing. */
  appliedAt: string | undefined;
  /** Contacts an earlier gbrain still owed, or that changed since: a first AppliedFacts never counts them as applied. */
  owed: ReadonlySet<string>;
  /** Contacts an earlier gbrain had listed for the owner: a first AppliedFacts counts only the claims that left a row on their page. */
  waited: ReadonlySet<string>;
  /** Contacts whose last change could not be applied: nothing on their person page is decided. */
  held: ReadonlySet<string>;
  /** Every contact was asked for again: a claim with no trace on its page, or that this sync ever took off itself, is written although it counts as applied. */
  recheck: boolean;
  failed: (slug: string, error: unknown) => void;
  log: (line: string) => void;
}

/**
 * Work out every person page's facts from the contacts that match it now, and write only what differs. One contact fills
 * a page: the one it was filled from while that still matches and says something, else the oldest that does. Everything
 * is read before anything is written. Returns what each page was brought to and the contacts two or more people match.
 */
export async function reconcilePersonFacts(engine: BrainEngine, contactsSourceId: string, run: ReconcilePersonFacts): Promise<{ applied: AppliedFactsByPage; appliedAt: string; ambiguous: string[] }> {
  const view = await readPersonFactsView(engine, contactsSourceId, run);
  const { matching, rows, unsure } = view;
  const applied = run.applied ?? await firstAppliedFacts(engine, contactsSourceId, view, run);
  await followRenames(engine, applied, view.ids);
  const clock = async () => (await engine.executeRaw<{ at: string }>('SELECT clock_timestamp()::text AS at'))[0]!.at;
  const since = run.appliedAt ?? await clock();
  /** What this sync took off itself since then isn't counted as given any more, so it isn't taken for the owner's doing. */
  const forgetEnded = async (from: string, pages?: ReadonlySet<string>) => {
    for (const [page, claims] of await endedBySync(engine, contactsSourceId, from)) {
      const last = applied[page];
      if (last && (!pages || pages.has(page))) applied[page] = { ...last, claims: last.claims.filter(c => !claims.has(c)) };
    }
  };
  if (run.recheck) await forgetEnded(EVER);
  else if (run.applied && run.appliedAt) await forgetEnded(since);
  const record = (page: string, next: AppliedFacts) => { applied[page] = { ...next, page: view.ids.get(page) ?? applied[page]?.page }; };
  /** A deleted page can be restored, and an archived source brought back: what was applied there still counts then. */
  const mayReturn = async (page: string) => (await engine.executeRaw(
    'SELECT 1 FROM pages p JOIN sources s ON s.id=p.source_id WHERE p.source_id=$1 AND p.slug=$2 AND (p.deleted_at IS NOT NULL OR s.archived)', page.split('\t'))).length > 0;
  /** Claims someone ended on this page that a contact it no longer follows still says; a contact nothing is known about still counts. */
  const endedOn = (last: AppliedFacts | undefined, have: string[], next: string): Record<string, string> => {
    const there = new Set(have.map(claimKey));
    const left = last?.contact && last.contact !== next ? last.claims.filter(c => !there.has(c)).map(c => [c, last.contact]) : [];
    return Object.fromEntries([...Object.entries(last?.ended ?? {}), ...left].filter(([claim, id]) => {
      const contact = run.contacts.get(id!);
      return contact ? saidBy(fieldsOf(appleContactRender(contact).data)).has(claim!) : unsure.has(id!);
    }));
  };
  let touched = !run.appliedAt;
  const unfinished = new Set<string>();
  for (const page of new Set([...matching.keys(), ...rows.keys(), ...Object.keys(applied)])) {
    const have = rows.get(page) ?? [], last = applied[page];
    if (last?.contact && unsure.has(last.contact)) continue;
    const contacts = matching.get(page) ?? [];
    // Rows nobody is on record for could be those of any contact nothing can be decided about.
    if (!last?.contact && have.length && !contacts.length && unsure.size) continue;
    const before = contacts.find(c => c.id === last?.contact);
    const contact = before?.claims.length ? before : contacts.find(c => c.claims.length) ?? null;
    if (!contact && !have.length) {
      // Nothing written and nothing to write: what the contact stopped saying is forgotten, so it can be said anew.
      const next = appliedOf(before ?? null, endedOn(last, have, before?.id ?? ''));
      if (before) record(page, next);
      else if (last && !await mayReturn(page)) { if (next.ended) record(page, next); else delete applied[page]; }
      continue;
    }
    const next = appliedOf(contact, endedOn(last, have, contact?.id ?? '')), wanted = new Set(next.claims), given = new Set([...last?.claims ?? [], ...Object.keys(next.ended ?? {})]);
    if (!run.recheck && last?.contact === next.contact && last.claims.join() === next.claims.join() && have.every(fact => wanted.has(claimKey(fact)))) {
      if (last.ended) record(page, next);
      continue;
    }
    const [source_id, slug] = page.split('\t') as [string, string];
    // Until the page is done: rows it was given count as this contact's, and what it was given before still does.
    if (contact) record(page, { ...next, claims: last?.claims ?? [] });
    touched = true;
    const stillMatches = async (now: Page) => now.type === 'person' && view.keysOf(now).join() === view.keys.get(page) && (await ownerDecided(engine, contactsSourceId)).as === view.decided;
    try {
      const result = await syncPersonFacts(engine, contactsSourceId, { source_id, slug }, contact?.claims ?? [], run.log, { mayAdd: claim => !given.has(claimKey(claim)), addUntraced: run.recheck, stillMatches });
      if (result !== 'skipped') { record(page, next); continue; }
      run.log(`[apple-contacts] ${contactsSourceId}: ${slug} changed while its facts were worked out; the next run works them out again`);
    } catch (error) { run.failed(slug, error); }
    unfinished.add(page);
  }
  if (unfinished.size) await forgetEnded(since, unfinished);
  return { applied, appliedAt: touched ? await clock() : since, ambiguous: view.ambiguous };
}
