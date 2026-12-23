/**
 * #11919: gbrain stores pages whose file names import and sync skip (`log.md`, `vendor/x.md`), because in a folder of the
 * user's own such a file is scaffolding or generated output. An export lists them in this file beside the folder rules, so
 * importing the export brings them back, while any other folder stays filtered.
 */
import { exportPathKey } from './export-stage.ts';
import { OWNED_FOLDER_ROOT } from './owned-folder/root.ts';
import { isMarkdownFilePath, isRetiredAtomPath, unsyncableReason } from './sync.ts';

export const EXPORT_SKIPPED_NAMES_FILE = '.gbrain/export-skipped-names.json';

/** Whether import and sync leave a markdown file out because of its name or folder, whatever it holds. */
export function isSkippedPageName(path: string): boolean {
  if (!isMarkdownFilePath(path) || path.split('/').includes(OWNED_FOLDER_ROOT)) return false;
  const reason = unsyncableReason(path);
  return reason === 'metafile' || reason === 'pruned-dir';
}

/** A skipped name worth telling the user about: not in a hidden folder, a raw-data folder or a retired-atoms folder, which gbrain documents as left out. */
export function isNamedSkip(path: string): boolean {
  return isSkippedPageName(path) && !path.split('/').some(part => part.startsWith('.') || part.endsWith('.raw')) && !isRetiredAtomPath(path);
}

export function serializeSkippedNames(paths: readonly string[]): string {
  return JSON.stringify({ about: 'Pages of this gbrain export whose file names gbrain import skips in any other folder. gbrain import reads this list to bring them back.', pages: paths }, null, 1) + '\n';
}

/** The listed page files, or null for a damaged list: it comes with the folder, so one path that is not a page file inside it spoils the list. */
export function parseSkippedNames(text: string): string[] | null {
  try {
    const pages = (JSON.parse(text) as { pages?: unknown } | null)?.pages;
    return Array.isArray(pages) && pages.every((path): path is string => typeof path === 'string' && isSkippedPageName(path) && !!exportPathKey(path)) ? [...new Set(pages)] : null;
  } catch { return null; }
}
