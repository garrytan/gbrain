/**
 * CLI handler for gbrain repair backfill-attended (GST-5469 / GST-5452 Item 1).
 * Dry-run by default; mutates links only with --apply, in short keyset-cursor batches.
 */
import type { BrainEngine } from '../core/engine.ts';
import { clearHealthMemo } from '../core/health-memo.ts';
import { runBackfillAttended, type BackfillAttendedResult } from '../core/repair/backfill-attended.ts';

export interface RepairBackfillAttendedCommandOpts {
  apply: boolean;
  json: boolean;
  source?: string;
  batchSize?: number;
  limit?: number;
  afterPage?: number;
}

export function renderBackfillAttendedResult(result: BackfillAttendedResult): string {
  const modeLabel = result.mode === 'apply' ? 'apply' : 'dry-run';
  const lines = [
    `backfill-attended (${modeLabel}): scanned ${result.pages_scanned} origin page(s) in ${result.batches} batch(es) (batch_size=${result.batch_size})`,
    `  pages matched: ${result.pages_matched}, with missing edges: ${result.pages_with_missing_edges}${result.segmented_pages_scanned > 0 ? `, segmented: ${result.segmented_pages_scanned}` : ''}`,
    `  edges: ${result.edges_already_present} already present, ${result.edges_to_insert} missing${result.mode === 'apply' ? `, ${result.edges_inserted} inserted` : ' (pass --apply to insert)'}`,
    `  skipped: ${result.skipped_ambiguous} ambiguous, ${result.skipped_unmatched} unmatched`,
  ];
  if (result.pack_preserved_sources.length > 0) {
    lines.push(`  pack-preserved sources skipped: ${result.pack_preserved_sources.join(', ')}`);
  }
  if (result.sample_edges.length > 0) {
    lines.push(`  sample ${result.mode === 'apply' ? 'inserted' : 'planned'} edges:`);
    for (const edge of result.sample_edges.slice(0, 10)) {
      lines.push(`    ${edge.from_slug} -> ${edge.to_slug} [${edge.link_source}${edge.origin_field ? `:${edge.origin_field}` : ''}]`);
    }
  }
  if (result.ambiguous_samples.length > 0) {
    lines.push('  sample ambiguous entries (refused, never guessed):');
    for (const item of result.ambiguous_samples.slice(0, 10)) {
      lines.push(`    ${item.slug}: "${item.raw}" (${item.source})`);
    }
  }
  if (!result.complete && result.next_after !== null) {
    const sourcePart = result.source_ids.length === 1 ? ` --source ${result.source_ids[0]}` : '';
    const applyPart = result.mode === 'apply' ? ' --apply' : '';
    const limitPart = result.limit !== null ? ` --limit ${result.limit}` : '';
    lines.push(`  next window: gbrain repair backfill-attended${sourcePart} --batch-size ${result.batch_size}${limitPart} --after ${result.next_after}${applyPart}`);
  }
  return lines.join('\n');
}

export async function runRepairBackfillAttendedCommand(
  engine: BrainEngine,
  opts: RepairBackfillAttendedCommandOpts,
): Promise<BackfillAttendedResult> {
  const result = await runBackfillAttended(engine, {
    apply: opts.apply,
    sourceId: opts.source,
    batchSize: opts.batchSize,
    limit: opts.limit,
    after: opts.afterPage,
  });
  if (opts.apply && result.edges_inserted > 0) clearHealthMemo(engine);
  if (opts.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderBackfillAttendedResult(result));
  }
  return result;
}
