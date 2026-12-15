/**
 * #9906: the fact moves of `gbrain people promote` and `undo`, one transaction per batch. A promote moves exactly the
 * previewed rows onto the new or merged person page (entity_slug and a context note); an undo moves back exactly the rows
 * still as the promote left them. Nothing else changes: no row is dropped, no slot is given up and no other row is
 * redirected, so an undo restores the association readers saw before.
 *
 * Promote, under the rows' locks:
 * - a row already on the target with the promote's context counts as moved (a resumed run);
 * - any other row whose revision differs from the preview refuses the whole batch (`preview_changed`);
 * - the preflight refuses the whole batch when a moving row would take an ontology slot (dimension, value hash, source
 *   page, valid_from) another row of the target holds or another moving row takes, or when supersession links a moving
 *   row with a row that stays (`people_promote_refused`, reason `slot_conflict` or `supersession_crosses`).
 * Undo moves a row back only while it still has the target and the promote's context, and only when its old slot is free;
 * every other row is reported as skipped and left as it is.
 *
 * A managed brain runs the batch as one database-only `managed_maintenance_people_move` request that holds the target's
 * and every conversation page's key (preparePeopleMove); an unmanaged brain in one maintenance transaction.
 */
import type { BrainEngine } from '../engine.ts';
import type { GBrainConfig } from '../config.ts';
import type { PreparedMutation } from '../persistence/coordinator.ts';
import type { WriteRequest } from '../persistence/model.ts';
import { opError } from '../ops/contract.ts';
import { authorizeWrite } from '../persistence/authority.ts';
import { FACT_REVISION_SQL } from './candidates.ts';
import { PEOPLE_DOCS } from './access.ts';
import { verifyPromotePreconditions, type PromotePlan } from './plan.ts';

export const PEOPLE_MOVE_INTENT = 'managed_maintenance_people_move';
/** The request slug: a dot-led segment no page can hold; the target's and the conversation pages' keys are locked with it. */
export const PEOPLE_MOVE_ANCHOR = '.maintenance/people-move';

export interface MoveRow { id: number; page: string; revision: string; from_entity: string | null; from_context: string | null; to_context: string }
export interface MoveBatch { receipt_id: string; target: string; direction: 'promote' | 'undo'; moves: MoveRow[] }
export interface MoveResult { moved: number[]; skipped: Array<{ id: number; reason: 'changed_since' | 'slot_taken' | 'gone' }> }

interface Locked { id: number | string; entity_slug: string | null; context: string | null; revision: string; live: boolean }

const refused = (reason: string, message: string, suggestion: string) =>
  opError('people_promote_refused', message, suggestion, { reason, docs: `${PEOPLE_DOCS}#promote` });

/** Ids of the moving rows whose ontology slot under their new entity is held by a row that stays or by another moving row. */
async function slotConflicts(tx: BrainEngine, sourceId: string, rows: Array<{ id: number; entity: string | null }>): Promise<number[]> {
  if (!rows.length) return [];
  const found = await tx.executeRaw<{ id: number | string }>(`WITH m AS (
      SELECT f.id, x.e, f.source_markdown_slug AS s, f.dimension, f.value_hash, f.valid_from
        FROM facts f JOIN unnest($2::bigint[], $3::text[]) AS x(id, e) ON x.id = f.id
       WHERE f.source_id = $1 AND x.e IS NOT NULL AND f.dimension IS NOT NULL AND f.value_hash IS NOT NULL AND f.valid_from IS NOT NULL)
    SELECT m.id FROM m WHERE EXISTS (SELECT 1 FROM facts t WHERE t.source_id = $1 AND NOT (t.id = ANY($2::bigint[])) AND t.entity_slug = m.e
        AND t.source_markdown_slug = m.s AND t.dimension = m.dimension AND t.value_hash = m.value_hash AND t.valid_from = m.valid_from)
      OR EXISTS (SELECT 1 FROM m o WHERE o.id <> m.id AND o.e = m.e AND o.s = m.s AND o.dimension = m.dimension AND o.value_hash = m.value_hash
        AND o.valid_from = m.valid_from) ORDER BY m.id`, [sourceId, rows.map(r => r.id), rows.map(r => r.entity)]);
  return found.map(r => Number(r.id));
}

/** Applies one batch in the caller's transaction. */
export async function applyMoves(tx: BrainEngine, sourceId: string, batch: MoveBatch, fileCfg?: GBrainConfig | null): Promise<MoveResult> {
  const ids = batch.moves.map(m => m.id);
  const locked = new Map((await tx.executeRaw<Locked>(`SELECT f.id, f.entity_slug, f.context, ${FACT_REVISION_SQL} AS revision,
      (f.expired_at IS NULL AND (f.valid_until IS NULL OR f.valid_until > now())) AS live
    FROM facts f WHERE f.source_id = $1 AND f.id = ANY($2::bigint[]) ORDER BY f.id FOR UPDATE`, [sourceId, ids])).map(r => [Number(r.id), r]));
  const result: MoveResult = { moved: [], skipped: [] };
  const pending: MoveRow[] = [];
  if (batch.direction === 'promote') {
    for (const m of batch.moves) {
      const row = locked.get(m.id);
      if (row && row.entity_slug === batch.target && row.context === m.to_context) { result.moved.push(m.id); continue; }
      if (!row || !row.live || row.revision !== m.revision) {
        throw opError('preview_changed', `Fact row ${m.id} changed since the preview of this promote, so nothing was moved.`,
          'Preview again with gbrain people promote <candidate> --dry-run and pass the new --expect.', { docs: `${PEOPLE_DOCS}#promote` });
      }
      pending.push(m);
    }
    if (!pending.length) return result;
    const receipt = await tx.readPeoplePromotionReceipt({ id: batch.receipt_id, sourceId });
    const storedPlan = receipt && receipt.state === 'pending' && 'moves' in receipt.plan
      ? receipt.plan as Pick<PromotePlan, 'mode' | 'target' | 'target_private' | 'moves' | 'ineligible'>
      : null;
    if (!storedPlan || storedPlan.target !== batch.target || typeof storedPlan.target_private !== 'boolean') {
      throw opError('preview_changed', `Receipt ${batch.receipt_id} is no longer active or does not record its target visibility, so nothing was moved.`,
        'Preview again with gbrain people promote <candidate> --dry-run and pass the new --expect.', { docs: `${PEOPLE_DOCS}#promote` });
    }
    await verifyPromotePreconditions(tx, sourceId, storedPlan, {
      receiptId: batch.receipt_id,
      what: 'moving any row',
      beforePage: false,
      requireLiveTarget: true,
      fileCfg,
    });
    const moving = pending.map(m => m.id);
    const slots = await slotConflicts(tx, sourceId, moving.map(id => ({ id, entity: batch.target })));
    if (slots.length) throw refused('slot_conflict', `Fact row(s) ${slots.join(', ')} would take an observation slot another row of ${batch.target} holds, so nothing was moved.`,
      'Leave those rows out with --facts, or settle the duplicate observation on the page first.');
    const [crossing] = await tx.executeRaw<{ id: number | string }>(`SELECT f.id FROM facts f WHERE f.source_id = $1
        AND ((NOT (f.id = ANY($2::bigint[])) AND f.superseded_by = ANY($2::bigint[]))
          OR (f.id = ANY($2::bigint[]) AND f.superseded_by IS NOT NULL AND NOT (f.superseded_by = ANY($2::bigint[])))) LIMIT 1`, [sourceId, moving]);
    if (crossing) throw refused('supersession_crosses', `Fact row ${Number(crossing.id)} is linked by supersession to a row that would stay where it is, so nothing was moved.`,
      'Select every row of that supersession chain with --facts, or none of them.');
    await tx.executeRaw(`UPDATE facts f SET entity_slug = $3, context = x.ctx FROM unnest($2::bigint[], $4::text[]) AS x(id, ctx)
      WHERE f.source_id = $1 AND f.id = x.id`, [sourceId, moving, batch.target, pending.map(m => m.to_context)]);
    result.moved.push(...moving);
    result.moved.sort((a, b) => a - b);
    return result;
  }
  for (const m of batch.moves) {
    const row = locked.get(m.id);
    if (!row) { result.skipped.push({ id: m.id, reason: 'gone' }); continue; }
    if (row.entity_slug === m.from_entity && row.context === m.from_context) { result.moved.push(m.id); continue; }
    if (row.entity_slug !== batch.target || row.context !== m.to_context) { result.skipped.push({ id: m.id, reason: 'changed_since' }); continue; }
    pending.push(m);
  }
  const taken = new Set(await slotConflicts(tx, sourceId, pending.map(m => ({ id: m.id, entity: m.from_entity }))));
  const restoring = pending.filter(m => !taken.has(m.id));
  for (const m of pending) if (taken.has(m.id)) result.skipped.push({ id: m.id, reason: 'slot_taken' });
  if (restoring.length) {
    await tx.executeRaw(`UPDATE facts f SET entity_slug = x.e, context = x.ctx FROM unnest($2::bigint[], $3::text[], $4::text[]) AS x(id, e, ctx)
      WHERE f.source_id = $1 AND f.id = x.id`, [sourceId, restoring.map(m => m.id), restoring.map(m => m.from_entity), restoring.map(m => m.from_context)]);
    result.moved.push(...restoring.map(m => m.id));
  }
  result.moved.sort((a, b) => a - b);
  return result;
}

/** Whether a stored intent row is a move row. */
const isMoveRow = (r: unknown): r is MoveRow => {
  const m = r as MoveRow | null;
  return !!m && Number.isSafeInteger(m.id) && typeof m.page === 'string' && typeof m.revision === 'string' && typeof m.to_context === 'string'
    && (m.from_entity === null || typeof m.from_entity === 'string') && (m.from_context === null || typeof m.from_context === 'string');
};

/** Preparer for `managed_maintenance_people_move`: one batch, database-only, holding the target's and the conversation pages' keys. */
export async function preparePeopleMove(engine: BrainEngine, row: WriteRequest, config?: GBrainConfig | null): Promise<PreparedMutation> {
  const intent = row.intent as Partial<MoveBatch> | null;
  if (row.slug !== PEOPLE_MOVE_ANCHOR || typeof intent?.receipt_id !== 'string' || typeof intent.target !== 'string'
    || (intent.direction !== 'promote' && intent.direction !== 'undo') || !Array.isArray(intent.moves) || !intent.moves.length || !intent.moves.every(isMoveRow)) {
    throw opError('invalid_params', 'The people move intent does not name its target and rows.',
      `Request ${row.request_id} in source ${row.source_id} does not name the person page and the fact rows it moves, so nothing changed. Run gbrain people promote or undo again.`);
  }
  const batch: MoveBatch = { receipt_id: intent.receipt_id, target: intent.target, direction: intent.direction, moves: intent.moves };
  const pages = [...new Set([batch.target, ...batch.moves.map(m => m.page)])];
  const authorize = async (db: BrainEngine) => {
    await authorizeWrite(db, row.authority, 'submit_job', row.slug);
    for (const page of pages) await authorizeWrite(db, row.authority, 'submit_job', page);
  };
  await authorize(engine);
  return { observedRevision: null, noop: true, additionalPageKeys: pages.map(slug => ({ sourceId: row.source_id, slug })), validate: authorize,
    apply: async tx => ({ status: 'completed', target: batch.target, ...await applyMoves(tx, row.source_id, batch, config) }) };
}
