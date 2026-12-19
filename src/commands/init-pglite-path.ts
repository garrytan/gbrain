/**
 * `gbrain init --path <DIR>` names the folder gbrain keeps its PGLite database in. PGLite runs initdb in any
 * folder without a PG_VERSION, also one that already holds other files, so a notes folder passed as --path (the
 * flag `gbrain sources add --path` uses for notes) got a Postgres data directory written among the user's files.
 * Postgres's own initdb refuses a non-empty directory; init refuses one that holds anything but PGLite's own files.
 */
import { existsSync, readdirSync, statSync } from 'fs';
import { exitCodeForCode } from '../core/error-catalogue.ts';
import { initJsonError } from './init-json.ts';

/** What a PGLite data directory holds (an interrupted initdb leaves a subset), gbrain's markers, and OS litter. */
const PGLITE_DIR_ENTRY = /^(?:PG_VERSION|base|global|pg_[a-z_]+|postgresql(?:\.auto)?\.conf|postmaster\.(?:pid|opts)|\.gbrain-[a-z0-9-]+|\.DS_Store|Thumbs\.db|desktop\.ini|lost\+found)$/;

/** The entries of `dir` that are not PGLite's, when `dir` is a folder with no PG_VERSION; [] when it is not there or not a folder. */
export function foreignPgliteDirEntries(dir: string): string[] {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return [];
  const entries = readdirSync(dir);
  return entries.includes('PG_VERSION') ? [] : entries.filter(entry => !PGLITE_DIR_ENTRY.test(entry)).sort();
}

/** Refuse `--path` when it names a folder of other files; nothing has been written yet. */
export function refuseForeignPglitePath(path: string, jsonOutput: boolean): void {
  const foreign = foreignPgliteDirEntries(path);
  if (foreign.length === 0) return;
  const shown = foreign.slice(0, 5).join(', ') + (foreign.length > 5 ? `, and ${foreign.length - 5} more` : '');
  const message = `${path} already holds files that are not a gbrain database (${shown}). --path is the folder gbrain keeps its PGLite database in; init does not write a database among other files.`;
  const suggestion = 'Pass a new or empty folder as --path (or leave it out for ~/.gbrain/brain.pglite). To index the notes in that folder, run `gbrain sources add <id> --path <folder>` after init.';
  if (jsonOutput) process.exit(initJsonError({ status: 'error', reason: 'path_not_empty', path, entries: foreign.slice(0, 20) }, 'invalid_params', message, suggestion));
  console.error(message);
  console.error(suggestion);
  process.exit(exitCodeForCode('invalid_params'));
}
