/**
 * #10486: atom discovery took only the newest pages, so a backlog larger than
 * one drain never reached its oldest pages. A limited batch now holds an
 * oldest-first share beside the newest.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { discoverExtractablePages } from '../src/core/cycle/extract-atoms.ts';

let engine: PGLiteEngine;
beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const prose = (n: string) => `A durable decision about ${n}, recorded in prose with context. `.repeat(12);
  for (let i = 1; i <= 6; i++) {
    await engine.putPage(`meetings/m${i}`, { type: 'meeting', title: `M${i}`, compiled_truth: prose(`m${i}`) } as never);
    await engine.executeRaw('UPDATE pages SET updated_at = $1::timestamptz WHERE slug = $2', [`2026-0${i}-01T00:00:00Z`, `meetings/m${i}`]);
  }
}, 60_000);
afterAll(async () => { await engine.disconnect(); });

test('a limited batch takes the newest half and the oldest half, newest first in each pair', async () => {
  const slugs = (await discoverExtractablePages(engine, 'default', undefined, 4)).map(p => p.slug);
  expect(slugs).toEqual(['meetings/m6', 'meetings/m1', 'meetings/m5', 'meetings/m2']);
});

test('an odd limit gives the extra slot to the newest pages', async () => {
  const slugs = (await discoverExtractablePages(engine, 'default', undefined, 3)).map(p => p.slug);
  expect(slugs).toEqual(['meetings/m6', 'meetings/m1', 'meetings/m5']);
});

test('a limit past the backlog returns every page once', async () => {
  const slugs = (await discoverExtractablePages(engine, 'default', undefined, 50)).map(p => p.slug);
  expect([...slugs].sort()).toEqual(['meetings/m1', 'meetings/m2', 'meetings/m3', 'meetings/m4', 'meetings/m5', 'meetings/m6']);
});
