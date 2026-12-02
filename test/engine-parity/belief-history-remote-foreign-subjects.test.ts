/**
 * BrainEngine parity: a remote read of the belief history returns an event only when it names no subject other than its own
 * (slice g3, review pass 8 follow-up; pass 11 hid every rename).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote read hides, before the limit and the cursor,
 *      (1) an event whose cause names an ontology fact key (`inputs[].subject_key`),
 *      (2) an event whose cause names a fact key of a claim another source holds private, or a fact whose own event names a private
 *          independent entity page,
 *      (3) an event whose cause names another fact by `replaces` (a fence that widened a private fact to world leaves such an event),
 *      (4) a `redaction.released` event, which carries the hash of released text with no claim fingerprint or entity label,
 *      (5) every `trust.retiered` bulk summary event,
 *      (6) every `page.renamed` event, even one whose two slugs name pages the caller may read now,
 *      (7) a `trust.contested` event of a fact, which carries no label of the fact's independent entity.
 *    The same read answers the page's own publication and no fact event at all (a remote read returns page and link events only, so even
 *    a fact event about its own subject alone is hidden). Without `remote` every one of these events is answered.
 *  - Regression (kept from pass 8, still in force): pass 8 judged each named subject at its own visibility, one kind at a time; an ontology key, a released hash, a
 *    claim another source holds private, an independent entity page, a bulk summary and a vacant old slug each stayed outside it.
 *  - Why existing coverage misses it: belief-history-remote-named-subjects.test.ts names facts and takes of the event's own source
 *    and no ontology key, release, summary, vacant rename or second source.
 *  - Seam: none. Pages and events are written with typed members; the read is the engine's.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { enableBeliefLedger } from '../../src/core/belief/coverage.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter });
const PUB = '00000000-0000-4000-8000-0000000000e1';
const LT = { open: '00000000-0000-4000-8000-0000000000f1', hidden: '00000000-0000-4000-8000-0000000000f2', away: '00000000-0000-4000-8000-0000000000f3' };
const fkOn = (subject: string, name: string, visibility = 'world') => JSON.stringify(['f', subject, 2, name, visibility]);
const fk = (name: string) => fkOn(`L:${LT.open}`, name);

function event(incarnation: string, ord: number, over: Partial<BeliefEventInsertRow>): BeliefEventInsertRow {
  return {
    source_id: 'default', event_key: `e1${ord.toString(16).padStart(2, '0')}`, source_incarnation: incarnation, page_lifetime: LT.open, slug: 'notes/fs-open', subject_kind: 'fact',
    event_type: 'fact.asserted', subject_key: fk(`ord${ord}`), origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null,
    value: JSON.stringify({ fact: `claim ${ord}` }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ op: 'put_page' }), claim_fp: `fp${ord}`, purged: false, redacted_fields: null, ...over,
  };
}

const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };

parityTest('a remote belief history read returns only events that name no subject other than their own', {
  methods: ['putPage', 'getPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'other');
  const ids: Record<string, number> = {};
  for (const [slug, fm, sourceId] of [
    ['notes/fs-open', {}, 'default'], ['notes/fs-private', { visibility: 'private' }, 'default'], ['notes/fs-old', {}, 'default'], ['notes/fs-new', {}, 'default'],
    ['notes/fs-away', {}, 'other'],
  ] as const) {
    await engine.putPage(slug, page(slug, fm), { sourceId });
    ids[slug] = (await engine.getPage(slug, { sourceId }))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  const otherInc = (await engine.readLedgerSource('other'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/fs-open', pageId: ids['notes/fs-open']! });
  await engine.mintBeliefLifetime({ lifetime: LT.hidden, sourceId: 'default', incarnation: inc, slug: 'notes/fs-private', pageId: ids['notes/fs-private']! });
  await engine.mintBeliefLifetime({ lifetime: LT.away, sourceId: 'other', incarnation: otherInc, slug: 'notes/fs-away', pageId: ids['notes/fs-away']! });
  await enableBeliefLedger(engine, 'default');

  const retier = (ord: number, name: string, subjectKey: string) => event(inc, ord, {
    subject_key: fk(name), event_type: 'trust.retiered', value: JSON.stringify({ from: 'owner', to: 'unknown' }),
    cause: JSON.stringify({ op: 'trust.propagation', inputs: [{ subject_key: subjectKey, event_key: 'ab'.repeat(32) }] }),
  });
  const rename = (ord: number, value: Record<string, unknown>) => event(inc, ord, {
    subject_kind: 'page', subject_key: JSON.stringify(['p', `L:${LT.open}`]), event_type: 'page.renamed', value: JSON.stringify(value),
    cause: JSON.stringify({ op: 'sync_rename' }), claim_fp: null,
  });
  await engine.insertBeliefEvents([
    // An independent fact: its own event names a private page as its entity, so a read of that event is hidden.
    event(inc, 1, { subject_key: fk('ind-claim'), claim_fp: 'ind-claim', value: JSON.stringify({ fact: 'independent', entity: `L:${LT.hidden}` }) }),
    // Hidden: a fact event about its own subject alone (a remote read returns page and link events only).
    event(inc, 2, { subject_key: fk('plain-world'), claim_fp: 'plain-world' }),
    // Hidden: (1) an ontology key, (2) a claim another source holds private, (2) a fact whose own entity is private, (3) `replaces`.
    retier(3, 'hide-ontology', JSON.stringify(['o', `L:${LT.open}`, 'dimension-name', 'unsalted-value-hash', null, null])),
    retier(5, 'hide-cross-source', fkOn(`L:${LT.away}`, 'cross-claim')),
    retier(6, 'hide-independent-entity', fk('ind-claim')),
    event(inc, 10, { subject_key: fk('hide-fence'), cause: JSON.stringify({ op: 'put_page', replaces: fk('plain-world') }) }),
    // Hidden: (4) a release, which carries a hash of released text and no claim fingerprint.
    event(inc, 4, { subject_key: fk('hide-release'), event_type: 'redaction.released', claim_fp: null,
      value: JSON.stringify({ releases: [{ field: 'fact', purge_request: 'pr-1', released_hash: 'released-hash-1' }] }), cause: JSON.stringify({ op: 'purge_release', released_by: 'owner' }) }),
    // Hidden: (5) a bulk summary on a readable page.
    event(inc, 7, { subject_kind: 'page', subject_key: JSON.stringify(['p', `L:${LT.open}`]), event_type: 'trust.retiered', claim_fp: null,
      value: JSON.stringify({ summary: true, subjects: 3, to: { unknown: 3 } }), cause: JSON.stringify({ op: 'trust_backfill', manifest: true }) }),
    // Hidden: (6) a vacant old slug, one a private page holds, and one whose both slugs name readable pages.
    rename(8, { old_slug: 'notes/fs-gone', new_slug: 'notes/fs-open' }),
    rename(9, { old_slug: 'notes/fs-private', new_slug: 'notes/fs-open' }),
    rename(12, { old_slug: 'notes/fs-old', new_slug: 'notes/fs-new' }),
    // Read: the publication of the readable page.
    event(inc, 13, { subject_kind: 'page', subject_key: JSON.stringify(['p', `L:${LT.open}`]), event_type: 'page.published', claim_fp: null,
      value: JSON.stringify({ revision_before: 1, revision_after: 2 }) }),
    // Hidden: (7) a contested event of the independent fact.
    event(inc, 11, { subject_key: fk('ind-claim'), event_type: 'trust.contested', value: null, claim_fp: 'ind-claim', cause: JSON.stringify({ op: 'contest' }) }),
  ]);
  // The claim another source holds private.
  await engine.insertBeliefEvents([
    event(otherInc, 1, { event_key: 'e1ff', source_id: 'other', page_lifetime: LT.away, slug: 'notes/fs-away', subject_key: fkOn(`L:${LT.away}`, 'cross-claim', 'private'),
      visibility: 'private', claim_fp: 'cross-claim' }),
  ]);
  await engine.markBeliefCommits([PUB]);

  // The baseline events the ledger writes for its own pages vary by arm; they are about their own page alone and are not compared.
  const read = async (over: Record<string, unknown> = {}) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), key: String(r.subject_key), type: String(r.event_type), value: r.value }));
  const mine = (rows: Awaited<ReturnType<typeof read>>) => rows.filter(r => r.type !== 'baseline');
  const label = (r: { key: string; type: string; value: unknown }) => {
    const v = typeof r.value === 'string' ? JSON.parse(r.value) : r.value;
    return r.type === 'page.renamed' ? `${r.type} ${(v as { old_slug: string }).old_slug}` : `${r.type} ${r.key.includes('hide-') ? 'HIDDEN ' : ''}${r.key}`;
  };
  const remote = mine(await read());
  expect(remote.map(label)).toEqual([`page.published ${JSON.stringify(['p', `L:${LT.open}`])}`]);
  expect(JSON.stringify(remote)).not.toMatch(/unsalted-value-hash|released-hash-1|cross-claim|dimension-name|ind-claim|fs-gone|fs-old/);
  // One at a time, whatever hidden events lead; a cursor past the last readable event reads nothing.
  const walked: number[] = [];
  let cursor = 0;
  for (let i = 0; i < 20; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    if (one[0]!.type !== 'baseline') walked.push(one[0]!.id);
    cursor = one[0]!.id;
  }
  expect(walked).toEqual(remote.map(r => r.id));
  expect(await read({ afterId: cursor })).toEqual([]);
  expect(mine(await read({ afterId: cursor }))).toEqual([]);
  // Descending reads the same event.
  expect(mine(await read({ descending: true })).map(r => r.id)).toEqual([...remote.map(r => r.id)].reverse());
  // Without `remote` every event of the default source is answered.
  const local = await engine.readBeliefHistoryRows({ ...base, remote: false } as never);
  const mineLocal = local.filter(r => String(r.value_hash).startsWith('vh')).length;
  expect(mineLocal).toBe(13);
  return { remote: remote.map(label), walked: walked.length, local: mineLocal };
});
