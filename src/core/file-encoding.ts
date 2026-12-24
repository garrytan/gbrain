/**
 * #11623: the guard every writer that replaces a user's text file runs on the bytes it is about to replace. A file saved
 * as Windows-1252 or Latin-1 decodes with U+FFFD for each byte that is not UTF-8, and the page stores that text, so the
 * file and the page compare equal as strings while the page has lost the user's letters. Writing the page back would
 * destroy the only copy of them. Such a file is never rewritten: the owner saves it as UTF-8 and syncs the source.
 */
import { isUtf8 } from 'node:buffer';
import { closeSync, existsSync, openSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { OperationError, opError } from './ops/contract.ts';

export const FILE_NOT_UTF8 = 'file_not_utf8';

/** The file's text, or null when its bytes are not UTF-8. Reads once, so the bytes checked are the bytes decoded. */
export function readUtf8File(path: string): string | null {
  const bytes = readFileSync(path);
  return isUtf8(bytes) ? bytes.toString('utf-8') : null;
}

const PIECE_BYTES = 1024 * 1024;

/**
 * Whether the bytes of a page's file are not UTF-8, checked in pieces: the file of a page stored in segments can be too large
 * to hold at once. The file of an inline page is compared as text, so such a file matches the page and is checked before that
 * comparison; a page stored in segments compares strictly, so there the file never matches and this names the reason.
 */
export function bytesNotUtf8(bytes: { length: number; subarray(start: number, end: number): Uint8Array }): boolean {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  try {
    for (let at = 0; at < bytes.length; at += PIECE_BYTES) decoder.decode(bytes.subarray(at, Math.min(at + PIECE_BYTES, bytes.length)), { stream: true });
    decoder.decode();
    return false;
  } catch (error) {
    if (error instanceof TypeError) return true;
    throw error;
  }
}

/** Whether a file is at `path` and its bytes are not UTF-8. */
export function fileNotUtf8(path: string): boolean {
  if (!existsSync(path)) return false;
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const piece = Buffer.allocUnsafe(PIECE_BYTES);
  const fd = openSync(path, 'r');
  try {
    for (let n = readSync(fd, piece, 0, piece.length, null); n > 0; n = readSync(fd, piece, 0, piece.length, null)) decoder.decode(piece.subarray(0, n), { stream: true });
    decoder.decode();
    return false;
  } catch (error) {
    if (error instanceof TypeError) return true;
    throw error;
  } finally { closeSync(fd); }
}

/**
 * Whether the file at `path` still holds exactly `text` (null: there is still no file), the check a writer makes right before
 * it replaces the file. It compares bytes: a file saved in another encoding since `text` was read can decode to the same text.
 */
export function fileStillHolds(path: string, text: string | null): boolean {
  return existsSync(path) ? text !== null && readFileSync(path).equals(Buffer.from(text, 'utf-8')) : text === null;
}

/**
 * For a writer that changes several files one after the other: `changing` notes a file right before it is replaced with `after`
 * or removed (null), and `undo` puts the noted files back when a later one is refused. A file somebody saved since stays. The
 * caller checks the file after `changing`, so a save its copy already holds is refused, not replaced.
 */
export function fileUndo(): { changing(path: string, after: string | null): void; undo(): void } {
  const noted: Array<{ path: string; before: { bytes: Buffer; mode: number } | null; after: string | null }> = [];
  return {
    changing(path, after) { noted.push({ path, before: existsSync(path) ? { bytes: readFileSync(path), mode: statSync(path).mode } : null, after }); },
    undo() {
      for (const { path, before, after } of noted.splice(0).reverse()) {
        if (!fileStillHolds(path, after)) continue;
        if (before) writeFileSync(path, before.bytes, { mode: before.mode }); else rmSync(path, { force: true });
      }
    },
  };
}

/** The diagnostic of a page whose file was left alone; `disposition` says where the change went instead. */
export function fileNotUtf8Token(slug: string, sourceId: string, disposition: string): string {
  return `${slug} (${FILE_NOT_UTF8}: its file is not UTF-8 text, so it was not rewritten and ${disposition}. `
    + `Save the file as UTF-8, then run gbrain sync --source ${sourceId})`;
}

/** The archive days whose files, or whose one page `slug`, gbrain can replace or remove; a day with one that is not UTF-8 is marked an error and waits. */
export function rewritableDays<W extends { outcome: object; parts: ReadonlyArray<{ slug: string }>; staleSlugs: readonly string[] }>(root: string, sourceId: string, days: W[], only?: string): W[] {
  return days.filter(day => {
    const unreadable = (only ? [only] : [...day.parts.map(p => p.slug), ...day.staleSlugs]).find(slug => fileNotUtf8(join(root, `${slug}.md`)));
    if (unreadable) Object.assign(day.outcome, { status: 'error', code: FILE_NOT_UTF8, message: fileNotUtf8Token(unreadable, sourceId, 'this day waits') });
    return !unreadable;
  });
}

/** The refusal of a connector item whose page file is not UTF-8; the item is held and the rest of the run continues. */
export function connectorFileNotUtf8(slug: string, sourceId: string): OperationError {
  return new OperationError(FILE_NOT_UTF8, fileNotUtf8Token(slug, sourceId, 'the item is held'), `Save the file as UTF-8, then run gbrain sync --source ${sourceId}: every sync tries the held item again.`);
}

/** Location-free, so receipts keep it; writeFailureDiagnostic (persistence/verb-errors.ts) matches this exact text. */
export const FILE_NOT_UTF8_MESSAGE = "The page's file is not UTF-8 text, so it was not rewritten: save it as UTF-8, sync the source, then retry.";
export const FILE_NOT_UTF8_SUGGESTION = 'The file holds bytes that are not UTF-8 (often a Windows-1252 or Latin-1 save), which gbrain can only read as U+FFFD; writing the page back would lose them. '
  + 'Ask the user to save the file as UTF-8 on the brain host, run gbrain sync --source <source>, then submit the write with a new request_id. Neither copy was changed.';

/** The refusal of a coordinated write over a file that is not UTF-8. It is file/database drift: the file holds what the page lost. */
export function fileNotUtf8Refusal(slug: string, sourceId: string): OperationError {
  return opError('source_changed', FILE_NOT_UTF8_MESSAGE, FILE_NOT_UTF8_SUGGESTION.replace('<source>', sourceId), {
    detail: 'file_database_drift', reason: FILE_NOT_UTF8, docs: 'docs/guides/write-refusals.md#file_not_utf8',
    fix: { argv: ['gbrain', 'sync', '--source', sourceId], consent: [], actor: 'user', requires_exclusive: false,
      user_message: `The file of page ${slug} is not UTF-8 text. Save it as UTF-8 in your editor, then run this command and retry the write.`,
      why: `Imports the re-saved file of ${slug}; until then gbrain leaves its bytes alone.` } });
}
