/**
 * The piece seed (src/shadow/seed-pieces.ts) and the primary's owner-only data: the held flag and the marks a login
 * reads under row-level security.
 *
 * Protects: a primary held by its catalog flag alone seeds a store that holds; a login whose reads of
 * `owner_only_marks` row-level security limits seeds nothing and never writes seed.json, also when the limit starts
 * while the seed copies; every piece that reads the marks locks them before its read; a target that cannot hold
 * refuses before any row. The one-snapshot seed has the same checks (test/shadow-seed.test.ts).
 * Regression it catches: the piece seed that `gbrain engine shadow seed` runs skipping the checks the one-snapshot
 * seed makes, so a store seeded by a limited login reads rows the primary hides, or loses the held flag.
 *
 * The store tests need the addon `bun run rust:build` writes and skip without it (GBRAIN_TEST_RUST_ADDON_REQUIRED=1
 * makes that an error). The policy race needs two Postgres connections and runs only with DATABASE_URL.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../src/core/engine.ts';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { PostgresEngine } from '../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../src/core/rust-engine/addon-target.ts';
import { openRustStore, type RustStore } from '../src/core/rust-engine/store.ts';
import { runPieceSeed, type PieceSeedOptions, type PieceTarget } from '../src/shadow/seed-pieces.ts';
import { seedProgressPath } from '../src/shadow/seed-progress.ts';
import { readSeedRecord } from '../src/shadow/seed.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';
import { isolatedPersistencePostgres } from './helpers/persistence-postgres.ts';
import { fillSeedFixture } from './helpers/shadow-seed-fixture.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}
const withAddon = test.skipIf(!HAVE_ADDON);

let primary: PGLiteEngine;
let addon: RustAddon | undefined;
const dirs: string[] = [];

beforeAll(async () => {
  primary = new PGLiteEngine();
  await primary.connect({});
  await primary.initSchema();
});
afterAll(async () => { await primary.disconnect(); });
beforeEach(async () => { await resetPgliteState(primary); });
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gbrain-seed-pieces-oo-'));
  dirs.push(d);
  return d;
}

async function open(dir: string): Promise<RustStore> {
  addon ??= await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
  return await openRustStore(addon, join(dir, 'store'));
}

function opts(dir: string, extra: Partial<PieceSeedOptions> = {}): PieceSeedOptions {
  return { dir, storePath: join(dir, 'store'), brain: 'host', primaryEngine: 'pglite', addonBuild: 'test-build', batchRows: 3, budgetMs: null, ...extra };
}

/**
 * The primary seen through a proxy: `sql` sees every statement of every transaction (one array per transaction), and
 * `denied(n)` answers the n-th `gbrain_owner_only_marks_denied('r')` check (left out, the real answer).
 */
function watched(o: { denied?: (n: number) => boolean; sql?: string[][] } = {}): BrainEngine {
  let n = 0;
  const wrap = (tx: BrainEngine, seen: string[]): BrainEngine => new Proxy(tx, {
    get(target, prop, receiver) {
      if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
      return (sql: string, params?: unknown[]) => {
        seen.push(sql);
        return o.denied && /gbrain_owner_only_marks_denied\('r'\)/.test(sql)
          ? Promise.resolve([{ denied: String(o.denied(++n)) }]) : target.executeRaw(sql, params ?? []);
      };
    },
  });
  return new Proxy(primary as unknown as BrainEngine, {
    get(target, prop, receiver) {
      if (prop === 'transaction') {
        return <T>(fn: (tx: BrainEngine) => Promise<T>, txOpts?: unknown) => {
          const seen: string[] = [];
          o.sql?.push(seen);
          return (target.transaction as (f: (tx: BrainEngine) => Promise<T>, x?: unknown) => Promise<T>)((tx) => fn(wrap(tx, seen)), txOpts);
        };
      }
      const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

describe('piece seed: owner-only held flag', () => {
  async function seededMarkState(dir: string): Promise<{ held: boolean; closed: boolean; rowSecurity: boolean }> {
    const store = await open(dir);
    try {
      await runPieceSeed(primary, store as unknown as PieceTarget, opts(dir));
      return await store.brain.ownerOnlyMarkState();
    } finally {
      await store.close();
    }
  }

  withAddon('a primary held by the catalog flag alone seeds a store that reports held', async () => {
    await fillSeedFixture(primary);
    // History no row shows: the flag is set, and no mark or owner-only source remains.
    await primary.executeRaw('SELECT gbrain_owner_only_hold()');
    expect(await seededMarkState(tempDir())).toMatchObject({ held: true, closed: false, rowSecurity: false });
  });

  withAddon('a primary that never held owner-only data seeds an open store', async () => {
    await fillSeedFixture(primary);
    expect(await seededMarkState(tempDir())).toMatchObject({ held: false, closed: false, rowSecurity: false });
  });

  withAddon('a primary that is held only after the copy began still seeds a store that reports held', async () => {
    await fillSeedFixture(primary);
    const dir = tempDir();
    const store = await open(dir);
    let set = false;
    try {
      await runPieceSeed(primary, store as unknown as PieceTarget, opts(dir, {
        faults: { afterImport: async () => { if (!set) { set = true; await primary.executeRaw('SELECT gbrain_owner_only_hold()'); } } },
      }));
      expect(set).toBe(true);
      expect(await store.brain.ownerOnlyMarkState()).toMatchObject({ held: true });
    } finally {
      await store.close();
    }
  });

  withAddon('a target that cannot hold refuses before any row is copied', async () => {
    await fillSeedFixture(primary);
    await primary.executeRaw('SELECT gbrain_owner_only_hold()');
    const dir = tempDir();
    const store = await open(dir);
    try {
      const target = { ...store, async holdOwnerOnly(): Promise<boolean> { throw new Error('this addon has no seedOwnerOnlyHeld'); } };
      await expect(runPieceSeed(primary, target as unknown as PieceTarget, opts(dir, { seedId: 'seed-c' }))).rejects.toThrow('seedOwnerOnlyHeld');
      expect(readSeedRecord(dir)).toBeNull();
      expect((await store.relationDigest('seed-c', 'pages', null, null)).rows).toBe(0);
    } finally {
      await store.close();
    }
  });
});

describe('piece seed: limited reads of the marks', () => {
  withAddon('a login that cannot read every mark seeds nothing', async () => {
    await fillSeedFixture(primary);
    const dir = tempDir();
    const store = await open(dir);
    try {
      await expect(runPieceSeed(watched({ denied: () => true }), store as unknown as PieceTarget, opts(dir))).rejects.toMatchObject({ code: 'seed_marks_unreadable' });
      expect(readSeedRecord(dir)).toBeNull();
      expect(existsSync(seedProgressPath(dir))).toBe(false);
    } finally {
      await store.close();
    }
  });

  withAddon('marks that turn unreadable while the seed copies leave no seed.json', async () => {
    await fillSeedFixture(primary);
    const dir = tempDir();
    const store = await open(dir);
    try {
      await expect(runPieceSeed(watched({ denied: (n) => n > 1 }), store as unknown as PieceTarget, opts(dir))).rejects.toMatchObject({ code: 'seed_marks_unreadable' });
      expect(readSeedRecord(dir)).toBeNull();
    } finally {
      await store.close();
    }
  });

  withAddon('every piece that reads the marks locks them first and checks the login can read them all', async () => {
    await fillSeedFixture(primary);
    await primary.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', '1') ON CONFLICT DO NOTHING`);
    const sql: string[][] = [];
    const dir = tempDir();
    const store = await open(dir);
    try {
      await runPieceSeed(watched({ sql }), store as unknown as PieceTarget, opts(dir));
    } finally {
      await store.close();
    }
    const reads = sql.filter(tx => tx.some(s => s.includes('"owner_only_marks"') && !/^LOCK /.test(s)));
    expect(reads.length).toBeGreaterThan(0);
    for (const tx of reads) {
      const lock = tx.findIndex(s => s === 'LOCK TABLE public.owner_only_marks IN ACCESS SHARE MODE');
      const check = tx.findIndex(s => /gbrain_owner_only_marks_denied\('r'\)/.test(s));
      const read = tx.findIndex(s => s.includes('"owner_only_marks"'));
      expect(lock).toBeGreaterThanOrEqual(0);
      expect(check).toBeGreaterThan(lock);
      expect(read).toBeGreaterThan(check);
    }
  });
});

/**
 * A policy committed between a piece's snapshot and its lock of the marks. With repeatable read as the login's default,
 * the snapshot is fixed by the piece's first non-utility statement: `gbrain_owner_only_marks_denied` then reads the old
 * policy while row-level security filters the marks read by the new one, so the piece records the marks as copied with
 * rows missing, and a later run by a login that reads them all publishes that store. The lock comes first, so the policy
 * change commits before the snapshot (the check sees it) or waits for the piece.
 */
const DATABASE_URL = process.env.DATABASE_URL;
(DATABASE_URL && HAVE_ADDON ? describe : describe.skip)('piece seed: a policy tightened between the snapshot and the lock (Postgres)', () => {
  const READER = `gbrain_seed_reader_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
  const POLICY = `${READER}_marks`;
  const LOCK = 'LOCK TABLE public.owner_only_marks IN ACCESS SHARE MODE';
  let admin: PostgresEngine;
  let reader: PostgresEngine;
  let close: () => Promise<void>;

  beforeAll(async () => {
    let url = '';
    ({ engine: admin, databaseUrl: url, close } = await isolatedPersistencePostgres(DATABASE_URL!));
    await admin.executeRaw(`CREATE ROLE ${READER} LOGIN PASSWORD 'seed-example' NOSUPERUSER NOBYPASSRLS`);
    // The login's default: every transaction it opens is repeatable read, so its first read fixes the snapshot.
    await admin.executeRaw(`ALTER ROLE ${READER} SET default_transaction_isolation = 'repeatable read'`);
    for (const grant of ['USAGE ON SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) {
      await admin.executeRaw(`GRANT ${grant} TO ${READER}`);
    }
    const tables = (await admin.executeRaw<{ t: string }>(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity`)).map(r => r.t);
    expect(tables).toContain('owner_only_marks');
    for (const table of tables) {
      await admin.executeRaw(`CREATE POLICY ${table === 'owner_only_marks' ? POLICY : `${READER}_read`} ON ${table} FOR SELECT TO ${READER} USING (true)`);
    }
    await fillSeedFixture(admin);
    await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded') ON CONFLICT DO NOTHING`);
    const login = new URL(url); login.username = READER; login.password = 'seed-example';
    reader = new PostgresEngine();
    await reader.connect({ engine: 'postgres', database_url: login.toString(), poolSize: 2 } as never);
  }, 240_000);

  afterAll(async () => {
    await reader?.disconnect().catch(() => undefined);
    await close?.();
    const owner = new PostgresEngine();
    await owner.connect({ engine: 'postgres', database_url: DATABASE_URL!, poolSize: 1 } as never);
    await owner.executeRaw(`DROP ROLE IF EXISTS ${READER}`).catch(() => undefined);
    await owner.disconnect();
  }, 60_000);

  withAddon('a policy tightened before the marks lock stops the seed, and a later run copies every mark', async () => {
    expect((await reader.executeRaw<{ default_transaction_isolation: string }>(`SHOW default_transaction_isolation`))[0]?.default_transaction_isolation).toBe('repeatable read');
    let tightened = false;
    // The owner's ALTER POLICY ... USING (false) runs once, just before the first lock of the marks, and commits: no
    // lock blocks it yet.
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[], o?: unknown) => {
          if (!tightened && sql === LOCK) {
            tightened = true;
            await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (false)`);
          }
          return (target.executeRaw as (s: string, p?: unknown[], x?: unknown) => Promise<unknown>)(sql, params ?? [], o);
        };
      },
    });
    const limited = new Proxy(reader as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') {
          return <T>(fn: (tx: BrainEngine) => Promise<T>, txOpts?: unknown) =>
            (target.transaction as (f: (tx: BrainEngine) => Promise<T>, x?: unknown) => Promise<T>)((tx) => fn(wrap(tx)), txOpts);
        }
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const dir = tempDir();
    const store = await open(dir);
    try {
      const run = opts(dir, { primaryEngine: 'postgres', seedId: 'seed-race' });
      await expect(runPieceSeed(limited, store as unknown as PieceTarget, run)).rejects.toMatchObject({ code: 'seed_marks_unreadable' });
      expect(tightened).toBe(true);
      expect(readSeedRecord(dir)).toBeNull();
      // The owner widens the policy again; the next run must copy the mark, not publish the piece that missed it.
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      await runPieceSeed(reader, store as unknown as PieceTarget, run);
      expect(readSeedRecord(dir)).not.toBeNull();
      expect((await store.relationDigest('seed-race', 'owner_only_marks', null, null)).rows).toBe(1);
    } finally {
      await store.close();
    }
  }, 120_000);
});
