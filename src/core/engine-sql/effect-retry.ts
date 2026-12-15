/**
 * The reads a parked-effect retry (persistence/effect-retry.ts retryParkedEffects) sent through `executeRaw`: the
 * request by journal id or by client request id, the effects the retry tracks, and the effect row it locks before it
 * decides. One SQL implementation for both engines; each text is the one that caller has always sent. The requeue
 * UPDATE stays with the caller (a write the Rust store does not serve: it refuses at its own executeRaw boundary).
 */
import type { LegacyUnscopedRead } from './brands.ts';
import type { PersistenceEffect } from '../persistence/effect-model.ts';
import type { WriteRequest } from '../persistence/model.ts';

type Exec = Pick<LegacyUnscopedRead, 'executeRaw'>;

/** `readSourceRequestById`: $1 source id, $2 journal id (a non-uuid refuses, as `::uuid` does). */
export const SOURCE_REQUEST_BY_ID_SQL = 'SELECT * FROM persistence_requests WHERE source_id=$1 AND id=$2::uuid';
/** `listSourceRequestsByRequestId`: $1 source id, $2 client request id; two rows mean the id is ambiguous. */
export const SOURCE_REQUESTS_BY_REQUEST_ID_SQL = 'SELECT * FROM persistence_requests WHERE source_id=$1 AND request_id=$2::uuid LIMIT 2';
/**
 * `listRetryTrackedEffects`: $1 request row id, $2 parked-only, $3 the failed Git codes the caller also retries. A Git or
 * withdrawal-mirror effect with parked or retried data; unless parked-only, a failed effect (an embedding effect only
 * when it failed `source_changed`) and an embedding effect with parked data; a failed Git effect with a listed code.
 */
export const RETRY_TRACKED_EFFECTS_SQL = `SELECT * FROM persistence_effects WHERE request_id=$1::uuid
    AND ((kind IN ('git','withdrawal-mirror') AND (data ? 'parked' OR data ? 'retried'))
      OR (NOT $2::boolean AND (state='failed' AND (kind<>'embedding' OR error_code='source_changed') OR kind='embedding' AND data ? 'parked'))
      OR (kind='git' AND state='failed' AND error_code=ANY($3::text[]))) ORDER BY kind`;
/** `lockEffectRow`: $1 effect id, row-locked for the caller's transaction. */
export const LOCK_EFFECT_ROW_SQL = 'SELECT * FROM persistence_effects WHERE id=$1 FOR UPDATE';

export async function readSourceRequestById(exec: Exec, sourceId: string, id: string): Promise<WriteRequest | null> {
  const [row] = await exec.executeRaw<WriteRequest>(SOURCE_REQUEST_BY_ID_SQL, [sourceId, id]);
  return row ?? null;
}

export function listSourceRequestsByRequestId(exec: Exec, sourceId: string, requestId: string): Promise<WriteRequest[]> {
  return exec.executeRaw<WriteRequest>(SOURCE_REQUESTS_BY_REQUEST_ID_SQL, [sourceId, requestId]);
}

export function listRetryTrackedEffects(exec: Exec, requestRowId: string, parkedOnly: boolean, failedCodes: readonly string[]): Promise<PersistenceEffect[]> {
  return exec.executeRaw<PersistenceEffect>(RETRY_TRACKED_EFFECTS_SQL, [requestRowId, parkedOnly, [...failedCodes]]);
}

export async function lockEffectRow(exec: Exec, id: string | number): Promise<PersistenceEffect | null> {
  const [row] = await exec.executeRaw<PersistenceEffect>(LOCK_EFFECT_ROW_SQL, [id]);
  return row ?? null;
}
