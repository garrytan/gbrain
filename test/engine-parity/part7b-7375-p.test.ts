/**
 * Part 7b parity, group p (7.3 purge reads): the eleven members answer the same on every engine arm. Each case owns a positive
 * effect and a control, reached through the public BrainEngine surface; seeds no typed member writes (a page-purge record) go
 * through the fixture seams the other parity files use. A typed refusal on any arm is a failure (`strict`, setup included).
 * Fact and version ids differ between arms, so a case reports them as labels.
 */
import { afterAll, expect } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { parityArms, createSource, archiveSource, setPageOrigin, sorted, basisEmbedding, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import { chunk } from './chunk-fixtures.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';

const { parityTest, selected } = parityArms(testBackends());
const reached = new Set<string>();
const MEMBERS = ['listWithdrawalSlugs', 'countPurgedPageFacts', 'listPurgedPageFactCandidates', 'listVersionsByChangeReason', 'readPurgeReplaySchema',
  'listActivePositionedFactIds', 'listExpiredArchivedSources', 'listUnverifiedArchivedSourceIds', 'listSourceOAuthClients', 'readSourceDeleteImpact',
  'listFileTombstones'] as const;
const onlyMember = process.env.PART7B_P_ONLY_MEMBER as typeof MEMBERS[number] | undefined;

async function strict<T>(backend: ParityBackend, member: string, body: () => Promise<T>): Promise<T> {
  try { const result = await body(); reached.add(`${backend}:${member}`); return result; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw new Error(`${member}: typed refusal is a parity failure (${(error as Error).message})`);
    throw error;
  }
}
/** Every selected arm must have run every member through `strict`. */
afterAll(() => { const expected = onlyMember ? [onlyMember] : MEMBERS; for (const backend of selected()) for (const member of expected) expect(reached.has(`${backend}:${member}`), `${backend}:${member} not reached`).toBe(true); });

const note = (title: string) => ({ type: 'note' as const, title, compiled_truth: `${title} body`, timeline: '' });
/** `gbrain_fact_fingerprint` of the two claims below (the SQL engines compute it; the Rust arm is handed the same text). */
const HASH_LEDGER = '822e339f6adeb70eb3a2d1182f723a3f80a7f8423afa805da202e22dda70378b';
const CLAIM = 'Marmot burrow ledger';
const slugOf = (rows: ReadonlyArray<{ slug: string }>) => sorted(rows.map(r => r.slug));

async function fact(e: BrainEngine, text: string, extra: { entity_slug?: string | null; visibility?: 'private' | 'world'; source?: string; context?: string | null } = {}, sourceId = 'default'): Promise<number> {
  return (await e.insertFact({ fact: text, visibility: 'private', source: 'chat', ...extra }, { source_id: sourceId })).id;
}

parityTest('listWithdrawalSlugs lists the fence page, else the entity, of the live facts of the claim, by source, visibility and subject', {
  methods: ['putPage', 'insertFact', 'insertFacts', 'expireFactsByIds', 'listWithdrawalSlugs'],
}, async (e, backend) => strict(backend, 'listWithdrawalSlugs', async () => {
  await createSource(e, backend, 'work');
  await e.putPage('people/ada', note('Ada'));
  await e.putPage('people/grace', note('Grace'));
  await e.putPage('notes/fence', note('Fence'));
  await fact(e, CLAIM, { entity_slug: 'people/ada' });
  await fact(e, CLAIM, { entity_slug: 'people/grace' });
  const gone = await fact(e, CLAIM, { entity_slug: 'people/gone' });
  await e.expireFactsByIds('default', [gone]);
  await fact(e, CLAIM, { entity_slug: 'people/world', visibility: 'world' });
  await fact(e, 'Another claim entirely', { entity_slug: 'people/other' });
  await fact(e, CLAIM, { entity_slug: 'people/ada' }, 'work');
  await e.insertFacts([{ fact: CLAIM, visibility: 'private', source: 'chat', entity_slug: 'people/ada', row_num: 1, source_markdown_slug: 'notes/fence' }], { source_id: 'default' });
  const star = await e.listWithdrawalSlugs('default', 'private', HASH_LEDGER, '*');
  const ada = await e.listWithdrawalSlugs('default', 'private', HASH_LEDGER, 'people/ada');
  const world = await e.listWithdrawalSlugs('default', 'world', HASH_LEDGER, '*');
  const work = await e.listWithdrawalSlugs('work', 'private', HASH_LEDGER, '*');
  const none = await e.listWithdrawalSlugs('default', 'private', 'f'.repeat(64), '*');
  const absent = await e.listWithdrawalSlugs('missing', 'private', HASH_LEDGER, '*');
  expect(slugOf(star)).toEqual(['notes/fence', 'people/ada', 'people/grace']);
  expect(slugOf(world)).toEqual(['people/world']);
  expect(slugOf(work)).toEqual(['people/ada']);
  expect(none).toEqual([]);
  expect(absent).toEqual([]);
  return { star: slugOf(star), ada: slugOf(ada), world: slugOf(world), work: slugOf(work) };
}));

const PURGED = 'atoms/purged-claim';
const UNRECORDED = 'meetings/gone-meeting';
const LIVE = 'notes/live-page';

/** Records a page purge at a time past every fact: the SQL arms insert the row, the Rust store imports it (as part7-repair33 does). */
async function recordPurge(e: BrainEngine, backend: ParityBackend, slug: string): Promise<void> {
  const row = { source_id: 'default', content_hash: `hash-${slug}`, slug, request_id: randomUUID(), purged_at: '2099-01-01 00:00:00+00' };
  if (backend === 'rust') {
    const store = (e as RustEngine).openStore('part7b-7375-p purge fixture');
    await store.configureSeedFingerprintContext('part7b-7375-p', 'native-v1');
    await store.importRelation('part7b-7375-p', 'page_purges', [row]);
    return;
  }
  await e.executeRaw('INSERT INTO page_purges(source_id,content_hash,slug,request_id,purged_at) VALUES($1,$2,$3,$4::uuid,$5::text::timestamptz)', [row.source_id, row.content_hash, row.slug, row.request_id, row.purged_at]);
}

interface PurgeSeed { ids: Record<string, number>; label: (id: number | string) => string }
/** Gone-page facts of both classes, and the rows the repair keeps: a live page's, a remembered one, a withdrawn one and another source's. */
async function seedPurge(e: BrainEngine, backend: ParityBackend): Promise<PurgeSeed> {
  await recordPurge(e, backend, PURGED); // first: the Rust store takes a seed only while it is empty
  await createSource(e, backend, 'work');
  await e.putPage(LIVE, note('Live'));
  const ids: Record<string, number> = {};
  const add = async (key: string, text: string, context: string, source = 'mcp:put_page', sourceId = 'default') => { ids[key] = await fact(e, text, { source, context }, sourceId); };
  await add('evidenced', 'Purged claim one', PURGED);
  await add('noted', 'Purged claim two', `${PURGED} — entity inferred from text`);
  await add('ambiguous', 'A claim of a page expired by retention', UNRECORDED);
  await add('live', 'A live page claim', LIVE);
  await add('remembered', 'A remembered claim', PURGED, 'mcp:remember');
  await add('withdrawn', 'Withdrawn purged claim', PURGED);
  await add('other', 'Purged claim of the other source', PURGED, 'mcp:put_page', 'work');
  await e.insertFactWithdrawal('default', 'private', 'Withdrawn purged claim', '*', '2026-03-04T05:06:07.000Z');
  const names = new Map(Object.entries(ids).map(([key, id]) => [String(id), key]));
  return { ids, label: id => names.get(String(id)) ?? `other:${id}` };
}

parityTest('countPurgedPageFacts counts the retirable facts of purged pages by class and caps the count', {
  methods: ['putPage', 'insertFact', 'insertFactWithdrawal', 'countPurgedPageFacts'],
}, async (e, backend) => strict(backend, 'countPurgedPageFacts', async () => {
  await seedPurge(e, backend);
  const all = await e.countPurgedPageFacts(['default'], 100);
  const capped = await e.countPurgedPageFacts(['default'], 1);
  const none = await e.countPurgedPageFacts(['default'], 0);
  const work = await e.countPurgedPageFacts(['work'], 100);
  const both = await e.countPurgedPageFacts(['default', 'work'], 100);
  const missing = await e.countPurgedPageFacts(['missing'], 100);
  expect(all).toEqual({ evidenced: 2, ambiguous: 1, capped: false });
  expect(capped.capped).toBe(true);
  expect(capped.evidenced + capped.ambiguous).toBe(1);
  expect(none).toMatchObject({ evidenced: 0, ambiguous: 0, capped: true });
  expect(work).toEqual({ evidenced: 0, ambiguous: 1, capped: false });
  expect(both).toEqual({ evidenced: 2, ambiguous: 2, capped: false });
  expect(missing).toEqual({ evidenced: 0, ambiguous: 0, capped: false });
  // A cap past every number a store holds reads the same rows as 100 does: past 2^31, 2^32 - 2 (the LIMIT is 2^32 - 1), 2^32, 2^53 and 2^62.
  const huge: Record<string, unknown> = {};
  for (const cap of [2147483648, 4294967294, 4294967295, 4294967296, 2 ** 53, 2 ** 62]) {
    huge[String(cap)] = await e.countPurgedPageFacts(['default'], cap);
    expect(huge[String(cap)], String(cap)).toEqual(all);
  }
  return { all, capped, none, work, both, missing, huge };
}));

parityTest('listPurgedPageFactCandidates lists the gone-page facts with their flags in source, slug, id order, or only the named ids', {
  methods: ['putPage', 'insertFact', 'insertFactWithdrawal', 'listPurgedPageFactCandidates'],
}, async (e, backend) => strict(backend, 'listPurgedPageFactCandidates', async () => {
  const seed = await seedPurge(e, backend);
  const shape = (rows: Awaited<ReturnType<BrainEngine['listPurgedPageFactCandidates']>>) => rows.map(r => ({ ...r, id: seed.label(r.id) }));
  const all = shape(await e.listPurgedPageFactCandidates(['default'], null));
  const named = shape(await e.listPurgedPageFactCandidates(['default'], [seed.ids.evidenced!, seed.ids.live!, seed.ids.other!]));
  const work = shape(await e.listPurgedPageFactCandidates(['work'], null));
  const noIds = await e.listPurgedPageFactCandidates(['default'], []);
  const missing = await e.listPurgedPageFactCandidates(['missing'], null);
  expect(all.map(r => r.id)).toEqual(['evidenced', 'noted', 'withdrawn', 'ambiguous']);
  expect(all.find(r => r.id === 'withdrawn')).toMatchObject({ withdrawn: true, purged: true });
  expect(all.find(r => r.id === 'evidenced')).toMatchObject({ withdrawn: false, superseded: false, referenced: false, open_loop: false, purged: true, slug: PURGED });
  expect(all.find(r => r.id === 'ambiguous')).toMatchObject({ purged: false, slug: UNRECORDED });
  expect(named.map(r => r.id)).toEqual(['evidenced']);
  expect(work.map(r => r.id)).toEqual(['other']);
  expect(noIds).toEqual([]);
  expect(missing).toEqual([]);
  return { all, named, work };
}));

parityTest('listVersionsByChangeReason lists the versions of the source whose change reason is named, by version', {
  methods: ['putPage', 'readLatestVersionId', 'createVersion', 'stampVersionChangeReason', 'listVersionsByChangeReason'],
}, async (e, backend) => strict(backend, 'listVersionsByChangeReason', async () => {
  await createSource(e, backend, 'work');
  const pages = new Map<string, number>();
  for (const [slug, sourceId] of [['notes/a', 'default'], ['notes/b', 'default'], ['notes/w', 'work']] as const) pages.set(slug, Number((await e.putPage(slug, note(slug), { sourceId })).id));
  /** A version whose change reason is `reason` (none when null): the stamp reaches only the versions above the page's latest one. */
  const version = async (slug: string, sourceId: string, reason: string | null) => {
    const pageId = pages.get(slug)!;
    const fence = await e.readLatestVersionId(pageId) ?? 0;
    await e.createVersion(slug, { sourceId });
    if (reason !== null) expect(await e.stampVersionChangeReason({ pageId, afterVersionId: fence, reason })).toBe(1);
  };
  await version('notes/a', 'default', 'purge-me: first');
  await version('notes/b', 'default', 'kept reason');
  await version('notes/a', 'default', 'purge-me: second');
  await version('notes/a', 'default', null);
  await version('notes/w', 'work', 'purge-me: first');
  const reasons = ['purge-me: first', 'purge-me: second'];
  const rows = await e.listVersionsByChangeReason('default', reasons);
  const work = await e.listVersionsByChangeReason('work', reasons);
  const one = await e.listVersionsByChangeReason('default', ['kept reason']);
  const none = await e.listVersionsByChangeReason('default', []);
  const missing = await e.listVersionsByChangeReason('missing', reasons);
  expect(rows.map(r => `${r.slug}:${r.reason}`)).toEqual(['notes/a:purge-me: first', 'notes/a:purge-me: second']);
  expect(rows[0]!.id).toBeLessThan(rows[1]!.id);
  expect(work.map(r => `${r.slug}:${r.reason}`)).toEqual(['notes/w:purge-me: first']);
  expect(one.map(r => r.slug)).toEqual(['notes/b']);
  expect(none).toEqual([]);
  expect(missing).toEqual([]);
  const shape = (list: typeof rows) => list.map(({ id: _id, ...rest }) => rest);
  return { rows: shape(rows), work: shape(work), one: shape(one) };
}));

parityTest('readPurgeReplaySchema keeps the listed stores that exist, in the order given, and reports the optional column and tables', {
  methods: ['readPurgeReplaySchema'],
}, async (e, backend) => strict(backend, 'readPurgeReplaySchema', async () => {
  const stores = ['pages', 'facts', 'page_versions'];
  const schema = await e.readPurgeReplaySchema(stores);
  const reversed = await e.readPurgeReplaySchema([...stores].reverse());
  const empty = await e.readPurgeReplaySchema([]);
  expect(schema.stores).toEqual(stores);
  expect(reversed.stores).toEqual([...stores].reverse());
  expect(empty.stores).toEqual([]);
  expect(schema).toMatchObject({ changeReason: true, persistenceBrain: true, derivationInputs: true, beliefEvents: true });
  return { schema, reversed, empty };
}));

parityTest('readPurgeReplaySchema resolves each store name as to_regclass does: any case, public-qualified, repeated, a view, and the live sweep stores', {
  methods: ['readPurgeReplaySchema'],
}, async (e, backend) => strict(backend, 'readPurgeReplaySchema', async () => {
  const { PURGE_SWEEP_STORES } = await import('../../src/core/persistence/page-purge.ts');
  const spelled = ['pages', 'PAGES', 'public.pages', 'Facts', 'pages', 'page_links', 'model_batch_items'];
  const schema = await e.readPurgeReplaySchema(spelled);
  const sweep = await e.readPurgeReplaySchema(PURGE_SWEEP_STORES);
  expect(schema.stores).toEqual(spelled);
  expect(sweep.stores).toEqual([...PURGE_SWEEP_STORES]);
  return { schema, sweep };
}));

/** The typed refusal of a store name this engine cannot resolve as Postgres does: it says so and quotes the name. */
function expectNamedRefusal(refusal: unknown, name: string): void {
  expect(refusal).toMatchObject({ code: 'engine_capability_missing' });
  expect((refusal as Error).message).toContain('readPurgeReplaySchema (a store name this engine cannot resolve as Postgres does');
  expect((refusal as Error).message).toContain(`: ${JSON.stringify(name)}`);
}

/** What a probe over `names` gives: the kept stores, or the `{ code, message }` of the error the SQL probe raises. */
async function probe(e: BrainEngine, names: readonly string[]): Promise<{ stores: string[] } | { code: unknown; message: string }> {
  try { return { stores: (await e.readPurgeReplaySchema(names)).stores }; }
  catch (error) {
    if ((error as { code?: unknown } | null)?.code === 'engine_capability_missing') throw error;
    return { code: (error as { code?: unknown }).code, message: (error as Error).message };
  }
}

/** An index whose name is exactly 63 bytes, the longest a name can be. */
const LONG_INDEX = 'shared_skill_delivery_batches_installation_id_epoch_sequenc_key';

/** Every name here is answered the same on PGLite, Postgres and the Rust engine: the kept names in the order and spelling given, or the same error. */
for (const [label, names, stores] of [
  ['a name that is no relation, among known ones', ['pages', 'no_such_table', 'facts'], ['pages', 'facts']],
  ['a public-qualified name that is no relation', ['public.no_such_table'], []],
  ['a name qualified by a schema the brain does not have', ['nosuch.pages', 'pages'], ['pages']],
  ['a quoted name', ['"pages"'], ['"pages"']],
  ['a quoted name that differs in case from the table', ['"PAGES"', '"Pages"', 'pages'], ['pages']],
  ['quoted schema and table, and a quoted schema that differs in case', ['"public"."pages"', '"PUBLIC".pages', '"public.pages"'], ['"public"."pages"']],
  ['the schema in capitals', ['PUBLIC.pages', 'Public.PAGES', 'public.Facts'], ['PUBLIC.pages', 'Public.PAGES', 'public.Facts']],
  ['names padded with spaces, tabs, newlines, carriage returns and form feeds', [' pages', 'pages ', '\tpages\n', '\r\fpages\f\r', ' public . pages ', '"pages" ', ' "pages"'],
    [' pages', 'pages ', '\tpages\n', '\r\fpages\f\r', ' public . pages ', '"pages" ', ' "pages"']],
  ['names with a space inside, or a non-breaking space', ['p ages', '\u00a0pages', 'pages\u00a0', '"pages" x', 'pages x', 'pages\u000bx'], []],
  ['text that is not a name: empty, blank, a lone quote, a missing end quote, a trailing dot, doubled dots, a quote-doubled name', ['', ' ', '1bad', '9pages', '"', '"pages', 'pages"', 'public.', '.pages', 'public..pages', '""', '"p""ages"', 'pages(', 'pages,', 'pages;', 'pages[]', 'pages.x'], []],
  ['a name that repeats and is not in sorted order', ['facts', 'pages', 'facts', 'PAGES', 'pages'], ['facts', 'pages', 'facts', 'PAGES', 'pages']],
  ['an index and a sequence of the live schema, bare and public-qualified', ['pages_pkey', 'public.pages_id_seq', 'PAGES_PKEY', 'no_such_pages_pkey'], ['pages_pkey', 'public.pages_id_seq', 'PAGES_PKEY']],
  ['a name past 63 bytes, which Postgres cuts to 63 bytes before it looks it up', ['pages' + 'x'.repeat(80), 'x'.repeat(70), `${LONG_INDEX}ZZZZ`, `"${LONG_INDEX}extra"`], [`${LONG_INDEX}ZZZZ`, `"${LONG_INDEX}extra"`]],
  ['a system catalog name that is not in the public schema', ['public.pg_class', 'public.pg_no_such_relation_at_all'], []],
] as ReadonlyArray<readonly [string, readonly string[], readonly string[]]>) {
  parityTest(`readPurgeReplaySchema keeps the stores to_regclass finds, as Postgres reads the name: ${label}`, {
    methods: ['readPurgeReplaySchema'],
  }, async (e, backend) => strict(backend, 'readPurgeReplaySchema', async () => {
    const got = await probe(e, names);
    expect(got).toEqual({ stores: [...stores] });
    return got;
  }));
}

/** A name Postgres rejects, not just fails to find: both SQL engines raise the same error, so the Rust engine raises it too. */
for (const [label, names, error] of [
  ['four dotted parts', ['pages', 'a.b.c.d', 'x'], { code: '42601', message: 'improper relation name (too many dotted names): a.b.c.d' }],
  ['five dotted parts, quoted and spaced', ['"a" . "b.c" . d . e . f'], { code: '42601', message: 'improper relation name (too many dotted names): a.b.c.d.e.f' }],
  ['the first of two bad names', ['a.b.c.d', 'w.x.y.z'], { code: '42601', message: 'improper relation name (too many dotted names): a.b.c.d' }],
  ['a part of 64 bytes or more, cut to 63 bytes at a whole character: a part of 62 bytes and a two-byte letter keeps 62', ['a.b.c.' + 'x'.repeat(62) + '\u00e9'], { code: '42601', message: `improper relation name (too many dotted names): a.b.c.${'x'.repeat(62)}` }],
  ['a part of 63 bytes ending in a two-byte letter is kept whole', ['a.b.c.' + 'x'.repeat(61) + '\u00e9'], { code: '42601', message: `improper relation name (too many dotted names): a.b.c.${'x'.repeat(61)}\u00e9` }],
  ['a quoted part of 70 letters, cut to 63, and an unquoted one folded to lower case before it is cut', ['"' + 'Q'.repeat(70) + '".b.c.' + 'D'.repeat(70)], { code: '42601', message: `improper relation name (too many dotted names): ${'Q'.repeat(63)}.b.c.${'d'.repeat(63)}` }],
  ['a NUL byte, which wins over a bad name before it', ['a.b.c.d', 'pa\u0000ges'], { code: '22021', message: 'invalid byte sequence for encoding "UTF8": 0x00' }],
] as ReadonlyArray<readonly [string, readonly string[], { code: string; message: string }]>) {
  parityTest(`readPurgeReplaySchema raises the error to_regclass raises: ${label}`, {
    methods: ['readPurgeReplaySchema'],
  }, async (e, backend) => strict(backend, 'readPurgeReplaySchema', async () => {
    const got = await probe(e, names);
    expect(got).toEqual(error);
    return got;
  }));
}

/** The store holds no rows for these tables, but the SQL schema has them, so the probe keeps them on every arm (relationExists, which asks whether the store holds the table, refuses them: relation-probe-direct.test.ts). */
parityTest('readPurgeReplaySchema keeps a table the store holds no rows for, as the SQL schema has it', {
  methods: ['readPurgeReplaySchema'],
}, async (e, backend) => strict(backend, 'readPurgeReplaySchema', async () => {
  const { UNSTORED_RELATIONS } = await import('../../src/core/rust-engine/store-members/purge-absent-stores.ts');
  const unstored = [...UNSTORED_RELATIONS].sort();
  const schema = await e.readPurgeReplaySchema([...unstored, ...unstored.map(n => `public.${n.toUpperCase()}`)]);
  expect(schema.stores).toEqual([...unstored, ...unstored.map(n => `public.${n.toUpperCase()}`)]);
  return schema;
}));

/**
 * Names that resolve to a relation the Rust engine does not model: a system catalog relation (its set changes with the
 * Postgres version), a three-part name (whether it resolves or errors depends on the database name), and a relation
 * only one of the two SQL engines has. PGLite and Postgres answer them; the Rust engine refuses each one by name and
 * does not guess. Each case is pinned to the typed refusal that names the input, on the Rust arm only because the
 * SQL arms never refuse.
 */
const NOT_MODELLED = [
  ['a system catalog relation named by its schema', ['pg_catalog.pg_class']],
  ['a system catalog relation in capitals', ['PG_CATALOG.PG_CLASS']],
  ['a quoted system catalog relation', ['"pg_class"']],
  ['a system catalog name with no schema', ['pg_class']],
  ['a name that starts like a system catalog relation and may or may not exist', ['pg_no_such_relation_at_all']],
  ['a relation of the information schema', ['information_schema.tables']],
  ['a three-part name', ['a.b.c']],
] as ReadonlyArray<readonly [string, readonly string[]]>;
for (const [label, names] of NOT_MODELLED) {
  parityTest(`readPurgeReplaySchema answers ${label} on the SQL engines and the Rust engine refuses it by name`, {
    methods: ['readPurgeReplaySchema'],
  }, async (e) => {
    try { return await probe(e, ['pages', ...names]); }
    catch (refusal) {
      expectNamedRefusal(refusal, names[0]!);
      throw refusal;
    }
  });
}

/** PGLite and Postgres differ on these two inputs themselves, so each SQL engine is checked against its own answer and the Rust engine refuses them by name. */
for (const [label, names, sqlStores] of [
  ['a table only one SQL engine has', ['planner_stats_state'], { pglite: ['planner_stats_state'], postgres: [] }],
  ['an index only one SQL engine has', ['file_migration_ledger_pkey'], { pglite: [], postgres: ['file_migration_ledger_pkey'] }],
  ['a vertical tab, which the Postgres 17 inside PGLite reads as a space and Postgres 16 does not', ['\u000bpages'], { pglite: ['\u000bpages'], postgres: [] }],
] as const) {
  parityTest(`readPurgeReplaySchema answers ${label} differently per SQL engine and the Rust engine refuses it by name`, {
    methods: ['readPurgeReplaySchema'],
  }, async (e, backend) => {
    const refusal = await e.readPurgeReplaySchema(names).then(() => null, (error: unknown) => error);
    if (refusal !== null) {
      expectNamedRefusal(refusal, names[0]!);
      throw refusal;
    }
    expect((await e.readPurgeReplaySchema(names)).stores).toEqual([...(sqlStores as Record<string, readonly string[]>)[backend]!]);
    return true;
  });
}

parityTest('listActivePositionedFactIds keeps the named facts that are active and hold a fence row number', {
  methods: ['insertFact', 'insertFacts', 'listActivePositionedFactIds'],
}, async (e, backend) => strict(backend, 'listActivePositionedFactIds', async () => {
  const row = (text: string, n: number, expired = false) => ({ fact: text, visibility: 'private' as const, source: 'chat', row_num: n, source_markdown_slug: 'notes/fence', ...(expired ? { expired_at: new Date('2026-01-01T00:00:00Z') } : {}) });
  const { ids: [first, second, expired] } = await e.insertFacts([row('Positioned one', 1), row('Positioned two', 2), row('Positioned but expired', 3, true)], { source_id: 'default' });
  const free = await fact(e, 'Active without a row number');
  const named = [first!, second!, expired!, free];
  const label = (id: number) => ({ [first!]: 'first', [second!]: 'second', [expired!]: 'expired', [free]: 'free' })[id] ?? `other:${id}`;
  const got = (await e.listActivePositionedFactIds(named)).map(label).sort();
  const some = (await e.listActivePositionedFactIds([second!, free])).map(label);
  const none = await e.listActivePositionedFactIds([]);
  const unknown = await e.listActivePositionedFactIds([9_999_999]);
  expect(got).toEqual(['first', 'second']);
  expect(some).toEqual(['second']);
  expect(none).toEqual([]);
  expect(unknown).toEqual([]);
  return { got, some };
}));

parityTest('listExpiredArchivedSources lists the archives past their recovery window by id, not live or unexpired ones', {
  methods: ['archiveSource', 'listExpiredArchivedSources'],
}, async (e, backend) => strict(backend, 'listExpiredArchivedSources', async () => {
  for (const id of ['zeta-old', 'alpha-old', 'fresh', 'live']) await createSource(e, backend, id, id === 'alpha-old' ? { note: 'kept' } : {}, id === 'zeta-old' ? '/srv/zeta' : undefined);
  expect(await e.listExpiredArchivedSources()).toEqual([]);
  await e.archiveSource('zeta-old', -2);
  await e.archiveSource('alpha-old', -2);
  await e.archiveSource('fresh', 72);
  const rows = await e.listExpiredArchivedSources();
  expect(rows.map(r => r.id)).toEqual(['alpha-old', 'zeta-old']);
  expect(rows[1]).toMatchObject({ local_path: '/srv/zeta' });
  expect(rows[0]!.config).toMatchObject({ note: 'kept' });
  expect(typeof rows[0]!.incarnation).toBe('string');
  return rows.map(({ incarnation, ...rest }) => ({ ...rest, incarnation: incarnation.length > 0 }));
}));

parityTest('listUnverifiedArchivedSourceIds lists the archives whose times are missing, by id, not verified ones', {
  methods: ['archiveSource', 'listUnverifiedArchivedSourceIds'],
}, async (e, backend) => strict(backend, 'listUnverifiedArchivedSourceIds', async () => {
  for (const id of ['unverified-b', 'unverified-a', 'verified', 'live']) await createSource(e, backend, id);
  expect(await e.listUnverifiedArchivedSourceIds()).toEqual([]);
  await archiveSource(e, backend, 'unverified-b');
  await archiveSource(e, backend, 'unverified-a');
  await e.archiveSource('verified', 72);
  const ids = await e.listUnverifiedArchivedSourceIds();
  expect(ids).toEqual(['unverified-a', 'unverified-b']);
  return ids;
}));

parityTest('listSourceOAuthClients lists the clients that name the source by client id, revoked ones flagged', {
  methods: ['insertOauthClient', 'listSourceOAuthClients'],
}, async (e, backend) => strict(backend, 'listSourceOAuthClients', async () => {
  await createSource(e, backend, 'work');
  await createSource(e, backend, 'other');
  await e.insertOauthClient({ client_id: 'client-b', client_name: 'Second', source_id: 'work' });
  await e.insertOauthClient({ client_id: 'client-a', client_name: 'First', source_id: 'work', deleted_at: new Date('2026-02-03T04:05:06.000Z') });
  await e.insertOauthClient({ client_id: 'client-c', client_name: 'Elsewhere', source_id: 'other' });
  await e.insertOauthClient({ client_id: 'client-d', client_name: 'Unbound' });
  const work = await e.listSourceOAuthClients('work');
  const other = await e.listSourceOAuthClients('other');
  const none = await e.listSourceOAuthClients('missing');
  expect(work).toEqual([{ client_id: 'client-a', client_name: 'First', deleted: true }, { client_id: 'client-b', client_name: 'Second', deleted: false }]);
  expect(other).toEqual([{ client_id: 'client-c', client_name: 'Elsewhere', deleted: false }]);
  expect(none).toEqual([]);
  return { work, other, none };
}));

parityTest('readSourceDeleteImpact counts the pages, chunks, embeddings and facts a delete removes, null for an unknown source', {
  methods: ['putPage', 'upsertChunks', 'insertFact', 'readSourceDeleteImpact'],
}, async (e, backend) => strict(backend, 'readSourceDeleteImpact', async () => {
  await createSource(e, backend, 'work');
  await createSource(e, backend, 'empty');
  await e.putPage('notes/one', note('One'), { sourceId: 'work' });
  await e.putPage('notes/two', note('Two'), { sourceId: 'work' });
  await e.putPage('notes/default', note('Default'));
  await e.upsertChunks('notes/one', [chunk(0, 'first chunk', { embedding: basisEmbedding(1), token_count: 2 }), chunk(1, 'second chunk', { token_count: 2 })], { sourceId: 'work' });
  await e.upsertChunks('notes/two', [chunk(0, 'third chunk', { embedding: basisEmbedding(2), token_count: 2 })], { sourceId: 'work' });
  await e.upsertChunks('notes/default', [chunk(0, 'default chunk', { embedding: basisEmbedding(3), token_count: 2 })]);
  await fact(e, 'A work fact', {}, 'work');
  await fact(e, 'A default fact');
  const work = await e.readSourceDeleteImpact('work');
  const empty = await e.readSourceDeleteImpact('empty');
  const missing = await e.readSourceDeleteImpact('missing');
  expect(work).toEqual({ id: 'work', name: 'work', pages: 2, chunks: 3, embeddings: 2, files: 0, facts: 1 });
  expect(empty).toEqual({ id: 'empty', name: 'empty', pages: 0, chunks: 0, embeddings: 0, files: 0, facts: 0 });
  expect(missing).toBeNull();
  return { work, empty, missing };
}));

/** The checkpoint a managed sync leaves for a page it deleted: keyed by the page id, at the page's exact (microsecond) deletion time. */
async function recordSyncTombstone(e: BrainEngine, backend: ParityBackend, pageId: number): Promise<void> {
  if (backend === 'rust') {
    const rows = await (e as RustEngine).openStore('part7b-7375-p tombstone fixture').brain.listFileTombstones('default', { before: null, limit: 50 }) as Array<{ id: number; deleted_at: string }>;
    await e.insertOpCheckpointIfAbsent('sync-delete-tombstone', String(pageId), [{ deleted_at: rows.find(r => Number(r.id) === pageId)!.deleted_at }]);
    return;
  }
  await e.executeRaw(`INSERT INTO op_checkpoints (op, fingerprint, completed_keys) SELECT 'sync-delete-tombstone', id::text, jsonb_build_array(jsonb_build_object('deleted_at', deleted_at)) FROM pages WHERE id = $1`, [pageId]);
}

parityTest('listFileTombstones lists the deleted pages that record a file, newest id first, below a cursor, within a limit', {
  methods: ['putPage', 'softDeletePage', 'listFileTombstones'],
}, async (e, backend) => strict(backend, 'listFileTombstones', async () => {
  await createSource(e, backend, 'work');
  const slugs = ['notes/a', 'notes/b', 'notes/c', 'notes/nofile', 'notes/blank', 'notes/live'];
  for (const slug of slugs) await e.putPage(slug, note(slug));
  await e.putPage('notes/w', note('W'), { sourceId: 'work' });
  for (const slug of ['notes/a', 'notes/b', 'notes/c', 'notes/live']) await setPageOrigin(e, backend, slug, { sourceId: 'default', sourcePath: `${slug}.md`, sourceUri: slug === 'notes/b' ? `file:///${slug}.md` : null });
  await setPageOrigin(e, backend, 'notes/blank', { sourceId: 'default', sourcePath: '   ' });
  await setPageOrigin(e, backend, 'notes/w', { sourceId: 'work', sourcePath: 'w.md' });
  for (const slug of ['notes/a', 'notes/b', 'notes/c', 'notes/nofile', 'notes/blank']) await e.softDeletePage(slug);
  await e.softDeletePage('notes/w', { sourceId: 'work' });
  const all = await e.listFileTombstones('default', { before: null, limit: 50 });
  const past = await e.listFileTombstones('default', { before: all[1]!.id, limit: 50 });
  const limited = await e.listFileTombstones('default', { before: null, limit: 2 });
  const floor = await e.listFileTombstones('default', { before: null, limit: 0 });
  const work = await e.listFileTombstones('work', { before: null, limit: 50 });
  const none = await e.listFileTombstones('missing', { before: null, limit: 50 });
  expect(all.map(r => r.slug)).toEqual(['notes/c', 'notes/b', 'notes/a']);
  expect(all[1]).toMatchObject({ source_path: 'notes/b.md', source_uri: 'file:///notes/b.md', by_sync: false });
  expect(all[0]!.source_uri).toBeNull();
  expect(new Date(all[0]!.deleted_at).toISOString()).toBe(all[0]!.deleted_at);
  expect(all[0]!.id).toBeGreaterThan(all[1]!.id);
  expect(past.map(r => r.slug)).toEqual(['notes/a']);
  expect(limited.map(r => r.slug)).toEqual(['notes/c', 'notes/b']);
  expect(floor.map(r => r.slug)).toEqual(['notes/c']);
  expect(work.map(r => r.slug)).toEqual(['notes/w']);
  expect(none).toEqual([]);
  // A managed sync's tombstone (a checkpoint keyed by the page id and its deletion time) reads as by_sync.
  await recordSyncTombstone(e, backend, all[2]!.id);
  const synced = await e.listFileTombstones('default', { before: null, limit: 50 });
  expect(synced.map(r => r.by_sync)).toEqual([false, false, true]);
  return { all: all.map(({ id: _id, deleted_at: _at, revision: _rev, ...rest }) => rest), synced: synced.map(r => r.by_sync) };
}));
