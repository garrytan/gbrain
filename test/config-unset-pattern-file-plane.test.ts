/**
 * `gbrain config unset --pattern <prefix>` removes every key the single-key
 * `unset` would remove: the dual-plane `embedding_disabled` host mirror and
 * the file-plane keys (FILE_PLANE_DOTTED_KEYS, self_upgrade.*, consent
 * preapprovals), not only the DB rows. A mounted brain never touches the
 * host's file plane.
 */

import { test, expect, spyOn } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runConfig } from '../src/commands/config.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { withEnv } from './helpers/with-env.ts';

function memoryEngine(db: Map<string, string>): BrainEngine {
  return {
    getConfig: async (k: string) => db.get(k) ?? null,
    setConfig: async (k: string, v: string) => { db.set(k, v); },
    unsetConfig: async (k: string) => (db.delete(k) ? 1 : 0),
    listConfigKeys: async (prefix: string) => [...db.keys()].filter((k) => k.startsWith(prefix)),
  } as unknown as BrainEngine;
}

async function capture(fn: () => Promise<unknown>): Promise<string> {
  const lines: string[] = [];
  const log = spyOn(console, 'log').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const err = spyOn(console, 'error').mockImplementation((...a: unknown[]) => { lines.push(a.join(' ')); });
  const exit = spyOn(process, 'exit').mockImplementation(((code?: number) => { throw new Error(`exit ${code}`); }) as never);
  try { await fn(); } catch (e) { lines.push(String(e instanceof Error ? e.message : e)); } finally { log.mockRestore(); err.mockRestore(); exit.mockRestore(); }
  return lines.join('\n');
}

function home(seed: Record<string, unknown> = {}): { dir: string; cfgPath: string } {
  const dir = mkdtempSync(join(tmpdir(), 'gb-unset-pattern-'));
  mkdirSync(join(dir, '.gbrain'), { recursive: true });
  const cfgPath = join(dir, '.gbrain', 'config.json');
  writeFileSync(cfgPath, JSON.stringify({ engine: 'pglite', database_path: join(dir, 'brain.pglite'), ...seed }));
  return { dir, cfgPath };
}

const readCfg = (p: string) => JSON.parse(readFileSync(p, 'utf8')) as Record<string, any>;

test('unset --pattern clears the embedding_disabled file mirror, so embedding is really back on', async () => {
  const { dir, cfgPath } = home();
  const db = new Map<string, string>();
  const engine = memoryEngine(db);
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: undefined }, async () => {
    await capture(() => runConfig(engine, ['set', 'embedding_disabled', 'true']));
    expect(readCfg(cfgPath).embedding_disabled).toBe(true);
    expect(db.get('embedding_disabled')).toBe('true');

    const out = await capture(() => runConfig(engine, ['unset', '--pattern', 'embedding_dis']));
    expect(out).toContain('Unset 1 key(s) matching "embedding_dis":');
    expect(out).toContain('  - embedding_disabled');
    expect(db.has('embedding_disabled')).toBe(false);
    expect('embedding_disabled' in readCfg(cfgPath)).toBe(false);

    const get = await capture(() => runConfig(engine, ['get', 'embedding_disabled']));
    expect(get).toContain('Config key not found: embedding_disabled');
    expect(get).not.toContain('true');
  });
});

test('unset --pattern self_upgrade. removes the file-plane self_upgrade keys', async () => {
  const { dir, cfgPath } = home();
  const db = new Map<string, string>();
  const engine = memoryEngine(db);
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: undefined, GBRAIN_SELF_UPGRADE_MODE: undefined }, async () => {
    await capture(() => runConfig(engine, ['set', 'self_upgrade.mode', 'off']));
    expect(readCfg(cfgPath).self_upgrade?.mode).toBe('off');

    const out = await capture(() => runConfig(engine, ['unset', '--pattern', 'self_upgrade.']));
    expect(out).not.toContain('No keys match');
    expect(out).toContain('Unset 1 key(s) matching "self_upgrade.":');
    expect(out).toContain('  - self_upgrade.mode');
    expect(readCfg(cfgPath).self_upgrade?.mode).toBeUndefined();
  });
});

test('unset --pattern removes a FILE_PLANE_DOTTED_KEYS key held only in the file', async () => {
  const { dir, cfgPath } = home({ backup: { check_enabled: false } });
  const engine = memoryEngine(new Map());
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: undefined }, async () => {
    const out = await capture(() => runConfig(engine, ['unset', '--pattern', 'backup.']));
    expect(out).toContain('Unset 1 key(s) matching "backup.":');
    expect(out).toContain('  - backup.check_enabled');
    expect(readCfg(cfgPath).backup?.check_enabled).toBeUndefined();
  });
});

test('unset --pattern consent.preapprove. revokes the file-plane preapprovals', async () => {
  const { dir, cfgPath } = home({ consent: { preapprove: { persistent_install: true, paid: { max_usd_per_run: 2 } } } });
  const engine = memoryEngine(new Map());
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: undefined }, async () => {
    const out = await capture(() => runConfig(engine, ['unset', '--pattern', 'consent.preapprove.']));
    expect(out).toContain('Unset 2 key(s) matching "consent.preapprove.":');
    const pre = readCfg(cfgPath).consent?.preapprove ?? {};
    expect(pre.persistent_install).toBeUndefined();
    expect(pre.paid).toBeUndefined();
  });
});

test('the prefix does not reach other file-plane keys', async () => {
  const { dir, cfgPath } = home({ self_upgrade: { mode: 'off' }, backup: { check_enabled: false }, embedding_disabled: true });
  const engine = memoryEngine(new Map([['embedding_disabled', 'true']]));
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: undefined, GBRAIN_SELF_UPGRADE_MODE: undefined }, async () => {
    await capture(() => runConfig(engine, ['unset', '--pattern', 'self_upgrade.']));
    const cfg = readCfg(cfgPath);
    expect(cfg.self_upgrade?.mode).toBeUndefined();
    expect(cfg.backup?.check_enabled).toBe(false);
    expect(cfg.embedding_disabled).toBe(true);
  });
});

test('a mounted brain clears the DB rows but never the host file plane', async () => {
  const { dir, cfgPath } = home({ embedding_disabled: true, self_upgrade: { mode: 'off' } });
  const db = new Map<string, string>([['embedding_disabled', 'true']]);
  const engine = memoryEngine(db);
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: 'someteam' }, async () => {
    await capture(() => runConfig(engine, ['unset', '--pattern', 'embedding_dis']));
    await capture(() => runConfig(engine, ['unset', '--pattern', 'self_upgrade.']));
  });
  expect(db.has('embedding_disabled')).toBe(false);
  const cfg = readCfg(cfgPath);
  expect(cfg.embedding_disabled).toBe(true);
  expect(cfg.self_upgrade?.mode).toBe('off');
});

test('nothing in either plane keeps the "No keys match" answer', async () => {
  const { dir } = home();
  const engine = memoryEngine(new Map());
  await withEnv({ GBRAIN_HOME: dir, GBRAIN_BRAIN_ID: undefined }, async () => {
    const out = await capture(() => runConfig(engine, ['unset', '--pattern', 'self_upgrade.']));
    expect(out).toContain('No keys match prefix "self_upgrade.".');
  });
});
