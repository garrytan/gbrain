/**
 * The page trust reads and the trust restore of a fence append (trust/fence-append.ts withPageTierKept): SQL once for
 * both engines. The statements are the ones the caller sent through `executeRaw` before they became members, byte for
 * byte (test/fence-append-trust-sql-pin.test.ts). They run on the engine they are called on, so inside a transaction
 * they run in it, as the caller's `tx.executeRaw` did.
 */
import type { BrainEngine } from '../engine.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** A live page by source and slug, or a page by id whether deleted or not. */
export type FenceAppendPageTarget = { sourceId: string; slug: string } | { id: number };

/** A page's id, stored trust tier and write origin (the stored JSON, or null). */
export interface FenceAppendPageTrust { id: number; trust_tier: string; write_origin: unknown }

export const LIVE_PAGE_TRUST_BY_KEY_SQL = 'SELECT id, trust_tier, write_origin FROM pages WHERE source_id=$1 AND slug=$2 AND deleted_at IS NULL';
export const PAGE_TRUST_BY_ID_SQL = 'SELECT id, trust_tier, write_origin FROM pages WHERE id=$1';
export const RESTORE_PAGE_TRUST_SQL = 'UPDATE pages SET trust_tier=$2, write_origin=$3::text::jsonb WHERE id=$1';

/** The trust of the live page at (source, slug), or of the page with that id (deleted or not); null when there is none. */
export async function readPageTrustForFenceAppend(tx: Raw, target: FenceAppendPageTarget): Promise<FenceAppendPageTrust | null> {
  const [row] = 'id' in target
    ? await tx.executeRaw<FenceAppendPageTrust>(PAGE_TRUST_BY_ID_SQL, [target.id])
    : await tx.executeRaw<FenceAppendPageTrust>(LIVE_PAGE_TRUST_BY_KEY_SQL, [target.sourceId, target.slug]);
  return row ? { id: Number(row.id), trust_tier: row.trust_tier, write_origin: row.write_origin ?? null } : null;
}

/**
 * Sets the page's tier and origin (JSON text, or null) back. The tier trigger stamps the UPDATE as it stamps any page
 * write: a raise is kept only under a promotion that covers it (persistence/context.ts withTrustPromotion).
 */
export async function restorePageTrust(tx: Raw, pageId: number, trustTier: string, writeOrigin: string | null): Promise<void> {
  await tx.executeRaw(RESTORE_PAGE_TRUST_SQL, [pageId, trustTier, writeOrigin]);
}
