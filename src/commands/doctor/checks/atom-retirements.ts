/**
 * #7013 / #10922 `atom_retirements_restorable`: atoms a managed re-extraction retired (`retired_by: managed-reextract`)
 * with no live replacement that `gbrain repair atoms-restore` can bring back, using the exact same `atomRetirementsSql`
 * rule the repair and the purge hold share (both legacy and generation-ledger-recorded retirements, so doctor and
 * `atoms-restore` always report the same count and origin set). A `WAVE_CHECKS` entry: `ok` when none; `warn` with
 * the full count, origins, ledger-covered subset, oldest/newest retirement, earliest hold end, and read-only preview fix.
 */
import type { BrainEngine } from '../../../core/engine.ts';
import { StatementDeadlineError } from '../../../core/statement-deadline.ts';
import type { Check } from '../../doctor.ts';
import { agentFix } from '../check-fix.ts';
import { ATOM_RESTORE_HOLD_DAYS, atomRetirementsSql } from '../../../core/persistence/atom-retirement-hold.ts';

const DOCS = 'docs/guides/repair.md#atoms-restore';

export async function atomRetirementsRestorableCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  try {
    const sources = sourceIds ?? (await engine.executeRaw<{ id: string }>('SELECT id FROM sources WHERE archived IS NOT TRUE ORDER BY id')).map(row => row.id);
    const rows = await engine.executeRaw<{ source_id: string; count: number; ledger_covered: number; origins: number; oldest: string | null; newest: string | null; hold_until: string }>(`
      SELECT p.source_id, count(*)::int AS count,
             count(*) FILTER (WHERE c.ledger_generation IS NOT NULL)::int AS ledger_covered,
             count(DISTINCT c.origin_kind||':'||c.origin)::int AS origins, min(c.retired_at) AS oldest, max(c.retired_at) AS newest,
             to_char((min(p.deleted_at) + interval '${ATOM_RESTORE_HOLD_DAYS} days') AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') AS hold_until
        FROM (${atomRetirementsSql('p.source_id=ANY($1::text[])')}) c JOIN pages p ON p.id=c.id
       WHERE c.restorable GROUP BY p.source_id ORDER BY p.source_id`, [sources]);
    const bySource = rows.map(({ ledger_covered: _lc, ...row }) => ({ ...row, count: Number(row.count), origins: Number(row.origins) }));
    const count = bySource.reduce((sum, row) => sum + row.count, 0);
    const ledgerCovered = rows.reduce((sum, row) => sum + Number(row.ledger_covered), 0);
    const details = { count, origins: bySource.reduce((sum, row) => sum + row.origins, 0),
      oldest_retired_at: bySource.map(row => row.oldest).filter(Boolean).sort()[0] ?? null,
      newest_retired_at: bySource.map(row => row.newest).filter(Boolean).sort().at(-1) ?? null,
      hold_until: bySource.map(row => row.hold_until).sort()[0] ?? null,
      source_ids: bySource.map(row => row.source_id), by_source: bySource, ledger_covered: ledgerCovered, repair: 'atoms-restore', docs: DOCS };
    if (!count) {
      return { name: 'atom_retirements_restorable', status: 'ok', details,
        message: 'No atom retired by an empty re-extraction is waiting to be restored.' };
    }
    const first = bySource[0]!;
    const preview = ['gbrain', 'repair', 'atoms-restore', '--source', first.source_id, '--json'];
    const ledgerNote = ledgerCovered ? ` (including ${ledgerCovered} recorded in the generation ledger)` : '';
    return { name: 'atom_retirements_restorable', status: 'warn', details,
      message: `${count} atom(s) from ${details.origins} origin(s) were retired by managed re-extraction with no live replacement${ledgerNote}, between `
        + `${details.oldest_retired_at ?? 'an unrecorded time'} and ${details.newest_retired_at ?? 'an unrecorded time'} `
        + `(${bySource.map(row => `${row.source_id}: ${row.count} from ${row.origins} origin(s)`).join('; ')}). `
        + `The purge holds them for ${ATOM_RESTORE_HOLD_DAYS} days after deletion; the first hold ends ${details.hold_until}. `
        + `Preview the restore with ${preview.join(' ')} (read-only); apply the previewed set only after the user agrees.`,
      fix: agentFix(preview, 'Lists each restorable atom with its origin, source hash and retirement time and prints the apply command bound to that set; '
        + 'it writes nothing. Restoring is the user\'s call: show them the preview before running the apply.', 'atom_retirements_restorable', { docs: DOCS }) };
  } catch (error) {
    if (error instanceof StatementDeadlineError) throw error;
    return { name: 'atom_retirements_restorable', status: 'warn',
      message: `Restorable atom retirements could not be inspected: ${error instanceof Error ? error.message : String(error)}. Health is unknown.`,
      details: { count: 'unknown', exact: false, health: 'unknown' } };
  }
}
