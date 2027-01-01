import type { BrainEngine } from '../engine.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { isMissingSchemaObject } from '../utils.ts';
import { isOwnerOnlySourceConfig } from '../access/owner-only.ts';
import { isScopeSourceConfig, isSourceFederated, parseSourceConfig } from '../sources-load.ts';
import { folderRestrictedSql, isDerivationPrivate, privatePagesFilterFragment } from '../search/private-visibility.ts';
import { isValidSourceId } from '../source-id.ts';
import { hasCJK } from '../cjk.ts';
import { worksOwnerSlugInvalid } from './errors.ts';
import type { NormalizedWorkItem, PublishedWorkOrigin, PublishedWorkRole } from './types.ts';

export interface ValidatedOwner {
  sourceId: string;
  slug: string;
  title: string;
  aliases: string[];
}

export interface LinkableEntity {
  sourceId: string;
  slug: string;
  type: string;
  subtype: string | null;
  title: string;
  aliases: string[];
}

export interface LinkedWorkEdges {
  hosted_by: string[];
  authored_by: string[];
  features: string[];
  discusses: string[];
}

async function memberRestrictedSourceIds(engine: Pick<BrainEngine, 'executeRaw'>): Promise<Set<string>> {
  try {
    const rows = await engine.executeRaw<{ source_id: string }>('SELECT DISTINCT source_id FROM access_member_sources');
    return new Set(rows.map((r) => r.source_id));
  } catch (err) {
    rethrowCapabilityRefusal(err);
    if (isMissingSchemaObject(err, 'table', 'access_member_sources')) return new Set();
    throw err;
  }
}

export async function configuredDefaultSource(engine: Pick<BrainEngine, 'getConfig'>): Promise<string> {
  const v = await engine.getConfig('sources.default');
  return v && isValidSourceId(v) ? v : 'default';
}

/**
 * Destination-audience publishability source set (Plan §3.2 #1):
 * Excludes archived sources, owner-only sources, qm_scope sources, member-restricted sources
 * (`access_member_sources`), and non-federated sources (with the primary non-isolated default
 * source allowed when it has not opted out via federated: false).
 */
export async function publicLinkableSources(
  engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  explicitLinkSources?: readonly string[] | null,
): Promise<Set<string>> {
  const [rows, memberRestricted, defaultSrc] = await Promise.all([
    engine.executeRaw<{ id: string; archived: boolean | null; config: unknown }>('SELECT id, archived, config FROM sources'),
    memberRestrictedSourceIds(engine),
    configuredDefaultSource(engine),
  ]);
  const allowed = new Set<string>();
  const explicitSet = explicitLinkSources && explicitLinkSources.length > 0 ? new Set(explicitLinkSources) : null;
  for (const row of rows) {
    if (row.archived === true) continue;
    const cfg = parseSourceConfig(row.config);
    if (isOwnerOnlySourceConfig(cfg) || isScopeSourceConfig(cfg)) continue;
    if (memberRestricted.has(row.id)) continue;
    if (cfg.federated === false) continue;
    if (explicitSet) {
      if (explicitSet.has(row.id)) allowed.add(row.id);
    } else if (isSourceFederated(cfg) || row.id === defaultSrc) {
      allowed.add(row.id);
    }
  }
  return allowed;
}

export function parseQualifiedSlugRef(ref: string, defaultSourceId = 'default'): { sourceId: string; slug: string } {
  const trimmed = ref.trim();
  const colon = trimmed.indexOf(':');
  if (colon > 0 && isValidSourceId(trimmed.slice(0, colon)) && !trimmed.slice(colon + 1).startsWith('//')) {
    return { sourceId: trimmed.slice(0, colon), slug: trimmed.slice(colon + 1).trim() };
  }
  return { sourceId: defaultSourceId, slug: trimmed };
}

function extractAliases(frontmatter: unknown): string[] {
  const fm = typeof frontmatter === 'string' ? safeJsonObject(frontmatter) : (frontmatter as Record<string, unknown> | null);
  const raw = fm?.aliases;
  if (!Array.isArray(raw)) return [];
  return raw.filter((a): a is string => typeof a === 'string' && a.trim().length > 0).map((a) => a.trim());
}

function safeJsonObject(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

/**
 * Validate `--owner-slug` against the destination-audience publishability gate at registration & sync time.
 * Fails with `works_owner_slug_invalid` (reason: missing | private | restricted_source | not_person).
 */
export async function validateOwnerSlug(
  engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  ownerSlugRef: string,
  explicitLinkSources?: readonly string[] | null,
): Promise<ValidatedOwner> {
  const defaultSrc = await configuredDefaultSource(engine);
  const { sourceId, slug } = parseQualifiedSlugRef(ownerSlugRef, defaultSrc);
  const allowedSources = await publicLinkableSources(engine, explicitLinkSources);
  if (!allowedSources.has(sourceId)) {
    throw worksOwnerSlugInvalid(ownerSlugRef, 'restricted_source');
  }
  const [row] = await engine.executeRaw<{
    slug: string;
    source_id: string;
    type: string;
    title: string;
    frontmatter: unknown;
    folder_restricted: boolean;
    is_world_visible: boolean;
  }>(
    `SELECT p.slug, p.source_id, p.type, p.title, p.frontmatter,
            ${folderRestrictedSql('p')} AS folder_restricted,
            (${privatePagesFilterFragment('p')}) AS is_world_visible
       FROM pages p
      WHERE p.source_id = $1 AND p.slug = $2 AND p.deleted_at IS NULL
      LIMIT 1`,
    [sourceId, slug],
  );
  if (!row) throw worksOwnerSlugInvalid(ownerSlugRef, 'missing');
  const fm = typeof row.frontmatter === 'string' ? safeJsonObject(row.frontmatter) : (row.frontmatter ?? {});
  if (row.type !== 'person') throw worksOwnerSlugInvalid(ownerSlugRef, 'not_person');
  if (!row.is_world_visible || isDerivationPrivate({ type: row.type, frontmatter: fm, folder_restricted: row.folder_restricted })) {
    throw worksOwnerSlugInvalid(ownerSlugRef, 'private');
  }
  return {
    sourceId: row.source_id,
    slug: row.slug,
    title: row.title,
    aliases: extractAliases(fm),
  };
}

/** Load ALL public, audience-publishable entity pages eligible to be linked from visibility: world catalog pages. */
export async function loadLinkableEntities(
  engine: Pick<BrainEngine, 'executeRaw' | 'getConfig'>,
  explicitLinkSources?: readonly string[] | null,
  excludeSourceId?: string,
): Promise<LinkableEntity[]> {
  const allowed = await publicLinkableSources(engine, explicitLinkSources);
  if (excludeSourceId) allowed.delete(excludeSourceId);
  const sourceIds = [...allowed].sort();
  if (sourceIds.length === 0) return [];
  const rows = await engine.executeRaw<{
    source_id: string;
    slug: string;
    type: string;
    title: string;
    frontmatter: unknown;
    folder_restricted: boolean;
  }>(
    `SELECT p.source_id, p.slug, p.type, p.title, p.frontmatter, ${folderRestrictedSql('p')} AS folder_restricted
       FROM pages p
      WHERE p.deleted_at IS NULL
        AND p.source_id = ANY($1::text[])
        AND p.type IN ('person', 'book', 'concept', 'company', 'media')
        AND ${privatePagesFilterFragment('p')}
      ORDER BY p.source_id, p.slug`,
    [sourceIds],
  );
  const entities: LinkableEntity[] = [];
  for (const row of rows) {
    const fm = typeof row.frontmatter === 'string' ? safeJsonObject(row.frontmatter) : (row.frontmatter ?? {}) as Record<string, unknown>;
    if (isDerivationPrivate({ type: row.type, frontmatter: fm, folder_restricted: row.folder_restricted })) continue;
    const subtype = typeof fm.subtype === 'string' ? fm.subtype : null;
    if (row.type === 'media' && subtype !== 'book') continue;
    entities.push({
      sourceId: row.source_id,
      slug: row.slug,
      type: row.type,
      subtype,
      title: row.title,
      aliases: extractAliases(fm),
    });
  }
  return entities;
}

/** A name as it is compared (#13604): its letters and digits in any script. By a-z and 0-9 alone a Cyrillic name was empty and matched nobody, itself included, and a mixed one was its Latin part, which other names share. */
function normalizeMatchKey(text: string): string {
  // Before NFKC, which would write ™ as the letters tm. An emoji can end with a mark nobody sees.
  const plain = text.replace(/[\p{Variation_Selector}\p{Me}]/gu, '').replace(/[\p{S}\p{No}\u02b0-\u02ff]/gu, ' ');
  return plain.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}

/** The names a title stands for: itself, and the Latin name when it has one in brackets, or before brackets, beside the same name in another script: `Анна Примерова (Anna Example)`. */
function matchKeys(name: string): string[] {
  const parts = /^([^()（）]+)[(（]([^()（）]+)[)）]\s*$/.exec(name)?.slice(1) ?? [];
  const latin = parts.filter(part => /\p{Script=Latin}/u.test(part)), other = parts.filter(part => !/[\p{Script=Latin}\p{N}]/u.test(part) && /\p{L}/u.test(part));
  return [...new Set([name, ...(latin.length === 1 && other.length === 1 ? latin : [])].map(normalizeMatchKey).filter(Boolean))];
}

/** Scripts that, like Chinese and Japanese, have no spaces between words: a name in another script ends at their letters. */
const UNSPACED = /[\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;
const KATAKANA = /[\u30a0-\u30ff]/;

/** Whether a phrase may end between these two characters: at a space or a sign, and in Chinese, Japanese and Korean text, which has no spaces, anywhere but inside a katakana word. */
function wordEnds(inside: string, outside: string): boolean {
  if (!/[\p{L}\p{M}\p{N}]/u.test(outside)) return true;
  if (UNSPACED.test(inside) !== UNSPACED.test(outside)) return true;
  return (hasCJK(inside) || hasCJK(outside)) && !(KATAKANA.test(inside) && KATAKANA.test(outside));
}

function containsWholePhrase(haystack: string, needle: string): boolean {
  if (!needle || needle.length < 3) return false;
  const hay = haystack.toLowerCase();
  const sub = needle.toLowerCase();
  let pos = hay.indexOf(sub);
  while (pos !== -1) {
    const beforeOk = pos === 0 || wordEnds(sub[0]!, hay[pos - 1]!);
    const afterIdx = pos + sub.length;
    const afterOk = afterIdx === hay.length || wordEnds(sub[sub.length - 1]!, hay[afterIdx]!);
    if (beforeOk && afterOk) return true;
    pos = hay.indexOf(sub, pos + 1);
  }
  return false;
}

/** True when `candidateName` matches the owner's title or aliases. */
export function matchesOwnerName(candidateName: string | null | undefined, owner: ValidatedOwner): boolean {
  if (!candidateName) return false;
  const norm = normalizeMatchKey(candidateName);
  if (!norm) return false;
  const names = [owner.title, ...owner.aliases], ownerKeys = names.flatMap(matchKeys);
  // `山田例子 Reiko Example` in a feed the person added as their own: a feed by exactly that Latin name is theirs.
  const latin = names.map(name => normalizeMatchKey(name.replace(/[^\p{Script=Latin}\p{P}\s]/gu, ' ')));
  return latin.some(name => name.includes(' ') && containsWholePhrase(norm, name)) || ownerKeys.some((k) => k === norm || (k.length >= (hasCJK(k) ? 3 : 4) && containsWholePhrase(norm, k)));
}

export interface EntityMatcherIndex {
  peopleByKey: Map<string, LinkableEntity[]>;
  topicsByKey: Map<string, LinkableEntity[]>;
}

export function buildEntityMatcherIndex(entities: readonly LinkableEntity[]): EntityMatcherIndex {
  const peopleByKey = new Map<string, LinkableEntity[]>();
  const topicsByKey = new Map<string, LinkableEntity[]>();
  const add = (map: Map<string, LinkableEntity[]>, rawName: string, entity: LinkableEntity) => {
    for (const key of matchKeys(rawName)) {
      if (key.length < (hasCJK(key) ? 3 : key.includes(' ') ? 4 : 5)) continue;
      const list = map.get(key) ?? [];
      if (!list.some((e) => e.sourceId === entity.sourceId && e.slug === entity.slug)) list.push(entity);
      map.set(key, list);
    }
  };
  for (const entity of entities) {
    const targetMap = entity.type === 'person' ? peopleByKey : topicsByKey;
    add(targetMap, entity.title, entity);
    for (const alias of entity.aliases) add(targetMap, alias, entity);
  }
  return { peopleByKey, topicsByKey };
}

function formatQualifiedWikilink(sourceId: string, slug: string): string {
  return `[[${sourceId}:${slug}]]`;
}

/**
 * Deterministic exact/alias linking of a published work against public, audience-publishable entities.
 * Emits ONLY outgoing media-anchored source-qualified wikilinks `[[<src>:<slug>]]`.
 */
export function linkPublishedWork(
  item: NormalizedWorkItem,
  opts: {
    origin: PublishedWorkOrigin;
    ownerRole: PublishedWorkRole;
    owner: ValidatedOwner | null;
    index: EntityMatcherIndex;
  },
): LinkedWorkEdges {
  const hostedBy = new Set<string>();
  const authoredBy = new Set<string>();
  const features = new Set<string>();
  const discusses = new Set<string>();

  const ownerLink = opts.owner ? formatQualifiedWikilink(opts.owner.sourceId, opts.owner.slug) : null;
  if (ownerLink && opts.origin === 'first_party') {
    if (opts.ownerRole === 'host') hostedBy.add(ownerLink);
    else if (opts.ownerRole === 'author') authoredBy.add(ownerLink);
    else if (opts.ownerRole === 'guest') features.add(ownerLink);
  }

  const normalizedHaystack = normalizeMatchKey(
    [item.title, item.description, ...(item.tags ?? []), ...(item.guests ?? []), ...(item.topics ?? [])].join(' '),
  );

  for (const guestName of [...(item.guests ?? []), ...(item.people ?? []).filter((p) => p.role === 'guest').map((p) => p.name)]) {
    const key = normalizeMatchKey(guestName);
    const hits = opts.index.peopleByKey.get(key);
    if (hits && hits.length === 1) {
      const link = formatQualifiedWikilink(hits[0]!.sourceId, hits[0]!.slug);
      if (link !== ownerLink || opts.ownerRole === 'guest') features.add(link);
    }
  }

  for (const [key, hits] of opts.index.peopleByKey.entries()) {
    if (hits.length !== 1) continue;
    if (!containsWholePhrase(normalizedHaystack, key)) continue;
    const link = formatQualifiedWikilink(hits[0]!.sourceId, hits[0]!.slug);
    if (hostedBy.has(link) || authoredBy.has(link)) continue;
    features.add(link);
  }

  for (const topicName of item.topics ?? []) {
    const key = normalizeMatchKey(topicName);
    const hits = opts.index.topicsByKey.get(key);
    if (hits && hits.length === 1) {
      discusses.add(formatQualifiedWikilink(hits[0]!.sourceId, hits[0]!.slug));
    }
  }
  for (const [key, hits] of opts.index.topicsByKey.entries()) {
    if (hits.length !== 1) continue;
    if (!containsWholePhrase(normalizedHaystack, key)) continue;
    discusses.add(formatQualifiedWikilink(hits[0]!.sourceId, hits[0]!.slug));
  }

  return {
    hosted_by: [...hostedBy].sort(),
    authored_by: [...authoredBy].sort(),
    features: [...features].sort(),
    discusses: [...discusses].sort(),
  };
}
