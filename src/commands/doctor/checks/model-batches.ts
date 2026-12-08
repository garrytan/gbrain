/**
 * model_batches_stuck (#9820): the opt-in Anthropic batch route's ledger.
 * Warns on a send that never confirmed, a quarantined batch (its results did
 * not match its manifest), a batch never sent after a crash, a batch past its
 * expiry that no pickup collected, and stored answers left unapplied for
 * 3 days. Reads the database only; ok on a brain that never used the route.
 */
import type { Check } from '../../doctor.ts';
import { connectedEngine, type DoctorContext, type DoctorEntry } from '../context.ts';
import { ledgerPresent, stuckBatches } from '../../../core/ai/batch/ledger.ts';
import { checkError, doctorVerify } from '../check-fix.ts';

async function runModelBatchesStuckCheck(ctx: DoctorContext): Promise<Check[]> {
  const checks: Check[] = [];
  try {
    const engine = connectedEngine(ctx);
    if (!await ledgerPresent(engine)) {
      checks.push({ name: 'model_batches_stuck', status: 'ok', message: 'The batch ledger (migration v346) is not applied, so no batch can be stuck.' });
      return checks;
    }
    const { batches, unapplied } = await stuckBatches(engine);
    const items = batches.map(b => ({ id: b.id, provider_batch_id: b.provider_batch_id, source_id: b.source_id, state: b.state, held_usd: Math.max(b.reserved_usd - b.settled_usd, 0), expires_at: b.expires_at, last_error: b.last_error }));
    const details = { batches: items, unapplied };
    if (!items.length && !unapplied.length) {
      checks.push({ name: 'model_batches_stuck', status: 'ok', message: 'No batch needs attention and no stored batch answer is waiting more than 3 days.', details });
      return checks;
    }
    const parts = [
      ...items.slice(0, 5).map(b => `${b.id} (${b.source_id}, ${b.state === 'in_progress' || b.state === 'ended' ? 'expired, never collected' : b.state}${b.last_error ? `: ${b.last_error}` : ''}, $${b.held_usd.toFixed(4)} held)`),
      ...(items.length > 5 ? [`and ${items.length - 5} more batch(es)`] : []),
      ...unapplied.map(u => `${u.items} stored answer(s) on ${u.source_id} unapplied for over 3 days`),
    ];
    checks.push({ name: 'model_batches_stuck', status: 'warn', details,
      message: `Batch route needs attention: ${parts.join('; ')}. gbrain batch pickup collects ended batches, reconciles unconfirmed sends and applies stored answers; an unconfirmed send is released after 25 hours with no match; gbrain batch release <id> --yes frees a quarantined or unconfirmed batch now.`,
      fix: { argv: ['gbrain', 'batch', 'status', '--json'], consent: [], actor: 'agent', requires_exclusive: false,
        why: 'Read-only: lists every batch with its state, money held and next step; then run the step it names (gbrain batch pickup spends nothing new).',
        verify: doctorVerify('model_batches_stuck') } });
  } catch (error) {
    checks.push(checkError('model_batches_stuck', 'read the batch ledger', error, { details: { health: 'unknown' } }));
  }
  return checks;
}

export const modelBatchesStuckEntry: DoctorEntry = { name: 'model_batches_stuck', emits: ['model_batches_stuck'], run: runModelBatchesStuckCheck };
