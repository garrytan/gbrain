/**
 * Backups of a brain on the opt-in rust-next engine, with the real program: `gbrain engine backup` and `restore`, the daily one, and what `doctor` and `serve` say.
 *
 * 1. Protects: a brain whose machine is lost comes back on another one with its private pages, its settings and its agents' keys, and no key of a model
 *    is in a backup; the daily backup is made without anybody asking, unless it was turned off; and nothing is written to a disk that isn't there.
 * 2. Fails when: a restored brain lacks a page or answers another agent, a backup has a password or can be read by others, or a missing one isn't named.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'bk-')));
/** Two machines: the second one has only what somebody carries there. */
const machine = (name: string) => {
  const at = join(home, name), dir = join(at, 'b'), file = join(at, '.gbrain', 'config.json');
  mkdirSync(at);
  const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
  const env = { ...rest, GBRAIN_HOME: at, HOME: at, PATH: rest.PATH!, GBRAIN_RUST_NEXT_BIN: PROGRAM };
  const run = async (command: string[]) => {
    const p = Bun.spawn(command, { env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { out, err, code, all: out + err };
  };
  const gbrain = (...args: string[]) => run(['bun', '--no-env-file', 'src/cli.ts', ...args]);
  const ok = async (...args: string[]) => { const r = await gbrain(...args); expect(r.code, r.all).toBe(0); return r.out; };
  const says = async () => { const all = JSON.parse((await gbrain('doctor', '--json', '--scope=brain')).out).checks as Array<{ name: string; status: string; message: string }>, c = all.find(x => x.name === 'rust_backup')!; return [c.status, c.message] as const; };
  return { at, dir, file, env, run, gbrain, ok, says, config: () => JSON.parse(readFileSync(file, 'utf8')) };
};
const [one, two] = [machine('one'), machine('two')];
const kept = `${one.dir}-backups`;
const filesOf = (at: string): string[] => readdirSync(at, { withFileTypes: true }).flatMap(f => (f.isDirectory() ? filesOf(join(at, f.name)) : [join(at, f.name)]));

describe.skipIf(!PROGRAM)('backups on the rust-next engine', () => {
  beforeAll(async () => {
    const team = join(one.at, 'team');
    mkdirSync(join(one.at, '.gbrain')); mkdirSync(team);
    writeFileSync(one.file, JSON.stringify({ engine: 'rust-next', database_path: one.dir, openai_api_key: 'sk-made-up', provider_base_urls: { ollama: 'http://127.0.0.1:9/v1', litellm: 'https://alice:t0ken@example.com' }, search: { reranker: { enabled: false } } }));
    writeFileSync(join(team, 'kettle.md'), '# Kettle\n\nA quagswick kettle\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'start']]) expect((await one.run(['git', '-C', team, ...args])).code).toBe(0);
    writeFileSync(join(one.at, 'sources.json'), JSON.stringify([{ source: 'team', root: team, branch: 'main' }]));
    expect((await one.run([PROGRAM, 'create', one.dir, '--columns', '{"tiny_4":4}', '--sources', join(one.at, 'sources.json')])).code).toBe(0);
    writeFileSync(join(one.at, 'changes.jsonl'), [{ PutSettings: { owner: 'olga' } }, { PutMember: { id: 'olga', email: 'olga@example.com' } }, { PutSource: { id: 'team' } }].map(c => `${JSON.stringify({ change: c })}\n`).join(''));
    writeFileSync(join(one.at, 'vectors.jsonl'), '');
    expect((await one.run([PROGRAM, 'load', one.dir, '--changes', join(one.at, 'changes.jsonl'), '--vectors', join(one.at, 'vectors.jsonl')])).code).toBe(0);
    writeFileSync(join(one.at, 'diary.md'), '---\nvisibility: private\n---\nThe wobblethwaite secret.\n');
    await one.ok('put', 'diary', '--source', 'team', '--file', join(one.at, 'diary.md'));
  }, 90_000);
  afterAll(async () => { for (const m of [one, two]) await m.run([PROGRAM, 'stop', m.dir]); rmSync(home, { recursive: true, force: true }); });

  test('autopilot makes the first one without being asked, and none the same day', async () => {
    const [status, message] = await one.says();
    expect(status).toBe('warn');
    expect(message).toStartWith(`There is no backup of this brain in ${kept}; `);
    const p = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'autopilot', '--interval', '1'], { env: one.env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
    let [out, rounds] = ['', 0];
    for await (const part of p.stdout) { out += new TextDecoder().decode(part); rounds = out.split('sync: done').length - 1; if (rounds > 3 || out.includes('failed')) break; }
    p.kill('SIGTERM');
    await p.exited;
    expect(out.split('backup: done').length - 1, out).toBe(1);
    expect(readdirSync(kept).filter(f => f.endsWith('.backup'))).toHaveLength(1);
    const now = await one.says();
    expect(now[0]).toBe('ok');
    expect(now[1]).toStartWith(`The newest backup of this brain is less than an hour old and is in ${kept}, on the same disk as the brain, so it wouldn't survive`);
  }, 90_000);

  test('only the owner can read a backup, and no key of a model or password is in it', async () => {
    const { token } = JSON.parse(await one.ok('auth', 'create', 'laptop', '--member', 'olga', '--json'));
    expect(await one.ok('engine', 'backup')).toMatch(/There are 2 backups\.\n$/);
    for (const f of filesOf(kept)) expect(statSync(f).mode & 0o077, f).toBe(0);
    const all = Buffer.concat(filesOf(kept).map(f => readFileSync(f))).toString('latin1');
    expect(all).toContain('wobblethwaite');
    for (const secret of ['sk-made-up', 't0ken', token]) expect(all).not.toContain(secret);
    expect((await one.gbrain('backup', 'create', '--output', join(one.at, 'all.gbrain-backup'))).all).toContain('Run `gbrain engine backup`');
    expect((await one.ok('engine', 'backup', '--list')).trim().split('\n')).toHaveLength(2);
  }, 60_000);

  test('another machine has everything, with the settings and the agents\' keys', async () => {
    renameSync(kept, join(two.at, 'carried'));
    const said = await two.ok('engine', 'restore', two.dir, '--from', join(two.at, 'carried'));
    expect(said).toContain('2 pages');
    expect(said).toContain('its 1 agent keys');
    expect(two.config()).toEqual({ engine: 'rust-next', database_path: two.dir, provider_base_urls: { ollama: 'http://127.0.0.1:9/v1' }, search: { reranker: { enabled: false } } });
    expect(await two.ok('get', 'diary', '--source', 'team')).toContain('wobblethwaite');
    expect(await two.ok('get', 'kettle', '--source', 'team')).toContain('quagswick');
    expect(JSON.parse(await two.ok('auth', 'list', '--json')).tokens).toMatchObject([{ name: 'laptop', member: 'olga' }]);
    // It goes on by itself, so the backups of the first machine aren't its own.
    expect((await two.says())[1]).toStartWith('There is no backup of this brain in');
    expect((await two.gbrain('engine', 'restore', two.dir, '--from', join(two.at, 'carried'))).all).toContain('add --replace');
    renameSync(join(two.at, 'carried'), kept);
  }, 60_000);

  test('in the place of a living brain it keeps its keys and settings, and what was purged stays gone', async () => {
    const { revision } = JSON.parse(await one.ok('get', 'diary', '--source', 'team', '--json'));
    await one.ok('delete', 'diary', '--source', 'team', '--expected-revision', revision, '--purge');
    await one.ok('auth', 'revoke', 'laptop');
    const before = one.config();
    const said = await one.ok('engine', 'restore', one.dir, '--from', kept, '--replace');
    expect(said).toContain('Since that backup 1 of its pages were purged');
    expect((await one.gbrain('get', 'diary', '--source', 'team')).code).not.toBe(0);
    expect(await one.ok('get', 'kettle', '--source', 'team')).toContain('quagswick');
    expect(one.config()).toEqual(before);
    expect(await one.ok('auth', 'list')).toContain('No keys yet');
  }, 60_000);

  test('one setting turns it off and one names another folder, which has to be there', async () => {
    const other = join(one.at, 'disk', 'brain');
    expect((await one.gbrain('config', 'set', 'backup.folder', other)).all).toContain("can't be made");
    expect((await one.gbrain('config', 'set', 'backup.folder', 'brain')).all).toContain('must be the whole path');
    mkdirSync(join(one.at, 'disk'));
    await one.ok('config', 'set', 'backup.folder', other);
    await one.ok('engine', 'backup');
    rmSync(join(one.at, 'disk'), { recursive: true });
    const gone = await one.gbrain('engine', 'backup');
    expect([gone.code, gone.all]).toEqual([1, expect.stringContaining(`${other}, isn't there. No backup was made.`)]);
    expect(existsSync(join(one.at, 'disk'))).toBe(false);
    expect((await one.says())[0]).toBe('warn');
    await one.ok('config', 'set', 'backup.daily', 'false');
    const off = await one.says();
    expect(off[0]).toBe('ok');
    expect(off[1]).toContain('backup.daily is off');
    await one.ok('config', 'unset', 'backup.folder');
    expect((await one.ok('config', 'get', 'backup.folder')).trim()).toBe(kept);
  }, 60_000);
});
