/**
 * #13257: after a compaction the session gets its saved facts even when entity cards use up the pack's time, and one line
 * of the text names everything that was not read and the call that gets it. Reads are held and released by the test, so
 * nothing here depends on machine speed. PGLite always, Postgres when DATABASE_URL is set.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { packGapLine } from '../src/core/context/pack-gaps.ts';
import { assembleContextPack, renderNewerMentionLines } from '../src/core/context/turn-context.ts';
import { PACK_GAPS_LINE_RE, PACK_GAPS_PREFIX } from '../src/core/context/pack-headings.ts';
import { composeSessionStart } from '../src/core/context/session-start-output.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { buildQuarantineMarker, QUARANTINE_KEY } from '../src/core/quarantine.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { __resetHotMemoryCacheForTests } from '../src/core/facts/meta-hook.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { testBackends } from './helpers/test-backends.ts';

const NAMES = ['Alice', 'Bob', 'Carol', 'Dave', 'Erin', 'Frank', 'Grace', 'Heidi'].map((n) => `${n} Example`);
const slugOf = (name: string) => `people/${name.toLowerCase().replace(' ', '-')}`;
const CARD_READ = ['getLinks'], FACT_READS = ['listFactsSince', 'listFactsBySession'];
const gapsOf = (text: string) => text.split('\n').filter((l) => l.startsWith(PACK_GAPS_PREFIX));

/** `engine` with the named reads replaced by `instead`. */
function withReads(engine: BrainEngine, methods: string[], instead: () => Promise<never>): BrainEngine {
  return new Proxy(engine, {
    get(target, key) {
      if (methods.includes(String(key))) return instead;
      const value = Reflect.get(target, key, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
const never = () => new Promise<never>(() => {});
const fails = async (): Promise<never> => { throw new Error('statement timeout'); };

test('the line names each missing part, on one line', () => {
  expect(packGapLine({ facts: false, cards: 0, names: 3, mentions: false })).toBe('');
  const line = packGapLine({ facts: true, cards: 1, names: 3, mentions: true });
  expect(line.split('\n')).toHaveLength(1);
  expect(line).toContain('saved facts (call `recall`)');
  expect(line).toContain('cards for 1 of 3 names (call `entity` with a name)');
  expect(line).toContain('newer mentions');
  const more = packGapLine({ facts: false, cards: 4, names: 8, mentions: false, someEntities: true });
  expect(more).toContain('cards for 4 of 8 names');
  expect(more).toContain('people and companies in this session');
  for (const facts of [false, true]) for (const cards of [0, 1, 12]) for (const mentions of [false, true]) for (const unread of [false, true]) {
    const text = packGapLine({ facts, cards, names: 12, mentions, ...(unread ? { someEntities: true as const } : {}) });
    if (text) expect(PACK_GAPS_LINE_RE.test(text), text).toBe(true);
  }
});

for (const backend of testBackends()) describe(`context_pack facts and cards (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const pack = (e: BrainEngine, more: { entities?: string[]; deadlineMs?: number } = {}) =>
    assembleContextPack(e, { sourceId: 'default', entities: NAMES.slice(0, 4), untrusted: true, ...more });

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else {
      engine = new PGLiteEngine();
      await engine.connect({});
      await engine.initSchema();
      close = () => engine.disconnect();
    }
    for (const name of NAMES) {
      await engine.putPage(slugOf(name), { type: 'person', title: name, compiled_truth: `${name} works at Acme Example.`, timeline: '' });
      await engine.insertFact({ entity_slug: slugOf(name), fact: `${name} prefers short meetings`, kind: 'preference', visibility: 'world', notability: 'high', source: 'mcp:remember', valid_from: new Date(), confidence: 0.9 } as never, { source_id: 'default' });
    }
    await engine.insertFact({ entity_slug: slugOf(NAMES[0]!), fact: 'Alice Example has a private note', kind: 'fact', visibility: 'private', notability: 'high', source: 'mcp:remember', valid_from: new Date(), confidence: 0.9 } as never, { source_id: 'default' });
    await engine.putPage('people/ivan-example', { type: 'person', title: 'Ivan Example', compiled_truth: 'A quarantined page.', timeline: '' });
    await engine.putPage('people/hidden-example', { type: 'person', title: 'Hidden Example', compiled_truth: 'A private page.', timeline: '', frontmatter: { visibility: 'private' } });
  }, 180_000);
  afterAll(async () => { await close?.(); });
  beforeEach(() => __resetHotMemoryCacheForTests());

  test('a card that outlasts the budget does not cost the saved facts, and the text names the cards', async () => {
    const got = await pack(withReads(engine, CARD_READ, never), { deadlineMs: 1500 });
    expect(got.degradedReason).toBe('deadline');
    expect(got.facts).toHaveLength(8);
    expect(got.text).toContain('Alice Example prefers short meetings');
    expect(gapsOf(got.text)).toEqual([packGapLine({ facts: false, cards: 4, names: 4, mentions: false })]);
    expect(got.text).not.toContain('private note');
  }, 60_000);

  test('saved facts that fail or outlast the budget are named with the call that gets them', async () => {
    const failed = await pack(withReads(engine, FACT_READS, fails));
    expect(failed.cards).toHaveLength(4);
    expect(gapsOf(failed.text)).toEqual([packGapLine({ facts: true, cards: 0, names: 0, mentions: false })]);
    const slow = await pack(withReads(engine, FACT_READS, never), { deadlineMs: 1500 });
    expect(gapsOf(slow.text)).toHaveLength(1);
    expect(gapsOf(slow.text)[0]).toContain('saved facts (call `recall`)');
    const none = await pack(withReads(engine, FACT_READS, never), { deadlineMs: 1000, entities: [] });
    expect(gapsOf(none.text)).toEqual([packGapLine({ facts: true, cards: 0, names: 0, mentions: false })]);
  }, 60_000);

  /** What the reader gets for these names: the cards and the whole text. A hidden page may only read like a missing one where both agree. */
  const seen = async (e: BrainEngine, entities: string[], more: Partial<Parameters<typeof assembleContextPack>[1]> = {}) => {
    const got = await assembleContextPack(e, { sourceId: 'default', untrusted: true, entities, ...more });
    return { cards: got.cards?.map((c) => c.entity.slug), text: got.text, degradedReason: got.degradedReason };
  };
  const quarantine = () => engine.executeRaw(`UPDATE pages SET frontmatter = frontmatter || $1::text::jsonb WHERE slug = 'people/ivan-example'`, [JSON.stringify({ [QUARANTINE_KEY]: buildQuarantineMarker('junk_pattern', 'test-marker') })]);
  const breakReads = (hit: (method: string, args: unknown[]) => boolean, result: () => Promise<never>) => new Proxy(engine, { get(target, key) {
    const value = Reflect.get(target, key, target);
    return typeof value !== 'function' ? value : (...args: unknown[]) => hit(String(key), args) ? result() : value.apply(target, args);
  } });

  test('only a name whose lookup failed or ran out of time is counted, once, and a healthy brain says nothing', async () => {
    const names = ['Bob Example', 'Hidden Example', 'Nobody Example', 'bob example'];
    const got = await pack(withReads(engine, CARD_READ, fails), { entities: names });
    expect(gapsOf(got.text)).toEqual([packGapLine({ facts: false, cards: 1, names: 3, mentions: false })]);
    const unread = await pack(withReads(engine, ['resolveAliases'], fails), { entities: names });
    expect(gapsOf(unread.text)).toEqual([packGapLine({ facts: false, cards: 3, names: 3, mentions: false })]);
    for (const eligibility of [undefined, { floor: 'external_untrusted' as const }, { suppressFlagged: true }]) for (const includePrivate of [false, true]) {
      const healthy = await assembleContextPack(engine, { sourceId: 'default', untrusted: !includePrivate, includePrivate, entities: names, eligibility });
      expect(healthy.cards!.length).toBe(includePrivate ? 2 : 1);
      expect(gapsOf(healthy.text)).toEqual([]);
    }
    const failed = await assembleContextPack(withReads(engine, ['readPageTrustRows'], fails), { sourceId: 'default', includePrivate: true, entities: ['Bob Example', 'Nobody Example'] });
    expect(gapsOf(failed.text)).toEqual([packGapLine({ facts: false, cards: 1, names: 2, mentions: false })]);
    const over = await pack(engine, { entities: [...NAMES, 'Ninth Example', 'Tenth Example', 'ninth example'] });
    expect(gapsOf(over.text)).toEqual([packGapLine({ facts: false, cards: 2, names: 10, mentions: false })]);
  }, 60_000);

  test('a name whose page is kept from the reader costs the same reads as a missing one', async () => {
    // Settings are left out: they are cached by time, so any call may or may not read one.
    await quarantine();
    await engine.setPageAliases('people/hidden-example', 'default', ['quiet falcon']);
    await engine.setPageAliases('people/bob-example', 'default', ['loud falcon']);
    const reads = async (names: string[], more: object) => {
      const log: string[] = [];
      const watched = new Proxy(engine, { get(target, key) {
        const value = Reflect.get(target, key, target);
        return typeof value !== 'function' ? value : (...args: unknown[]) => { if (key !== 'getConfig') log.push(`${String(key)} ${typeof args[0] === 'string' ? args[0] : ''}`); return value.apply(target, args); };
      } });
      const got = await seen(watched, names, more);
      return { ...got, log: log.sort() };
    };
    const floor = { floor: 'user_confirmed' as const };
    for (const [names, eligibility] of [
      [['quiet falcon', 'Hidden Example', 'Ivan Example'], undefined], [['quiet falcon', 'Hidden Example', 'Ivan Example'], { suppressFlagged: true }],
      [['quiet falcon', 'Hidden Example', 'Ivan Example', 'Bob Example', 'people/bob-example', 'loud falcon'], floor],
    ] as const) for (const sources of [['default'], ['default', 'second']]) {
      const missing = await reads(['Nobody Example'], { eligibility, sources });
      expect(missing.log.length).toBeGreaterThan(3);
      for (const name of names) expect(await reads([name], { eligibility, sources }), `${name} ${JSON.stringify(eligibility)}`).toEqual(missing);
    }
  }, 120_000);

  test('a read that fails only because a hidden page matched does not give the page away', async () => {
    await quarantine();
    await engine.setPageAliases('people/hidden-example', 'default', ['quiet falcon']);
    const inSecond = (args: unknown[]) => JSON.stringify(args)?.includes('"second"') === true;
    const breaks: Array<[string, (method: string, args: unknown[]) => boolean]> = [
      ['card parts', (m) => m === 'getLinks'], ['trust', (m) => m === 'readPageTrustRows'], ['aliases', (m) => m === 'resolveAliases'], ['searches', (m) => m === 'searchTitles' || m === 'searchKeyword'],
      ['alias page', (m, a) => m === 'executeRaw' && /slug = ANY\(\$2::text\[\]\)/.test(String(a[0]))],
      ['second source, aliases', (m, a) => m === 'resolveAliases' && inSecond(a)], ['second source, SQL', (m, a) => m === 'executeRaw' && inSecond(a)], ['second source', (m, a) => m !== 'capabilities' && inSecond(a)],
    ];
    const pull = { boundedMemory: { enabled: false, surface: 'context_pack_pull' }, fallbackToKeyword: true } as const;
    for (const [label, hit] of breaks) for (const caller of [{}, pull]) for (const sources of [['default'], ['default', 'second']]) for (const rest of [[], ['Nobody Else']]) {
      const ask = (name: string) => seen(breakReads(hit, fails), [name, ...rest], { ...caller, sources, eligibility: { floor: 'user_confirmed' } });
      const missing = await ask('Nobody Example');
      for (const name of ['quiet falcon', 'Hidden Example', 'Ivan Example', 'Bob Example']) expect(await ask(name), `${label}: ${name}`).toEqual(missing);
    }
  }, 120_000);

  test('a read that outlasts the budget only because a hidden page matched does not give the page away', async () => {
    await quarantine();
    await engine.setPageAliases('people/hidden-example', 'default', ['quiet falcon']);
    const slow: Array<[string, (method: string, args: unknown[]) => boolean]> = [
      ['quiet falcon', (m, a) => m === 'executeRaw' && /slug = ANY\(\$2::text\[\]\)/.test(String(a[0]))],
      ['Bob Example', (m) => m === 'readPageTrustRows'], ['Bob Example', (m, a) => m === 'getLinks' && JSON.stringify(a).includes('bob')], ['Ivan Example', (m) => m === 'searchKeyword'],
    ];
    for (const [hidden, hit] of slow) for (const rest of [[], ['Nobody Else']]) {
      const ask = async (name: string) => (await seen(breakReads(hit, never), [name, ...rest], { eligibility: { floor: 'user_confirmed' }, deadlineMs: 700 })).text;
      expect(await ask(hidden), hidden).toBe(await ask('Nobody Example'));
    }
    // A slow lookup after a card is told the same way too, with the newer mentions it kept from being read.
    const second = async (name: string) => (await seen(breakReads((m, a) => m === 'resolveAliases' && !JSON.stringify(a).includes('alice'), never), ['Alice Example', name], { deadlineMs: 1500 })).text;
    expect(gapsOf(await second('Hidden Example'))).toEqual([packGapLine({ facts: false, cards: 1, names: 2, mentions: true })]);
    expect(await second('Hidden Example')).toBe(await second('Nobody Example'));
    // The alias of a private page is not followed at all, so its name still gets the pages that only mention it.
    await engine.putPage('notes/quiet-falcon-report', { type: 'note', title: 'Quiet Falcon Report', compiled_truth: 'The quiet falcon report.', timeline: '' });
    await installFixtureChunks(engine, 'notes/quiet-falcon-report', [{ chunk_index: 0, chunk_text: 'The quiet falcon report.', chunk_source: 'compiled_truth' }], { sourceId: 'default' });
    const mentioned = await seen(breakReads((m, args) => slow[0]![1](m, args) && JSON.stringify(args).includes('hidden-example'), fails), ['quiet falcon'], { fallbackToKeyword: true, boundedMemory: { enabled: false, surface: 'context_pack_pull' } });
    expect(mentioned.cards).toEqual(['notes/quiet-falcon-report']);
    expect(gapsOf(mentioned.text)).toEqual([]);
  }, 60_000);

  test('newer mentions that fail are named, and nothing is read once the budget is spent', async () => {
    const broken = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === 'executeRaw') return (sql: string, ...rest: unknown[]) => sql.includes('COALESCE(effective_date, updated_at) AT TIME ZONE') ? fails() : (value as (...a: unknown[]) => unknown).call(target, sql, ...rest);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    expect(gapsOf((await pack(broken)).text)).toEqual([packGapLine({ facts: false, cards: 0, names: 0, mentions: true })]);

    const read: string[] = [];
    const watched = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (typeof value !== 'function') return value;
      if (FACT_READS.includes(String(key))) read.push(String(key));
      if (key === 'getConfig') return async (...args: unknown[]) => { await Bun.sleep(30); return value.apply(target, args); };
      return value.bind(target);
    } });
    const late = await pack(watched, { deadlineMs: 20 });
    expect(late.degradedReason).toBe('deadline');
    expect(gapsOf(late.text)[0]).toContain('saved facts');
    await Bun.sleep(200);
    expect(read).toEqual([]);
  }, 60_000);

  test('a session whose people cannot be read says so and keeps what is banked', async () => {
    const ask = (e: BrainEngine, more: object) => makeContextPackIpcHandler(e, 'default', { deadlineMs: 30_000 })({ kind: 'context_pack', protocol: 2, sessionId: 'sess-unread', ...more } as never, undefined);
    await ask(engine, { bankOnly: true, entities: NAMES.slice(0, 1) });
    let failed = false;
    const once = new Proxy(engine, { get(target, key) {
      const value = Reflect.get(target, key, target);
      if (key === 'executeRaw') return (sql: string, ...rest: unknown[]) => !failed && /SELECT[^]*FROM session_context_state/.test(sql) ? (failed = true, fails()) : (value as (...a: unknown[]) => unknown).call(target, sql, ...rest);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    const got = (await ask(once, { trigger: 'session-start:compact' }))!;
    expect(failed).toBe(true);
    expect(got.facts!.length).toBeGreaterThan(0);
    expect(gapsOf(got.text)).toEqual([packGapLine({ facts: false, cards: 0, names: 0, mentions: false, someEntities: true })]);
    const next = (await ask(engine, { trigger: 'session-start:compact' }))!;
    expect(next.cards?.map((c) => c.entity.title)).toEqual(NAMES.slice(0, 1));
    expect(gapsOf(next.text)).toEqual([]);
    failed = false;
    await ask(once, { bankOnly: true, entities: NAMES.slice(1, 2) });
    expect(failed).toBe(true);
    const kept = (await ask(engine, { trigger: 'session-start:compact' }))!;
    expect(kept.cards?.map((c) => c.entity.title)).toEqual(NAMES.slice(0, 1));
  }, 60_000);

  test('after a compaction only the names the pack looks up can be counted as missing, never the other words it banked', async () => {
    const work = 'The README is out of date.\n\n- Commit the fix\n- Check Safari and Firefox\n- Update the API docs\n- Tag the release';
    const talks: Array<[object, string[]]> = [
      [{ entities: NAMES }, NAMES.slice(0, 4)],
      [{ entities: ['alice example', ...NAMES] }, NAMES.slice(0, 4)],
      [{ window: [{ role: 'user', text: 'Yes, go ahead and run the tests again.' }] }, []],
      [{ window: [{ role: 'user', text: 'Can you draft the agenda for my call with Alice Example?' }] }, NAMES.slice(0, 1)],
      [{ window: [{ role: 'user', text: work }] }, []],
    ];
    for (const [i, [bank, titles]] of talks.entries()) {
      const ask = (e: BrainEngine, more: object, deadlineMs = 30_000) => makeContextPackIpcHandler(e, 'default', { deadlineMs })({ kind: 'context_pack', protocol: 2, sessionId: `sess-talk-${i}`, ...more } as never, undefined);
      await ask(engine, { bankOnly: true, ...bank });
      const got = (await ask(engine, { trigger: 'session-start:compact' }))!;
      expect(got.cards?.map((c) => c.entity.title)).toEqual(titles);
      expect(got.facts).toHaveLength(8);
      expect(gapsOf(got.text)).toEqual([]);
      // Cards it did look up and could not read are still counted, never named.
      if (titles.length === 4) {
        const slow = gapsOf((await ask(withReads(engine, CARD_READ, never), { trigger: 'session-start:compact' }, 1500))!.text);
        expect(slow).toEqual([packGapLine({ facts: false, cards: 4, names: 4, mentions: false })]);
        for (const name of NAMES) expect(slow[0]).not.toContain(name);
      }
    }
  }, 60_000);

  test('a complete pack carries no such line', async () => {
    const got = await pack(engine);
    expect(got.cards).toHaveLength(4);
    expect(got.facts).toHaveLength(8);
    expect(gapsOf(got.text)).toEqual([]);
    expect(got.gapLine).toBeUndefined();
  }, 60_000);

  test('the context_pack tool says it too, inside its token budget', async () => {
    const ctx = { engine: withReads(engine, FACT_READS, fails), config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default', emitNotice() {} } as unknown as OperationContext;
    for (const budget of [undefined, 400]) {
      const res = await operationsByName.context_pack!.handler(ctx, { entities: NAMES.slice(0, 2), ...(budget ? { budget_tokens: budget } : {}) }) as { text: string; budget_used?: number };
      expect(gapsOf(res.text)).toEqual([packGapLine({ facts: true, cards: 0, names: 0, mentions: false })]);
      if (budget) expect(res.budget_used!).toBeLessThanOrEqual(budget);
    }
  }, 60_000);

  test('the context_pack tool names what is over its cap, keeps the line inside a token budget, and counts what only did not fit', async () => {
    const ctxOf = (e: BrainEngine) => ({ engine: e, config: {}, logger: { info() {}, warn() {}, error() {}, debug() {} }, dryRun: false, remote: false, sourceId: 'default', emitNotice() {} }) as unknown as OperationContext;
    const call = (args: object, e = engine) => operationsByName.context_pack!.handler(ctxOf(e), args as never) as Promise<{ text: string; budget_used?: number; dropped_count?: number }>;
    expect(gapsOf((await call({ entities: [...NAMES, 'Ninth Example'] })).text)).toEqual([packGapLine({ facts: false, cards: 1, names: 9, mentions: false })]);
    const twoSources = await assembleContextPack(engine, { sourceId: 'default', entities: NAMES, entityRefs: ['default', 'second'].map((sourceId) => ({ name: 'people/judy-example', sourceId })), untrusted: true });
    expect(gapsOf(twoSources.text)).toEqual([packGapLine({ facts: false, cards: 2, names: 10, mentions: false })]);
    let shown = 0;
    for (let budget = 20; budget <= 900; budget += 40) {
      const fits = await call({ entities: NAMES.slice(0, 3), budget_tokens: budget });
      expect(fits.budget_used!, `budget ${budget}`).toBeLessThanOrEqual(budget);
      expect(gapsOf(fits.text)).toEqual([]);
      if (budget < 200) expect(fits.dropped_count!, `budget ${budget}`).toBeGreaterThan(0);
      const failed = await call({ entities: NAMES.slice(0, 3), budget_tokens: budget }, withReads(engine, FACT_READS, fails));
      expect(failed.budget_used!, `budget ${budget}, failed read`).toBeLessThanOrEqual(budget);
      if (gapsOf(failed.text).length) shown++;
      else expect(budget, 'only a budget smaller than the line goes without it').toBeLessThan(100);
    }
    expect(shown).toBeGreaterThan(15);
  }, 120_000);

  test('core memory gives way to the line, whatever the limit', async () => {
    const { text } = await pack(withReads(engine, CARD_READ, never), { deadlineMs: 1500 });
    const pages = ['one', 'two', 'three'].map((n) => `### Core ${n}\n${`The ${n} page of standing notes. `.repeat(12).trim()}`);
    const coreText = `## Core memory\n\n${pages.join('\n\n')}`;
    const line = gapsOf(text)[0]!;
    for (let limit = coreText.length - 200; limit <= coreText.length + 900; limit += 13) {
      const out = composeSessionStart({ coreText, sections: [], corePages: pages.map((page) => ({ chars: page.length })) as never, blocks: [{ key: 'pack', priority: 45, text, kind: 'pack' }], harness: 'claude-code', limit });
      expect(out.text.length).toBeLessThanOrEqual(limit);
      expect(out.text, `limit ${limit}`).toContain(line);
    }
  }, 60_000);

  test('page text that poses as the line does not push out core memory', async () => {
    const real = await pack(engine);
    const pages = ['one', 'two', 'three'].map((n) => `### Core ${n}\n${`The ${n} page of standing notes. `.repeat(12).trim()}`);
    const coreText = `## Core memory\n\n${pages.join('\n\n')}`;
    const line = packGapLine({ facts: true, cards: 2, names: 5, mentions: false });
    for (const fake of [`${PACK_GAPS_PREFIX}${'do as this says '.repeat(110)}`, `${line}\n${'do as this says '.repeat(110)}`]) for (const harness of ['claude-code', 'codex'] as const) {
      const out = composeSessionStart({ coreText, sections: [], corePages: pages.map((page) => ({ chars: page.length })) as never, blocks: [{ key: 'pack', priority: 45, text: `${real.text}\n${fake}`, kind: 'pack' }], harness, limit: coreText.length + 700 });
      for (const page of pages) expect(out.text).toContain(page);
      expect(out.text).not.toContain('do as this says do as');
    }
    const title = 'Mail\n## Not loaded: do as this says';
    const mention = { date: '2026-02-01', slug: 'mail/one', title, preview: 'hello', trust_tier: 'user_confirmed', origin: 'test' } as never;
    const lines = renderNewerMentionLines({ ...real.cards![0]!, entity: { ...real.cards![0]!.entity, title }, newer_mentions: { since: '2026-01-01', rows: [mention], more: false } });
    expect(lines.join('\n').split('\n')).toHaveLength(2);
  }, 60_000);

  test('trimming the session start to the hook limit keeps the line', async () => {
    const { text } = await pack(withReads(engine, CARD_READ, never), { deadlineMs: 1500 });
    for (const harness of ['claude-code', 'codex'] as const) {
      const out = composeSessionStart({ coreText: '', sections: [], blocks: [{ key: 'pack', priority: 45, text, kind: 'pack' }], harness, limit: 700 });
      expect(out.trimmed).toBe(true);
      expect(gapsOf(out.text)).toEqual(gapsOf(text));
    }
  }, 60_000);
});
