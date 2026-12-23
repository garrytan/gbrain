/**
 * BrainEngine parity: the single-page read a page save uses to keep the labels already on the page (`readLivePageFrontmatter`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm, the read returns a live page's stored type and frontmatter,
 *    and null for a missing or deleted page or one of another source.
 *  - Regression: a save that reads null for a live page would drop the reader list or `visibility` already on it.
 *  - Why existing coverage misses it: the other engine-parity files don't call this member.
 */
import { expect } from 'bun:test';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const page = (mark: string) => ({ type: 'note' as const, title: mark, compiled_truth: `body ${mark}`, frontmatter: { visibility: 'private', mark } });

parityTest('the single-page read returns a live page\'s stored type and frontmatter, and null for a missing or deleted page', { methods: ['readLivePageFrontmatter', 'putPage', 'softDeletePage'] }, async (engine, backend) => {
  await createSource(engine, backend, 'other');
  await engine.putPage('notes/open', page('open'));
  await engine.putPage('notes/elsewhere', page('elsewhere'), { sourceId: 'other' });
  await engine.putPage('notes/gone', page('gone'));
  await engine.softDeletePage('notes/gone');
  const open = await engine.readLivePageFrontmatter('default', 'notes/open');
  const gone = await engine.readLivePageFrontmatter('default', 'notes/gone');
  const missing = await engine.readLivePageFrontmatter('default', 'notes/never');
  const elsewhere = await engine.readLivePageFrontmatter('default', 'notes/elsewhere');
  expect(open?.type).toBe('note');
  expect(open?.frontmatter).toMatchObject({ mark: 'open', visibility: 'private' });
  expect(gone).toBeNull();
  expect(missing).toBeNull();
  expect(elsewhere).toBeNull();
  return { open: open?.frontmatter?.mark, gone, missing, elsewhere };
});
