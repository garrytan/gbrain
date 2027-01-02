/**
 * An empty per-page list (links, tags, timeline, chunks) is also what a mistyped slug returns, or the old slug of a renamed page.
 * The list stays a bare `[]`; this notice says that the slug names no page, or which page it names now. A page the caller may
 * not read gets the same words as a missing one, so it is no existence oracle.
 */
import type { PageReadPolicy } from '../types.ts';
import { resolveChainAnchors } from '../search/relational-chain.ts';
import type { OperationContext } from './contract.ts';
import { readFix } from './op-fix.ts';

export async function noticeMissingPage(ctx: OperationContext, rows: readonly unknown[], slug: string, policy: PageReadPolicy): Promise<void> {
  if (rows.length > 0 || !ctx.emitNotice || (await resolveChainAnchors(ctx.engine, slug, policy)).length > 0) return;
  const now = (await ctx.engine.readPageSnapshot(slug, { sourceId: policy.sourceId, sourceIds: policy.sourceIds, excludePrivate: policy.excludePrivate, resolveAlias: true, requireLiveSource: true }))?.page.slug;
  if (now === slug) return;
  const why = now ? `"${slug}" is an old slug of the page "${now}". This read does not follow it, so the empty list is not about that page.`
    : `No page you can read has the slug "${slug}", so this empty list is not about a page.`;
  ctx.emitNotice({ code: 'empty_retrieval', kind: 'info', why, fix: now
    ? readFix('Opens the page under its current slug; repeat the call with that slug.', { argv: ['gbrain', 'get', now], mcp: { tool: 'get_page', arguments: { slug: now } } })
    : readFix('Lists the slugs that match, to call again with the exact one.', { argv: ['gbrain', 'search', slug], mcp: { tool: 'resolve_slugs', arguments: { partial: slug } } }) });
}
