/**
 * BrainEngine parity: the citation-source predicate reads a soft-deleted page row the same way on every arm.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: citationSourceHidden (persistence/citation-source.ts) reads the named page with
 *    getPage(slug, { sourceId, includeDeleted: true }), then readPageHiddenFromCaller, so a soft-deleted private page
 *    hides from a remote non-reader under a bare slug and under a path slug. A soft-deleted page the caller may read,
 *    and a source that names no page, answer by shape: a path hides, a bare word shows. A Life Chronicle label is
 *    judged by its event page. Postgres and the Rust arm equal PGLite, byte for byte.
 *  - Regression: getPage ran without includeDeleted, so a soft-deleted private page under a bare slug read as
 *    missing and the bare-word rule showed it.
 *  - Why existing coverage misses it: page-guards-direct.test.ts checks the page guard alone, and the MCP tests in
 *    test/hidden-citation-soft-deleted.test.ts run PGLite and Postgres only.
 *  - Seam: none. Real engines with no caller bound, which reads as a remote caller who is not a page reader (the same
 *    default page-guards-direct.test.ts relies on). The harness counts a typed refusal on the Rust arm as a pass, so
 *    the scenario rethrows any error as a plain one: a refusal fails the case.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { citationSourceHidden } from '../../src/core/persistence/citation-source.ts';
import { __resetPrivateVisibilityCacheForTests } from '../../src/core/search/private-visibility.ts';
import { parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const PRIVATE = { visibility: 'private' };
const PAGES: Array<[slug: string, frontmatter: Record<string, unknown>, deleted: boolean]> = [
  ['handbook', PRIVATE, true],
  ['notes/handbook-private', PRIVATE, true],
  ['guide', {}, true],
  ['notes/guide-public', {}, true],
  ['livebare', PRIVATE, false],
  ['notes/live-public', {}, false],
];
const SOURCES = ['handbook', 'notes/handbook-private', 'guide', 'notes/guide-public', 'livebare', 'notes/live-public',
  'meeting', 'notes/never-written', 'life-chronicle:event:handbook', 'life-chronicle:event:guide'];

async function scenario(engine: BrainEngine) {
  __resetPrivateVisibilityCacheForTests();
  for (const [slug, frontmatter] of PAGES) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'fixture', timeline: '', frontmatter }, { sourceId: 'default' });
  for (const [slug, , deleted] of PAGES) if (deleted) await engine.softDeletePage(slug, { sourceId: 'default' });
  // The deleted rows as the predicate reads them: present with includeDeleted, marked deleted, absent without it.
  const rows = [];
  for (const [slug] of PAGES) {
    const withDeleted = await engine.getPage(slug, { sourceId: 'default', includeDeleted: true });
    const live = await engine.getPage(slug, { sourceId: 'default' });
    rows.push({ slug, read: withDeleted?.slug ?? null, deleted: withDeleted?.deleted_at != null, live: live !== null,
      guardHidden: await engine.readPageHiddenFromCaller('default', slug, { policy: 'read' }) });
  }
  const hidden: Record<string, boolean> = {};
  for (const source of SOURCES) hidden[source] = await citationSourceHidden(engine, 'default', source);
  return { rows, hidden };
}

parityTest('a soft-deleted private page hides its citations under bare and path slugs: every arm equals PGLite',
  { methods: ['getPage', 'readPageHiddenFromCaller', 'softDeletePage'], timeout: 120_000 }, async (engine: BrainEngine) => {
    let value: Awaited<ReturnType<typeof scenario>>;
    try { value = await scenario(engine); } catch (error) { throw new Error(`the citation-source read did not serve: ${(error as Error).message}`); }
    expect(value.rows).toEqual([
      { slug: 'handbook', read: 'handbook', deleted: true, live: false, guardHidden: true },
      { slug: 'notes/handbook-private', read: 'notes/handbook-private', deleted: true, live: false, guardHidden: true },
      { slug: 'guide', read: 'guide', deleted: true, live: false, guardHidden: false },
      { slug: 'notes/guide-public', read: 'notes/guide-public', deleted: true, live: false, guardHidden: false },
      { slug: 'livebare', read: 'livebare', deleted: false, live: true, guardHidden: true },
      { slug: 'notes/live-public', read: 'notes/live-public', deleted: false, live: true, guardHidden: false },
    ]);
    expect(value.hidden).toEqual({
      'handbook': true,
      'notes/handbook-private': true,
      'guide': false,
      'notes/guide-public': true,
      'livebare': true,
      'notes/live-public': false,
      'meeting': false,
      'notes/never-written': true,
      'life-chronicle:event:handbook': true,
      'life-chronicle:event:guide': false,
    });
    return value;
  });

const QUARANTINED = { quarantine: { reason: 'junk', detail: 'fixture', assessed_at: '2026-12-01T00:00:00.000Z' } };

async function quarantineScenario(engine: BrainEngine) {
  __resetPrivateVisibilityCacheForTests();
  const pages: Array<[slug: string, deleted: boolean]> = [['quarroot', true], ['notes/quar-path', true], ['quarlive', false], ['notes/quar-live', false]];
  for (const [slug] of pages) await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: 'fixture', timeline: '', frontmatter: QUARANTINED }, { sourceId: 'default' });
  for (const [slug, deleted] of pages) if (deleted) await engine.softDeletePage(slug, { sourceId: 'default' });
  const hidden: Record<string, boolean> = {};
  for (const source of ['quarroot', 'notes/quar-path', 'quarlive', 'notes/quar-live', 'life-chronicle:event:quarroot']) hidden[source] = await citationSourceHidden(engine, 'default', source);
  return hidden;
}

parityTest('a soft-deleted quarantined page hides its citations under bare and path slugs: every arm equals PGLite',
  { methods: ['getPage', 'softDeletePage'], timeout: 120_000 }, async (engine: BrainEngine) => {
    let value: Record<string, boolean>;
    try { value = await quarantineScenario(engine); } catch (error) { throw new Error(`the citation-source read did not serve: ${(error as Error).message}`); }
    expect(value).toEqual({
      'quarroot': true,
      'notes/quar-path': true,
      'quarlive': true,
      'notes/quar-live': true,
      'life-chronicle:event:quarroot': true,
    });
    return value;
  });
