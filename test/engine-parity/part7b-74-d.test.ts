/**
 * Part 7b area 74 group d: strict parity of the eight members the repairs' last raw statements moved onto: the page
 * reads of duplicate-facts, extractor-facts, fences and slug-conflicts, the retained version bodies and the inline body
 * of redacted-facts and unwithdrawn-facts, the unwithdrawn-fact restore and the orphaned fence hold delete. Every case
 * seeds through typed members, calls the member on every arm (a refusal is a failure, setup and transactions included),
 * asserts a positive effect and a control inline, and returns arm-independent rows for the cross-arm comparison.
 */
import { afterAll, expect } from 'bun:test';
import { createSource, parityArms, setPageOrigin, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { publishSegmentedPage, segmentText } from '../helpers/page-body-fixtures.ts';
import type { BrainEngine, NewFact } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { rejectionOf } from '../helpers/parity-rejections.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listSegmentedPageSlugs', 'listLivePageIdsBySlugs', 'listLiveSlugSources', 'listRetainedVersionBodies', 'readPageSourcePath',
  'readPageInlineBody', 'restoreUnwithdrawnFact', 'deleteOrphanedFenceHoldRow'] as const;

async function strict<T>(backend: string, members: readonly (typeof MEMBERS[number])[], body: () => Promise<T>): Promise<T> {
  try { const result = await body(); for (const member of members) reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${members.join('+')}: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
afterAll(() => { for (const backend of selected()) for (const member of MEMBERS) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const page = (e: BrainEngine, slug: string, compiled_truth = 'body', timeline = '', sourceId = 'default') =>
  e.putPage(slug, { type: 'note', title: slug, compiled_truth, timeline }, { sourceId });
const byKey = (rows: ReadonlyArray<{ source_id: string; slug: string }>) => rows.map(r => `${r.source_id}:${r.slug}`).sort();

parityTest('listSegmentedPageSlugs keeps only the live segmented pages among the named (source, slug) pairs', { methods: ['listSegmentedPageSlugs', 'putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'transaction'] }, async (e, b) =>
  strict(b, ['listSegmentedPageSlugs'], async () => {
    await createSource(e, b, 'other-d');
    const texts = [segmentText('# Intro\nfirst\n'), segmentText('## Rest\nsecond\n')];
    await publishSegmentedPage(e, 'notes/d-seg-a', texts);
    await publishSegmentedPage(e, 'notes/d-seg-b', texts);
    await publishSegmentedPage(e, 'notes/d-seg-gone', texts);
    await publishSegmentedPage(e, 'notes/d-seg-elsewhere', texts, { sourceId: 'other-d' });
    await page(e, 'notes/d-inline', 'plain body');
    await e.softDeletePage('notes/d-seg-gone');
    const rows = await e.listSegmentedPageSlugs([['default', 'notes/d-seg-a'], ['default', 'notes/d-seg-gone'], ['default', 'notes/d-inline'], ['default', 'notes/d-missing'],
      ['other-d', 'notes/d-seg-a'], ['other-d', 'notes/d-seg-elsewhere'], ['default', 'notes/d-seg-a']]);
    // Positive: the two live segmented pages named (a pair named twice answers twice, as the join does). Controls: the soft-deleted and the inline page, a missing slug, a slug in the wrong source.
    expect(byKey(rows)).toEqual(['default:notes/d-seg-a', 'default:notes/d-seg-a', 'other-d:notes/d-seg-elsewhere']);
    expect(byKey(await e.listSegmentedPageSlugs([['default', 'notes/d-seg-b']]))).toEqual(['default:notes/d-seg-b']);
    expect(await e.listSegmentedPageSlugs([])).toEqual([]);
    return byKey(rows);
  }));

parityTest('listLivePageIdsBySlugs lists the live pages whose source and slug are each among the named ones, with their ids', { methods: ['listLivePageIdsBySlugs', 'putPage', 'softDeletePage'] }, async (e, b) =>
  strict(b, ['listLivePageIdsBySlugs'], async () => {
    await createSource(e, b, 'other-d');
    await createSource(e, b, 'third-d');
    const ids = {
      defaultOne: (await page(e, 'notes/d-one')).id, defaultTwo: (await page(e, 'notes/d-two')).id, defaultGone: (await page(e, 'notes/d-gone')).id,
      otherOne: (await page(e, 'notes/d-one', 'x', '', 'other-d')).id, thirdOne: (await page(e, 'notes/d-one', 'x', '', 'third-d')).id, defaultUnasked: (await page(e, 'notes/d-unasked')).id,
    };
    await e.softDeletePage('notes/d-gone');
    const name = (id: unknown) => Object.entries(ids).find(([, v]) => Number(v) === Number(id))?.[0] ?? `unknown:${String(id)}`;
    const rows = await e.listLivePageIdsBySlugs(['default', 'other-d'], ['notes/d-one', 'notes/d-two', 'notes/d-gone', 'notes/d-missing']);
    // Positive: both sources' live pages for the asked slugs, ids as numbers. Controls: soft-deleted, unasked slug, unasked source.
    expect(rows.every(r => typeof r.id === 'number')).toBe(true);
    const view = rows.map(r => `${r.source_id}:${r.slug}=${name(r.id)}`).sort();
    expect(view).toEqual(['default:notes/d-one=defaultOne', 'default:notes/d-two=defaultTwo', 'other-d:notes/d-one=otherOne']);
    expect(await e.listLivePageIdsBySlugs([], ['notes/d-one'])).toEqual([]);
    expect(await e.listLivePageIdsBySlugs(['default'], [])).toEqual([]);
    expect((await e.listLivePageIdsBySlugs(['third-d'], ['notes/d-one'])).map(r => name(r.id))).toEqual(['thirdOne']);
    return view;
  }));

parityTest('listLiveSlugSources lists, in source order, the asked sources that hold the slug as a live page', { methods: ['listLiveSlugSources', 'putPage', 'softDeletePage'] }, async (e, b) =>
  strict(b, ['listLiveSlugSources'], async () => {
    for (const id of ['other-d', 'third-d', 'fourth-d']) await createSource(e, b, id);
    await page(e, 'notes/d-shared', 'x', '', 'third-d');
    await page(e, 'notes/d-shared', 'x', '', 'default');
    await page(e, 'notes/d-shared', 'x', '', 'other-d');
    await page(e, 'notes/d-shared', 'x', '', 'fourth-d');
    await e.softDeletePage('notes/d-shared', { sourceId: 'fourth-d' });
    const all = await e.listLiveSlugSources('notes/d-shared', ['third-d', 'fourth-d', 'default', 'other-d', 'unknown-d']);
    // Positive: three live copies, ordered by source. Controls: the soft-deleted copy, an unknown source, an unasked source, another slug.
    expect(all).toEqual(['default', 'other-d', 'third-d']);
    expect(await e.listLiveSlugSources('notes/d-shared', ['third-d'])).toEqual(['third-d']);
    expect(await e.listLiveSlugSources('notes/d-shared', [])).toEqual([]);
    expect(await e.listLiveSlugSources('notes/d-other', ['default', 'other-d'])).toEqual([]);
    return all;
  }));

parityTest('listRetainedVersionBodies lists a page\'s inline version bodies newest first, at most the limit', { methods: ['listRetainedVersionBodies', 'putPage', 'createVersion'] }, async (e, b) =>
  strict(b, ['listRetainedVersionBodies'], async () => {
    const first = await page(e, 'notes/d-versions', 'first body');
    const made: Array<{ id: number; body: string }> = [];
    for (const body of ['first body', 'second body', 'third body']) {
      await page(e, 'notes/d-versions', body);
      made.push({ id: Number((await e.createVersion('notes/d-versions')).id), body });
    }
    const other = await page(e, 'notes/d-versions-other', 'other body');
    await e.createVersion('notes/d-versions-other');
    const names = new Map(made.map((v, i) => [v.id, `v${i}`]));
    const view = (rows: ReadonlyArray<{ id: number; compiled_truth: string }>) => rows.map(r => `${names.get(Number(r.id)) ?? 'unknown'}:${r.compiled_truth}`);
    const all = await e.listRetainedVersionBodies(Number(first.id), 50);
    // Positive: newest first with numeric ids. Controls: the limit, a zero limit, the other page's version, an unknown page.
    expect(all.every(r => typeof r.id === 'number')).toBe(true);
    expect(view(all)).toEqual(['v2:third body', 'v1:second body', 'v0:first body']);
    expect(view(await e.listRetainedVersionBodies(Number(first.id), 2))).toEqual(['v2:third body', 'v1:second body']);
    expect(await e.listRetainedVersionBodies(Number(first.id), 0)).toEqual([]);
    expect(view(await e.listRetainedVersionBodies(Number(other.id), 50))).toEqual(['unknown:other body']);
    expect(await e.listRetainedVersionBodies(999_999, 50)).toEqual([]);
    // A limit past every number a store holds reads the same rows as 50 does: past 2^31, 2^32 - 1, 2^32, 2^53, 2^53 + 2 and 2^62.
    const huge: Record<string, string[]> = {};
    for (const limit of [2147483648, 4294967295, 4294967296, 2 ** 53, 2 ** 53 + 2, 2 ** 62]) {
      huge[String(limit)] = view(await e.listRetainedVersionBodies(Number(first.id), limit));
      expect(huge[String(limit)], String(limit)).toEqual(view(all));
    }
    return { all: view(all), limited: view(await e.listRetainedVersionBodies(Number(first.id), 1)), huge };
  }));

/** The SQLSTATE a rejected call carries, or null when it answered; a panic-derived `internal_error` is a failure, not an answer. */
const sqlstate = async (run: () => Promise<unknown>): Promise<string | null> => {
  try { await run(); return null; } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    expect(code, `an error with no SQLSTATE: ${String((error as Error)?.message)}`).not.toBe('internal_error');
    expect(typeof code).toBe('string');
    return code as string;
  }
};

parityTest('listRetainedVersionBodies rejects a negative limit as SQL does (2201W), whatever the page, and answers a zero limit with nothing', { methods: ['listRetainedVersionBodies', 'putPage', 'createVersion'] }, async (e, b) =>
  strict(b, ['listRetainedVersionBodies'], async () => {
    const first = await page(e, 'notes/d-limit', 'first body');
    await page(e, 'notes/d-limit', 'second body');
    await e.createVersion('notes/d-limit');
    const out = {
      negativeExisting: await sqlstate(() => e.listRetainedVersionBodies(Number(first.id), -1)),
      negativeMissing: await sqlstate(() => e.listRetainedVersionBodies(999_999, -1)),
      negativeLarge: await sqlstate(() => e.listRetainedVersionBodies(Number(first.id), -5_000)),
      zero: await e.listRetainedVersionBodies(Number(first.id), 0),
      zeroMissing: await e.listRetainedVersionBodies(999_999, 0),
      one: (await e.listRetainedVersionBodies(Number(first.id), 1)).map(r => r.compiled_truth),
    };
    expect(out).toEqual({ negativeExisting: '2201W', negativeMissing: '2201W', negativeLarge: '2201W', zero: [], zeroMissing: [], one: ['second body'] });
    return out;
  }));

parityTest('readPageSourcePath reads the source path of a live page, null for a page that has none and nothing for a deleted, other-source or missing page', { methods: ['readPageSourcePath', 'putPage', 'softDeletePage'] }, async (e, b) =>
  strict(b, ['readPageSourcePath'], async () => {
    await createSource(e, b, 'other-d');
    await page(e, 'notes/d-path');
    await page(e, 'notes/d-nopath');
    await page(e, 'notes/d-path-gone');
    await setPageOrigin(e, b, 'notes/d-path', { sourceId: 'default', sourcePath: 'notes/d-path.md' });
    await setPageOrigin(e, b, 'notes/d-path-gone', { sourceId: 'default', sourcePath: 'notes/d-path-gone.md' });
    await e.softDeletePage('notes/d-path-gone');
    const out = {
      withPath: await e.readPageSourcePath('default', 'notes/d-path'),
      withoutPath: await e.readPageSourcePath('default', 'notes/d-nopath'),
      deleted: await e.readPageSourcePath('default', 'notes/d-path-gone'),
      otherSource: await e.readPageSourcePath('other-d', 'notes/d-path'),
      missing: await e.readPageSourcePath('default', 'notes/d-missing'),
    };
    expect(out).toEqual({ withPath: { source_path: 'notes/d-path.md' }, withoutPath: { source_path: null }, deleted: null, otherSource: null, missing: null });
    return out;
  }));

parityTest('readPageInlineBody reads a page by id with its bodies, both null for a segmented page, and nothing for an unknown id', { methods: ['readPageInlineBody', 'putPage', 'softDeletePage', 'createSegmentedPageShell', 'allocateBodyOccurrenceIds', 'openBodyStaging', 'stageSegmentTexts', 'stageManifestRows', 'flipBodyGeneration', 'setBodyStagingState', 'transaction'] }, async (e, b) =>
  strict(b, ['readPageInlineBody'], async () => {
    const inline = await page(e, 'notes/d-body-inline', 'inline body', '- 2026-01-01: dated');
    const gone = await page(e, 'notes/d-body-gone', 'gone body', 'gone timeline');
    await e.softDeletePage('notes/d-body-gone');
    const segmented = await publishSegmentedPage(e, 'notes/d-body-seg', [segmentText('# Intro\nfirst\n')]);
    const row = (value: Awaited<ReturnType<BrainEngine['readPageInlineBody']>>, id: number) => value === null ? null : { ...value, id: value.id === id ? '<id>' : value.id };
    const out = {
      inline: row(await e.readPageInlineBody(Number(inline.id)), Number(inline.id)),
      deleted: row(await e.readPageInlineBody(Number(gone.id)), Number(gone.id)),
      segmented: row(await e.readPageInlineBody(segmented.pageId), segmented.pageId),
      unknown: await e.readPageInlineBody(999_999),
    };
    expect(out.inline).toEqual({ id: '<id>', compiled_truth: 'inline body', timeline: '- 2026-01-01: dated', body_storage: 'inline' });
    expect(out.deleted).toEqual({ id: '<id>', compiled_truth: 'gone body', timeline: 'gone timeline', body_storage: 'inline' }); // any page state answers
    expect(out.segmented).toEqual({ id: '<id>', compiled_truth: null, timeline: null, body_storage: 'segmented' });
    expect(out.unknown).toBeNull();
    return out;
  }));

const fact = (text: string, extra: Partial<NewFact> & Record<string, unknown> = {}): NewFact =>
  ({ fact: text, entity_slug: 'people/d', source: 'd', kind: 'fact', visibility: 'world', attributed_to: 'user', ...extra });
/** Seeds one retirement of fact ids by a fact_fence generation of `page:<slug>`: the ledger rows no typed writer reaches. */
async function seedRetirement(e: BrainEngine, b: ParityBackend, slug: string, preimages: Array<Record<string, unknown>>): Promise<void> {
  const owner = `page:${slug}`;
  if (b === 'rust') {
    const brain = (e as unknown as RustEngine).openStore('listUnwithdrawnFacts').brain;
    await brain.activateGenerationRows({ sourceId: 'default', kind: 'fact_fence', ownerKey: owner }, null,
      { generation: 1, operationId: 'd-fixture', inputPin: 'pin', inputSize: 1, completeness: '{}', setHash: 'set', restoreOf: null, locator: null },
      preimages.map(preimage => ({ item_key: `fact:${preimage.id}`, identity_hash: 'identity', action: 'retired', preimage })));
    return;
  }
  const [generation] = await e.executeRaw<{ id: number }>(`INSERT INTO derived_generations(source_id,kind,owner_key,generation,state,operation_id,input_pin,input_size,completeness,item_set_hash)
    VALUES ('default','fact_fence',$1,1,'live','d-fixture','pin',1,'{}','set') RETURNING id`, [owner]);
  for (const preimage of preimages) await e.executeRaw(`INSERT INTO derived_generation_items(generation_id,item_key,identity_hash,action,preimage) VALUES ($1,$2,'identity','retired',$3::text::jsonb)`,
    [generation!.id, `fact:${preimage.id}`, JSON.stringify(preimage)]);
}

/** The retirement instant one microsecond away (the listing gives six fraction digits before `Z`). */
function oneMicrosecondOff(instant: string): string {
  const m = /^(.*\.)(\d{6})Z$/.exec(instant);
  expect(m, `a six-digit retirement instant: ${instant}`).not.toBeNull();
  const us = Number(m![2]);
  return `${m![1]}${String(us === 999_999 ? us - 1 : us + 1).padStart(6, '0')}Z`;
}

parityTest('restoreUnwithdrawnFact gives a retired fact its recorded lifecycle and row number back, or the next free number, and refuses a fact that changed', { methods: ['restoreUnwithdrawnFact', 'listUnwithdrawnFacts', 'listFactRowsByIds', 'insertFacts', 'expireAndDetachFact', 'putPage', 'transaction'] }, async (e, b) =>
  strict(b, ['restoreUnwithdrawnFact'], async () => {
    const slug = 'notes/d-restore';
    await page(e, slug);
    const ids = (await e.insertFacts([
      fact('Retired one', { row_num: 1, source_markdown_slug: slug }), fact('Retired two', { row_num: 2, source_markdown_slug: slug }), fact('Retired three', { row_num: 3, source_markdown_slug: slug }),
      fact('Retired four', { row_num: 4, source_markdown_slug: slug }), fact('Kept active', { row_num: 5, source_markdown_slug: slug }),
      fact('Superseder', { source_markdown_slug: 'notes/d-restore-other' }), fact('Retired five', { row_num: 6, source_markdown_slug: slug }),
      fact('Consolidator', { source_markdown_slug: 'notes/d-restore-other' }),
    ] as never, { source_id: 'default' })).ids.map(Number);
    const [one, two, three, four, kept, superseder, five, consolidator] = ids as [number, number, number, number, number, number, number, number];
    const preimage = (id: number, row: number, text: string, extra: Record<string, unknown> = {}) => ({ id, row_num: row, fact: text, visibility: 'world', expired_at: null, valid_until: null,
      superseded_by: null, consolidated_at: null, consolidated_into: null, entity_slug: 'people/d', attributed_to: 'user', ...extra });
    const lifecycle = { valid_until: '2027-05-01T00:00:00.250000+00:00', consolidated_at: '2026-06-01T12:00:00+00:00', consolidated_into: consolidator };
    await seedRetirement(e, b, slug, [preimage(one, 1, 'Retired one'), preimage(two, 1, 'Retired two'), preimage(three, 3, 'Retired three', { ...lifecycle, superseded_by: null }),
      preimage(four, 4, 'Retired four', { superseded_by: superseder }), preimage(five, 6, 'Retired five')]);
    for (const id of [one, two, three, four, five]) await e.expireAndDetachFact('default', id);
    const listed = await e.listUnwithdrawnFacts(['default'], slug, 'fact_fence');
    const retiredAt = new Map(listed.map(r => [Number(r.id), r.expired_at]));
    expect([...retiredAt.keys()].sort((a, c) => a - c)).toEqual([one, two, three, four, five]);
    const restore = (id: number, over: Record<string, unknown> = {}, preimageOver: Record<string, unknown> = {}) => e.transaction(tx => tx.restoreUnwithdrawnFact({
      sourceId: 'default', slug, id, retiredAt: retiredAt.get(id) ?? '2020-01-01T00:00:00.000000Z', ...over,
      preimage: { ...(listed.find(r => Number(r.id) === id)?.preimage ?? preimage(id, 5, 'Kept active')), ...preimageOver } } as never));
    const rowOf = async (id: number) => (await e.listFactRowsByIds(['default'], [id]))[0]!;
    // A lifecycle reference reads as the fact it names, so a wrong target id fails the case; ids differ across engines, the roles do not.
    const role = (id: unknown) => id === null || id === undefined ? null : Number(id) === superseder ? 'superseder' : Number(id) === consolidator ? 'consolidator' : `unexpected:${String(id)}`;
    const state = async (id: number) => { const r = await rowOf(id) as unknown as Record<string, unknown>; return { row_num: r.row_num, expired: r.expired_at !== null, valid_until: r.valid_until ? new Date(r.valid_until as never).toISOString() : null,
      superseded_by: role(r.superseded_by), consolidated_at: r.consolidated_at ? new Date(r.consolidated_at as never).toISOString() : null, consolidated_into: role(r.consolidated_into) }; };

    // Controls first: a changed claim, another source, another page's name, a stale instant and an unknown id all refuse, and change nothing.
    expect(await restore(one, {}, { fact: 'Retired one, edited' })).toBe(false);
    expect(await restore(one, { sourceId: 'elsewhere' })).toBe(false);
    expect(await restore(one, { retiredAt: '2020-01-01T00:00:00.000000Z' })).toBe(false);
    expect(await restore(one, { retiredAt: oneMicrosecondOff(retiredAt.get(one)!) })).toBe(false);
    expect(await restore(999_999)).toBe(false);
    expect((await state(one)).row_num).toBeNull();
    // Positive: the recorded row number is free, so it comes back, the fact active again.
    expect(await restore(one)).toBe(true);
    expect(await state(one)).toEqual({ row_num: 1, expired: false, valid_until: null, superseded_by: null, consolidated_at: null, consolidated_into: null });
    // A restored fact is not restored twice; row number 1 is taken, so the next one lands one above every row of the page.
    expect(await restore(one)).toBe(false);
    expect(await restore(two)).toBe(true);
    expect((await state(two)).row_num).toBe(6); // the recorded number 1 is taken: one above the highest number on the page (5, the kept fact)
    // The recorded lifecycle returns with the fact: validity, consolidation and supersession.
    expect(await restore(three)).toBe(true);
    expect(await state(three)).toEqual({ row_num: 3, expired: false, valid_until: '2027-05-01T00:00:00.250Z', superseded_by: null, consolidated_at: '2026-06-01T12:00:00.000Z', consolidated_into: 'consolidator' });
    expect(await restore(four)).toBe(true);
    expect(await state(four)).toEqual({ row_num: 4, expired: false, valid_until: null, superseded_by: 'superseder', consolidated_at: null, consolidated_into: null });
    // A fact that was never retired is left alone.
    expect(await restore(kept, { retiredAt: '2020-01-01T00:00:00.000000Z' })).toBe(false);
    expect(await state(kept)).toMatchObject({ row_num: 5, expired: false });
    expect(await state(five)).toMatchObject({ row_num: null, expired: true });
    return { one: await state(one), two: await state(two), three: await state(three), four: await state(four), five: await state(five) };
  }));

parityTest('restoreUnwithdrawnFact fails with the integer overflow error, and changes nothing, when the next free row number does not fit', { methods: ['restoreUnwithdrawnFact', 'listUnwithdrawnFacts', 'listFactRowsByIds', 'insertFacts', 'expireFact', 'expireAndDetachFact', 'putPage', 'transaction'] }, async (e, b) =>
  strict(b, ['restoreUnwithdrawnFact'], async () => {
    const out: Record<string, unknown> = {};
    for (const expiredMax of [false, true]) {
      const slug = `notes/d-overflow-${expiredMax ? 'expired' : 'live'}`;
      await page(e, slug);
      const [retired, taker, top] = (await e.insertFacts([fact('Retired overflow', { row_num: 1, source_markdown_slug: slug }), fact('Holds the number', { row_num: 2, source_markdown_slug: slug }),
        fact('At the integer limit', { row_num: 2_147_483_647, source_markdown_slug: slug })] as never, { source_id: 'default' })).ids.map(Number) as [number, number, number];
      if (expiredMax) expect(await e.expireFact(top)).toBe(true);
      await seedRetirement(e, b, slug, [{ id: retired, row_num: 2, fact: 'Retired overflow', visibility: 'world', expired_at: null, valid_until: null, superseded_by: null, consolidated_at: null, consolidated_into: null, entity_slug: 'people/d', attributed_to: 'user' }]);
      await e.expireAndDetachFact('default', retired);
      const listed = (await e.listUnwithdrawnFacts(['default'], slug, 'fact_fence')).find(r => Number(r.id) === retired)!;
      const snapshot = async () => (await e.listFactRowsByIds(['default'], [retired, taker, top])).map(r => ({ id: Number(r.id) === retired ? 'retired' : Number(r.id) === taker ? 'taker' : 'top', row_num: (r as unknown as { row_num: number | null }).row_num, expired: r.expired_at !== null }));
      const before = await snapshot();
      const code = await sqlstate(() => e.transaction(tx => tx.restoreUnwithdrawnFact({ sourceId: 'default', slug, id: retired, retiredAt: listed.expired_at, preimage: listed.preimage } as never)));
      expect(code).toBe('22003');
      expect(await snapshot()).toEqual(before);
      expect(before.find(r => r.id === 'retired')).toMatchObject({ row_num: null, expired: true });
      out[expiredMax ? 'expiredMax' : 'liveMax'] = { code, after: await snapshot() };
    }
    return out;
  }));

/** An ordinary rejection as its SQLSTATE and the exact message the SQL engines give (the strict F13 oracle refuses a panic or a refusal). */
const rejectionText = (error: unknown) => ({ ...rejectionOf(error), message: error instanceof Error ? error.message : String(error) });

parityTest('listLivePageIdsBySlugs and listLiveSlugSources refuse a NUL byte in a source id or a slug with the error the SQL engines give, even when no page matches', { methods: ['listLivePageIdsBySlugs', 'listLiveSlugSources', 'putPage'] }, async (e, b) =>
  strict(b, ['listLivePageIdsBySlugs', 'listLiveSlugSources'], async () => {
    const NUL = '\u0000';
    await page(e, 'notes/d-nul-live');
    const settle = async <T>(run: () => Promise<T>): Promise<{ value: T } | { code: string | null; message: string }> => {
      try { return { value: await run() }; } catch (error) { return rejectionText(error); }
    };
    const ids = (sources: string[], slugs: string[]) => settle(() => e.listLivePageIdsBySlugs(sources, slugs));
    const sourcesOf = (slug: string, sources: string[]) => settle(() => e.listLiveSlugSources(slug, sources));
    const out = {
      idsClean: await ids(['default'], ['notes/d-nul-live']),
      idsMissing: await ids(['default'], ['notes/d-nul-never']),
      idsNulSource: await ids(['de' + NUL + 'fault'], ['notes/d-nul-live']),
      idsNulSlug: await ids(['default'], ['notes/d-nul-live' + NUL]),
      idsNulSourceNoSlugs: await ids(['de' + NUL + 'fault'], []),
      idsNulSlugNoSources: await ids([], ['notes/d-nul' + NUL]),
      idsNulAfterClean: await ids(['default', 'x' + NUL], ['notes/d-nul-live']),
      sourcesClean: await sourcesOf('notes/d-nul-live', ['default']),
      sourcesMissing: await sourcesOf('notes/d-nul-never', ['default']),
      sourcesNulSource: await sourcesOf('notes/d-nul-live', ['de' + NUL + 'fault']),
      sourcesNulSlug: await sourcesOf('notes/d-nul-live' + NUL, ['default']),
      sourcesNulSlugNoSources: await sourcesOf('notes/d-nul' + NUL, []),
      sourcesNulAfterClean: await sourcesOf('notes/d-nul-live', ['default', 'x' + NUL]),
    };
    const NUL_ERROR = { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' };
    expect(out.idsMissing).toEqual({ value: [] });
    expect(out.sourcesClean).toEqual({ value: ['default'] });
    expect(out.sourcesMissing).toEqual({ value: [] });
    expect('value' in out.idsClean && out.idsClean.value.map(r => `${r.source_id}:${r.slug}`)).toEqual(['default:notes/d-nul-live']);
    for (const key of Object.keys(out).filter(k => k.includes('Nul'))) expect(out[key as keyof typeof out], key).toEqual(NUL_ERROR);
    return { ...out, idsClean: 'value' in out.idsClean ? out.idsClean.value.map(r => `${r.source_id}:${r.slug}`) : out.idsClean };
  }));

parityTest('restoreUnwithdrawnFact reads each recorded lifecycle id from its text as the SQL casts do, and a spelling the casts refuse changes nothing', { methods: ['restoreUnwithdrawnFact', 'listUnwithdrawnFacts', 'listFactRowsByIds', 'insertFacts', 'expireAndDetachFact', 'putPage', 'transaction'] }, async (e, b) =>
  strict(b, ['restoreUnwithdrawnFact'], async () => {
    const slug = 'notes/d-spelling';
    await page(e, slug);
    const [superseder, consolidator] = (await e.insertFacts([fact('Spelling superseder', { source_markdown_slug: 'notes/d-spelling-other' }),
      fact('Spelling consolidator', { source_markdown_slug: 'notes/d-spelling-other' })] as never, { source_id: 'default' })).ids.map(Number) as [number, number];
    const spaced = (n: number) => ` \t${n}\n`;
    const underscored = (n: number) => String(n).length > 1 ? `${String(n)[0]}_${String(n).slice(1)}` : `0_${n}`;
    // [label, the preimage fields (and the restore's id) the call sends]: accepted spellings first, then the ones a cast refuses.
    const CASES: Array<[string, Record<string, unknown>]> = [
      ['numbers', { superseded_by: superseder, consolidated_into: consolidator, row_num: 101 }],
      ['decimal text', { superseded_by: String(superseder), consolidated_into: String(consolidator), row_num: '102' }],
      ['spaces, signs and underscores', { superseded_by: spaced(superseder), consolidated_into: `+${underscored(consolidator)}`, row_num: ' +1_03 ' }],
      ['hex, octal and binary', { superseded_by: `0x${superseder.toString(16)}`, consolidated_into: `0O${consolidator.toString(8)}`, row_num: '0b1101000' }],
      ['a prefix underscore and a negative id with no fact', { superseded_by: `0x_${superseder.toString(16)}`, consolidated_into: '-9223372036854775808', row_num: '-0' }],
      ['exponent text', { superseded_by: '1e2' }],
      ['empty text', { consolidated_into: '' }],
      ['a fraction', { superseded_by: 1.5 }],
      ['fraction text', { row_num: '2.0' }],
      ['an exponent number', { consolidated_into: 1e21 }],
      ['a leading underscore', { row_num: '_1' }],
      ['a doubled underscore', { superseded_by: '1__0' }],
      ['a trailing underscore', { consolidated_into: '0x1_' }],
      ['a bare prefix', { superseded_by: '0x' }],
      ['a no-break space', { consolidated_into: '\u00a07' }],
      ['fullwidth digits', { row_num: '\uff11' }],
      ['a bigint past the top', { consolidated_into: '9223372036854775808' }],
      ['a bigint past the top with trailing junk', { superseded_by: '99999999999999999999x' }],
      ['an integer past the top', { row_num: 2_147_483_648 }],
      ['an integer past the bottom', { row_num: '-2147483649' }],
      ['two refused fields: the first bound reports', { superseded_by: 'first', row_num: 'second' }],
      ['a fraction id', { id: 1.5 }],
      ['a NaN id', { id: Number.NaN }],
      ['an id past the top', { id: 2 ** 63 }],
      ['an integer one past the top with trailing junk', { row_num: '2147483648x' }],
      ['a bigint one past the top with trailing junk', { superseded_by: '9223372036854775808x' }],
      ['an integer past the top by a digit with trailing junk', { row_num: '21474836480x' }],
    ];
    const ids = (await e.insertFacts(CASES.map(([label], i) => fact(`Spelling ${label}`, { row_num: i + 1, source_markdown_slug: slug })) as never, { source_id: 'default' })).ids.map(Number);
    const base = (id: number, i: number) => ({ id, row_num: i + 1, fact: `Spelling ${CASES[i]![0]}`, visibility: 'world', expired_at: null, valid_until: null,
      superseded_by: null, consolidated_at: null, consolidated_into: null, entity_slug: 'people/d', attributed_to: 'user' });
    await seedRetirement(e, b, slug, ids.map(base));
    for (const id of ids) await e.expireAndDetachFact('default', id);
    const listed = new Map((await e.listUnwithdrawnFacts(['default'], slug, 'fact_fence')).map(r => [Number(r.id), r]));
    const role = (id: unknown) => id === null || id === undefined ? null : Number(id) === superseder ? 'superseder' : Number(id) === consolidator ? 'consolidator' : String(id);
    const state = async (id: number) => { const r = (await e.listFactRowsByIds(['default'], [id]))[0] as unknown as Record<string, unknown>;
      return { row_num: r.row_num, expired: r.expired_at !== null, superseded_by: role(r.superseded_by), consolidated_into: role(r.consolidated_into) }; };
    const out: Record<string, unknown> = {};
    for (const [i, [label, fields]] of CASES.entries()) {
      const id = ids[i]!;
      const { id: sentId = id, ...preimageFields } = fields;
      const before = await state(id);
      const answer = await e.transaction(tx => tx.restoreUnwithdrawnFact({ sourceId: 'default', slug, id: sentId, retiredAt: listed.get(id)!.expired_at,
        preimage: { ...base(id, i), ...preimageFields } } as never)).then(changed => ({ changed }), rejectionText);
      const after = await state(id);
      if (!('changed' in answer)) expect(after, `${label}: a refused restore changes nothing`).toEqual(before);
      out[label] = { answer, after };
    }
    // Positive: every accepted spelling names the same facts and row numbers the plain numbers do.
    expect(out['numbers']).toEqual({ answer: { changed: true }, after: { row_num: 101, expired: false, superseded_by: 'superseder', consolidated_into: 'consolidator' } });
    expect(out['hex, octal and binary']).toEqual({ answer: { changed: true }, after: { row_num: 104, expired: false, superseded_by: 'superseder', consolidated_into: 'consolidator' } });
    expect(out['a prefix underscore and a negative id with no fact']).toEqual({ answer: { changed: true },
      after: { row_num: 0, expired: false, superseded_by: 'superseder', consolidated_into: '-9223372036854775808' } });
    // Controls: the casts' own errors, input text included.
    expect(out['exponent text']).toMatchObject({ answer: { code: '22P02', message: 'invalid input syntax for type bigint: "1e2"' } });
    expect(out['an exponent number']).toMatchObject({ answer: { code: '22P02', message: 'invalid input syntax for type bigint: "1e+21"' } });
    expect(out['a bigint past the top with trailing junk']).toMatchObject({ answer: { code: '22003', message: 'value "99999999999999999999x" is out of range for type bigint' } });
    expect(out['an integer past the top']).toMatchObject({ answer: { code: '22003', message: 'value "2147483648" is out of range for type integer' } });
    expect(out['two refused fields: the first bound reports']).toMatchObject({ answer: { code: '22P02', message: 'invalid input syntax for type bigint: "first"' } });
    expect(out['a NaN id']).toMatchObject({ answer: { code: '22P02', message: 'invalid input syntax for type bigint: "NaN"' } });
    return out;
  }));

parityTest('restoreUnwithdrawnFact refuses a superseding id that names no fact as the foreign key does, only for a row it would update, and reads a NUL byte as the SQL engines do', { methods: ['restoreUnwithdrawnFact', 'listUnwithdrawnFacts', 'listFactRowsByIds', 'insertFacts', 'expireAndDetachFact', 'putPage', 'transaction'] }, async (e, b) =>
  strict(b, ['restoreUnwithdrawnFact'], async () => {
    const slug = 'notes/d-fk';
    await page(e, slug);
    const [superseder] = (await e.insertFacts([fact('FK superseder', { source_markdown_slug: 'notes/d-fk-other' })] as never, { source_id: 'default' })).ids.map(Number) as [number];
    // [label, what the call overrides: a field of the call itself, or of the preimage under `preimage`]
    const CASES: Array<[string, { call?: Record<string, unknown>; preimage?: Record<string, unknown> }]> = [
      ['a superseding fact that exists', { preimage: { superseded_by: superseder } }],
      ['a superseding id that names no fact', { preimage: { superseded_by: '999999' } }],
      ['a superseding id of zero', { preimage: { superseded_by: '0' } }],
      ['a negative superseding id', { preimage: { superseded_by: '-5' } }],
      ['a negative superseding id and no fact id', { call: { id: null }, preimage: { superseded_by: '-5' } }],
      ['a negative superseding id and an unknown fact id', { call: { id: 999_999 }, preimage: { superseded_by: '-5' } }],
      ['a negative superseding id and a changed claim', { preimage: { superseded_by: '-5', fact: 'FK changed claim' } }],
      ['an unknown id to consolidate into', { preimage: { consolidated_into: '999999' } }],
      ['a NUL byte in the retirement instant', { call: { retiredAt: '2026-01-01T00:00:00.000000\u0000Z' } }],
      ['a NUL byte in the slug', { call: { slug: 'notes/d-fk\u0000' } }],
      ['a NUL byte in the source id', { call: { sourceId: 'de\u0000fault' } }],
      ['a NUL byte in the claim', { preimage: { fact: 'FK nul\u0000' } }],
    ];
    const ids = (await e.insertFacts(CASES.map(([label], i) => fact(`FK ${label}`, { row_num: i + 1, source_markdown_slug: slug })) as never, { source_id: 'default' })).ids.map(Number);
    const base = (id: number, i: number) => ({ id, row_num: i + 1, fact: `FK ${CASES[i]![0]}`, visibility: 'world', expired_at: null, valid_until: null,
      superseded_by: null, consolidated_at: null, consolidated_into: null, entity_slug: 'people/d', attributed_to: 'user' });
    await seedRetirement(e, b, slug, ids.map(base));
    for (const id of ids) await e.expireAndDetachFact('default', id);
    const listed = new Map((await e.listUnwithdrawnFacts(['default'], slug, 'fact_fence')).map(r => [Number(r.id), r]));
    const role = (id: unknown) => id === null || id === undefined ? null : Number(id) === superseder ? 'superseder' : String(id);
    const state = async (id: number) => { const r = (await e.listFactRowsByIds(['default'], [id]))[0] as unknown as Record<string, unknown>;
      return { row_num: r.row_num, expired: r.expired_at !== null, superseded_by: role(r.superseded_by), consolidated_into: role(r.consolidated_into) }; };
    const out: Record<string, unknown> = {};
    for (const [i, [label, over]] of CASES.entries()) {
      const id = ids[i]!;
      const before = await state(id);
      const answer = await e.transaction(tx => tx.restoreUnwithdrawnFact({ sourceId: 'default', slug, id, retiredAt: listed.get(id)!.expired_at, ...over.call,
        preimage: { ...base(id, i), ...over.preimage } } as never)).then(changed => ({ changed }), rejectionText);
      const after = await state(id);
      if (!('changed' in answer) || !answer.changed) expect(after, `${label}: a restore that changes nothing changes nothing`).toEqual(before);
      out[label] = { answer, after };
    }
    const fkey = { code: '23503', message: 'insert or update on table "facts" violates foreign key constraint "facts_superseded_by_fkey"' };
    expect(out['a superseding fact that exists']).toEqual({ answer: { changed: true }, after: { row_num: 1, expired: false, superseded_by: 'superseder', consolidated_into: null } });
    for (const label of ['a superseding id that names no fact', 'a superseding id of zero', 'a negative superseding id']) expect(out[label], label).toMatchObject({ answer: fkey });
    // No row to update, so no foreign key to check: a negative id is no refusal.
    for (const label of ['a negative superseding id and no fact id', 'a negative superseding id and an unknown fact id', 'a negative superseding id and a changed claim']) expect(out[label], label).toMatchObject({ answer: { changed: false } });
    // `consolidated_into` has no foreign key (v045): any id is taken.
    expect(out['an unknown id to consolidate into']).toMatchObject({ answer: { changed: true }, after: { consolidated_into: '999999' } });
    for (const label of CASES.map(([l]) => l).filter(l => l.startsWith('a NUL byte'))) expect(out[label], label).toMatchObject({ answer: { code: '22021' } });
    return out;
  }));

parityTest('restoreUnwithdrawnFact reads its thirteen bound texts in bind order, so the first one a NUL byte or a cast refuses decides the error', { methods: ['restoreUnwithdrawnFact', 'insertFacts', 'putPage', 'transaction'] }, async (e, b) =>
  strict(b, ['restoreUnwithdrawnFact'], async () => {
    const slug = 'notes/d-order';
    await page(e, slug);
    const [id] = (await e.insertFacts([fact('Order claim', { row_num: 1, source_markdown_slug: slug })] as never, { source_id: 'default' })).ids.map(Number) as [number];
    const NUL = '\u0000';
    const retiredAt = '2026-01-01T00:00:00.000000Z';
    const call = { sourceId: 'default', slug, id, retiredAt };
    const preimage = { fact: 'Order claim', row_num: 1, expired_at: null, valid_until: null, superseded_by: null, consolidated_at: null, consolidated_into: null };
    // The instants are left out: postgres.js turns an instant text into a `Date` before it is sent, so a NUL byte or a refused
    // instant is a client-side RangeError there and never reaches the server; the Rust store's unit tests pin the order for them.
    // [label, what the call overrides: a field of the call itself, or of the preimage under `preimage`]
    const CASES: Array<[string, { call?: Record<string, unknown>; preimage?: Record<string, unknown> }]> = [
      ['no bad text', {}],
      ['a NUL byte in superseded_by', { preimage: { superseded_by: `1${NUL}` } }],
      ['a NUL byte in consolidated_into', { preimage: { consolidated_into: `1${NUL}` } }],
      ['a NUL byte in the row number', { preimage: { row_num: `1${NUL}` } }],
      ['a NUL byte in the fact id', { call: { id: `${id}${NUL}` } }],
      ['a NUL byte in the slug', { call: { slug: `notes/d-order${NUL}` } }],
      ['a NUL byte in the source id', { call: { sourceId: `de${NUL}fault` } }],
      ['a NUL byte in the claim', { preimage: { fact: `Order claim${NUL}` } }],
      ['a NUL byte in the retirement instant', { call: { retiredAt: `2026-01-01T00:00:00.000000${NUL}Z` } }],
      ['a NUL byte in superseded_by and a refused consolidated_into', { preimage: { superseded_by: `1${NUL}`, consolidated_into: 'abc' } }],
      ['a NUL byte in the row number and a refused fact id', { call: { id: 'abc' }, preimage: { row_num: `1${NUL}` } }],
      ['a refused row number and a NUL byte in the fact id', { call: { id: `${id}${NUL}` }, preimage: { row_num: 'abc' } }],
      ['a NUL byte in the source id and a refused fact id', { call: { sourceId: `de${NUL}fault`, id: 'abc' } }],
      ['a refused fact id and a NUL byte in the claim', { call: { id: 'abc' }, preimage: { fact: `Order claim${NUL}` } }],
      ['a NUL byte in the claim and in the retirement instant', { call: { retiredAt: `2026-01-01T00:00:00.000000${NUL}Z` }, preimage: { fact: `Order claim${NUL}` } }],
    ];
    const out: Record<string, unknown> = {};
    for (const [label, over] of CASES) {
      out[label] = await e.transaction(tx => tx.restoreUnwithdrawnFact({ ...call, ...over.call, preimage: { ...preimage, ...over.preimage } } as never)).then(changed => ({ changed }), rejectionText);
    }
    expect(out['no bad text']).toEqual({ changed: false });
    for (const label of CASES.map(([l]) => l).filter(l => l.startsWith('a NUL byte') && !l.includes(' and '))) expect(out[label], label).toMatchObject({ code: '22021' });
    // Two bad texts: the earlier bound one decides, whether it is the NUL byte or the refused cast.
    for (const label of ['a NUL byte in superseded_by and a refused consolidated_into', 'a NUL byte in the row number and a refused fact id', 'a NUL byte in the source id and a refused fact id', 'a NUL byte in the claim and in the retirement instant']) expect(out[label], label).toMatchObject({ code: '22021' });
    expect(out['a refused row number and a NUL byte in the fact id']).toEqual({ code: '22P02', message: 'invalid input syntax for type integer: "abc"' });
    expect(out['a refused fact id and a NUL byte in the claim']).toEqual({ code: '22P02', message: 'invalid input syntax for type bigint: "abc"' });
    return out;
  }));

const hold = (e: BrainEngine, kind: string, owner: string, holdId: string, sourceId = 'default') =>
  e.recordHeldGenerationRow({ sourceId, kind, ownerKey: owner }, { holdId, runId: 'run-d', inputPin: null, inputSize: null, setHash: `set-${holdId}`, reason: 'fence_absent',
    context: JSON.stringify({ read: 'absent', rows: 2, writer: 'w' }), proposal: null, proposalBytes: 0 });
const holdsOf = async (e: BrainEngine, kind: string) => (await e.listHeldGenerationRows(['default'], kind, {})).map(r => r.hold_id).sort();

parityTest('deleteOrphanedFenceHoldRow deletes exactly the named orphaned hold and refuses a changed or non-orphaned one', { methods: ['deleteOrphanedFenceHoldRow', 'recordHeldGenerationRow', 'listHeldGenerationRows', 'listOrphanedFenceHoldRows', 'insertFacts', 'expireFact', 'putPage', 'softDeletePage', 'transaction'] }, async (e, b) =>
  strict(b, ['deleteOrphanedFenceHoldRow'], async () => {
    await createSource(e, b, 'other-d');
    await page(e, 'kept/page');
    await page(e, 'soft/page');
    await e.softDeletePage('soft/page');
    await e.insertFacts([fact('still live', { row_num: 1, source_markdown_slug: 'live/facts' })] as never, { source_id: 'default' });
    const lapsed = (await e.insertFacts([fact('expired', { row_num: 1, source_markdown_slug: 'lapsed/facts' })] as never, { source_id: 'default' })).ids.map(Number);
    expect(await e.expireFact(lapsed[0]!)).toBe(true);
    for (const [kind, owner, id] of [['fact_fence', 'page:gone/page', 'h-orphan'], ['take_fence', 'page:gone/page', 'h-take-orphan'], ['fact_fence', 'page:gone/second', 'h-second'],
      ['fact_fence', 'page:kept/page', 'h-kept'], ['fact_fence', 'page:soft/page', 'h-soft'], ['fact_fence', 'page:live/facts', 'h-live-facts'], ['take_fence', 'page:live/facts', 'h-live-take'],
      ['fact_fence', 'page:lapsed/facts', 'h-lapsed'], ['fact_fence', 'not-a-page', 'h-not-page']] as const) await hold(e, kind, owner, id);
    await hold(e, 'fact_fence', 'page:gone/page', 'h-other-source', 'other-d');
    const heldIds = new Map<string, number>();
    for (const kind of ['fact_fence', 'take_fence']) for (const r of await e.listHeldGenerationRows(['default'], kind, {})) heldIds.set(r.hold_id as string, Number(r.id)); // read before any transaction opens: its handle is the only connection of an embedded engine
    const drop = async (holdId: string, over: Record<string, unknown> = {}) => {
      const id = heldIds.get(holdId)!;
      return e.transaction(tx => tx.deleteOrphanedFenceHoldRow({ id, sourceId: 'default', kind: 'fact_fence', ownerKey: 'page:gone/page', holdId, ...over }));
    };
    // The listing and the delete share one predicate: exactly these holds are orphans (no page row, and for a fact_fence no live fact).
    expect((await e.listOrphanedFenceHoldRows(['default'], ['fact_fence', 'take_fence'], {})).map(r => r.hold_id).sort()).toEqual(['h-lapsed', 'h-live-take', 'h-orphan', 'h-second', 'h-take-orphan']);
    const before = { fact: await holdsOf(e, 'fact_fence'), take: await holdsOf(e, 'take_fence') };
    // Controls: a changed hold id, owner, kind or source, an unknown id, a page that exists (live or soft-deleted), a live fact, a non-page owner: nothing is deleted.
    expect(await drop('h-orphan', { holdId: 'h-stale' })).toBe(false);
    expect(await drop('h-orphan', { ownerKey: 'page:gone/second' })).toBe(false);
    expect(await drop('h-orphan', { kind: 'take_fence' })).toBe(false);
    expect(await drop('h-orphan', { sourceId: 'other-d' })).toBe(false);
    expect(await e.transaction(tx => tx.deleteOrphanedFenceHoldRow({ id: 999_999, sourceId: 'default', kind: 'fact_fence', ownerKey: 'page:gone/page', holdId: 'h-orphan' }))).toBe(false);
    expect(await drop('h-kept', { ownerKey: 'page:kept/page' })).toBe(false);
    expect(await drop('h-soft', { ownerKey: 'page:soft/page' })).toBe(false);
    expect(await drop('h-live-facts', { ownerKey: 'page:live/facts' })).toBe(false);
    expect(await drop('h-not-page', { ownerKey: 'not-a-page' })).toBe(false);
    expect({ fact: await holdsOf(e, 'fact_fence'), take: await holdsOf(e, 'take_fence') }).toEqual(before);
    // Positive: the orphaned hold goes, only that row; a second delete finds nothing. A take_fence hold needs no fact check; an expired fact does not keep a hold.
    expect(await drop('h-orphan')).toBe(true);
    expect(await drop('h-orphan')).toBe(false);
    expect(await drop('h-take-orphan', { kind: 'take_fence' })).toBe(true);
    expect(await drop('h-live-take', { kind: 'take_fence', ownerKey: 'page:live/facts' })).toBe(true);
    expect(await drop('h-lapsed', { ownerKey: 'page:lapsed/facts' })).toBe(true);
    const after = { fact: await holdsOf(e, 'fact_fence'), take: await holdsOf(e, 'take_fence') };
    expect(after).toEqual({ fact: ['h-kept', 'h-live-facts', 'h-not-page', 'h-second', 'h-soft'], take: [] });
    return after;
  }));

parityTest('restoreUnwithdrawnFact does not look at the page a fact now sits on: after a rename and a reused slug it answers as the SQL statement does', { methods: ['restoreUnwithdrawnFact', 'listUnwithdrawnFacts', 'listFactRowsByIds', 'insertFacts', 'expireAndDetachFact', 'putPage', 'updateSlug', 'transaction'] }, async (e, b) =>
  strict(b, ['restoreUnwithdrawnFact'], async () => {
    const original = 'notes/d-renamed-away', moved = 'notes/d-renamed-to';
    await page(e, original);
    const [first, second] = (await e.insertFacts([
      fact('Retired before the rename', { row_num: 1, source_markdown_slug: original }), fact('Kept on the renamed page', { row_num: 2, source_markdown_slug: original }),
    ] as never, { source_id: 'default' })).ids.map(Number) as [number, number];
    const preimage = { id: first, row_num: 1, fact: 'Retired before the rename', visibility: 'world', expired_at: null, valid_until: null, superseded_by: null, consolidated_at: null,
      consolidated_into: null, entity_slug: 'people/d', attributed_to: 'user' };
    await seedRetirement(e, b, original, [preimage]);
    await e.expireAndDetachFact('default', first);
    const beforeRename = await e.listUnwithdrawnFacts(['default'], original, 'fact_fence');
    expect(beforeRename.map(r => Number(r.id))).toEqual([first]);
    // The page is renamed and an unrelated page takes the original slug.
    expect(await e.updateSlug(original, moved, { sourceId: 'default' })).toBe(1);
    await page(e, original, 'a different page under the reused slug');
    const slugOf = async (id: number) => ((await e.listFactRowsByIds(['default'], [id]))[0] as unknown as { source_markdown_slug: string | null }).source_markdown_slug;
    const afterRename = { first: await slugOf(first), second: await slugOf(second) };
    const listedUnderOriginal = (await e.listUnwithdrawnFacts(['default'], original, 'fact_fence')).map(r => Number(r.id) === first ? 'first' : `unexpected:${r.id}`);
    const listedUnderMoved = (await e.listUnwithdrawnFacts(['default'], moved, 'fact_fence')).map(r => Number(r.id) === first ? 'first' : `unexpected:${r.id}`);
    const restored = await e.transaction(tx => tx.restoreUnwithdrawnFact({ sourceId: 'default', slug: original, id: first, retiredAt: beforeRename[0]!.expired_at, preimage: beforeRename[0]!.preimage } as never));
    const row = (await e.listFactRowsByIds(['default'], [first]))[0] as unknown as { row_num: number | null; expired_at: unknown; source_markdown_slug: string | null };
    const out = { afterRename: { first: afterRename.first, second: afterRename.second }, listedUnderOriginal, listedUnderMoved, restored, restoredRow: { row_num: row.row_num, expired: row.expired_at !== null, slug: row.source_markdown_slug } };
    // Master's statement and its candidate listing never look at the page a fact now sits on: the fact moved with the rename, is still listed under the
    // fence's slug and is restored there, on every engine.
    expect(out).toEqual({ afterRename: { first: moved, second: moved }, listedUnderOriginal: ['first'], listedUnderMoved: [], restored: true, restoredRow: { row_num: 1, expired: false, slug: moved } });
    return out;
  }));
