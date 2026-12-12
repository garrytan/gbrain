/**
 * Contract: typed belief purge members retain source filtering, clear values once, and repair prior hashes.
 * Regression: raw SQL purge steps cannot run on Rust; named store members must return the same ledger.
 * Native fixture calls bypass held append/source/history adapters only; purge observations use typed members.
 */
import { expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import type { BeliefEventInsertRow } from '../../src/core/engine-sql/belief-ledger.ts';
import { factFingerprintV2Sql } from '../../src/core/facts/withdrawal-schema.ts';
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
// The cases named "future v353 schema" below swap the v353 function into the SQL arms: a compatibility check for the schema this tree
// does not have yet. The case named "unchanged v350 schema" is the pair this tree runs today (real v350 function on en_US Postgres,
// no swap; a Rust store bound to the seed's en-us-v1 fold).
// A claim's pre-v353 fingerprint (`legacyClaims` of a purge). v353 (donor/trunk) changes `gbrain_fact_fingerprint` to fold whitespace
// by an explicit class (U+0085 a space, U+1680 not) instead of the locale's `[[:space:]]`; events recorded before it carry the
// locale fold's hash ("v2", factFingerprintV2Sql), which on en_US.utf8 differs from the current one for a U+0085 or U+1680 claim.
// This tree stops at v350, so the SQL arms install the v353 function body for the case and restore it after (the donor's
// text change of one regex class). A Rust store holds such events when a shadow seed, a shadow follow or a restore copies them
// from an upgraded Postgres brain: insertBeliefEvents with the caller's claim_fp verbatim, which is how they are seeded here.
const V353_SPACE_CLASS = '[\\x09-\\x0d \\u0085\\u2000-\\u2006\\u2008-\\u200a\\u2028\\u2029\\u205f\\u3000]';
// Rust v2 of the claims: `factFingerprintV2Sql` on Postgres 16 en_US.utf8 (the fold pinned by test/shadow-seed-fingerprint-context.test.ts):
// U+0085 stays in the text, U+1680 is a space.
const RUST_V2: Record<string, string> = {
  'Alpha\u0085Beta.': 'aa0ba198c62bb24a1ec70caff7f8a53d7e423117ac7cb452e1d5e77251bba9ec',
  'Echo\u1680Foxtrot.': 'bcd2fed2137b72aad69150ebc3c6571ae6bdcde07fb0afced5fbf4a8a6b669b6',
  'Gamma\u0085Delta take.': '3d4bef025412dda45f2ffab0f48ffb959e269f12491ceb1796ca32051b3d68f4',
};
const LEGACY_CLAIMS = Object.keys(RUST_V2);
async function withV353Fingerprint<T>(engine: BrainEngine, backend: string, run: () => Promise<T>): Promise<T> {
  if (backend === 'rust') return run();
  const [{ d }] = await engine.executeRaw<{ d: string }>(`SELECT pg_get_functiondef('gbrain_fact_fingerprint(text)'::regprocedure) AS d`);
  expect(d).toContain(`'[[:space:]]+'`);
  await engine.executeRaw(d.replace(`'[[:space:]]+'`, () => `'${V353_SPACE_CLASS}+'`));
  try { return await run(); } finally { await engine.executeRaw(d); }
}
/** The fingerprints a purge sees: current (`claimFps`) and the v2 an event recorded before v353 carries. */
async function claimFingerprints(engine: BrainEngine, backend: string): Promise<{ current: string[]; legacy: string[] }> {
  const current = await engine.computeFactFingerprints(LEGACY_CLAIMS);
  if (backend === 'rust') return { current, legacy: LEGACY_CLAIMS.map(c => RUST_V2[c]!) };
  const rows = await engine.executeRaw<{ v2: string }>(`SELECT ${factFingerprintV2Sql('t.c')} AS v2 FROM unnest($1::text[]) WITH ORDINALITY AS t(c, i) ORDER BY t.i`, [LEGACY_CLAIMS]);
  return { current, legacy: rows.map(r => r.v2) };
}
parityTest('future v353 schema: belief purge reaches events recorded under a purged claim\'s legacy fingerprint', {
  methods: ['computeFactFingerprints', 'listBeliefCarrierEvents', 'rewriteBeliefEventFields', 'rechainBeliefPriorHash',
    'redactPurgedBeliefKeys', 'readBeliefEventValue'],
}, (engine, backend) => withV353Fingerprint(engine, backend, async () => {
  const { current, legacy } = await claimFingerprints(engine, backend);
  if (backend === 'postgres') expect(legacy[0]).not.toBe(current[0]); // en_US.utf8 Postgres: the legacy hash is another one (PGLite's C.UTF-8 fold is its current one)
  const value = (claim: string, key: 'fact' | 'claim') => JSON.stringify({ [key]: claim, context: 'old context' });
  const [a85, a1680] = LEGACY_CLAIMS;
  await seed(engine, backend, inc => [
    event(inc, 1, { subject_key: 'fact:legacy-85', claim_fp: legacy[0], value: value(a85!, 'fact'), value_hash: 'h1' }),
    event(inc, 2, { subject_key: 'fact:legacy-1680', claim_fp: legacy[1], value: value(a1680!, 'fact'), value_hash: 'h2' }),
    event(inc, 3, { subject_kind: 'take', subject_key: 'take:legacy', event_type: 'take.asserted', claim_fp: legacy[2], value: value(LEGACY_CLAIMS[2]!, 'claim'), value_hash: 'h3' }),
    // not purged: a control event keeps its own fingerprint (the value-check exclusion is a Rust unit test: PGLite's legacy hash is its current one)
    event(inc, 4, { subject_key: 'fact:control', claim_fp: 'control-fp', value: value('Unrelated', 'fact'), value_hash: 'h4' }),
  ]);
  const history = async () => {
    const query = { sourceId: 'default', slug: null, subjectKey: null, afterId: 0, limit: 50, recordedAfter: null, recordedUntil: null,
      subjectKeys: null, beforeId: null, descending: false };
    const rows = backend === 'rust'
      ? await (engine as RustEngine).openStore('listBeliefCarrierEvents').brain.readBeliefHistoryRows({ ...query, floor: { honorAliases: false, entityPrivacy: true } }) as Array<Record<string, unknown>>
      : await engine.readBeliefHistoryRows(query);
    return rows.map(r => ({ subject: r.subject_key, value: r.value, value_hash: r.value_hash, prior_hash: r.prior_hash, purged: r.purged }));
  };
  // (c) the carrier rewrite of a legacy-fingerprinted event and the re-chain of its subject, before the purge
  const carriers = await engine.listBeliefCarrierEvents('default', 0);
  expect(carriers.map(c => c.subject_key)).toEqual(['fact:legacy-85', 'fact:legacy-1680', 'take:legacy', 'fact:control']);
  await engine.rewriteBeliefEventFields({ sourceId: 'default', id: carriers[0]!.id, value: '{"context":"[redacted]","fact":"Alpha\\u0085Beta."}', valueHash: 'h1-redacted', redactedFields: ['context'] });
  await engine.rechainBeliefPriorHash({ sourceId: 'default', subjectKey: 'fact:legacy-85', oldHash: 'h1', newHash: 'h1-redacted', afterId: carriers[0]!.id });
  const rewritten = await engine.readBeliefEventValue('default', carriers[0]!.id);
  const beforePurge = await history();
  // (a) fact events and (b) the take event recorded under the legacy fingerprint
  const input = { sourceId: 'default', claimFps: current, lifetimes: [], legacyClaims: LEGACY_CLAIMS };
  const marked = await engine.redactPurgedBeliefKeys(input);
  const again = await engine.redactPurgedBeliefKeys(input);
  const afterPurge = await history();
  const carriersAfter = (await engine.listBeliefCarrierEvents('default', 0)).map(c => c.subject_key);
  expect({ marked, again }).toEqual({ marked: 3, again: 0 });
  expect(afterPurge.filter(r => r.purged).map(r => r.subject)).toEqual(['fact:legacy-85', 'fact:legacy-1680', 'take:legacy']);
  expect(afterPurge.every(r => !r.purged || (r.value === null && r.value_hash === null && r.prior_hash === null))).toBe(true);
  expect(carriersAfter).toEqual(['fact:control']);
  return { rewritten, beforePurge, marked, again, afterPurge, carriersAfter };
}));
// readLegacyClaimFingerprints: the claims among the input whose pre-v353 fingerprint (v2) differs from the current one and
// names an event of the source whose stored `fact` (else `claim`) has the claim's current fingerprint, each as
// `{ claim, fingerprint: v2 }`, in input order, a repeated claim repeated. Rust serves it with the purge path's matcher
// (WithdrawalMatcher current / locale_v2, as redactPurgedBeliefKeys' legacyClaims). A refusal on Rust fails the case.
async function served<T>(backend: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); } catch (error) {
    if (backend === 'rust' && (error as { code?: string }).code === 'engine_capability_missing') {
      throw new Error(`readLegacyClaimFingerprints must be served on Rust, got: ${(error as Error).message}`);
    }
    throw error;
  }
}
parityTest('future v353 schema: legacy claim fingerprints name each claim an event recorded under its pre-v353 fingerprint, in input order', {
  methods: ['computeFactFingerprints', 'readLegacyClaimFingerprints'],
}, (engine, backend) => withV353Fingerprint(engine, backend, async () => {
  const { current, legacy } = await claimFingerprints(engine, backend);
  const value = (claim: string, key: 'fact' | 'claim') => JSON.stringify({ [key]: claim, context: 'old context' });
  const [a85, e1680, g85] = LEGACY_CLAIMS as [string, string, string];
  const [plainFp] = await engine.computeFactFingerprints(['Plain claim.']);
  await seed(engine, backend, inc => [
    event(inc, 1, { subject_key: 'fact:legacy-85', claim_fp: legacy[0], value: value(a85, 'fact'), value_hash: 'h1' }),
    event(inc, 2, { subject_key: 'fact:legacy-1680', claim_fp: legacy[1], value: value(e1680, 'fact'), value_hash: 'h2' }),
    event(inc, 3, { subject_kind: 'take', subject_key: 'take:legacy', event_type: 'take.asserted', claim_fp: legacy[2], value: value(g85, 'claim'), value_hash: 'h3' }),
    // an ASCII claim's v2 is its current fingerprint: never named, whatever its events
    event(inc, 4, { subject_key: 'fact:plain', claim_fp: plainFp, value: value('Plain claim.', 'fact'), value_hash: 'h4' }),
  ]);
  const read = (claims: string[]) => served(backend, () => engine.readLegacyClaimFingerprints('default', claims));
  const rows = await read([g85, a85, 'Plain claim.', a85, e1680]);
  if (backend === 'pglite') {
    // PGLite's C.UTF-8 fold is its current fingerprint: no claim has a legacy one, so nothing is named.
    expect(legacy).toEqual(current);
    expect(rows).toEqual([]);
  } else {
    // Postgres (en_US.utf8) and Rust answer the same bytes: the pinned v2 of each claim, in input order.
    expect(rows).toEqual([
      { claim: g85, fingerprint: RUST_V2[g85]! },
      { claim: a85, fingerprint: RUST_V2[a85]! },
      { claim: a85, fingerprint: RUST_V2[a85]! },
      { claim: e1680, fingerprint: RUST_V2[e1680]! },
    ]);
  }
  // Every legacy-recorded event is reached by the claim's current fingerprint or a named legacy one, on every arm.
  const reach = LEGACY_CLAIMS.map((claim, i) => [current[i], ...rows.filter(r => r.claim === claim).map(r => r.fingerprint)].includes(legacy[i]!));
  const another = await served(backend, () => engine.readLegacyClaimFingerprints('missing', [a85, e1680, g85]));
  const empty = await read([]);
  const plain = await read(['Plain claim.', ' Plain claim. ']);
  // Which claims are named depends on the arm's fold (above, pinned per arm); every named fingerprint is the claim's legacy one.
  const namedAreLegacy = rows.every(r => r.fingerprint === legacy[LEGACY_CLAIMS.indexOf(r.claim)]);
  return { reach, namedAreLegacy, another, empty, plain };
}));
parityTest('future v353 schema: legacy claim fingerprints need the claim in the stored value, a stored value and the named source', {
  methods: ['computeFactFingerprints', 'readLegacyClaimFingerprints'],
}, (engine, backend) => withV353Fingerprint(engine, backend, async () => {
  const { legacy } = await claimFingerprints(engine, backend);
  const value = (claim: string, key: 'fact' | 'claim') => JSON.stringify({ [key]: claim, context: 'old context' });
  const [a85, e1680, g85] = LEGACY_CLAIMS as [string, string, string];
  await createSource(engine, backend, 'other');
  await seed(engine, backend, inc => [
    // the v2 of A85, but the stored fact is another claim
    event(inc, 1, { subject_key: 'fact:wrong-value', claim_fp: legacy[0], value: value('Unrelated claim.', 'fact'), value_hash: 'h1' }),
    // the v2 of E1680 on an event with no stored value (a purged event)
    event(inc, 2, { subject_key: 'fact:purged', claim_fp: legacy[1], value: null, value_hash: null, purged: true }),
    // the v2 of G85 and its claim, but in another source
  ]);
  await seed(engine, backend, inc => [
    event(inc, 3, { source_id: 'other', source_incarnation: inc, subject_kind: 'take', subject_key: 'take:other', event_type: 'take.asserted', claim_fp: legacy[2], value: value(g85, 'claim'), value_hash: 'h3' }),
  ]);
  const rows = await served(backend, () => engine.readLegacyClaimFingerprints('default', [a85, e1680, g85]));
  expect(rows).toEqual([]);
  return rows;
}));

// The unchanged v350 schema: master's real `gbrain_fact_fingerprint` (`[[:space:]]+`, no swap) on en_US Postgres, and a Rust store
// bound to the same fold (`en-us-v1`, as a shadow seed from such a Postgres brain does). Both fold like the locale, so a claim's v2
// IS its current fingerprint: nothing is a legacy fingerprint, and a purge reaches every event by the current ones.
parityTest('unchanged v350 schema: no claim has a legacy fingerprint, and a purge reaches events recorded under the current ones', {
  methods: ['computeFactFingerprints', 'readLegacyClaimFingerprints', 'listBeliefCarrierEvents', 'redactPurgedBeliefKeys'],
}, async (engine, backend) => {
  if (backend === 'rust') {
    const seedId = 'belief-purge-unchanged-v350';
    await (engine as RustEngine).openStore(seedId).configureSeedFingerprintContext(seedId, 'en-us-v1');
  }
  const { current, legacy } = await claimFingerprints(engine, backend);
  // PGLite folds by its own C.UTF-8 class: only its legacy == current holds there. Postgres en_US and the en-US Rust store both
  // fold as the locale, so both produce the pinned v350 en_US bytes.
  expect(legacy).toEqual(current);
  if (backend !== 'pglite') expect(current).toEqual(LEGACY_CLAIMS.map(c => RUST_V2[c]!));
  const value = (claim: string, key: 'fact' | 'claim') => JSON.stringify({ [key]: claim, context: 'old context' });
  const [a85, e1680, g85] = LEGACY_CLAIMS as [string, string, string];
  await seed(engine, backend, inc => [
    event(inc, 1, { subject_key: 'fact:current-85', claim_fp: current[0], value: value(a85, 'fact'), value_hash: 'h1' }),
    event(inc, 2, { subject_key: 'fact:current-1680', claim_fp: current[1], value: value(e1680, 'fact'), value_hash: 'h2' }),
    event(inc, 3, { subject_kind: 'take', subject_key: 'take:current', event_type: 'take.asserted', claim_fp: current[2], value: value(g85, 'claim'), value_hash: 'h3' }),
    event(inc, 4, { subject_key: 'fact:control', claim_fp: 'control-fp', value: value('Unrelated', 'fact'), value_hash: 'h4' }),
  ]);
  // Nothing is named: the legacy path does nothing on an unchanged schema (a claim whose v2 differs from its current one is the
  // future-schema cases above).
  const named = await served(backend, () => engine.readLegacyClaimFingerprints('default', [a85, e1680, g85, 'Plain claim.']));
  expect(named).toEqual([]);
  const input = { sourceId: 'default', claimFps: current, lifetimes: [], legacyClaims: LEGACY_CLAIMS };
  const marked = await engine.redactPurgedBeliefKeys(input);
  const again = await engine.redactPurgedBeliefKeys(input);
  const carriersAfter = (await engine.listBeliefCarrierEvents('default', 0)).map(c => c.subject_key);
  expect({ marked, again, carriersAfter }).toEqual({ marked: 3, again: 0, carriersAfter: ['fact:control'] });
  return { named, marked, again, carriersAfter };
});
