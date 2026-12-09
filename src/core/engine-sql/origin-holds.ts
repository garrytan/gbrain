/**
 * The writes of a derived-origin purge's parks and owed-purge records as typed members (persistence/derived-origin-hold.ts
 * parkDerivedOrigin and recordOwedPurge). Each text is the one its caller sends through `executeRaw`, and the Rust store
 * serves the same members (src/core/rust-engine/store-members/page-purge-holds.ts). Both write op_checkpoints; run them in
 * the purge transaction.
 */
import type { BrainEngine } from '../engine.ts';
import { DERIVED_ORIGIN_PARK_OP, OWED_PURGE_OP, type DerivedOriginPark } from '../persistence/derived-origin-hold.ts';

type Raw = Pick<BrainEngine, 'executeRaw'>;

/** What `recordOwedPurgeRows` wrote: the owed-purge record rows and the park rows it bound to the tombstone. */
export interface OwedPurgeRows { owed: number; held: number }

/**
 * Writes the park of page `pageId` (`park` is the whole document, stamped by the caller). A park of the same page that held an
 * owner's purge keeps it (`held_request_id`, `held_deleted_us`) when the new document names none, and the new one replaces it
 * when it does.
 */
export async function upsertDerivedOriginPark(engine: Raw, pageId: number, park: DerivedOriginPark): Promise<void> {
  await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys) VALUES($1,$2,$3::text::jsonb)
    ON CONFLICT (op,fingerprint) DO UPDATE SET updated_at=now(), completed_keys=CASE WHEN (op_checkpoints.completed_keys->0) ? 'held_request_id' AND NOT (EXCLUDED.completed_keys->0) ? 'held_request_id'
      THEN jsonb_build_array((EXCLUDED.completed_keys->0) || jsonb_strip_nulls(jsonb_build_object('held_request_id', op_checkpoints.completed_keys->0->'held_request_id',
        'held_deleted_us', op_checkpoints.completed_keys->0->'held_deleted_us'))) ELSE EXCLUDED.completed_keys END`, [DERIVED_ORIGIN_PARK_OP, String(pageId), JSON.stringify([park])]);
}

/**
 * Records that the owner's purge `requestId` is owed for page `pageId`'s current tombstone (a page that is not a tombstone records
 * nothing, and a record already for that tombstone stays), and binds the park that holds the same request to that tombstone.
 */
export async function recordOwedPurgeRows(engine: Raw, pageId: number, requestId: string): Promise<OwedPurgeRows> {
  const owed = await engine.executeRaw(`INSERT INTO op_checkpoints(op,fingerprint,completed_keys)
    SELECT $1, p.id::text, jsonb_build_array(jsonb_build_object('source_id', p.source_id, 'page_id', p.id, 'deleted_us', floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text, 'request_id', $3::text))
    FROM pages p WHERE p.id = $2 AND p.deleted_at IS NOT NULL
    ON CONFLICT (op,fingerprint) DO UPDATE SET updated_at=now(), completed_keys=EXCLUDED.completed_keys
      WHERE op_checkpoints.completed_keys->0->>'deleted_us' IS DISTINCT FROM EXCLUDED.completed_keys->0->>'deleted_us' RETURNING 1`, [OWED_PURGE_OP, pageId, requestId]);
  const held = await engine.executeRaw(`UPDATE op_checkpoints o SET updated_at=now(), completed_keys=jsonb_set(o.completed_keys, '{0,held_deleted_us}', to_jsonb(floor(extract(epoch FROM p.deleted_at)*1000000)::bigint::text))
    FROM pages p WHERE o.op=$1 AND o.fingerprint=p.id::text AND p.id=$2 AND p.deleted_at IS NOT NULL AND o.completed_keys->0->>'held_request_id' = $3::text RETURNING 1`,
  [DERIVED_ORIGIN_PARK_OP, pageId, requestId]);
  return { owed: owed.length, held: held.length };
}
