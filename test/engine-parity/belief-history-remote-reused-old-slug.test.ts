/**
 * BrainEngine parity: a remote read of the belief history never returns a rename, so a slug a page held before a rename cannot be tied
 * to the page that holds it now (slice g3, review pass 10 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a source holds a page that was renamed from a slug it held while it was
 *    private to a public slug (the rename event is recorded world, because the managed sync batch takes the visibility of the page after
 *    the move), and an unrelated public page that later took the old slug. A remote read of the whole source, one event at a time
 *    in either direction, returns the page's other events and never the rename, so no read ties the old slug to the page. Without
 *    `remote` the rename is answered.
 *  - Regression: pass 10 read a rename when both its slugs named a page the caller may read now; the old slug of a renamed page names
 *    the unrelated page that took it, so both checks passed and the event tied the formerly private slug to the public page.
 *  - Why existing coverage misses it: belief-history-remote-rename.test.ts leaves the old slug vacant or private; none reuses it.
 *  - Seam: none. Pages and events are written with typed members, in the shape the rename writers append; the read is the engine's.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter });
const PUB = '00000000-0000-4000-8000-0000000000c1';
const LT = { moved: '00000000-0000-4000-8000-0000000000c2', taker: '00000000-0000-4000-8000-0000000000c3' };

const event = (inc: string, ord: number, type: string, value: Record<string, unknown>): BeliefEventInsertRow => ({
  event_key: `c1${ord.toString(16).padStart(2, '0')}`, source_id: 'default', source_incarnation: inc, page_lifetime: LT.moved, slug: 'notes/ru-new', subject_kind: 'page',
  subject_key: JSON.stringify(['p', `L:${LT.moved}`]), event_type: type, origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row', visibility: 'world',
  publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null, value: JSON.stringify(value), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
  cause: JSON.stringify({ op: 'sync_rename' }), claim_fp: null, purged: false, redacted_fields: null,
});

parityTest('a remote belief history read returns no rename, so the slug a page held before a rename, now held by another page, is not tied to the page', {
  methods: ['putPage', 'getPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const ids: Record<string, number> = {};
  // The renamed page holds its public slug now; an unrelated public page took the slug it held while it was private.
  for (const slug of ['notes/ru-new', 'notes/ru-old']) {
    await engine.putPage(slug, page(slug));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.moved, sourceId: 'default', incarnation: inc, slug: 'notes/ru-new', pageId: ids['notes/ru-new']! });
  await engine.mintBeliefLifetime({ lifetime: LT.taker, sourceId: 'default', incarnation: inc, slug: 'notes/ru-old', pageId: ids['notes/ru-old']! });
  await engine.insertBeliefEvents([
    event(inc, 1, 'page.published', { revision_before: null, revision_after: 'rev-1' }),
    event(inc, 2, 'page.renamed', { old_slug: 'notes/ru-old', new_slug: 'notes/ru-new' }),
    event(inc, 3, 'page.published', { revision_before: 'rev-1', revision_after: 'rev-2' }),
  ]);
  await engine.markBeliefCommits([PUB]);

  const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
  const read = async (over: Record<string, unknown>) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), type: String(r.event_type), text: JSON.stringify([r.value, r.cause, r.slug]) }));
  const all = await read({});
  expect(all.map(r => r.type)).toEqual(['page.published', 'page.published']);
  expect(JSON.stringify(all)).not.toContain('ru-old');
  // One event at a time, in both directions, and by the slug of the page: the rename is never found and leaves no gap.
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 8; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(one[0]!.type);
    cursor = one[0]!.id;
  }
  const newest = await read({ limit: 1, descending: true });
  const bySlug = await read({ slug: 'notes/ru-new' });
  const byOldSlug = await read({ slug: 'notes/ru-old' });
  expect({ walked, newest: newest.map(r => r.type), bySlug: bySlug.map(r => r.type), byOldSlug: byOldSlug.map(r => r.type) }).toEqual({
    walked: ['page.published', 'page.published'], newest: ['page.published'], bySlug: ['page.published', 'page.published'], byOldSlug: [],
  });
  // A caller that reads locally sees the rename.
  const local = (await engine.readBeliefHistoryRows({ ...base, remote: false } as never)).filter(r => r.event_type === 'page.renamed').length;
  expect(local).toBe(1);
  return { all: all.map(r => r.type), walked, newest: newest.map(r => r.type), local };
});
