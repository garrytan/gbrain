/** Group f Rust adapters: a value the SQL engines would fail to bind is refused before the store is called; the wire shape is the store's. */
import { expect, test } from 'bun:test';
import * as adapters from '../src/core/rust-engine/store-members/part7b-7375-f.ts';

type Brain = Record<string, (...args: unknown[]) => Promise<unknown>>;
const recording = () => { const calls: Array<{ method: string; args: unknown[] }> = [];
  const brain = new Proxy({}, { get: (_t, method: string) => async (...args: unknown[]) => { calls.push({ method, args }); return method === 'listSplitFactsPages' ? { inline: [], segmented: [] } : []; } }) as Brain;
  return { brain, calls }; };
const refused = (promise: Promise<unknown>) => promise.then(() => 'answered', (error: { code?: string }) => error.code);

test('every adapter refuses a non-integer id or cursor without calling the store', async () => {
  const { brain, calls } = recording();
  const run = adapters as unknown as Record<string, (b: Brain, ...a: unknown[]) => Promise<unknown>>;
  expect(await refused(run.listContactRowPages!(brain, ['s'], { afterId: 1.5, limit: 1, slugs: [] }))).toBe('engine_capability_missing');
  expect(await refused(run.listAtomFenceCandidates!(brain, ['s'], { atomId: 0, afterId: 0, limit: 1 }))).toBe('engine_capability_missing');
  expect(await refused(run.listAtomFenceCandidates!(brain, ['s'], { atomId: null, afterId: Number.NaN, limit: 1 }))).toBe('engine_capability_missing');
  expect(await refused(run.listPageTruths!(brain, [1, 2.5]))).toBe('engine_capability_missing');
  expect(await refused(run.listDateBulletPages!(brain, ['s'], 0.5, [], 1))).toBe('engine_capability_missing');
  expect(await refused(run.listMaterializedMarkerPages!(brain, ['s'], Number.POSITIVE_INFINITY))).toBe('engine_capability_missing');
  expect(await refused(run.listTimelineMarkupRows!(brain, { pageId: 1.5 }))).toBe('engine_capability_missing');
  expect(await refused(run.listTimelineMarkupRows!(brain, { sourceIds: ['s'], afterId: Number.NaN }))).toBe('engine_capability_missing');
  expect(calls).toEqual([]);
});

test('valid arguments reach the store in its wire shape; timeoutMs is not sent', async () => {
  const { brain, calls } = recording();
  const run = adapters as unknown as Record<string, (b: Brain, ...a: unknown[]) => Promise<unknown>>;
  await run.listContactRowPages!(brain, ['s'], { afterId: 3, limit: 0, slugs: ['a'] });
  await run.listAtomFenceCandidates!(brain, ['s'], { atomId: 5, afterId: 1, limit: 9, timeoutMs: 1500 });
  await run.listPageTruths!(brain, [4], { timeoutMs: 1500 });
  await run.listConnectorFencePages!(brain, ['s'], ['google'], true);
  expect(calls).toEqual([
    { method: 'listContactRowPages', args: [['s'], { after_id: 3, limit: 1, slugs: ['a'] }] },
    { method: 'listAtomFenceCandidates', args: [['s'], { atom_id: 5, after_id: 1, limit: 9 }] },
    { method: 'listPageTruths', args: [[4]] },
    { method: 'listConnectorFencePages', args: [{ sourceIds: ['s'], kinds: ['google'], segmented: true }] },
  ]);
});
