/**
 * The sources an ordinary `gbrain import` refuses before it reads a file: a guest source (GBRA-504: only its listed
 * writers save pages there, through put_page), a company-brain source outside its approved sync, and an incomplete
 * `gbrain export`. runImport throws ImportAbortError with the returned reason; the CLI prints nothing more, so the
 * reason and next step print here.
 */
import { existsSync, lstatSync, readdirSync, readFileSync, type Stats } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { currentCompanyBrainSync, getCompanyBrainProfile } from '../core/company-brain/profile.ts';
import { EXPORT_COMPLETE_STATUS, EXPORT_MARKER } from '../core/export-stage.ts';
import { readGuestSource } from '../core/guests/sources.ts';
import { OperationError, opError } from '../core/ops/contract.ts';
import { assertNotOwnedRoot } from '../core/owned-folder/paths.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { hasMalformedPathSegment } from '../core/sync.ts';
import { rethrowHostRemovableVolumeTcc } from './macos-removable-volume-host.ts';
import { errnoCodeOf, isConfirmedMissingError } from './sync/uncheckable.ts';

/** The abort reason for a source this import may not write, after printing why; null when it may. */
export async function importSourceRefusal(engine: BrainEngine, sourceId: string | undefined): Promise<string | null> {
  const id = sourceId ?? 'default';
  if (await readGuestSource(engine, id)) {
    console.error(`source_writer_restricted: source ${id} is a guest source; only its listed writers save pages there, through put_page. Import into another source.`);
    return 'source_writer_restricted: guest sources take no import';
  }
  if (!currentCompanyBrainSync(sourceId) && await getCompanyBrainProfile(engine, id)) {
    console.error('This source accepts only its approved committed company-brain manifest. Use sources resume or sync; ordinary import cannot write back to this read-only repository.');
    return 'company-brain sources require approved committed ingestion';
  }
  return null;
}

/** GST-3022: an import target inside a reserved `.gbrain-owned/` folder (its source writes it), after printing why; null otherwise. */
export function ownedFolderImportRefusal(dir: string): OperationError | null {
  try { assertNotOwnedRoot(dir, 'gbrain import refuses'); return null; } catch (e) {
    if (!(e instanceof OperationError)) throw e;
    console.error(`Error [${e.code}]: ${e.message}\nFix: ${e.suggestion}`);
    return e;
  }
}

/**
 * #12504: a directory whose `.gbrain-export-status` is not exactly a completed export's holds only part of its snapshot
 * (docs/storage-tiering.md#safe-export), so importing it would report success over the pages that were never written.
 * A status file that cannot be read, or looked for, refuses too: the import cannot tell what the directory holds.
 * Null, after printing nothing, for a completed export, a directory without the status file and a single file.
 */
export function incompleteExportRefusal(dir: string): OperationError | null {
  const problem = incompleteExportProblem(dir);
  if (!problem) return null;
  const refusal = problem.unreadable
    ? opError('invalid_params', `${EXPORT_MARKER} in ${dir} could not be read (${problem.unreadable}), so the import cannot tell whether that folder is an incomplete gbrain export. Nothing was imported.`,
      'Restore read access to the folder and that file, then run the same command again.')
    : opError('invalid_params', `${dir} is an incomplete gbrain export: its status file has no final COMPLETE line. It may hold only part of the snapshot, so nothing was imported.`,
      `Run gbrain export again into a fresh, empty directory and import that one. If this is your own folder of notes, and an export or restore into it stopped half way, remove its status file with ${removeMarkerCommand(problem.marker)} (your notes stay) and run the same command again. See docs/storage-tiering.md#safe-export.`);
  console.error(`Error [${refusal.code}]: ${refusal.message}\nFix: ${refusal.suggestion}`);
  return refusal;
}

/** The command that deletes the status file and nothing else. PowerShell also ends a quoted string at a curly single quote. */
export function removeMarkerCommand(marker: string, platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? `Remove-Item -Force -LiteralPath '${marker.replace(/['\u2018-\u201b]/g, '$&$&')}'` : `rm -f -- ${shellQuote(marker)}`;
}

/** Why `dir` is not known to be whole: its status file is not a completed export's, or could not be read (the errno). Null when it is whole. */
export function incompleteExportProblem(dir: string): { marker: string; unreadable?: string } | null {
  const marker = join(dir, EXPORT_MARKER);
  let stat: Stats | undefined;
  let unreadable: string | undefined;
  try { stat = lstatSync(marker); } catch (e) {
    if (isConfirmedMissingError(e) || listsNoMarker(dir)) return null;
    rethrowHostRemovableVolumeTcc(dir, e, 'import');
    unreadable = errnoCodeOf(e);
  }
  try {
    if (stat?.isFile() && readFileSync(marker, 'utf8').replaceAll('\r\n', '\n').trimEnd() === EXPORT_COMPLETE_STATUS) return null;
  } catch (e) { unreadable = errnoCodeOf(e); }
  return { marker, unreadable };
}

/**
 * #11919: `files` plus the pages a completed gbrain export holds under names the walk leaves out (`log.md`, `vendor/x.md`).
 * In a person's own folder such files are usually no notes; in an export every one is a page. An export that became a Git
 * checkout is the person's own folder again.
 */
export function withExportedPages(dir: string, files: string[]): string[] {
  if (!existsSync(join(dir, EXPORT_MARKER)) || incompleteExportProblem(dir) || existsSync(join(dir, '.git'))) return files;
  const pages: string[] = [];
  const walk = (folder: string): void => {
    let entries;
    // silent-read-ok: the import's own walk has already reported a folder it could not read
    try { entries = readdirSync(folder, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const path = join(folder, entry.name);
      if (entry.name.startsWith('.') || hasMalformedPathSegment(relative(dir, path).split(sep).join('/'))) continue;
      if (entry.isDirectory()) walk(path); else if (entry.isFile() && entry.name.endsWith('.md')) pages.push(path);
    }
  };
  walk(dir);
  return [...new Set([...files, ...pages])].sort();
}

/** True only when the directory was listed and holds no status file. */
function listsNoMarker(dir: string): boolean {
  // silent-read-ok: a directory that cannot be listed is not known to lack the file, so the import refuses it
  try { return !readdirSync(dir).includes(EXPORT_MARKER); } catch { return false; }
}

/** GST-7048: refuses importing from a non-canonical duplicate-origin clone unless `--allow-noncanonical-root` is set. */
export async function duplicateOriginImportRefusal(engine: BrainEngine, importRoot: string): Promise<OperationError | null> {
  const [{ detectNonCanonicalDuplicateCheckout, nonCanonicalCheckoutError }, { localWriterAllowedSourceIds }] = await Promise.all([
    import('../core/source-resolver.ts'), import('../core/persistence/unsourced-put-fork.ts')]);
  const duplicate = await detectNonCanonicalDuplicateCheckout(engine, importRoot, {
    allowedSourceIds: await localWriterAllowedSourceIds(engine),
    mode: 'explicit_checkout',
  });
  if (!duplicate) return null;
  const err = nonCanonicalCheckoutError('import', duplicate, '--allow-noncanonical-root', { suggestSourceFlag: false });
  console.error(`Error [${err.code}]: ${err.message}\nFix: ${err.suggestion}`);
  return err;
}
