/**
 * `gbrain engine shadow reseed` (src/commands/engine-shadow-reseed.ts): the one command that replaces the four manual
 * reseed steps (stop --delete, seed, start --plan, start --yes --expect).
 *
 * Protects: the command refuses before it changes anything when the brain's Rust store is authoritative, when free disk is
 * under twice the old store or under the seed's own disk floor, when the plan hash is wrong or missing, when there is no finished seed, when the store is a
 * partial one or another process holds it; `--plan` writes nothing and its hash binds the brain, the old seed id, the
 * recorded start settings and the steps; a stopped reseed is run again with the same command and the same hash.
 * Regression it catches: a reseed that deletes an authoritative Rust brain's store, that moves the old store without room
 * for the new one, or that runs on a plan the operator never read.
 * The full run on real Postgres with the real addon: test/e2e/shadow-reseed.test.ts. These tests use fake stores and a
 * fake primary, so they need neither a database nor the addon.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import { RESEED_WRITE_MARGIN_BYTES } from '../src/commands/engine-shadow-reseed.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { writeJournal } from '../src/shadow/reseed-state.ts';
import { BYTES_PER_ROW, gbString, requiredBytes } from '../src/shadow/seed-disk.ts';
import { SEED_RECORD_VERSION, writeSeedRecord, type SeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState, type ShadowState } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';
import { fingerprintRow, NATIVE_FINGERPRINT_ROW } from './helpers/seed-fingerprint-row.ts';

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

const MIB = 1024 * 1024;
const ADDON_OK = async () => ({ ok: true as const, addon: {} as never });
const fakeStore = async () => ({
  seedPlan: async () => ({ relations: [], not_copied: [], gaps: [] }) as never,
  importRelation: async () => ({ imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} }) as never,
  holdOwnerOnly: async () => false,
  close: async () => undefined,
});
/**
 * A PostgreSQL primary answers the schema query the reseed's first open runs; any other brain never gets it. The seed's sizing
 * (the reseed's disk floor) finds none of the tables it would copy, so the new seed's estimate is 0 bytes.
 */
const fakePrimary = (): BrainEngine => {
  const e = {
    capabilities: new Set(), disconnect: async () => undefined,
    executeRaw: async (sql: string) => fingerprintRow(sql) ?? (/pg_class/.test(sql) ? [] : [{ schema: 'public', search_path: '"$user", public' }]),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(e),
  };
  return e as unknown as BrainEngine;
};

function seedRecord(id: string): SeedRecord {
  return {
    version: SEED_RECORD_VERSION, seed_id: id, started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
    relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
  };
}

function shadowState(over: Partial<ShadowState> = {}): ShadowState {
  return {
    version: SHADOW_STATE_VERSION, enabled: false, started_at: '2026-11-01T00:06:00.000Z', stopped_at: '2026-11-02T00:00:00.000Z', sample_rate: 0.3, write_sample_rate: 0.02, queue_bound: 64,
    plan_hash: 'old', brain: 'b', primary_engine: 'pglite', ...over,
  };
}

/** Every file under `dir` with its bytes, for a before/after comparison. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const name of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, name.name);
      if (name.isDirectory()) { out[`${relative(dir, p)}/`] = ''; walk(p); } else out[relative(dir, p)] = readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}

/** The snapshot without `drills/`: a refusal under the shadow directory's lock leaves that empty directory the lock was taken in. */
const withoutLockDir = (dir: string): Record<string, string> => { const s = snapshot(dir); delete s['drills/']; return s; };

interface Case {
  home: string;
  dir: string;
  config: { engine: 'pglite' | 'rust' | 'postgres'; database_path?: string; database_url?: string };
  out: string[];
  err: string[];
  deps: EngineShadowDeps;
  run(args: string[], extra?: Partial<EngineShadowDeps>): Promise<number>;
}

/** A shadow directory with a finished seed (id `old-seed`), an old store of one MiB, and shadow mode off unless `on`. */
async function inCase(fn: (c: Case) => Promise<void>, o: { on?: boolean; seed?: boolean; store?: boolean; engine?: 'pglite' | 'rust'; databaseUrl?: string } = {}): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-'));
  homes.push(home);
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, async () => {
    const config: Case['config'] = o.databaseUrl
      ? { engine: 'postgres', database_url: o.databaseUrl }
      : { engine: o.engine ?? 'pglite', database_path: join(home, 'brain.pglite') };
    const dir = shadowDirFor(shadowBrainKey({ engine: o.databaseUrl ? 'postgres' : 'pglite', database_path: config.database_path, database_url: config.database_url })!);
    mkdirSync(dir, { recursive: true });
    if (o.store !== false) { mkdirSync(join(dir, 'store')); writeFileSync(join(dir, 'store', 'records.redb'), Buffer.alloc(MIB, 7)); }
    if (o.seed !== false) writeSeedRecord(dir, seedRecord('old-seed'));
    writeShadowState(dir, shadowState({ enabled: o.on ?? false }));
    mkdirSync(join(dir, 'ledger')); writeFileSync(join(dir, 'ledger', '2026-11-01.jsonl'), '{"k":1}\n');
    const out: string[] = [];
    const err: string[] = [];
    const deps: EngineShadowDeps = {
      config: () => config, loadAddon: ADDON_OK, openPrimary: async () => fakePrimary(), openStore: fakeStore as never,
      out: l => out.push(l), err: l => err.push(l), now: () => new Date('2026-11-29T10:20:30.000Z'),
      statfs: () => ({ bavail: 10_000_000, bsize: 4096 }),
    };
    const c: Case = { home, dir, config, out, err, deps, run: (args, extra = {}) => runEngineShadow(args, { ...deps, ...extra }) };
    await fn(c);
  });
}

const planHashOf = (c: Case): string => /plan_hash: ([0-9a-f]{16})/.exec(c.out.join('\n'))![1]!;

describe('gbrain engine shadow reseed: refusals change nothing', () => {
  test('a brain whose Rust store is authoritative (configured engine is rust) is refused, names the rule and the next step', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      for (const args of [['reseed', '--plan'], ['reseed', '--yes', '--expect', 'abcdef0123456789']]) {
        c.out.length = 0; c.err.length = 0;
        const code = await c.run(args);
        const text = c.err.join('\n');
        expect(code, text).toBe(3);
        expect(text).toContain('shadow_reseed_refused');
        expect(text).toContain('authoritative_store');
        expect(text).toContain('never deletes or replaces an authoritative Rust brain');
        expect(text).toMatch(/confirm an authoritative primary first/i);
        expect(c.out.join('\n')).not.toContain('plan_hash');
        expect(snapshot(c.dir)).toEqual(before);
      }
    }, { engine: 'rust' });
  });

  test('--json prints the one error envelope with the stable code and reason, and no raw absolute path', async () => {
    await inCase(async c => {
      const code = await c.run(['reseed', '--plan', '--json']);
      expect(code).toBe(3);
      const env = JSON.parse(c.out.join('\n')) as { code: string; reason: string; message: string; fix?: { next: string } };
      expect(env.code).toBe('shadow_reseed_refused');
      expect(env.reason).toBe('authoritative_store');
      expect(env.fix?.next).toBe('ask_user');
      expect(`${c.out.join('\n')}${c.err.join('\n')}`).not.toContain(c.home);
    }, { engine: 'rust' });
  });

  test('a primary whose fingerprint semantics no store reads is refused before shadow mode stops or the old store moves', async () => {
    await inCase(async c => {
      // A Turkish-locale primary: its locale name and its "I" fingerprint both differ from what this build reads.
      const turkish = { ...NATIVE_FINGERPRINT_ROW, datctype: 'tr_TR.UTF-8', current_i: '0'.repeat(64) };
      const base = fakePrimary() as unknown as { executeRaw: (sql: string) => Promise<unknown[]> };
      const e = { ...base, executeRaw: async (sql: string) => fingerprintRow(sql, turkish) ?? base.executeRaw(sql), transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(e) };
      const openPrimary = async () => e as unknown as BrainEngine;
      const before = snapshot(c.dir);
      for (const args of [['reseed', '--plan'], ['reseed', '--yes', '--expect', '0000000000000000']]) {
        c.out.length = 0; c.err.length = 0;
        const code = await c.run(args, { openPrimary });
        const text = c.err.join('\n');
        expect(code, text).not.toBe(0);
        expect(text).toContain('fingerprint_context');
        expect(text).toContain('Shadow mode and the old store were not changed');
        expect(c.out.join('\n')).not.toContain('plan_hash');
        expect(existsSync(join(c.dir, 'retired'))).toBe(false);
        expect(snapshot(c.dir)).toEqual(before);
      }
    }, { on: true });
  });

  test('free disk under twice the old store refuses before anything moves, naming the free and required bytes', async () => {
    await inCase(async c => {
      const allocated = statSync(join(c.dir, 'store', 'records.redb')).blocks * 512;
      const required = 2 * allocated;
      const freeBytes = required - 4096;
      const before = snapshot(c.dir);
      const short = { statfs: () => ({ bavail: freeBytes / 4096, bsize: 4096 }) };
      const plan = await c.run(['reseed', '--plan'], short);
      const planText = c.err.join('\n');
      expect(plan, planText).toBe(1);
      expect(planText).toContain('disk_space');
      expect(planText).toContain(`${freeBytes} bytes`);
      expect(planText).toContain(`${required} bytes`);
      c.err.length = 0;
      expect(await c.run(['reseed', '--yes', '--expect', '0000000000000000'], short)).toBe(1);
      expect(c.err.join('\n')).toContain('disk_space');
      expect(existsSync(join(c.dir, 'retired'))).toBe(false);
      expect(snapshot(c.dir)).toEqual(before);
      expect(`${planText}${c.err.join('\n')}`).not.toContain(c.home);
    });
  });

  test('free disk over twice the old store but under the seed\'s own floor refuses --plan and --yes before shadow mode stops or anything moves', async () => {
    await inCase(async c => {
      // The fake store plans no relation, so the seed's estimate is 0 bytes and its floor is ceil(0 x 1.25) + 1 GiB, plus the
      // 16 MiB the reseed keeps for its own writes before the seed checks.
      const seedFloor = requiredBytes(0) + RESEED_WRITE_MARGIN_BYTES;
      const twiceOld = 2 * statSync(join(c.dir, 'store', 'records.redb')).blocks * 512;
      expect(twiceOld).toBeLessThan(512 * MIB);
      expect(await c.run(['reseed', '--plan'])).toBe(0);
      const hash = planHashOf(c);
      const before = snapshot(c.dir);
      for (const free of [512 * MIB, seedFloor - 4096]) {
        const short = { statfs: () => ({ bavail: free / 4096, bsize: 4096 }) };
        c.out.length = 0; c.err.length = 0;
        const plan = await c.run(['reseed', '--plan'], short);
        const planText = c.err.join('\n');
        expect(plan, planText).toBe(1);
        expect(planText).toContain('disk_space');
        expect(planText).toContain(`${free} bytes free`);
        expect(planText).toContain(`${seedFloor} bytes`);
        expect(c.out.join('\n')).not.toContain('plan_hash');
        c.out.length = 0; c.err.length = 0;
        expect(await c.run(['reseed', '--yes', '--expect', hash], short)).toBe(1);
        expect(c.err.join('\n')).toContain('disk_space');
        // Shadow mode stays on and the old store stays where it was: the seed never starts on a disk it would refuse.
        expect(existsSync(join(c.dir, 'retired'))).toBe(false);
        expect(snapshot(c.dir)).toEqual(before);
      }
      // Exactly the seed's floor is enough, and --plan --json names it.
      c.out.length = 0; c.err.length = 0;
      expect(await c.run(['reseed', '--plan', '--json'], { statfs: () => ({ bavail: seedFloor / 4096, bsize: 4096 }) }), c.err.join('\n')).toBe(0);
      const doc = JSON.parse(c.out.join('\n')) as { required_bytes: number; seed_required_bytes: number; plan_hash: string };
      expect(doc.required_bytes).toBe(seedFloor);
      expect(doc.seed_required_bytes).toBe(seedFloor);
      expect((doc as unknown as { reseed_margin_bytes: number }).reseed_margin_bytes).toBe(16 * MIB);
      expect(doc.plan_hash).toBe(hash);
    }, { on: true });
  });

  test('--yes at exactly the seed\'s floor refuses before anything moves: the floor keeps 16 MiB for the reseed\'s own writes', async () => {
    await inCase(async c => {
      const seedFloor = requiredBytes(0);
      // One free-space model for the reseed's checks and the seed's check: free space is exactly `base` at each reseed check
      // (the last one runs under the lock, just before the journal), and every byte the run allocates under the shadow
      // directory after that check (the journal, retired/ and its date-time directory) comes off what the seed reads.
      const used = (p: string): number => {
        const st = lstatSync(p);
        return st.blocks * 512 + (st.isDirectory() ? readdirSync(p).reduce((n, x) => n + used(join(p, x)), 0) : 0);
      };
      const model = (base: number) => {
        let start = 0;
        const after = (): number => Math.floor(Math.max(0, base - (used(c.dir) - start)) / 4096) * 4096;
        return {
          statfs: () => { start = used(c.dir); return { bavail: base / 4096, bsize: 4096 }; },
          seed: { freeBytes: () => ({ ok: true as const, bytes: after(), usedAncestor: false }) },
        };
      };
      expect(await c.run(['reseed', '--plan'])).toBe(0);
      const hash = planHashOf(c);
      const before = snapshot(c.dir);
      c.out.length = 0; c.err.length = 0;
      const code = await c.run(['reseed', '--yes', '--expect', hash], model(seedFloor));
      const text = c.err.join('\n');
      // Before the margin, the reseed passed here, wrote its journal, moved the store, and then the seed refused.
      expect(text).not.toContain('seed_disk_short');
      expect(code, text).toBe(1);
      expect(text).toContain('disk_space');
      expect(text).toContain('16 MiB for the reseed\'s own writes');
      expect(existsSync(join(c.dir, 'retired'))).toBe(false);
      expect(snapshot(c.dir)).toEqual(before);
      // With the margin free, neither check refuses for disk.
      c.out.length = 0; c.err.length = 0;
      await c.run(['reseed', '--yes', '--expect', hash], model(seedFloor + 16 * MIB)).catch(() => undefined);
      expect(c.err.join('\n')).not.toMatch(/disk_space|seed_disk_short/);
    }, { on: true });
  });

  test('--yes seeds with the estimate it accepted before the move: a row count that grows after the move is no seed_disk_short', async () => {
    await inCase(async c => {
      // The brain has one table to copy. Its row count is 1,000 when the reseed sizes the new seed and 100,000 once the old
      // store has moved (ANALYZE or live writes in between): the second estimate's floor is far past the 16 MiB margin.
      const moved = (): boolean => existsSync(join(c.dir, 'retired'));
      const rows = (): number => (moved() ? 100_000 : 1_000);
      const growing = (): BrainEngine => {
        const e = {
          capabilities: new Set(), disconnect: async () => undefined,
          executeRaw: async (sql: string) => {
            const fp = fingerprintRow(sql);
            if (fp) return fp;
            if (/pg_class/.test(sql)) return [{ relname: 'pages', n: -1 }];
            if (/count\(\*\)/.test(sql)) return [{ n: rows() }];
            return [{ schema: 'public', search_path: '"$user", public' }];
          },
          transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(e),
        };
        return e as unknown as BrainEngine;
      };
      const store = async () => ({ ...(await fakeStore()), seedPlan: async () => ({ relations: [{ relation: 'pages' }], not_copied: [], gaps: [] }) as never });
      const accepted = requiredBytes(1_000 * BYTES_PER_ROW.pages!);
      expect(requiredBytes(100_000 * BYTES_PER_ROW.pages!)).toBeGreaterThan(accepted + RESEED_WRITE_MARGIN_BYTES);
      // Free space is the accepted floor plus the margin at each reseed check, less what the run allocates after the last one.
      const used = (p: string): number => {
        const st = lstatSync(p);
        return st.blocks * 512 + (st.isDirectory() ? readdirSync(p).reduce((n, x) => n + used(join(p, x)), 0) : 0);
      };
      const base = accepted + RESEED_WRITE_MARGIN_BYTES;
      let start = 0;
      const extra: Partial<EngineShadowDeps> = {
        openPrimary: async () => growing(), openStore: store as never,
        statfs: () => { start = used(c.dir); return { bavail: base / 4096, bsize: 4096 }; },
        seed: { freeBytes: () => ({ ok: true as const, bytes: Math.floor(Math.max(0, base - (used(c.dir) - start)) / 4096) * 4096, usedAncestor: false }) },
      };
      expect(await c.run(['reseed', '--plan'], extra), c.err.join('\n')).toBe(0);
      const hash = planHashOf(c);
      c.out.length = 0; c.err.length = 0;
      await c.run(['reseed', '--yes', '--expect', hash], extra).catch(() => undefined);
      const text = c.err.join('\n');
      // Before the fix, the seed read the count again after the move and refused for disk with shadow mode off.
      expect(moved(), text).toBe(true);
      expect(text).not.toMatch(/seed_disk_short|disk_space/);
      // The seed's admission line names the accepted estimate (1,000 rows), not the grown count read after the move.
      expect(text).toContain(`Estimated store size: ${gbString(1_000 * BYTES_PER_ROW.pages!)}`);
      expect(text).not.toContain(gbString(100_000 * BYTES_PER_ROW.pages!));
    }, { on: true });
  });

  test('a wrong or missing --expect refuses with exit 3 and changes nothing, shadow mode on included', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      for (const args of [['reseed', '--yes', '--expect', 'ffffffffffffffff'], ['reseed', '--yes']]) {
        c.err.length = 0;
        expect(await c.run(args)).toBe(3);
        expect(c.err.join('\n')).toContain('plan_changed');
        expect(c.err.join('\n')).toContain('gbrain engine shadow reseed --plan');
        expect(snapshot(c.dir)).toEqual(before);
      }
    }, { on: true });
  });

  test('no finished seed (seed.json missing) refuses with no_seed', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      expect(await c.run(['reseed', '--plan'])).toBe(1);
      expect(c.err.join('\n')).toContain('no_seed');
      expect(c.err.join('\n')).toContain('gbrain engine shadow seed');
      expect(snapshot(c.dir)).toEqual(before);
    }, { seed: false, store: false });
  });

  test('a partial store (a store with no seed.json) refuses and points at seed --restart', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      expect(await c.run(['reseed', '--plan'])).toBe(1);
      const text = c.err.join('\n');
      expect(text).toContain('partial_store');
      expect(text).toContain('gbrain engine shadow seed --restart');
      expect(snapshot(c.dir)).toEqual(before);
    }, { seed: false });
  });

  test('a seed.json that cannot be read is refused with its own reason, and neither it nor seed --restart sends the user to the other', async () => {
    await inCase(async c => {
      writeFileSync(join(c.dir, 'seed.json'), '{ not json');
      const before = snapshot(c.dir);
      expect(await c.run(['reseed', '--plan', '--json'])).toBe(1);
      const text = c.err.join('\n');
      const env = JSON.parse(c.out.join('\n')) as { reason: string; suggestion: string; fix?: { argv?: string[]; user_message?: string } };
      expect(env.reason).toBe('seed_record_unreadable');
      expect(text).toContain('seed_record_unreadable');
      expect(text).not.toContain('partial_store');
      expect(`${text}${JSON.stringify(env)}`).not.toContain('--restart');
      expect(env.suggestion).toContain('backup');
      expect(env.suggestion).toContain('gbrain engine shadow seed');
      expect(snapshot(c.dir)).toEqual(before);
      // seed --restart refuses this layout too, and its text points at the same manual step, not back at the reseed.
      c.err.length = 0;
      expect(await c.run(['seed', '--restart'])).toBe(1);
      const restart = c.err.join('\n');
      expect(restart).toContain('seed.json');
      expect(restart).toContain('backup');
      expect(restart).not.toContain('reseed --plan');
      expect(snapshot(c.dir)).toEqual(before);
    });
  });

  test('a seed.json that is a link to nowhere is refused by the reseed as unreadable, never as a partial store', async () => {
    await inCase(async c => {
      rmSync(join(c.dir, 'seed.json'));
      symlinkSync(join(c.home, 'nowhere.json'), join(c.dir, 'seed.json'));
      expect(await c.run(['reseed', '--plan', '--json'])).toBe(1);
      const env = JSON.parse(c.out.join('\n')) as { reason: string };
      expect(env.reason).toBe('seed_record_unreadable');
      expect(c.err.join('\n')).not.toContain('partial_store');
    });
  });

  test('seed --restart keeps the finished store when seed.json is a link to nowhere', async () => {
    await inCase(async c => {
      rmSync(join(c.dir, 'seed.json'));
      symlinkSync(join(c.home, 'nowhere.json'), join(c.dir, 'seed.json'));
      const storeFile = join(c.dir, 'store', 'records.redb');
      expect(await c.run(['seed', '--restart'])).toBe(1);
      expect(c.err.join('\n')).toContain('cannot be read');
      expect(existsSync(storeFile)).toBe(true);
      expect(statSync(storeFile).size).toBe(MIB);
    });
  });

  test('a store another process holds refuses with store_held when shadow mode is off, before anything moves', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      // Only the old store is held: the seed's sizing opens a scratch store of its own (removed again) to list the tables it copies.
      const locked = { openStore: async (_addon: object, path: string) => { if (path === join(c.dir, 'store')) throw Object.assign(new Error('held'), { code: 'rust_store_locked' }); return fakeStore() as never; } };
      const plan = await c.run(['reseed', '--plan'], locked);
      expect(plan, c.err.join('\n')).toBe(0); // the plan opens no old store: it writes nothing
      const hash = planHashOf(c);
      c.err.length = 0;
      expect(await c.run(['reseed', '--yes', '--expect', hash], locked)).toBe(1);
      expect(c.err.join('\n')).toContain('store_held');
      expect(existsSync(join(c.dir, 'retired'))).toBe(false);
      expect(withoutLockDir(c.dir)).toEqual(before);
    });
  });

  test('a store this build cannot open (a newer format another gbrain may hold) refuses with store_unreadable, before anything moves', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      const newer = { openStore: async (_addon: object, path: string) => { if (path === join(c.dir, 'store')) throw Object.assign(new Error('format 9 is not read by this build'), { code: 'format_unknown' }); return fakeStore() as never; } };
      expect(await c.run(['reseed', '--plan'], newer)).toBe(0);
      const hash = planHashOf(c);
      c.err.length = 0;
      expect(await c.run(['reseed', '--yes', '--expect', hash], newer)).toBe(1);
      expect(c.err.join('\n')).toContain('store_unreadable');
      expect(existsSync(join(c.dir, 'retired'))).toBe(false);
      expect(withoutLockDir(c.dir)).toEqual(before);
    });
  });

  test('a brain that cannot be opened refuses with brain_unopenable before the old store moves', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      const plan = await c.run(['reseed', '--plan']);
      expect(plan).toBe(0);
      const hash = planHashOf(c);
      c.err.length = 0;
      const busy = { openPrimary: async () => { throw Object.assign(new Error('busy'), { code: 'pglite_busy' }); } };
      expect(await c.run(['reseed', '--yes', '--expect', hash], busy)).toBe(1);
      expect(c.err.join('\n')).toContain('brain_unopenable');
      expect(snapshot(c.dir)).toEqual(before);
    });
  });
});

describe('gbrain engine shadow reseed opens only the brain it planned for (second-model review)', () => {
  test('a config that names another brain once the run has begun is never opened, read or unhooked by the reseed', async () => {
    await inCase(async c => {
      const other = join(c.home, 'other.pglite');
      const opened: string[] = [];
      const openPrimary = async () => { opened.push(c.deps.config!()!.database_path!); return fakePrimary(); };
      expect(await c.run(['reseed', '--plan'], { openPrimary })).toBe(0);
      const hash = planHashOf(c);
      c.out.length = 0; c.err.length = 0;
      const reseedAfterStep = (step: string) => { if (step === 'journal') c.config.database_path = other; };
      const code = await c.run(['reseed', '--yes', '--expect', hash], { openPrimary, reseedAfterStep }).catch((e: unknown) => e);
      expect(code).not.toBe(0);
      expect(opened).not.toContain(other);
      expect(c.err.join('\n')).toContain('brain_changed');
    }, { on: true });
  });
});

describe('gbrain engine shadow reseed pins the exact connection it first opened', () => {
  test('a connection URL that differs only in its search_path after the run began is never opened: brain_changed', async () => {
    await inCase(async c => {
      const first = 'postgres://user@db.internal:5432/brain';
      const other = `${first}?options=-csearch_path%3Dother`;
      const opened: Array<string | undefined> = [];
      const openPrimary = async () => { opened.push(c.deps.config!()!.database_url); return fakePrimary(); };
      expect(await c.run(['reseed', '--plan'], { openPrimary })).toBe(0);
      const hash = planHashOf(c);
      c.out.length = 0; c.err.length = 0;
      opened.length = 0;
      // Both URLs name the same shadow directory (the key ignores the query), so only the exact check can tell them apart.
      expect(shadowBrainKey({ engine: 'postgres', database_url: other })).toBe(shadowBrainKey({ engine: 'postgres', database_url: first }));
      const reseedAfterStep = (step: string) => { if (step === 'journal') c.config.database_url = other; };
      const code = await c.run(['reseed', '--yes', '--expect', hash], { openPrimary, reseedAfterStep }).catch((e: unknown) => e);
      expect(code).not.toBe(0);
      expect(opened.length).toBeGreaterThan(0);
      expect(opened).not.toContain(other);
      expect(c.err.join('\n')).toContain('brain_changed');
      expect(`${c.out.join('\n')}${c.err.join('\n')}`).not.toContain('db.internal');
    }, { on: true, databaseUrl: 'postgres://user@db.internal:5432/brain' });
  });
});

describe('gbrain engine shadow reseed --plan', () => {
  test('prints the steps and a plan_hash, writes nothing, and the hash is the same every time', async () => {
    await inCase(async c => {
      const before = snapshot(c.dir);
      expect(await c.run(['reseed', '--plan']), c.err.join('\n')).toBe(0);
      const text = c.out.join('\n');
      expect(text).toContain('old-seed');
      expect(text).toMatch(/retired\/<date-time>/);
      expect(text).toContain('gbrain engine shadow seed');
      expect(text).toContain('sample rate 0.3');
      expect(text).toContain('queue bound 64');
      expect(text).toMatch(/gbrain engine shadow reseed --yes --expect [0-9a-f]{16}/);
      const first = planHashOf(c);
      c.out.length = 0;
      await c.run(['reseed', '--plan']);
      expect(planHashOf(c)).toBe(first);
      expect(snapshot(c.dir)).toEqual(before);
      expect(text).not.toContain(c.home);
      expect(text).toContain('$GBRAIN_HOME/');
    }, { on: true });
  });

  test('--json prints one document with the plan, its steps and the hash; the hash binds the old seed and the recorded settings', async () => {
    await inCase(async c => {
      expect(await c.run(['reseed', '--plan', '--json'])).toBe(0);
      const doc = JSON.parse(c.out.join('\n')) as { plan_hash: string; plan: { old_seed_id: string; shadow_was_on: boolean; settings: { sample_rate: number; queue_bound: number } | null; steps: string[] } };
      expect(doc.plan.old_seed_id).toBe('old-seed');
      expect(doc.plan.shadow_was_on).toBe(true);
      expect(doc.plan.settings?.sample_rate).toBe(0.3);
      expect(doc.plan.steps.length).toBe(4);
      const same = doc.plan_hash;
      // A different recorded setting is a different plan.
      writeShadowState(c.dir, shadowState({ enabled: true, sample_rate: 0.5 }));
      c.out.length = 0;
      await c.run(['reseed', '--plan', '--json']);
      expect((JSON.parse(c.out.join('\n')) as { plan_hash: string }).plan_hash).not.toBe(same);
      // A different old seed is a different plan.
      writeShadowState(c.dir, shadowState({ enabled: true }));
      writeSeedRecord(c.dir, seedRecord('another-seed'));
      c.out.length = 0;
      await c.run(['reseed', '--plan', '--json']);
      expect((JSON.parse(c.out.join('\n')) as { plan_hash: string }).plan_hash).not.toBe(same);
    }, { on: true });
  });

  test('with shadow mode off the plan has two steps (no stop, no start) and says the shadow stays off', async () => {
    await inCase(async c => {
      expect(await c.run(['reseed', '--plan', '--json'])).toBe(0);
      const doc = JSON.parse(c.out.join('\n')) as { plan: { shadow_was_on: boolean; steps: string[] } };
      expect(doc.plan.shadow_was_on).toBe(false);
      expect(doc.plan.steps.length).toBe(2);
    });
  });
});

describe('the reseed message and steps point at the one command', () => {
  test('seed --reseed names gbrain engine shadow reseed --plan, not the four manual steps', async () => {
    await inCase(async c => {
      expect(await c.run(['seed', '--reseed'])).toBe(3); // the preview of the one-step reseed (it moves the old store aside and stops shadow mode for nobody)
      const text = c.out.join('\n');
      expect(text).toContain('gbrain engine shadow reseed --plan');
      expect(text).not.toContain('stop --delete');
    });
  });
});

/** A reseed that stopped after the new seed: seed.json names `new-seed`, the journal and the retirement directory are in place, shadow mode is off. */
function stoppedAfterNewSeed(c: Case): void {
  rmSync(join(c.dir, 'seed.json'));
  writeSeedRecord(c.dir, seedRecord('new-seed'));
  mkdirSync(join(c.dir, 'retired', 'r1'), { recursive: true });
  writeJournal(c.dir, {
    version: 1, phase: 'seeded', plan_hash: 'x', brain: shadowBrainKey(c.config)!, old_seed_id: 'old-seed', new_seed_id: 'new-seed', shadow_was_on: false, settings: null,
    retired: 'r1', old_store_bytes: 0, started_at: '2026-11-29T10:00:00.000Z',
  });
}

describe('gbrain engine shadow reseed checks the new store before it finishes', () => {
  /** A store that answers for the seed it holds: `relationEntries` refuses another seed's id the way the engine does. */
  const storeOf = (seedId: string | null): NonNullable<EngineShadowDeps['openStore']> => async () => ({
    ...(await fakeStore()),
    relationEntries: async (asked: string) => {
      if (seedId === null || asked !== seedId) throw Object.assign(new Error('the store holds another seed'), { code: 'invalid_state' });
      return [];
    },
  }) as never;

  test('a store that holds another seed than seed.json names is refused, the progress file stays, and nothing is reported as reseeded', async () => {
    await inCase(async c => {
      stoppedAfterNewSeed(c);
      expect(await c.run(['reseed', '--plan'], { openStore: storeOf('old-seed') })).toBe(0);
      const hash = planHashOf(c);
      for (const held of ['old-seed', null]) {
        c.out.length = 0; c.err.length = 0;
        expect(await c.run(['reseed', '--yes', '--expect', hash, '--json'], { openStore: storeOf(held) })).toBe(1);
        expect(c.err.join('\n')).toContain('seed_store_missing');
        expect(c.out.join('\n')).not.toContain('"reseeded": true');
        expect(existsSync(join(c.dir, 'reseed.json'))).toBe(true);
        expect(existsSync(join(c.dir, 'retired', 'r1', 'reseed.json'))).toBe(false);
      }
    });
  });

  test('a store that holds the seed seed.json names lets the reseed finish', async () => {
    await inCase(async c => {
      stoppedAfterNewSeed(c);
      expect(await c.run(['reseed', '--plan'], { openStore: storeOf('new-seed') })).toBe(0);
      const hash = planHashOf(c);
      c.out.length = 0; c.err.length = 0;
      expect(await c.run(['reseed', '--yes', '--expect', hash, '--json'], { openStore: storeOf('new-seed') }), c.err.join('\n')).toBe(0);
      expect(JSON.parse(c.out.join('\n')).reseeded).toBe(true);
      expect(existsSync(join(c.dir, 'reseed.json'))).toBe(false);
    });
  });
});
