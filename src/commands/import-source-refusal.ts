/**
 * The sources an ordinary `gbrain import` refuses before it reads a file: a guest source (GBRA-504: only its listed
 * writers save pages there, through put_page), a company-brain source outside its approved sync, and an incomplete
 * export directory. runImport throws ImportAbortError with the returned reason; the CLI prints nothing more, so the
 * reason and next step print here.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import { currentCompanyBrainSync, getCompanyBrainProfile } from '../core/company-brain/profile.ts';
import { EXPORT_MARKER } from '../core/export-stage.ts';
import { readGuestSource } from '../core/guests/sources.ts';
import { OperationError } from '../core/ops/contract.ts';
import { assertNotOwnedRoot } from '../core/owned-folder/paths.ts';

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
 * A `gbrain export` directory whose status file has no final COMPLETE line holds only part of its snapshot: an export
 * that failed during publication leaves the files it wrote (docs/storage-tiering.md#safe-export, "Do not import a
 * partial export"). The abort reason after printing why; null for any other directory or a single file. A status
 * file that exists but cannot be read throws: the import cannot tell whether the export is complete.
 */
export function incompleteExportRefusal(dir: string): string | null {
  const marker = join(dir, EXPORT_MARKER);
  if (!existsSync(marker)) return null;
  if (readFileSync(marker, 'utf8').split('\n').map(line => line.trim()).filter(Boolean).at(-1) === 'COMPLETE') return null;
  console.error(`${dir} is an incomplete gbrain export: its ${EXPORT_MARKER} has no final COMPLETE line, so it holds only part of the snapshot and nothing was imported.`);
  console.error('Fix: run gbrain export again into a fresh, empty directory and import that one. See docs/storage-tiering.md#safe-export.');
  return `incomplete gbrain export (${EXPORT_MARKER} has no COMPLETE line)`;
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
