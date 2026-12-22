/**
 * The folder shadow mode of the retired first Rust engine left on this machine (src/commands/shadow-home.ts), and
 * `gbrain engine shadow stop [--delete]` on it.
 *
 * Authoring gate (docs/TESTING.md):
 * 1. Protects: the folder is found under the name older releases gave it; only `--delete` removes it, only that brain's, never
 *    through a symbolic link; `stop` marks it off so an older gbrain stops copying into it.
 * 2. Credible regressions: a changed name hash, so doctor and `stop` say nothing is left while a full copy of the brain is; a
 *    delete that follows a link or takes another brain's folder.
 * 3. Why not already covered: doctor-shadow-leftovers.test.ts covers the wording, test/e2e/shadow-leftovers.test.ts the database.
 * 4. Production seam: `EngineShadowDeps`.
 */
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngineShadow } from '../src/commands/engine-shadow.ts';
import { shadowBrainKey, shadowFolders, shadowMarkedOn } from '../src/commands/shadow-home.ts';
import type { EngineConfig } from '../src/core/types.ts';
import { withEnv } from './helpers/with-env.ts';

const BRAIN: EngineConfig = { engine: 'pglite', database_path: '/home/alice-example/.gbrain/brain.pglite' };
const KEY = shadowBrainKey(BRAIN)!;
let home: string;
let shadow: string;
beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'gbrain-shadow-home-')); shadow = join(home, '.gbrain', 'shadow'); });
afterEach(() => rmSync(home, { recursive: true, force: true }));

function folder(key: string, state: object | string = { enabled: true, kept: 1 }): string {
  const dir = join(shadow, key);
  mkdirSync(join(dir, 'store'), { recursive: true });
  writeFileSync(join(dir, 'store', 'records.redb'), 'copy');
  writeFileSync(join(dir, 'state.json'), typeof state === 'string' ? state : JSON.stringify(state));
  return dir;
}
async function shadowCommand(...args: string[]): Promise<{ exit: number; said: string }> {
  const lines: string[] = [], say = (l: string): void => { lines.push(l); };
  const exit = await withEnv({ GBRAIN_HOME: home }, () => runEngineShadow(args, { config: () => BRAIN, brainId: () => 'host', out: say, err: say, now: () => new Date('2026-12-22T00:00:00Z') }));
  return { exit, said: lines.join('\n') };
}

test('a brain keeps the folder name older releases gave it', () => {
  // Written with v0.60.881.0's src/shadow/state.ts.
  expect(shadowBrainKey({ engine: 'pglite', database_path: '/home/alice/.gbrain/brain.pglite' })).toBe('pglite-4f93e850a172');
  expect(shadowBrainKey({ engine: 'postgres', database_url: 'postgresql://alice:pw%40x@db.example.com/brain?sslmode=require' })).toBe('postgres-679f88285a30');
  expect(shadowBrainKey({ database_url: 'postgres://db.example.com:6543/a%20b' })).toBe('postgres-d1261f4fd7e6');
  expect([shadowBrainKey({ engine: 'rust', database_path: '/x' }), shadowBrainKey({ engine: 'pglite' }), shadowBrainKey({ database_url: 'not a url' })]).toEqual([null, null, null]);
});

test('folders and the on mark are read without changing anything, and a damaged state file is not "on"', async () => {
  await withEnv({ GBRAIN_HOME: home }, async () => {
    expect([shadowFolders(), shadowMarkedOn(BRAIN)]).toEqual([[], false]);
    folder(KEY); folder('postgres-0123456789ab'); mkdirSync(join(shadow, 'other'));
    expect([shadowFolders(), shadowMarkedOn(BRAIN)]).toEqual([[KEY, 'postgres-0123456789ab'].sort(), true]);
    folder(KEY, '{"enabled": tr');
    expect(shadowMarkedOn(BRAIN)).toBe(false);
  });
});

test('stop marks shadow mode off and keeps the folder; --delete removes only this brain\'s', async () => {
  const dir = folder(KEY), other = folder('pglite-0123456789ab');
  expect(await shadowCommand('stop')).toEqual({ exit: 0, said: `Shadow mode is off for brain ${KEY}.` });
  expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))).toMatchObject({ enabled: false, kept: 1, stopped_at: '2026-12-22T00:00:00.000Z' });
  expect(readFileSync(join(dir, 'store', 'records.redb'), 'utf8')).toBe('copy');
  expect(await shadowCommand('stop', '--delete')).toMatchObject({ exit: 0 });
  expect([existsSync(dir), existsSync(other)]).toEqual([false, true]);
  expect(await shadowCommand('stop', '--delete')).toEqual({ exit: 0, said: `Shadow mode was already off for brain ${KEY}.` });
});

test.skipIf(process.platform === 'win32')('--delete does not follow a symbolic link', async () => {
  const real = join(home, 'elsewhere');
  mkdirSync(real); mkdirSync(shadow, { recursive: true });
  writeFileSync(join(real, 'keep'), 'x');
  symlinkSync(real, join(shadow, KEY));
  const { exit, said } = await shadowCommand('stop', '--delete');
  expect([exit, existsSync(join(real, 'keep')), existsSync(join(shadow, KEY))]).toEqual([1, true, true]);
  expect(said).toContain('symbolic link');
});

test('every other shadow command refuses, and an unknown option is a usage error', async () => {
  const dir = folder(KEY);
  for (const sub of ['seed', 'start', 'status', 'drill']) expect(await shadowCommand(sub)).toMatchObject({ exit: 1, said: expect.stringContaining('rust_engine_retired') });
  expect(await shadowCommand('stop', '--force')).toMatchObject({ exit: 2 });
  expect(JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'))).toEqual({ enabled: true, kept: 1 });
});
