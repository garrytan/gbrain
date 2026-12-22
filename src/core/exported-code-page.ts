/**
 * #12572: `gbrain export` writes a code page as Markdown: `<slug>.md` holding `type: code`, `file` and `language` over
 * the code. A Markdown import stores that page exactly as any other Markdown page (body, hash, facts, purges); this only
 * says that its derived index is a code page's: `page_kind`, code chunks and call edges.
 */
import { CODE_FILE_MAX_BYTES } from './page-size-policy.ts';
import { isCodeFilePath, slugifyCodePath } from './sync.ts';
import { bodyStorageOf } from './persistence/segmented-apply.ts';
import type { BrainEngine } from './engine.ts';
import type { ParsedPage } from './import-file.ts';
import type { Page } from './types.ts';

export interface ImportCodePageOptions {
  /** #12572: set by a file importer: an exported code page gets a code page's index. Without it a page keeps the kind it has. */
  restoreCodePages?: boolean;
}

/**
 * The code path `page` was synced from when it is an exported code page at its own slug, else null. A page with a
 * timeline is not code, and one over the code size limit is never parsed as code.
 */
export function exportedCodeFile(page: Pick<ParsedPage, 'type' | 'compiled_truth' | 'timeline' | 'frontmatter'>, slug: string): string | null {
  const { file, language } = page.frontmatter;
  if (page.type !== 'code' || page.timeline || typeof file !== 'string' || typeof language !== 'string') return null;
  if (!isCodeFilePath(file) || slugifyCodePath(file) !== slug) return null;
  return Buffer.byteLength(page.compiled_truth, 'utf-8') > CODE_FILE_MAX_BYTES ? null : file;
}

/**
 * Whether a write of `page` builds a code index: `codeFile` is the code path when it does. A file importer asks for it
 * (`restore`); any other write keeps the kind the stored page has. `becomesCode`: the stored page is not code yet, so
 * identical content is still a write.
 */
export async function codeIndexOf(engine: Pick<BrainEngine, 'readPageIndexingState'>, page: ParsedPage, slug: string, existing: Page | null, restore: boolean):
  Promise<{ codeFile: string | null; becomesCode: boolean }> {
  const file = existing && bodyStorageOf(existing) === 'segmented' ? null : exportedCodeFile(page, slug);
  const storedAsCode = file !== null && existing !== null && (await engine.readPageIndexingState(existing.id))?.page_kind === 'code';
  const codeFile = storedAsCode || restore ? file : null;
  return { codeFile, becomesCode: codeFile !== null && !storedAsCode };
}
