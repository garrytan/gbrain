/**
 * `gbrain autopilot` on the opt-in rust-next engine, with the real program and a made-up folder.
 *
 * 1. Protects: what is new in a folder is taken in without anybody asking; chats are saved only by whoever turned that on; a pause is kept; and a timer
 *    that is stopped, or whose brain was exchanged, leaves nothing that keeps the next one from starting.
 * 2. Fails when: a commit made by hand isn't in the brain after a round; a paused timer goes on; or its lock stays when it ends.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as onePassword from '../src/core/creds/onepassword.ts';
import { FileVaultBackend } from '../src/core/creds/vault.ts';
import { FakeOnePassword, TOKEN } from './helpers/fake-onepassword.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'pilot-')));
const [dir, repo, config, lock] = [join(home, 'b'), join(home, 'team'), join(home, '.gbrain', 'config.json'), join(home, '.gbrain', 'autopilot.lock')];
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, GROK_HOME: _e, CODEX_HOME: _f, HERMES_HOME: _g, CLAUDE_CONFIG_DIR: _h, ...rest } = process.env as Record<string, string>;
const env = { ...rest, GBRAIN_HOME: home, HOME: home, TZ: 'UTC', PATH: rest.PATH! };

async function gbrain(args: string[], more: Record<string, string> = {}) {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', ...args], { env: { ...env, ...more }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code, all: out + err };
}
const ok = async (args: string[]) => { const r = await gbrain(args); expect(r.code, r.all).toBe(0); return r.out; };
const commit = (page: string, text: string) => {
  writeFileSync(join(repo, page), text);
  for (const args of [['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', page]]) expect(Bun.spawnSync(['git', ...args], { cwd: repo }).exitCode).toBe(0);
};
const rounds = () => JSON.parse(readFileSync(join(dir, 'autopilot.json'), 'utf8'));

const timers: Bun.Subprocess[] = [];
/** A timer with a round every second. `says` waits until it has said this, once more than before. */
function timer() {
  const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'autopilot', '--interval', '1'], { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  timers.push(p);
  let [out, seen] = ['', 0];
  const read = async (from: ReadableStream<Uint8Array>) => { const text = new TextDecoder(); for await (const part of from) out += text.decode(part, { stream: true }); };
  const all = Promise.all([read(p.stdout), read(p.stderr)]);
  return {
    out: () => out,
    now: () => { seen = out.length; },
    async says(what: string) {
      for (const until = Date.now() + 60_000; !out.slice(seen).includes(what); await Bun.sleep(50)) if (Date.now() > until || p.exitCode !== null && await all && !out.slice(seen).includes(what)) throw new Error(`it never said "${what}":\n${out}`);
      seen = out.indexOf(what, seen) + what.length;
    },
    async stop() { p.kill('SIGTERM'); return p.exited; },
    ended: p.exited,
  };
}

describe.skipIf(!PROGRAM)('autopilot on the rust-next engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    writeFileSync(config, JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM }));
    mkdirSync(repo);
    expect(Bun.spawnSync(['git', 'init', '-q', '-b', 'main'], { cwd: repo }).exitCode).toBe(0);
    commit('kettle.md', '# Kettle\n\nA kettle\n');
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: repo, branch: 'main' }]));
    expect(await Bun.spawn([PROGRAM, 'create', dir, '--columns', '{"tiny_4":4}', '--sources', join(home, 'sources.json')], { stdout: 'ignore' }).exited).toBe(0);
    writeFileSync(join(home, 'changes.jsonl'), [{ PutSettings: { owner: 'olga' } }, { PutMember: { id: 'olga', email: 'olga@example.com' } }, { PutSource: { id: 'team' } }].map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(home, 'vectors.jsonl'), '');
    expect(await Bun.spawn([PROGRAM, 'load', dir, '--changes', join(home, 'changes.jsonl'), '--vectors', join(home, 'vectors.jsonl')], { stdout: 'ignore' }).exited).toBe(0);
    const chats = join(home, '.claude', 'projects', 'work');
    mkdirSync(chats, { recursive: true });
    const id = '00000000-0000-4000-8000-000000000001';
    writeFileSync(join(chats, `${id}.jsonl`), ['How is the quagswick kettle?', 'And today?'].map((content, i) => `${JSON.stringify({ type: 'user', uuid: `${id}-${i}`, parentUuid: null, isSidechain: false, sessionId: id, cwd: '/home/alice-example/work', timestamp: new Date(Date.now() - 86_400_000 + i * 1000).toISOString(), version: '2.1.0', message: { role: 'user', content } })}\n`).join(''));
  }, 60_000);
  afterAll(async () => { for (const p of timers) p.kill('SIGKILL'); await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited; rmSync(home, { recursive: true, force: true }); });

  test('a round takes in what is new, says trouble once, keeps a pause, and leaves no lock', async () => {
    const it = timer();
    await it.says('sync: done');
    commit('spoon.md', '# Spoon\n\nThe wobblethwaite spoon\n');
    it.now();
    await it.says('sync: done'); await it.says('sync: done');
    expect(await ok(['get', 'spoon', '--source', 'team'])).toContain('wobblethwaite');
    expect(rounds().sync).toMatchObject({ ok: true });
    const { heartbeat_age_seconds: age, paused_reason } = JSON.parse((await gbrain(['autopilot', '--status', '--json'])).out);
    expect([age < 60, paused_reason]).toEqual([true, null]);

    renameSync(repo, `${repo}-away`);
    expect(await Bun.spawn([PROGRAM, 'stop', dir], { stdout: 'ignore' }).exited).toBe(0);
    await it.says(`sync: failed (1)\n`);
    await it.says('sync: failed (1), as before');
    expect(rounds().sync).toMatchObject({ ok: false, said: expect.stringContaining(repo) });
    renameSync(`${repo}-away`, repo);
    await it.says('sync: done');

    await ok(['autopilot', 'pause', '--reason', 'looking at it']);
    await it.says('paused: ');
    const { at } = rounds().sync;
    await Bun.sleep(3000);
    expect(rounds().sync.at).toBe(at);
    await ok(['autopilot', 'resume']);
    await it.says('sync: done');

    // A second one doesn't start beside it.
    expect((await gbrain(['autopilot', '--interval', '1'])).out).not.toContain('starting');
    expect(existsSync(lock)).toBe(true);
    expect(await it.stop()).toBe(0);
    expect(existsSync(lock)).toBe(false);
    expect(it.out()).not.toContain('chats:');
  }, 180_000);

  test('chats are saved once that is turned on, and a timer whose brain was exchanged ends', async () => {
    await ok(['transcripts', 'archive', 'on']);
    const it = timer();
    await it.says('chats: done');
    expect(rounds().chats).toMatchObject({ ok: true });
    expect(await ok(['sources', 'list', '--json'])).toContain('conversations');
    // Again only after an hour.
    await it.says('sync: done'); await it.says('sync: done');
    expect(it.out().split('chats:').length).toBe(2);

    const was = readFileSync(config, 'utf8');
    writeFileSync(config, JSON.stringify({ engine: 'pglite', database_path: join(home, 'other') }));
    await it.says('another one now');
    expect(await it.ended).toBe(0);
    expect(existsSync(lock)).toBe(false);
    writeFileSync(config, was);
  }, 120_000);

  test('a connected vault is synced again when the file with the next time is missing', async () => {
    const fake = new FakeOnePassword(), vault = new FileVaultBackend(join(home, '.gbrain', 'credentials.json')), state = join(home, '.gbrain', 'onepassword-sync.json');
    const deps = { vault, connect: fake.connect, now: () => fake.now, env: {}, check: async () => 'accepted' as const };
    await onePassword.connect(deps, TOKEN); fake.now += 3_600_000; await onePassword.sync(deps);
    // Not a token at all, so 1Password's library refuses it by itself and nothing is asked over the network.
    await vault.put({ ...(await vault.get(onePassword.CONNECTION_ID))!, secret: { token: 'not-a-token' } });
    rmSync(state);
    const it = timer();
    await it.says('1password: failed');
    expect(JSON.parse(readFileSync(state, 'utf8')).failures).toBe(1);
    await it.stop();
    await onePassword.disconnect(deps);
  }, 120_000);

  test('a due sync with 1Password is run, by the timer and by serve', async () => {
    const due = join(home, '.gbrain', 'onepassword-sync.json');
    const write = () => writeFileSync(due, JSON.stringify({ version: 1, rows: [], failures: 0, error: null, last_attempt_at: null, last_success_at: null, next_at: '2026-01-01T00:00:00.000Z' }));
    const it = timer();
    await it.says('sync: done');
    expect(it.out()).not.toContain('1password:');
    write();
    // Nothing is connected here, so the sync says that and ends its own schedule.
    await it.says('1password: failed');
    expect(existsSync(due)).toBe(false);
    await it.stop();

    write();
    const serve = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'serve'], { env, stdin: 'pipe', stdout: 'ignore', stderr: 'ignore' });
    timers.push(serve);
    for (const until = Date.now() + 90_000; existsSync(due) && Date.now() < until;) await Bun.sleep(200);
    expect(existsSync(due)).toBe(false);
    serve.kill('SIGTERM');
    await serve.exited;
  }, 180_000);

  test('the installer names the brain it is for, and what isn\'t there is refused', async () => {
    const plan = await ok(['autopilot', '--install', '--dry-run', '--target', 'linux-cron']);
    expect(plan).toContain(dir);
    expect(await ok(['autopilot', 'help'])).toContain('gbrain sync');
    for (const [args, says] of [[['--retry-global'], '--retry-global'], [['--interval', '0'], '--interval'], [['--phase', 'lint'], '--phase']] as const) {
      const said = await gbrain(['autopilot', ...args]);
      expect([said.code === 0, said.all]).toEqual([false, expect.stringContaining(says)]);
    }
    expect(existsSync(lock)).toBe(false);
  }, 60_000);
});
