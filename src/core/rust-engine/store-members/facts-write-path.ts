import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';
import { readWriteRequest } from './persistence.ts';
type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A,R> : never;
export const listLivePageTitles: Member<'listLivePageTitles'> = async (brain, sourceId, slugs) => {
  if (!slugs.length) return [];
  return storeCall({ member: 'listLivePageTitles' }, () => brain.listLivePageTitles({ sourceId, slugs: [...slugs] }));
};

export const computeFactFingerprints: Member<'computeFactFingerprints'> = async (brain, texts) => {
  if (!texts.length) return [];
  return storeCall({ member: 'computeFactFingerprints' }, () => brain.computeFactFingerprints([...texts]));
};

const PENDING_STATES = new Set(['queued', 'running', 'recovering']);

/** The request still queued, running or recovering under `requestId`, or null (a `write_pending` error's request). */
export const readPendingWriteReceipt: Member<'readPendingWriteReceipt'> = async (brain, principalKind, principalId, requestId) => {
  const row = await readWriteRequest(brain, principalKind, principalId, requestId);
  return row && PENDING_STATES.has(row.state) ? { request_id: String(row.request_id), state: row.state } : null;
};

/** See the module note: the writer gate already serializes writes against the source. */
export const lockSourceShared: Member<'lockSourceShared'> = async (brain, sourceId) => {
  // Enter the native transaction view; its writer gate already holds the stronger lock.
  await storeCall({ member: 'lockSourceShared', sourceId }, () => brain.readSourceMembership(sourceId));
};
