import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { sourceBasenameIndex } from '../src/core/persistence/links-preparation.ts';
import { registerEngineView } from '../src/core/persistence/switches.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('topics/known', { type: 'concept', title: 'Known', compiled_truth: 'Known body.', timeline: '' });
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#11931: sourceBasenameIndex keys WeakMap via engineKey(engine)', () => {
  test('distinct registered views of the same engine reuse the basename index cache without full slug re-reads', async () => {
    const view1 = registerEngineView(Object.create(engine) as BrainEngine, engine);
    const view2 = registerEngineView(Object.create(engine) as BrainEngine, engine);

    const spy = spyOn(engine, 'executeRaw');
    try {
      const idx1 = await sourceBasenameIndex(view1, 'default');
      expect(idx1.get('known')).toEqual(['topics/known']);
      const fullAfterFirst = spy.mock.calls.filter(([sql]) => String(sql).includes('AS slugs FROM pages')).length;
      expect(fullAfterFirst).toBe(1);

      const idx2 = await sourceBasenameIndex(view2, 'default');
      expect(idx2.get('known')).toEqual(['topics/known']);
      const fullAfterSecond = spy.mock.calls.filter(([sql]) => String(sql).includes('AS slugs FROM pages')).length;
      expect(fullAfterSecond).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });
});
