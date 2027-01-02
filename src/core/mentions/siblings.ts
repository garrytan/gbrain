/**
 * Identity siblings: pages in one source whose titles name the same subject
 * under different prefixes ("Account sheet: Widget Co" and "CRM record:
 * Widget Co"). gbrain never treats them as one identity on the title alone
 * (no `entity_identities` row, no union of aliases or references). It shows
 * them side by side instead: the entity card lists them with their own aliases
 * and identity lines, search's alias fan-out also searches their names (each
 * spliced row names the alias and page that found it), and the gazetteer links
 * a name both pages claim to every candidate instead of dropping it.
 *
 * One rule decides a group, shared by the card, the fan-out and the
 * gazetteer: same source, the same normalized title subject, pairwise
 * different title prefixes, every page a linkable entity of one canonical
 * type that is not `person`, none in `mentions.exclude_slugs`, none with
 * frontmatter `identity: separate`, and at most SIBLING_GROUP_CAP pages (a
 * larger group is `capped` and groups nothing). `mentions.sibling_merge=false`
 * turns the rule off. Untrusted callers never see a private page as a sibling.
 */

import type { BrainEngine } from '../engine.ts';
import type { TrustTier } from '../trust/tier.ts';
import { lacksRawSql } from '../engine-capabilities.ts';
import { readOldSlugs } from '../engine-sql/old-slug-facts.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';
import { normalizeAlias } from '../search/alias-normalize.ts';
import { canonicalTypeOf, linkableTypesFor, loadSourcePack, readMentionPolicy, type MentionPolicy, type PackTypes } from './policy.ts';
import { titleName } from './aliases.ts';

export const SIBLING_GROUP_CAP = 3;

export interface SiblingCandidate { slug: string; title: string | null; type: string | null; identity?: unknown }

export type SiblingVerdict = 'group' | 'disabled' | 'capped' | 'person' | 'type_mismatch' | 'separate' | 'excluded' | 'same_prefix' | 'subject_mismatch';

/** The prefix of a title before its last `: ` (empty for an unprefixed title), normalized. */
function titlePrefix(title: string | null): string {
  const t = (title ?? '').trim();
  const at = t.lastIndexOf(': ');
  return at < 0 ? '' : normalizeAlias(t.slice(0, at));
}

/** Whether `pages` (two or more) form one identity-sibling group under the rule above. */
export function siblingVerdict(pages: SiblingCandidate[], pack: PackTypes | null, policy: Pick<MentionPolicy, 'siblingMerge' | 'excludeSlugs'>): SiblingVerdict {
  if (!policy.siblingMerge) return 'disabled';
  if (pages.length > SIBLING_GROUP_CAP) return 'capped';
  const types = new Set(pages.map(p => canonicalTypeOf(p.type, pack)));
  if (types.has('person')) return 'person';
  if (types.size > 1) return 'type_mismatch';
  if (pages.some(p => String(p.identity ?? '').trim().toLowerCase() === 'separate')) return 'separate';
  if (pages.some(p => policy.excludeSlugs.includes(p.slug))) return 'excluded';
  if (new Set(pages.map(p => normalizeAlias(titleName(p.title ?? '')))).size > 1) return 'subject_mismatch';
  if (new Set(pages.map(p => titlePrefix(p.title))).size < pages.length) return 'same_prefix';
  return 'group';
}

export interface IdentitySiblings {
  /** The other pages of the group (the asked page excluded), by slug. */
  pages: Array<{ slug: string; title: string; type: string | null }>;
  /** True when more than SIBLING_GROUP_CAP pages share the subject, so none are shown. */
  capped: boolean;
  /** Why no group formed, for `extract mentions --explain`; absent when `pages` is non-empty. */
  verdict?: SiblingVerdict;
}

/**
 * The identity siblings of one page. Fail-soft: a read error returns no
 * siblings. `excludePrivate` applies the private-page predicate to every
 * candidate (untrusted callers); `minTrust` and `suppressFlagged` the
 * caller's floor, so a page he can't read neither joins a group nor breaks one.
 */
export async function readIdentitySiblings(engine: BrainEngine, sourceId: string, page: { slug: string; title: string | null },
  opts: { excludePrivate: boolean; excludeQuarantined?: boolean; minTrust?: TrustTier; suppressFlagged?: boolean; policy?: MentionPolicy; pack?: PackTypes | null; beforeDate?: string; beforeDateInclusive?: boolean }): Promise<IdentitySiblings> {
  if (!opts.beforeDate && lacksRawSql(engine)) return { pages: [], capped: false };
  const subject = normalizeAlias(titleName(page.title ?? ''));
  if (!subject) return { pages: [], capped: false, verdict: 'subject_mismatch' };
  try {
    const policy = opts.policy ?? await readMentionPolicy(engine);
    if (!policy.siblingMerge) return { pages: [], capped: false, verdict: 'disabled' };
    const pack = opts.pack !== undefined ? opts.pack : await loadSourcePack(engine, sourceId);
    const types = linkableTypesFor(pack, policy);
    const { privatePagesFilterForCaller } = await import('../search/private-visibility.ts');
    const { quarantineFilterFragment } = await import('../quarantine.ts');
    const { pageEligibleSql } = await import('../eligibility/sql.ts');
    const literal = subject.replace(/[\\%_]/g, m => `\\${m}`);
    const params: unknown[] = [sourceId, types, subject, `%: ${literal}`];
    // Every title the two comparisons find ends in the name, so `idx_pages_trgm` can find it. On PGLite the index costs more than reading the typed pages.
    let titleSql = '';
    if (!engine.capabilities?.has('single_owner')) {
      params.push(`%${literal}`);
      titleSql = ` AND title ILIKE $${params.length}`;
    }
    let cutoffSql = '';
    if (opts.beforeDate) {
      params.push(opts.beforeDate);
      cutoffSql = ` AND COALESCE(pages.effective_date, pages.updated_at, pages.created_at) ${opts.beforeDateInclusive ? '<=' : '<'} $${params.length}::text::timestamptz`;
    }
    const privacy = (opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('pages')}` : '')
      + (opts.excludeQuarantined ? ` AND ${quarantineFilterFragment('pages')}` : '')
      + ` AND ${pageEligibleSql('pages', { floor: opts.minTrust, suppressFlagged: opts.suppressFlagged })}`;
    const rows = await engine.executeRaw<{ slug: string; title: string | null; type: string | null; identity: unknown }>(
      `SELECT slug, title, type, frontmatter->>'identity' AS identity FROM pages
        WHERE source_id = $1 AND deleted_at IS NULL AND type = ANY($2::text[])
          AND (lower(title) = $3 OR lower(title) LIKE $4)${titleSql}${privacy}${cutoffSql}
        ORDER BY slug LIMIT ${SIBLING_GROUP_CAP + 2}`,
      params, { jitOff: true });
    const members = rows.filter(r => normalizeAlias(titleName(r.title ?? '')) === subject);
    if (!members.some(r => r.slug === page.slug) || members.length < 2) return { pages: [], capped: false };
    const verdict = siblingVerdict(members, pack, policy);
    if (verdict !== 'group') return { pages: [], capped: verdict === 'capped', verdict };
    return { pages: members.filter(r => r.slug !== page.slug).map(r => ({ slug: r.slug, title: r.title ?? r.slug, type: r.type })), capped: false };
  } catch (err) {
    if (opts.beforeDate) rethrowCapabilityRefusal(err);
    return { pages: [], capped: false };
  }
}

/**
 * The page facts about an identity-sibling group are attributed to: when
 * `slugs` (two or three live pages one name resolved to) form one group, the
 * lowest slug; otherwise null (a real ambiguity). Fact writers use it so a
 * name both siblings claim ("Telostra Robotics" for its account sheet and
 * CRM record) resolves instead of falling back to a slug no page has.
 */
export async function siblingCanonical(engine: BrainEngine, sourceId: string, slugs: string[], opts: { excludePrivate?: boolean } = {}): Promise<string | null> {
  const unique = [...new Set(slugs)].sort();
  if (unique.length < 2 || unique.length > SIBLING_GROUP_CAP) return null;
  try {
    const policy = await readMentionPolicy(engine);
    if (!policy.siblingMerge) return null;
    const { privatePagesFilterForCaller } = await import('../search/private-visibility.ts');
    const rows = await engine.executeRaw<{ slug: string; title: string | null; type: string | null; identity: unknown }>(
      `SELECT slug, title, type, frontmatter->>'identity' AS identity FROM pages
        WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[])${opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('pages')}` : ''}`,
      [sourceId, unique], opts.excludePrivate ? { jitOff: true } : undefined);
    if (rows.length !== unique.length) return null;
    const pack = await loadSourcePack(engine, sourceId);
    const types = new Set(linkableTypesFor(pack, policy));
    if (!rows.every(r => r.type != null && types.has(r.type))) return null;
    return siblingVerdict(rows, pack, policy) === 'group' ? unique[0]! : null;
  } catch {
    return null;
  }
}

/**
 * Every `entity_slug` facts about this page may be stored under: the page,
 * its identity siblings, the pages merged into it, the slug of its title subject (what a fact saved
 * by name got before its siblings resolved) and its bare basename
 * (`companies/acme-example` -> `acme-example`, what a fact saved before the
 * page existed got, #4828) when no other page claims that basename, plus the
 * page's own file name (`acme-example.md`, GST-7207), the page's old slugs no
 * other page ever had (#13121; none for a page the caller may not read) and, with `named`, what
 * a save of the name the reader was asked for picks (entities/name-key.ts savedNameSlugs). The
 * entity card and recall read all of them, so a saved fact shows up whichever
 * sibling a reader asks for.
 */
export async function factEntitySlugs(engine: BrainEngine, sourceId: string, slug: string, opts: { excludePrivate?: boolean; beforeDate?: string; beforeDateInclusive?: boolean; named?: string | null } = {}): Promise<string[]> {
  const { nameKey, namedKeys, savedNameSlugs } = await import('../entities/name-key.ts');
  const { named: name, ...unnamed } = opts;
  const named: string[] = [];
  for (const other of await savedNameSlugs(engine, sourceId, name, { excludePrivate: opts.excludePrivate ?? true })) {
    named.push(...(other === slug || namedKeys(name).includes(other) ? [other] : await factEntitySlugs(engine, sourceId, other, unnamed)));
  }
  const { privatePagesFilterForCaller } = await import('../search/private-visibility.ts');
  const pageParams: unknown[] = [sourceId, slug];
  const cutoffSql = opts.beforeDate
    ? (pageParams.push(opts.beforeDate), ` AND COALESCE(effective_date, updated_at, created_at) ${opts.beforeDateInclusive ? '<=' : '<'} $${pageParams.length}::text::timestamptz`)
    : '';
  const [page] = !opts.beforeDate && lacksRawSql(engine)
    ? []
    : await engine.executeRaw<{ title: string | null; readable?: boolean }>(
      `SELECT title, ${opts.excludePrivate ?? true ? privatePagesFilterForCaller('pages') : 'TRUE'} AS readable FROM pages WHERE source_id = $1 AND slug = $2 AND deleted_at IS NULL${cutoffSql}`, pageParams).catch((err) => { // silent-read-ok: fallback to slug-only facts if title probe fails
      if (opts.beforeDate) rethrowCapabilityRefusal(err);
      return [] as Array<{ title: string | null; readable?: boolean }>;
    });
  const cutoff = opts.beforeDate ? { beforeDate: opts.beforeDate, beforeDateInclusive: opts.beforeDateInclusive } : undefined;
  const folded = await unheldFoldedSlug(engine, sourceId, slug, cutoff);
  // A page this caller may not read counts as no page: its title and its siblings must not decide what they get (#13356).
  if (!page || page.readable === false) return [...new Set([slug, ...(folded ? [folded] : []), ...named])];
  const siblings = await readIdentitySiblings(engine, sourceId, { slug, title: page.title }, { excludePrivate: opts.excludePrivate ?? true, ...cutoff });
  const { slugify } = await import('../entities/resolve.ts');
  const subject = slugify(titleName(page.title ?? ''));
  const dir = slug.slice(0, slug.lastIndexOf('/') + 1);
  // GST-7207: only a page the caller can read adds the keys of its title and of its own file.
  const titleKeys = !page.readable ? [] : namedKeys(titleName(page.title ?? '')).flatMap(key => dir ? [key, dir + key] : [key]);
  const basename = await unclaimedBasename(engine, sourceId, slug, cutoff);
  const oldSlugs = lacksRawSql(engine) ? [] : await readOldSlugs(engine, sourceId, slug, opts.excludePrivate ?? true);
  const merged = await mergedPages(engine, sourceId, slug, { excludePrivate: opts.excludePrivate ?? true, ...cutoff });
  return [...new Set([slug, ...siblings.pages.map(p => p.slug), ...merged, ...(subject && subject !== slug ? [subject] : []), ...(basename ? [basename, ...(page.readable ? fileKeys(basename, nameKey) : [])] : []), ...(folded ? [folded] : []), ...oldSlugs, ...titleKeys, ...named])];
}

/**
 * #13831: the live pages whose `merged_into` leads to `slug`, directly or through other merged pages. Their facts stay under
 * their own slugs, while each of their names opens `slug` (entities/resolve.ts followRetirement). Only a merge that
 * `gbrain dedupe` made or that is in the owner's own notes counts: any writer can put `merged_into` on a page of theirs, and
 * that must not file facts under a person they may not write about. A page the caller may not read adds nothing.
 * `superseded_by` says that a page was replaced, so its facts stay with it.
 */
async function mergedPages(engine: BrainEngine, sourceId: string, slug: string, opts: { excludePrivate: boolean; beforeDate?: string; beforeDateInclusive?: boolean }): Promise<string[]> {
  if (lacksRawSql(engine)) return [];
  const [{ COLLAPSE_KEY, MAX_RETIREMENT_HOPS, redirectSlug }, { privatePagesFilterForCaller }, { quarantineFilterFragment }, { rederiveHiddenSql }, { OWNER_TIER_FLOOR, tiersAtOrAbove }] = await Promise.all([
    import('../entities/resolve.ts'), import('../search/private-visibility.ts'), import('../quarantine.ts'), import('../eligibility/sql.ts'),
    import('../trust/tier.ts')]);
  const cutoffSql = opts.beforeDate ? ` AND COALESCE(effective_date, updated_at, created_at) ${opts.beforeDateInclusive ? '<=' : '<'} $4::text::timestamptz` : '';
  const found = new Set([slug]);
  for (let hop = 0, into = [slug]; into.length && hop < MAX_RETIREMENT_HOPS; hop++) {
    const rows = await engine.executeRaw<{ slug: string; target: string }>(
      `SELECT slug, frontmatter->>'merged_into' AS target FROM pages
        WHERE source_id = $1 AND deleted_at IS NULL AND frontmatter ? 'merged_into'
          AND EXISTS (SELECT 1 FROM unnest($2::text[]) AS t(slug) WHERE strpos(frontmatter->>'merged_into', t.slug) > 0)
          AND (frontmatter ? '${COLLAPSE_KEY}' OR trust_tier = ANY($3::text[])) AND NULLIF(btrim(frontmatter->>'superseded_by'), '') IS NULL
          AND ${quarantineFilterFragment('pages')} AND ${rederiveHiddenSql('pages', 'pages')}${opts.excludePrivate ? ` AND ${privatePagesFilterForCaller('pages')}` : ''}${cutoffSql}
        ORDER BY slug`, [sourceId, into, tiersAtOrAbove(OWNER_TIER_FLOOR), ...(opts.beforeDate ? [opts.beforeDate] : [])]);
    into = rows.filter(r => !found.has(r.slug) && into.includes(redirectSlug(r.target) ?? '')).map(r => r.slug);
    for (const merged of into) found.add(merged);
  }
  return [...found].slice(1);
}

/**
 * The accent-folded spelling of an accented path slug (`people/ünal-example` -> `people/unal-example`), what a fact saved by
 * that reference got before the entity resolver kept accents (memory-07), so those facts stay readable. Null when the slug
 * has no accent, or a live page holds the folded slug (a different entity's facts).
 */
async function unheldFoldedSlug(engine: BrainEngine, sourceId: string, slug: string, cutoff?: { beforeDate?: string; beforeDateInclusive?: boolean }): Promise<string | null> {
  if (!slug.includes('/') || !/[^\x00-\x7f]/.test(slug)) return null;
  const { fallbackSlugify } = await import('../entities/resolve.ts');
  const folded = fallbackSlugify(slug);
  if (!folded || folded === slug) return null;
  try {
    const holder = await engine.getPage(folded, { sourceId });
    if (holder === null) return folded;
    if (cutoff?.beforeDate) {
      const dates = await engine.getEffectiveDates(
        [{ slug: folded, source_id: sourceId }],
        { sourceId, beforeDate: cutoff.beforeDate, beforeDateInclusive: cutoff.beforeDateInclusive },
      );
      if (!dates.has(`${sourceId}::${folded}`)) return folded;
    }
    return null;
  } catch (err) { // silent-read-ok: a folded slug whose holder cannot be read is not offered, so another entity's facts never show
    if (cutoff?.beforeDate) rethrowCapabilityRefusal(err);
    return null;
  }
}

/** The keys facts about the page's own file were saved under. A one-word file name is left out: `CLAUDE.md` is not a person called Claude (#13278). */
const fileKeys = (basename: string, nameKey: (raw: string) => string | null) =>
  basename.includes('-') ? ['.md', '.mdx'].map(extension => basename + extension).filter(file => nameKey(file) === file) : [];

/** The page's bare basename, when its directory is in NAME_KEY_PAGE_DIRS and no page sits at it or at the same basename under another name-key directory. */
async function unclaimedBasename(engine: BrainEngine, sourceId: string, slug: string, cutoff?: { beforeDate?: string; beforeDateInclusive?: boolean }): Promise<string | null> {
  const cut = slug.lastIndexOf('/');
  if (cut <= 0) return null;
  const dir = slug.slice(0, cut);
  const basename = slug.slice(cut + 1);
  if (!basename) return null;
  const { NAME_KEY_PAGE_DIRS } = await import('../entities/basename-dirs.ts');
  if (!(NAME_KEY_PAGE_DIRS as readonly string[]).includes(dir)) return null;
  if (!cutoff?.beforeDate && lacksRawSql(engine)) return null;
  const claimants = [basename, ...NAME_KEY_PAGE_DIRS.map(d => `${d}/${basename}`)].filter(s => s !== slug);
  const params: unknown[] = [sourceId, claimants];
  const cutoffSql = cutoff?.beforeDate
    ? (params.push(cutoff.beforeDate), ` AND COALESCE(effective_date, updated_at, created_at) ${cutoff.beforeDateInclusive ? '<=' : '<'} $${params.length}::text::timestamptz`)
    : '';
  const rows = await engine.executeRaw<{ slug: string }>(
    `SELECT slug FROM pages WHERE source_id = $1 AND deleted_at IS NULL AND slug = ANY($2::text[])${cutoffSql} LIMIT 1`, params).catch((err) => { // silent-read-ok: fail closed on basename claimant lookup so another entity's facts are not mixed
    if (cutoff?.beforeDate) rethrowCapabilityRefusal(err);
    return null;
  });
  return rows && rows.length === 0 ? basename : null;
}
