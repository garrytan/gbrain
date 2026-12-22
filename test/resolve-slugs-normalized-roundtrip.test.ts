import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resolveSlugs as rustResolveSlugs } from '../src/core/rust-engine/store-members/pages.ts';
import type { StoreBrain } from '../src/core/rust-engine/store.ts';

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

  test('Rust store adapter resolveSlugs matches SQL normalized exact-match parity without collapsing bare names or fuzzy misses', async () => {
    const slugs = ['projets/été-à-nîmes', 'people/bo', 'people/bo-1', 'people/bo-2', 'people/noexact-1'];
    const brain = {
      async resolveSlugs(partial: string): Promise<string[]> {
        if (slugs.includes(partial)) return [partial];
        const lower = partial.toLowerCase();
        return slugs.filter((s) => s.toLowerCase().includes(lower)).slice(0, 5);
      },
    } as unknown as StoreBrain;

    const nfd = 'projets/été-à-nîmes'.normalize('NFD');
    expect(await rustResolveSlugs(brain, nfd)).toEqual(['projets/été-à-nîmes']);
    expect(await rustResolveSlugs(brain, 'People/Bo')).toEqual(['people/bo']);
    expect(await rustResolveSlugs(brain, 'People/NoExact')).toEqual(['people/noexact-1']);
    const bare = await rustResolveSlugs(brain, 'Bo');
    expect(bare.length).toBeGreaterThan(1);
    await expect(rustResolveSlugs(brain, 'people/missing')).rejects.toThrow(/trigram matching/);
  });
});
