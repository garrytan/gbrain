/**
 * What `delete_page` says about the pages GBrain made from the deleted page: they stay until it is deleted for good, how
 * many there are, and the command that removes the page and hides them. A remote caller is told only about pages it can
 * read, with nothing that hints at others; a trusted local caller gets every one.
 */
import { derivedRowsFrom } from '../facts/derivation-inputs.ts';
import { readReferencedPageDerivationInputs } from '../facts/derived-page-purge.ts';
import { remotePageAccess } from '../persistence/page-visibility.ts';
import { appliesRemoteReadPolicy } from '../search/private-visibility.ts';
import { shellQuote } from '../shell-quote.ts';
import { normalizeSlug } from '../utils.ts';
import type { OperationContext } from './contract.ts';
import { federatedSearchScope } from './context.ts';

const LISTED = 20;

/** The command that deletes this deletion for good, on the brain's own machine; it refuses once the page was restored or saved again. */
export const purgeCommand = (sourceId: string, slug: string, revision: unknown): string =>
  `gbrain delete ${shellQuote(slug)} --purge --source-id ${shellQuote(sourceId)}${typeof revision === 'string' ? ` --expected-revision ${shellQuote(revision)}` : ''}`;

export interface MadeFromPage { count: number; pages: string[]; more?: true }

/** The live pages made from the page (directly or through its facts, takes and events), as far as this caller may know them. */
export async function pagesMadeFrom(ctx: OperationContext, sourceId: string, slug: string): Promise<MadeFromPage> {
  const [page] = await ctx.engine.executeRaw<{ id: number }>('SELECT id FROM pages WHERE source_id = $1 AND slug = $2', [sourceId, slug]);
  if (!page) return { count: 0, pages: [] };
  const id = Number(page.id);
  const { inputs } = await readReferencedPageDerivationInputs(ctx.engine, sourceId, slug, id);
  const walk = await derivedRowsFrom(ctx.engine, [{ table: 'pages', id }, ...inputs], { excludeOwnOf: { sourceId, slugs: [slug], pageIds: [id] } });
  const ids = walk.rows.filter(row => row.table === 'pages' && row.id !== String(id)).map(row => Number(row.id)).filter(Number.isSafeInteger);
  if (!ids.length) return { count: 0, pages: [] };
  let made = await ctx.engine.executeRaw<{ source_id: string; slug: string }>('SELECT source_id, slug FROM pages WHERE id = ANY($1::int[]) AND deleted_at IS NULL ORDER BY source_id, slug', [ids]);
  let truncated = walk.truncated;
  if (appliesRemoteReadPolicy(ctx.remote)) {
    const scope = federatedSearchScope(ctx, undefined);
    const sources = scope.sourceIds ?? (scope.sourceId ? [scope.sourceId] : []);
    made = made.filter(row => sources.includes(row.source_id));
    const { readable } = await remotePageAccess(ctx.engine, made);
    made = made.filter(row => readable.has(`${row.source_id}\u0000${row.slug}`));
    truncated = false;
  }
  return { count: made.length, pages: made.slice(0, LISTED).map(row => row.source_id === sourceId ? row.slug : `${row.source_id}:${row.slug}`), ...(truncated ? { more: true as const } : {}) };
}

/**
 * Runs a delete and adds `made_from_it` to its answer. A soft delete is listed after it committed, so a page it closed is
 * not named to a caller who can't read it any more; a purge is listed before, since nothing finds those pages afterwards.
 * A lookup that fails leaves the count out and never the delete's own answer.
 */
export async function withMadeFromPage(ctx: OperationContext, sourceId: string, p: Record<string, unknown>, run: () => Promise<Record<string, unknown>>): Promise<Record<string, unknown>> {
  const slug = typeof p.slug === 'string' ? normalizeSlug(p.slug) : null;
  const made = () => slug ? pagesMadeFrom(ctx, sourceId, slug).catch(() => null) : Promise.resolve(null);
  const before = p.purge === true ? await made() : null;
  const result = await run();
  if (!slug || (result.status !== 'soft_deleted' && result.status !== 'purged')) return result;
  if (result.status === 'purged') return { ...result, made_from_it: { ...before, note: 'The pages gbrain made from it are hidden. Events copied to other pages and pages that name it as their source stay.' } };
  return { ...result, made_from_it: { ...await made(), note: 'Pages gbrain made from it stay until you delete it for good.', delete_for_good: purgeCommand(sourceId, slug, result.revision) } };
}
