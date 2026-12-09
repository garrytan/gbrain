/**
 * Contract: typed belief purge members retain source filtering, clear values once, and repair prior hashes.
 * Regression: raw SQL purge steps cannot run on Rust; named store members must return the same ledger.
 * Native fixture calls bypass held append/source/history adapters only; purge observations use typed members.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { createSource, parityArms } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
const { parityTest } = parityArms(testBackends());
const life = 'e0000000-0000-4000-8000-000000000001';
function event(incarnation: string, ord: number, over: Partial<BeliefEventInsertRow> = {}): BeliefEventInsertRow {
  return { event_key: `abcd${ord.toString(16).padStart(4, '0')}`, source_id: 'default', source_incarnation: incarnation,
    page_lifetime: life, slug: 'notes/ledger', subject_kind: 'fact', subject_key: 'fact:fixture', event_type: 'fact.asserted',
    origin: 'live', trust_tier: 'owner', writer_tier: null, tier_basis: 'row', visibility: 'world',
    publication_id: 'd0000000-0000-4000-8000-000000000001', ord, source_time: '2026-03-01T10:00:00.000Z',
    valid_from: null, valid_until: null, value: JSON.stringify({ fact: 'Fixture claim', context: 'old context' }),
    value_hash: `hash${ord}`, prior_hash: null, state_hash: `state${ord}`, cause: '{}', claim_fp: 'fixture-fp',
    purged: false, redacted_fields: null, ...over };
}
// Fixture only: the append/source/history adapters stay held at this cut. No production capability changes.
async function seed(engine: BrainEngine, backend: string, rows: (inc: string) => BeliefEventInsertRow[]) {
  if (backend === 'rust') {
    const { brain } = (engine as RustEngine).openStore('listBeliefCarrierEvents');
    const source = await brain.readLedgerSource('default');
    await brain.insertBeliefEvents(rows(source.incarnation));
  } else {
    const source = (await engine.readLedgerSource('default'))!;
    await engine.insertBeliefEvents(rows(source.incarnation));
  }
}
parityTest('belief ledger redaction is source filtered and idempotent', {
  methods: ['listBeliefCarrierEvents', 'readBeliefEventValue',
    'redactPurgedBeliefKeys', 'listKnownBeliefSubjectKeys', 'listLifetimeClaimEvents'],
}, async (engine, backend) => {
  await seed(engine, backend, inc => [event(inc, 1), event(inc, 2, { subject_kind: 'link', subject_key: 'link:fixture' })]);
  await createSource(engine, backend, 'other');
  await seed(engine, backend, inc => [event(inc, 3, { source_id: 'other', source_incarnation: inc })]);
  const carriers = await engine.listBeliefCarrierEvents('default', 0);
  expect(carriers.length).toBe(2);
  expect(await engine.listBeliefCarrierEvents('missing', 0)).toEqual([]);
  expect((await engine.listLifetimeClaimEvents('default', [life], 0)).length).toBe(1);
  const otherCarrier = (await engine.listBeliefCarrierEvents('other', 0))[0]!;
  expect(await engine.readBeliefEventValue('default', otherCarrier.id)).toBeNull();
  expect(await engine.listLifetimeClaimEvents('default', [life], 0)).toHaveLength(1);
  expect(await engine.listKnownBeliefSubjectKeys('default', ['absent', 'fact:fixture'])).toEqual(['fact:fixture']);
  const input = { sourceId: 'default', claimFps: ['fixture-fp'], lifetimes: [], legacyClaims: ['Fixture claim'] };
  expect(await engine.redactPurgedBeliefKeys({ ...input, sourceId: 'missing' })).toBe(0);
  expect(await engine.redactPurgedBeliefKeys(input)).toBe(1);
  expect(await engine.redactPurgedBeliefKeys(input)).toBe(0);
  const fact = await engine.readBeliefEventValue('default', carriers[0].id);
  const link = await engine.readBeliefEventValue('default', carriers[1].id);
  expect(fact!.value).toBeNull();
  expect(link!.value).toEqual({ fact: 'Fixture claim', context: 'old context' });
  return { fact, link, claims: (await engine.listLifetimeClaimEvents('default', [life], 0)).map(r => ({ claim: r.claim, fp: r.claim_fp })) };
});
parityTest('belief carrier field rewrites preserve and rechain predecessor hashes', {
  methods: ['listBeliefCarrierEvents', 'rewriteBeliefEventFields',
    'readBeliefEventValue', 'rechainBeliefPriorHash'],
}, async (engine, backend) => {
  await seed(engine, backend, inc => [event(inc, 1), event(inc, 2, { prior_hash: 'hash1' })]);
  const [first, second] = await engine.listBeliefCarrierEvents('default', 0);
  await engine.rewriteBeliefEventFields({ sourceId: 'default', id: first.id, value: '{"fact":"Fixture claim","context":"[redacted]"}', valueHash: 'new-hash', redactedFields: ['context'] });
  await engine.rechainBeliefPriorHash({ sourceId: 'default', subjectKey: 'fact:fixture', oldHash: 'hash1', newHash: 'new-hash', afterId: first.id });
  const rewritten = await engine.readBeliefEventValue('default', first.id);
  expect(rewritten!.redacted_fields).toEqual(['context']);
  const query = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 10,
    recordedAfter: null, recordedUntil: null, subjectKeys: null, beforeId: null, descending: false };
  const rows = backend === 'rust'
    ? await (engine as RustEngine).openStore('listBeliefCarrierEvents').brain.readBeliefHistoryRows({ ...query, floor: { honorAliases: false, entityPrivacy: true } }) as Array<{ id: number; value_hash: string | null; prior_hash: string | null }>
    : await engine.readBeliefHistoryRows(query);
  expect(rows.find(r => Number(r.id) === Number(second.id))!.prior_hash).toBe('new-hash');
  return { rewritten, chain: rows.map(r => ({ value_hash: r.value_hash, prior_hash: r.prior_hash })) };
});
parityTest('belief purge inventory reads page streams and missing version positions', {
  methods: ['putPage', 'getPage', 'listDerivedStreamSlugs', 'listMissingPreimages', 'listBeliefQuotingRows',
    'listPageBeliefLifetimes', 'listPagePurgeLiveClaims', 'listPageVersionFenceBodies', 'listPurgeCarrierVersions'],
}, async engine => {
  await engine.putPage('notes/ledger', { type: 'note', title: 'Ledger fixture', compiled_truth: 'body', timeline: '' });
  const id = Number((await engine.getPage('notes/ledger'))!.id);
  expect(await engine.listDerivedStreamSlugs('missing', [], [], [id])).toEqual([]);
  expect(await engine.listMissingPreimages([id], ['00000000-0000-4000-8000-000000000099'])).toEqual([1]);
  const streams = await engine.listDerivedStreamSlugs('default', [], [], [id]);
  expect(streams.map(r => r.slug)).toEqual(['notes/ledger']);
  const rows = { facts: await engine.listBeliefQuotingRows('facts', 'default', 0),
    takes: await engine.listBeliefQuotingRows('takes', 'default', 0), links: await engine.listBeliefQuotingRows('links', 'default', 0),
    lifetimes: await engine.listPageBeliefLifetimes('default', 'notes/ledger', id),
    claims: await engine.listPagePurgeLiveClaims('default', 'notes/ledger', id),
    versions: await engine.listPageVersionFenceBodies(id, 0), carriers: await engine.listPurgeCarrierVersions('default', []) };
  expect(rows).toEqual({ facts: [], takes: [], links: [], lifetimes: [], claims: [], versions: [], carriers: [] });
  return { slugs: streams.map(r => r.slug), rows };
});
parityTest('purge carrier visibility stays closed for an owner caller on an owner-only page', {
  methods: ['listPurgeCarrierVersions'],
}, async (engine, backend) => {
  await createSource(engine, backend, 'vault', { owner_only: true });
  await engine.putPage('notes/carrier', { type: 'note', title: 'Carrier', compiled_truth: 'version body' }, { sourceId: 'vault' });
  const version = await engine.createVersion('notes/carrier', { sourceId: 'vault' });
  const rows = await withCallerAccess({ owner: true, identity: ['member:owner'], lineage: true }, () =>
    engine.listPurgeCarrierVersions('vault', [Number(version.id)]));
  expect(rows).toMatchObject([{ slug: 'notes/carrier', visible: false, compiled_truth: 'version body' }]);
  return rows.map(row => ({ slug: row.slug, visible: row.visible, compiled_truth: row.compiled_truth }));
});
