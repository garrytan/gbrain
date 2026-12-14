/**
 * Shadow write families for writes the shadow does not compare (src/shadow/write-capture.ts sampledStatements,
 * src/shadow/write-compare.ts writeFamily): a sampled raw SQL statement or a typed member outside the write map
 * is counted capability_missing under the first table it writes, so the swap report can name it.
 *
 * Protects: each of the 34 distinct raw statements a real PG17 serve run sampled is counted under the table it
 * writes (timeline_entries, takes, wanted_links, sources and the side and bookkeeping tables), never under one
 * opaque raw_sql key; each typed member the same run sampled outside the write map is counted under its table or
 * no_row:<member>; every such sample stays capability_missing, so the comparable count cannot move.
 * Regression it catches: a raw or unmapped write that lands on raw_sql or unmapped again (the report then hides
 * which user data went unverified), or a classified write that is sent as anything but capability_missing.
 * Existing coverage: test/engine-swap-cli.test.ts reads the report lines from a hand-made tally; nothing drove the
 * real sampler with the statements a real run sends. No production seam: the test calls the exported sampler.
 * Fixture: test/fixtures/shadow-raw-write-samples.json, the whitespace-squashed SQL of each distinct raw statement
 * from a 2,559-sample PG17 run, with its caller and the table it writes.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tallyOn } from './helpers/shadow-write-compare-scenarios.ts';
import samples from './fixtures/shadow-raw-write-samples.json';
import { createWriteSampler } from '../src/shadow/write-capture.ts';
import { wrapShadowEngine } from '../src/shadow/wrapper.ts';
import { newMirrorCounters } from '../src/shadow/mirror.ts';
import { PURE_LOCK, sampleQualifyingWeight, sampleWeight } from '../src/shadow/write-compare.ts';
import { sqlWrites } from '../src/shadow/sql-writes.ts';
import { memberKind } from '../src/shadow/write-map.ts';
import * as readiness from '../src/core/engine-swap/readiness.ts';

type Line = { t: string; op: string; outcome: string; family: string };

/** Drives one call through the real sampler at rate 1 and returns every line it sent. */
async function sampleOne(name: string, args: unknown[]): Promise<Line[]> {
  const inbox: Line[] = [];
  const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line: string) => { inbox.push(JSON.parse(line)); return true; } });
  const wrapped = sampler.wrap(name, async () => 'done', { engine: {} as never, inTransaction: false, mayWrite: () => true });
  expect(await (wrapped as (...a: unknown[]) => Promise<unknown>)(...args)).toBe('done');
  return inbox;
}

/** Runs raw statements through the real shadow wrapper (its own write check, never forced) with a rate-1 sampler; returns what ran and every line sent. */
async function throughWrapper(sqls: readonly string[]): Promise<{ ran: string[]; lines: Line[] }> {
  const ran: string[] = []; const lines: Line[] = [];
  const engine = { kind: 'postgres', connectedDatabaseUrl: 'postgresql://shadow@127.0.0.1:1/brain_a', registerBeforeDisconnect: () => () => {}, async executeRaw(sql: string) { ran.push(sql); return []; } };
  const writes = createWriteSampler({ rate: 1, active: () => true, send: (line: string) => { lines.push(JSON.parse(line)); return true; } });
  const wrapped = wrapShadowEngine(engine as never, { counters: newMirrorCounters(), offer: () => {}, active: () => true } as never, { sampleRate: 0, writes }) as unknown as typeof engine;
  for (const sql of sqls) await wrapped.executeRaw(sql);
  return { ran, lines };
}

describe('a sampled raw SQL statement is counted under the first table it writes', () => {
  test('the fixture is the full set the run sampled, and each entry parses to its named table', () => {
    expect(samples.length).toBe(34);
    for (const s of samples) expect((sqlWrites(s.sql)[0] as { relation?: string }).relation).toBe(s.family);
  });

  test.each(samples.map((s) => [`${s.family} (${s.caller})`, s] as const))('%s', async (_label, s) => {
    for (const raw of ['executeRaw', 'executeRawDirect']) {
      expect(await sampleOne(raw, [s.sql, []])).toEqual([{ t: 'write', op: raw, outcome: 'capability_missing', family: s.family }]);
    }
  });

  test('the user-data writes the run sampled land on their own type lines, not raw_sql', () => {
    const families = new Set(samples.map((s) => s.family));
    for (const t of ['timeline_entries', 'takes', 'wanted_links', 'sources']) expect(families.has(t)).toBe(true);
    // Read through the namespace so a missing export fails this test alone, not the file.
    const tables = readiness as unknown as { WRITE_SIDE_TABLES?: readonly string[]; WRITE_BOOKKEEPING_TABLES?: readonly string[] };
    const named = new Set(['timeline_entries', 'takes', 'sources', ...(tables.WRITE_SIDE_TABLES ?? []), ...(tables.WRITE_BOOKKEEPING_TABLES ?? [])]);
    expect([...families].filter((f) => !named.has(f))).toEqual([]);
  });

  test('a statement the parser cannot read stays raw_sql', async () => {
    expect(await sampleOne('executeRaw', ['DO $$ BEGIN PERFORM 1; END $$', []])).toEqual([{ t: 'write', op: 'executeRaw', outcome: 'capability_missing', family: 'raw_sql' }]);
    expect(await sampleOne('executeRaw', [{ text: 'not a string' }])).toEqual([{ t: 'write', op: 'executeRaw', outcome: 'capability_missing', family: 'raw_sql' }]);
  });

  // The PG17 run sampled lockTableForAnalyze's lock (src/core/analyze-lock.ts) twice; the write parser reads its
  // SHARE UPDATE EXCLUSIVE as an UPDATE of a table named "exclusive". A lock or a setting writes no row.
  // A lock is left to the write parser when another statement rides behind it or a comment follows it: SHARE UPDATE
  // EXCLUSIVE must still not read as an UPDATE of a table named "exclusive". These cases call the sampler with its write
  // check forced on, so they test writeFamily alone: the real wrapper never samples the lone lock (it parses no write).
  test.each([
    ['LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE; UPDATE takes SET weight = 1 WHERE id = $1', 'takes'],
    ['LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE NOWAIT -- analyze', 'no_row:executeRaw'],
  ])('a SHARE UPDATE EXCLUSIVE lock the pure-lock check does not take is counted by what it writes: %s', async (sql, family) => {
    expect(await sampleOne('executeRaw', [sql, [1]])).toEqual([{ t: 'write', op: 'executeRaw', outcome: 'capability_missing', family }]);
  });

  // A whitespace run that cannot end in a lock must fail in linear time: the check runs on the serving process before dispatch.
  test.each([
    [`LOCK TABLE pages IN${' '.repeat(3000)}x`],
    [`LOCK TABLE pages IN${' '.repeat(3000)}SHARE MODE -- x`],
  ])('the pure-lock check answers a long whitespace run at once (case %#)', (sql) => {
    const started = performance.now();
    expect(PURE_LOCK.test(sql)).toBe(false);
    expect(performance.now() - started).toBeLessThan(250); // was about 2.4 s at 3,000 spaces: the run was backtracked cubically
  });

  test.each([
    ['LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE NOWAIT'],
    ['LOCK TABLE minion_jobs IN SHARE ROW EXCLUSIVE MODE'],
    ['SET LOCAL statement_timeout = 1000'],
  ])('the sampler alone, its write check forced on, names a raw statement that writes no row no_row:executeRaw: %s', async (sql) => {
    expect(await sampleOne('executeRaw', [sql, []])).toEqual([{ t: 'write', op: 'executeRaw', outcome: 'capability_missing', family: 'no_row:executeRaw' }]);
  });
});

describe('a raw statement that writes no row, through the real wrapper check', () => {
  // The wrapper samples raw SQL only when the write parser reads a write (wrapper.ts mayWrite), so a raw lock or setting is
  // never sampled. The report must say that, not name a no_row:executeRaw family no serving process can produce.
  test('a raw lock or setting runs unsampled, a raw write beside it is sampled, and the report names only what was sampled', async () => {
    const noRow = ['LOCK TABLE content_chunks IN SHARE UPDATE EXCLUSIVE MODE NOWAIT', 'LOCK TABLE minion_jobs IN SHARE ROW EXCLUSIVE MODE',
      'SET LOCAL statement_timeout = 1000', "SELECT set_config('statement_timeout', '1000', true)"];
    const { ran, lines } = await throughWrapper([...noRow, 'INSERT INTO takes (page_id) VALUES (1)']);
    expect(ran).toHaveLength(5); // every statement still runs
    expect(lines).toEqual([{ t: 'write', op: 'executeRaw', outcome: 'capability_missing', family: 'takes' }]);
    const families = new Set(lines.map((l) => l.family));
    expect(readiness.WRITE_TABLE_LOSS.includes('no_row:executeRaw')).toBe(families.has('no_row:executeRaw')); // was true: the report named a family nothing sends
    expect(readiness.WRITE_TABLE_LOSS).toContain('a raw statement that writes no row is not sampled');
  });
});

describe('a sampled typed member outside the write map is counted under the table its statements write', () => {
  // The nine members a real PG17 serve run sampled as unmapped besides onCheckout (it is pinned as sending nothing here and in
  // test/shadow-follow-producer.test.ts). no_row:<member> marks a member whose statements only set transaction
  // settings or take locks.
  const MEMBERS: Array<[string, string]> = [
    ['declarePersistence', 'no_row:declarePersistence'],
    ['lockEffectGuard', 'no_row:lockEffectGuard'],
    ['setEffectTransactionLimits', 'no_row:setEffectTransactionLimits'],
    ['lockEffectClaimRow', 'no_row:lockEffectClaimRow'],
    ['lockPersistenceCounters', 'persistence_counters'],
    ['completeEffectRow', 'persistence_effects'],
    ['insertPublicationEffects', 'persistence_effects'],
    ['completeWriteRow', 'persistence_requests'],
    ['renewWriteClaim', 'persistence_requests'],
    ['sealImportedPage', 'pages:sealImportedPage'],
  ];

  test.each(MEMBERS)('%s is counted as %s', async (name, family) => {
    expect(memberKind(name)).toBe('unmapped');
    expect(await sampleOne(name, [])).toEqual([{ t: 'write', op: name, outcome: 'capability_missing', family }]);
  });

  test('a typed member with no known statements is counted under unmapped:<member>', async () => {
    expect(memberKind('mysteryMutate')).toBe('unmapped');
    expect(await sampleOne('mysteryMutate', [])).toEqual([{ t: 'write', op: 'mysteryMutate', outcome: 'capability_missing', family: 'unmapped:mysteryMutate' }]);
  });

  test('onCheckout is ignored: the sampler sends nothing for it', async () => {
    expect(memberKind('onCheckout')).toBe('ignored');
    expect(await sampleOne('onCheckout', [() => undefined])).toEqual([]);
  });
});

describe('a family named for a table is counted as its own number, whatever the table is called', () => {
  const dirs: string[] = [];
  afterAll(() => { for (const d of dirs) rmSync(d, { recursive: true, force: true }); });
  const tmp = (): string => { const d = mkdtempSync(join(tmpdir(), 'gbrain-write-family-')); dirs.push(d); return d; };

  // A raw statement can name any table, including one called like an Object property; its count must start at 0 and the
  // saved tally must stay readable, or every later replay stops and criterion 5 never reads a count.
  // An unquoted name folds to lower case, so the mixed-case ones are quoted.
  test.each([['constructor', 'constructor'], ['"toString"', 'toString'], ['"valueOf"', 'valueOf'], ['"hasOwnProperty"', 'hasOwnProperty']])('a raw write to %s is counted 2 and the tally stays readable', async (ident, table) => {
    const dir = tmp();
    const { tally, counts } = tallyOn(dir);
    const lines = [...await sampleOne('executeRaw', [`INSERT INTO ${ident} (a) VALUES ($1)`, [1]]), ...await sampleOne('executeRaw', [`UPDATE ${ident} SET a = 2`, []])];
    expect(lines.map((l) => l.family)).toEqual([table, table]);
    for (const l of lines) tally.note('capability_missing', l.family, 1);
    expect(tally.save()).toBe(true);
    const saved = counts();
    expect(saved.capability_missing).toBe(2);
    expect(Object.entries(saved.capability_missing_by_family)).toEqual([[table, 2]]);
  });

  // A raw statement names its table, and a quoted name can be spelled like a report key: counted under that key, a real
  // write would read as a no-row member, an unreadable statement or a page write. A schema-qualified table is counted
  // under its own name, the same line as the unqualified one.
  test.each([
    ['INSERT INTO "no_row:executeRaw" (a) VALUES (1)', 'other'],
    ['INSERT INTO "unmapped:addTag" (a) VALUES (1)', 'other'],
    ['UPDATE "pages:putPage" SET a = 1', 'other'],
    ['INSERT INTO "raw_sql" (a) VALUES (1)', 'other'],
    ['UPDATE tenant.takes SET weight = 1', 'takes'],
    ['INSERT INTO "Archive".timeline_entries (page_id) VALUES (1)', 'timeline_entries'],
    ['UPDATE public.takes SET weight = 1', 'takes'],
  ])('through the real wrapper, %s is counted under %s', async (sql, family) => {
    const { lines } = await throughWrapper([sql]);
    expect(lines).toEqual([{ t: 'write', op: 'executeRaw', outcome: 'capability_missing', family }]);
    const dir = tmp();
    const { tally, counts } = tallyOn(dir);
    tally.note('capability_missing', lines[0]!.family, 1);
    expect(tally.save()).toBe(true);
    expect(counts().capability_missing_by_family).toEqual({ [family]: 1 });
  });

  // The scanner reads an UPDATE inside EXPLAIN or PREPARE as a write to its table, so the report names it under that family.
  // That is a report-only overcount: the line is capability_missing with no page or link weight, so it can never add to the
  // comparable count or the qualifying (page and link) share the write bar reads.
  test.each(['EXPLAIN UPDATE takes SET weight = 1', 'PREPARE p AS UPDATE takes SET weight = 1'])('%s is named under takes and adds nothing to the comparable or qualifying count', async (sql) => {
    const { lines } = await throughWrapper([sql]);
    expect(lines).toEqual([{ t: 'write', op: 'executeRaw', outcome: 'capability_missing', family: 'takes' }]);
    const line = `${JSON.stringify(lines[0])}\n`;
    expect(sampleWeight(line)).toBe(1);
    expect(sampleQualifyingWeight(line)).toBe(0);
    const dir = tmp();
    const { tally, counts } = tallyOn(dir);
    tally.note('capability_missing', lines[0]!.family, 1);
    expect(tally.save()).toBe(true);
    const saved = counts();
    expect([saved.comparable, saved.unexplained_difference, saved.uncomparable, saved.capability_missing]).toEqual([0, 0, 0, 1]);
  });

  // Every sampled write outside the pilot can name its own family (each table it writes, no_row:, unmapped:, pages: and
  // links: per member), more than 64 of them in all; a family the report names must never fold into other for lack of room.
  test('timeline_entries is counted on its own line after 100 other families, saved in two batches', () => {
    const dir = tmp();
    const { tally, counts } = tallyOn(dir);
    for (let i = 0; i < 100; i++) tally.note('capability_missing', `side_table_${i}`, 1);
    expect(tally.save()).toBe(true);
    tally.note('capability_missing', 'timeline_entries', 3);
    expect(tally.save()).toBe(true);
    const saved = counts();
    expect(saved.capability_missing).toBe(103);
    expect(saved.capability_missing_by_family.timeline_entries).toBe(3); // was undefined: it folded into other
    expect(saved.capability_missing_by_family.other).toBeUndefined();
    expect(Object.keys(saved.capability_missing_by_family)).toHaveLength(101);
  });
});
