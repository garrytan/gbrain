import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { ParseOpts } from '../markdown.ts';
import { parseMarkdown, serializePageToMarkdown } from '../markdown.ts';
import type { WriteRequest } from './model.ts';
import { preserveProtectedTakes } from './protected-takes.ts';
import { assertRetirementStampUnchanged } from './derived-retirement-hold.ts';
import { storedWriterCannotRead } from './page-visibility.ts';
import { restoreSourceBlocks } from '../timeline-source-blocks.ts';

/** Restore content omitted by the stored writer's read view before admission, hashes, and projections judge the save. */
export async function preservePageHiddenContent(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot | null,
  content: string, activePack: ParseOpts['activePack']): Promise<string> {
  if (!row.authority.remote || row.operation === 'remember' || row.operation.startsWith('takes_') || typeof content !== 'string') return content;
  const parsed = parseMarkdown(content, row.slug, { activePack });
  assertRetirementStampUnchanged(row.slug, parsed.frontmatter, snapshot?.page.frontmatter);
  const compiled_truth = preserveProtectedTakes(parsed.compiled_truth, snapshot?.page.compiled_truth ?? '');
  const timeline = preserveProtectedTakes(parsed.timeline ?? '', snapshot?.page.timeline ?? '');
  if (compiled_truth !== parsed.compiled_truth || timeline !== (parsed.timeline ?? '')) content = serializePageToMarkdown({
    ...(snapshot?.page ?? { id: 0, source_id: row.source_id, created_at: new Date(), updated_at: new Date() }), ...parsed, compiled_truth, timeline }, parsed.tags);
  if (!snapshot || snapshot.page.deleted_at || !['put_page', 'edit_page'].includes(row.operation)) return content;
  return restoreSourceBlocks(engine, row.source_id, row.slug, content, snapshot.page,
    at => storedWriterCannotRead(engine, row.authority, row.source_id, at, row.authority.ownerReads ?? !!row.authority.ownerWrite));
}
