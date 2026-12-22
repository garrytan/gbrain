/**
 * Dry-run preview helpers and attach/detach handlers for `gbrain sources`.
 *
 * Keeps `src/commands/sources.ts` within its module-size ceiling while ensuring
 * every classic-mode `sources` mutator previews cleanly without writing to the
 * database or filesystem when `--dry-run` or `--preview` is passed.
 */
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { BrainEngine } from '../core/engine.ts';
import {
  formatImpact,
  listArchivedSources,
  SOFT_DELETE_TTL_HOURS,
  type DestructiveImpact,
  type PurgeExpiredResult,
} from '../core/destructive-guard.ts';
import { opError } from '../core/ops/contract.ts';
import { firstPositionalArg, hasExplicitDryRunOrPreviewFlag } from './dry-run-args.ts';
import { ensureLocalGitExclude } from '../cli/local-git-exclude.ts';

/** A managed brain previews a restore; a classic one has no preview, so the flag is refused before the source comes back (#13431). */
export function refuseRestoreDryRun(args: string[]): void {
  if (!hasExplicitDryRunOrPreviewFlag(args)) return;
  throw opError('invalid_params', 'gbrain sources restore has no preview on this brain, so --dry-run was refused and nothing was restored.',
    'See what is archived with gbrain sources archived. To restore the source, leave out --dry-run.');
}

export async function previewArchiveSource(
  engine: BrainEngine,
  id: string,
  impact: DestructiveImpact,
  json: boolean,
): Promise<void> {
  const archived = await listArchivedSources(engine);
  const alreadyArchived = archived.some((entry) => entry.id === id);
  if (json) {
    console.log(JSON.stringify({
      dry_run: true,
      action: 'archive',
      source_id: id,
      already_archived: alreadyArchived,
      page_count: impact.pageCount,
      retention_hours: SOFT_DELETE_TTL_HOURS,
    }, null, 2));
    return;
  }
  if (alreadyArchived) {
    console.log(`Source "${id}" is already archived — nothing to do.`);
    console.log(`  'gbrain sources archived' shows its purge expiry; 'gbrain sources restore ${id}' un-archives it.`);
    console.log('(dry-run; no side effects)');
    return;
  }
  console.log(
    `Would archive source "${id}" (${impact.pageCount} pages; removed from search, retained for ${SOFT_DELETE_TTL_HOURS}h before purge).`,
  );
  console.log('(dry-run; no side effects)');
}

export function previewPurgeSource(
  id: string,
  impact: DestructiveImpact,
  json: boolean,
): void {
  if (json) {
    console.log(JSON.stringify({
      dry_run: true,
      action: 'purge',
      source_id: id,
      page_count: impact.pageCount,
      chunk_count: impact.chunkCount,
      embedding_count: impact.embeddingCount,
      file_count: impact.fileCount,
      fact_count: impact.factCount ?? 0,
      summary: impact.summary,
    }, null, 2));
    return;
  }
  console.log(formatImpact(impact));
  console.log('(dry-run; no side effects)');
}

export function previewPurgeExpiredSources(
  result: PurgeExpiredResult,
  json: boolean,
): void {
  if (json) {
    console.log(JSON.stringify({
      dry_run: true,
      action: 'purge',
      would_purge: result.purged,
      blocked: result.blocked,
    }, null, 2));
    return;
  }
  if (result.purged.length === 0 && result.blocked.length === 0) {
    console.log('No expired archives to purge. (dry-run; no side effects)');
    return;
  }
  if (result.purged.length > 0) {
    console.log(`Would purge ${result.purged.length} expired archive(s): ${result.purged.join(', ')}`);
  }
  for (const b of result.blocked) {
    console.log(`Blocked: ${b.id} — ${b.reason}`);
  }
  console.log('(dry-run; no side effects)');
}

export function runAttach(
  args: string[],
  validateSourceId: (id: string) => void,
): void {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const json = args.includes('--json');
  const id = firstPositionalArg(args);
  if (!id) {
    console.error('Usage: gbrain sources attach <id>');
    process.exit(2);
  }
  validateSourceId(id);
  const cwd = process.cwd();
  const dotfile = join(cwd, '.gbrain-source');
  if (dryRun) {
    if (json) {
      console.log(JSON.stringify({
        dry_run: true,
        action: 'attach',
        source_id: id,
        path: dotfile,
        exists: existsSync(dotfile),
      }, null, 2));
      return;
    }
    console.log(`Would attach ${cwd} to source "${id}" via .gbrain-source. (dry-run; no side effects)`);
    return;
  }
  writeFileSync(dotfile, id + '\n', 'utf8');
  ensureLocalGitExclude(cwd, [dotfile]);
  console.log(`Attached ${cwd} to source "${id}" via .gbrain-source.`);
  console.log(`Commands run from this directory (or any subdirectory) will default to this source.`);
}

export function runDetach(args: string[] = []): void {
  const dryRun = hasExplicitDryRunOrPreviewFlag(args);
  const json = args.includes('--json');
  const cwd = process.cwd();
  const dotfile = join(cwd, '.gbrain-source');
  if (!existsSync(dotfile)) {
    if (json) {
      console.log(JSON.stringify({ dry_run: dryRun, action: 'detach', path: dotfile, exists: false }, null, 2));
      return;
    }
    console.log(`No .gbrain-source file in ${cwd}.`);
    return;
  }
  if (dryRun) {
    if (json) {
      console.log(JSON.stringify({ dry_run: true, action: 'detach', path: dotfile, exists: true }, null, 2));
      return;
    }
    console.log(`Would detach ${cwd} (remove .gbrain-source). (dry-run; no side effects)`);
    return;
  }
  unlinkSync(dotfile);
  console.log(`Detached ${cwd} (removed .gbrain-source).`);
}
