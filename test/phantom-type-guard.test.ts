/**
 * Likely duplicates: a page that declares an entity type is only listed next to
 * a page in that type's directory, and short / repetitive names skip the fuzzy
 * tier (name-entropy gate).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { findLikelyDuplicates, hasNameSignal } from '../src/core/entities/resolve.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema();
  await engine.putPage('people/mercury-example', { type: 'person' as never, title: 'Mercury Example', compiled_truth: 'A person.', timeline: '' });
  await engine.putPage('companies/acme-example', { type: 'company' as never, title: 'Acme Example', compiled_truth: 'A company.', timeline: '' });
});
afterAll(async () => { await engine.disconnect(); });

const likely = async (slug: string, type?: string) => (await findLikelyDuplicates(engine, 'default', slug, type)).map(d => d.slug);

describe('findLikelyDuplicates', () => {
  test('a company page is never listed as a duplicate of a person page', async () => {
    expect(await likely('mercury', 'company')).toEqual([]);
    expect(await likely('mercury', 'person')).toEqual(['people/mercury-example']);
    expect(await likely('mercury')).toEqual(['people/mercury-example']);
  });
  test('a person page is never listed as a duplicate of a company page', async () => {
    expect(await likely('acme', 'person')).toEqual([]);
    expect(await likely('acme', 'company')).toEqual(['companies/acme-example']);
  });
  test('name-entropy gate', () => {
    expect(hasNameSignal('ai')).toBe(false);
    expect(hasNameSignal('aaaaaaa')).toBe(false);
    expect(hasNameSignal('acme example')).toBe(true);
    expect(hasNameSignal('mercury')).toBe(true);
  });
});
