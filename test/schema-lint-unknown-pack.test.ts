/**
 * #11990 — `schema lint --with-db` must report an uninstalled database-tier
 * schema_pack as a correctable configuration error (like `schema active`),
 * not an internal error.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';

const REPO_ROOT = join(import.meta.dir, '..');
let home: string;

function runSchema(...args: string[]) {
  return spawnSync('bun', ['run', 'src/cli.ts', 'schema', ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf-8',
    env: { ...process.env, GBRAIN_DATABASE_URL: '', DATABASE_URL: '', GBRAIN_SCHEMA_PACK: '', GBRAIN_HOME: home },
    timeout: 60_000,
  });
}

beforeAll(async () => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-lint-unknown-pack-'));
  const gbrainDir = join(home, '.gbrain');
  const dbPath = join(gbrainDir, 'brain.pglite');
  mkdirSync(gbrainDir, { recursive: true });
  const engine = new PGLiteEngine();
  try {
    await engine.connect({ engine: 'pglite', database_path: dbPath });
    await engine.initSchema();
    await engine.setConfig('schema_pack', 'orchard-absent');
  } finally {
    await engine.disconnect();
  }
  writeFileSync(join(gbrainDir, 'config.json'), JSON.stringify({ engine: 'pglite', database_path: dbPath }), 'utf-8');
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('#11990 schema lint with an uninstalled database pack', () => {
  test('lint reports the same configuration error as active', () => {
    const active = runSchema('active', '--json');
    const lint = runSchema('lint', '--with-db', '--json');
    const text = `${lint.stdout ?? ''}${lint.stderr ?? ''}`;
    expect(active.status).not.toBe(0);
    expect(lint.status).not.toBe(0);
    expect(text).toContain('invalid_params');
    expect(text).toContain('orchard-absent');
    expect(text).toContain('db-config');
    expect(text).toContain('gbrain schema list');
  }, 120_000);
});
