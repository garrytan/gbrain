/**
 * `gbrain sources add --kind <service>`, `gbrain sync`, `gbrain sources status` and the doctor for a collector's source on the opt-in rust-next engine,
 * with the real program and a made-up service.
 *
 * 1. Protects: a source is made once for an account, and nobody but the owner reads it; the service is asked as often as it says; a run that failed is
 *    told, one that ended early by itself isn't a failure.
 * 2. Fails when: a service is asked on every sync, `--full` begins where it stood, or a refused sign-in looks like success.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 */
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { rustNextConfig } from '../../src/cli/rust-next/client.ts';
import { RustCollectorStore } from '../../src/cli/rust-next/collector-store.ts';
import { runRustNextSources, runRustNextSync, sourceStates } from '../../src/cli/rust-next/sources.ts';
import { rustEngineEntry } from '../../src/commands/doctor/checks/rust-engine.ts';
import type { Check } from '../../src/commands/doctor.ts';
import type { GBrainConfig } from '../../src/core/config.ts';
import { currentExitCode, setStdoutCapture, setCliExitVerdict } from '../../src/core/cli-force-exit.ts';
import { ConnectorAuthError, ConnectorRateLimitedError } from '../../src/core/connectors/client.ts';
import { OperationError } from '../../src/core/ops/contract.ts';
import { COLLECTORS, type ListedCollector } from '../../src/core/connectors/collectors.ts';
import type { Collector, CollectorRun } from '../../src/core/connectors/saving.ts';
import { pageOf } from './collector-store-contract.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');

describe.skipIf(!PROGRAM)('the commands for a collector on the rust-next engine', () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'collc-')));
  const dir = join(home, 'b');
  const config = { engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM } as unknown as GBrainConfig;
  const program = async (...args: string[]) => {
    const p = Bun.spawn([PROGRAM, ...args], { stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    expect(code, out + err).toBe(0);
  };

  /** Posts 1, 2, 3 and so on, one in each run. */
  const begun: Array<number | null> = [];
  let trouble: Error | null = null;
  const post: Collector = {
    service: 'post',
    collect: async (run: CollectorRun) => {
      const last = run.position<number>();
      begun.push(last);
      if (trouble) throw trouble;
      await run.savePage(pageOf(String((last ?? 0) + 1), `The frobnitz ${(last ?? 0) + 1}`));
      await run.keep((last ?? 0) + 1);
    },
    setup: {
      flags: ['account', 'start'],
      spec: async ({ account, ...settings }) => ({ account: { service: 'post', id: `id-${account}`, label: `@${account}` }, ownerOnly: true, settings }),
      checkChange: (now, wanted) => { if (now.start !== wanted.start) throw new OperationError('invalid_params', 'post stays at its start.', 'Nothing was changed.'); },
    },
  };
  const homeBefore = process.env.GBRAIN_HOME;
  const listed = COLLECTORS as Record<string, ListedCollector>;

  beforeAll(async () => {
    process.env.GBRAIN_HOME = home;
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
    listed.post = { everyMinutes: 30, load: async () => post };
    mkdirSync(join(home, 'team'));
    writeFileSync(join(home, 'team', 'kettle.md'), '# Kettle\n\nA kettle\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'start']]) expect(Bun.spawnSync(['git', ...args], { cwd: join(home, 'team') }).exitCode).toBe(0);
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: join(home, 'team'), branch: 'main' }]));
    await program('create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json'));
    writeFileSync(join(home, 'changes.jsonl'), [{ PutSettings: { owner: 'olga' } }, { PutSource: { id: 'team' } }, { PutMember: { id: 'olga', email: 'olga@example.com' } }].map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    await program('load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl'));
  }, 60_000);
  afterEach(() => { trouble = null; begun.length = 0; setCliExitVerdict(0); });
  afterAll(async () => { delete listed.post; if (homeBefore === undefined) delete process.env.GBRAIN_HOME; else process.env.GBRAIN_HOME = homeBefore; await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  const said = async (work: () => Promise<void>) => {
    let text = '';
    const take = ((chunk: unknown, ...rest: unknown[]) => { text += String(chunk); for (const done of rest) if (typeof done === 'function') done(); return true; }) as never;
    const spies = [spyOn(process.stdout, 'write').mockImplementation(take), spyOn(process.stderr, 'write').mockImplementation(take), spyOn(console, 'log').mockImplementation(line => { text += `${line}\n`; })];
    setStdoutCapture(line => { text += line; });
    try { await work(); } finally { setStdoutCapture(null); for (const spy of spies) spy.mockRestore(); }
    return text;
  };
  const sources = (...args: string[]) => said(() => runRustNextSources(config, args));
  const sync = (...args: string[]) => said(() => runRustNextSync(config, ['--no-embed', ...args]));
  const doctor = async () => (await rustEngineEntry.run({ engine: null, fastMode: false } as never) as Check[]).find(({ name }) => name === 'rust_upkeep')!.message;

  test('it makes one source for an account, for the owner only, and changes what it reads', async () => {
    expect(await sources('add', 'mine', '--kind', 'post', '--account', 'alice', '--dry-run')).toContain('Nothing was made.');
    expect(await sources('list')).not.toContain('mine');
    expect(await sources('add', '--kind', 'post', '--help')).toContain('--start');
    expect(await sources('add', 'mine', '--kind', 'post', '--account', 'alice')).toContain('The source mine reads the');
    expect(await sources('add', 'mine', '--kind', 'post', '--account', 'alice')).toContain('is there already');
    expect(await sources('add', 'mine', '--kind', 'post', '--account', 'alice', '--start', '2026')).toContain('has the new settings');
    await expect(sources('add', 'second', '--kind', 'post', '--account', 'alice')).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(sources('add', 'team', '--kind', 'post', '--account', 'charlie')).rejects.toMatchObject({ code: 'invalid_params' });
    await expect(sources('add', 'mine', '--kind', 'post', '--acount', 'alice')).rejects.toThrow('--acount is not a flag of post');
    expect(JSON.parse(await sources('list', '--json')).sources.find((s: { id: string }) => s.id === 'mine')).toMatchObject({ federated: false });
    expect(await sources('status', 'mine')).toContain('post: not read yet');
    expect(await doctor()).toContain('mine: not read yet');
  }, 60_000);

  test('what its collector refuses to change can change until it has a page', async () => {
    await sources('add', 'early', '--kind', 'post', '--account', 'bob', '--start', '2025');
    const settings = () => JSON.parse(readFileSync(join(dir, 'collectors', 'early.json'), 'utf8')).settings;
    const store = new RustCollectorStore(config);
    await store.withAccount(await store.source('early'), async () => {
      await expect(sources('add', 'early', '--kind', 'post', '--account', 'bob', '--start', '2026')).rejects.toThrow('post stays at its start.');
    });
    expect(settings()).toEqual({ start: '2025' });
    expect(await sources('add', 'early', '--kind', 'post', '--account', 'bob', '--start', '2026')).toContain('has the new settings');
    expect(settings()).toEqual({ start: '2026' });
    await sync('--source', 'early');
    await expect(sources('add', 'early', '--kind', 'post', '--account', 'bob', '--start', '2027')).rejects.toThrow('post stays at its start.');
    expect(settings()).toEqual({ start: '2026' });
    begun.length = 0;
  }, 60_000);

  test('sync reads it when it is due, at once when it is named, and from the start with --full', async () => {
    expect(await sync()).toContain('post: 1 saved, 0 deleted');
    expect(await sync()).toContain('To read it now: gbrain sync --source mine');
    expect(begun).toEqual([null]);
    expect(await sync('--source', 'mine')).toContain('post: 1 saved, 0 deleted');
    expect(begun).toEqual([null, 1]);
    expect(await sync('--source', 'mine', '--full')).toContain('post: 0 saved, 0 deleted');
    expect(begun).toEqual([null, 1, null]);
    expect(JSON.parse(await sources('status', 'mine', '--json')).sources[0]).toMatchObject({ page_count: 2, collector: { service: 'post', run: { stopped: null } } });
    expect(currentExitCode()).toBe(0);
    expect(await doctor()).not.toContain('mine:');
  }, 60_000);

  test('a refused sign-in is a failure and is told, a pause the service asks for isn\'t', async () => {
    trouble = new ConnectorRateLimitedError('The service asked for a pause.', Date.now() + 7_200_000);
    expect(await sync('--source', 'mine')).toMatch(/ended early: .*pause.* It goes on after/);
    expect(currentExitCode()).toBe(0);
    expect(await doctor()).not.toContain('mine:');
    expect(await sync()).toContain('not read now');
    trouble = new ConnectorAuthError('The key for post was refused.');
    const text = await sync('--source', 'mine');
    expect(text).toStartWith('mine: post failed: ');
    expect(text).toContain('The key for post was refused.');
    expect(currentExitCode()).toBe(1);
    expect(await doctor()).toContain('The key for post was refused.');
    setCliExitVerdict(0);
    expect(await sync()).toMatch(/not read now: .* Its last run failed: .*The key for post was refused\./);
    expect(currentExitCode()).toBe(0);
    expect(begun).toEqual([1, 1]);
  }, 60_000);

  test('a source whose file is damaged is told, and the others are read', async () => {
    const others = (await sourceStates(rustNextConfig(config))).find(({ id }) => id === 'mine');
    expect(others).toMatchObject({ kind: 'other', account: '@alice', state: 'failing', last_good_sync_at: expect.any(String), last_error: { code: 'connector_auth_required' }, expected_every_seconds: 1800, older_items: 'done' });
    await sources('add', 'broken', '--kind', 'post', '--account', 'charlie');
    const file = join(dir, 'collectors', 'broken.json'), whole = readFileSync(file, 'utf8');
    writeFileSync(file, whole.slice(0, 20));
    try {
      expect(await sync('--source', 'mine')).toMatch(/^mine: .*\n {2}post: \d saved, 0 deleted\n$/);
      expect(currentExitCode()).toBe(0);
      const all = await sync('--full');
      expect(all).toMatch(/post: \d saved, 0 deleted/);
      expect(all).toContain('broken.json can\'t be read, so nothing new was read for broken.');
      expect(currentExitCode()).toBe(1);
      expect(Object.fromEntries((await sourceStates(rustNextConfig(config))).map(({ id, state }) => [id, state]))).toMatchObject({ mine: 'working', broken: 'failing' });
    } finally { writeFileSync(file, whole); }
    setCliExitVerdict(0);
    expect(await sync('--source', 'broken')).toContain('1 saved, 0 deleted');
    expect(currentExitCode()).toBe(0);
  }, 60_000);

  test('a source whose collector this version doesn\'t have is told, and the others are read', async () => {
    const { post: entry } = listed;
    delete listed.post;
    try { expect(await sync()).toContain('This version of gbrain has no collector for post'); } finally { listed.post = entry!; }
    expect(currentExitCode()).toBe(1);
  }, 60_000);
});
