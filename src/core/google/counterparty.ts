/**
 * Counterparty resolution for open loops (#5504, wave 14 P4.1).
 *
 * A loop's counterparty is a person named in a connector source (a Gmail
 * sweep), while the person's page often lives in another source (`default`
 * on a federated brain). Resolution runs in two steps and records the source
 * it landed in, so `open_loops.counterparty_source_id` can confine every
 * later read to one (source, slug) page:
 *
 *   1. the loop's OWN source: the page that carries the address (#13293), else
 *      the page of that name through the ordinary resolver, any
 *      high-confidence arm (never the slugify fallback). A page with another
 *      address of its own is someone else, and a name two people share names
 *      nobody;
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
import { exactIdentityStatement, type ExactIdentityRow } from '../engine-sql/exact-identity.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { isMissingSchemaObject } from '../utils.ts';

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

/** A live page in exactly one other source that declares the exact email as an alias. */
async function emailAliasElsewhere(engine: BrainEngine, sourceId: string, email: string): Promise<{ slug: string; sourceId: string } | null> {
  const norm = normalizeAlias(email);
  if (!norm || !norm.includes('@')) return null;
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

interface Person { slug: string; title: string; addresses: string[]; entities: string[] }

const strings = (value: unknown): string[] => [value].flat().filter((v): v is string => typeof v === 'string');

/** The entity pages of the source that carry the address, or the name as title or alias, retired ones followed to where they went. */
async function peopleWith(engine: BrainEngine, sourceId: string, key: { email: string } | { name: string }): Promise<Person[]> {
  const { resolveEntityTypes } = await import('../schema-pack/entity-types.ts');
  const { followRetirement } = await import('../entities/resolve.ts');
  const text = 'email' in key ? key.email : key.name;
  const alias = normalizeAlias(text);
  const statement = exactIdentityStatement({
    probes: { titleKeys: 'name' in key ? [alias] : [], titleRaw: 'name' in key ? text : '', basenames: [], aliasKeys: alias ? [alias] : [], emails: 'email' in key ? [text] : [] },
    sourceIds: [sourceId], types: (await resolveEntityTypes(engine, [sourceId])).filter, includeMarked: true, includeCopyMeta: true, limit: 50,
  });
  const people = new Map<string, Person>();
  for (const row of await engine.executeRaw<ExactIdentityRow & { identity?: unknown }>(statement.text, statement.params)) {
    const page = await followRetirement(engine, sourceId, row.slug);
    if (!page) continue;
    const identity = (typeof row.identity === 'string' ? JSON.parse(row.identity) : row.identity) as Array<{ entity_id: string }> | null;
    people.set(page.slug, { slug: page.slug, title: normalizeAlias(row.title ?? ''), entities: (identity ?? []).map((member) => member.entity_id),
      addresses: [...strings(row.email), ...strings(row.emails), ...strings(row.aliases)].map((v) => v.trim().toLowerCase()).filter((v) => v.includes('@')) });
  }
  return [...people.values()];
}

const samePerson = (a: Person, b: Person): boolean => a.entities.some((id) => b.entities.includes(id)) || (a.title === b.title && a.addresses.some((v) => b.addresses.includes(v)));

/** The one person in the list, when every page of it is that person's. */
const onePerson = (people: Person[]): Person | null => people.length > 0 && people.every((other) => samePerson(people[0]!, other) || other === people[0]) ? people[0]! : null;

export interface Counterparty {
  page: ResolvedCounterparty | null;
  /** Who the promise's fact is about in the loop's own source: the page's slug, a name that is on no page, or nobody. */
  entity: string | null;
}

/**
 * Where the loop's counterparty page is and whom its fact names. `name` and
 * `email` are what the detector or the model saw; either may be empty.
 */
export async function findCounterparty(engine: BrainEngine, sourceId: string, ref: { name?: string | null; email?: string | null }): Promise<Counterparty> {
  const name = ref.name?.trim() || null;
  const addresses = new Set(ref.email?.toLowerCase().match(/[^\s<>()",;:]+@[^\s<>()",;:]+/g) ?? []);
  if (addresses.size > 1) return { page: null, entity: null };
  const [email = null] = addresses;
  const { resolveEntityForSave } = await import('../entities/name-key.ts');
  const pageNamed = async (raw: string): Promise<string | null> => {
    const resolved = await resolveEntityForSave(engine, sourceId, raw);
    return !resolved || resolved.source === 'fallback_slugify' ? null : resolved.slug;
  };
  const here = async (slug: string): Promise<Counterparty> => {
    const canonical = await canonicalTwin(engine, sourceId, slug);
    return { page: canonical ? { ...canonical, via: 'identity_canonical' } : { slug, sourceId, via: 'same_source' }, entity: slug };
  };
  if (email) {
    const holders = await peopleWith(engine, sourceId, { email });
    const named = name ? holders.filter((person) => person.title === normalizeAlias(name)) : [];
    const holder = onePerson(named.length ? named : holders)?.slug ?? (holders.length ? null : await pageNamed(email));
    if (holder) return here(holder);
    if (holders.length) return { page: null, entity: null };
    const elsewhere = await emailAliasElsewhere(engine, sourceId, email);
    if (elsewhere) {
      const canonical = await canonicalTwin(engine, elsewhere.sourceId, elsewhere.slug);
      return { page: canonical ? { ...canonical, via: 'identity_canonical' } : { ...elsewhere, via: 'email_alias' }, entity: name && !await pageNamed(name) ? name : null };
    }
  }
  if (!name) return { page: null, entity: email };
  const people = await peopleWith(engine, sourceId, { name });
  const person = onePerson(people)?.slug ?? null;
  if (people.length > 1 && !person) return { page: null, entity: null };
  const slug = await pageNamed(name) ?? person;
  if (!slug) return { page: null, entity: name };
  if (!email) return here(slug);
  const [page] = await engine.executeRaw<{ type: string; title: string | null; email: unknown; emails: unknown; aliases: unknown }>(
    `SELECT type, title, frontmatter->'email' AS email, frontmatter->'emails' AS emails, frontmatter->'aliases' AS aliases FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL`, [sourceId, slug]);
  const own = page ? [page.email, page.emails, page.aliases].flatMap(strings) : [];
  // Many people share a first name, also when a card holds nothing else: from an address on no card, one word names no person.
  // A slug, a company's whole title and a name in a script without capitals (often a full name in one word) still do.
  const firstNameOnly = !/[\s\p{Lo}]/u.test(name) && name !== slug && (page?.type === 'person' || normalizeAlias(name) !== normalizeAlias(page?.title ?? ''));
  return own.some((v) => v.includes('@')) || firstNameOnly ? { page: null, entity: null } : here(slug);
}

/** Where the loop's counterparty page is, or null when nothing resolves with confidence. */
export async function resolveCounterparty(engine: BrainEngine, sourceId: string, ref: { name?: string | null; email?: string | null }): Promise<ResolvedCounterparty | null> {
  return (await findCounterparty(engine, sourceId, ref)).page;
}

/**
 * The `(counterparty_slug, source)` predicate readers confine a loop → entity
 * join with: a row written before v236 has no counterparty source and is read
 * as its own source, the posture it was written under.
 */
export const COUNTERPARTY_SOURCE_SQL = 'COALESCE(counterparty_source_id, source_id)';
