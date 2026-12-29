/**
 * #13376: `gbrain config set dream.synthesize.session_corpus_dir` moves the folder the sweep reads and not the one the
 * session hooks write to, so every captured session waited unread until retention deleted it. The setting now adds a
 * folder: the sweep, its two repair commands, doctor and the serve look in both.
 * PGLite always; Postgres too when DATABASE_URL is set.
 *
 * A brain opened next to the host's own one reads only the folder its own settings name.
 *
 * SERIAL: mutates GBRAIN_HOME and GBRAIN_BRAIN_ID, and replaces the chat transport.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { runHook } from '../src/commands/hook.ts';
import { runSweep } from '../src/commands/sweep.ts';
import { __setChatTransportForTests, resetGateway, type ChatResult } from '../src/core/ai/gateway.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { __drainCheckpointHarvestForTests, __resetCheckpointHarvestForTests } from '../src/core/context/checkpoint-harvest.ts';
import { recordCorpusFailure } from '../src/core/context/corpus-windows.ts';
import { sessionCorpusDirs } from '../src/core/context/session-corpus-dirs.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetFactsQueueForTests } from '../src/core/facts/queue.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { armCorpusDrain, CORPUS_INGESTED_SUFFIX, runMaintenanceSweep } from '../src/core/sweep.ts';
import { makeContextPackIpcHandler } from '../src/mcp/context-pack-handler.ts';
import { spoolPath } from './helpers/corpus-spool.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const KEY = 'dream.synthesize.session_corpus_dir';
const DAY = 24 * 60 * 60 * 1000;
const KEYED: CapabilityReport = {
  embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed',
};
const backends: Array<string | undefined> = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];

describe.each(backends.map(url => [url ? 'postgres' : 'pglite', url] as const))('a transcript folder set with `config set` (%s)', (_name, url) => {
  let engine: BrainEngine;
  let close: () => Promise<unknown>;
  let tmp: string;
  let mine: string;
  let hooks: string;
  let read: string[];
  const saved: Record<string, string | undefined> = {};

  beforeAll(async () => {
    if (url) { ({ engine, close } = await isolatedPersistencePostgres(url)); return; }
    engine = new PGLiteEngine();
    close = () => engine.disconnect();
    await engine.connect({});
    await engine.initSchema();
  }, 120_000);
  afterAll(async () => { await close(); });

  beforeEach(async () => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gb-hook-corpus-')));
    mine = join(tmp, 'my-transcripts');
    hooks = join(tmp, '.gbrain', 'transcripts', 'corpus');
    for (const dir of [mine, join(tmp, 'ws')]) mkdirSync(dir, { recursive: true });
    for (const key of ['GBRAIN_HOME', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'GBRAIN_DATABASE_URL', 'DATABASE_URL']) { saved[key] = process.env[key]; delete process.env[key]; }
    process.env.GBRAIN_HOME = tmp;
    __resetCheckpointHarvestForTests();
    await engine.executeRaw('DELETE FROM facts');
    await engine.executeRaw("DELETE FROM sources WHERE id = 'second-notes'");
    await engine.setConfig(KEY, mine);
    await engine.unsetConfig('memory.auto_writeback');
    read = [];
    __setChatTransportForTests(async (opts): Promise<ChatResult> => {
      read.push(JSON.stringify(opts.messages));
      return {
        text: JSON.stringify({ facts: [{ fact: 'Keeps the spare key with the neighbour.', kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }] }),
        blocks: [], stopReason: 'end',
        usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
        model: 'anthropic:test-stub', providerId: 'anthropic',
      };
    });
  });
  afterEach(async () => {
    __setChatTransportForTests(null);
    resetGateway();
    __resetFactsQueueForTests();
    await engine.unsetConfig(KEY);
    await engine.unsetConfig('memory.auto_writeback');
    await engine.executeRaw("DELETE FROM sources WHERE id = 'second-notes'");
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  });

  const talk = (text: string) => `[user]\n${text}\n[assistant]\nNoted.\n`;
  function put(path: string, ageDays = 0, text = 'The call moved to Tuesday.'): string {
    writeFileSync(path, talk(text));
    const at = new Date(Date.now() - ageDays * DAY);
    utimesSync(path, at, at);
    return path;
  }
  /** One session end as the harness fires it: the real hook writes the captured session. */
  async function endSession(id: string): Promise<void> {
    const projects = join(tmp, 'claude', 'projects', 'p1');
    mkdirSync(projects, { recursive: true });
    const transcript = join(projects, `${id}.jsonl`);
    writeFileSync(transcript, [
      JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: `${id}: the spare key is with the neighbour.` } }),
      JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } }),
    ].join('\n') + '\n');
    expect(await runHook(['session-end'], {
      stdin: JSON.stringify({ session_id: id, transcript_path: transcript, cwd: join(tmp, 'ws') }),
      transcriptRoot: join(tmp, 'claude', 'projects'), spawnBackupCheck: () => {},
    })).toBe(0);
  }
  const twoSources = () => engine.executeRaw("INSERT INTO sources (id, name) VALUES ('second-notes', 'second-notes')");
  /** The same database as another command opens it: what a process knows about the open brain is kept per engine. */
  const fresh = (): BrainEngine => Object.create(engine) as BrainEngine;
  const sweep = () => runMaintenanceSweep(fresh(), { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000 });
  const done = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []).filter(name => name.endsWith(CORPUS_INGESTED_SUFFIX));
  async function cli(args: string[]): Promise<any> {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
    try { await runSweep(fresh(), [...args, '--json']); } finally { log.mockRestore(); }
    return JSON.parse(lines.join('\n'));
  }

  test('a session the hook captured is still turned into facts, and so are the files in the folder', async () => {
    await endSession('sess-split');
    put(join(mine, 'planning call.txt'));
    expect((await sweep()).corpusIngested).toBe(2);
    expect(read.join('\n')).toContain('sess-split');
    expect(done(join(hooks, 'sourced'))).toHaveLength(1);
    expect(done(mine)).toHaveLength(1);
  }, 60_000);

  test('control: with the setting unset the captured session is read', async () => {
    await engine.unsetConfig(KEY);
    await endSession('sess-plain');
    expect((await sweep()).corpusIngested).toBe(1);
  }, 60_000);

  test('control: a folder both sides use is read once, by its own name or through a link', async () => {
    await engine.setConfig(KEY, hooks);
    await endSession('sess-same');
    expect((await sweep()).corpusIngested).toBe(1);
    symlinkSync(hooks, join(tmp, 'link'));
    await engine.setConfig(KEY, join(tmp, 'link'));
    await endSession('sess-linked');
    const report = await sweep();
    expect(report.corpusIngested).toBe(1);
    expect(report.skipped.find(s => s.reason === 'already_ingested')?.count).toBe(1);
    expect(read).toHaveLength(2);
  }, 60_000);

  test('control: a mounted brain with its own folder reads only that folder', async () => {
    await endSession('sess-host');
    await engine.setConfig('memory.auto_writeback', 'salient');
    process.env.GBRAIN_BRAIN_ID = 'team';
    expect((await sweep()).corpusIngested).toBe(0);
    expect(read).toEqual([]);
    expect((await buildMemoryWritebackCheck(fresh())).details?.corpus_backlog).toMatchObject({ pending: 0 });
  }, 60_000);

  test('a mounted brain learns only from the folder its own settings name', async () => {
    await engine.unsetConfig(KEY);
    await engine.setConfig('memory.auto_writeback', 'salient');
    await endSession('sess-default');
    process.env.GBRAIN_BRAIN_ID = 'team';
    expect((await sweep()).corpusIngested).toBe(0);
    delete process.env.GBRAIN_BRAIN_ID;
    writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite', database_path: join(tmp, '.gbrain', 'brain.pglite'), dream: { synthesize: { session_corpus_dir: mine } } }));
    await endSession('sess-file');
    expect(readdirSync(join(mine, 'sourced')).filter(name => name.endsWith('.txt'))).toHaveLength(1);
    process.env.GBRAIN_BRAIN_ID = 'team';
    expect((await sweep()).corpusIngested).toBe(0);
    expect((await cli(['--retry-failed'])).files).toEqual([]);
    expect((await buildMemoryWritebackCheck(fresh())).details?.corpus_backlog).toBeUndefined();
    expect(read).toEqual([]);
    delete process.env.GBRAIN_BRAIN_ID;
    expect((await sweep()).corpusIngested).toBe(1);
  }, 60_000);

  test('a captured session waiting in the hook folder starts the serve drain', async () => {
    let swept = 0;
    const drain = armCorpusDrain(fresh(), { env: {}, setIntervalFn: () => null, clearIntervalFn: () => {}, sweep: async () => { swept++; } })!;
    await drain.tick();
    expect(swept).toBe(0);
    await endSession('sess-drain');
    await drain.tick();
    drain.cancel();
    expect(swept).toBe(1);
  }, 60_000);

  test('the serve finds a segment the hook just wrote', async () => {
    const path = put(spoolPath(hooks, 'sess-flush.txt'));
    const answer = await makeContextPackIpcHandler(fresh(), 'default')({
      kind: 'context_pack', protocol: 2, secret: 's', sessionId: 'sess-flush', bankOnly: true, flushCorpusFile: path.slice(path.lastIndexOf('/') + 1),
    } as never);
    expect(answer?.checkpointFlush).toMatchObject({ status: 'scheduled' });
    await __drainCheckpointHarvestForTests();
  }, 60_000);

  test('--retry-failed lists and resets a failed session of either folder, told apart by name', async () => {
    const paths = [put(spoolPath(mine, 'sess-x.txt')), put(spoolPath(hooks, 'sess-x.txt'))];
    for (const path of paths) await recordCorpusFailure(path, null, 'turn', null, null, Date.now(), new Error('model refused'));
    const preview = await cli(['--retry-failed']);
    expect(preview.files.map((f: { file: string }) => f.file)).toEqual([join('sourced', 'sess-x.src-default.txt'), paths[1]]);
    const attempts = (listed: typeof preview) => listed.files.map((f: { attempts: number }) => f.attempts);
    expect(attempts(preview)).toEqual([1, 1]);
    await cli(['--retry-failed', '--apply']);
    expect(attempts(await cli(['--retry-failed']))).toEqual([0, 0]);
  }, 60_000);

  test('--assign-corpus maps a held session where the sweep looks for it', async () => {
    await twoSources();
    const held = put(spoolPath(hooks, 'sess-held.txt', '_unresolved'));
    const loose = put(join(mine, 'planning call.txt'));
    expect((await sweep()).corpusIngested).toBe(0);
    const out = await cli(['--assign-corpus', 'second-notes', '--apply']);
    expect(out.assigned_sessions).toEqual(['planning call', 'sess-held']);
    expect((await sweep()).corpusIngested).toBe(2);
    expect([held, loose].filter(path => !existsSync(path + CORPUS_INGESTED_SUFFIX))).toEqual([]);
  }, 60_000);

  test('doctor counts what waits in each folder and says which one the hooks write to', async () => {
    await engine.setConfig('memory.auto_writeback', 'salient');
    await twoSources();
    put(join(mine, 'planning call.txt'), 1);
    put(spoolPath(hooks, 'sess-old.txt'), 61);
    put(spoolPath(hooks, 'sess-held.txt', '_unresolved'));
    const check = await buildMemoryWritebackCheck(fresh());
    expect(check.details?.corpus_backlog).toMatchObject({ pending: 1 });
    expect(check.details?.hook_corpus).toMatchObject({ dir: hooks, corpus_backlog: { pending: 2 }, corpus_source_holds: { unresolved: 1, sessions: 1 } });
    expect(check.message).toContain(`in ${hooks}, where the session hooks write: `);
  }, 60_000);

  for (const variable of ['GBRAIN_DATABASE_URL', 'DATABASE_URL']) {
    test(`${variable} for another database than config.json names keeps the hooks' folder out, the same one does not`, async () => {
      const named = 'postgresql://localhost:1/host';
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'postgres', database_url: named }));
      put(spoolPath(hooks, 'sess-host.txt'));
      process.env[variable] = 'postgresql://localhost:1/other';
      expect(await sessionCorpusDirs(fresh())).toEqual([mine]);
      process.env[variable] = named;
      expect(await sessionCorpusDirs(fresh())).toEqual([mine, hooks]);
    }, 60_000);

    test(`${variable} keeps the hooks' folder out when config.json names no database or is missing`, async () => {
      put(spoolPath(hooks, 'sess-host.txt'));
      process.env[variable] = 'postgresql://localhost:1/other';
      expect(await sessionCorpusDirs(fresh())).toEqual([mine]);
      mkdirSync(join(tmp, '.gbrain'), { recursive: true });
      writeFileSync(join(tmp, '.gbrain', 'config.json'), JSON.stringify({ engine: 'pglite' }));
      expect(await sessionCorpusDirs(fresh())).toEqual([mine]);
      delete process.env[variable];
      expect(await sessionCorpusDirs(fresh())).toEqual([mine, hooks]);
    }, 60_000);
  }

  test('an open brain keeps its folders when the selected brain changes later', async () => {
    const [host, team] = [fresh(), fresh()];
    expect(await sessionCorpusDirs(host)).toEqual([mine, hooks]);
    process.env.GBRAIN_BRAIN_ID = 'team';
    expect(await sessionCorpusDirs(team)).toEqual([mine]);
    expect(await sessionCorpusDirs(host)).toEqual([mine, hooks]);
    delete process.env.GBRAIN_BRAIN_ID;
    expect(await sessionCorpusDirs(team)).toEqual([mine]);
  }, 60_000);
});
