/**
 * #12572: `gbrain export` writes a code page as Markdown: `<slug>.md` holding `type: code`, `file` and `language` over
 * the code. A Markdown import stores that page exactly as any other Markdown page (body, hash, facts, purges); this only
 * says that its derived index is a code page's: `page_kind`, code chunks and call edges.
 */
import { CODE_FILE_MAX_BYTES } from './page-size-policy.ts';
import { isCodeFilePath, slugifyCodePath } from './sync.ts';
import { hasProtectedBody } from './search/safe-chunks.ts';
import { bodyStorageOf } from './persistence/segmented-apply.ts';
import type { BrainEngine } from './engine.ts';
import type { ParsedPage } from './import-file.ts';
import type { Page } from './types.ts';

export interface ImportCodePageOptions {
  /** #12572: set by a file importer: an exported code page gets a code page's index. Without it a page keeps the kind it has. */
  restoreCodePages?: boolean;
}

/**
 * The code path `page` was synced from when it is an exported code page at its own slug, else null. These stay
 * Markdown: a page with a timeline, one over the code size limit, and one with a managed facts or takes table (its held rows
 * are kept out of the index by the Markdown chunker). Everything read here is content whose change restamps the page's
 * trust anyway: a gate marker such as `embed_skip` must not decide it, or the marker alone would restamp the page.
 */
export function exportedCodeFile(page: Pick<ParsedPage, 'type' | 'compiled_truth' | 'timeline' | 'frontmatter'>, slug: string): string | null {
  const { file, language } = page.frontmatter;
  if (page.type !== 'code' || page.timeline || typeof file !== 'string' || typeof language !== 'string') return null;
  if (!isCodeFilePath(file) || slugifyCodePath(file) !== slug) return null;
  return hasProtectedBody(page.compiled_truth) || Buffer.byteLength(page.compiled_truth, 'utf-8') > CODE_FILE_MAX_BYTES ? null : file;
}

/**
 * The code path when a write of `page` builds a code index, else null. A file importer asks for it (`restore`); any other
 * write keeps the kind the stored page has. A page stored as Markdown becomes code only together with a new body: the
 * kind is trust-guarded content (trust/schema.ts), so changing it alone would restamp a page nobody edited.
 */
export async function codeIndexOf(engine: Pick<BrainEngine, 'readPageIndexingState'>, page: ParsedPage, slug: string, existing: Page | null, restore: boolean): Promise<string | null> {
  const file = existing && bodyStorageOf(existing) === 'segmented' ? null : exportedCodeFile(page, slug);
  if (file === null || existing === null) return restore ? file : null;
  if (restore && (existing.deleted_at || existing.compiled_truth !== page.compiled_truth)) return file;
  return (await engine.readPageIndexingState(existing.id))?.page_kind === 'code' ? file : null;
}
