/** `gbrain schema use`, `schema downgrade` and turning on the skill resolver change their own keys in config.json and nothing else. */
import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncSkillResolverSetup } from '../src/core/setup/skill-resolver-setup.ts';
import { withEnv } from './helpers/with-env.ts';

const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

const URL = 'postgresql://example:synthetic@127.0.0.1:1/other';
const ENV = { GBRAIN_DATABASE_URL: URL, OPENAI_API_KEY: 'sk-synthetic', ANTHROPIC_API_KEY: 'sk-synthetic', GBRAIN_CHAT_MODEL: 'openai:synthetic' };
const COMMANDS = [['schema', 'use', 'gbrain-base'], ['schema', 'downgrade', '--to', 'gbrain-base']];

function home(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-schema-pack-write-'));
  homes.push(dir);
  mkdirSync(join(dir, '.gbrain'));
  return { dir, path: join(dir, '.gbrain', 'config.json') };
}
function gbrain(dir: string, args: string[], env: Record<string, string> = {}, input = '') {
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args],
    { cwd: dir, env: { PATH: process.env.PATH, HOME: dir, GBRAIN_HOME: dir, GBRAIN_SKIP_STARTUP_HOOKS: '1', ...env }, stdin: Buffer.from(input), stdout: 'pipe', stderr: 'pipe', timeout: 90_000 });
  return { exitCode: run.exitCode, output: run.stdout.toString() + run.stderr.toString() };
}

for (const args of COMMANDS) {
  describe(`gbrain ${args.slice(0, 2).join(' ')}`, () => {
    for (const from of ['the environment', '~/.gbrain/.env']) {
      test(`saves nothing it took from ${from}`, () => {
        const { dir, path } = home();
        const saved = { engine: 'pglite', database_path: join(dir, 'brain.pglite'), chat_model: 'anthropic:mine', mcp: { publish_skills: true } };
        writeFileSync(path, JSON.stringify(saved));
        const inFile = from !== 'the environment';
        if (inFile) writeFileSync(join(dir, '.gbrain', '.env'), Object.entries(ENV).map(([k, v]) => `${k}=${v}\n`).join(''), { mode: 0o600 });
        expect(gbrain(dir, args, inFile ? {} : ENV).exitCode).toBe(0);
        expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ ...saved, schema_pack: 'gbrain-base' });
      }, 60_000);
    }

    test('without a config it saves the pack alone, and a page is then refused instead of kept in memory only', () => {
      const { dir, path } = home();
      expect(gbrain(dir, args, ENV).exitCode).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ schema_pack: 'gbrain-base' });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      const put = gbrain(dir, ['put', 'notes/example'], {}, '---\ntitle: Example\ntype: note\n---\nText\n');
      expect(put.exitCode).toBe(1);
      expect(put.output).not.toContain('"state": "committed"');
    }, 60_000);

    test('an empty config is still refused', () => {
      const { dir, path } = home();
      writeFileSync(path, '');
      expect(gbrain(dir, args).exitCode).not.toBe(0);
      expect(readFileSync(path, 'utf8')).toBe('');
    }, 60_000);
  });
}

test('init after schema use makes a brain that keeps the pack', () => {
  const { dir, path } = home();
  expect(gbrain(dir, COMMANDS[0]!).exitCode).toBe(0);
  expect(gbrain(dir, ['init', '--pglite', '--no-embedding']).exitCode).toBe(0);
  const saved = JSON.parse(readFileSync(path, 'utf8'));
  expect(saved).toMatchObject({ engine: 'pglite', schema_pack: 'gbrain-base' });
  expect(existsSync(saved.database_path)).toBe(true);
}, 120_000);

describe('turning on the skill resolver', () => {
  async function whileIndexing(change: (path: string) => void) {
    const { dir, path } = home();
    writeFileSync(path, JSON.stringify({ engine: 'pglite' }));
    const skill = join(dir, '.agents', 'skills', 'example');
    mkdirSync(skill, { recursive: true });
    writeFileSync(join(skill, 'SKILL.md'), '---\nname: example\ndescription: Export a ledger to a spreadsheet\n---\nSteps.\n');
    const result = await withEnv({ HOME: dir, GBRAIN_HOME: dir, CODEX_HOME: join(dir, '.codex') }, async () => {
      const running = syncSkillResolverSetup({ harness: 'codex', gbrainBin: '/usr/local/bin/gbrain', gbrainHome: dir, home: join(dir, '.gbrain'), dryRun: false });
      change(path);
      return running;
    });
    return { result, path, hooks: join(dir, '.codex', 'hooks.json') };
  }

  test('keeps a setting another command saves while the skills are indexed', async () => {
    const { result, path } = await whileIndexing(p => writeFileSync(p, JSON.stringify({ engine: 'pglite', chat_model: 'example' })));
    expect(result.error).toBeUndefined();
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ engine: 'pglite', chat_model: 'example', skills: { resolver: { enabled: true, harnesses: ['codex'] } } });
  });

  test('stops when the config becomes unreadable while the skills are indexed', async () => {
    const { result, path, hooks } = await whileIndexing(p => writeFileSync(p, '{"engine":'));
    expect(result.error?.code).toBe('skill_resolver_config_unreadable');
    expect(readFileSync(path, 'utf8')).toBe('{"engine":');
    expect(existsSync(hooks)).toBe(false);
  });
});
