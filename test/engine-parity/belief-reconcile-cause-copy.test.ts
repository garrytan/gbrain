/**
 * BrainEngine parity: a remote read of the belief history hides a reconcile event whose cause copies another event (slice g3, review
 * pass 13).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote read hides a `reconcile` event of a readable page whose cause
 *    names the id (`prior_event`) or the time (`uncertified_from`) of the newest event of its stream, which can be the event of a
 *    private fact. A reconcile event whose cause names neither is read as it is. Without `remote` every one of these events is answered.
 *  - Regression: the event table listed both cause fields as the event's own content, so a remote read returned the id and the
 *    recorded time of a private fact event.
 *  - Why existing coverage misses it: belief-event-writers-guard.test.ts drives the reconcile writer and checks that each cause field
 *    is listed, and belief-event-table-classes.test.ts that a field naming another subject is `foreign`; neither reads a reconcile event
 *    as a remote caller, and the table named no field of it a copy of another event.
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
const PUB = '00000000-0000-4000-8000-0000000000e1';
const LT = { open: '00000000-0000-4000-8000-0000000000f1', hidden: '00000000-0000-4000-8000-0000000000f2', away: '00000000-0000-4000-8000-0000000000f3' };
const fkOn = (subject: string, name: string, visibility = 'world') => JSON.stringify(['f', subject, 2, name, visibility]);
const fk = (name: string) => fkOn(`L:${LT.open}`, name);

function event(incarnation: string, ord: number, over: Partial<BeliefEventInsertRow>): BeliefEventInsertRow {
  return {
    event_key: `e1${ord.toString(16).padStart(2, '0')}`, source_id: 'default', source_incarnation: incarnation, page_lifetime: LT.open, slug: 'notes/fs-open', subject_kind: 'fact',
    subject_key: fk(`ord${ord}`), event_type: 'fact.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null,
    value: JSON.stringify({ fact: `claim ${ord}` }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ op: 'put_page' }), claim_fp: `fp${ord}`, purged: false, redacted_fields: null, ...over,
  };
}

const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };

parityTest('a remote belief history read hides a reconcile event whose cause copies the id or the time of another event', {
  methods: ['putPage', 'getPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  await engine.putPage('notes/fs-open', page('notes/fs-open'));
  const pageId = (await engine.getPage('notes/fs-open'))!.id;
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/fs-open', pageId });
  await enableBeliefLedger(engine, 'default');
  const reconcile = (ord: number, cause: Record<string, unknown>) => event(inc, ord, {
    subject_kind: 'page', subject_key: JSON.stringify(['p', `L:${LT.open}`]), event_type: 'reconcile', origin: 'reconcile', claim_fp: null,
    value: JSON.stringify({ revision_after: 2, full_set: true }), cause: JSON.stringify({ op: 'reconcile', drift: true, ...cause }),
  });
  await engine.insertBeliefEvents([
    // The newest event of the stream before the reconciles: a fact event a remote read never returns.
    event(inc, 1, { subject_key: fk('private-claim'), claim_fp: 'private-claim', visibility: 'private' }),
    reconcile(2, { prior_event: 1, uncertified_from: '2026-01-02T03:04:05.000Z' }),
    reconcile(3, { prior_event: 1 }),
    reconcile(4, { uncertified_from: '2026-01-02T03:04:05.000Z' }),
    reconcile(5, {}),
  ]);
  await engine.markBeliefCommits([PUB]);

  const read = async (over: Record<string, unknown> = {}) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).filter(r => r.event_type === 'reconcile');
  const remote = await read();
  expect(remote.map(r => (typeof r.cause === 'string' ? JSON.parse(r.cause) : r.cause))).toEqual([{ op: 'reconcile', drift: true }]);
  expect(JSON.stringify(remote, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toMatch(/prior_event|uncertified_from|2026-01-02/);
  const local = await read({ remote: false });
  expect(local).toHaveLength(4);
  return { remote: remote.length, local: local.length };
});
