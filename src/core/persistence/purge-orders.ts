/**
 * Which deleted pages a purge someone ordered is about to take. A nightly cleanup already under way can reach such a page
 * first; it then keeps no copy (kept-pages.ts), and what was made from the page is cleaned as the order would.
 */
import type { BrainEngine } from '../engine.ts';

type Sql = Pick<BrainEngine, 'executeRaw'>;
type Expired = { id: number; source_id: string; slug: string; deleted_at: Date; deleted_us: string };

const ORDER_OP = 'page-purge-order';
/** An order counts this long, also for a purge that is accepted and still pending. A page restored and deleted again takes at least 72 hours to reach the nightly cleanup. */
const ORDER_AGE = "interval '12 hours'";

/**
 * Records the order for the deleted page it names, or for the ones past `olderThanHours` it covers, and returns their ids.
 * The row locks make it wait for a cleanup that has already begun to erase one.
 */
export async function recordPurgeOrder(engine: BrainEngine, which: { sourceId: string; slug: string } | { olderThanHours: number; covers: (page: Expired) => boolean }): Promise<number[]> {
  const [where, params] = 'slug' in which ? ['deleted_at IS NOT NULL AND source_id = $1 AND slug = $2', [which.sourceId, which.slug]]
    : ["deleted_at < now() - ($1 || ' hours')::interval", [String(Math.floor(which.olderThanHours))]];
  return engine.transaction(async tx => {
    const pages = await tx.executeRaw<Expired>(`SELECT id, source_id, slug, deleted_at, floor(extract(epoch FROM deleted_at)*1000000)::bigint::text AS deleted_us FROM pages WHERE ${where} ORDER BY source_id, slug FOR UPDATE`, params);
    const ids = pages.filter('slug' in which ? () => true : which.covers).map(page => Number(page.id));
    await tx.executeRaw(`DELETE FROM op_checkpoints WHERE op = $1 AND updated_at < now() - ${ORDER_AGE}`, [ORDER_OP]);
    if (ids.length) await tx.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) SELECT $1, id::text, '[]'::jsonb FROM unnest($2::int[]) AS id
      ON CONFLICT (op, fingerprint) DO UPDATE SET updated_at = now()`, [ORDER_OP, ids]);
    return ids;
  });
}

/** Takes the order back when nothing was purged, such as when the bulk-purge breaker refused it. */
export async function clearPurgeOrder(engine: Sql, ids: readonly number[]): Promise<void> {
  if (ids.length) await engine.executeRaw('DELETE FROM op_checkpoints WHERE op = $1 AND fingerprint = ANY($2::text[])', [ORDER_OP, ids.map(String)]);
}

/** The pages among `ids` that an order covers. Call it in the transaction that erases them. */
export async function orderedPages(tx: Sql, ids: readonly number[]): Promise<Set<number>> {
  await tx.executeRaw('SELECT 1 FROM pages WHERE id = ANY($1::int[]) FOR UPDATE', [[...ids]]);
  return new Set((await tx.executeRaw<{ id: string }>(`SELECT fingerprint AS id FROM op_checkpoints WHERE op = $1 AND fingerprint = ANY($2::text[]) AND updated_at > now() - ${ORDER_AGE}`,
    [ORDER_OP, ids.map(String)])).map(row => Number(row.id)));
}
