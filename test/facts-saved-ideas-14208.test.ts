/**
 * #14208: ideas `gbrain brainstorm` and `gbrain lsd` saved are a model's inventions, so no page of theirs is read for
 * facts, also one saved before the commands stamped `facts_backstop: false`. A note a person wrote still is. The facts
 * saved earlier are listed by `gbrain facts leftovers`, which changes nothing.
 *
 * The commands themselves write the pages, with a stubbed model. Made-up names only.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runBrainstormCommand, runLsdCommand } from '../src/commands/brainstorm.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { runFactsBackstop } from '../src/core/facts/backstop.ts';
import { isFactsBackstopEligible } from '../src/core/facts/eligibility.ts';
import { _resetCliOptionsForTest, getCliOptions, setCliOptions } from '../src/core/cli-options.ts';
import { operationsByName } from '../src/core/operations.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { emptyHome, withEnv } from './helpers/with-env.ts';

const INVENTED = 'Alice Example should sell Acme Example to Widget Labs before the spring.';
const BODY = 'Notes on what Acme Example could try next, written down over a long lunch with two colleagues. '.repeat(2);
const usage = { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 };
const say = (text: string) => __setChatTransportForTests(async () => ({ text, blocks: [{ type: 'text', text }], stopReason: 'end', usage, model: 'openai:gpt-test', providerId: 'openai' }));

for (const backend of testBackends()) describe(`saved ideas and facts (${backend})`, () => {
  let engine: BrainEngine;
  let close: () => Promise<void>;
  const home = emptyHome();
  const isolated = <T>(fn: () => Promise<T>) => withEnv({ GBRAIN_HOME: home, GBRAIN_NO_BRAINSTORM_PREVIEW: '1', DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, fn);
  const page = async (slug: string) => (await engine.getPage(slug, { sourceId: 'default' }))!;
  const factRows = () => engine.executeRaw<Record<string, unknown>>('SELECT * FROM facts ORDER BY id');

  beforeAll(async () => {
    if (backend === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
    else {
      const pglite = new PGLiteEngine();
      await pglite.connect({});
      await pglite.initSchema();
      engine = pglite;
      close = () => pglite.disconnect();
    }
    await engine.setConfig('embedding_model', 'openai:text-embedding-3-large');
    await engine.setConfig('embedding_dimensions', '1536');
    for (const [slug, type] of [['people/alice-example', 'person'], ['companies/acme-example', 'company'], ['notes/garden', 'note'], ['travel/coast', 'note'], ['music/scales', 'note']] as const) {
      await engine.putPage(slug, { type, title: slug.split('/')[1]!, compiled_truth: `A short made-up page about ${slug}.` }, { sourceId: 'default' });
    }
  }, 120_000);
  afterEach(() => { __setChatTransportForTests(null); __setEmbedTransportForTests(null); resetGateway(); });
  afterAll(async () => { await disposePersistenceConsumer(engine); await close(); });

  /** Runs the real command and returns the page it saved. */
  async function saveIdeas(command: typeof runBrainstormCommand, label: 'brainstorm' | 'lsd') {
    configureGateway({ chat_model: 'openai:gpt-test', embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, env: { OPENAI_API_KEY: 'test' } });
    __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array(1536).fill(0.01)) })) as never);
    say(JSON.stringify({ ideas: [{ text: INVENTED, close_slug: 'companies/acme-example', far_slug: 'notes/garden' }] }));
    const quiet = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation(() => {})];
    try { await isolated(() => command(engine, ['What should Alice Example do next?', '--yes', '--save'])); }
    finally { quiet.forEach(spy => spy.mockRestore()); }
    const [row] = await engine.executeRaw<{ slug: string }>(`SELECT slug FROM pages WHERE slug LIKE $1 ORDER BY id DESC LIMIT 1`, [`wiki/ideas/%-${label}-%`]);
    return page(row!.slug);
  }

  async function extract(p: Awaited<ReturnType<typeof page>>, frontmatter = p.frontmatter) {
    configureGateway({ chat_model: 'openai:gpt-test', env: { OPENAI_API_KEY: 'test' } });
    say(JSON.stringify({ facts: [{ fact: INVENTED, kind: 'fact', entity: 'people/alice-example', confidence: 0.9, notability: 'high' }] }));
    return isolated(() => runFactsBackstop({ slug: p.slug, type: p.type, compiled_truth: p.compiled_truth, frontmatter },
      { engine, sourceId: 'default', sessionId: null, source: 'sync:import', mode: 'inline', visibility: 'world', remote: false }));
  }

  for (const [label, command] of [['brainstorm', runBrainstormCommand], ['lsd', runLsdCommand]] as const) {
    test(`a page gbrain ${label} saves opts out of facts, and one saved before the stamp is left out too`, async () => {
      const saved = await saveIdeas(command, label);
      expect(saved.frontmatter).toMatchObject({ mode: label, facts_backstop: false });
      const { facts_backstop: _stamp, ...before } = saved.frontmatter;
      const headerLost = { ...saved, slug: saved.slug.replace(/[0-9a-f]{6}$/, '1a2b3c') };
      for (const [p, frontmatter] of [[saved, saved.frontmatter], [saved, before], [headerLost, {}]] as const) {
        expect(await extract(p, frontmatter)).toMatchObject({ inserted: 0, skipped: 'eligibility_failed:saved_idea' });
      }
      expect(await factRows()).toEqual([]);
    }, 120_000);
  }

  test.each([
    ['wiki/ideas/2026-12-20-pricing', {}],
    ['wiki/ideas/2026-12-20-brainstorm-with-bob', {}],
    ['wiki/ideas/2026-12-20-brainstorm-next-decade', {}],
    ['notes/offsite', { mode: 'brainstorm' }],
  ])('a note a person wrote still gets its facts: %s %p', async (slug, frontmatter) => {
    await engine.putPage(slug, { type: 'note', title: 'Notes', compiled_truth: BODY, frontmatter }, { sourceId: 'default' });
    const result = await extract(await page(slug));
    expect(result).toMatchObject({ mode: 'inline', inserted: 1 });
    await engine.executeRaw('DELETE FROM facts');
  }, 60_000);

  test('gbrain facts leftovers lists the facts saved from ideas with their forget line, and changes nothing', async () => {
    const { findLeftoverFacts, forgetCommand } = await import('../src/core/facts/leftover-facts.ts');
    const { runFactsCommand } = await import('../src/commands/facts.ts');
    const { savedIdeaPageSql } = await import('../src/core/facts/idea-pages.ts');
    const [idea] = await engine.executeRaw<{ id: number; slug: string }>("SELECT id, slug FROM pages WHERE slug LIKE 'wiki/ideas/%-brainstorm-what-%'");
    // What earlier versions left behind: named by its page, by its derivation edge, and by a page that is gone.
    const add = async (fact: string, context: string | null, source = 'sync:import', entity_slug: string | null = null) =>
      Number((await engine.insertFact({ fact, kind: 'fact', source, visibility: 'world', context, entity_slug }, { source_id: 'default' })).id);
    const named = await add(INVENTED, `${idea!.slug} — entity inferred from mention`);
    const edged = await add('Widget Labs will buy Acme Example.', null, 'mcp:put_page', 'companies/acme-example');
    await engine.executeRaw(`INSERT INTO derivation_inputs(derived_table, derived_id, input_table, input_id, source_id) VALUES ('facts', $1, 'pages', $2, 'default')`, [String(edged), String(idea!.id)]);
    const gone = await add('Alice Example will move to the coast.', 'wiki/ideas/2026-11-02-lsd-gone-page-1a2b3c');
    await add('Acme Example ships weekly.', 'wiki/ideas/2026-12-20-brainstorm-with-bob');
    await add('Alice Example likes tea.', idea!.slug, 'cli:remember');
    await add('Acme Example has two founders.', 'companies/acme-example', 'sync:import', 'companies/acme-example');

    const before = await factRows();
    const report = await findLeftoverFacts(engine);
    expect(report.ideas.map(f => f.id).sort((a, b) => a - b)).toEqual([named, edged, gone]);
    expect(report.ideas.find(f => f.id === edged)!.page).toBe(idea!.slug);
    expect(report.own_page).toBe(1);

    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
    try { expect(await runFactsCommand(engine, ['leftovers'], { engine: engine.kind } as never, 'default')).toBe(0); } finally { log.mockRestore(); }
    for (const id of [named, edged, gone]) expect(lines.join('\n')).toContain(`  gbrain forget ${id} --brain host --source default\n`);
    // The line names the brain and source it read, so it withdraws the same fact when it is run somewhere else.
    setCliOptions({ ...getCliOptions(), brain: 'archive-example' });
    try { expect(forgetCommand({ id: named, source_id: 'default' })).toBe(`gbrain forget ${named} --brain archive-example --source default`); } finally { _resetCliOptionsForTest(); }
    expect(lines.join('\n')).not.toContain('purge');
    expect(await factRows()).toEqual(before);

    // The SQL and the write-time check agree on every page.
    const pages = await engine.executeRaw<{ slug: string; idea: boolean }>(`SELECT p.slug, ${savedIdeaPageSql('p')} AS idea FROM pages p`);
    for (const row of pages) {
      const p = await page(row.slug);
      expect([row.slug, row.idea]).toEqual([row.slug, (isFactsBackstopEligible(row.slug, p) as { reason?: string }).reason === 'saved_idea']);
    }

    const ctx = { engine, config: { engine: engine.kind, embedding_disabled: true }, remote: false, sourceId: 'default', dryRun: false, logger: { info() {}, warn() {}, error() {} } } as never;
    await isolated(() => operationsByName.forget!.handler(ctx, { id: String(named) }) as Promise<unknown>);
    expect((await findLeftoverFacts(engine)).ideas.map(f => f.id)).not.toContain(named);
    expect(await factRows()).toHaveLength(before.length);
  }, 120_000);
});
