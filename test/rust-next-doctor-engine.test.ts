/**
 * `gbrain doctor` on the opt-in rust-next engine, with the real program.
 *
 * 1. Protects: a person hears of a folder that is gone, a page that isn't read, a timer that fails and an engine that doesn't answer, and `--alert` pages only
 *    for what loses a save.
 * 2. Fails when: doctor calls such a brain healthy, or a healthy one broken because it has no database.
 * 3. Needs the built program: GBRAIN_TEST_RUST_NEXT_BIN is its absolute path. The Rust Next Engine workflow sets it.
 * 4. No production seam: the commands run as their own processes.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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
  }, 60_000);
  afterAll(async () => { await run([PROGRAM, 'stop', dir]); rmSync(home, { recursive: true, force: true }); });

  test('a healthy brain is healthy, and nothing says that it lacks a database', async () => {
    const all = await checks();
    expect(Object.fromEntries(Object.entries(all).map(([name, [status]]) => [name, status]))).toEqual({ connection: 'ok', rust_saves: 'ok', rust_files: 'ok', rust_embeddings: 'ok', rust_upkeep: 'ok' });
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
