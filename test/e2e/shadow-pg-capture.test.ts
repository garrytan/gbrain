/**
 * Order-safe Postgres write capture (plan pgcapture v2, lane-owner ruling EMBER-pgcapture-plan:2143-PST).
 * 1. Protects: with the capture installed, a Postgres brain samples writes at rate 1.0 inside and outside transactions while the primary's write order is
 *    exactly its order with sampling off: a sampled write is sent at once (it waits on another session's row lock like any write), and its before and
 *    after pictures come from the capture's side table after it commits. A later write on another path keeps the later value and the earlier sample is
 *    `moved`. In a transaction, page and link writes compare; a rolled-back one never does. The capture never takes a transaction past 64
 *    subtransactions (Condition C), `stop` leaves nothing behind, and a role that may not install it gets nothing half-installed.
 * 2. Regression it catches: the sampler held a sampled write's statements until its preimage was read, so a later write could save first (#10350);
 *    master turned Postgres sampling off (POSTGRES_SAMPLING_OFF), so Postgres had no write coverage at all. Red on master f69f5692f2: there is no
 *    capture module, and every rate-1 Postgres write books `postgres_sampling_off`.
 * 3. Existing coverage: test/e2e/shadow-write-order.test.ts keeps the five later-write paths; test/e2e/shadow-write-compare.test.ts runs the comparison
 *    scenarios. None drives the capture's own losses (rollback, budget, generation, held-open transaction).
 * 4. No production seam: the real wrapShadowEngine + createWriteSampler + installCaptureHooks on a real Postgres clone at pool sizes 1 and 4.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { CAPTURE_TABLES, CAPTURE_TRIGGERS, captureIntact, captureManifestPath, ensureCaptureHooks, installCaptureHooks, removeCaptureHooks } from '../../src/shadow/capture-hooks.ts';
import { TICK_MS, captureReader, closeCaptureReader, closeCaptureReaders } from '../../src/shadow/pg-capture.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { hasDatabase } from './helpers.ts';

const SLUG = 'notes/capture-example';
const page = (title: string) => ({ type: 'note', title, compiled_truth: title, timeline: '' }) as never;
const pause = (): Promise<void> => new Promise((r) => setImmediate(r));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
type Ev = { t: string; op: string; outcome?: string; reason?: string; moved?: boolean; pre?: unknown; post?: unknown; v?: number };
type Raw = { reserve(): Promise<{ unsafe(q: string): Promise<unknown>; release(): void }>; unsafe(q: string): Promise<unknown>; begin(run: (t: { unsafe(q: string): Promise<unknown> }) => Promise<unknown>): Promise<unknown> };
const raw = (e: PostgresEngine): Raw => (e as unknown as { connectionManager: { read(): Raw } }).connectionManager.read();
const urlOf = (e: PostgresEngine): string => (e as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;
const reason = (e: Ev): string => e.reason ?? (e.pre !== undefined ? (e.moved ? 'moved' : 'compared') : 'sample');

(hasDatabase() ? describe : describe.skip)('order-safe Postgres write capture', () => {
  const clones: Array<{ engine: PostgresEngine; close: () => Promise<void> }> = [];
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  const pools = [1, 4] as const;
  const dirs: string[] = [];
  const dir = (): string => { const d = mkdtempSync('/var/tmp/pgcap-test-'); dirs.push(d); return d; };
  const templates: Array<Awaited<ReturnType<typeof persistencePostgresTemplate>>> = [];
  beforeAll(async () => {
    assertSafeE2eDatabaseUrl(process.env.DATABASE_URL!);
    for (const size of pools) { const t = await persistencePostgresTemplate(process.env.DATABASE_URL!, size); templates.push(t); clones.push(await t.clone()); }
    template = templates[0];
  }, 180_000);
  afterAll(async () => {
    await closeCaptureReaders();
    for (const c of clones) await c.close().catch(() => undefined);
    for (const t of templates) await t.dispose().catch(() => undefined);
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  }, 120_000);

  /** A capture on `e` (installed fresh), a rate-1 sampler that keeps every event, and the wrapped engine. */
  /** Reservation tokens (B1 item 11) as a fake supervisor keeps them: `open` are reserved and not yet consumed by a line; `misused` counts a line whose token was never reserved or was consumed before. */
  const tokens = { next: 1, open: new Set<number>(), reserved: 0, consumed: 0, misused: 0 };
  async function shadowed(e: PostgresEngine, rate = 1): Promise<{ wrapped: PostgresEngine; events: Ev[]; sampler: ReturnType<typeof createWriteSampler>; d: string }> {
    const d = dir();
    await installCaptureHooks(e, d);
    const events: Ev[] = [];
    const sampler = createWriteSampler({
      rate, active: () => true,
      send: (line, token) => { if (token !== undefined) { if (tokens.open.delete(token)) tokens.consumed++; else tokens.misused++; } events.push(JSON.parse(line)); return true; },
      reserve: () => { const t = tokens.next++; tokens.open.add(t); tokens.reserved++; return t; },
      release: (t) => { tokens.open.delete(t); },
    });
    await sampler.prepare(e);
    const wrapped = wrapShadowEngine(e, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as PostgresEngine;
    return { wrapped, events, sampler, d };
  }

  test('outside a transaction: the sampled write is sent at once, a later write on another path keeps the later value, and the earlier sample is moved', async () => {
    const LATER: Record<string, (e: PostgresEngine) => Promise<unknown>> = {
      'read().unsafe': (e) => raw(e).unsafe(`UPDATE pages SET title = 'second' WHERE slug = '${SLUG}'`),
      'unwrapped putPage': (e) => e.putPage(SLUG, page('second')),
      'read().begin': (e) => raw(e).begin((t) => t.unsafe(`UPDATE pages SET title = 'second' WHERE slug = '${SLUG}'`)),
      'reserve().unsafe': async (e) => { const r = await raw(e).reserve(); try { await r.unsafe(`UPDATE pages SET title = 'second' WHERE slug = '${SLUG}'`); } finally { r.release(); } },
    };
    const got: Record<string, unknown> = {};
    for (const [i, size] of pools.entries()) {
      const e = clones[i]!.engine;
      await e.putPage(SLUG, page('initial'));
      const { wrapped, events, sampler, d } = await shadowed(e);
      for (const [path, later] of Object.entries(LATER)) {
        events.length = 0;
        await e.putPage(SLUG, page('initial'));
        const first = wrapped.putPage(SLUG, page('first'));
        for (let k = 0; k < 3; k++) await pause();
        await later(e);
        await first;
        await sampler.settle(10_000);
        const [row] = await e.executeRaw<{ title: string }>('SELECT title FROM pages WHERE slug = $1', [SLUG]);
        got[`pool ${size} ${path}`] = { ...(size === 1 ? { saved: row!.title } : {}), events: events.map(reason) };
      }
      // An unordered pair on 4 connections commits in either order: the sample is moved either way (the other write touched the page after the call).
      await removeCaptureHooks(e, d);
    }
    const want = Object.fromEntries(Object.keys(got).map((k) => [k, { ...(k.startsWith('pool 1 ') ? { saved: 'second' } : {}), events: ['moved'] }]));
    expect(got).toEqual(want);
  }, 240_000);

  test('a sampled write waits on another session\'s row lock like any write: nothing of the shadow runs before it', async () => {
    const e = clones[1]!.engine;
    await e.putPage(SLUG, page('initial'));
    const { wrapped, events, sampler, d } = await shadowed(e);
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    try {
      const release = Promise.withResolvers<void>();
      const holding = Promise.withResolvers<void>();
      const held = other.begin(async (t) => { await t.unsafe(`SELECT 1 FROM pages WHERE slug = '${SLUG}' FOR UPDATE`); holding.resolve(); await release.promise; });
      await holding.promise;
      const write = wrapped.putPage(SLUG, page('first'));
      let waiting = 0;
      for (let k = 0; k < 100 && waiting === 0; k++) {
        await sleep(50);
        const [r] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' AND query NOT LIKE '%shadow%'`);
        waiting = Number(r!.n);
      }
      const [pre] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND query LIKE '%shadow write preimage%' AND state = 'active' AND pid <> pg_backend_pid()`);
      release.resolve();
      await held; await write;
      await sampler.settle(10_000);
      expect({ waiting, preimageReads: Number(pre!.n), events: events.map(reason) }).toEqual({ waiting: 1, preimageReads: 0, events: ['compared'] });
    } finally { await other.end({ timeout: 5 }); await removeCaptureHooks(e, d); }
  }, 120_000);

  test('a void root write is capture_unowned, a root addLink is compared (its one row names its transaction), a write that changes nothing is zero_effect, and no event is postgres_sampling_off', async () => {
    const e = clones[1]!.engine;
    await e.putPage(SLUG, page('initial'));
    await e.putPage('notes/capture-other', page('other'));
    const { wrapped, events, sampler, d } = await shadowed(e);
    try {
      await wrapped.addLink(SLUG, 'notes/capture-other', 'ctx', 'mentions');
      // The addLink sample must finish before the next write to the same page: a later write would move it.
      await sampler.settle(10_000);
      await wrapped.setPageEmbeddingSignature(SLUG, { signature: 'first' });
      await wrapped.removeLink(SLUG, 'notes/capture-missing-target');
      await sampler.settle(10_000);
      const byOp = Object.fromEntries(events.map((ev) => [ev.op, [reason(ev), ev.outcome === 'uncomparable']]));
      expect(events.map(reason)).not.toContain('postgres_sampling_off');
      // The uncomparable two never count toward the write bar.
      expect(byOp).toEqual({ addLink: ['compared', false], setPageEmbeddingSignature: ['capture_unowned', true], removeLink: ['zero_effect', true] });
    } finally { await removeCaptureHooks(e, d); }
  }, 120_000);

  test('inside a transaction: page and link writes compare, on the plain, reserved-lane and import paths', async () => {
    const e = clones[1]!.engine;
    await e.putPage(SLUG, page('initial'));
    await e.putPage('notes/capture-other', page('other'));
    const { wrapped, events, sampler, d } = await shadowed(e);
    try {
      await wrapped.transaction(async (tx) => { await tx.putPage(SLUG, page('in-tx')); });
      await sampler.settle(10_000);
      expect(events.map(reason)).toEqual(['compared']);
      events.length = 0;
      await wrapped.transaction(async (tx) => { await tx.putPage(SLUG, page('in-tx-2')); await tx.addLink(SLUG, 'notes/capture-other', 'ctx', 'mentions'); });
      await sampler.settle(10_000);
      // A page write and a link write in one transaction: the capture sees the transaction, not each statement, so neither write's before
      // picture can leave out the other's change; judge() names them uncomparable (plan v2 deviation, named in READY).
      expect(events.map(reason).sort()).toEqual(['in_transaction_later_write', 'in_transaction_prior_write']);
      events.length = 0;
      await wrapped.withReservedConnection(async (conn: any) => conn.transaction(async (tx: PostgresEngine) => { await tx.putPage(SLUG, page('lane')); }));
      await sampler.settle(10_000);
      expect(events.map(reason)).toEqual(['compared']);
      events.length = 0;
      const { withImportTransaction } = await import('../../src/core/import-file.ts');
      await withImportTransaction(wrapped, { slug: SLUG, page: page('import'), hadExisting: true } as never);
      await sampler.settle(10_000);
      expect(events.filter((ev) => ev.op === 'putPage').map(reason)).toEqual(['compared']);
    } finally { await removeCaptureHooks(e, d); }
  }, 120_000);

  test('a page write and then its derived-link replacement in one transaction compare only when the replacement changes no link; one that writes a link to another page, or adds or removes a self-link, is in_transaction_other_write', async () => {
    const e = clones[1]!.engine;
    const PAGE = 'notes/capture-derived'; // its own page: the earlier tests leave links on the shared page, which a first replacement would remove
    await e.putPage(PAGE, page('initial'));
    await e.putPage('notes/capture-other', page('other'));
    const { wrapped, events, sampler, d } = await shadowed(e);
    const link = (to: string) => ({ from_slug: PAGE, to_slug: to, link_type: 'mentions', link_source: 'markdown', context: to });
    const save = (body: string, links: Array<ReturnType<typeof link>>) => wrapped.transaction(async (tx) => {
      await tx.putPage(PAGE, page(body));
      const snap = (await tx.readPageSnapshot(PAGE))!;
      await tx.replaceDerivedLinks({ slug: PAGE, sourceId: 'default', expectedRevision: snap.revision, sourceIncarnation: snap.sourceIncarnation }, links as never);
    });
    const selfLinks = async () => (await e.getLinks(PAGE)).filter((l) => l.to_slug === PAGE).length;
    try {
      const verdicts: Array<[string, number]> = [];
      const steps = [['no links', []], ['links another page', [link('notes/capture-other')]], ['adds a self-link', [link('notes/capture-other'), link(PAGE)]],
        ['removes the self-link', [link('notes/capture-other')]], ['keeps its links', [link('notes/capture-other')]]] as const;
      for (const [body, links] of steps) {
        await save(body, [...links]);
        await sampler.settle(10_000);
        verdicts.push([events.filter((ev) => ev.op === 'putPage').map(reason).join(','), await selfLinks()]);
        events.length = 0;
      }
      // The replay runs the page write alone and the read-back reads only the links among the copied pages, so a link the replacement writes to another page
      // is never compared: an engine that dropped it would still pass. Any link the replacement writes, removes or changes books in_transaction_other_write;
      // a page write whose replacement leaves every link as it was still compares.
      expect(verdicts).toEqual([['compared', 0], ['in_transaction_other_write', 0], ['in_transaction_other_write', 1], ['in_transaction_other_write', 0], ['compared', 0]]);
    } finally { await removeCaptureHooks(e, d); }
  }, 120_000);

  test('rolled-back writes never compare: a thrown callback, a caught savepoint rollback, a failed COMMIT', async () => {
    const e = clones[1]!.engine;
    await e.putPage(SLUG, page('initial'));
    const { wrapped, events, sampler, d } = await shadowed(e);
    try {
      await expect(wrapped.transaction(async (tx) => { await tx.putPage(SLUG, page('thrown')); throw new Error('caller'); })).rejects.toThrow('caller');
      await sampler.settle(10_000);
      expect(events.map(reason)).toEqual(['rolled_back']);
      events.length = 0;
      await wrapped.transaction(async (tx) => {
        await tx.transaction(async (inner) => { await inner.putPage(SLUG, page('undone')); throw new Error('inner'); }).catch(() => undefined);
        await tx.putPage(SLUG, page('kept'));
      });
      await sampler.settle(10_000);
      expect(events.map(reason)).toEqual(['rolled_back', 'compared']);
      events.length = 0;
      await e.executeRaw(`CREATE OR REPLACE FUNCTION pgcap_fail_commit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.title = 'fail-at-commit' THEN RAISE EXCEPTION 'deferred refusal'; END IF; RETURN NULL; END $$`);
      await e.executeRaw(`CREATE CONSTRAINT TRIGGER pgcap_fail_commit AFTER INSERT OR UPDATE ON pages DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION pgcap_fail_commit()`);
      try {
        await expect(wrapped.transaction(async (tx) => { await tx.putPage(SLUG, page('fail-at-commit')); })).rejects.toThrow();
        await sampler.settle(10_000);
        expect(events.map(reason)).toEqual(['rolled_back']);
      } finally { await e.executeRaw(`DROP TRIGGER IF EXISTS pgcap_fail_commit ON pages`); }
    } finally { await removeCaptureHooks(e, d); }
  }, 120_000);

  test('Condition C: 200 captured statements in one transaction on pool 4 keep the transaction at 64 subtransactions or fewer and save every write', async () => {
    const e = clones[1]!.engine;
    await e.putPage(SLUG, page('initial'));
    const d = dir();
    await installCaptureHooks(e, d);
    const watcher = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    try {
      let peak = { count: 0, overflowed: false };
      await e.transaction(async (tx) => {
        const [{ pid }] = await tx.executeRaw<{ pid: number }>('SELECT pg_backend_pid() AS pid') as [{ pid: number }];
        for (let i = 0; i < 200; i++) await tx.executeRaw(`UPDATE pages SET title = $1 WHERE slug = $2`, [`t${i}`, SLUG]);
        const [s] = await watcher.unsafe(`SELECT s.subxact_count::int AS count, s.subxact_overflowed AS overflowed FROM pg_stat_get_backend_idset() AS id, pg_stat_get_backend_subxact(id) AS s WHERE pg_stat_get_backend_pid(id) = $1`, [pid]);
        peak = { count: Number(s!.count), overflowed: s!.overflowed === true };
      });
      const [row] = await e.executeRaw<{ title: string }>('SELECT title FROM pages WHERE slug = $1', [SLUG]);
      const [c] = await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM engine_shadow_row_images WHERE op = 'C'`);
      expect({ title: row!.title, overflowed: peak.overflowed, under: peak.count <= 64, marker: Number(c!.n) }).toEqual({ title: 't199', overflowed: false, under: true, marker: 1 });
    } finally { await watcher.end({ timeout: 5 }); await removeCaptureHooks(e, d); }
  }, 120_000);

  test('stop drops the triggers, the function and all three tables; a repair starts a new generation', async () => {
    const e = clones[1]!.engine;
    const d = dir();
    await installCaptureHooks(e, d);
    expect(await captureIntact(e)).toBe(true);
    await e.executeRaw(`ALTER TABLE pages DISABLE TRIGGER ${CAPTURE_TRIGGERS.upd}`);
    expect(await captureIntact(e)).toBe(false);
    const [g0] = await e.executeRaw<{ g: string }>(`SELECT generation::text AS g FROM engine_shadow_capture_state`);
    expect(await ensureCaptureHooks(e, d)).toBe(true);
    const [g1] = await e.executeRaw<{ g: string }>(`SELECT generation::text AS g FROM engine_shadow_capture_state`);
    expect(await captureIntact(e)).toBe(true);
    expect(g1!.g).not.toBe(g0!.g);
    await removeCaptureHooks(e, d);
    const [left] = await e.executeRaw<{ tables: number; triggers: number; fns: number }>(`SELECT
      (SELECT count(*)::int FROM unnest($1::text[]) t WHERE to_regclass(t) IS NOT NULL) AS tables,
      (SELECT count(*)::int FROM pg_trigger WHERE tgname = ANY($2::text[])) AS triggers,
      (SELECT count(*)::int FROM pg_proc WHERE proname = 'gbrain_shadow_capture') AS fns`, [[...CAPTURE_TABLES], Object.values(CAPTURE_TRIGGERS)]);
    expect({ ...left, manifest: existsSync(captureManifestPath(d)) }).toEqual({ tables: 0, triggers: 0, fns: 0, manifest: false });
  }, 120_000);

  test('a role that does not own the brain tables cannot install the capture, and nothing is left half-installed', async () => {
    const e = clones[1]!.engine;
    const role = `pgcap_r_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
    await e.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'pgcap-example'`);
    await e.executeRaw(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${role}`);
    const url = new URL(urlOf(e)); url.username = role; url.password = 'pgcap-example'; // CI's Postgres checks passwords
    const as = new PostgresEngine();
    const d = dir();
    try {
      await as.connect({ database_url: url.toString(), poolSize: 1 });
      await expect(installCaptureHooks(as, d)).rejects.toThrow();
      const [left] = await e.executeRaw<{ tables: number; triggers: number; fns: number }>(`SELECT
        (SELECT count(*)::int FROM unnest($1::text[]) t WHERE to_regclass(t) IS NOT NULL) AS tables,
        (SELECT count(*)::int FROM pg_trigger WHERE tgname = ANY($2::text[])) AS triggers,
        (SELECT count(*)::int FROM pg_proc WHERE proname = 'gbrain_shadow_capture') AS fns`, [[...CAPTURE_TABLES], Object.values(CAPTURE_TRIGGERS)]);
      expect({ ...left, manifest: existsSync(captureManifestPath(d)) }).toEqual({ tables: 0, triggers: 0, fns: 0, manifest: false });
    } finally {
      await as.disconnect().catch(() => undefined);
      await e.executeRaw(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${role}`).catch(() => undefined);
      await e.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
  }, 120_000);

  test('history: a transaction open from before the call that commits after it moves the sample; a stop and restart inside the window is capture_off', async () => {
    const e = clones[1]!.engine;
    await e.putPage(SLUG, page('initial'));
    await e.putPage('notes/capture-other', page('other'));
    const { wrapped, events, sampler, d } = await shadowed(e);
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    try {
      // A writer whose transaction began before the sample's window and commits after the call: the sampled write waits on its row lock, so the
      // writer is not in the window's snapshot, and its change to the same page moves the sample.
      const go = Promise.withResolvers<void>(); const begun = Promise.withResolvers<void>();
      const early = other.begin(async (t) => { await t.unsafe(`UPDATE pages SET title = 'early' WHERE slug = '${SLUG}'`); begun.resolve(); await go.promise; });
      await begun.promise;
      await sleep(600); // the window's tick is taken while the early transaction is open
      const write = wrapped.putPage(SLUG, page('late'));
      await sleep(200);
      go.resolve(); await early; await write;
      await sampler.settle(10_000);
      expect(events.map(reason)).toEqual(['moved']);
      events.length = 0;
      // The capture is removed and installed again after the transaction's window began: nothing proves the capture was on all along.
      await wrapped.transaction(async (tx) => {
        await removeCaptureHooks(e, d);
        await installCaptureHooks(e, d);
        await tx.putPage(SLUG, page('window'));
      });
      await sampler.settle(10_000);
      expect(events.map(reason)).toEqual(['capture_off']);
    } finally { await other.end({ timeout: 5 }); await removeCaptureHooks(e, d); }
  }, 120_000);

  // One-shot CLI writes (lane-owner ruling EMBER-swapgap-plan-doit:1828-PST): the reader's first tick could run before the primary connected.
  test('a reader whose first connects fail keeps start() waiting and retries soon: start() resolves with a mark once a tick succeeds', async () => {
    const e = clones[1]!.engine;
    const d = dir();
    await installCaptureHooks(e, d);
    const late = { connectedDatabaseUrl: undefined as string | undefined } as unknown as PostgresEngine; // not connected yet, as at attach time in a CLI process
    const reader = captureReader(late);
    try {
      setTimeout(() => { (late as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl = urlOf(e); }, 40);
      const t0 = performance.now();
      await reader.start();
      const waited = performance.now() - t0;
      expect({ mark: reader.mark() !== undefined, generation: reader.mark()?.generation !== null, fast: waited < TICK_MS }).toEqual({ mark: true, generation: true, fast: true });
    } finally { await closeCaptureReader(late); await removeCaptureHooks(e, d); }
  }, 60_000);

  test('a reader that can never connect ends start() within the fast retries, with no mark', async () => {
    const never = { connectedDatabaseUrl: undefined } as unknown as PostgresEngine;
    const reader = captureReader(never);
    try {
      const t0 = performance.now();
      await reader.start();
      expect({ mark: reader.mark(), bounded: performance.now() - t0 < 2_000 }).toEqual({ mark: undefined, bounded: true });
    } finally { await closeCaptureReader(never); }
  }, 60_000);

  test('every sample reserved at sampling time (B1 item 11) is consumed by exactly one line, at the root and in transactions, committed or rolled back', () => {
    expect(tokens.reserved).toBeGreaterThan(10); // the tests above reserved samples on every path
    expect({ open: [...tokens.open], misused: tokens.misused, consumed: tokens.consumed }).toEqual({ open: [], misused: 0, consumed: tokens.reserved });
  });
});
