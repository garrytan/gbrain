import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { ensureFactsFtsIndex } from '../src/core/facts/fts-index.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
}, 120_000);
afterAll(async () => { await engine.disconnect(); });

test('a competing build cannot supply another language to a swap', async () => {
  const version = 237;
  await ensureFactsFtsIndex(engine, { version, lang: 'english' });
  const definition = async () => {
    const [row] = await engine.executeRaw<{ def: string }>(
      "SELECT pg_get_indexdef(to_regclass('idx_facts_fts')) AS def");
    return row.def;
  };
  const build = (lang: string) => {
    let resume!: () => void, ready!: () => void;
    const paused = new Promise<void>(resolve => { resume = resolve; });
    const built = new Promise<void>(resolve => { ready = resolve; });
    const outcome = ensureFactsFtsIndex(engine, {
      lang, version,
      async onStep(step) {
        if (step === 'built') { ready(); await paused; }
      },
    }).catch(() => 'refused').finally(ready);
    return { built, resume, outcome };
  };
  const first = build('simple');
  await first.built;
  const second = build('french');
  await second.built;
  first.resume();
  const a = await first.outcome;
  const afterFirst = await definition();
  second.resume();
  const b = await second.outcome;
  const afterSecond = await definition();
  const language = (def: string) => def.match(/'([a-z]+)'::regconfig/)?.[1];
  expect([a, language(afterFirst), b, language(afterSecond)])
    .toEqual(['refused', 'english', 'swapped', 'french']);
  expect(await ensureFactsFtsIndex(engine, { version, lang: 'simple' })).toBe('swapped');
  expect(await definition()).toContain("'simple'::regconfig");
});
