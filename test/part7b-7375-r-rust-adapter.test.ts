/**
 * The group r store adapters replace executeRaw callers. Transport-boundary tests: every adapter rejects a pre-aborted request
 * before dispatching to N-API, and sends the native methods the positional payloads they take.
 */
import { expect, test } from 'bun:test';
import * as adapters from '../src/core/rust-engine/store-members/part7b-7375-r.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

type Adapter = (brain: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) => Promise<unknown>;
const INVOCATIONS: Record<keyof typeof adapters, unknown[]> = {
  readRepairCursor: ['fp'],
  writeRepairCursor: ['fp', { kind: 'k' }],
  deleteRepairCursor: ['fp'],
  readJournalCounterTotals: [['brain']],
  listRequestStates: ['local_cli', 'p', ['i1']],
  readLivePageIdText: ['s', 'a/b'],
  readLivePageRevisionText: ['s', 'a/b'],
  readWriteRequestRowByRequestId: ['i1'],
  listRequestStatesByIds: [['i1']],
  listAdmittedRequestIds: [['i1']],
};
const recording = (answer?: unknown) => {
  const calls: Array<{ member: string; args: unknown[] }> = [];
  const brain = new Proxy({}, { get: (_target, member) => (...args: unknown[]) => { calls.push({ member: String(member), args }); return Promise.resolve(answer !== undefined ? answer : []); } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
  return { brain, calls };
};
const aborted = (): AbortSignal => { const controller = new AbortController(); controller.abort(new Error('client went away')); return controller.signal; };

for (const [name, args] of Object.entries(INVOCATIONS) as Array<[keyof typeof adapters, unknown[]]>) {
  test(`${name} pre-abort dispatches no native store call`, async () => {
    const { brain, calls } = recording();
    const result = await withRequestSignal(aborted(), async () => (adapters[name] as Adapter)(brain, ...args)).then(() => null, error => error);
    expect((result as Error | null)?.name).toBe('AbortError');
    expect(calls).toEqual([]);
  });
}

test('the adapters send the positional payloads the native methods take', async () => {
  const { brain, calls } = recording([]);
  await (adapters.readRepairCursor as Adapter)(brain, 'fp');
  await (adapters.writeRepairCursor as Adapter)(brain, 'fp', { kind: 'k' });
  await (adapters.deleteRepairCursor as Adapter)(brain, 'fp');
  await (adapters.readJournalCounterTotals as Adapter)(brain, ['brain']);
  await (adapters.listRequestStates as Adapter)(brain, 'local_cli', 'p', ['i1']);
  expect(calls.map(call => call.member)).toEqual(['readOpCheckpointRecord', 'writeOpCheckpointRecords', 'deleteOpCheckpoint', 'readCounterRows', 'readAdmittedWriteRequests']);
  expect(calls[1]!.args).toEqual(['repair', [{ fingerprint: 'fp', record: { kind: 'k' } }]]);
  expect(calls[3]!.args).toEqual([['brain']]);
  expect(calls[4]!.args).toEqual([{ kind: 'local_cli', id: 'p' }, ['i1'], false]);
});
