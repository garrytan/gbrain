/**
 * Test harness for the shadow seal's own-write credit (src/shadow/own-write-credit.ts): a primary wrapped with follow
 * on and the credit seam wired as `attach.ts` wires it, so the real wrapper asks the engine for a followed
 * transaction's count and books it into the ledger after the follow batch was published.
 */
import type { BrainEngine } from '../../src/core/engine.ts';
import type { OwnWriteLedger } from '../../src/core/postgres-engine/own-writes.ts';
import type { InvalidationBatch } from '../../src/shadow/invalidations.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import type { OwnWriteCredit, OwnWriteCreditRecord } from '../../src/shadow/own-write-credit.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import type { WriteSampler } from '../../src/shadow/write-capture.ts';

export interface CreditedEngine<E extends BrainEngine> {
  engine: E;
  /** Every transaction the wrapper booked into the ledger (what `onCredit` was told), oldest first. */
  records: OwnWriteCreditRecord[];
  /** Every batch the follow producer published. */
  batches: InvalidationBatch[];
}

/**
 * `relations.has`: what the follower applies; the default is every relation, as when the follower's plan holds them all.
 * `writes`: a write sampler, as `attach.ts` passes it when write comparisons are on (on Postgres an outermost transaction then gets a capture scope).
 */
export function creditedEngine<E extends BrainEngine>(primary: E, ledger: OwnWriteLedger, relations: Pick<ReadonlySet<string>, 'has'> = { has: () => true }, writes?: WriteSampler): CreditedEngine<E> {
  const records: OwnWriteCreditRecord[] = [];
  const batches: InvalidationBatch[] = [];
  const credit: OwnWriteCredit = { ledger, relations, onCredit: (record) => { records.push(record); } };
  const engine = wrapShadowEngine(primary, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, {
    sampleRate: 0,
    follow: { sink: { publish: (batch) => { batches.push(batch); } } },
    ownWrites: credit,
    ...(writes ? { writes } : {}),
  });
  return { engine, records, batches };
}
