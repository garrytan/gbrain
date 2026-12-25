/** Brings a kept copy back for the owner (gbrain pages kept restore): its rows as a deleted page, then the ordinary restore. */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { maintenanceTransaction } from './attribution.ts';
import type { PreparedMutation } from './coordinator.ts';
import { assertKeptName, listKeptPages, putKeptPageBack, stoppedAt } from './kept-pages.ts';
import type { WriteRequest } from './model.ts';
import { managedPersistenceEnabled } from './ownership.ts';
import { declarePersistenceProtocol } from './protocol.ts';

export const KEPT_RESTORE_INTENT = 'managed_maintenance_restore_kept_page';

/** The write owner's half on a managed brain: the copy's rows go in under the page's lock, with the request's receipt. */
export async function prepareKeptRestore(row: WriteRequest): Promise<PreparedMutation> {
  return { observedRevision: null, apply: async tx => {
    const back = await putKeptPageBack(tx, Number(row.intent!.kept_id), row.slug);
    return { status: 'soft_deleted', slug: row.slug, source_id: row.source_id, page_id: back.page_id };
  } };
}

export async function restoreKeptPage(ctx: OperationContext, id: number, as?: string): Promise<Record<string, unknown>> {
  const { engine } = ctx;
  const [kept] = await listKeptPages(engine, { id });
  if (ctx.remote !== false || !kept) throw opError('not_found', `There is no kept copy ${id}.`, 'List the copies with gbrain pages kept.');
  const slug = as ?? kept.slug, sourceId = kept.source_id;
  const half = await stoppedAt(engine, id), stopped = half === slug;
  if (half !== null && !stopped) throw opError('kept_name_in_use', `An earlier restore of this copy stopped halfway at ${half}, and its attachments are there.`,
    `Nothing was changed. Finish that one first: gbrain pages kept restore ${id}${half === kept.slug ? '' : ` --to ${half}`}. If a file is in its way, move the file. After the nightly cleanup has erased that page, 72 hours after it came back, any name works again.`);
  if (!stopped) await assertKeptName(engine, sourceId, slug);
  const { submitPageMutation, validateMutationSlug } = await import('./page-mutations.ts');
  await validateMutationSlug(ctx, 'restore_page', slug, sourceId);
  if (stopped) { /* the rows are back already: only opening the page is left */ } else if (await managedPersistenceEnabled(engine)) {
    const { maintenancePreflight, submitDatabaseMaintenanceIntent } = await import('./prepared-maintenance.ts');
    const authority = await maintenancePreflight(engine, sourceId);
    if (!authority) throw new Error('The brain stopped being managed while the copy was being restored, so nothing was changed. Run the command again.');
    await submitDatabaseMaintenanceIntent(engine, authority, slug, { kind: KEPT_RESTORE_INTENT, expected_revision: null, kept_id: id }, randomUUID());
  } else {
    await maintenanceTransaction(engine, async (tx: BrainEngine) => {
      await declarePersistenceProtocol(tx);
      await tx.lockPageKeys([{ sourceId, slug }]);
      await putKeptPageBack(tx, id, slug);
    });
  }
  const back = await engine.readPageSnapshot(slug, { sourceId, includeDeleted: true });
  const restored = await submitPageMutation({ ...ctx, sourceId }, { operation: 'restore_page', params: { slug, source_id: sourceId, expected_revision: back?.revision, request_id: randomUUID() } });
  return { ...restored, kept_id: id, ...(kept.closed ? { visibility: 'private' } : {}) };
}
