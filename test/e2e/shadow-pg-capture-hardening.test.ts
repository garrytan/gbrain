/**
 * Order-safe Postgres write capture, its failure edges (ship review pass 1 of the capture lane, lane-owner ruling EMBER-pgcapture-go:0205-PST:
 * every fix carries a fail-first test).
 * 1. Protects: the capture never fails or stalls a save because its own tables are locked (a lock it cannot take at once is a gap, or a WARNING),
 *    keeps its tables behind row-level security for every installing role, deletes old images even when no sample is ever compared, starts a new
 *    generation by itself after a server crash empties its UNLOGGED table, refuses to compare while a role can write the brain but cannot record a
 *    gap, books a sample whose reservation failed as lost at once, and counts every sample of an abandoned transaction.
 * 2. Regression it catches: a page UPDATE that waited on a locked image table until its statement_timeout and rolled back; capture tables left
 *    readable with no RLS by a NOBYPASSRLS installer; images kept forever on a brain whose samples are all void root writes; every sample
 *    capture_off after crash recovery until someone ran a repair by hand; a writer whose capture inserts both fail leaving no trace, so its edit
 *    could pass as compared; a selected sample with no owed record while its comparison was pending; one loss booked for a three-write transaction.
 *    Red on bea8ce6b24 (the head the review read): each test below fails there.
 *    Lane-owner ruling EMBER-pgcapture-10801:0829-PST added two, red on cc1f1960a9: with hosted-Postgres default privileges, anon and authenticated inserted
 *    image and gap rows and service_role inserted, read and reset every capture row; a transaction of 1,100 saves kept tracking all of them to its commit.
 * 3. Existing coverage: test/e2e/shadow-pg-capture.test.ts drives the capture's ordinary path (moved, rollback, budget, stop, role refusal).
 * 4. No production seam: the real installCaptureHooks, captureReader, wrapShadowEngine and createWriteSampler on a real Postgres clone; the only
 *    stand-ins are the sampler's supervisor callbacks (send, reserve, release, lost), which record what they are given.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { CAPTURE_GAPS, CAPTURE_IMAGES, CAPTURE_TABLES, CAPTURE_TABLES_SQL, captureIntact, ensureCaptureHooks, installCaptureHooks, removeCaptureHooks } from '../../src/shadow/capture-hooks.ts';
import { captureReader, closeCaptureReaders, untilLate } from '../../src/shadow/pg-capture.ts';
import { deletePageWithSegments } from '../../src/core/persistence/page-purge.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { hasDatabase } from './helpers.ts';

const SLUG = 'notes/capture-hardening';
const page = (title: string) => ({ type: 'note', title, compiled_truth: title, timeline: '' }) as never;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
type Ev = { t: string; op: string; outcome?: string; reason?: string; moved?: boolean; pre?: unknown };
const urlOf = (e: PostgresEngine): string => (e as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;
const reason = (e: Ev): string => e.reason ?? (e.pre !== undefined ? (e.moved ? 'moved' : 'compared') : 'sample');
const HOSTED = ['anon', 'authenticated', 'service_role'];
const roleName = (tag: string): string => `pgcap_${tag}_${process.pid}_${Math.floor(Math.random() * 1e6)}`;

(hasDatabase() ? describe : describe.skip)('order-safe Postgres write capture: failure edges', () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let clone: { engine: PostgresEngine; close: () => Promise<void> } | undefined;
  const dirs: string[] = [];
  const dir = (): string => { const d = mkdtempSync('/var/tmp/pgcap-hard-'); dirs.push(d); return d; };
  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    template = await persistencePostgresTemplate(process.env.DATABASE_URL!, 4);
    clone = await template.clone();
  }, 180_000);
  afterAll(async () => {
    await closeCaptureReaders();
    await clone?.close().catch(() => undefined);
    await template?.dispose().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }, 120_000);

  /** What the sampler's supervisor callbacks were given. `reserve` decides each reservation (a token, or null for a failed one). */
  interface Books { events: Ev[]; tokened: number; released: number[]; reserved: number[]; lost: string[] }
  async function shadowed(e: PostgresEngine, reserve: ((n: number) => boolean) | null = () => true): Promise<{ wrapped: PostgresEngine; books: Books; sampler: ReturnType<typeof createWriteSampler>; d: string }> {
    const d = dir();
    await installCaptureHooks(e, d);
    const books: Books = { events: [], tokened: 0, released: [], reserved: [], lost: [] };
    let next = 1; let asked = 0;
    const sampler = createWriteSampler({
      rate: 1, active: () => true,
      send: (line, token) => { if (token !== undefined) books.tokened++; books.events.push(JSON.parse(line)); return true; },
      ...(reserve ? { reserve: () => { if (!reserve(asked++)) return null; const t = next++; books.reserved.push(t); return t; } } : {}),
      release: (t) => { books.released.push(t); },
      lost: (why, n = 1) => { for (let i = 0; i < n; i++) books.lost.push(why); return true; }, // one call books n samples (an abandoned job books its batch at once), as the production recorder does
    });
    await sampler.prepare(e);
    const wrapped = wrapShadowEngine(e, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as PostgresEngine;
    return { wrapped, books, sampler, d };
  }

  test('a locked capture table never fails or stalls a save: a locked image table is a gap, both tables locked is a WARNING, and the save commits', async () => {
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    const d = dir();
    await installCaptureHooks(e, d);
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const writer = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const got: Record<string, unknown> = {};
    try {
      for (const locked of [[CAPTURE_IMAGES], [CAPTURE_IMAGES, CAPTURE_GAPS]]) {
        const release = Promise.withResolvers<void>();
        const holding = Promise.withResolvers<void>();
        const held = other.begin(async (t) => { for (const table of locked) await t.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`); holding.resolve(); await release.promise; });
        await holding.promise;
        const started = performance.now();
        let saved: string;
        try {
          await writer.begin(async (t) => { await t.unsafe(`SET LOCAL statement_timeout = '3s'`); await t.unsafe(`UPDATE pages SET title = '${locked.length}' WHERE slug = '${SLUG}'`); });
          saved = 'committed';
        } catch (error) { saved = `failed ${(error as { code?: string }).code}`; }
        const ms = performance.now() - started;
        release.resolve(); await held;
        const [gaps] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_GAPS} WHERE code = '55P03'`);
        got[locked.join('+')] = { saved, fast: ms < 2_000, gaps: Number(gaps!.n) };
      }
    } finally { await other.end({ timeout: 5 }); await writer.end({ timeout: 5 }); await removeCaptureHooks(e, d); }
    const first = got[CAPTURE_IMAGES] as { gaps: number }; // one UPDATE of pages also writes its page_projection_jobs row: one gap per captured row
    expect<Record<string, unknown>>({ ...got, firstRecordedGaps: first.gaps > 0 }).toEqual({
      [CAPTURE_IMAGES]: { saved: 'committed', fast: true, gaps: first.gaps },
      [`${CAPTURE_IMAGES}+${CAPTURE_GAPS}`]: { saved: 'committed', fast: true, gaps: first.gaps }, // the second save could record nothing: a WARNING, and the count stays the same
      firstRecordedGaps: true,
    });
  }, 120_000);

  test('a NOBYPASSRLS installer on a brain with no RLS event trigger still gets row-level security on every capture table, so a role granted SELECT reads no old row', async () => {
    const e = clone!.engine;
    const installer = roleName('inst'); const reader = roleName('read');
    await e.executeRaw(`CREATE ROLE ${installer} LOGIN PASSWORD 'pgcap-example' NOSUPERUSER NOBYPASSRLS`);
    await e.executeRaw(`CREATE ROLE ${reader} LOGIN PASSWORD 'pgcap-example' NOSUPERUSER NOBYPASSRLS`);
    await e.executeRaw(`GRANT CREATE ON SCHEMA public TO ${installer}`);
    // The v35 event trigger turns RLS on for every new table, but only a superuser can create it: a brain migrated by a non-superuser has none.
    await e.executeRaw(`ALTER EVENT TRIGGER auto_rls_on_create_table DISABLE`);
    const url = new URL(urlOf(e)); url.username = installer; url.password = 'pgcap-example'; // CI's Postgres checks passwords
    const as = postgres(url.toString(), { max: 1, onnotice: () => undefined });
    try {
      // The install's table step, as the role that will own the tables (the install itself also needs to own the brain tables for its triggers).
      await as.unsafe(CAPTURE_TABLES_SQL);
      const rls = await e.executeRaw<{ name: string; on: boolean }>(`SELECT relname::text AS name, relrowsecurity AS on FROM pg_class WHERE relname = ANY($1::text[]) ORDER BY 1`, [[...CAPTURE_TABLES]]);
      await as.unsafe(`INSERT INTO ${CAPTURE_IMAGES} (rel, op, key, old) VALUES ('pages', 'U', '1', '{"compiled_truth": "private"}')`);
      await as.unsafe(`GRANT SELECT ON ${CAPTURE_IMAGES} TO ${reader}`);
      const readerUrl = new URL(urlOf(e)); readerUrl.username = reader; readerUrl.password = 'pgcap-example';
      const peek = postgres(readerUrl.toString(), { max: 1, onnotice: () => undefined });
      let seen: number;
      try { seen = Number(((await peek.unsafe(`SELECT count(*)::int AS n FROM ${CAPTURE_IMAGES}`)) as Array<{ n: number }>)[0]!.n); } finally { await peek.end({ timeout: 5 }); }
      expect({ rls: Object.fromEntries(rls.map((r) => [r.name, r.on])), seenByReader: seen })
        .toEqual({ rls: Object.fromEntries([...CAPTURE_TABLES].sort().map((t) => [t, true])), seenByReader: 0 });
    } finally {
      for (const t of CAPTURE_TABLES) await as.unsafe(`DROP TABLE IF EXISTS ${t}`).catch(() => undefined);
      await as.end({ timeout: 5 });
      await e.executeRaw(`ALTER EVENT TRIGGER auto_rls_on_create_table ENABLE`);
      for (const r of [reader, installer]) {
        await e.executeRaw(`DROP OWNED BY ${r}`).catch(() => undefined);
        await e.executeRaw(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
      }
    }
  }, 120_000);

  test('with hosted-Postgres default privileges, anon, authenticated and service_role can neither forge, read nor reset any capture row after install, and a role that keeps a right refuses the install', async () => {
    const e = clone!.engine;
    // Supabase grants every new table and sequence in public to these three by default privileges; service_role bypasses row-level security.
    const created = (await e.executeRaw<{ r: string }>(`SELECT r FROM unnest($1::text[]) r WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r)`, [HOSTED])).map((x) => x.r);
    for (const r of created) await e.executeRaw(`CREATE ROLE ${r} NOLOGIN${r === 'service_role' ? ' BYPASSRLS' : ''}`);
    for (const kind of ['TABLES', 'SEQUENCES']) await e.executeRaw(`ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT ALL ON ${kind} TO ${HOSTED.join(', ')}`);
    const sql = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const tryAs = async (role: string, stmt: string): Promise<string> => {
      try { await sql.begin(async (t) => { await t.unsafe(`SET LOCAL ROLE ${role}`); await t.unsafe(stmt); throw new Error('done'); }); return 'done'; } catch (err) {
        const m = (err as Error).message; return m === 'done' ? 'done' : /permission denied/.test(m) ? 'denied' : /row-level security/.test(m) ? 'rls' : m;
      }
    };
    const STMTS: Record<string, string> = {
      images: `INSERT INTO ${CAPTURE_IMAGES} (rel, op, key) VALUES ('pages', 'U', '1')`,
      gaps: `INSERT INTO ${CAPTURE_GAPS} (code) VALUES ('forged')`,
      state: `INSERT INTO engine_shadow_capture_state (one, generation) VALUES (true, '1') ON CONFLICT (one) DO NOTHING`,
      'read images': `SELECT count(*) FROM ${CAPTURE_IMAGES}`,
      'reset lost': `SELECT setval('engine_shadow_capture_lost', 1)`,
    };
    const d = dir();
    let refused = ''; let leftAfterRefusal = -1;
    try {
      await installCaptureHooks(e, d);
      const got: Record<string, Record<string, string>> = {};
      for (const r of HOSTED) { got[r] = {}; for (const [k, s] of Object.entries(STMTS)) got[r]![k] = await tryAs(r, s); }
      await removeCaptureHooks(e, d);
      // A hosted role that is a member of the installing role keeps every right the owner has: no REVOKE takes that back, so the install refuses and leaves nothing.
      await e.executeRaw(`GRANT ${(await e.executeRaw<{ u: string }>(`SELECT current_user::text AS u`))[0]!.u} TO authenticated`);
      try { await installCaptureHooks(e, d); } catch (err) { refused = (err as { code?: string }).code ?? String(err); }
      leftAfterRefusal = Number((await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM unnest($1::text[]) t WHERE to_regclass(t) IS NOT NULL`, [[...CAPTURE_TABLES]]))[0]!.n);
      const denied = Object.fromEntries(Object.keys(STMTS).map((k) => [k, 'denied']));
      expect({ got, refused, leftAfterRefusal }).toEqual({ got: Object.fromEntries(HOSTED.map((r) => [r, denied])), refused: 'capture_unavailable', leftAfterRefusal: 0 });
    } finally {
      await sql.end({ timeout: 5 });
      await e.executeRaw(`REVOKE ${(await e.executeRaw<{ u: string }>(`SELECT current_user::text AS u`))[0]!.u} FROM authenticated`).catch(() => undefined);
      await removeCaptureHooks(e, d).catch(() => undefined);
      for (const kind of ['TABLES', 'SEQUENCES']) await e.executeRaw(`ALTER DEFAULT PRIVILEGES IN SCHEMA public REVOKE ALL ON ${kind} FROM ${HOSTED.join(', ')}`).catch(() => undefined);
      for (const r of HOSTED) await e.executeRaw(`DROP OWNED BY ${r}`).catch(() => undefined);
      for (const r of created) await e.executeRaw(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
    }
  }, 120_000);

  test('old images are deleted with no comparison job at all: a brain whose writes are all unsampled still keeps only the retention window', async () => {
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    try {
      for (let k = 0; k < 3; k++) await e.executeRaw(`UPDATE pages SET title = $1 WHERE slug = $2`, [`raw ${k}`, SLUG]); // an unwrapped writer: no sample, no job
      await e.executeRaw(`UPDATE ${CAPTURE_IMAGES} SET at = at - interval '30 minutes' WHERE op <> 'M'`);
      const [before] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_IMAGES} WHERE op <> 'M'`);
      const { sampler } = { sampler: createWriteSampler({ rate: 1, active: () => true, send: () => true }) };
      await sampler.prepare(e); // a serving process starts its reader; nothing is ever sampled
      let left = Number(before!.n);
      for (let k = 0; k < 40 && left > 0; k++) {
        await sleep(100);
        const [r] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_IMAGES} WHERE op <> 'M'`);
        left = Number(r!.n);
      }
      expect({ before: Number(before!.n) > 0, left }).toEqual({ before: true, left: 0 });
    } finally { await closeCaptureReaders(); await removeCaptureHooks(e, d); }
  }, 120_000);

  test('after a crash empties the UNLOGGED image table, the capture starts a new generation by itself and samples compare again', async () => {
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    await closeCaptureReaders();
    const { wrapped, books, sampler, d } = await shadowed(e);
    try {
      await e.executeRaw(`TRUNCATE ${CAPTURE_IMAGES}`); // what crash recovery does to an UNLOGGED table; the logged state row keeps its generation
      const intactAfterCrash = await captureIntact(e);
      let marked = false;
      for (let k = 0; k < 60 && !marked; k++) {
        await sleep(100);
        const [r] = await e.executeRaw<{ ok: boolean }>(`SELECT EXISTS (SELECT 1 FROM engine_shadow_capture_state s JOIN ${CAPTURE_IMAGES} i ON i.op = 'M' AND i.xid = s.generation) AS ok`);
        marked = r!.ok === true;
      }
      await sleep(600); // two ticks: the mark now carries the new generation
      await wrapped.putPage(SLUG, page('after crash'));
      await sampler.settle(10_000);
      expect({ intactAfterCrash, marked, events: books.events.map(reason) }).toEqual({ intactAfterCrash: false, marked: true, events: ['compared'] });
      await e.executeRaw(`TRUNCATE ${CAPTURE_IMAGES}`);
      expect(await ensureCaptureHooks(e, d)).toBe(true); // a restart's repair pass renews a lost marker too
    } finally { await closeCaptureReaders(); await removeCaptureHooks(e, d); }
  }, 120_000);

  test('while a role can write the brain but cannot record a capture gap, no sample compares (capture_uncovered)', async () => {
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    await closeCaptureReaders();
    const w = roleName('w');
    await e.executeRaw(`CREATE ROLE ${w} LOGIN NOSUPERUSER NOBYPASSRLS`);
    await e.executeRaw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${w}`);
    await e.executeRaw(`CREATE POLICY ${w}_all ON pages FOR ALL TO ${w} USING (true) WITH CHECK (true)`);
    const { wrapped, books, sampler, d } = await shadowed(e);
    try {
      await sleep(600);
      await wrapped.putPage(SLUG, page('sampled'));
      await sampler.settle(10_000);
      const uncovered = books.events.map(reason);
      books.events.length = 0;
      await e.executeRaw(`DROP POLICY ${w}_all ON pages`);
      await e.executeRaw(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${w}`);
      await sleep(600);
      await wrapped.putPage(SLUG, page('sampled again'));
      await sampler.settle(10_000);
      expect({ uncovered, covered: books.events.map(reason) }).toEqual({ uncovered: ['capture_uncovered'], covered: ['compared'] });
    } finally {
      await closeCaptureReaders(); await removeCaptureHooks(e, d);
      await e.executeRaw(`DROP POLICY IF EXISTS ${w}_all ON pages`).catch(() => undefined);
      await e.executeRaw(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${w}`).catch(() => undefined);
      await e.executeRaw(`DROP ROLE IF EXISTS ${w}`).catch(() => undefined);
    }
  }, 120_000);

  test('a sample whose reservation failed is booked lost when it is taken, and sends nothing later, at the root and in a transaction', async () => {
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    const { wrapped, books, sampler, d } = await shadowed(e, () => false);
    try {
      const write = wrapped.putPage(SLUG, page('root'));
      const lostAtCall = books.lost.length;
      await write;
      await wrapped.transaction(async (tx) => { await tx.putPage(SLUG, page('in tx')); expect(books.lost.length).toBe(2); });
      await sampler.settle(10_000);
      expect({ lostAtCall, lost: books.lost, events: books.events.map(reason) }).toEqual({ lostAtCall: 1, lost: ['unreserved', 'unreserved'], events: [] });
    } finally { await removeCaptureHooks(e, d); }
  }, 120_000);

  test('an abandoned transaction job accounts for every sample: each reserved one released, each unreserved one booked lost', async () => {
    const e = clone!.engine;
    const slugs = ['notes/capture-a', 'notes/capture-b', 'notes/capture-c'];
    for (const s of slugs) await e.putPage(s, page('initial'));
    const got: Record<string, unknown> = {};
    const cases: ReadonlyArray<readonly [string, ((n: number) => boolean) | null]> = [['mixed', (n) => n % 2 === 0], ['none reserved', () => false], ['no reserve hook', null]];
    for (const [label, pick] of cases) {
      await closeCaptureReaders();
      const { wrapped, books, sampler, d } = await shadowed(e, pick);
      const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
      const release = Promise.withResolvers<void>();
      try {
        const holding = Promise.withResolvers<void>();
        await wrapped.transaction(async (tx) => {
          for (const s of slugs) await tx.putPage(s, page(label));
          // The job's first read waits behind this lock, so it is still running when settle() gives up.
          void other.begin(async (t) => { await t.unsafe(`LOCK TABLE engine_shadow_capture_state IN ACCESS EXCLUSIVE MODE`); holding.resolve(); await release.promise; });
          await holding.promise;
        });
        await sleep(100);
        await sampler.settle(200);
        release.resolve();
        await sleep(300);
        got[label] = { reserved: books.reserved.length, released: books.released.length, lost: books.lost, sent: books.events.length };
      } finally { release.resolve(); release_(other); await removeCaptureHooks(e, d); }
    }
    expect(got).toEqual({
      mixed: { reserved: 2, released: 2, lost: ['unreserved'], sent: 0 }, // the unreserved one is booked when it is taken, so the job holds only the reserved two
      'none reserved': { reserved: 0, released: 0, lost: ['unreserved', 'unreserved', 'unreserved'], sent: 0 },
      'no reserve hook': { reserved: 0, released: 0, lost: ['readback_abandoned', 'readback_abandoned', 'readback_abandoned'], sent: 0 },
    });
  }, 120_000);

  test('a transaction of 300 sampled saves holds at most 256 samples: the rest are capture_queue_full and keep nothing, and every save commits', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const { wrapped, books, sampler, d } = await shadowed(e);
    try {
      await wrapped.transaction(async (tx) => { for (let k = 0; k < 300; k++) await tx.putPage(`notes/bulk-${k}`, page(`bulk ${k}`)); });
      await sampler.settle(30_000);
      const [saved] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'notes/bulk-%'`);
      const reasons = books.events.map(reason);
      expect({ saved: Number(saved!.n), events: reasons.length, full: reasons.filter((r) => r === 'capture_queue_full').length })
        .toEqual({ saved: 300, events: 300, full: 44 });
    } finally { await closeCaptureReaders(); await removeCaptureHooks(e, d); }
  }, 180_000);

  test('a transaction of more writes than the capture tracks stops being tracked: every sample is capture_queue_full and settled once, none is compared, and every save commits', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const { wrapped, books, sampler, d } = await shadowed(e);
    try {
      await wrapped.transaction(async (tx) => { for (let k = 0; k < 1100; k++) await tx.putPage(`notes/long-${k}`, page(`long ${k}`)); });
      await sampler.settle(60_000);
      const [saved] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE slug LIKE 'notes/long-%'`);
      const reasons = books.events.map(reason);
      expect({ saved: Number(saved!.n), events: reasons.length, full: reasons.filter((r) => r === 'capture_queue_full').length, settled: books.tokened === books.reserved.length })
        .toEqual({ saved: 1100, events: 1100, full: 1100, settled: true });
    } finally { await closeCaptureReaders(); await removeCaptureHooks(e, d); }
  }, 240_000);

  test('a purge removes the capture copies of the page body, and a sample whose window covers the purge is not compared', async () => {
    const e = clone!.engine;
    const slug = 'notes/capture-purged';
    await e.putPage(slug, page('the private body'));
    const d = dir();
    await installCaptureHooks(e, d);
    try {
      await e.putPage(slug, page('the next body')); // an update: its image keeps the old body
      const [{ id }] = await e.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [slug]) as [{ id: number }];
      await e.transaction(async (tx) => { await deletePageWithSegments(tx as never, 'default', slug, Number(id)); });
      const [left] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_IMAGES} WHERE old::text LIKE '%private body%' OR old::text LIKE '%next body%'`);
      const [gaps] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_GAPS} WHERE code = 'purged'`);
      expect({ left: Number(left!.n), purgedGap: Number(gaps!.n) }).toEqual({ left: 0, purgedGap: 1 });
    } finally { await removeCaptureHooks(e, d); }
  }, 120_000);

  test('a table that only shares a capture table name is never adopted or dropped', async () => {
    const e = clone!.engine;
    const d = dir();
    await e.executeRaw(`CREATE TABLE ${CAPTURE_GAPS} (note text)`);
    await e.executeRaw(`INSERT INTO ${CAPTURE_GAPS} (note) VALUES ('kept')`);
    try {
      const refused = await installCaptureHooks(e, d).then(() => 'installed', (error) => (error as { code?: string }).code);
      await removeCaptureHooks(e, d);
      const [row] = await e.executeRaw<{ note: string }>(`SELECT note FROM ${CAPTURE_GAPS}`);
      expect({ refused, kept: row?.note }).toEqual({ refused: 'capture_unavailable', kept: 'kept' });
    } finally { await e.executeRaw(`DROP TABLE IF EXISTS ${CAPTURE_GAPS}`); }
  }, 120_000);

  test('a purge never sweeps application tables that only share the capture tables\' names', async () => {
    const e = clone!.engine;
    const slug = 'notes/capture-foreign-purge';
    await e.executeRaw(`CREATE TABLE ${CAPTURE_IMAGES} (op text, rel text, key text, alt text[], note text)`);
    await e.executeRaw(`CREATE TABLE ${CAPTURE_GAPS} (code text)`);
    try {
      await e.putPage(slug, page('a page to purge'));
      const [{ id }] = await e.executeRaw<{ id: number }>(`SELECT id FROM pages WHERE slug = $1`, [slug]) as [{ id: number }];
      await e.executeRaw(`INSERT INTO ${CAPTURE_IMAGES} (op, rel, key, alt, note) VALUES ('D', 'pages', $1, ARRAY['default' || chr(31) || $2], 'kept')`, [String(id), slug]);
      await e.transaction(async (tx) => { await deletePageWithSegments(tx as never, 'default', slug, Number(id)); });
      const [rows] = await e.executeRaw<{ images: number; gaps: number; page: number }>(`SELECT (SELECT count(*)::int FROM ${CAPTURE_IMAGES} WHERE note = 'kept') AS images,
        (SELECT count(*)::int FROM ${CAPTURE_GAPS}) AS gaps, (SELECT count(*)::int FROM pages WHERE slug = $1) AS page`, [slug]);
      expect({ images: Number(rows!.images), gaps: Number(rows!.gaps), page: Number(rows!.page) }).toEqual({ images: 1, gaps: 0, page: 0 });
    } finally { await e.executeRaw(`DROP TABLE IF EXISTS ${CAPTURE_IMAGES}`); await e.executeRaw(`DROP TABLE IF EXISTS ${CAPTURE_GAPS}`); }
  }, 120_000);

  test('a brain in another schema captures into its own side tables, never into public ones', async () => {
    const e = clone!.engine;
    const schema = `pgcap_s_${process.pid}`;
    const dPublic = dir(); const dOther = dir();
    await installCaptureHooks(e, dPublic);
    await e.executeRaw(`CREATE SCHEMA ${schema}`);
    await e.executeRaw(`CREATE TABLE ${schema}.pages (id serial PRIMARY KEY, source_id text NOT NULL DEFAULT 'default', slug text NOT NULL, title text, knowledge_revision text, updated_at timestamptz DEFAULT now())`);
    await e.executeRaw(`INSERT INTO ${schema}.pages (slug, title) VALUES ('notes/other-schema', 'before')`);
    const other = new PostgresEngine();
    try {
      await other.connect({ database_url: urlOf(e), poolSize: 1 });
      await other.executeRaw(`SET search_path = ${schema}`);
      await installCaptureHooks(other, dOther);
      await other.executeRaw(`UPDATE pages SET title = 'after' WHERE slug = 'notes/other-schema'`);
      const [own] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.${CAPTURE_IMAGES} WHERE op = 'U'`);
      const [pub] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM public.${CAPTURE_IMAGES} WHERE op = 'U' AND old->>'title' = 'before'`);
      expect({ own: Number(own!.n), pub: Number(pub!.n) }).toEqual({ own: 1, pub: 0 });
      await removeCaptureHooks(other, dOther);
    } finally {
      await other.disconnect().catch(() => undefined);
      await e.executeRaw(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
      await removeCaptureHooks(e, dPublic);
    }
  }, 120_000);

  test('a root sample is reserved before the primary call sends anything', async () => {
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    await closeCaptureReaders();
    const order: string[] = [];
    const original = e.putPage;
    (e as { putPage: unknown }).putPage = function (this: PostgresEngine, ...a: Parameters<PostgresEngine['putPage']>) { order.push('call'); return original.apply(this, a); };
    try {
      const { wrapped, books, sampler, d } = await shadowed(e, () => { order.push('reserve'); return true; });
      try {
        await wrapped.putPage(SLUG, page('ordered'));
        await sampler.settle(10_000);
        expect({ order, events: books.events.length }).toEqual({ order: ['reserve', 'call'], events: 1 });
      } finally { await closeCaptureReaders(); await removeCaptureHooks(e, d); }
    } finally { (e as { putPage: unknown }).putPage = original; }
  }, 120_000);

  test('with no capture there, the reader ticks every few seconds, not four times a second', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const sampler = createWriteSampler({ rate: 1, active: () => true, send: () => true });
    await sampler.prepare(e); // no capture installed: every tick fails over to the bare snapshot
    try {
      const first = captureReader(e).mark()?.at;
      await sleep(1_500);
      const later = captureReader(e).mark()?.at;
      expect({ ticked: first !== undefined, idle: later === first }).toEqual({ ticked: true, idle: true });
    } finally { await closeCaptureReaders(); }
  }, 60_000);

  test('a comparison past its deadline sends no further statement on the reader connection', async () => {
    const e = clone!.engine;
    let late = false;
    const gated = untilLate(e, () => late);
    const before = await gated.executeRaw<{ one: number }>(`SELECT 1 AS one`);
    late = true;
    const after = await gated.executeRaw(`SELECT 1 AS one`).then(() => 'sent', (error) => (error as { code?: string }).code);
    expect({ before: before[0]?.one, after }).toEqual({ before: 1, after: '57014' });
  }, 30_000);
});

function release_(sql: ReturnType<typeof postgres>): void { void sql.end({ timeout: 5 }).catch(() => undefined); }
