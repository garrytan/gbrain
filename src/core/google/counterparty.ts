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
 *      match `gbrain whois` uses (#13293). The name is read only when no
 *      address was given, through the ordinary resolver, any high-confidence
 *      arm (never the slugify fallback). Two contacts can share a name, and a
 *      stranger can sign with one, so an address no page has stays unresolved;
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
import { identityEmailKey } from '../ops/whois.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { isMissingSchemaObject } from '../utils.ts';

/** Pages of one source read per address; more than one that is not the same entity is a tie, and a tie stays unresolved. */
const ADDRESS_CANDIDATES = 10;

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

/** The one entity page of the source that has exactly this address (frontmatter `email` / `emails` or an alias), or null. */
async function pageWithAddress(engine: BrainEngine, sourceId: string, email: string): Promise<string | null> {
  const { resolveEntityTypes } = await import('../schema-pack/entity-types.ts');
  const { followRetirement } = await import('../entities/resolve.ts');
  const { text, params } = exactIdentityStatement({
    probes: { titleKeys: [], titleRaw: '', basenames: [], aliasKeys: [normalizeAlias(email)], emails: [email] },
    sourceIds: [sourceId], types: (await resolveEntityTypes(engine, [sourceId])).filter, emailsOnly: true, includeMarked: true, limit: ADDRESS_CANDIDATES,
  });
  const live = new Set<string>();
  for (const row of await engine.executeRaw<ExactIdentityRow>(text, params)) {
    const page = await followRetirement(engine, sourceId, row.slug);
    if (page) live.add(page.slug);
  }
  if (live.size < 2) return [...live][0] ?? null;
  const { siblingCanonical } = await import('../mentions/siblings.ts');
  return siblingCanonical(engine, sourceId, [...live]);
}

/** The counterparty's page in the loop's own source, or null: by address when there is one, else by name. */
export async function ownSourceCounterparty(engine: BrainEngine, sourceId: string, ref: CounterpartyRef): Promise<string | null> {
  const email = identityEmailKey(ref.email ?? '');
  if (email) return pageWithAddress(engine, sourceId, email);
  const name = ref.name?.trim();
  if (!name) return null;
  const { resolveEntitySlugWithSource } = await import('../entities/resolve.ts');
  const resolved = await resolveEntitySlugWithSource(engine, sourceId, name);
  return resolved && resolved.source !== 'fallback_slugify' ? resolved.slug : null;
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
  if (own) {
    const canonical = await canonicalTwin(engine, sourceId, own);
    return canonical ? { ...canonical, via: 'identity_canonical' } : { slug: own, sourceId, via: 'same_source' };
  }
  const elsewhere = ref.email ? await emailAliasElsewhere(engine, sourceId, ref.email) : null;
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
