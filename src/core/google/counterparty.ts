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

/** Whether the owner marked the page as not a person (`gbrain dedupe decide`, action ignore), a decision about that one page. */
async function notAPerson(engine: BrainEngine, sourceId: string, slug: string): Promise<boolean> {
  const { decisionId } = await import('../entities/identity-decisions.ts');
  try {
    return (await engine.executeRaw(`SELECT 1 FROM entity_identity_reviews WHERE decision_id = $1 AND verdict = 'different'`, [decisionId([{ source_id: sourceId, slug }])])).length > 0;
  } catch (err) {
    if (isMissingSchemaObject(err, 'table', 'entity_identity_reviews')) return false;
    throw err;
  }
}

/**
 * The page to take when several with one key are one person, else null: pages
 * the owner put in one identity group, or one contact saved twice
 * (`sameContact`). A link nobody looked at (a contacts sync, `dedupe --auto`)
 * proves nothing here, so every page of its group has to match too. Pages in
 * two groups, a page the owner marked as not a person, and pages recorded as
 * different people, also through a page their group holds, a merged page or a
 * renamed one, stay apart. `merged`: matching pages that were merged into these.
 */
async function onePerson(engine: BrainEngine, sourceId: string, slugs: string[], merged: string[]): Promise<string | null> {
  const { CROWDED_LIMIT, decidedChecks, entityPagesOf, isRoleAddress } = await import('../entities/duplicates.ts');
  const { decidedSets, memberKey } = await import('../entities/identity-decisions.ts');
  const { AUTO_DECIDED_BY } = await import('../entities/evidence/auto.ts');
  const { followRetirement } = await import('../entities/resolve.ts');
  if (slugs.length > CROWDED_LIMIT) return null;
  const pages = [...(await entityPagesOf(engine, slugs.map((slug) => ({ source_id: sourceId, slug })))).values()];
  const entityIds = [...new Set(pages.flatMap((page) => page.identity?.entity_id ?? []))];
  const group = entityIds.length ? await listEntityIdentities(engine, { entityId: entityIds[0]! }) : [];
  const others = group.filter((m) => m.source_id !== sourceId || !slugs.includes(m.slug));
  const everyone = [...pages, ...(await entityPagesOf(engine, others)).values()];
  if (entityIds.length > 1 || everyone.length < slugs.length + others.length) return null;

  const read = await engine.listIdentityDecisions();
  const { apart, confirmed, apartEvidence } = decidedSets(read);
  const written = everyone.map(({ source_id, slug, distinctFrom }) => ({ source_id, slug, distinct: [...distinctFrom] }));
  for (const slug of merged) written.push({ source_id: sourceId, slug, distinct: [(await engine.getPage(slug, { sourceId }))?.frontmatter?.distinct_from].flat().filter((other) => typeof other === 'string') });
  const recorded = [...apart, ...written.flatMap(({ source_id, slug, distinct }) => distinct.map((other) => [{ source_id, slug }, { source_id, slug: other.trim() }]))];
  const live = await entityPagesOf(engine, recorded.flat());
  const renames = new Map<string, Map<string, string>>();
  const now = new Map<string, IdentityMemberRef>();
  for (const member of recorded.flat()) {
    const { source_id } = member;
    const key = memberKey(member);
    if (now.has(key)) continue;
    let slug = member.slug;
    if (!live.has(key)) {
      if (!renames.has(source_id)) renames.set(source_id, new Map((await engine.listSlugAliases(source_id)).map((row) => [row.alias_slug, row.canonical_slug])));
      slug = (await followRetirement(engine, source_id, slug) ?? await followRetirement(engine, source_id, renames.get(source_id)!.get(slug) ?? slug))?.slug ?? slug;
    }
    now.set(key, { source_id, slug });
  }
  const current = recorded.map((set) => set.map((member) => now.get(memberKey(member))!));
  const keys = new Set(everyone.map(memberKey));
  if (current.some((set) => set.length === 1 && keys.has(memberKey(set[0]!)))) return null;
  if (decidedChecks({ apart: current, confirmed, apartEvidence }).keptApart(everyone)) return null;

  const byOwner = new Set(read.decisions.filter((d) => d.verdict === 'same' && d.entity_id === entityIds[0] && !d.decided_by.startsWith(AUTO_DECIDED_BY)).flatMap((d) => d.members.map(memberKey)));
  const linked = pages.every((page) => page.identity?.established_by === 'manual' || byOwner.has(memberKey(page)));
  if (!linked && !everyone.every((a, i) => everyone.slice(i + 1).every((b) => sameContact(a, b, isRoleAddress)))) return null;
  const own = group.filter((m) => m.source_id === sourceId && slugs.includes(m.slug));
  return (own.find((m) => m.canonical) ?? own[0])?.slug ?? slugs[0]!;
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
  if (slugs.length === 1 && await notAPerson(engine, sourceId, slugs[0]!)) return { slug: null, tied: true };
  if (slugs.length < 2) return { slug: slugs[0] ?? null };
  const { siblingCanonical } = await import('../mentions/siblings.ts');
  const one = await siblingCanonical(engine, sourceId, slugs) ?? await onePerson(engine, sourceId, slugs, rows.map((row) => row.slug).filter((slug) => !live.has(slug)));
  return one ? { slug: one, several: true } : { slug: null, tied: true };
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
  const exact = await exactPage(engine, sourceId, await nameProbes(name));
  if (exact.tied) return exact;
  const { resolveEntitySlugWithSource } = await import('../entities/resolve.ts');
  const resolved = exact.several ? { slug: exact.slug!, source: 'exact' as const } : await resolveEntitySlugWithSource(engine, sourceId, name);
  if (!resolved || resolved.source === 'fallback_slugify') return { slug: null };
  // A name spelled without the title's punctuation or accents reaches the page by its slug; two people can still share that title.
  const title = (await engine.getPage(resolved.slug, { sourceId }))?.title?.trim();
  const { identityNameKey } = await import('../ops/whois.ts');
  const letters = (text: string): string => identityNameKey(text).replace(/[^\p{L}\p{N}]+/gu, '');
  if (title && title !== name && letters(title) === letters(name)) {
    const titled = await exactPage(engine, sourceId, await nameProbes(title));
    if (titled.several || titled.tied) return titled;
  }
  return await notAPerson(engine, sourceId, resolved.slug) ? { slug: null, tied: true } : { slug: resolved.slug };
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
  if (!elsewhere || await notAPerson(engine, elsewhere.sourceId, elsewhere.slug)) return null;
  const canonical = await canonicalTwin(engine, elsewhere.sourceId, elsewhere.slug);
  return canonical ? { ...canonical, via: 'identity_canonical' } : { ...elsewhere, via: 'email_alias' };
}

/**
 * The `(counterparty_slug, source)` predicate readers confine a loop → entity
 * join with: a row written before v236 has no counterparty source and is read
 * as its own source, the posture it was written under.
 */
export const COUNTERPARTY_SOURCE_SQL = 'COALESCE(counterparty_source_id, source_id)';
