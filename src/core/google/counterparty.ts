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
import { exactIdentityStatement, type ExactIdentityProbes, type ExactIdentityRow } from '../engine-sql/exact-identity.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { bareAddress } from './types.ts';

/** Pages of one source read per address or name; past it nobody is named. */
const EXACT_CANDIDATES = 100;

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

/** What the detector or the model saw of the counterparty; either may be empty. */
export interface CounterpartyRef { name?: string | null; email?: string | null }

/**
 * The address given, lowercased and without a display name, or null for a
 * placeholder such as `n/a`. Text with an `@` that is not one address still
 * counts as given, and matches no page.
 */
export function givenAddress(email: string | null | undefined): string | null {
  const address = bareAddress(email ?? '');
  return address.includes('@') ? address : null;
}

/** `tied`: several people here match, so nobody is named. */
export interface OwnSourceMatch { slug: string | null; tied?: true }

/**
 * The page of the source that carries the key exactly; two different ones are
 * a tie. A page of an entity type is taken over a note with the same key, and
 * a page of any other type (`contact`, or a pack that did not load) still counts.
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
  const { types } = (await resolveEntityTypes(engine, [sourceId])).filter;
  const entities = rows.filter((row) => row.type !== null && types.includes(row.type));
  const live = new Set<string>();
  for (const row of entities.length ? entities : rows) {
    const page = await followRetirement(engine, sourceId, row.slug);
    if (page) live.add(page.slug);
  }
  if (live.size < 2) return { slug: [...live][0] ?? null };
  const { siblingCanonical } = await import('../mentions/siblings.ts');
  const sibling = await siblingCanonical(engine, sourceId, [...live]);
  return sibling ? { slug: sibling } : { slug: null, tied: true };
}

/** The counterparty's page in the loop's own source: by address when there is one, else by a name only one person here has. */
export async function ownSourceCounterparty(engine: BrainEngine, sourceId: string, ref: CounterpartyRef): Promise<OwnSourceMatch> {
  const email = givenAddress(ref.email);
  if (email) return exactPage(engine, sourceId, { aliasKeys: [normalizeAlias(email)], emails: [email] });
  const name = ref.name?.trim();
  if (!name) return { slug: null };
  const { identityNameKey } = await import('../ops/whois.ts');
  const keys = [...new Set([normalizeAlias(name), identityNameKey(name)])];
  if ((await exactPage(engine, sourceId, { titleKeys: keys, titleRaw: name, aliasKeys: keys })).tied) return { slug: null, tied: true };
  const { resolveEntitySlugWithSource } = await import('../entities/resolve.ts');
  const resolved = await resolveEntitySlugWithSource(engine, sourceId, name);
  return { slug: resolved && resolved.source !== 'fallback_slugify' ? resolved.slug : null };
}

/**
 * Where the loop's counterparty page is, or null when nothing resolves with
 * confidence.
 */
export async function resolveCounterparty(
  engine: BrainEngine,
  sourceId: string,
  ref: CounterpartyRef,
): Promise<ResolvedCounterparty | null> {
  const own = await ownSourceCounterparty(engine, sourceId, ref);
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
