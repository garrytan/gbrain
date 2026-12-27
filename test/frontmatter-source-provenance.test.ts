/**
 * #11576: a bare `source:` provenance value (e.g. `docs`) must not link to
 * an unrelated page by fuzzy title similarity or keyword search, while exact
 * slugs, explicit wikilinks, and historical-flag cache isolation still work.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { extractFrontmatterLinks, extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';

let engine: PGLiteEngine;

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});
afterAll(async () => { await engine.disconnect(); });
beforeEach(async () => { await resetPgliteState(engine); });

async function sourceTargets(value: string, mode: 'batch' | 'live'): Promise<string[]> {
  await engine.putPage('library/docs', { type: 'note', title: 'Docs', compiled_truth: 'Index card for the paper archive of a museum.', frontmatter: {} });
  await engine.putPage('library/real', { type: 'note', title: 'Real', compiled_truth: 'x', frontmatter: {} });
  const resolver = makeResolver(engine, { mode, sourceId: 'default' });
  const { candidates } = await extractPageLinks('docs/guides/setup-one', 'Restart the service.', { source: value }, 'note', resolver);
  return candidates.filter(c => c.linkType === 'source').map(c => c.targetSlug);
}

describe('frontmatter source provenance (#11576)', () => {
  test('bare provenance value resembling a title stays unresolved in batch and live modes', async () => {
    expect(await sourceTargets('docs', 'batch')).toEqual([]);
    expect(await sourceTargets('docs', 'live')).toEqual([]);
  });

  test('an exact slug and an explicit wikilink still resolve', async () => {
    expect(await sourceTargets('library/real', 'batch')).toEqual(['library/real']);
    expect(await sourceTargets('[[Docs]]', 'batch')).toEqual(['library/docs']);
  });

  test('exactOnly cache entry does not collide with normal or historical lookups', async () => {
    await engine.putPage('library/docs', { type: 'note', title: 'Docs', compiled_truth: 'Museum archive index.', frontmatter: {} });
    await engine.putPage('library/old-note', { type: 'note', title: 'Old Note', compiled_truth: 'Superseded', frontmatter: { superseded_by: 'library/new-note' } });
    await engine.putPage('library/new-note', { type: 'note', title: 'New Note', compiled_truth: 'Current', frontmatter: {} });
    const resolver = makeResolver(engine, { mode: 'batch', sourceId: 'default' });
    // Bare source: docs misses via exactOnly, while a non-source fuzzy lookup on the same resolver still finds library/docs.
    const fromSource = await extractPageLinks('notes/a', 'Body.', { source: 'docs' }, 'note', resolver);
    expect(fromSource.candidates.filter(c => c.linkType === 'source')).toEqual([]);
    expect(await resolver.resolve('docs', '')).toBe('library/docs');
    // Historical vs live lookups remain distinct on the same resolver cache.
    expect(await resolver.resolve('library/old-note', undefined, { historical: true })).toBe('library/old-note');
    expect(await resolver.resolve('library/old-note', undefined, { historical: false })).toBe('library/new-note');
    // globalBasename=true must not bypass exactOnly for bare source: provenance
    const viaBasename = await extractFrontmatterLinks('notes/a', 'note', { source: 'docs' }, resolver, true);
    expect(viaBasename.candidates).toEqual([]);
  });
});
