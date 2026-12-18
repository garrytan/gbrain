/**
 * `export KEY=value` lines in ~/.gbrain/.env load like `KEY=value`, as they do in Bun's own .env loader and in the
 * cwd-.env guard (env-trust.ts), which share this file's line grammar.
 *
 * Authoring gate (docs/TESTING.md#authoring-gate):
 * 1. Protects: a ~/.gbrain/.env written in shell style (`export VOYAGE_API_KEY=...`, so it can also be sourced)
 *    puts its keys in process.env and the merged config; quoting and inline comments behave as on plain lines.
 * 2. Fails when: the loader's assignment pattern drops the `export` form again. The key is silently missing:
 *    `gbrain doctor --only embedding_key_source` says "No embedding key is set here", init warns the key is
 *    not set, and embedding and chat calls fail for lack of it.
 * 3. Existing coverage: test/config-gbrain-env-file.test.ts covers plain lines, quotes, comments and CR endings,
 *    with no `export` line.
 * 4. Seams: none. The real loader against a temporary GBRAIN_HOME, env restored by withEnv; Bun's own loading of
 *    an `export` line is checked in a child process.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { describe, expect, test } from 'bun:test';
import { configDir, loadConfig, saveConfig } from '../src/core/config.ts';
import { readGbrainEnvFileValues } from '../src/core/gbrain-env-file.ts';
import { withEnv } from './helpers/with-env.ts';

async function withEnvFile<T>(body: string, env: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-env-export-'));
  try {
    return await withEnv({ GBRAIN_HOME: home, ...env }, async () => {
      saveConfig({ engine: 'pglite', database_path: join(home, 'brain.pglite') });
      mkdirSync(join(home, '.gbrain'), { recursive: true });
      writeFileSync(join(home, '.gbrain', '.env'), body, 'utf-8');
      return await fn();
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

describe('~/.gbrain/.env accepts `export KEY=value`', () => {
  test('an exported key reaches process.env and the merged config', async () => {
    await withEnvFile('export VOYAGE_API_KEY=example-voyage-key\nexport ANTHROPIC_API_KEY=example-anthropic-key\n',
      { VOYAGE_API_KEY: undefined, ANTHROPIC_API_KEY: undefined }, () => {
        const cfg = loadConfig();
        expect(process.env.VOYAGE_API_KEY).toBe('example-voyage-key');
        expect(cfg?.anthropic_api_key).toBe('example-anthropic-key');
      });
  });

  test('quotes and inline comments behave as on a plain line', async () => {
    await withEnvFile([
      'export GBRAIN_TEST_EXPORT_QUOTED="value # with a hash"',
      'export   GBRAIN_TEST_EXPORT_SPACED=spaced # trailing comment',
      "export GBRAIN_TEST_EXPORT_SINGLE='single'",
      '',
    ].join('\n'), {}, () => {
      expect(readGbrainEnvFileValues(configDir)).toMatchObject({
        GBRAIN_TEST_EXPORT_QUOTED: 'value # with a hash',
        GBRAIN_TEST_EXPORT_SPACED: 'spaced',
        GBRAIN_TEST_EXPORT_SINGLE: 'single',
      });
    });
  });

  test('a shell-exported variable still wins over an `export` line in the file', async () => {
    await withEnvFile('export OPENAI_API_KEY=example-key-from-file\n', { OPENAI_API_KEY: 'example-key-from-shell' }, () => {
      expect(loadConfig()?.openai_api_key).toBe('example-key-from-shell');
    });
  });

  test("Bun's own .env loader reads the same `export` line", () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-env-export-bun-'));
    try {
      writeFileSync(join(dir, '.env'), 'export GBRAIN_TEST_BUN_EXPORT=loaded-by-bun\n');
      const r = Bun.spawnSync(['bun', '-e', 'process.stdout.write(process.env.GBRAIN_TEST_BUN_EXPORT ?? "")'], { cwd: dir, env: { PATH: process.env.PATH } });
      expect(r.stdout.toString()).toBe('loaded-by-bun');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
