// v0.42 Type Unification (T8) — runPageToAliasCore primitive.
//
// Converts redirect-shaped pages (concept-redirect, the 5.5K-page production
// cluster) into slug_aliases table rows + soft-deletes the source page.
//
// D15 (codex outside voice): does NOT call rewriteLinks for the alias case.
// The alias_table IS the resolver — engine.resolveSlugWithAlias short-circuits
// wikilinks like [[old-concept-name]] to the canonical at read time.
// Rewriting body-text would destroy historical spelling/context.
//
// Per page, in one transaction (#13393): the canonical page is a live page of
// the page's own source, the alias row is inserted and read back, and only then
// is the page soft-deleted. Any other page is kept and listed in `unresolved`:
//   - canonical_missing: target page doesn't exist in the page's source
//   - canonical_converted: this migration converts and deletes the target too
//   - alias_taken: the alias already leads to a different page, or is one
//   - note_not_stored: the same alias already holds a different note, or the
//     page's note is not text
//   - still_linked: a saved link of the page, or another name, depends on it
//   - self_reference: alias === canonical
//   - canonical_unreachable: resolver couldn't extract canonical from body
//   - restricted: not everyone may read the page
//   - text_too_large: the page's text is stored in parts and was not read
//   - parse_failed: page frontmatter could not be read
//   - page_changed: the page was changed or deleted while the job ran

import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../operations.ts';
import { loadActivePackBestEffort } from './best-effort.ts';
import type { PackResolverSpec } from './manifest-v1.ts';
import { firstBodyLink, noteExcerpt, pageRef, readConversionPages, readDependedOn, readLivePageTypes, replacePage, mustStay, type ConversionPage, type KeptPage, type ReadablePage, type SharedKeptReason } from './page-conversion.ts';

export interface PageToAliasRule {
  from_type: string;
  /** Resolver for the canonical slug. Typical: 'body_first_link' or
   *  {frontmatter_field: 'canonical'}. */
  canonical_from: PackResolverSpec;
  /** Resolver for the alias slug. Default 'slug' (the page's own slug). */
  alias_slug_from: PackResolverSpec;
  /** Optional resolver for the slug_aliases.notes column. */
  notes_from?: PackResolverSpec;
}

export interface PageToAliasOpts {
  rules: PageToAliasRule[];
  apply?: boolean;
  /** One source; omit for every source, each page within its own. */
  sourceId?: string;
  /** Every page type this migration converts and deletes: an alias to such a page would lead nowhere. Default: the rules' own. */
  replacedTypes?: ReadonlySet<string>;
  /** `source:slug` of the pages converted so far, shared with the link phase; a preview adds the ones a run would convert. */
  replaced?: Set<string>;
  perRuleLimit?: number;
  onProgress?: (info: { rule_index: number; aliasedSoFar: number }) => void;
}

export type PageToAliasKeptReason =
  | 'canonical_missing' | 'canonical_converted' | 'alias_taken'
  | 'self_reference' | 'canonical_unreachable' | SharedKeptReason;

export interface PerPageToAliasResult {
  rule_index: number;
  from_type: string;
  /** Pages of the rule's type that were looked at. */
  would_alias: number;
  /** Those that can be replaced by an alias: the pages an apply run converts. */
  convertible: number;
  sample_slugs: string[];
  aliased: number;
  soft_deleted: number;
  /** Pages kept as they are, and why. */
  unresolved: KeptPage<PageToAliasKeptReason>[];
  /** More pages of the type exist than the per-rule limit. */
  limited: boolean;
}

export interface PageToAliasResult {
  schema_version: 1;
  apply: boolean;
  pack_identity: string | null;
  per_rule: PerPageToAliasResult[];
  total_would_alias: number;
  total_convertible: number;
  total_aliased: number;
}

/**
 * Resolve a slug or note string from a page view per the rule's
 * PackResolverSpec. The 'body_excerpt' variant returns the first ~240
 * characters of compiled_truth (used by notes_from).
 */
function resolveValue(
  spec: PackResolverSpec,
  page: { slug: string; compiled_truth: string; frontmatter: Record<string, unknown> },
): string | undefined {
  if (spec === 'slug') return page.slug;
  if (spec === 'body_excerpt') {
    return noteExcerpt(page.compiled_truth);
  }
  if (spec === 'frontmatter') return undefined;
  if (spec === 'body_first_link') return firstBodyLink(page.compiled_truth) ?? undefined;
  if (typeof spec === 'object' && spec !== null && 'frontmatter_field' in spec) {
    const val = page.frontmatter[spec.frontmatter_field];
    if (typeof val === 'string') return val.trim();
    return undefined;
  }
  return undefined;
}

/** The page has a note that `resolveValue` cannot turn into text: a list or number, a first link that is not clear, or a rule that names no field. */
const hasUnstorableNote = (spec: PackResolverSpec | undefined, page: ReadablePage) => spec === 'frontmatter'
  || (spec === 'body_first_link' && firstBodyLink(page.compiled_truth) === null)
  || (typeof spec === 'object' && !['string', 'undefined'].includes(typeof (page.frontmatter[spec.frontmatter_field] ?? undefined)));

/** Each alias in use or planned: `source:alias` to the slug it leads to and its note. */
type Aliases = Map<string, { canonical: string; notes: string | null }>;

interface PlannedAlias { page: ConversionPage; alias: string; canonical: string; notes: string | null }

/** The stored aliases among these. */
async function readStoredAliases(engine: BrainEngine, planned: PlannedAlias[]): Promise<Aliases> {
  if (!planned.length) return new Map();
  const rows = await engine.executeRaw<{ source_id: string; alias_slug: string; canonical_slug: string; notes: string | null }>(
    `SELECT DISTINCT a.source_id, a.alias_slug, a.canonical_slug, a.notes FROM slug_aliases a JOIN unnest($1::text[], $2::text[]) AS r(source_id, slug)
     ON a.source_id = r.source_id AND a.alias_slug = r.slug`,
    [planned.map(({ page }) => page.source_id), planned.map(({ alias }) => alias)],
  );
  return new Map(rows.map(row => [pageRef({ source_id: row.source_id, slug: row.alias_slug }), { canonical: row.canonical_slug, notes: row.notes }]));
}

/** Which of `pages` can become aliases and which must stay; read-only apart from adding each planned alias to `aliases`. `hold` keeps the canonical page live until the transaction ends. */
async function planAliases(engine: BrainEngine, rule: PageToAliasRule, pages: ConversionPage[], replacedTypes: ReadonlySet<string>, aliases: Aliases, replaced: ReadonlySet<string>, hold = false) {
  const planned: PlannedAlias[] = [];
  const kept: KeptPage<PageToAliasKeptReason>[] = [];
  const keep = ({ slug, source_id }: ConversionPage, reason: PageToAliasKeptReason) => { kept.push({ slug, source_id, reason }); };
  for (const page of pages) {
    const stays = mustStay(page);
    if (stays) { keep(page, stays); continue; }
    const view = page as ReadablePage;
    const alias = resolveValue(rule.alias_slug_from, view);
    const canonical = resolveValue(rule.canonical_from, view);
    if (!alias || !canonical) keep(page, 'canonical_unreachable');
    else if (alias === canonical) keep(page, 'self_reference');
    else if (hasUnstorableNote(rule.notes_from, view)) keep(page, 'note_not_stored');
    else planned.push({ page, alias, canonical, notes: (rule.notes_from && resolveValue(rule.notes_from, view)) || null });
  }
  const live = await readLivePageTypes(engine, planned.flatMap(({ page: { source_id }, alias, canonical }) => [{ source_id, slug: canonical }, { source_id, slug: alias }]), hold);
  const dependedOn = await readDependedOn(engine, planned.map(({ page }) => page));
  for (const [ref, stored] of await readStoredAliases(engine, planned)) aliases.set(ref, stored);
  const convertible = planned.filter(({ page, alias, canonical, notes }) => {
    const type = live.get(pageRef({ source_id: page.source_id, slug: canonical }));
    const aliasRef = pageRef({ source_id: page.source_id, slug: alias });
    const taken = aliases.get(aliasRef);
    const reason = type === undefined ? 'canonical_missing' : replacedTypes.has(type) ? 'canonical_converted'
      : (taken && taken.canonical !== canonical) || (alias !== page.slug && live.has(aliasRef) && !replaced.has(aliasRef)) ? 'alias_taken'
        : dependedOn.has(pageRef(page)) ? 'still_linked' : notes && taken && taken.notes !== notes ? 'note_not_stored' : null;
    if (reason) keep(page, reason);
    else if (!taken) aliases.set(aliasRef, { canonical, notes });
    return !reason;
  });
  return { convertible, kept };
}

/** Stores the alias that replaces `page` and reads it back; returns why the page must stay, or null. */
async function storeAlias(tx: BrainEngine, rule: PageToAliasRule, page: ConversionPage, replacedTypes: ReadonlySet<string>): Promise<PageToAliasKeptReason | null> {
  const { convertible: [planned], kept } = await planAliases(tx, rule, [page], replacedTypes, new Map(), new Set(), true);
  if (!planned) return kept[0]!.reason;
  // An alias already stored is left as it is; the no-op update returns the page it leads to and its note.
  const [stored] = await tx.executeRaw<{ canonical_slug: string; notes: string | null }>(
    `INSERT INTO slug_aliases (source_id, alias_slug, canonical_slug, notes)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (source_id, alias_slug) DO UPDATE SET canonical_slug = slug_aliases.canonical_slug
     RETURNING canonical_slug, notes`,
    [page.source_id, planned.alias, planned.canonical, planned.notes],
  );
  return stored?.canonical_slug !== planned.canonical ? 'alias_taken' : planned.notes && stored.notes !== planned.notes ? 'note_not_stored' : null;
}

/**
 * Pure core for the unify-types Minion handler's page-to-alias phase.
 * Per-rule iteration; every page is converted or listed as kept, within its own source.
 */
export async function runPageToAliasCore(
  ctx: OperationContext,
  opts: PageToAliasOpts,
): Promise<PageToAliasResult> {
  const apply = opts.apply === true;
  const limit = Math.max(1, Math.min(50000, opts.perRuleLimit ?? 10000));
  const replacedTypes = opts.replacedTypes ?? new Set(opts.rules.map(rule => rule.from_type));
  const pack = await loadActivePackBestEffort(ctx);

  const per_rule: PerPageToAliasResult[] = [];
  const replaced = opts.replaced ?? new Set<string>();
  const aliases: Aliases = new Map();

  for (let i = 0; i < opts.rules.length; i++) {
    const rule = opts.rules[i];
    const { pages, limited } = await readConversionPages(ctx.engine, rule.from_type, opts.sourceId, limit, replaced);
    const { convertible, kept: unresolved } = await planAliases(ctx.engine, rule, pages, replacedTypes, aliases, replaced);
    let aliased = 0;
    for (const { page } of convertible) {
      // D15: do NOT rewriteLinks. Alias table IS the resolver.
      const reason = apply && await replacePage(ctx.engine, page, rule.from_type, (tx, current) => storeAlias(tx, rule, current, replacedTypes));
      if (reason) {
        unresolved.push({ slug: page.slug, source_id: page.source_id, reason });
        continue;
      }
      replaced.add(pageRef(page));
      if (!apply) continue;
      aliased++;
      opts.onProgress?.({ rule_index: i, aliasedSoFar: aliased });
    }

    per_rule.push({
      rule_index: i,
      from_type: rule.from_type,
      would_alias: pages.length,
      convertible: convertible.length,
      sample_slugs: pages.slice(0, 10).map(page => page.slug),
      aliased,
      soft_deleted: aliased,
      unresolved,
      limited,
    });
  }

  const total = (count: (rule: PerPageToAliasResult) => number) => per_rule.reduce((sum, rule) => sum + count(rule), 0);
  return {
    schema_version: 1,
    apply,
    pack_identity: pack ? pack.identity : null,
    per_rule,
    total_would_alias: total(rule => rule.would_alias),
    total_convertible: total(rule => rule.convertible),
    total_aliased: total(rule => rule.aliased),
  };
}
