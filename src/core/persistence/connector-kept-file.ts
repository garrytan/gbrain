/**
 * #11623: a connector never rewrites a page file that is not UTF-8, and refuses the item instead. A deletion or private
 * content must not wait for that file: the page changes in the database and the file stays as it is. A strict source keeps
 * the refusal, because its pages are read back from Git.
 * `content`: the text to write, null for a deletion, undefined for a read that writes nothing.
 */
import { resolve } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { FILE_NOT_UTF8, fileNotUtf8, fileNotUtf8Token } from '../file-encoding.ts';
import { parseMarkdown } from '../markdown.ts';
import { OperationError } from '../ops/contract.ts';
import type { PageSnapshot } from '../page-state/types.ts';
import { isPrivacyPrivatePage } from '../search/private-visibility.ts';
import type { PreparedMutation } from './coordinator.ts';
import { sourceCanonicalGit } from './git-door.ts';

export async function orKeepUnreadableFile(engine: BrainEngine, row: { source_id: string; slug: string }, snapshot: PageSnapshot | null,
  content: string | null | undefined, sourcePath: string | null, root: string | null, file: Promise<PreparedMutation['file']>): Promise<PreparedMutation['file']> {
  return file.catch(async (error: unknown) => {
    const path = snapshot?.page.source_path ?? sourcePath;
    const encoding = error instanceof OperationError && error.code === 'source_changed' && (error.reason === FILE_NOT_UTF8 || error.detail === 'file_database_drift');
    if (!encoding || !root || !path || !fileNotUtf8(resolve(root, path)) || await sourceCanonicalGit(engine, row.source_id)
      || typeof content === 'string' && !isPrivacyPrivatePage(parseMarkdown(content, path))) throw error;
    if (content !== undefined) console.warn(`[connector] ${fileNotUtf8Token(row.slug, row.source_id, content === null ? 'the page is deleted in the database only' : 'the page is private in the database only')}`);
    return undefined;
  });
}
