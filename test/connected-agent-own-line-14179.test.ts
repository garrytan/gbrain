/**
 * #14179: a person types a line of their own into the Facts table of `memory/unattributed`, and an agent connected through
 * `gbrain serve` can no longer save or link a fact there, or withdraw one about someone with no page, while the same commands work in a terminal.
 *
 * Every call here goes through a running `gbrain serve`. PGLite, and Postgres with DATABASE_URL. Synthetic data.
 */
import { describe, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { performSync } from '../src/commands/sync.ts';
import { runExtractFacts } from '../src/core/cycle/extract-facts.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { FACTS_FENCE_BEGIN, FACTS_FENCE_END, parseFactsFenceFor } from '../src/core/facts-fence.ts';
import { callTool, legacyToken, startServeHttp, type ToolResultWire } from './helpers/live-mcp-servers.ts';
import { managedBrain, settleManagedGitEffects } from './helpers/managed-brain.ts';
import { requirePostgresTestDatabase, testBackends } from './helpers/test-backends.ts';

const HOLDING = 'memory/unattributed', BOB = 'people/bob-example';
/** She has no page. */
const CAROL = 'people/carol-example';
const LINE = 'my own line about this table';
const HEAD = '| # | claim | kind | confidence | visibility | notability | valid_from | valid_until | source | context |\n|---|-------|------|------------|------------|------------|------------|-------------|--------|---------|';
/** Hand-formatted on purpose: rendering the table again would change these bytes. */
const DOOR = '| 1 | The office door code changes on Mondays   | fact | 1 | world | medium |  |  | manual |  |';
const PRIVATE = '| 2 | The blue folder holds the example lease   | fact | 0.9 | private | medium |  |  | manual |  |';
const page = (type: string, title: string, ...lines: string[]) => `---\ntype: ${type}\ntitle: ${title}\n---\n\n# ${title}\n\n## Facts\n\n${FACTS_FENCE_BEGIN}\n${HEAD}\n${lines.join('\n')}\n${FACTS_FENCE_END}\n`;
const holding = (...lines: string[]) => page('note', 'Unattributed memory', ...lines);
const git = (root: string, ...args: string[]) => execFileSync('git', ['-C', root, '-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', ...args], { stdio: 'pipe' });
const body = (result: ToolResultWire) => JSON.parse(result.content[0]!.text) as Record<string, any>;

interface Served {
  engine: BrainEngine;
  agent(tool: string, args: Record<string, unknown>): Promise<ToolResultWire>;
  /** The page's file, once what the agent saved is committed; the stored page holds the same table. */
  file(slug: string): Promise<string>;
  /** The user edits the page's file and syncs it. */
  edit(slug: string, change: (text: string) => string): Promise<void>;
  /** Pages a live fact with this claim is on. */
  live(claim: string): Promise<string[]>;
}

for (const backend of testBackends()) describe(`a line of the user's own in the Facts table, over gbrain serve (${backend})`, () => {
  const databaseUrl = backend === 'postgres' ? requirePostgresTestDatabase() : undefined;
  const served = (pages: Record<string, string>, run: (brain: Served) => Promise<void>) => managedBrain(async ({ engine, root }) => {
    // Git keeps the record, so a fact about someone with no page is a row of the holding page.
    await engine.executeRaw(`UPDATE sources SET config = config || '{"canonical":"git"}'::jsonb WHERE id='default'`);
    await performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true });
    await runExtractFacts(engine, { sourceId: 'default' });
    const server = await startServeHttp(engine, { surface: 'full' });
    try {
      const token = await legacyToken(engine, ['read', 'write']);
      const table = (text: string) => text.slice(text.indexOf(FACTS_FENCE_BEGIN), text.indexOf(FACTS_FENCE_END));
      await run({
        engine,
        agent: (tool, args) => callTool(server.base, token, tool, args),
        file: async slug => {
          await settleManagedGitEffects(engine);
          const text = readFileSync(join(root, `${slug}.md`), 'utf8');
          expect(table((await engine.getPage(slug, { sourceId: 'default' }))!.compiled_truth)).toBe(table(text));
          return text;
        },
        edit: async (slug, change) => {
          await settleManagedGitEffects(engine);
          const path = join(root, `${slug}.md`);
          writeFileSync(path, change(readFileSync(path, 'utf8')));
          git(root, 'commit', '-qam', 'a line of my own');
          await performSync(engine, { sourceId: 'default', noPull: true, noEmbed: true });
        },
        live: async claim => (await engine.executeRaw<{ slug: string }>(
          "SELECT source_markdown_slug AS slug FROM facts WHERE source_id='default' AND fact=$1 AND expired_at IS NULL ORDER BY slug", [claim])).map(row => row.slug),
      });
    } finally { await server.close(); }
  }, { databaseUrl, setup: ({ root }) => {
    for (const [slug, text] of Object.entries(pages)) {
      mkdirSync(dirname(join(root, slug)), { recursive: true });
      writeFileSync(join(root, `${slug}.md`), text);
    }
    // gbrain commits here too, and a CI machine has no Git identity of its own.
    git(root, 'init', '-q'); git(root, 'config', 'user.name', 'Example'); git(root, 'config', 'user.email', 'example@example.invalid'); git(root, 'add', '-A'); git(root, 'commit', '-qm', 'content');
  } });

  test('remember without an entity saves the fact and leaves every other line as it is', async () => {
    await served({ [HOLDING]: holding(DOOR, PRIVATE, LINE) }, async brain => {
      for (const fact of ['The spare key hangs in the shed', 'The printer is on the second floor']) {
        const answer = await brain.agent('remember', { fact, provenance: 'said in chat' });
        expect(answer.content[0]!.text).not.toMatch(/unparseable|blue folder|my own line/);
        expect(answer.isError).toBeFalsy();
        expect(body(answer)).toMatchObject({ status: 'inserted' });
        expect(await brain.live(fact)).toEqual([HOLDING]);
      }
      const text = await brain.file(HOLDING);
      for (const line of [DOOR, PRIVATE, LINE]) expect(text.split('\n')).toContain(line);
      expect(parseFactsFenceFor(text, { slug: HOLDING }).facts.map(row => [row.rowNum, row.claim, row.active])).toEqual([
        [1, 'The office door code changes on Mondays', true], [2, 'The blue folder holds the example lease', true],
        [3, 'The spare key hangs in the shed', true], [4, 'The printer is on the second floor', true]]);
    });
  }, 180_000);

  test('remember for someone with no page of their own saves the fact on the holding page', async () => {
    await served({ [HOLDING]: holding(DOOR, PRIVATE, LINE) }, async brain => {
      const fact = 'Carol plays chess';
      expect((await brain.agent('remember', { fact, entity: CAROL, provenance: 'said in chat' })).isError).toBeFalsy();
      expect(await brain.live(fact)).toEqual([HOLDING]);
      const text = await brain.file(HOLDING);
      for (const line of [DOOR, PRIVATE, LINE]) expect(text.split('\n')).toContain(line);
      expect(parseFactsFenceFor(text, { slug: HOLDING }).facts.map(row => row.claim)).toContain(fact);
    });
  }, 180_000);

  test('remember with an entity moves a fact off the holding page and leaves every other line as it is', async () => {
    await served({ [HOLDING]: holding(DOOR, PRIVATE, LINE), [BOB]: '---\ntype: person\ntitle: Bob Example\n---\n\n# Bob Example\n' }, async brain => {
      const save = { fact: 'Bob collects stamps', provenance: 'said in chat' };
      for (const [args, slug] of [[save, HOLDING], [{ ...save, entity: BOB }, BOB]] as const) {
        expect((await brain.agent('remember', args)).isError).toBeFalsy();
        expect(await brain.live(save.fact)).toEqual([slug]);
      }
      const text = await brain.file(HOLDING);
      for (const line of [DOOR, PRIVATE, LINE]) expect(text.split('\n')).toContain(line);
      expect(parseFactsFenceFor(text, { slug: HOLDING }).facts.map(row => [row.rowNum, row.active])).toEqual([[1, true], [2, true], [3, false]]);
      await runExtractFacts(brain.engine, { sourceId: 'default' });
      expect(await brain.live(save.fact)).toEqual([BOB]);
    });
  }, 180_000);

  for (const [what, slug, text, entity] of [['without an entity', HOLDING, holding(DOOR, PRIVATE)], ['about someone with no page', HOLDING, holding(DOOR, PRIVATE), CAROL],
    ['on its own page', BOB, page('person', 'Bob Example', DOOR, PRIVATE), BOB]] as const) {
    test(`forget withdraws a fact the agent saved ${what} and leaves every other line as it is`, async () => {
      await served({ [slug]: text }, async brain => {
        const fact = 'Bob collects stamps', kept = ['The blue folder holds the example lease', 'The office door code changes on Mondays'];
        const saved = await brain.agent('remember', { fact, provenance: 'said in chat', ...(entity ? { entity } : {}) });
        await brain.edit(slug, content => content.replace(FACTS_FENCE_END, `${LINE}\n${FACTS_FENCE_END}`));
        const answer = await brain.agent('forget', { fact_id: String(body(saved).id) });
        expect(answer.content[0]!.text).not.toMatch(/unparseable|blue folder|my own line/);
        expect(answer.isError).toBeFalsy();
        const now = await brain.file(slug);
        expect(now.split('\n')).toContain(LINE);
        expect(parseFactsFenceFor(now, { slug }).facts.map(row => [row.claim, row.visibility, row.active])).toEqual([[kept[1]!, 'world', true], [kept[0]!, 'private', true], [fact, 'world', false]]);
        await runExtractFacts(brain.engine, { sourceId: 'default' });
        expect(await brain.live(fact)).toEqual([]);
        for (const claim of kept) expect(await brain.live(claim)).toEqual([slug]);
      });
    }, 180_000);
  }

  test('a fact for a page with such a line is refused as in a terminal, and the answer says to move the line', async () => {
    await served({ [BOB]: page('person', 'Bob Example', DOOR, PRIVATE, LINE) }, async brain => {
      const answer = await brain.agent('remember', { fact: 'Bob collects stamps', entity: BOB, provenance: 'said in chat' });
      expect(answer.isError).toBe(true);
      expect(body(answer).message).toContain('If the preview lists nothing, the table holds text that is not a row');
      expect(answer.content[0]!.text).not.toMatch(/blue folder|my own line/);
      expect(await brain.file(BOB)).toContain(LINE);
    });
  }, 180_000);

  test('a page the agent sends is still checked: a line it puts into the table is refused, and the answer says what to do', async () => {
    const answers: string[] = [];
    for (const lines of [[DOOR], [DOOR, PRIVATE], [DOOR, LINE], [DOOR, PRIVATE, LINE]]) await served({ [BOB]: page('person', 'Bob Example', ...lines) }, async brain => {
      const read = body(await brain.agent('get_page', { slug: BOB, include_content: true }));
      expect(read.content).not.toMatch(/blue folder|my own line/);
      const before = await brain.file(BOB);
      const answer = await brain.agent('put_page', { slug: BOB, content: read.content.replace(FACTS_FENCE_END, `a line the agent wrote\n${FACTS_FENCE_END}`), expected_revision: read.revision });
      expect(answer.isError).toBe(true);
      const told = body(answer);
      expect(told.message).toContain(`Page ${BOB} was not saved`);
      expect(told.message).toContain('outside');
      expect(told.message).not.toContain('repair fences');
      expect(told.suggestion).toContain('move it outside the table by hand');
      expect(JSON.stringify(told)).not.toMatch(/blue folder|my own line|private|hidden/i);
      expect(await brain.file(BOB)).toBe(before);
      answers.push(told.message);
    });
    expect(answers[1]).toBe(answers[0]!);
    expect(answers[3]).toBe(answers[2]!);
  }, 240_000);
});

if (testBackends().includes('pglite')) test('an agent started with `gbrain serve` saves a fact beside a line of the user\'s own (stdio, PGLite)', async () => {
  const home = mkdtempSync(join(tmpdir(), 'own-line-14179-')), notes = join(home, 'notes');
  const env = { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home, GIT_AUTHOR_NAME: 'Example', GIT_AUTHOR_EMAIL: 'example@example.invalid', GIT_COMMITTER_NAME: 'Example', GIT_COMMITTER_EMAIL: 'example@example.invalid' };
  const cli = join(import.meta.dir, '..', 'src', 'cli.ts');
  const gbrain = (...args: string[]) => execFileSync(process.execPath, [cli, ...args], { env, cwd: home, stdio: ['ignore', 'pipe', 'pipe'] }).toString();
  try {
    gbrain('init', '--pglite', '--non-interactive', '--no-embedding');
    mkdirSync(join(notes, 'memory'), { recursive: true });
    writeFileSync(join(notes, `${HOLDING}.md`), holding(DOOR, PRIVATE, LINE));
    git(notes, 'init', '-q'); git(notes, 'add', '-A'); git(notes, 'commit', '-qm', 'content');
    gbrain('sources', 'add', 'notes', '--path', notes);
    gbrain('sync', '--source', 'notes', '--no-pull', '--yes', '--no-embed');
    const client = new Client({ name: 'example-agent', version: '1' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'serve'], env, cwd: home, stderr: 'ignore' }));
    try {
      const answer = await client.callTool({ name: 'remember', arguments: { fact: 'The spare key hangs in the shed', provenance: 'said in chat', source_id: 'notes' } }) as unknown as ToolResultWire;
      expect(answer.content[0]!.text).not.toContain('unparseable');
      expect(answer.isError).toBeFalsy();
    } finally { await client.close(); }
    const lines = readFileSync(join(notes, `${HOLDING}.md`), 'utf8').split('\n');
    for (const line of [DOOR, PRIVATE, LINE]) expect(lines).toContain(line);
    expect(lines.filter(line => line.includes('The spare key hangs in the shed'))).toHaveLength(1);
  } finally { rmSync(home, { recursive: true, force: true }); }
}, 240_000);
