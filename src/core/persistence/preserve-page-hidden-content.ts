import type { BrainEngine } from '../engine.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import type { ParseOpts } from '../markdown.ts';
import type { WriteRequest } from './model.ts';
import { storedWriterCannotRead } from './page-visibility.ts';
import { restoreSourceBlocks } from '../timeline-source-blocks.ts';

/** Restore content omitted by the stored writer's read view before admission, hashes, and projections judge the save. */
export async function preservePageHiddenContent(engine: BrainEngine, row: WriteRequest, snapshot: PageSnapshot | null,
  content: string, activePack: ParseOpts['activePack']): Promise<string> {
  if (!row.authority.remote || row.operation === 'remember' || row.operation.startsWith('takes_') || typeof content !== 'string') return content;
  if (!snapshot || snapshot.page.deleted_at || !['put_page', 'edit_page'].includes(row.operation)) return content;
  return restoreSourceBlocks(engine, row.source_id, row.slug, content, snapshot.page,
    at => storedWriterCannotRead(engine, row.authority, row.source_id, at, row.authority.ownerReads ?? !!row.authority.ownerWrite));
}
