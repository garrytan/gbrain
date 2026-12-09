/**
 * The writes of a derived-origin purge's parks and owed-purge records (BrainEngine upsertDerivedOriginPark and
 * recordOwedPurgeRows; SQL in engine-sql/origin-holds.ts), served from the store's op checkpoint rows (gbrain-store
 * `persistence/origin_holds.rs`). The writes run on the store handle the caller holds, so inside a purge transaction they
 * are part of it.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const upsertDerivedOriginPark: Member<'upsertDerivedOriginPark'> = async (brain, pageId, park) => {
  // The SQL binds `JSON.stringify([park])`: the store keeps what that text parses back to.
  const [stored] = JSON.parse(JSON.stringify([park])) as unknown[];
  await storeCall({ member: 'upsertDerivedOriginPark' }, () => brain.upsertDerivedOriginPark(pageId, stored));
};

export const recordOwedPurgeRows: Member<'recordOwedPurgeRows'> = (brain, pageId, requestId) =>
  storeCall({ member: 'recordOwedPurgeRows' }, () => brain.recordOwedPurgeRows(pageId, requestId));
