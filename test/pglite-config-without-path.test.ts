/**
 * A PGLite config with no database_path, or an empty one, opens the default
 * brain (GBRAIN_HOME/.gbrain/brain.pglite), the path init, reinit-pglite,
 * migrate and doctor already assume. Before, the PGLite engine read the
 * missing path as "in memory": every command ran on a new throwaway
 * database, so a write exited 0 and was gone when the process ended.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: with config.json `{"engine":"pglite"}` (hand-edited) or
 *    `"database_path": ""` (`gbrain config set database_path ""`), a page
 *    `gbrain put` writes is there for the next `gbrain get`, and it lands in
 *    the default brain; loadConfig() names that path.
 * 2. Fails when: loadConfig() leaves the path unset or empty, so the CLI
 *    connects PGLite with no dataDir (`pglite-engine.ts`: "undefined =
 *    in-memory"); every command prints "Setting up brain schema" and the
 *    next one answers page_not_found.
 * 3. Existing coverage: none for a PGLite config without a path; config-env
 *    tests cover the env-over-file merge only.
 * 4. Seams: none. loadConfig() under withEnv, and real CLI subprocesses with
 *    a hermetic GBRAIN_HOME.
 */

import { describe, test as testRaw, expect } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { loadConfig } from '../src/core/config.ts';
import { withEnv } from './helpers/with-env.ts';

// PGLite cold start + initSchema in a subprocess takes 5-20 s on a loaded machine.
function test(name: string, fn: () => void | Promise<unknown>): void {
  testRaw(name, fn, 180_000);
}

const REPO_ROOT = join(import.meta.dir, '..');

async function runCli(args: string[], home: string, stdin?: string): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(['bun', 'run', join(REPO_ROOT, 'src', 'cli.ts'), ...args], {
    // Minimal env: an ambient DATABASE_URL would make the brain Postgres.
    env: { PATH: process.env.PATH, HOME: home, GBRAIN_HOME: home },
    cwd: home,
    stdin: stdin === undefined ? 'ignore' : new Blob([stdin]),
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

function withHome(config: Record<string, unknown>, fn: (home: string) => Promise<void>): () => Promise<void> {
  return async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), 'gbrain-pglite-nopath-')));
    try {
      mkdirSync(join(home, '.gbrain'));
      writeFileSync(join(home, '.gbrain', 'config.json'), JSON.stringify(config));
      await fn(home);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  };
}

const PAGE = '---\ntitle: Alice Example\ntype: person\n---\nAlice Example works on the synthetic project.\n';

describe('a PGLite config without a database_path opens the default brain', () => {
  for (const [label, config] of [
    ['no database_path', { engine: 'pglite' }],
    ['an empty database_path', { engine: 'pglite', database_path: '' }],
  ] as const) {
    test(`loadConfig() names GBRAIN_HOME/.gbrain/brain.pglite (${label})`, withHome(config, async (home) => {
      await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
        expect(loadConfig()).toMatchObject({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') });
      });
    }));

    test(`a page written by one command is read by the next (${label})`, withHome(config, async (home) => {
      const put = await runCli(['put', 'people/alice-example', '--content-origin', 'user_said'], home, PAGE);
      expect(put.exitCode, put.stderr).toBe(0);
      const get = await runCli(['get', 'people/alice-example'], home);
      expect(get.exitCode, get.stderr).toBe(0);
      expect(get.stdout).toContain('Alice Example works on the synthetic project.');
      expect(existsSync(join(home, '.gbrain', 'brain.pglite', 'PG_VERSION'))).toBe(true);
    }));
  }

  test('control: a configured path is kept, and an env DATABASE_URL still makes the brain Postgres', withHome({ engine: 'pglite', database_path: '/srv/brains/work.pglite' }, async (home) => {
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: undefined }, () => {
      expect(loadConfig()?.database_path).toBe('/srv/brains/work.pglite');
    });
    await withEnv({ GBRAIN_HOME: home, DATABASE_URL: undefined, GBRAIN_DATABASE_URL: 'postgresql://gbrain@127.0.0.1:9/example' }, () => {
      const cfg = loadConfig();
      expect(cfg?.engine).toBe('postgres');
      expect(cfg?.database_path).toBeUndefined();
    });
  }));
});
