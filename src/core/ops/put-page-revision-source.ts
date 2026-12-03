import { normalizeSlug } from '../utils.ts';
import { OperationError, type OperationContext } from './contract.ts';
import { federatedSearchScope } from './context.ts';
import { readFix } from './op-fix.ts';
import { isPrivatePageForCaller, resolveExcludePrivatePages } from '../search/private-visibility.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { pageTrustForRead } from './get-page-projection.ts';

/**
 * Rethrows a page-mutation failure (put_page, edit_page, append_page, delete_page).
 * A revision_conflict / revision_changed whose expected_revision is the current
 * revision of the same slug in another source was almost certainly read there and
 * written back without its source_id, so the refusal names that source and its fix
 * re-reads the page there. Only a source and page the caller may read are named
 * (grant, page visibility, rederive eligibility, and trust floor, as get_page
 * applies them); otherwise the refusal is rethrown exactly as it was.
 */
export async function rethrowNamingRevisionSource(ctx: OperationContext, writeSource: string, p: Record<string, unknown>, error: unknown): Promise<never> {
  if (!(error instanceof OperationError) || (error.code !== 'revision_conflict' && error.code !== 'revision_changed') || typeof p.slug !== 'string' || typeof p.expected_revision !== 'string') throw error;
  const slug = normalizeSlug(p.slug);
  const expected = p.expected_revision.toLowerCase();
  try {
    const candidates = await ctx.engine.executeRaw<{ source_id: string }>(
      `SELECT p.source_id FROM pages p JOIN sources s ON s.id = p.source_id
        WHERE p.slug = $1 AND p.source_id <> $2 AND p.deleted_at IS NULL AND s.archived IS NOT TRUE ORDER BY p.source_id`, [slug, writeSource]);
    const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
    for (const { source_id: other } of candidates) {
      try { federatedSearchScope(ctx, other); } catch { continue; }
      const snapshot = await ctx.engine.readPageSnapshot(slug, { sourceId: other, excludePrivate });
      if (!snapshot || snapshot.revision !== expected || (excludePrivate && isPrivatePageForCaller(snapshot.page))) continue;
      if (await isPageHiddenByRederive(ctx.engine, snapshot.page)) continue;
      if (!(await pageTrustForRead(ctx, snapshot.page, undefined))) continue;
      error.suggestion = `Page ${slug} is at exactly this expected_revision in source ${other}, so it was probably read there; this write went to source ${writeSource}. `
        + `Re-read it with source_id ${other}; a write to that page must carry source_id ${other} and the revision get_page returns.`;
      error.fix = readFix(`Reads page ${slug} from source ${other}, where its revision matches the one this write sent.`,
        { argv: ['gbrain', 'get', '--source', other, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: other, include_content: true } } });
      break;
    }
  } catch {
    // The hint is advisory: a failed lookup leaves the refusal unchanged.
  }
  throw error;
}
