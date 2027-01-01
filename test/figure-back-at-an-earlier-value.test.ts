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
import { runRepairCommand } from '../src/commands/repair.ts';
import { __setChatTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { duplicateActiveFenceRows } from '../src/core/facts/extract-from-fence.ts';
import { parseFactsFence } from '../src/core/facts-fence.ts';
import { operationsByName, type OperationContext } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { durableGitRepo } from './helpers/git-publication.ts';
import { LEGACY_EMBEDDING_CONFIG } from './helpers/legacy-embedding-config.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

type Json = Record<string, any>;
const ALICE = 'people/alice-example', AWAY = 'Alice Example works from the Lisbon office';
const env = { ANTHROPIC_API_KEY: 'not-a-real-key' };
const SERIES = [[50, '2026-01-31'], [40, '2026-02-28'], [50, '2026-03-31']] as const;
const claim = (value: number) => `Alice Example weighs ${value} kg`;
const typed = (value: number) => ({ claim_metric: 'weight', claim_value: value, claim_unit: 'kg' });

afterEach(() => { __setChatTransportForTests(null); resetGateway(); });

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
    configureGateway({ ...LEGACY_EMBEDDING_CONFIG, embedding_disabled: true, env } as never);
    __setChatTransportForTests((async () => ({ text: JSON.stringify({ facts: [{ fact: claim(value), kind: 'fact', entity: ALICE, confidence: 0.95, notability: 'high', metric: 'weight', value, unit: 'kg' }] }), blocks: [], stopReason: 'end',
      model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 } })) as never);
    const page = (await this.engine.getPage(slug, { sourceId: 'default' }))!;
    await runFactsBackstop({ slug, type: 'meeting', compiled_truth: page.compiled_truth, frontmatter: page.frontmatter, effective_date: page.effective_date } as never,
      { engine: this.engine, sourceId: 'default', sessionId: `put_page:${slug}`, source: 'mcp:put_page', mode: 'inline', notabilityFilter: 'high-only', visibility: 'world', requestId: randomUUID(), operationContext: this.ctx, remote: false } as never);
    await settleManagedGitEffects(this.engine);
  };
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

test('rows of one figure that moved in between are all indexed; repeats, and a private row after a shared one, are not', () => {
  for (const source of ['mcp:put_page', 'call notes']) {
    expect([...duplicateActiveFenceRows(table(row(1, 50, '', source), row(2, 40, '', source), row(3, 50, '', source), row(4, 50, '', source)))]).toEqual([4]);
    expect([...duplicateActiveFenceRows(table(row(1, 50, '', source), row(2, 50, '', source, 'private'), row(3, 50, '', source)))]).toEqual([2, 3]);
    expect([...duplicateActiveFenceRows(table(row(1, 50, '', source, 'private'), row(2, 50, '', source)))]).toEqual([]);
  }
  expect([...duplicateActiveFenceRows(table(row(1, 50, '2026-01-31', 'mcp:put_page'), row(2, 50, '2026-03-31', 'mcp:put_page'), row(3, 40, '2026-02-28', 'mcp:put_page')))]).toEqual([]);
  expect([...duplicateActiveFenceRows(table(row(1, 50, '2026-01-31', 'mcp:put_page'), row(2, 50, '2026-03-31', 'mcp:put_page'), row(3, 40, '2026-04-30', 'mcp:put_page')))]).toEqual([2]);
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
