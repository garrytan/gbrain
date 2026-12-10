/**
 * `gbrain engine shadow reseed` and the PostgreSQL schema a brain resolves to (src/commands/engine-shadow.ts `bindPrimary`,
 * src/shadow/reseed-state.ts).
 *
 * Protects: on PostgreSQL the plan hash and the progress file (reseed.json) bind the schema the brain resolves to (the
 * connection's `current_schema()` and effective `search_path`, read at the first open). A `--yes` made under another schema
 * than the plan refuses before it changes anything, a rerun of a stopped reseed under another schema refuses with
 * `brain_changed`, and the same command under the original schema still finishes the plan it confirmed.
 * Regression it catches: a `search_path` change between `--plan` and `--yes`, or before a rerun, that keeps the plan hash
 * and lets the second schema populate the first schema's shadow directory.
 * These tests use a fake primary that answers the schema query, fake stores and a PostgreSQL URL that is never connected to.
 * The full run on real PostgreSQL: test/e2e/shadow-reseed.test.ts.
 */
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { runEngineShadow, type EngineShadowDeps } from '../src/commands/engine-shadow.ts';
import type { BrainEngine } from '../src/core/engine.ts';
import { SEED_RECORD_VERSION, writeSeedRecord } from '../src/shadow/seed.ts';
import { SHADOW_STATE_VERSION, shadowBrainKey, shadowDirFor, writeShadowState } from '../src/shadow/state.ts';
import { withEnv } from './helpers/with-env.ts';
import { fingerprintRow } from './helpers/seed-fingerprint-row.ts';

const homes: string[] = [];
afterEach(() => { for (const h of homes.splice(0)) rmSync(h, { recursive: true, force: true }); });

class Crash extends Error {}

const URL_A = 'postgres://user@db.internal:5432/brain';
const ADDON_OK = async () => ({ ok: true as const, addon: {} as never });
const fakeStore = async () => ({
  seedPlan: async () => ({ relations: [], not_copied: [], gaps: [] }) as never,
  importRelation: async () => ({ imported: 0, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} }) as never,
  holdOwnerOnly: async () => false,
  close: async () => undefined,
});

/** What the fake primary answers to the schema query; a test changes it the way `ALTER ROLE ... SET search_path` would. */
interface Resolved { schema: string; search_path: string; schemas: string[] }
const PUBLIC: Resolved = { schema: 'public', search_path: '"$user", public', schemas: ['public'] };
const OTHER: Resolved = { schema: 'brain_b', search_path: 'brain_b, public', schemas: ['brain_b', 'public'] };
const SAME_SCHEMA_OTHER_PATH: Resolved = { schema: 'public', search_path: 'public', schemas: ['public'] };
/** Same schema and path text, but a schema of the path that the login may now use: the pinned list differs. */
const SAME_SCHEMA_MORE_USABLE: Resolved = { schema: 'public', search_path: '"$user", public', schemas: ['public', 'brain_b'] };

interface Case {
  dir: string;
  out: string[];
  err: string[];
  resolved: Resolved;
  queries: number;
  run(args: string[], extra?: Partial<EngineShadowDeps>): Promise<number>;
  hash(): Promise<string>;
}

async function inCase(fn: (c: Case) => Promise<void>): Promise<void> {
  const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-schema-'));
  homes.push(home);
  await withEnv({ GBRAIN_HOME: home, GBRAIN_SHADOW_SEED_BUDGET_MINUTES: undefined }, async () => {
    const config = { engine: 'postgres' as const, database_url: URL_A };
    const dir = shadowDirFor(shadowBrainKey(config)!);
    mkdirSync(join(dir, 'store'), { recursive: true });
    writeFileSync(join(dir, 'store', 'records.redb'), Buffer.alloc(1024 * 1024, 7));
    writeSeedRecord(dir, {
      version: SEED_RECORD_VERSION, seed_id: 'old-seed', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'postgres',
      relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
    });
    writeShadowState(dir, {
      version: SHADOW_STATE_VERSION, enabled: false, started_at: '2026-11-01T00:06:00.000Z', stopped_at: '2026-11-02T00:00:00.000Z', sample_rate: 0.3, write_sample_rate: 0.02,
      queue_bound: 64, plan_hash: 'old', brain: 'b', primary_engine: 'postgres',
    });
    const out: string[] = [];
    const err: string[] = [];
    const c: Case = {
      dir, out, err, resolved: PUBLIC, queries: 0,
      run: (args, extra = {}) => runEngineShadow(args, {
        config: () => config, loadAddon: ADDON_OK, openStore: fakeStore as never, out: l => out.push(l), err: l => err.push(l),
        now: () => new Date('2026-11-29T10:20:30.000Z'), statfs: () => ({ bavail: 10_000_000, bsize: 4096 }),
        // Only the schema query is counted and answered: the seed's sizing (the reseed's disk floor) also reads pg_class and
        // config, and finds no table to copy here.
        openPrimary: async () => {
          const e = {
            capabilities: new Set(), disconnect: async () => undefined,
            executeRaw: async (sql: string) => { const fp = fingerprintRow(sql); if (fp) return fp; if (!/current_setting\('search_path'\)/.test(sql)) return []; c.queries++; return [{ ...c.resolved, schemas: JSON.stringify(c.resolved.schemas) }]; },
            transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(e),
          };
          return e as unknown as BrainEngine;
        },
        ...extra,
      }),
      async hash() {
        out.length = 0; err.length = 0;
        expect(await c.run(['reseed', '--plan']), err.join('\n')).toBe(0);
        return /plan_hash: ([0-9a-f]{16})/.exec(out.join('\n'))![1]!;
      },
    };
    await fn(c);
  });
}

/** Every file under `dir` with its bytes, but not the empty `drills/` directory a run that took the lock leaves. */
function snapshot(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) { if (relative(dir, p) !== 'drills') { out[`${relative(dir, p)}/`] = ''; walk(p); } } else out[relative(dir, p)] = readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return out;
}

describe('gbrain engine shadow reseed binds the PostgreSQL schema to its plan', () => {
  test('the plan names the schema it resolved to, and a different schema or search_path gives a different plan hash', async () => {
    await inCase(async c => {
      const hashA = await c.hash();
      expect(c.out.join('\n')).toContain('schema public');
      c.resolved = OTHER;
      expect(await c.hash()).not.toBe(hashA);
      c.resolved = SAME_SCHEMA_OTHER_PATH;
      expect(await c.hash()).not.toBe(hashA);
      c.resolved = SAME_SCHEMA_MORE_USABLE;
      expect(await c.hash()).not.toBe(hashA);
      c.resolved = PUBLIC;
      expect(await c.hash()).toBe(hashA);
    });
  });

  for (const [name, changed] of [['schema', OTHER], ['search_path alone', SAME_SCHEMA_OTHER_PATH], ['list of usable schemas alone', SAME_SCHEMA_MORE_USABLE]] as const) {
    test(`a ${name} that changed between --plan and --yes refuses before anything is changed`, async () => {
      await inCase(async c => {
        const hash = await c.hash();
        const before = snapshot(c.dir);
        c.resolved = changed;
        c.out.length = 0; c.err.length = 0;
        expect(await c.run(['reseed', '--yes', '--expect', hash])).toBe(3);
        expect(c.err.join('\n')).toContain('plan_changed');
        expect(snapshot(c.dir)).toEqual(before);
      });
    });
  }

  test('a rerun of a stopped reseed under another schema refuses with brain_changed and moves nothing more; the original schema still finishes the plan', async () => {
    await inCase(async c => {
      const hash = await c.hash();
      const reseedAfterStep = (step: string): void => { if (step === 'store_moved') throw new Crash(step); };
      await expect(c.run(['reseed', '--yes', '--expect', hash], { reseedAfterStep })).rejects.toBeInstanceOf(Crash);
      expect(JSON.parse(readFileSync(join(c.dir, 'reseed.json'), 'utf8')).schema).toEqual(PUBLIC);
      const before = snapshot(c.dir);

      c.resolved = OTHER;
      for (const args of [['reseed', '--plan'], ['reseed', '--yes', '--expect', hash]]) {
        c.out.length = 0; c.err.length = 0;
        expect(await c.run(args)).toBe(1);
        expect(c.err.join('\n')).toContain('shadow_reseed_refused');
        expect(c.err.join('\n')).toContain('brain_changed');
        expect(c.err.join('\n')).not.toContain('db.internal');
        expect(snapshot(c.dir)).toEqual(before);
      }

      // Back under the schema the plan was confirmed for, the plan is the one that was printed.
      c.resolved = PUBLIC;
      expect(await c.hash()).toBe(hash);
    });
  });

  test('a brain that is not PostgreSQL has no schema identity: its plan is never made with a schema query', async () => {
    await inCase(async c => {
      const home = mkdtempSync(join(tmpdir(), 'gbrain-reseed-schema-lite-'));
      homes.push(home);
      const config = { engine: 'pglite' as const, database_path: join(home, 'brain.pglite') };
      const dir = shadowDirFor(shadowBrainKey(config)!);
      mkdirSync(join(dir, 'store'), { recursive: true });
      writeFileSync(join(dir, 'store', 'records.redb'), Buffer.alloc(1024, 7));
      writeSeedRecord(dir, {
        version: SEED_RECORD_VERSION, seed_id: 'lite-seed', started_at: '2026-11-01T00:00:00.000Z', finished_at: '2026-11-01T00:05:00.000Z', primary_engine: 'pglite',
        relations: {}, losses: { values: {}, not_copied: [], gaps: {} }, unseeded_gap_rows: {}, unseeded_gap_rows_total: 0, non_terminal_jobs: 0, segmented_pages: 0, digests: true,
      });
      expect(await c.run(['reseed', '--plan', '--json'], { config: () => config })).toBe(0);
      expect(c.queries).toBe(0);
      expect(JSON.parse(c.out.join('\n')).plan.schema).toBeNull();
    });
  });
});
