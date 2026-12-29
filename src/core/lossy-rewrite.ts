/**
 * #11623: the check of every writer that puts back text it read from a user's file, such as an instructions file gbrain keeps
 * its own block in. Kept free of imports beyond node: the atomic writers use it, and they are bundled where the operation
 * contract is not. The writers of brain pages use file-encoding.ts, which says how to bring the page in line again.
 */
import { isUtf8 } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';

/** A managed write's refusal; it names no path, because a remote caller reads it too. */
export const FILE_NOT_UTF8_MESSAGE = "The page's file is not UTF-8 text (often a Windows-1252 or Latin-1 save), so it was left unchanged and nothing was saved. Save the file as UTF-8, sync the source, then send this again.";

/**
 * The refusal to replace the file at `path` with `next` when `next` carries U+FFFD and the file is not UTF-8: the text was decoded
 * from bytes gbrain could not read, and writing it would destroy them. Null for text that keeps none of those bytes.
 */
export function lossyRewriteRefusal(path: string, next: string | Uint8Array): Error | null {
  if (typeof next !== 'string' || !next.includes('\uFFFD') || !existsSync(path) || isUtf8(readFileSync(path))) return null;
  return Object.assign(new Error(`${path} is not UTF-8 text (often a Windows-1252 or Latin-1 save), so it was left unchanged: rewriting it would lose the letters gbrain cannot read. Save it as UTF-8, then run this again.`), { code: 'file_not_utf8' });
}

export function assertNotLossyRewrite(path: string, next: string | Uint8Array): void {
  const refusal = lossyRewriteRefusal(path, next);
  if (refusal) throw refusal;
}
