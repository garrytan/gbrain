/**
 * A comment line in the header (frontmatter) of a connector page's file. Files and pages are compared by the header's
 * values, so such a file reads as unedited, yet gbrain never writes a comment there: it is a person's text that only the
 * file holds. A connector write treats it as any other edit and leaves the file.
 */
import { parseDataFrontmatter } from '../data-frontmatter.ts';
import { OperationError, opError } from '../ops/contract.ts';
import { readFix } from '../ops/op-fix.ts';
import { stableJson } from '../persistence/digest.ts';

const HEADER = /^\uFEFF?\s*---[^\n]*(?:\n[^]*?)?\n---[\t ]*\r?(?=\n|$)/;

/** Whether taking a `#` and the rest of its line out of the header leaves every value as it is. */
export function hasHeaderComment(file: string): boolean {
  const header = HEADER.exec(file)?.[0];
  if (!header?.includes('#')) return false;
  const values = (text: string) => { try { return stableJson(parseDataFrontmatter(`${text}\n`).data); } catch { return null; } };
  const written = values(header);
  if (written === null) return false;
  return [...header.matchAll(/(?<=^|[\t ])#[^\n]*/gm)].some(hit => values(header.slice(0, hit.index) + header.slice(hit.index + hit[0].length)) === written);
}

/**
 * Refuses to replace a file with such a comment; `file_database_drift` concerns that page alone, on a managed brain too, so
 * the rest of the source goes on. A comment added after a managed write was submitted changes the file's hash, which the
 * publication checks.
 */
export function assertNoHeaderComment(file: string | null, sourceId: string, slug: string, managed: boolean): void {
  if (!file || !hasHeaderComment(file)) return;
  const settle = `Take the comment out of the header and keep it on a page of your own; the next sync that tries this page again then writes its new version.`;
  const message = `The file of ${slug} has a comment in its header that only the file holds, so it was not replaced.`;
  if (!managed) throw new OperationError('file_database_drift', message, settle);
  throw opError('file_database_drift', message, `${settle} Or reconcile the page, which keeps the whole file in a backup.`,
    { fix: readFix(`Previews how page ${slug}'s canonical file and database copy reconcile; a preview never changes canonical content.`,
      { argv: ['gbrain', 'sources', 'reconcile', sourceId, slug, '--brain', 'host', '--preview'] }) });
}
