/**
 * #11623: the check of every writer that puts back text it read from a user's file, such as an instructions file gbrain keeps
 * its own block in. Kept free of imports beyond node: the atomic writers use it, and they are bundled where the operation
 * contract is not. The writers of brain pages use file-encoding.ts, which says how to bring the page in line again.
 */
import { isUtf8 } from 'node:buffer';
import { existsSync, readFileSync } from 'node:fs';

/**
 * Refuses to replace the file at `path` with `next` when `next` carries U+FFFD and the file is not UTF-8: the text was decoded
 * from bytes gbrain could not read, and writing it would destroy them. Text that keeps none of those bytes is written as before.
 */
export function assertNotLossyRewrite(path: string, next: string | Uint8Array): void {
  if (typeof next !== 'string' || !next.includes('\uFFFD') || !existsSync(path) || isUtf8(readFileSync(path))) return;
  throw Object.assign(new Error(`${path} is not UTF-8 text (often a Windows-1252 or Latin-1 save), so it was left unchanged: rewriting it would lose the letters gbrain cannot read. Save it as UTF-8, then run this again.`), { code: 'file_not_utf8' });
}

export const CRONTAB_NOT_UTF8 = 'your crontab holds characters that are not UTF-8, so it was left unchanged: rewriting it would lose them. Save it as UTF-8 (crontab -e), then run this again';

/** The same check for a crontab, which gbrain reads as command output and writes back whole. */
export function assertCrontabReadable(text: string): void {
  if (text.includes('\uFFFD')) throw Object.assign(new Error(CRONTAB_NOT_UTF8), { code: 'file_not_utf8' });
}
