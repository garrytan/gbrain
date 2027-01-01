import type { SyncResult } from './sync.ts';
import type { GitHoldItem } from '../core/persistence/sync-holds.ts';
import { fenceWhere } from '../core/fence-repair/refusal.ts';
import { sanitizePathForDisplay } from '../core/sync.ts';
import { sizeStateLines } from '../core/page-embedding-budget.ts';
import { DEFAULT_SYNC_MAX_DELETES, DEFAULT_SYNC_MAX_DELETE_RATIO, syncDeleteTripText } from '../core/sync-reconcile.ts';

const HOLD_LINES = 20;
const NAMES_SHOWN = 10;
const MOVED_LINE_PAGES = 5;

export function holdLine(item: GitHoldItem, verb: string): string {
  const where = item.fence ? '' : [item.line !== undefined ? `line ${item.line}` : '', item.key ? `key "${item.key}"` : ''].filter(Boolean).join(', ');
  const page = item.stale ? 'its page keeps its last good revision and is read-only for put_page until the file is repaired' : 'its page is missing until the file imports';
  // #6188 (D16): a fence hold names fence, section, rows, columns and its file line (never a cell), then the step its state calls for.
  const fence = item.fence ? ` in ${fenceWhere({ ...item.fence, line: item.line ?? item.fence.line })}${item.reason === 'prepare_time' ? ` (${item.fence.reason})` : ''}` : '';
  const then = item.fix.then?.argv ? `, then ${item.fix.then.argv.join(' ')}` : '';
  const next = item.fix.argv?.join(' ') ?? item.fix.why;
  const step = item.fence?.auto_retry ? `No action needed: the next maintenance run repairs it. Preview: ${next}`
    : item.fix.consent.includes('paid') ? `Ask the user first, then: ${next}` : item.fix.actor === 'host_admin' ? `On the owner host: ${next}` : `Next: ${next}`;
  return `  ${verb} ${item.path}: ${item.code}${item.reason ? ` (${item.reason})` : ''}${fence}${where ? ` at ${where}` : ''}; ${page}. ${step}${then} (${item.docs})`;
}

/** #7130: the one line for deletes a managed pass withheld; every sync output mode prints it (printHoldNotes). */
export function deletesWithheldLine(w: NonNullable<SyncResult['deletes_withheld']>): string {
  // #14041: old pages of moved files are joined, not deleted; the line names them.
  if (w.moved || w.trip === 'moved_files') {
    const names = `${w.samples.slice(0, MOVED_LINE_PAGES).join(', ')}${w.count > MOVED_LINE_PAGES ? ` and ${w.count - MOVED_LINE_PAGES} more` : ''}`;
    return `  Kept ${w.count} page(s) whose files are gone${w.trip === 'moved_files' ? ', because the files moved or Git can\'t show they were just deleted' : `; ${w.moved} of the files moved`}: ${names}. None of them was deleted, and a moved note may be in the brain twice. `
      + `To join each with its new page, preview: gbrain repair moved-pages --source ${w.source_id}. To delete one with its links and history: gbrain delete <slug>. To delete them all: `
      + `GBRAIN_ALLOW_MASS_RECONCILE=1 gbrain sync --source ${w.source_id} on the brain host. Details: gbrain sync status --source ${w.source_id}`;
  }
  const what = `${w.count} delete(s) of ${w.reconcilable} file-backed page(s) (${syncDeleteTripText(w.trip ?? 'mass_ratio',
    w.caps ?? { maxDeletes: DEFAULT_SYNC_MAX_DELETES, maxDeleteRatio: DEFAULT_SYNC_MAX_DELETE_RATIO })})`;
  return `  ${w.newly_withheld ? `Withheld ${what}` : `${what} are still withheld from an earlier sync`}; nothing was deleted. `
    + `If the checkout is the wrong one or incomplete, restore it and sync again; if the deletion is intended, run `
    + `GBRAIN_ALLOW_MASS_RECONCILE=1 gbrain sync --source ${w.source_id} on the brain host. Details: gbrain sync status --source ${w.source_id}`;
}

/**
 * #5988: new holds this run (capped) and the outstanding total with the
 * inspect and repair commands. Every sync output mode prints it, including
 * resumed, no-change and `sync --all` runs on otherwise green sources.
 */
export function printHoldNotes(result: SyncResult, write: (line: string) => void): void {
  if (result.would_hold_count) {
    for (const item of (result.would_hold ?? []).slice(0, HOLD_LINES)) write(holdLine(item, 'Would hold'));
    if (result.would_hold_count > HOLD_LINES) write(`  ... and ${result.would_hold_count - HOLD_LINES} more would be held (--json lists them).`);
  }
  for (const skipped of (result.screen_skipped ?? []).slice(0, HOLD_LINES)) write(`  Screen skipped ${skipped.path}: ${skipped.code} (not a content problem; the real sync reports it).`);
  // #7199: the source synced, and files held this run wait on a person; the hold fix's verify step names the source.
  const source = result.holds_fix?.verify?.argv?.[3];
  if (result.reason === 'held_needs_human' && source) write(`Synced; ${result.held_needs_human} file(s) held for a person (gbrain sync status --source ${source}).`);
  if (result.deletes_withheld) write(deletesWithheldLine(result.deletes_withheld));
  if (result.holds_released) write(`  Released ${result.holds_released} held file(s) that no longer need a decision.`);
  for (const item of (result.held ?? []).slice(0, HOLD_LINES)) write(holdLine(item, 'Held'));
  const shown = Math.min(result.held?.length ?? 0, HOLD_LINES);
  if ((result.held_count ?? 0) > shown) write(`  ... and ${(result.held_count ?? 0) - shown} more held this run (--json lists ${result.holds_truncated ? 'the first ones' : 'them all'}).`);
  const fix = result.holds_fix;
  if (fix) write(`  ${result.holds_escalated ? 'HOLDS ESCALATED: ' : ''}${fix.user_message ?? `${fix.why} ${fix.argv?.[1] === 'repair' ? 'Preview the repair' : 'Next'}: ${fix.argv!.join(' ')}`}`);
  if (result.converted_from_failed?.length) write(`  Converted ${result.converted_from_failed.length} failed request(s) of the blocked cursor in place: ${result.converted_from_failed.join(', ')}.`);
  const recovered = result.recovered_frontmatter?.fix;
  if (recovered) write(`  ${recovered.why} Preview: ${recovered.argv!.join(' ')}`);
  // #6188: lossless fence rewrites (committed), and in a dry run the ones a real run would make.
  if (result.fences_normalized) write(`  Normalized fences in ${result.fences_normalized.count} file(s) (${classList(result.fences_normalized.by_class)}). ${result.fences_normalized.fix.why}`);
  if (result.fence_issues) write(`  ${result.fence_issues.why} ${result.fence_issues.sample.slice(0, 5).map(item => item.path).join(', ')}`);
  for (const line of sizeStateLines(result.size_states)) write(line);
  for (const item of (result.would_normalize ?? []).slice(0, HOLD_LINES)) write(`  Would normalize ${item.path}: ${item.classes.join(', ')} (rewritten losslessly, and committed where sync writes the file back; preparation may pick other new row numbers).`);
  if ((result.would_normalize_count ?? 0) > HOLD_LINES) write(`  ... and ${result.would_normalize_count! - HOLD_LINES} more would be normalized (--json lists them).`);
}

const classList = (byClass: Record<string, number | undefined>) => Object.entries(byClass).map(([cls, n]) => `${cls} x${n}`).join(', ');

export function printManagedSyncDiagnostic(result: SyncResult, sink: NodeJS.WriteStream): boolean {
  const d = result.managedWrite;
  if (!d) return false;
  const write = (line: string) => sink.write(line + '\n');
  write(result.status === 'blocked_by_failures'
    ? `Sync BLOCKED at ${result.toCommit.slice(0, 8)}: ${result.failedFiles ?? 0} file(s) failed.`
    : 'Sync PARTIAL: an accepted write is not committed; last_commit is unchanged.');
  write(`  ${d.write_error} [${d.reason}]: ${d.message}`);
  write(`  Source: ${JSON.stringify(d.source_id)}; slug: ${JSON.stringify(d.slug)}; path: ${JSON.stringify(d.path)}`);
  write(`  Request: ${d.write_request.request_id} (${d.write_request.state})`);
  write(`  Fix: ${d.suggestion}`);
  if (d.docs) write(`  Docs: ${d.docs}`);
  if (d.ledger_recorded === false) write('  Local failure ledger unavailable; the durable receipt above remains authoritative.');
  return true;
}

/** Informational managed-sync lines: skipped slug collisions, refused files and the links derived after the checkpoint. */
export function printManagedSyncNotes(result: SyncResult, write: (line: string) => void): void {
  printHoldNotes(result, write);
  for (const collision of result.slugCollisions ?? []) {
    write(`  Slug collision: ${collision.skipped.join(', ')} and ${collision.kept} map to ${collision.slug}; kept ${collision.kept}. Rename one file to import both.`);
  }
  for (const refusal of result.fileRefusals ?? []) {
    write(`  Refused ${refusal.code}: ${refusal.message} ${refusal.suggestion} (${refusal.docs})`);
  }
  const named = (items: string[]) => items.slice(0, NAMES_SHOWN).map(sanitizePathForDisplay).join(', ') + (items.length > NAMES_SHOWN ? ` and ${items.length - NAMES_SHOWN} more` : '');
  if (result.malformedFiles?.length) write(`  ${result.malformedFiles.length} file(s) skipped: malformed filename (brackets/control chars; rename to import): ${named(result.malformedFiles)}`);
  if (result.malformedKept?.length) write(`  ${result.malformedKept.length} page(s) kept as last synced, because their file now has such a name: ${named(result.malformedKept)}. Rename the file, without square brackets, and sync again; delete the file to remove the page.`);
  if (result.storage_invalid_kept) write(`  ${result.storage_invalid_kept} page(s) whose file is gone were kept, not deleted: gbrain.yml's storage section is invalid or ambiguous about db_only (it does not load, declares db_only in a form that resolved no directory, or lists a deprecated supabase_only next to canonical keys), so sync cannot tell which are database-only. Run \`gbrain storage status\`, fix gbrain.yml, then sync again.`);
  if (result.working_tree_kept) write(`  ${result.working_tree_kept} page(s) whose file is in the working tree but not in Git were kept. Pages under a storage.db_only folder that gbrain.yml declares are database-only by declaration and need nothing; for any other (imported from the working tree, or import provenance unknown), delete the file, or commit it, to change that.`);
  const skips = result.legacySkips;
  if (skips?.contextualMode) write(`  ${skips.contextualMode} legacy file(s) skipped because they parse to the same page but have no contextual retrieval mode, which a skipped import cannot stamp; to stamp it: gbrain repair contextual-mode`);
  if (skips?.canonicalBytes) write(`  ${skips.canonicalBytes} legacy file(s) skipped because they parse to the same page but their bytes are not what gbrain reads back (for example, not valid UTF-8); re-save them as UTF-8 to publish them exactly.`);
  // #6803 (D4): the count is this sync's imports the tail left underived, never the source's whole stale backlog, unless the
  // sync went on with an unfinished one (#13855): then it names the source.
  const links = result.links;
  const underived = result.tail?.underived ?? 0;
  if (links && (links.created || links.removed || underived)) {
    write(`  Links: ${links.created} created, ${links.removed} removed across ${links.pages} page(s)` +
      (underived ? `; ${underived} page(s) ${result.tail?.whole_source ? 'of this source' : 'this sync imported'} still owe extraction — ${result.tail?.whole_source ? "the next sync goes on, or run" : 'run'} 'gbrain extract --stale'.` : '.'));
  }
}
