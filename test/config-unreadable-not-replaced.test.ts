/**
 * `saveConfig` replaces config.json by rename, which needs no permission on the file itself, and its callers read the
 * file first and treat a failed read as "no config". A config that exists but cannot be read or parsed must therefore
 * not be replaced: the new file would hold only the caller's own keys. Synthetic settings only.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfigFileOnly, saveConfig, type GBrainConfig } from '../src/core/config.ts';
import { withEnv } from './helpers/with-env.ts';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

const SETTINGS = JSON.stringify({ engine: 'postgres', database_url: 'postgres://db.example.invalid/brain',
  storage: { backend: 'local', bucket: 'synthetic', localPath: '/srv/example' }, expansion_model: 'synthetic:model' }, null, 2) + '\n';

function fixture(contents: string | null) {
  const home = fs.mkdtempSync(join(tmpdir(), 'gbrain-config-unreadable-'));
  roots.push(home);
  fs.mkdirSync(join(home, '.gbrain'));
  const path = join(home, '.gbrain', 'config.json');
  if (contents !== null) fs.writeFileSync(path, contents);
  const run = <T>(work: () => T) => withEnv({ GBRAIN_HOME: home }, async () => work());
  /** What `gbrain config set database_path <dir>` does: read, default to empty, set, save. */
  const setDatabasePath = () => run(() => saveConfig({ ...(loadConfigFileOnly() ?? {}), engine: 'pglite', database_path: '/srv/other' } as GBrainConfig));
  return { home, path, run, setDatabasePath };
}

async function failingReads<T>(path: string, code: string, work: () => Promise<T>): Promise<T> {
  const real = fs.readFileSync;
  const spy = spyOn(fs, 'readFileSync').mockImplementation(((target: fs.PathOrFileDescriptor, options?: never) => {
    if (target === path) throw Object.assign(new Error(`${code}: injected, open '${path}'`), { code, syscall: 'open', path });
    return real(target, options);
  }) as typeof fs.readFileSync);
  try { return await work(); } finally { spy.mockRestore(); }
}

describe('saveConfig over a config it cannot read', () => {
  for (const code of ['EACCES', 'EMFILE', 'EIO']) {
    test(`${code}: refuses, names the cause, and leaves every byte as it was`, async () => {
      const f = fixture(SETTINGS);
      const error = await failingReads(f.path, code, () => f.setDatabasePath().then(() => null, (e: Error) => e));
      expect(error?.message).toContain(f.path);
      expect(error?.message).toContain(code);
      expect(fs.readFileSync(f.path, 'utf-8')).toBe(SETTINGS);
      expect(fs.readdirSync(join(f.home, '.gbrain'))).toEqual(['config.json']);
    });
  }

  test('a truncated file is not replaced either', async () => {
    const torn = SETTINGS.slice(0, 120);
    const f = fixture(torn);
    await expect(f.setDatabasePath()).rejects.toThrow(/not valid JSON/);
    expect(fs.readFileSync(f.path, 'utf-8')).toBe(torn);
  });

  test('a readable config is updated and keeps its other settings', async () => {
    const f = fixture(SETTINGS);
    await f.setDatabasePath();
    const saved = JSON.parse(fs.readFileSync(f.path, 'utf-8'));
    expect(saved.database_path).toBe('/srv/other');
    expect(saved.storage.bucket).toBe('synthetic');
  });

  test('a missing config is created', async () => {
    const f = fixture(null);
    await f.setDatabasePath();
    expect(JSON.parse(fs.readFileSync(f.path, 'utf-8')).database_path).toBe('/srv/other');
  });

  test('an empty config file is replaced: it holds nothing to lose', async () => {
    const f = fixture('');
    await f.setDatabasePath();
    expect(JSON.parse(fs.readFileSync(f.path, 'utf-8')).database_path).toBe('/srv/other');
  });
});
