import { normalizeSlug } from '../utils.ts';
import { OperationError, type OperationContext } from './contract.ts';
import { federatedSearchScope, readPolicyOpts } from './context.ts';
import { readFix } from './op-fix.ts';
import { isPrivatePageForCaller } from '../search/private-visibility.ts';
import { previewHiddenSources } from '../persistence/page-reply-policy.ts';
import { isPageHiddenByRederive } from '../eligibility/sql.ts';
import { pageTrustForRead } from './get-page-projection.ts';
import { rethrowCapabilityRefusal } from '../engine-capability-refusal.ts';

/**
 * Rethrows a page-mutation failure (put_page, edit_page, append_page, delete_page).
 * A revision_conflict / revision_changed whose expected_revision is the current
 * revision of the same slug in another source was almost certainly read there and
 * written back without its source_id, so the refusal names that source and its fix
 * re-reads the page there. Only a source and page the caller may read are named
 * (grant, page visibility, rederive eligibility, and trust floor, as get_page
 * applies them); otherwise the refusal is rethrown exactly as it was.
 */
export interface RevisionSourceHint {
  source_id: string;
  suggestion: string;
  fix: ReturnType<typeof readFix>;
}

export async function findMatchingRevisionSource(
  ctx: OperationContext,
  writeSource: string,
  rawSlug: string,
  expectedRevision: string,
): Promise<RevisionSourceHint | null> {
  const slug = normalizeSlug(rawSlug);
  const expected = expectedRevision.toLowerCase();
  try {
    // The live page at this slug in every other unarchived source, in byte order of source id.
    const all = (await ctx.engine.listAllSources()).map(s => s.id).filter(id => id !== writeSource);
    // A --as preview keeps the trusted local source scope for writes, so it names no source its member cannot read (another member's personal source).
    // A remote caller (a grant, or the unbound stdio pipe) is held to its own grant by federatedSearchScope below, as it was before the preview filter.
    const hidden = ctx.applyRemoteReadPolicy === true ? await previewHiddenSources(ctx.engine, all) : null;
    const others = hidden ? all.filter(id => !hidden.has(id)) : all;
    const excludePrivate = (await readPolicyOpts(ctx, {})).excludePrivate;
    const candidates = others.length === 0 ? [] : (await ctx.engine.readTextMentionPages(others, [slug], { excludePrivate }))
      .map(r => ({ source_id: r.source_id }))
      .sort((a, b) => Buffer.compare(Buffer.from(a.source_id), Buffer.from(b.source_id)));
    for (const { source_id: other } of candidates) {
      try { federatedSearchScope(ctx, other); } catch { continue; }
      const snapshot = await ctx.engine.readPageSnapshot(slug, { sourceId: other, excludePrivate });
      if (!snapshot || snapshot.revision !== expected || (excludePrivate && isPrivatePageForCaller(snapshot.page))) continue;
      if (await isPageHiddenByRederive(ctx.engine, snapshot.page)) continue;
      if (!(await pageTrustForRead(ctx, snapshot.page, undefined))) continue;
      return {
        source_id: other,
        suggestion: `Page ${slug} is at exactly this expected_revision in source ${other}, so it was probably read there; this write went to source ${writeSource}. `
          + `Re-read it with source_id ${other}; a write to that page must carry source_id ${other} and the revision get_page returns.`,
        fix: readFix(`Reads page ${slug} from source ${other}, where its revision matches the one this write sent.`,
          { argv: ['gbrain', 'get', '--source', other, '--', slug], mcp: { tool: 'get_page', arguments: { slug, source_id: other, include_content: true } } }),
      };
    }
  } catch (err) { // silent-read-ok: advisory revision-source hint leaves the primary refusal unchanged
    rethrowCapabilityRefusal(err);
  }
  return null;
}

export async function rethrowNamingRevisionSource(ctx: OperationContext, writeSource: string, p: Record<string, unknown>, error: unknown): Promise<never> {
  if (!(error instanceof OperationError) || (error.code !== 'revision_conflict' && error.code !== 'revision_changed') || typeof p.slug !== 'string' || typeof p.expected_revision !== 'string') throw error;
  const hint = await findMatchingRevisionSource(ctx, writeSource, p.slug, p.expected_revision);
  if (hint) {
    error.suggestion = hint.suggestion;
    error.fix = hint.fix;
  }
  throw error;
}
