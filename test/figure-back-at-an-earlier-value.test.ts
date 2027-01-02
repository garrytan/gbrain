/**
 * #13840: what the user says again in the same words is saved when it says something new. A figure back at an earlier value
 * (50, 40 and 50 again) is a third reading, whether `remember`, a note, a conversation or a row of the page's `## Facts`
 * table states it, and a private fact shared with every agent stays shared after the night. A figure only repeated stays
 * one fact. PGLite, and Postgres through testBackends(). Synthetic data, no model call.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runExtractConversationFactsCore } from '../src/commands/extract-conversation-facts.ts';
import { runRecall } from '../src/commands/recall.ts';
import { runRepairCommand } from '../src/commands/repair.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runFactsBackstop, runFactsPipeline } from '../src/core/facts/backstop.ts';
import { duplicateActiveFenceRows } from '../src/core/facts/extract-from-fence.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { withCoordinatedWrite } from '../src/core/persistence/context.ts';
import { TEST_WRITE_ATTRIBUTION } from './helpers/write-attribution.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Json = Record<string, any>;
const ALICE = 'people/alice-example', AWAY = 'Alice Example works from the Lisbon office';
const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
const SERIES = [[50, '2026-01-31'], [40, '2026-02-28'], [50, '2026-03-31']] as const;
const claim = (value: number) => `Alice Example weighs ${value} kg`;
const typed = (value: number) => ({ claim_metric: 'weight', claim_value: value, claim_unit: 'kg' });

afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

const answers = (value: number) => {
  configureGateway({ ...LEGACY_EMBEDDING_CONFIG, embedding_disabled: true, env } as never);
  __setChatTransportForTests((async () => ({ text: JSON.stringify({ facts: [{ fact: claim(value), kind: 'fact', entity: ALICE, confidence: 0.95, notability: 'high', metric: 'weight', value, unit: 'kg' }] }), blocks: [], stopReason: 'end',
    model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } })) as never);
};

class Brain {
  constructor(readonly engine: BrainEngine, readonly ctx: OperationContext) {}
  op = (name: string, params: Json, ctx = this.ctx) => operationsByName[name]!.handler(ctx, { request_id: randomUUID(), ...params }) as Promise<Json>;
  remember = async (params: Json) => (await this.op('remember', { entity: ALICE, provenance: 'user, chat', ...params })).status as string;
  night = async () => { await settleManagedGitEffects(this.engine); await runExtractFacts(this.engine, { sourceId: 'default', deferEmbedding: true } as never); await settleManagedGitEffects(this.engine); };
  recall = async (remote = false) => ((await this.op('recall', { entity: ALICE }, { ...this.ctx, remote })).facts as Json[]).map(f => String(f.fact));
  values = async () => (await this.engine.executeRaw<{ v: number }>("SELECT claim_value::float8 AS v FROM facts WHERE claim_metric='weight' AND expired_at IS NULL ORDER BY COALESCE(valid_from, created_at), id")).map(r => r.v);
  trajectory = async () => ((await this.op('find_trajectory', { entity_slug: ALICE, metric: 'weight' })).points as Json[]).map(p => p.value);
  put = async (slug: string, content: string) => {
    const at = await this.op('get_page', { slug }).catch(() => null);
    await this.op('put_page', { slug, content, ...(at?.revision ? { expected_revision: at.revision } : {}) });
  };
  /** What `gbrain recall` prints, newest first. */
  command = async (...args: string[]) => {
    let out = '';
    const printed = spyOn(process.stdout, 'write').mockImplementation(((chunk: string) => { out += chunk; return true; }) as never);
    try { await runRecall(this.engine, [ALICE, ...args, '--json', '--source', 'default']); } finally { printed.mockRestore(); }
    return (JSON.parse(out).facts as Json[]).map(f => String(f.fact)).filter(fact => fact.includes(' weighs '));
  };
  offered = async () => {
    const printed = spyOn(console, 'log').mockImplementation(() => {});
    try {
      await runRepairCommand(this.engine, ['duplicate-facts', '--json']);
      return JSON.parse(printed.mock.calls.map(line => line.join(' ')).join('\n')).results[0].pending ?? 0;
    } finally { printed.mockRestore(); }
  };
  note = async (slug: string, date: string | null, value: number, more = '') => {
    await this.put(slug, `---\ntitle: ${slug}\ntype: meeting\n${date ? `date: ${date}\n` : ''}---\n${claim(value)}. The remaining time covered the quarterly budget review and the open invoices in some detail. ${more}\n`);
    await settleManagedGitEffects(this.engine);
    answers(value);
    const page = (await this.engine.getPage(slug, { sourceId: 'default' }))!;
    await runFactsBackstop({ slug, type: 'meeting', compiled_truth: page.compiled_truth, frontmatter: page.frontmatter, effective_date: page.effective_date } as never,
      { engine: this.engine, sourceId: 'default', sessionId: `put_page:${slug}`, source: 'mcp:put_page', mode: 'inline', notabilityFilter: 'high-only', visibility: 'world', requestId: randomUUID(), operationContext: this.ctx, remote: false } as never);
    await settleManagedGitEffects(this.engine);
  };
  turn = async (value: number, source: string, at: string, said: string) => { answers(value); await runFactsPipeline(said, { engine: this.engine, sourceId: 'default', sessionId: 'chat-1', source, turnAt: new Date(at), visibility: 'world', requestId: randomUUID(), operationContext: this.ctx, remote: false } as never); await settleManagedGitEffects(this.engine); };
  conversations = async (readings: ReadonlyArray<readonly [number, string]>) => {
    for (const [i, [value, date]] of readings.entries()) await this.op('put_page', { slug: `meetings/chat-${i}`, content: ['---', `title: Chat ${i}`, 'type: meeting', `date: ${date}`, '---',
      `**Alice Example:** I weighed ${value} kg on ${date}.`, '**Dana Example:** That matches my notes.', '**Alice Example:** Good, we can close this today.', '**Dana Example:** I will write it down for the others.', ''].join('\n') });
    await disposePersistenceConsumer(this.engine);
    const run = await runExtractConversationFactsCore(this.engine, { sourceId: 'default', types: ['meeting'], sleepMs: 0, overrideDisabled: true,
      extractor: async (input: { turnText: string }) => [...input.turnText.matchAll(/weighed (\d+) kg on ([\d-]+)/g)].map(([, value, date]) => ({ fact: claim(Number(value)), kind: 'fact', confidence: 0.9, entity_slug: ALICE, source: 'test',
        notability: 'high', ...typed(Number(value)), valid_from: new Date(date!) })) } as never);
    expect(run.pages_failed ?? 0).toBe(0);
  };
}

const row = (n: number, value: number, date: string, source: string, visibility = 'world') => `| ${n} | ${claim(value)} | fact | 1.0 | ${visibility} | medium | ${date} |  | ${source} |  | weight | ${value} | kg |  |`;
const fence = (...rows: string[]) => ['<!--- gbrain:facts:begin -->', '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context | claim_metric | claim_value | claim_unit | claim_period |',
  `|${'---|'.repeat(14)}`, ...rows, '<!--- gbrain:facts:end -->'].join('\n');
const table = (...rows: string[]) => parseFactsFence(fence(...rows)).facts;
const person = (values: number[], date = '', text = 'Short.') => `---\ntitle: Alice Example\ntype: person\n${date ? `date: ${date}\n` : ''}---\n${text}\n\n## Facts\n\n${fence(...values.map((value, i) => row(i + 1, value, '', 'user, notes')))}\n`;
/** The index as the version before #13840 left it: a later row with the words of an earlier one is not in it. */
const withoutRepeats = (engine: BrainEngine, rows: number[]) => engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw('DELETE FROM facts WHERE source_markdown_slug=$1 AND row_num=ANY($2::int[])', [ALICE, rows]), TEST_WRITE_ATTRIBUTION));

test('rows of one figure that moved in between are all indexed; repeats, and a private row after a shared one, are not', () => {
  for (const source of ['mcp:put_page', 'call notes']) {
    expect([...duplicateActiveFenceRows(table(row(1, 50, '', source), row(2, 40, '', source), row(3, 50, '', source), row(4, 50, '', source)))]).toEqual([4]);
    expect([...duplicateActiveFenceRows(table(row(1, 50, '', source), row(2, 50, '', source, 'private'), row(3, 50, '', source)))]).toEqual([2, 3]);
    expect([...duplicateActiveFenceRows(table(row(1, 50, '', source, 'private'), row(2, 50, '', source)))]).toEqual([]);
  }
  expect([...duplicateActiveFenceRows(table(row(1, 50, '2026-01-31', 'mcp:put_page'), row(2, 50, '2026-03-31', 'mcp:put_page'), row(3, 40, '2026-02-28', 'mcp:put_page')))]).toEqual([]);
  expect([...duplicateActiveFenceRows(table(row(1, 50, '2026-01-31', 'mcp:put_page'), row(2, 50, '2026-03-31', 'mcp:put_page'), row(3, 40, '2026-04-30', 'mcp:put_page')))]).toEqual([2]);
  expect([...duplicateActiveFenceRows(table(row(1, 50, '2026-01-31', 'mcp:put_page'), row(2, 40, '', 'mcp:put_page'), row(3, 50, '2026-03-31', 'mcp:put_page')))]).toEqual([]);
  expect([...duplicateActiveFenceRows(table(row(1, 50, '', 'mcp:put_page'), row(2, 40, '', 'mcp:put_page', 'private'), row(3, 50, '', 'mcp:put_page')))]).toEqual([]);
});

test('a table of years of readings is read once, not once for each pair of them', () => {
  let read = 0;
  const facts = table(...Array.from({ length: 300 }, (_, i) => row(i + 1, 70 + i % 2, new Date(Date.UTC(2022, 0, i + 1)).toISOString().slice(0, 10), 'mcp:put_page')))
    .map(f => Object.defineProperty({ ...f }, 'claimValue', { get: () => { read++; return f.claimValue; } }));
  expect(duplicateActiveFenceRows(facts).size).toBe(0);
  expect(read).toBeLessThanOrEqual(facts.length * 2);
});

for (const backend of testBackends()) describe(backend, () => {
  const scenario = (name: string, run: (b: Brain) => Promise<void>) => test(name, () => withEnv(env, () => managedBrain(async ({ engine, ctx }) => {
    await engine.setConfig('embedding_disabled', 'true');
    await engine.setConfig('facts.extraction_model', 'anthropic:claude-sonnet-4-6');
    const b = new Brain(engine, ctx);
    await b.op('put_page', { slug: ALICE, content: '---\ntitle: Alice Example\ntype: person\n---\nShort.\n' });
    await run(b);
  }, { databaseUrl: backend === 'postgres' ? process.env.DATABASE_URL : undefined, setup: async ({ root }) => { writeFileSync(join(root, 'README.md'), 'Example.\n'); durableGitRepo(root, ['README.md']); } })), 120_000);

  scenario('a private fact remembered again for every agent is still there for them after a night', async b => {
    expect(await b.remember({ fact: AWAY, visibility: 'private' })).toBe('inserted');
    expect(await b.recall(true)).toEqual([]);
    expect(await b.remember({ fact: AWAY, visibility: 'world' })).toBe('inserted');
    for (let night = 0; night < 2; night++) {
      await b.night();
      expect(await b.recall(true)).toEqual([expect.stringContaining(AWAY)]);
    }
  });

  scenario('a figure remembered without a date that goes back to an earlier value is a third reading, and repair offers none of them', async b => {
    for (const [value] of SERIES) expect(await b.remember({ fact: claim(value), ...typed(value) })).toBe('inserted');
    expect(await b.remember({ fact: claim(50), ...typed(50) })).toBe('duplicate');
    await b.night();
    expect(await b.values()).toEqual([50, 40, 50]);
    expect(await b.trajectory()).toEqual([50, 40, 50]);
    expect(await b.offered()).toBe(0);
  });

  for (const [name, date] of [['no date', ''], ['the date of its page', 'date: 2026-05-01\n']] as const) for (const saved of [true, false]) scenario(`readings in a facts table with ${name}, all saved at once, stay in their order: ${saved ? 'repair offers none' : 'the next one remembered counts'}`, async b => {
    const page = (...values: number[]) => b.put(ALICE, `---\ntitle: Alice Example\ntype: person\n${date}---\nShort.\n\n## Facts\n\n${fence(...values.map((value, i) => row(i + 1, value, '', 'user, notes')))}\n`);
    if (!saved) {
      await page(50, 40);
      await b.night();
      expect(await b.remember({ fact: claim(50), ...typed(50) })).toBe('inserted');
      expect(await b.remember({ fact: claim(50), ...typed(50) })).toBe('duplicate');
      await b.night();
      expect(await b.trajectory()).toEqual([50, 40, 50]);
      return;
    }
    await page(50, 40, 50);
    await b.night();
    expect(await b.values()).toEqual([50, 40, 50]);
    expect(await b.offered()).toBe(0);
    await page(50, 40, 40);
    await b.night();
    expect(await b.values()).toEqual([50, 40]);
  });

  for (const date of ['', '2026-05-01']) for (const how of ['the night', 'an edit of another sentence']) {
    const named = `${how}${date ? ', on a page with a date' : ''}`;
    scenario(`a reading an older version left out comes back in its place, not as the latest one: ${named}`, async b => {
      const back = async (values: number[]) => how === 'the night' ? b.night() : b.put(ALICE, person(values, date, 'Another sentence.'));
      const latest = async () => (await b.recall()).find(fact => fact.includes(' weighs '));
      await b.put(ALICE, person([50, 40, 50, 40, 60], date));
      await withoutRepeats(b.engine, [3, 4]);
      expect(await b.trajectory()).toEqual([50, 40, 60]);
      await back([50, 40, 50, 40, 60]);
      expect(await b.trajectory()).toEqual([50, 40, 50, 40, 60]);
      expect(await latest()).toContain(' 60 kg');
      expect(await b.command()).toEqual([60, 40, 50, 40, 50].map(claim));
      expect(await b.command('--limit', '1')).toEqual([claim(60)]);
      expect(await b.offered()).toBe(0);
    });
  }

  scenario('a reading that comes back stays before a newer one remembered since, here or on another page', async b => {
    await b.put(ALICE, person([50, 40, 50]));
    await withoutRepeats(b.engine, [3]);
    await b.engine.transaction(tx => withCoordinatedWrite(tx, ['default'], () => tx.executeRaw( // gbrain-allow-direct-insert: a reading another page holds
      "INSERT INTO facts (source_id, source_markdown_slug, entity_slug, fact, source, visibility, claim_metric, claim_value, claim_unit) VALUES ('default', 'meetings/chat', $1, $2, 'user, chat', 'world', 'weight', 60, 'kg')", [ALICE, claim(60)]), TEST_WRITE_ATTRIBUTION));
    await b.night();
    expect(await b.trajectory()).toEqual([50, 40, 50, 60]);
    expect(await b.remember({ fact: claim(50), ...typed(50) })).toBe('inserted');
    await b.night();
    expect(await b.trajectory()).toEqual([50, 40, 50, 60, 50]);
  });

  scenario('with more than fifty readings of one value, a note that repeats the latest one adds nothing', async b => {
    const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n)).toISOString().slice(0, 10);
    await b.put(ALICE, `---\ntitle: Alice Example\ntype: person\n---\nShort.\n\n## Facts\n\n${fence(...Array.from({ length: 120 }, (_, i) => row(i + 1, 50 + i % 2, day(i), 'mcp:put_page')))}\n`);
    for (const [i, slug] of ['meetings/note-a', 'meetings/note-b', 'meetings/note-a'].entries()) await b.note(slug, day(slug.endsWith('a') ? 121 : 122), 50, `Draft ${i}.`);
    expect(parseFactsFence((await b.op('get_page', { slug: ALICE })).compiled_truth).facts.length).toBe(121);
    expect((await b.values()).length).toBe(121);
  });

  scenario('told without a date between two dated notes, a value is still between them after a night', async b => {
    await b.note('meetings/note-a', '2026-11-02', 50);
    await b.remember({ fact: claim(40), ...typed(40) });
    await b.note('meetings/note-b', new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10), 50);
    await b.night();
    expect((await b.values()).sort()).toEqual([40, 50, 50]);
    expect(await b.offered()).toBe(0);
  });

  scenario('a value that only a note holds, which is private, counts for the owner', async b => {
    await b.remember({ fact: claim(50), ...typed(50) });
    await b.remember({ fact: claim(40), ...typed(40), visibility: 'private' });
    expect(await b.remember({ fact: claim(50), ...typed(50) })).toBe('inserted');
    await b.night();
    expect(await b.trajectory()).toEqual([50, 40, 50]);
    expect(await b.offered()).toBe(0);
  });

  scenario('all three readings reach the facts table of a page that is made later', async b => {
    for (const value of [50, 40, 50]) expect(await b.remember({ fact: `Bob Example weighs ${value} kg`, ...typed(value), entity: 'people/bob-example' })).toBe('inserted');
    await b.op('put_page', { slug: 'people/bob-example', content: '---\ntitle: Bob Example\ntype: person\n---\nShort.\n' });
    for (let night = 0; night < 2; night++) await b.night();
    expect(parseFactsFence((await b.op('get_page', { slug: 'people/bob-example' })).compiled_truth).facts.filter(f => f.active).map(f => f.claimValue)).toEqual([50, 40, 50]);
    expect(await b.values()).toEqual([50, 40, 50]);
  });

  scenario('a note without a date that is read again adds nothing', async b => {
    await b.note('meetings/plain-a', null, 50);
    await b.note('meetings/plain-b', null, 40);
    await b.note('meetings/plain-a', null, 50, 'The spelling was corrected.');
    expect(await b.values()).toEqual([50, 40]);
  });

  scenario('three dated notes give three readings, in whatever order they are read, and a repeated one adds nothing', async b => {
    for (const i of [2, 1, 0]) await b.note(`meetings/note-${i}`, SERIES[i]![1], SERIES[i]![0]);
    expect(await b.values()).toEqual([50, 40, 50]);
    await b.note('meetings/note-again', SERIES[0][1], 50);
    await b.night();
    expect(await b.trajectory()).toEqual([50, 40, 50]);
    await b.note('meetings/note-later', '2026-04-30', 50);
    await b.night();
    expect(await b.trajectory()).toEqual([50, 40, 50]);
  });

  scenario('three turns of one live chat give three readings, and the whole chat read again at its end or by the sweep adds none', async b => {
    await b.engine.setConfig('memory.auto_writeback', 'all');
    for (const [value, date] of SERIES) await b.turn(value, 'hook:writeback', date, `I was at the doctor on ${date}, and the scale showed ${value} kg this time.`);
    for (const source of ['hook:compact', 'sweep:corpus']) for (const value of [50, 40]) await b.turn(value, source, '2026-04-30', `We talked about the doctor and the scale, which showed ${value} kg (${source}).`);
    expect(await b.values()).toEqual([50, 40, 50]);
  });

  scenario('the sweep adds no reading to figures that were remembered with their dates', async b => {
    for (const [value, date] of SERIES.slice(0, 2)) expect(await b.remember({ fact: claim(value), ...typed(value), valid_from: date })).toBe('inserted');
    await b.turn(50, 'sweep:corpus', '2026-04-30', 'We talked about the doctor and the scale, which showed 50 kg.');
    expect(await b.values()).toEqual([50, 40]);
  });

  scenario('three conversations give three readings', async b => {
    await b.conversations(SERIES);
    expect(await b.trajectory()).toEqual([50, 40, 50]);
  });

  scenario('a private reading in between never shows in the answer to another writer', async b => {
    await b.remember({ fact: claim(50), ...typed(50), visibility: 'world' });
    await b.remember({ fact: claim(40), ...typed(40), visibility: 'private' });
    expect((await b.op('remember', { fact: claim(50), ...typed(50), entity: ALICE, provenance: 'user, chat', visibility: 'world' }, { ...b.ctx, remote: true })).status).toBe('duplicate');
  });
});

test('a reading an older version left out comes back in its place on a brain without a folder', () => withEnv(env, async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    await engine.setConfig('embedding_disabled', 'true');
    await importFromContent(engine, ALICE, person([50, 40, 50, 60]), { noEmbed: true });
    await runExtractFacts(engine, { sourceId: 'default' } as never);
    await engine.executeRaw('DELETE FROM facts WHERE row_num=3');
    for (let night = 0; night < 2; night++) await runExtractFacts(engine, { sourceId: 'default' } as never);
    expect((await engine.findTrajectory({ entitySlug: ALICE, metric: 'weight', sourceId: 'default' } as never)).map(p => p.value)).toEqual([50, 40, 50, 60]);
  } finally { await engine.disconnect(); }
}), 60_000);

test('three notes give three readings on a brain without a folder', () => withEnv(env, async () => {
  const engine = new PGLiteEngine();
  await engine.connect({});
  try {
    await engine.initSchema();
    await engine.putPage(ALICE, { title: 'Alice Example', type: 'person', compiled_truth: 'Short.' } as never);
    for (const [i, [value, date]] of SERIES.entries()) {
      answers(value);
      await runFactsBackstop({ slug: `meetings/note-${i}`, type: 'meeting', compiled_truth: `${claim(value)}. The remaining time covered the quarterly budget review and the open invoices in some detail.`, frontmatter: { date }, effective_date: new Date(date) } as never,
        { engine, sourceId: 'default', sessionId: `put_page:meetings/note-${i}`, source: 'mcp:put_page', mode: 'inline', notabilityFilter: 'high-only', visibility: 'world', remote: false } as never);
    }
    expect((await engine.findTrajectory({ entitySlug: ALICE, metric: 'weight', sourceId: 'default' } as never)).map(p => p.value)).toEqual([50, 40, 50]);
  } finally { await engine.disconnect(); }
}), 60_000);
