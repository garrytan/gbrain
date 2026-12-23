/**
 * #13376: `gbrain config set dream.synthesize.session_corpus_dir` moves the folder the sweep reads and not the one the
 * session hooks write to, so every captured session waited unread until retention deleted it. The setting now adds a
 * folder: the sweep, its two repair commands, doctor and the serve look in both.
 * PGLite always; Postgres too when DATABASE_URL is set.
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
import { readSessionSource } from '../src/core/context/corpus-source.ts';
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
  const sweep = () => runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000 });
  const done = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []).filter(name => name.endsWith(CORPUS_INGESTED_SUFFIX));
  async function cli(args: string[]): Promise<any> {
    const lines: string[] = [];
    const log = spyOn(console, 'log').mockImplementation((line: string) => { lines.push(line); });
    try { await runSweep(engine, [...args, '--json']); } finally { log.mockRestore(); }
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
    expect((await buildMemoryWritebackCheck(engine)).details?.corpus_backlog).toMatchObject({ pending: 0 });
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
    expect((await buildMemoryWritebackCheck(engine)).details?.corpus_backlog).toMatchObject({ pending: 0 });
    expect(read).toEqual([]);
    delete process.env.GBRAIN_BRAIN_ID;
    expect((await sweep()).corpusIngested).toBe(1);
  }, 60_000);

  test('the longest-waiting captured sessions go first, ahead of loose transcripts, 20 a pass', async () => {
    for (let i = 0; i < 25; i++) put(join(mine, `call-${String(i).padStart(2, '0')}.txt`), 300);
    // Named against their age: 'a' sorts first and is the newest.
    const waiting = [...'abcdefghijklmnopqrstuv'].map((id, i) => put(spoolPath(hooks, `${id}.txt`), i + 1));
    await sweep();
    expect(waiting.filter(path => !existsSync(path + CORPUS_INGESTED_SUFFIX))).toEqual(waiting.slice(0, 2));
    expect(done(mine)).toEqual([]);
    await sweep();
    expect(waiting.filter(path => !existsSync(path + CORPUS_INGESTED_SUFFIX))).toEqual([]);
    expect(done(mine)).toHaveLength(18);
  }, 120_000);

  test('files no sweep can place do not take the 20 places, whether loose or captured', async () => {
    await twoSources();
    for (let i = 0; i < 25; i++) {
      put(join(mine, `call-${i}.txt`), 300);
      put(spoolPath(hooks, `lost-${i}.txt`, '_unresolved'), 81);
      put(spoolPath(hooks, `gone-${i}.txt`, 'removed-source'), 80);
    }
    const captured = put(spoolPath(hooks, 'sess-stamped.txt'), 1);
    const report = await sweep();
    expect(existsSync(captured + CORPUS_INGESTED_SUFFIX)).toBe(true);
    expect(report.corpusIngested).toBe(1);
    expect(report.skipped.map(s => s.reason)).toContain('corpus_source_unresolved');
  }, 120_000);

  test('a captured session waiting in the hook folder starts the serve drain', async () => {
    let swept = 0;
    const drain = armCorpusDrain(engine, { env: {}, setIntervalFn: () => null, clearIntervalFn: () => {}, sweep: async () => { swept++; } })!;
    await drain.tick();
    expect(swept).toBe(0);
    await endSession('sess-drain');
    await drain.tick();
    drain.cancel();
    expect(swept).toBe(1);
  }, 60_000);

  test('the serve finds a segment the hook just wrote', async () => {
    const path = put(spoolPath(hooks, 'sess-flush.txt'));
    const answer = await makeContextPackIpcHandler(engine, 'default')({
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

  for (const [name, folder] of [
    ['holds the hook folder', () => join(tmp, '.gbrain', 'transcripts')],
    ['is inside the hook folder', () => join(hooks, 'mine')],
    ["is the hook folder's sourced/", () => join(hooks, 'sourced')],
  ] as const) {
    test(`a folder that ${name} counts and maps each session once`, async () => {
      await twoSources();
      await engine.setConfig('memory.auto_writeback', 'salient');
      mkdirSync(folder(), { recursive: true });
      await engine.setConfig(KEY, folder());
      const held = put(spoolPath(hooks, 'sess-held.txt', '_unresolved'), 1);
      const details = (await buildMemoryWritebackCheck(engine)).details!;
      expect(details.corpus_backlog).toMatchObject({ pending: 1 });
      expect(details.corpus_source_holds).toEqual({ legacy_unstamped: 0, unresolved: 1, sessions: 1 });
      expect((await cli(['--assign-corpus', 'second-notes', '--apply'])).assigned_sessions).toEqual(['sess-held']);
      expect(readSessionSource(join(hooks, 'sourced'), 'sess-held')?.source_id).toBe('second-notes');
      expect((await sweep()).corpusIngested).toBe(1);
      expect(existsSync(held + CORPUS_INGESTED_SUFFIX)).toBe(true);
    }, 60_000);
  }

  test("each session is mapped in its own folder when the setting names the hook folder's sourced/", async () => {
    await twoSources();
    await engine.setConfig('memory.auto_writeback', 'salient');
    const inner = join(hooks, 'sourced');
    const held = [put(spoolPath(hooks, 'sess-outer.txt', '_unresolved')), put(spoolPath(inner, 'sess-inner.txt', '_unresolved'))];
    await engine.setConfig(KEY, inner);
    expect((await buildMemoryWritebackCheck(engine)).details!.corpus_source_holds).toEqual({ legacy_unstamped: 0, unresolved: 2, sessions: 2 });
    expect((await cli(['--assign-corpus', 'second-notes', '--apply'])).assigned_sessions).toEqual(['sess-inner', 'sess-outer']);
    expect((await sweep()).corpusIngested).toBe(2);
    expect(held.filter(path => !existsSync(path + CORPUS_INGESTED_SUFFIX))).toEqual([]);
  }, 60_000);

  test('a backlog too large to look through still makes progress', async () => {
    for (let i = 0; i < 200; i++) put(spoolPath(hooks, `sess-${String(i).padStart(3, '0')}.txt`), 5);
    let clock = 0;
    // Every look at the clock costs 1% of the budget.
    const report = await runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 100_000, now: () => (clock += 1_000) });
    expect(report.corpusIngested).toBeGreaterThan(0);
  }, 60_000);

  test('doctor counts the waiting sessions and names the ones unread for more than 60 days, never your own files', async () => {
    await engine.setConfig('memory.auto_writeback', 'salient');
    put(join(mine, 'planning call.txt'), 400);
    put(spoolPath(hooks, 'sess-young.txt'), 59);
    const old = [put(spoolPath(hooks, 'sess-old.txt'), 61), put(spoolPath(hooks, 'sess-older.txt'), 80)];
    const check = await buildMemoryWritebackCheck(engine);
    expect(check.details?.corpus_backlog).toMatchObject({ pending: 4, past_retention: 4, kept_past_retention: 1, unread_over_60_days: 2 });
    expect(check.message).toContain(`2 captured session file(s) have waited unread for more than 60 days: ${old[1]}, ${old[0]}`);
    expect(check.message).not.toContain('planning call');
    expect(check.message).not.toContain('sess-young');
  }, 60_000);

  test('a session begun in the hook folder is named by doctor, and goes once extraction is off; the one in your folder stays', async () => {
    await engine.setConfig('memory.auto_writeback', 'salient');
    const long = Array.from({ length: 24 }, (_, i) => `part ${i} of the long talk `.repeat(400)).join('\n[user]\n');
    const [captured, theirs] = [put(spoolPath(hooks, 'sess-long.txt'), 100, long), put(join(mine, 'long interview.txt'), 400, long)];
    expect((await sweep()).corpus_files.map(file => file.windows_remaining > 0)).toEqual([true, true]);
    const kept = (await buildMemoryWritebackCheck(engine)).details?.transcripts_kept as Array<{ file: string }>;
    expect(kept.map(({ file }) => file)).toEqual([captured]);
    await engine.setConfig('facts.extraction_enabled', 'false');
    try { await sweep(); } finally { await engine.unsetConfig('facts.extraction_enabled'); }
    expect([captured, theirs].map(path => existsSync(path))).toEqual([false, true]);
  }, 120_000);
});
