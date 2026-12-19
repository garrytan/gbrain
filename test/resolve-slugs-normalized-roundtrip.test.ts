import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const page = { type: 'concept' as const, title: 'Zzz', compiled_truth: 'body', timeline: '' };
let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  await engine.putPage('projets/été-à-nîmes', page);
  await engine.putPage('people/bo', { ...page, title: 'Qqq' });
  for (let i = 1; i <= 6; i++) await engine.putPage(`people/bo-${i}`, { ...page, title: `Bo ${i}` });
});

afterAll(async () => {
  await engine.disconnect();
});

describe('resolveSlugs on normalized spelling', () => {
  test('NFD spelling resolves to the stored NFC slug', async () => {
    const nfd = 'projets/été-à-nîmes'.normalize('NFD');
    expect(await engine.resolveSlugs(nfd)).toEqual(['projets/été-à-nîmes']);
  });

  test('capitalised slug resolves to the exact page, not fuzzy neighbours', async () => {
    expect(await engine.resolveSlugs('People/Bo')).toEqual(['people/bo']);
  });
});
