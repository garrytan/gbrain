/** #12139: a config.json that exists but cannot be read is never replaced by the next save, whichever command saves. */
import { afterAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveConfig, type GBrainConfig } from '../src/core/config.ts';
import { inspectRemoteInitState } from '../src/core/agent-install/init-state.ts';
import { setConsentPreapproval } from '../src/core/consent-preapproval.ts';
import { syncSkillResolverSetup } from '../src/core/setup/skill-resolver-setup.ts';
import { withEnv } from './helpers/with-env.ts';

const homes: string[] = [];
afterAll(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

const SETTINGS = { engine: 'pglite', database_path: '/brains/example', openai_api_key: 'sk-synthetic', mcp: { publish_skills: true } };
/** Each way a config that exists cannot be read. A root process reads mode 000, so that one needs an ordinary user. */
const BROKEN: Record<string, (path: string) => void> = {
  ...(process.getuid?.() === 0 ? {} : { 'no read permission': (path: string) => { writeFileSync(path, JSON.stringify(SETTINGS)); chmodSync(path, 0o000); } }),
  'invalid JSON': path => writeFileSync(path, `${JSON.stringify(SETTINGS)},,`),
  null: path => writeFileSync(path, 'null'),
  'a list': path => writeFileSync(path, '[]'),
  'a link to a missing file': path => symlinkSync(join(path, '..', 'unmounted', 'config.json'), path),
};

function home(write?: (path: string) => void): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gbrain-config-12139-'));
  homes.push(dir);
  mkdirSync(join(dir, '.gbrain'));
  const path = join(dir, '.gbrain', 'config.json');
  write?.(path);
  return { dir, path };
}
function state(path: string): string {
  const stat = lstatSync(path);
  if (stat.isSymbolicLink()) return `link ${readlinkSync(path)}`;
  const mode = stat.mode & 0o777;
  if (mode === 0) chmodSync(path, 0o600);
  try { return `${stat.ino} ${mode} ${readFileSync(path, 'utf8')}`; } finally { if (mode === 0) chmodSync(path, 0); }
}
function gbrain(dir: string, args: string[]) {
  const { DATABASE_URL: _d, GBRAIN_DATABASE_URL: _g, ...env } = process.env;
  const run = Bun.spawnSync([process.execPath, join(import.meta.dir, '../src/cli.ts'), ...args],
    { env: { ...env, GBRAIN_HOME: dir, HOME: dir, GBRAIN_SKIP_STARTUP_HOOKS: '1' }, stdin: 'ignore', stdout: 'pipe', stderr: 'pipe', timeout: 90_000 });
  return { exitCode: run.exitCode, output: run.stdout.toString() + run.stderr.toString() };
}

const COMMANDS: string[][] = [
  ['config', 'set', 'database_path', '/brains/other'],
  ['config', 'set', 'skills.resolver.enabled', 'true'],
  ['skillpack', 'registry', '--url', 'http://127.0.0.1:1/registry.json'],
  ['schema', 'use', 'gbrain-base'],
  ['schema', 'downgrade'],
  ['init', '--pglite', '--no-embedding', '--non-interactive', '--force'],
];

for (const [name, write] of Object.entries(BROKEN)) {
  describe(`config.json is ${name}`, () => {
    test('saveConfig throws config_unreadable, names the file and leaves it alone', async () => {
      const { dir, path } = home(write);
      const before = state(path);
      await withEnv({ GBRAIN_HOME: dir }, async () => {
        expect(() => saveConfig({ engine: 'pglite' } as GBrainConfig)).toThrow(expect.objectContaining({ reason: 'config_unreadable', message: expect.stringContaining(path) }));
      });
      expect(state(path)).toBe(before);
    });
    for (const args of COMMANDS) {
      test(`gbrain ${args.slice(0, 3).join(' ')} exits non-zero, names the file and leaves it alone`, () => {
        const { dir, path } = home(write);
        const before = state(path);
        const run = gbrain(dir, args);
        expect(run.exitCode).not.toBe(0);
        expect(run.output).toContain(path);
        expect(run.output).not.toMatch(/^Set |internal_error/m);
        expect(state(path)).toBe(before);
      }, 100_000);
    }
  });
}

describe('commands that merge into the saved config', () => {
  test('a read that fails is an error, never an empty config to save over the real one', async () => {
    const { dir, path } = home(p => writeFileSync(p, JSON.stringify(SETTINGS)));
    await withEnv({ GBRAIN_HOME: dir }, async () => {
      const real = fs.readFileSync;
      let failed = 0;
      const spy = spyOn(fs, 'readFileSync').mockImplementation(((file: string, ...rest: unknown[]) => {
        if (file === path && failed++ === 0) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
        return (real as (...args: unknown[]) => string)(file, ...rest);
      }) as typeof fs.readFileSync);
      try { expect(() => setConsentPreapproval('consent.preapprove.persistent_install', 'true', { remote: false })).toThrow('could not be read'); } finally { spy.mockRestore(); }
      expect(failed).toBe(1);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(SETTINGS);
      setConsentPreapproval('consent.preapprove.persistent_install', 'true', { remote: false });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject(SETTINGS);
    });
  });

  test('init --mcp-only never takes a failed read for a machine without a config', async () => {
    const { dir, path } = home(p => writeFileSync(p, JSON.stringify({ engine: 'pglite', chat_model: 'example', remote_mcp: { mcp_url: 'https://brain.example/mcp' } })));
    await withEnv({ GBRAIN_HOME: dir }, async () => {
      const refuse = (reason: string): never => { throw new Error(reason); };
      const real = fs.readFileSync;
      let reads = 0;
      const spy = spyOn(fs, 'readFileSync').mockImplementation(((file: string, ...rest: unknown[]) => {
        if (file === path && ++reads === 2) throw Object.assign(new Error('EIO: injected'), { code: 'EIO' });
        return (real as (...args: unknown[]) => string)(file, ...rest);
      }) as typeof fs.readFileSync);
      try { expect(() => inspectRemoteInitState(false, refuse)).toThrow('could not be read'); } finally { spy.mockRestore(); }
      expect(() => inspectRemoteInitState(false, refuse)).toThrow('thin_client_config_present');
    });
  });

  test('resolver setup indexes skills before it saves, so it stops at an empty config instead of saving over one written meanwhile', async () => {
    const { dir, path } = home(p => writeFileSync(p, ''));
    const run = await syncSkillResolverSetup({ harness: 'codex', gbrainBin: '/usr/local/bin/gbrain', home: join(dir, '.gbrain'), dryRun: false });
    expect(run.error?.code).toBe('skill_resolver_config_unreadable');
    expect(readFileSync(path, 'utf8')).toBe('');
  });

  test('a linked config is updated where it lives, and a failed write leaves no temporary file', async () => {
    const { dir, path } = home();
    const real = join(dir, 'dotfiles.json');
    writeFileSync(real, JSON.stringify(SETTINGS));
    symlinkSync(real, path);
    await withEnv({ GBRAIN_HOME: dir }, async () => {
      saveConfig({ ...SETTINGS, schema_pack: 'gbrain-base' } as unknown as GBrainConfig);
      expect(lstatSync(path).isSymbolicLink()).toBe(true);
      expect(JSON.parse(readFileSync(real, 'utf8'))).toEqual({ ...SETTINGS, schema_pack: 'gbrain-base' });
      const saved = readFileSync(real, 'utf8');
      const spy = spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('ENOSPC: injected'), { code: 'ENOSPC' }); });
      try { expect(() => saveConfig({ engine: 'pglite' } as GBrainConfig)).toThrow('ENOSPC'); } finally { spy.mockRestore(); }
      expect(readFileSync(real, 'utf8')).toBe(saved);
      expect(readdirSync(dir).filter(name => name.includes('.tmp'))).toEqual([]);
    });
  });
});

describe('a config with nothing to lose, or a readable one, is still written', () => {
  test('missing and empty files', async () => {
    for (const write of [undefined, (path: string) => writeFileSync(path, ''), (path: string) => writeFileSync(path, '\n')]) {
      const { dir, path } = home(write);
      const run = gbrain(dir, ['config', 'set', 'database_path', join(dir, 'brain.pglite')]);
      expect(run.exitCode, run.output).toBe(0);
      expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ engine: 'pglite', database_path: join(dir, 'brain.pglite') });
      await withEnv({ GBRAIN_HOME: dir }, async () => { saveConfig({ engine: 'pglite' } as GBrainConfig); });
      expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual({ engine: 'pglite' });
    }
  }, 100_000);

  test('the commands that had their own writer keep every other setting and the 0600 mode', () => {
    const { dir, path } = home(p => writeFileSync(p, JSON.stringify(SETTINGS), { mode: 0o600 }));
    gbrain(dir, ['skillpack', 'registry', '--url', 'http://127.0.0.1:1/registry.json']);
    expect(gbrain(dir, ['schema', 'use', 'gbrain-base']).exitCode).toBe(0);
    expect(JSON.parse(readFileSync(path, 'utf8'))).toMatchObject({ ...SETTINGS, schema_pack: 'gbrain-base', skillpack: { registry_url: 'http://127.0.0.1:1/registry.json' } });
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
    expect(existsSync(`${path}.tmp`)).toBe(false);
  }, 100_000);
});
