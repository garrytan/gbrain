/**
 * A comment line in the header (frontmatter) of a connector page's file. Files and pages are compared by the header's
 * values, so such a file reads as unedited, yet gbrain never writes a comment there: it is a person's text that only the
 * file holds.
 */
import { parseDataFrontmatter } from '../data-frontmatter.ts';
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
