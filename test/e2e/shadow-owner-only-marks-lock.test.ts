/**
 * The shadow seed and reconcile read owner_only_marks under a row-level security policy that is tightened while they read.
 *
 * 1. Protects: a mark the primary keeps is never copied as missing, or erased from the store, because a policy change
 *    committed between the read's snapshot and its read of the marks. Row-level security is planned from the current
 *    catalog, while `gbrain_owner_only_marks_denied` reads the policy in the snapshot: without a lock the marks read is
 *    filtered by the new policy and the check still passes the old one.
 * 2. Fails when: the seed or a reconcile read takes its snapshot before it locks owner_only_marks (ACCESS SHARE).
 * 3. Real seams: two Postgres connections, a NOBYPASSRLS login with a permissive USING (true) policy (v322's supported
 *    shape), the owner's ALTER POLICY ... USING (false) started inside the read, `runSeed`, and a reconcile pass over a
 *    Rust store (the addon `bun run rust:build` writes).
 * 4. Also protects: `--restart` never deletes the partial store for a login whose marks access is revoked (an inherited role) after the
 *    check and before the rename; the store and its progress are put back and the restart is refused.
 * Run: DATABASE_URL=... bun test test/e2e/shadow-owner-only-marks-lock.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import type { RustStore, SeedPlan, SeedRow } from '../../src/core/rust-engine/store.ts';
import { clearPartialStore, restartMarksGuard } from '../../src/commands/engine-shadow-seed.ts';
import { openReadSource, type ReadSource } from '../../src/shadow/read-pool.ts';
import { Reconciler } from '../../src/shadow/reconcile.ts';
import { runSeed, type SeedTarget } from '../../src/shadow/seed.ts';
import { openFollowRig } from '../helpers/follow-rig.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (DATABASE_URL && !HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const READER = `gbrain_shadow_reader_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const POLICY = `${READER}_marks`;
const MARKS_ONLY: SeedPlan = { relations: [{ relation: 'owner_only_marks', key: ['row_table', 'row_id'], removable: true }], carried: [], not_copied: [], gap_columns: [] } as never;
/** Long enough for an unblocked ALTER POLICY to commit; a blocked one waits for the read's transaction. */
const RACE_MS = 500;

(DATABASE_URL ? describe : describe.skip)('owner_only_marks tightened while the shadow reads them (Postgres)', () => {
  let admin: PostgresEngine;
  let close: () => Promise<void>;
  let databaseUrl = '';
  let reader: PostgresEngine;
  const dirs: string[] = [];

  /**
   * Starts the owner's policy change and gives it time to commit. Its promise comes back boxed, to be awaited once the read
   * is done: an async function that returned the bare promise would wait for a change the read's lock blocks.
   */
  async function tighten(): Promise<{ altered: Promise<unknown> }> {
    const altered = admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (false)`);
    altered.catch(() => undefined);
    await new Promise((resolve) => setTimeout(resolve, RACE_MS));
    return { altered };
  }

  beforeAll(async () => {
    ({ engine: admin, databaseUrl, close } = await isolatedPersistencePostgres(DATABASE_URL!));
    await admin.executeRaw(`CREATE ROLE ${READER} LOGIN PASSWORD 'shadow-example' NOSUPERUSER NOBYPASSRLS`);
    for (const grant of ['USAGE ON SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) {
      await admin.executeRaw(`GRANT ${grant} TO ${READER}`);
    }
    // Every table this login reads under row-level security gets a permissive policy; the marks one is tightened later.
    const tables = (await admin.executeRaw<{ t: string }>(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity`)).map((r) => r.t);
    expect(tables).toContain('owner_only_marks');
    for (const table of tables) {
      await admin.executeRaw(`CREATE POLICY ${table === 'owner_only_marks' ? POLICY : `${READER}_read`} ON ${table} FOR SELECT TO ${READER} USING (true)`);
    }
    const url = new URL(databaseUrl); url.username = READER; url.password = 'shadow-example';
    reader = new PostgresEngine();
    await reader.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 2 } as never);
  }, 240_000);

  afterAll(async () => {
    await reader?.disconnect().catch(() => undefined);
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
    await close?.();
    if (DATABASE_URL) {
      const owner = new PostgresEngine();
      await owner.connect({ engine: 'postgres', database_url: DATABASE_URL, poolSize: 1 } as never);
      await owner.executeRaw(`DROP ROLE IF EXISTS ${READER}`).catch(() => undefined);
      await owner.disconnect();
    }
  }, 60_000);

  beforeEach(async () => {
    await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
    await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('*', 'unguarded') ON CONFLICT DO NOTHING`);
    expect((await reader.executeRaw<{ denied: boolean }>(`SELECT gbrain_owner_only_marks_denied('r') AS denied`))[0]!.denied).toBe(false);
  });

  test('the seed copies every mark when the policy is tightened after its snapshot', async () => {
    let altered: Promise<unknown> | null = null;
    // The login's transaction, with the owner's change started at the seed's first check of the marks: after its snapshot.
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[]) => {
          if (!altered && /gbrain_owner_only_marks_denied\('r'\)/.test(sql)) altered = (await tighten()).altered;
          return target.executeRaw(sql, params ?? []);
        };
      },
    });
    const primary = new Proxy(reader as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => target.transaction((tx) => fn(wrap(tx)));
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
    const sent: Record<string, SeedRow[]> = {};
    const target: SeedTarget = {
      async seedPlan() { return MARKS_ONLY; },
      async holdOwnerOnly() { return true; },
      async importRelation(_seedId, relation, rows) {
        (sent[relation] ??= []).push(...rows);
        return { imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} } as never;
      },
    };
    const record = await runSeed(primary, target, { primaryEngine: 'postgres', seedId: 'seed-lock' } as never);
    await altered;
    expect(altered).not.toBeNull();
    expect(record.relations.owner_only_marks?.rows_read).toBe(1);
    expect((sent.owner_only_marks ?? []).map((r) => `${r.row_table}:${r.row_id}`)).toEqual(['*:unguarded']);
    // The change took effect once the seed's transaction ended: the login now reads the marks as limited.
    expect((await reader.executeRaw<{ denied: boolean }>(`SELECT gbrain_owner_only_marks_denied('r') AS denied`))[0]!.denied).toBe(true);
  }, 120_000);

  (HAVE_ADDON ? test : test.skip)('a reconcile pass keeps a stored mark when the policy is tightened after an interval\'s snapshot', async () => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-lock-'));
    dirs.push(dir);
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const closed = async () => (await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).closed;
    const base: ReadSource = openReadSource(reader, { pauseMs: 0 });
    let armed = false;
    let altered: Promise<unknown> | null = null;
    // The login's reads: once the pass has checked the marks, the owner's change starts inside the next read (the marks'
    // interval), after that read's snapshot.
    const reads: ReadSource = {
      pauseMs: 0, close: () => base.close(),
      read: <T>(fn: Parameters<typeof base.read<T>>[0]) => base.read(async (tx, query) => {
        if (armed && !altered) altered = (await tighten()).altered;
        return fn(tx, (async (sql: string, params?: unknown[]) => {
          if (/gbrain_owner_only_marks_denied\('r'\)/.test(sql)) armed = true;
          return query(sql, params);
        }) as typeof query);
      }),
    };
    try {
      expect(await closed()).toBe(true);
      const pass = await new Reconciler({ dir, reads, rpc: r.rpc, follower: r.follower }).run('dirty', ['owner_only_marks']);
      await altered;
      expect(altered).not.toBeNull();
      expect(pass.repaired_by_relation.owner_only_marks ?? 0).toBe(0);
      expect(await closed()).toBe(true);
    } finally {
      await base.close();
      await r.close();
    }
  }, 120_000);

  test('--restart: an inherited role revoked after the check and before the rename keeps the partial store and its progress', async () => {
    const id = randomUUID().replaceAll('-', '').slice(0, 10);
    const GROUP = `gbrain_shadow_group_${id}`;
    const LOGIN = `gbrain_shadow_login_${id}`;
    await admin.executeRaw(`CREATE ROLE ${GROUP} NOLOGIN`);
    await admin.executeRaw(`CREATE ROLE ${LOGIN} LOGIN PASSWORD 'shadow-example' NOSUPERUSER NOBYPASSRLS INHERIT`);
    for (const grant of ['USAGE ON SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) await admin.executeRaw(`GRANT ${grant} TO ${GROUP}`);
    const tables = (await admin.executeRaw<{ t: string }>(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity`)).map((r) => r.t);
    for (const table of tables) await admin.executeRaw(`CREATE POLICY ${GROUP}_${table} ON ${table} FOR SELECT TO ${GROUP} USING (true)`);
    await admin.executeRaw(`GRANT ${GROUP} TO ${LOGIN}`);
    const url = new URL(databaseUrl); url.username = LOGIN; url.password = 'shadow-example';
    const login = new PostgresEngine();
    await login.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 2 } as never);
    const partial = (): string => {
      const dir = mkdtempSync(join(tmpdir(), 'gbrain-restart-marks-'));
      dirs.push(dir);
      mkdirSync(join(dir, 'store'));
      writeFileSync(join(dir, 'store', 'data'), 'hours of copied rows');
      writeFileSync(join(dir, 'seed-progress.json'), '{"progress":"kept"}');
      return dir;
    };
    const open = async () => ({ close: async () => undefined });
    try {
      expect((await login.executeRaw<{ denied: boolean }>(`SELECT gbrain_owner_only_marks_denied('r') AS denied`))[0]!.denied).toBe(false);
      // The check inside the transaction passes; the revoke commits before the store is renamed (a lock on the marks does not stop it).
      const dir = partial();
      const revoking = restartMarksGuard(login, { afterMarksCheck: async () => { await admin.executeRaw(`REVOKE ${GROUP} FROM ${LOGIN}`); } });
      await expect(clearPartialStore(dir, {}, open, () => undefined, revoking.guarded, revoking.verify)).rejects.toMatchObject({ code: 'seed_marks_unreadable' });
      expect(readFileSync(join(dir, 'store', 'data'), 'utf8')).toBe('hours of copied rows');
      expect(readFileSync(join(dir, 'seed-progress.json'), 'utf8')).toBe('{"progress":"kept"}');
      expect(readdirSync(dir).filter((f) => f.includes('.deleting-'))).toEqual([]);
      // Control: with the role in place, the same restart deletes the old generation.
      await admin.executeRaw(`GRANT ${GROUP} TO ${LOGIN}`);
      const plain = restartMarksGuard(login);
      expect(await clearPartialStore(dir, {}, open, () => undefined, plain.guarded, plain.verify)).toBe('cleared');
      expect(existsSync(join(dir, 'store'))).toBe(false);
      expect(existsSync(join(dir, 'seed-progress.json'))).toBe(false);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      await login.disconnect().catch(() => undefined);
      await admin.executeRaw(`DROP OWNED BY ${GROUP}, ${LOGIN}`).catch(() => undefined);
      await admin.executeRaw(`DROP ROLE IF EXISTS ${LOGIN}`).catch(() => undefined);
      await admin.executeRaw(`DROP ROLE IF EXISTS ${GROUP}`).catch(() => undefined);
    }
  }, 120_000);
});
