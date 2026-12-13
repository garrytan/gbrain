/**
 * A parked-effect retry's reads (engine-sql/effect-retry.ts) on the store (`gbrain_store::persistence::effect_retry_reads`,
 * rust/docs/store/persistence.md "Effect retry reads"). Rows read back as PGLite returns them: request timestamps as
 * Dates. The store write is already exclusive, so the effect row lock takes nothing. An id the SQL's `::uuid` or bigint
 * cast refuses is refused here first with the Postgres message and code (22P02), as the SQL arms refuse it; the store's own
 * refusal wording differs. A decimal id outside the bigint range refuses 22003, as the bigint cast does.
 */
import type { PersistenceEffect } from '../../persistence/effect-model.ts';
import type { WriteRequest } from '../../persistence/model.ts';
import { requestRow, uuidText, withDates } from '../store-codec.ts';
import { lockingReadCheck, storeCall, type StoreMember } from './common.ts';

const INT8_MIN = -(2n ** 63n);
const INT8_MAX = 2n ** 63n - 1n;
/** An effect id as the `id=$1` bigint comparison reads it: optional sign and decimal digits, blanks around them ignored. */
function effectIdText(id: string | number): string {
  const text = String(id);
  if (!/^\s*[+-]?\d+\s*$/.test(text)) throw Object.assign(new Error(`invalid input syntax for type bigint: "${text}"`), { code: '22P02' });
  const value = BigInt(text.trim());
  if (value < INT8_MIN || value > INT8_MAX) throw Object.assign(new Error(`value "${text}" is out of range for type bigint`), { code: '22003' });
  return value.toString();
}

const EFFECT_DATES = ['claim_expires_at', 'created_at', 'updated_at', 'completed_at', 'next_attempt_at'];
const effectRow = (row: unknown): PersistenceEffect | null =>
  row === null || row === undefined ? null : withDates(row as PersistenceEffect, EFFECT_DATES);

export const readSourceRequestById: StoreMember<[sourceId: string, id: string], WriteRequest | null> = async (brain, sourceId, id) => {
  const row = uuidText(id);
  return requestRow<WriteRequest>(await storeCall({ member: 'readSourceRequestById', sourceId }, () => brain.readSourceRequestById(sourceId, row)));
};

export const listSourceRequestsByRequestId: StoreMember<[sourceId: string, requestId: string], WriteRequest[]> = async (brain, sourceId, requestId) => {
  const client = uuidText(requestId);
  return ((await storeCall({ member: 'listSourceRequestsByRequestId', sourceId }, () => brain.listSourceRequestsByRequestId(sourceId, client))) as unknown[])
    .map(row => requestRow<WriteRequest>(row)!);
};

export const listRetryTrackedEffects: StoreMember<[requestRowId: string, parkedOnly: boolean, failedCodes: readonly string[]], PersistenceEffect[]> = async (brain, requestRowId, parkedOnly, failedCodes) => {
  const row = uuidText(requestRowId);
  return ((await storeCall({ member: 'listRetryTrackedEffects' }, () => brain.listRetryTrackedEffects(row, parkedOnly, [...failedCodes]))) as unknown[])
    .map(effect => effectRow(effect)!);
};

/** A read-only transaction refuses it, as Postgres refuses SELECT FOR UPDATE there (lockingReadCheck). */
export const lockEffectRow: StoreMember<[id: string | number], PersistenceEffect | null> = async (brain, id) => {
  const effect = effectIdText(id);
  await lockingReadCheck(brain, 'lockEffectRow', [], 'SELECT FOR UPDATE');
  return effectRow(await storeCall({ member: 'lockEffectRow' }, () => brain.lockEffectRow(effect)));
};
