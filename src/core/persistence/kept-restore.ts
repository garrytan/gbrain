/** Brings a kept copy back for the owner (gbrain pages kept restore): its rows as a deleted page, then the ordinary restore. */
import { randomUUID } from 'node:crypto';
import type { BrainEngine } from '../engine.ts';
import { opError, type OperationContext } from '../ops/contract.ts';
import { namingFileInTheWay } from '../ops/kept-copies-hint.ts';
import { maintenanceTransaction } from './attribution.ts';
import type { PreparedMutation } from './coordinator.ts';
import { assertKeptName, assertNotItems, listKeptPages, putKeptPageBack, stoppedAt } from './kept-pages.ts';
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

/** What of the copy isn't on the page that came back, by kind: only what is missing is named. */
export async function leftInCopy(engine: BrainEngine, id: number, sourceId: string, slug: string): Promise<Record<string, number>> {
  const end = (column: string) => `CASE WHEN r.data->>'${column}' = (SELECT p.data->>'id' FROM kept_page_rows p WHERE p.kept_id = r.kept_id AND p.tbl = 'pages') THEN $2 || '/' || $3 ELSE r.data->'named'->>'${column}' END`;
  const [row] = await engine.executeRaw<Record<string, number>>(`SELECT
      count(*) FILTER (WHERE r.tbl = 'facts' AND r.data->>'expired_at' IS NULL AND NOT EXISTS (SELECT 1 FROM facts f WHERE f.source_id = $2 AND f.fact = r.data->>'fact' AND f.expired_at IS NULL))::int AS facts,
      count(*) FILTER (WHERE r.tbl = 'links' AND NOT EXISTS (SELECT 1 FROM links l JOIN pages a ON a.id = l.from_page_id JOIN pages b ON b.id = l.to_page_id
        WHERE a.source_id || '/' || a.slug = ${end('from_page_id')} AND b.source_id || '/' || b.slug = ${end('to_page_id')} AND l.link_type = r.data->>'link_type'))::int AS links,
      count(*) FILTER (WHERE r.tbl = 'page_versions' AND r.data->>'body_storage' = 'segmented')::int AS older_versions,
      count(*) FILTER (WHERE r.tbl IN ('takes', 'timeline_entries') AND (r.data ? 'kept_hidden' OR r.data->>'event_page_id' IS NOT NULL AND NOT EXISTS (SELECT 1 FROM pages e WHERE e.id = (r.data->>'event_page_id')::int)))::int AS hidden_entries,
      count(*) FILTER (WHERE r.tbl = 'slug_aliases' AND NOT EXISTS (SELECT 1 FROM slug_aliases s WHERE s.source_id = $2 AND s.alias_slug = r.data->>'alias_slug')
        OR r.tbl = 'entity_identities' AND NOT EXISTS (SELECT 1 FROM entity_identities e JOIN pages p ON p.id = e.page_id WHERE p.source_id = $2 AND p.slug = $3))::int AS other_names
    FROM kept_page_rows r WHERE r.kept_id = $1`, [id, sourceId, slug]);
  return Object.fromEntries(Object.entries(row ?? {}).map(([kind, n]) => [kind, Number(n)] as const).filter(([, n]) => n > 0));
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
  await assertNotItems(engine, id, kept, slug, stopped);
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
  const restored = await submitPageMutation({ ...ctx, sourceId }, { operation: 'restore_page', params: { slug, source_id: sourceId, expected_revision: back?.revision, request_id: randomUUID() } })
    .catch(async error => { throw await namingFileInTheWay({ ...ctx, sourceId }, sourceId, slug, error, `gbrain pages kept restore ${id}${slug === kept.slug ? '' : ` --to ${slug}`}`); });
  const left = await leftInCopy(engine, id, sourceId, slug);
  return { ...restored, kept_id: id, ...(Object.keys(left).length ? { left_in_copy: left } : {}), ...(kept.closed ? { visibility: 'private' } : {}) };
}
