// v0.42 Type Unification (T7) — runPageToLinkCore primitive.
//
// Reads pages whose body+frontmatter ARE edges (atom-partner-link, symlink),
// extracts source+target slugs via the rule's resolver, inserts a real
// link row via engine.addLinksBatch, then soft-deletes the source page.
//
// Per page, in one transaction (#13393): both ends are live pages of the page's
// own source, the link is inserted and read back, and only then is the page
// soft-deleted. Any other page is kept and listed in `unresolved`. The preview
// makes the same decision without writing.
//
// D15 does NOT apply here: page-to-link is the WHOLE-PAGE conversion case
// (the source page is going away). Inbound `[[atom-partner-link-XYZ]]`
// wikilinks become orphans within the 72h soft-delete window; the
// existing dead-link detector surfaces them. The alias-table-as-resolver
// principle is for page-to-alias only.

import type { BrainEngine } from '../engine.ts';
import type { OperationContext } from '../operations.ts';
import { stripFactsFence } from '../facts-fence.ts';
import { stripTakesFence } from '../takes-fence.ts';
import { loadActivePackBestEffort } from './best-effort.ts';
import type { PackResolverSpec } from './manifest-v1.ts';
import { pageRef, readConversionPages, readLivePageTypes, replacePage, type ConversionPage, type KeptPage } from './page-conversion.ts';

export interface PageToLinkRule {
  from_type: string;
  /** The link_type to stamp on the inserted link row. */
  link_type: string;
  /** Resolver for the source-side slug (links.from_slug). */
  source_slug_from: PackResolverSpec;
  /** Resolver for the target-side slug (links.to_slug). */
  target_slug_from: PackResolverSpec;
  /** Optional inverse link_type (deferred to caller; v0.42 logs only). */
  inverse?: string;
  /** When true, capture first paragraph as link context. */
  preserve_notes?: boolean;
}

export interface PageToLinkOpts {
  rules: PageToLinkRule[];
  apply?: boolean;
  /** One source; omit for every source, each page within its own. */
  sourceId?: string;
  /** Every page type this migration converts and deletes: a link to such a page would go with it. Default: the rules' own. */
  replacedTypes?: ReadonlySet<string>;
  /** Per-rule cap on pages processed per invocation. Default 5000 (covers
   *  the 65-page production case 80x over without runaway). */
  perRuleLimit?: number;
  onProgress?: (info: { rule_index: number; convertedSoFar: number }) => void;
}

export type PageToLinkKeptReason =
  | 'no_source' | 'no_target' | 'cycle' | 'parse_failed'
  | 'source_missing' | 'target_missing' | 'source_converted' | 'target_converted'
  | 'link_not_stored' | 'page_changed';

export interface PerPageToLinkResult {
  rule_index: number;
  from_type: string;
  link_type: string;
  /** Pages of the rule's type that were looked at. */
  would_convert: number;
  /** Those that can be replaced by a link: the pages an apply run converts. */
  convertible: number;
  sample_slugs: string[];
  converted: number;
  soft_deleted: number;
  /** Pages kept as they are, and why. */
  unresolved: KeptPage<PageToLinkKeptReason>[];
  /** More pages of the type exist than the per-rule limit. */
  limited: boolean;
}

export interface PageToLinkResult {
  schema_version: 1;
  apply: boolean;
  pack_identity: string | null;
  per_rule: PerPageToLinkResult[];
  total_would_convert: number;
  total_convertible: number;
  total_converted: number;
}

/**
 * Resolve a slug according to the rule's PackResolverSpec.
 * Returns undefined when the resolver can't extract a slug.
 */
function resolveSlug(
  spec: PackResolverSpec,
  page: { slug: string; compiled_truth: string; frontmatter: Record<string, unknown> },
): string | undefined {
  if (spec === 'slug') return page.slug;
  if (spec === 'body_excerpt') {
    // Not a slug resolver per se; used by page-to-alias for `notes_from`.
    // Treating as undefined here keeps the resolver narrow.
    return undefined;
  }
  if (spec === 'frontmatter') {
    // Generic frontmatter resolver — defer to caller's per-rule field
    // configuration (covered by the object form below).
    return undefined;
  }
  if (spec === 'body_first_link') {
    // Match the first [[wikilink]] or [text](slug) form in the body.
    const wiki = page.compiled_truth.match(/\[\[([^\]\|]+)/);
    if (wiki?.[1]) return wiki[1].trim();
    const md = page.compiled_truth.match(/\[[^\]]+\]\(([^)]+)\)/);
    if (md?.[1]) return md[1].trim();
    return undefined;
  }
  if (typeof spec === 'object' && spec !== null && 'frontmatter_field' in spec) {
    const val = page.frontmatter[spec.frontmatter_field];
    if (typeof val === 'string') return val.trim();
    return undefined;
  }
  return undefined;
}

interface PlannedLink { page: ConversionPage; from: string; to: string }

/** Which of `pages` can become links and which must stay; read-only, so the preview and the run decide alike. */
async function planLinks(engine: BrainEngine, rule: PageToLinkRule, pages: ConversionPage[], replacedTypes: ReadonlySet<string>) {
  const planned: PlannedLink[] = [];
  const kept: KeptPage<PageToLinkKeptReason>[] = [];
  const keep = ({ slug, source_id }: ConversionPage, reason: PageToLinkKeptReason) => { kept.push({ slug, source_id, reason }); };
  for (const page of pages) {
    if (!page.frontmatter) { keep(page, 'parse_failed'); continue; }
    const view = { ...page, frontmatter: page.frontmatter };
    const from = resolveSlug(rule.source_slug_from, view);
    const to = resolveSlug(rule.target_slug_from, view);
    if (!from) keep(page, 'no_source');
    else if (!to) keep(page, 'no_target');
    else if (from === to) keep(page, 'cycle');
    else planned.push({ page, from, to });
  }
  const live = await readLivePageTypes(engine, planned.flatMap(({ page: { source_id }, from, to }) => [{ source_id, slug: from }, { source_id, slug: to }]));
  const convertible = planned.filter(({ page, from, to }) => {
    const fromType = live.get(pageRef({ source_id: page.source_id, slug: from }));
    const toType = live.get(pageRef({ source_id: page.source_id, slug: to }));
    const reason = fromType === undefined ? 'source_missing' : toType === undefined ? 'target_missing'
      : replacedTypes.has(fromType) ? 'source_converted' : replacedTypes.has(toType) ? 'target_converted' : null;
    if (reason) keep(page, reason);
    return !reason;
  });
  return { convertible, kept };
}

/** Stores the link that replaces `page` and reads it back; returns why the page must stay, or null. */
async function storeLink(tx: BrainEngine, rule: PageToLinkRule, page: ConversionPage, replacedTypes: ReadonlySet<string>): Promise<PageToLinkKeptReason | null> {
  const { convertible: [link], kept } = await planLinks(tx, rule, [page], replacedTypes);
  if (!link) return kept[0]!.reason;
  await tx.addLinksBatch([{ // gbrain-allow-direct-insert: page-to-link mapping_rules under unify-types convert edge-shaped pages to canonical link rows; PROTECTED Minion handler, source-scoped, atomic per page
    from_slug: link.from,
    to_slug: link.to,
    link_type: rule.link_type,
    context: rule.preserve_notes ? stripTakesFence(stripFactsFence(page.compiled_truth)).slice(0, 240) : undefined,
    link_source: 'manual',
    from_source_id: page.source_id,
    to_source_id: page.source_id,
  }]);
  const stored = await tx.executeRaw(
    `SELECT 1 FROM links l JOIN pages f ON f.id = l.from_page_id JOIN pages t ON t.id = l.to_page_id
     WHERE f.source_id = $1 AND f.slug = $2 AND t.source_id = $1 AND t.slug = $3 AND l.link_type = $4 AND l.link_source = 'manual' LIMIT 1`,
    [page.source_id, link.from, link.to, rule.link_type],
  );
  return stored.length ? null : 'link_not_stored';
}

/**
 * Pure core for the unify-types Minion handler's page-to-link phase.
 * Per-rule iteration; every page is converted or listed as kept, within its own source.
 */
export async function runPageToLinkCore(
  ctx: OperationContext,
  opts: PageToLinkOpts,
): Promise<PageToLinkResult> {
  const apply = opts.apply === true;
  const limit = Math.max(1, Math.min(50000, opts.perRuleLimit ?? 5000));
  const replacedTypes = opts.replacedTypes ?? new Set(opts.rules.map(rule => rule.from_type));
  const pack = await loadActivePackBestEffort(ctx);

  const per_rule: PerPageToLinkResult[] = [];
  const taken = new Set<string>();

  for (let i = 0; i < opts.rules.length; i++) {
    const rule = opts.rules[i];
    const read = await readConversionPages(ctx.engine, rule.from_type, opts.sourceId, limit);
    // A page an earlier rule converts is gone by this rule's turn; the preview leaves it out too.
    const pages = read.pages.filter(page => !taken.has(pageRef(page)));
    const { convertible, kept: unresolved } = await planLinks(ctx.engine, rule, pages, replacedTypes);
    let converted = 0;
    for (const { page } of convertible) {
      taken.add(pageRef(page));
      if (!apply) continue;
      const reason = await replacePage(ctx.engine, page, rule.from_type, (tx, current) => storeLink(tx, rule, current, replacedTypes));
      if (reason) unresolved.push({ slug: page.slug, source_id: page.source_id, reason });
      else converted++;
    }
    if (apply && pages.length > 0) opts.onProgress?.({ rule_index: i, convertedSoFar: converted });

    per_rule.push({
      rule_index: i,
      from_type: rule.from_type,
      link_type: rule.link_type,
      would_convert: pages.length,
      convertible: convertible.length,
      sample_slugs: pages.slice(0, 10).map(page => page.slug),
      converted,
      soft_deleted: converted,
      unresolved,
      limited: read.limited,
    });
  }

  const total = (count: (rule: PerPageToLinkResult) => number) => per_rule.reduce((sum, rule) => sum + count(rule), 0);
  return {
    schema_version: 1,
    apply,
    pack_identity: pack ? pack.identity : null,
    per_rule,
    total_would_convert: total(rule => rule.would_convert),
    total_convertible: total(rule => rule.convertible),
    total_converted: total(rule => rule.converted),
  };
}
