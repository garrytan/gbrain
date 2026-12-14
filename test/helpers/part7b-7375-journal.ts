/** Seeds queued write requests through the public engine surface, on every parity arm (the Rust arm takes its source and counters from the store handle). */
import { randomUUID } from 'node:crypto';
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

const SEED_KEYS = ['principal:local_cli:part7b-r-writer', 'brain'];
const SEED_TOKEN = 'c0000000-0000-4000-8000-0000000000c6';
export const SEED_PRINCIPAL = { kind: 'local_cli', id: 'part7b-r-writer' };

/** A journal request in the given state: queued, or finished as `done` (committed, or refused with an error code and message). Runs on every arm. */
export async function journalRequest(engine: BrainEngine, backend: ParityBackend, spec: {
  operation: string; sourceId?: string; slug?: string; digest?: string; requestId?: string; intent?: unknown;
  done?: { state: 'committed' | 'failed' | 'conflict'; outcome?: unknown; errorCode?: string; errorMessage?: string };
}): Promise<WriteRequest> {
  const sourceId = spec.sourceId ?? 'default';
  const brain = (backend === 'rust' ? (engine as RustEngine).openStore('part7b-7375-r seed').brain : engine) as BrainEngine;
  const source = backend === 'rust' ? await (brain as never as { readSourceState(id: string): Promise<{ incarnation: string }> }).readSourceState(sourceId) : await engine.readSourceMembership(sourceId);
  await brain.lockPersistenceCounters(SEED_KEYS);
  const row = await brain.insertWriteRequest({
    principalKind: SEED_PRINCIPAL.kind, principalId: SEED_PRINCIPAL.id, requestId: spec.requestId ?? randomUUID(), operation: spec.operation, sourceId, sourceIncarnation: source!.incarnation,
    pageId: null, slug: spec.slug ?? null, worktreeId: null, topologyGeneration: null, digest: spec.digest ?? 'd'.repeat(64), intent: spec.intent ?? { requested: spec.operation },
    authority: { scopes: ['write'] }, intentBytes: 100, terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null,
    counterKeys: SEED_KEYS, clientRequestId: null, state: 'queued', deferredRefreshId: null,
  });
  if (!spec.done) return row;
  const claim = backend === 'rust' ? [{ id: row.id, token: SEED_TOKEN, leaseMs: 60_000, phaseJson: JSON.stringify({ phase: 'parity' }) }] : [row.id, SEED_TOKEN, 60_000, JSON.stringify({ phase: 'parity' })];
  await (brain.stampWriteClaim as (...args: unknown[]) => Promise<unknown>)(...claim);
  await brain.completeWriteRow({
    id: row.id, state: spec.done.state, outcome: spec.done.outcome ?? null, errorCode: spec.done.errorCode ?? null, errorMessage: spec.done.errorMessage ?? null,
    consumerVersion: 'parity', consumerHostId: null, errorDetail: null, resultBytes: 1200, counterKeys: SEED_KEYS, intentBytes: 100, retainedBytes: 1500, terminalReservation: 4096, probePurges: false,
  });
  return row;
}
