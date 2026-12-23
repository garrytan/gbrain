/**
 * #13376: a brain opened next to the host's own one never receives the host's sessions. It reads only the folder its own
 * database names, whichever command reads it and whatever the routing files say later, and its serve never answers on
 * the socket the host's session hooks call. A database URL in the environment that replaces the host's database counts
 * as another brain too.
 * PGLite always; Postgres too when DATABASE_URL is set.
 *
 * SERIAL: changes the working directory and GBRAIN_HOME, and replaces the chat transport.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildMemoryWritebackCheck } from '../src/commands/doctor/checks/memory-writeback.ts';
import { runHook } from '../src/commands/hook.ts';
import { __setChatTransportForTests, resetGateway, type ChatOpts, type ChatResult } from '../src/core/ai/gateway.ts';
import { BrainRegistry, HOST_BRAIN_ID, loadMounts } from '../src/core/brain-registry.ts';
import { databaseUrlFingerprint } from '../src/core/autopilot-heartbeat.ts';
import { resolveBrainId } from '../src/core/brain-resolver.ts';
import type { CapabilityReport } from '../src/core/capability.ts';
import { resolveSocketPathForConfig, socketHasLiveListener } from '../src/core/context/resolve-ipc.ts';
import { createGBrainContextEngine } from '../src/core/context-engine.ts';
import { __drainCheckpointHarvestForTests, __resetCheckpointHarvestForTests } from '../src/core/context/checkpoint-harvest.ts';
import { readHeartbeatTail } from '../src/core/context/hook-heartbeat.ts';
import { awaitPendingVolunteerEventWrites } from '../src/core/context/volunteer-events.ts';
import { atomTranscriptDirs, sessionCorpusDirs } from '../src/core/context/session-corpus-dirs.ts';
import { runPhaseExtractAtoms } from '../src/core/cycle/extract-atoms.ts';
import { connectEngineForServe } from '../src/core/engine-connect.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { __resetFactsQueueForTests } from '../src/core/facts/queue.ts';
import { brainOfEngine, markEngineBrain } from '../src/core/host-brain.ts';
import { FIRST_SESSION_KEY } from '../src/core/onboard/first-session.ts';
import { INSTALL_RECEIPT_KEY } from '../src/core/onboard/setup-history.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { runMaintenanceSweep } from '../src/core/sweep.ts';
import { bindResolveIpcForServe } from '../src/mcp/resolve-ipc-binding.ts';
import { spoolPath } from './helpers/corpus-spool.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';

const KEY = 'dream.synthesize.session_corpus_dir';
const MEETINGS = 'dream.synthesize.meeting_transcripts_dir';
const KEYED: CapabilityReport = {
  embeddings: { available: false }, extraction: { available: true, provider: 'anthropic' }, search: 'keyword-only', mode: 'keyed',
};
const backends: Array<string | undefined> = [undefined, ...(process.env.DATABASE_URL ? [process.env.DATABASE_URL] : [])];
const ENV = ['GBRAIN_HOME', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE', 'GBRAIN_DATABASE_URL', 'DATABASE_URL', 'CLAUDE_CONFIG_DIR'];

describe.each(backends.map(url => [url ? 'postgres' : 'pglite', url] as const))('a brain opened next to the host brain (%s)', (_name, url) => {
  const saved: Record<string, string | undefined> = {};
  const startDir = process.cwd();
  let store: string;
  let target: { engine: 'pglite'; database_path: string } | { engine: 'postgres'; database_url: string };
  let drop: () => Promise<unknown> = async () => {};
  let tmp: string;
  let home: string;
  let project: string;
  let personal: string;
  let registry: BrainRegistry;
  let team: BrainEngine;
  let read: string[];

  beforeAll(async () => {
    for (const key of ENV) saved[key] = process.env[key];
    store = mkdtempSync(join(tmpdir(), 'gb-team-'));
    if (url) {
      const pg = await isolatedPersistencePostgres(url);
      target = { engine: 'postgres', database_url: pg.databaseUrl };
      drop = pg.close;
      return;
    }
    target = { engine: 'pglite', database_path: join(store, 'team.pglite') };
    const seed = new PGLiteEngine();
    await seed.connect({ database_path: target.database_path });
    await seed.initSchema();
    await seed.disconnect();
  }, 120_000);
  afterAll(async () => { await drop(); rmSync(store, { recursive: true, force: true }); });

  /** The host's own settings: a brain nobody opens here, and the folder its transcripts are in. */
  const hostSettings = (extra: Record<string, unknown> = {}) => writeFileSync(join(home, 'config.json'), JSON.stringify({
    engine: 'pglite', database_path: join(home, 'brain.pglite'),
    dream: { synthesize: { session_corpus_dir: personal, meeting_transcripts_dir: join(tmp, 'meetings') } }, ...extra,
  }));
  const talk = (text: string) => `[user]\n${text}\n${'[assistant]\nNoted, we keep the plan in one place so everyone reads the same numbers.\n'.repeat(40)}`;
  const reply = (opts: ChatOpts): ChatResult => {
    read.push(JSON.stringify(opts.messages));
    return {
      text: JSON.stringify({ facts: [{ fact: 'Keeps the spare key with the neighbour.', kind: 'fact', entity: null, confidence: 0.9, notability: 'high' }], atoms: [] }),
      blocks: [], stopReason: 'end', usage: { input_tokens: 1, output_tokens: 1, cache_read_tokens: 0, cache_creation_tokens: 0 },
      model: 'anthropic:test-stub', providerId: 'anthropic',
    };
  };

  beforeEach(async () => {
    tmp = realpathSync(mkdtempSync(join(tmpdir(), 'gb-host-')));
    home = join(tmp, '.gbrain');
    project = join(tmp, 'team-project');
    personal = join(tmp, 'personal');
    for (const dir of [home, project, personal, join(tmp, 'meetings'), join(tmp, 'own'), join(tmp, 'repo')]) mkdirSync(dir, { recursive: true });
    for (const key of ENV) delete process.env[key];
    process.env.GBRAIN_HOME = tmp;
    process.env.CLAUDE_CONFIG_DIR = join(tmp, 'claude');
    hostSettings();
    writeFileSync(join(home, 'mounts.json'), JSON.stringify({ version: 1, mounts: [{ id: 'team', path: join(tmp, 'repo'), ...target }] }));
    writeFileSync(join(project, '.gbrain-mount'), 'team\n');
    writeFileSync(spoolPath(personal, 'sess-private.txt'), talk('sess-private: the spare key is with the neighbour.'));
    writeFileSync(join(tmp, 'meetings', 'one-to-one.txt'), talk('one-to-one: the raise was turned down.'));
    process.chdir(project);
    expect(resolveBrainId(null)).toBe('team');
    registry = new BrainRegistry(loadMounts());
    team = (await registry.getBrain('team')).engine;
    __resetCheckpointHarvestForTests();
    await team.executeRaw('DELETE FROM facts');
    read = [];
    __setChatTransportForTests(async opts => reply(opts));
  }, 60_000);
  afterEach(async () => {
    process.chdir(startDir);
    __setChatTransportForTests(null);
    resetGateway();
    __resetFactsQueueForTests();
    for (const key of [KEY, MEETINGS, 'memory.auto_writeback']) await team.unsetConfig(key);
    await team.executeRaw('DELETE FROM session_context_state');
    await registry.disconnectAll();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(tmp, { recursive: true, force: true });
  }, 60_000);

  const sweep = (engine: BrainEngine) => runMaintenanceSweep(engine, { sourceId: 'default', capabilities: KEYED, budgetMs: 60_000 });
  const extractAtoms = (engine: BrainEngine) => runPhaseExtractAtoms(engine, { sourceId: 'default', brainDir: join(tmp, 'repo'), _pages: [], _chat: async opts => reply(opts) });
  /** The host's session compacts, as the harness fires it in a folder that selects no brain. */
  async function compact(id: string): Promise<void> {
    const projects = join(tmp, 'claude', 'projects', 'p1');
    mkdirSync(projects, { recursive: true });
    const transcript = join(projects, `${id}.jsonl`);
    writeFileSync(transcript, [
      JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: 'I discussed the details with Alice Example yesterday.' } }),
      JSON.stringify({ type: 'assistant', isSidechain: false, message: { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] } }),
    ].join('\n') + '\n');
    expect(await runHook(['compact'], {
      stdin: JSON.stringify({ session_id: id, transcript_path: transcript, cwd: tmp }), cwd: tmp, transcriptRoot: join(tmp, 'claude', 'projects'),
    })).toBe(0);
  }
  /** OpenClaw compacts a session, for the database its environment names. */
  async function compactInOpenClaw(id: string, text: string): Promise<void> {
    const sessionFile = join(tmp, `${id}.jsonl`);
    writeFileSync(sessionFile, [
      { type: 'session', id, cwd: tmp, timestamp: '2026-08-01T10:00:00Z' },
      { type: 'message', timestamp: '2026-08-01T10:00:01Z', message: { role: 'user', content: [{ type: 'text', text: `${text} ${'We keep the plan in one place. '.repeat(20)}` }] } },
    ].map(line => JSON.stringify(line)).join('\n') + '\n');
    await createGBrainContextEngine({ workspaceDir: tmp }).compact({ sessionId: id, sessionFile });
  }
  /** The folder of the sessions kept for the database at `at`. */
  const keptFor = (at: string) => join(home, 'transcripts', 'separate', databaseUrlFingerprint(at)!);
  /** The hooks read `target` as their own brain, as they do when only they inherit its database URL. */
  const pointHooksAtTarget = () => hostSettings({ ...target, ...(target.engine === 'postgres' ? { database_path: undefined } : {}) });
  /** A serve that holds its socket: the one of the case before may still be letting go of it, and a serve then tries again later. */
  async function serve(engine: BrainEngine, opts: Parameters<typeof bindResolveIpcForServe>[3] = {}) {
    const binding = await bindResolveIpcForServe(engine, 'default', undefined, { ...opts, rebindDelayMs: () => 10 });
    for (let i = 0; i < 1000 && !binding.socketPath; i++) await Bun.sleep(10);
    return binding;
  }
  /** Fires a hook until it reports an answer: on a busy machine it gives up after its time limit and shows nothing. */
  async function answered(fire: () => Promise<unknown>): Promise<void> {
    for (let i = 0; i < 50; i++) {
      await fire();
      if ((await readHeartbeatTail(1))[0]?.outcome === 'ok') return;
    }
  }
  /** A whole host session through the hooks: it starts, talks about someone the brain knows, compacts and resumes. */
  async function hostSession(): Promise<string> {
    let shown = '';
    const io = { cwd: tmp, transcriptRoot: join(tmp, 'claude', 'projects'), write: (text: string) => { shown += text; }, turnRule: null, userPromptDeadlineMs: 20_000 };
    const fire = (event: string, body: Record<string, unknown>) => answered(async () =>
      expect(await runHook([event], { ...io, stdin: JSON.stringify({ session_id: 'host-private', cwd: tmp, ...body }) })).toBe(0));
    await fire('session-start', { source: 'startup' });
    await fire('user-prompt', { prompt: 'What did Alice Example say about the offer?' });
    await answered(() => compact('host-private'));
    await fire('session-start', { source: 'compact' });
    await __drainCheckpointHarvestForTests();
    await awaitPendingVolunteerEventWrites(10_000);
    return shown;
  }
  /** Everything the brain keeps of that session: its state, the pages that came up in it, facts, first-session record. */
  const kept = async (engine: BrainEngine) => ({
    state: await engine.executeRaw('SELECT session_id, standing_entities FROM session_context_state'),
    cameUp: await engine.executeRaw('SELECT slug, session_id FROM context_volunteer_events'),
    facts: await engine.executeRaw('SELECT fact FROM facts'),
    firstSession: await engine.executeRaw('SELECT key FROM config WHERE key = $1', [FIRST_SESSION_KEY]),
  });
  const forget = async (engine: BrainEngine) => {
    await engine.executeRaw('DELETE FROM context_volunteer_events');
    for (const key of [INSTALL_RECEIPT_KEY, FIRST_SESSION_KEY]) await engine.unsetConfig(key);
  };
  /** A freshly set up brain with one person in it. */
  const knowsAlice = async (engine: BrainEngine) => {
    await forget(engine);
    await engine.putPage('people/alice-example', { type: 'person', title: 'Alice Example', compiled_truth: 'Alice Example runs hiring at Acme Example.', timeline: '' });
    await engine.setConfig(INSTALL_RECEIPT_KEY, JSON.stringify({
      version: 1, install_id: crypto.randomUUID(), created_at: new Date().toISOString(), created_by: 'setup', harness: 'claude-code', eligible: true, stages: {},
    }));
  };
  const banked = (engine: BrainEngine) => engine.executeRaw<{ session_id: string }>('SELECT session_id FROM session_context_state');

  for (const [change, apply] of [
    ['the project selects the host brain', () => writeFileSync(join(project, '.gbrain-mount'), 'host\n')],
    ['the project selects no brain', () => rmSync(join(project, '.gbrain-mount'))],
    ['the brain is taken off the list', () => { rmSync(join(project, '.gbrain-mount')); writeFileSync(join(home, 'mounts.json'), JSON.stringify({ version: 1, mounts: [] })); }],
  ] as const) {
    test(`an open brain keeps to its own folder after ${change}`, async () => {
      await team.setConfig(KEY, join(tmp, 'own'));
      expect(await sessionCorpusDirs(team)).toEqual([join(tmp, 'own')]);
      apply();
      expect(resolveBrainId(null)).toBe('host');
      expect(await sessionCorpusDirs(team)).toEqual([join(tmp, 'own')]);
      expect((await sweep(team)).corpusIngested).toBe(0);
      expect(read).toEqual([]);
    }, 60_000);
  }

  test('atoms come only from the folders its own database names', async () => {
    await extractAtoms(team);
    expect(read).toEqual([]);
    writeFileSync(spoolPath(join(tmp, 'own'), 'sess-team.txt'), talk('sess-team: the launch moved to Friday.'));
    await team.setConfig(KEY, join(tmp, 'own'));
    await extractAtoms(team);
    expect(read).toHaveLength(1);
    expect(read[0]).toContain('sess-team');
  }, 60_000);

  test('meeting transcripts and the atom retry use the same folders', async () => {
    expect(await atomTranscriptDirs(team)).toEqual({});
    await team.setConfig(MEETINGS, join(tmp, 'own'));
    expect(await atomTranscriptDirs(team)).toEqual({ meeting_transcripts_dir: join(tmp, 'own') });
    await extractAtoms(team);
    expect(read).toEqual([]);
  }, 60_000);

  test("a serve on it stays off the host's socket, so a host session leaves nothing in it", async () => {
    const hostConfig = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
    mkdirSync(hostConfig.database_path);
    const binding = await serve(team);
    try {
      expect(binding.socketPath).toBe(resolveSocketPathForConfig(target, 'resolve', 'default'));
      expect(await socketHasLiveListener(resolveSocketPathForConfig(hostConfig)!)).toBe(false);
      await compact('host-private');
      await __drainCheckpointHarvestForTests();
      expect(await banked(team)).toEqual([]);
      expect(read).toEqual([]);
    } finally { binding.close(); }
  }, 60_000);

  test("a serve on it never takes the host's socket, also when the project selects the host brain by then", async () => {
    writeFileSync(join(project, '.gbrain-mount'), 'host\n');
    const binding = await bindResolveIpcForServe(team, 'default');
    try {
      expect(binding.socketPath).toBeNull();
      expect(await socketHasLiveListener(resolveSocketPathForConfig({ engine: 'pglite', database_path: join(home, 'brain.pglite') })!)).toBe(false);
    } finally { binding.close(); }
  });

  for (const kind of ['mounted', 'replaced'] as const) {
    test(`hooks that reach the socket of a ${kind} brain get its pages and leave nothing of the session in it`, async () => {
      if (kind === 'replaced') {
        process.env.GBRAIN_DATABASE_URL = 'postgresql://owner:first@db.example.com:5432/notes';
        markEngineBrain(team, HOST_BRAIN_ID);
        delete process.env.GBRAIN_DATABASE_URL;
      }
      expect(brainOfEngine(team)).toBe(kind);
      await knowsAlice(team);
      const binding = await serve(team, { firstSessionLane: 'owner' });
      try {
        pointHooksAtTarget();
        expect(await hostSession()).toContain('people/alice-example');
        expect(await kept(team)).toEqual({ state: [], cameUp: [], facts: [], firstSession: [] });
        expect(read).toEqual([]);
      } finally { binding.close(); await forget(team); }
    }, 60_000);
  }

  describe("control: the host's own brain", () => {
    let host: BrainEngine;
    beforeEach(async () => {
      await registry.disconnectAll();
      process.chdir(tmp);
      hostSettings({ ...target, ...(target.engine === 'postgres' ? { database_path: undefined } : {}) });
      host = await connectEngineForServe({ SELECTED_CONFIG_BY_ENGINE: new WeakMap(), completeStartup: async () => {} });
    }, 60_000);
    afterEach(async () => {
      await host.disconnect();
      registry = new BrainRegistry(loadMounts());
      team = (await registry.getBrain('team')).engine;
    }, 60_000);

    test('reads its folder, also when a mounted brain is selected later', async () => {
      process.chdir(project);
      expect(resolveBrainId(null)).toBe('team');
      expect(await sessionCorpusDirs(host)).toEqual([personal]);
      await extractAtoms(host);
      expect(read).toHaveLength(2);
      expect((await sweep(host)).corpusIngested).toBe(1);
    }, 60_000);

    test('it keeps what its own sessions leave', async () => {
      await knowsAlice(host);
      const binding = await serve(host, { firstSessionLane: 'owner' });
      try {
        expect(await hostSession()).toContain('people/alice-example');
        const left = await kept(host);
        expect(JSON.stringify(left.state)).toContain('Alice Example');
        expect(left.cameUp).toContainEqual({ slug: 'people/alice-example', session_id: 'host-private' });
        expect(left.firstSession).toHaveLength(1);
      } finally { binding.close(); await forget(host); }
    }, 60_000);

    for (const [setup, configure] of [
      ['no folder', async () => { hostSettings({ ...target, ...(target.engine === 'postgres' ? { database_path: undefined } : {}), dream: {} }); }],
      ['a folder in config.json', async () => {}],
      ['a folder set with `config set`', async () => { await host.setConfig(KEY, join(tmp, 'own')); }],
    ] as const) {
      test(`with ${setup}, it reads an OpenClaw session of its own and none kept for a separate database`, async () => {
        await configure();
        const separate = 'postgresql://owner:pw@127.0.0.1:1/separate';
        process.env.GBRAIN_DATABASE_URL = separate;
        await compactInOpenClaw('oc-separate', 'SEPARATE the offer was turned down.');
        delete process.env.GBRAIN_DATABASE_URL;
        await sweep(host);
        await extractAtoms(host);
        expect(read.join()).not.toContain('SEPARATE');
        expect(readdirSync(join(keptFor(separate), 'sourced')).filter(name => name.endsWith('.txt'))).toHaveLength(1);
        await compactInOpenClaw('oc-own', 'OWN the launch moved to Friday.');
        await __drainCheckpointHarvestForTests();
        await sweep(host);
        expect(read.join()).toContain('OWN');
        expect(read.join()).not.toContain('SEPARATE');
        await host.unsetConfig(KEY);
      }, 60_000);
    }

    test('its serve answers the session hooks', async () => {
      const binding = await serve(host);
      try {
        await answered(() => compact('host-session'));
        expect(await banked(host)).toEqual([{ session_id: 'host-session' }]);
        await __drainCheckpointHarvestForTests();
      } finally { binding.close(); }
    }, 60_000);
  });

  describe('a database URL in the environment', () => {
    const elsewhere = 'postgresql://owner:first@db.example.com:5432/notes';
    /** The selection is all that changes here: the engine is opened without a mark, as a script does it. */
    const dirs = () => sessionCorpusDirs({ getConfig: async () => null });
    beforeEach(() => { process.chdir(tmp); });

    for (const variable of ['GBRAIN_DATABASE_URL', 'DATABASE_URL']) {
      test(`${variable} for another database than config.json names keeps the host's folders out`, async () => {
        process.env[variable] = elsewhere;
        expect(await dirs()).toEqual([keptFor(elsewhere)]);
        hostSettings({ engine: 'postgres', database_path: undefined, database_url: 'postgresql://owner:first@db.example.com:5432/diary' });
        expect(await dirs()).toEqual([keptFor(elsewhere)]);
      });
    }

    test('a separate database learns from the OpenClaw sessions kept for it, and from no others', async () => {
      const [first, second] = ['postgresql://owner:pw@127.0.0.1:1/first', 'postgresql://owner:pw@127.0.0.1:1/second'];
      const opened = new PGLiteEngine();
      await opened.connect({});
      await opened.initSchema();
      try {
        process.env.GBRAIN_DATABASE_URL = first;
        await compactInOpenClaw('oc-first', 'FIRST the offer was turned down.');
        const stillOpen = { kind: 'postgres', getConfig: async () => null } as unknown as BrainEngine;
        markEngineBrain(stillOpen, HOST_BRAIN_ID);
        process.env.GBRAIN_DATABASE_URL = second;
        await compactInOpenClaw('oc-second', 'SECOND the launch moved to Friday.');
        await opened.setConfig(KEY, join(tmp, 'own'));
        expect((await sweep(opened)).corpusIngested).toBe(1);
        expect(read.join()).toContain('SECOND');
        expect(read.join()).not.toContain('FIRST');
        expect(read.join()).not.toContain('sess-private');
        expect(await sessionCorpusDirs(stillOpen)).toEqual([keptFor(first)]);
        process.env.GBRAIN_DATABASE_URL = 'mysql://db.example.com/notes';
        expect(await sessionCorpusDirs({ getConfig: async () => null })).toEqual([]);
      } finally { await opened.disconnect(); }
    }, 60_000);

    test('settings that cannot be read keep the folders out too', async () => {
      process.env.GBRAIN_DATABASE_URL = elsewhere;
      hostSettings({ engine: 'postgres', database_path: undefined });
      expect(await dirs()).toEqual([personal]);
      mkdirSync(join(home, '.env'));
      expect(await dirs()).toEqual([keptFor(elsewhere)]);
      const opened = { kind: 'postgres' };
      markEngineBrain(opened, HOST_BRAIN_ID);
      expect(brainOfEngine(opened)).toBe('replaced');
      rmSync(join(home, '.env'), { recursive: true });
      writeFileSync(join(home, 'config.json'), '{"engine": "postgres", ');
      markEngineBrain(opened, HOST_BRAIN_ID);
      expect(brainOfEngine(opened)).toBe('replaced');
    });

    test('control: the same database, or the only one configured, is the host brain', async () => {
      process.env.GBRAIN_DATABASE_URL = elsewhere;
      hostSettings({ engine: 'postgres', database_path: undefined, database_url: 'postgres://owner:rotated@db.example.com/notes' });
      expect(await dirs()).toEqual([personal]);
      hostSettings({ engine: undefined, database_path: undefined });
      expect(await dirs()).toEqual([personal]);
      hostSettings();
      writeFileSync(join(home, '.env'), `GBRAIN_DATABASE_URL=${elsewhere}\n`);
      expect(await dirs()).toEqual([personal]);
      rmSync(join(home, '.env'));
      rmSync(join(home, 'config.json'));
      expect(await dirs()).toEqual([join(home, 'transcripts', 'corpus')]);
    });

    test('doctor names the sessions left unread and how to read them', async () => {
      await registry.disconnectAll();
      hostSettings({ ...target, ...(target.engine === 'postgres' ? { database_path: undefined } : {}) });
      const opened = new PGLiteEngine();
      await opened.connect({});
      await opened.initSchema();
      try {
        await opened.setConfig('memory.auto_writeback', 'salient');
        expect((await buildMemoryWritebackCheck(opened)).message).not.toContain('are not read');
        process.env.GBRAIN_DATABASE_URL = elsewhere;
        const check = await buildMemoryWritebackCheck(opened);
        expect(check.status).toBe('warn');
        expect(check.message).toContain(`1 captured session file(s) in ${personal} are not read`);
        expect(check.message).toContain(`gbrain config set ${KEY} ${personal}`);
        await opened.setConfig(KEY, personal);
        expect((await buildMemoryWritebackCheck(opened)).message).not.toContain('are not read');
      } finally {
        await opened.disconnect();
        delete process.env.GBRAIN_DATABASE_URL;
        registry = new BrainRegistry(loadMounts());
        team = (await registry.getBrain('team')).engine;
      }
    }, 60_000);
  });
});
