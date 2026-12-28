import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { checkError } from '../check-fix.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';

/**
 * #9906: `gbrain people promote` runs that stopped before their receipt settled (a crash, a pending managed write, a
 * refusal after the page step). Each one holds its candidate's claim until it is finished or released. Read-only; lists
 * receipt ids, candidate ids and digests only (no names).
 */
export async function peoplePromotionsPendingCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  try {
    const pending = await engine.listPendingPeoplePromotions(sourceIds);
    if (pending === null) return { name: 'people_promotions_pending', status: 'ok', details: { pending: 0 }, message: 'No people promote receipts.' };
    const rows = pending.map(({ id, source_id, candidate_id, digest, step, updated_at }) =>
      ({ id, source_id, candidate_id, digest, step, updated_at }));
    const details = { pending: rows.length, receipts: rows, docs: 'docs/guides/people-from-chats.md#unsettled-promotes' };
    if (!rows.length) return { name: 'people_promotions_pending', status: 'ok', details, message: 'Every people promote settled.' };
    const first = rows[0]!;
    return { name: 'people_promotions_pending', status: 'warn', details,
      message: `${rows.length} people promote(s) stopped before they finished (oldest: receipt ${first.id}, step ${first.step}), and each holds its candidate. `
        + `On the brain host, finish one with gbrain people promote ${first.candidate_id} --source ${first.source_id} --expect ${first.digest}, or release it with gbrain people undo ${first.id}.` };
  } catch (error) {
    rethrowCapabilityRefusal(error);
    return checkError('people_promotions_pending', 'inspect people promote receipts', error, { details: { pending: 'unknown' } });
  }
}
