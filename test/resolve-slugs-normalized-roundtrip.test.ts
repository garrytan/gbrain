import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

let engine: PGLiteEngine;
const basePage = { type: 'concept' as const, title: 'Zzz', compiled_truth: 'body', timeline: '' };

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('projets/été-à-nîmes', basePage);
  await engine.putPage('people/bo', { ...basePage, title: 'Qqq' });
  for (let i = 1; i <= 6; i++) {
    await engine.putPage(`people/bo-${i}`, { ...basePage, title: `Bo ${i}` });
  }
}, 120_000);

afterAll(async () => {
  await engine.disconnect();
});

describe('#11938: resolveSlugs retries exact lookup with NFC / normalizeSlug on slash-bearing paths', () => {
  test('resolves NFD and mixed-case slash-bearing slug to stored normalized slug while keeping bare name fuzzy', async () => {
    const nfd = 'projets/été-à-nîmes'.normalize('NFD');
    expect(await engine.resolveSlugs(nfd)).toEqual(['projets/été-à-nîmes']);
    expect(await engine.resolveSlugs('People/Bo')).toEqual(['people/bo']);
    // Bare name without slash stays fuzzy (not lowercased to exact match)
    const bare = await engine.resolveSlugs('Bo');
    expect(bare.length).toBeGreaterThan(1);
  });

});
