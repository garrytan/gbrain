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
import type { IdentityMemberRef } from '../engine-sql/identity-decisions.ts';
import { NAME_KEY_PAGE_DIRS } from '../entities/basename-dirs.ts';
import type { EntityPage } from '../entities/duplicates.ts';
import { listEntityIdentities } from '../entity-identity.ts';
import { exactIdentityStatement, type ExactIdentityProbes, type ExactIdentityRow } from '../engine-sql/exact-identity.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { isMissingSchemaObject } from '../utils.ts';

/** Pages of one source read per address or name; past it nobody is named. */
const EXACT_CANDIDATES = 100;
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

/** One address and nothing else; a list, or text we do not parse, is no page's address. */
const ONE_ADDRESS = /^[^\s<>()",;:@]+@[^\s<>()",;:@]+$/;

/** The address as an alias key, or null when the key drops part of it (a leading apostrophe) and would be another address. */
const addressAliasKey = (email: string): string | null => ONE_ADDRESS.test(email) && normalizeAlias(email) === email ? email : null;

/** False when the page has the alias key only because the key drops part of the address the page declares. */
function declaresAddress(aliases: unknown, email: string): boolean {
  const written = (typeof aliases === 'string' ? aliases.split(',') : [aliases].flat()).filter((alias): alias is string => typeof alias === 'string' && normalizeAlias(alias) === email);
  return !written.length || written.some((alias) => alias.trim().toLowerCase() === email);
}

/** A live page in exactly one other source that declares the exact email as an alias. */
async function emailAliasElsewhere(engine: BrainEngine, sourceId: string, email: string): Promise<{ slug: string; sourceId: string } | null> {
  const norm = addressAliasKey(email);
  if (!norm) return null;
  try {
    const rows = await engine.executeRaw<{ slug: string; source_id: string; aliases: unknown }>(
      `SELECT DISTINCT pa.slug, pa.source_id, p.frontmatter->'aliases' AS aliases
         FROM page_aliases pa
         JOIN pages p ON p.slug = pa.slug AND p.source_id = pa.source_id AND p.deleted_at IS NULL
        WHERE pa.alias_norm = $1 AND pa.source_id <> $2
        LIMIT 2`,
      [norm, sourceId],
    );
    return rows.length === 1 && declaresAddress(rows[0]!.aliases, norm) ? { slug: rows[0]!.slug, sourceId: rows[0]!.source_id } : null;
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

/** `tied`: several people here match, or the owner said the page is no person, so nobody is named. `several`: more than one page matched, and `slug` is the one to take. */
export interface OwnSourceMatch { slug: string | null; tied?: true; several?: true }

const within = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => [...a].every((value) => b.has(value));

/** One contact saved twice: word for word the same name, an own address on both, and no address, phone or profile of one that the other contradicts. */
function sameContact(a: EntityPage, b: EntityPage, isRoleAddress: (email: string, names: string[]) => boolean): boolean {
  const theirs = b.keys.get('email:email')?.values;
  const shared = [...a.keys.get('email:email')?.values ?? []].some((email) => theirs?.has(email) && !isRoleAddress(email, [a.title, b.title]));
  return a.type === b.type && a.strict !== '' && a.strict === b.strict && shared && [...a.keys].every(([id, { values }]) => {
    const other = b.keys.get(id)?.values;
    return !other || within(values, other) || within(other, values);
  });
}

/** Where a page recorded under `slug` is today: hop by hop through merges and renames, in any order. */
function pathFollower(engine: BrainEngine): (sourceId: string, slug: string) => Promise<string> {
  const renames = new Map<string, Map<string, string>>();
  return async (sourceId, slug) => {
    const { MAX_RETIREMENT_HOPS, redirectSlug } = await import('../entities/resolve.ts');
    for (let hop = 0; hop <= 2 * MAX_RETIREMENT_HOPS; hop++) {
      const page = await engine.readRetirementHop(sourceId, slug, 'none');
      if (!page && !renames.has(sourceId)) renames.set(sourceId, new Map((await engine.listSlugAliases(sourceId)).map((row) => [row.alias_slug, row.canonical_slug])));
      const next = page ? page.retired && page.target && redirectSlug(page.target) : renames.get(sourceId)!.get(slug);
      if (!next) break;
      slug = next;
    }
    return slug;
  };
}

/** Whether the owner marked the page, or one merged or renamed into it, as not a person (`gbrain dedupe decide`, action ignore: a decision about that page alone). */
async function notAPerson(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  const { retiredPageSql } = await import('../entities/resolve.ts');
  const marked = await engine.executeRaw<{ slug: string; here: boolean }>(
    `SELECT r.members->0->>'slug' AS slug, p.id IS NOT NULL AND NOT ${retiredPageSql('p')} AS here
       FROM entity_identity_reviews r
       LEFT JOIN pages p ON p.source_id = $1 AND p.slug = r.members->0->>'slug' AND p.deleted_at IS NULL
      WHERE r.verdict = 'different' AND jsonb_array_length(r.members) = 1 AND r.members->0->>'source_id' = $1`, [sourceId]);
  if (marked.some((page) => page.slug === slug)) return true;
  const follow = pathFollower(engine);
  for (const page of marked) if (!page.here && await follow(sourceId, page.slug) === slug) return true;
  return false;
}

/**
 * The page to take when several with one key are one person, else null: pages
 * the owner put in one identity group, or one contact saved twice
 * (`sameContact`). A link nobody looked at (a contacts sync, `dedupe --auto`)
 * proves nothing here, so every page of its group has to match too. Pages in
 * two groups, a page the owner marked as not a person, and pages recorded as
 * different people, also through a page their group holds, a merged page or a
 * renamed one, stay apart. Pages that are no people keep the sibling rule
 * (mentions/siblings.ts), after the same decisions.
 */
async function onePerson(engine: BrainEngine, sourceId: string, slugs: string[]): Promise<string | null> {
  const { CROWDED_LIMIT, decidedChecks, entityPagesOf, isRoleAddress } = await import('../entities/duplicates.ts');
  const { decidedSets, memberKey } = await import('../entities/identity-decisions.ts');
  const { AUTO_DECIDED_BY } = await import('../entities/evidence/auto.ts');
  const { redirectSlug } = await import('../entities/resolve.ts');
  const { siblingCanonical } = await import('../mentions/siblings.ts');
  if (slugs.length > CROWDED_LIMIT) return null;
  const pages = [...(await entityPagesOf(engine, slugs.map((slug) => ({ source_id: sourceId, slug })))).values()];
  const entityIds = [...new Set(pages.flatMap((page) => page.identity?.entity_id ?? []))];
  const group = entityIds.length ? await listEntityIdentities(engine, { entityId: entityIds[0]! }) : [];
  const others = group.filter((m) => m.source_id !== sourceId || !slugs.includes(m.slug));
  const everyone = [...pages, ...(await entityPagesOf(engine, others)).values()];
  if (entityIds.length > 1 || (pages.length && everyone.length < slugs.length + others.length)) return null;
  const here = [...slugs.map((slug) => ({ source_id: sourceId, slug })), ...others];

  const read = await engine.listIdentityDecisions();
  const { apart, confirmed, apartEvidence } = decidedSets(read);
  const marked = await engine.executeRaw<{ source_id: string; slug: string; others: unknown }>(
    `SELECT source_id, slug, frontmatter->'distinct_from' AS others FROM pages WHERE source_id = ANY($1::text[]) AND frontmatter ? 'distinct_from' AND deleted_at IS NULL`,
    [[...new Set(here.map((page) => page.source_id))]]);
  const recorded = [...apart, ...marked.flatMap(({ source_id, slug, others }) => [others].flat().filter((other) => typeof other === 'string')
    .map((other) => [{ source_id, slug }, { source_id, slug: redirectSlug(other) ?? other }]))];
  const live = await entityPagesOf(engine, recorded.flat());
  const follow = pathFollower(engine);
  const now = new Map<string, IdentityMemberRef>();
  for (const { source_id, slug } of recorded.flat()) {
    const key = memberKey({ source_id, slug });
    if (!now.has(key)) now.set(key, { source_id, slug: live.has(key) ? slug : await follow(source_id, slug) });
  }
  const current = recorded.map((set) => set.map((member) => now.get(memberKey(member))!));
  const keys = new Set(here.map(memberKey));
  if (current.some((set) => new Set(set.map(memberKey).filter((key) => keys.has(key))).size > (set.length > 1 ? 1 : 0))) return null;
  if (decidedChecks({ apart: current, confirmed, apartEvidence }).keptApart(everyone)) return null;

  const byOwner = new Set(read.decisions.filter((d) => d.verdict === 'same' && d.entity_id === entityIds[0] && !d.decided_by.startsWith(AUTO_DECIDED_BY)).flatMap((d) => d.members.map(memberKey)));
  const linked = pages.length > 0 && pages.every((page) => page.identity?.established_by === 'manual' || byOwner.has(memberKey(page)));
  const sibling = linked ? null : await siblingCanonical(engine, sourceId, slugs);
  if (sibling) return sibling;
  if (!pages.length || !linked && !everyone.every((a, i) => everyone.slice(i + 1).every((b) => sameContact(a, b, isRoleAddress)))) return null;
  const own = group.filter((m) => m.source_id === sourceId && slugs.includes(m.slug));
  return (own.find((m) => m.canonical) ?? own[0])?.slug ?? slugs[0]!;
}

/**
 * The live page of the source that carries the key exactly; two different ones
 * are a tie, unless they are one person's. A page of an entity type or in an entity folder is taken over a
 * note with the same key; with neither, any page counts.
 */
async function exactPage(engine: BrainEngine, sourceId: string, probes: Partial<ExactIdentityProbes>, titled: string[] = []): Promise<OwnSourceMatch> {
  const { resolveEntityTypes } = await import('../schema-pack/entity-types.ts');
  const { followRetirement } = await import('../entities/resolve.ts');
  const { text, params } = exactIdentityStatement({
    probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [], emails: [], ...probes },
    sourceIds: [sourceId], anyCaseEmails: true, includeMarked: true, limit: EXACT_CANDIDATES + 1,
  });
  const rows = await engine.executeRaw<ExactIdentityRow>(text, params);
  const [email] = probes.emails ?? [];
  const matched = [...new Set([...rows.filter((row) => !email || declaresAddress(row.aliases, email) || [row.email, row.emails].flat().some((own) => typeof own === 'string' && own.trim().toLowerCase() === email)).map((row) => row.slug), ...titled])];
  if (rows.length > EXACT_CANDIDATES || matched.length > EXACT_CANDIDATES) return { slug: null, tied: true };
  const live = new Map<string, string | null>();
  for (const slug of matched) {
    const page = await followRetirement(engine, sourceId, slug);
    if (page) live.set(page.slug, page.type);
  }
  const { types } = (await resolveEntityTypes(engine, [sourceId])).filter;
  const entities = [...live].filter(([slug, type]) => (type !== null && types.includes(type)) || ENTITY_DIRS.has(slug.split('/')[0]!)).map(([slug]) => slug);
  const slugs = entities.length ? entities : [...live.keys()];
  if (slugs.length === 1 && await notAPerson(engine, sourceId, slugs[0]!)) return { slug: null, tied: true };
  if (slugs.length < 2) return { slug: slugs[0] ?? null };
  const one = await onePerson(engine, sourceId, slugs);
  return one ? { slug: one, several: true } : { slug: null, tied: true };
}

/** Entity pages whose title has the same letters and digits as the name, whatever the accents and punctuation of either. */
async function titledAlike(engine: BrainEngine, sourceId: string, name: string): Promise<string[]> {
  const { resolveEntityTypes } = await import('../schema-pack/entity-types.ts');
  const { identityNameKey } = await import('../ops/whois.ts');
  const letters = (text: string): string => identityNameKey(text).replace(/[^\p{L}\p{N}]+/gu, '');
  const wanted = letters(name);
  if (!wanted) return [];
  const rows = await engine.executeRaw<{ slug: string; title: string }>(
    `SELECT slug, title FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND title IS NOT NULL AND (type = ANY($2::text[]) OR split_part(slug, '/', 1) = ANY($3::text[]))`,
    [sourceId, (await resolveEntityTypes(engine, [sourceId])).filter.types, [...ENTITY_DIRS]]);
  return rows.filter((row) => letters(row.title) === wanted).map((row) => row.slug);
}

const exactName = async (engine: BrainEngine, sourceId: string, name: string): Promise<OwnSourceMatch> =>
  exactPage(engine, sourceId, await nameProbes(name), await titledAlike(engine, sourceId, name));

/** Whether the address is a shared mailbox (`home@`) used by someone whose name is on another page of the source than `owner`. */
async function sharedMailbox(engine: BrainEngine, sourceId: string, ref: CounterpartyRef, owner: string | null): Promise<boolean> {
  const { isRoleAddress } = await import('../entities/duplicates.ts');
  const name = ref.name?.trim();
  if (!name || !isRoleAddress(givenAddress(ref.email) ?? '', [name])) return false;
  const named = await exactName(engine, sourceId, name);
  return named.tied === true || (named.slug !== null && named.slug !== owner);
}

/** The counterparty's page in the loop's own source: by address when there is one, else by a name only one person here has. */
export async function ownSourceCounterparty(engine: BrainEngine, sourceId: string, ref: CounterpartyRef): Promise<OwnSourceMatch> {
  const email = givenAddress(ref.email);
  const name = ref.name?.trim();
  if (email) {
    if (!ONE_ADDRESS.test(email)) return { slug: null };
    const alias = addressAliasKey(email);
    const found = await exactPage(engine, sourceId, { aliasKeys: alias ? [alias] : [], emails: [email] });
    return found.slug && await sharedMailbox(engine, sourceId, ref, found.slug) ? { slug: null, tied: true } : found;
  }
  if (!name) return { slug: null };
  const exact = await exactName(engine, sourceId, name);
  if (exact.tied || exact.several) return exact;
  const { resolveEntitySlugWithSource } = await import('../entities/resolve.ts');
  const resolved = await resolveEntitySlugWithSource(engine, sourceId, name);
  if (!resolved || resolved.source === 'fallback_slugify') return { slug: null };
  const unclear = (exact.slug && exact.slug !== resolved.slug) || await notAPerson(engine, sourceId, resolved.slug);
  return unclear ? { slug: null, tied: true } : { slug: resolved.slug };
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
  if (!elsewhere || await notAPerson(engine, elsewhere.sourceId, elsewhere.slug) || await sharedMailbox(engine, sourceId, ref, null)) return null;
  const canonical = await canonicalTwin(engine, elsewhere.sourceId, elsewhere.slug);
  return canonical ? { ...canonical, via: 'identity_canonical' } : { ...elsewhere, via: 'email_alias' };
}

/**
 * The `(counterparty_slug, source)` predicate readers confine a loop → entity
 * join with: a row written before v236 has no counterparty source and is read
 * as its own source, the posture it was written under.
 */
export const COUNTERPARTY_SOURCE_SQL = 'COALESCE(counterparty_source_id, source_id)';
