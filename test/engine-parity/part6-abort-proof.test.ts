/** Cancelled diagnostic calls must refuse before their first SQL or native read. */
import { expect, test } from 'bun:test';
import { withRequestSignal } from '../../src/core/request-signal.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());
const observed: Array<{ backend: string; name: string | null }> = [];

parityTest('chat usage records cancellation on every selected engine arm', {
  methods: ['readChatUsage'],
}, async (engine, backend) => {
  const controller = new AbortController();
  controller.abort(new Error('diagnostic caller left'));
  const error = await withRequestSignal(controller.signal, () => engine.readChatUsage(30))
    .then(() => null, (error: unknown) => error);
  observed.push({ backend, name: (error as Error | null)?.name ?? null });
  return 'completed cancellation probe';
});

test('every probed engine refuses cancelled usage reads', () => {
  expect(observed.length).toBeGreaterThan(0);
  for (const row of observed) expect(row.name, row.backend).toBe('AbortError');
});
