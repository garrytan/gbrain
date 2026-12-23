/**
 * #13509: when the source that `sources.default`, a `.gbrain-source` file or the folder names was archived, the CLI refuses
 * with `unknown_source`. The stdio MCP server went on in `default` without a word: searches found nothing and saves landed
 * there. It refuses too now, and says which setting to change. PGLite and Postgres, no model. Made-up names.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { BrainEngine } from '../src/core/engine.ts';
import { runSources } from '../src/commands/sources.ts';
import { restoreSource, softDeleteSource } from '../src/core/destructive-guard.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { disposePersistenceConsumer } from '../src/core/persistence/service.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resolveMcpStdioSourceScope } from '../src/mcp/server.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { testBackends } from './helpers/test-backends.ts';
import { withEnv } from './helpers/with-env.ts';

for (const kind of testBackends()) describe(`stdio MCP refuses an archived default source (${kind})`, () => {
  let engine: BrainEngine, close: (() => Promise<void>) | undefined, home: string, cwd: string, notes: string, run = 0;
  beforeAll(async () => {
    home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13509-')));
    if (kind === 'postgres') ({ engine, close } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    else { engine = new PGLiteEngine(); await engine.connect({}); await engine.initSchema(); }
  }, 120_000);
  afterAll(async () => {
    await disposePersistenceConsumer(engine);
    if (close) await close(); else await engine.disconnect();
    rmSync(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    notes = `notes-${++run}`;
    cwd = mkdtempSync(join(home, 'work-'));
    await disposePersistenceConsumer(engine);
    await engine.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1');
    await engine.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [notes]);
    await importFromContent(engine, 'launch', '# Launch\n\nThe launch code word is heron.\n', { sourceId: notes, noEmbed: true });
    await engine.setConfig('sources.default', notes);
  });

  /** One tool call as the stdio server makes it: resolve the source for this call, then dispatch as an untrusted caller. */
  async function call(name: string, args: Record<string, unknown> = {}) {
    return withEnv({ GBRAIN_HOME: home, GBRAIN_SOURCE: undefined }, async () => {
      const scope = await resolveMcpStdioSourceScope(engine, cwd);
      const result = await dispatchToolCall(engine, name, args, {
        remote: true, transport: 'stdio', takesHoldersAllowList: ['world'], sourceId: scope.sourceId, sourceRefusal: scope.refusal,
        localFederatedSourceIds: scope.localFederatedSourceIds, explicitReadBinding: scope.explicitReadBinding,
      });
      return { error: result.isError === true, body: JSON.parse(result.content[0]!.text) };
    });
  }
  const saved = async () => (await engine.executeRaw<{ n: number }>(
    `SELECT (SELECT count(*) FROM pages WHERE source_id='default')::int + (SELECT count(*) FROM facts WHERE source_id='default')::int AS n`))[0]!.n;

  test('searches and saves that name no source are refused, and nothing is saved in default', async () => {
    expect((await call('search', { query: 'launch' })).body[0].slug).toBe('launch');
    await softDeleteSource(engine, notes);
    const before = await saved();
    for (const [name, args] of [
      ['search', { query: 'launch' }], ['search', { query: 'launch', all_sources: true }], ['search', { query: 'launch', source_id: '__all__' }], ['get_page', { slug: 'launch' }], ['list_pages', {}],
      ['put_page', { slug: 'notes/new', content: '# New\n\nSaved by the agent.\n' }],
      ['remember', { fact: 'alice-example likes tea', provenance: 'chat' }],
    ] as Array<[string, Record<string, unknown>]>) {
      const { error, body } = await call(name, args);
      expect({ name, error, code: body.code }).toEqual({ name, error: true, code: 'unknown_source' });
      expect(body.message).toContain(notes);
    }
    expect(await saved()).toBe(before);
  });

  test('the refusal names the setting and both ways out, in words for the user', async () => {
    await softDeleteSource(engine, notes);
    const { body } = await call('search', { query: 'launch' });
    for (const text of [body.suggestion, body.fix.user_message]) {
      expect(text).toContain('sources.default');
      expect(text).toContain(`gbrain sources restore ${notes}`);
      expect(text).toContain('gbrain sources default');
    }
  });

  test('a .gbrain-source file that names it is refused the same way and named', async () => {
    await engine.setConfig('sources.default', 'default');
    writeFileSync(join(cwd, '.gbrain-source'), `${notes}\n`, { mode: 0o600 });
    expect((await call('search', { query: 'launch' })).error).toBe(false);
    await softDeleteSource(engine, notes);
    const { error, body } = await call('put_page', { slug: 'notes/new', content: '# New\n\nSaved.\n' });
    expect([error, body.code]).toEqual([true, 'unknown_source']);
    expect(body.suggestion).toContain('.gbrain-source');
    expect(await engine.getPage('notes/new', { sourceId: 'default' })).toBeNull();
  });

  test('whoami and sources_list still answer, and a call that names a source works', async () => {
    await softDeleteSource(engine, notes);
    expect((await call('whoami')).error).toBe(false);
    expect((await call('sources_list')).body.sources.map((source: { id: string }) => source.id)).toContain('default');
    expect((await call('list_pages', { source_id: 'default' })).error).toBe(false);
  });

  test('sync_brain works in the folder of an active source, and is refused in a folder of none', async () => {
    const other = `other-${run}`, folder = join(home, other);
    mkdirSync(folder);
    writeFileSync(join(folder, 'plan.md'), '# Plan\n\nShip in spring.\n');
    for (const args of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', 'notes']]) spawnSync('git', args, { cwd: folder });
    await engine.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [other, folder]);
    await softDeleteSource(engine, notes);
    const { error, body } = await call('sync_brain', { repo: folder, no_pull: true, no_embed: true });
    expect({ error, code: body.code }).toEqual({ error: false, code: undefined });
    expect((await engine.getPage('plan', { sourceId: other }))?.title).toBe('Plan');
    expect((await call('sync_brain', { repo: cwd, no_pull: true, no_embed: true })).body.code).toBe('unknown_source');
    await softDeleteSource(engine, other);
  });

  test('an upload that named its source when it began can be finished', async () => {
    await softDeleteSource(engine, notes);
    const text = '# Plan\n\nShip in spring.\n', sha = createHash('sha256').update(text).digest('hex'), slug = `uploads/plan-${run}`;
    const { body: { upload_id } } = await call('begin_page_upload', { slug, mode: 'create', source_id: 'default', total_bytes: text.length, sha256: sha, request_id: randomUUID() });
    expect((await call('upload_page_part', { upload_id, part: 0, text, part_sha256: sha })).error).toBe(false);
    expect((await call('commit_page_upload', { upload_id })).error).toBe(false);
    expect((await engine.getPage(slug, { sourceId: 'default' }))?.title).toBe('Plan');
  });

  test('restoring the source, or clearing the setting, ends the refusal without a restart', async () => {
    await softDeleteSource(engine, notes);
    expect((await call('search', { query: 'launch' })).error).toBe(true);
    await restoreSource(engine, notes);
    expect((await call('search', { query: 'launch' })).body[0].slug).toBe('launch');
    await softDeleteSource(engine, notes);
    await engine.setConfig('sources.default', 'default');
    expect((await call('search', { query: 'launch' })).error).toBe(false);
  });

  test('sources default refuses an archived source and keeps the setting', async () => {
    await softDeleteSource(engine, notes);
    await engine.setConfig('sources.default', 'default');
    const lines: string[] = [];
    const spies = [spyOn(console, 'error').mockImplementation((...parts) => { lines.push(parts.join(' ')); }), spyOn(console, 'log').mockImplementation(() => {}),
      spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never)];
    try { await expect(runSources(engine, ['default', notes])).rejects.toThrow('exit 4'); }
    finally { for (const spy of spies) spy.mockRestore(); }
    expect(lines.join('\n')).toContain(`gbrain sources restore ${notes}`);
    expect(await engine.getConfig('sources.default')).toBe('default');
  });
});

test('gbrain serve itself refuses, and says so in its capabilities', async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-13509-serve-'))), work = join(home, 'work'), notes = join(home, 'notes');
  mkdirSync(work); mkdirSync(notes);
  writeFileSync(join(notes, 'launch.md'), '# Launch\n\nThe launch code word is heron.\n');
  const env = { PATH: process.env.PATH!, HOME: home, GBRAIN_HOME: home }, cli = join(import.meta.dir, '../src/cli.ts');
  const gbrain = (...args: string[]) => {
    const { status, stderr } = spawnSync(process.execPath, [cli, ...args], { cwd: work, env, encoding: 'utf8' });
    expect({ args, status, stderr: status === 0 ? '' : stderr }).toEqual({ args, status: 0, stderr: '' });
  };
  const client = new Client({ name: 'test', version: '1' });
  try {
    gbrain('init', '--pglite', '--no-embedding');
    gbrain('sources', 'add', 'notes', '--path', notes);
    gbrain('sources', 'default', 'notes');
    gbrain('sources', 'archive', 'notes');
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [cli, 'serve'], cwd: work, env, stderr: 'ignore' }));
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args }) as { isError?: boolean; content: Array<{ text: string }> };
      return { error: result.isError === true, body: JSON.parse(result.content[0]!.text) };
    };
    const put = await call('put_page', { slug: 'notes/new', content: '# New\n\nSaved by the agent.\n' });
    expect([put.error, put.body.code]).toEqual([true, 'unknown_source']);
    expect((await call('sources_list', {})).body.sources).toEqual([expect.objectContaining({ id: 'default', page_count: 0 })]);
    const { contents } = await client.readResource({ uri: 'gbrain://capabilities' });
    expect(JSON.parse((contents[0] as { text: string }).text)).toMatchObject({ source_id: null, source_problem: expect.stringContaining('sources.default') });
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
}, 180_000);
