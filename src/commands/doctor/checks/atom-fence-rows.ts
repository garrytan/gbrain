/**
 * `atom_fence_rows`: atoms, timeline events, open loops, syntheses and drift reports that other readers get and that
 * carry a row they don't (repair/atom-fence-rows.ts holds the rule and the scan). A `WAVE_CHECKS` entry, host-only:
 * `ok` when none, counting the ones only a person can compare; `warn` with the count per source and the read-only
 * preview as fix, never a slug or row text. The apply hides the previewed ones from other readers and needs the user's
 * agreement on that set. Each statement is bounded by PLAN_STATEMENT_MS; an overrun reports the count as unknown.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import { findAtomFenceRows } from '../../../core/repair/atom-fence-rows.ts';
import { PLAN_STATEMENT_MS } from '../../../core/repair/visibility.ts';

const DOCS = 'docs/guides/repair.md#atom-fence-rows';

export async function atomFenceRowsCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  const name = 'atom_fence_rows';
  try {
    const sources = sourceIds ?? (await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE archived IS NOT TRUE ORDER BY id')).map(row => row.id);
    const bySource: Array<{ source_id: string; count: number }> = [];
    let originUnread = 0;
    let eventsUnmatched = 0;
    let notesAddedTo = 0;
    const deletedBySource: Array<{ source_id: string; count: number }> = [];
    for (const source of sources) {
      const scan = await findAtomFenceRows(engine, [source], { timeoutMs: PLAN_STATEMENT_MS });
      originUnread += scan.origin_unread;
      eventsUnmatched += scan.unmatched.length;
      notesAddedTo += scan.notes.length;
      if (scan.deleted.length) deletedBySource.push({ source_id: source, count: scan.deleted.length });
      if (scan.atoms.length) bySource.push({ source_id: source, count: scan.atoms.length });
    }
    const count = bySource.reduce((sum, row) => sum + row.count, 0);
    const deleted = deletedBySource.reduce((sum, row) => sum + row.count, 0);
    const details = { count, by_source: bySource, origin_unread: originUnread, ...(eventsUnmatched ? { events_unmatched: eventsUnmatched } : {}), ...(deleted ? { events_deleted: deleted } : {}), ...(notesAddedTo ? { notes_added_to: notesAddedTo } : {}), repair: 'atom-fence-rows', docs: DOCS };
    const uncertain = [
      ...(eventsUnmatched ? [`${eventsUnmatched} event(s), loop(s) or synthesis page(s) come from such rows or a page that holds them and repeat none word for word, but may in other words`] : []),
      ...(originUnread ? [`${originUnread} atom(s), event(s) or loop(s) come from pages stored in segments and were not compared`] : []),
    ].join('; ');
    const notes = notesAddedTo ? ` The dream cycle added text to ${notesAddedTo} note(s) from a conversation other readers don't get. gbrain repair atom-fence-rows --source <id> --json lists them and leaves them as they are; the user decides about each one.` : '';
    const open = uncertain ? ` Not certain: ${uncertain}. ${eventsUnmatched ? 'gbrain repair atom-fence-rows --source <id> --json lists the ones to read.' : 'Nothing lists those; read them yourself if their pages hold private rows.'}` : '';
    if (!count && !deleted) {
      return { name, status: 'ok', details, message: `Nothing gbrain wrote for other readers carries a fence row they don't get${uncertain ? ' word for word' : ''}.${open}${notes}` };
    }
    const preview = ['gbrain', 'repair', 'atom-fence-rows', '--source', (bySource[0] ?? deletedBySource[0])!.source_id, '--json'];
    const found = [
      ...(count ? [`${count} atom(s), timeline event(s), open loop(s) or synthesis page(s) carry a row that only the owner should get, so remote callers can read it `
        + `(${bySource.map(row => `${row.source_id}: ${row.count}`).join('; ')}). Preview them with ${preview.join(' ')} (read-only); `
        + 'hide the previewed set from other readers only after the user agrees.'] : []),
      ...(deleted ? [`${deleted} deleted timeline event(s) carry one too and stay readable with include_deleted until their purge, 30 days after deletion by default `
        + `(${deletedBySource.map(row => `${row.source_id}: ${row.count}`).join('; ')}); restore one to narrow it.`] : []),
    ].join(' ');
    return { name, status: 'warn', details,
      message: `${found}${open}${notes}`,
      fix: agentFix(preview, 'Lists each one with its source page and the fence row kinds and numbers it carries, and prints the apply command bound to that set; '
        + 'it writes nothing. Hiding them is the user\'s call: show them the preview before running the apply.', name, { docs: DOCS }) };
  } catch (error) {
    const timedOut = (error as { code?: string } | null)?.code === '57014';
    return { name, status: 'warn', details: { count: 'unknown' },
      message: timedOut ? `The scan did not finish within ${PLAN_STATEMENT_MS} ms; preview it with gbrain repair atom-fence-rows --source <id>. Health is unknown.`
        : `Atoms, timeline events, open loops and syntheses could not be checked for owner-only fence rows: ${error instanceof Error ? error.message : String(error)}. Health is unknown.` };
  }
}
