/**
 * BrainEngine parity: a remote read of the belief history is judged in the read itself (`readBeliefHistoryRows` with `remote`), before
 * the limit and the cursor apply (slice g3, review round 2).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote read answers the events a remote caller may read and no other:
 *    a private event, an event whose claim a later event made private, an event on a private page and a link to a private page take no
 *    place under the limit and move no cursor. A subject key, key list, time window or cursor that holds only hidden events answers
 *    as one that matches nothing, and a limit of 1 pages through the readable events one at a time. Without `remote` the read answers
 *    every event. Take holders come from the query.
 *  - Regression: a read that ignores `remote` (or applies the rule after the limit) answers the hidden events, or an empty page
 *    where a readable event follows them, or, behind a server that filters after the read, a marker that tells a hidden-only
 *    subject from an absent one.
 *  - Why existing coverage misses it: belief-ledger.test.ts reads the raw rows with no caller; served-remote-g1-belief-links.test.ts
 *    reads a handful of rows under a limit that never cuts the hidden ones off.
 *  - Seam: none. Pages and events are written with typed members; the read is the engine's.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { enableBeliefLedger } from '../../src/core/belief/coverage.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter });
const PUB = '00000000-0000-4000-8000-0000000000c1';
const LT = { open: '00000000-0000-4000-8000-0000000000d1', other: '00000000-0000-4000-8000-0000000000d2', hidden: '00000000-0000-4000-8000-0000000000d3' };

function event(incarnation: string, key: string, ord: number, over: Partial<BeliefEventInsertRow>): BeliefEventInsertRow {
  return {
    event_key: key, source_id: 'default', source_incarnation: incarnation, page_lifetime: LT.open, slug: 'notes/bh-open', subject_kind: 'fact',
    subject_key: `fact:${ord}`, event_type: 'fact.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null,
    value: JSON.stringify({ fact: `claim ${ord}` }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ op: 'put_page' }), claim_fp: `fp${ord}`, purged: false, redacted_fields: null, ...over,
  };
}

const link = (from: string, to: string) => ({
  subject_kind: 'link', event_type: 'link.asserted', subject_key: JSON.stringify([`L:${from}`, `L:${to}`, '', 'mentions']),
  value: JSON.stringify({ link_type: 'mentions' }),
});
const take = (holder: string, key: string) => ({ subject_kind: 'take', event_type: 'take.asserted', subject_key: key, value: JSON.stringify({ holder, claim: 'a take' }) });

parityTest('a remote belief history read judges each event before the limit and the cursor, so hidden events leave no trace', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const ids: Record<string, number> = {};
  for (const [slug, fm] of [['notes/bh-open', {}], ['notes/bh-other', {}], ['notes/bh-hidden', { visibility: 'private' }]] as const) {
    await engine.putPage(slug, page(slug, fm));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/bh-open', pageId: ids['notes/bh-open']! });
  await engine.mintBeliefLifetime({ lifetime: LT.other, sourceId: 'default', incarnation: inc, slug: 'notes/bh-other', pageId: ids['notes/bh-other']! });
  await engine.mintBeliefLifetime({ lifetime: LT.hidden, sourceId: 'default', incarnation: inc, slug: 'notes/bh-hidden', pageId: ids['notes/bh-hidden']! });
  await enableBeliefLedger(engine, 'default');
  await wait(60);
  const since = new Date().toISOString();
  await wait(60);
  // Eight hidden events lead: a private event, a world event whose claim a later event made private (and that later event), two events
  // on the private page, a link to the private page, a link that names no lifetime list, and a take of another holder.
  await engine.insertBeliefEvents([
    event(inc, 'ee01', 1, { subject_key: 'fact:hide', visibility: 'private' }),
    event(inc, 'ee02', 2, { subject_key: 'fact:hide', claim_fp: 'fp-moved' }),
    event(inc, 'ee03', 3, { subject_key: 'fact:hide', claim_fp: 'fp-moved', visibility: 'private' }),
    event(inc, 'ee04', 4, { subject_key: 'fact:hide', page_lifetime: LT.hidden, slug: 'notes/bh-hidden' }),
    event(inc, 'ee05', 5, { subject_key: 'fact:hide', page_lifetime: LT.hidden, slug: 'notes/bh-hidden' }),
    event(inc, 'ee06', 6, { ...link(LT.open, LT.hidden), subject_key: JSON.stringify([`L:${LT.open}`, `L:${LT.hidden}`, '', 'mentions']) }),
    event(inc, 'ee07', 7, { ...link(LT.open, LT.other), subject_key: JSON.stringify('hide: not a list') }),
    event(inc, 'ee08', 8, { ...take('eve', 'take:hide') }),
  ]);
  await wait(60);
  const hiddenOnly = new Date().toISOString();
  await wait(60);
  await engine.insertBeliefEvents([
    event(inc, 'ee09', 9, { subject_key: 'fact:seen-a' }),
    event(inc, 'ee0a', 10, { ...link(LT.open, LT.other) }),
    event(inc, 'ee0b', 11, { subject_key: 'fact:seen-b' }),
    event(inc, 'ee0c', 12, { ...take('world', 'take:seen') }),
  ]);
  await engine.markBeliefCommits([PUB]);

  const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
  const read = async (over: Record<string, unknown>) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), kind: String(r.subject_kind), key: String(r.subject_key) }));
  const keys = (rows: Array<{ key: string }>) => rows.map(r => r.key);

  const all = await read({});
  expect(keys(all).filter(k => k.includes('hide'))).toEqual([]);
  expect(all.map(r => r.kind)).toEqual(['page', 'page', 'fact', 'link', 'fact', 'take']);
  // Page one at a time: each page is the next readable event, whatever hidden ones come first, and the cursor is that event's id.
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 8; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(one[0]!.key);
    cursor = one[0]!.id;
  }
  expect(walked).toEqual(keys(all));
  const newest = await read({ limit: 2, descending: true });
  expect(keys(newest)).toEqual([...keys(all)].reverse().slice(0, 2));
  const beforeIt = await read({ limit: 1, descending: true, beforeId: all[2]!.id });
  // A subject key, key list, time window and cursor that hold only hidden events answer as ones that match nothing.
  const hiddenAsks = {
    subjectKey: await read({ limit: 1, subjectKey: 'fact:hide' }),
    subjectKeys: await read({ limit: 1, subjectKeys: ['fact:hide', 'take:hide'] }),
    window: await read({ limit: 1, recordedAfter: since, recordedUntil: hiddenOnly }),
    slug: await read({ limit: 1, slug: 'notes/bh-hidden' }),
    cursor: await read({ limit: 1, afterId: cursor }),
  };
  const absentAsks = {
    subjectKey: await read({ limit: 1, subjectKey: 'fact:absent' }),
    subjectKeys: await read({ limit: 1, subjectKeys: ['fact:absent', 'take:absent'] }),
    window: await read({ limit: 1, recordedAfter: '2999-01-01T00:00:00Z' }),
    slug: await read({ limit: 1, slug: 'notes/bh-absent' }),
    cursor: await read({ limit: 1, afterId: 99_999 }),
  };
  expect(hiddenAsks).toEqual(absentAsks);
  expect(Object.values(hiddenAsks).flat()).toEqual([]);
  // The holders come from the query, and a read with no `remote` answers every event.
  const eve = await read({ takesHolders: ['eve'] });
  const everything = await read({ remote: false });
  expect(keys(eve).filter(k => k.startsWith('take:'))).toEqual(['take:hide']);
  expect(everything.length).toBeGreaterThan(all.length + 8);
  return { all: keys(all), kinds: all.map(r => r.kind), walked, newest: keys(newest), beforeIt, hiddenAsks, absentAsks, eve: keys(eve), hidden: everything.filter(r => r.key.includes('hide')).length };
});
