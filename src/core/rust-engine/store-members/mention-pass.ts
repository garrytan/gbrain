import type { BrainEngine } from '../../engine.ts';
import { storeCall } from './common.ts';
import type { StoreMember } from './common.ts';
import type { SegmentDerivationStoreRow } from '../../engine-sql/segment-derive-store.ts';



type Member<K extends keyof BrainEngine> = BrainEngine[K] extends (...args: infer A) => Promise<infer R> ? StoreMember<A, R> : never;


const call = <T>(member: string, run: () => Promise<unknown>): Promise<T> => storeCall({ member }, run) as Promise<T>;


/** The derive pass's conditional store: done rows, written only while the page is live, segmented and at `generation`. */
export const storeSegmentDerivationsIfLive: Member<'storeSegmentDerivationsIfLive'> = async (brain, pageId, generation, rows) =>
  Number(await call('storeSegmentDerivationsIfLive', () => brain.storeSegmentDerivationsIfLive(Number(pageId), generation,
    rows.map((r: SegmentDerivationStoreRow) => ({ pageId: Number(pageId), kind: r.pipeline, occurrenceId: r.occurrence_id, version: r.pipeline_version,
      segmentSha256: r.segment_sha256, contextHash: r.context_hash, state: 'done', output: r.output ?? null, receipt: null })))));
