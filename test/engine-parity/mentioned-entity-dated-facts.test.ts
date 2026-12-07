/**
 * BrainEngine parity: the dated facts stored under OTHER entities that mention a named entity (`readMentionedEntityDatedFacts`,
 * search/fact-relevance.ts, GST-5166), which the slot-history arm reads for a cross-entity question (search/slot-history.ts
 * `loadCrossEntity`: "who led Project Alpha").
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 *  - Contract: on every engine arm (PGLite always; Postgres with DATABASE_URL; the Rust arm with GBRAIN_TEST_RUST_ARM=1) the read
 *    returns the same facts: those of the named source whose entity is none of the excluded keys (or no entity) and whose text
 *    holds a phrase (a loose ILIKE over the phrase's words in order; the active branch also needs the full-text match), newest
 *    first, active rows plus ended rows (superseded, or closed by a past valid_until) that are not withdrawn, not filed on a
 *    page that is gone and not a retired conversation slot row, each under the pool read policy and with a known valid_from; at
 *    most four phrases of two characters or more; `targetWindows` puts the facts of a window ahead of the rest; `limit` bounds
 *    each branch. Each row carries its slot `value` and the branch it came from (`is_ended`).
 *  - Regression: the read ran through executeRaw, which the Rust engine refuses (engine_capability_missing, raw_sql), so a
 *    cross-entity history question on a Rust brain stopped on that refusal; an engine that matched a phrase differently (a `%`
 *    left unescaped, a stopword phrase, the full-text gate on the wrong branch) would show another set of stints.
 *  - Why existing coverage misses it: test/facts-bg1c-sota-gst5166.test.ts runs on PGLite alone, and no parity case seeds a
 *    mention row, an ended row or a window for this read.
 *  - Seam: none. Facts, pages and the withdrawal ledger are seeded through typed members. Fact ids differ between arms, so each
 *    row is named by its fact text.
 */
import { describe, expect } from 'bun:test';
import type { BrainEngine } from '../../src/core/engine.ts';
import { readMentionedEntityDatedFacts, type FactCandidate } from '../../src/core/search/fact-relevance.ts';
import { withCallerAccess } from '../../src/core/search/private-visibility.ts';
import { createSource, parityArms, restrictFolder } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';

const { parityTest } = parityArms(testBackends());

const SRC = 'default';
const OTHER = 'other';
const CONVERSATION = 'cli:extract-conversation-facts:chat';
const KEYS = ['project-alpha', 'projects/project-alpha'];
const PHRASES = ['Project Alpha'];
const at = (s: string) => new Date(s + 'T00:00:00Z');
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const note = (title: string, frontmatter: Record<string, unknown> = {}) =>
  ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '', frontmatter });

type Row = Record<string, unknown> & { fact: string };
let rowNum = 0;

/** Fence-style rows (they carry `source_markdown_slug`), named by fact text; the entity defaults to a person, not the named one. */
async function fenced(engine: BrainEngine, rows: Row[], sourceId = SRC): Promise<Map<string, number>> {
  const res = await engine.insertFacts(rows.map(r => ({
    entity_slug: 'alice-example', kind: 'fact', visibility: 'world', source: 'fence', row_num: ++rowNum, source_markdown_slug: 'notes/open', ...r,
  })) as never, { source_id: sourceId });
  return new Map(rows.map((r, i) => [r.fact, Number(res.ids[i])]));
}

/** Mention facts of both branches, and the rows each branch must leave out. */
async function seed(engine: BrainEngine, backend: Parameters<typeof createSource>[1], withdrawn = false) {
  await createSource(engine, backend, OTHER);
  await engine.putPage('notes/open', note('Open'));
  await engine.putPage('notes/hidden', note('Hidden', { visibility: 'private' }));
  await engine.putPage('projects/project-alpha', note('Project Alpha'));
  const slot = (fact: string, dimension: string, from: string, extra: Record<string, unknown> = {}) =>
    ({ fact, source: CONVERSATION, dimension, value: fact, valid_from: at(from), ...extra });
  const own = await fenced(engine, [
    // Active rows that mention the entity.
    slot('Alice Example became the lead on Project Alpha', 'lead:alpha', '2022-01-01'),
    { fact: 'the project alpha launch slipped', entity_slug: 'bob-example', valid_from: at('2022-06-01') },
    { fact: 'Project-Alpha budget approved', entity_slug: null, valid_from: at('2022-09-01') },
    { fact: 'Project Beta then Alpha shipped', entity_slug: 'bob-example', valid_from: at('2021-03-01') },
    { fact: 'Projects of Alphabet grew', entity_slug: 'bob-example', valid_from: at('2021-04-01') },
    { fact: 'Alpha project reordered', entity_slug: 'bob-example', valid_from: at('2021-05-01') },
    { fact: 'unrelated note about Bob', entity_slug: 'bob-example', valid_from: at('2021-06-01') },
    { fact: 'Project Alpha own fact', entity_slug: 'project-alpha', valid_from: at('2023-01-01') },
    { fact: 'Project Alpha own fact under its page key', entity_slug: 'projects/project-alpha', valid_from: at('2023-02-01') },
    { fact: 'private note on Project Alpha', visibility: 'private', valid_from: at('2024-05-01') },
    { fact: 'hidden page note on Project Alpha', source_markdown_slug: 'notes/hidden', valid_from: at('2023-03-01') },
    { fact: 'undated Project Alpha mention', valid_from: null },
    { fact: 'forgotten Project Alpha mention', valid_from: at('2023-04-01') },
    { fact: 'Acme moved 50% of the budget', entity_slug: 'bob-example', valid_from: at('2020-02-01') },
    { fact: 'Acme moved 50 of the budget', entity_slug: 'bob-example', valid_from: at('2020-03-01') },
    // Ended rows.
    { fact: 'ended by date: Project Alpha', entity_slug: 'bob-example', valid_from: at('2018-01-01'), valid_until: at('2020-12-31') },
    { fact: 'superseded mention of Project Alpha', valid_from: at('2019-01-01') },
    { fact: 'successor mention of Project Alpha', valid_from: at('2019-06-01') },
    { fact: 'ended Projects of Alphabet', entity_slug: 'bob-example', valid_from: at('2019-02-01'), valid_until: at('2019-12-31') },
    slot('ended conversation mention of Project Alpha', 'lead:alpha', '2017-01-01', { valid_until: at('2018-12-31') }),
    slot('superseded conversation mention of Project Alpha', 'lead:alpha', '2016-01-01'),
    // The rows a ledger entry covers, only when `withdrawn` (one case; the rest of the file needs no ledger write).
    ...(withdrawn ? [
      { fact: 'ended and withdrawn for all: Project Alpha', valid_from: at('2015-01-01'), valid_until: at('2015-12-31') },
      { fact: 'ended and withdrawn for bob: Project Alpha', entity_slug: 'bob-example', valid_from: at('2015-02-01'), valid_until: at('2015-12-31') },
    ] : []),
    { fact: 'ended Project Alpha on a page that is gone', valid_from: at('2014-01-01'), valid_until: at('2014-12-31'), source_markdown_slug: 'notes/missing' },
    { fact: 'ended private Project Alpha fact', valid_from: at('2014-02-01'), valid_until: at('2014-12-31'), visibility: 'private' },
    { fact: 'ended Project Alpha on a hidden page', valid_from: at('2014-03-01'), valid_until: at('2014-12-31'), source_markdown_slug: 'notes/hidden' },
    { fact: 'ended and forgotten Project Alpha mention', valid_from: at('2014-04-01'), valid_until: at('2014-12-31') },
  ]);
  const extracted = (fact: string, head: string) => ({
    fact, entity_slug: 'alice-example', visibility: 'world' as const, source: 'mcp:put_page', context: `${head} — extracted`,
    valid_from: at('2013-01-01'), valid_until: at('2013-12-31'),
  });
  const extractedRows = new Map<string, number>();
  for (const row of [extracted('ended Project Alpha, extracted from a live page', 'notes/open'), extracted('ended Project Alpha, extracted from a gone page', 'notes/missing')]) {
    extractedRows.set(row.fact, (await engine.insertFact(row as never, { source_id: SRC })).id);
  }
  const elsewhere = await fenced(engine, [
    { fact: 'Project Alpha lead in the other source', valid_from: at('2021-06-01') },
    { fact: 'ended Project Alpha in the other source', valid_from: at('2012-01-01'), valid_until: at('2012-12-31') },
  ], OTHER);
  await engine.expireFact(own.get('forgotten Project Alpha mention')!);
  await engine.expireFact(own.get('ended and forgotten Project Alpha mention')!);
  await engine.setFactSupersededBy(SRC, own.get('superseded mention of Project Alpha')!, own.get('successor mention of Project Alpha')!);
  await engine.expireFact(own.get('superseded conversation mention of Project Alpha')!);
  await engine.setFactSupersededBy(SRC, own.get('superseded conversation mention of Project Alpha')!, own.get('Alice Example became the lead on Project Alpha')!);
  if (withdrawn) {
    await engine.insertFactWithdrawal(SRC, 'world', 'ended and withdrawn for all: Project Alpha', '*', null);
    await engine.insertFactWithdrawal(SRC, 'world', 'ended and withdrawn for bob: Project Alpha', 'bob-example', null);
  }
  return new Map([...own, ...extractedRows, ...elsewhere]);
}

const scope = (extra: Record<string, unknown> = {}) => ({ sourceId: SRC, worldOnly: false, excludePrivate: false, ...extra }) as never;
const view = (r: FactCandidate) => ({
  fact: r.fact, entity: r.entity_slug, source: r.source_id, dimension: r.dimension ?? null, value: r.value ?? null, from: iso(r.valid_from),
  until: iso(r.valid_until), visibility: r.visibility, entityFlag: r.entity, ended: r.is_ended ?? null,
});
const facts = (rows: readonly Pick<FactCandidate, 'fact'>[]) => rows.map(r => r.fact);
type Opts = NonNullable<Parameters<typeof readMentionedEntityDatedFacts>[5]>;

describe('engine parity: the dated facts of other entities that mention a named one', () => {
  parityTest('the active and the ended branch: mention rows, ended rows and the rows each branch leaves out', { methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listMentionedEntityDatedFacts'] }, async (engine, backend) => {
    await seed(engine, backend);
    const read = async (exclude: readonly string[] = KEYS, phrases: readonly string[] = PHRASES, sourceId = SRC) =>
      (await readMentionedEntityDatedFacts(engine, scope(), sourceId, exclude, phrases)).map(view);
    const out = { both: await read(), noExclusion: await read([]), noPhrase: await read(KEYS, []), blankPhrase: await read(KEYS, ['', ' ', 'x']) };
    const names = out.both.map(r => r.fact);
    // The other entities' rows that mention it, newest valid_from first: active rows, then the ended ones that stay.
    expect(names).toEqual([
      'private note on Project Alpha', 'hidden page note on Project Alpha', 'Project-Alpha budget approved', 'the project alpha launch slipped',
      'Alice Example became the lead on Project Alpha', 'Project Beta then Alpha shipped', 'successor mention of Project Alpha', 'ended Projects of Alphabet',
      'superseded mention of Project Alpha', 'ended by date: Project Alpha', 'ended conversation mention of Project Alpha',
      'ended Project Alpha on a hidden page', 'ended private Project Alpha fact', 'ended Project Alpha, extracted from a live page',
    ]);
    // Each rule shows in one row: the full-text gate holds back an active row but not an ended one, the excluded keys, a word order,
    // no event date, a retired conversation slot row, a page that is gone, forgotten rows, and another source.
    expect(names).toContain('ended Projects of Alphabet');
    for (const left of ['Projects of Alphabet grew', 'Alpha project reordered', 'unrelated note about Bob', 'Project Alpha own fact', 'Project Alpha own fact under its page key',
      'undated Project Alpha mention', 'forgotten Project Alpha mention', 'superseded conversation mention of Project Alpha',
      'ended Project Alpha on a page that is gone', 'ended Project Alpha, extracted from a gone page', 'ended and forgotten Project Alpha mention',
      'Project Alpha lead in the other source', 'ended Project Alpha in the other source']) expect(names).not.toContain(left);
    expect(out.both.find(r => r.fact === 'Alice Example became the lead on Project Alpha')).toMatchObject({ entity: 'alice-example', dimension: 'lead:alpha', value: 'Alice Example became the lead on Project Alpha', ended: false, entityFlag: true });
    expect(out.both.find(r => r.fact === 'Project-Alpha budget approved')).toMatchObject({ entity: null, ended: false });
    expect(out.both.find(r => r.fact === 'superseded mention of Project Alpha')).toMatchObject({ ended: true });
    // No excluded key: the entity's own facts mention it too. No usable phrase: nothing is read.
    expect(out.noExclusion.map(r => r.fact)).toEqual(expect.arrayContaining(['Project Alpha own fact', 'Project Alpha own fact under its page key']));
    expect(out.noPhrase).toEqual([]);
    expect(out.blankPhrase).toEqual([]);
    return out;
  });

  parityTest('the pool read policy: world-only, private provenance and a second source', { methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listMentionedEntityDatedFacts'] }, async (engine, backend) => {
    await seed(engine, backend);
    const read = async (extra: Record<string, unknown> = {}, sourceId = SRC) =>
      facts(await readMentionedEntityDatedFacts(engine, scope(extra), sourceId, KEYS, PHRASES));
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
    expect(out.plain).toContain('ended private Project Alpha fact');
    expect(out.worldOnly).toEqual(without('private note on Project Alpha', 'ended private Project Alpha fact'));
    expect(out.excludePrivate).toEqual(without('hidden page note on Project Alpha', 'ended Project Alpha on a hidden page'));
    expect(out.both).toEqual(without('private note on Project Alpha', 'ended private Project Alpha fact', 'hidden page note on Project Alpha', 'ended Project Alpha on a hidden page'));
    // The other source has no page 'notes/open', so its ended row (filed on that page) is not shown.
    expect(out.otherSource).toEqual(['Project Alpha lead in the other source']);
    expect(out.otherSourceNotInScope).toEqual([]);
    // The read names one source: a pool over two sources still reads the named one's rows only.
    expect(out.twoSources).toEqual(out.plain);
    expect(out.twoSourcesOther).toEqual(out.otherSource);
    return out;
  });

  parityTest('how a phrase matches: words in order, a % in the phrase, a stopword, a trimmed or repeated phrase and the first four', { methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listMentionedEntityDatedFacts'] }, async (engine, backend) => {
    await seed(engine, backend);
    const read = async (phrases: readonly string[]) => facts(await readMentionedEntityDatedFacts(engine, scope(), SRC, KEYS, phrases));
    const out = {
      percent: await read(['Acme 50%']),
      stopword: await read(['the']),
      trimmed: await read(['  Project Alpha  ']),
      repeated: await read(['Project Alpha', 'Project Alpha', ' Project Alpha']),
      snake: await read(['project_alpha']),
      reversed: await read(['Alpha Project']),
      two: await read(['Project Beta', 'Acme 50%']),
      firstFour: await read(['zzz one', 'zzz two', 'zzz three', 'zzz four', 'Project Alpha']),
    };
    // A % in a phrase is a literal one: the row with "50 of" is not a match, the row with "50%" is.
    expect(out.percent).toEqual(['Acme moved 50% of the budget']);
    expect(out.stopword.length).toBeGreaterThan(0);
    expect(out.trimmed).toEqual(out.repeated);
    expect(out.snake).toEqual(out.trimmed);
    expect(out.reversed).toEqual(['Alpha project reordered']);
    expect(out.firstFour).toEqual([]);
    return out;
  });

  parityTest('the typed mention read applies member lineage for an ordinary member, a labelled-only member and a pending folder prefix', {
    methods: ['putPage', 'insertFacts', 'listMentionedEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    await engine.putPage('notes/member-lineage', note('Member lineage', { readable_by: ['member:alice-example'] }));
    await engine.putPage('notes/pending-lineage', note('Pending lineage'));
    await fenced(engine, [
      { fact: 'ordinary member lineage mentions Project Alpha', valid_from: at('2024-07-01'), source_markdown_slug: 'notes/member-lineage' },
      { fact: 'pending prefix mentions Project Alpha', valid_from: at('2024-07-02'), source_markdown_slug: 'notes/pending-lineage' },
    ]);
    await restrictFolder(engine, backend, SRC, 'notes/pending-lineage', 'pending');
    const read = (access: Record<string, unknown>) => withCallerAccess(access as never, async () => {
      const q = { scope: scope({ excludePrivate: true }), sourceId: SRC, excludeSlugs: KEYS, phrases: PHRASES, limit: 100 };
      const direct = await engine.listMentionedEntityDatedFacts(q);
      const throughCaller = await readMentionedEntityDatedFacts(engine, scope({ excludePrivate: true }), SRC, KEYS, PHRASES);
      return { direct: facts([...direct.active, ...direct.ended]), throughCaller: facts(throughCaller) };
    });
    const out = {
      ordinary: await read({ identity: ['member:alice-example'], hidePrivate: true, lineage: true }),
      labelledOnly: await read({ identity: ['member:alice-example'], hidePrivate: true, labelledOnly: true, lineage: true }),
      pending: await read({ identity: ['member:alice-example'], hidePrivate: true, lineage: true,
        folderCoverage: [{ source_id: SRC, prefix: 'notes/pending-lineage' }] }),
    };
    // Both member forms read the mention derived from the page that names them; the captured pending prefix hides its page's mention.
    for (const form of [out.ordinary, out.labelledOnly]) {
      expect(form.direct).toContain('ordinary member lineage mentions Project Alpha');
      expect(form.throughCaller).toContain('ordinary member lineage mentions Project Alpha');
    }
    expect(out.pending.direct).not.toContain('pending prefix mentions Project Alpha');
    expect(out.pending.throughCaller).not.toContain('pending prefix mentions Project Alpha');
    return out;
  });

  parityTest('targetWindows and limit: the window tiers and the per-branch cut', { methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listMentionedEntityDatedFacts'] }, async (engine, backend) => {
    await seed(engine, backend);
    const read = async (opts: Opts) => facts(await readMentionedEntityDatedFacts(engine, scope(), SRC, KEYS, PHRASES, opts));
    const out = {
      all: await read({}),
      limited: await read({ limit: 2 }),
      limitZero: await read({ limit: 0 }),
      oneWindow: await read({ targetWindows: [{ start: '2021-01-01', end: '2021-12-31' }] }),
      twoWindows: await read({ targetWindows: [{ start: '2022-01-01', end: '2022-12-31' }, { start: '2015-01-01', end: '2015-12-31' }] }),
      windowLimited: await read({ limit: 2, targetWindows: [{ start: '2019-01-01', end: '2019-12-31' }] }),
      twoWindowsLimited: await read({ limit: 3, targetWindows: [{ start: '2021-01-01', end: '2021-12-31' }, { start: '2022-01-01', end: '2022-12-31' }] }),
      noWindow: await read({ targetWindows: [] }),
    };
    expect(out.noWindow).toEqual(out.all);
    expect(out.limitZero).toEqual([]);
    // Each branch is cut at its limit: two active rows and two ended rows.
    expect(out.limited.length).toBeLessThanOrEqual(4);
    expect(out.limited.length).toBeGreaterThan(2);
    // A window brings its facts into the cut ahead of the newest ones: the 2019 stints, not the two newest rows alone.
    expect(out.windowLimited).toContain('superseded mention of Project Alpha');
    expect(out.windowLimited).not.toEqual(out.limited);
    expect(out.twoWindowsLimited).toContain('Project Beta then Alpha shipped');
    return out;
  });

  // The member itself, not the caller's reader: the reader trims phrases and caps them at four, the member takes what it is given.
  const direct = async (engine: BrainEngine, phrases: readonly string[]) => {
    const found = await engine.listMentionedEntityDatedFacts({ scope: scope(), sourceId: SRC, excludeSlugs: KEYS, phrases, limit: 100 });
    return { active: found.active.map(r => r.fact), ended: found.ended.map(r => r.fact) };
  };

  parityTest('the member reads a phrase with a backslash, an underscore, a hyphen, a percent sign or non-ASCII text as its words in order', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listMentionedEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    await fenced(engine, [
      { fact: 'Copied C:\\temp\\notes to the share', entity_slug: 'bob-example', valid_from: at('2020-04-01') },
      { fact: 'Copied C temp notes to the share', entity_slug: 'bob-example', valid_from: at('2020-04-02') },
      { fact: 'the snake_case rename landed', entity_slug: 'bob-example', valid_from: at('2020-05-01') },
      { fact: 'a snake sat in the case', entity_slug: 'bob-example', valid_from: at('2020-05-02') },
      { fact: 'well-known ledger entry', entity_slug: 'bob-example', valid_from: at('2020-06-01') },
      { fact: 'a well known ledger entry', entity_slug: 'bob-example', valid_from: at('2020-06-02') },
      { fact: 'Release is 100% done', entity_slug: 'bob-example', valid_from: at('2020-07-01') },
      { fact: 'Release is 100 done', entity_slug: 'bob-example', valid_from: at('2020-07-02') },
      { fact: 'Zoë Müller joined the board', entity_slug: 'bob-example', valid_from: at('2020-08-01') },
      { fact: 'ZOË MÜLLER left the board', entity_slug: 'bob-example', valid_from: at('2020-08-02') },
      { fact: 'ended: Copied C:\\temp\\notes', entity_slug: 'bob-example', valid_from: at('2010-04-01'), valid_until: at('2010-12-31') },
      { fact: 'ended: Zoë Müller on the board', entity_slug: 'bob-example', valid_from: at('2010-08-01'), valid_until: at('2010-12-31') },
    ]);
    const out = {
      backslash: await direct(engine, ['C:\\temp']),
      underscore: await direct(engine, ['snake_case']),
      hyphen: await direct(engine, ['well-known']),
      percent: await direct(engine, ['100%']),
      nonAscii: await direct(engine, ['Zoë Müller']),
      nonAsciiUpper: await direct(engine, ['ZOË MÜLLER']),
    };
    // A backslash and a percent sign are literal; an underscore and a hyphen are word breaks, so the phrase is its words in order.
    expect(out.backslash.active).toEqual(['Copied C:\\temp\\notes to the share']);
    expect(out.backslash.ended).toEqual(['ended: Copied C:\\temp\\notes']);
    expect(out.underscore.active).toContain('the snake_case rename landed');
    expect(out.hyphen.active).toContain('well-known ledger entry');
    // The active branch also needs the phrase's full-text match, and the stemmer keeps `well-known` whole: only the ended branch reads it as two words.
    expect(out.hyphen.active).not.toContain('a well known ledger entry');
    expect(out.percent.active).toEqual(['Release is 100% done']);
    expect(out.nonAscii.active).toContain('Zoë Müller joined the board');
    return out;
  });

  parityTest('the member answers a phrase of separators only with nothing, and a real phrase beside it is unchanged', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listMentionedEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    const none = { active: [], ended: [] };
    const out = {
      hyphens: await direct(engine, ['--']),
      underscores: await direct(engine, ['__']),
      mixed: await direct(engine, ['- _']),
      withAWord: await direct(engine, ['--', 'Project Alpha']),
      word: await direct(engine, ['Project Alpha']),
    };
    // A phrase with no word used to become `%%`, which every dated fact matches; none of these may match anything.
    expect(out.hyphens).toEqual(none);
    expect(out.underscores).toEqual(none);
    expect(out.mixed).toEqual(none);
    // A word-less phrase beside a real one changes nothing.
    expect(out.withAWord).toEqual(out.word);
    expect(out.word.active.length).toBeGreaterThan(0);
    return out;
  });

  parityTest('the member answers no phrase at all with nothing', {
    methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'listMentionedEntityDatedFacts'],
  }, async (engine, backend) => {
    await seed(engine, backend);
    // `phrases: []` used to build `AND ()`, a syntax error on the SQL engines, while the Rust engine answered nothing.
    const empty = await direct(engine, []);
    expect(empty).toEqual({ active: [], ended: [] });
    return empty;
  });

  // Its own case: the withdrawal ledger write is the one seed member a Rust brain may still refuse, so the other cases do not need it.
  parityTest('the withdrawal ledger: a withdrawn ended claim never shows', { methods: ['putPage', 'insertFacts', 'insertFact', 'expireFact', 'setFactSupersededBy', 'insertFactWithdrawal', 'listMentionedEntityDatedFacts'] }, async (engine, backend) => {
    await seed(engine, backend, true);
    const names = facts(await readMentionedEntityDatedFacts(engine, scope(), SRC, KEYS, PHRASES));
    // One entry for every subject (`*`) and one for bob's own row; both rows are ended, and neither comes back.
    for (const left of ['ended and withdrawn for all: Project Alpha', 'ended and withdrawn for bob: Project Alpha']) expect(names).not.toContain(left);
    expect(names).toContain('superseded mention of Project Alpha');
    return names;
  });
});
