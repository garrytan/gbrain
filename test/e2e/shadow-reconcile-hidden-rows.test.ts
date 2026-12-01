/**
 * A reconcile pass whose login row-level security limits never erases from the shadow the rows that login cannot see.
 *
 * 1. Protects: a row of an ordinary relation (here the links) that a policy hides from the reconcile login stays in the
 *    shadow store; the pass is not verified (it ends with an error), and the coverage watermark stays invalid until a
 *    pass that reads the relation in full. Without that, the hidden row reads as deleted, the pass erases it and
 *    restores coverage, and the swap check reads a store that lacks rows the primary keeps as clean.
 * 2. Fails when: reconcile asks for a complete read only for the owner-only marks, and reads any other relation as
 *    whole whatever row-level security hides from its login.
 * 3. Real seams: a NOBYPASSRLS login with permissive SELECT policies on every table that enables row-level security
 *    (one policy then narrowed), the real reconciler on that login, and the real follow child and Rust store.
 * Run: DATABASE_URL=... bun test test/e2e/shadow-reconcile-hidden-rows.test.ts
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { loadRustAddon, type RustAddon } from '../../src/core/rust-engine/addon-loader.ts';
import { detectAddonTarget } from '../../src/core/rust-engine/addon-target.ts';
import { buildFollowStatus } from '../../src/shadow/follow-status.ts';
import { openReadSource } from '../../src/shadow/read-pool.ts';
import { Reconciler } from '../../src/shadow/reconcile.ts';
import type { ShadowState } from '../../src/shadow/state.ts';
import { openFollowRig, type FollowRig } from '../helpers/follow-rig.ts';
import { isolatedPersistencePostgres } from '../helpers/persistence-postgres.ts';
import { hasDatabase } from './helpers.ts';

const TARGET = detectAddonTarget();
const BUILT = join(import.meta.dir, '..', '..', 'rust', 'target', 'addon', `gbrain_engine.${TARGET ?? 'unsupported'}.node`);
const HAVE_ADDON = TARGET !== null && existsSync(BUILT);
if (hasDatabase() && !HAVE_ADDON && process.env.GBRAIN_TEST_RUST_ADDON_REQUIRED === '1') {
  throw new Error(`GBRAIN_TEST_RUST_ADDON_REQUIRED=1 but ${BUILT} does not exist; run bun run rust:build`);
}

const LOGIN = `gbrain_shadow_hidden_${randomUUID().replaceAll('-', '').slice(0, 10)}`;
const STATE = { enabled: true, sample_rate: 0.1 } as unknown as ShadowState;

(hasDatabase() && HAVE_ADDON ? describe : describe.skip)('reconcile on a login that row-level security limits (Postgres)', () => {
  let admin: PostgresEngine;
  let closeDb: () => Promise<void>;
  let limited: PostgresEngine;
  let addon: RustAddon;
  const dirs: string[] = [];

  beforeAll(async () => {
    let databaseUrl = '';
    ({ engine: admin, databaseUrl, close: closeDb } = await isolatedPersistencePostgres(process.env.DATABASE_URL!));
    addon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    await admin.executeRaw(`CREATE ROLE ${LOGIN} LOGIN PASSWORD 'hidden-rows-example' NOSUPERUSER NOBYPASSRLS`);
    for (const grant of ['USAGE ON SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) {
      await admin.executeRaw(`GRANT ${grant} TO ${LOGIN}`);
    }
    // A policy that shows every row on each table that enables row-level security: the login starts with complete reads.
    const tables = (await admin.executeRaw<{ t: string }>(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity`)).map((r) => r.t);
    expect(tables).toContain('links');
    for (const t of tables) await admin.executeRaw(`CREATE POLICY ${LOGIN}_all ON ${t} FOR SELECT TO ${LOGIN} USING (true)`);
    const url = new URL(databaseUrl); url.username = LOGIN; url.password = 'hidden-rows-example';
    limited = new PostgresEngine();
    await limited.connect({ engine: 'postgres', database_url: url.toString(), poolSize: 2 } as never);
  }, 240_000);

  afterAll(async () => {
    await limited?.disconnect().catch(() => undefined);
    for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
    await closeDb?.();
    if (process.env.DATABASE_URL) {
      const owner = new PostgresEngine();
      await owner.connect({ engine: 'postgres', database_url: process.env.DATABASE_URL, poolSize: 1 } as never);
      await owner.executeRaw(`DROP ROLE IF EXISTS ${LOGIN}`).catch(() => undefined);
      await owner.disconnect();
    }
  }, 60_000);

  const storedLinks = async (r: FollowRig): Promise<number> => (await r.rpc<{ rows: number }>('relationDigest', { relation: 'links', lo: null, hi: null })).rows;
  const watermark = (r: FollowRig) => { r.child.tick(); return buildFollowStatus(r.dir, STATE).follower.coverage_watermark; };
  /** Marks the links dirty in the child, then lets the clock move past the mark: a pass settles only marks from before its start. */
  const markLinksDirty = async (r: FollowRig): Promise<void> => {
    await r.rpc('relationDirty', { relation: 'links', reason: 'relation_dirty', at: Date.now() });
    const marked = Date.now();
    while (Date.now() <= marked + 1) await Bun.sleep(1);
  };
  const passAs = async (r: FollowRig, engine: PostgresEngine) => {
    const reads = openReadSource(engine, { pauseMs: 0 });
    try { return await new Reconciler({ dir: r.dir, reads, rpc: r.rpc, follower: r.follower }).run('full'); } finally { await reads.close(); }
  };

  test('a link a policy hides from the reconcile login stays in the shadow, the pass is not verified, and coverage is not restored', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-hidden-rows-'));
    dirs.push(dir);
    await admin.putPage('hidden-rows/a', { type: 'note', title: 'A', compiled_truth: 'Page A.', timeline: '' });
    await admin.putPage('hidden-rows/b', { type: 'note', title: 'B', compiled_truth: 'Page B.', timeline: '' });
    await admin.putPage('hidden-rows/c', { type: 'note', title: 'C', compiled_truth: 'Page C.', timeline: '' });
    await admin.addLink('hidden-rows/a', 'hidden-rows/b', 'points at', 'mentions');
    await admin.addLink('hidden-rows/a', 'hidden-rows/c', 'points at', 'mentions');
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    try {
      expect(await storedLinks(r)).toBe(2);
      // Control: with complete reads, the limited login's pass settles a dirty relation and restores coverage.
      await markLinksDirty(r);
      expect(watermark(r)).toMatchObject({ valid: false });
      const control = await passAs(r, limited);
      expect(control.error).toBeUndefined();
      expect(await storedLinks(r)).toBe(2);
      expect(watermark(r)).toMatchObject({ valid: true });

      // A policy now hides one link from the login; the primary still has both.
      const [hidden] = await admin.executeRaw<{ id: number }>(`SELECT l.id FROM links l JOIN pages p ON p.id = l.to_page_id WHERE p.slug = 'hidden-rows/b'`);
      await admin.executeRaw(`ALTER POLICY ${LOGIN}_all ON links TO ${LOGIN} USING (id <> ${hidden!.id})`);
      expect((await limited.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links'))[0]!.n).toBe('1');
      expect((await admin.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links'))[0]!.n).toBe('2');
      await markLinksDirty(r);
      const pass = await passAs(r, limited);
      expect(await storedLinks(r)).toBe(2); // before the fix: 1, the hidden link read as deleted and was erased
      expect(pass.error).toBeDefined(); // before the fix: undefined, a verified pass
      expect(watermark(r)).toMatchObject({ valid: false }); // before the fix: valid, coverage restored over the erased row

      // A pass on a login that reads the links in full settles them again.
      await admin.executeRaw(`ALTER POLICY ${LOGIN}_all ON links TO ${LOGIN} USING (true)`);
      await markLinksDirty(r);
      const repaired = await passAs(r, limited);
      expect(repaired.error).toBeUndefined();
      expect(await storedLinks(r)).toBe(2);
      expect(watermark(r)).toMatchObject({ valid: true });
    } finally { await r.close(); }
  }, 180_000);
});
