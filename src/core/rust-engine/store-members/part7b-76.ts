/** Part 7b (7.6 write journal and its prerequisites): the Rust store adapters for the members in engine-members/part7b-76.ts. */
import type { DreamDeferralReceipt, HorizonScanRow, Part7b76Members, PredictionLedgerEvent, PredictionRow, TakeGradeRow, TakeHorizonRow } from '../../engine-members/part7b-76.ts';
import type { WriteRequest } from '../../persistence/model.ts';
import { requestRow, uuidText, withDates } from '../store-codec.ts';
import { refusing } from './constraint-errors.ts';
import { dateOutOfRange, refuseMember, storeCall, type StoreMember } from './common.ts';
import { refuseUnmodelledLineage, storePagePolicy } from './private-provenance.ts';

type Member<K extends keyof Part7b76Members> = Part7b76Members[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;
const ints = (member: string, values: readonly number[]): number[] => {
  if (!values.every(Number.isSafeInteger)) refuseMember(member, 'an id that is not a safe integer');
  return [...values];
};

// take_horizons (store A 0x06, takes/horizons.rs): `gbrain takes horizon` and the forecast journal.
export const readTakeClaim: Member<'readTakeClaim'> = async (brain, takeId) => {
  ints('readTakeClaim', [takeId]);
  return (await storeCall({ member: 'readTakeClaim' }, () => brain.readTakeClaim(takeId)) as string | null) ?? null;
};

export const upsertTakeHorizon: Member<'upsertTakeHorizon'> = async (brain, h) => {
  ints('upsertTakeHorizon', [h.takeId]);
  const outOfRange = dateOutOfRange(h.horizonDate); // the SQL's `$::date` cast refuses a day that is not on the calendar (22008) before it reads the take
  if (outOfRange) throw outOfRange;
  // The store's take_horizons_take_id_fkey / take_horizons_basis_check refusals as the SQL engines raise them (23503 / 23514).
  await refusing('upsertTakeHorizon', () => brain.upsertTakeHorizon({ takeId: h.takeId, claimSha256: h.claimSha256, horizonDate: h.horizonDate, basis: h.basis }));
};

export const deleteTakeHorizon: Member<'deleteTakeHorizon'> = async (brain, takeId) => {
  ints('deleteTakeHorizon', [takeId]);
  return (await storeCall({ member: 'deleteTakeHorizon' }, () => brain.deleteTakeHorizon(takeId))) === true;
};

export const listTakeHorizons: Member<'listTakeHorizons'> = async (brain, takeIds) => {
  const ids = takeIds === null ? null : ints('listTakeHorizons', takeIds);
  const rows = await storeCall({ member: 'listTakeHorizons' }, () => brain.listTakeHorizons(ids)) as TakeHorizonRow[];
  return rows.map(r => ({ take_id: Number(r.take_id), horizon_date: r.horizon_date, basis: r.basis, set_at: new Date(r.set_at).toISOString(), claim_sha256: r.claim_sha256, claim: r.claim }));
};

export const listHorizonScanRows: Member<'listHorizonScanRows'> = async (brain, sourceId) => {
  const rows = await storeCall({ member: 'listHorizonScanRows' }, () => brain.listHorizonScanRows(sourceId)) as HorizonScanRow[];
  return rows.map((r): HorizonScanRow => ({ id: Number(r.id), claim: r.claim, since_date: r.since_date ?? null, basis: r.basis ?? null, claim_sha256: r.claim_sha256 ?? null, horizon_date: r.horizon_date ?? null }));
};

/** One read under one snapshot: the store filters by any listed holder and orders by source, slug (byte order) and row, as the SQL does. */
export const readForecastPredictions: Member<'readForecastPredictions'> = async (brain, q) => {
  // The caller's page policy rides along only when the query asks for it.
  const excludePrivate = await storePagePolicy(brain, 'readForecastPredictions', q.excludePrivate, { callerReaders: true });
  await refuseUnmodelledLineage(brain, 'readForecastPredictions', excludePrivate);
  const rows = await storeCall({ member: 'readForecastPredictions' }, () => brain.readForecastPredictions({
    sourceIds: q.sourceIds ? [...q.sourceIds] : null, holders: q.holders ? [...new Set(q.holders)] : null, about: q.about, since: q.since, until: q.until,
    ...(excludePrivate ? { excludePrivate } : {}) })) as PredictionRow[];
  return rows.map(r => withDates(r, ['resolved_at']));
};

export const readPredictionLedgerEvents: Member<'readPredictionLedgerEvents'> = async (brain, sourceIds, slugs) => {
  const rows = await storeCall({ member: 'readPredictionLedgerEvents' }, () => brain.readPredictionLedgerEvents([...sourceIds], [...slugs])) as PredictionLedgerEvent[];
  return rows.map(r => withDates(r, ['at']));
};

export const readLatestTakeGrades: Member<'readLatestTakeGrades'> = async (brain, takeIds) => {
  const ids = ints('readLatestTakeGrades', takeIds);
  const rows = await storeCall({ member: 'readLatestTakeGrades' }, () => brain.readLatestTakeGrades(ids)) as TakeGradeRow[];
  return rows.map(r => withDates(r, ['graded_at']));
};

/** The SQL binds the id to a `uuid` parameter, so text that is not a uuid is that cast's 22P02 before any read. */
export const readDreamDeferralReceipt: Member<'readDreamDeferralReceipt'> = async (brain, receiptId) => {
  const id = uuidText(receiptId);
  return await storeCall({ member: 'readDreamDeferralReceipt' }, () => brain.readDreamDeferralReceipt(id)) as DreamDeferralReceipt | null;
};

export const listLaterPersistenceRequests: Member<'listLaterPersistenceRequests'> = async (brain, sourceId, incarnation, slug, sequence) => {
  const rows = await storeCall({ member: 'listLaterPersistenceRequests', slug, sourceId }, () => brain.listLaterPersistenceRequests(sourceId, incarnation, slug, String(sequence))) as unknown[];
  return rows.map(row => requestRow<WriteRequest>(row)!);
};

export const listCommittedOutputRequests: Member<'listCommittedOutputRequests'> = (brain, requestIds, sourceId, incarnation) =>
  storeCall({ member: 'listCommittedOutputRequests', sourceId }, () => brain.listCommittedOutputRequests([...requestIds], sourceId, incarnation)) as Promise<Array<{ request: WriteRequest }>>;
