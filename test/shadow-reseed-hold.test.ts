/**
 * `gbrain engine shadow reseed` and the old store's handle while the reseed checks it (src/commands/engine-shadow.ts `holdStore`).
 *
 * Protects: the reseed opens the old store once to prove it holds the seed the plan was made for. Every handle it opens is
 * closed again, whatever the check does: a check that throws (a damaged digest, a store that cannot answer) leaves no writable
 * handle open in the process, so the store's lock is free for the next attempt, and the refusal is `store_unreadable`, not `store_held`.
 * Regression it catches: a failed seed-id check that returns without closing the handle, so a retry in the same process
 * finds the store locked by itself and reports `store_held`.
 * These tests use a fake store handle and a fake primary; the real store's lock is covered in test/e2e/shadow-reseed.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { readJournal, writeJournal } from '../src/shadow/reseed-state.ts';
import { SEED_RECORD_VERSION, writeSeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';
import { fingerprintRow } from './helpers/seed-fingerprint-row.ts';

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

/** A store handle whose seed-id read fails, and the count of handles opened and closed. */
function brokenStores(): { openStore: NonNullable<EngineShadowDeps['openStore']>; opened: () => number; closed: () => number } {
  let opened = 0;
  let closed = 0;
  return {
    openStore: async () => {
      opened++;
      return {
        relationEntries: async () => { throw Object.assign(new Error('damaged digest'), { code: 'internal_error' }); },
        close: async () => { closed++; },
      } as never;
    },
    opened: () => opened,
    closed: () => closed,
  };
}

async function inHome(fn: (run: (args: string[], extra: Partial<EngineShadowDeps>) => Promise<number>, err: string[], out: string[], dir: string) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-hold-'));
  homes.push(home);
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, async () => {
    const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
    const dir = shadowDirFor(shadowBrainKey(config)!);
    mkdirSync(join(dir, 'store'), { recursive: true });
    writeFileSync(join(dir, 'store', 'records.redb'), Buffer.alloc(1024 * 1024, 7));
    writeSeedRecord(dir, {
      version: SEED_RECORD_VERSION, seed_id: 'old-seed', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
      relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
    });
    writeShadowState(dir, {
      version: SHADOW_STATE_VERSION, enabled: false, started_at: '2026-11-01T00:06:00.000Z', stopped_at: '2026-11-02T00:00:00.000Z', sample_rate: 0.3, write_sample_rate: 0.02,
      queue_bound: 64, plan_hash: 'old', brain: 'b', primary_engine: 'pglite',
    });
    const out: string[] = [];
    const err: string[] = [];
    const run = (args: string[], extra: Partial<EngineShadowDeps>): Promise<number> => runEngineShadow(args, {
      config: () => config, loadAddon: async () => ({ ok: true as const, addon: {} as never }), out: l => out.push(l), err: l => err.push(l),
      now: () => new Date('2026-11-29T10:20:30.000Z'), statfs: () => ({ bavail: 10_000_000, bsize: 4096 }),
      openPrimary: async () => ({ capabilities: new Set(), disconnect: async () => undefined, executeRaw: async (sql: string) => fingerprintRow(sql) ?? [] }) as unknown as BrainEngine, // the seed's sizing finds no table: 0 bytes
      ...extra,
    });
    await fn(run, err, out, dir);
  });
}

/** A store handle that opens freely: the run's first steps (the plan, the move) never read the seed id. The seed's sizing lists no table on it. */
const freeStore: NonNullable<EngineShadowDeps['openStore']> = async () => ({ close: async () => undefined, seedPlan: async () => ({ relations: [], not_copied: [], gaps: [] }) }) as never;

class Crash extends Error {}

describe('gbrain engine shadow reseed closes the old store handle it opened to check the seed', () => {
  test('a seed-id check that throws closes the handle and refuses with store_unreadable, not store_held', async () => {
    await inHome(async (run, err, out, dir) => {
      expect(await run(['reseed', '--plan'], { openStore: freeStore }), err.join('\n')).toBe(0);
      const hash = /plan_hash: ([0-9a-f]{16})/.exec(out.join('\n'))![1]!;
      const reseedAfterStep = (step: string): void => { if (step === 'seed_json_moved') throw new Crash(step); };
      await expect(run(['reseed', '--yes', '--expect', hash], { openStore: freeStore, reseedAfterStep })).rejects.toBeInstanceOf(Crash);
      // A new seed.json and a new store stand at the shadow directory, as a seed that stopped after writing them leaves them.
      mkdirSync(join(dir, 'store'), { recursive: true });
      writeFileSync(join(dir, 'store', 'records.redb'), Buffer.alloc(1024, 1));
      writeSeedRecord(dir, { ...JSON.parse(readFileSync(join(dir, 'retired', readdirSync(join(dir, 'retired'))[0]!, 'seed.json'), 'utf8')), seed_id: 'new-seed' });
      // The run recorded that seed as its own before it stopped (the progress file names it), so the rerun checks the store for it.
      writeJournal(dir, { ...readJournal(dir)!, phase: 'seeded', new_seed_id: 'new-seed' });

      const stores = brokenStores();
      err.length = 0;
      expect(await run(['reseed', '--yes', '--expect', hash], { openStore: stores.openStore })).toBe(1);
      expect(err.join('\n')).toContain('store_unreadable');
      expect(err.join('\n')).not.toContain('store_held');
      expect(stores.opened()).toBeGreaterThan(0);
      expect(stores.closed()).toBe(stores.opened());
    });
  });
});
