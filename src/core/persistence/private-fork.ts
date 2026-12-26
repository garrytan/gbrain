/** Loaded only when a remote put names no source, so that reading a page doesn't load the page write path. */
import { privateSourceOwner } from '../access/private-source.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import type { OperationContext } from '../ops/contract.ts';
import { federatedSearchScope, remoteReadableSourceIds } from '../ops/context.ts';
import { currentCallerAccess, isPrivatePageForCaller, resolveExcludePrivatePages, withCallerAccess } from '../search/private-visibility.ts';
import { parseSourceConfig } from '../sources-load.ts';
import { privacyClassOf } from './git-declared.ts';
import { resolveAdvisoryReadContext } from './page-advisories.ts';

/**
 * #295631: the source where a remote caller's private page lives, when its put names no source and would make a second page
 * at the same slug in `target`. An agent that reads a private page in one source and saves it back without `source_id`
 * would otherwise publish it: the copy is open unless the mark is sent along. A page counts as private by its own mark, a
 * privacy alias or its lineage, or because it lives in a private source (access/private-source.ts). Judged with the
 * caller's own reads (get_page's grant, visibility and rederive rules); a page it can't read changes nothing, and an open
 * page in another source doesn't stop a put. As get_page does, it follows the old name of a renamed page, and answers with
 * the page's own slug. A deleted page in `target` doesn't count as the page there. Null when nothing is in the way.
 */
export async function privateForkSource(ctx: OperationContext, target: string, slug: string, targetHasPage: boolean | undefined): Promise<{ source: string; slug: string } | null> {
  if (targetHasPage ?? Boolean(await ctx.engine.readPageSnapshot(slug, { sourceId: target }))) return null;
  const reader = await resolveAdvisoryReadContext(ctx, currentCallerAccess());
  // Most connections read one source, so they have nothing to look up.
  if (!reader || !remoteReadableSourceIds(reader.readCtx).some(id => id !== target)) return null;
  return withCallerAccess(reader.readAccess, async () => {
    const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
    for (const source of await ctx.engine.listAllSources()) {
      if (source.id === target) continue;
      try { federatedSearchScope(reader.readCtx, source.id); } catch { continue; } // outside the caller's grant
      const page = (await ctx.engine.readPageSnapshot(slug, { sourceId: source.id, excludePrivate, resolveAlias: true }))?.page;
      if (!page || (excludePrivate && isPrivatePageForCaller(page)) || await isPageHiddenByRederive(ctx.engine, page)) continue;
      if (privateSourceOwner(parseSourceConfig(source.config)) !== null || await privacyClassOf(ctx.engine, source.id, page) !== null) return { source: source.id, slug: page.slug };
    }
    return null;
  });
}
