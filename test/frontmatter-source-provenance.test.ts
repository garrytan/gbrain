/**
 * #11576: a bare `source:` provenance value (e.g. the inferred `docs`) must
 * not be linked to an unrelated page by title similarity or keyword search.
 */
import { describe, test, expect, beforeAll, afterAll, beforeEach } from 'bun:test';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { extractPageLinks, makeResolver } from '../src/core/link-extraction.ts';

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

describe('frontmatter source provenance', () => {
  test('bare provenance value resembling a title stays unresolved', async () => {
    expect(await sourceTargets('docs', 'batch')).toEqual([]);
    expect(await sourceTargets('docs', 'live')).toEqual([]);
  });
  test('an exact slug still links', async () => {
    expect(await sourceTargets('library/real', 'batch')).toEqual(['library/real']);
  });
});
