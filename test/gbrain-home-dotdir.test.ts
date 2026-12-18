/**
 * A GBRAIN_HOME that cannot point at a brain is named, instead of "No brain configured. Run: gbrain init".
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with GBRAIN_HOME set to the `.gbrain` folder of an existing brain, commands answer `config_error`
 *    (reason `gbrain_home`) naming the folder to use instead, with no `gbrain init` fix, and `gbrain init` refuses
 *    instead of building a second, empty brain at `<.gbrain>/.gbrain`. A relative GBRAIN_HOME is named the same way.
 *    Controls: an empty GBRAIN_HOME still answers `no_brain`, and a folder holding another program's config.json still
 *    takes `gbrain init`.
 * 2. Fails when: every command says `no_brain` with fix `gbrain init --pglite --no-embedding`, and init, run as told,
 *    creates the nested brain the next commands then use (master).
 * 3. Existing coverage: config tests pin configDir's refusal of a relative GBRAIN_HOME, not what commands say.
 * 4. Seams: none. Real CLI subprocesses with hermetic homes.
 */
import { afterAll, beforeAll, describe, expect, test as testRaw } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite init in a subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const CLI = join(import.meta.dir, '..', 'src', 'cli.ts');
let root: string;

async function gbrain(gbrainHome: string, args: string[]) {
  const env: Record<string, string | undefined> = { ...process.env, HOME: root, GBRAIN_HOME: gbrainHome, GBRAIN_NO_BANNER: '1' };
  for (const name of ['DATABASE_URL', 'GBRAIN_DATABASE_URL', 'GBRAIN_BRAIN_ID', 'GBRAIN_SOURCE']) delete env[name];
  const proc = Bun.spawn([process.execPath, CLI, ...args], { cwd: root, env, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, stderr, code };
}

const envelope = (r: { stdout: string; stderr: string }) => {
  try { return JSON.parse(r.stdout); } catch { throw new Error(`stdout is not JSON: ${r.stdout.slice(0, 200)} / ${r.stderr.slice(0, 200)}`); }
};

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'gbrain-home-dotdir-'));
  expect((await gbrain(root, ['init', '--pglite', '--no-embedding'])).code).toBe(0); // the brain lives in <root>/.gbrain
}, 180_000);

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('GBRAIN_HOME set to the .gbrain folder itself', () => {
  test('commands name the mistake, not "No brain configured"', async () => {
    const r = await gbrain(join(root, '.gbrain'), ['get', 'people/alice-example', '--json']);
    expect(r.code).not.toBe(0);
    const env = envelope(r);
    expect(env.code).toBe('config_error');
    expect(env.reason).toBe('gbrain_home');
    expect(env.message).toContain(`GBRAIN_HOME (${join(root, '.gbrain')}) holds config.json itself`);
    expect(env.suggestion).toContain(`Set GBRAIN_HOME=${root}`);
    expect(JSON.stringify(env.fix ?? {})).not.toContain('init');
  });

  test('init refuses instead of building a second brain inside the first', async () => {
    const r = await gbrain(join(root, '.gbrain'), ['init', '--pglite', '--no-embedding']);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('holds config.json itself');
    expect(existsSync(join(root, '.gbrain', '.gbrain', 'config.json'))).toBe(false);
    const json = await gbrain(join(root, '.gbrain'), ['init', '--pglite', '--no-embedding', '--json']);
    expect(json.code).toBe(1);
    expect(envelope(json).reason).toBe('gbrain_home');
  });

  test('a relative GBRAIN_HOME is named the same way', async () => {
    const env = envelope(await gbrain('relative/home', ['get', 'people/alice-example', '--json']));
    expect(env.code).toBe('config_error');
    expect(env.message).toContain('GBRAIN_HOME must be an absolute path');
  });

  test('controls: an empty GBRAIN_HOME is still no_brain; another program\'s config.json does not block init', async () => {
    const empty = join(root, 'empty-home');
    mkdirSync(empty);
    expect(envelope(await gbrain(empty, ['get', 'people/alice-example', '--json'])).code).toBe('no_brain');
    const app = join(root, 'app');
    mkdirSync(app);
    writeFileSync(join(app, 'config.json'), JSON.stringify({ name: 'app-example', port: 8080 }));
    const r = await gbrain(app, ['init', '--pglite', '--no-embedding']);
    expect(r.code, r.stderr).toBe(0);
    expect(existsSync(join(app, '.gbrain', 'config.json'))).toBe(true);
  });
});
