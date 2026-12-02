/**
 * BrainEngine parity: a remote read of the belief history is judged in the read itself (`readBeliefHistoryRows` with `remote`), before
 * the limit and the cursor apply (slice g3, review round 2).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every arm (PGLite, Postgres, the Rust arms) a remote read answers the events a remote caller may read and no other:
 *    a private event, an event whose claim a later event made private, an event on a private page and a link to a private page take no
 *    place under the limit and move no cursor. A subject key, key list, time window or cursor that holds only hidden events answers
 *    as one that matches nothing, and a limit of 1 pages through the readable events one at a time. Without `remote` the read answers
 *    every event. Take holders come from the query. With `grantedSources`, a link whose endpoint or origin page (by lifetime or by slug)
 *    lies in a source outside them is hidden too, before the limit and the cursor.
 *  - Since pass 10 a remote read returns page and link events only: every fact and take below is hidden, even a plain world one, and
 *    the tests keep their hidden events (they must stay hidden) and read only links and page events (belief-history-remote-page-link-only).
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
import { createSource, parityArms } from './harness.ts';

const { parityTest } = parityArms(testBackends());

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
const page = (title: string, frontmatter: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth: `${title}.`, timeline: '', frontmatter });
const PUB = '00000000-0000-4000-8000-0000000000c1';
const LT = { open: '00000000-0000-4000-8000-0000000000d1', other: '00000000-0000-4000-8000-0000000000d2', hidden: '00000000-0000-4000-8000-0000000000d3', away: '00000000-0000-4000-8000-0000000000d4' };
const PUB_GRANT = '00000000-0000-4000-8000-0000000000c2';
/** A fact key and a take key as the writers make them (belief/keys.ts factKey, takeKey), over a page lifetime or a slug ref. */
const fk = (name: string, subject = `L:${LT.open}`) => JSON.stringify(['f', subject, 2, name, 'world']);
const tk = (name: string) => JSON.stringify(['t', `L:${LT.open}`, name, 0]);

function event(incarnation: string, key: string, ord: number, over: Partial<BeliefEventInsertRow>): BeliefEventInsertRow {
  return {
    event_key: key, source_id: 'default', source_incarnation: incarnation, page_lifetime: LT.open, slug: 'notes/bh-open', subject_kind: 'fact',
    event_type: 'fact.asserted', subject_key: fk(`ord${ord}`), origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row',
    visibility: 'world', publication_id: PUB, ord, source_time: null, valid_from: null, valid_until: null,
    value: JSON.stringify({ fact: `claim ${ord}` }), value_hash: `vh${ord}`, prior_hash: null, state_hash: `sh${ord}`,
    cause: JSON.stringify({ op: 'put_page' }), claim_fp: `fp${ord}`, purged: false, redacted_fields: null, ...over,
  };
}

const link = (from: string, to: string) => ({
  subject_kind: 'link', event_type: 'link.asserted', subject_key: JSON.stringify(['l', `L:${from}`, `L:${to}`, 'mentions', null, null]),
  value: JSON.stringify({ link_kind: 'mentions' }),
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
    event(inc, 'ee01', 1, { subject_key: fk('hide'), visibility: 'private' }),
    event(inc, 'ee02', 2, { subject_key: fk('hide'), claim_fp: 'fp-moved' }),
    event(inc, 'ee03', 3, { subject_key: fk('hide'), claim_fp: 'fp-moved', visibility: 'private' }),
    event(inc, 'ee04', 4, { subject_key: fk('hide'), page_lifetime: LT.hidden, slug: 'notes/bh-hidden' }),
    event(inc, 'ee05', 5, { subject_key: fk('hide'), page_lifetime: LT.hidden, slug: 'notes/bh-hidden' }),
    event(inc, 'ee06', 6, { ...link(LT.open, LT.hidden) }),
    event(inc, 'ee07', 7, { ...link(LT.open, LT.other), subject_key: JSON.stringify('hide: not a list') }),
    event(inc, 'ee08', 8, { ...take('eve', tk('hide')) }),
  ]);
  await wait(60);
  const hiddenOnly = new Date().toISOString();
  await wait(60);
  await engine.insertBeliefEvents([
    event(inc, 'ee09', 9, { subject_key: fk('seen-a') }),
    event(inc, 'ee0a', 10, { ...link(LT.open, LT.other) }),
    event(inc, 'ee0b', 11, { subject_key: fk('seen-b') }),
    event(inc, 'ee0c', 12, { ...take('world', tk('seen')) }),
  ]);
  await engine.markBeliefCommits([PUB]);

  const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
  const read = async (over: Record<string, unknown>) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), kind: String(r.subject_kind), key: String(r.subject_key) }));
  const keys = (rows: Array<{ key: string }>) => rows.map(r => r.key);

  const all = await read({});
  expect(keys(all).filter(k => k.includes('hide'))).toEqual([]);
  // A fact and a take are never read remotely (only page and link events are): the two readable facts and the take of `world` are hidden too.
  expect(all.map(r => r.kind)).toEqual(['page', 'page', 'link']);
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
    subjectKey: await read({ limit: 1, subjectKey: fk('hide') }),
    subjectKeys: await read({ limit: 1, subjectKeys: [fk('hide'), tk('hide')] }),
    window: await read({ limit: 1, recordedAfter: since, recordedUntil: hiddenOnly }),
    slug: await read({ limit: 1, slug: 'notes/bh-hidden' }),
    cursor: await read({ limit: 1, afterId: cursor }),
  };
  const absentAsks = {
    subjectKey: await read({ limit: 1, subjectKey: fk('absent') }),
    subjectKeys: await read({ limit: 1, subjectKeys: [fk('absent'), tk('absent')] }),
    window: await read({ limit: 1, recordedAfter: '2999-01-01T00:00:00Z' }),
    slug: await read({ limit: 1, slug: 'notes/bh-absent' }),
    cursor: await read({ limit: 1, afterId: 99_999 }),
  };
  expect(hiddenAsks).toEqual(absentAsks);
  expect(Object.values(hiddenAsks).flat()).toEqual([]);
  // The holders come from the query, and a read with no `remote` answers every event.
  const eve = await read({ takesHolders: ['eve'] });
  const everything = await read({ remote: false });
  // The holders have no effect: a take is never read by a remote caller.
  expect(keys(eve).filter(k => k.startsWith('["t"'))).toEqual([]);
  expect(everything.length).toBeGreaterThan(all.length + 8);
  return { all: keys(all), kinds: all.map(r => r.kind), walked, newest: keys(newest), beforeIt, hiddenAsks, absentAsks, eve: keys(eve), hidden: everything.filter(r => r.key.includes('hide')).length };
});

parityTest('a remote belief history read with a source grant hides a link whose endpoint or origin is in a source outside it, before the limit and the cursor', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine, backend) => {
  await createSource(engine, backend, 'other');
  const ids: Record<string, number> = {};
  for (const [slug, sourceId] of [['notes/bg-open', 'default'], ['notes/bg-near', 'default'], ['notes/bg-away', 'other']] as const) {
    await engine.putPage(slug, page(slug), { sourceId });
    ids[slug] = (await engine.getPage(slug, { sourceId }))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  const otherInc = (await engine.readLedgerSource('other'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/bg-open', pageId: ids['notes/bg-open']! });
  await engine.mintBeliefLifetime({ lifetime: LT.other, sourceId: 'default', incarnation: inc, slug: 'notes/bg-near', pageId: ids['notes/bg-near']! });
  await engine.mintBeliefLifetime({ lifetime: LT.away, sourceId: 'other', incarnation: otherInc, slug: 'notes/bg-away', pageId: ids['notes/bg-away']! });
  const key = (...parts: Array<string | null>) => JSON.stringify(['l', ...parts]);
  const label = (to: [string, string], origin?: [string, string]) => JSON.stringify({ op: 'put_page', label: { from: ['default', 'notes/bg-open'], to, ...(origin ? { origin } : {}) } });
  const away = (over: Partial<BeliefEventInsertRow>) => event(inc, '', 0, { subject_kind: 'link', event_type: 'link.asserted', slug: 'notes/bg-open', value: JSON.stringify({ link_kind: 'mentions' }), ...over });
  // Four links recorded in `default` that a default-only caller may not see lead: to a page of `other` by lifetime, to one by slug (a page with no
  // lifetime), with an origin page of `other`, and a transition of the first. Then a link to a page of `default` and a fact, which it may.
  const away1 = key(`L:${LT.open}`, `L:${LT.away}`, 'mentions', null, null);
  const events: BeliefEventInsertRow[] = [
    { ...away({ subject_key: away1, cause: label(['other', 'notes/bg-away']) }), event_key: 'aa01', ord: 1 },
    { ...away({ subject_key: key(`L:${LT.open}`, `S:${otherInc}:notes/bg-nolife`, 'mentions', null, null), cause: label(['other', 'notes/bg-nolife']) }), event_key: 'aa02', ord: 2 },
    { ...away({ subject_key: key(`L:${LT.open}`, `L:${LT.other}`, 'mentions', null, `L:${LT.away}`), cause: label(['default', 'notes/bg-near'], ['other', 'notes/bg-away']) }), event_key: 'aa03', ord: 3 },
    { ...away({ subject_kind: 'link_transition', event_type: 'link.transition_added', value: JSON.stringify({ date_precision: 'day' }), subject_key: JSON.stringify(['lt', JSON.parse(away1), 'start', '2020-01-01', 'p']), cause: label(['other', 'notes/bg-away']) }), event_key: 'aa04', ord: 4 },
    { ...away({ subject_key: key(`L:${LT.open}`, `L:${LT.other}`, 'mentions', null, null), cause: label(['default', 'notes/bg-near']) }), event_key: 'aa05', ord: 5 },
    { ...event(inc, 'aa06', 6, { subject_key: fk('grant-seen') }), slug: 'notes/bg-open' },
  ].map(e => ({ ...e, publication_id: PUB_GRANT }));
  await engine.insertBeliefEvents(events);
  await engine.markBeliefCommits([PUB_GRANT]);
  const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false, remote: true, takesHolders: ['world'] };
  const read = async (grantedSources: string[] | undefined, over: Record<string, unknown> = {}) =>
    (await engine.readBeliefHistoryRows({ ...base, ...(grantedSources ? { grantedSources } : {}), ...over } as never)).map(r => ({ id: Number(r.id), kind: String(r.subject_kind), key: String(r.subject_key), row: JSON.stringify(r, (_, v) => (typeof v === 'bigint' ? String(v) : v)) }));
  // The incarnation of a source differs between engines; it is named for the answer.
  const view = (rows: Array<{ kind: string; key: string }>) => rows.map(r => `${r.kind}:${r.key}`.replaceAll(otherInc, 'OTHER'));
  const granted = await read(['default']);
  const both = await read(['default', 'other']);
  const open = view(both);
  // A caller granted both sources reads all of them, and one granted `default` reads the link between its own pages and the fact only.
  expect(open.filter(k => k.startsWith('link'))).toHaveLength(5);
  expect(view(granted).filter(k => k.startsWith('link'))).toEqual([`link:${key(`L:${LT.open}`, `L:${LT.other}`, 'mentions', null, null)}`]);
  expect(view(granted).filter(k => k.includes('grant-seen'))).toHaveLength(0);
  // No row, lifetime or slug of the page in `other` crosses in any column.
  expect(JSON.stringify(granted.map(r => r.row))).not.toMatch(new RegExp(`${LT.away}|notes/bg-away|notes/bg-nolife|${otherInc}`));
  // One row at a time, the readable events come in order whatever hidden links lead, and the cursor is the id of a readable one.
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 6; i += 1) {
    const one = await read(['default'], { limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(`${one[0]!.kind}:${one[0]!.key}`);
    cursor = one[0]!.id;
  }
  expect(walked.map(k => k.replaceAll(otherInc, 'OTHER'))).toEqual(view(granted));
  // A subject key or key list of a hidden link answers as one that matches nothing.
  const hiddenKey = away1;
  expect({ key: await read(['default'], { limit: 1, subjectKey: hiddenKey }), keys: await read(['default'], { limit: 1, subjectKeys: [hiddenKey] }) }).toEqual({ key: [], keys: [] });
  expect((await read(['default', 'other'], { limit: 1, subjectKey: hiddenKey })).map(r => r.kind)).toEqual(['link']);
  // A read with no grant keeps the rule as it was (every endpoint a live visible page).
  return { open, granted: view(granted), walked: walked.map(k => k.replaceAll(otherInc, 'OTHER')) };
});

parityTest('a remote belief history read hides a fact that names a page the caller may not read, whatever stream carries it, and a link that names such a page by slug', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const ids: Record<string, number> = {};
  for (const [slug, fm] of [['notes/bh-open', {}], ['notes/bh-other', {}], ['notes/bh-hidden', { visibility: 'private' }], ['people/eve', { visibility: 'private' }]] as const) {
    await engine.putPage(slug, page(slug, fm));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  // A page that was never given a lifetime, so a link can only name it by slug.
  await engine.putPage('notes/bh-bare', page('notes/bh-bare', { visibility: 'private' }));
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/bh-open', pageId: ids['notes/bh-open']! });
  await engine.mintBeliefLifetime({ lifetime: LT.other, sourceId: 'default', incarnation: inc, slug: 'notes/bh-other', pageId: ids['notes/bh-other']! });
  await engine.mintBeliefLifetime({ lifetime: LT.hidden, sourceId: 'default', incarnation: inc, slug: 'notes/bh-hidden', pageId: ids['notes/bh-hidden']! });
  await enableBeliefLedger(engine, 'default');
  const label = (entity: string | null) => JSON.stringify({ op: 'put_page', label: { subject_slug: 'notes/bh-open', ...(entity ? { entity_slug: entity } : {}) } });
  // Each of these is a world fact of the readable stream `notes/bh-open`, or a link of it; every one but the last two names a page the caller may not read.
  await engine.insertBeliefEvents([
    event(inc, 'ef01', 1, { subject_key: fk('hide-value-lifetime'), value: JSON.stringify({ fact: 'a', entity: `L:${LT.hidden}` }), cause: label('notes/bh-hidden') }),
    event(inc, 'ef02', 2, { subject_key: fk('hide-removal'), event_type: 'fact.retracted', value: null, cause: label('notes/bh-hidden') }),
    event(inc, 'ef03', 3, { subject_key: fk('hide-label-only'), cause: label('notes/bh-hidden') }),
    event(inc, 'ef04', 4, { subject_key: fk('hide-value-slug'), value: JSON.stringify({ fact: 'b', entity: `S:${inc}:notes/bh-hidden` }), cause: label(null) }),
    event(inc, 'ef05', 5, { subject_key: fk('hide-bare-key'), cause: label('eve') }),
    event(inc, 'ef06', 6, { subject_key: fk('hide-no-lifetime'), page_lifetime: null, slug: 'notes/bh-hidden' }),
    { ...event(inc, 'ef07', 7, { ...link(LT.open, LT.other) }), subject_key: JSON.stringify(['l', `L:${LT.open}`, `S:${inc}:notes/bh-bare`, 'mentions', null, null]), slug: 'notes/bh-open' },
    event(inc, 'ef08', 8, { subject_key: fk('seen-entity'), value: JSON.stringify({ fact: 'c', entity: `L:${LT.other}` }), cause: label('notes/bh-other') }),
    event(inc, 'ef09', 9, { subject_key: fk('seen-no-page'), cause: label('notes/bh-nobody') }),
    event(inc, 'ef0a', 10, { subject_key: fk('seen-no-page-stream'), page_lifetime: null, slug: 'notes/bh-nobody' }),
  ]);
  await engine.markBeliefCommits([PUB]);
  const base = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
  const read = async (over: Record<string, unknown>) =>
    (await engine.readBeliefHistoryRows({ ...base, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), key: String(r.subject_key) }));
  const all = await read({});
  const seen = all.map(r => r.key).filter(k => k.startsWith('["f"'));
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 12; i += 1) {
    const one = await read({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(one[0]!.key);
    cursor = one[0]!.id;
  }
  expect({ seen, walked: walked.filter(k => k.startsWith('["f"')), links: all.filter(r => r.key.startsWith('["l"')).map(r => r.key) })
    .toEqual({ seen: [], walked: [], links: [] });
  expect((await read({ subjectKey: fk('hide-removal') })).length).toBe(0);
  expect((await engine.readBeliefHistoryRows({ ...base, remote: false } as never)).filter(r => String(r.subject_key).includes('hide')).length).toBe(6);
  return { seen, walked };
});

parityTest('a remote belief history read hides an event whose key or cause names another subject or a page the caller may not read, in any field', {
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
  const factKey = (subject: string) => JSON.stringify(['f', subject, 1, 'fp', 'world']);
  const cause = (extra: Record<string, unknown>) => JSON.stringify({ op: 'put_page', label: { subject_slug: 'notes/bh-open' }, ...extra });
  // World facts of the readable stream `notes/bh-open`. The first six name another subject in a field other than the value or the label (the
  // sixth names a page the caller may read, but another fact is still another subject); the last two name no other subject.
  await engine.insertBeliefEvents([
    event(inc, 'ea01', 1, { subject_key: fk('hide-from'), event_type: 'fact.transferred', cause: cause({ from_key: factKey(`L:${LT.hidden}`), from_lifetime: LT.hidden }) }),
    event(inc, 'ea02', 2, { subject_key: fk('hide-from-slug'), event_type: 'fact.adopted', cause: cause({ from_key: factKey(`S:${inc}:notes/bh-hidden`) }) }),
    event(inc, 'ea03', 3, { subject_key: fk('hide-replaced-by'), event_type: 'fact.retracted', value: null, cause: cause({ replaced_by: factKey(`L:${LT.hidden}`) }) }),
    event(inc, 'ea04', 4, { subject_key: fk('hide-replaces'), cause: cause({ replaces: factKey(`S:${inc}:notes/bh-hidden`) }) }),
    event(inc, 'ea05', 5, { subject_key: JSON.stringify(['o', `L:${LT.hidden}`, 'dimension', 'vh', null, null]) }),
    event(inc, 'ea06', 6, { subject_key: fk('hide-seen-from'), event_type: 'fact.transferred', cause: cause({ from_key: factKey(`L:${LT.other}`), from_lifetime: LT.other }) }),
    event(inc, 'ea07', 7, { subject_key: fk('seen-purge'), cause: cause({ purge_request: '00000000-0000-4000-8000-0000000000f9' }) }),
    event(inc, 'ea08', 8, { subject_key: fk('seen-plain') }),
  ]);
  await engine.markBeliefCommits([PUB]);
  const read = async (over: Record<string, unknown>) => (await engine.readBeliefHistoryRows({ sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null,
    subjectKeys: null, beforeId: null, descending: false, remote: true, ...over } as never)).map(r => String(r.subject_key)).filter(k => !k.startsWith('["p"'));
  expect(await read({})).toEqual([]);
  // One at a time, the cursor passes the hidden events and lands only on events the caller may read.
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 10; i += 1) {
    const one = (await engine.readBeliefHistoryRows({ sourceId: 'default', slug: null, subjectKey: null, afterId: cursor, limit: 1, recordedAfter: null, recordedUntil: null,
      subjectKeys: null, beforeId: null, descending: false, remote: true } as never));
    if (one.length === 0) break;
    walked.push(String(one[0]!.subject_key));
    cursor = Number(one[0]!.id);
  }
  expect(walked.filter(k => !k.startsWith('["p"'))).toEqual([]);
  return { all: await read({}) };
});

parityTest('a remote belief history read hides an event that names a private page whose slug holds a quote, in its key, value or cause', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  const QUOTED = 'notes/bh-q"hidden';
  const ids: Record<string, number> = {};
  // `notes/bh-q` is never stored, so a check that stops at the quote finds no page and lets the event through.
  for (const [slug, fm] of [['notes/bh-open', {}], ['notes/bh-other', {}], [QUOTED, { visibility: 'private' }], ['notes/bh-q"seen', {}]] as const) {
    await engine.putPage(slug, page(slug, fm));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/bh-open', pageId: ids['notes/bh-open']! });
  await engine.mintBeliefLifetime({ lifetime: LT.other, sourceId: 'default', incarnation: inc, slug: 'notes/bh-other', pageId: ids['notes/bh-other']! });
  await enableBeliefLedger(engine, 'default');
  const factKey = (subject: string) => JSON.stringify(['f', subject, 1, 'fp', 'world']);
  const cause = (extra: Record<string, unknown>) => JSON.stringify({ op: 'put_page', label: { subject_slug: 'notes/bh-open' }, ...extra });
  await engine.insertBeliefEvents([
    event(inc, 'eb01', 1, { subject_key: fk('hide-q-value'), value: JSON.stringify({ fact: 'a', entity: `S:${inc}:${QUOTED}` }) }),
    event(inc, 'eb02', 2, { subject_key: fk('hide-q-from'), event_type: 'fact.adopted', cause: cause({ from_key: factKey(`S:${inc}:${QUOTED}`) }) }),
    // Free text: the note holds the private slug, and no table lists a `note` field of a cause, so the event is hidden unread.
    event(inc, 'eb03', 3, { subject_key: fk('hide-q-plain-cause'), cause: cause({ note: `S:${inc}:${QUOTED}` }) }),
    { ...event(inc, 'eb04', 4, { ...link(LT.open, LT.other) }), subject_key: JSON.stringify(['l', `L:${LT.open}`, `S:${inc}:${QUOTED}`, 'mentions', null, null]), slug: 'notes/bh-open' },
    event(inc, 'eb05', 5, { subject_key: fk('hide-q-replaces'), cause: cause({ replaces: factKey(`S:${inc}:${QUOTED}`) }) }),
    event(inc, 'eb06', 6, { subject_key: fk('seen-q-page'), value: JSON.stringify({ fact: 'b', entity: `S:${inc}:notes/bh-q"seen` }) }),
    event(inc, 'eb07', 7, { subject_key: fk('seen-q-absent'), value: JSON.stringify({ fact: 'c', entity: `S:${inc}:notes/bh-q"nobody` }) }),
    event(inc, 'eb08', 8, { subject_key: fk('seen-plain') }),
    // Read: a link that names a readable page whose slug holds a quote, and one that names a page that does not exist.
    { ...event(inc, 'eb09', 9, { ...link(LT.open, LT.other) }), subject_key: JSON.stringify(['l', `L:${LT.open}`, `S:${inc}:notes/bh-q"seen`, 'mentions', null, null]), slug: 'notes/bh-open' },
    { ...event(inc, 'eb0a', 10, { ...link(LT.open, LT.other) }), subject_key: JSON.stringify(['l', `L:${LT.open}`, `S:${inc}:notes/bh-q"nobody`, 'mentions', null, null]), slug: 'notes/bh-open' },
  ]);
  await engine.markBeliefCommits([PUB]);
  const read = async (over: Record<string, unknown>) => (await engine.readBeliefHistoryRows({ sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null,
    subjectKeys: null, beforeId: null, descending: false, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), key: String(r.subject_key), text: JSON.stringify([r.subject_key, r.value, r.cause]) })).filter(r => !r.key.startsWith('["p"'));
  const all = await read({});
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 12; i += 1) {
    const one = await engine.readBeliefHistoryRows({ sourceId: 'default', slug: null, subjectKey: null, afterId: cursor, limit: 1, recordedAfter: null, recordedUntil: null,
      subjectKeys: null, beforeId: null, descending: false, remote: true } as never);
    if (one.length === 0) break;
    walked.push(String(one[0]!.subject_key));
    cursor = Number(one[0]!.id);
  }
  const keys = all.map(r => r.key);
  const seenLink = (slug: string) => JSON.stringify(['l', `L:${LT.open}`, `S:${inc}:${slug}`, 'mentions', null, null]);
  expect({ keys, walked: walked.filter(k => !k.startsWith('["p"')), named: all.some(r => r.text.includes('bh-q\\"hidden') || r.text.includes('bh-q"hidden')) })
    .toEqual({ keys: [seenLink('notes/bh-q"seen'), seenLink('notes/bh-q"nobody')], walked: keys, named: false });
  expect((await read({ subjectKey: fk('hide-q-value') })).length).toBe(0);
  return { keys: keys.map(k => k.replaceAll(inc, 'INC')) };
});

parityTest('a remote belief history read hides an event that names a private page whose slug is longer than 4096 characters, in its key, value or cause', {
  methods: ['putPage', 'mintBeliefLifetime', 'insertBeliefEvents', 'markBeliefCommits', 'readBeliefHistoryRows'],
  timeout: 240_000,
}, async (engine: BrainEngine) => {
  // The page write has no limit on the length of a slug, so a read that cuts the text it checks at some length lets this one through.
  const LONG = `notes/bh-long-${'x'.repeat(5000)}`;
  const LONG_SEEN = `notes/bh-long-${'y'.repeat(5000)}`;
  const ids: Record<string, number> = {};
  for (const [slug, fm] of [['notes/bh-open', {}], [LONG, { visibility: 'private' }], [LONG_SEEN, {}]] as const) {
    await engine.putPage(slug, page(slug, fm));
    ids[slug] = (await engine.getPage(slug))!.id;
  }
  const inc = (await engine.readLedgerSource('default'))!.incarnation;
  await engine.mintBeliefLifetime({ lifetime: LT.open, sourceId: 'default', incarnation: inc, slug: 'notes/bh-open', pageId: ids['notes/bh-open']! });
  await enableBeliefLedger(engine, 'default');
  const factKey = (subject: string, name: string) => JSON.stringify(['f', subject, 2, name, 'world']);
  const cause = (extra: Record<string, unknown>) => JSON.stringify({ op: 'put_page', label: { subject_slug: 'notes/bh-open' }, ...extra });
  await engine.insertBeliefEvents([
    event(inc, 'ec01', 1, { subject_key: factKey(`L:${LT.open}`, 'hide-long-value'), value: JSON.stringify({ fact: 'a', entity: `S:${inc}:${LONG}` }) }),
    event(inc, 'ec02', 2, { subject_key: factKey(`L:${LT.open}`, 'hide-long-from'), event_type: 'fact.adopted', cause: cause({ from_key: factKey(`S:${inc}:${LONG}`, 'old') }) }),
    event(inc, 'ec03', 3, { subject_key: factKey(`S:${inc}:${LONG}`, 'hide-long-key') }),
    { ...event(inc, 'ec04', 4, { ...link(LT.open, LT.open) }), subject_key: JSON.stringify(['l', `L:${LT.open}`, `S:${inc}:${LONG}`, 'mentions', null, null]) },
    event(inc, 'ec05', 5, { subject_key: factKey(`L:${LT.open}`, 'seen-long-page'), value: JSON.stringify({ fact: 'b', entity: `S:${inc}:${LONG_SEEN}` }) }),
    event(inc, 'ec06', 6, { subject_key: factKey(`L:${LT.open}`, 'seen-plain') }),
    // Read: a link that names a readable page whose slug is as long.
    { ...event(inc, 'ec07', 7, { ...link(LT.open, LT.open) }), subject_key: JSON.stringify(['l', `L:${LT.open}`, `S:${inc}:${LONG_SEEN}`, 'mentions', null, null]) },
  ]);
  await engine.markBeliefCommits([PUB]);
  const readAll = async (over: Record<string, unknown>) => (await engine.readBeliefHistoryRows({ sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null,
    subjectKeys: null, beforeId: null, descending: false, remote: true, ...over } as never)).map(r => ({ id: Number(r.id), key: String(r.subject_key) }));
  const names = (rows: Array<{ key: string }>) => rows.filter(r => !r.key.startsWith('["p"')).map(r => r.key.includes(LONG) || r.key.includes('hide-long') ? 'HIDDEN-LEAK' : (r.key.includes(LONG_SEEN) ? 'seen-long-link' : 'other'));
  const all = await readAll({});
  expect(names(all)).toEqual(['seen-long-link']);
  // One at a time, the cursor passes the hidden events and lands only on events the caller may read.
  const walked: string[] = [];
  let cursor = 0;
  for (let i = 0; i < 12; i += 1) {
    const one = await readAll({ limit: 1, afterId: cursor });
    if (one.length === 0) break;
    walked.push(...names(one));
    cursor = one[0]!.id;
  }
  expect(walked).toEqual(['seen-long-link']);
  return { names: names(all) };
});
