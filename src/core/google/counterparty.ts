/**
 * Counterparty resolution for open loops (#5504, wave 14 P4.1).
 *
 * A loop's counterparty is a person named in a connector source (a Gmail
 * sweep), while the person's page often lives in another source (`default`
 * on a federated brain). Resolution runs in two steps and records the source
 * it landed in, so `open_loops.counterparty_source_id` can confine every
 * later read to one (source, slug) page:
 *
 *   1. the loop's OWN source: the one page that has the address, by the exact
 *      match `gbrain whois` makes (#13293). The name is read only when no
 *      address was given, through the ordinary resolver, any high-confidence
 *      arm (never the slugify fallback). Two contacts can share a name, and a
 *      stranger can sign with one, so an address no page has, and a name two
 *      people here share, stay unresolved;
 *   2. failing that, ACROSS sources by identity only (T8): the exact email
 *      as a page alias (one live page in one other source), or a page the
 *      own-source hit belongs to through `entity_identities` whose canonical
 *      member sits elsewhere. A display name never crosses a source
 *      boundary, and a tie (two sources match) stays unresolved.
 *
 * Facts stay in the connector source (T5): this module only decides where
 * the loop row and its typed edge point.
 */
import type { BrainEngine } from '../engine.ts';
import { NAME_KEY_PAGE_DIRS } from '../entities/basename-dirs.ts';
import { listEntityIdentities } from '../entity-identity.ts';
import { exactIdentityStatement, type ExactIdentityProbes, type ExactIdentityRow } from '../engine-sql/exact-identity.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { isMissingSchemaObject } from '../utils.ts';

/** Pages of one source read per address or name; past it nobody is named. */
const EXACT_CANDIDATES = 100;
/** Pages compared as one person; with more, nobody is named. */
const ONE_PERSON_PAGES = 10;
/** Who made an identity link that nobody has looked at (google/contact-identity.ts, apple-contacts/identity-match.ts). */
const UNCONFIRMED_LINKS: ReadonlySet<string> = new Set(['google-contacts', 'apple-contacts']);
const ENTITY_DIRS: ReadonlySet<string> = new Set(NAME_KEY_PAGE_DIRS);

export interface ResolvedCounterparty {
  slug: string;
  sourceId: string;
  via: 'same_source' | 'identity_canonical' | 'email_alias';
}

/** The identity group's canonical member when the page has one in ANOTHER source. */
async function canonicalTwin(engine: BrainEngine, sourceId: string, slug: string): Promise<{ slug: string; sourceId: string } | null> {
  try {
    const rows = await engine.executeRaw<{ slug: string; source_id: string }>(
      `SELECT c.slug, ei.source_id
         FROM entity_identities me
         JOIN pages p ON p.id = me.page_id AND p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
         JOIN entity_identities ei ON ei.entity_id = me.entity_id AND ei.canonical AND ei.source_id <> $1
         JOIN pages c ON c.id = ei.page_id AND c.deleted_at IS NULL
        LIMIT 2`,
      [sourceId, slug],
    );
    return rows.length === 1 ? { slug: rows[0]!.slug, sourceId: rows[0]!.source_id } : null;
  } catch (err) {
    if (isMissingSchemaObject(err, 'table', 'entity_identities')) return null;
    throw err;
  }
}

/** The address as an alias key, or null when the key drops part of it (a leading apostrophe) and would be another address. */
const addressAliasKey = (email: string): string | null => normalizeAlias(email) === email ? email : null;

/** A live page in exactly one other source that declares the exact email as an alias. */
async function emailAliasElsewhere(engine: BrainEngine, sourceId: string, email: string): Promise<{ slug: string; sourceId: string } | null> {
  const norm = addressAliasKey(email);
  if (!norm?.includes('@')) return null;
  try {
    const rows = await engine.executeRaw<{ slug: string; source_id: string }>(
      `SELECT DISTINCT pa.slug, pa.source_id
         FROM page_aliases pa
         JOIN pages p ON p.slug = pa.slug AND p.source_id = pa.source_id AND p.deleted_at IS NULL
        WHERE pa.alias_norm = $1 AND pa.source_id <> $2
        LIMIT 2`,
      [norm, sourceId],
    );
    return rows.length === 1 ? { slug: rows[0]!.slug, sourceId: rows[0]!.source_id } : null;
  } catch (err) {
    if (isMissingSchemaObject(err, 'table', 'page_aliases')) return null;
    throw err;
  }
}

/** What the detector or the model saw of the counterparty; either may be empty. */
export interface CounterpartyRef { name?: string | null; email?: string | null }

/**
 * The address in the text given, lowercased, without the names around it, or
 * null when it holds none (`n/a`). Several are kept as a list, and text with an
 * `@` that is no plain address is kept as it is; neither matches a page.
 */
export function givenAddress(email: string | null | undefined): string | null {
  const text = (email ?? '').trim().toLowerCase();
  // A quote or bracket next to the @ means a part we do not parse, which can itself look like someone else's address.
  const found = /"\s*@|[()<>]@|@["()<>]/.test(text) ? [] : text.match(/[^\s<>()",;:]+@[^\s<>()",;:]+/g) ?? [];
  const addresses = [...new Set(found.map((address) => address.replace(/^'(.*)'$/, '$1')))];
  return addresses.join(', ') || (text.includes('@') ? text : null);
}

/** The spellings one name is stored under: as written, without accents, its words joined by a space, `-` or `_`, and as the end of a slug. */
async function nameProbes(name: string): Promise<Partial<ExactIdentityProbes>> {
  const { identityNameKey } = await import('../ops/whois.ts');
  const plain = identityNameKey(name);
  const words = plain.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  const keys = [...new Set([normalizeAlias(name), plain, ...[' ', '-', '_'].map((sep) => words.join(sep))].filter(Boolean))];
  return { titleKeys: keys, titleRaw: name, aliasKeys: keys, basenames: words.length ? [words.join('-')] : [] };
}

/** `tied`: several people here match, so nobody is named. */
export interface OwnSourceMatch { slug: string | null; tied?: true }

/**
 * The page to take when several with one key are one person, else null: all of
 * them in one identity group, or one contact saved twice, with the same name
 * and an address they share (`sameAddress`: the key is one). Pages in two groups, pages the owner
 * recorded as different people, also through a page their group holds, and
 * linked contacts whose names disagree stay apart.
 */
async function onePerson(engine: BrainEngine, sourceId: string, slugs: string[], sameAddress: boolean): Promise<string | null> {
  if (slugs.length > ONE_PERSON_PAGES) return null;
  const { decidedSets, memberKey } = await import('../entities/identity-decisions.ts');
  const { namesAgree } = await import('../entities/name-variants.ts');
  const here = (slug: string) => ({ source_id: sourceId, slug });
  const members = new Map(slugs.map((slug) => [memberKey(here(slug)), here(slug)]));
  const links = [];
  for (const slug of slugs) {
    const group = await listEntityIdentities(engine, { slug, slugSourceId: sourceId });
    for (const { source_id, slug: member } of group) members.set(memberKey({ source_id, slug: member }), { source_id, slug: member });
    const link = group.find((m) => m.source_id === sourceId && m.slug === slug);
    if (link) links.push(link);
  }
  if (new Set(links.map((link) => link.entity_id)).size > 1) return null;
  const { apart } = decidedSets(await engine.listIdentityDecisions());
  if (apart.some((set) => set.filter((member) => members.has(memberKey(member))).length > 1)) return null;
  const names: string[] = [];
  const addresses: Array<Set<string>> = [];
  for (const { source_id, slug } of members.values()) {
    const page = await engine.getPage(slug, { sourceId: source_id });
    const distinct = [page?.frontmatter?.distinct_from].flat();
    if ([...members.values()].some((other) => other.slug !== slug && distinct.includes(other.slug))) return null;
    if (source_id !== sourceId || !slugs.includes(slug)) continue;
    names.push(page?.title?.trim() ?? '');
    addresses.push(new Set([page?.frontmatter?.email, page?.frontmatter?.emails].flat().filter((a) => typeof a === 'string').map((a) => a.trim().toLowerCase()).filter(Boolean)));
  }
  if (links.length < slugs.length) {
    const keys = new Set(names.map(normalizeAlias));
    const shared = sameAddress || [...addresses[0] ?? []].some((address) => addresses.every((own) => own.has(address)));
    if (!shared || keys.size > 1 || keys.has('')) return null;
  } else if (links.some((link) => UNCONFIRMED_LINKS.has(link.established_by)) && names.some((a) => names.some((b) => namesAgree(a, b) === false))) return null;
  return (links.find((link) => link.canonical) ?? links[0])?.slug ?? slugs[0]!;
}

/**
 * The live page of the source that carries the key exactly; two different ones
 * are a tie, unless they are one person's. A page of an entity type or in an entity folder is taken over a
 * note with the same key; with neither, any page counts.
 */
async function exactPage(engine: BrainEngine, sourceId: string, probes: Partial<ExactIdentityProbes>): Promise<OwnSourceMatch> {
  const { resolveEntityTypes } = await import('../schema-pack/entity-types.ts');
  const { followRetirement } = await import('../entities/resolve.ts');
  const { text, params } = exactIdentityStatement({
    probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
    sourceIds: [sourceId], anyCaseEmails: true, includeMarked: true, limit: EXACT_CANDIDATES + 1,
  });
  const rows = await engine.executeRaw<ExactIdentityRow>(text, params);
  if (rows.length > EXACT_CANDIDATES) return { slug: null, tied: true };
  const live = new Map<string, string | null>();
  for (const row of rows) {
    const page = await followRetirement(engine, sourceId, row.slug);
    if (page) live.set(page.slug, page.type);
  }
  const { types } = (await resolveEntityTypes(engine, [sourceId])).filter;
  const entities = [...live].filter(([slug, type]) => (type !== null && types.includes(type)) || ENTITY_DIRS.has(slug.split('/')[0]!)).map(([slug]) => slug);
  const slugs = entities.length ? entities : [...live.keys()];
  if (slugs.length < 2) return { slug: slugs[0] ?? null };
  const { siblingCanonical } = await import('../mentions/siblings.ts');
  const one = await siblingCanonical(engine, sourceId, slugs) ?? await onePerson(engine, sourceId, slugs, Boolean(probes.emails?.length));
  return one ? { slug: one } : { slug: null, tied: true };
}

/** The counterparty's page in the loop's own source: by address when there is one, else by a name only one person here has. */
export async function ownSourceCounterparty(engine: BrainEngine, sourceId: string, ref: CounterpartyRef): Promise<OwnSourceMatch> {
  const email = givenAddress(ref.email);
  if (email) {
    const alias = addressAliasKey(email);
    return exactPage(engine, sourceId, { aliasKeys: alias ? [alias] : [], emails: [email] });
  }
  const name = ref.name?.trim();
  if (!name) return { slug: null };
  if ((await exactPage(engine, sourceId, await nameProbes(name))).tied) return { slug: null, tied: true };
  const { resolveEntitySlugWithSource } = await import('../entities/resolve.ts');
  const resolved = await resolveEntitySlugWithSource(engine, sourceId, name);
  if (!resolved || resolved.source === 'fallback_slugify') return { slug: null };
  // A name spelled without the title's punctuation or accents reaches the page by its slug; two people can still share that title.
  const title = (await engine.getPage(resolved.slug, { sourceId }))?.title?.trim();
  const { identityNameKey } = await import('../ops/whois.ts');
  const letters = (text: string): string => identityNameKey(text).replace(/[^\p{L}\p{N}]+/gu, '');
  if (title && title !== name && letters(title) === letters(name) && (await exactPage(engine, sourceId, await nameProbes(title))).tied) return { slug: null, tied: true };
  return { slug: resolved.slug };
}

/**
 * Where the loop's counterparty page is, or null when nothing resolves with
 * confidence. `found` is an ownSourceCounterparty result the caller already has.
 */
export async function resolveCounterparty(
  engine: BrainEngine,
  sourceId: string,
  ref: CounterpartyRef,
  found?: OwnSourceMatch,
): Promise<ResolvedCounterparty | null> {
  const own = found ?? await ownSourceCounterparty(engine, sourceId, ref);
  if (own.tied) return null;
  if (own.slug) {
    const canonical = await canonicalTwin(engine, sourceId, own.slug);
    return canonical ? { ...canonical, via: 'identity_canonical' } : { slug: own.slug, sourceId, via: 'same_source' };
  }
  const email = givenAddress(ref.email);
  const elsewhere = email ? await emailAliasElsewhere(engine, sourceId, email) : null;
  if (!elsewhere) return null;
  const canonical = await canonicalTwin(engine, elsewhere.sourceId, elsewhere.slug);
  return canonical ? { ...canonical, via: 'identity_canonical' } : { ...elsewhere, via: 'email_alias' };
}

/**
 * The `(counterparty_slug, source)` predicate readers confine a loop → entity
 * join with: a row written before v236 has no counterparty source and is read
 * as its own source, the posture it was written under.
 */
export const COUNTERPARTY_SOURCE_SQL = 'COALESCE(counterparty_source_id, source_id)';
