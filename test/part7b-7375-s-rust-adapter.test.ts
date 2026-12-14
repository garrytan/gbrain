/**
 * The page-scan store adapters (part 7b 7.5, group s) replace executeRaw callers. Transport-boundary tests: every adapter
 * rejects a pre-aborted request before dispatching to N-API, refuses what the SQL members refuse before any native call,
 * and sends the positional payloads the native methods take.
 */
import { expect, test } from 'bun:test';
import * as adapters from '../src/core/rust-engine/store-members/part7b-7375-s.ts';
import { withRequestSignal } from '../src/core/request-signal.ts';

type Adapter = (brain: Record<string, (...args: unknown[]) => Promise<unknown>>, ...args: unknown[]) => Promise<unknown>;
const INVOCATIONS: Record<keyof typeof adapters, unknown[]> = {
  countLiveFileBackedPages: ['src', { nonBlank: true }],
  listOriginTwinGroups: ['src', 3],
  listSourceIncarnations: [['src']],
  listLegacyOriginPairs: ['src', 'x/', 3],
  countSegmentedOriginPages: [['src']],
  listSegmentedSourcePageSlugs: ['src'],
  countUnfilledAttribution: ['pages', ['src']],
  listProvenAttributionTargets: ['pages', ['src']],
  listFailedWriteRequests: [['src'], { replayable: ['put_page'], factsMovedMessages: ['moved'], id: 'u' }],
  listAccessReaderDrift: [['src'], 0],
};
const recording = (answer?: unknown) => {
  const calls: Array<{ member: string; args: unknown[] }> = [];
  const brain = new Proxy({}, { get: (_target, member) => (...args: unknown[]) => { calls.push({ member: String(member), args }); return Promise.resolve(answer !== undefined ? answer : String(member).startsWith('count') ? 0 : []); } }) as Record<string, (...args: unknown[]) => Promise<unknown>>;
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
  const { brain, calls } = recording();
  await (adapters.countLiveFileBackedPages as Adapter)(brain, 'src');
  await (adapters.countLiveFileBackedPages as Adapter)(brain, 'src', { nonBlank: true });
  await (adapters.listOriginTwinGroups as Adapter)(brain, 'src', 0.5);
  await (adapters.listLegacyOriginPairs as Adapter)(brain, 'src', 'x/', 2 ** 40);
  await (adapters.countSegmentedOriginPages as Adapter)(brain, ['a', 'b']);
  await (adapters.countUnfilledAttribution as Adapter)(brain, 'facts', ['a']);
  await (adapters.listFailedWriteRequests as Adapter)(brain, ['a'], { replayable: ['put_page'] });
  await (adapters.listFailedWriteRequests as Adapter)(brain, ['a'], { replayable: ['put_page'], factsMovedMessages: ['m'], id: 'u' });
  expect(calls).toEqual([
    { member: 'countLiveFileBackedPages', args: ['src', false] },
    { member: 'countLiveFileBackedPages', args: ['src', true] },
    { member: 'listOriginTwinGroups', args: ['src', 1] },
    { member: 'listLegacyOriginPairs', args: ['src', 'x/', 0xffff_ffff] },
    { member: 'countSegmentedOriginPages', args: [['a', 'b']] },
    { member: 'countUnfilledAttribution', args: ['facts', ['a']] },
    { member: 'listFailedWriteRequests', args: [['a'], ['put_page'], null, null] },
    { member: 'listFailedWriteRequests', args: [['a'], ['put_page'], ['m'], 'u'] },
  ]);
});

test('a limit that is not a number and a table attribution-backfill does not fill are refused before any native call', async () => {
  const { brain, calls } = recording();
  const refused = async (run: () => Promise<unknown>) => (await run().then(() => null, error => error) as { code?: unknown } | null)?.code;
  expect(await refused(() => (adapters.listOriginTwinGroups as Adapter)(brain, 'src', Number.NaN))).toBe('engine_capability_missing');
  expect(await refused(() => (adapters.listLegacyOriginPairs as Adapter)(brain, 'src', 'x/', Number.POSITIVE_INFINITY))).toBe('engine_capability_missing');
  expect(await refused(() => (adapters.countUnfilledAttribution as Adapter)(brain, 'takes', ['a']))).toBe('invalid_argument');
  expect(await refused(() => (adapters.listProvenAttributionTargets as Adapter)(brain, 'takes', ['a']))).toBe('invalid_argument');
  expect(calls).toEqual([]);
});

test('the answers keep the SQL members row shapes: numbers for counts and ids, none for access reader drift', async () => {
  expect(await (adapters.countLiveFileBackedPages as Adapter)(recording('4').brain, 'src')).toBe(4);
  expect(await (adapters.listOriginTwinGroups as Adapter)(recording([{ source_path: 'a.md', ids: ['2', 5], paths: ['a.md', 'a.md'] }]).brain, 'src', 3))
    .toEqual([{ source_path: 'a.md', ids: [2, 5], paths: ['a.md', 'a.md'] }]);
  expect(await (adapters.listProvenAttributionTargets as Adapter)(recording(['7', 9]).brain, 'pages', ['src'])).toEqual([7, 9]);
  const { brain, calls } = recording([{ id: 1 }]);
  expect(await (adapters.listAccessReaderDrift as Adapter)(brain, ['src'], 0)).toEqual([]);
  // The store has nothing to read here, but the member still fails on a closed store (610951bc40): one liveness ping for the named sources, not a read-only transaction.
  expect(calls).toEqual([{ member: 'pingStoreWith', args: [['src'], false] }]);
});
