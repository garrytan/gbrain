/**
 * BrainEngine parity: a remote read of the belief history returns page and link events only (slice g3, review pass 9 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote read hides, before the limit and the cursor, every event of a
 *    fact, a take, an ontology observation, a hold or a claim, whatever it carries: (1) a sparse fact event with no entity label (a
 *    restore replay's purge, an absent reconcile, a retier with no inputs), (2) a grouped fact event whose count covers members the
 *    label does not name, (3) a world fact a backfill stamped from a page snapshot and the backfill summary of a page, which counts
 *    every retained version. It returns a page or link event only when the page it lies on has the slug the event records now, on
 *    a read of the whole source as well as on a read of one slug (4). Without `remote` every event is answered.
 *  - Regression: pass 9 judged the own subject of a fact event by the labels it carried, so an event that carried none, or a label
 *    for the first member of a group, or a world stamp on a private snapshot, passed; and a page event kept the slug the page held
 *    when it was recorded, which a rename left vacant, or made another page's.
 *  - Why existing coverage misses it: belief-history-remote-foreign-subjects.test.ts gives every fact event its entity label, and no
 *    page event there carries a slug other than the page's own.
 *  - Seam: none. Pages and events are written with typed members; the read is the engine's.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { enableBeliefLedger } from '../../src/core/belief/coverage.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter });
const PUB = '00000000-0000-4000-8000-0000000000d1';
const LT = { open: '00000000-0000-4000-8000-0000000000a1', other: '00000000-0000-4000-8000-0000000000a2', moved: '00000000-0000-4000-8000-0000000000a3' };
const fk = (name: string) => JSON.stringify(['f', `L:${LT.open}`, 2, name, 'world']);
const pk = (lifetime: string) => JSON.stringify(['p', `L:${lifetime}`]);

function event(incarnation: string, ord: number, over: Partial<BeliefEventInsertRow>): BeliefEventInsertRow {
  return {
    event_key: `d1${ord.toString(16).padStart(2, '0')}`, source_id: 'default', source_incarnation: incarnation, page_lifetime: LT.open, slug: 'notes/pl-open', subject_kind: 'fact',
    subject_key: fk(`ord${ord}`), event_type: 'fact.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null,
    value: JSON.stringify({ fact: `claim ${ord}`, entity: `L:${LT.open}` }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ op: 'put_page', label: { subject_slug: 'notes/pl-open' } }), claim_fp: `fp${ord}`, purged: false, redacted_fields: null, ...over,
  };
}

const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };

parityTest('a remote belief history read returns page and link events only, and only on the slug the page holds now', {
  methods: ['putPage', 'getPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const ids: Record<string, number> = {};
  for (const slug of ['notes/pl-open', 'notes/pl-other', 'notes/pl-after']) {
    await engine.putPage(slug, page(slug));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/pl-open', pageId: ids['notes/pl-open']! });
  await engine.mintBeliefLifetime({ lifetime: LT.other, sourceId: 'default', incarnation: inc, slug: 'notes/pl-other', pageId: ids['notes/pl-other']! });
  await engine.mintBeliefLifetime({ lifetime: LT.moved, sourceId: 'default', incarnation: inc, slug: 'notes/pl-after', pageId: ids['notes/pl-after']! });
  await enableBeliefLedger(engine, 'default');

  const published = (ord: number, slug: string, lifetime: string) => event(inc, ord, {
    page_lifetime: lifetime, slug, subject_kind: 'page', subject_key: pk(lifetime), event_type: 'page.published', claim_fp: null,
    value: JSON.stringify({ revision_before: null, revision_after: `rev-${ord}` }), cause: JSON.stringify({ op: 'put_page' }),
  });
  const link = (ord: number, slug: string, lifetime: string) => event(inc, ord, {
    page_lifetime: lifetime, slug, subject_kind: 'link', subject_key: JSON.stringify(['l', `L:${lifetime}`, `L:${LT.other}`, 'mentions', null, null]), event_type: 'link.asserted',
    claim_fp: null, value: JSON.stringify({ link_kind: 'mentions' }),
    cause: JSON.stringify({ op: 'put_page', label: { from: ['default', slug], to: ['default', 'notes/pl-other'] } }),
  });
  await engine.insertBeliefEvents([
    // Read: a page event and a link event on the slug the page holds now.
    published(1, 'notes/pl-open', LT.open),
    link(2, 'notes/pl-open', LT.open),
    // Hidden (1): sparse fact events with no entity label, whatever else they carry.
    event(inc, 3, { subject_key: fk('hide-purge-replay'), event_type: 'fact.purged', value: null, cause: JSON.stringify({ cause: 'restore_replay', request_id: 'rq-1', outcome: 'purged' }) }),
    event(inc, 4, { subject_key: fk('hide-absent'), event_type: 'reconcile', value: null, cause: JSON.stringify({ op: 'reconcile', drift: true, absent: true }) }),
    event(inc, 5, { subject_key: fk('hide-retier-empty'), event_type: 'trust.retiered', value: JSON.stringify({ from: 'owner', to: 'unknown' }), cause: JSON.stringify({ op: 'trust.propagation', inputs: [] }) }),
    // Hidden (2): a group of one fact for two entities, whose count covers both and whose label names the first.
    event(inc, 6, { subject_key: fk('hide-group'), value: JSON.stringify({ fact: 'grouped', count: 2, entity: `L:${LT.open}` }) }),
    // Hidden (3): a world fact a backfill stamped from a snapshot, and the summary of a page's backfill.
    event(inc, 7, { subject_key: fk('hide-backfill-fact'), origin: 'backfill', cause: JSON.stringify({ op: 'backfill', version: 1, at_coverage_start: false, label: { subject_slug: 'notes/pl-open' } }) }),
    event(inc, 8, { subject_kind: 'page', subject_key: pk(LT.open), event_type: 'backfill', claim_fp: null, origin: 'backfill',
      value: JSON.stringify({ backfill_complete: false, versions: 3, reasons: ['fence_parse_warnings'], coverage_start: '2026-01-01T00:00:00.000Z' }),
      cause: JSON.stringify({ op: 'backfill', purge_epoch: 0 }) }),
    // Hidden: a take, an ontology observation, a hold and a claim with their own readable labels.
    event(inc, 9, { subject_kind: 'take', subject_key: JSON.stringify(['t', `L:${LT.open}`, 'hide-take', 0]), event_type: 'take.asserted', claim_fp: null,
      value: JSON.stringify({ claim: 'a take', holder: 'world', kind: 'take' }), cause: JSON.stringify({ op: 'put_page', label: { slug: 'notes/pl-open' } }) }),
    event(inc, 10, { subject_key: JSON.stringify(['o', `L:${LT.open}`, 'hide-ontology', 'vh', null, null]), claim_fp: null }),
    event(inc, 11, { subject_key: JSON.stringify(['h', `L:${LT.open}`, 'fact', 'hide-hold']), event_type: 'trust.held', claim_fp: null, value: JSON.stringify({ value_hash: 'held-text-hash' }), cause: JSON.stringify({ op: 'hold' }) }),
    event(inc, 12, { subject_key: fk('hide-plain'), claim_fp: 'plain-claim' }),
    // Hidden (4): earlier events of a page that was renamed (its lifetime holds the new slug) record the old slug.
    published(13, 'notes/pl-before', LT.moved),
    link(14, 'notes/pl-before', LT.moved),
    // Read: a page event of the same lifetime on the slug it holds now.
    published(15, 'notes/pl-after', LT.moved),
  ]);
  await engine.markBeliefCommits([PUB]);

  // The baseline events the ledger writes for its own pages vary by arm; they are not compared.
  const read = async (over: Record<string, unknown> = {}) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), key: String(r.subject_key), type: String(r.event_type), slug: String(r.slug) }));
  const mine = (rows: Awaited<ReturnType<typeof read>>) => rows.filter(r => r.type !== 'baseline');
  const label = (r: { key: string; type: string; slug: string }) => `${r.type} ${r.slug}`;
  const remote = mine(await read());
  expect(remote.map(label)).toEqual(['page.published notes/pl-open', 'link.asserted notes/pl-open', 'page.published notes/pl-after']);
  expect(JSON.stringify(remote)).not.toMatch(/hide-|plain-claim|held-text-hash|pl-before/);
  // A read of one slug answers the same, and a read of the old slug answers nothing.
  expect(mine(await read({ slug: 'notes/pl-after' })).map(label)).toEqual(['page.published notes/pl-after']);
  expect(mine(await read({ slug: 'notes/pl-before' }))).toEqual([]);
  // One at a time, whatever hidden events lead; a cursor past the last readable event reads nothing.
  const walked: number[] = [];
  let cursor = 0;
  for (let i = 0; i < 40; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    if (one[0]!.type !== 'baseline') walked.push(one[0]!.id);
    cursor = one[0]!.id;
  }
  expect(walked).toEqual(remote.map(r => r.id));
  expect(mine(await read({ afterId: cursor }))).toEqual([]);
  expect(mine(await read({ descending: true })).map(r => r.id)).toEqual([...remote.map(r => r.id)].reverse());
  // Without `remote` every event of the default source is answered.
  const local = await engine.readBeliefHistoryRows({ ...base, remote: false } as never);
  const mineLocal = local.filter(r => String(r.value_hash).startsWith('vh') || String(r.event_key ?? '').startsWith('d1')).length;
  expect(mineLocal).toBe(15);
  return { remote: remote.map(label), walked: walked.length, local: mineLocal };
});
