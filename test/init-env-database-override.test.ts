/**
 * `gbrain init` (and `gbrain config set database_url|database_path`) says so when a database URL in the environment
 * will override the brain it just saved.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with GBRAIN_DATABASE_URL (or a bare DATABASE_URL that is not a cwd .env value) exported,
 *    `gbrain init --pglite` still succeeds and prints a note naming the variable and the PGLite path: every later
 *    command run in that environment uses the variable's database (env > file), not the brain init created.
 *    `config set database_path` in that environment prints the same note. Without such a variable there is no note.
 * 2. Fails when: init saves config.json and reports "Brain ready at <path>" with nothing about the variable, so
 *    the user's next writes go to the other database while the new brain stays empty.
 * 3. Existing coverage: init-first-value.test.ts checks that an exported DATABASE_URL does not redirect init's own
 *    setup migrations; nothing checks what init tells the user about later commands.
 * 4. Seams: none. Real CLI subprocesses with a hermetic GBRAIN_HOME. The URL points at a closed loopback port;
 *    init --pglite never dials it.
 */
import { describe, expect, test as testRaw } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// PGLite cold start + initSchema in the subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const REPO_ROOT = join(import.meta.dir, '..');
const UNUSED_URL = 'postgresql://localhost:9/gbrain_env_override';

/** `gbrain <args>` in a fresh hermetic home; `brain` is where init --pglite puts the brain. */
async function gbrain(args: string[], extraEnv: Record<string, string>): Promise<{ stderr: string; exitCode: number; brain: string; home: string }> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-init-env-url-'));
  try {
    const proc = Bun.spawn(['bun', 'run', join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
      env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home, ...extraEnv },
      cwd: home, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe',
    });
    const [, stderr, exitCode] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { stderr, exitCode, brain: join(home, '.gbrain', 'brain.pglite'), home };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

const init = (extraEnv: Record<string, string>) => gbrain(['init', '--pglite', '--no-embedding'], extraEnv);

describe('init --pglite with a database URL in the environment', () => {
  test('GBRAIN_DATABASE_URL: init succeeds and names the variable and the brain it will not use', async () => {
    const r = await init({ GBRAIN_DATABASE_URL: UNUSED_URL });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stderr).toContain(`GBRAIN_DATABASE_URL is set in this environment and takes precedence over config.json`);
    expect(r.stderr).toContain(`not the PGLite brain at ${r.brain}`);
    expect(r.stderr).not.toContain(UNUSED_URL);
  });

  test('a bare DATABASE_URL is named the same way', async () => {
    const r = await init({ DATABASE_URL: UNUSED_URL });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stderr).toContain('DATABASE_URL is set in this environment');
  });

  test('control: no database URL in the environment, no note', async () => {
    const r = await init({});
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stderr).not.toContain('takes precedence over config.json');
  });
});

describe('config set database_path with a database URL in the environment', () => {
  test('the same note, from config', async () => {
    const path = join(tmpdir(), 'gbrain-env-override-work.pglite');
    const r = await gbrain(['config', 'set', 'database_path', path], { GBRAIN_DATABASE_URL: UNUSED_URL });
    expect(r.exitCode, r.stderr).toBe(0);
    expect(r.stderr).toContain('[config] Note: GBRAIN_DATABASE_URL is set in this environment and takes precedence over config.json');
    expect(r.stderr).toContain(`not the PGLite brain at ${path}`);
  });
});
