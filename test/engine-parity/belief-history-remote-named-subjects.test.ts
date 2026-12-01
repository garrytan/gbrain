/**
 * BrainEngine parity: what a remote read of the belief history does with an event that names ANOTHER subject (a hold, a fact or a take)
 * in its key, value or cause (slice g3, review pass 7 follow-up).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote read hides
 *      (1) a `trust.held` event and any event keyed by a hold, whatever the page it is recorded on: its `value_hash` and the `h` part of
 *          its key are an unsalted hash of the held text, and the hold's own privacy is not carried by the event;
 *      (2) an event whose cause or value names a fact or a take key (`inputs[].subject_key`, `replaces`, `replaced_by`, `from_key`),
 *          whoever the subject is: a private fact, a claim a private event also carries, a page the caller may not read, a take of
 *          another holder, and also a fact or a take the caller may read (an event is read only when it names no other subject; the
 *          events that name a readable subject are an accepted loss: test/engine-parity/belief-history-remote-foreign-subjects.test.ts);
 *      (3) an event that is its own fact's but whose key says the fact is private.
 *    Without `remote` the read answers every one of these events, whatever holders (`takesHolders`) the caller reads.
 *  - Since pass 10 a remote read returns page and link events only, so these tests now find no fact, take or hold event at all, even a
 *    plain world fact (the loss: test/engine-parity/belief-history-remote-page-link-only.test.ts). The hiding rules above stay in force
 *    for the page and link events that carry such a key in a cause field.
 *  - Regression: the first grammar read only the page part of a key, so a cause that named a private fact's key (its fingerprint and
 *    visibility), or a take of another holder, passed whenever its page was readable, and a held event carried the hash of held text.
 *  - Why existing coverage misses it: belief-history-remote-read.test.ts names private PAGES in keys and causes, never a private fact,
 *    a take of another holder or a hold.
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
const LT = { open: '00000000-0000-4000-8000-0000000000f1', hidden: '00000000-0000-4000-8000-0000000000f2', quarantined: '00000000-0000-4000-8000-0000000000f3' };
const fkOn = (subject: string, name: string, visibility = 'world') => JSON.stringify(['f', subject, 2, name, visibility]);
const fk = (name: string, visibility = 'world') => fkOn(`L:${LT.open}`, name, visibility);
const tkOn = (subject: string, name: string) => JSON.stringify(['t', subject, name, 0]);
const hk = (kind: string, name: string) => JSON.stringify(['h', `L:${LT.open}`, kind, name]);

function event(incarnation: string, _label: string, ord: number, over: Partial<BeliefEventInsertRow>): BeliefEventInsertRow {
  return {
    event_key: `e0${ord.toString(16).padStart(2, '0')}`, source_id: 'default', source_incarnation: incarnation, page_lifetime: LT.open, slug: 'notes/ns-open', subject_kind: 'fact',
    subject_key: fk(`ord${ord}`), event_type: 'fact.asserted', origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null,
    value: JSON.stringify({ fact: `claim ${ord}` }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ op: 'put_page' }), claim_fp: `fp${ord}`, purged: false, redacted_fields: null, ...over,
  };
}

async function setup(engine: BrainEngine): Promise<string> {
  const ids: Record<string, number> = {};
  for (const [slug, fm] of [['notes/ns-open', {}], ['notes/ns-hidden', { visibility: 'private' }], ['notes/ns-quarantined', { quarantine: 'held for review' }]] as const) {
    await engine.putPage(slug, page(slug, fm));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/ns-open', pageId: ids['notes/ns-open']! });
  await engine.mintBeliefLifetime({ lifetime: LT.hidden, sourceId: 'default', incarnation: inc, slug: 'notes/ns-hidden', pageId: ids['notes/ns-hidden']! });
  await engine.mintBeliefLifetime({ lifetime: LT.quarantined, sourceId: 'default', incarnation: inc, slug: 'notes/ns-quarantined', pageId: ids['notes/ns-quarantined']! });
  await enableBeliefLedger(engine, 'default');
  return inc;
}

const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 100, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
const reader = (engine: BrainEngine) => async (over: Record<string, unknown> = {}) =>
  (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), key: String(r.subject_key), type: String(r.event_type) }));
const named = (rows: Array<{ key: string; type: string }>) => rows.filter(r => !r.key.startsWith('["p"')).map(r => `${r.type} ${r.key}`);

parityTest('a remote belief history read hides a held event and any event keyed by a hold, on a page the caller may read', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const inc = await setup(engine);
  const held = (name: string, kind: string, ord: number, over: Partial<BeliefEventInsertRow> = {}) => event(inc, `eh0${ord}`, ord, {
    subject_kind: kind, subject_key: hk(kind, name), event_type: 'trust.held', value: JSON.stringify({ value_hash: name }), claim_fp: null,
    cause: JSON.stringify({ op: 'put_page', hold: `wh${ord}` }), ...over });
  await engine.insertBeliefEvents([
    held('hash-of-held-fact-text', 'fact', 1),
    held('hash-of-held-take-text', 'take', 2),
    held('hash-of-held-text-on-private-page', 'fact', 3, { visibility: 'private', page_lifetime: LT.hidden, slug: 'notes/ns-hidden' }),
    event(inc, 'eh04', 4, { subject_key: fk('seen-plain') }),
  ]);
  await engine.markBeliefCommits([PUB]);
  const read = reader(engine);
  const remote = await read();
  expect(named(remote)).toEqual([]);
  expect(JSON.stringify(remote)).not.toContain('hash-of-held');
  // A subject key or a window that holds only a held event answers as one that matches nothing, and the cursor passes it.
  expect(await read({ subjectKey: hk('fact', 'hash-of-held-fact-text') })).toEqual([]);
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 10; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(`${one[0]!.type} ${one[0]!.key}`);
    cursor = one[0]!.id;
  }
  expect(named(walked.map(w => ({ key: w.slice(w.indexOf(' ') + 1), type: w.slice(0, w.indexOf(' ')) })))).toEqual(named(remote));
  // Without `remote` the events are all read, as they were.
  const local = (await engine.readBeliefHistoryRows({ ...base, remote: false } as never)).filter(r => String(r.event_type) === 'trust.held');
  expect(local).toHaveLength(3);
  return { remote: named(remote), local: local.length };
});

parityTest('a remote belief history read hides an event whose cause or value names a fact or a take, whoever the subject is', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const inc = await setup(engine);
  const open = `L:${LT.open}`;
  const input = (key: string) => JSON.stringify({ op: 'trust.propagation', inputs: [{ subject_key: key, event_key: 'ab'.repeat(32) }] });
  const retier = (name: string, ord: number, cause: string) => event(inc, `en${ord.toString(16).padStart(2, '0')}`, ord,
    { subject_key: fk(name), event_type: 'trust.retiered', value: JSON.stringify({ from: 'owner', to: 'unknown' }), cause });
  const take = (holder: string, key: string, ord: number) => event(inc, `en${ord.toString(16).padStart(2, '0')}`, ord,
    { subject_kind: 'take', event_type: 'take.asserted', subject_key: key, value: JSON.stringify({ holder, claim: 'a take' }), claim_fp: `tfp${ord}` });
  await engine.insertBeliefEvents([
    // The facts and the takes the causes below name.
    event(inc, 'en01', 1, { subject_key: fk('world-input'), claim_fp: 'world-input' }),
    event(inc, 'en02', 2, { subject_key: fk('private-input', 'private'), claim_fp: 'private-input', visibility: 'private' }),
    event(inc, 'en03', 3, { subject_key: fk('moved-input'), claim_fp: 'moved-input' }),
    event(inc, 'en04', 4, { subject_key: fk('moved-input', 'private'), claim_fp: 'moved-input', visibility: 'private' }),
    take('eve', tkOn(open, 'eve-take'), 5),
    take('world', tkOn(open, 'world-take'), 6),
    // Hidden: the cause names a private fact by its key, a fact whose claim a private event also carries, a fact on a private page, a
    // fact on a quarantined page, a take of another holder, a fact by `replaces` and by `replaced_by`, and a hold.
    retier('hide-private-key', 7, input(fk('private-input', 'private'))),
    retier('hide-moved-claim', 8, input(fk('moved-input'))),
    retier('hide-private-page', 9, input(fkOn(`L:${LT.hidden}`, 'any-claim'))),
    retier('hide-quarantined-page', 10, input(fkOn(`L:${LT.quarantined}`, 'any-claim'))),
    retier('hide-other-holder', 11, input(tkOn(open, 'eve-take'))),
    event(inc, 'en0c', 12, { subject_key: fk('hide-replaces'), cause: JSON.stringify({ op: 'put_page', replaces: fk('private-input', 'private') }) }),
    event(inc, 'en0d', 13, { subject_key: fk('hide-replaced-by'), event_type: 'fact.retracted', value: null, cause: JSON.stringify({ op: 'put_page', replaced_by: fk('moved-input') }) }),
    retier('hide-hold-key', 14, input(hk('fact', 'hash-of-held-text'))),
    event(inc, 'en0f', 15, { subject_key: fk('hide-from-key'), event_type: 'fact.transferred', cause: JSON.stringify({ op: 'put_page', from_key: fkOn(`S:${inc}:notes/ns-quarantined`, 'any-claim') }) }),
    // Hidden too: the cause names a fact no private event carries, on a readable page, and a take of the world holder (an accepted loss).
    retier('seen-world-input', 16, input(fk('world-input'))),
    retier('seen-world-take', 17, input(tkOn(open, 'world-take'))),
    event(inc, 'en12', 18, { subject_key: fk('seen-replaces'), cause: JSON.stringify({ op: 'put_page', replaces: fk('world-input') }) }),
  ]);
  await engine.markBeliefCommits([PUB]);
  const read = reader(engine);
  const leaked = (rows: Array<{ key: string }>) => rows.map(r => r.key).filter(k => k.includes('hide-'));
  const world = await read();
  expect(leaked(world)).toEqual([]);
  expect(named(world).filter(r => r.startsWith('trust.retiered') || r.includes('seen-replaces'))).toEqual([]);
  // The holders come from the query, and a caller who reads eve's takes still reads no event that names one.
  const eve = await read({ takesHolders: ['eve', 'world'] });
  expect(leaked(eve)).toEqual([]);
  expect(eve.map(r => r.key).filter(k => k.includes('seen-'))).toEqual([]);
  expect(JSON.stringify(world)).not.toMatch(/private-input|moved-input|any-claim|eve-take|hash-of-held/);
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 20; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(one[0]!.key);
    cursor = one[0]!.id;
  }
  expect(walked.filter(k => k.includes('hide-'))).toEqual([]);
  expect(walked.filter(k => k.includes('seen-'))).toEqual([]);
  const local = (await engine.readBeliefHistoryRows({ ...base, remote: false } as never)).map(r => String(r.subject_key)).filter(k => k.includes('hide-') || k.includes('seen-'));
  expect(local).toHaveLength(12);
  return { world: named(world), eve: named(eve).filter(r => r.includes('hide-')), walked: walked.length, local: local.length };
});

parityTest('a remote belief history read hides a fact event whose own key says the fact is private, and one whose claim a private event also carries', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const inc = await setup(engine);
  await engine.insertBeliefEvents([
    // A private fact on a readable page, a claim made private later (and the later event), and an event the key of which says private
    // while its column says world (an inconsistent writer is hidden, not trusted).
    event(inc, 'eo01', 1, { subject_key: fk('hide-private', 'private'), visibility: 'private' }),
    event(inc, 'eo02', 2, { subject_key: fk('hide-moved'), claim_fp: 'fp-moved' }),
    event(inc, 'eo03', 3, { subject_key: fk('hide-moved', 'private'), claim_fp: 'fp-moved', visibility: 'private' }),
    event(inc, 'eo04', 4, { subject_key: fk('hide-key-says-private', 'private'), claim_fp: 'fp-key-private' }),
    event(inc, 'eo05', 5, { subject_key: fk('seen-plain') }),
    // The coverage events carry counts over every page of the source and are never read by a remote caller.
    event(inc, 'eo06', 6, { subject_kind: 'coverage', subject_key: JSON.stringify(['coverage']), event_type: 'coverage.complete', page_lifetime: null, slug: '',
      value: null, claim_fp: null, cause: JSON.stringify({ op: 'coverage.complete', run: 'r1', certified: true, pages: 3 }) }),
  ]);
  await engine.markBeliefCommits([PUB]);
  const read = reader(engine);
  const remote = await read();
  expect(named(remote)).toEqual([]);
  expect((await engine.readBeliefHistoryRows({ ...base, remote: false } as never)).filter(r => String(r.subject_key).includes('hide-')).length).toBe(4);
  return { remote: named(remote) };
});
