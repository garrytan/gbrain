/**
 * `gbrain doctor` on the opt-in rust-next engine, and its backups: `gbrain engine backup` and `restore`, and the daily one. With the real program.
 *
 * 1. Protects: a person hears of a folder that is gone, a page that isn't read, a timer that fails and an engine that doesn't answer, and `--alert` pages only
 *    for what loses a save. A brain whose machine is lost comes back on another one with its private pages, its settings and its agents' keys, and no key of
 *    a model is in a backup; the daily backup is made without anybody asking, unless it was turned off; and nothing is written to a disk that isn't there.
 * 2. Fails when: doctor calls such a brain healthy, or a healthy one broken because it has no database; a restored brain lacks a page or answers another
 *    agent, a backup has a password or can be read by others, or a missing one isn't named.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openQueue } from '../src/core/messages/queue.ts';
import { turnOn } from '../src/core/messages/status.ts';

const PROGRAM = process.env.GBRAIN_TEST_RUST_NEXT_BIN!;
if (!PROGRAM && process.env.GBRAIN_TEST_REQUIRE_RUST_NEXT === '1') throw new Error('GBRAIN_TEST_REQUIRE_RUST_NEXT=1 needs GBRAIN_TEST_RUST_NEXT_BIN');
const home = realpathSync(mkdtempSync(join(tmpdir(), 'dr-')));
const [dir, team] = [join(home, 'b'), join(home, 'team')];
const { DATABASE_URL: _a, GBRAIN_DATABASE_URL: _b, GBRAIN_RUST_NEXT_BIN: _c, GBRAIN_SOURCE: _d, ...rest } = process.env as Record<string, string>;
const env = { ...rest, GBRAIN_HOME: home, HOME: home, PATH: rest.PATH! };

async function run(command: string[], cwd?: string) {
  const p = Bun.spawn(command, { env, stdout: 'pipe', stderr: 'pipe', ...(cwd ? { cwd } : {}) });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
const doctor = (...args: string[]) => run(['bun', '--no-env-file', 'src/cli.ts', 'doctor', ...args]);
/** Each check of the brain with its status and what it says. */
async function checks() {
  const { out } = await doctor('--json', '--scope=brain');
  return Object.fromEntries((JSON.parse(out).checks as Array<{ name: string; status: string; message: string }>).filter(c => /^(connection|rust_)/.test(c.name)).map(c => [c.name, [c.status, c.message]])) as Record<string, [string, string]>;
}
const config = (more: object = {}) => writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify({ engine: 'rust-next', database_path: dir, rust_next_bin: PROGRAM, ...more }));

describe.skipIf(!PROGRAM)('doctor on the rust-next engine', () => {
  beforeAll(async () => {
    mkdirSync(join(home, '.gbrain'));
    mkdirSync(team);
    config();
    writeFileSync(join(team, 'kettle.md'), '# Kettle\n\nA kettle\n');
    for (const args of [['init', '-q', '-b', 'main'], ['add', '.'], ['-c', 'user.name=p', '-c', 'user.email=p@example.com', 'commit', '-qm', 'start']]) expect((await run(['git', ...args], team)).code).toBe(0);
    writeFileSync(join(home, 'sources.json'), JSON.stringify([{ source: 'team', root: team, branch: 'main' }]));
    expect((await run([PROGRAM, 'create', dir, '--columns', '{"ollama_tiny_4":4}', '--sources', join(home, 'sources.json')])).code).toBe(0);
    expect((await run(['bun', '--no-env-file', 'src/cli.ts', 'engine', 'backup'])).code).toBe(0);
  }, 60_000);
  afterAll(async () => { await run([PROGRAM, 'stop', dir]); rmSync(home, { recursive: true, force: true }); });

  test('a healthy brain is healthy, and nothing says that it lacks a database', async () => {
    const all = await checks();
    expect(Object.fromEntries(Object.entries(all).map(([name, [status]]) => [name, status]))).toEqual({ connection: 'ok', rust_saves: 'ok', rust_files: 'ok', rust_embeddings: 'ok', rust_upkeep: 'ok', rust_backup: 'ok' });
    expect(all.connection![1]).toContain('with 1 pages');
    expect((await doctor('--alert')).code).toBe(0);
    expect((await doctor()).out).not.toMatch(/No database configured|database unreachable/);
    expect((await doctor('--remediate', '--json')).err).toContain("doesn't have `gbrain doctor --remediate`");
  }, 60_000);

  test('it names a page that is not read, passages without an embedding and a timer that fails, and none of them pages', async () => {
    writeFileSync(join(team, 'cup.md'), '# Cup\n');
    config({ embedding_model: 'ollama:tiny', embedding_dimensions: 4 });
    const at = new Date().toISOString();
    writeFileSync(join(dir, 'autopilot.json'), JSON.stringify({ sync: { at, ok: false, seconds: 1, said: 'no route to the remote' } }));
    const all = await checks();
    expect(all.rust_files).toEqual(['warn', "team: 1 changed pages aren't committed, so they aren't read"]);
    expect(all.rust_embeddings![0]).toBe('warn');
    expect(all.rust_embeddings![1]).toStartWith('1 passages have no embedding yet');
    expect(all.rust_upkeep).toEqual(['warn', `sync failed at ${at}: no route to the remote`]);
    expect((await doctor('--alert')).code).toBe(0);
    writeFileSync(join(dir, 'autopilot.json'), JSON.stringify({ sync: { at: '2026-01-01T00:00:00.000Z', ok: true, seconds: 1 } }));
    config({ embedding_model: 'ollama:other', embedding_dimensions: 4 });
    mkdirSync(join(dir, 'google'));
    writeFileSync(join(dir, 'google', 'mail.json'), 'half a fi');
    const odd = await checks();
    expect(odd.rust_embeddings![1]).toContain("no place for this model's embeddings");
    expect(odd.rust_upkeep![1]).toContain("mail.json can't be read");
    rmSync(join(dir, 'google'), { recursive: true });
    writeFileSync(join(dir, 'chats.json'), 'half a fi');
    expect((await checks()).rust_upkeep![1]).toContain("chats.json can't be read");
    rmSync(join(dir, 'chats.json'));
    expect((await checks()).rust_upkeep![1]).toBe('gbrain autopilot has done nothing since 2026-01-01T00:00:00.000Z');
  }, 60_000);

  test('a linked chat app is not collected here, and doctor and sync say so', async () => {
    const queue = openQueue('whatsapp', join(home, '.gbrain', 'messages'));
    turnOn(queue, '…0100');
    queue.close();
    const says = 'New messages from WhatsApp are NOT saved while this brain is on the Rust engine';
    expect((await doctor('--json')).out).toContain(says);
    expect((await run(['bun', '--no-env-file', 'src/cli.ts', 'sync', '--no-embed'])).err).toContain(says);
    rmSync(join(home, '.gbrain', 'messages'), { recursive: true });
    expect((await doctor('--json')).out).not.toContain('chat_apps');
  }, 60_000);

  test('a remote that can\'t be pulled fails the sync, and doctor names it until it can', async () => {
    config();
    const [remote, wiki] = [join(home, 'wiki.git'), join(home, 'wiki')];
    const cli = async (...args: string[]) => (await run(['bun', '--no-env-file', 'src/cli.ts', ...args])).code;
    for (const args of [['init', '-q', '--bare', '-b', 'main', remote], ['-C', team, 'push', '-q', remote, 'main'], ['clone', '-q', remote, wiki]]) expect((await run(['git', ...args])).code).toBe(0);
    expect(await cli('sources', 'add', 'wiki', '--path', wiki)).toBe(0);
    rmSync(join(dir, 'autopilot.json'), { force: true });
    const timer = Bun.spawn(['bun', '--no-env-file', 'src/cli.ts', 'autopilot', '--interval', '1'], { env, stdout: 'ignore', stderr: 'ignore' });
    const upkeep = async (says: string) => {
      let now = (await checks()).rust_upkeep!;
      for (const until = Date.now() + 30_000; !now[1].includes(says) && Date.now() < until; await Bun.sleep(500)) now = (await checks()).rust_upkeep!;
      return now;
    };
    try {
      expect(await upkeep('keeps this brain up to date')).toEqual(['ok', expect.stringContaining('keeps this brain up to date')]);
      renameSync(remote, `${remote}-away`);
      expect(await upkeep('nothing taken in from its remote')).toEqual(['warn', expect.stringMatching(/^sync failed at \S+: wiki: nothing taken in from its remote: /)]);
      expect([await cli('sync', '--source', 'wiki'), await cli('sync', '--source', 'wiki', '--no-pull')]).toEqual([1, 0]);
      renameSync(`${remote}-away`, remote);
      expect((await upkeep('keeps this brain up to date'))[0]).toBe('ok');
    } finally { timer.kill(); await timer.exited; }
    expect(await cli('sources', 'archive', 'wiki')).toBe(0);
    rmSync(join(dir, 'autopilot.json'), { force: true });
  }, 150_000);

  test('a folder that is gone fails and pages, and so does an engine that does not start', async () => {
    renameSync(team, `${team}-away`);
    // The engine looks at its folders every few seconds.
    let all = await checks();
    for (const until = Date.now() + 20_000; all.rust_saves![0] === 'ok' && Date.now() < until; await Bun.sleep(500)) all = await checks();
    expect(all.rust_saves![0]).toBe('fail');
    expect(all.rust_saves![1]).toStartWith('team: trouble: ');
    expect((await doctor('--alert')).code).toBe(17);
    renameSync(`${team}-away`, team);
    await run([PROGRAM, 'stop', dir]);
    config({ rust_next_bin: join(home, 'nothing-here') });
    const off = await checks();
    expect(Object.keys(off)).toEqual(['connection']);
    expect(off.connection![0]).toBe('fail');
    expect([(await doctor('--json')).code, (await doctor('--alert')).code]).toEqual([1, 17]);
    config();
  }, 60_000);
});

describe.skipIf(!PROGRAM)('backups on the rust-next engine', () => {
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

  test('a repository that can\'t be read costs its commits alone, and the backup, the list, doctor and the restore name it', async () => {
    const team = join(one.at, 'team'), unplugged = join(one.at, 'unplugged'), [whole] = (await one.ok('engine', 'backup', '--json').then(JSON.parse)).backup.name.split(' ');
    renameSync(team, unplugged);
    const made = await one.gbrain('engine', 'backup');
    expect([made.code, made.out, made.err]).toEqual([1, expect.stringContaining(`is in ${kept}`), expect.stringContaining('The commits of team aren\'t in the backup, so a restore brings back its pages and facts')]);
    expect(made.err).toContain(`(the last backup with its commits is ${whole}, and it stays until a newer one has them)`);
    expect((await one.ok('engine', 'backup', '--list')).split('\n')[0]).toEndWith('without the commits of team');
    const [status, message] = await one.says();
    expect([status, message]).toEqual(['warn', expect.stringContaining('The commits of team aren\'t in the backup')]);

    const again = join(one.at, 'again');
    const said = await one.ok('engine', 'restore', again, '--from', kept);
    expect(said).toContain('The repository of team couldn\'t be made again');
    expect(said).toContain(`The backup ${whole} has its commits (--at ${whole}).`);
    const before = readFileSync(one.file, 'utf8');
    try {
      writeFileSync(one.file, JSON.stringify({ ...one.config(), database_path: again }));
      const page = JSON.parse(await one.ok('get', 'kettle', '--source', 'team', '--json'));
      expect([page.compiled_truth, page.notices]).toEqual([expect.stringContaining('quagswick'), [expect.objectContaining({ code: 'no_repository' })]]);
      expect((await one.gbrain('put', 'kettle', '--source', 'team', '--force', '--file', join(one.at, 'diary.md'))).code).not.toBe(0);
      await one.ok('sources', 'add', 'team', '--path', unplugged);
      expect(JSON.parse(await one.ok('get', 'kettle', '--source', 'team', '--json')).notices).toBeUndefined();
    } finally {
      await one.run([PROGRAM, 'stop', again]);
      writeFileSync(one.file, before);
      renameSync(unplugged, team);
    }
    await one.ok('engine', 'backup');
    expect((await one.says())[0]).toBe('ok');

    // Nobody waits for the folder of a source that is archived, as long as the backups have all of it. It's named, and that is all.
    const goes = async () => { await one.ok('sources', 'archive', 'team'); renameSync(team, unplugged); };
    const comes = async () => { renameSync(unplugged, team); await one.ok('sources', 'restore', 'team'); };
    const ends = async (code: number) => {
      const over = await one.gbrain('engine', 'backup');
      expect([over.code, over.err]).toEqual([code, expect.stringContaining('The commits of team aren\'t in the backup')]);
      expect(await one.says()).toEqual(code ? ['warn', expect.stringContaining('The commits of team aren\'t in the backup')] : ['ok', expect.any(String)]);
    };
    const others = join(one.at, 'others');
    await goes();
    try {
      await ends(0);
      await one.ok('config', 'set', 'backup.folder', others);
      await ends(1);
      await comes();
      await one.ok('engine', 'backup');
      await goes();
      await ends(0);
      // That disk loses them.
      rmSync(join(others, 'git'), { recursive: true });
      await ends(1);
      await one.ok('config', 'unset', 'backup.folder');
      await comes();
      // Committed since the last backup.
      await one.ok('engine', 'backup');
      writeFileSync(join(team, 'prices.csv'), 'kettle,3\n');
      for (const git of [['add', 'prices.csv'], ['commit', '-qm', 'Prices']]) await one.run(['git', '-C', team, '-c', 'user.name=Alice', '-c', 'user.email=alice@example.com', ...git]);
      await one.ok('sync', '--source', 'team');
      await goes();
      await ends(1);
    } finally {
      await one.gbrain('config', 'unset', 'backup.folder');
      if (existsSync(unplugged)) await comes();
    }
    await one.ok('engine', 'backup');
  }, 180_000);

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
