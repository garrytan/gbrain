import type { BrainEngine } from '../../../core/engine.ts';
import type { Check } from '../../doctor.ts';
import { checkError } from '../check-fix.ts';
import { rethrowCapabilityRefusal } from '../../../core/engine-capability-refusal.ts';
import { lacksRawSql } from '../../../core/engine-capabilities.ts';
import { capabilityMissing } from '../../../core/rust-engine/errors.ts';
import { capabilityUnknownCheck } from '../budget.ts';

/**
 * #9906: `gbrain people promote` runs that stopped before their receipt settled (a crash, a pending managed write, a
 * refusal after the page step). Each one holds its candidate's claim until it is finished or released. Read-only; lists
 * receipt ids, candidate ids and digests only (no names).
 */
export async function peoplePromotionsPendingCheck(engine: BrainEngine, sourceIds?: string[]): Promise<Check> {
  // Rust has no people-promotion receipt store. Unsupported inspection is unknown health,
  // not evidence that every receipt settled; do not issue SQL just to rediscover that limit.
  if (lacksRawSql(engine)) {
    const unknown = capabilityUnknownCheck('people_promotions_pending',
      capabilityMissing('raw_sql', 'people_promotions_pending (inspect people promote receipts)'));
    return {
      ...unknown,
      details: {
        ...unknown.details,
        pending: 'unknown',
        docs: 'docs/guides/people-from-chats.md#unsettled-promotes',
      },
    };
  }
  try {
    const [present] = await engine.executeRaw<{ t: boolean }>("SELECT to_regclass('people_promotion_receipts') IS NOT NULL AS t");
    if (!present?.t) return { name: 'people_promotions_pending', status: 'ok', details: { pending: 0 }, message: 'No people promote receipts.' };
    const rows = await engine.executeRaw<{ id: string; source_id: string; candidate_id: string; digest: string; step: string; updated_at: string }>(
      `SELECT id, source_id, candidate_id, digest, step, updated_at::text AS updated_at FROM people_promotion_receipts
        WHERE state = 'pending' AND ($1::text[] IS NULL OR source_id = ANY($1::text[])) ORDER BY updated_at LIMIT 50`, [sourceIds ?? null]);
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
