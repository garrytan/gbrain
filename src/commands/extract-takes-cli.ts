/**
 * `gbrain extract takes`: the takes reconciler docs/architecture/system-of-record.md names. It reconciles the takes
 * index with each page's `## Takes` fence (src/core/cycle/extract-takes.ts): `--source db` (the default) reads the
 * stored pages, `--source fs` the Markdown files of a checkout. A brain without managed persistence needs it after
 * `gbrain import` or `gbrain sync`, which leave fenced takes to it; on a managed brain the db path publishes one
 * request per page that needs a change, and the file walk, which writes the index directly, is refused.
 */
import { existsSync } from 'fs';
import type { BrainEngine } from '../core/engine.ts';
import { setCliExitVerdict } from '../core/cli-force-exit.ts';
import { extractTakesFromDb, extractTakesFromFs, type ExtractTakesResult } from '../core/cycle/extract-takes.ts';
import { managedPersistenceEnabled } from '../core/persistence/ownership.ts';

/** Flags of the links/timeline passes that select or rewrite something this reconciler does not. */
const NOT_FOR_TAKES = ['--type', '--since', '--include-frontmatter', '--infer-dates', '--by-mention', '--ner', '--from-meetings',
  '--rebuild', '--workers', '--concurrency', '--stale', '--prune-orphans'];

export async function runExtractTakes(engine: BrainEngine, args: string[]): Promise<void> {
  const value = (flag: string) => { const i = args.indexOf(flag); return i >= 0 && i + 1 < args.length ? args[i + 1] : undefined; };
  const dir = value('--dir');
  const source = value('--source') ?? (dir !== undefined ? 'fs' : 'db');
  const sourceIdFilter = value('--source-id');
  const dryRun = args.includes('--dry-run');
  const jsonMode = args.includes('--json');
  const refused = NOT_FOR_TAKES.filter(flag => args.includes(flag));
  if (refused.length) {
    console.error(`gbrain extract takes does not take ${refused.join(', ')}.` +
      (refused.includes('--rebuild') ? ' To replace one page\'s rows with its fence: gbrain takes rebuild <slug>.' : ''));
    process.exit(2);
  }
  if (source !== 'fs' && source !== 'db') {
    console.error(`Invalid --source: ${source}. Must be 'fs' or 'db'.`);
    process.exit(1);
  }
  let result: ExtractTakesResult;
  if (source === 'db') {
    result = await extractTakesFromDb(engine, { dryRun, ...(sourceIdFilter ? { sourceId: sourceIdFilter } : {}) });
  } else {
    if (await managedPersistenceEnabled(engine)) {
      console.error('This brain has managed persistence: its takes follow the canonical files it publishes. ' +
        `Re-run as: gbrain extract takes --source db${sourceIdFilter ? ` --source-id ${sourceIdFilter}` : ''}${dryRun ? ' --dry-run' : ''}`);
      process.exit(2);
    }
    const { getDefaultSourcePath, resolveSourceId } = await import('../core/source-resolver.ts');
    const repoPath = dir ?? await getDefaultSourcePath(engine);
    if (!repoPath) {
      console.error('No brain directory configured. Pass --dir <path>, or use --source db to read the stored pages.');
      process.exit(1);
    }
    if (!existsSync(repoPath)) {
      console.error(`Directory not found: ${repoPath}`);
      process.exit(1);
    }
    result = await extractTakesFromFs(engine, { repoPath, dryRun, sourceId: await resolveSourceId(engine, sourceIdFilter, repoPath) });
  }
  if (jsonMode) {
    console.log(JSON.stringify({ source, dry_run: dryRun, pages_scanned: result.pagesScanned, pages_with_takes: result.pagesWithTakes,
      takes_upserted: result.takesUpserted, ...(result.writeGate ? { write_gate: result.writeGate } : {}), warnings: result.warnings,
      failed_files: result.failedFiles }, null, 2));
  } else {
    for (const warning of result.warnings) console.error(`  ${warning}`);
    console.log(`Takes: ${result.takesUpserted} row(s) ${dryRun ? 'would be written' : 'written'} from ${result.pagesWithTakes} page(s) with a takes fence (${result.pagesScanned} scanned).`);
  }
  if (result.failedFiles.length) setCliExitVerdict(1);
}
