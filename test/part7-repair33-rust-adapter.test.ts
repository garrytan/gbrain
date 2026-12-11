/**
 * Store-adapter boundary proof for the Track 2 repair members.
 *
 * These tests use a recording NAPI-brain shape rather than an engine so they fail if an adapter
 * adds an SQL-only key to a serde `deny_unknown_fields` payload, changes camel-case mapping, or
 * sends store work after an ambient request has already been cancelled.
 */
import { expect, test } from 'bun:test';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';
import {
  deriveAccessReaders,
  expireCapturedFacts,
  insertImpactLogRow,
  reattributeSessionFacts,
  rehomeEntityFacts,
  replayPagePurges,
  replaceOpCheckpointAtVersion,
  restoreArchivedSource,
  restoreOntologyFact,
  retireSessionTakes,
  rewriteTimelineRow,
  writeReasonPurgeTombstones,
} from '../src/core/rust-engine/store-members/track2-repair.ts';

type RecordedCall = { method: string; args: unknown[] };
type AdapterCase = {
  name: string;
  method: string;
  expectedArgs: unknown[];
  invoke(brain: StoreBrain): Promise<unknown>;
};

function recordingBrain(calls: RecordedCall[]): StoreBrain {
  const resultFor = (method: string): unknown => {
    if (method === 'writeReasonPurgeTombstones') return 2;
    if (method === 'restoreArchivedSource') return true;
    if (method === 'replaceOpCheckpointAtVersion') return true;
    if (method === 'restoreOntologyFact') return [{ id: '9', expired: false }];
    if (method === 'expireCapturedFacts' || method === 'reattributeSessionFacts' || method === 'retireSessionTakes' || method === 'deriveAccessReaders') return [{ id: '7' }];
    return null;
  };
  return new Proxy({ isOpen: true } as StoreBrain, {
    get(target, key, receiver) {
      if (Reflect.has(target, key)) return Reflect.get(target, key, receiver);
      return (...args: unknown[]) => {
        calls.push({ method: String(key), args });
        return Promise.resolve(resultFor(String(key)));
      };
    },
  });
}

const cases: readonly AdapterCase[] = [
  {
    name: 'replayPagePurges', method: 'replayPagePurges',
    expectedArgs: [{ sourceId: 'source-a', contentHashes: ['h1', 'h2'], slug: 'notes/a', requestId: 'request-1' }],
    invoke: brain => replayPagePurges(brain, { source_id: 'source-a', content_hashes: ['h1', 'h2'], slug: 'notes/a', request: 'request-1' }),
  },
  {
    name: 'restoreArchivedSource', method: 'restoreArchivedSource', expectedArgs: ['source-a', true],
    invoke: brain => restoreArchivedSource(brain, 'source-a', true),
  },
  {
    name: 'writeReasonPurgeTombstones', method: 'writeReasonPurgeTombstones',
    expectedArgs: ['source-a', [{ commit_sha: 'abc', path: 'notes/a.md' }]],
    invoke: brain => writeReasonPurgeTombstones(brain, 'source-a', [{ commit_sha: 'abc', path: 'notes/a.md' }]),
  },
  {
    name: 'expireCapturedFacts', method: 'expireCapturedFacts',
    expectedArgs: [{ sourceId: 'source-a', ids: [7, 8], context: 'repair' }],
    invoke: brain => expireCapturedFacts(brain, { sourceId: 'source-a', ids: [7, 8], context: 'repair' }),
  },
  {
    name: 'insertImpactLogRow', method: 'insertImpactLogRow',
    expectedArgs: [{ remediationId: 'repair-1', metricName: 'facts', metricBefore: 3, metricAfter: null, jobId: null, sourceId: 'source-a', brainId: null, startedAt: '2026-01-01T00:00:00.000Z', idempotencyKey: null, appliedBy: 'tester', details: { count: 2 } }],
    invoke: brain => insertImpactLogRow(brain, { remediation_id: 'repair-1', metric_name: 'facts', metric_before: 3, metric_after: null, job_id: null, source_id: 'source-a', brain_id: null, started_at: '2026-01-01T00:00:00.000Z', idempotency_key: null, applied_by: 'tester', details: { count: 2 } }),
  },
  {
    name: 'reattributeSessionFacts', method: 'reattributeSessionFacts',
    expectedArgs: [{ sourceId: 'source-a', facts: [{ id: 7, note: 'session' }], separator: '\n' }],
    invoke: brain => reattributeSessionFacts(brain, { sourceId: 'source-a', facts: [{ id: 7, note: 'session' }], separator: '\n' }),
  },
  {
    name: 'rehomeEntityFacts', method: 'rehomeEntityFacts', expectedArgs: [{ sourceId: 'source-a', from: 'people/a', to: 'people/b' }],
    invoke: brain => rehomeEntityFacts(brain, { sourceId: 'source-a', from: 'people/a', to: 'people/b' }),
  },
  {
    name: 'replaceOpCheckpointAtVersion', method: 'replaceOpCheckpointAtVersion', expectedArgs: ['repair', 'fp', [{ v: 2 }], 1],
    invoke: brain => replaceOpCheckpointAtVersion(brain, 'repair', 'fp', [{ v: 2 }], 1),
  },
  {
    name: 'restoreOntologyFact', method: 'restoreOntologyFact',
    expectedArgs: [{ id: 9, sourceId: 'source-a', rowNum: 2, page: 'notes/a', expiredAt: '2026-01-01T00:00:00.000Z' }],
    invoke: brain => restoreOntologyFact(brain, { id: 9, sourceId: 'source-a', rowNum: 2, page: 'notes/a', expiredAt: '2026-01-01T00:00:00.000Z' }),
  },
  {
    name: 'retireSessionTakes', method: 'retireSessionTakes', expectedArgs: [{ sourceId: 'source-a', takeIds: [4, 5] }],
    invoke: brain => retireSessionTakes(brain, { sourceId: 'source-a', take_ids: [4, 5] }),
  },
  {
    name: 'deriveAccessReaders', method: 'deriveAccessReaders', expectedArgs: [31],
    invoke: brain => deriveAccessReaders(brain, 31),
  },
  {
    name: 'rewriteTimelineRow', method: 'rewriteTimelineRowById', expectedArgs: [{ id: 12, source: 'writer', summary: 'summary', detail: 'detail' }],
    invoke: brain => rewriteTimelineRow(brain, { id: 12, source: 'writer', summary: 'summary', detail: 'detail' }),
  },
];

for (const member of cases) {
  test(`${member.name} serializes its exact native contract`, async () => {
    const calls: RecordedCall[] = [];
    await member.invoke(recordingBrain(calls));
    expect(calls).toEqual([{ method: member.method, args: member.expectedArgs }]);
  });

  test(`${member.name} rejects a pre-aborted request before dispatching to the store`, async () => {
    const calls: RecordedCall[] = [];
    const controller = new AbortController();
    controller.abort(new Error('client went away'));
    const error = await withRequestSignal(controller.signal, () => Promise.resolve().then(() => member.invoke(recordingBrain(calls))))
      .then(() => null, error => error as Error);
    expect(error).toBeInstanceOf(DOMException);
    expect((error as Error).name).toBe('AbortError');
    expect(calls).toEqual([]);
  });
}
