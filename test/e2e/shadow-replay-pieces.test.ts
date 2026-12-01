/**
 * The nightly replay's seed on a real Postgres primary holds no long transaction: the server's own view
 * (pg_stat_activity.xact_start, sampled every ~100 ms from a separate connection) never shows a transaction of the
 * brain's database older than SEED_PIECE_MAX_MS, while slowed import calls make the whole seed far longer than any piece.
 * A Ctrl-C mid-seed ends `seed_partial`, and the next run resumes to copies that hold every page.
 *
 * Regression it catches: a seed that wraps its import in one primary transaction (the old `runSeed` path held one
 * REPEATABLE READ transaction for the whole seed), and an import call made while a primary transaction is open.
 * Needs DATABASE_URL (GBRAIN_TEST_ALLOW_DATABASE_URL=1) and the Rust addon. Synthetic data only. Sets GBRAIN_HOME.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import postgres from '#postgres';
import { runEngineShadow } from '../../src/commands/engine-shadow.ts';
import { nightlyDeps } from '../../src/commands/engine-shadow-replay.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import type { EngineConfig } from '../../src/core/types.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { captureDir } from '../../src/shadow/capture-state.ts';
import { runNightlyReplay, type NightlyDeps } from '../../src/shadow/replay-run.ts';
import { SEED_PIECE_MAX_MS } from '../../src/shadow/seed-pieces.ts';
import { shadowBrainKey, shadowDirFor } from '../../src/shadow/state.ts';
import { hasDatabase } from './helpers.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { sleep } from '../helpers/seed-pg-probe.ts';
import { withEnv } from '../helpers/with-env.ts';
import { newWatch, snapshotSeed, timedPrimary, watchedStore, type ReplayBrain, type Watch } from '../helpers/shadow-replay-pieces-kit.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);

const PAGES = 40;
const STALL_MS = 250;

/** The oldest open transaction of database `db` (any backend but its own), sampled every ~100 ms. */
class XactSampler {
  maxAgeMs = 0;
  samples = 0;
  private stopped = false;
  private loop: Promise<void>;
  private constructor(private readonly sql: ReturnType<typeof postgres>, private readonly db: string) { this.loop = this.run(); }
  static start(url: string, db: string): XactSampler { return new XactSampler(postgres(url, { max: 1, prepare: false, onnotice: () => undefined }), db); }
  private async run(): Promise<void> {
    while (!this.stopped) {
      try {
        const [r] = await this.sql<Array<{ age: number | null }>>`
          SELECT max(extract(epoch FROM now() - xact_start) * 1000)::float8 AS age
          FROM pg_stat_activity WHERE datname = ${this.db} AND pid <> pg_backend_pid() AND xact_start IS NOT NULL`;
        this.samples++;
        this.maxAgeMs = Math.max(this.maxAgeMs, r?.age ?? 0);
      } catch { /* dropped at teardown */ }
      await sleep(100);
    }
  }
  async stop(): Promise<void> { this.stopped = true; await this.loop; await this.sql.end({ timeout: 2 }); }
}

describe.skipIf(!hasDatabase() || !HAVE_ADDON)('shadow replay piece seed on Postgres', () => {
  let close: () => Promise<void>;
  let url = '';
  let home = '';
  beforeAll(async () => {
    const db = await isolatedPersistencePostgres(process.env.DATABASE_URL!);
    close = db.close; url = db.databaseUrl;
    for (let i = 0; i < PAGES; i++) {
      await db.engine.putPage(`companies/widget-co-${i}`, { type: 'company', title: `Widget Co ${i}`, compiled_truth: `Widget Co ${i} makes widgets.`, timeline: '' });
      await db.engine.addTag(`companies/widget-co-${i}`, `tag-${i % 3}`);
    }
    home = mkdtempSync(join(tmpdir(), 'gbrain-replay-pg-'));
  }, 120_000);
  afterAll(async () => { await close?.(); if (home) rmSync(home, { recursive: true, force: true }); });

  test('no transaction on the server outlives a piece; Ctrl-C is seed_partial and the next run resumes', async () => {
    await withEnv({ GBRAIN_HOME: home, GBRAIN_RUST_ENGINE_ADDON: BUILT, GBRAIN_SHADOW_CHILD: undefined, GBRAIN_SHADOW_CAPTURE: undefined, GBRAIN_SHADOW_REPLAY_POSTGRES_URL: undefined }, async () => {
      const config = { engine: 'postgres', database_url: url } as EngineConfig;
      const { saveConfig } = await import('../../src/core/config.ts');
      saveConfig(config as never);
      const key = shadowBrainKey(config)!;
      const shadowDir = shadowDirFor(key);
      const io = { out: () => undefined, err: () => undefined, config: () => config };
      expect(await runEngineShadow(['capture', 'on', '--yes'], io as never)).toBe(0);
      const brain: ReplayBrain = { home, config, key, shadowDir, cap: captureDir(shadowDir), io };
      const deps = (w: Watch, extra: Partial<NightlyDeps> = {}): NightlyDeps => {
        const base = nightlyDeps({ ...io, now: () => new Date(), brain: { key, dir: shadowDir, engine: 'postgres' }, openPrimary: async () => {
          const e = new PostgresEngine(); await e.connect({ engine: 'postgres', database_url: url, poolSize: 2 } as never); w.primaries.push(e); return timedPrimary(e, w.spans, w.open);
        } } as never);
        return { ...base, openStore: async (addon, path) => watchedStore(await base.openStore(addon, path), w.calls, w.open, STALL_MS), seedOptions: { batchRows: 3 }, ...extra };
      };
      const dbName = new URL(url).pathname.slice(1);

      const sampler = XactSampler.start(process.env.DATABASE_URL!, dbName);
      const ac = new AbortController();
      const w1 = newWatch();
      const t0 = performance.now();
      const stopped = await runNightlyReplay(deps(w1, { signal: ac.signal, seedFaults: { afterImport: () => { if (w1.calls.n >= 6) ac.abort(); } } }));
      expect(stopped.status).toBe('seed_partial');
      expect(stopped.seed_stop?.code).toBe('seed_interrupted');
      const w2 = newWatch();
      const resumed = await runNightlyReplay(deps(w2));
      const seedMs = performance.now() - t0;
      await sampler.stop();
      expect(resumed.status).toBe('seeded_only');
      expect(resumed.seed?.mode).toBe('resumed');

      const snap = await snapshotSeed(brain);
      const sql = postgres(url, { max: 1, prepare: false, onnotice: () => undefined });
      try {
        const primaryPages = (await sql<Array<{ s: string }>>`SELECT source_id || ':' || slug AS s FROM pages ORDER BY 1`).map(r => r.s);
        expect(snap.pages).toEqual(primaryPages);
        expect(snap.pages.length).toBeGreaterThanOrEqual(PAGES);
      } finally { await sql.end({ timeout: 2 }); }
      const longestClient = Math.max(0, ...w1.spans, ...w2.spans);
      console.error(`replay seed on Postgres: server longest open transaction ${Math.round(sampler.maxAgeMs)} ms over ${sampler.samples} samples; client longest ${Math.round(longestClient)} ms over ${w1.spans.length + w2.spans.length} transactions; ${w1.calls.n + w2.calls.n} import calls of ${STALL_MS} ms; two runs took ${Math.round(seedMs)} ms`);
      expect(sampler.samples).toBeGreaterThan(10);
      expect(sampler.maxAgeMs).toBeLessThan(SEED_PIECE_MAX_MS);
      // The import calls alone took longer than any server transaction: one transaction around them would show.
      expect((w1.calls.n + w2.calls.n) * STALL_MS).toBeGreaterThan(sampler.maxAgeMs);
      expect(w1.calls.underTx + w2.calls.underTx).toBe(0);
      expect(w1.calls.replaceInterval + w2.calls.replaceInterval).toBe(0);
      for (const p of [...w1.primaries, ...w2.primaries]) await p.disconnect().catch(() => undefined);
    });
  }, 300_000);
});
