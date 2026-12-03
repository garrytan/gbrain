/**
 * The shadow follower re-reads the rows a write batch names with its own login. A login that row-level security or a
 * revoked SELECT limits reads no row for a row the primary keeps, and a row not found is applied as a delete.
 *
 * 1. Protects: a row of an ordinary followed table (here the links) that the follow login cannot see is never removed
 *    from the shadow by a follow batch, and the coverage watermark does not stay valid over rows the follower could not
 *    verify. A reconcile pass that reads the relation in full repairs it.
 * 2. Fails when: the follower treats a row missing from its readback as deleted without the reads-complete test of the
 *    relation's tables (the test reconcile and the seed use), as it already did for the owner-only marks.
 * 3. Real seams: a NOBYPASSRLS login with permissive policies (the role is created and dropped under the shared lock), the
 *    real follower, follow child and Rust store (the addon `bun run rust:build` writes).
 * Run: DATABASE_URL=... bun test test/e2e/shadow-follow-limited-reads.test.ts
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
import { ShadowFollower } from '../../src/shadow/follower.ts';
import { openReadSource } from '../../src/shadow/read-pool.ts';
import { Reconciler } from '../../src/shadow/reconcile.ts';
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
const withAddon = HAVE_ADDON ? test : test.skip;

const READER = `gbrain_shadow_limited_${randomUUID().replaceAll('-', '').slice(0, 10)}`;

(DATABASE_URL && HAVE_ADDON ? describe : describe.skip)('the shadow follower never deletes a row its login cannot read (Postgres)', () => {
  let admin: PostgresEngine;
  let close: () => Promise<void>;
  let reader: PostgresEngine;
  const dirs: string[] = [];

  beforeAll(async () => {
    let databaseUrl = '';
    ({ engine: admin, databaseUrl, close } = await isolatedPersistencePostgres(DATABASE_URL!));
    await admin.executeRaw(`CREATE ROLE ${READER} LOGIN PASSWORD 'shadow-example' NOSUPERUSER NOBYPASSRLS`);
    for (const grant of ['USAGE ON SCHEMA public', 'SELECT ON ALL TABLES IN SCHEMA public', 'EXECUTE ON ALL FUNCTIONS IN SCHEMA public']) {
      await admin.executeRaw(`GRANT ${grant} TO ${READER}`);
    }
    // Every table this login reads under row-level security gets a permissive policy; a case narrows one of them.
    const tables = (await admin.executeRaw<{ t: string }>(`SELECT relname AS t FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind = 'r' AND relrowsecurity`)).map((r) => r.t);
    expect(tables).toContain('links');
    for (const table of tables) await admin.executeRaw(`CREATE POLICY ${READER}_${table} ON ${table} FOR SELECT TO ${READER} USING (true)`);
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

  /**
   * Seeds a store with two links, runs a full pass as the owner (the watermark is valid), lets `limit` narrow what the
   * follow login reads of the first link, publishes `item` for that link through a follower on that login, and returns what
   * the store and the watermark say afterwards.
   */
  async function followAsReader(
    limit: (linkId: number) => Promise<void>,
    item: (linkId: number, fromPageId: number) => { selector: Record<string, string>; before_keys: string[][] | null },
  ): Promise<{ stored: number; watermark: unknown; pass: () => Promise<{ error: string | undefined; stored: number }>; close: () => Promise<void> }> {
    const addon: RustAddon = await loadRustAddon({ env: { GBRAIN_RUST_ENGINE_ADDON: BUILT } });
    const dir = mkdtempSync(join(tmpdir(), 'gbrain-shadow-limited-follow-'));
    dirs.push(dir);
    await admin.putPage('limited-follow/a', { type: 'note', title: 'A', compiled_truth: 'Page A.', timeline: '' });
    await admin.putPage('limited-follow/b', { type: 'note', title: 'B', compiled_truth: 'Page B.', timeline: '' });
    await admin.putPage('limited-follow/c', { type: 'note', title: 'C', compiled_truth: 'Page C.', timeline: '' });
    await admin.addLink('limited-follow/a', 'limited-follow/b', 'points at', 'mentions');
    await admin.addLink('limited-follow/a', 'limited-follow/c', 'points at', 'mentions');
    const r = await openFollowRig(admin, addon, dir, 'postgres');
    const reads = openReadSource(reader, { pauseMs: 0 });
    const asReader = new ShadowFollower({ reads, rpc: r.rpc, send: (line) => { r.child.handle(JSON.parse(line)); return true; } });
    const stored = async (): Promise<number> => (await r.rpc<{ rows: number }>('relationDigest', { relation: 'links', lo: null, hi: null })).rows;
    const watermark = (): unknown => buildFollowStatus(dir, { enabled: true, sample_rate: 0.1 } as unknown as ShadowState).follower.coverage_watermark;
    expect(await stored()).toBe(2);
    const owner = openReadSource(admin, { pauseMs: 0 });
    try { expect((await new Reconciler({ dir, reads: owner, rpc: r.rpc, follower: r.follower }).run('full')).error).toBeUndefined(); } finally { await owner.close(); }
    r.child.tick();
    expect(watermark()).toMatchObject({ valid: true });
    const [link] = await admin.executeRaw<{ id: number; from_page_id: number }>(`SELECT l.id, l.from_page_id FROM links l JOIN pages p ON p.id = l.to_page_id WHERE p.slug = 'limited-follow/b'`);
    await limit(link!.id);
    const named = item(link!.id, link!.from_page_id);
    asReader.publish({ seq: 1, committed_at: Date.now(), items: [{ kind: 'rows', relation: 'links', ...named }] });
    await asReader.settle();
    await r.rpc('state');
    r.child.tick();
    return {
      stored: await stored(), watermark: watermark(),
      pass: async () => {
        // The child marked the relation dirty at its own clock reading, and a pass settles only marks from before its start
        // (a mark in the same millisecond may be a write the pass did not see). Let the clock move past the mark first.
        const marked = Date.now();
        while (Date.now() <= marked) await Bun.sleep(1);
        const pass = await r.reconciler.run('full');
        r.child.tick();
        return { error: pass.error, stored: await stored() };
      },
      close: async () => { await reads.close(); await r.close(); },
    };
  }

  const resetLinks = async (): Promise<void> => {
    await admin.executeRaw(`ALTER POLICY ${READER}_links ON links TO ${READER} USING (true)`);
    await admin.executeRaw(`GRANT SELECT ON links TO ${READER}`);
    await admin.executeRaw(`DELETE FROM pages WHERE slug LIKE 'limited-follow/%'`);
  };

  // Fails on the old code: only the marks had a complete-read check in the follower, so a link row-level security hides
  // from the follow login read as deleted, and the apply removed it from the shadow while the watermark stayed valid.
  withAddon.each([
    ['names the link by its key', (id: number) => ({ selector: { id: String(id) }, before_keys: [[String(id)]] })],
    ['names the link by its page and lists its key before the write', (id: number, from: number) => ({ selector: { from_page_id: String(from) }, before_keys: [[String(id)]] })],
    ['names the links of a page without listing a key', (_id: number, from: number) => ({ selector: { from_page_id: String(from) }, before_keys: null })],
  ] as const)('a link that row-level security hides from the follow login stays in the shadow when a batch %s', async (_name, item) => {
    let run: Awaited<ReturnType<typeof followAsReader>> | undefined;
    try {
      run = await followAsReader(async (id) => {
        await admin.executeRaw(`ALTER POLICY ${READER}_links ON links TO ${READER} USING (id <> ${id})`);
        expect((await reader.executeRaw<{ n: string }>('SELECT count(*)::text AS n FROM links'))[0]!.n).toBe('1');
      }, item);
      expect({ stored: run.stored, watermark: run.watermark }).toMatchObject({ stored: 2, watermark: { valid: false, invalidated_reason: 'reads_limited' } });
      // A pass as the owner reads the relation in full and settles it.
      expect(await run.pass()).toEqual({ error: undefined, stored: 2 });
    } finally {
      await run?.close();
      await resetLinks();
    }
  }, 120_000);

  withAddon('a link whose table the follow login can no longer select stays in the shadow and leaves the watermark invalid', async () => {
    let run: Awaited<ReturnType<typeof followAsReader>> | undefined;
    try {
      run = await followAsReader(async () => { await admin.executeRaw(`REVOKE SELECT ON links FROM ${READER}`); },
        (id) => ({ selector: { id: String(id) }, before_keys: [[String(id)]] }));
      expect({ stored: run.stored, watermark: run.watermark }).toMatchObject({ stored: 2, watermark: { valid: false } });
    } finally {
      await run?.close();
      await resetLinks();
    }
  }, 120_000);

  withAddon('a link the follow login reads is still removed from the shadow when the primary deletes it', async () => {
    let run: Awaited<ReturnType<typeof followAsReader>> | undefined;
    try {
      run = await followAsReader(async (id) => { await admin.executeRaw(`DELETE FROM links WHERE id = ${id}`); },
        (id) => ({ selector: { id: String(id) }, before_keys: [[String(id)]] }));
      expect(run.stored).toBe(1);
    } finally {
      await run?.close();
      await resetLinks();
    }
  }, 120_000);
});
