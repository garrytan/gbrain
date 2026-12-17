/**
 * Order-safe Postgres write capture, the final review's fixes (ship review pass 3 of the capture lane, lane-owner ruling EMBER-pgcapture-final:0546-PST:
 * every fix carries a fail-first test, committed before its fix).
 * 1. Protects: a purge's capture sweep never aborts the purge for a role that holds only one of SELECT and DELETE on the images; a fact purge leaves
 *    no capture copy of the purged text; install and stop act only on the brain schema's own capture objects and on the triggers and function the
 *    capture made; start never leaves a capture running that nothing trims (an unseeded shadow, a capture a lost manifest hides) and fails when it
 *    cannot remove one; the trim makes progress on any backlog; closing a reader is bounded while its connection is stuck; and a write whose capture
 *    could record nothing (both side tables locked) still breaks every window it falls in.
 * 2. Regression it catches: 42501 from a sweep that checked the two privileges as "either"; the old page body, purged fact included, kept in
 *    engine_shadow_row_images; a stop under search_path "s, public" that dropped or failed on public's capture; a stop that dropped an application's
 *    trigger and function of the same names; an unseeded start that installed a capture no process trims; a start that returned 0 with a capture it
 *    could not remove; a trim that rolled back all its work at the statement timeout; a close that waited for a blocked tick; a sample compared across
 *    a write whose capture was lost with only a WARNING.
 *    Red on 040292ea4e (the head the review read): each test below fails there.
 * 3. Existing coverage: test/e2e/shadow-pg-capture-hardening.test.ts (pass-1 failure edges), test/e2e/shadow-pg-capture.test.ts (ordinary path).
 * 4. No production seam: the real capture, reader, sampler, purge operation and engine shadow start on a real Postgres clone; the stand-ins are the
 *    sampler's supervisor callbacks, a test-only row trigger that makes deleting an image slow, and the addon loader (start loads no Rust code here).
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import postgres from '#postgres';
import { PostgresEngine } from '../../src/core/postgres-engine.ts';
import { newMirrorCounters } from '../../src/shadow/mirror.ts';
import { wrapShadowEngine } from '../../src/shadow/wrapper.ts';
import { createWriteSampler } from '../../src/shadow/write-capture.ts';
import { CAPTURE_FUNCTION, CAPTURE_GAPS, CAPTURE_IMAGES, CAPTURE_LOST, CAPTURE_STATE, CAPTURE_TRIGGERS, captureIntact, ensureCaptureHooks, installCaptureHooks, removeCaptureHooks, scrubCapturedPages } from '../../src/shadow/capture-hooks.ts';
import { captureReader, closeCaptureReader, closeCaptureReaders, type CaptureJob, type CaptureReads } from '../../src/shadow/pg-capture.ts';
import { runEngineShadow } from '../../src/commands/engine-shadow.ts';
import { deleteSourceRow } from '../../src/core/source-delete.ts';
import { scrubCapturedSource } from '../../src/core/persistence/capture-scrub.ts';
import { runManagedSourceLifecycle } from '../../src/core/persistence/source-lifecycle.ts';
import { registerLocalWriter } from '../../src/core/persistence/identity.ts';
import { claimWorktree } from '../../src/core/persistence/ownership.ts';
import { join } from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { operations } from '../../src/core/operations.ts';
import { persistencePostgresTemplate } from '../helpers/persistence-postgres.ts';
import { assertSafeE2eDatabaseUrl } from '../helpers/db-guard.ts';
import { beliefBrain, beliefPage } from '../helpers/belief-ledger.ts';
import { withEnv } from '../helpers/with-env.ts';
import { hasDatabase } from './helpers.ts';

const SLUG = 'notes/capture-final';
const page = (title: string) => ({ type: 'note', title, compiled_truth: title, timeline: '' }) as never;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
type Ev = { t: string; op: string; outcome?: string; reason?: string; moved?: boolean; pre?: unknown };
const urlOf = (e: PostgresEngine): string => (e as unknown as { connectedDatabaseUrl: string }).connectedDatabaseUrl;
const reason = (e: Ev): string => e.reason ?? (e.pre !== undefined ? (e.moved ? 'moved' : 'compared') : 'sample');
const roleName = (tag: string): string => `pgfin_${tag}_${process.pid}_${Math.floor(Math.random() * 1e6)}`;
const TRIGGER_NAMES = Object.values(CAPTURE_TRIGGERS);

(hasDatabase() ? describe : describe.skip)('order-safe Postgres write capture: final review fixes', () => {
  let template: Awaited<ReturnType<typeof persistencePostgresTemplate>> | undefined;
  let clone: { engine: PostgresEngine; close: () => Promise<void> } | undefined;
  const dirs: string[] = [];
  const dir = (): string => { const d = mkdtempSync('/var/tmp/pgcap-final-'); dirs.push(d); return d; };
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

  /** Capture triggers on the clone's brain tables, by name (any function). */
  const triggerCount = async (e: PostgresEngine): Promise<number> =>
    Number((await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace ns ON ns.oid = c.relnamespace
      WHERE ns.nspname = 'public' AND t.tgname = ANY($1::text[])`, [TRIGGER_NAMES]))[0]!.n);

  test('a role with only one of SELECT and DELETE on the images skips the purge sweep instead of aborting the purge (p3 specialist-batched#1)', async () => {
    const e = clone!.engine;
    const d = dir();
    await installCaptureHooks(e, d);
    const selectOnly = roleName('sel'); const deleteOnly = roleName('del');
    const got: Record<string, unknown> = {};
    try {
      for (const [role, grant] of [[selectOnly, 'SELECT'], [deleteOnly, 'DELETE']] as const) {
        await e.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'pgcap-example' NOSUPERUSER NOBYPASSRLS`);
        await e.executeRaw(`GRANT ${grant} ON ${CAPTURE_IMAGES} TO ${role}`);
        await e.executeRaw(`GRANT INSERT ON ${CAPTURE_GAPS} TO ${role}`);
        const url = new URL(urlOf(e)); url.username = role; url.password = 'pgcap-example'; // CI's Postgres checks passwords
        const as = postgres(url.toString(), { max: 1, onnotice: () => undefined });
        try {
          got[grant] = await as.begin(async (t) => scrubCapturedPages({ executeRaw: ((s: string, p?: unknown[]) => t.unsafe(s, p as never)) as never }, 'default', [SLUG], [1]))
            .then((n) => n, (error) => `failed ${(error as { code?: string }).code}`);
        } finally { await as.end({ timeout: 5 }); }
      }
      expect(got).toEqual({ SELECT: 0, DELETE: 0 });
    } finally {
      await removeCaptureHooks(e, d);
      for (const r of [selectOnly, deleteOnly]) {
        await e.executeRaw(`DROP OWNED BY ${r}`).catch(() => undefined);
        await e.executeRaw(`DROP ROLE IF EXISTS ${r}`).catch(() => undefined);
      }
    }
  }, 120_000);

  test('after a fact purge, no capture table holds the purged text (p3 outside-voice#2)', async () => {
    const claim = `Door code is ${Math.floor(1000 + Math.random() * 9000)} for final capture`;
    const purgeOp = operations.find((o) => o.name === 'purge_fact')!;
    await beliefBrain(async (b) => {
      const slug = 'companies/acme-example';
      await b.put(slug, beliefPage({ facts: [claim, 'Acme Example ships widgets'] }));
      const d = dir();
      await installCaptureHooks(b.engine, d);
      try {
        const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 AND expired_at IS NULL ORDER BY id LIMIT 1', [b.sourceId, claim]);
        const dry = await purgeOp.handler(b.ctx, { id: Number(row!.id), dry_run: true }) as Record<string, unknown>;
        await purgeOp.handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
        const [left] = await b.engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_IMAGES} WHERE old::text LIKE $1 OR n::text LIKE $1`, [`%${claim}%`]);
        const [body] = await b.engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM pages WHERE compiled_truth LIKE $1`, [`%${claim}%`]);
        expect({ imagesWithClaim: Number(left!.n), pagesWithClaim: Number(body!.n) }).toEqual({ imagesWithClaim: 0, pagesWithClaim: 0 });
      } finally { await removeCaptureHooks(b.engine, d); }
    }, { managed: true, databaseUrl: process.env.DATABASE_URL! });
  }, 180_000);

  test('a fact purge also scrubs captured old bodies of a page whose live body no longer holds the fact (p4 specialist-batched#1)', async () => {
    const claim = `Gate code is ${Math.floor(1000 + Math.random() * 9000)} for an earlier body`;
    const purgeOp = operations.find((o) => o.name === 'purge_fact')!;
    await beliefBrain(async (b) => {
      const slug = 'companies/widget-co';
      await b.put(slug, beliefPage({ facts: [claim, 'Widget Co ships gears'] }));
      const d = dir();
      await installCaptureHooks(b.engine, d);
      try {
        // An edit that drops the claim from the live body: the capture keeps the old body, claim included; the fact row stays for purge to find.
        await b.put(slug, beliefPage({ facts: ['Widget Co ships gears'] }));
        const [row] = await b.engine.executeRaw<{ id: number }>('SELECT id FROM facts WHERE source_id = $1 AND fact = $2 ORDER BY id LIMIT 1', [b.sourceId, claim]);
        expect(row).toBeDefined();
        const imagesWithClaim = async (): Promise<number> => Number((await b.engine.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_IMAGES} WHERE old::text LIKE $1 OR n::text LIKE $1`, [`%${claim}%`]))[0]!.n);
        expect(await imagesWithClaim()).toBeGreaterThan(0); // positive control: the capture holds the old body
        const dry = await purgeOp.handler(b.ctx, { id: Number(row!.id), dry_run: true }) as Record<string, unknown>;
        await purgeOp.handler(b.ctx, { id: Number(row!.id), confirm: dry.confirm_token, expected_revision: dry.expected_revision, request_id: randomUUID() });
        expect(await imagesWithClaim()).toBe(0);
      } finally { await removeCaptureHooks(b.engine, d); }
    }, { managed: true, databaseUrl: process.env.DATABASE_URL! });
  }, 180_000);

  test('under search_path "s, public", stop leaves public\'s capture whole and install makes the capture in s (p3 outside-voice#1)', async () => {
    const e = clone!.engine;
    const schema = `pgfin_s_${process.pid}`;
    const dPublic = dir(); const dOther = dir();
    await installCaptureHooks(e, dPublic);
    await e.executeRaw(`CREATE SCHEMA ${schema}`);
    await e.executeRaw(`CREATE TABLE ${schema}.pages (id serial PRIMARY KEY, source_id text NOT NULL DEFAULT 'default', slug text NOT NULL, title text, knowledge_revision text, updated_at timestamptz DEFAULT now())`);
    await e.executeRaw(`INSERT INTO ${schema}.pages (slug, title) VALUES ('notes/s-schema', 'before')`);
    const other = new PostgresEngine();
    try {
      await other.connect({ database_url: urlOf(e), poolSize: 1 });
      await other.executeRaw(`SET search_path = ${schema}, public`);
      const stopWithNone = await removeCaptureHooks(other, dOther).then(() => 'ok', (error) => `failed ${(error as { code?: string }).code}`);
      const publicAfterStop = await captureIntact(e);
      const installed = await installCaptureHooks(other, dOther).then(() => 'ok', (error) => `failed ${(error as { code?: string }).code}`);
      const [own] = await e.executeRaw<{ ok: boolean }>(`SELECT to_regclass('${schema}.${CAPTURE_IMAGES}') IS NOT NULL AS ok`);
      await other.executeRaw(`UPDATE pages SET title = 'after' WHERE slug = 'notes/s-schema'`).catch(() => undefined);
      const [img] = own!.ok ? await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.${CAPTURE_IMAGES} WHERE op = 'U'`) : [{ n: 0 }];
      await removeCaptureHooks(other, dOther).catch(() => undefined);
      const publicAfterSecondStop = await captureIntact(e);
      expect({ stopWithNone, publicAfterStop, installed, ownTables: own!.ok, ownImages: Number(img!.n), publicAfterSecondStop })
        .toEqual({ stopWithNone: 'ok', publicAfterStop: true, installed: 'ok', ownTables: true, ownImages: 1, publicAfterSecondStop: true });
    } finally {
      await other.disconnect().catch(() => undefined);
      await e.executeRaw(`DROP SCHEMA ${schema} CASCADE`).catch(() => undefined);
      await removeCaptureHooks(e, dPublic);
    }
  }, 120_000);

  test('install and stop never replace or drop an application trigger or function that only shares the capture\'s names (p3 outside-voice#9)', async () => {
    const e = clone!.engine;
    const d = dir();
    const appFn = `pgfin_app_${process.pid}`;
    await e.executeRaw(`CREATE FUNCTION ${appFn}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN RETURN NULL; END $f$`);
    await e.executeRaw(`CREATE FUNCTION ${CAPTURE_FUNCTION}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN /* the application's own */ RETURN NULL; END $f$`);
    await e.executeRaw(`CREATE TRIGGER ${CAPTURE_TRIGGERS.upd} AFTER UPDATE ON pages FOR EACH STATEMENT EXECUTE FUNCTION ${appFn}()`);
    const theirs = async () => (await e.executeRaw<{ trig: string | null; fn: string | null }>(`SELECT
      (SELECT p.proname::text FROM pg_trigger t JOIN pg_proc p ON p.oid = t.tgfoid WHERE t.tgrelid = 'pages'::regclass AND t.tgname = '${CAPTURE_TRIGGERS.upd}') AS trig,
      (SELECT CASE WHEN prosrc LIKE '%application''s own%' THEN 'app' ELSE 'replaced' END FROM pg_proc WHERE proname = '${CAPTURE_FUNCTION}' AND pronamespace = 'public'::regnamespace) AS fn`))[0]!;
    try {
      const stopped = await removeCaptureHooks(e, d).then(() => 'ok', (error) => `failed ${(error as { code?: string }).code}`);
      const afterStop = await theirs();
      const install = await installCaptureHooks(e, d).then(() => 'installed', (error) => (error as { code?: string }).code);
      const afterInstall = await theirs();
      expect({ stopped, afterStop, install, afterInstall }).toEqual({ stopped: 'ok', afterStop: { trig: appFn, fn: 'app' }, install: 'capture_unavailable', afterInstall: { trig: appFn, fn: 'app' } });
    } finally {
      await e.executeRaw(`DROP TRIGGER IF EXISTS ${CAPTURE_TRIGGERS.upd} ON pages`).catch(() => undefined);
      await removeCaptureHooks(e, d).catch(() => undefined);
      await e.executeRaw(`DROP FUNCTION IF EXISTS ${CAPTURE_FUNCTION}()`).catch(() => undefined);
      await e.executeRaw(`DROP FUNCTION IF EXISTS ${appFn}()`).catch(() => undefined);
    }
  }, 120_000);

  /** engine shadow start on the clone, as a CLI run would do it, with a GBRAIN_HOME of its own. The addon loader is the only stand-in. */
  async function start(e: PostgresEngine, home: string, args: string[]): Promise<{ rc: number; out: string[] }> {
    const out: string[] = [];
    const config = { engine: 'postgres' as const, database_url: urlOf(e) };
    const view = new Proxy(e, { get: (t, p) => (p === 'disconnect' ? async () => undefined : Reflect.get(t, p, t)) });
    const deps = { config: () => config, out: (l: string) => out.push(l), err: (l: string) => out.push(l), openPrimary: async () => view as never, loadAddon: async () => ({ ok: true }) as never };
    let rc = 0;
    await withEnv({ GBRAIN_HOME: home }, async () => {
      if (args[0] === 'start') {
        expect(await runEngineShadow(['start', '--plan', ...args.slice(1)], deps)).toBe(0);
        const hash = out.find((l) => l.startsWith('plan_hash: '))!.slice('plan_hash: '.length);
        rc = await runEngineShadow(['start', '--yes', '--expect', hash, ...args.slice(1)], deps);
      } else rc = await runEngineShadow(args, deps);
    });
    return { rc, out };
  }

  test('an unseeded start installs no capture: no process would trim it, so writes would copy page bodies with no limit (p3 outside-voice#6)', async () => {
    const e = clone!.engine;
    const home = dir();
    try {
      const { rc } = await start(e, home, ['start', '--write-sample-rate', '1']);
      expect({ rc, captureTriggers: await triggerCount(e) }).toEqual({ rc: 0, captureTriggers: 0 });
    } finally { await start(e, home, ['stop']); await removeCaptureHooks(e, dir()).catch(() => undefined); }
  }, 120_000);

  test('a start that should leave no capture removes one the manifest does not name, and fails when it cannot (p3 outside-voice#8)', async () => {
    const e = clone!.engine;
    const home = dir();
    await installCaptureHooks(e, dir()); // an earlier capture whose manifest is elsewhere (lost)
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    try {
      const release = Promise.withResolvers<void>(); const holding = Promise.withResolvers<void>();
      const held = other.begin(async (t) => { await t.unsafe(`LOCK TABLE ${CAPTURE_STATE} IN ACCESS SHARE MODE`); holding.resolve(); await release.promise; });
      await holding.promise;
      const blocked = await start(e, home, ['start', '--write-sample-rate', '1']);
      release.resolve(); await held;
      const freed = await start(e, home, ['start', '--write-sample-rate', '1']);
      expect({ blockedRc: blocked.rc, freedRc: freed.rc, captureTriggers: await triggerCount(e) }).toEqual({ blockedRc: 3, freedRc: 0, captureTriggers: 0 });
    } finally { await other.end({ timeout: 5 }); await start(e, home, ['stop']); await removeCaptureHooks(e, dir()).catch(() => undefined); }
  }, 120_000);

  test('the trim makes progress on a backlog it cannot delete within one statement timeout (p3 outside-voice#7)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    const slow = `pgfin_slow_${process.pid}`;
    try {
      await e.executeRaw(`INSERT INTO ${CAPTURE_IMAGES} (rel, op, key, at) SELECT 'pages', 'U', g::text, now() - interval '30 minutes' FROM generate_series(1, 15000) g`);
      // Stands for a slow disk: each deleted image costs 1 ms, so the whole backlog needs about 15 s and one 10 s statement cannot delete it.
      await e.executeRaw(`CREATE FUNCTION ${slow}() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_sleep(0.001); RETURN OLD; END $f$`);
      await e.executeRaw(`CREATE TRIGGER ${slow} BEFORE DELETE ON ${CAPTURE_IMAGES} FOR EACH ROW EXECUTE FUNCTION ${slow}()`);
      void captureReader(e).start(); // the first tick queues a trim
      let left = 15000; let floor: string | null = null;
      for (let k = 0; k < 28 && left === 15000; k++) {
        await sleep(500);
        const [r] = await e.executeRaw<{ n: number; floor: string | null }>(`SELECT (SELECT count(*)::int FROM ${CAPTURE_IMAGES} WHERE op = 'U' AND rel = 'pages' AND at < now() - interval '20 minutes') AS n, (SELECT floor_xid::text FROM ${CAPTURE_STATE}) AS floor`);
        left = Number(r!.n); floor = r!.floor;
      }
      expect({ progressed: left < 15000, floorRaised: floor !== null }).toEqual({ progressed: true, floorRaised: true });
    } finally {
      await closeCaptureReaders();
      await e.executeRaw(`DROP TRIGGER IF EXISTS ${slow} ON ${CAPTURE_IMAGES}`).catch(() => undefined);
      await e.executeRaw(`DROP FUNCTION IF EXISTS ${slow}()`).catch(() => undefined);
      await removeCaptureHooks(e, d);
    }
  }, 120_000);

  test('closing a reader whose single connection is held by a blocked tick returns within seconds and books its queued job (p3 adversarial-native#2)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const release = Promise.withResolvers<void>(); const holding = Promise.withResolvers<void>();
    const held = other.begin(async (t) => { await t.unsafe(`LOCK TABLE ${CAPTURE_STATE} IN ACCESS EXCLUSIVE MODE`); holding.resolve(); await release.promise; });
    try {
      await holding.promise;
      const reader = captureReader(e);
      void reader.start();
      await sleep(400); // the tick now holds the reader's one connection, waiting on the lock
      const job: CaptureJob = { mark: { snap: '1:1:', generation: '1', trig: '', intact: true, at: performance.now(), uncovered: 0 } as never, startedAt: performance.now(), doneAt: performance.now(),
        inTransaction: false, items: [{ op: 'putPage', seen: [], encoded: [], kept: { said: {} } }], bytes: 0 };
      const emitted: string[] = [];
      const ran = reader.run(job, {} as CaptureReads, (ev) => { emitted.push((ev as { reason?: string }).reason ?? 'compared'); });
      await sleep(100);
      const t0 = performance.now();
      const closed = await Promise.race([closeCaptureReader(e).then(() => 'closed'), sleep(15_000).then(() => 'hung')]);
      const ms = performance.now() - t0;
      await Promise.race([ran, sleep(1_000)]);
      expect({ closed, fast: ms < 8_000, emitted: emitted.length }).toEqual({ closed: 'closed', fast: true, emitted: 1 });
    } finally {
      release.resolve(); await held.catch(() => undefined);
      await other.end({ timeout: 5 });
      await closeCaptureReaders();
      await removeCaptureHooks(e, d);
    }
  }, 120_000);

  test('a write whose capture recorded nothing (both side tables locked, only a WARNING) breaks every window it falls in: no sample across it compares (p3 targeted#1)', async () => {
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    const events: Ev[] = [];
    const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line) => { events.push(JSON.parse(line)); return true; }, reserve: () => 1, release: () => {}, lost: () => true });
    await sampler.prepare(e);
    const wrapped = wrapShadowEngine(e, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as PostgresEngine;
    const reader = captureReader(e);
    const original = reader.run.bind(reader);
    const gate = Promise.withResolvers<void>();
    (reader as { run: unknown }).run = async (...a: Parameters<typeof original>) => { await gate.promise; return original(...a); };
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const writer = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    try {
      await sleep(600); // two ticks: the mark sees the capture
      await wrapped.putPage(SLUG, page('sampled'));
      const release = Promise.withResolvers<void>(); const holding = Promise.withResolvers<void>();
      const held = other.begin(async (t) => { for (const table of [CAPTURE_IMAGES, CAPTURE_GAPS]) await t.unsafe(`LOCK TABLE ${table} IN ACCESS EXCLUSIVE MODE`); holding.resolve(); await release.promise; });
      await holding.promise;
      // Another writer changes the page in a column that leaves knowledge_revision as it is; its capture can record neither an image nor a gap.
      await writer.unsafe(`UPDATE pages SET emotional_weight = emotional_weight + 1 WHERE slug = '${SLUG}'`);
      release.resolve(); await held;
      gate.resolve();
      await sampler.settle(15_000);
      expect(events.map(reason)).toEqual(['capture_gap']);
    } finally {
      gate.resolve();
      await other.end({ timeout: 5 }); await writer.end({ timeout: 5 });
      await closeCaptureReaders();
      await removeCaptureHooks(e, d);
    }
  }, 120_000);
  test('a loss a transaction records between the tick\'s snapshot and its read of the loss count still breaks windows while that transaction is open (p4 targeted#1)', async () => {
    // Stand-in for the in-statement race: the tick that first sees the new loss count reports a snapshot taken just before the losing transaction
    // took its xid, which is what one tick statement returns when that transaction starts between its snapshot and its read of the sequence.
    const e = clone!.engine;
    await e.putPage(SLUG, page('initial'));
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    const events: Ev[] = [];
    const sampler = createWriteSampler({ rate: 1, active: () => true, send: (line) => { events.push(JSON.parse(line)); return true; }, reserve: () => 1, release: () => {}, lost: () => true });
    await sampler.prepare(e);
    const wrapped = wrapShadowEngine(e, { counters: newMirrorCounters(), offer: () => {}, active: () => true }, { sampleRate: 0, writes: sampler }) as PostgresEngine;
    const proto = PostgresEngine.prototype as unknown as { executeRaw: (sql: string, params?: unknown[]) => Promise<Array<Record<string, unknown>>> };
    const real = proto.executeRaw;
    let early: string | undefined; let swapped = false;
    proto.executeRaw = async function (this: unknown, sql: string, params?: unknown[]) {
      const rows = await real.call(this, sql, params);
      if (early && !swapped && sql.includes('/* shadow capture tick */') && sql.includes(' AS lost') && rows[0] && String(rows[0].lost).endsWith(':true')) { swapped = true; rows[0] = { ...rows[0], snap: early }; }
      return rows;
    };
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const reader = captureReader(e);
    const original = reader.run.bind(reader);
    const gate = Promise.withResolvers<void>();
    (reader as { run: unknown }).run = async (...a: Parameters<typeof original>) => { await gate.promise; return original(...a); };
    try {
      await sleep(600); // ticks: the reader has seen the capture and the unused loss count
      early = String((await e.executeRaw<{ s: string }>('SELECT pg_current_snapshot()::text AS s'))[0]!.s);
      const release = Promise.withResolvers<void>(); const bumped = Promise.withResolvers<void>();
      // The losing transaction: it takes its xid after `early`, records a loss, and stays open.
      const losing = other.begin(async (t) => { await t.unsafe('SELECT pg_current_xact_id()'); await t.unsafe(`SELECT nextval('${CAPTURE_LOST}')`); bumped.resolve(); await release.promise; });
      await bumped.promise;
      await sleep(600); // the swapped tick, then later marks taken while the losing transaction is open
      expect(swapped).toBe(true);
      await wrapped.putPage(SLUG, page('sampled'));
      release.resolve(); await losing;
      gate.resolve();
      await sampler.settle(15_000);
      expect(events.map(reason)).toEqual(['capture_gap']);
    } finally {
      proto.executeRaw = real;
      gate.resolve();
      await other.end({ timeout: 5 });
      await closeCaptureReaders();
      await removeCaptureHooks(e, d);
    }
  }, 120_000);
  const imagesHolding = async (e: PostgresEngine, text: string): Promise<number> =>
    Number((await e.executeRaw<{ n: number }>(`SELECT count(*)::int AS n FROM ${CAPTURE_IMAGES} WHERE old::text LIKE $1 OR n::text LIKE $1`, [`%${text}%`]))[0]!.n);

  test('a purge under search_path "tenant, public" in a schema with no capture leaves public\'s capture untouched (p4 outside-voice#1)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    const tenant = `pgfin_tenant_${process.pid}`;
    const sql = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    try {
      await e.putPage(SLUG, page('public body'));
      await e.putPage(SLUG, page('public body, edited'));
      const [img] = await e.executeRaw<{ key: string; n: number }>(`SELECT min(key) AS key, count(*)::int AS n FROM ${CAPTURE_IMAGES} WHERE rel = 'pages'`);
      expect(Number(img!.n)).toBeGreaterThan(0);
      await sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${tenant}`);
      await sql.unsafe(`SET search_path = ${tenant}, public`);
      const tenantEngine = { executeRaw: (q: string, params?: unknown[]) => sql.unsafe(q, params as never[]) } as never;
      // The tenant brain purges its page with the same id: public's images of that id are another brain's.
      await scrubCapturedPages(tenantEngine, 'default', [], [Number(img!.key)]);
      const [after] = await e.executeRaw<{ n: number; g: number }>(`SELECT (SELECT count(*)::int FROM ${CAPTURE_IMAGES} WHERE rel = 'pages') AS n, (SELECT count(*)::int FROM ${CAPTURE_GAPS} WHERE code = 'purged') AS g`);
      expect({ images: Number(after!.n), purgedGaps: Number(after!.g) }).toEqual({ images: Number(img!.n), purgedGaps: 0 });
    } finally {
      await sql.unsafe(`DROP SCHEMA IF EXISTS ${tenant} CASCADE`).catch(() => undefined);
      await sql.end({ timeout: 5 });
      await removeCaptureHooks(e, d);
    }
  }, 120_000);

  test('deleting a source leaves no capture copy of its pages\' bodies (p4 outside-voice#4)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    const src = `capsrc${process.pid}`;
    const secret = `Vault phrase ${Math.floor(1e5 + Math.random() * 9e5)} of a removed source`;
    try {
      await e.executeRaw('INSERT INTO sources(id,name) VALUES($1,$1)', [src]);
      await e.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth) VALUES($1,'notes/secret','note','Secret',$2)`, [src, secret]);
      expect(await deleteSourceRow(e, src)).toBe(true);
      expect(await imagesHolding(e, secret)).toBe(0);
    } finally {
      await e.executeRaw('DELETE FROM sources WHERE id = $1', [src]).catch(() => undefined);
      await removeCaptureHooks(e, d);
    }
  }, 120_000);

  test('a managed source purge leaves no capture copy of its pages\' bodies (p4 outside-voice#4)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const src = `capret${process.pid}`;
    const secret = `Vault phrase ${Math.floor(1e5 + Math.random() * 9e5)} of a purged source`;
    const home = dir();
    const d = dir();
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await registerLocalWriter(e, 'cli');
        const root = join(home, src); mkdirSync(root);
        writeFileSync(join(root, 'example.md'), '---\ntitle: Example\ntype: note\n---\n\nCanonical\n');
        await e.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [src, root]);
        await claimWorktree(e, src, root);
        await e.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth) VALUES($1,'notes/secret','note','Secret',$2)`, [src, secret]);
        await e.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await installCaptureHooks(e, d);
        await runManagedSourceLifecycle(e, { operation: 'archive', sourceId: src });
        expect(await runManagedSourceLifecycle(e, { operation: 'purge', sourceId: src, confirmDestructive: true })).toMatchObject({ state: 'committed', operation: 'purge' });
        expect(await imagesHolding(e, secret)).toBe(0);
      });
    } finally {
      await e.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1').catch(() => undefined);
      await removeCaptureHooks(e, d);
    }
  }, 120_000);
  test('a managed source purge also removes the capture copies of a page deleted before the purge, when the source has no live page left (bundle p1 adversarial-native#1, outside-voice#5)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const src = `capold${process.pid}`;
    const secret = `Vault phrase ${Math.floor(1e5 + Math.random() * 9e5)} of a page deleted before its source was purged`;
    const home = dir();
    const d = dir();
    try {
      await withEnv({ GBRAIN_HOME: home }, async () => {
        await registerLocalWriter(e, 'cli');
        const root = join(home, src); mkdirSync(root);
        writeFileSync(join(root, 'example.md'), '---\ntitle: Example\ntype: note\n---\n\nCanonical\n');
        await e.executeRaw('INSERT INTO sources(id,name,local_path) VALUES($1,$1,$2)', [src, root]);
        await claimWorktree(e, src, root);
        await installCaptureHooks(e, d);
        await e.executeRaw(`INSERT INTO pages(source_id,slug,type,title,compiled_truth) VALUES($1,'notes/secret','note','Secret',$2)`, [src, secret]);
        await e.executeRaw(`DELETE FROM pages WHERE source_id = $1`, [src]); // an ordinary delete: its capture image keeps the body
        expect(await imagesHolding(e, secret)).toBeGreaterThan(0);
        await e.executeRaw('UPDATE persistence_brain SET enabled=true WHERE singleton=1');
        await runManagedSourceLifecycle(e, { operation: 'archive', sourceId: src });
        expect(await runManagedSourceLifecycle(e, { operation: 'purge', sourceId: src, confirmDestructive: true })).toMatchObject({ state: 'committed', operation: 'purge' });
        expect(await imagesHolding(e, secret)).toBe(0);
      });
    } finally {
      await e.executeRaw('UPDATE persistence_brain SET enabled=false WHERE singleton=1').catch(() => undefined);
      await removeCaptureHooks(e, d);
    }
  }, 120_000);
  test('closing a reader whose connection is still being opened returns within seconds (p4 outside-voice#13, adversarial-native#2)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const release = Promise.withResolvers<void>(); const holding = Promise.withResolvers<void>();
    // The reader's connect reads config at startup: with config locked, opening its connection waits.
    const held = other.begin(async (t) => { await t.unsafe('LOCK TABLE config IN ACCESS EXCLUSIVE MODE'); holding.resolve(); await release.promise; });
    try {
      await holding.promise;
      void captureReader(e).start();
      await sleep(400); // the first tick waits in connect
      const t0 = performance.now();
      const closed = await Promise.race([closeCaptureReader(e).then(() => 'closed'), sleep(20_000).then(() => 'hung')]);
      expect({ closed, fast: performance.now() - t0 < 8_000 }).toEqual({ closed: 'closed', fast: true });
    } finally {
      release.resolve(); await held.catch(() => undefined);
      await other.end({ timeout: 5 });
      await closeCaptureReaders();
    }
  }, 120_000);
  test('a role without SELECT on the images skips the source removal sweep instead of aborting the removal (p4 red-team#1)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    const d = dir();
    await installCaptureHooks(e, d);
    const role = roleName('src');
    try {
      await e.executeRaw(`CREATE ROLE ${role} LOGIN PASSWORD 'pgcap-example' NOSUPERUSER NOBYPASSRLS`);
      await e.executeRaw(`GRANT DELETE ON ${CAPTURE_IMAGES} TO ${role}`);
      await e.executeRaw(`GRANT INSERT ON ${CAPTURE_GAPS} TO ${role}`);
      const url = new URL(urlOf(e)); url.username = role; url.password = 'pgcap-example'; // CI's Postgres checks passwords
      const as = postgres(url.toString(), { max: 1, onnotice: () => undefined });
      let got: unknown;
      try {
        got = await as.begin(async (t) => scrubCapturedSource({ executeRaw: ((s: string, p?: unknown[]) => t.unsafe(s, p as never)) as never }, 'default'))
          .then((n) => n, (error) => `failed ${(error as { code?: string }).code}`);
      } finally { await as.end({ timeout: 5 }); }
      expect(got).toBe(0);
    } finally {
      await removeCaptureHooks(e, d);
      await e.executeRaw(`DROP OWNED BY ${role}`).catch(() => undefined);
      await e.executeRaw(`DROP ROLE IF EXISTS ${role}`).catch(() => undefined);
    }
  }, 120_000);

  // #12076 red-proof: on master 781716fa both tests below fail deterministically with PostgresError 40P01 (deadlock detected)
  // in removeCaptureHooks (fwdRem: '40P01', triggers: 24) and installCaptureHooks reinstall (reinstallOp: '40P01'); both pass after fix.
  test('removeCaptureHooks never deadlocks with concurrent lockPageKeys (sources -> pages), reverse (pages -> sources), or capture side-table purge sweeps (#12076)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    await e.putPage(SLUG, page('deadlock-guard'));
    const d = dir();
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const observer = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const waitForLock = async (pattern: string, ms = 3_000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const rows = await observer.unsafe(
          'SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = $1 AND query LIKE $2',
          ['Lock', pattern],
        );
        if (rows.length > 0) return true;
        await sleep(20);
      }
      return false;
    };
    const outcome = (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (err: unknown) => String((err as { code?: string })?.code ?? err));
    try {
      // Exact CI failure from run 49969432128: lockPageKeys holds RowShareLock(sources) then acquires RowShareLock(pages) while removeCaptureHooks drops triggers.
      await installCaptureHooks(e, d);
      let held = Promise.withResolvers<void>(); let proceed = Promise.withResolvers<void>();
      let tx = other.begin(async (t) => {
        await t.unsafe('SELECT incarnation FROM sources WHERE id = $1 FOR SHARE', ['default']);
        held.resolve(); await proceed.promise;
        await t.unsafe('SELECT id FROM pages WHERE source_id = $1 AND slug = $2 FOR UPDATE', ['default', SLUG]);
      });
      await held.promise;
      let rem = removeCaptureHooks(e, d);
      const blockedSources = await waitForLock('%DROP TRIGGER%sources%');
      proceed.resolve();
      const [fwdTx, fwdRem] = await Promise.all([outcome(tx), outcome(rem)]);
      expect({ blockedSources, fwdTx, fwdRem, triggers: await triggerCount(e) }).toEqual({ blockedSources: true, fwdTx: 'ok', fwdRem: 'ok', triggers: 0 });

      // Reverse relation lock order: pages -> sources must also be deadlock-free.
      await installCaptureHooks(e, d);
      held = Promise.withResolvers<void>(); proceed = Promise.withResolvers<void>();
      tx = other.begin(async (t) => {
        await t.unsafe('SELECT id FROM pages WHERE source_id = $1 AND slug = $2 FOR UPDATE', ['default', SLUG]);
        held.resolve(); await proceed.promise;
        await t.unsafe('SELECT incarnation FROM sources WHERE id = $1 FOR SHARE', ['default']);
      });
      await held.promise;
      rem = removeCaptureHooks(e, d);
      const blockedPages = await waitForLock('%DROP TRIGGER%pages%');
      proceed.resolve();
      const [revTx, revRem] = await Promise.all([outcome(tx), outcome(rem)]);
      expect({ blockedPages, revTx, revRem, triggers: await triggerCount(e) }).toEqual({ blockedPages: true, revTx: 'ok', revRem: 'ok', triggers: 0 });

      // Capture side-table purge sweep order (CAPTURE_IMAGES -> CAPTURE_GAPS) vs removeCaptureHooks side-table drops.
      await installCaptureHooks(e, d);
      held = Promise.withResolvers<void>(); proceed = Promise.withResolvers<void>();
      tx = other.begin(async (t) => {
        await t.unsafe(`DELETE FROM ${CAPTURE_IMAGES} WHERE key = $1`, ['__none__']);
        held.resolve(); await proceed.promise;
        await t.unsafe(`INSERT INTO ${CAPTURE_GAPS} (code) VALUES ($1)`, ['purged']);
      });
      await held.promise;
      rem = removeCaptureHooks(e, d);
      const blockedImages = await waitForLock(`%DROP TABLE%${CAPTURE_IMAGES}%`);
      proceed.resolve();
      const [scrubTx, scrubRem] = await Promise.all([outcome(tx), outcome(rem)]);
      expect({ blockedImages, scrubTx, scrubRem, triggers: await triggerCount(e) }).toEqual({ blockedImages: true, scrubTx: 'ok', scrubRem: 'ok', triggers: 0 });
    } finally {
      await other.end({ timeout: 5 }).catch(() => undefined);
      await observer.end({ timeout: 5 }).catch(() => undefined);
      await removeCaptureHooks(e, d).catch(() => undefined);
    }
  }, 120_000);

  test('installCaptureHooks and ensureCaptureHooks never deadlock with concurrent lockPageKeys or multi-table DML (#12076)', async () => {
    const e = clone!.engine;
    await closeCaptureReaders();
    await e.putPage(SLUG, page('install-deadlock-guard'));
    const d = dir();
    const other = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const observer = postgres(urlOf(e), { max: 1, onnotice: () => undefined });
    const waitForLock = async (pattern: string, ms = 3_000): Promise<boolean> => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const rows = await observer.unsafe(
          'SELECT query FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = $1 AND query LIKE $2',
          ['Lock', pattern],
        );
        if (rows.length > 0) return true;
        await sleep(20);
      }
      return false;
    };
    const outcome = (p: Promise<unknown>): Promise<string> => p.then(() => 'ok', (err: unknown) => String((err as { code?: string })?.code ?? err));
    try {
      // Reinstall against concurrent lockPageKeys (sources -> pages): CREATE OR REPLACE TRIGGER takes ShareRowExclusiveLock (never blocks FOR SHARE / FOR UPDATE).
      await installCaptureHooks(e, d);
      let held = Promise.withResolvers<void>(); let proceed = Promise.withResolvers<void>();
      let tx = other.begin(async (t) => {
        await t.unsafe('SELECT incarnation FROM sources WHERE id = $1 FOR SHARE', ['default']);
        held.resolve(); await proceed.promise;
        await t.unsafe('SELECT id FROM pages WHERE source_id = $1 AND slug = $2 FOR UPDATE', ['default', SLUG]);
      });
      await held.promise;
      const reinstallOp = await Promise.race([outcome(installCaptureHooks(e, d)), sleep(2_000).then(() => 'blocked')]);
      proceed.resolve();
      const reinstallTx = await outcome(tx);
      expect({ reinstallTx, reinstallOp, intact: await captureIntact(e) }).toEqual({ reinstallTx: 'ok', reinstallOp: 'ok', intact: true });

      // Fresh install against concurrent DML in canonical order (UPDATE sources -> UPDATE pages).
      await removeCaptureHooks(e, d);
      held = Promise.withResolvers<void>(); proceed = Promise.withResolvers<void>();
      tx = other.begin(async (t) => {
        await t.unsafe('UPDATE sources SET name = name WHERE id = $1', ['default']);
        held.resolve(); await proceed.promise;
        await t.unsafe('UPDATE pages SET title = title WHERE source_id = $1 AND slug = $2', ['default', SLUG]);
      });
      await held.promise;
      const fresh = installCaptureHooks(e, d);
      const blockedInstall = await waitForLock('%TRIGGER%sources%');
      proceed.resolve();
      const [freshTx, freshOp] = await Promise.all([outcome(tx), outcome(fresh)]);
      expect({ blockedInstall, freshTx, freshOp, intact: await captureIntact(e) }).toEqual({ blockedInstall: true, freshTx: 'ok', freshOp: 'ok', intact: true });

      // ensureCaptureHooks repair against concurrent DML (UPDATE sources -> UPDATE pages).
      await e.executeRaw(`ALTER TABLE pages DISABLE TRIGGER ${CAPTURE_TRIGGERS.upd}`);
      expect(await captureIntact(e)).toBe(false);
      held = Promise.withResolvers<void>(); proceed = Promise.withResolvers<void>();
      tx = other.begin(async (t) => {
        await t.unsafe('UPDATE sources SET name = name WHERE id = $1', ['default']);
        held.resolve(); await proceed.promise;
        await t.unsafe('UPDATE pages SET title = title WHERE source_id = $1 AND slug = $2', ['default', SLUG]);
      });
      await held.promise;
      const repair = ensureCaptureHooks(e, d);
      const blockedRepair = await waitForLock('%TRIGGER%sources%');
      proceed.resolve();
      const [repairTx, repairOp] = await Promise.all([outcome(tx), outcome(repair)]);
      expect({ blockedRepair, repairTx, repairOp, intact: await captureIntact(e) }).toEqual({ blockedRepair: true, repairTx: 'ok', repairOp: 'ok', intact: true });
    } finally {
      await other.end({ timeout: 5 }).catch(() => undefined);
      await observer.end({ timeout: 5 }).catch(() => undefined);
      await removeCaptureHooks(e, d).catch(() => undefined);
    }
  }, 120_000);
});
