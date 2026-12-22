/**
 * #11919: the page files an import leaves out because of their names (`log.md`, `vendor/x.md`). In gbrain's own complete
 * export they are pages, so the import adds the ones the export lists. Every other one is named with the command that
 * brings it in, instead of a run that reports `0 pages skipped` over them.
 */
import { lstatSync, opendirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tryLoadConfig } from '../cli/safe-config.ts';
import { HOST_BRAIN_ID } from '../core/brain-registry.ts';
import { brainRoutingArgs } from '../core/brain-resolver.ts';
import { EXPORT_MARKER } from '../core/export-stage.ts';
import { EXPORT_SKIPPED_NAMES_FILE, isNamedSkip, parseSkippedNames } from '../core/export-skipped-names.ts';
import { shellQuote } from '../core/shell-quote.ts';
import { resolveSlugForPath, sanitizePathForDisplay, type SyncStrategy } from '../core/sync.ts';
import { createSymlinkAncestorGuard, relativeInside } from './import-reserved-paths.ts';
import { incompleteExportProblem } from './import-source-refusal.ts';
import { errnoCodeOf, isConfirmedMissingError } from './sync/uncheckable.ts';

/** Page files named one by one; a generated folder that holds more is named once. */
const NAMED_FILES = 20;
const NAMED_PER_FOLDER = 3;
/** Entries read below one skipped folder, so a large `node_modules` costs the import little. */
const FOLDER_ENTRIES = 5_000;

const brainArgs = (): string[] => { const args = brainRoutingArgs(); return args[1] === HOST_BRAIN_ID ? [] : args; };

/**
 * The command that saves a page file import and sync skip. `boundRoot` is a managed source's own folder: a file in it already
 * has its page's place, so a put is refused there (`canonical_path_occupied`) and the file is imported by itself.
 */
export function saveFileCommand(root: string, path: string, sourceId: string | undefined, boundRoot: string | null, slug = resolveSlugForPath(path)): string {
  const file = join(root, ...path.split('/'));
  const own = boundRoot !== null && relativeInside(boundRoot, file) !== null;
  return ['gbrain', ...(own ? ['import', file, ...(tryLoadConfig()?.embedding_disabled ? ['--no-embed'] : [])] : ['put', slug, '--file', file]),
    ...(sourceId && sourceId !== 'default' ? ['--source', sourceId] : []), ...brainArgs()].map(shellQuote).join(' ');
}

/** The same for an edited file of a managed brain, which refuses a put over a file that differs from its page: this previews it and prints the command that applies it. */
export function repairFileCommand(sourceId: string, slug: string): string {
  return ['gbrain', 'repair', 'file-drift', '--source', sourceId, '--slug', slug, '--prefer', 'file', ...brainArgs()].map(shellQuote).join(' ');
}

/** The page files gbrain's own complete export at `dir` lists; null for any other folder. A list that cannot be read is an error text. */
export function exportListedPages(dir: string): string[] | { error: string } | null {
  try { if (!lstatSync(join(dir, EXPORT_MARKER)).isFile() || incompleteExportProblem(dir)) return null; }
  catch (e) { if (isConfirmedMissingError(e)) return null; throw e; }
  const list = join(dir, EXPORT_SKIPPED_NAMES_FILE);
  try {
    if (!lstatSync(list).isFile()) return { error: 'not a regular file, so the pages it names were not imported' };
    const pages = parseSkippedNames(readFileSync(list, 'utf8'));
    return pages ?? { error: 'damaged or changed, so the pages it names were not imported; run gbrain export again into a fresh, empty directory' };
  } catch (e) {
    return isConfirmedMissingError(e) ? null : { error: `cannot be read (${errnoCodeOf(e)}), so the pages it names were not imported` };
  }
}

export interface SkippedNames {
  /** The walk's callback for an entry it leaves out: a file, or a folder it does not open. */
  onSkipped: (path: string, isDir: boolean) => void;
  /** The files to import: the walk's, and the pages gbrain's own export lists. */
  withExported(files: string[]): string[];
  /** Prints the page files that stay out, and returns them for `--json`. */
  report(sourceId: string | undefined, boundRoot: string | null): { skipped_names?: { files: number; at_least?: true; paths: string[] } };
}

export function collectSkippedNames(opts: { dir: string; strategy: SyncStrategy; sync: boolean; failures: Array<{ path: string; error: string }> }): SkippedNames {
  const none: SkippedNames = { onSkipped: () => {}, withExported: files => files, report: () => ({}) };
  if (opts.sync || opts.strategy === 'code') return none;
  const skipped = new Set<string>();
  const partial = new Set<string>();
  const added = new Set<string>();
  const below = (folder: string): void => {
    let left = FOLDER_ENTRIES;
    const queue = [folder];
    for (let at = queue.pop(); at !== undefined; at = queue.pop()) {
      let entries;
      // silent-read-ok: this only names files a walk leaves out on purpose; a folder that cannot be opened has none to name
      try { entries = opendirSync(join(opts.dir, at)); } catch { continue; }
      try {
        for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
          if (left-- <= 0) { partial.add(folder); return; }
          const path = `${at}/${entry.name}`;
          if (entry.isDirectory()) { if (!entry.name.startsWith('.')) queue.push(path); } else if (entry.isFile() && isNamedSkip(path)) skipped.add(path);
        }
      } finally { entries.closeSync(); }
    }
  };
  return {
    onSkipped: (path, isDir) => {
      if (isDir) { if (isNamedSkip(`${path}/x.md`)) below(path); } else if (isNamedSkip(path)) skipped.add(path);
    },
    withExported: files => {
      const listed = exportListedPages(opts.dir);
      if (listed && 'error' in listed) opts.failures.push({ path: EXPORT_SKIPPED_NAMES_FILE, error: listed.error });
      if (!Array.isArray(listed)) return files;
      const collected = new Set(files);
      const throughSymlink = createSymlinkAncestorGuard(opts.dir);
      for (const path of listed) {
        const file = join(opts.dir, ...path.split('/'));
        if (collected.has(file)) continue;
        let error = 'not a regular file inside this export; it was not imported';
        try { if (!throughSymlink(dirname(path)) && lstatSync(file).isFile()) { added.add(path); collected.add(file); continue; } }
        catch (e) { error = isConfirmedMissingError(e) ? 'missing from this export; it was not imported' : `cannot be read (${errnoCodeOf(e)}); it was not imported`; }
        opts.failures.push({ path, error });
      }
      return [...collected].sort();
    },
    report: (sourceId, boundRoot) => {
      const left = [...skipped].filter(path => !added.has(path)).sort();
      if (!left.length) return {};
      const folders = new Map<string, string[]>();
      for (const path of left) {
        const parts = path.split('/');
        const depth = parts.findIndex((_, i) => i < parts.length - 1 && isNamedSkip([...parts.slice(0, i + 1), 'x.md'].join('/')));
        const folder = depth < 0 ? path : `${parts.slice(0, depth + 1).join('/')}/`;
        folders.set(folder, [...folders.get(folder) ?? [], path]);
      }
      const lines = [...folders].flatMap(([folder, paths]) => paths.length <= NAMED_PER_FOLDER ? paths.map(path => saveFileCommand(opts.dir, path, sourceId, boundRoot))
        : [`${saveFileCommand(opts.dir, paths[0]!, sourceId, boundRoot)}   (one of ${partial.has(folder.slice(0, -1)) ? 'at least ' : ''}${paths.length} in ${sanitizePathForDisplay(folder)})`]);
      const count = `${partial.size ? 'at least ' : ''}${left.length}`;
      console.error(`  Not imported because of their names: ${count} page file(s). gbrain takes names like README.md, index.md or log.md for a folder's own files, and vendor, node_modules, dist, build and venv for generated folders. To save one as a page, run its command:`);
      for (const line of lines.slice(0, NAMED_FILES)) console.error(`    ${line}`);
      if (lines.length > NAMED_FILES) console.error(`    and ${lines.length - NAMED_FILES} more; gbrain import --json lists the files`);
      return { skipped_names: { files: left.length, ...(partial.size ? { at_least: true as const } : {}), paths: left.slice(0, 1_000) } };
    },
  };
}
