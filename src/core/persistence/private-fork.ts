/** Loaded only when a remote put names no source or a fact names a page its source doesn't have, so that reading a page doesn't load the page write path. */
import { ownerOnlyForm, ownerOnlyPageSql } from '../access/owner-only.ts';
import { privateSourceOwner } from '../access/private-source.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { nameKeyPagesSql } from '../entities/basename-dirs.ts';
import { limitedPageSql } from '../facts/gone-page-readers.ts';
import type { OperationContext } from '../ops/contract.ts';
import { federatedSearchScope, remoteReadableSourceIds } from '../ops/context.ts';
import { currentCallerAccess, isPrivatePageForCaller, readHonorAliases, resolveExcludePrivatePages, schemaVersionNow, withCallerAccess } from '../search/private-visibility.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { resolveAdvisoryReadContext } from './page-advisories.ts';

/**
 * #295631: the source where a remote caller's private or limited page lives, when its put names no source and would make a second page
 * at the same slug in `target`. An agent that reads such a page in one source and saves it back without `source_id`
 * would otherwise publish it: the copy is open unless the mark is sent along. A page counts when something keeps
 * other readers of its source from it: its own mark or a privacy alias, its named readers, a folder rule, its lineage, a
 * private source (access/private-source.ts), or an owner-only source it lives in or was made from. Judged with the
 * caller's own reads (get_page's grant, visibility and rederive rules); a page it can't read changes nothing, and an open
 * page in another source doesn't stop a put. As get_page does, it follows the old name of a renamed page, and answers with
 * the page's own slug. A deleted page in `target` doesn't count as the page there. Null when nothing is in the way.
 */
export async function privateForkSource(ctx: OperationContext, target: string, slug: string, targetHasPage: boolean | undefined): Promise<{ source: string; slug: string } | null> {
  if (targetHasPage ?? Boolean(await ctx.engine.readPageSnapshot(slug, { sourceId: target }))) return null;
  const reader = await resolveAdvisoryReadContext(ctx, currentCallerAccess());
  // Most connections read one source, so they have nothing to look up.
  if (!reader || !remoteReadableSourceIds(reader.readCtx).some(id => id !== target)) return null;
  return firstReadableLimitedPage(ctx, reader, (await ctx.engine.listAllSources()).filter(source => source.id !== target).map(source => ({ source, slug })));
}

/** The first of `pages` that is private or limited to some readers and that the caller reads itself. */
async function firstReadableLimitedPage(ctx: OperationContext, reader: NonNullable<Awaited<ReturnType<typeof resolveAdvisoryReadContext>>>,
  pages: ReadonlyArray<{ source: { id: string; config: unknown }; slug: string }>): Promise<{ source: string; slug: string } | null> {
  return withCallerAccess(reader.readAccess, async () => {
    const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
    for (const { source, slug } of pages) {
      try { federatedSearchScope(reader.readCtx, source.id); } catch { continue; } // outside the caller's grant
      const page = (await ctx.engine.readPageSnapshot(slug, { sourceId: source.id, excludePrivate, resolveAlias: true }))?.page;
      if (!page || (excludePrivate && isPrivatePageForCaller(page)) || await isPageHiddenByRederive(ctx.engine, page)) continue;
      if (privateSourceOwner(parseSourceConfig(source.config)) !== null || await isLimitedPage(ctx.engine, page.id)) return { source: source.id, slug: page.slug };
    }
    return null;
  });
}

/** Whether a page is private, limited to some readers, or only the brain owner's. A page that went meanwhile counts: what it was is unknown. */
async function isLimitedPage(engine: OperationContext['engine'], id: number): Promise<boolean> {
  await readHonorAliases(engine);
  const form = ownerOnlyForm((await schemaVersionNow(engine)).schemaVersion);
  const [row] = await engine.executeRaw<{ limited: boolean }>(`SELECT (${limitedPageSql('p')} OR ${ownerOnlyPageSql('p', form)}) AS limited FROM pages p WHERE p.id = $1::bigint`, [id]);
  return row?.limited !== false;
}

/**
 * The private or limited page that a fact about `entity` is about, when the source it is saved in (`target`) has no page for it: one
 * the caller reads itself, in another source, under that slug, the name as the caller `given` it (`gina_example` is filed as
 * `gina-example`), a former slug, or for a plain name `<dir>/<name>`. A caller who can't read it gets null, as for a name no page has.
 */
export async function privatePageElsewhere(ctx: OperationContext, target: string, entity: string, given: string = entity): Promise<{ source: string; slug: string } | null> {
  const names = `(ARRAY[$2::text, $3::text] || CASE WHEN strpos($2::text, '/') = 0 THEN ${nameKeyPagesSql('$2::text')} ELSE ARRAY[]::text[] END)`;
  const named = await ctx.engine.executeRaw<{ id: string; config: unknown; slug: string }>(`SELECT s.id, s.config, p.slug FROM sources s
      CROSS JOIN LATERAL (SELECT unnest(${names}) AS slug UNION SELECT a.canonical_slug FROM slug_aliases a WHERE a.source_id = s.id AND a.alias_slug = ANY(${names})) n
      JOIN pages p ON p.source_id = s.id AND p.slug = n.slug AND p.deleted_at IS NULL
    WHERE s.id <> $1 AND s.archived IS NOT TRUE ORDER BY s.id, p.slug`, [target, entity, given]);
  const reader = named.length ? await resolveAdvisoryReadContext(ctx, currentCallerAccess()) : null;
  return reader && firstReadableLimitedPage(ctx, reader, named.map(({ slug, ...source }) => ({ source, slug })));
}
