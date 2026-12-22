/**
 * #12279: gbrain schema show must catch UnknownPackError and exit via writeCliRefusal
 * with invalid_params and a gbrain schema list fix hint instead of internal_error.
 */
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runCli } from './helpers/cli-spawn.ts';

let home = '';

beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), 'gbrain-schema-show-12279-'));
  mkdirSync(join(home, '.gbrain'), { recursive: true });
  writeFileSync(
    join(home, '.gbrain', 'config.json'),
    JSON.stringify({ engine: 'pglite', database_path: join(home, '.gbrain', 'brain.pglite') }),
  );
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

test('schema show --json refuses unavailable configured pack with invalid_params and schema list fix', async () => {
  const res = await runCli(['schema', 'show', '--json'], {
    home,
    cwd: home,
    env: { GBRAIN_SCHEMA_PACK: 'absent-cedar' },
    timeoutMs: 60_000,
  });
  expect(res.exitCode).not.toBe(0);
  let doc: { code?: string; message?: string; fix?: { argv?: string[] } } | null = null;
  try { doc = JSON.parse(res.stdout); } catch { doc = null; }
  expect(doc?.code).toBe('invalid_params');
  expect(doc?.message).toContain('absent-cedar');
  expect(doc?.fix?.argv?.slice(0, 3)).toEqual(['gbrain', 'schema', 'list']);
}, 60_000);
