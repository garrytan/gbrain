/** Seeds queued write requests through the public engine surface, on every parity arm (the Rust arm takes its source and counters from the store handle). */
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { WriteRequest } from '../../src/core/persistence/model.ts';
import type { ParityBackend } from '../engine-parity/harness.ts';

export const PRINCIPAL = '80000000-0000-4000-8000-0000000000aa';

export async function seedRequests(engine: BrainEngine, backend: ParityBackend, requests: ReadonlyArray<{ requestId: string; slug: string; digest?: string }>,
  opts: { sourceId?: string; counterKey?: string; operation?: string } = {}): Promise<WriteRequest[]> {
  const sourceId = opts.sourceId ?? 'default', counterKey = opts.counterKey ?? 'fixture-r';
  let incarnation: string;
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('insertWriteRequestGroup');
    incarnation = (await brain.readSourceState(sourceId)).incarnation;
    await brain.lockPersistenceCounters([counterKey]);
  } else {
    incarnation = (await engine.readSourceMembership(sourceId))!.incarnation;
    await engine.lockPersistenceCounters([counterKey]);
  }
  return engine.insertWriteRequestGroup({ principalKind: 'local_cli', principalId: PRINCIPAL, operation: opts.operation ?? 'put', sourceId, sourceIncarnation: incarnation,
    worktreeId: null, topologyGeneration: null, authority: { attestedOp: 'fixture' }, admitterVersion: 'fixture', admitterHostId: null, counterKeys: [counterKey],
    items: requests.map((r, i) => ({ requestId: r.requestId, pageId: null, slug: r.slug, digest: r.digest ?? `digest-${i}`, intent: { body: `body-${i}` }, intentBytes: 10 + i,
      terminalReservation: 10000, clientRequestId: null })) });
}
