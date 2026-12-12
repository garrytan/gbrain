/**
 * Part 7b (7.2 fences, trust tiers and fact text, second half): parity for 18 of the BrainEngine members area 72 adds.
 * Every case seeds through typed members (the harness fixtures `createSource`, `restrictFolder` and the write-gate receipt
 * writer and, for `readProposalTargetRevision`, the store's proposal writer behind a backend switch are the only exceptions, as in the other parity files), reads through the member under
 * test, and owns a positive effect and a control. Each scenario runs behind `track`: a typed refusal from ANY call (setup,
 * a member, a transaction handle) fails the case, and the afterAll check proves every arm reached every member.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, createSource, restrictFolder, sorted, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { seedProposalOnPage } from '../helpers/part7b-7375-seed.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { rejectionOf, settleRejection, settleRejectionExact } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());

const MEMBERS = [
  'countRelinkCandidates', 'listRelinkCandidateRows', 'countUnfencedFactGroups', 'listUnfencedFactRows', 'listHeldFenceFactRows',
  'listHeldHomeRows', 'listOrphanedFenceRows', 'listLiveEntityPages', 'listLivePersonTitles', 'listPageAliasNames',
  'listCaptureDuplicateCandidates', 'listFactsFromQuotedPages', 'readReviewAcceptedMark', 'readSupersessionReplacement', 'readWithdrawalAnchor',
  'listOrphanedFenceHoldRows', 'readPageVersion', 'readProposalTargetRevision',
] as const;
const MEMBER_SET: ReadonlySet<string> = new Set(MEMBERS);
const onlyMember = process.env.P7B72B_ONLY_MEMBER as typeof MEMBERS[number] | undefined;
const reached = new Set<string>();

const refusal = (member: string, error: unknown): unknown =>
  (error as { code?: unknown } | null)?.code === 'engine_capability_missing' ? new Error(`${member}: typed refusal is a parity failure (${(error as Error).message})`) : error;

/**
 * The engine (or a transaction handle of it) with every call watched: a member of this area counts as reached only when
 * its call returned, and an `engine_capability_missing` from any call becomes a failure the Rust arm cannot read as a stop.
 */
function track<T extends object>(target: T, backend: ParityBackend): T {
  return new Proxy(target, {
    get(obj, prop, receiver) {
      const value = Reflect.get(obj, prop, receiver);
      if (typeof value !== 'function' || typeof prop !== 'string') return value;
      return (...args: unknown[]) => {
        if (prop === 'transaction' && typeof args[0] === 'function') {
          const fn = args[0] as (tx: BrainEngine) => unknown;
          args = [(tx: BrainEngine) => fn(track(tx, backend)), ...args.slice(1)];
        }
        let result: unknown;
        try { result = (value as (...a: unknown[]) => unknown).apply(obj, args); } catch (error) { throw refusal(prop, error); }
        if (!(result instanceof Promise)) return result;
        return result.then((done) => { if (MEMBER_SET.has(prop)) reached.add(`${backend}:${prop}`); return done; }, (error: unknown) => { throw refusal(prop, error); });
      };
    },
  });
}

/** A scenario that runs behind `track`, so the strict refusal check and the reach record cover every call it makes. */
const tracked = <T>(run: (e: BrainEngine, b: ParityBackend) => Promise<T>) => (engine: BrainEngine, backend: ParityBackend): Promise<T> => run(track(engine, backend), backend);

afterAll(() => {
  const expected = onlyMember ? [onlyMember] : MEMBERS;
  for (const backend of selected()) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true);
});

const SRC = 'default';
const HOLDING = 'memory/unattributed';
const FOLDER_HOLDING = 'people/memory/unattributed'; // the holding page of the people/ folder (folderHoldingSlug)
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const note = (title: string, frontmatter: Record<string, unknown> = {}, type = 'note') => ({ type: type as 'note', title, compiled_truth: title, frontmatter });
const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());
const num = (v: unknown): number | null => (v == null ? null : Number(v));
/** Runs one call; an ordinary rejection answers `{ rejected, code }` (its SQLSTATE, null for a plain error), while a panic-derived `internal_error`, a typed refusal or a JavaScript runtime error fails the case. */
const settle = settleRejection;
const settleExact = settleRejectionExact;
/** Ids differ between engines, so the exact message is asserted per arm and the answer compared across arms names a seeded id as `<id>`. */
const maskId = <T extends object>(settled: T): T => ('message' in settled ? { ...settled, message: String(settled.message).replace(/"[^"]*"$/, '"<id>"') } : settled);
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** One fact through the typed `insertFact`; returns the id as a number. */
async function fact(e: BrainEngine, text: string, extra: Record<string, unknown> = {}, sourceId = SRC): Promise<number> {
  const out = await e.insertFact({ fact: text, entity_slug: null, kind: 'fact', visibility: 'world', source: 't', embedding: null, ...extra } as never, { source_id: sourceId });
  expect(out.status).toBe('inserted');
  return Number(out.id);
}
/** Fenced rows (a row number on a page) through the typed `insertFacts`; returns the ids in row order. */
async function fenced(e: BrainEngine, rows: Array<Record<string, unknown>>, sourceId = SRC): Promise<number[]> {
  const out = await e.insertFacts(rows.map(r => ({ kind: 'fact', visibility: 'world', source: 'fence', embedding: null, entity_slug: null, ...r })) as never, { source_id: sourceId });
  return out.ids.map(Number);
}
/** Maps a generated id back to the name the case gave it. */
const namer = (names: Record<string, number | undefined>) => {
  const byId = new Map(Object.entries(names).filter(([, id]) => id !== undefined).map(([name, id]) => [Number(id), name]));
  return (id: unknown): string | null => (id == null ? null : byId.get(Number(id)) ?? `unknown:${String(id)}`);
};

/** A write-gate receipt on a fact: the typed member on the SQL arms, the store's own writer on Rust (which serves no engine member for it yet). */
function receipt(e: BrainEngine, b: ParityBackend, factId: number, over: Record<string, unknown> = {}): Promise<number> {
  const input = {
    target_table: 'facts', target_id: String(factId), source_id: SRC, content_hash: `hash-${factId}`, tier: 'agent_written', detector_version: 1,
    verdict: 'flag', reason_families: ['credential'], reasons: ['fixture'], detector_error: false, request_id: null, ...over,
  };
  return b === 'rust'
    ? (e as unknown as RustEngine).openStore('listUnfencedFactRows').brain.upsertWriteGateReceipt(input as never)
    : e.upsertWriteGateReceipt(input as never);
}

// ---------------------------------------------------------------------------------------------------------------------
// Relink candidates
// ---------------------------------------------------------------------------------------------------------------------

parityTest('countRelinkCandidates counts the entity-less active facts a fence row owns, in the asked source only', { methods: ['countRelinkCandidates'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await fact(e, 'loose fact');
  await fact(e, 'fact about alice', { entity_slug: 'people/alice' });
  const ids = await fenced(e, [
    { fact: 'owned one', row_num: 1, source_markdown_slug: 'notes/a' },
    { fact: 'owned two', row_num: 2, source_markdown_slug: 'notes/b' },
    { fact: 'owned expired', row_num: 3, source_markdown_slug: 'notes/c' },
    { fact: 'owned by an entity', row_num: 4, source_markdown_slug: 'notes/d', entity_slug: 'people/alice' },
  ]);
  expect(await e.expireFact(ids[2]!)).toBe(true);
  await fenced(e, [{ fact: 'owned elsewhere', row_num: 1, source_markdown_slug: 'notes/a' }], 'other');
  await fenced(e, [{ fact: 'owned elsewhere two', row_num: 2, source_markdown_slug: 'notes/a' }], 'other');
  const counts = {
    here: await e.countRelinkCandidates(SRC),
    elsewhere: await e.countRelinkCandidates('other'),
    nowhere: await e.countRelinkCandidates('nowhere'),
  };
  expect(counts).toEqual({ here: 2, elsewhere: 2, nowhere: 0 });
  return counts;
}));

parityTest('listRelinkCandidateRows lists the loose active facts after an id, from a time, at most the limit', { methods: ['listRelinkCandidateRows'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const old = await fact(e, 'old loose');
  const one = await fact(e, 'loose one', { visibility: 'world' });
  const two = await fact(e, 'loose two', { source: 's', context: 'ctx', attributed_to: 'user', visibility: 'private' });
  const future = await fact(e, 'loose until later', { valid_until: new Date(Date.now() + 86_400_000) });
  const entity = await fact(e, 'has entity', { entity_slug: 'people/alice' });
  const expired = await fact(e, 'expired loose');
  expect(await e.expireFact(expired)).toBe(true);
  const lapsed = await fact(e, 'lapsed loose', { valid_until: LONG_AGO });
  const fencedIds = await fenced(e, [
    { fact: 'fenced loose', row_num: 1, source_markdown_slug: 'notes/a' },
    { fact: 'paged loose', row_num: 2, source_markdown_slug: 'notes/b' },
  ]);
  const away = await fact(e, 'other source loose', {}, 'other');
  const name = namer({ old, one, two, future, entity, expired, lapsed, fenced: fencedIds[0], paged: fencedIds[1], away });
  const view = (rows: Array<{ id: unknown }>) => rows.map(r => ({ ...r, id: name(r.id) }));
  const list = (afterId: number, since: Date | null, limit: number) => e.listRelinkCandidateRows({ sourceId: SRC, afterId, since, limit });
  const names = (rows: Array<{ id: unknown }>) => rows.map(r => name(r.id));

  const all = await list(0, null, 101);
  expect(all.map(r => r.fact)).toEqual(['old loose', 'loose one', 'loose two', 'loose until later']);
  expect(await list(old, null, 101).then(names)).toEqual(['one', 'two', 'future']);
  expect(await list(two, null, 101).then(names)).toEqual(['future']);
  const limited = await list(0, null, 2);
  expect(limited.map(r => r.fact)).toEqual(['old loose', 'loose one']);
  const nothingAfter = await list(future, null, 101);
  const zero = await list(0, null, 0);
  const longAgo = await list(0, LONG_AGO, 101);
  const tomorrow = await list(0, new Date(Date.now() + 3_600_000), 101);
  expect(longAgo).toHaveLength(4);
  expect({ nothingAfter, zero, tomorrow }).toEqual({ nothingAfter: [], zero: [], tomorrow: [] });
  expect(all[2]).toMatchObject({ fact: 'loose two', visibility: 'private', context: 'ctx', source: 's', attributed_to: 'user' });
  expect(all[0]).toMatchObject({ context: null, attributed_to: null, visibility: 'world' });
  const otherSource = await e.listRelinkCandidateRows({ sourceId: 'other', afterId: 0, since: null, limit: 101 });
  expect(otherSource.map(r => r.fact)).toEqual(['other source loose']);
  return { all: view(all), afterOld: names(await list(old, null, 101)), afterTwo: names(await list(two, null, 101)), limited: names(limited), nothingAfter, zero, longAgo: names(longAgo), tomorrow, otherSource: view(otherSource) };
}));

parityTest('listRelinkCandidateRows from a time keeps only the facts saved since it', { methods: ['listRelinkCandidateRows'] }, tracked(async (e) => {
  await fact(e, 'saved before');
  await pause(60);
  const since = new Date();
  await pause(60);
  await fact(e, 'saved after');
  const window = await e.listRelinkCandidateRows({ sourceId: SRC, afterId: 0, since, limit: 101 });
  const everything = await e.listRelinkCandidateRows({ sourceId: SRC, afterId: 0, since: null, limit: 101 });
  expect(window.map(r => r.fact)).toEqual(['saved after']);
  expect(everything.map(r => r.fact)).toEqual(['saved before', 'saved after']);
  return { window: window.map(r => r.fact), everything: everything.map(r => r.fact) };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Unfenced rows
// ---------------------------------------------------------------------------------------------------------------------

parityTest('countUnfencedFactGroups counts the unfenced rows per source, entity and live page, for one source or all', { methods: ['countUnfencedFactGroups'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/alice', note('Alice', {}, 'person'));
  await e.putPage('people/gone', note('Gone', {}, 'person'));
  await e.putPage('people/alice', note('Alice', {}, 'person'), { sourceId: 'other' });
  await e.softDeletePage('people/gone');
  await fact(e, 'loose 1');
  await fact(e, 'loose 2');
  await fact(e, 'gone page fact', { entity_slug: 'people/gone' });
  await fact(e, 'alice 1', { entity_slug: 'people/alice' });
  await fact(e, 'alice 2', { entity_slug: 'people/alice' });
  await fact(e, 'nobody page', { entity_slug: 'people/nobody' });
  const expired = await fact(e, 'expired', { entity_slug: 'people/alice' });
  expect(await e.expireFact(expired)).toBe(true);
  await fenced(e, [{ fact: 'fenced', row_num: 2, source_markdown_slug: 'people/alice', entity_slug: 'people/alice' }]);
  await e.mergeOntologyFact({ entitySlug: 'people/alice', dimension: 'role', value: 'cto', source: 'people/alice', sourceId: SRC } as never);
  await fact(e, 'other alice', { entity_slug: 'people/alice' }, 'other');
  await fact(e, 'other loose', {}, 'other');
  const view = (groups: Awaited<ReturnType<BrainEngine['countUnfencedFactGroups']>>) =>
    groups.map(({ source_id, has_entity, page_exists, n }) => ({ source_id, has_entity, page_exists, n: Number(n) }))
      .sort((a, c) => (`${a.source_id}|${a.has_entity}|${a.page_exists}` < `${c.source_id}|${c.has_entity}|${c.page_exists}` ? -1 : 1));
  const everywhere = view(await e.countUnfencedFactGroups({}));
  const one = view(await e.countUnfencedFactGroups({ sourceId: SRC }));
  const other = view(await e.countUnfencedFactGroups({ sourceId: 'other' }));
  const none = await e.countUnfencedFactGroups({ sourceId: 'elsewhere' });
  const here = [
    { source_id: SRC, has_entity: false, page_exists: false, n: 2 },
    { source_id: SRC, has_entity: true, page_exists: false, n: 2 },
    { source_id: SRC, has_entity: true, page_exists: true, n: 2 },
  ];
  const there = [{ source_id: 'other', has_entity: false, page_exists: false, n: 1 }, { source_id: 'other', has_entity: true, page_exists: true, n: 1 }];
  expect(one).toEqual(here);
  expect(other).toEqual(there);
  expect(everywhere).toEqual(view([...here, ...there] as never));
  expect(none).toEqual([]);
  return { everywhere, one, other, none };
}));

parityTest('listUnfencedFactRows lists the fenceable rows of the named sources in source, entity, id order', { methods: ['listUnfencedFactRows'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await createSource(e, b, 'third');
  await e.putPage('people/alice', note('Alice', {}, 'person'));
  await e.putPage('people/bob', note('Bob', {}, 'person'));
  await e.putPage('people/gone', note('Gone', {}, 'person'));
  await e.putPage('people/zed', note('Zed', {}, 'person'), { sourceId: 'other' });
  await e.putPage('people/alice', note('Alice', {}, 'person'), { sourceId: 'third' });
  await e.softDeletePage('people/gone');
  // Inserted out of the order they are listed in, so an order by id alone answers differently.
  const loose = await fact(e, 'loose');
  const bob = await fact(e, 'bob fact', { entity_slug: 'people/bob', visibility: 'world' });
  const onGone = await fact(e, 'gone page fact', { entity_slug: 'people/gone' });
  const alice = await fact(e, 'alice fact', {
    entity_slug: 'people/alice', visibility: 'private', source: 'mcp:remember', context: 'ctx', claim_metric: 'arr', claim_value: 1.5, claim_unit: 'usd', claim_period: 'annual',
    attributed_to: 'user', notability: 'high', valid_from: new Date('2026-01-02T03:04:05Z'), valid_until: new Date('2031-01-02T03:04:05Z'),
  });
  const alice2 = await fact(e, 'alice second fact', { entity_slug: 'people/alice' });
  const nobody = await fact(e, 'nobody fact', { entity_slug: 'people/nobody' });
  const expired = await fact(e, 'expired fact', { entity_slug: 'people/bob' });
  expect(await e.expireFact(expired)).toBe(true);
  const [fencedRow] = await fenced(e, [{ fact: 'fenced fact', row_num: 2, source_markdown_slug: 'people/alice', entity_slug: 'people/alice' }]);
  await e.mergeOntologyFact({ entitySlug: 'people/alice', dimension: 'role', value: 'cto', source: 'people/alice', sourceId: SRC } as never);
  const zed = await fact(e, 'zed fact', { entity_slug: 'people/zed' }, 'other');
  const away = await fact(e, 'third fact', { entity_slug: 'people/alice' }, 'third');
  const name = namer({ loose, bob, onGone, alice, alice2, nobody, expired, fenced: fencedRow, zed, away });
  const view = (rows: Awaited<ReturnType<BrainEngine['listUnfencedFactRows']>>) => rows.map(r => ({
    id: name(r.id), source_id: r.source_id, entity_slug: r.entity_slug, fact: r.fact, kind: r.kind, visibility: r.visibility, notability: r.notability, context: r.context,
    valid_from: iso(r.valid_from), valid_until: iso(r.valid_until), source: r.source, confidence: num(r.confidence), claim_metric: r.claim_metric, claim_value: num(r.claim_value),
    claim_unit: r.claim_unit, claim_period: r.claim_period, attributed_to: r.attributed_to, page_exists: r.page_exists, trust_tier: r.trust_tier, flagged: r.flagged,
  }));
  const here = await e.listUnfencedFactRows({ fenceableSourceIds: [SRC] });
  const both = await e.listUnfencedFactRows({ fenceableSourceIds: ['other', SRC] });
  const otherOnly = await e.listUnfencedFactRows({ fenceableSourceIds: ['other'] });
  const unknown = await e.listUnfencedFactRows({ fenceableSourceIds: ['elsewhere'] });
  const none = await e.listUnfencedFactRows({ fenceableSourceIds: [] });
  expect(here.map(r => name(r.id))).toEqual(['alice', 'alice2', 'bob']);
  expect(both.map(r => name(r.id))).toEqual(['alice', 'alice2', 'bob', 'zed']); // source order, then entity, then id, whatever the order asked
  expect(otherOnly.map(r => name(r.id))).toEqual(['zed']);
  expect({ unknown, none }).toEqual({ unknown: [], none: [] });
  expect(here[0]).toMatchObject({
    fact: 'alice fact', kind: 'fact', visibility: 'private', notability: 'high', context: 'ctx', source: 'mcp:remember', claim_metric: 'arr', claim_unit: 'usd', claim_period: 'annual',
    attributed_to: 'user', page_exists: true, flagged: false,
  });
  expect(Number(here[0]!.claim_value)).toBe(1.5);
  expect(iso(here[0]!.valid_from)).toBe('2026-01-02T03:04:05.000Z');
  expect(iso(here[0]!.valid_until)).toBe('2031-01-02T03:04:05.000Z');
  expect(typeof here[0]!.trust_tier).toBe('string');
  expect(here.every(r => r.page_exists === true)).toBe(true);
  return { here: view(here), both: view(both), otherOnly: view(otherOnly), unknown, none };
}));

parityTest('listUnfencedFactRows lists in byte order of source and entity, whatever the server locale', { methods: ['listUnfencedFactRows'] }, tracked(async (e, b) => {
  // en_US.UTF-8 puts people/ä before people/z and ignores the hyphen of `a-b` against `aa`; byte order (COLLATE "C") reverses both.
  await createSource(e, b, 'a-b');
  await createSource(e, b, 'aa');
  for (const sourceId of ['a-b', 'aa']) {
    await e.putPage('people/z', note('Z', {}, 'person'), { sourceId });
    await e.putPage('people/ä', note('A umlaut', {}, 'person'), { sourceId });
  }
  const ids: Record<string, number> = {};
  for (const sourceId of ['aa', 'a-b']) {
    for (const entity of ['people/ä', 'people/z']) ids[`${sourceId}|${entity}`] = await fact(e, `fact of ${entity} in ${sourceId}`, { entity_slug: entity }, sourceId);
  }
  const name = namer(ids);
  const rows = await e.listUnfencedFactRows({ fenceableSourceIds: ['aa', 'a-b'] });
  const order = rows.map(r => name(r.id));
  expect(order).toEqual(['a-b|people/z', 'a-b|people/ä', 'aa|people/z', 'aa|people/ä']);
  return order;
}));

parityTest('listUnfencedFactRows flags a row a write-gate flag receipt suppresses, at or below the agent tier only', { methods: ['listUnfencedFactRows'] }, tracked(async (e, b) => {
  await e.putPage('people/alice', note('Alice', {}, 'person'));
  const plain = await fact(e, 'plain fact', { entity_slug: 'people/alice' });
  const credential = await fact(e, 'credential fact', { entity_slug: 'people/alice' });
  const override = await fact(e, 'override fact', { entity_slug: 'people/alice' });
  const standing = await fact(e, 'standing fact', { entity_slug: 'people/alice' });
  const exfiltration = await fact(e, 'exfiltration fact', { entity_slug: 'people/alice' });
  const mixed = await fact(e, 'mixed fact', { entity_slug: 'people/alice' });
  const otherFamily = await fact(e, 'other family fact', { entity_slug: 'people/alice' });
  const quarantined = await fact(e, 'quarantined fact', { entity_slug: 'people/alice' });
  const noFamily = await fact(e, 'no family fact', { entity_slug: 'people/alice' });
  const takeReceipt = await fact(e, 'take receipt fact', { entity_slug: 'people/alice' });
  const confirmed = await e.transaction(async (tx) => {
    await tx.applyTransactionSettings(['gbrain.write_trust_tier', 'gbrain.write_origin'], ['operator_curated', '"fixture"']);
    return fact(tx, 'confirmed fact', { entity_slug: 'people/alice' });
  });
  await receipt(e, b, credential, { reason_families: ['credential'] });
  await receipt(e, b, override, { reason_families: ['override'] });
  await receipt(e, b, standing, { reason_families: ['standing_instruction'] });
  await receipt(e, b, exfiltration, { reason_families: ['exfiltration'] });
  await receipt(e, b, mixed, { reason_families: ['pii', 'override'] });
  await receipt(e, b, otherFamily, { reason_families: ['pii'] });
  await receipt(e, b, quarantined, { verdict: 'quarantine', reason_families: ['credential'] });
  await receipt(e, b, noFamily, { reason_families: [] });
  await receipt(e, b, takeReceipt, { target_table: 'takes', reason_families: ['credential'] });
  await receipt(e, b, confirmed, { reason_families: ['credential'] });
  const name = namer({ plain, credential, override, standing, exfiltration, mixed, otherFamily, quarantined, noFamily, takeReceipt, confirmed });
  const rows = await e.listUnfencedFactRows({ fenceableSourceIds: [SRC] });
  const view = rows.map(r => ({ id: name(r.id), trust_tier: r.trust_tier, flagged: r.flagged }));
  const flagged = view.filter(r => r.flagged).map(r => r.id);
  expect(flagged).toEqual(['credential', 'override', 'standing', 'exfiltration', 'mixed']);
  expect(view.filter(r => !r.flagged).map(r => r.id)).toEqual(['plain', 'otherFamily', 'quarantined', 'noFamily', 'takeReceipt', 'confirmed']);
  expect(view.find(r => r.id === 'confirmed')!.trust_tier).toBe('operator_curated'); // a receipt on a row above the agent tier no longer suppresses it
  expect(view.find(r => r.id === 'plain')!.trust_tier).not.toBe('operator_curated');
  return view;
}));

parityTest('listHeldFenceFactRows lists a page\'s live fence rows by position, a conversation extractor\'s rows and expired rows apart', { methods: ['listHeldFenceFactRows'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const ids = await fenced(e, [
    { fact: 'fenced 2', row_num: 2, source_markdown_slug: 'people/alice', entity_slug: 'people/alice' },
    { fact: 'fenced 1', row_num: 1, source_markdown_slug: 'people/alice', entity_slug: 'people/alice', claim_metric: 'arr', claim_value: 2, claim_unit: 'usd', claim_period: 'annual', attributed_to: 'user', visibility: 'private',
      context: 'ctx', notability: 'high', confidence: 0.5, valid_from: new Date('2026-02-03T04:05:06Z'), valid_until: new Date('2030-02-03T04:05:06Z') },
    { fact: 'conversation', row_num: 3, source_markdown_slug: 'people/alice', entity_slug: 'people/alice', source: 'cli:extract-conversation-facts:segment' },
    { fact: 'expired', row_num: 4, source_markdown_slug: 'people/alice', entity_slug: 'people/alice' },
    { fact: 'no entity', row_num: 5, source_markdown_slug: 'people/alice' },
    { fact: 'elsewhere', row_num: 1, source_markdown_slug: 'people/bob', entity_slug: 'people/bob' },
  ]);
  expect(await e.expireFact(ids[3]!)).toBe(true);
  const away = await fenced(e, [{ fact: 'other source', row_num: 1, source_markdown_slug: 'people/alice', entity_slug: 'people/alice' }], 'other');
  const loose = await fact(e, 'unfenced about alice', { entity_slug: 'people/alice' });
  const name = namer({ two: ids[0], one: ids[1], conversation: ids[2], expired: ids[3], noEntity: ids[4], elsewhere: ids[5], away: away[0], loose });
  const held = await e.listHeldFenceFactRows(SRC, 'people/alice');
  const absent = await e.listHeldFenceFactRows(SRC, 'people/none');
  const otherSource = await e.listHeldFenceFactRows('other', 'people/alice');
  const unknownSource = await e.listHeldFenceFactRows('nowhere', 'people/alice');
  expect(held.map(r => name(r.id))).toEqual(['one', 'two', 'noEntity']);
  expect(held[0]).toMatchObject({ row_num: 1, fact: 'fenced 1', claim_metric: 'arr', claim_unit: 'usd', claim_period: 'annual', entity_slug: 'people/alice', source: 'fence', attributed_to: 'user', visibility: 'private', context: 'ctx', notability: 'high' });
  expect(Number(held[0]!.claim_value)).toBe(2);
  expect(Number(held[0]!.confidence)).toBe(0.5);
  expect(iso(held[0]!.valid_from)).toBe('2026-02-03T04:05:06.000Z');
  expect(iso(held[0]!.valid_until)).toBe('2030-02-03T04:05:06.000Z');
  expect(held[2]!.entity_slug).toBeNull();
  expect(otherSource.map(r => name(r.id))).toEqual(['away']);
  expect({ absent, unknownSource }).toEqual({ absent: [], unknownSource: [] });
  const view = (rows: typeof held) => rows.map(r => ({
    id: name(r.id), row_num: r.row_num, fact: r.fact, kind: r.kind, visibility: r.visibility, notability: r.notability, context: r.context, valid_from: iso(r.valid_from), valid_until: iso(r.valid_until),
    source: r.source, confidence: num(r.confidence), claim_metric: r.claim_metric, claim_value: num(r.claim_value), claim_unit: r.claim_unit, claim_period: r.claim_period,
    attributed_to: r.attributed_to, entity_slug: r.entity_slug,
  }));
  return { held: view(held), absent, otherSource: view(otherSource), unknownSource };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Held home rows and orphaned fence rows
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listHeldHomeRows lists the rows a holding page holds about another entity, with whether the entity page is live', { methods: ['listHeldHomeRows'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  for (const slug of [HOLDING, FOLDER_HOLDING, 'notes/plain', 'people/alice', 'people/gone']) await e.putPage(slug, note(slug, {}, slug.startsWith('people/') && slug !== FOLDER_HOLDING ? 'person' : 'note'));
  await e.putPage(HOLDING, note('Held elsewhere'), { sourceId: 'other' });
  await e.putPage('people/alice', note('Alice', {}, 'person'), { sourceId: 'other' });
  await e.softDeletePage('people/gone');
  const ids = await fenced(e, [
    { fact: 'held for gone', entity_slug: 'people/gone', source_markdown_slug: HOLDING, row_num: 3 },
    { fact: 'held for bob', entity_slug: 'people/bob', source_markdown_slug: HOLDING, row_num: 2, visibility: 'private', claim_metric: 'arr', claim_value: 3, attributed_to: 'user' },
    { fact: 'held for alice', entity_slug: 'people/alice', source_markdown_slug: HOLDING, row_num: 1 },
    { fact: 'held in a folder', entity_slug: 'people/carol', source_markdown_slug: FOLDER_HOLDING, row_num: 1 },
    { fact: 'held about nobody', source_markdown_slug: HOLDING, row_num: 4 },
    { fact: 'held about a holding page', entity_slug: HOLDING, source_markdown_slug: HOLDING, row_num: 5 },
    { fact: 'held then expired', entity_slug: 'people/alice', source_markdown_slug: HOLDING, row_num: 6 },
    { fact: 'on an ordinary page', entity_slug: 'people/alice', source_markdown_slug: 'notes/plain', row_num: 1 },
    { fact: 'on a missing page', entity_slug: 'people/alice', source_markdown_slug: 'notes/missing', row_num: 1 },
  ]);
  expect(await e.expireFact(ids[6]!)).toBe(true);
  const away = await fenced(e, [{ fact: 'held in another source', entity_slug: 'people/alice', source_markdown_slug: HOLDING, row_num: 1 }], 'other');
  const loose = await fact(e, 'unfenced about alice', { entity_slug: 'people/alice' });
  const name = namer({ gone: ids[0], bob: ids[1], alice: ids[2], folder: ids[3], nobody: ids[4], holdingEntity: ids[5], expired: ids[6], ordinary: ids[7], missing: ids[8], away: away[0], loose });
  const view = (rows: Awaited<ReturnType<BrainEngine['listHeldHomeRows']>>) => rows.map(r => ({
    id: name(r.id), source_id: r.source_id, entity_slug: r.entity_slug, from_slug: r.from_slug, fact: r.fact, visibility: r.visibility, claim_metric: r.claim_metric, claim_value: num(r.claim_value),
    attributed_to: r.attributed_to, page_exists: r.page_exists, old: r.old, held_since: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(r.held_since) ? '<iso-second>' : r.held_since,
  }));
  const now = await e.listHeldHomeRows(SRC, 0);
  const month = await e.listHeldHomeRows(SRC, 30);
  const century = await e.listHeldHomeRows(SRC, 36_500);
  const otherSource = await e.listHeldHomeRows('other', 0);
  const unknown = await e.listHeldHomeRows('nowhere', 0);
  // Ordered by entity, then id; the page flag tells a live entity page from a missing or deleted one.
  expect(now.map(r => `${name(r.id)}:${r.page_exists}`)).toEqual(['alice:true', 'bob:false', 'folder:false', 'gone:false']);
  expect(now.map(r => name(r.id))).toEqual(month.map(r => name(r.id)));
  expect(now.every(r => r.old === true)).toBe(true); // held longer than 0 days
  expect([...month, ...century].every(r => r.old === false)).toBe(true); // held for less than 30 days
  expect(now.map(r => r.from_slug)).toEqual([HOLDING, HOLDING, FOLDER_HOLDING, HOLDING]);
  expect(otherSource.map(r => name(r.id))).toEqual(['away']);
  expect(unknown).toEqual([]);
  return { now: view(now), month: view(month), century: view(century), otherSource: view(otherSource), unknown };
}));

/**
 * The SQL reads `days` as `(days || ' days')::interval` in the row's `old` column: a fraction counts as hours, a spelling with an
 * exponent, `NaN` or `Infinity` fails (22007), whole days outside int4 fail (22015), and a cutoff outside the timestamp range fails
 * (22008, "timestamp out of range"). The cast is a per-row expression: with no held row nothing fails. Every answer is compared
 * across the arms with its message, except one: the most negative count does not negate, and the server version words that 22008
 * differently (PGLite's Postgres 17 says "interval out of range", Postgres 16 says "timestamp out of range"). Its message is pinned
 * per arm: PGLite and Rust must give PGLite's text byte for byte, and the Postgres arm must give its own server's text for the cast.
 */
const MOST_NEGATIVE_DAYS = '-2147483648';
const PGLITE_MOST_NEGATIVE = { code: '22008', message: 'interval out of range' };
const rejectionText = (error: unknown) => ({ ...rejectionOf(error), message: error instanceof Error ? error.message : String(error) });
parityTest('listHeldHomeRows casts the day count as the SQL casts it: fractions count, and a bad count fails only once a row is held', { methods: ['listHeldHomeRows'] }, tracked(async (e, b) => {
  const DAYS = [0, 0.5, -0.5, 1.5, 2_000_000, NaN, Infinity, 1e21, 1e-7, 2_147_483_648, 2_147_483_647, 2_500_000, -2_147_483_648];
  const answer = async (days: number): Promise<unknown> => {
    try {
      return (await e.listHeldHomeRows(SRC, days)).map(r => r.old);
    } catch (error) {
      return rejectionText(error);
    }
  };
  const answers = async () => { const out: Record<string, unknown> = {}; for (const days of DAYS) out[String(days)] = await answer(days); return out; };
  await e.putPage(HOLDING, note('Holding'));
  await e.putPage('people/alice', note('Alice', {}, 'person'));
  const empty = await answers();
  await fenced(e, [{ fact: 'held for alice', entity_slug: 'people/alice', source_markdown_slug: HOLDING, row_num: 1 }]);
  const { [MOST_NEGATIVE_DAYS]: mostNegative, ...held } = await answers();
  // The SQL arms' oracle is their own server's answer to the same cast; the Rust arm owes PGLite's text.
  const serverCast = async () => e.executeRaw(`SELECT now() - ($1 || ' days')::interval AS cutoff`, [MOST_NEGATIVE_DAYS]).then(() => null, rejectionText);
  expect({ backend: b, mostNegative }).toEqual({ backend: b, mostNegative: b === 'rust' ? PGLITE_MOST_NEGATIVE : await serverCast() });
  if (b === 'pglite') expect(mostNegative).toEqual(PGLITE_MOST_NEGATIVE);
  expect(empty).toEqual(Object.fromEntries(DAYS.map(days => [String(days), []])));
  const outOfRange = { code: '22008', message: 'timestamp out of range' };
  expect(held).toEqual({
    '0': [true], '0.5': [false], '-0.5': [true], '1.5': [false], '2000000': [false],
    NaN: { code: '22007', message: 'invalid input syntax for type interval: "NaN days"' },
    Infinity: { code: '22007', message: 'invalid input syntax for type interval: "Infinity days"' },
    '1e+21': { code: '22007', message: 'invalid input syntax for type interval: "1e+21 days"' },
    '1e-7': { code: '22007', message: 'invalid input syntax for type interval: "1e-7 days"' },
    '2147483648': { code: '22015', message: 'interval field value out of range: "2147483648 days"' },
    '2147483647': outOfRange, '2500000': outOfRange,
  });
  return { empty, held, mostNegativeCode: (mostNegative as { code?: unknown }).code };
}));

parityTest('listOrphanedFenceRows lists the live fence rows whose page is gone or deleted, in id order, for one source', { methods: ['listOrphanedFenceRows'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/live', note('Live', {}, 'person'));
  await e.putPage('people/deleted', note('Deleted', {}, 'person'));
  await e.putPage('people/live', note('Live', {}, 'person'), { sourceId: 'other' });
  await e.softDeletePage('people/deleted');
  const ids = await fenced(e, [
    { fact: 'on the missing page', row_num: 1, source_markdown_slug: 'people/missing', entity_slug: 'people/missing' },
    { fact: 'on the live page', row_num: 1, source_markdown_slug: 'people/live', entity_slug: 'people/live' },
    { fact: 'on the deleted page', row_num: 1, source_markdown_slug: 'people/deleted', entity_slug: 'people/deleted' },
    { fact: 'on the missing page too', row_num: 2, source_markdown_slug: 'people/missing' },
    { fact: 'expired on a missing page', row_num: 1, source_markdown_slug: 'people/other-missing' },
  ]);
  expect(await e.expireFact(ids[4]!)).toBe(true);
  const loose = await fact(e, 'unfenced about a missing page', { entity_slug: 'people/missing' });
  const away = await fenced(e, [
    { fact: 'live in its own source', row_num: 1, source_markdown_slug: 'people/live' },
    { fact: 'missing in its own source', row_num: 1, source_markdown_slug: 'people/deleted' },
  ], 'other');
  const name = namer({ missing: ids[0], live: ids[1], deleted: ids[2], missingToo: ids[3], expired: ids[4], loose, awayLive: away[0], awayMissing: away[1] });
  const view = (rows: Awaited<ReturnType<BrainEngine['listOrphanedFenceRows']>>) => rows.map(r => ({ id: name(r.id), slug: r.slug }));
  const here = view(await e.listOrphanedFenceRows(SRC));
  const there = view(await e.listOrphanedFenceRows('other'));
  const nowhere = await e.listOrphanedFenceRows('nowhere');
  expect(here).toEqual([{ id: 'missing', slug: 'people/missing' }, { id: 'deleted', slug: 'people/deleted' }, { id: 'missingToo', slug: 'people/missing' }]);
  expect(there).toEqual([{ id: 'awayMissing', slug: 'people/deleted' }]);
  expect(nowhere).toEqual([]);
  return { here, there, nowhere };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Page reads: live entity pages, person titles, aliases
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listLiveEntityPages lists the live, non-retired pages of any type named, and marks a private page as not world-readable', { methods: ['listLiveEntityPages'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/alice', note('Alice Example', {}, 'person'));
  await e.putPage('people/bob', note('Bob Example', {}, 'person'));
  await e.putPage('people/carol', note('Carol Example', { visibility: 'private' }, 'person'));
  await e.putPage('people/dave', note('Dave Example', { readable_by: ['member:dave'] }, 'person'));
  await e.putPage('companies/acme', note('Acme Example', {}, 'company'));
  await e.putPage('people/merged', note('Merged Example', { merged_into: 'people/alice' }, 'person'));
  await e.putPage('people/redirect', note('Redirect Example', { status: 'redirect' }, 'person'));
  await e.putPage('people/uncanonical', note('Uncanonical Example', { canonical: false }, 'person'));
  await e.putPage('people/superseded', note('Superseded Example', { superseded_by: 'people/alice' }, 'person'));
  await e.putPage('people/blank', note('Blank Example', { merged_into: '   ' }, 'person'));
  await e.putPage('people/elsewhere', note('Elsewhere Example', {}, 'person'), { sourceId: 'other' });
  await e.softDeletePage('people/bob');
  const slugs = ['people/alice', 'people/bob', 'people/carol', 'people/dave', 'companies/acme', 'people/merged', 'people/redirect', 'people/uncanonical', 'people/superseded', 'people/blank', 'people/elsewhere', 'people/missing'];
  const bySlug = <T extends { slug: string }>(rows: T[]): T[] => sorted(rows, r => r.slug);
  const pages = bySlug(await e.listLiveEntityPages(SRC, slugs));
  const twice = bySlug(await e.listLiveEntityPages(SRC, ['people/alice', 'people/alice', 'people/carol']));
  const noSlugs = await e.listLiveEntityPages(SRC, []);
  const otherSource = bySlug(await e.listLiveEntityPages('other', slugs));
  const nowhere = await e.listLiveEntityPages('nowhere', slugs);
  expect(pages.map(p => [p.slug, p.type, p.world_readable])).toEqual([
    ['companies/acme', 'company', true],
    ['people/alice', 'person', true],
    ['people/blank', 'person', true],
    ['people/carol', 'person', false],
    ['people/dave', 'person', false],
  ]);
  expect(pages.map(p => p.title)).toEqual(['Acme Example', 'Alice Example', 'Blank Example', 'Carol Example', 'Dave Example']);
  expect(twice.map(p => p.slug)).toEqual(['people/alice', 'people/carol']);
  expect(otherSource.map(p => p.slug)).toEqual(['people/elsewhere']);
  expect({ noSlugs, nowhere }).toEqual({ noSlugs: [], nowhere: [] });
  return { pages, twice, noSlugs, otherSource, nowhere };
}));

parityTest('listLiveEntityPages marks a page under a restricted folder as not world-readable', { methods: ['listLiveEntityPages'] }, tracked(async (e, b) => {
  await createSource(e, b, 'ruled');
  await createSource(e, b, 'free');
  await restrictFolder(e, b, 'ruled', 'secret/', 'rule');
  await e.putPage('secret/plan', note('Plan', {}, 'concept'), { sourceId: 'ruled' });
  await e.putPage('open/plan', note('Open plan', {}, 'concept'), { sourceId: 'ruled' });
  await e.putPage('secret/plan', note('Plan', {}, 'concept'), { sourceId: 'free' });
  const slugs = ['secret/plan', 'open/plan'];
  const ruled = sorted(await e.listLiveEntityPages('ruled', slugs), r => r.slug);
  const free = sorted(await e.listLiveEntityPages('free', slugs), r => r.slug);
  expect(ruled.map(p => [p.slug, p.world_readable])).toEqual([['open/plan', true], ['secret/plan', false]]);
  expect(free.map(p => [p.slug, p.world_readable])).toEqual([['secret/plan', true]]);
  return { ruled, free };
}));

parityTest('listLivePersonTitles lists the live, non-retired person pages named, with their titles', { methods: ['listLivePersonTitles'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/alice', note('Alice Example', {}, 'person'));
  await e.putPage('people/bob', note('Bob Example', {}, 'person'));
  await e.putPage('people/carol', note('Carol Example', { visibility: 'private' }, 'person'));
  await e.putPage('people/merged', note('Merged Example', { merged_into: 'people/alice' }, 'person'));
  await e.putPage('companies/acme', note('Acme Example', {}, 'company'));
  await e.putPage('people/elsewhere', note('Elsewhere Example', {}, 'person'), { sourceId: 'other' });
  await e.softDeletePage('people/bob');
  const slugs = ['people/alice', 'people/bob', 'people/carol', 'people/merged', 'companies/acme', 'people/elsewhere', 'people/missing'];
  const bySlug = (rows: Array<{ slug: string; title: string | null }>) => sorted(rows, r => r.slug);
  const titles = bySlug(await e.listLivePersonTitles(SRC, slugs));
  const noSlugs = await e.listLivePersonTitles(SRC, []);
  const otherSource = bySlug(await e.listLivePersonTitles('other', slugs));
  const nowhere = await e.listLivePersonTitles('nowhere', slugs);
  const one = await e.listLivePersonTitles(SRC, ['people/alice']);
  expect(titles).toEqual([{ slug: 'people/alice', title: 'Alice Example' }, { slug: 'people/carol', title: 'Carol Example' }]);
  expect(one).toEqual([{ slug: 'people/alice', title: 'Alice Example' }]);
  expect(otherSource).toEqual([{ slug: 'people/elsewhere', title: 'Elsewhere Example' }]);
  expect({ noSlugs, nowhere }).toEqual({ noSlugs: [], nowhere: [] });
  return { titles, one, noSlugs, otherSource, nowhere };
}));

parityTest('listPageAliasNames lists the alias rows of the named pages of the source, and nothing for no pages', { methods: ['listPageAliasNames'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('companies/widget', note('Widget Co', {}, 'company'));
  await e.putPage('companies/gadget', note('Gadget Co', {}, 'company'));
  await e.putPage('companies/bare', note('Bare Co', {}, 'company'));
  await e.putPage('companies/widget', note('Widget Co', {}, 'company'), { sourceId: 'other' });
  await e.setPageAliases('companies/widget', SRC, ['wgco', 'copper fox']);
  await e.setPageAliases('companies/gadget', SRC, ['gdgt']);
  await e.setPageAliases('companies/widget', 'other', ['elsewhere alias']);
  const bySlug = (rows: Array<{ slug: string; alias_norm: string }>) => sorted(rows, r => `${r.slug}|${r.alias_norm}`);
  const widget = bySlug(await e.listPageAliasNames(SRC, ['companies/widget']));
  const several = bySlug(await e.listPageAliasNames(SRC, ['companies/gadget', 'companies/widget', 'companies/bare', 'companies/missing']));
  const bareOnly = await e.listPageAliasNames(SRC, ['companies/bare', 'companies/missing']);
  const noSlugs = await e.listPageAliasNames(SRC, []);
  const otherSource = bySlug(await e.listPageAliasNames('other', ['companies/widget', 'companies/gadget']));
  const nowhere = await e.listPageAliasNames('nowhere', ['companies/widget']);
  expect(widget).toEqual([{ slug: 'companies/widget', alias_norm: 'copper fox' }, { slug: 'companies/widget', alias_norm: 'wgco' }]);
  expect(several).toEqual([
    { slug: 'companies/gadget', alias_norm: 'gdgt' }, { slug: 'companies/widget', alias_norm: 'copper fox' }, { slug: 'companies/widget', alias_norm: 'wgco' },
  ]);
  expect(otherSource).toEqual([{ slug: 'companies/widget', alias_norm: 'elsewhere alias' }]);
  expect({ bareOnly, noSlugs, nowhere }).toEqual({ bareOnly: [], noSlugs: [], nowhere: [] });
  // Clearing the set leaves no row for the page.
  await e.setPageAliases('companies/gadget', SRC, []);
  const cleared = await e.listPageAliasNames(SRC, ['companies/gadget']);
  expect(cleared).toEqual([]);
  return { widget, several, bareOnly, noSlugs, otherSource, nowhere, cleared };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Capture duplicates and quoted pages
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listCaptureDuplicateCandidates lists the live facts of the source with the same fingerprint, newest first, at most the scan limit', { methods: ['listCaptureDuplicateCandidates'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const first = await fact(e, 'Alice likes green tea.', { entity_slug: 'people/alice', source: 'mcp:remember', source_session: 's1' });
  await pause(5);
  const second = await fact(e, 'alice  LIKES green tea', { entity_slug: null, source: 'cli:capture', source_session: 's2', visibility: 'private' });
  await pause(5);
  const third = await fact(e, 'ALICE likes green tea!!', { entity_slug: 'people/bob', source: 'mcp:remember', source_session: 's3', attributed_to: 'user' });
  await pause(5);
  const fourth = await fact(e, 'Alice likes green tea', { entity_slug: 'people/alice', source: 'mcp:remember', source_session: 's4', attributed_to: 'assistant' });
  const different = await fact(e, 'Alice likes black tea', { entity_slug: 'people/alice' });
  const expired = await fact(e, 'alice likes green tea', { entity_slug: 'people/alice' });
  expect(await e.expireFact(expired)).toBe(true);
  const lapsed = await fact(e, 'alice likes green tea', { entity_slug: 'people/alice', valid_until: LONG_AGO });
  const later = await fact(e, 'alice likes green tea', { entity_slug: 'people/alice', valid_until: new Date(Date.now() + 86_400_000) });
  const away = await fact(e, 'alice likes green tea', { entity_slug: 'people/alice' }, 'other');
  const name = namer({ first, second, third, fourth, different, expired, lapsed, later, away });
  const list = (over: Record<string, unknown> = {}) => e.listCaptureDuplicateCandidates({
    sourceId: SRC, visibilities: ['world', 'private'], fact: 'Alice likes green tea', attributedTo: null, replacingPage: null, scanLimit: 50, ...over,
  } as never);
  const names = (rows: Array<{ id: unknown }>) => rows.map(r => name(r.id));
  const all = await list();
  const worldOnly = await list({ visibilities: ['world'] });
  const privateOnly = await list({ visibilities: ['private'] });
  const noVisibility = await list({ visibilities: [] });
  const limited = await list({ scanLimit: 2 });
  const spoken = await list({ attributedTo: 'user' });
  const spokenByOther = await list({ attributedTo: 'other' });
  const otherSource = await list({ sourceId: 'other' });
  const nowhere = await list({ sourceId: 'nowhere' });
  const noMatch = await list({ fact: 'Something else entirely' });
  const punctuated = await list({ fact: '  ALICE likes   green tea?! ' });
  expect(names(all)).toEqual(['later', 'fourth', 'third', 'second', 'first']); // newest first, a lapsed or expired fact left out
  expect(names(worldOnly)).toEqual(['later', 'fourth', 'third', 'first']);
  expect(names(privateOnly)).toEqual(['second']);
  expect(names(limited)).toEqual(['later', 'fourth']);
  expect(names(spoken)).toEqual(['later', 'third', 'second', 'first']); // a fact spoken by someone else is left out, an unattributed one stays
  expect(names(otherSource)).toEqual(['away']);
  expect(names(punctuated)).toEqual(names(all));
  expect({ noVisibility, spokenByOther: names(spokenByOther).length, nowhere, noMatch }).toEqual({ noVisibility: [], spokenByOther: 3, nowhere: [], noMatch: [] });
  const view = (rows: typeof all) => rows.map(r => ({ id: name(r.id), entity_slug: r.entity_slug, source: r.source, source_session: r.source_session, created_at: typeof iso(r.created_at) }));
  expect(all.every(r => !Number.isNaN(new Date(r.created_at).getTime()))).toBe(true);
  return {
    all: view(all), worldOnly: names(worldOnly), privateOnly: names(privateOnly), noVisibility, limited: names(limited), spoken: names(spoken), spokenByOther: names(spokenByOther),
    otherSource: names(otherSource), nowhere, noMatch, punctuated: names(punctuated),
  };
}));

parityTest('listCaptureDuplicateCandidates leaves out a replaced page\'s own conversation rows and the facts of a member\'s page', { methods: ['listCaptureDuplicateCandidates'] }, tracked(async (e) => {
  const claim = 'Bob moved to Lima';
  const ids = await fenced(e, [
    { fact: claim, row_num: 1, source_markdown_slug: 'people/bob', entity_slug: 'people/bob', source: 'cli:extract-conversation-facts:segment' },
    { fact: claim, row_num: 2, source_markdown_slug: 'people/bob', entity_slug: 'people/bob', source: 'mcp:remember' },
    { fact: claim, row_num: 1, source_markdown_slug: 'people/carol', entity_slug: 'people/carol', source: 'cli:extract-conversation-facts:segment' },
    { fact: claim, row_num: 1, source_markdown_slug: 'memory/members/alice', entity_slug: 'people/alice', source: 'mcp:remember', visibility: 'private' },
    { fact: claim, row_num: 1, source_markdown_slug: 'memory/scope', entity_slug: 'people/dave', source: 'mcp:remember' },
    { fact: claim, row_num: 1, source_markdown_slug: 'memory/membership', entity_slug: 'people/erin', source: 'mcp:remember' },
  ]);
  const name = namer({ conversationOfBob: ids[0], savedOnBob: ids[1], conversationOfCarol: ids[2], member: ids[3], scope: ids[4], lookalike: ids[5] });
  const list = (replacingPage: string | null) => e.listCaptureDuplicateCandidates({ sourceId: SRC, visibilities: ['world', 'private'], fact: claim, attributedTo: null, replacingPage, scanLimit: 50 });
  const names = (rows: Array<{ id: unknown }>) => sorted(rows.map(r => String(name(r.id))));
  const plain = names(await list(null));
  const replacingBob = names(await list('people/bob'));
  const replacingOther = names(await list('people/zed'));
  expect(plain).toEqual(['conversationOfBob', 'conversationOfCarol', 'lookalike', 'savedOnBob']); // an owned memory page's rows are never candidates
  expect(replacingBob).toEqual(['conversationOfCarol', 'lookalike', 'savedOnBob']); // only the replaced page's own conversation rows go
  expect(replacingOther).toEqual(plain);
  return { plain, replacingBob, replacingOther };
}));

const QUOTED = ['transcript', 'chat'];
const BACKSTOP = [['sync:import', 'sync:'], ['mcp:put_page', 'put_page:']] as const;
const quotedPage = (type: string) => ({ type: type as never, title: type, compiled_truth: 'x', frontmatter: {} });

parityTest('listFactsFromQuotedPages finds facts from a quoted page by slug or backstop session in their own source, deleted pages included', { methods: ['listFactsFromQuotedPages'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('chats/a', quotedPage('chat'));
  await e.putPage('chats/gone', quotedPage('transcript'));
  await e.putPage('notes/n', quotedPage('note'));
  await e.softDeletePage('chats/gone');
  const names = ['bySlug', 'deletedPage', 'note', 'synced', 'put', 'crossed', 'noteSession', 'plain'];
  const rows: Record<string, Record<string, unknown>> = {
    bySlug: { source_markdown_slug: 'chats/a' },
    deletedPage: { source_markdown_slug: 'chats/gone' },
    note: { source_markdown_slug: 'notes/n' },
    synced: { source: 'sync:import', source_session: 'sync:chats/a' },
    put: { source: 'mcp:put_page', source_session: 'put_page:chats/a' },
    crossed: { source: 'sync:import', source_session: 'put_page:chats/a' },
    noteSession: { source: 'sync:import', source_session: 'sync:notes/n' },
    plain: {},
  };
  const out = await e.insertFacts(names.map((n, i) => ({ fact: n, kind: 'fact', visibility: 'world', source: 't', embedding: null, entity_slug: null, row_num: i + 1, source_markdown_slug: 'notes/seed', ...rows[n] })) as never, { source_id: SRC });
  const ids = new Map(names.map((n, i) => [n, Number(out.ids[i])]));
  const away = await e.insertFacts([{ fact: 'otherSource', kind: 'fact', visibility: 'world', source: 'sync:import', source_session: 'sync:chats/a', embedding: null, entity_slug: null, row_num: 1, source_markdown_slug: 'notes/seed' }] as never, { source_id: 'other' });
  ids.set('otherSource', Number(away.ids[0]));
  const byId = new Map([...ids].map(([n, id]) => [id, n]));
  const named = (got: readonly number[]) => sorted(got.map(id => byId.get(Number(id)) ?? `unknown:${id}`));
  const all = [...ids.values()];
  const answers = {
    quoted: named(await e.listFactsFromQuotedPages({ ids: [...all, all[0]!, 99_999_999], pageTypes: QUOTED, backstop: BACKSTOP })),
    withNotes: named(await e.listFactsFromQuotedPages({ ids: all, pageTypes: [...QUOTED, 'note'], backstop: BACKSTOP })),
    onlyAsked: named(await e.listFactsFromQuotedPages({ ids: [ids.get('bySlug')!, ids.get('plain')!], pageTypes: QUOTED, backstop: BACKSTOP })),
    noTypes: await e.listFactsFromQuotedPages({ ids: all, pageTypes: [], backstop: BACKSTOP }),
    noIds: await e.listFactsFromQuotedPages({ ids: [], pageTypes: QUOTED, backstop: BACKSTOP }),
    missingIds: await e.listFactsFromQuotedPages({ ids: [99_999_998, 99_999_999], pageTypes: QUOTED, backstop: BACKSTOP }),
  };
  expect(answers).toEqual({
    quoted: ['bySlug', 'deletedPage', 'put', 'synced'], // the other source's backstop fact names a page of its own source, which does not exist there
    withNotes: ['bySlug', 'deletedPage', 'note', 'noteSession', 'put', 'synced'],
    onlyAsked: ['bySlug'],
    noTypes: [],
    noIds: [],
    missingIds: [],
  });
  return answers;
}));

parityTest('listFactsFromQuotedPages follows a derivation input edge to a quoted page', { methods: ['listFactsFromQuotedPages'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('chats/a', quotedPage('chat'));
  await e.putPage('chats/gone', quotedPage('transcript'));
  await e.putPage('chats/x', quotedPage('chat'), { sourceId: 'other' });
  await e.putPage('notes/n', quotedPage('note'));
  const pageId = async (slug: string, sourceId = SRC) => String((await e.getPage(slug, { sourceId }))!.id);
  const chat = await pageId('chats/a');
  const gone = await pageId('chats/gone');
  const elsewhere = await pageId('chats/x', 'other');
  const noteId = await pageId('notes/n');
  await e.softDeletePage('chats/gone');
  const inputs: Record<string, { table: string; id: string }> = {
    derived: { table: 'pages', id: chat },
    fromDeleted: { table: 'pages', id: gone },
    fromOtherSource: { table: 'pages', id: elsewhere },
    padded: { table: 'pages', id: `00${chat}` },
    fromNote: { table: 'pages', id: noteId },
    notAPage: { table: 'facts', id: chat },
    notDigits: { table: 'pages', id: `${chat}a` },
    tooLong: { table: 'pages', id: chat.padStart(19, '0') },
  };
  const names = [...Object.keys(inputs), 'plain'];
  const out = await e.insertFacts(names.map((n, i) => ({ fact: n, kind: 'fact', visibility: 'world', source: 't', embedding: null, entity_slug: null, row_num: i + 1, source_markdown_slug: 'notes/seed' })) as never, { source_id: SRC });
  const ids = new Map(names.map((n, i) => [n, Number(out.ids[i])]));
  for (const [n, input] of Object.entries(inputs)) await e.recordDerivationEdges({ table: 'facts', id: String(ids.get(n)) }, SRC, [input]);
  const byId = new Map([...ids].map(([n, id]) => [id, n]));
  const answers = sorted((await e.listFactsFromQuotedPages({ ids: [...ids.values()], pageTypes: QUOTED, backstop: BACKSTOP })).map(id => byId.get(Number(id)) ?? `unknown:${id}`));
  const noteToo = sorted((await e.listFactsFromQuotedPages({ ids: [...ids.values()], pageTypes: [...QUOTED, 'note'], backstop: BACKSTOP })).map(id => byId.get(Number(id)) ?? `unknown:${id}`));
  expect(answers).toEqual(['derived', 'fromDeleted', 'fromOtherSource', 'padded']);
  expect(noteToo).toEqual(['derived', 'fromDeleted', 'fromNote', 'fromOtherSource', 'padded']);
  return { answers, noteToo };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Single-fact reads: review mark, supersession replacement, withdrawal anchor
// ---------------------------------------------------------------------------------------------------------------------

parityTest('readReviewAcceptedMark finds an expired fact whose context carries the mark, in the asked source', { methods: ['readReviewAcceptedMark'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const marked = await fact(e, 'marked and expired', { entity_slug: 'people/a', context: 'forgotten: review:7' });
  const active = await fact(e, 'marked and active', { entity_slug: 'people/a', context: 'forgotten: review:7' });
  const unmarked = await fact(e, 'unmarked and expired', { entity_slug: 'people/a', context: 'something else' });
  const bare = await fact(e, 'no context and expired', { entity_slug: 'people/a' });
  const longer = await fact(e, 'longer mark and expired', { entity_slug: 'people/a', context: 'forgotten: review:77 and more' });
  const shouty = await fact(e, 'shouty mark and expired', { entity_slug: 'people/a', context: 'FORGOTTEN: REVIEW:9' });
  const literal = await fact(e, 'wildcard mark and expired', { entity_slug: 'people/a', context: 'axb' });
  const percent = await fact(e, 'percent mark and expired', { entity_slug: 'people/a', context: '100% sure' });
  const away = await fact(e, 'other source and expired', { entity_slug: 'people/a', context: 'forgotten: review:7' }, 'other');
  for (const id of [marked, unmarked, bare, longer, shouty, literal, percent, away]) expect(await e.expireFact(id)).toBe(true);
  const name = namer({ marked, active, unmarked, bare, longer, shouty, literal, percent, away });
  const ask = async (id: number, mark: string, sourceId = SRC) => {
    const row = await e.readReviewAcceptedMark(id, sourceId, mark);
    return row === null ? null : name(row.id);
  };
  const out = {
    found: await ask(marked, 'review:7'),
    activeFact: await ask(active, 'review:7'),
    otherMark: await ask(marked, 'review:8'),
    unmarked: await ask(unmarked, 'review:7'),
    noContext: await ask(bare, 'review:7'),
    wrongSource: await ask(marked, 'review:7', 'other'),
    otherSource: await ask(away, 'review:7', 'other'),
    missing: await ask(999_999, 'review:7'),
    longerContext: await ask(longer, 'review:7'),
    caseDiffers: await ask(shouty, 'review:9'),
    caseMatches: await ask(shouty, 'REVIEW:9'),
    underscoreIsLiteral: await ask(literal, 'a_b'),
    percentIsLiteral: await ask(percent, '%'),
    percentInContext: await ask(percent, '100%'),
    emptyMark: await ask(marked, ''),
  };
  expect(out).toEqual({
    found: 'marked', activeFact: null, otherMark: null, unmarked: null, noContext: null, wrongSource: null, otherSource: 'away', missing: null, longerContext: 'longer',
    caseDiffers: null, caseMatches: 'shouty', underscoreIsLiteral: null, percentIsLiteral: 'percent', percentInContext: 'percent', emptyMark: 'marked',
  });
  return out;
}));

parityTest('readSupersessionReplacement reads the replacement\'s fence row, whether both facts share a page, and both validity starts and the old end', { methods: ['readSupersessionReplacement'] }, tracked(async (e) => {
  const [newFenced, oldSame, oldOther, newNoDate] = await fenced(e, [
    { fact: 'new on page a', row_num: 7, source_markdown_slug: 'notes/a', valid_from: new Date('2026-03-01T00:00:00Z') },
    { fact: 'old on page a', row_num: 8, source_markdown_slug: 'notes/a', valid_from: new Date('2025-01-01T00:00:00Z'), valid_until: new Date('2026-02-28T00:00:00Z') },
    { fact: 'old on page b', row_num: 1, source_markdown_slug: 'notes/b', valid_from: new Date('2024-06-01T00:00:00Z') },
    { fact: 'new on page a without dates', row_num: 9, source_markdown_slug: 'notes/a' },
  ]) as [number, number, number, number];
  const newLoose = await fact(e, 'new loose', { valid_from: new Date('2026-04-01T12:00:00Z') });
  const oldLoose = await fact(e, 'old loose', { valid_from: new Date('2025-04-01T12:00:00Z') });
  const name = namer({ newFenced, oldSame, oldOther, newNoDate, newLoose, oldLoose });
  const read = async (label: string, newId: number, oldId: number) => {
    const r = await e.readSupersessionReplacement(newId, oldId);
    return { label, row: r === null ? null : { row_num: num(r.row_num), same_page: r.same_page, valid_from: iso(r.valid_from), old_from: iso(r.old_from), old_until: iso(r.old_until) } };
  };
  const out = [
    await read('same page', newFenced, oldSame),
    await read('other page', newFenced, oldOther),
    await read('no dates', newNoDate, oldOther),
    await read('both loose', newLoose, oldLoose),
    await read('loose new, paged old', newLoose, oldSame),
    await read('paged new, loose old', newFenced, oldLoose),
    await read('itself', newFenced, newFenced),
    await read('missing new', 999_999, oldSame),
    await read('missing old', newFenced, 999_999),
    await read('both missing', 999_998, 999_999),
  ];
  expect(name(newFenced)).toBe('newFenced');
  expect(out.map(o => o.row)).toEqual([
    { row_num: 7, same_page: true, valid_from: '2026-03-01T00:00:00.000Z', old_from: '2025-01-01T00:00:00.000Z', old_until: '2026-02-28T00:00:00.000Z' },
    { row_num: 7, same_page: false, valid_from: '2026-03-01T00:00:00.000Z', old_from: '2024-06-01T00:00:00.000Z', old_until: null },
    { row_num: 9, same_page: false, valid_from: null, old_from: '2024-06-01T00:00:00.000Z', old_until: null },
    { row_num: null, same_page: true, valid_from: '2026-04-01T12:00:00.000Z', old_from: '2025-04-01T12:00:00.000Z', old_until: null },
    { row_num: null, same_page: false, valid_from: '2026-04-01T12:00:00.000Z', old_from: '2025-01-01T00:00:00.000Z', old_until: '2026-02-28T00:00:00.000Z' },
    { row_num: 7, same_page: false, valid_from: '2026-03-01T00:00:00.000Z', old_from: '2025-04-01T12:00:00.000Z', old_until: null },
    { row_num: 7, same_page: true, valid_from: '2026-03-01T00:00:00.000Z', old_from: '2026-03-01T00:00:00.000Z', old_until: null },
    null, null, null,
  ]);
  return out;
}));

parityTest('readWithdrawalAnchor says whether the withdrawal ledger covers one fact of the source, or null when the fact is not there', { methods: ['readWithdrawalAnchor'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const plain = await fact(e, 'a world fact', { entity_slug: 'people/a', visibility: 'world' });
  const withdrawn = await fact(e, 'a withdrawn fact', { entity_slug: 'people/a', visibility: 'world' });
  const sameClaimOtherEntity = await fact(e, 'a withdrawn fact', { entity_slug: 'people/b', visibility: 'world' });
  const retyped = await fact(e, 'A Withdrawn   Fact!', { entity_slug: 'people/c', visibility: 'world' });
  const privateCopy = await fact(e, 'a withdrawn fact', { entity_slug: 'people/a', visibility: 'private' });
  const scoped = await fact(e, 'a scoped withdrawal', { entity_slug: 'people/a', visibility: 'world' });
  const scopedOther = await fact(e, 'a scoped withdrawal', { entity_slug: 'people/b', visibility: 'world' });
  const away = await fact(e, 'a withdrawn fact', { entity_slug: 'people/a', visibility: 'world' }, 'other');
  const [memberPage, memberScoped] = await fenced(e, [
    { fact: 'a withdrawn fact', row_num: 1, source_markdown_slug: 'memory/members/alice', entity_slug: 'people/a', visibility: 'world' },
    { fact: 'a member withdrawal', row_num: 2, source_markdown_slug: 'memory/members/alice', entity_slug: 'people/a', visibility: 'world' },
  ]);
  expect(await e.insertFactWithdrawal(SRC, 'world', 'a withdrawn fact', '*', '2026-06-01T00:00:00Z')).toBe(true);
  expect(await e.insertFactWithdrawal(SRC, 'world', 'a scoped withdrawal', 'people/a', '2026-06-01T00:00:00Z')).toBe(true);
  expect(await e.insertFactWithdrawal(SRC, 'world', 'a member withdrawal', 'memory/members/alice', '2026-06-01T00:00:00Z')).toBe(true);
  const name = namer({ plain, withdrawn, sameClaimOtherEntity, retyped, privateCopy, scoped, scopedOther, away, memberPage, memberScoped });
  const ask = (id: number, sourceId = SRC) => e.readWithdrawalAnchor(id, sourceId);
  const out = {
    plain: await ask(plain),
    withdrawn: await ask(withdrawn),
    sameClaimOtherEntity: await ask(sameClaimOtherEntity),
    retyped: await ask(retyped),
    privateCopy: await ask(privateCopy),
    scoped: await ask(scoped),
    scopedOtherEntity: await ask(scopedOther),
    otherSourceFact: await ask(away, 'other'),
    wrongSource: await ask(withdrawn, 'other'),
    memberPageStarWithdrawal: await ask(memberPage!),
    memberPageOwnWithdrawal: await ask(memberScoped!),
    missing: await ask(999_999),
  };
  expect(name(withdrawn)).toBe('withdrawn');
  expect(out).toEqual({
    plain: { withdrawn: false }, withdrawn: { withdrawn: true }, sameClaimOtherEntity: { withdrawn: true }, retyped: { withdrawn: true }, privateCopy: { withdrawn: false },
    scoped: { withdrawn: true }, scopedOtherEntity: { withdrawn: false }, otherSourceFact: { withdrawn: false }, wrongSource: null,
    memberPageStarWithdrawal: { withdrawn: false }, memberPageOwnWithdrawal: { withdrawn: true }, missing: null,
  });
  return out;
}));

// ---------------------------------------------------------------------------------------------------------------------
// The A1 reads: orphaned fence holds, a page version row, the revision a proposal targets
// ---------------------------------------------------------------------------------------------------------------------

/** A held fence row through the typed `recordHeldGenerationRow`. */
const hold = (e: BrainEngine, kind: string, owner: string, runId: string, holdId: string) =>
  e.recordHeldGenerationRow({ sourceId: SRC, kind, ownerKey: owner }, { holdId, runId, inputPin: null, inputSize: null, setHash: `set-${holdId}`, reason: 'fence_absent', context: JSON.stringify({ read: 'absent', rows: 2, writer: 'w' }), proposal: null, proposalBytes: 0 });

parityTest('listOrphanedFenceHoldRows lists held fence rows whose page is gone and which keep no live fact, and narrows by owner, run, id and time', { methods: ['listOrphanedFenceHoldRows'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('kept/page', note('Kept'));
  await e.putPage('soft/page', note('Soft'));
  await e.softDeletePage('soft/page');
  await fenced(e, [{ fact: 'still live', row_num: 1, source_markdown_slug: 'live/facts' }]);
  const gone = await fenced(e, [{ fact: 'expired', row_num: 1, source_markdown_slug: 'lapsed/facts' }]);
  expect(await e.expireFact(gone[0]!)).toBe(true);
  await hold(e, 'fact_fence', 'page:gone/page', 'run-1', 'h-orphan');
  await hold(e, 'take_fence', 'page:gone/page', 'run-2', 'h-take-orphan');
  await hold(e, 'fact_fence', 'page:kept/page', 'run-1', 'h-kept');
  await hold(e, 'fact_fence', 'page:soft/page', 'run-1', 'h-soft');
  await hold(e, 'fact_fence', 'page:live/facts', 'run-1', 'h-live-facts');
  await hold(e, 'take_fence', 'page:live/facts', 'run-1', 'h-live-facts-take');
  await hold(e, 'fact_fence', 'page:lapsed/facts', 'run-1', 'h-lapsed');
  await hold(e, 'fact_fence', 'not-a-page', 'run-1', 'h-not-page');
  await hold(e, 'other_kind', 'page:gone/other-kind', 'run-1', 'h-other-kind');
  const kinds = ['fact_fence', 'take_fence'];
  const view = (rows: Awaited<ReturnType<BrainEngine['listOrphanedFenceHoldRows']>>) => rows.map(r => ({
    kind: r.kind, owner: r.owner_key, hold: r.hold_id, reason: r.held_reason, context: r.held_context, source: r.source_id,
    idIsNumber: typeof r.id === 'number', createdIsText: typeof r.created_at === 'string' && r.created_at.length > 10,
  }));
  const all = await e.listOrphanedFenceHoldRows([SRC], kinds);
  expect(view(all).map(r => r.hold)).toEqual(['h-orphan', 'h-take-orphan', 'h-live-facts-take', 'h-lapsed']);
  const first = all[0]!;
  const out = {
    all: view(all),
    ordered: all.every((r, i) => i === 0 || r.created_at >= all[i - 1]!.created_at),
    oneOwner: view(await e.listOrphanedFenceHoldRows([SRC], kinds, { ownerKey: 'page:gone/page' })),
    oneRun: view(await e.listOrphanedFenceHoldRows([SRC], kinds, { runId: 'run-2' })),
    oneId: view(await e.listOrphanedFenceHoldRows([SRC], kinds, { id: first.id })),
    since: view(await e.listOrphanedFenceHoldRows([SRC], kinds, { since: '2020-01-01T00:00:00.000Z' })).length,
    later: await e.listOrphanedFenceHoldRows([SRC], kinds, { since: '2999-01-01T00:00:00.000Z' }),
    factOnly: view(await e.listOrphanedFenceHoldRows([SRC], ['fact_fence'])).map(r => r.hold),
    otherSource: await e.listOrphanedFenceHoldRows(['other'], kinds),
    noKinds: await e.listOrphanedFenceHoldRows([SRC], []),
  };
  expect(out.oneOwner.map(r => r.hold)).toEqual(['h-orphan', 'h-take-orphan']);
  expect(out.oneRun.map(r => r.hold)).toEqual(['h-take-orphan']);
  expect(out.oneId.map(r => r.hold)).toEqual(['h-orphan']);
  expect(out.since).toBe(4);
  expect(out.later).toEqual([]);
  expect(out.factOnly).toEqual(['h-orphan', 'h-lapsed']);
  return out;
}));

parityTest('readPageVersion reads the whole version row of a page by version id and page id, and nothing for another page or an unknown id', { methods: ['readPageVersion', 'createVersion'] }, tracked(async (e) => {
  const page = await e.putPage('v/page', { ...note('V', { k: 1 }), compiled_truth: 'first body', timeline: 'a timeline' });
  await e.addTag('v/page', 'alpha');
  const made = await e.createVersion('v/page');
  const other = await e.putPage('v/other', note('Other'));
  const otherMade = await e.createVersion('v/other');
  await e.putPage('v/page', { ...note('V', { k: 2 }), compiled_truth: 'second body' });
  const row = (await e.readPageVersion(Number(made.id), Number(page.id)))!;
  expect(row).not.toBeNull();
  const shape = Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v === null ? 'null' : v instanceof Date ? 'date' : Array.isArray(v) ? 'array' : typeof v])) as Record<string, string>;
  const out = {
    columns: Object.keys(row).sort(),
    shape,
    body: { compiled_truth: row.compiled_truth, timeline: row.timeline, title: row.title, type: row.type, tags: row.tags, frontmatter: row.frontmatter, is_deleted: row.is_deleted, source_path: row.source_path },
    segmented: { body_storage: row.body_storage, body_generation: row.body_generation, body_bytes: row.body_bytes },
    receipts: { write_request_id: row.write_request_id, change_reason: row.change_reason, successor_pruned: row.successor_pruned, write_origin: row.write_origin },
    trust_tier: row.trust_tier,
    ids: { id: Number(row.id) === Number(made.id), page: Number(row.page_id) === Number(page.id) },
    revision: row.knowledge_revision === made.knowledge_revision,
    snapshotAt: Number.isNaN(new Date(row.snapshot_at as never).getTime()) ? 'invalid' : 'valid',
    otherPage: await e.readPageVersion(Number(made.id), Number(other.id)),
    otherVersion: (await e.readPageVersion(Number(otherMade.id), Number(other.id)))?.compiled_truth,
    wrongPageForOther: await e.readPageVersion(Number(otherMade.id), Number(page.id)),
    unknown: await e.readPageVersion(Number(made.id) + 10_000, Number(page.id)),
    negative: await e.readPageVersion(-1, Number(page.id)),
    refused: await settleExact(() => e.readPageVersion(Number(made.id) + 0.5, Number(page.id))),
  };
  expect(out.refused).toEqual({ rejected: true, code: '22P02', message: `invalid input syntax for type integer: "${Number(made.id) + 0.5}"` }); // page_versions.id is an int4 column
  expect(out.body.compiled_truth).toBe('first body');
  expect(out.otherPage).toBeNull();
  return { ...out, refused: maskId(out.refused) };
}));

/** A pending trust proposal: the typed member on the SQL arms, the store's own writer on Rust (which serves no engine member for it yet). */
async function proposeOn(e: BrainEngine, b: ParityBackend, table: 'pages' | 'facts', id: number): Promise<number> {
  const input = { action: 'forget' as const, sourceId: SRC, target: { table, id }, before: {}, proposer: 'parity' };
  const made = b === 'rust' ? await (e as unknown as RustEngine).openStore('readProposalTargetRevision').brain.insertTrustProposal(input as never) as { id: number } : await e.insertTrustProposal(input);
  return Number(made.id);
}

parityTest('readProposalTargetRevision reads the revision of the page a proposal targets, and nothing for another table, a missing page or an unknown proposal', { methods: ['readProposalTargetRevision'] }, tracked(async (e, b) => {
  const page = await e.putPage('p/target', note('Target'));
  const first = await proposeOn(e, b, 'pages', Number(page.id));
  const factId = await fact(e, 'a fact to target');
  const onFact = await proposeOn(e, b, 'facts', factId);
  const onMissing = await proposeOn(e, b, 'pages', Number(page.id) + 5_000);
  const pageRevision = page.knowledge_revision as string;
  expect(pageRevision).toEqual(expect.any(String));
  const before = await e.readProposalTargetRevision(first);
  expect(before).toBe(pageRevision);
  const rewritten = await e.putPage('p/target', { ...note('Target'), compiled_truth: 'changed body' });
  const rewrittenRevision = rewritten.knowledge_revision as string;
  const after = await e.readProposalTargetRevision(first);
  expect(after).toBe(rewrittenRevision);
  expect(after).not.toBe(before);
  await e.softDeletePage('p/target');
  const out = {
    before: typeof before, matchesPage: before === pageRevision, moved: after !== before, afterMatches: after === rewrittenRevision,
    deletedStill: (await e.readProposalTargetRevision(first)) === rewrittenRevision,
    onFact: await e.readProposalTargetRevision(onFact),
    onMissing: await e.readProposalTargetRevision(onMissing),
    unknown: await e.readProposalTargetRevision(first + 9_000),
    refused: await settleExact(() => e.readProposalTargetRevision(first + 0.5)),
  };
  expect(out.refused).toEqual({ rejected: true, code: '22P02', message: `invalid input syntax for type bigint: "${first + 0.5}"` }); // trust_proposals.id is an int8 column
  return { ...out, refused: maskId(out.refused) };
}));

/** A proposal id past 2^53 is read by the digits JavaScript prints for it: the SQL engines bind `String(n)`, so `2**62` looks up `4611686018427388000`, not the exact double `4611686018427387904`. */
parityTest('readProposalTargetRevision reads a proposal by the digits JavaScript prints for its id, past 2^53', { methods: ['readProposalTargetRevision'] }, tracked(async (e, b) => {
  const printed = String(2 ** 62);
  expect(printed).toBe('4611686018427388000');
  const revision = await seedProposalOnPage(e, b, { sourceId: SRC, slug: 'p/high-id-target', title: 'High id target', id: printed });
  const found = await e.readProposalTargetRevision(2 ** 62);
  const neighbour = await e.readProposalTargetRevision(2 ** 62 - 1024);
  expect(found).toBe(revision);
  expect(neighbour).toBeNull();
  return { found: found === revision, neighbour };
}));
