/**
 * The facts write-path, repair and fence-cycle members (src/core/engine-sql/facts-trust.ts, facts-repair.ts and
 * facts-cycle.ts), served from the facts store (rust/crates/gbrain-store/src/facts/write_path.rs):
 * `listLivePageTitles`, `listPageAliasNames`, `listCaptureDuplicateCandidates`, `computeFactFingerprints`,
 * `listOversizedStaleFacts`, `listLivePersonTitles`, `listLiveEntityPages`, `listFenceRowClaims`, `adoptFactIntoFence`,
 * `readSourceCheckoutPath`, `listPageStates` and `countSegmentedVersionsOfPage`, plus `readPendingWriteReceipt` (the
 * persistence request store) and `lockSourceShared`.
 *
 * `lockSourceShared` resolves at once: the store's writer gate already serializes every write against the source row,
 * so a shared row lock holds nothing more. `readFactsFtsIndexState` and `swapFactsFtsIndex` stay refused: they read
 * and rebuild a Postgres catalog index (`pg_index`, `pg_get_indexdef`), which a store brain does not have.
 */
import type { BrainEngine } from '../../engine.ts';
import { storeCall, type StoreMember } from './common.ts';

type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;

export const listLivePageTitles: Member<'listLivePageTitles'> = async (brain, sourceId, slugs) => {
  if (!slugs.length) return [];
  return storeCall({ member: 'listLivePageTitles' }, () => brain.listLivePageTitles({ sourceId, slugs: [...slugs] }));
};

export const computeFactFingerprints: Member<'computeFactFingerprints'> = async (brain, texts) => {
  if (!texts.length) return [];
  return storeCall({ member: 'computeFactFingerprints' }, () => brain.computeFactFingerprints([...texts]));
};

export const listOversizedStaleFacts: Member<'listOversizedStaleFacts'> = (brain, opts) =>
  storeCall({ member: 'listOversizedStaleFacts' }, () => brain.listOversizedStaleFacts({
    ...(opts.sourceId === undefined ? {} : { sourceId: opts.sourceId }),
    model: opts.model,
    dims: opts.dims,
    maxTokens: opts.maxTokens,
  }));
