/**
 * Pages gbrain saves as private.
 *
 * Protects: a page that think, brainstorm, lsd or drift made from a private page, or was asked to save as private
 * (`--visibility private`, `dream.drift.visibility`), has the owner's private mark in the write that stores its text, so
 * nobody else reads it at any moment; a page made from open pages without the option is open.
 * Fails when: such a page is stored open even once, or a value gbrain can't use saves an open page or pays for a model call.
 * Seams: injected chat transport. PGLite in the unit lane; the e2e wrapper reruns the cases on Postgres.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import type { ChunkInput } from '../src/core/types.ts';
import { __setChatTransportForTests, __setEmbedTransportForTests, configureGateway, resetGateway } from '../src/core/ai/gateway.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runPhaseDrift } from '../src/core/cycle/drift.ts';
import { runThinkCli } from '../src/commands/think.ts';
import { setCliExitVerdict } from '../src/core/cli-force-exit.ts';
import { persistSavedIdea, runBrainstormCommand, runLsdCommand } from '../src/commands/brainstorm.ts';
import { persistSynthesis } from '../src/core/think/index.ts';
import { withCallerAccess } from '../src/core/search/private-visibility.ts';
import { serializeMarkdown } from '../src/core/markdown.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { installFixtureChunks } from './helpers/page-projection.ts';
import { managedBrain } from './helpers/managed-brain.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

const DAY = new Date().toISOString().slice(0, 10);
const SAID = 'Quartz heron opens in spring';
const NOTE = 'notes/launch-review';
const QUESTION = 'launch review';
const ANSWER = `synthesis/launch-review-${DAY}`;

/** Records the label of every row version of a page that is written. */
const watchLabels = async (on: BrainEngine) => {
  await on.executeRaw('CREATE TABLE IF NOT EXISTS stored_labels (n serial, slug text, label text)');
  await on.executeRaw(`CREATE OR REPLACE FUNCTION keep_stored_label() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
    INSERT INTO stored_labels (slug, label) VALUES (NEW.slug, COALESCE(NEW.frontmatter->>'visibility', 'open')); RETURN NULL; END $f$`);
  await on.executeRaw('CREATE OR REPLACE TRIGGER keep_stored_label AFTER INSERT OR UPDATE ON pages FOR EACH ROW EXECUTE FUNCTION keep_stored_label()');
};
const storedLabels = async (on: BrainEngine, slug: string) => [...new Set((await on.executeRaw<{ label: string }>('SELECT label FROM stored_labels WHERE slug=$1 ORDER BY n', [slug])).map(row => row.label))];
const answered = (text: string) => ({ question: QUESTION, answer: text, citations: [], gaps: [], pagesGathered: 1, takesGathered: 0, graphHits: 0, modelUsed: 'm', rounds: 1, warnings: [], synthesisOk: true,
  taint_refs: [{ table: 'pages', sourceId: 'default', slug: NOTE }] }) as never;
const idea = (text: string) => serializeMarkdown({ question: 'q', source_kind: 'brainstorm' }, text, '', { type: 'note', title: 'Launch ideas', tags: [] });

for (const kind of testBackends()) {
  describe(`a page saved as private (${kind})`, () => {
    let engine: BrainEngine;
    let close: (() => Promise<void>) | undefined;
    let calls = 0;
    const prompts: string[] = [];
    let judging = true;
    const home = mkdtempSync(join(tmpdir(), 'gbrain-save-private-'));

    beforeAll(async () => {
      configureGateway({ embedding_model: 'openai:text-embedding-3-large', embedding_dimensions: 1536, chat_model: 'anthropic:claude-sonnet-4-6', env: { ANTHROPIC_API_KEY: 'fake-not-used', OPENAI_API_KEY: 'fake-not-used' } });
      __setEmbedTransportForTests((async ({ values }: { values: string[] }) => ({ embeddings: values.map(() => Array.from({ length: 1536 }, (_, i) => i === 10 ? 1 : 0)), usage: { tokens: 1 } })) as never);
      __setChatTransportForTests(async (opts: any) => {
        calls++;
        const seen = (opts.messages as Array<{ content: unknown }>).map(m => typeof m.content === 'string' ? m.content : JSON.stringify(m.content)).join('\n');
        prompts.push(seen);
        const text = /\(close=.* × far=.*\)/.test(seen)
          ? !judging ? 'nothing usable' : JSON.stringify({ ideas: [...seen.matchAll(/## Idea (\S+)/g)].map(m => ({ id: m[1], scores: { originality: 4, resistance: 4, thesis_density: 4, concrete_grounding: 4, cognitive_load: 4 }, note: 'ok' })) })
          : seen.includes('## Idea 1') ? `1. ${SAID} one\n2. ${SAID} two` : JSON.stringify({ answer: `${SAID}.`, citations: [], gaps: [] });
        return { text, blocks: [{ type: 'text', text }], stopReason: 'end', model: 'anthropic:claude-sonnet-4-6', providerId: 'anthropic',
          usage: { input_tokens: 10, output_tokens: 10, cache_read_tokens: 0, cache_creation_tokens: 0 } } as never;
      });
      if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(requirePostgresTestDatabase()));
      else { const pglite = new PGLiteEngine(); await pglite.connect({}); await pglite.initSchema(); engine = pglite; }
      await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
      await watchLabels(engine);
    }, 120_000);
    afterAll(async () => {
      __setChatTransportForTests(null);
      __setEmbedTransportForTests(null);
      if (close) await close(); else await engine.disconnect();
      resetGateway();
      rmSync(home, { recursive: true, force: true });
    });
    const putNote = async (i: number, slug: string, frontmatter: Record<string, unknown> = {}, sourceId = 'default') => {
      const text = i < 2 ? `launch review anchor ${slug}` : `Far content about tides ${slug}`;
      const page = await engine.putPage(slug, { type: 'note', title: slug, compiled_truth: text, timeline: '', frontmatter }, { sourceId });
      await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: text, chunk_source: 'compiled_truth', embedding: Float32Array.from({ length: 1536 }, (_, d) => d === (i < 2 ? 10 + i : 200 + i) ? 1 : 0), token_count: 6 }] satisfies ChunkInput[], { sourceId });
      return page;
    };
    beforeEach(async () => {
      calls = 0;
      await engine.unsetConfig('dream.drift.visibility');
      await engine.executeRaw('DELETE FROM pages');
      await engine.executeRaw('DELETE FROM stored_labels');
      for (const [i, slug] of [NOTE, 'notes/launch-venue', 'concepts/tide-a', 'concepts/tide-b', 'people/alice-example', 'people/bob-example'].entries()) {
        const page = await putNote(i, slug);
        if (i === 0) {
          await engine.addTakesBatch([{ page_id: page.id, row_num: 1, claim: 'The launch is ready', kind: 'take', holder: 'world', weight: 0.6 }]);
          await engine.addTimelineEntriesBatch(['a', 'b'].map(summary => ({ slug, date: DAY, source: 'meeting', summary: `Reviewed ${summary}` })));
        }
      }
    });

    const remote = async (op: string, args: Record<string, unknown>) => JSON.stringify(await dispatchToolCall(engine, op, args,
      { remote: true, transport: 'http', sourceId: 'default', takesHoldersAllowList: ['world'] }).catch(error => String(error)));
    const othersSee = async (slug: string) => (await Promise.all([remote('get_page', { slug }), remote('get_versions', { slug, include_body: true }), remote('search', { query: 'quartz heron' }), remote('list_pages', {})])).join('\n');
    const ownerSees = async (slug: string) => JSON.stringify(await dispatchToolCall(engine, 'get_page', { slug }, { remote: false, sourceId: 'default' }));
    /** Runs a command as the CLI does; `exit` is the code it left with, `said` what it printed to stderr. */
    const cli = async (run: () => Promise<void>): Promise<{ exit: number | null; said: string }> => {
      const said: string[] = [];
      const left = new Error('left');
      let exit: number | null = null;
      const spies = [spyOn(console, 'log').mockImplementation(() => {}), spyOn(console, 'error').mockImplementation((...parts) => { said.push(parts.join(' ')); }),
        spyOn(process.stderr, 'write').mockImplementation(((text: string) => { said.push(String(text)); return true; }) as never),
        spyOn(process, 'exit').mockImplementation(((code?: number) => { exit = code ?? 0; throw left; }) as never)];
      try { await withEnv({ GBRAIN_HOME: home, GBRAIN_NO_BRAINSTORM_PREVIEW: '1' }, run); } catch (error) { if (error !== left) throw error; } finally { for (const spy of spies) spy.mockRestore(); setCliExitVerdict(0); }
      return { exit, said: said.join('\n') };
    };
    /** The judge answers nothing usable, so the run keeps its checkpoint, and the page can't be stored. */
    const withFailingSave = async (run: () => Promise<void>) => {
      const read = engine.readPageSnapshot;
      judging = false;
      engine.readPageSnapshot = async function (this: BrainEngine, ...args: Parameters<BrainEngine['readPageSnapshot']>) {
        if (args[0].startsWith('wiki/ideas/')) throw new Error('connection lost');
        return read.apply(this, args);
      } as typeof engine.readPageSnapshot;
      try { await run(); } finally { engine.readPageSnapshot = read; judging = true; }
    };
    const saved = async (pattern: string) => (await engine.executeRaw<{ slug: string }>('SELECT slug FROM pages WHERE slug LIKE $1', [pattern])).map(row => row.slug);

    test('think saves an answer that only the owner reads, from its first write', async () => {
      expect(await cli(() => runThinkCli(engine, [QUESTION, '--save', '--visibility', 'private']))).toMatchObject({ exit: null });
      expect(await saved('synthesis/%')).toEqual([ANSWER]);
      expect(await storedLabels(engine, ANSWER)).toEqual(['private']);
      expect(await othersSee(ANSWER)).not.toContain(SAID);
      expect(await ownerSees(ANSWER)).toContain(SAID);
    }, 60_000);

    let judged = 0;
    const drift = () => runPhaseDrift(engine, { dryRun: false, auditPath: join(home, 'audit.jsonl'), judge: async () => { judged++; return { drifted: true, confidence: 0.9, reasoning: `${SAID} ${judged}` }; } });
    /** Every command that saves a page, with the pattern of the page it saves. */
    const writers = (): Array<[string, () => Promise<unknown>, string]> => [
      ['think', () => cli(() => runThinkCli(engine, [QUESTION, '--save'])), 'synthesis/%'],
      ['the think operation', () => dispatchToolCall(engine, 'think', { question: QUESTION, save: true }, { remote: false, sourceId: 'default' }), 'synthesis/%'],
      ['brainstorm', () => cli(() => runBrainstormCommand(engine, [QUESTION])), 'wiki/ideas/%-brainstorm-%'],
      ['lsd', () => cli(() => runLsdCommand(engine, [QUESTION, '--save'])), 'wiki/ideas/%-lsd-%'],
      ['drift', drift, 'reports/drift%'],
    ];

    test.each([['visibility', 'private'], ['access', 'private']])('a page made from one with %s: %s is private from its first write, one made from open pages is not', async (key, value) => {
      await engine.setConfig('dream.drift.enabled', 'true');
      for (const [name, write, pattern] of writers()) {
        await engine.executeRaw("DELETE FROM pages WHERE slug LIKE 'synthesis/%' OR slug LIKE 'wiki/%' OR slug LIKE 'reports/%'");
        await engine.executeRaw('DELETE FROM stored_labels');
        await putNote(0, NOTE);
        await write();
        const [open] = await saved(pattern);
        expect([name, await storedLabels(engine, open!)]).toEqual([name, ['open']]);
        expect(await othersSee(open!)).toContain(SAID);
        await engine.executeRaw('DELETE FROM pages WHERE slug=$1', [open]);
        await engine.executeRaw('DELETE FROM stored_labels');
        await putNote(0, NOTE, { [key]: value });
        await write();
        const [slug] = await saved(pattern);
        expect([name, await storedLabels(engine, slug!)]).toEqual([name, ['private']]);
        expect([name, (await othersSee(slug!)).includes(SAID)]).toEqual([name, false]);
        expect(await ownerSees(slug!)).toContain(SAID);
      }
    }, 120_000);

    test('an answer whose graph evidence names a private page is private', async () => {
      const link = (from: string, to: string, type: string) => engine.addLink(from, to, '', type, 'test', undefined, undefined, { fromSourceId: 'default', toSourceId: 'default' });
      const ask = async (question: string) => {
        const before = await saved('synthesis/%');
        prompts.length = 0;
        await cli(() => runThinkCli(engine, [question, '--save']));
        expect(prompts.join('\n')).toMatch(/Graph evidence[^\n]*companies\/quiet-example/);
        const added = (await saved('synthesis/%')).filter(slug => !before.includes(slug));
        expect(added).toHaveLength(1);
        return added[0]!;
      };
      const company = (frontmatter: Record<string, unknown>) => engine.putPage('companies/quiet-example', { type: 'company', title: 'Quiet Example', compiled_truth: '', timeline: '', frontmatter }, { sourceId: 'default' });
      for (const [slug, title] of [['people/alice-example', 'Alice Example'], ['people/bob-example', 'Bob Example']] as const) {
        await engine.putPage(slug, { type: 'person', title, compiled_truth: `# ${title}`, timeline: '' }, { sourceId: 'default' });
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: `# ${title}`, chunk_source: 'compiled_truth', token_count: 3 }]);
      }
      await company({});
      await link('people/alice-example', 'companies/quiet-example', 'invested_in');
      await link('people/bob-example', 'companies/quiet-example', 'founded');
      expect(await remote('get_page', { slug: await ask('Who founded the companies Alice Example invested in?') })).toContain(SAID);
      await company({ visibility: 'private' });
      const quiet = await ask('Who founded the companies that Alice Example invested in?');
      expect(await ownerSees(quiet)).toContain(SAID);
      expect(await remote('get_page', { slug: quiet })).not.toContain(SAID);
      expect(await storedLabels(engine, quiet)).toEqual(['private']);
    }, 60_000);

    test('an answer that names a link only a private page states is private', async () => {
      const note = (slug: string, frontmatter: Record<string, unknown> = {}) => engine.putPage(slug, { type: 'note', title: slug, compiled_truth: '', timeline: '', frontmatter }, { sourceId: 'default' });
      const link = (from: string, to: string, type: string, origin: string) => engine.addLink(from, to, '', type, 'manual', origin, 'body', { fromSourceId: 'default', toSourceId: 'default', originSourceId: 'default' });
      const ask = async (question: string, ...more: string[]) => {
        const before = await saved('synthesis/%');
        prompts.length = 0;
        await cli(() => runThinkCli(engine, [question, '--save', ...more]));
        expect(prompts.join('\n')).toMatch(more.length ? /Reachable: [^\n]*companies\/open-example/ : /Graph evidence[^\n]*alice-example -invested_in-> companies\/open-example/);
        const added = (await saved('synthesis/%')).filter(slug => !before.includes(slug));
        expect(added).toHaveLength(1);
        return [await storedLabels(engine, added[0]!), (await remote('get_page', { slug: added[0]! })).includes(SAID)];
      };
      for (const [slug, type, title] of [['people/alice-example', 'person', 'Alice Example'], ['people/bob-example', 'person', 'Bob Example'], ['companies/open-example', 'company', 'Open Example']] as const) {
        await engine.putPage(slug, { type, title, compiled_truth: `# ${title}`, timeline: '' }, { sourceId: 'default' });
        await installFixtureChunks(engine, slug, [{ chunk_index: 0, chunk_text: `# ${title}`, chunk_source: 'compiled_truth', token_count: 3 }]);
      }
      await note('meetings/quiet', { visibility: 'private' });
      await note('meetings/open');
      await link('people/alice-example', 'companies/open-example', 'invested_in', 'meetings/quiet');
      await link('people/bob-example', 'companies/open-example', 'founded', 'meetings/open');
      expect(await ask('Who founded the companies Alice Example invested in?')).toEqual([['private'], false]);
      expect(await ask('What is around her?', '--anchor', 'people/alice-example')).toEqual([['private'], false]);
      await link('people/alice-example', 'companies/open-example', 'invested_in', 'meetings/open');
      expect(await ask('Who founded the companies that Alice Example invested in?')).toEqual([['open'], true]);
      expect(await ask('What is there around her?', '--anchor', 'people/alice-example')).toEqual([['open'], true]);
    }, 60_000);

    test('new text from a private page closes a page somebody had opened', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      for (const [name, write, pattern] of writers().filter(([name]) => name === 'think' || name === 'drift')) {
        await putNote(0, NOTE);
        await write();
        const [slug] = await saved(pattern);
        await engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter||'{"visibility":"world"}' WHERE slug=$1`, [slug]);
        expect(await othersSee(slug!)).toContain(SAID);
        await putNote(0, NOTE, { visibility: 'private' });
        await write();
        expect([name, (await othersSee(slug!)).includes(SAID)]).toEqual([name, false]);
        expect(await ownerSees(slug!)).toContain(SAID);
      }
    }, 60_000);

    test('an answer from a page in another source is private in the default one', async () => {
      await engine.executeRaw(`INSERT INTO sources(id,name,config) VALUES('vault','vault','{"federated":true}') ON CONFLICT DO NOTHING`);
      try {
        await engine.executeRaw('DELETE FROM pages');
        await putNote(0, NOTE, { visibility: 'private' }, 'vault');
        await cli(() => runThinkCli(engine, [QUESTION, '--save']));
        expect(await engine.executeRaw('SELECT source_id FROM pages WHERE slug=$1', [ANSWER])).toEqual([{ source_id: 'default' }]);
        expect(await storedLabels(engine, ANSWER)).toEqual(['private']);
        expect(await othersSee(ANSWER)).not.toContain(SAID);
      } finally {
        await engine.executeRaw("DELETE FROM pages WHERE source_id='vault'");
        await engine.executeRaw("DELETE FROM sources WHERE id='vault'");
      }
    }, 60_000);

    test.each([['brainstorm', 'still private', runBrainstormCommand, []], ['lsd', 'still private', runLsdCommand, ['--save']], ['brainstorm', 'opened since', runBrainstormCommand, []]] as const)('%s ideas made from a private page are private when the run is resumed, that page %s', async (name, since, run, flags) => {
      await putNote(0, NOTE, { visibility: 'private' });
      const stopped = await cli(() => withFailingSave(() => run(engine, [QUESTION, ...flags])));
      expect(await saved('wiki/ideas/%')).toEqual([]);
      if (since === 'opened since') await putNote(0, NOTE);
      await cli(() => run(engine, [QUESTION, ...flags, '--resume', /--resume (\S+)/.exec(stopped.said)![1]!]));
      const [slug] = await saved(`wiki/ideas/%-${name}-%`);
      expect(await storedLabels(engine, slug!)).toEqual(['private']);
      expect(await othersSee(slug!)).not.toContain(SAID);
    }, 60_000);

    test('without the option an answer is open, and asking for private closes that page and its older versions', async () => {
      await cli(() => runThinkCli(engine, [QUESTION, '--save']));
      expect(await storedLabels(engine, ANSWER)).toEqual(['open']);
      expect(await othersSee(ANSWER)).toContain(SAID);
      await cli(() => runThinkCli(engine, [QUESTION, '--save', '--visibility', 'private']));
      expect(await storedLabels(engine, ANSWER)).toEqual(['open', 'private']);
      expect(await othersSee(ANSWER)).not.toContain(SAID);
      await cli(() => runThinkCli(engine, [QUESTION, '--save']));
      expect((await storedLabels(engine, ANSWER)).at(-1)).toBe('private');
      expect(await othersSee(ANSWER)).not.toContain(SAID);
    }, 60_000);

    test.each([['brainstorm', runBrainstormCommand, []], ['lsd', runLsdCommand, ['--save']]] as const)('%s saves an idea page that only the owner reads, from its first write', async (name, run, flags) => {
      await cli(() => run(engine, [QUESTION, ...flags]));
      const [open] = await saved(`wiki/ideas/%-${name}-%`);
      expect(await storedLabels(engine, open!)).toEqual(['open']);
      expect(await othersSee(open!)).toContain(SAID);
      await engine.executeRaw('DELETE FROM pages WHERE slug=$1', [open]);
      expect(await cli(() => run(engine, [QUESTION, ...flags, '--visibility', 'private']))).toMatchObject({ exit: null });
      const [closed] = await saved(`wiki/ideas/%-${name}-%`);
      expect(await storedLabels(engine, closed!)).toEqual(['private']);
      expect(await othersSee(closed!)).not.toContain(SAID);
      expect(await ownerSees(closed!)).toContain(SAID);
    }, 60_000);

    test.each([['brainstorm', runBrainstormCommand, []], ['lsd', runLsdCommand, ['--save']]] as const)('a %s run that stopped before it saved is still private when it is resumed', async (name, run, flags) => {
      const stopped = await cli(() => withFailingSave(() => run(engine, [QUESTION, ...flags, '--visibility', 'private'])));
      expect(await saved('wiki/ideas/%')).toEqual([]);
      const id = /--resume (\S+)/.exec(stopped.said)![1]!;
      await cli(() => run(engine, [QUESTION, ...flags, '--resume', id]));
      const [slug] = await saved(`wiki/ideas/%-${name}-%`);
      expect(await storedLabels(engine, slug!)).toEqual(['private']);
      expect(await othersSee(slug!)).not.toContain(SAID);
      expect(await ownerSees(slug!)).toContain(SAID);
    }, 60_000);

    test('a page somebody opened since stays open when its run is resumed, and a deleted one comes back private', async () => {
      const slug = 'wiki/ideas/opened';
      const save = (text: string) => persistSavedIdea(engine, { slug, content: idea(text), provenanceVia: 'brainstorm', private: 'before' });
      await save(SAID);
      expect(await storedLabels(engine, slug)).toEqual(['private']);
      await engine.executeRaw(`UPDATE pages SET frontmatter=frontmatter||'{"visibility":"world"}' WHERE slug=$1`, [slug]);
      await save(`${SAID} again`);
      expect(await othersSee(slug)).toContain(`${SAID} again`);
      await engine.softDeletePage(slug, { sourceId: 'default' });
      await save(`${SAID} later`);
      expect(await ownerSees(slug)).toContain(`${SAID} later`);
      expect(await othersSee(slug)).not.toContain(SAID);
    }, 60_000);

    test('the think operation saves a private page on the brain\'s own machine', async () => {
      const think = (args: Record<string, unknown>) => dispatchToolCall(engine, 'think', { question: QUESTION, ...args }, { remote: false, sourceId: 'default' });
      for (const args of [{ save: true, visibility: 'Private' }, { visibility: 'private' }]) expect(JSON.stringify(await think(args))).toContain('invalid_params');
      expect(calls).toBe(0);
      await think({ save: true, visibility: 'private' });
      expect(await storedLabels(engine, ANSWER)).toEqual(['private']);
      expect(await othersSee(ANSWER)).not.toContain(SAID);
    }, 60_000);

    test('a value gbrain cannot use, or nothing to save, refuses before a model is called', async () => {
      const runs: Array<() => Promise<void>> = [];
      for (const value of [['Private'], ['world'], ['']]) {
        runs.push(() => runThinkCli(engine, [QUESTION, '--save', '--visibility', ...value]), () => runBrainstormCommand(engine, [QUESTION, '--visibility', ...value]));
      }
      runs.push(() => runThinkCli(engine, [QUESTION, '--save', '--visibility']), () => runBrainstormCommand(engine, [QUESTION, '--visibility']), () => runThinkCli(engine, [QUESTION, '--visibility', 'private']),
        () => runThinkCli(engine, [QUESTION, '--save', '--visibility', 'private', '--visibility', 'world']),
        () => runBrainstormCommand(engine, [QUESTION, '--no-save', '--visibility', 'private']), () => runBrainstormCommand(engine, [QUESTION, '--json', '--visibility', 'private']), () => runLsdCommand(engine, [QUESTION, '--visibility', 'private']));
      for (const run of runs) {
        const { exit, said } = await cli(run);
        expect(exit).toBeGreaterThan(0);
        expect(said).toContain('--visibility');
      }
      const remoteHome = mkdtempSync(join(tmpdir(), 'gbrain-save-private-remote-'));
      mkdirSync(join(remoteHome, '.gbrain'));
      writeFileSync(join(remoteHome, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', remote_mcp: { issuer_url: 'http://127.0.0.1:9', mcp_url: 'http://127.0.0.1:9/mcp', oauth_client_id: 'x' } }));
      const onRemote = await cli(() => withEnv({ GBRAIN_HOME: remoteHome }, () => runThinkCli(engine, [QUESTION, '--save', '--visibility', 'private'])));
      rmSync(remoteHome, { recursive: true, force: true });
      expect(onRemote.exit).toBeGreaterThan(0);
      expect(onRemote.said).toContain('remote brain');
      expect(calls).toBe(0);
      expect(await saved('synthesis/%')).toEqual([]);
      expect(await saved('wiki/ideas/%')).toEqual([]);
    }, 60_000);

    const REPORT = `reports/drift-${DAY}`;

    test('dream.drift.visibility makes a new drift report the owner\'s, and only visibility: world on a report that is there wins', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      await engine.setConfig('dream.drift.visibility', 'private');
      await drift();
      expect(await storedLabels(engine, REPORT)).toEqual(['private']);
      expect(await othersSee(REPORT)).not.toContain(SAID);
      expect(await ownerSees(REPORT)).toContain(SAID);
      const label = (value: string) => engine.executeRaw('UPDATE pages SET frontmatter=jsonb_set(frontmatter,$1::text[],$2::text::jsonb) WHERE slug=$3', [['visibility'], value, REPORT]);
      await label('"world"');
      await drift();
      expect(await othersSee(REPORT)).toContain(SAID);
      await engine.softDeletePage(REPORT, { sourceId: 'default' });
      await drift();
      expect(await ownerSees(REPORT)).toContain(SAID);
      expect(await othersSee(REPORT)).not.toContain(SAID);
      for (const value of ['null', '""', '"Private "']) {
        await label(value);
        await drift();
        expect([value, (await othersSee(REPORT)).includes(SAID)]).toEqual([value, false]);
      }
    }, 60_000);

    test('a dream.drift.visibility gbrain cannot use writes no report and calls no judge', async () => {
      await engine.setConfig('dream.drift.enabled', 'true');
      judged = 0;
      for (const value of ['Private', 'world', '', '  ']) {
        await engine.setConfig('dream.drift.visibility', value);
        const refused = await drift();
        expect(refused.status).toBe('failed');
        expect(refused.detail).toContain('dream.drift.visibility');
      }
      expect(judged).toBe(0);
      expect(await saved('reports/%')).toEqual([]);
    }, 60_000);

    test('a managed brain stores the label with the text, in the database and in the file', async () => {
      await managedBrain(async ({ engine: managed, root }) => {
        await watchLabels(managed);
        const others = async (slug: string) => JSON.stringify(await dispatchToolCall(managed, 'get_page', { slug }, { remote: true, transport: 'http', sourceId: 'default' }).catch(error => String(error)));
        await persistSynthesis(managed, answered(SAID), { sourceId: 'default', private: true });
        const slug = 'wiki/ideas/managed';
        expect(await persistSavedIdea(managed, { slug, content: idea(SAID), provenanceVia: 'brainstorm', private: 'now' })).toMatchObject({ dbSaved: true });
        for (const page of [ANSWER, slug]) {
          expect([page, await storedLabels(managed, page)]).toEqual([page, ['private']]);
          expect(await others(page)).not.toContain(SAID);
          expect((await managed.getPage(page, { sourceId: 'default' }))!.compiled_truth).toContain(SAID);
        }
        expect(readFileSync(join(root, `${slug}.md`), 'utf8')).toMatch(/^visibility: private$/m);
      }, { ...(kind === 'postgres' ? { databaseUrl: requirePostgresTestDatabase() } : {}), setup: async ({ engine: managed }) => {
        await managed.putPage(NOTE, { type: 'note', title: 'Launch', compiled_truth: 'Launch notes.', timeline: '' }, { sourceId: 'default' });
      } });
    }, 120_000);
  });
}
