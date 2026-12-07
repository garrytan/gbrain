/**
 * BrainEngine parity: the dated-fact relevance read of one entity (`readEntityDatedFacts`, search/fact-relevance.ts), which the
 * slot-history arm of the query facts block makes for a dated history question (search/slot-history.ts `readSlotHistory`).
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1) the read
 *    returns the same dated facts of one entity under its keys, newest first: the active rows plus the ended rows (superseded, or
 *    closed by a past valid_until) that are not withdrawn, not filed on a page that is gone and not a retired conversation slot
 *    row, each under the caller's pool read policy (source scope, world-only, private provenance), an active dim_status and a
 *    known valid_from; `allowedDimensions` keeps unslotted rows and a dimension or its scoped base; `targetWindows` puts the facts
 *    of a window ahead of the rest, one window at a time; `limit` bounds each branch.
 *  - Regression: the read ran through executeRaw, which the Rust engine refuses (engine_capability_missing, raw_sql), so a dated
 *    history question on a Rust brain stopped on that refusal; an engine that answered it differently would show another set or
 *    order of stints, or an ended fact the caller must not see.
 *  - Why existing coverage misses it: test/facts-temporal-history-gst4534.test.ts and test/dated-facts-wave-a.test.ts run on
 *    PGLite alone, and no parity case seeds an ended row, a ledger row or a window for this read.
 *  - Seam: none. Facts, pages and the withdrawal ledger are seeded through typed members. Fact ids differ between arms, so each
 *    row is named by its fact text.
 */
import { describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { readEntityDatedFacts, type FactCandidate } from '../../src/core/search/fact-relevance.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { createSource, parityArms, restrictFolder } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const OTHER = 'other';
const CONVERSATION = 'cli:extract-conversation-facts:chat';
const KEYS = ['alice-example', 'people/alice-example'];
const at = (s: string) => new Date(s + 'T00:00:00Z');
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const note = (title: string, frontmatter: Record<string, unknown> = {}, type: 'note' | 'person' = 'note') =>
  ({ type, title, compiled_truth: `${title} body`, timeline: '', frontmatter });

type Row = Record<string, unknown> & { fact: string };
let rowNum = 0;

/** Fence-style rows (they carry `source_markdown_slug`), named by fact text. */
async function fenced(engine: BrainEngine, rows: Row[], sourceId = SRC): Promise<Map<string, number>> {
  const res = await engine.insertFacts(rows.map(r => ({
    entity_slug: 'alice-example', kind: 'fact', visibility: 'world', source: 'fence', row_num: ++rowNum, source_markdown_slug: 'notes/open', ...r,
  })) as never, { source_id: sourceId });
  return new Map(rows.map((r, i) => [r.fact, Number(res.ids[i])]));
}

/** Pages the facts are filed on: one open, one private, one quarantine-free page for the entity itself. */
async function pages(engine: BrainEngine) {
  await engine.putPage('notes/open', note('Open'));
  await engine.putPage('notes/hidden', note('Hidden', { visibility: 'private' }));
  await engine.putPage('people/alice-example', note('Alice Example', {}, 'person'));
}

/** The entity's facts, of both branches: active rows, rows that ended, and the rows each branch must leave out. */
async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1], withdrawn = false) {
  await createSource(engine, backend, OTHER);
  await pages(engine);
  const slot = (fact: string, dimension: string, from: string, extra: Record<string, unknown> = {}) =>
    ({ fact, source: CONVERSATION, dimension, value: fact, valid_from: at(from), ...extra });
  const own = await fenced(engine, [
    // Active rows.
    slot('joined Acme', 'employer', '2021-02-01'),
    slot('promoted to analyst', 'role', '2022-03-01'),
    { fact: 'plain note about Alice', valid_from: at('2020-01-01') },
    slot('lead of the ops team', 'lead:ops', '2022-01-01'),
    slot('lives in Lisbon', 'location', '2023-09-01', { entity_slug: 'people/alice-example' }),
    slot('private manager', 'role', '2024-05-01', { visibility: 'private' }),
    slot('role on a hidden page', 'role', '2023-01-01', { source_markdown_slug: 'notes/hidden' }),
    slot('an unknown date', 'role', '2023-07-01', { valid_from: null }),
    slot('a forgotten role', 'role', '2023-08-01'),
    slot('role of another person', 'role', '2023-08-02', { entity_slug: 'bob-example' }),
    // Ended rows.
    { fact: 'ended by date', valid_from: at('2018-01-01'), valid_until: at('2020-12-31'), dimension: 'employer' },
    { fact: 'superseded old employer', valid_from: at('2019-01-01') },
    { fact: 'successor of the old employer', valid_from: at('2019-06-01') },
    slot('ended conversation row', 'employer', '2017-01-01', { valid_until: at('2018-12-31') }),
    slot('superseded conversation row', 'employer', '2016-01-01'),
    // The rows a ledger entry covers, and the entries, only when `withdrawn` (one case; the rest of the file needs no ledger write).
    ...(withdrawn ? [
      { fact: 'ended and withdrawn for all', valid_from: at('2015-01-01'), valid_until: at('2015-12-31') },
      { fact: 'ended and withdrawn for another subject on a name key', valid_from: at('2015-02-01'), valid_until: at('2015-12-31') },
      { fact: 'ended and withdrawn for another subject', valid_from: at('2015-03-01'), valid_until: at('2015-12-31'), entity_slug: 'people/alice-example' },
      { fact: 'ended and withdrawn for the entity', valid_from: at('2015-04-01'), valid_until: at('2015-12-31'), entity_slug: 'people/alice-example' },
    ] : []),
    { fact: 'ended on a page that is gone', valid_from: at('2014-01-01'), valid_until: at('2014-12-31'), source_markdown_slug: 'notes/missing' },
    { fact: 'ended private fact', valid_from: at('2014-02-01'), valid_until: at('2014-12-31'), visibility: 'private' },
    { fact: 'ended on a hidden page', valid_from: at('2014-03-01'), valid_until: at('2014-12-31'), source_markdown_slug: 'notes/hidden' },
    { fact: 'ended and forgotten', valid_from: at('2014-04-01'), valid_until: at('2014-12-31') },
  ]);
  const extracted = (fact: string, head: string, until: string) => ({
    fact, entity_slug: 'alice-example', visibility: 'world' as const, source: 'mcp:put_page', context: `${head} — extracted`,
    valid_from: at('2013-01-01'), valid_until: at(until),
  });
  const extractedRows = new Map<string, number>();
  for (const row of [extracted('ended, extracted from a live page', 'notes/open', '2013-12-31'), extracted('ended, extracted from a gone page', 'notes/missing', '2013-12-31')]) {
    extractedRows.set(row.fact, (await engine.insertFact(row as never, { source_id: SRC })).id);
  }
  const elsewhere = await fenced(engine, [
    slot('employer in the other source', 'employer', '2021-06-01'),
    { fact: 'ended in the other source', valid_from: at('2012-01-01'), valid_until: at('2012-12-31') },
  ], OTHER);
  await engine.expireFact(own.get('a forgotten role')!);
  await engine.expireFact(own.get('ended and forgotten')!);
  await engine.setFactSupersededBy(SRC, own.get('superseded old employer')!, own.get('successor of the old employer')!);
  await engine.expireFact(own.get('superseded conversation row')!);
  await engine.setFactSupersededBy(SRC, own.get('superseded conversation row')!, own.get('joined Acme')!);
  if (withdrawn) {
    const withdraw = (fact: string, subject: string) => engine.insertFactWithdrawal(SRC, 'world', fact, subject, null);
    await withdraw('ended and withdrawn for all', '*');
    await withdraw('ended and withdrawn for another subject on a name key', 'bob-example');
    await withdraw('ended and withdrawn for another subject', 'bob-example');
    await withdraw('ended and withdrawn for the entity', 'people/alice-example');
  }
  return new Map([...own, ...extractedRows, ...elsewhere]);
}

const scope = (extra: Record<string, unknown> = {}) => ({ sourceId: SRC, worldOnly: false, excludePrivate: false, ...extra }) as never;
const view = (r: FactCandidate) => ({
  fact: r.fact, entity: r.entity_slug, source: r.source_id, dimension: r.dimension ?? null, from: iso(r.valid_from), until: iso(r.valid_until),
  visibility: r.visibility, value: r.value ?? null, entityFlag: r.entity, ended: r.is_ended ?? null,
});
const facts = (rows: readonly Pick<FactCandidate, 'fact'>[]) => rows.map(r => r.fact);

// The executable Rust regression in facts_entity_dated.rs seeds the copied legacy hash. The typed engine parity fixture cannot seed that historical hash without raw SQL, so this stays skipped until the shared helper makes the typed path available.
test.skip('an ended fact withdrawn under its en_US circled-letter fingerprint stays out of the dated read (waits for the shared fingerprint helper on master)', () => {});

describe('engine parity: the dated-fact relevance read of one entity', () => {
  parityTest('the active and the ended branch: active rows, ended rows and the rows each branch leaves out', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const read = async (slugs: readonly string[] = KEYS, extra: Record<string, unknown> = {}) =>
      (await readEntityDatedFacts(engine, scope(extra), SRC, slugs)).map(view);
    const out = { both: await read(), keyOnly: await read(['alice-example']), pageKeyOnly: await read(['people/alice-example']), none: await read([]) };
    const names = out.both.map(r => r.fact);
    // Newest valid_from first. Active rows, then the ended rows that stay: superseded, or closed by a past valid_until.
    expect(names).toEqual([
      'private manager', 'lives in Lisbon', 'role on a hidden page', 'promoted to analyst', 'lead of the ops team', 'joined Acme', 'plain note about Alice',
      'successor of the old employer', 'superseded old employer', 'ended by date', 'ended conversation row',
      'ended on a hidden page', 'ended private fact', 'ended, extracted from a live page',
    ]);
    // The rows a branch leaves out never show, each by its own rule: forgotten, another entity, no event date, a retired conversation
    // slot row, a page that is gone (filed on it, or extracted from it), and another source.
    for (const left of ['a forgotten role', 'role of another person', 'an unknown date', 'superseded conversation row', 'ended and forgotten',
      'ended on a page that is gone', 'ended, extracted from a gone page', 'employer in the other source', 'ended in the other source']) expect(names).not.toContain(left);
    expect(out.keyOnly.map(r => r.fact)).not.toContain('lives in Lisbon');
    expect(out.pageKeyOnly.map(r => r.fact)).toEqual(['lives in Lisbon']);
    expect(out.none).toEqual([]);
    return out;
  });

  parityTest('the pool read policy: world-only, private provenance and a second source', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const read = async (extra: Record<string, unknown> = {}, sourceId = SRC) =>
      facts(await readEntityDatedFacts(engine, scope(extra), sourceId, KEYS));
    const out = {
      plain: await read(),
      worldOnly: await read({ worldOnly: true }),
      excludePrivate: await read({ excludePrivate: true }),
      both: await read({ worldOnly: true, excludePrivate: true }),
      otherSource: await read({ sourceId: OTHER }, OTHER),
      otherSourceNotInScope: await read({}, OTHER),
      twoSources: await read({ sourceIds: [SRC, OTHER] }),
      twoSourcesOther: await read({ sourceIds: [SRC, OTHER] }, OTHER),
      trustFloor: await read({ minTrust: 'operator_curated' }),
    };
    const without = (...gone: string[]) => out.plain.filter(f => !gone.includes(f));
    expect(out.worldOnly).toEqual(without('private manager', 'ended private fact'));
    expect(out.excludePrivate).toEqual(without('role on a hidden page', 'ended on a hidden page'));
    expect(out.both).toEqual(without('private manager', 'ended private fact', 'role on a hidden page', 'ended on a hidden page'));
    expect(out.otherSource).toEqual(['employer in the other source']);
    expect(out.otherSourceNotInScope).toEqual([]);
    // The read names one source: a pool over two sources still reads the named one's rows only.
    expect(out.twoSources).toEqual(out.plain);
    expect(out.twoSourcesOther).toEqual(['employer in the other source']);
    return out;
  });

  parityTest('the typed read applies member lineage for an ordinary member, a labelled-only member and a pending folder prefix', {
    methods: ['putPage', 'insertFacts', 'listEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    await engine.putPage('notes/member-lineage', note('Member lineage', { readable_by: ['member:alice-example'] }));
    await engine.putPage('notes/pending-lineage', note('Pending lineage'));
    await fenced(engine, [
      { fact: 'ordinary member lineage dated fact', valid_from: at('2024-07-01'), source_markdown_slug: 'notes/member-lineage' },
      { fact: 'pending prefix dated fact', valid_from: at('2024-07-02'), source_markdown_slug: 'notes/pending-lineage' },
    ]);
    await restrictFolder(engine, backend, SRC, 'notes/pending-lineage', 'pending');
    const read = (access: Record<string, unknown>) => withCallerAccess(access as never, async () => {
      const q = { scope: scope({ excludePrivate: true }), sourceId: SRC, slugs: KEYS, limit: 100 };
      const direct = await engine.listEntityDatedFacts(q);
      const throughCaller = await readEntityDatedFacts(engine, scope({ excludePrivate: true }), SRC, KEYS);
      return { direct: facts([...direct.active, ...direct.ended]), throughCaller: facts(throughCaller) };
    });
    const out = {
      ordinary: await read({ identity: ['member:alice-example'], hidePrivate: true, lineage: true }),
      labelledOnly: await read({ identity: ['member:alice-example'], hidePrivate: true, labelledOnly: true, lineage: true }),
      pending: await read({ identity: ['member:alice-example'], hidePrivate: true, lineage: true,
        folderCoverage: [{ source_id: SRC, prefix: 'notes/pending-lineage' }] }),
    };
    // Both member forms read the fact derived from the page that names them; the captured pending prefix hides its page's fact.
    for (const form of [out.ordinary, out.labelledOnly]) {
      expect(form.direct).toContain('ordinary member lineage dated fact');
      expect(form.throughCaller).toContain('ordinary member lineage dated fact');
    }
    expect(out.pending.direct).not.toContain('pending prefix dated fact');
    expect(out.pending.throughCaller).not.toContain('pending prefix dated fact');
    return out;
  });

  parityTest('allowedDimensions, targetWindows and limit: the dimension filter, the window tiers and the per-branch cut', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const read = async (opts: Parameters<typeof readEntityDatedFacts>[4]) =>
      facts(await readEntityDatedFacts(engine, scope(), SRC, KEYS, opts));
    const out = {
      employer: await read({ allowedDimensions: ['employer'] }),
      scopedBase: await read({ allowedDimensions: ['lead'] }),
      twoDimensions: await read({ allowedDimensions: ['role', 'location'] }),
      noDimension: await read({ allowedDimensions: [] }),
      limited: await read({ limit: 3 }),
      limitZero: await read({ limit: 0 }),
      oneWindow: await read({ targetWindows: [{ start: '2021-01-01', end: '2021-12-31' }] }),
      twoWindows: await read({ targetWindows: [{ start: '2023-01-01', end: '2023-12-31' }, { start: '2015-01-01', end: '2015-12-31' }] }),
      windowAndDimension: await read({ allowedDimensions: ['employer', 'role'], targetWindows: [{ start: '2022-01-01', end: '2022-12-31' }] }),
      limitedTwo: await read({ limit: 2 }),
      windowLimited: await read({ limit: 2, targetWindows: [{ start: '2019-01-01', end: '2019-12-31' }] }),
      twoWindowsLimited: await read({ limit: 3, targetWindows: [{ start: '2021-01-01', end: '2021-12-31' }, { start: '2023-01-01', end: '2023-12-31' }] }),
      noWindow: await read({ targetWindows: [] }),
    };
    const all = await read({});
    expect(out.employer).toEqual(all.filter(f => !['promoted to analyst', 'lives in Lisbon', 'private manager', 'role on a hidden page', 'lead of the ops team'].includes(f)));
    expect(out.scopedBase).toContain('lead of the ops team');
    expect(out.scopedBase).not.toContain('joined Acme');
    expect(out.twoDimensions).toContain('lives in Lisbon');
    expect(out.twoDimensions).not.toContain('joined Acme');
    expect(out.noDimension).toEqual(all);
    expect(out.noWindow).toEqual(all);
    expect(out.limitZero).toEqual([]);
    // Each branch is cut at its limit: three active rows and three ended rows, fewer once a row is in both.
    expect(out.limited.length).toBeGreaterThan(3);
    expect(out.limited.length).toBeLessThanOrEqual(6);
    // A window brings its facts into the cut ahead of the newest ones: the 2019 stints, not the two newest rows alone.
    expect(out.windowLimited).toContain('superseded old employer');
    expect(out.windowLimited).not.toEqual(out.limitedTwo);
    expect(out.twoWindowsLimited).toContain('joined Acme');
    return out;
  });

  // Its own case: the withdrawal ledger write is the one seed member a Rust brain may still refuse, so the other cases do not need it.
  parityTest('the withdrawal ledger: a withdrawn ended claim never shows, one for another subject does', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'insertFactWithdrawal', 'listEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend, true);
    const read = async (slugs: readonly string[]) => (await readEntityDatedFacts(engine, scope(), SRC, slugs)).map(view);
    const out = { both: await read(KEYS), pageKeyOnly: await read(['people/alice-example']) };
    const names = out.both.map(r => r.fact);
    // A name key with no page is reached by a withdrawal of any subject; a key with a page only by its own subject or `*`.
    for (const left of ['ended and withdrawn for all', 'ended and withdrawn for another subject on a name key', 'ended and withdrawn for the entity']) expect(names).not.toContain(left);
    expect(names).toContain('ended and withdrawn for another subject');
    expect(out.pageKeyOnly.map(r => r.fact)).toEqual(['lives in Lisbon', 'ended and withdrawn for another subject']);
    return out;
  });
});
