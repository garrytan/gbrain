// PROBE ONLY (never commit): the full hot-memory meta a tool call carries, per engine, volatile fields masked.
import { test } from 'bun:test';
import { writeFileSync } from 'node:fs';
import type { OperationContext } from '../../src/core/ops/contract.ts';
import { __resetHotMemoryCacheForTests, getBrainHotMemoryMeta } from '../../src/core/facts/meta-hook.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { arms, resetArm } = parityArms(testBackends());
const VOLATILE = /^(updated_at|created_at|generated_at|as_of|computed_at|fetched_at|expires_at|last_seen_at|ts|at)$/;
const mask = (v: unknown, k = ''): unknown => {
  if (Array.isArray(v)) return v.map(x => mask(x));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([kk, vv]) => [kk, mask(vv, kk)]));
  if (VOLATILE.test(k) && v !== null && v !== undefined) return '<masked>';
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v)) return '<masked-ts>';
  return v;
};
test('hot memory probe', async () => {
  for (const arm of arms()) {
    await resetArm(arm); const engine = arm.engine;
    await engine.putPage('people/alice-example', { type: 'person' as const, title: 'Alice Example', compiled_truth: 'Alice Example is a person.', timeline: '' });
    await engine.putPage('meetings/chat-a', { type: 'note', title: 'Chat A', compiled_truth: 'Chat notes.', timeline: '', frontmatter: {} });
    const fence = (text: string, row: number) => ({ fact: text, entity_slug: 'people/alice-example', visibility: 'world', source: 'fixture', embedding: null,
      valid_from: new Date('2024-03-01T00:00:00Z'), source_markdown_slug: 'meetings/chat-a', row_num: row }) as never;
    await engine.insertFacts([fence('Prefers green tea in the morning.', 1), fence('Owns a small sailing boat.', 2)], { source_id: 'default' });
    await engine.insertFact({ fact: 'Rides a bike to work.', entity_slug: 'people/alice-example', visibility: 'world', source: 'fixture' } as never, { source_id: 'default' });
    for (let i = 1; i <= 5; i++) await engine.insertFact({ fact: `Alice-example note ${i} about planning`, entity_slug: 'people/alice-example', visibility: 'world', source: 'cli:import', embedding: null } as never, { source_id: 'default' });
    await engine.setConfig('trust.agent_activation', 'allow');
    __resetHotMemoryCacheForTests();
    const ctx = { engine, config: { engine: engine.kind }, remote: false, dryRun: false, sourceId: 'default',
      logger: { info() {}, warn() {}, error() {} }, emitNotice: () => {} } as unknown as OperationContext;
    const meta = await getBrainHotMemoryMeta('search', ctx, { ttlMs: 0 });
    const out = JSON.stringify(mask(meta), null, 2);
    writeFileSync(`${process.env.HOT_OUT}/hot-${arm.backend}.json`, out + '\n');
    console.log(`HOT ${arm.backend} facts=${((meta?.brain_hot_memory as { facts?: unknown[] } | undefined)?.facts ?? []).length}`);
  }
}, 120_000);
