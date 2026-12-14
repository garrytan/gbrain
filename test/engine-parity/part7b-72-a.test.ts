/**
 * Part 7b (7.2 fences, trust tiers and fact text), first half: parity for 22 of the BrainEngine members area 72 adds.
 * Every case seeds through typed members (the harness fixtures `createSource`, `restrictFolder` and `setPageOrigin` are
 * the only backend switches, as in the other parity files; the two native-store seeds, `insertFactWithdrawal` and
 * the page-origin write, follow the same `backend === 'rust'` pattern the existing direct parity files use), reads
 * through the member under test, and owns a positive effect and a control. Each scenario runs behind `track`: a typed
 * refusal from ANY call (setup, a member, a transaction handle) fails the case, and the afterAll check proves every
 * selected arm reached every member.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, createSource, restrictFolder, setPageOrigin, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { maintenanceTransaction } from '../../src/core/persistence/attribution.ts';
import type { TrustTier, WriteTrust } from '../../src/core/trust/tier.ts';
import { publishFenceGeneration, fenceOwnerKey, fenceReadOf, FACT_FENCE_KIND, TAKE_FENCE_KIND, fenceRowKey, factRowIdentity, takeRowIdentity, type FenceGenerationRequest } from '../../src/core/generations/fence.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END } from '../../src/core/facts-fence.ts';
import master from '../fixtures/part7b-72-master-sql.json';
import { REFUSAL_MARK, settleRejection, settleRejectionExact } from '../helpers/parity-rejections.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';

const { parityTest, selected } = parityArms(testBackends());

const MEMBERS = [
  'listRetiredFenceItems', 'listInlineVersionTexts', 'hasActiveFactText', 'hasTakeClaim', 'readFactTrustTier', 'listFenceFactRowNums', 'listTakeRowNums',
  'readLiveFactRowTier', 'readTakeRowTierByClaim', 'listFenceRowClaims', 'countSegmentedVersionsOfPage', 'countSegmentedFencePages', 'listPageStates',
  'listRecordedFenceItemKeys', 'hasBodylessPageVersion', 'listFenceVersionBodies', 'readFenceOriginGone', 'readFenceHoldFiles', 'readRowTrustTier',
  'readTrustGeneration', 'readFactEntitySlugById', 'readFactCacheWatermark', 'readPageKind',
] as const;
const MEMBER_SET: ReadonlySet<string> = new Set(MEMBERS);
const onlyMember = process.env.P7B72A_ONLY_MEMBER as typeof MEMBERS[number] | undefined;
const reached = new Set<string>();

const refusal = (member: string, error: unknown): unknown =>
  (error as { code?: unknown } | null)?.code === 'engine_capability_missing' ? new Error(`${member}: ${REFUSAL_MARK} (${(error as Error).message})`) : error;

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
const MASTER_LATEST_VERSION_SQL = (master.callers as unknown as Record<string, { text: string }>).latestPageVersionId!.text;
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const note = (title: string, compiled_truth = title, extra: Record<string, unknown> = {}) => ({ type: 'note' as const, title, compiled_truth, timeline: '', ...extra });
const trustAt = (tier: TrustTier): WriteTrust => ({ tier, origin: { channel: 'test:fixture' } });

/** One fact through the typed `insertFact`, written at `tier`; returns the id as a number. */
async function fact(e: BrainEngine, text: string, extra: Record<string, unknown> = {}, sourceId = SRC, tier: TrustTier = 'operator_curated'): Promise<number> {
  const out = await maintenanceTransaction(e, tx => tx.insertFact({ fact: text, entity_slug: null, kind: 'fact', visibility: 'world', source: 't', embedding: null, ...extra } as never, { source_id: sourceId }), trustAt(tier));
  expect(out.status).toBe('inserted');
  return Number(out.id);
}
/** Fenced rows (a row number on a page) through the typed `insertFacts`, written at `tier`; returns the ids in row order. */
async function fenced(e: BrainEngine, rows: Array<Record<string, unknown>>, sourceId = SRC, tier: TrustTier = 'operator_curated'): Promise<number[]> {
  const out = await maintenanceTransaction(e, tx => tx.insertFacts(rows.map(r => ({ kind: 'fact', visibility: 'world', source: 'fence', embedding: null, entity_slug: null, ...r })) as never, { source_id: sourceId }), trustAt(tier));
  return out.ids.map(Number);
}
/** Maps a generated id back to the name the case gave it. */
const namer = (names: Record<string, number | undefined>) => {
  const byId = new Map(Object.entries(names).filter(([, id]) => id !== undefined).map(([name, id]) => [Number(id), name]));
  return (id: unknown): string | null => (id == null ? null : byId.get(Number(id)) ?? `unknown:${String(id)}`);
};
/** Runs one call; an ordinary rejection answers `{ rejected, code }` (its SQLSTATE, null for a plain error), while a panic-derived `internal_error`, a typed refusal or a JavaScript runtime error fails the case. */
const settle = settleRejection;
const settleExact = settleRejectionExact;
/** Ids differ between engines, so a case that compared a message holding one would fail on the seed, not the engine: the exact message is asserted per arm, and the answer compared across arms names a seeded id as `<id>`. */
const maskId = <T extends object>(settled: T): T => ('message' in settled ? { ...settled, message: String(settled.message).replace(/"[^"]*"$/, '"<id>"') } : settled);
/** A timestamp text from any engine (`2026-03-01 00:00:00+00`, ISO) as one ISO instant. */
const instant = (text: string | null): string | null => {
  if (text === null) return null;
  const iso = text.includes('T') ? text : text.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00');
  return new Date(/Z|[+-]\d\d:?\d\d$/.test(iso) ? iso : `${iso}Z`).toISOString();
};

const PAGE = 'notes/fence-page';
const factsBlock = (rows: string[]) => `${FACTS_FENCE_BEGIN}\n${rows.join('\n')}\n${FACTS_FENCE_END}`;
const FENCE_TEXT = factsBlock(['| 1 | a claim | fact | 1.0 | world | medium | 2026-01-01 |  | chat |  |']);

const factItem = (rowNum: number, fact: string, preimage?: Record<string, unknown>) => {
  const identityHash = factRowIdentity({ row_num: rowNum, fact, visibility: 'world' });
  return { key: fenceRowKey(rowNum, identityHash), identityHash, ...(preimage ? { preimage } : {}) };
};
const takeItem = (rowNum: number, claim: string, preimage?: Record<string, unknown>) => {
  const identityHash = takeRowIdentity({ row_num: rowNum, claim, kind: 'belief', holder: 'world' });
  return { key: fenceRowKey(rowNum, identityHash), identityHash, ...(preimage ? { preimage } : {}) };
};
let seeded = 0;
/**
 * Records one fence generation for a page. The SQL engines run the typed publish every fence writer runs; the Rust engine's
 * ledger writer is not a typed member yet, so its arm records the same rows through the native ledger activation (the
 * seed only: every read the cases make goes through the members under test).
 */
async function publish(e: BrainEngine, b: ParityBackend, request: Partial<FenceGenerationRequest> & Pick<FenceGenerationRequest, 'kind' | 'slug' | 'items' | 'retire'>) {
  if (b === 'rust') {
    const key = { sourceId: request.sourceId ?? SRC, kind: request.kind, ownerKey: fenceOwnerKey(request.slug) };
    const brain = (e as unknown as RustEngine).openStore('listRetiredFenceItems').brain;
    const live = await e.readLiveGenerationRow(key);
    const proof = request.retire.length && !request.items.length ? 'fenceParsedEmpty' : null;
    const item = (action: string, i: { key: string; identityHash: string; preimage?: Record<string, unknown> }) => ({
      item_key: i.key, identity_hash: i.identityHash, action,
      ...(i.preimage ? { preimage: i.preimage, preimage_bytes: Buffer.byteLength(JSON.stringify(i.preimage), 'utf8') } : {}),
    });
    const recorded = new Set(live?.items.map(x => x.item_key));
    await brain.activateGenerationRows(key, live?.id ?? null,
      { generation: (live?.generation ?? 0) + 1, operationId: `parity-${++seeded}`, completeness: JSON.stringify({ complete: true, writer: 'parity', proof }), setHash: `parity-set-${seeded}` },
      [...request.items.map(i => item(recorded.has(i.key) ? 'kept' : 'published', i)), ...request.retire.map(i => item('retired', i))]);
    return { state: 'published' as const };
  }
  const outcome = await e.transaction(tx => publishFenceGeneration(tx, {
    sourceId: SRC, read: fenceReadOf({ body: FENCE_TEXT, timeline: null }), writer: 'parity', ...request } as FenceGenerationRequest));
  expect(outcome.state).toBe('published');
  return outcome;
}

// ---------------------------------------------------------------------------------------------------------------------
// Fence generations: the retired items, the recorded keys
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listRetiredFenceItems lists the retired rows of live fence generations with their before-state, and leaves out proven, preimage-less and other-source rows', { methods: ['listRetiredFenceItems'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const pre = (n: number) => ({ row_num: n, fact: `old ${n}`, visibility: 'world' });
  // a-page: items kept AND a retired item with a preimage -> listed (the empty-fence proof is absent).
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/a', items: [factItem(1, 'keep')], retire: [factItem(2, 'old 2', pre(2)), factItem(3, 'old 3')] });
  await publish(e, b, { kind: TAKE_FENCE_KIND, slug: 'n/a', items: [takeItem(1, 'keep take')], retire: [takeItem(4, 'old take', { row_num: 4, claim: 'old take' })] });
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/b', items: [factItem(1, 'keep')], retire: [factItem(5, 'old 5', pre(5))] });
  // a fence read empty retires with a proof (`fenceParsedEmpty`): control, never listed.
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/proved', items: [], retire: [factItem(6, 'old 6', pre(6))] });
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/c', items: [factItem(1, 'keep')], retire: [factItem(7, 'old 7', pre(7))], sourceId: 'other' });
  const shape = (rows: Awaited<ReturnType<BrainEngine['listRetiredFenceItems']>>) => rows.map(r => ({ kind: r.kind, source_id: r.source_id, slug: r.slug, retired_at: typeof r.retired_at, preimage: r.preimage }));
  const both = await e.listRetiredFenceItems([SRC, 'other'], null);
  const defaultOnly = await e.listRetiredFenceItems([SRC], null);
  expect(shape(both).map(r => `${r.source_id}:${r.slug}:${r.kind}:${(r.preimage as { row_num: number }).row_num}`)).toEqual([
    'default:n/a:fact_fence:2', 'default:n/a:take_fence:4', 'default:n/b:fact_fence:5', 'other:n/c:fact_fence:7',
  ]);
  expect(defaultOnly.map(r => r.slug)).toEqual(['n/a', 'n/a', 'n/b']);
  expect(both.every(r => /\d{4}-\d\d-\d\d/.test(r.retired_at))).toBe(true);
  return { both: shape(both), defaultOnly: shape(defaultOnly) };
}));

parityTest('listRetiredFenceItems narrows to one page, and answers nothing for an empty source list, a page with no retired row or another source', { methods: ['listRetiredFenceItems'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/a', items: [factItem(1, 'keep')], retire: [factItem(2, 'old 2', { row_num: 2 })] });
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/b', items: [factItem(1, 'keep')], retire: [factItem(3, 'old 3', { row_num: 3 })] });
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/none', items: [factItem(1, 'keep')], retire: [] });
  const one = await e.listRetiredFenceItems([SRC], { source_id: SRC, slug: 'n/b' });
  const noRetired = await e.listRetiredFenceItems([SRC], { source_id: SRC, slug: 'n/none' });
  const wrongSource = await e.listRetiredFenceItems([SRC], { source_id: 'other', slug: 'n/b' });
  const notListed = await e.listRetiredFenceItems(['other'], { source_id: SRC, slug: 'n/b' });
  const noSources = await e.listRetiredFenceItems([], null);
  const missing = await e.listRetiredFenceItems([SRC], { source_id: SRC, slug: 'n/never' });
  expect(one.map(r => ({ slug: r.slug, preimage: r.preimage }))).toEqual([{ slug: 'n/b', preimage: { row_num: 3 } }]);
  expect({ noRetired, wrongSource, notListed, noSources, missing }).toEqual({ noRetired: [], wrongSource: [], notListed: [], noSources: [], missing: [] });
  return { one: one.map(r => ({ kind: r.kind, slug: r.slug, preimage: r.preimage })), noRetired, wrongSource, notListed, noSources, missing };
}));

parityTest('listRecordedFenceItemKeys lists the distinct keys a live generation recorded, never a retired key, another owner or another source', { methods: ['listRecordedFenceItemKeys'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const kept = factItem(1, 'keep');
  const gone = factItem(2, 'gone', { row_num: 2 });
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/a', items: [kept], retire: [gone] });
  const second = factItem(3, 'second');
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/a', items: [kept, second], retire: [] }); // `kept` is recorded in both generations: still listed once
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/b', items: [factItem(9, 'elsewhere')], retire: [] });
  await publish(e, b, { kind: FACT_FENCE_KIND, slug: 'n/a', items: [factItem(8, 'other source')], retire: [], sourceId: 'other' });
  await publish(e, b, { kind: TAKE_FENCE_KIND, slug: 'n/a', items: [takeItem(1, 'a take')], retire: [] });
  const key = { sourceId: SRC, kind: FACT_FENCE_KIND, ownerKey: 'page:n/a' };
  const wanted = [kept.key, second.key, gone.key, factItem(9, 'elsewhere').key, factItem(8, 'other source').key, 'row:99:none'];
  const recorded = (await e.listRecordedFenceItemKeys(key, wanted)).map(r => r.item_key).sort();
  const takes = (await e.listRecordedFenceItemKeys({ ...key, kind: TAKE_FENCE_KIND }, [...wanted, takeItem(1, 'a take').key])).map(r => r.item_key);
  const noKeys = await e.listRecordedFenceItemKeys(key, []);
  const otherSource = await e.listRecordedFenceItemKeys({ ...key, sourceId: 'nowhere' }, wanted);
  const noOwner = await e.listRecordedFenceItemKeys({ ...key, ownerKey: 'page:n/never' }, wanted);
  expect(recorded).toEqual([kept.key, second.key].sort());
  expect(takes).toEqual([takeItem(1, 'a take').key]);
  expect({ noKeys, otherSource, noOwner }).toEqual({ noKeys: [], otherSource: [], noOwner: [] });
  return { recorded, takes, noKeys, otherSource, noOwner };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Page versions: inline texts, fence bodies, bodyless and segmented versions, page states
// ---------------------------------------------------------------------------------------------------------------------

/** A page with `bodies` as its successive versions (each body written, then versioned), the live page last holding `live`. */
async function versioned(e: BrainEngine, slug: string, bodies: Array<[string, string | undefined]>, live: string, sourceId = SRC): Promise<number> {
  let page = await e.putPage(slug, note('V', 'start'), { sourceId });
  for (const [body, timeline] of bodies) {
    await e.putPage(slug, note('V', body, { timeline: timeline ?? '' }), { sourceId });
    await e.createVersion(slug, { sourceId });
  }
  page = await e.putPage(slug, note('V', live), { sourceId });
  return Number(page.id);
}

parityTest('listInlineVersionTexts lists a page\'s inline version bodies oldest first, and nothing for another page, an unknown id or a page with no version', { methods: ['listInlineVersionTexts'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const pageId = await versioned(e, 'v/a', [['first body', 'first timeline'], ['second body', undefined]], 'live body');
  const otherId = await versioned(e, 'v/a', [['elsewhere body', undefined]], 'live elsewhere', 'other');
  const bare = Number((await e.putPage('v/bare', note('Bare'))).id);
  const rows = await e.listInlineVersionTexts(pageId);
  expect(rows.map(r => r.compiled_truth)).toEqual(['first body', 'second body']);
  expect(rows.map(r => r.timeline)).toEqual(['first timeline', '']);
  const other = await e.listInlineVersionTexts(otherId);
  expect(other.map(r => r.compiled_truth)).toEqual(['elsewhere body']);
  const out = {
    rows: rows.map(r => ({ compiled_truth: r.compiled_truth, timeline: r.timeline, idIsNumber: typeof r.id === 'number' })),
    ascending: rows.every((r, i) => i === 0 || r.id > rows[i - 1]!.id),
    other: other.map(r => r.compiled_truth), bare: await e.listInlineVersionTexts(bare), unknown: await e.listInlineVersionTexts(pageId + otherId + 100_000),
  };
  expect({ bare: out.bare, unknown: out.unknown, ascending: out.ascending }).toEqual({ bare: [], unknown: [], ascending: true });
  return out;
}));

parityTest('listFenceVersionBodies lists the newest-first versions whose body or timeline holds a facts fence, from a cursor, up to a limit', { methods: ['listFenceVersionBodies'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await versioned(e, 'f/a', [
    [`one ${FENCE_TEXT}`, undefined], ['two, no marker', undefined], ['three, the marker sits in the timeline', FENCE_TEXT], [`four ${FENCE_TEXT}`, undefined],
  ], 'live body');
  await versioned(e, 'f/a', [[`elsewhere ${FENCE_TEXT}`, undefined]], 'live elsewhere', 'other');
  await versioned(e, 'f/other-page', [[`other page ${FENCE_TEXT}`, undefined]], 'live other page');
  const all = await e.listFenceVersionBodies(SRC, 'f/a', null, 10);
  const texts = (rows: typeof all) => rows.map(r => r.compiled_truth.split(/[ ,]/)[0]!);
  expect(texts(all)).toEqual(['four', 'three', 'one']);
  expect(all[1]!.timeline).toBe(FENCE_TEXT);
  const cursor = all[0]!.id;
  const out = {
    all: all.map(r => ({ compiled_truth: r.compiled_truth, timeline: r.timeline })),
    before: texts(await e.listFenceVersionBodies(SRC, 'f/a', cursor, 10)),
    beforeOldest: texts(await e.listFenceVersionBodies(SRC, 'f/a', all[2]!.id, 10)),
    limited: texts(await e.listFenceVersionBodies(SRC, 'f/a', null, 1)),
    noLimit: await e.listFenceVersionBodies(SRC, 'f/a', null, 0),
    otherSource: texts(await e.listFenceVersionBodies('other', 'f/a', null, 10)),
    missing: await e.listFenceVersionBodies(SRC, 'f/never', null, 10),
    noSource: await e.listFenceVersionBodies('nowhere', 'f/a', null, 10),
  };
  expect({ before: out.before, beforeOldest: out.beforeOldest, limited: out.limited, noLimit: out.noLimit, otherSource: out.otherSource, missing: out.missing, noSource: out.noSource })
    .toEqual({ before: ['three', 'one'], beforeOldest: [], limited: ['four'], noLimit: [], otherSource: ['elsewhere'], missing: [], noSource: [] });
  return out;
}));

/** A segmented page (a body kept in segments), then versioned: the version of a segmented page keeps no text. */
async function segmentedVersioned(e: BrainEngine, slug: string, sourceId = SRC): Promise<void> {
  await publishSegmentedPage(e, slug, [segmentText('# Big\n\nsegment one\n'), segmentText('segment two\n')], { sourceId });
  await e.createVersion(slug, { sourceId });
}

parityTest('countSegmentedVersionsOfPage counts only versions whose body is kept in segments, per source and slug', { methods: ['countSegmentedVersionsOfPage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await segmentedVersioned(e, 's/big');
  await e.createVersion('s/big', { sourceId: SRC });
  await versioned(e, 's/inline', [['inline one', undefined], ['inline two', undefined]], 'live');
  await segmentedVersioned(e, 's/big', 'other');
  const out = {
    segmented: await e.countSegmentedVersionsOfPage(SRC, 's/big'),
    inline: await e.countSegmentedVersionsOfPage(SRC, 's/inline'),
    otherSource: await e.countSegmentedVersionsOfPage('other', 's/big'),
    missing: await e.countSegmentedVersionsOfPage(SRC, 's/never'),
    noSource: await e.countSegmentedVersionsOfPage('nowhere', 's/big'),
  };
  expect(out).toEqual({ segmented: 2, inline: 0, otherSource: 1, missing: 0, noSource: 0 });
  return out;
}));

parityTest('hasBodylessPageVersion is true only for a page that has a version with no stored text', { methods: ['hasBodylessPageVersion'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await segmentedVersioned(e, 'h/big');
  await versioned(e, 'h/inline', [['inline one', undefined]], 'live');
  await e.putPage('h/bare', note('Bare'));
  await segmentedVersioned(e, 'h/elsewhere', 'other');
  const out = {
    bodyless: await e.hasBodylessPageVersion(SRC, 'h/big'),
    inline: await e.hasBodylessPageVersion(SRC, 'h/inline'),
    noVersion: await e.hasBodylessPageVersion(SRC, 'h/bare'),
    missing: await e.hasBodylessPageVersion(SRC, 'h/never'),
    otherSource: await e.hasBodylessPageVersion('other', 'h/big'),
    elsewhere: await e.hasBodylessPageVersion('other', 'h/elsewhere'),
  };
  expect(out).toEqual({ bodyless: true, inline: false, noVersion: false, missing: false, otherSource: false, elsewhere: true });
  return out;
}));

parityTest('listPageStates gives the live page row with its tags, then its newest text versions, and nothing for an absent page or source', { methods: ['listPageStates'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('g/states', note('States', 'first body', { frontmatter: { k: 'v' } }));
  await e.addTag('g/states', 'alpha');
  await e.createVersion('g/states');
  await e.putPage('g/states', note('States', 'second body', { frontmatter: { k: 'v' } }));
  await e.putPage('g/states', note('Elsewhere', 'other source body'), { sourceId: 'other' });
  const states = await e.listPageStates(SRC, 'g/states');
  expect(states.map(s => `${s.compiled_truth}:${s.title}:${s.type}`)).toEqual(['second body:States:note', 'first body:States:note']);
  expect(states[0]!.frontmatter).toMatchObject({ k: 'v' });
  expect(states[0]!.tags).toEqual(['alpha']);
  const out = {
    states: states.map(s => ({ compiled_truth: s.compiled_truth, timeline: s.timeline, title: s.title, type: s.type, frontmatter: s.frontmatter, tags: s.tags })),
    otherSource: (await e.listPageStates('other', 'g/states')).map(s => s.compiled_truth),
    absent: await e.listPageStates(SRC, 'g/never'),
    noSource: await e.listPageStates('nowhere', 'g/states'),
  };
  expect({ otherSource: out.otherSource, absent: out.absent, noSource: out.noSource }).toEqual({ otherSource: ['other source body'], absent: [], noSource: [] });
  return out;
}));

// ---------------------------------------------------------------------------------------------------------------------
// Page presence: origin gone, hold files, segmented fence pages
// ---------------------------------------------------------------------------------------------------------------------

parityTest('readFenceOriginGone is false only for a live page, and true for a deleted, absent or other-source page', { methods: ['readFenceOriginGone', 'softDeletePage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('o/live', note('Live'));
  await e.putPage('o/deleted', note('Deleted'));
  await e.softDeletePage('o/deleted');
  const out = {
    live: await e.readFenceOriginGone(SRC, 'o/live'),
    deleted: await e.readFenceOriginGone(SRC, 'o/deleted'),
    absent: await e.readFenceOriginGone(SRC, 'o/never'),
    otherSource: await e.readFenceOriginGone('other', 'o/live'),
  };
  expect(out).toEqual({ live: false, deleted: true, absent: true, otherSource: true });
  return out;
}));

parityTest('readFenceHoldFiles names the live pages among the slugs of the sources, each with whether the page has no file path', { methods: ['readFenceHoldFiles'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('h/filed', note('Filed'));
  await setPageOrigin(e, b, 'h/filed', { sourceId: SRC, sourcePath: 'h/filed.md' });
  await e.putPage('h/db-only', note('Db only'));
  await e.putPage('h/gone', note('Gone'));
  await setPageOrigin(e, b, 'h/gone', { sourceId: SRC, sourcePath: 'h/gone.md' });
  await e.softDeletePage('h/gone');
  await e.putPage('h/elsewhere', note('Elsewhere'), { sourceId: 'other' });
  await setPageOrigin(e, b, 'h/elsewhere', { sourceId: 'other', sourcePath: 'h/elsewhere.md' });
  await e.putPage('h/unlisted', note('Unlisted'));
  const slugs = ['h/filed', 'h/db-only', 'h/gone', 'h/never', 'h/elsewhere'];
  const rows = (await e.readFenceHoldFiles([SRC, 'other'], slugs)).map(r => ({ ...r })).sort((a, b2) => `${a.source_id}/${a.slug}`.localeCompare(`${b2.source_id}/${b2.slug}`));
  const out = {
    rows,
    onlyDefault: (await e.readFenceHoldFiles([SRC], slugs)).map(r => `${r.source_id}/${r.slug}:${r.database_only}`).sort(),
    noSources: await e.readFenceHoldFiles([], slugs),
    noSlugs: await e.readFenceHoldFiles([SRC, 'other'], []),
    unknownSource: await e.readFenceHoldFiles(['nowhere'], slugs),
  };
  expect(rows).toEqual([
    { source_id: 'default', slug: 'h/db-only', database_only: true },
    { source_id: 'default', slug: 'h/filed', database_only: false },
    { source_id: 'other', slug: 'h/elsewhere', database_only: false },
  ]);
  expect(out.onlyDefault).toEqual(['default/h/db-only:true', 'default/h/filed:false']);
  expect({ noSources: out.noSources, noSlugs: out.noSlugs, unknownSource: out.unknownSource }).toEqual({ noSources: [], noSlugs: [], unknownSource: [] });
  return out;
}));

parityTest('readFenceHoldFiles reads a path of only spaces as no file and any other whitespace as a file, as the SQL btrim (U+0020 only) does', { methods: ['readFenceHoldFiles'] }, tracked(async (e, b) => {
  const paths: Record<string, string> = {
    spaces: '   ', empty: '', tab: '\t', tabs: ' \t ', nbsp: '\u00a0', bom: '\ufeff', nel: '\u0085', ideographic: '\u3000', padded: ' h/x.md ',
  };
  const slugs: string[] = [];
  for (const [name, sourcePath] of Object.entries(paths)) {
    const slug = `ws/${name}`;
    slugs.push(slug);
    await e.putPage(slug, note(name));
    await setPageOrigin(e, b, slug, { sourceId: SRC, sourcePath });
  }
  const rows = (await e.readFenceHoldFiles([SRC], slugs)).map(r => `${r.slug.slice(3)}:${r.database_only}`).sort();
  expect(rows).toEqual(['bom:false', 'empty:true', 'ideographic:false', 'nbsp:false', 'nel:false', 'padded:false', 'spaces:true', 'tab:false', 'tabs:false']);
  return rows;
}));

parityTest('countSegmentedFencePages counts live segmented pages with no walked file: no path, or a source whose checkout was not walked', { methods: ['countSegmentedFencePages'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await createSource(e, b, 'third');
  const empty = await e.countSegmentedFencePages([SRC], []);
  await publishSegmentedPage(e, 'c/no-path', [segmentText('# One\n\nbody\n')]);
  await publishSegmentedPage(e, 'c/filed', [segmentText('# Two\n\nbody\n')]);
  await setPageOrigin(e, b, 'c/filed', { sourceId: SRC, sourcePath: 'c/filed.md' });
  await publishSegmentedPage(e, 'c/deleted', [segmentText('# Three\n\nbody\n')]);
  await e.softDeletePage('c/deleted');
  await publishSegmentedPage(e, 'c/elsewhere', [segmentText('# Four\n\nbody\n')], { sourceId: 'other' });
  await setPageOrigin(e, b, 'c/elsewhere', { sourceId: 'other', sourcePath: 'c/elsewhere.md' });
  await e.putPage('c/inline', note('Inline'));
  const out = {
    empty,
    unwalked: await e.countSegmentedFencePages([SRC, 'other'], []),
    walkedDefault: await e.countSegmentedFencePages([SRC, 'other'], [SRC]),
    walkedBoth: await e.countSegmentedFencePages([SRC, 'other'], [SRC, 'other']),
    onlyOther: await e.countSegmentedFencePages(['other'], [SRC]),
    noSources: await e.countSegmentedFencePages([], []),
    unknownSource: await e.countSegmentedFencePages(['third'], []),
  };
  expect(out).toEqual({ empty: 0, unwalked: 3, walkedDefault: 2, walkedBoth: 1, onlyOther: 1, noSources: 0, unknownSource: 0 });
  return out;
}));

// ---------------------------------------------------------------------------------------------------------------------
// Fenced fact rows: text, row numbers, claims, tiers
// ---------------------------------------------------------------------------------------------------------------------

parityTest('hasActiveFactText is true for an unexpired fact of the page with the same text and visibility, and false for an expired, other-visibility, other-source or other-page one', { methods: ['hasActiveFactText'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await fenced(e, [
    { fact: 'live claim', row_num: 1, source_markdown_slug: 'n/a' },
    { fact: 'private claim', row_num: 2, source_markdown_slug: 'n/a', visibility: 'private' },
    { fact: 'expired claim', row_num: 3, source_markdown_slug: 'n/a', expired_at: LONG_AGO },
    { fact: 'other page claim', row_num: 1, source_markdown_slug: 'n/b' },
  ]);
  await fenced(e, [{ fact: 'other source claim', row_num: 1, source_markdown_slug: 'n/a' }], 'other');
  const has = (slug: string, text: string, visibility: string, sourceId = SRC) => e.hasActiveFactText(sourceId, slug, text, visibility);
  const out = {
    live: await has('n/a', 'live claim', 'world'), private: await has('n/a', 'private claim', 'private'),
    wrongVisibility: await has('n/a', 'live claim', 'private'), privateAsWorld: await has('n/a', 'private claim', 'world'),
    expired: await has('n/a', 'expired claim', 'world'), otherPage: await has('n/a', 'other page claim', 'world'), otherPageOwn: await has('n/b', 'other page claim', 'world'),
    otherSourceText: await has('n/a', 'other source claim', 'world'), otherSourceOwn: await has('n/a', 'other source claim', 'world', 'other'), unknownSource: await has('n/a', 'live claim', 'world', 'nowhere'),
    absentText: await has('n/a', 'never said', 'world'), caseDiffers: await has('n/a', 'LIVE CLAIM', 'world'),
  };
  expect(out).toEqual({ live: true, private: true, wrongVisibility: false, privateAsWorld: false, expired: false, otherPage: false, otherPageOwn: true,
    otherSourceText: false, otherSourceOwn: true, unknownSource: false, absentText: false, caseDiffers: false });
  return out;
}));

parityTest('listFenceFactRowNums lists a page\'s numbered fact rows in ascending order, expired ones too, and skips unnumbered, other-page and other-source rows', { methods: ['listFenceFactRowNums'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await fenced(e, [
    { fact: 'r12', row_num: 12, source_markdown_slug: 'n/a' }, { fact: 'r2', row_num: 2, source_markdown_slug: 'n/a' },
    { fact: 'r7 expired', row_num: 7, source_markdown_slug: 'n/a', expired_at: LONG_AGO }, { fact: 'r30 other page', row_num: 30, source_markdown_slug: 'n/b' },
  ]);
  await fact(e, 'no row number', { entity_slug: 'people/x', source_markdown_slug: 'n/a' });
  await fenced(e, [{ fact: 'r40 other source', row_num: 40, source_markdown_slug: 'n/a' }], 'other');
  const out = {
    page: await e.listFenceFactRowNums(SRC, 'n/a'), otherPage: await e.listFenceFactRowNums(SRC, 'n/b'),
    otherSource: await e.listFenceFactRowNums('other', 'n/a'), absent: await e.listFenceFactRowNums(SRC, 'n/never'), noSource: await e.listFenceFactRowNums('nowhere', 'n/a'),
  };
  expect(out).toEqual({ page: [2, 7, 12], otherPage: [30], otherSource: [40], absent: [], noSource: [] });
  return out;
}));

parityTest('listFenceRowClaims lists the numbered rows of a page with their claim and source, and nothing for unnumbered, other-page or other-source rows', { methods: ['listFenceRowClaims'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await fenced(e, [
    { fact: 'second', row_num: 2, source_markdown_slug: 'n/a', source: 'chat' }, { fact: 'first', row_num: 1, source_markdown_slug: 'n/a', source: 'fence' },
    { fact: 'expired', row_num: 3, source_markdown_slug: 'n/a', source: 'cli:x', expired_at: LONG_AGO }, { fact: 'other page', row_num: 1, source_markdown_slug: 'n/b' },
  ]);
  await fact(e, 'unnumbered', { entity_slug: 'people/x', source_markdown_slug: 'n/a' });
  await fenced(e, [{ fact: 'other source', row_num: 9, source_markdown_slug: 'n/a' }], 'other');
  const byRow = (rows: Awaited<ReturnType<BrainEngine['listFenceRowClaims']>>) => rows.map(r => ({ row_num: Number(r.row_num), fact: r.fact, source: r.source })).sort((x, y) => x.row_num - y.row_num);
  const out = {
    page: byRow(await e.listFenceRowClaims(SRC, 'n/a')), otherPage: byRow(await e.listFenceRowClaims(SRC, 'n/b')),
    otherSource: byRow(await e.listFenceRowClaims('other', 'n/a')), absent: await e.listFenceRowClaims(SRC, 'n/never'), noSource: await e.listFenceRowClaims('nowhere', 'n/a'),
  };
  expect(out.page).toEqual([{ row_num: 1, fact: 'first', source: 'fence' }, { row_num: 2, fact: 'second', source: 'chat' }, { row_num: 3, fact: 'expired', source: 'cli:x' }]);
  expect({ otherPage: out.otherPage, otherSource: out.otherSource, absent: out.absent, noSource: out.noSource })
    .toEqual({ otherPage: [{ row_num: 1, fact: 'other page', source: 'fence' }], otherSource: [{ row_num: 9, fact: 'other source', source: 'fence' }], absent: [], noSource: [] });
  return out;
}));

parityTest('readLiveFactRowTier reads the id and stored tier of the unexpired fact at a row with that claim, and null for an expired, other-claim, other-row or other-source one', { methods: ['readLiveFactRowTier'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const [curated] = await fenced(e, [{ fact: 'curated claim', row_num: 1, source_markdown_slug: 'n/a' }], SRC, 'operator_curated');
  const [agent] = await fenced(e, [{ fact: 'agent claim', row_num: 2, source_markdown_slug: 'n/a' }], SRC, 'agent_written');
  const [expired] = await fenced(e, [{ fact: 'expired claim', row_num: 3, source_markdown_slug: 'n/a', expired_at: LONG_AGO }], SRC, 'tool_observed');
  const [elsewhere] = await fenced(e, [{ fact: 'other source claim', row_num: 1, source_markdown_slug: 'n/a' }], 'other', 'external_untrusted');
  const name = namer({ curated, agent, expired, elsewhere });
  const read = async (sourceId: string, slug: string, row: number, text: string) => { const r = await e.readLiveFactRowTier(sourceId, slug, row, text); return r && { id: name(r.id), trust_tier: r.trust_tier }; };
  const out = {
    curated: await read(SRC, 'n/a', 1, 'curated claim'), agent: await read(SRC, 'n/a', 2, 'agent claim'), expired: await read(SRC, 'n/a', 3, 'expired claim'),
    wrongClaim: await read(SRC, 'n/a', 1, 'agent claim'), wrongRow: await read(SRC, 'n/a', 5, 'curated claim'), wrongPage: await read(SRC, 'n/b', 1, 'curated claim'),
    otherSource: await read('other', 'n/a', 1, 'other source claim'), otherSourceMiss: await read(SRC, 'n/a', 1, 'other source claim'), unknownSource: await read('nowhere', 'n/a', 1, 'curated claim'),
  };
  expect(out).toEqual({ curated: { id: 'curated', trust_tier: 'operator_curated' }, agent: { id: 'agent', trust_tier: 'agent_written' }, expired: null,
    wrongClaim: null, wrongRow: null, wrongPage: null, otherSource: { id: 'elsewhere', trust_tier: 'external_untrusted' }, otherSourceMiss: null, unknownSource: null });
  return out;
}));

parityTest('readFactTrustTier reads a fact\'s stored tier by id, and null for an unknown id', { methods: ['readFactTrustTier'] }, tracked(async (e) => {
  const curated = await fact(e, 'curated', {}, SRC, 'operator_curated');
  const agent = await fact(e, 'agent', {}, SRC, 'agent_written');
  const untrusted = await fact(e, 'untrusted', {}, SRC, 'external_untrusted');
  const out = {
    curated: await e.readFactTrustTier(curated), agent: await e.readFactTrustTier(agent), untrusted: await e.readFactTrustTier(untrusted),
    unknown: await e.readFactTrustTier(Math.max(curated, agent, untrusted) + 100_000), zero: await e.readFactTrustTier(0), negative: await e.readFactTrustTier(-1),
  };
  expect(out).toEqual({ curated: 'operator_curated', agent: 'agent_written', untrusted: 'external_untrusted', unknown: null, zero: null, negative: null });
  return out;
}));

parityTest('readFactEntitySlugById reads the entity slug of a fact by id, null for a fact with no entity or an unknown id', { methods: ['readFactEntitySlugById'] }, tracked(async (e) => {
  const withEntity = await fact(e, 'about alice', { entity_slug: 'people/alice-example' });
  const withNested = await fact(e, 'about a nested one', { entity_slug: 'members/ann/memory/unattributed' });
  const noEntity = await fact(e, 'about nobody', { entity_slug: null });
  const out = {
    withEntity: await e.readFactEntitySlugById(withEntity), withNested: await e.readFactEntitySlugById(withNested), noEntity: await e.readFactEntitySlugById(noEntity),
    unknown: await e.readFactEntitySlugById(Math.max(withEntity, withNested, noEntity) + 100_000), zero: await e.readFactEntitySlugById(0),
  };
  expect(out).toEqual({ withEntity: 'people/alice-example', withNested: 'members/ann/memory/unattributed', noEntity: null, unknown: null, zero: null });
  return out;
}));

// ---------------------------------------------------------------------------------------------------------------------
// Takes: row numbers, claims, tiers
// ---------------------------------------------------------------------------------------------------------------------

/** Takes written through the typed `addTakesBatch` at `tier`. */
async function takes(e: BrainEngine, pageId: number, rows: Array<{ row_num: number; claim: string }>, tier: TrustTier = 'operator_curated'): Promise<void> {
  await maintenanceTransaction(e, tx => tx.addTakesBatch(rows.map(r => ({ page_id: pageId, kind: 'belief', holder: 'world', ...r })) as never), trustAt(tier));
}

parityTest('listTakeRowNums lists a page\'s take row numbers in ascending order, and nothing for another page or an unknown page id', { methods: ['listTakeRowNums'] }, tracked(async (e) => {
  const a = Number((await e.putPage('t/a', note('A'))).id);
  const other = Number((await e.putPage('t/b', note('B'))).id);
  const bare = Number((await e.putPage('t/bare', note('Bare'))).id);
  await takes(e, a, [{ row_num: 12, claim: 'twelve' }, { row_num: 2, claim: 'two' }, { row_num: 7, claim: 'seven' }]);
  await takes(e, other, [{ row_num: 30, claim: 'thirty' }]);
  const out = {
    page: await e.listTakeRowNums(a), otherPage: await e.listTakeRowNums(other), bare: await e.listTakeRowNums(bare), unknown: await e.listTakeRowNums(a + other + bare + 100_000),
  };
  expect(out).toEqual({ page: [2, 7, 12], otherPage: [30], bare: [], unknown: [] });
  return out;
}));

parityTest('hasTakeClaim is true for a page that holds a take with exactly that claim, and false for another page, claim or an unknown page id', { methods: ['hasTakeClaim'] }, tracked(async (e) => {
  const a = Number((await e.putPage('t/a', note('A'))).id);
  const other = Number((await e.putPage('t/b', note('B'))).id);
  await takes(e, a, [{ row_num: 1, claim: 'water is wet' }, { row_num: 2, claim: 'fire is hot' }]);
  await takes(e, other, [{ row_num: 1, claim: 'other page claim' }]);
  const out = {
    held: await e.hasTakeClaim(a, 'water is wet'), second: await e.hasTakeClaim(a, 'fire is hot'), otherPageClaim: await e.hasTakeClaim(a, 'other page claim'),
    otherPageOwn: await e.hasTakeClaim(other, 'other page claim'), caseDiffers: await e.hasTakeClaim(a, 'WATER IS WET'), absent: await e.hasTakeClaim(a, 'never said'),
    unknownPage: await e.hasTakeClaim(a + other + 100_000, 'water is wet'),
  };
  expect(out).toEqual({ held: true, second: true, otherPageClaim: false, otherPageOwn: true, caseDiffers: false, absent: false, unknownPage: false });
  return out;
}));

parityTest('readTakeRowTierByClaim reads the id and stored tier of the take at a row with that claim, and null for another row, claim or page', { methods: ['readTakeRowTierByClaim'] }, tracked(async (e) => {
  const a = Number((await e.putPage('t/a', note('A'))).id);
  const other = Number((await e.putPage('t/b', note('B'))).id);
  await takes(e, a, [{ row_num: 1, claim: 'curated take' }], 'operator_curated');
  await takes(e, a, [{ row_num: 2, claim: 'agent take' }], 'agent_written');
  await takes(e, other, [{ row_num: 1, claim: 'other page take' }], 'external_untrusted');
  // The take ids come from the same member: a second read of the same row must name the same take.
  const curated = (await e.readTakeRowTierByClaim(a, 1, 'curated take'))!;
  const agent = (await e.readTakeRowTierByClaim(a, 2, 'agent take'))!;
  const elsewhere = (await e.readTakeRowTierByClaim(other, 1, 'other page take'))!;
  const name = namer({ curated: curated.id, agent: agent.id, elsewhere: elsewhere.id });
  const read = async (pageId: number, row: number, claim: string) => { const r = await e.readTakeRowTierByClaim(pageId, row, claim); return r && { id: name(r.id), trust_tier: r.trust_tier }; };
  const out = {
    curated: await read(a, 1, 'curated take'), agent: await read(a, 2, 'agent take'), elsewhere: await read(other, 1, 'other page take'),
    wrongClaim: await read(a, 1, 'agent take'), wrongRow: await read(a, 3, 'curated take'), wrongPage: await read(other, 1, 'curated take'), unknownPage: await read(a + other + 100_000, 1, 'curated take'),
  };
  expect(out).toEqual({ curated: { id: 'curated', trust_tier: 'operator_curated' }, agent: { id: 'agent', trust_tier: 'agent_written' }, elsewhere: { id: 'elsewhere', trust_tier: 'external_untrusted' },
    wrongClaim: null, wrongRow: null, wrongPage: null, unknownPage: null });
  expect(new Set([curated.id, agent.id, elsewhere.id]).size).toBe(3);
  return out;
}));

parityTest('readRowTrustTier reads the stored tier of a fact, a take or a page by id, and null for an unknown id', { methods: ['readRowTrustTier', 'readTakeRowTierByClaim'] }, tracked(async (e) => {
  const factId = await fact(e, 'a curated fact', {}, SRC, 'operator_curated');
  const otherFact = await fact(e, 'an agent fact', {}, SRC, 'agent_written');
  const page = await maintenanceTransaction(e, tx => tx.putPage('r/page', note('Tiered')), trustAt('tool_observed'));
  const pageId = Number(page.id);
  await takes(e, pageId, [{ row_num: 1, claim: 'a take' }], 'external_untrusted');
  const takeId = (await e.readTakeRowTierByClaim(pageId, 1, 'a take'))!.id;
  const out = {
    fact: await e.readRowTrustTier('facts', factId), otherFact: await e.readRowTrustTier('facts', otherFact), take: await e.readRowTrustTier('takes', takeId),
    page: await e.readRowTrustTier('pages', pageId), unknownFact: await e.readRowTrustTier('facts', Math.max(factId, otherFact) + 100_000),
    unknownTake: await e.readRowTrustTier('takes', takeId + 100_000), unknownPage: await e.readRowTrustTier('pages', pageId + 100_000),
  };
  expect(out).toEqual({ fact: { trust_tier: 'operator_curated' }, otherFact: { trust_tier: 'agent_written' }, take: { trust_tier: 'external_untrusted' }, page: { trust_tier: 'tool_observed' },
    unknownFact: null, unknownTake: null, unknownPage: null });
  return out;
}));

parityTest('readRowTrustTier refuses a table that is not facts, takes or pages, on every engine', { methods: ['readRowTrustTier'] }, tracked(async (e) => {
  const factId = await fact(e, 'a fact', {}, SRC, 'operator_curated');
  // Every engine throws the same plain error (no code) for a table outside the list, before it reads anything.
  const refused = await settle(() => e.readRowTrustTier('timeline_entries' as never, factId));
  const injected = await settle(() => e.readRowTrustTier('facts; select 1' as never, factId));
  const fine = await e.readRowTrustTier('facts', factId);
  expect({ refused, injected, fine }).toEqual({ refused: { rejected: true, code: null }, injected: { rejected: true, code: null }, fine: { trust_tier: 'operator_curated' } });
  return { refused, injected, fine };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Edge arguments: a fraction or NaN where an id is a whole number
// ---------------------------------------------------------------------------------------------------------------------

parityTest('an id that is not a whole number is refused by every engine the same way, and a whole id still answers', {
  methods: ['readFactTrustTier', 'readFactEntitySlugById', 'hasTakeClaim', 'listTakeRowNums', 'listInlineVersionTexts', 'readTakeRowTierByClaim', 'readLiveFactRowTier', 'readRowTrustTier'],
}, tracked(async (e) => {
  const id = await fact(e, 'whole', { entity_slug: 'people/x' });
  const pageId = Number((await e.putPage('w/page', note('W'))).id);
  await takes(e, pageId, [{ row_num: 1, claim: 'whole take' }]);
  await fenced(e, [{ fact: 'whole row', row_num: 1, source_markdown_slug: 'w/page' }]);
  const refused = {
    factTier: await settleExact(() => e.readFactTrustTier(1.5)), factTierNaN: await settleExact(() => e.readFactTrustTier(Number.NaN)), entity: await settleExact(() => e.readFactEntitySlugById(id + 0.5)),
    hasTake: await settleExact(() => e.hasTakeClaim(pageId + 0.5, 'whole take')), takeRows: await settleExact(() => e.listTakeRowNums(pageId + 0.5)), inline: await settleExact(() => e.listInlineVersionTexts(pageId + 0.5)),
    takeTier: await settleExact(() => e.readTakeRowTierByClaim(pageId + 0.5, 1, 'whole take')), takeTierRow: await settleExact(() => e.readTakeRowTierByClaim(pageId, 1.5, 'whole take')),
    liveTier: await settleExact(() => e.readLiveFactRowTier(SRC, 'w/page', 1.5, 'whole row')), rowTier: await settleExact(() => e.readRowTrustTier('facts', id + 0.5)),
  };
  // The whole-number check is per column: the int8 ids name bigint in the cast's message, the int4 page ids and row numbers name integer.
  const syntax = (type: 'integer' | 'bigint', text: string) => ({ rejected: true as const, code: '22P02', message: `invalid input syntax for type ${type}: "${text}"` });
  expect(refused).toEqual({
    factTier: syntax('bigint', '1.5'), factTierNaN: syntax('bigint', 'NaN'), entity: syntax('bigint', String(id + 0.5)),
    hasTake: syntax('integer', String(pageId + 0.5)), takeRows: syntax('integer', String(pageId + 0.5)), inline: syntax('integer', String(pageId + 0.5)),
    takeTier: syntax('integer', String(pageId + 0.5)), takeTierRow: syntax('integer', '1.5'),
    liveTier: syntax('integer', '1.5'), rowTier: syntax('bigint', String(id + 0.5)),
  });
  const whole = { factTier: await e.readFactTrustTier(id), entity: await e.readFactEntitySlugById(id), hasTake: await e.hasTakeClaim(pageId, 'whole take'), liveTier: (await e.readLiveFactRowTier(SRC, 'w/page', 1, 'whole row'))?.trust_tier ?? null };
  expect(whole).toEqual({ factTier: 'operator_curated', entity: 'people/x', hasTake: true, liveTier: 'operator_curated' });
  const seeded = ['entity', 'hasTake', 'takeRows', 'inline', 'takeTier', 'rowTier'];
  return { refused: Object.fromEntries(Object.entries(refused).map(([name, answer]) => [name, seeded.includes(name) ? maskId(answer) : answer])), whole };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Cache identity: the withdrawal watermark and the trust generation
// ---------------------------------------------------------------------------------------------------------------------

async function withdraw(e: BrainEngine, b: ParityBackend, sourceId: string, claim: string, subject: string, withdrawnAt: string | null = null): Promise<boolean> {
  return b === 'rust' ? (e as unknown as RustEngine).openStore('readFactCacheWatermark').brain.insertFactWithdrawal(sourceId, 'world', claim, subject, withdrawnAt) : e.insertFactWithdrawal(sourceId, 'world', claim, subject, withdrawnAt);
}

parityTest('readFactCacheWatermark counts a source\'s withdrawals with the newest withdrawal time and a rules fingerprint that moves when an access rule or pending coverage is added', { methods: ['readFactCacheWatermark'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const watermark = async (sourceId: string) => { const w = await e.readFactCacheWatermark(sourceId); return { n: Number(w.n), at: instant(w.at), rules: w.rules }; };
  const empty = await watermark(SRC);
  expect(empty).toMatchObject({ n: 0, at: null });
  expect(empty.rules).toMatch(/^[0-9a-f]{32}:[0-9a-f]{32}$/);
  expect(await withdraw(e, b, SRC, 'first claim', 'notes/a', '2026-03-01T00:00:00Z')).toBe(true);
  expect(await withdraw(e, b, SRC, 'second claim', 'notes/a', '2026-03-05T12:30:00Z')).toBe(true);
  expect(await withdraw(e, b, 'other', 'elsewhere claim', 'notes/a', '2026-04-01T00:00:00Z')).toBe(true);
  const two = await watermark(SRC);
  expect(two).toMatchObject({ n: 2, at: '2026-03-05T12:30:00.000Z' });
  const otherSource = await watermark('other');
  expect(otherSource).toMatchObject({ n: 1, at: '2026-04-01T00:00:00.000Z' });
  const unknownSource = await watermark('nowhere');
  expect(unknownSource).toMatchObject({ n: 0, at: null });
  await restrictFolder(e, b, SRC, 'private/', 'rule');
  const withRule = await watermark(SRC);
  await restrictFolder(e, b, SRC, 'drafts/', 'pending');
  const withPending = await watermark(SRC);
  expect(new Set([empty.rules, withRule.rules, withPending.rules]).size).toBe(3);
  expect({ n: withPending.n, at: withPending.at }).toEqual({ n: 2, at: '2026-03-05T12:30:00.000Z' });
  return { empty, two, otherSource, unknownSource, withRule, withPending };
}));

/*
 * DECISION (part 7b area 72): the Rust store keeps no `trust_policy_state` row and no trigger that bumps it; its
 * `readTrustGeneration` answers the store's commit sequence (rust/crates/gbrain-store/src/trust/withdrawals.rs:676), which moves on
 * every commit: a superset of the events that bump the SQL generation, so a cache keyed on it rebuilds after any write and never
 * serves content a trust change made wrong. The cases below hold every engine to the shared contract (a decimal string that is
 * stable while nothing is written and moves when a `trust.%` config changes); the two SQL-only facts (no row refuses, an
 * unchanged or unrelated write moves nothing) are asserted on the SQL arms alone and the Rust arm's difference is named here.
 */
parityTest('readTrustGeneration answers a decimal string on every engine; a brain whose SQL trust generation was never bumped refuses', { methods: ['readTrustGeneration'] }, tracked(async (e, b) => {
  if (b !== 'rust') {
    const message = await e.readTrustGeneration().then(() => null, (error: Error) => {
      if (error.message.includes(REFUSAL_MARK)) throw error;
      return error.message;
    });
    expect(message).toBe('trust generation unreadable: trust_policy_state has no row');
  } else {
    expect(await e.readTrustGeneration()).toMatch(/^\d+$/); // the commit sequence: Rust has no row to be missing
  }
  await e.setConfig('trust.parity_seed', 'seed'); // a trust.% config change creates / moves the generation
  const seeded = await e.readTrustGeneration();
  expect(seeded).toMatch(/^\d+$/);
  return { digits: /^\d+$/.test(seeded) };
}));

parityTest('readTrustGeneration is stable while nothing is written and moves when a trust config changes', { methods: ['readTrustGeneration'] }, tracked(async (e, b) => {
  await e.setConfig('trust.parity_marker', 'one');
  const first = await e.readTrustGeneration();
  expect(first).toMatch(/^\d+$/);
  expect(await e.readTrustGeneration()).toBe(first);
  await e.setConfig('trust.parity_marker', 'two');
  const second = await e.readTrustGeneration();
  expect(BigInt(second)).toBeGreaterThan(BigInt(first));
  if (b !== 'rust') {
    expect(BigInt(second) - BigInt(first)).toBe(1n);
    await e.setConfig('trust.parity_marker', 'two'); // the same value again moves nothing
    expect(await e.readTrustGeneration()).toBe(second);
    await e.setConfig('parity.not_trust', 'x'); // a key outside `trust.%` moves nothing
    expect(await e.readTrustGeneration()).toBe(second);
  }
  return { stable: true, moved: BigInt(second) > BigInt(first) };
}));

// ---------------------------------------------------------------------------------------------------------------------
// Members of other areas that 7.2 callers now read through (the unfenced-fact fence write's page kind, page-handlers' latest version)
// ---------------------------------------------------------------------------------------------------------------------

parityTest('readPageKind answers the stored page kind of a page by id (the unfenced-fact fence write\'s kind read), and null for an unknown id', { methods: ['readPageKind'] }, tracked(async (e) => {
  const pageId = Number((await e.putPage('k/page', note('K'))).id);
  const kind = await e.readPageKind(pageId);
  expect(kind).toBe('markdown');
  const unknown = await e.readPageKind(pageId + 1000);
  expect(unknown).toBeNull();
  const refused = await settleExact(() => e.readPageKind(pageId + 0.5));
  expect(refused).toEqual({ rejected: true, code: '22P02', message: `invalid input syntax for type integer: "${pageId + 0.5}"` }); // pages.id is an int4 column, on every arm
  return { kind, unknown, refused: maskId(refused) };
}));

parityTest('readLatestVersionId answers the newest version id of a page as the page-handlers read does: null with no version, the newest after writes, null for another page', { methods: ['readLatestVersionId'] }, tracked(async (e, b) => {
  const pageId = Number((await e.putPage('v/page', note('V1'))).id);
  const other = Number((await e.putPage('v/other', note('O1'))).id);
  const none = await e.readLatestVersionId(pageId);
  expect(none).toBeNull();
  // The statement latestPageVersionId ran on master (509054b0be, page-handlers.ts:124) returns ZERO rows for a page with no version,
  // where the member's max(id) is one NULL row: the caller's answer is null either way. The SQL arms run the master statement itself.
  const masterRows = b === 'rust' ? null : await e.executeRaw<{ id: number }>(MASTER_LATEST_VERSION_SQL, [pageId]);
  if (masterRows !== null) expect(masterRows).toEqual([]);
  const masterAnswer = masterRows === null ? null : masterRows[0] ? Number(masterRows[0].id) : null;
  expect(masterAnswer).toBe(none);
  await e.createVersion('v/page');
  await e.putPage('v/page', note('V2'));
  await e.createVersion('v/page');
  const newest = await e.readLatestVersionId(pageId);
  expect(newest).toEqual(expect.any(Number));
  const versions = await e.getVersions('v/page');
  expect(newest).toBe(Math.max(...versions.map(v => Number(v.id))));
  if (b !== 'rust') expect(newest).toBe(Number((await e.executeRaw<{ id: number }>(MASTER_LATEST_VERSION_SQL, [pageId]))[0]!.id));
  expect(await e.readLatestVersionId(other)).toBeNull();
  expect(await e.readLatestVersionId(pageId + 1000)).toBeNull();
  return { none, versions: versions.length, newestIsMax: newest === Math.max(...versions.map(v => Number(v.id))) };
}));
