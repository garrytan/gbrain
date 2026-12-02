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
 * Run: DATABASE_URL=... bun test test/e2e/shadow-owner-only-marks-lock.test.ts
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { BrainEngine } from '../../src/core/engine.ts';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { DIGEST_SESSION_SETTINGS } from '../../src/core/persistence/graduation-digest.ts';
import { runEngineShadow } from '../../src/commands/engine-shadow.ts';
import { shadowBrainKey, shadowDirFor } from '../../src/shadow/state.ts';
import { withEnv } from '../helpers/with-env.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import type { RustStore, SeedPlan, SeedRow } from '../../src/core/rust-engine/store.ts';
import { v322 } from '../../src/core/schema-migrations/v322-owner-only-marks.ts';
import { buildFollowStatus } from '../../src/shadow/follow-status.ts';
import { openReadSource, type ReadSource } from '../../src/shadow/read-pool.ts';
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { Reconciler } from '../../src/shadow/reconcile.ts';
import { runSeed, type SeedTarget } from '../../src/shadow/seed.ts';
import type { ShadowState } from '../../src/shadow/state.ts';
import { openFollowRig } from '../helpers/follow-rig.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { notePrerequisiteSkip } from '../helpers/prerequisite-skip.ts';

const DATABASE_URL = process.env.DATABASE_URL;
const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (!HAVE_ADDON) notePrerequisiteSkip('GBRAIN_TEST_REQUIRE_RUST_ADDON', import.meta.path);
if (DATABASE_URL && !HAVE_ADDON && (process.env.GBRAIN_TEST_REQUIRE_RUST_ADDON === '1' || process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1')) {
  throw new Error(`a Rust addon is required here but ${BUILT} does not exist; run bun run rust:build`);
}
/** The cases that read through a Rust store. They skip without the addon; the Rust engine workflow runs them with it. */
const withAddon = HAVE_ADDON ? test : test.skip;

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
  let readerUrl = '';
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
    readerUrl = url.toString();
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
    await admin.executeRaw(`ALTER POLICY ${READER}_read ON derivation_inputs USING (true)`);
    await admin.executeRaw(`GRANT SELECT ON derivation_inputs TO ${READER}`);
    await admin.executeRaw(`DELETE FROM derivation_inputs`);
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

  withAddon('a reconcile pass keeps a stored mark when the policy is tightened after an interval\'s snapshot', async () => {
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
      read: <T>(fn: Parameters<typeof base.read<T>>[0]) => base.read(async (tx, query, marks) => {
        if (armed && !altered) altered = (await tighten()).altered;
        return fn(tx, (async (sql: string, params?: unknown[]) => {
          if (/gbrain_owner_only_marks_denied\('r'\)/.test(sql)) armed = true;
          return query(sql, params);
        }) as typeof query, marks);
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

  /** Runs a reconcile pass over the marks as the limited login, on a Rust store seeded while the marks held one global mark. */
  async function marksPassAsReader(arm?: () => Promise<void>, between?: () => Promise<void>, inside?: () => Promise<void>, onCheck?: (n: number) => Promise<void>): Promise<{ error: string | undefined; repaired: number; closed: () => Promise<boolean>; watermark: () => unknown; close: () => Promise<void> }> {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-read-'));
    dirs.push(dir);
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const base = openReadSource(reader, { pauseMs: 0 });
    // `between` runs once, in the gap after the pass has checked the marks and before the read of their first interval.
    // `inside` runs once, in the read that follows it, after that read's snapshot is fixed and before its callback.
    // `onCheck` runs after each check of the marks the pass makes, with its count, inside the read that made it.
    let checked = false;
    let checks = 0;
    let insideNext = false;
    let fired = false;
    const reads: ReadSource = !between && !onCheck ? base : {
      pauseMs: 0, close: () => base.close(),
      read: async <T>(fn: Parameters<typeof base.read<T>>[0]) => {
        if (between && checked && !fired) { checked = false; fired = true; await between(); insideNext = !!inside; }
        return base.read(async (tx, query, marks) => {
          if (insideNext) { insideNext = false; await inside!(); }
          return fn(tx, (async (sql: string, params?: unknown[]) => {
          const check = /gbrain_owner_only_marks_denied\('r'\)/.test(sql);
          if (check) checked = true;
          const rows = await query(sql, params);
          if (check) await onCheck?.(++checks);
          return rows;
        }) as typeof query, marks);
        });
      },
    };
    const closed = async () => (await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).closed;
    expect(await closed()).toBe(true);
    if (arm) {
      // A full pass as the owner first, so the coverage watermark is valid and the reason the marks pass gives is the one it keeps.
      const owner = openReadSource(admin, { pauseMs: 0 });
      try { expect((await new Reconciler({ dir, reads: owner, rpc: r.rpc, follower: r.follower }).run('full')).error).toBeUndefined(); } finally { await owner.close(); }
      r.child.tick();
      await arm();
    }
    const pass = await new Reconciler({ dir, reads, rpc: r.rpc, follower: r.follower }).run('dirty', ['owner_only_marks']);
    r.child.tick();
    const watermark = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    return { error: pass.error, repaired: pass.repaired_by_relation.owner_only_marks ?? 0, closed, watermark, close: async () => { await reads.close(); await r.close(); } };
  }

  // Fails on the old code: a v322 schema counts any permissive policy as a complete read of the marks, so the pass
  // reads the marks through USING (row_table <> '*'), sees the global mark as gone and erases it from the store.
  withAddon('a filtered marks policy on a v322 schema leaves the marks unreadable', async () => {
    const [{ def }] = await admin.executeRaw<{ def: string }>("SELECT pg_get_functiondef('gbrain_owner_only_marks_denied(text)'::regprocedure) AS def");
    const v322Body = /CREATE OR REPLACE FUNCTION gbrain_owner_only_marks_denied\(p_cmd TEXT\)[\s\S]*?\$fn\$;/.exec(v322.sql)?.[0];
    expect(v322Body).toBeDefined();
    let run: Awaited<ReturnType<typeof marksPassAsReader>> | undefined;
    try {
      await admin.executeRaw(v322Body!);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (row_table <> '*')`);
      // The v322 function is fooled by the filtered policy: this is the schema the fix must not trust.
      expect((await reader.executeRaw<{ denied: boolean }>(`SELECT gbrain_owner_only_marks_denied('r') AS denied`))[0]!.denied).toBe(false);
      run = await marksPassAsReader();
      expect(run.error).toBe('owner_only_marks_unreadable');
      expect(await run.closed()).toBe(true);
    } finally {
      await run?.close();
      await admin.executeRaw(def);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
    }
  }, 120_000);

  /**
   * A primary at v322 to v327 keeps v322's `gbrain_owner_only_marks_denied`, which counts any permissive policy as a
   * complete read. With that function installed and the marks policy set to `using` (which hides the global mark from a
   * login without BYPASSRLS), returns what the seed did: its refusal code, or how many of the two marks it copied.
   */
  async function seedUnderV322Policy(using: string, seedId: string): Promise<{ outcome: string; calls: string[] }> {
    const [{ def }] = await admin.executeRaw<{ def: string }>("SELECT pg_get_functiondef('gbrain_owner_only_marks_denied(text)'::regprocedure) AS def");
    const v322Body = /CREATE OR REPLACE FUNCTION gbrain_owner_only_marks_denied\(p_cmd TEXT\)[\s\S]*?\$fn\$;/.exec(v322.sql)?.[0];
    expect(v322Body).toBeDefined();
    await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', '-1') ON CONFLICT DO NOTHING`);
    try {
      await admin.executeRaw(v322Body!);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (${using})`);
      expect((await reader.executeRaw<{ bypass: boolean }>(`SELECT rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user`))[0]!.bypass).toBe(false);
      expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM owner_only_marks WHERE row_table = '*'`))[0]!.n).toBe('0');
      // The v322 function is fooled by the filtered policy: this is the schema the seed must not trust.
      expect((await reader.executeRaw<{ denied: boolean }>(`SELECT gbrain_owner_only_marks_denied('r') AS denied`))[0]!.denied).toBe(false);
      const target = recordingTarget();
      const outcome = await runSeed(reader as unknown as BrainEngine, target, { primaryEngine: 'postgres', seedId } as never)
        .then(() => `the seed finished with ${target.sent.owner_only_marks?.length ?? 0} mark(s) of 2`, (e: { code?: string; tables?: string[] }) => [e.code ?? String(e), ...(e.tables ?? [])].join(' '));
      return { outcome, calls: target.calls };
    } finally {
      await admin.executeRaw(def);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'pages' AND row_id = '-1'`);
    }
  }

  // Fails on the old code: a login without BYPASSRLS whose permissive policy hides the global mark read one of two marks,
  // the v322 check passed, and the seed copied the owner-only rows as open ones.
  test('a filtered marks policy on a v322 schema refuses the seed', async () => {
    expect(await seedUnderV322Policy(`row_table <> '*'`, 'seed-v322-filtered')).toEqual({ outcome: 'owner_only_marks_unreadable', calls: [] });
  }, 120_000);

  // Fails on the old code: the same, with a policy whose predicate reads another table (a row there per readable kind).
  // The v322 check looks only at whether a permissive policy exists, never at what its predicate reads.
  test('a marks policy whose predicate reads a helper table refuses the seed on a v322 schema', async () => {
    const gate = `${READER}_gate`;
    await admin.executeRaw(`CREATE TABLE ${gate} (row_table text PRIMARY KEY)`);
    try {
      await admin.executeRaw(`INSERT INTO ${gate} VALUES ('pages')`);
      await admin.executeRaw(`GRANT SELECT ON ${gate} TO ${READER}`);
      // New public tables get row-level security on this schema: the login reads the helper table in full, so only the
      // marks are limited.
      await admin.executeRaw(`CREATE POLICY ${gate}_read ON ${gate} FOR SELECT TO ${READER} USING (true)`);
      expect(await seedUnderV322Policy(`EXISTS (SELECT 1 FROM ${gate} g WHERE g.row_table = owner_only_marks.row_table)`, 'seed-v322-helper'))
        .toEqual({ outcome: 'owner_only_marks_unreadable', calls: [] });
    } finally {
      await admin.executeRaw(`DROP TABLE IF EXISTS ${gate}`);
    }
  }, 120_000);

  /**
   * The marks policy granted through a role the login is a member of, and that membership revoked by the owner once the
   * seed has checked the marks and before it reads them (`restore`: granted again right after the marks read). Postgres
   * checks role membership against the live catalog, not the read's snapshot, so the read sees the marks the revoke hides.
   * Returns what the seed did: its refusal code, or how many of the two marks it copied.
   */
  async function seedAcrossMembershipRevoke(restore: boolean): Promise<string> {
    const grantor = `${READER}_all`;
    await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', '-1') ON CONFLICT DO NOTHING`);
    await admin.executeRaw(`CREATE ROLE ${grantor} NOLOGIN`);
    try {
      await admin.executeRaw(`GRANT ${grantor} TO ${READER}`);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${grantor}`);
      expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM owner_only_marks`))[0]!.n).toBe('2');
      let checked = false;
      let revoked = false;
      let restored = false;
      const login = hooked(async (sql) => {
        if (!checked && / AS denied/.test(sql)) {
          checked = true;
          await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`);
          revoked = true;
        } else if (restore && revoked && !restored && /FROM "?owner_only_marks"? AS t/.test(sql)) {
          await admin.executeRaw(`GRANT ${grantor} TO ${READER}`);
          restored = true;
        }
      });
      const plan = { ...MARKS_ONLY, relations: [...MARKS_ONLY.relations, { relation: 'sources', key: ['id'], removable: false }] } as SeedPlan;
      const target = recordingTarget(plan);
      const outcome = await runSeed(login, target, { primaryEngine: 'postgres', seedId: `seed-member-${restore ? 'restored' : 'revoked'}` } as never)
        .then(() => `the seed finished with ${target.sent.owner_only_marks?.length ?? 0} mark(s) of 2`, (e: { code?: string }) => e.code ?? String(e));
      expect(revoked).toBe(true);
      expect(restored).toBe(restore);
      return outcome;
    } finally {
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${READER}`);
      await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`).catch(() => undefined);
      await admin.executeRaw(`DROP ROLE IF EXISTS ${grantor}`);
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'pages' AND row_id = '-1'`);
    }
  }

  test('a role membership revoked between the marks check and the marks read refuses the seed', async () => {
    expect(await seedAcrossMembershipRevoke(false)).toBe('owner_only_marks_unreadable');
  }, 120_000);

  test('a role membership revoked before the marks read and granted again after it refuses the seed', async () => {
    expect(await seedAcrossMembershipRevoke(true)).toBe('owner_only_marks_unreadable');
  }, 120_000);

  /**
   * A primary whose `gbrain_owner_only_marks_denied` is not installed (a schema before v322), with the marks filtered by
   * row-level security for the login. Runs `body`, then puts the function and the policy back.
   */
  async function withoutMarksHelper(body: () => Promise<void>): Promise<void> {
    const [{ def }] = await admin.executeRaw<{ def: string }>("SELECT pg_get_functiondef('gbrain_owner_only_marks_denied(text)'::regprocedure) AS def");
    try {
      await admin.executeRaw(`DROP FUNCTION gbrain_owner_only_marks_denied(text)`);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (row_table <> '*')`);
      expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM owner_only_marks WHERE row_table = '*'`))[0]!.n).toBe('0');
      await body();
    } finally {
      await admin.executeRaw(def);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
    }
  }

  // Fails on the old code: with no `gbrain_owner_only_marks_denied` the check answered "readable" whatever the table
  // said, so a login that row-level security filters read a partial set of marks and the seed copied it in silence.
  test('a marks table the login reads only in part refuses the seed when the denied function is not installed', async () => {
    await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('pages', '-1') ON CONFLICT DO NOTHING`);
    try {
      await withoutMarksHelper(async () => {
        const target = recordingTarget();
        const outcome = await runSeed(reader as unknown as BrainEngine, target, { primaryEngine: 'postgres', seedId: 'seed-no-helper' } as never)
          .then(() => `the seed finished with ${target.sent.owner_only_marks?.length ?? 0} mark(s) of 2`, (e: { code?: string }) => e.code);
        expect(outcome).toBe('owner_only_marks_unreadable');
        expect(target.calls).toEqual([]);
      });
    } finally {
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'pages' AND row_id = '-1'`);
    }
  }, 120_000);

  // Fails on the old code: the same check let a reconcile pass read the filtered marks, take the global mark for deleted
  // and erase it from the store.
  withAddon('a reconcile pass records a partly readable marks table unreadable when the denied function is not installed', async () => {
    await withoutMarksHelper(async () => {
      const run = await marksPassAsReader();
      try {
        expect(run.error).toBe('owner_only_marks_unreadable');
        expect(await run.closed()).toBe(true);
      } finally {
        await run.close();
      }
    });
  }, 120_000);

  // Fails on the old code: LOCK TABLE needs a privilege the login lost, so every read died with 42501 and the pass
  // never recorded the marks as unreadable; the watermark stayed valid over marks nobody read.
  withAddon('a revoked SELECT on the marks records them unreadable', async () => {
    let run: Awaited<ReturnType<typeof marksPassAsReader>> | undefined;
    try {
      run = await marksPassAsReader(async () => { await admin.executeRaw(`REVOKE SELECT ON owner_only_marks FROM ${READER}`); });
      expect(run.error).toBe('owner_only_marks_unreadable');
      expect(run.watermark()).toMatchObject({ valid: false, invalidated_reason: 'owner_only_marks_unreadable' });
      expect(await run.closed()).toBe(true);
    } finally {
      await run?.close();
      await admin.executeRaw(`GRANT SELECT ON owner_only_marks TO ${READER}`);
    }
  }, 120_000);

  // The revoke lands between two reads of one pass, after the pass has checked the marks: the read of the first interval
  // meets a table it cannot select. The pass must end without a verified result, the marks must count as unreadable and
  // the coverage watermark must not stay current over them.
  withAddon('a SELECT revoked on the marks in the middle of a pass leaves the watermark invalid', async () => {
    let run: Awaited<ReturnType<typeof marksPassAsReader>> | undefined;
    try {
      run = await marksPassAsReader(
        async () => undefined,
        async () => { await admin.executeRaw(`REVOKE SELECT ON owner_only_marks FROM ${READER}`); },
      );
      expect({ error: run.error, watermark: run.watermark(), closed: await run.closed() }).toMatchObject({ error: 'owner_only_marks_unreadable', watermark: { valid: false, invalidated_reason: 'owner_only_marks_unreadable' }, closed: true });
    } finally {
      await run?.close();
      await admin.executeRaw(`GRANT SELECT ON owner_only_marks TO ${READER}`);
    }
  }, 120_000);

  // The race the lock cannot close: a login with no SELECT takes no lock, so after its probe (and its probe inside the
  // snapshot) answer "unreadable", the owner can grant SELECT and add a restrictive policy before the read's callback runs.
  // Row-level security is planned from the current catalog, while the completeness check reads the policies in the
  // snapshot and sees only the old permissive one: the check passes and the rows come back filtered, so a mark the primary
  // keeps would read as deleted. The read must treat the unreadable state it saw as final: no mark read, none replaced.
  withAddon('a SELECT granted and a restrictive policy added after an unreadable probe never read the marks as deleted', async () => {
    const restrictive = `${POLICY}_restrict`;
    let run: Awaited<ReturnType<typeof marksPassAsReader>> | undefined;
    try {
      run = await marksPassAsReader(
        async () => undefined,
        async () => { await admin.executeRaw(`REVOKE SELECT ON owner_only_marks FROM ${READER}`); },
        async () => {
          await admin.executeRaw(`GRANT SELECT ON owner_only_marks TO ${READER}`);
          await admin.executeRaw(`CREATE POLICY ${restrictive} ON owner_only_marks AS RESTRICTIVE FOR SELECT TO ${READER} USING (row_table <> '*')`);
        },
      );
      expect({ error: run.error, repaired: run.repaired, watermark: run.watermark(), closed: await run.closed() })
        .toMatchObject({ error: 'owner_only_marks_unreadable', repaired: 0, watermark: { valid: false, invalidated_reason: 'owner_only_marks_unreadable' }, closed: true });
    } finally {
      await run?.close();
      await admin.executeRaw(`DROP POLICY IF EXISTS ${restrictive} ON owner_only_marks`);
      await admin.executeRaw(`GRANT SELECT ON owner_only_marks TO ${READER}`);
    }
  }, 120_000);

  // Fails on the old code: the lock an interval's read takes does not hold role membership, and Postgres checks
  // membership against the live catalog. A membership revoked after the interval's check and before its rows are read
  // filters every mark the policy granted through it, so the pass read the global mark as deleted and erased it from the
  // store. The rows are read in the same statement as the check again, and the marks stay unreadable instead.
  withAddon('a role membership revoked between an interval\'s marks check and its marks read leaves the marks unreadable', async () => {
    const grantor = `${READER}_all`;
    let run: Awaited<ReturnType<typeof marksPassAsReader>> | undefined;
    let revoked = false;
    await admin.executeRaw(`CREATE ROLE ${grantor} NOLOGIN`);
    try {
      await admin.executeRaw(`GRANT ${grantor} TO ${READER}`);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${grantor}`);
      expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM owner_only_marks WHERE row_table = '*'`))[0]!.n).toBe('1');
      // The first check is the pass's own; the second is the one the interval's read makes before its rows.
      run = await marksPassAsReader(undefined, undefined, undefined, async (n) => {
        if (n !== 2) return;
        await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`);
        revoked = true;
      });
      expect(revoked).toBe(true);
      expect({ error: run.error, repaired: run.repaired, closed: await run.closed() })
        .toEqual({ error: 'owner_only_marks_unreadable', repaired: 0, closed: true });
    } finally {
      await run?.close();
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${READER}`);
      await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`).catch(() => undefined);
      await admin.executeRaw(`DROP ROLE IF EXISTS ${grantor}`);
    }
  }, 120_000);

  /**
   * Two pages and two links on the primary, a Rust store seeded from them as the owner, and a reconcile pass over the links
   * as the limited login. `arm` runs after the owner's full pass (the watermark is valid then) and before the reader's pass;
   * `beforeRead` runs once, inside the read of the links' first interval, just before its rows are selected.
   * `afterCheck` runs once, after the pass's own check of the links and before the read of their first interval begins.
   * `kind` is the reader's pass: a dirty pass over the links, or a full pass over every relation.
   */
  async function linksPassAsReader(arm: (rpc: <T>(method: string, args?: Record<string, unknown>) => Promise<T>) => Promise<void>, beforeRead?: () => Promise<void>, afterCheck?: () => Promise<void>, kind: 'dirty' | 'full' = 'dirty'): Promise<{ error: string | undefined; repaired: number; stored: () => Promise<number>; watermark: () => unknown; allocators: () => unknown; close: () => Promise<void> }> {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-links-read-'));
    dirs.push(dir);
    await admin.putPage('lock-links/a', { type: 'note', title: 'A', compiled_truth: 'Page A.', timeline: '' });
    await admin.putPage('lock-links/b', { type: 'note', title: 'B', compiled_truth: 'Page B.', timeline: '' });
    await admin.putPage('lock-links/c', { type: 'note', title: 'C', compiled_truth: 'Page C.', timeline: '' });
    await admin.addLink('lock-links/a', 'lock-links/b', 'points at', 'mentions');
    await admin.addLink('lock-links/a', 'lock-links/c', 'points at', 'mentions');
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const stored = async () => (await r.rpc<{ rows: number }>('relationDigest', { relation: 'links', lo: null, hi: null })).rows;
    expect(await stored()).toBe(2);
    const base = openReadSource(reader, { pauseMs: 0 });
    let fired = false;
    // The selects of the links' rows go through the transaction: the first one is held back until `beforeRead` has run.
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[]) => {
          if (beforeRead && !fired && /FROM "links" AS t/.test(sql)) { fired = true; await beforeRead(); }
          return target.executeRaw(sql, params ?? []);
        };
      },
    });
    let checked = false;
    let afterCheckRan = false;
    const reads: ReadSource = {
      pauseMs: 0, close: () => base.close(),
      read: async <T>(fn: Parameters<typeof base.read<T>>[0], opts?: Parameters<typeof base.read<T>>[1]) => {
        if (afterCheck && checked && !afterCheckRan) { afterCheckRan = true; await afterCheck(); }
        return base.read((tx, query, marks) => fn(wrap(tx), (async (sql: string, params?: unknown[]) => {
          if (/relation_reads_complete/.test(sql)) checked = true;
          return query(sql, params);
        }) as typeof query, marks), opts);
      },
    };
    const owner = openReadSource(admin, { pauseMs: 0 });
    try { expect((await new Reconciler({ dir, reads: owner, rpc: r.rpc, follower: r.follower }).run('full')).error).toBeUndefined(); } finally { await owner.close(); }
    r.child.tick();
    await arm(r.rpc);
    const pass = await new Reconciler({ dir, reads, rpc: r.rpc, follower: r.follower }).run(kind, kind === 'full' ? undefined : ['links']);
    r.child.tick();
    if (beforeRead) expect(fired).toBe(true);
    if (afterCheck) expect(afterCheckRan).toBe(true);
    const watermark = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    const allocators = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).allocators;
    return { error: pass.error, repaired: pass.repaired_by_relation.links ?? 0, stored, watermark, allocators, close: async () => { await reads.close(); await r.close(); } };
  }

  /** Replaces the permissive policy `beforeAll` gave the limited login on the links: `using` for the roles in `to`. */
  async function limitLinks(using: string, to = READER): Promise<void> {
    await admin.executeRaw(`ALTER POLICY ${READER}_read ON links TO ${to} USING (${using})`);
  }

  async function resetLinks(): Promise<void> {
    await admin.executeRaw(`ALTER POLICY ${READER}_read ON links TO ${READER} USING (true)`);
    await admin.executeRaw(`DELETE FROM pages WHERE slug LIKE 'lock-links/%'`);
  }

  // Fails on the old code: only the marks had a complete-read check, so a login whose row-level security started hiding a
  // link after the seed read that link as deleted, and the pass erased it from the store.
  withAddon('a link that row-level security hides from the reconcile login is never removed from the store', async () => {
    let run: Awaited<ReturnType<typeof linksPassAsReader>> | undefined;
    try {
      run = await linksPassAsReader(async () => {
        const [first] = await admin.executeRaw<{ id: number }>('SELECT min(id) AS id FROM links');
        await limitLinks(`id <> ${first!.id}`);
      });
      expect((await reader.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links'))[0]!.n).toBe('1');
      expect({ error: run.error, repaired: run.repaired, stored: await run.stored(), watermark: run.watermark() })
        .toMatchObject({ error: 'reads_limited', repaired: 0, stored: 2, watermark: { valid: false, invalidated_reason: 'reads_limited' } });
    } finally {
      await run?.close();
      await resetLinks();
    }
  }, 120_000);

  // Fails on the old code: the check that passed was a statement of its own, and Postgres checks role membership against the
  // live catalog. A membership revoked after it and before the links' rows are selected hid every link the policy granted
  // through it, so the pass read them as deleted and erased them from the store.
  withAddon('a role membership revoked between the links check and the links read never removes a link', async () => {
    const grantor = `${READER}_links_all`;
    let run: Awaited<ReturnType<typeof linksPassAsReader>> | undefined;
    await admin.executeRaw(`CREATE ROLE ${grantor} NOLOGIN`);
    try {
      run = await linksPassAsReader(async () => {
        await admin.executeRaw(`GRANT ${grantor} TO ${READER}`);
        await limitLinks('true', grantor);
        expect((await reader.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links'))[0]!.n).toBe('2');
      }, async () => { await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`); });
      expect({ error: run.error, repaired: run.repaired, stored: await run.stored(), watermark: run.watermark() })
        .toMatchObject({ error: 'reads_limited', repaired: 0, stored: 2, watermark: { valid: false, invalidated_reason: 'reads_limited' } });
    } finally {
      await run?.close();
      await resetLinks();
      await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`).catch(() => undefined);
      await admin.executeRaw(`DROP ROLE IF EXISTS ${grantor}`);
    }
  }, 120_000);

  // Fails on the old code: the SELECT was withdrawn after the pass's own check, so Postgres refused the interval's statement with
  // 42501 before its guard could answer. The generic error handler skipped the restore but never told the child, and the
  // watermark stayed valid over links this pass could not read. A refused read is a limited read now.
  withAddon('a SELECT revoked on the links between the check and the read records them limited and leaves the watermark invalid', async () => {
    let run: Awaited<ReturnType<typeof linksPassAsReader>> | undefined;
    try {
      run = await linksPassAsReader(async () => undefined, undefined, async () => { await admin.executeRaw(`REVOKE SELECT ON links FROM ${READER}`); });
      expect({ error: run.error, repaired: run.repaired, stored: await run.stored(), watermark: run.watermark() })
        .toMatchObject({ error: 'reads_limited', repaired: 0, stored: 2, watermark: { valid: false, invalidated_reason: 'reads_limited' } });
    } finally {
      await run?.close();
      await admin.executeRaw(`GRANT SELECT ON links TO ${READER}`);
      await resetLinks();
    }
  }, 120_000);

  // Fails on the old code: a full pass that skipped the links left their highest id out of the maxima it sent, the store read the
  // missing maximum as an empty table, and a failed allocator check was overwritten by a passing one.
  withAddon('a full pass that skips the links keeps an earlier failed allocator check', async () => {
    let run: Awaited<ReturnType<typeof linksPassAsReader>> | undefined;
    try {
      run = await linksPassAsReader(async (rpc) => {
        // A counter that is not past the primary's highest link id: the check fails. Then the login loses one link.
        await rpc('allocatorCheck', { primaryMax: { links: '1000000' } });
        const [first] = await admin.executeRaw<{ id: number }>('SELECT min(id) AS id FROM links');
        await limitLinks(`id <> ${first!.id}`);
      }, undefined, undefined, 'full');
      expect({ error: run.error, stored: await run.stored(), allocators: run.allocators() })
        .toMatchObject({ error: 'reads_limited', stored: 2, allocators: { verified: false } });
    } finally {
      await run?.close();
      await resetLinks();
    }
  }, 120_000);

  // Fails on the old code: only the marks were locked before the read's snapshot. A policy change on the links committed after the
  // snapshot and before the rows were planned, the guard read the old permissive policy, the rows came back filtered, and the pass
  // erased the links the primary keeps. The links are locked before the snapshot now, so the change waits for the read.
  withAddon('a policy change on the links waits for the interval read and never removes a link', async () => {
    let run: Awaited<ReturnType<typeof linksPassAsReader>> | undefined;
    let altered: Promise<unknown> | null = null;
    try {
      run = await linksPassAsReader(async () => undefined, async () => {
        altered = admin.executeRaw(`ALTER POLICY ${READER}_read ON links USING (false)`);
        altered.catch(() => undefined);
        await new Promise((resolve) => setTimeout(resolve, RACE_MS));
      });
      await altered;
      expect(altered).not.toBeNull();
      expect({ error: run.error, repaired: run.repaired, stored: await run.stored(), watermark: run.watermark() })
        .toMatchObject({ error: undefined, repaired: 0, stored: 2, watermark: { valid: true } });
      // The change took effect once the read's transaction ended: the login now reads no link.
      expect((await reader.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links'))[0]!.n).toBe('0');
    } finally {
      await run?.close();
      await resetLinks();
    }
  }, 120_000);

  // The follower reads a changed mark by key with the follower's own login. A login that row-level security filters reads
  // no row for a mark the primary keeps, which looks like a delete: the apply would remove the mark from the store and
  // open the pages it hides. The follower must send no apply for the marks, and leave the watermark invalid for them.
  withAddon('a mark the follower login cannot see is never removed from the store by a follow batch', async () => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-follow-'));
    dirs.push(dir);
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const closed = async () => (await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).closed;
    const watermark = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    try {
      expect(await closed()).toBe(true);
      // A full pass as the owner first, so the watermark is valid and the reason the follower gives is the one it keeps.
      const owner = openReadSource(admin, { pauseMs: 0 });
      try { expect((await new Reconciler({ dir, reads: owner, rpc: r.rpc, follower: r.follower }).run('full')).error).toBeUndefined(); } finally { await owner.close(); }
      r.child.tick();
      expect(watermark()).toMatchObject({ valid: true });
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (row_table <> '*')`);
      expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM owner_only_marks WHERE row_table = '*'`))[0]!.n).toBe('0');
      asReader.publish({ seq: 1, committed_at: Date.now(), items: [{ kind: 'rows', relation: 'owner_only_marks', selector: { row_table: '*', row_id: 'unguarded' }, before_keys: [['*', 'unguarded']] }] });
      await asReader.settle();
      await r.rpc('state');
      r.child.tick();
      expect({ closed: await closed(), watermark: watermark() }).toMatchObject({ closed: true, watermark: { valid: false, invalidated_reason: 'owner_only_marks_unreadable' } });
    } finally {
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      await reads.close();
      await r.close();
    }
  }, 120_000);

  // Fails on the old code: the follower checked the marks in a statement of its own, then read them by key. Postgres checks
  // role membership against the live catalog, so a membership revoked between the two filtered the read, the global mark
  // read as deleted and the apply removed it from the store. The rows are read in the same statement as the check again.
  withAddon('a role membership revoked between the follower\'s marks check and its marks read never removes a mark', async () => {
    const grantor = `${READER}_all`;
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-follow-revoke-'));
    dirs.push(dir);
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const base = openReadSource(reader, { pauseMs: 0 });
    let revoked = false;
    // After the follower's own check of the marks, and before its read of them, the membership the policy reads through goes.
    const reads: ReadSource = {
      pauseMs: 0, close: () => base.close(),
      read: async <T>(fn: Parameters<typeof base.read<T>>[0]) => base.read(async (tx, query, marks) => fn(tx, (async (sql: string, params?: unknown[]) => {
        const rows = await query(sql, params);
        if (!revoked && /gbrain_owner_only_marks_denied\('r'\)/.test(sql)) { await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`); revoked = true; }
        return rows;
      }) as typeof query, marks)),
    };
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const closed = async () => (await (r.store as unknown as RustStore).brain.ownerOnlyMarkState()).closed;
    const watermark = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    await admin.executeRaw(`CREATE ROLE ${grantor} NOLOGIN`);
    try {
      expect(await closed()).toBe(true);
      const owner = openReadSource(admin, { pauseMs: 0 });
      try { expect((await new Reconciler({ dir, reads: owner, rpc: r.rpc, follower: r.follower }).run('full')).error).toBeUndefined(); } finally { await owner.close(); }
      r.child.tick();
      expect(watermark()).toMatchObject({ valid: true });
      await admin.executeRaw(`GRANT ${grantor} TO ${READER}`);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${grantor}`);
      expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM owner_only_marks WHERE row_table = '*'`))[0]!.n).toBe('1');
      asReader.publish({ seq: 1, committed_at: Date.now(), items: [{ kind: 'rows', relation: 'owner_only_marks', selector: { row_table: '*', row_id: 'unguarded' }, before_keys: [['*', 'unguarded']] }] });
      await asReader.settle();
      await r.rpc('state');
      r.child.tick();
      expect(revoked).toBe(true);
      expect({ closed: await closed(), watermark: watermark() }).toMatchObject({ closed: true, watermark: { valid: false, invalidated_reason: 'owner_only_marks_unreadable' } });
    } finally {
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks TO ${READER}`);
      await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`).catch(() => undefined);
      await admin.executeRaw(`DROP ROLE IF EXISTS ${grantor}`);
      await reads.close();
      await r.close();
    }
  }, 120_000);

  // The primary becomes owner-only held after an unheld seed, and the mark that does it is one the follower login cannot read.
  // The held flag is a catalog comment the login reads whatever its policy says, so the follow must copy it even though it
  // cannot copy the mark, and the row the mark hides must stop showing in the copy until a pass reads the marks in full.
  // The second and third cases name no whole mark: the copy is held, the marks dirty, and the whole marks table is closed
  // (every row a mark could protect is hidden) until a pass reads every mark.
  withAddon.each([
    ['a batch that names the mark', (id: number) => ({ kind: 'rows', relation: 'owner_only_marks', selector: { row_table: 'facts', row_id: String(id) }, before_keys: null })],
    ['a batch that names only the table', () => ({ kind: 'rows', relation: 'owner_only_marks', selector: { row_table: 'facts' }, before_keys: null })],
    ['a batch that invalidates the whole table', () => ({ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' })],
  ] as const)('a primary held after an unheld seed holds the copy, and %s hides the row of a mark the follower cannot read', async (_name, item) => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-held-'));
    dirs.push(dir);
    await admin.executeRaw(`DELETE FROM owner_only_marks`);
    await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
    await admin.putPage('people/held-example', { type: 'person', title: 'Held Example', compiled_truth: 'Held example page.', timeline: '' });
    const { id } = await admin.insertFact({ fact: 'Held example fact', entity_slug: 'people/held-example', source: 'mcp:remember' }, { source_id: 'default' });
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const brain = (r.store as unknown as RustStore).brain;
    const shown = async () => (await brain.listFactsByEntity({
      sourceId: 'default', entitySlug: 'people/held-example', activeOnly: false, limit: 10,
      excludePrivate: { honorAliases: true, entityPrivacy: true, ownerOnly: 'fn' },
    })).map((f: { fact: string }) => f.fact);
    const watermark = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    try {
      expect({ held: (await brain.ownerOnlyMarkState()).held, shown: await shown() }).toEqual({ held: false, shown: ['Held example fact'] });
      // A full pass first, so the watermark is valid and the reason the follower gives is the one it keeps.
      expect((await r.reconciler.run('full')).error).toBeUndefined();
      r.child.tick();
      expect(watermark()).toMatchObject({ valid: true });
      // The primary holds now, with a mark on the fact that this login's policy hides.
      await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1)`, [String(id)]);
      await admin.executeRaw(`SELECT gbrain_owner_only_hold()`);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (false)`);
      expect((await reader.executeRaw<{ held: boolean; n: string }>(`SELECT gbrain_owner_only_held() AS held, (SELECT count(*)::text FROM owner_only_marks) AS n`))[0]).toEqual({ held: true, n: '0' });
      asReader.publish({ seq: 1, committed_at: Date.now(), items: [item(id) as never] });
      await asReader.settle();
      await r.rpc('state');
      r.child.tick();
      expect({ held: (await brain.ownerOnlyMarkState()).held, shown: await shown() }).toMatchObject({ held: true, shown: [] });
      expect(watermark()).toMatchObject({ valid: false });
      // A pass that reads every mark repairs the copy: the mark is the primary's own, and the watermark is valid again.
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      const pass = await r.reconciler.run('full');
      r.child.tick();
      expect({ error: pass.error, held: (await brain.ownerOnlyMarkState()).held, shown: await shown(), watermark: watermark() })
        .toMatchObject({ error: undefined, held: true, shown: [], watermark: { valid: true } });
    } finally {
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'facts'`);
      await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
      await admin.executeRaw(`DELETE FROM facts WHERE entity_slug = 'people/held-example'`);
      await admin.executeRaw(`DELETE FROM pages WHERE slug = 'people/held-example'`);
      await reads.close();
      await r.close();
    }
  }, 120_000);

  // A production write (a page, fact, take or timeline delete, a source update) invalidates the whole marks table without naming a
  // mark, because its trigger marks rows its arguments do not name. The copy cannot tell which rows the primary now protects, so it
  // closes the whole marks table: every row a mark could protect is hidden, whether or not the follower login reads the marks. A pass
  // whose login reads only some marks leaves it closed (it deletes nothing it cannot see); a pass that reads every mark reopens
  // the rows the primary does not mark and keeps the ones it does.
  withAddon('a batch that invalidates the whole marks table closes it until a pass reads every mark', async () => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-whole-'));
    dirs.push(dir);
    await admin.executeRaw(`DELETE FROM owner_only_marks`);
    await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
    await admin.putPage('people/whole-example', { type: 'person', title: 'Whole Example', compiled_truth: 'Whole example page.', timeline: '' });
    const { id } = await admin.insertFact({ fact: 'Marked example fact', entity_slug: 'people/whole-example', source: 'mcp:remember' }, { source_id: 'default' });
    await admin.insertFact({ fact: 'Open example fact', entity_slug: 'people/whole-example', source: 'mcp:remember' }, { source_id: 'default' });
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const brain = (r.store as unknown as RustStore).brain;
    const shown = async () => (await brain.listFactsByEntity({
      sourceId: 'default', entitySlug: 'people/whole-example', activeOnly: false, limit: 10,
      excludePrivate: { honorAliases: true, entityPrivacy: true, ownerOnly: 'fn' },
    })).map((f: { fact: string }) => f.fact).sort();
    const watermark = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    try {
      expect(await shown()).toEqual(['Marked example fact', 'Open example fact']);
      expect((await r.reconciler.run('full')).error).toBeUndefined();
      r.child.tick();
      expect(watermark()).toMatchObject({ valid: true });
      // A primary that never held owner-only data protects nothing: the whole table going dirty hides no row.
      asReader.publish({ seq: 1, committed_at: Date.now(), items: [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }] });
      await asReader.settle();
      await r.rpc('state');
      expect({ held: (await brain.ownerOnlyMarkState()).held, shown: await shown() }).toEqual({ held: false, shown: ['Marked example fact', 'Open example fact'] });
      // The primary holds now and marks one fact, and a write publishes the whole table.
      await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1)`, [String(id)]);
      await admin.executeRaw(`SELECT gbrain_owner_only_hold()`);
      asReader.publish({ seq: 2, committed_at: Date.now(), items: [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }] });
      await asReader.settle();
      await r.rpc('state');
      r.child.tick();
      expect({ held: (await brain.ownerOnlyMarkState()).held, shown: await shown(), watermark: watermark() }).toMatchObject({ held: true, shown: [], watermark: { valid: false } });
      // A fact the copy stores after the close, while the marks stay unreadable, is hidden too: the closure covers rows
      // the store did not hold when it closed, not only the rows it held then.
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (false)`);
      const later = await admin.insertFact({ fact: 'Later example fact', entity_slug: 'people/whole-example', source: 'mcp:remember' }, { source_id: 'default' });
      asReader.publish({ seq: 3, committed_at: Date.now(), items: [{ kind: 'rows', relation: 'facts', selector: { id: String(later.id) }, before_keys: null }] });
      await asReader.settle();
      await r.rpc('state');
      expect(await shown()).toEqual([]);
      // A pass whose login reads no mark leaves it closed: it deletes nothing it cannot see, and the watermark stays invalid.
      const limited = await new Reconciler({ dir, reads, rpc: r.rpc, follower: r.follower }).run('dirty', ['owner_only_marks']);
      r.child.tick();
      expect({ error: limited.error, shown: await shown(), watermark: watermark() }).toMatchObject({ error: 'owner_only_marks_unreadable', shown: [], watermark: { valid: false } });
      // A pass that reads every mark reopens what the primary does not mark, the later fact included.
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      const pass = await r.reconciler.run('full');
      r.child.tick();
      expect({ error: pass.error, shown: await shown(), watermark: watermark() }).toMatchObject({ error: undefined, shown: ['Later example fact', 'Open example fact'], watermark: { valid: true } });
    } finally {
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'facts'`);
      await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
      await admin.executeRaw(`DELETE FROM facts WHERE entity_slug = 'people/whole-example'`);
      await admin.executeRaw(`DELETE FROM pages WHERE slug = 'people/whole-example'`);
      await reads.close();
      await r.close();
    }
  }, 120_000);

  // Fails on the old code: the closure mark sorts before every row mark, so the first interval of a marks walk deleted it as an
  // extra row, and a walk stopped after that interval (the login lost the marks, or a later interval failed) left the rows the
  // later intervals carry open in the copy. The closure stays until a walk that read every interval after it was stored ends;
  // a whole-table batch published during a walk closes the table again, and that walk does not reopen it.
  withAddon('an interrupted or overtaken walk of the marks keeps the closure', async () => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-walk-'));
    dirs.push(dir);
    await admin.executeRaw(`DELETE FROM owner_only_marks`);
    await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
    await admin.putPage('people/walk-example', { type: 'person', title: 'Walk Example', compiled_truth: 'Walk example page.', timeline: '' });
    const a = await admin.insertFact({ fact: 'First marked example fact', entity_slug: 'people/walk-example', source: 'mcp:remember' }, { source_id: 'default' });
    const b = await admin.insertFact({ fact: 'Second marked example fact', entity_slug: 'people/walk-example', source: 'mcp:remember' }, { source_id: 'default' });
    await admin.insertFact({ fact: 'Open example fact', entity_slug: 'people/walk-example', source: 'mcp:remember' }, { source_id: 'default' });
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const passReads = openReadSource(reader, { pauseMs: 0 });
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const brain = (r.store as unknown as RustStore).brain;
    const shown = async () => (await brain.listFactsByEntity({
      sourceId: 'default', entitySlug: 'people/walk-example', activeOnly: false, limit: 10,
      excludePrivate: { honorAliases: true, entityPrivacy: true, ownerOnly: 'fn' },
    })).map((f: { fact: string }) => f.fact).sort();
    const watermark = () => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    /** The child's rpc, with `after` run once, right after the first marks interval is rewritten. */
    const afterFirstMarks = (after: () => Promise<void>) => {
      let done = false;
      return async <T,>(method: string, args?: Record<string, unknown>): Promise<T> => {
        const value = await r.rpc<T>(method, args);
        if (!done && method === 'replaceInterval' && args?.relation === 'owner_only_marks') { done = true; await after(); }
        return value;
      };
    };
    try {
      expect((await r.reconciler.run('full')).error).toBeUndefined();
      // The primary holds and marks both facts, and a write publishes the whole table: the copy closes.
      await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1), ('facts', $2)`, [String(a.id), String(b.id)]);
      await admin.executeRaw(`SELECT gbrain_owner_only_hold()`);
      asReader.publish({ seq: 1, committed_at: Date.now(), items: [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }] });
      await asReader.settle();
      await r.rpc('state');
      expect(await shown()).toEqual([]);
      // A walk one mark per interval, whose login loses the marks after the first interval: it stops, and the copy stays closed.
      const stopped = await new Reconciler({ dir, reads: passReads, intervalRows: 1, follower: r.follower,
        rpc: afterFirstMarks(async () => { await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (false)`); }) }).run('dirty', ['owner_only_marks']);
      r.child.tick();
      expect({ error: stopped.error, shown: await shown(), watermark: watermark() }).toMatchObject({ error: expect.any(String), shown: [], watermark: { valid: false } });
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      // A walk overtaken by a new whole-table batch after its first interval: it ends, and the newer closure keeps the copy closed.
      const overtaken = await new Reconciler({ dir, reads: passReads, intervalRows: 1, follower: r.follower,
        rpc: afterFirstMarks(async () => {
          asReader.publish({ seq: 2, committed_at: Date.now(), items: [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }] });
          await asReader.settle();
          await r.rpc('state');
        }) }).run('dirty', ['owner_only_marks']);
      r.child.tick();
      expect({ error: overtaken.error, shown: await shown() }).toEqual({ error: undefined, shown: [] });
      // A complete walk started after the last closure reopens only what the primary does not mark.
      const pass = await r.reconciler.run('full');
      r.child.tick();
      expect({ error: pass.error, shown: await shown(), watermark: watermark() }).toMatchObject({ error: undefined, shown: ['Open example fact'], watermark: { valid: true } });
    } finally {
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'facts'`);
      await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
      await admin.executeRaw(`DELETE FROM facts WHERE entity_slug = 'people/walk-example'`);
      await admin.executeRaw(`DELETE FROM pages WHERE slug = 'people/walk-example'`);
      await passReads.close();
      await reads.close();
      await r.close();
    }
  }, 120_000);

  // Fails on the old code: the guard read the sources (an owner-only source this login reads) in the same statement as the held
  // flag, so a login without SELECT on the sources was refused (42501), the follower sent no closure, and a whole-table batch left
  // a fact the primary now marks open in the copy. The flag and the marks table are read from the catalog first; a held primary
  // closes at once, and a primary that is not held but whose sources this login cannot read is treated as guarded.
  withAddon.each([
    ['held', true],
    ['not held', false],
  ] as const)('a %s primary closes the marks for a login that cannot read the sources', async (_name, held) => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-nosources-'));
    dirs.push(dir);
    await admin.executeRaw(`DELETE FROM owner_only_marks`);
    await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
    await admin.putPage('people/nosources-example', { type: 'person', title: 'No Sources Example', compiled_truth: 'No sources example page.', timeline: '' });
    const { id } = await admin.insertFact({ fact: 'Marked example fact', entity_slug: 'people/nosources-example', source: 'mcp:remember' }, { source_id: 'default' });
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const brain = (r.store as unknown as RustStore).brain;
    const shown = async () => (await brain.listFactsByEntity({
      sourceId: 'default', entitySlug: 'people/nosources-example', activeOnly: false, limit: 10,
      excludePrivate: { honorAliases: true, entityPrivacy: true, ownerOnly: 'fn' },
    })).map((f: { fact: string }) => f.fact).sort();
    try {
      expect((await r.reconciler.run('full')).error).toBeUndefined();
      expect(await shown()).toEqual(['Marked example fact']);
      await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1)`, [String(id)]);
      if (held) await admin.executeRaw(`SELECT gbrain_owner_only_hold()`);
      await admin.executeRaw(`REVOKE SELECT ON sources FROM ${READER}`);
      asReader.publish({ seq: 1, committed_at: Date.now(), items: [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }] });
      await asReader.settle();
      await r.rpc('state');
      expect(await shown()).toEqual([]);
    } finally {
      await admin.executeRaw(`GRANT SELECT ON sources TO ${READER}`);
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'facts'`);
      await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
      await admin.executeRaw(`DELETE FROM facts WHERE entity_slug = 'people/nosources-example'`);
      await admin.executeRaw(`DELETE FROM pages WHERE slug = 'people/nosources-example'`);
      await reads.close();
      await r.close();
    }
  }, 120_000);

  // Fails on the old code: the pass that removed the closure counted it as an extra row it repaired, so a routine write on a held
  // brain (any whole-table batch) booked a repair, and a missed follower write, against the writer-coverage readiness check.
  withAddon('removing the closure is not counted as a repaired row', async () => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-marks-count-'));
    dirs.push(dir);
    await admin.executeRaw(`DELETE FROM owner_only_marks`);
    await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
    await admin.putPage('people/count-example', { type: 'person', title: 'Count Example', compiled_truth: 'Count example page.', timeline: '' });
    const { id } = await admin.insertFact({ fact: 'Marked example fact', entity_slug: 'people/count-example', source: 'mcp:remember' }, { source_id: 'default' });
    await admin.insertFact({ fact: 'Open example fact', entity_slug: 'people/count-example', source: 'mcp:remember' }, { source_id: 'default' });
    await admin.executeRaw(`INSERT INTO owner_only_marks (row_table, row_id) VALUES ('facts', $1)`, [String(id)]);
    await admin.executeRaw(`SELECT gbrain_owner_only_hold()`);
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const brain = (r.store as unknown as RustStore).brain;
    const shown = async () => (await brain.listFactsByEntity({
      sourceId: 'default', entitySlug: 'people/count-example', activeOnly: false, limit: 10,
      excludePrivate: { honorAliases: true, entityPrivacy: true, ownerOnly: 'fn' },
    })).map((f: { fact: string }) => f.fact).sort();
    try {
      expect((await r.reconciler.run('full')).error).toBeUndefined();
      expect(await shown()).toEqual(['Open example fact']);
      asReader.publish({ seq: 1, committed_at: Date.now(), items: [{ kind: 'relation', relation: 'owner_only_marks', reason: 'relation_level' }] });
      await asReader.settle();
      await r.rpc('state');
      expect(await shown()).toEqual([]);
      const pass = await r.reconciler.run('full');
      expect({ error: pass.error, shown: await shown(), repaired: pass.repaired_by_relation.owner_only_marks ?? 0, misses: pass.follower_misses })
        .toEqual({ error: undefined, shown: ['Open example fact'], repaired: 0, misses: 0 });
    } finally {
      await admin.executeRaw(`DELETE FROM owner_only_marks WHERE row_table = 'facts'`);
      await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
      await admin.executeRaw(`DELETE FROM facts WHERE entity_slug = 'people/count-example'`);
      await admin.executeRaw(`DELETE FROM pages WHERE slug = 'people/count-example'`);
      await reads.close();
      await r.close();
    }
  }, 120_000);

  // Fails on the old code: a relation the login's reads are limited on was skipped before the held flag was copied, so with the
  // sources and the marks both limited, nothing carried the hold into the copy (the flag is a catalog comment no row shows) and
  // the copy kept showing what the primary holds back. A positive hold is copied whether or not the rows are readable.
  withAddon.each([
    ['a full pass', 'full', undefined],
    ['a dirty pass over the sources', 'dirty', ['sources']],
    ['a dirty pass over the marks', 'dirty', ['owner_only_marks']],
  ] as const)('%s copies a privacy hold when the sources and the marks are both limited for the login', async (_name, kind, only) => {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-hold-limited-'));
    dirs.push(dir);
    await admin.executeRaw(`DELETE FROM owner_only_marks`);
    await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const brain = (r.store as unknown as RustStore).brain;
    try {
      expect((await brain.ownerOnlyMarkState()).held).toBe(false);
      // The primary holds now, and this login reads none of the sources and none of the marks.
      await admin.executeRaw(`SELECT gbrain_owner_only_hold()`);
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (false)`);
      await admin.executeRaw(`ALTER POLICY ${READER}_read ON sources USING (false)`);
      expect((await reader.executeRaw<{ held: boolean; marks: string; sources: string }>(`SELECT gbrain_owner_only_held() AS held, (SELECT count(*)::text FROM owner_only_marks) AS marks, (SELECT count(*)::text FROM sources) AS sources`))[0])
        .toEqual({ held: true, marks: '0', sources: '0' });
      const pass = await new Reconciler({ dir, reads, rpc: r.rpc, follower: r.follower }).run(kind, only ? [...only] : undefined);
      expect({ held: (await brain.ownerOnlyMarkState()).held, repaired: pass.repaired_by_relation.owner_only_marks ?? 0 }).toEqual({ held: true, repaired: 1 });
    } finally {
      await admin.executeRaw(`ALTER POLICY ${POLICY} ON owner_only_marks USING (true)`);
      await admin.executeRaw(`ALTER POLICY ${READER}_read ON sources USING (true)`);
      await admin.executeRaw(`COMMENT ON TABLE owner_only_marks IS NULL`);
      await reads.close();
      await r.close();
    }
  }, 120_000);

  /** The seed's plan and a store that records what it was sent, for tests that need no addon. */
  function recordingTarget(plan: SeedPlan = MARKS_ONLY): SeedTarget & { sent: Record<string, SeedRow[]>; calls: string[]; close(): Promise<void> } {
    const sent: Record<string, SeedRow[]> = {};
    const calls: string[] = [];
    return {
      sent, calls,
      async seedPlan() { return plan; },
      async holdOwnerOnly() { calls.push('holdOwnerOnly'); return true; },
      async importRelation(_seedId, relation, rows) {
        calls.push(`importRelation:${relation}`);
        (sent[relation] ??= []).push(...rows);
        return { imported: rows.length, skipped: 0, dropped: 0, unmapped_columns: [], losses: {} } as never;
      },
      async close() {},
    };
  }

  /** The login's engine with a hook after each statement of its seed transaction (`after`), and every statement logged. */
  function hooked(after: (sql: string) => Promise<void>, log: string[] = []): BrainEngine {
    const wrap = (tx: BrainEngine): BrainEngine => new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'executeRaw') { const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v; }
        return async (sql: string, params?: unknown[]) => {
          log.push(sql);
          const rows = await target.executeRaw(sql, params ?? []);
          await after(sql);
          return rows;
        };
      },
    });
    return new Proxy(reader as unknown as BrainEngine, {
      get(target, prop, receiver) {
        if (prop === 'transaction') return <T>(fn: (tx: BrainEngine) => Promise<T>) => target.transaction((tx) => fn(wrap(tx)));
        const v = Reflect.get(target, prop, receiver); return typeof v === 'function' ? v.bind(target) : v;
      },
    });
  }

  const addInput = () => admin.executeRaw(`INSERT INTO derivation_inputs (derived_table, derived_id, input_table, input_id) VALUES ('pages', '1', 'pages', '2')`);

  // Fails on the old code: derivation_inputs is not copied, so the gap count reads it as the login; a filtered policy
  // makes that 0 and the swap check passes while the store shows derived pages the primary hides.
  test('a filtered derivation_inputs policy refuses the seed', async () => {
    await addInput();
    await admin.executeRaw(`ALTER POLICY ${READER}_read ON derivation_inputs USING (false)`);
    expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM derivation_inputs`))[0]!.n).toBe('0');
    const target = recordingTarget();
    const error = await runSeed(reader as unknown as BrainEngine, target, { primaryEngine: 'postgres', seedId: 'seed-filtered' } as never).then(() => 'the seed finished', (e) => e);
    expect(error).toMatchObject({ code: 'seed_reads_limited', tables: ['public.derivation_inputs'], role: READER, schema: 'public', outcome: 'none' });
    expect(target.calls).toEqual([]);
  }, 120_000);

  /**
   * The derivation_inputs policy granted through a role the login is a member of, and that membership revoked once the
   * seed has made its last check, before its gap count (`restore`: granted again right after that count). Postgres checks
   * role membership against the live catalog, so the count would read the hidden rows as no gap at all.
   */
  async function seedAcrossInputsRevoke(restore: boolean): Promise<unknown> {
    const grantor = `${READER}_inputs`;
    await addInput();
    await admin.executeRaw(`CREATE ROLE ${grantor} NOLOGIN`);
    try {
      await admin.executeRaw(`GRANT ${grantor} TO ${READER}`);
      await admin.executeRaw(`ALTER POLICY ${READER}_read ON derivation_inputs TO ${grantor}`);
      expect((await reader.executeRaw<{ n: string }>(`SELECT count(*)::text AS n FROM derivation_inputs`))[0]!.n).toBe('1');
      let checks = 0;
      let revoked = false;
      let restored = false;
      const login = hooked(async (sql) => {
        // The marks check runs once before the copy and once after the last complete-read check.
        if (!revoked && /::text AS denied$/.test(sql) && ++checks === 2) {
          await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`);
          revoked = true;
        } else if (restore && revoked && !restored && /count\(\*\)/.test(sql) && sql.includes('derivation_inputs')) {
          await admin.executeRaw(`GRANT ${grantor} TO ${READER}`);
          restored = true;
        }
      });
      const outcome = await runSeed(login, recordingTarget(), { primaryEngine: 'postgres', seedId: `seed-inputs-${restore ? 'restored' : 'revoked'}` } as never)
        .then((record: { unseeded_gap_rows: Record<string, number> }) => `the seed finished with ${record.unseeded_gap_rows.derivation_inputs} derivation_inputs gap row(s) of 1`, (e) => e);
      expect(revoked).toBe(true);
      expect(restored).toBe(restore);
      return outcome;
    } finally {
      await admin.executeRaw(`ALTER POLICY ${READER}_read ON derivation_inputs TO ${READER}`);
      await admin.executeRaw(`REVOKE ${grantor} FROM ${READER}`).catch(() => undefined);
      await admin.executeRaw(`DROP ROLE IF EXISTS ${grantor}`);
    }
  }

  // Fails on the old code: the complete-read check ran in a statement of its own, so a membership revoked after it hid
  // derivation_inputs from the gap count, and the seed recorded no gap where the primary still had one.
  test('a role membership revoked between the complete-read check and the gap count refuses the seed', async () => {
    expect(await seedAcrossInputsRevoke(false)).toEqual(expect.objectContaining({ code: 'seed_reads_limited', tables: ['public.derivation_inputs'], outcome: 'partial' }));
  }, 120_000);

  test('a role membership revoked before the gap count and granted again after it refuses the seed', async () => {
    expect(await seedAcrossInputsRevoke(true)).toEqual(expect.objectContaining({ code: 'seed_reads_limited', outcome: 'partial' }));
  }, 120_000);

  // Fails on the old code: no SELECT on a table the seed counts ended in a raw 42501 from the middle of the gap count.
  test('a table the login cannot select is refused without a lock attempt on it', async () => {
    await addInput();
    await admin.executeRaw(`REVOKE SELECT ON derivation_inputs FROM ${READER}`);
    const log: string[] = [];
    const target = recordingTarget();
    const error = await runSeed(hooked(async () => undefined, log), target, { primaryEngine: 'postgres', seedId: 'seed-no-select' } as never).then(() => 'the seed finished', (e) => e);
    expect(error).toMatchObject({ code: 'seed_reads_limited', tables: ['public.derivation_inputs'], outcome: 'none' });
    expect(log.filter((sql) => /^LOCK TABLE /.test(sql)).some((sql) => sql.includes('derivation_inputs'))).toBe(false);
    expect(target.calls).toEqual([]);
  }, 120_000);

  // Fails on the old code: only the marks are locked before the snapshot, so the owner's ALTER POLICY on derivation_inputs
  // commits while the seed runs and the seed's gap count reads 0 under the new policy. Every wait here is bounded.
  test('a policy change on a table the seed reads waits for the seed and never yields a zero gap', async () => {
    await addInput();
    const log: string[] = [];
    let attempt: Promise<unknown> | null = null;
    // Pause right after the snapshot: the first statement that fixes it has just run. A second connection then asks to
    // tighten the policy, with a short lock timeout so a wait the seed causes ends in an error instead of a hang.
    const login = hooked(async (sql) => {
      if (sql !== DIGEST_SESSION_SETTINGS || attempt) return;
      attempt = admin.transaction(async (tx) => {
        await tx.executeRaw(`SET LOCAL lock_timeout = '300ms'`);
        await tx.executeRaw(`ALTER POLICY ${READER}_read ON derivation_inputs USING (false)`);
      });
      attempt.catch(() => undefined);
      await Promise.race([attempt.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 10_000))]);
    }, log);
    const record = await runSeed(login, recordingTarget(), { primaryEngine: 'postgres', seedId: 'seed-barrier' } as never);
    expect(attempt).not.toBeNull();
    const outcome = await Promise.race([
      attempt!.then(() => 'committed', (e: { code?: string }) => `refused:${e.code}`),
      new Promise<string>((resolve) => setTimeout(() => resolve('hung'), 10_000)),
    ]);
    // The change waited for the seed's locks and gave up; it never committed under the seed.
    expect(outcome).toBe('refused:55P03');
    expect(record.unseeded_gap_rows.derivation_inputs).toBe(1);
    expect(record.unseeded_gap_rows_total).toBeGreaterThan(0);
    // With the seed done, the same change goes through.
    await admin.executeRaw(`ALTER POLICY ${READER}_read ON derivation_inputs USING (false)`);
  }, 120_000);

  test('gbrain engine shadow seed --json refuses a filtered derivation_inputs policy and names the way out', async () => {
    await addInput();
    await admin.executeRaw(`ALTER POLICY ${READER}_read ON derivation_inputs USING (false)`);
    const home = mkdtempSync(join(tmpdir(), 'gbrain-shadow-seed-cli-'));
    dirs.push(home);
    const out: string[] = [];
    const err: string[] = [];
    const keep = Object.create(reader, { disconnect: { value: async () => {} } }) as BrainEngine;
    const store = recordingTarget();
    const config = { engine: 'postgres' as const, database_url: readerUrl };
    const code = await withEnv({ GBRAIN_HOME: home }, async () => {
      expect(shadowDirFor(shadowBrainKey(config)!)).toContain(home);
      return runEngineShadow(['seed', '--json'], {
        config: () => config, out: (l) => out.push(l), err: (l) => err.push(l),
        loadAddon: async () => ({ ok: true as const, addon: {} as never }), openPrimary: async () => keep, openStore: async () => store as never,
      });
    });
    expect(code).not.toBe(0);
    expect(JSON.parse(out.join('\n'))).toMatchObject({
      code: 'seed_reads_limited', tables: ['public.derivation_inputs'], role: READER, schema: 'public', outcome: 'none',
      requirement: 'the seed login must SELECT every row of each listed table', doc: 'rust/docs/store/seed.md#seed_reads_limited',
    });
    expect(err.at(-1)).toBe('Ask the primary database operator for an authorized complete-read login for the listed tables; after that is supplied, retry once, using gbrain engine shadow seed --restart only to replace a partial shadow store. This does not modify the primary.');
    for (const text of [out.join('\n'), err.join('\n')]) {
      expect(text).not.toContain(readerUrl);
      expect(text).not.toContain('shadow-example');
      expect(text).not.toMatch(/postgres(ql)?:\/\//);
    }
    expect(store.calls).toEqual([]);
  }, 120_000);
});
