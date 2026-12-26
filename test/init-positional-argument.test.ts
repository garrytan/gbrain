import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

let home: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-init-args-')); });
afterEach(() => { rmSync(home, { recursive: true, force: true }); });

test('a bare database URL is refused before init creates a local brain', async () => {
  const url = 'postgresql:///fixture?application_name=private-marker';
  const result = await runCli(['init', url, '--no-embedding', '--db-only', '--json'], { home, cwd: home });
  expect({
    exit: result.exitCode,
    configCreated: existsSync(join(home, '.gbrain', 'config.json')),
    databaseCreated: existsSync(join(home, '.gbrain', 'brain.pglite')),
  }).toEqual({ exit: 2, configCreated: false, databaseCreated: false });
  expect(JSON.parse(result.stdout)).toMatchObject({ code: 'invalid_params', message: expect.stringContaining('--url') });
  expect(result.stdout + result.stderr).not.toContain('private-marker');
});

test('init still consumes the path following a named option', async () => {
  const database = join(home, 'fixture.pglite');
  const result = await runCli(['init', '--pglite', '--path', database, '--no-embedding', '--db-only', '--json'], { home, cwd: home });
  expect(result.exitCode).toBe(0);
  expect(existsSync(database)).toBe(true);
});
