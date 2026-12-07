/**
 * makeResolver follows merged_into / superseded_by to the live page for a bare
 * name (dir-hint step) and for a path-shaped value (exact step).
 * PGLite in-memory, no embeddings.
 */
import { describe, test, expect, beforeAll, afterAll } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { makeResolver } from '../src/core/link-extraction.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
  const pages: Array<[string, string]> = [
    ['teams/x', 'merged_into: teams/x-abc123'],
    ['teams/x-abc123', ''],
    ['teams/y', 'superseded_by: "[[teams/y-live|Y]]"'],
    ['teams/y-live', ''],
    ['teams/z', 'merged_into: teams/z-gone'],
  ];
  for (const [slug, extra] of pages) {
    await importFromContent(engine, slug, `---\ntype: concept\ntitle: ${slug}\n${extra}\n---\n\nnotes.\n`, { noEmbed: true });
  }
}, 60_000);

afterAll(async () => {
  if (engine) await engine.disconnect();
}, 60_000);

describe('link resolver retirement', () => {
  test('bare name with dir hint follows merged_into', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('X', 'teams')).toBe('teams/x-abc123');
  });
  test('path-shaped value follows superseded_by', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('teams/y')).toBe('teams/y-live');
  });
  test('live page resolves to itself', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('teams/x-abc123')).toBe('teams/x-abc123');
  });
  test('dead-end redirect does not link the retired page', async () => {
    const r = makeResolver(engine, { mode: 'batch' });
    expect(await r.resolve('Z', 'teams')).not.toBe('teams/z');
  });
});
