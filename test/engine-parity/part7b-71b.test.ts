/**
 * Part 7b (7.1 cycle, held, recall and other fact reads): parity for the 33 BrainEngine members area 71b adds.
 * Every case seeds through typed members (the harness fixtures `createSource`, `archiveSource`, `restrictFolder` and
 * `setPageOrigin` are the only backend switches, as in the other parity files), reads through the member under test,
 * and owns a positive effect and a control. Each scenario runs behind `track`: a typed refusal from ANY call (setup,
 * a member, a transaction handle) fails the case, and the afterAll check proves every arm reached every member.
 */
import { afterAll, expect } from 'bun:test';
import { parityArms, createSource, archiveSource, restrictFolder, setPageOrigin, sorted, type EngineMethod, type ParityBackend } from './harness.ts';
import { testBackends } from '../helpers/test-backends.ts';
import type { BrainEngine } from '../../src/core/engine.ts';
import type { RustEngine } from '../../src/core/rust-engine.ts';
import { FACTS_FENCE_BEGIN } from '../../src/core/facts-fence.ts';
import { AUDIT_ROW_SOURCES } from '../../src/core/facts/audit-sources.ts';
import { settleRejectionExact } from '../helpers/parity-rejections.ts';
import { transitionTrustProposal } from '../../src/core/trust/proposals.ts';
import type { NewTrustProposal, TrustProposalStatus } from '../../src/core/engine-sql/trust-proposals.ts';

const { parityTest, selected } = parityArms(testBackends());

const MEMBERS = [
  'listFreshExtractionOutcomes', 'listFenceRowGroups', 'countLegacyFactsPending', 'findBulkFactDays', 'readFenceRowOccupant', 'readFenceRowNumHint',
  'listFenceRowSupersession', 'listHeldWideningFactIds', 'listExpirableFactIdsOfDeletedPage', 'readDeletedPageBody', 'listOntologyObservationSlugs',
  'listDeletedPageSlugsWithActiveFacts', 'listHeldFactRows', 'listFencedFactsOfMissingPages', 'listFactsReconcileBacklog', 'readHeldAccessState',
  'listHeldMoveRows', 'listStruckHeldRows', 'readHeldRowVisibility', 'readHeldConfigValue', 'readHeldPageLocation', 'readHeldVersionsEdited',
  'listClaimConflictPairs', 'countClaimConflictPairs', 'listUnarchivedSourceRows', 'listAllUnarchivedSourceIds', 'readLiveFactEntityPage',
  'listContestedProposalPairs', 'listFactSourcePages', 'listTypedClaimFactsAtPages', 'listFactHoldingRefs', 'readFactWrittenDates', 'listReadablePageSlugs',
  'listExistingPageFacts', 'listPageDateFields', 'listAdmittedPageDateFields', 'listReadableEntityPages', 'listSlugHolderSourceIds',
] as const;
const MEMBER_SET: ReadonlySet<string> = new Set(MEMBERS);
const onlyMember = process.env.P7B71B_ONLY_MEMBER as typeof MEMBERS[number] | undefined;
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
const LONG_AGO = new Date('2020-01-01T00:00:00Z');
const HOLDING = 'memory/unattributed';
const note = (title: string, frontmatter: Record<string, unknown> = {}, type = 'note') => ({ type: type as 'note', title, compiled_truth: title, frontmatter });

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
/** A Date the database wrote at now() collapses to a marker; a Date the case seeded keeps its instant. */
const stable = (row: object, seeded: readonly Date[] = []): Record<string, unknown> =>
  Object.fromEntries(Object.entries(row).map(([k, v]) => [k, v instanceof Date && !seeded.some(d => d.getTime() === v.getTime()) ? '<now>' : v]));

function trustProposal(e: BrainEngine, b: ParityBackend, spec: NewTrustProposal): Promise<{ id: number }> {
  return b === 'rust' ? (e as unknown as RustEngine).openStore('listHeldWideningFactIds').brain.insertTrustProposal(spec) : e.insertTrustProposal(spec);
}
async function moveProposal(e: BrainEngine, b: ParityBackend, id: number, to: TrustProposalStatus): Promise<void> {
  const moved = b === 'rust'
    ? await (e as unknown as RustEngine).openStore('listHeldWideningFactIds').brain.transitionTrustProposal(id, 'pending', to, null, null)
    : await transitionTrustProposal(e, id, 'pending', to);
  expect(moved).toBe(true);
}

// ---------------------------------------------------------------------------------------------------------------------
// 7.1 cycle: extraction outcomes, fence rows, legacy pending, bulk days
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listFreshExtractionOutcomes lists the unexpired audit rows of the named pages, the preferred source first', { methods: ['listFreshExtractionOutcomes'] }, tracked(async (e) => {
  await e.putPage('chat/a', note('A'));
  await e.putPage('chat/b', note('B'));
  await fenced(e, [
    { fact: 'x', source: 'audit:other', source_session: 's1', source_markdown_slug: 'chat/b', row_num: 1 },
    { fact: 'x', source: 'audit:terminal', source_session: 's2', source_markdown_slug: 'chat/b', row_num: 2, context: 'agent_noise_only:nsv=1' },
    { fact: 'x', source: 'audit:other', source_session: 's3', source_markdown_slug: 'chat/a', row_num: 1 },
    { fact: 'x', source: 'audit:terminal', source_session: 'gone', source_markdown_slug: 'chat/a', row_num: 2, expired_at: LONG_AGO },
    { fact: 'x', source: 'chat', source_session: 'ignored', source_markdown_slug: 'chat/a', row_num: 3 },
  ]);
  const rows = await e.listFreshExtractionOutcomes(SRC, ['chat/b', 'chat/a', 'chat/a', 'chat/none'], ['audit:terminal', 'audit:other'], 'audit:terminal');
  expect(rows.map(r => `${r.slug}:${r.source_session}`)).toEqual(['chat/a:s3', 'chat/b:s2', 'chat/b:s1']); // slug order, then the preferred source first
  const nothing = await e.listFreshExtractionOutcomes(SRC, [], ['audit:terminal'], 'audit:terminal');
  const otherSource = await e.listFreshExtractionOutcomes('nowhere', ['chat/a'], ['audit:other'], 'audit:other');
  expect({ nothing, otherSource }).toEqual({ nothing: [], otherSource: [] });
  return { rows: rows.map(({ slug, source, source_session }) => ({ slug, source, source_session })), nothing, otherSource };
}));

parityTest('listFreshExtractionOutcomes carries each row\'s context, which is how a noise-scrubber outcome reopens', { methods: ['listFreshExtractionOutcomes'] }, tracked(async (e) => {
  await e.putPage('chat/a', note('A'));
  await fenced(e, [
    { fact: 'x', source: 'audit:terminal', source_session: 's1', source_markdown_slug: 'chat/a', row_num: 1, context: 'agent_noise_only:nsv=1' },
    { fact: 'x', source: 'audit:other', source_session: 's2', source_markdown_slug: 'chat/a', row_num: 2 },
  ]);
  const rows = await e.listFreshExtractionOutcomes(SRC, ['chat/a'], ['audit:terminal', 'audit:other'], 'audit:terminal');
  expect(rows.map(r => r.context)).toEqual(['agent_noise_only:nsv=1', null]);
  return rows;
}));

parityTest('listFenceRowGroups groups fenced rows per page with their row numbers and whether all are expired, and keeps the cli rows apart', { methods: ['listFenceRowGroups'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const empty = await e.listFenceRowGroups();
  expect(empty).toEqual([]);
  await fenced(e, [
    { fact: 'a3', row_num: 3, source_markdown_slug: 'n/a' },
    { fact: 'a1', row_num: 1, source_markdown_slug: 'n/a' },
    { fact: 'b1', row_num: 1, source_markdown_slug: 'n/b', expired_at: LONG_AGO },
    { fact: 'b2', row_num: 2, source_markdown_slug: 'n/b', expired_at: LONG_AGO },
    { fact: 'c1', row_num: 1, source_markdown_slug: 'n/c', source: 'cli:extract-conversation-facts' },
    { fact: 'm1', row_num: 1, source_markdown_slug: 'n/m', expired_at: LONG_AGO },
    { fact: 'm2', row_num: 2, source_markdown_slug: 'n/m' },
  ]);
  await fenced(e, [{ fact: 'o1', row_num: 1, source_markdown_slug: 'n/a' }], 'other');
  const groups = await e.listFenceRowGroups();
  const cli = (g: { cli_rows: unknown }) => (typeof g.cli_rows === 'string' ? JSON.parse(g.cli_rows) : g.cli_rows) as Array<{ row_num: number; fact: string; expired: boolean }>;
  expect(groups.map(g => `${g.source_id}:${g.source_markdown_slug}:${g.row_nums.join(',')}:${g.all_expired}`)).toEqual([
    'default:n/a:1,3:false', 'default:n/b:1,2:true', 'default:n/c::true', 'default:n/m:1,2:false', 'other:n/a:1:false',
  ]);
  expect(groups.map(g => cli(g).map(r => `${r.row_num}:${r.fact}:${r.expired}`))).toEqual([[], [], ['1:c1:false'], [], []]);
  return { empty, groups };
}));

parityTest('countLegacyFactsPending counts the unfenced rows of live entity pages in a source with a checkout', { methods: ['countLegacyFactsPending'] }, tracked(async (e, b) => {
  await createSource(e, b, 'repo', {}, '/srv/repo');
  await createSource(e, b, 'dbonly');
  await e.putPage('people/a-example', note('A'), { sourceId: 'repo' });
  await e.putPage('people/gone-example', note('Gone'), { sourceId: 'repo' });
  await e.putPage('people/a-example', note('A'), { sourceId: 'dbonly' });
  await e.softDeletePage('people/gone-example', { sourceId: 'repo' });
  const about = (text: string, entity: string | null, extra: Record<string, unknown> = {}, sourceId = 'repo') => fact(e, text, { entity_slug: entity, ...extra }, sourceId);
  await about('one', 'people/a-example');
  await about('two', 'people/a-example');
  await e.mergeOntologyFact({ entitySlug: 'people/a-example', dimension: 'role', value: 'cto', source: 'people/a-example', sourceId: 'repo' } as never);
  const expired = await about('expired', 'people/a-example');
  expect(await e.expireFact(expired)).toBe(true);
  await about('no page', 'people/missing-example');
  await about('deleted page', 'people/gone-example');
  await about('no entity', null);
  await e.insertFacts([{ fact: 'fenced', entity_slug: 'people/a-example', source_markdown_slug: 'people/a-example', row_num: 1, source: 'fence', kind: 'fact', visibility: 'world', embedding: null }] as never, { source_id: 'repo' });
  await about('no checkout', 'people/a-example', {}, 'dbonly');
  const repo = await e.countLegacyFactsPending('repo');
  const dbonly = await e.countLegacyFactsPending('dbonly');
  const none = await e.countLegacyFactsPending('nothing');
  expect(repo.map(r => `${r.entity_slug}:${Number(r.n)}`)).toEqual(['people/a-example:2']);
  expect({ dbonly, none }).toEqual({ dbonly: [], none: [] });
  return { repo: repo.map(r => ({ ...r, n: Number(r.n) })), dbonly, none }; // the count is a bigint on Postgres and a number elsewhere; the caller reads Number(n)
}));

parityTest('findBulkFactDays finds the days that clear the thresholds, with their top sources and self-dated claims', { methods: ['findBulkFactDays'] }, tracked(async (e, b) => {
  await createSource(e, b, 'arch');
  const day = new Date('2026-03-10T09:00:00Z');
  const claims: Array<[string, string]> = [
    ['s2', 'plain'], ['s1', 'since 2026-01-05 it grew'], ['s1', '2024-02-30 is no date'], ['s1', '2026-03-10 is the day itself'],
    ['s1', 'between 2025-12-01 and 2025-12-02'], ['s3', 'see 1899-12-31 or v2025-12-0123'],
  ];
  for (const [i, [source, text]] of claims.entries()) await fact(e, text, { entity_slug: `e/${i % 3}`, source, valid_from: day });
  await fact(e, 'other day', { entity_slug: 'e/9', source: 's1', valid_from: new Date('2026-03-11T00:00:00Z') });
  await fact(e, 'archived', { entity_slug: 'e/1', source: 's1', valid_from: day }, 'arch');
  await archiveSource(e, b, 'arch');
  const rule = { min_facts: 6, min_share: 0.5, min_entities: 3 };
  const days = await e.findBulkFactDays(undefined, rule);
  expect(days.map(d => `${d.source_id}:${d.day}:${Number(d.facts)}:${Number(d.dated_claims)}`)).toEqual(['default:2026-03-10:6:1']);
  const tooMany = await e.findBulkFactDays(undefined, { ...rule, min_facts: 7 });
  const tooSmallShare = await e.findBulkFactDays(undefined, { ...rule, min_share: 0.9 });
  const tooFewEntities = await e.findBulkFactDays(undefined, { ...rule, min_entities: 4 });
  const noSources = await e.findBulkFactDays([], rule);
  const archived = await e.findBulkFactDays(['arch'], { min_facts: 1, min_share: 0.1, min_entities: 1 });
  const narrowed = await e.findBulkFactDays(['default'], { min_facts: 1, min_share: 0.1, min_entities: 1 });
  expect([tooMany, tooSmallShare, tooFewEntities, noSources, archived]).toEqual([[], [], [], [], []]);
  expect(narrowed.map(d => d.day)).toEqual(['2026-03-10', '2026-03-11']);
  return { days, narrowed };
}));

/**
 * The share threshold binds as a float8, and Postgres orders NaN above every number (NaN equals NaN; Infinity and -Infinity are numbers): no day
 * holds at least NaN or Infinity of a source's rows, and every day holds at least -Infinity of them. The answers are the SQL arms', and the Rust arm
 * must give the same days, or the same `{code,message}`, for each spelling.
 */
parityTest('findBulkFactDays reads a share threshold of NaN, Infinity or -Infinity as Postgres orders float8, over real rows', { methods: ['findBulkFactDays'] }, tracked(async (e, _b) => {
  const day = new Date('2026-03-10T09:00:00Z');
  const next = new Date('2026-03-11T09:00:00Z');
  for (const [i, valid_from] of [day, day, day, day, next].entries()) await fact(e, `row ${i}`, { entity_slug: `e/${i}`, source: 's1', valid_from });
  const days = async (min_share: number): Promise<unknown> => {
    const out = await settleRejectionExact(() => e.findBulkFactDays(undefined, { min_facts: 1, min_share, min_entities: 1 }));
    return 'value' in out ? out.value.map(r => `${r.day}:${Number(r.facts)}/${Number(r.source_facts)}`) : { code: out.code as string, message: out.message };
  };
  const shares: Array<[string, number]> = [
    ['NaN', Number.NaN], ['Infinity', Number.POSITIVE_INFINITY], ['-Infinity', Number.NEGATIVE_INFINITY], ['negative zero', -0], ['zero', 0], ['negative', -3],
    ['a share the larger day meets exactly', 0.8], ['a share past both days', 0.81], ['the largest double', Number.MAX_VALUE], ['the smallest double', Number.MIN_VALUE], ['one', 1],
  ];
  const got: Record<string, unknown> = {};
  for (const [label, share] of shares) got[label] = await days(share);
  // Positive effects and controls, whatever the spelling: the days that clear an ordinary share are found, and none clear a share above one.
  expect(got['a share the larger day meets exactly']).toEqual(['2026-03-10:4/5']);
  expect(got['a share past both days']).toEqual([]);
  expect(got.zero).toEqual(['2026-03-10:4/5', '2026-03-11:1/5']);
  return got;
}));

/**
 * The overflow of a share too large to multiply is raised only if the statement evaluates that term: Postgres may order the terms of the
 * HAVING clause by cost, so a day that fails the count or entity threshold may or may not reach it. Whatever the SQL engines answer, the
 * Rust arm must answer the same days, or the same `{code,message}`.
 */
parityTest('findBulkFactDays answers a share too large to multiply as the SQL engines do when another threshold already fails every day', { methods: ['findBulkFactDays'] }, tracked(async (e, _b) => {
  const day = new Date('2026-03-10T09:00:00Z');
  const next = new Date('2026-03-11T09:00:00Z');
  for (const [i, valid_from] of [day, day, day, day, next].entries()) await fact(e, `row ${i}`, { entity_slug: `e/${i}`, source: 's1', valid_from });
  const run = async (rule: { min_facts: number; min_share: number; min_entities: number }): Promise<unknown> => {
    const out = await settleRejectionExact(() => e.findBulkFactDays(undefined, rule));
    return 'value' in out ? out.value.map(r => `${r.day}:${Number(r.facts)}/${Number(r.source_facts)}`) : { code: out.code as string, message: out.message };
  };
  const big = Number.MAX_VALUE;
  const got = {
    'a count no day meets': await run({ min_facts: 100, min_share: big, min_entities: 1 }),
    'entities no day has': await run({ min_facts: 1, min_share: big, min_entities: 100 }),
    'both fail': await run({ min_facts: 100, min_share: big, min_entities: 100 }),
    'nothing else fails': await run({ min_facts: 1, min_share: big, min_entities: 1 }),
    'a count only the small day misses': await run({ min_facts: 2, min_share: big, min_entities: 1 }),
    'an infinite share and a count no day meets': await run({ min_facts: 100, min_share: Number.POSITIVE_INFINITY, min_entities: 1 }),
  };
  return got;
}));

parityTest('the fence row reads name the occupant of a row number, the largest row number of a page and each numbered row\'s expiry and successor', { methods: ['readFenceRowOccupant', 'readFenceRowNumHint', 'listFenceRowSupersession', 'linkSupersededFact', 'expireFact'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const [first, second, seeded, kept] = await fenced(e, [
    { fact: 'first holder', row_num: 4, source_markdown_slug: 'n/a' },
    { fact: 'other row', row_num: 7, source_markdown_slug: 'n/a' },
    { fact: 'seeded expiry', row_num: 9, source_markdown_slug: 'n/a', expired_at: LONG_AGO },
    { fact: 'other page', row_num: 12, source_markdown_slug: 'n/b' },
  ]);
  const [elsewhere] = await fenced(e, [{ fact: 'other source', row_num: 40, source_markdown_slug: 'n/a' }], 'other');
  const unnumbered = await fact(e, 'no row number', { entity_slug: 'people/x', source_markdown_slug: 'n/a' });
  const successor = await fact(e, 'successor', { entity_slug: 'people/x' });
  await e.linkSupersededFact(first!, successor);
  expect(await e.expireFact(second!)).toBe(true);
  const name = namer({ first: first!, second: second!, seeded: seeded!, kept: kept!, elsewhere: elsewhere!, unnumbered, successor });
  const occupant = async (sourceId: string, slug: string, row: number) => name(await e.readFenceRowOccupant(sourceId, slug, row));
  const out = {
    held: await occupant(SRC, 'n/a', 4), single: await occupant(SRC, 'n/a', 7), freeRow: await occupant(SRC, 'n/a', 5), noPage: await occupant(SRC, 'n/none', 4),
    otherSource: await occupant('other', 'n/a', 40), otherSourceMiss: await occupant(SRC, 'n/a', 40),
    hint: await e.readFenceRowNumHint(SRC, 'n/a'), hintOther: await e.readFenceRowNumHint('other', 'n/a'), hintOtherPage: await e.readFenceRowNumHint(SRC, 'n/b'), hintNone: await e.readFenceRowNumHint(SRC, 'n/none'),
    supersession: sorted((await e.listFenceRowSupersession(SRC, 'n/a')).map(r => stable({ ...r, id: name(r.id), row_num: Number(r.row_num), superseded_by: name(r.superseded_by) }, [LONG_AGO])), r => String(r.id)),
    supersessionNone: await e.listFenceRowSupersession(SRC, 'n/none'),
  };
  expect(out).toMatchObject({ held: 'first', single: 'second', freeRow: null, noPage: null, otherSource: 'elsewhere', otherSourceMiss: null, hint: 9, hintOther: 40, hintOtherPage: 12, hintNone: 0, supersessionNone: [] });
  expect(out.supersession.map(r => `${r.id}:${r.row_num}:${r.superseded_by}`)).toEqual(['first:4:successor', 'second:7:null', 'seeded:9:null']); // numbered rows only: the unnumbered fact is not listed
  expect(out.supersession.map(r => r.expired_at)).toEqual([null, '<now>', LONG_AGO]);
  return out;
}));

parityTest('listHeldWideningFactIds names the facts a pending, rejected or undone visibility proposal still holds, and no others', { methods: ['listHeldWideningFactIds'] }, tracked(async (e, b) => {
  const rows = await fenced(e, ['pending', 'rejected', 'undone', 'accepted', 'confirm', 'other action', 'no visibility', 'wrong table', 'no proposal'].map((fact, i) => (
    { fact, row_num: i + 1, source_markdown_slug: 'n/page', visibility: 'private' })));
  const [pending, rejected, undone, accepted, confirm, otherAction, noVisibility, wrongTable, plain] = rows;
  const ofFact = (id: number, over: Partial<NewTrustProposal> = {}): NewTrustProposal => ({
    action: 'supersede_fact', sourceId: SRC, target: { table: 'facts', id: id + 5000 }, related: { table: 'facts', id }, before: { visibility: 'private' }, proposer: 'parity', ...over });
  await trustProposal(e, b, ofFact(pending!));
  for (const [id, to] of [[rejected!, 'rejected'], [undone!, 'undone'], [accepted!, 'accepted']] as const) await moveProposal(e, b, (await trustProposal(e, b, ofFact(id))).id, to);
  await trustProposal(e, b, ofFact(confirm!, { action: 'confirm' }));
  await trustProposal(e, b, ofFact(otherAction!, { action: 'forget' }));
  await trustProposal(e, b, ofFact(noVisibility!, { before: { notability: 'low' } }));
  await trustProposal(e, b, ofFact(wrongTable!, { related: { table: 'takes', id: wrongTable! } }));
  const name = namer({ pending: pending!, rejected: rejected!, undone: undone!, accepted: accepted!, confirm: confirm!, otherAction: otherAction!, noVisibility: noVisibility!, wrongTable: wrongTable!, plain: plain! });
  const held = async (sourceId: string, ids: number[]) => sorted((await e.listHeldWideningFactIds(sourceId, ids)).map(r => name(r.id)!));
  const out = {
    all: await held(SRC, rows), onlyPlain: await held(SRC, [plain!]), noIds: await held(SRC, []), otherSource: await held('nowhere', rows), unknownId: await held(SRC, [pending! + 100_000]),
    narrowed: await held(SRC, [pending!, accepted!]),
  };
  expect(out).toEqual({ all: ['confirm', 'pending', 'rejected', 'undone'], onlyPlain: [], noIds: [], otherSource: [], unknownId: [], narrowed: ['pending'] });
  return out;
}));

// ---------------------------------------------------------------------------------------------------------------------
// 7.1 deleted pages, ontology observations, the home scan, the reconcile backlog
// ---------------------------------------------------------------------------------------------------------------------

parityTest('the deleted-page reads name the rows to expire, the page body and the pages that still hold active rows', { methods: ['listDeletedPageSlugsWithActiveFacts', 'listExpirableFactIdsOfDeletedPage', 'readDeletedPageBody', 'softDeletePage'] }, tracked(async (e) => {
  await e.putPage('chat/gone', { type: 'note', title: 'Gone', compiled_truth: 'gone body', timeline: 'gone timeline' });
  await e.putPage('chat/live', note('Live'));
  const [goneRow, , expiredRow, unnumbered] = await fenced(e, [
    { fact: 'gone row', row_num: 1, source_markdown_slug: 'chat/gone' },
    { fact: 'live row', row_num: 1, source_markdown_slug: 'chat/live' },
    { fact: 'already expired', row_num: 2, source_markdown_slug: 'chat/gone', expired_at: LONG_AGO },
    { fact: 'no row number', source_markdown_slug: 'chat/gone' },
  ]);
  expect({ expiredRow: expiredRow! > 0, unnumbered: unnumbered! > 0 }).toEqual({ expiredRow: true, unnumbered: true });
  const live = { before: await e.listDeletedPageSlugsWithActiveFacts(SRC), body: await e.readDeletedPageBody(SRC, 'chat/gone'), expirable: await e.listExpirableFactIdsOfDeletedPage(SRC, 'chat/gone', null) };
  expect(live).toEqual({ before: [], body: null, expirable: [] }); // a live page is neither deleted nor expirable
  const pageId = Number((await e.getPage('chat/gone'))!.id);
  await e.softDeletePage('chat/gone');
  const name = namer({ goneRow: goneRow! });
  const out = {
    slugs: (await e.listDeletedPageSlugsWithActiveFacts(SRC)).map(r => r.slug),
    otherSource: await e.listDeletedPageSlugsWithActiveFacts('nowhere'),
    ids: (await e.listExpirableFactIdsOfDeletedPage(SRC, 'chat/gone', pageId)).map(r => name(r.id)),
    wrongPage: await e.listExpirableFactIdsOfDeletedPage(SRC, 'chat/gone', pageId + 1000),
    anyPage: (await e.listExpirableFactIdsOfDeletedPage(SRC, 'chat/gone', null)).map(r => name(r.id)),
    livePage: await e.listExpirableFactIdsOfDeletedPage(SRC, 'chat/live', null),
    body: await e.readDeletedPageBody(SRC, 'chat/gone'),
    liveBody: await e.readDeletedPageBody(SRC, 'chat/live'),
    otherSourceBody: await e.readDeletedPageBody('nowhere', 'chat/gone'),
  };
  expect(out).toMatchObject({ slugs: ['chat/gone'], otherSource: [], ids: ['goneRow'], wrongPage: [], anyPage: ['goneRow'], livePage: [], liveBody: null, otherSourceBody: null });
  expect(out.body).toMatchObject({ compiled_truth: 'gone body', timeline: 'gone timeline' });
  return { live, ...out };
}));

parityTest('listOntologyObservationSlugs lists the root pages that source an active ontology observation', { methods: ['listOntologyObservationSlugs', 'mergeOntologyFact', 'expireFact'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const merge = (source: string, value: string, sourceId?: string) => e.mergeOntologyFact({ entitySlug: 'people/a-example', dimension: 'role', value, source, validFrom: '2024-01-01', ...(sourceId ? { sourceId } : {}) } as never);
  const first = await merge('notes', 'founder');
  const nested = await merge('area/nested', 'advisor');
  await merge('elsewhere', 'cto', 'other');
  expect(nested).toBeDefined();
  await fenced(e, [{ fact: 'plain row', row_num: 1, source_markdown_slug: 'plain' }]);
  const slugs = await e.listOntologyObservationSlugs(SRC);
  expect(slugs.map(r => r.slug)).toEqual(['notes']);
  const otherSource = await e.listOntologyObservationSlugs('other');
  expect(otherSource.map(r => r.slug)).toEqual(['elsewhere']);
  expect(await e.expireFact(first.factId!)).toBe(true);
  const afterExpiry = await e.listOntologyObservationSlugs(SRC);
  expect(afterExpiry).toEqual([]);
  return { slugs, otherSource, afterExpiry };
}));

parityTest('listHeldFactRows reads the held rows of a holding page and how long each waited, listFencedFactsOfMissingPages the fenced rows of a missing page', { methods: ['listHeldFactRows', 'listFencedFactsOfMissingPages', 'softDeletePage'] }, tracked(async (e) => {
  await e.putPage(HOLDING, note('Held'));
  await e.putPage('members/ann/memory/unattributed', note('Nested'));
  await e.putPage('people/live', note('L'));
  await e.putPage('people/closed', note('C'));
  const since = new Date('2026-01-02T03:04:05Z');
  const ids = await fenced(e, [
    { fact: 'about live', row_num: 1, source_markdown_slug: HOLDING, entity_slug: 'people/live', visibility: 'private', valid_from: since, confidence: 0.5, claim_metric: 'arr', claim_value: 3, claim_unit: 'usd', claim_period: '2026' },
    { fact: 'about a nested one', row_num: 1, source_markdown_slug: 'members/ann/memory/unattributed', entity_slug: 'people/aaa', kind: 'event', notability: 'high', context: 'ctx' },
    { fact: 'about a holding page', row_num: 2, source_markdown_slug: HOLDING, entity_slug: 'members/ann/memory/unattributed' },
    { fact: 'a slot', row_num: 3, source_markdown_slug: HOLDING, entity_slug: 'people/live', dimension: 'city', value: 'Paris' },
    { fact: 'expired', row_num: 4, source_markdown_slug: HOLDING, entity_slug: 'people/live', expired_at: LONG_AGO },
    { fact: 'on a closed page', row_num: 1, source_markdown_slug: 'people/closed', entity_slug: 'people/closed' },
    { fact: 'on no page at all', row_num: 1, source_markdown_slug: 'people/never', entity_slug: 'people/never' },
    { fact: 'on a live page', row_num: 1, source_markdown_slug: 'people/live', entity_slug: 'people/live' },
  ]);
  await e.softDeletePage('people/closed');
  const name = namer({ live: ids[0], nested: ids[1], closed: ids[5], never: ids[6] });
  const shape = (rows: Awaited<ReturnType<BrainEngine['listHeldFactRows']>>) => rows.map(r => ({ ...r, id: name(r.id), held_since: /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(r.held_since) ? '<utc-second>' : r.held_since }));
  const young = shape(await e.listHeldFactRows(SRC, '30'));
  const aged = shape(await e.listHeldFactRows(SRC, '-1'));
  const otherSource = await e.listHeldFactRows('nowhere', '30');
  const missing = (await e.listFencedFactsOfMissingPages(SRC)).map(r => ({ id: name(r.id), slug: r.slug }));
  const missingElsewhere = await e.listFencedFactsOfMissingPages('nowhere');
  expect(young.map(r => `${r.entity_slug}|${r.from_slug}|${r.old}|${r.page_exists}`)).toEqual(['people/aaa|members/ann/memory/unattributed|false|false', 'people/live|memory/unattributed|false|true']);
  expect(aged.map(r => r.old)).toEqual([true, true]);
  expect(young[1]!.valid_from).toBeInstanceOf(Date);
  expect(missing).toEqual([{ id: 'closed', slug: 'people/closed' }, { id: 'never', slug: 'people/never' }]);
  expect({ otherSource, missingElsewhere }).toEqual({ otherSource: [], missingElsewhere: [] });
  return { young, aged, otherSource, missing, missingElsewhere };
}));

parityTest('listFactsReconcileBacklog lists the due pages that hold a fence or fence rows with their invalid mark, in byte order, and leaves out settled, fenceless and deleted pages', { methods: ['listFactsReconcileBacklog', 'settleFactsReconcile', 'softDeletePage'] }, tracked(async (e, b) => {
  const empty = await e.listFactsReconcileBacklog();
  expect(empty).toEqual({ rows: [], segmented: 0 });
  await createSource(e, b, 'alpha');
  const fence = (title: string) => ({ type: 'note' as const, title, compiled_truth: `body\n${FACTS_FENCE_BEGIN}\n| fact |`, timeline: '' });
  await e.putPage('notes/zulu', fence('zulu'));
  await e.putPage('notes/alpha', fence('alpha'));
  await e.putPage('notes/invalid', fence('invalid'));
  await e.putPage('notes/settled', fence('settled'));
  await e.putPage('notes/deleted', fence('deleted'));
  await e.putPage('notes/plain', note('plain'));
  await e.putPage('notes/rows-only', note('rows only'));
  await e.putPage('notes/timeline-fence', { type: 'note', title: 'tl', compiled_truth: 'tl', timeline: `${FACTS_FENCE_BEGIN}\n| fact |` });
  await e.putPage('notes/other', fence('other'), { sourceId: 'alpha' });
  await fenced(e, [{ fact: 'a row', row_num: 1, source_markdown_slug: 'notes/rows-only' }]);
  await e.settleFactsReconcile(SRC, 'notes/invalid', 'invalid');
  await e.settleFactsReconcile(SRC, 'notes/settled', 'complete');
  await e.softDeletePage('notes/deleted');
  const backlog = await e.listFactsReconcileBacklog();
  expect(backlog.rows.map(r => `${r.source_id}:${r.slug}:${r.invalid}`)).toEqual([
    'alpha:notes/other:false', 'default:notes/alpha:false', 'default:notes/invalid:true', 'default:notes/rows-only:false', 'default:notes/timeline-fence:false', 'default:notes/zulu:false']);
  await e.settleFactsReconcile(SRC, 'notes/zulu', 'complete');
  const afterSettle = await e.listFactsReconcileBacklog();
  expect(afterSettle.rows.map(r => r.slug)).not.toContain('notes/zulu');
  return { empty, backlog, afterSettle };
}));

// ---------------------------------------------------------------------------------------------------------------------
// 7.1 held-fact move reads
// ---------------------------------------------------------------------------------------------------------------------

parityTest('readHeldAccessState reads whether the access state is readable, an exact page rule covers the entity and a folder rule restricts it', { methods: ['readHeldAccessState'] }, tracked(async (e, b) => {
  await createSource(e, b, 'folder-src');
  await createSource(e, b, 'pending-src');
  const read = async (entity: string, sourceId = SRC) => await e.readHeldAccessState(sourceId, entity);
  const open = await read('people/a');
  await restrictFolder(e, b, SRC, 'people/exact', 'rule');
  await restrictFolder(e, b, 'folder-src', 'secret/', 'rule');
  await restrictFolder(e, b, 'pending-src', 'later/', 'pending');
  const out = { open, exact: await read('people/exact'), folder: await read('secret/x', 'folder-src'), pending: await read('later/x', 'pending-src'), other: await read('people/b'), otherSource: await read('secret/x') };
  expect(open).toEqual([{ unreadable: false, page_rule: false, restricted: false }]);
  expect(out.exact[0]).toMatchObject({ page_rule: true });
  expect(out.folder[0]).toMatchObject({ page_rule: false, restricted: true });
  expect(out.pending[0]).toMatchObject({ page_rule: false, restricted: true });
  expect(out.other[0]).toMatchObject({ page_rule: false, restricted: false });
  expect(out.otherSource[0]).toMatchObject({ restricted: false }); // another source's rule does not restrict this source
  return out;
}));

parityTest('listHeldMoveRows lists a holding page\'s live held rows and listStruckHeldRows its struck ones, keyed by page and entity', { methods: ['listHeldMoveRows', 'listStruckHeldRows', 'expireFact', 'detachFenceRowFacts'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage(HOLDING, note('Held'));
  await e.putPage(HOLDING, note('Held elsewhere'), { sourceId: 'other' });
  await e.putPage('people/a', note('A'));
  let row = 0;
  const held = (text: string, entity: string, extra: Record<string, unknown> = {}, sourceId = SRC) =>
    fenced(e, [{ fact: text, row_num: ++row, source_markdown_slug: HOLDING, entity_slug: entity, visibility: 'private', ...extra }], sourceId).then(ids => ids[0]!);
  const liveA = await held('live for a', 'people/a', { valid_from: new Date('2026-02-03T00:00:00Z'), confidence: 0.7 });
  const liveB = await held('live for b', 'people/b', { kind: 'preference', notability: 'high', context: 'ctx' });
  const struckOnce = await held('struck once', 'people/a');
  const struckOther = await held('struck for b', 'people/b');
  const detached = await held('struck then detached', 'people/a');
  expect(await e.expireFact(struckOnce)).toBe(true);
  expect(await e.expireFact(struckOther)).toBe(true);
  expect(await e.expireFact(detached)).toBe(true);
  expect(await e.detachFenceRowFacts(SRC, HOLDING, 5)).toEqual([detached]); // a detached row has no row number: it is no struck held row
  // Not held rows: a row of the holding page itself, no row number, a dimension, another source, another page's fence.
  await held('about the holding page', HOLDING);
  await fenced(e, [{ fact: 'on another page', row_num: 1, source_markdown_slug: 'people/a', entity_slug: 'people/a' }]);
  await fenced(e, [{ fact: 'a slot', row_num: ++row, source_markdown_slug: HOLDING, entity_slug: 'people/a', dimension: 'city', value: 'Paris' }]);
  await fenced(e, [{ fact: 'no row number', source_markdown_slug: HOLDING, entity_slug: 'people/a' }]);
  await held('in another source', 'people/a', {}, 'other');
  const name = namer({ liveA, liveB, struckOnce, struckOther, detached });
  const live = (await e.listHeldMoveRows(SRC)).map(r => ({ ...r, id: name(r.id) }));
  const struck = await e.listStruckHeldRows(SRC);
  const out = { live, struck, otherLive: (await e.listHeldMoveRows('other')).map(r => r.fact), otherStruck: await e.listStruckHeldRows('other'), none: await e.listHeldMoveRows('nowhere') };
  expect(live.map(r => `${r.entity_slug}:${r.fact}:${r.from_slug}:${r.page_exists}`)).toEqual(['people/a:live for a:memory/unattributed:true', 'people/b:live for b:memory/unattributed:true']);
  expect(struck.map(r => `${r.entity_slug}:${r.fact}:${r.row_num}`)).toEqual(['people/a:struck once:3', 'people/b:struck for b:4']); // one per page and row number, in row order
  expect(out.otherLive).toEqual(['in another source']);
  expect(out.otherStruck).toEqual([]);
  return out;
}));

parityTest('the held rows of a nested holding page and a soft-deleted holding page are listed in byte order by page, entity and id', { methods: ['listHeldMoveRows', 'listStruckHeldRows', 'softDeletePage', 'expireFact'] }, tracked(async (e) => {
  const NESTED = 'members/ann/memory/unattributed';
  const GONE = 'archive/memory/unattributed';
  for (const slug of [HOLDING, NESTED, GONE]) await e.putPage(slug, note('Held', {}, 'note'));
  let row = 0;
  const held = async (text: string, page: string, entity: string) => (await fenced(e, [{ fact: text, row_num: ++row, source_markdown_slug: page, entity_slug: entity, visibility: 'private' }]))[0]!;
  await held('top for z', HOLDING, 'people/z');
  await held('nested for a', NESTED, 'people/a');
  await held('top for a, first', HOLDING, 'people/a');
  await held('top for a, second', HOLDING, 'people/a');
  await held('gone for m', GONE, 'people/m');
  expect(await e.expireFact(await held('struck on nested', NESTED, 'people/a'))).toBe(true);
  await held('on an ordinary page', 'people/a', 'people/a'); // not a holding page
  await held('about a nested holding page', HOLDING, NESTED); // the entity is itself a holding page
  await e.softDeletePage(GONE); // a deleted holding page still holds its rows
  const live = (await e.listHeldMoveRows(SRC)).map(r => `${r.from_slug}|${r.entity_slug}|${r.fact}|${r.page_exists}`);
  const struck = (await e.listStruckHeldRows(SRC)).map(r => `${r.from_slug}|${r.entity_slug}|${r.fact}`);
  expect(live).toEqual([
    'archive/memory/unattributed|people/m|gone for m|true', 'members/ann/memory/unattributed|people/a|nested for a|true',
    'memory/unattributed|people/a|top for a, first|true', 'memory/unattributed|people/a|top for a, second|true', 'memory/unattributed|people/z|top for z|true',
  ]);
  expect(struck).toEqual(['members/ann/memory/unattributed|people/a|struck on nested']);
  return { live, struck };
}));

parityTest('readHeldRowVisibility says whether every reader can read a live page, null for none, and reads only the asked source', { methods: ['readHeldRowVisibility', 'softDeletePage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/open', note('Open'));
  await e.putPage('people/private', note('Private', { visibility: 'private' }));
  await e.putPage('people/readers', note('Readers', { readable_by: ['member:ann'] }));
  await e.putPage('people/alias', note('Alias', { access: 'confidential' }));
  await e.putPage('people/atom', note('Atom', {}, 'atom'));
  await e.putPage('people/gone', note('Gone'));
  await e.softDeletePage('people/gone');
  await e.putPage('people/open', note('Open elsewhere', { visibility: 'private' }), { sourceId: 'other' });
  const out = {
    open: await e.readHeldRowVisibility(SRC, 'people/open'), private: await e.readHeldRowVisibility(SRC, 'people/private'), readers: await e.readHeldRowVisibility(SRC, 'people/readers'),
    alias: await e.readHeldRowVisibility(SRC, 'people/alias'), atom: await e.readHeldRowVisibility(SRC, 'people/atom'), gone: await e.readHeldRowVisibility(SRC, 'people/gone'),
    none: await e.readHeldRowVisibility(SRC, 'people/none'), otherSource: await e.readHeldRowVisibility('other', 'people/open'), nowhere: await e.readHeldRowVisibility('other', 'people/readers'),
  };
  expect(out).toMatchObject({ open: { visible: true }, private: { visible: false }, readers: { visible: false }, gone: null, none: null, otherSource: { visible: false }, nowhere: null });
  return out;
}));

parityTest('readHeldConfigValue reads one config row, null when unset, and an empty value stays empty', { methods: ['readHeldConfigValue', 'setConfig'] }, tracked(async (e) => {
  await e.setConfig('sync.write_through', 'false');
  await e.setConfig('sync.empty_value', '');
  const out = { set: await e.readHeldConfigValue('sync.write_through'), empty: await e.readHeldConfigValue('sync.empty_value'), unset: await e.readHeldConfigValue('sync.never_set') };
  expect(out).toEqual({ set: 'false', empty: '', unset: null });
  return out;
}));

parityTest('readHeldPageLocation reads a live page\'s file path and URI, null for a deleted or missing page, with or without a time bound', { methods: ['readHeldPageLocation', 'softDeletePage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/file', note('File'));
  await setPageOrigin(e, b, 'people/file', { sourceId: SRC, sourcePath: 'people/file.md', sourceUri: 'file:///repo/people/file.md' });
  await e.putPage('people/db-only', note('Db'));
  await e.putPage('people/gone', note('Gone'));
  await setPageOrigin(e, b, 'people/gone', { sourceId: SRC, sourcePath: 'people/gone.md' });
  await e.softDeletePage('people/gone');
  const out = {
    file: await e.readHeldPageLocation(SRC, 'people/file'), dbOnly: await e.readHeldPageLocation(SRC, 'people/db-only'), gone: await e.readHeldPageLocation(SRC, 'people/gone'),
    none: await e.readHeldPageLocation(SRC, 'people/none'), otherSource: await e.readHeldPageLocation('other', 'people/file'), bounded: await e.readHeldPageLocation(SRC, 'people/file', { timeoutMs: 30_000 }),
  };
  expect(out.file).toEqual({ source_path: 'people/file.md', source_uri: 'file:///repo/people/file.md' });
  expect(out.dbOnly).toEqual({ source_path: null, source_uri: null });
  expect([out.gone, out.none, out.otherSource]).toEqual([null, null, null]);
  expect(out.bounded).toEqual(out.file);
  return out;
}));

parityTest('readHeldVersionsEdited reads the segmented versions a held-fact move did not edit, 0 when none was recorded', { methods: ['readHeldVersionsEdited'] }, tracked(async (e, b) => {
  const KEYS = ['principal:local_cli:parity-writer', 'brain'];
  const TOKEN = 'c0000000-0000-4000-8000-0000000000c1';
  const native = b === 'rust' ? (e as unknown as RustEngine).openStore('readHeldVersionsEdited').brain : e;
  const source = native === e ? await e.readSourceMembership(SRC) : await native.readSourceState(SRC);
  const request = async (requestId: string, outcome?: unknown) => {
    await native.lockPersistenceCounters(KEYS);
    const row = await native.insertWriteRequest({
      principalKind: 'local_cli', principalId: 'parity-writer', requestId, operation: 'put_page', sourceId: SRC, sourceIncarnation: source!.incarnation, pageId: null, slug: 'notes/a',
      worktreeId: null, topologyGeneration: null, digest: 'd'.repeat(64), intent: { kind: 'put_page', slug: 'notes/a' }, authority: { scopes: ['write'] }, intentBytes: 100,
      terminalReservation: 4096, targetKind: 'page', protocolVersion: 1, admitterVersion: 'parity', admitterHostId: null, counterKeys: KEYS, clientRequestId: null, state: 'queued', deferredRefreshId: null,
    });
    if (outcome === undefined) return;
    if (b === 'rust') await native.stampWriteClaim({ id: row.id, token: TOKEN, leaseMs: 60_000, phaseJson: JSON.stringify({ phase: 'parity' }) });
    else await native.stampWriteClaim(row.id, TOKEN, 60_000, JSON.stringify({ phase: 'parity' }));
    await native.completeWriteRow({
      id: row.id, state: 'committed', outcome, errorCode: null, errorMessage: null, consumerVersion: 'parity', consumerHostId: null, errorDetail: null,
      resultBytes: 1200, counterKeys: KEYS, intentBytes: 100, retainedBytes: 1500, terminalReservation: 4096, probePurges: false,
    });
  };
  const EDITED = 'b0000000-0000-4000-8000-0000000000b1';
  const QUEUED = 'b0000000-0000-4000-8000-0000000000b2';
  const EMPTY = 'b0000000-0000-4000-8000-0000000000b3';
  await request(EDITED, { held_versions_edited: { segmented_versions_not_edited: 3 } });
  await request(QUEUED);
  await request(EMPTY, { held_versions_edited: {} });
  const out = {
    edited: await e.readHeldVersionsEdited(EDITED), queued: await e.readHeldVersionsEdited(QUEUED), emptyMark: await e.readHeldVersionsEdited(EMPTY),
    unknown: await e.readHeldVersionsEdited('b0000000-0000-4000-8000-0000000000ff'),
  };
  expect(out).toEqual({ edited: 3, queued: 0, emptyMark: 0, unknown: 0 });
  return out;
}));

parityTest('the held and fence reads answer on a transaction handle as they do on the root engine', { methods: ['transaction', 'readFenceRowOccupant', 'readFenceRowNumHint', 'listFenceRowSupersession', 'listHeldMoveRows', 'listStruckHeldRows', 'readHeldConfigValue', 'readHeldRowVisibility', 'listFactHoldingRefs'] }, tracked(async (e) => {
  await e.putPage(HOLDING, note('Held'));
  await e.putPage('people/a', note('A'));
  await e.setConfig('sync.write_through', 'true');
  const [live, struck] = await fenced(e, [
    { fact: 'live held', row_num: 1, source_markdown_slug: HOLDING, entity_slug: 'people/a', visibility: 'private' },
    { fact: 'struck held', row_num: 2, source_markdown_slug: HOLDING, entity_slug: 'people/a', visibility: 'private' },
  ]);
  expect(await e.expireFact(struck!)).toBe(true);
  const name = namer({ live: live!, struck: struck! });
  const read = async (engine: BrainEngine) => ({
    occupant: name(await engine.readFenceRowOccupant(SRC, HOLDING, 1)), hint: await engine.readFenceRowNumHint(SRC, HOLDING),
    supersession: (await engine.listFenceRowSupersession(SRC, HOLDING)).map(r => `${name(r.id)}:${Number(r.row_num)}`).sort(),
    held: (await engine.listHeldMoveRows(SRC)).map(r => name(r.id)), struck: (await engine.listStruckHeldRows(SRC)).map(r => `${r.row_num}:${r.fact}`),
    config: await engine.readHeldConfigValue('sync.write_through'), visible: await engine.readHeldRowVisibility(SRC, 'people/a'),
    refs: (await engine.listFactHoldingRefs([live!, struck!])).map(r => `${name(r.id)}:${r.slug}`).sort(),
  });
  const root = await read(e);
  const inside = await e.transaction(async tx => read(tx));
  expect(inside).toEqual(root);
  expect(root).toMatchObject({ occupant: 'live', hint: 2, held: ['live'], struck: ['2:struck held'], config: 'true', visible: { visible: true } });
  return { root, inside };
}));

parityTest('the fence reads on a transaction handle see the transaction\'s own uncommitted row (master read them on the transaction)', { methods: ['transaction', 'readFenceRowOccupant', 'readFenceRowNumHint', 'listFenceRowSupersession'] }, tracked(async (e) => {
  await e.putPage(HOLDING, note('Held'));
  const [first] = await fenced(e, [{ fact: 'committed row', row_num: 1, source_markdown_slug: HOLDING, entity_slug: null, visibility: 'private' }]);
  let inside: Record<string, unknown> = {};
  const seen = await e.transaction(async tx => {
    const [second] = await fenced(tx, [{ fact: 'uncommitted row', row_num: 2, source_markdown_slug: HOLDING, entity_slug: null, visibility: 'private' }]);
    const name = namer({ first, second });
    inside = {
      occupantOfNew: name(await tx.readFenceRowOccupant(SRC, HOLDING, 2)), hint: await tx.readFenceRowNumHint(SRC, HOLDING),
      supersession: (await tx.listFenceRowSupersession(SRC, HOLDING)).map(r => `${name(r.id)}:${Number(r.row_num)}`).sort(),
    };
    return inside;
  });
  expect(seen).toEqual({ occupantOfNew: 'second', hint: 2, supersession: ['first:1', 'second:2'] });
  const after = { occupant: await e.readFenceRowOccupant(SRC, HOLDING, 2) !== null, hint: await e.readFenceRowNumHint(SRC, HOLDING) };
  expect(after).toEqual({ occupant: true, hint: 2 });
  return { inside, after };
}));

// ---------------------------------------------------------------------------------------------------------------------
// 7.2 claim conflicts, sources, entity pages, contested proposals
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listClaimConflictPairs and countClaimConflictPairs find the active same-slot claims with different values, newest over oldest, capped', { methods: ['listClaimConflictPairs', 'countClaimConflictPairs'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const claim = (text: string, value: number, extra: Record<string, unknown> = {}, sourceId = SRC) =>
    fact(e, text, { entity_slug: 'companies/acme', source: 'mcp:remember', claim_metric: 'arr', claim_value: value, claim_unit: 'usd', claim_period: 'annual', valid_from: new Date('2026-03-01T00:00:00Z'), ...extra }, sourceId);
  const oldest = await claim('ARR is 10', 10, { valid_from: new Date('2026-01-10T00:00:00Z') });
  const newer = await claim('ARR is 12', 12, { valid_from: new Date('2026-02-10T00:00:00Z') });
  const newest = await claim('ARR is 15', 15);
  const sameValue = await claim('ARR is also 12', 12, { valid_from: new Date('2026-02-11T00:00:00Z') });
  const priorYear = await claim('ARR was 7', 7, { valid_from: new Date('2025-02-10T00:00:00Z') });
  const otherMetric = await claim('Churn is 3', 3, { claim_metric: 'churn' });
  const audit = await claim('audit ARR 99', 99, { source: AUDIT_ROW_SOURCES[0] });
  const gone = await claim('ARR was 11', 11, { valid_from: new Date('2026-02-12T00:00:00Z') });
  expect(await e.expireFact(gone)).toBe(true);
  const privatePair = await claim('private ARR 1', 1, { visibility: 'private' });
  const away = await claim('away ARR 5', 5, {}, 'other');
  const name = namer({ oldest, newer, newest, sameValue, priorYear, otherMetric, audit, gone, privatePair, away });
  const view = (list: Array<Record<string, unknown>>) => list.map(r => `${name(r.new_fact_id)}>${name(r.old_fact_id)}`);
  const audits = [...AUDIT_ROW_SOURCES];
  const listed = await e.listClaimConflictPairs(SRC, audits, 50);
  const pairs = view(listed);
  expect(pairs.slice(0, 5)).toEqual(['newer>oldest', 'newest>oldest', 'newest>newer', 'newest>sameValue', 'sameValue>oldest']);
  const capped = view(await e.listClaimConflictPairs(SRC, audits, 2));
  expect(capped).toEqual(pairs.slice(0, 2));
  const counted = await e.countClaimConflictPairs(SRC, audits);
  expect(Number(counted?.n)).toBe(pairs.length);
  const withAudit = view(await e.listClaimConflictPairs(SRC, [], 50));
  const countWithAudit = await e.countClaimConflictPairs(SRC, []);
  expect(withAudit.length).toBeGreaterThan(pairs.length); // the audit-source claim pairs only when the lane does not exclude it
  expect(Number(countWithAudit?.n)).toBe(withAudit.length);
  const otherSource = view(await e.listClaimConflictPairs('other', audits, 50));
  const otherCount = await e.countClaimConflictPairs('nowhere', audits);
  expect(otherSource).toEqual([]);
  return {
    pairs, capped, counted: Number(counted?.n), withAudit, countWithAudit: Number(countWithAudit?.n), otherSource, otherCount: Number(otherCount?.n),
    rows: listed.map(r => ({ ...r, new_fact_id: name(r.new_fact_id), old_fact_id: name(r.old_fact_id) })),
  };
}));

parityTest('listClaimConflictPairs buckets claims by cadence, keeps owned pages apart and leaves out the pairs a proposal covers', { methods: ['listClaimConflictPairs', 'countClaimConflictPairs', 'insertDecideProposal'] }, tracked(async (e, b) => {
  const claim = (text: string, entity: string, value: number, from: string, extra: Record<string, unknown> = {}) =>
    fact(e, text, { entity_slug: entity, source: 'mcp:remember', claim_metric: 'arr', claim_value: value, claim_unit: 'usd', valid_from: new Date(from), ...extra });
  const filed = async (text: string, entity: string, value: number, slug: string, rowNum: number) =>
    (await fenced(e, [{ fact: text, entity_slug: entity, claim_metric: 'arr', claim_value: value, claim_unit: 'usd', claim_period: 'annual', source_markdown_slug: slug, row_num: rowNum, valid_from: new Date('2026-03-01T00:00:00Z') }]))[0]!;
  const dayA = await claim('day a', 'companies/day', 1, '2026-03-01T00:30:00Z');
  const dayB = await claim('day b', 'companies/day', 2, '2026-03-01T23:30:00Z');
  const dayC = await claim('day c', 'companies/day', 3, '2026-03-02T00:30:00Z');
  const weekA = await claim('week a', 'companies/week', 1, '2026-03-02T09:00:00Z', { claim_period: 'weekly' });
  const weekB = await claim('week b', 'companies/week', 2, '2026-03-05T09:00:00Z', { claim_period: 'weekly' });
  const weekC = await claim('week c', 'companies/week', 3, '2026-03-09T09:00:00Z', { claim_period: 'weekly' });
  const yearA = await claim('year a', 'companies/year', 1, '2024-12-30T09:00:00Z', { claim_period: 'weekly' });
  const yearB = await claim('year b', 'companies/year', 2, '2025-01-02T09:00:00Z', { claim_period: 'weekly' });
  const monthA = await claim('month a', 'companies/month', 1, '2026-03-01T09:00:00Z', { claim_period: 'monthly' });
  const monthB = await claim('month b', 'companies/month', 2, '2026-03-31T09:00:00Z', { claim_period: 'monthly' });
  const monthC = await claim('month c', 'companies/month', 3, '2026-04-01T09:00:00Z', { claim_period: 'monthly' });
  const quarterA = await claim('quarter a', 'companies/quarter', 1, '2026-01-05T09:00:00Z', { claim_period: 'quarterly' });
  const quarterB = await claim('quarter b', 'companies/quarter', 2, '2026-03-25T09:00:00Z', { claim_period: 'quarterly' });
  const quarterC = await claim('quarter c', 'companies/quarter', 3, '2026-04-02T09:00:00Z', { claim_period: 'quarterly' });
  // An owned memory page keeps its claims apart from any other page's, and pairs the claims of the same page.
  const aliceA = await filed('alice a', 'companies/owned', 1, 'memory/members/alice', 1);
  const aliceB = await filed('alice b', 'companies/owned', 2, 'memory/members/alice', 2);
  const bobA = await filed('bob a', 'companies/owned', 3, 'memory/members/bob', 1);
  const plainA = await filed('plain a', 'companies/plain', 1, 'notes/one', 1);
  const plainB = await filed('plain b', 'companies/plain', 2, 'notes/two', 1);
  // A decide proposal covers a pair in any status; a pending supersede proposal covers its pair; a rejected one does not.
  const decided = [await claim('decided a', 'companies/decided', 1, '2026-03-01T01:00:00Z'), await claim('decided b', 'companies/decided', 2, '2026-03-01T02:00:00Z')];
  const pending = [await claim('pending a', 'companies/pending', 1, '2026-03-01T01:00:00Z'), await claim('pending b', 'companies/pending', 2, '2026-03-01T02:00:00Z')];
  const rejected = [await claim('rejected a', 'companies/rejected', 1, '2026-03-01T01:00:00Z'), await claim('rejected b', 'companies/rejected', 2, '2026-03-01T02:00:00Z')];
  expect(await e.insertDecideProposal({
    source_id: SRC, sweep_id: 'claim_conflicts:parity', pair_index: 0, new_fact_id: decided[1]!, old_fact_id: decided[0]!,
    direction: 'new_supersedes_old', p_supersede: 0.9, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'model-a',
  })).not.toBeNull();
  const supersede = (older: number, newer: number): NewTrustProposal => ({ action: 'supersede_fact', sourceId: SRC, target: { table: 'facts', id: older }, related: { table: 'facts', id: newer }, before: { trust_tier: 'operator_curated' }, proposer: 'parity' });
  await trustProposal(e, b, supersede(pending[0]!, pending[1]!));
  await moveProposal(e, b, (await trustProposal(e, b, supersede(rejected[0]!, rejected[1]!))).id, 'rejected');
  const name = namer({ dayA, dayB, dayC, weekA, weekB, weekC, yearA, yearB, monthA, monthB, monthC, quarterA, quarterB, quarterC, aliceA, aliceB, bobA, plainA, plainB,
    decidedA: decided[0]!, decidedB: decided[1]!, pendingA: pending[0]!, pendingB: pending[1]!, rejectedA: rejected[0]!, rejectedB: rejected[1]! });
  const list = await e.listClaimConflictPairs(SRC, [...AUDIT_ROW_SOURCES], 100);
  const pairs = list.map(r => ({ pair: `${name(r.new_fact_id)}>${name(r.old_fact_id)}`, bucket: r.bucket, new: r.new_value, old: r.old_value, entity: r.entity_slug }));
  const counted = Number((await e.countClaimConflictPairs(SRC, [...AUDIT_ROW_SOURCES]))?.n);
  expect(counted).toBe(pairs.length);
  const byPair = new Map(pairs.map(p => [p.pair, p.bucket]));
  expect(byPair.get('dayB>dayA')).toBe('2026-03-01');
  expect(byPair.get('weekB>weekA')).toBe('2026-W10');
  expect(byPair.get('yearB>yearA')).toBe('2025-W01');
  expect(byPair.get('monthB>monthA')).toBe('2026-03');
  expect(byPair.get('quarterB>quarterA')).toBe('2026-Q1');
  for (const absent of ['dayC>dayB', 'weekC>weekB', 'monthC>monthB', 'quarterC>quarterB', 'bobA>aliceA', 'aliceB>bobA', 'decidedB>decidedA', 'pendingB>pendingA']) expect(byPair.has(absent), absent).toBe(false);
  for (const present of ['aliceB>aliceA', 'plainB>plainA', 'rejectedB>rejectedA']) expect(byPair.has(present), present).toBe(true);
  return { pairs, counted };
}));

parityTest('listUnarchivedSourceRows and listAllUnarchivedSourceIds list the sources that are not archived, by id', { methods: ['listUnarchivedSourceRows', 'listAllUnarchivedSourceIds'] }, tracked(async (e, b) => {
  const before = { rows: await e.listUnarchivedSourceRows(), ids: await e.listAllUnarchivedSourceIds() };
  expect(before.rows).toEqual([{ id: 'default' }]);
  await createSource(e, b, 'zeta');
  await createSource(e, b, 'alpha');
  await createSource(e, b, 'retired');
  await archiveSource(e, b, 'retired');
  const rows = await e.listUnarchivedSourceRows();
  const ids = await e.listAllUnarchivedSourceIds();
  expect(rows.map(r => r.id)).toEqual(['alpha', 'default', 'zeta']); // ids that sort the same in byte order and en_US
  expect(ids).toEqual(rows);
  return { before, rows, ids };
}));

parityTest('readLiveFactEntityPage reads one live page of the source, none for a deleted, missing or other-source page, and none under the floor for a private one', { methods: ['readLiveFactEntityPage', 'softDeletePage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/dana-example', note('Dana Example', {}, 'person'));
  await e.putPage('people/erin-example', note('Erin Example', {}, 'person'));
  await e.putPage('people/fred-example', note('Fred Example', { visibility: 'private' }, 'person'));
  await e.putPage('companies/globex-example', note('Globex Example', {}, 'company'));
  await e.putPage('people/hana-example', note('Hana Example', {}, 'person'), { sourceId: 'other' });
  await e.softDeletePage('people/erin-example');
  const out: Record<string, unknown> = {};
  for (const slug of ['people/dana-example', 'people/erin-example', 'people/fred-example', 'companies/globex-example', 'people/missing']) {
    out[slug] = { open: await e.readLiveFactEntityPage(SRC, slug), floor: await e.readLiveFactEntityPage(SRC, slug, true), noFloor: await e.readLiveFactEntityPage(SRC, slug, false) };
  }
  out.otherSource = await e.readLiveFactEntityPage('other', 'people/dana-example');
  out.otherHana = { open: await e.readLiveFactEntityPage('other', 'people/hana-example'), inDefault: await e.readLiveFactEntityPage(SRC, 'people/hana-example') };
  expect(out['people/dana-example']).toEqual({ open: { slug: 'people/dana-example', type: 'person' }, floor: { slug: 'people/dana-example', type: 'person' }, noFloor: { slug: 'people/dana-example', type: 'person' } });
  expect(out['companies/globex-example']).toMatchObject({ open: { slug: 'companies/globex-example', type: 'company' } });
  expect(out['people/erin-example']).toEqual({ open: null, floor: null, noFloor: null });
  expect(out['people/missing']).toEqual({ open: null, floor: null, noFloor: null });
  expect(out['people/fred-example']).toEqual({ open: { slug: 'people/fred-example', type: 'person' }, floor: null, noFloor: { slug: 'people/fred-example', type: 'person' } });
  expect(out.otherSource).toBeNull();
  expect(out.otherHana).toEqual({ open: { slug: 'people/hana-example', type: 'person' }, inDefault: null });
  return out;
}));

parityTest('listContestedProposalPairs lists the pending proposals naming a fact, both facts readable under the policy, in proposal order', { methods: ['listContestedProposalPairs', 'insertDecideProposal', 'transitionDecideProposal', 'expireFact'] }, tracked(async (e) => {
  await e.putPage('notes/hidden', note('Hidden', { visibility: 'private' }));
  const plain = async (rows: Array<[string, string, Record<string, unknown>?]>) => {
    const ids = new Map<string, number>();
    for (const [text, visibility, extra] of rows) ids.set(text, await fact(e, text, { entity_slug: 'people/a', visibility, ...extra }));
    return ids;
  };
  const ids = await plain([
    ['a world new', 'world'], ['b world old', 'world'], ['c private new', 'private'], ['d world old', 'world'], ['g gone new', 'world'], ['h world old', 'world'],
    ['i settled new', 'world'], ['j world old', 'world'], ['k lapsed new', 'world', { valid_until: LONG_AGO }], ['l world old', 'world'],
  ]);
  const [onHidden] = await fenced(e, [{ fact: 'e world new on a private page', entity_slug: 'people/a', source_markdown_slug: 'notes/hidden', row_num: 1 }]);
  ids.set('e world new on a private page', onHidden!);
  ids.set('f world old', await fact(e, 'f world old', { entity_slug: 'people/a', visibility: 'world' }));
  expect(await e.expireFact(ids.get('g gone new')!)).toBe(true);
  const pairs: Array<[string, string]> = [['a world new', 'b world old'], ['c private new', 'd world old'], ['e world new on a private page', 'f world old'], ['g gone new', 'h world old'], ['i settled new', 'j world old'], ['k lapsed new', 'l world old']];
  const proposalIds: number[] = [];
  for (const [i, [n, o]] of pairs.entries()) {
    const id = await e.insertDecideProposal({ source_id: SRC, sweep_id: 'sweep-1', pair_index: i, new_fact_id: ids.get(n)!, old_fact_id: ids.get(o)!, direction: 'new_supersedes_old', p_supersede: 0.9, threshold: 0.8, proposal_floor: 0.5, model_resolved: 'model-a' });
    expect(id).not.toBeNull();
    proposalIds.push(id!);
  }
  expect(await e.transitionDecideProposal(proposalIds[4]!, 'pending', 'rejected')).toBe(true); // a settled proposal is not contested
  const name = namer(Object.fromEntries(ids));
  const proposalName = namer(Object.fromEntries(proposalIds.map((id, i) => [`p${i}`, id])));
  const read = async (all: string[], policy: Parameters<BrainEngine['listContestedProposalPairs']>[1]) =>
    (await e.listContestedProposalPairs(all.map(n => ids.get(n)!), policy)).map(r => ({ proposal: proposalName(r.id), delivered: name(r.delivered), new: name(r.new_fact_id), old: name(r.old_fact_id) }));
  const everything = [...ids.keys()];
  const out = {
    local: await read(everything, { remote: false, excludePrivate: false }),
    remote: await read(everything, { remote: true, excludePrivate: false }),
    floor: await read(everything, { remote: false, excludePrivate: true }),
    trusted: await read(everything, { remote: false, excludePrivate: false, eligibility: { floor: 'external_untrusted' } }),
    tooHigh: await read(everything, { remote: false, excludePrivate: false, eligibility: { floor: 'user_confirmed' } }),
    byOld: await read(['b world old'], { remote: false, excludePrivate: false }),
    none: await read([], { remote: false, excludePrivate: false }),
  };
  expect(out.local.map(r => r.new)).toEqual(['a world new', 'a world new', 'c private new', 'c private new', 'e world new on a private page', 'e world new on a private page']); // the settled, expired and lapsed pairs are not contested
  expect(out.remote.map(r => r.new)).not.toContain('c private new');
  expect(out.floor.map(r => r.new)).not.toContain('e world new on a private page');
  expect(out.byOld).toEqual([{ proposal: 'p0', delivered: 'b world old', new: 'a world new', old: 'b world old' }]);
  expect(out.none).toEqual([]);
  expect(out.tooHigh).toEqual([]);
  return out;
}));

// ---------------------------------------------------------------------------------------------------------------------
// 7.3 recall reads
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listFactSourcePages names the live page each fact was written on, never the fact\'s own entity page or a deleted or missing page', { methods: ['listFactSourcePages', 'softDeletePage'] }, tracked(async (e) => {
  await e.putPage('notes/acme-example-notes', note('Acme example notes'));
  await e.putPage('conversations/orchard-call', note('Orchard call', {}, 'conversation'));
  await e.putPage('conversations/orchard-self', note('Orchard self chat', {}, 'conversation'));
  await e.putPage('notes/removed', note('Removed'));
  const [onNotes, onCall, ownPage, onRemoved, onMissing] = await fenced(e, [
    { fact: 'on the notes page', entity_slug: 'orchard', source_markdown_slug: 'notes/acme-example-notes', row_num: 1 },
    { fact: 'on the call page', entity_slug: 'orchard', source_markdown_slug: 'conversations/orchard-call', row_num: 1 },
    { fact: 'on its own entity page', entity_slug: 'conversations/orchard-self', source_markdown_slug: 'conversations/orchard-self', row_num: 1 },
    { fact: 'on a deleted page', entity_slug: 'orchard', source_markdown_slug: 'notes/removed', row_num: 1 },
    { fact: 'on a missing page', entity_slug: 'orchard', source_markdown_slug: 'notes/never-existed', row_num: 1 },
  ]);
  const unfiled = await fact(e, 'filed on no page', { entity_slug: 'orchard' });
  await e.softDeletePage('notes/removed');
  const pageIds = { notes: Number((await e.getPage('notes/acme-example-notes'))!.id), call: Number((await e.getPage('conversations/orchard-call'))!.id) };
  const name = namer({ onNotes: onNotes!, onCall: onCall!, ownPage: ownPage!, onRemoved: onRemoved!, onMissing: onMissing!, unfiled });
  const pageName = namer({ notes: pageIds.notes, call: pageIds.call });
  const asked = [onNotes!, onCall!, ownPage!, onRemoved!, onMissing!, unfiled, 987_654_321];
  const rows = sorted((await e.listFactSourcePages(asked)).map(r => ({ ...r, id: name(r.id), page_id: pageName(r.page_id) })), r => String(r.id));
  const out = { rows, one: (await e.listFactSourcePages([onCall!])).map(r => r.slug), none: await e.listFactSourcePages([]), missingOnly: await e.listFactSourcePages([987_654_321]) };
  expect(rows.map(r => `${r.id}:${r.slug}:${r.title}:${r.type}`)).toEqual(['onCall:conversations/orchard-call:Orchard call:conversation', 'onNotes:notes/acme-example-notes:Acme example notes:note']);
  expect(out.one).toEqual(['conversations/orchard-call']);
  expect({ none: out.none, missingOnly: out.missingOnly }).toEqual({ none: [], missingOnly: [] });
  return out;
}));

parityTest('listFactHoldingRefs names each fact\'s source, holding page and entity, and an unknown id adds nothing', { methods: ['listFactHoldingRefs'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const [filed, noEntity] = await fenced(e, [
    { fact: 'filed on a page', entity_slug: 'people/alice-example', source_markdown_slug: 'meetings/harbor', row_num: 1 },
    { fact: 'filed without an entity', source_markdown_slug: 'notes/loose', row_num: 1 },
  ]);
  const unfiled = await fact(e, 'unfiled', { entity_slug: 'people/alice-example' });
  const [elsewhere] = await fenced(e, [{ fact: 'in another source', entity_slug: 'people/bob-example', source_markdown_slug: 'meetings/other', row_num: 1 }], 'other');
  const name = namer({ filed: filed!, noEntity: noEntity!, unfiled, elsewhere: elsewhere! });
  const refs = async (ids: number[]) => sorted((await e.listFactHoldingRefs(ids)).map(r => ({ ...r, id: name(r.id) })), r => String(r.id));
  const out = {
    all: await refs([filed!, noEntity!, unfiled, elsewhere!, 999_999]), repeated: await refs([filed!, filed!]), onlyUnknown: await refs([999_999]), none: await e.listFactHoldingRefs([]),
  };
  expect(out.all).toEqual([
    { id: 'elsewhere', source_id: 'other', slug: 'meetings/other', entity_slug: 'people/bob-example' },
    { id: 'filed', source_id: SRC, slug: 'meetings/harbor', entity_slug: 'people/alice-example' },
    { id: 'noEntity', source_id: SRC, slug: 'notes/loose', entity_slug: null },
    { id: 'unfiled', source_id: SRC, slug: null, entity_slug: 'people/alice-example' },
  ]);
  expect(out.repeated).toHaveLength(1);
  expect({ onlyUnknown: out.onlyUnknown, none: out.none }).toEqual({ onlyUnknown: [], none: [] });
  return out;
}));

parityTest('listTypedClaimFactsAtPages returns the typed-claim facts held on the named pages about the named entities', { methods: ['listTypedClaimFactsAtPages'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const claim = (text: string, page: string, entity: string, extra: Record<string, unknown> = {}) => ({
    fact: text, entity_slug: entity, source_markdown_slug: page, row_num: 1, claim_metric: 'revenue', claim_value: 10, claim_unit: 'usd', claim_period: '2025', ...extra });
  const [older, newer, noPeriod, untyped, otherEntity, otherPage] = await fenced(e, [
    claim('revenue was 10', 'meetings/harbor', 'people/alice-example', { valid_from: new Date('2025-06-01T00:00:00Z') }),
    claim('revenue was 20', 'notes/harbor-revenue', 'people/alice-example', { claim_value: 20, valid_from: new Date('2025-09-01T00:00:00Z') }),
    claim('revenue with no period', 'notes/harbor-revenue', 'people/alice-example', { row_num: 2, claim_period: null }),
    { fact: 'no typed claim', entity_slug: 'people/alice-example', source_markdown_slug: 'meetings/harbor', row_num: 2 },
    claim('about bob', 'meetings/harbor', 'people/bob-example', { row_num: 3 }),
    claim('on another page', 'notes/elsewhere', 'people/alice-example'),
  ]);
  const [inOther] = await fenced(e, [claim('in another source', 'meetings/harbor', 'people/alice-example')], 'other');
  const name = namer({ older: older!, newer: newer!, noPeriod: noPeriod!, untyped: untyped!, otherEntity: otherEntity!, otherPage: otherPage!, inOther: inOther! });
  const view = async (pages: string[], entities: string[]) => sorted((await e.listTypedClaimFactsAtPages(pages, entities)).map(r => ({ ...r, id: name(r.id) })), r => String(r.id));
  const out = {
    both: await view(['meetings/harbor', 'notes/harbor-revenue'], ['people/alice-example']),
    onePage: await view(['meetings/harbor'], ['people/alice-example']),
    twoEntities: await view(['meetings/harbor'], ['people/alice-example', 'people/bob-example']),
    otherEntity: await view(['meetings/harbor', 'notes/harbor-revenue'], ['people/carol-example']),
    noPages: await view([], ['people/alice-example']), noEntities: await view(['meetings/harbor'], []),
  };
  expect(out.both.map(r => `${r.id}:${r.source_id}`)).toEqual(['inOther:other', 'newer:default', 'noPeriod:default', 'older:default']);
  expect(out.onePage.map(r => r.id)).toEqual(['inOther', 'older']);
  expect(out.twoEntities.map(r => r.id)).toEqual(['inOther', 'older', 'otherEntity']);
  expect(out.both.find(r => r.id === 'older')!.valid_from).toBeInstanceOf(Date);
  expect(out.both.find(r => r.id === 'noPeriod')!.claim_period).toBeNull();
  expect([out.otherEntity, out.noPages, out.noEntities]).toEqual([[], [], []]);
  return out;
}));

parityTest('readFactWrittenDates gives each fact the UTC day it is valid from, or was saved when it has no event date; a missing or repeated id adds nothing', { methods: ['readFactWrittenDates'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  const seeds: Array<[string, string | null]> = [
    ['plain', '2026-05-06T12:00:00Z'], ['year-fifty', '0050-03-04T00:00:00Z'], ['late-utc', '2026-12-31T23:30:00Z'], ['early-utc', '2026-01-01T00:30:00Z'], ['undated', null],
  ];
  const ids = new Map<string, number>();
  for (const [i, [id, validFrom]] of seeds.entries()) ids.set(id, (await fenced(e, [{ fact: `budget ledger note ${id}`, source: 'test', source_markdown_slug: 'open/plain', row_num: i + 1, valid_from: validFrom ? new Date(validFrom) : null }]))[0]!);
  ids.set('elsewhere', (await fenced(e, [{ fact: 'in other', source: 'test', source_markdown_slug: 'open/plain', row_num: 1, valid_from: new Date('2025-07-09T12:00:00Z') }], 'other'))[0]!);
  const before = new Date().toISOString().slice(0, 10);
  const name = namer(Object.fromEntries(ids));
  const named = (rows: Array<{ id: number | string; d: string }>) => rows.map(r => ({ fact: name(r.id)!, d: r.d })).sort((x, y) => x.fact.localeCompare(y.fact));
  const every = [...ids.values()];
  const all = named(await e.readFactWrittenDates(every));
  const after = new Date().toISOString().slice(0, 10);
  const undated = all.find(r => r.fact === 'undated')!;
  expect([before, after]).toContain(undated.d); // the save day is the test's own day; a run across UTC midnight may see either
  undated.d = '<save day>';
  const out = {
    all,
    repeated: named(await e.readFactWrittenDates([every[0]!, every[0]!, every[2]!])),
    missing: named(await e.readFactWrittenDates([999_999, ids.get('year-fifty')!])),
    none: await e.readFactWrittenDates([]),
  };
  expect(Object.fromEntries(out.all.map(r => [r.fact, r.d]))).toEqual({
    plain: '2026-05-06', 'year-fifty': '0050-03-04', 'late-utc': '2026-12-31', 'early-utc': '2026-01-01', undated: '<save day>', elsewhere: '2025-07-09' });
  expect(out.repeated).toHaveLength(2);
  expect(out.missing).toEqual([{ fact: 'year-fifty', d: '0050-03-04' }]);
  expect(out.none).toEqual([]);
  return out;
}));

parityTest('listReadablePageSlugs keeps the live pages the read scope admits in the asked source, at most the limit', { methods: ['listReadablePageSlugs', 'softDeletePage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/a', note('A', {}, 'person'));
  await e.putPage('people/b', note('B', {}, 'person'));
  await e.putPage('people/gone', note('Gone', {}, 'person'));
  await e.putPage('people/secret', note('Secret', { visibility: 'private' }, 'person'));
  await e.putPage('people/c', note('C', {}, 'person'), { sourceId: 'other' });
  await e.softDeletePage('people/gone');
  const asked = ['people/gone', 'people/secret', 'people/c', 'people/b', 'people/a', 'people/missing'];
  const out = {
    all: sorted(await e.listReadablePageSlugs(SRC, asked, {}, 10)),
    capped: (await e.listReadablePageSlugs(SRC, asked, {}, 1)).length,
    zeroLimit: await e.listReadablePageSlugs(SRC, asked, {}, 0),
    scopeSourcesIgnored: sorted(await e.listReadablePageSlugs(SRC, asked, { sourceId: 'other', sourceIds: ['other'] }, 10)),
    otherSource: await e.listReadablePageSlugs('other', asked, {}, 10),
    excludePrivate: sorted(await e.listReadablePageSlugs(SRC, asked, { excludePrivate: true }, 10)),
    lowFloor: sorted(await e.listReadablePageSlugs(SRC, ['people/a', 'people/b'], { minTrust: 'external_untrusted' }, 10)),
    highFloor: await e.listReadablePageSlugs(SRC, ['people/a', 'people/b'], { minTrust: 'user_confirmed' }, 10),
    suppressFlagged: sorted(await e.listReadablePageSlugs(SRC, ['people/a', 'people/b'], { suppressFlagged: true }, 10)),
    noSlugs: await e.listReadablePageSlugs(SRC, [], {}, 2),
  };
  expect(out).toEqual({
    all: ['people/a', 'people/b', 'people/secret'], capped: 1, zeroLimit: [], scopeSourcesIgnored: ['people/a', 'people/b', 'people/secret'], otherSource: ['people/c'],
    excludePrivate: ['people/a', 'people/b'], lowFloor: ['people/a', 'people/b'], highFloor: [], suppressFlagged: ['people/a', 'people/b'], noSlugs: [],
  });
  return out;
}));

// ---------------------------------------------------------------------------------------------------------------------
// command-closure reads: reconcile's page rows, the evidence page dates, the entity pages of a fact recall
// ---------------------------------------------------------------------------------------------------------------------

parityTest('listExistingPageFacts lists a page\'s fact rows by row number then id, without a cli row or a struck row that has no row number', { methods: ['listExistingPageFacts', 'expireFact', 'insertFacts'] }, tracked(async (e) => {
  await e.putPage('people/a', note('A', {}, 'person'));
  await e.putPage('people/b', note('B', {}, 'person'));
  const [r2, r1, struck] = await fenced(e, [
    { fact: 'second row', row_num: 2, source_markdown_slug: 'people/a', entity_slug: 'people/a', visibility: 'private', source: 'fence', claim_metric: 'arr', claim_value: 12, claim_unit: 'usd', claim_period: 'annual', context: 'ctx' },
    { fact: 'first row', row_num: 1, source_markdown_slug: 'people/a', entity_slug: 'people/a', visibility: 'world', source: 'fence' },
    { fact: 'struck row', row_num: 3, source_markdown_slug: 'people/a', entity_slug: 'people/a', visibility: 'world', source: 'fence' },
  ]);
  const [cli] = await fenced(e, [{ fact: 'cli row', row_num: 4, source_markdown_slug: 'people/a', entity_slug: 'people/a', source: 'cli:extract-conversation-facts:terminal' }]);
  await fenced(e, [{ fact: 'other page', row_num: 1, source_markdown_slug: 'people/b', entity_slug: 'people/b', source: 'fence' }]);
  const [loose, looseGone] = await fenced(e, [
    { fact: 'unnumbered live', row_num: null, source_markdown_slug: 'people/a', entity_slug: 'people/a', source: 'mcp:remember' },
    { fact: 'unnumbered struck', row_num: null, source_markdown_slug: 'people/a', entity_slug: 'people/a', source: 'mcp:remember' },
  ]);
  expect(await e.expireFact(struck!)).toBe(true);
  expect(await e.expireFact(looseGone!)).toBe(true);
  const name = namer({ r2: r2!, r1: r1!, struck: struck!, cli: cli!, loose: loose!, looseGone: looseGone! });
  const rows = await e.listExistingPageFacts(SRC, 'people/a');
  const view = rows.map(r => ({ id: name(r.id), row_num: r.row_num == null ? null : Number(r.row_num), fact: r.fact, expired: r.expired_at != null, visibility: r.visibility, has_embedding: r.has_embedding,
    metric: r.claim_metric, value: r.claim_value == null ? null : Number(r.claim_value), unit: r.claim_unit, period: r.claim_period, context: r.context, kind: r.kind, validFrom: r.valid_from != null, confidence: Number(r.confidence) }));
  const out = { view, other: (await e.listExistingPageFacts(SRC, 'people/b')).length, none: await e.listExistingPageFacts(SRC, 'people/missing') };
  expect(view.map(r => r.id)).toEqual(['r1', 'r2', 'struck', 'loose']);
  expect(view.find(r => r.id === 'struck')?.expired).toBe(true);
  expect(view.find(r => r.id === 'r2')).toMatchObject({ metric: 'arr', value: 12, unit: 'usd', period: 'annual', context: 'ctx', visibility: 'private' });
  expect(out.other).toBe(1);
  expect(out.none).toEqual([]);
  return out;
}));

parityTest('listPageDateFields reads the frontmatter and import filename of each named page, a deleted page too', { methods: ['listPageDateFields', 'softDeletePage'] }, tracked(async (e) => {
  const a = await e.putPage('notes/a', note('A', { date: '2026-02-03' }));
  const b = await e.putPage('notes/b', note('B'));
  const gone = await e.putPage('notes/gone', note('Gone', { when: 'x' }));
  await e.softDeletePage('notes/gone');
  const rows = await e.listPageDateFields([a.id, b.id, gone.id, 2147483647, 999999]);
  const byId = new Map(rows.map(r => [r.id, r]));
  const out = { slugs: sorted(rows.map(r => r.slug)), a: byId.get(a.id)?.frontmatter, gone: byId.get(gone.id)?.frontmatter, filename: byId.get(a.id)?.import_filename ?? null, none: await e.listPageDateFields([]) };
  expect(out.slugs).toEqual(['notes/a', 'notes/b', 'notes/gone']);
  expect(out.a).toMatchObject({ date: '2026-02-03' });
  expect(out.none).toEqual([]);
  return out;
}));

parityTest('listAdmittedPageDateFields keeps the named live pages the scope admits, and answers a ref listed twice twice', { methods: ['listAdmittedPageDateFields', 'softDeletePage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('notes/a', note('A', { date: '2026-02-03' }));
  await e.putPage('notes/secret', note('Secret', { visibility: 'private' }));
  await e.putPage('notes/gone', note('Gone'));
  await e.putPage('notes/c', note('C', { date: '2026-03-04' }), { sourceId: 'other' });
  await e.softDeletePage('notes/gone');
  const refs = [{ source_id: SRC, slug: 'notes/a' }, { source_id: SRC, slug: 'notes/secret' }, { source_id: SRC, slug: 'notes/gone' }, { source_id: 'other', slug: 'notes/c' }, { source_id: SRC, slug: 'notes/missing' }, { source_id: SRC, slug: 'notes/a' }];
  const view = async (scope: Parameters<typeof e.listAdmittedPageDateFields>[1]) => (await e.listAdmittedPageDateFields(refs, scope)).map(r => `${r.source_id}:${r.slug}`).sort();
  const out = {
    open: await view(undefined), source: await view({ sourceId: 'other' }), listed: await view({ sourceIds: [SRC], sourceId: 'other' }), emptyList: await view({ sourceIds: [], sourceId: 'other' }),
    excludePrivate: await view({ excludePrivate: true }), floor: await view({ minTrust: 'user_confirmed' }), lowFloor: await view({ minTrust: 'external_untrusted' }), noRefs: await e.listAdmittedPageDateFields([], undefined),
    fields: (await e.listAdmittedPageDateFields([{ source_id: 'other', slug: 'notes/c' }], undefined)).map(r => r.frontmatter),
  };
  expect(out.open).toEqual(['default:notes/a', 'default:notes/a', 'default:notes/secret', 'other:notes/c']);
  expect(out.source).toEqual(['other:notes/c']);
  expect(out.listed).toEqual(['default:notes/a', 'default:notes/a', 'default:notes/secret']);
  expect(out.emptyList).toEqual(['other:notes/c']);
  expect(out.excludePrivate).toEqual(['default:notes/a', 'default:notes/a', 'other:notes/c']);
  expect(out.noRefs).toEqual([]);
  return out;
}));

parityTest('listReadableEntityPages lists the live pages of any source with the slugs that the scope admits', { methods: ['listReadableEntityPages', 'softDeletePage'] }, tracked(async (e, b) => {
  await createSource(e, b, 'other');
  await e.putPage('people/a', note('A', {}, 'person'));
  await e.putPage('people/a', note('A2', {}, 'person'), { sourceId: 'other' });
  await e.putPage('people/secret', note('Secret', { visibility: 'private' }, 'person'));
  await e.putPage('people/gone', note('Gone', {}, 'person'));
  await e.softDeletePage('people/gone');
  const slugs = ['people/a', 'people/secret', 'people/gone', 'people/missing'];
  const view = async (scope: Parameters<typeof e.listReadableEntityPages>[1]) => (await e.listReadableEntityPages(slugs, scope)).map(r => `${r.source_id}:${r.slug}`).sort();
  const out = {
    open: await view(undefined), source: await view({ sourceId: 'other' }), listed: await view({ sourceIds: ['other'], sourceId: SRC }),
    excludePrivate: await view({ excludePrivate: true }), highFloor: await view({ minTrust: 'user_confirmed' }), none: await e.listReadableEntityPages([], undefined),
  };
  expect(out.open).toEqual(['default:people/a', 'default:people/secret', 'other:people/a']);
  expect(out.source).toEqual(['other:people/a']);
  expect(out.listed).toEqual(['other:people/a']);
  expect(out.excludePrivate).toEqual(['default:people/a', 'other:people/a']);
  expect(out.none).toEqual([]);
  return out;
}));

parityTest('listSlugHolderSourceIds lists the sources holding a live page of the slug, ordered by source id, and not a deleted or other page', { methods: ['listSlugHolderSourceIds', 'softDeletePage'] }, tracked(async (e, b) => {
  // Source ids whose en_US and byte orders agree (lowercase letters only), so the SQL arms and the Rust arm list them alike.
  for (const id of ['bravo', 'alpha', 'delta', 'charlie']) await createSource(e, b, id);
  await e.putPage('people/x', note('X', {}, 'person'), { sourceId: 'delta' });
  await e.putPage('people/x', note('X', {}, 'person'), { sourceId: 'alpha' });
  await e.putPage('people/x', note('X', {}, 'person'), { sourceId: 'bravo' });
  await e.putPage('people/x', note('X', {}, 'person'), { sourceId: 'charlie' });
  await e.putPage('people/y', note('Y', {}, 'person'), { sourceId: 'alpha' });
  await e.softDeletePage('people/x', { sourceId: 'charlie' });
  const out = { holders: await e.listSlugHolderSourceIds('people/x'), other: await e.listSlugHolderSourceIds('people/y'), none: await e.listSlugHolderSourceIds('people/missing') };
  expect(out).toEqual({ holders: ['alpha', 'bravo', 'delta'], other: ['alpha'], none: [] });
  return out;
}));
